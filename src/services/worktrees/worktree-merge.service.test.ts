// @vitest-environment node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import type { ActionCenterRequestView } from "@/services/action-center/action-center-requests";
import type { AgentControlService } from "@/services/agent-control";
import type { GitHubService } from "@/services/github";
import type { GitLabService } from "@/services/gitlab";
import type { GitLabMergeService } from "@/services/gitlab/gitlab-merge.service";
import type { JiraService } from "@/services/jira";
import { withMergeReservation } from "@/services/operation-locks/operation-locks.service";
import type { WorktreeAutomationService } from "./worktree-automation.service";

const mock = vi.hoisted(() => ({ getPrismaClient: vi.fn() }));
vi.mock("@/data/prisma-client", () => mock);
import { WorktreeMergeService } from "./worktree-merge.service";
import { WorktreesService } from "./worktrees.service";

const HEAD = "a".repeat(40);
const bulkMergeRequests = vi.fn<() => Promise<ActionCenterRequestView[]>>();
const GITLAB = "https://gitlab.example.test";
const actionCenter = { surface: "ACTION_CENTER" } as const;
const githubCard: ActionCenterRequestView = {
  provider: "GITHUB",
  repositoryId: "repo",
  repositoryName: "Team/Repo",
  sourceOrigin: "github.com/team/repo",
  number: 1,
  branch: "feature/first",
  headSha: HEAD,
  url: "https://github.com/team/repo/pull/1",
  draft: false,
  pipelineStatus: "SUCCESS",
  pipelineUrl: null,
  approvalStatus: "APPROVED",
  isMine: true,
  requiresMyApproval: false,
  canMerge: true,
  mergeBlockedReason: null,
};
const gitlabCard: ActionCenterRequestView = {
  ...githubCard,
  provider: "GITLAB",
  repositoryId: "42",
  sourceOrigin: "gitlab.example.test/team/repo",
  sourceProjectId: "83",
  number: 7,
  branch: "feature/gitlab",
  url: `${GITLAB}/team/repo/-/merge_requests/7`,
};
const github = {
  pullRequestAutomationState: vi.fn(),
  pullRequestsForBranches: vi.fn(),
};
const gitlab = {
  getSettings: vi.fn(),
  mergeRequestState: vi.fn(),
  mergeProject: vi.fn(),
};
const githubMerges = {
  pullRequestMergeOptions: vi.fn(),
  mergePullRequest: vi.fn(),
  bulkMergeFollowUp: vi.fn(),
};
const gitlabMerges = {
  options: vi.fn(),
  submit: vi.fn(),
  bulkMergeFollowUp: vi.fn(),
};

let prisma: PrismaClient;
let directory: string;
let template: string;
let databaseCount = 0;

function service() {
  return new WorktreeMergeService(
    github as unknown as GitHubService,
    gitlab as unknown as GitLabService,
    githubMerges as unknown as WorktreeAutomationService,
    gitlabMerges as unknown as GitLabMergeService,
    { bulkMergeRequests },
    new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      github as unknown as GitHubService,
      undefined,
      undefined,
      undefined,
      gitlab as unknown as GitLabService,
    ),
  );
}

function githubItem(worktreeId: string, number: number) {
  return {
    worktreeId,
    requestKey: JSON.stringify(["GITHUB", "team/repo", number]),
    reviewedHeadSha: HEAD,
    reviewedTargetBranch: "main",
    github: {
      owner: "team",
      name: "repo",
      number,
      method: "SQUASH" as const,
      commitHeadline: `Feature ${number}`,
      commitBody: "",
    },
  };
}

