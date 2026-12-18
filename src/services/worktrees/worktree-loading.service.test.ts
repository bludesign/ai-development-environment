import { beforeEach, expect, test, vi } from "vitest";
import type { AgentControlService } from "@/services/agent-control";
import type { GitHubService } from "@/services/github";
import type { GitLabService } from "@/services/gitlab";
import type { GitLabMergeRequestView } from "@/services/gitlab/types";
import type { JiraService } from "@/services/jira";
import { WorktreesService } from "./worktrees.service";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

const row = (id = "worktree-1", sha = "head-1") => ({
  id,
  codebaseId: "codebase-1",
  branch: "feature/APP-1",
  headSha: sha,
  folder: `/repo/${id}`,
  highlightColor: "blue",
  tags: [],
  builds: [],
  pullRequest: null,
  gitLabMergeRequest: null,
  pullRequestLookupOrigin: null,
  pullRequestLookupBranch: null,
  pullRequestLookupAt: null,
  codebase: {
    id: "codebase-1",
    defaultBranch: "main",
    jobs: [],
    agent: { id: "agent-1", name: "Mac", baseRepoDirectory: "/repo" },
    repository: {
      id: "repo-1",
      canonicalOrigin: "gitlab.example/acme/app",
      jiraBranchRegex: "([A-Z]+-\\d+)",
    },
  },
});
const gitlab = {
  projectForCanonicalOrigin: vi.fn(),
  storedPipelines: vi.fn(),
  pipelinesForCommit: vi.fn(),
  mergeRequestForBranch: vi.fn(),
  mergeRequestSummary: vi.fn(),
};
const jira = { storedSummaries: vi.fn(), summary: vi.fn() };
const github = {
  pullRequestsForBranches: vi.fn(),
  pullRequestLiveStatuses: vi.fn(),
  effectiveCacheTtlSeconds: vi.fn(),
};
const snapshot = { snapshots: vi.fn(), snapshotsForRepositoryHeads: vi.fn() };
const findMany = vi.fn();
const findWorkflows = vi.fn();
const findGitHubRepositories = vi.fn();
const groupRuns = vi.fn();
const updateLookup = vi.fn();
const upsertPullRequest = vi.fn();
const mergeRequest: GitLabMergeRequestView = {
  id: "mr-1",
  iid: 1,
  projectId: "42",
  title: "New merge request",
  description: "",
  state: "opened",
  draft: false,
  webUrl: "https://gitlab.example/acme/app/-/merge_requests/1",
  sourceBranch: "feature/APP-1",
  targetBranch: "main",
  sha: "head-1",
  author: {
    id: "7",
    username: "alex",
    name: "Alex",
    avatarUrl: null,
    webUrl: "https://gitlab.example/alex",
  },
  reviewers: [],
  labels: [],
  detailedMergeStatus: "mergeable",
  mergeWhenPipelineSucceeds: false,
  squashOnMerge: false,
  hasConflicts: false,
  blockingDiscussionsResolved: true,
  createdAt: "2026-10-30T12:00:00Z",
  updatedAt: "2026-10-30T12:00:00Z",
  mergedAt: null,
};
function service() {
  return new WorktreesService(
    { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
    jira as unknown as JiraService,
    github as unknown as GitHubService,
    undefined,
    undefined,
    snapshot as never,
    gitlab as unknown as GitLabService,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  findMany.mockResolvedValue([row()]);
  findWorkflows.mockResolvedValue([]);
  findGitHubRepositories.mockResolvedValue([]);
  const transaction = {
    worktree: { update: updateLookup },
    worktreePullRequest: { deleteMany: vi.fn(), upsert: upsertPullRequest },
    worktreeGitLabMergeRequest: { upsert: vi.fn(), deleteMany: vi.fn() },
  };
  getPrismaClient.mockResolvedValue({
    $transaction: vi.fn(
      async (callback: (client: typeof transaction) => Promise<unknown>) =>
        callback(transaction),
    ),
    worktree: {
      findMany,
      deleteMany: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
    },
    worktreeTag: { findMany: vi.fn().mockResolvedValue([]) },
    worktreeSettings: {
      upsert: vi.fn().mockResolvedValue({ editorVariant: "CODE" }),
    },
    codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    worktreeMove: { findMany: vi.fn().mockResolvedValue([]) },
    workflow: { findMany: findWorkflows },
    gitHubRepository: { findMany: findGitHubRepositories },
    agentRun: { groupBy: groupRuns },
  });
  gitlab.projectForCanonicalOrigin.mockResolvedValue({ id: "42" });
  gitlab.storedPipelines.mockResolvedValue(
    new Map([["42\0head-1", [{ id: "12", status: "RUNNING" }]]]),
  );
  gitlab.pipelinesForCommit.mockResolvedValue([
    { id: "12", status: "SUCCESS" },
  ]);
  gitlab.mergeRequestForBranch.mockResolvedValue(null);
  jira.storedSummaries.mockResolvedValue(
    new Map([["APP-1", { summary: "Saved ticket", status: "In Progress" }]]),
  );
  jira.summary.mockResolvedValue({ summary: "Current ticket", status: "Done" });
  snapshot.snapshots.mockResolvedValue([]);
  snapshot.snapshotsForRepositoryHeads.mockResolvedValue([]);
});

test("verifies GitHub branches in batches and returns only confirmed empty lookups", async () => {
  const canonicalOrigin = "github.com/acme/app";
  const target = (branch: string, origin = canonicalOrigin) => ({
    ...row(branch),
    branch,
    codebase: {
      defaultBranch: "develop",
      repository: {
        canonicalOrigin: origin,
        defaultBranchPatternsJson: '["release/*"]',
      },
    },
  });
  findMany.mockResolvedValue([
    target("develop"),
    target("release/v1"),
    target("feature"),
    { ...target("feature"), id: "second-checkout" },
    target("draft"),
    target("unknown"),
    target("denied", "github.com/private/app"),
    row(),
  ]);
  github.pullRequestsForBranches.mockImplementation(async (origin) => {
    if (origin !== canonicalOrigin) throw new Error("Inaccessible repository");
    return new Map<string, unknown>([
      ["feature", null],
      [
        "draft",
        {
          id: "pr-1",
          state: "OPEN",
          headRefName: "draft",
          isDraft: true,
          headRefOid: "different-head",
          createdAt: new Date().toISOString(),
        },
      ],
    ]);
  });
  const verified = await service().verifyWorktreesWithoutRequest(
    "GITHUB",
    false,
  );
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        missingAt: null,
        availability: "AVAILABLE",
        codebase: { availability: "AVAILABLE" },
        branch: { not: null },
        baseAhead: { gt: 0 },
      }),
    }),
  );
  expect(github.pullRequestsForBranches).toHaveBeenCalledTimes(2);
  expect(github.pullRequestsForBranches).toHaveBeenCalledWith(
    canonicalOrigin,
    ["draft", "feature", "unknown"],
    {
      force: false,
      allowStaleOnError: false,
      requestSource: "ACTION_CENTER_REQUESTS",
    },
  );
  expect(upsertPullRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { worktreeId: "draft" },
    }),
  );
  expect(verified).toEqual([
    { id: "feature", branch: "feature", canonicalOrigin },
    { id: "second-checkout", branch: "feature", canonicalOrigin },
  ]);
  expect(updateLookup).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: "feature",
        branch: "feature",
        missingAt: null,
        availability: "AVAILABLE",
        pullRequestLookupAt: null,
        codebase: {
          availability: "AVAILABLE",
          repository: { canonicalOrigin },
        },
      },
      data: {
        pullRequestLookupAt: expect.any(Date),
        pullRequestLookupBranch: "feature",
        pullRequestLookupOrigin: canonicalOrigin,
      },
    }),
  );
  expect(gitlab.mergeRequestForBranch).not.toHaveBeenCalled();
});