const gitlabItem = {
  worktreeId: "gitlab",
  requestKey: JSON.stringify(["GITLAB", GITLAB, "42", 7]),
  reviewedHeadSha: HEAD,
  reviewedTargetBranch: "main",
  gitlab: {
    projectId: "42",
    iid: 7,
    sha: HEAD,
    squash: true,
    mergeCommitMessage: "GitLab merge",
    moveTicketToDone: true,
  },
};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "aide-bulk-merge-"));
  template = join(directory, "template.db");
  const db = new Database(":memory:");
  try {
    for (const migration of readdirSync("prisma/migrations").sort()) {
      const path = join("prisma/migrations", migration, "migration.sql");
      if (existsSync(path)) db.exec(readFileSync(path, "utf8"));
    }
    await db.backup(template);
  } finally {
    db.close();
  }
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

afterEach(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  vi.resetAllMocks();
  bulkMergeRequests.mockResolvedValue([githubCard, gitlabCard]);
  const path = join(directory, `test-${++databaseCount}.db`);
  await copyFile(template, path);
  prisma = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: path }),
  });
  mock.getPrismaClient.mockResolvedValue(prisma);
  for (const [id, origin] of [
    ["github", "github.com/team/repo"],
    ["gitlab", "gitlab.example.test/team/repo"],
  ] as const) {
    await prisma.agent.create({
      data: {
        id,
        name: id,
        hostname: id,
        version: "1",
        osVersion: "macOS",
        architecture: "arm64",
        capabilitiesJson: "[]",
        secretHash: id,
      },
    });
    await prisma.codebaseRepository.create({
      data: { id, name: id, canonicalOrigin: origin, displayOrigin: origin },
    });
    await prisma.codebase.create({
      data: {
        id,
        agentId: id,
        repositoryId: id,
        folder: `/repos/${id}`,
        observedOrigin: origin,
        defaultBranch: "main",
      },
    });
  }
  for (const [worktreeId, provider, number, branch] of [
    ["first", "github", 1, "feature/first"],
    ["second", "github", 2, "feature/second"],
    ["duplicate", "github", 1, "feature/first"],
    ["gitlab", "gitlab", 7, "feature/gitlab"],
  ] as const) {
    await prisma.worktree.create({
      data: {
        id: worktreeId,
        codebaseId: provider,
        folder: `/worktrees/${worktreeId}`,
        gitDirectory: `/git/${worktreeId}`,
        relativePath: worktreeId,
        branch,
        headSha: HEAD,
      },
    });
    if (provider === "github") {
      await prisma.worktreePullRequest.create({
        data: {
          worktreeId,
          githubId: `PR_${number}`,
          number,
          title: `Feature ${number}`,
          url: `https://github.com/team/repo/pull/${number}`,
          repositoryGithubId: "repo",
          repositoryNameWithOwner: "team/repo",
          repositoryUrl: "https://github.com/team/repo",
          labelsJson: "[]",
          reviewDecision: "APPROVED",
          unresolvedReviewThreadCount: 0,
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          autoMergeEnabled: false,
          viewerCanEnableAutoMerge: true,
          viewerCanDisableAutoMerge: true,
          headRefOid: HEAD,
          headRefName: branch,
          githubCreatedAt: new Date(),
        },
      });
    } else {
      await prisma.worktreeGitLabMergeRequest.create({
        data: {
          worktreeId,
          gitlabId: "MR_7",
          iid: number,
          projectId: "42",
          title: "GitLab feature",
          description: "",
          webUrl: `${GITLAB}/team/repo/-/merge_requests/7`,
          state: "OPENED",
          draft: false,
          sourceBranch: branch,
          targetBranch: "main",
          sha: HEAD,
          authorJson: "{}",
          reviewersJson: "[]",
          labelsJson: "[]",
          detailedMergeStatus: "mergeable",
          mergeWhenPipelineSucceeds: false,
          squashOnMerge: false,
          hasConflicts: false,
          blockingDiscussionsResolved: true,
          gitlabCreatedAt: new Date(),
          gitlabUpdatedAt: new Date(),
        },
      });
    }
  }
  githubMerges.pullRequestMergeOptions.mockImplementation(
    async (_owner, _name, _number, _source, worktreeId) => ({
      canMerge: true,
      headRefOid: HEAD,
      baseRefName: "main",
      worktreeId,
    }),
  );
  githubMerges.mergePullRequest.mockResolvedValue({
    state: "MERGED",
    postMergeError: null,
  });
  githubMerges.bulkMergeFollowUp.mockResolvedValue(null);
  gitlab.getSettings.mockResolvedValue({ configured: true, baseUrl: GITLAB });
  gitlab.mergeRequestState.mockRejectedValue(
    new Error("Unknown merge request"),
  );
  gitlab.mergeProject.mockResolvedValue({ web_url: `${GITLAB}/team/repo` });
  gitlabMerges.options.mockImplementation(
    async (_projectId, _iid, worktreeId) => ({
      canMerge: true,
      sha: HEAD,
      targetBranch: "main",
      worktreeId,
    }),
  );
  gitlabMerges.submit.mockResolvedValue({
    mergeRequest: {
      state: "MERGED",
      sha: HEAD,
      sourceBranch: "feature/gitlab",
      targetBranch: "main",
      sourceProjectId: "42",
    },
    postMergeError: "Jira follow-up could not be scheduled",
  });
  gitlabMerges.bulkMergeFollowUp.mockResolvedValue(null);
});

test("matches Action Center requests across agents before checking readiness and excludes unrelated checkouts", async () => {
  const merge = service();
  const rows = await merge.candidates(actionCenter);
  expect(rows.map((row) => row.worktreeId).sort()).toEqual([
    "duplicate",
    "first",
    "gitlab",
  ]);
  expect(rows.every((row) => row.blockedReason === null)).toBe(true);
  expect(githubMerges.pullRequestMergeOptions).toHaveBeenCalledTimes(2);
  expect(gitlabMerges.options).toHaveBeenCalledOnce();

  await prisma.worktree.update({
    where: { id: "first" },
    data: { missingAt: new Date() },
  });
  bulkMergeRequests.mockResolvedValue([
    {
      ...githubCard,
      canMerge: false,
      mergeBlockedReason: "Required checks are pending.",
    },
    { ...gitlabCard, draft: true, canMerge: false },
  ]);
  expect(await merge.candidates(actionCenter)).toMatchObject([
    { worktreeId: "duplicate", blockedReason: "Required checks are pending." },
    { worktreeId: "gitlab", blockedReason: expect.stringContaining("Draft") },
  ]);
  expect(githubMerges.pullRequestMergeOptions).toHaveBeenCalledTimes(2);
  expect(gitlabMerges.options).toHaveBeenCalledOnce();
  expect(
    (await merge.candidates({})).map((row) => row.worktreeId).sort(),
  ).toEqual(["duplicate", "gitlab", "second"]);
});