test("does not restore a cached GitHub PR after a single-branch refresh cleared it", async () => {
  const canonicalOrigin = "github.com/acme/app";
  const target = row();
  target.codebase.repository.canonicalOrigin = canonicalOrigin;
  const { branch, id } = target;
  findMany.mockResolvedValue([
    {
      ...target,
      pullRequestLookupAt: new Date(),
      pullRequestLookupOrigin: canonicalOrigin,
      pullRequestLookupBranch: branch,
    },
    { ...target, id: "other", branch: "other" },
  ]);
  github.pullRequestsForBranches
    .mockResolvedValueOnce(
      new Map([
        [branch, { id: "closed", headRefName: branch, state: "OPEN" }],
        ["other", null],
      ]),
    )
    .mockResolvedValueOnce(new Map([[branch, null]]));
  const verified = await service().verifyWorktreesWithoutRequest(
    "GITHUB",
    false,
  );
  expect(github.pullRequestsForBranches).toHaveBeenLastCalledWith(
    canonicalOrigin,
    [branch],
    expect.objectContaining({ force: true, allowStaleOnError: false }),
  );
  expect(verified).toContainEqual({ id, branch, canonicalOrigin });
  expect(upsertPullRequest).not.toHaveBeenCalled();
});

test("refreshes GitLab branch associations without stale fallbacks or unrelated enrichment", async () => {
  const canonicalOrigin = row().codebase.repository.canonicalOrigin;
  const unsupported = row("unmanaged");
  unsupported.codebase.repository.canonicalOrigin =
    "gitlab.example/unmanaged/repo";
  findMany.mockResolvedValue([
    row(),
    unsupported,
    { ...row("failed"), branch: "failed" },
    { ...row("empty"), branch: "empty" },
    { ...row("switched"), branch: "switched" },
  ]);
  gitlab.projectForCanonicalOrigin.mockImplementation(async (origin) =>
    origin === canonicalOrigin ? { id: "42" } : null,
  );
  gitlab.mergeRequestForBranch.mockImplementation(async (_, branch) => {
    if (branch === "failed") throw new Error("Unavailable");
    return branch === mergeRequest.sourceBranch ? mergeRequest : null;
  });
  updateLookup.mockImplementation(async ({ where }) => {
    if (where.id === "switched") throw { code: "P2025" };
  });
  const verified = await service().verifyWorktreesWithoutRequest(
    "GITLAB",
    true,
  );
  expect(gitlab.mergeRequestForBranch).toHaveBeenCalledTimes(4);
  expect(gitlab.mergeRequestForBranch).toHaveBeenCalledWith(
    "42",
    "empty",
    true,
    { allowStaleOnError: false },
  );
  expect(verified).toEqual([{ id: "empty", branch: "empty", canonicalOrigin }]);
  expect(github.pullRequestsForBranches).not.toHaveBeenCalled();
  expect(gitlab.pipelinesForCommit).not.toHaveBeenCalled();
  expect(gitlab.mergeRequestSummary).not.toHaveBeenCalled();
  expect(jira.summary).not.toHaveBeenCalled();
});

test.each([
  { label: "empty", cached: null },
  { label: "superseded", cached: { ...mergeRequest, id: "mr-older" } },
])(
  "preserves an attached request when a cached $label lookup cannot be confirmed",
  async ({ cached }) => {
    const target = row();
    const { canonicalOrigin } = target.codebase.repository;
    findMany.mockResolvedValue([
      {
        ...target,
        pullRequestLookupOrigin: canonicalOrigin,
        pullRequestLookupBranch: target.branch,
        pullRequestLookupAt: new Date(),
        gitLabMergeRequest: { gitlabId: "mr-1", state: "OPENED" },
      },
    ]);
    gitlab.mergeRequestForBranch
      .mockResolvedValueOnce(cached)
      .mockRejectedValueOnce(new Error("Unavailable"));
    await expect(
      service().verifyWorktreesWithoutRequest("GITLAB", false),
    ).resolves.toEqual([]);
    expect(gitlab.mergeRequestForBranch).toHaveBeenLastCalledWith(
      "42",
      target.branch,
      true,
      { allowStaleOnError: false },
    );
    expect(updateLookup).not.toHaveBeenCalled();
  },
);

test("discards provider lookups that finish after a connection change", async () => {
  let current = true;
  gitlab.mergeRequestForBranch.mockImplementation(async () => {
    current = false;
    return null;
  });
  await expect(
    service().verifyWorktreesWithoutRequest("GITLAB", false, () => current),
  ).resolves.toEqual([]);
  expect(gitlab.mergeRequestForBranch).toHaveBeenCalledOnce();
  expect(updateLookup).not.toHaveBeenCalled();
});