test("links newly discovered requests before review without loading Worktrees", async () => {
  const merge = service();
  const pr = await prisma.worktreePullRequest.findFirstOrThrow({
    where: { number: 1 },
  });
  const mr = await prisma.worktreeGitLabMergeRequest.findFirstOrThrow();
  await prisma.worktreePullRequest.deleteMany({ where: { number: 1 } });
  await prisma.worktreeGitLabMergeRequest.deleteMany();
  github.pullRequestsForBranches.mockResolvedValue(
    new Map([
      [
        pr.headRefName,
        {
          ...pr,
          id: pr.githubId,
          sourceOrigin: githubCard.sourceOrigin,
          labels: [],
          createdAt: pr.githubCreatedAt.toISOString(),
        },
      ],
    ]),
  );
  gitlab.mergeRequestState.mockResolvedValue({
    ...mr,
    id: mr.gitlabId,
    sourceProjectId: gitlabCard.sourceProjectId,
    author: {},
    reviewers: [],
    labels: [],
    createdAt: mr.gitlabCreatedAt.toISOString(),
    updatedAt: mr.gitlabUpdatedAt.toISOString(),
  });

  expect(await merge.candidates({})).toMatchObject([{ worktreeId: "second" }]);
  expect(github.pullRequestsForBranches).not.toHaveBeenCalled();
  expect(gitlab.mergeRequestState).not.toHaveBeenCalled();
  for (let open = 0; open < 2; open++) {
    const rows = await merge.candidates(actionCenter);
    expect(rows.map((row) => row.worktreeId).sort()).toEqual([
      "duplicate",
      "first",
      "gitlab",
    ]);
    expect(rows.every((row) => row.blockedReason === null)).toBe(true);
  }
  expect(github.pullRequestsForBranches).toHaveBeenCalledOnce();
  expect(github.pullRequestsForBranches).toHaveBeenCalledWith(
    githubCard.sourceOrigin,
    [githubCard.branch],
    expect.objectContaining({ force: true, allowStaleOnError: false }),
  );
  expect(gitlab.mergeRequestState).toHaveBeenCalledOnce();
  expect(gitlab.mergeRequestState).toHaveBeenCalledWith("42", 7, true);
  const batch = await merge.start({
    ...actionCenter,
    requestId: "new-links",
    items: [githubItem("first", 1), gitlabItem],
  });
  expect(batch.items.map((item) => item.status)).toEqual([
    "PENDING",
    "PENDING",
  ]);
});

test("does not match another fork's branch even with an existing target link", async () => {
  bulkMergeRequests.mockResolvedValue([
    { ...githubCard, sourceOrigin: "github.com/fork/repo" },
    { ...gitlabCard, sourceOrigin: "gitlab.example.test/fork/repo" },
  ]);
  expect(await service().candidates(actionCenter)).toEqual([]);
  expect(github.pullRequestsForBranches).not.toHaveBeenCalled();
  expect(gitlab.mergeRequestState).not.toHaveBeenCalled();
});

test("discards links when a checkout or the provider's source changes during lookup", async () => {
  const pr = await prisma.worktreePullRequest.findFirstOrThrow({
    where: { number: 1 },
  });
  const mr = await prisma.worktreeGitLabMergeRequest.findFirstOrThrow();
  await prisma.worktreePullRequest.deleteMany({ where: { number: 1 } });
  await prisma.worktreeGitLabMergeRequest.deleteMany();
  github.pullRequestsForBranches.mockImplementation(async () => {
    await prisma.worktree.update({
      where: { id: "first" },
      data: { branch: "another" },
    });
    await prisma.worktree.update({
      where: { id: "duplicate" },
      data: { pullRequestLookupAt: new Date() },
    });
    return new Map([
      [pr.headRefName, { ...pr, sourceOrigin: githubCard.sourceOrigin }],
    ]);
  });
  gitlab.mergeRequestState.mockResolvedValue({
    ...mr,
    sourceProjectId: "different-fork",
  });
  expect(await service().candidates(actionCenter)).toEqual([]);
  expect(await prisma.worktreePullRequest.count({ where: { number: 1 } })).toBe(
    0,
  );
  expect(await prisma.worktreeGitLabMergeRequest.count()).toBe(0);
});

test("requires current queue membership and a matching branch, repository and GitLab instance", async () => {
  const merge = service();
  await merge.candidates(actionCenter);
  bulkMergeRequests.mockResolvedValue([
    { ...githubCard, repositoryId: "unrelated" },
    { ...gitlabCard, url: "https://other.test/team/repo/-/merge_requests/7" },
  ]);
  expect(await merge.candidates(actionCenter)).toEqual([]);
  bulkMergeRequests.mockResolvedValue([
    { ...githubCard, branch: "new-source" },
  ]);
  expect(await merge.candidates(actionCenter)).toEqual([]);
  await expect(
    merge.start({
      ...actionCenter,
      requestId: "removed",
      items: [gitlabItem],
    }),
  ).rejects.toThrow("no longer in Action Center");
  expect(await merge.batches(actionCenter)).toEqual([]);
  await expect(
    merge.candidates({ ...actionCenter, appId: "app" }),
  ).rejects.toThrow("all apps and agents");
  await expect(
    merge.batches({ ...actionCenter, agentId: "agent" }),
  ).rejects.toThrow("all apps and agents");
});