test.each([
  { detail: "approval", preserveFields: ["APPROVAL_STATE"] },
  { detail: "discussion", preserveFields: ["UNRESOLVED_DISCUSSIONS_COUNT"] },
])(
  "returns a newly discovered merge request when its optional $detail lookup fails",
  async ({ detail, preserveFields }) => {
    gitlab.mergeRequestForBranch.mockResolvedValue(mergeRequest);
    gitlab.mergeRequestSummary.mockImplementation(
      async (request, onWarning) => {
        onWarning(`Could not refresh ${detail} details.`, preserveFields);
        return {
          ...request,
          approvalState: null,
          unresolvedDiscussionsCount: null,
        };
      },
    );
    const result = await service().enrichment({
      kind: "GITLAB_MERGE_REQUESTS",
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.preserveFields).toEqual(preserveFields);
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]?.worktree.sourceControlRequest).toMatchObject({
      id: "mr-1",
      title: "New merge request",
    });
  },
);

test("returns the discovered merge request even when its entire optional summary fails", async () => {
  gitlab.mergeRequestForBranch.mockResolvedValue(mergeRequest);
  gitlab.mergeRequestSummary.mockRejectedValue(new Error("GitLab unavailable"));
  const result = await service().enrichment({ kind: "GITLAB_MERGE_REQUESTS" });
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]?.preserveFields).toEqual([
    "APPROVAL_STATE",
    "UNRESOLVED_DISCUSSIONS_COUNT",
  ]);
  expect(result.updates[0]?.worktree.sourceControlRequest).toMatchObject({
    id: "mr-1",
  });
});

test("does not clear client metadata when merge request discovery itself fails", async () => {
  gitlab.mergeRequestForBranch.mockRejectedValue(
    new Error("GitLab unavailable"),
  );
  const result = await service().enrichment({ kind: "GITLAB_MERGE_REQUESTS" });
  expect(result.updates).toEqual([]);
  expect(result.warnings).toHaveLength(1);
});

test("saved-only overview identifies the GitLab project before it has a pipeline", async () => {
  gitlab.storedPipelines.mockResolvedValue(new Map());
  const overview = await service().overview(undefined, "worktree-1", true);
  expect(overview.agents[0]?.codebases[0]?.worktrees[0]).toMatchObject({
    gitLabProjectId: "42",
    gitLabPipelines: [],
  });
});

test("saved-only overview reads saved pipeline and Jira data without any external calls", async () => {
  const overview = await service().overview("app-1", undefined, true);
  const worktree = overview.agents[0]!.codebases[0]!.worktrees[0]!;
  expect(worktree.ticketTitle).toBe("Saved ticket");
  expect(worktree.gitLabPipelines).toEqual([
    expect.objectContaining({
      id: "12",
      status: "RUNNING",
      worktreeId: "worktree-1",
    }),
  ]);
  expect(overview.durationMs).toBeGreaterThanOrEqual(0);
  expect(jira.summary).not.toHaveBeenCalled();
  expect(gitlab.pipelinesForCommit).not.toHaveBeenCalled();
  expect(gitlab.mergeRequestForBranch).not.toHaveBeenCalled();
  expect(github.pullRequestLiveStatuses).not.toHaveBeenCalled();
  expect(github.pullRequestsForBranches).not.toHaveBeenCalled();
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        codebase: { repository: { apps: { some: { appId: "app-1" } } } },
      }),
    }),
  );
});

test("batches exact GitHub heads for pipeline actions without relying on a linked PR", async () => {
  const githubRow = (id: string, sha: string, name = "app") => {
    const worktree = row(id, sha);
    const codebaseId = `codebase-${name}`;
    return {
      ...worktree,
      codebaseId,
      codebase: {
        ...worktree.codebase,
        id: codebaseId,
        repository: {
          ...worktree.codebase.repository,
          id: `repo-${name}`,
          name,
          canonicalOrigin: `github.com/acme/${name}`,
        },
      },
    };
  };
  const stalePullRequest = {
    githubId: "pr-1",
    repositoryGithubId: "gh-repo-1",
    repositoryNameWithOwner: "Acme/App",
    labelsJson: "[]",
    headRefOid: "old-pr-head",
    githubCreatedAt: new Date(),
  };
  findMany.mockResolvedValue([
    githubRow("no-pr", "no-pr-head"),
    {
      ...githubRow("fork", "fork-head", "fork"),
      pullRequest: stalePullRequest,
    },
    githubRow("tracked-no-pr", "new-head", "tracked"),
    {
      ...githubRow("stale-pr", "local-head"),
      pullRequest: stalePullRequest,
    },
  ]);
  findWorkflows.mockResolvedValue([
    {
      id: "failing-workflow",
      quickActionKind: "FAILING_PIPELINE",
      quickActionRepositories: [],
      activeVersion: {
        triggers: [
          {
            kind: "RESOURCE_MANUAL",
            configJson: '{"resourceKind":"WORKTREE"}',
          },
        ],
      },
    },
  ]);
  const failedSnapshot = {
    repositoryGithubId: "gh-repo-1",
    repositoryNameWithOwner: "Acme/App",
    pipelineStatus: "FAILURE",
    pipelines: [{ id: "failed-check", status: "FAILURE" }],
  };
  findGitHubRepositories.mockResolvedValue([
    { githubId: "gh-repo-2", nameWithOwner: "Acme/Tracked" },
  ]);
  snapshot.snapshots
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ ...failedSnapshot, headSha: "local-head" }]);
  snapshot.snapshotsForRepositoryHeads.mockResolvedValue([
    { ...failedSnapshot, headSha: "no-pr-head" },
    {
      ...failedSnapshot,
      repositoryGithubId: "gh-fork",
      repositoryNameWithOwner: "Acme/Fork",
      headSha: "fork-head",
    },
  ]);

  const overview = await service().overview(undefined, undefined, true);
  expect(snapshot.snapshotsForRepositoryHeads).toHaveBeenCalledExactlyOnceWith(
    new Map([
      ["acme/app", new Set(["no-pr-head"])],
      ["acme/fork", new Set(["fork-head"])],
    ]),
  );
  expect(snapshot.snapshots).toHaveBeenNthCalledWith(2, [
    { repositoryGithubId: "gh-repo-1", headSha: "local-head" },
    { repositoryGithubId: "gh-repo-2", headSha: "new-head" },
  ]);
  expect(
    overview.agents[0]?.codebases.flatMap(({ worktrees }) => worktrees),
  ).toMatchObject([
    {
      id: "no-pr",
      pullRequest: null,
      gitHubHeadPipelineStatus: { ...failedSnapshot, headSha: "no-pr-head" },
    },
    {
      id: "stale-pr",
      pullRequest: { headRefOid: "old-pr-head" },
      gitHubHeadPipelineStatus: { ...failedSnapshot, headSha: "local-head" },
    },
    {
      id: "fork",
      pullRequest: {
        repositoryGithubId: "gh-repo-1",
        headRefOid: "old-pr-head",
      },
      gitHubHeadPipelineStatus: {
        repositoryGithubId: "gh-fork",
        headSha: "fork-head",
        pipelineStatus: "FAILURE",
      },
      gitHubPipelineRepositoryId: "gh-fork",
    },
    {
      id: "tracked-no-pr",
      pullRequest: null,
      gitHubHeadPipelineStatus: null,
      gitHubPipelineRepositoryId: "gh-repo-2",
    },
  ]);
  expect(github.pullRequestsForBranches).not.toHaveBeenCalled();
});