test("blocks changed heads during review and skips stale or newly blocked rows at submission", async () => {
  const merge = service();
  bulkMergeRequests.mockResolvedValue([
    { ...githubCard, headSha: "b".repeat(40) },
    {
      ...gitlabCard,
      canMerge: false,
      mergeBlockedReason: "Discovery incomplete",
    },
  ]);
  const rows = await merge.candidates(actionCenter);
  expect(
    rows.find((row) => row.worktreeId === "first")?.blockedReason,
  ).toContain("source commit changed");
  const result = await merge.start({
    ...actionCenter,
    requestId: "changed",
    items: [githubItem("first", 1), gitlabItem],
  });
  expect(result).toMatchObject({
    status: "COMPLETED",
    items: [
      {
        status: "SKIPPED",
        error: expect.stringContaining("source commit changed"),
      },
      { status: "SKIPPED", error: "Discovery incomplete" },
    ],
  });
  await merge.reconcile();
  expect(githubMerges.mergePullRequest).not.toHaveBeenCalled();
  expect(gitlabMerges.submit).not.toHaveBeenCalled();
});

test("rechecks Action Center before dispatching each pending merge", async () => {
  const merge = service();
  const batch = await merge.start({
    ...actionCenter,
    requestId: "eligibility-changed",
    items: [githubItem("first", 1), gitlabItem],
  });
  bulkMergeRequests.mockResolvedValue([
    {
      ...githubCard,
      canMerge: false,
      pipelineStatus: "FAILED",
    },
  ]);
  await merge.reconcile();
  expect(bulkMergeRequests).toHaveBeenCalledWith({
    provider: "GITHUB",
    id: "PR_1",
  });
  expect(bulkMergeRequests).toHaveBeenCalledWith({
    provider: "GITLAB",
    id: "42:7",
  });
  expect(await merge.batch(batch.id)).toMatchObject({
    items: [
      { status: "SKIPPED", error: "The pipeline failed." },
      {
        status: "SKIPPED",
        error: expect.stringContaining("no longer in Action Center"),
      },
    ],
  });
  expect(githubMerges.mergePullRequest).not.toHaveBeenCalled();
  expect(gitlabMerges.submit).not.toHaveBeenCalled();
});

test("keeps Action Center history separate after restart while reserving requests across surfaces", async () => {
  const merge = service();
  const input = {
    ...actionCenter,
    requestId: "action-center",
    items: [githubItem("first", 1), gitlabItem],
  };
  const actionBatch = await merge.start(input);
  await expect(merge.start({ ...input, surface: "WORKTREES" })).rejects.toThrow(
    "different Bulk Merge",
  );
  expect(await merge.batches({})).toEqual([]);
  const globalBatch = await merge.start({
    requestId: "worktrees",
    items: [githubItem("duplicate", 1), githubItem("second", 2)],
  });
  expect(globalBatch.items.map(({ status }) => status)).toEqual([
    "SKIPPED",
    "PENDING",
  ]);
  const restart = service();
  expect(await restart.batches(actionCenter)).toEqual([actionBatch]);
  expect(await restart.batches({ surface: "WORKTREES" })).toEqual([
    globalBatch,
  ]);
  await restart.reconcile();
  bulkMergeRequests.mockResolvedValue([]);
  expect(await restart.batches(actionCenter)).toMatchObject([
    { id: actionBatch.id, surface: "ACTION_CENTER", status: "COMPLETED" },
  ]);
  expect(await restart.batches({})).toMatchObject([
    { id: globalBatch.id, surface: "WORKTREES", status: "COMPLETED" },
  ]);
  expect((await restart.start(input)).id).toBe(actionBatch.id);
  expect(githubMerges.mergePullRequest).toHaveBeenCalledTimes(2);
  expect(gitlabMerges.submit).toHaveBeenCalledOnce();
  expect(githubMerges.mergePullRequest).toHaveBeenCalledWith(
    expect.objectContaining({ worktreeId: "first" }),
    "WORKTREE_AUTOMATION",
    expect.objectContaining({ requireActionCenterReadiness: true }),
  );
  expect(gitlabMerges.submit.mock.calls[0]?.[1]).toMatchObject({
    requireActionCenterReadiness: true,
  });
  expect(githubMerges.mergePullRequest).toHaveBeenCalledWith(
    expect.objectContaining({ worktreeId: "second" }),
    "WORKTREE_AUTOMATION",
    expect.not.objectContaining({ requireActionCenterReadiness: true }),
  );
});

test("checks scope and persists one ordered, idempotent set of settings", async () => {
  const merge = service();
  await expect(
    merge.start({
      requestId: "duplicate",
      items: [githubItem("first", 1), githubItem("duplicate", 1)],
    }),
  ).rejects.toThrow("one worktree per");
  await expect(
    merge.start({
      requestId: "scope",
      agentId: "gitlab",
      items: [githubItem("first", 1)],
    }),
  ).rejects.toThrow("scope");
  const input = {
    requestId: "ordered",
    items: [githubItem("first", 1), gitlabItem],
  };
  const batch = await merge.start(input);
  expect((await service().start(input)).id).toBe(batch.id);
  await expect(
    merge.start({ ...input, items: [...input.items].reverse() }),
  ).rejects.toThrow("different Bulk Merge");
  await merge.reconcile();
  expect(
    githubMerges.mergePullRequest.mock.invocationCallOrder[0],
  ).toBeLessThan(gitlabMerges.submit.mock.invocationCallOrder[0]!);
  expect(githubMerges.mergePullRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "SQUASH",
      commitHeadline: "Feature 1",
      worktreeId: "first",
    }),
    "WORKTREE_AUTOMATION",
    expect.objectContaining({
      itemId: batch.items[0]?.id,
      headSha: HEAD,
      targetBranch: "main",
    }),
  );
  expect(gitlabMerges.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      squash: true,
      mergeCommitMessage: "GitLab merge",
      moveTicketToDone: true,
      autoMerge: false,
      autoSync: false,
    }),
    expect.objectContaining({
      instanceUrl: GITLAB,
      headSha: HEAD,
      targetBranch: "main",
    }),
  );
  await prisma.worktree.delete({ where: { id: "first" } });
  expect(await merge.batch(batch.id)).toMatchObject({
    status: "COMPLETED",
    items: [
      { status: "MERGED", worktreeId: "first", requestTitle: "Feature 1" },
      {
        status: "MERGED",
        postMergeError: "Jira follow-up could not be scheduled",
      },
    ],
  });
});

test("skips a stale reviewed row and still merges the next request targeting main", async () => {
  const merge = service();
  const batch = await merge.start({
    requestId: "stale",
    items: [githubItem("first", 1), githubItem("second", 2)],
  });
  githubMerges.pullRequestMergeOptions.mockResolvedValueOnce({
    canMerge: true,
    headRefOid: HEAD,
    baseRefName: "release",
    worktreeId: "first",
  });
  await merge.reconcile();
  expect(githubMerges.mergePullRequest).toHaveBeenCalledTimes(1);
  expect(githubMerges.mergePullRequest).toHaveBeenCalledWith(
    expect.objectContaining({ number: 2 }),
    "WORKTREE_AUTOMATION",
    expect.anything(),
  );
  expect(await merge.batch(batch.id)).toMatchObject({
    status: "COMPLETED",
    items: [
      {
        status: "SKIPPED",
        error: expect.stringContaining("target branch changed"),
      },
      { status: "MERGED" },
    ],
  });
});