test.each([
  { configurations: null, enabled: false, configured: false },
  { configurations: [], enabled: true, configured: false },
  {
    configurations: [{ id: "android-config-1" }],
    enabled: true,
    configured: true,
  },
])(
  "reports Android project and build readiness separately with configurations $configurations",
  async ({ configurations, enabled, configured }) => {
    const worktree = row();
    findMany.mockResolvedValue([
      {
        ...worktree,
        codebase: {
          ...worktree.codebase,
          repository: {
            ...worktree.codebase.repository,
            projects:
              configurations === null
                ? []
                : [
                    {
                      type: "ANDROID_APP",
                      androidConfigurations: configurations,
                    },
                  ],
          },
        },
      },
    ]);

    const overview = await service().overview(undefined, undefined, true);
    expect(overview.agents[0]!.codebases[0]).toMatchObject({
      androidProjectEnabled: enabled,
      androidBuildConfigured: configured,
    });
  },
);

test("a blocked GitLab pipeline read does not block saved data or Jira enrichment", async () => {
  const gate = Promise.withResolvers<[]>();
  gitlab.pipelinesForCommit.mockReturnValue(gate.promise);
  const instance = service();
  const pending = instance.enrichment({
    appId: "app-1",
    kind: "GITLAB_PIPELINES",
  });
  await vi.waitFor(() =>
    expect(gitlab.pipelinesForCommit).toHaveBeenCalledOnce(),
  );
  const [overview, tickets] = await Promise.all([
    instance.overview("app-1", undefined, true),
    instance.enrichment({ appId: "app-1", kind: "JIRA" }),
  ]);
  expect(overview.agents).toHaveLength(1);
  expect(tickets.updates[0]?.worktree.ticketTitle).toBe("Current ticket");
  gate.resolve([]);
  await pending;
});

test("deduplicates project/commit reads and associates the result with each checkout", async () => {
  findMany.mockResolvedValue([row(), row("worktree-2")]);
  const result = await service().enrichment({
    kind: "GITLAB_PIPELINES",
    force: true,
  });
  expect(gitlab.projectForCanonicalOrigin).toHaveBeenCalledOnce();
  expect(gitlab.pipelinesForCommit).toHaveBeenCalledOnce();
  expect(gitlab.pipelinesForCommit).toHaveBeenCalledWith(
    "42",
    "head-1",
    expect.objectContaining({ force: true }),
  );
  expect(
    result.updates.map(
      ({ worktree }) => worktree.gitLabPipelines[0]?.worktreeId,
    ),
  ).toEqual(["worktree-1", "worktree-2"]);
});

test("bounds pipeline fan-out and preserves successful results when one commit fails", async () => {
  findMany.mockResolvedValue(
    Array.from({ length: 9 }, (_, i) => row(`worktree-${i}`, `head-${i}`)),
  );
  const gate = Promise.withResolvers<void>();
  let active = 0,
    maximum = 0;
  gitlab.pipelinesForCommit.mockImplementation(async (_project, sha) => {
    maximum = Math.max(maximum, ++active);
    await gate.promise;
    active--;
    if (sha === "head-0") throw new Error("GitLab unavailable");
    return [{ id: sha, status: "SUCCESS" }];
  });
  const pending = service().enrichment({ kind: "GITLAB_PIPELINES" });
  await vi.waitFor(() =>
    expect(gitlab.pipelinesForCommit).toHaveBeenCalledTimes(4),
  );
  gate.resolve();
  const result = await pending;
  expect(maximum).toBe(4);
  expect(result.updates).toHaveLength(8);
  expect(result.warnings).toEqual([
    {
      worktreeId: "worktree-0",
      message: expect.stringContaining("GitLab pipelines"),
      preserveFields: [],
    },
  ]);
});

test("reports stale pipeline fallback and does not overwrite the last good client metadata", async () => {
  gitlab.pipelinesForCommit.mockImplementation(
    async (_project, _sha, options) => {
      options.onWarning("GitLab timed out; showing saved status");
      return [];
    },
  );
  const result = await service().enrichment({
    kind: "GITLAB_PIPELINES",
    worktreeId: "worktree-1",
  });
  expect(result.updates).toEqual([]);
  expect(result.warnings[0]).toEqual({
    worktreeId: "worktree-1",
    message: "GitLab timed out; showing saved status",
    preserveFields: [],
  });
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        missingAt: null,
        codebase: {
          repository: {
            codebases: { some: { worktrees: { some: { id: "worktree-1" } } } },
          },
        },
      },
      include: expect.anything(),
    }),
  );
});

test("projects published failing pipeline workflows with a worktree trigger and matching repository", async () => {
  const workflow = (
    id: string,
    repositoryId?: string,
    resourceKind = "WORKTREE",
  ) => ({
    id,
    quickActionKind: "FAILING_PIPELINE",
    quickActionRepositories: repositoryId ? [{ repositoryId }] : [],
    activeVersion: {
      triggers: [
        {
          kind: "RESOURCE_MANUAL",
          configJson: JSON.stringify({ resourceKind }),
        },
      ],
    },
  });
  findWorkflows.mockResolvedValue([
    workflow("global"),
    workflow("local", "repo-1"),
    workflow("different-repo", "repo-2"),
    workflow("wrong-trigger", undefined, "GITLAB_PIPELINE"),
  ]);
  const overview = await service().overview(undefined, undefined, true);
  expect(findWorkflows).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        enabled: true,
        archivedAt: null,
        activeVersionId: { not: null },
        quickActionKind: { in: expect.arrayContaining(["FAILING_PIPELINE"]) },
      }),
    }),
  );
  const group = overview.agents[0]?.codebases[0];
  expect(group?.quickActions).toEqual([]);
  expect(group?.failingPipelineQuickActions.map(({ id }) => id)).toEqual([
    "global",
    "local",
  ]);
});

test("batches the in-progress run counts by worktree and kind", async () => {
  groupRuns.mockResolvedValue([
    { worktreeId: "worktree-1", kind: "SESSION", _count: { _all: 2 } },
    { worktreeId: "worktree-1", kind: "PLAN", _count: { _all: 1 } },
    { worktreeId: "worktree-2", kind: "PLAN", _count: { _all: 3 } },
  ]);
  expect(
    await service().inProgressRunCounts(["worktree-1", "worktree-2"]),
  ).toEqual([
    { worktreeId: "worktree-1", sessionCount: 2, planCount: 1 },
    { worktreeId: "worktree-2", sessionCount: 0, planCount: 3 },
  ]);
  expect(groupRuns).toHaveBeenCalledExactlyOnceWith({
    by: ["worktreeId", "kind"],
    where: {
      worktreeId: { in: ["worktree-1", "worktree-2"] },
      kind: { in: ["PLAN", "SESSION"] },
      status: "IN_PROGRESS",
      archivedAt: null,
    },
    _count: { _all: true },
  });
});