test("recovers a lost provider response after restart without replaying and reports late follow-up warnings", async () => {
  const merge = service();
  const batch = await merge.start({
    requestId: "lost-response",
    items: [githubItem("first", 1), githubItem("second", 2)],
  });
  githubMerges.mergePullRequest.mockImplementationOnce(() =>
    withMergeReservation(
      "github.com/team/repo",
      "feature/first",
      async (reservation) => {
        await reservation.markSubmitted();
        throw Object.assign(new Error("Response lost"), {
          mergeOutcomeUnknown: true,
        });
      },
      { provider: "GITHUB", owner: "Team", name: "Repo", number: 1 },
    ),
  );
  const remote = {
    headRefOid: HEAD,
    headRefName: "feature/first",
    headRepositoryNameWithOwner: "team/repo",
    baseRefName: "main",
  };
  github.pullRequestAutomationState.mockResolvedValueOnce({
    ...remote,
    state: "OPEN",
  });
  await merge.reconcile();
  expect(await merge.batch(batch.id)).toMatchObject({
    status: "ACTIVE",
    items: [{ status: "SUBMITTING" }, { status: "PENDING" }],
  });
  const reservation = await prisma.operationHolder.findFirstOrThrow({
    where: { ownerKind: "MERGE_SUBMISSION", state: "HELD" },
  });
  github.pullRequestAutomationState.mockResolvedValueOnce({
    ...remote,
    state: "MERGED",
  });
  githubMerges.bulkMergeFollowUp.mockResolvedValueOnce({
    state: "POST_MERGE",
    lastError: null,
  });
  const restarted = service();
  await restarted.reconcile();
  await expect(
    prisma.operationHolder.findUnique({ where: { id: reservation.id } }),
  ).resolves.toMatchObject({ state: "RELEASED" });
  expect(await restarted.batch(batch.id)).toMatchObject({
    status: "ACTIVE",
    items: [
      { status: "MERGED", finishedAt: null },
      { status: "MERGED", finishedAt: expect.any(String) },
    ],
  });
  expect(
    githubMerges.mergePullRequest.mock.calls.map(([input]) => input.number),
  ).toEqual([1, 2]);
  githubMerges.bulkMergeFollowUp.mockResolvedValueOnce({
    state: "ACTION_REQUIRED",
    lastError: "Could not switch checkout",
  });
  await restarted.reconcile();
  expect(await restarted.batch(batch.id)).toMatchObject({
    status: "COMPLETED",
    items: [
      { status: "MERGED", postMergeError: "Could not switch checkout" },
      { status: "MERGED" },
    ],
  });
});

test.each([
  { status: "SUBMITTING", iid: 7 },
  { status: "SUBMITTING", iid: 8 },
  { status: "MERGED", iid: 7 },
])(
  "releases a GitLab reservation for a $status row only when the request matches (IID $iid)",
  async ({ status, iid }) => {
    const merge = service();
    const batch = await merge.start({
      requestId: "gitlab-lost-response",
      items: [gitlabItem],
    });
    const unknown = Object.assign(new Error("Response lost"), {
      mergeOutcomeUnknown: true,
    });
    await expect(
      withMergeReservation(
        "gitlab.example.test/team/repo",
        "feature/gitlab",
        async (reservation) => {
          await reservation.markSubmitted();
          throw unknown;
        },
        { provider: "GITLAB", projectId: "42", iid },
      ),
    ).rejects.toBe(unknown);
    await prisma.worktreeMergeItem.update({
      where: { id: batch.items[0]!.id },
      data: { status, startedAt: new Date() },
    });
    gitlab.mergeRequestState.mockResolvedValueOnce({
      state: "MERGED",
      sha: HEAD,
      sourceBranch: "feature/gitlab",
      targetBranch: "main",
      sourceProjectId: "42",
    });
    const reservation = await prisma.operationHolder.findFirstOrThrow({
      where: { ownerKind: "MERGE_SUBMISSION", state: "HELD" },
    });
    await merge.reconcile();
    expect(gitlabMerges.submit).not.toHaveBeenCalled();
    expect(await merge.batch(batch.id)).toMatchObject({
      status: "COMPLETED",
      items: [{ status: "MERGED" }],
    });
    await expect(
      prisma.operationHolder.findUnique({ where: { id: reservation.id } }),
    ).resolves.toMatchObject({ state: iid === 7 ? "RELEASED" : "HELD" });
  },
);

test("does not retry an unconfirmed submission once its observation window expires", async () => {
  const merge = service();
  const batch = await merge.start({
    requestId: "unknown",
    items: [githubItem("first", 1)],
  });
  await prisma.worktreeMergeItem.update({
    where: { id: batch.items[0]!.id },
    data: { status: "SUBMITTING", startedAt: new Date(Date.now() - 121_000) },
  });
  github.pullRequestAutomationState.mockResolvedValue({ state: "OPEN" });
  await merge.reconcile();
  expect(githubMerges.mergePullRequest).not.toHaveBeenCalled();
  expect(await merge.batch(batch.id)).toMatchObject({
    status: "COMPLETED",
    items: [
      {
        status: "ATTENTION_REQUIRED",
        error: expect.stringContaining("could not be confirmed"),
      },
    ],
  });
});

test("reserves one pending row per request across concurrent scopes", async () => {
  const merge = service();
  const results = await Promise.all([
    merge.start({ requestId: "global", items: [githubItem("first", 1)] }),
    service().start({
      requestId: "focused",
      agentId: "github",
      items: [githubItem("duplicate", 1)],
    }),
  ]);
  expect(results.map((batch) => batch.items[0]?.status).sort()).toEqual([
    "PENDING",
    "SKIPPED",
  ]);
  expect(
    (await merge.candidates({ agentId: "github" }))
      .filter(({ requestNumber }) => requestNumber === 1)
      .map(({ blockedReason }) => blockedReason),
  ).toEqual([
    "A Bulk Merge submission already owns this request.",
    "A Bulk Merge submission already owns this request.",
  ]);
  await merge.reconcile();
  expect(githubMerges.mergePullRequest).toHaveBeenCalledTimes(1);
});

test("skips a duplicate already queued while an earlier submission was uncertain", async () => {
  const merge = service();
  const earlier = await merge.start({
    requestId: "earlier",
    items: [githubItem("first", 1)],
  });
  const later = await merge.start({
    requestId: "later",
    items: [githubItem("duplicate", 1)],
  });
  const now = Date.now();
  await prisma.worktreeMergeBatch.update({
    where: { id: earlier.id },
    data: { createdAt: new Date(now - 200_000) },
  });
  await prisma.worktreeMergeItem.update({
    where: { id: earlier.items[0]!.id },
    data: { status: "SUBMITTING", startedAt: new Date(now - 130_000) },
  });
  await prisma.worktreeMergeBatch.update({
    where: { id: later.id },
    data: {
      status: "ACTIVE",
      createdAt: new Date(now - 100_000),
      finishedAt: null,
    },
  });
  await prisma.worktreeMergeItem.update({
    where: { id: later.items[0]!.id },
    data: { status: "PENDING", finishedAt: null, error: null },
  });
  github.pullRequestAutomationState.mockResolvedValue({ state: "OPEN" });
  await merge.reconcile();
  expect(githubMerges.mergePullRequest).not.toHaveBeenCalled();
  expect((await merge.batch(earlier.id))?.items[0]?.status).toBe(
    "ATTENTION_REQUIRED",
  );
  expect((await merge.batch(later.id))?.items[0]?.status).toBe("SKIPPED");
});
