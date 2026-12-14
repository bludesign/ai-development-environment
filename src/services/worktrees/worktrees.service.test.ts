import { SETTLED_AGENT_JOB_WHERE } from "@/services/agent-control/job-cleanup";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

import type { AgentControlService } from "@/services/agent-control";
import { OPERATION_RESOURCES_CAPABILITY } from "@ai-development-environment/agent-contract/operation-resources";
import { CODEBASE_DEFAULT_BRANCHES_CAPABILITY } from "@ai-development-environment/agent-contract/codebases";
import { IOS_BUILD_JOB_KIND } from "@ai-development-environment/agent-contract/builds";
import {
  WORKTREE_BRANCH_JOB_KIND,
  WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
  WORKTREE_COMMIT_JOB_KIND,
  WORKTREE_AUTO_SYNC_JOB_KIND,
  WORKTREE_DIFF_ASSET_JOB_KIND,
  WORKTREE_GIT_INSPECT_JOB_KIND,
  WORKTREE_MOVE_CHECKOUT_JOB_KIND,
  WORKTREE_MOVE_PUSH_JOB_KIND,
  WORKTREE_OPERATION_JOB_KIND,
  WORKTREE_PREPARATION_JOB_KIND,
} from "@ai-development-environment/agent-contract/worktrees";
import {
  agentEventBus,
  agentJobChangedTopic,
  WORKTREE_CHANGED_TOPIC,
} from "@/services/agent-control";
import type { GitHubService } from "@/services/github";
import type { GitLabService } from "@/services/gitlab";
import type { JiraService } from "@/services/jira";
import type { NotificationsService } from "@/services/notifications";
import { CodebaseBusyError } from "@/lib/codebase-busy";

import { WorktreesService, worktreeDisplayPath } from "./worktrees.service";

function service(control?: AgentControlService) {
  control ??= {
    registerCompletionHandler: vi.fn(),
  } as unknown as AgentControlService;
  const jira = {} as JiraService;
  const github = {} as GitHubService;
  return new WorktreesService(
    control,
    jira,
    github,
    undefined,
    undefined,
    pipelineStatus,
  );
}

const pipelineStatus = {
  snapshot: vi.fn().mockResolvedValue(null),
  snapshots: vi.fn().mockResolvedValue([]),
} as never;

function report(complete = true) {
  return {
    codebaseId: "codebase-1",
    complete,
    defaultBranch: "main",
    localBranches: ["feature/AIDE-24", "main"],
    remoteBranches: ["main", "release"],
    fetchedAt: new Date(1).toISOString(),
    fetchAttemptedAt: new Date(2).toISOString(),
    fetchError: null,
    worktrees: [
      {
        gitDirectory: "/repo/.git",
        folder: "/repo",
        relativePath: ".",
        primary: true,
        branch: "feature/AIDE-24",
        headSha: "abc",
        upstream: "origin/feature/AIDE-24",
        ahead: 0,
        behind: 0,
        syncState: "IN_SYNC" as const,
        baseAhead: 1,
        baseBehind: 0,
        availability: "AVAILABLE" as const,
        error: null,
        checkedAt: new Date(3).toISOString(),
      },
    ],
  };
}

function githubPullRequest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "pull-request-1",
    number: 24,
    title: "Persist pull requests",
    url: "https://github.com/acme/widgets/pull/24",
    repositoryGithubId: "repository-github-1",
    repositoryNameWithOwner: "acme/widgets",
    repositoryUrl: "https://github.com/acme/widgets",
    labels: ["ready"],
    jiraKey: "AIDE-24",
    pipelineStatus: "SUCCESS",
    pipelineRevision: 1,
    pipelines: [],
    reviewDecision: "APPROVED",
    unresolvedReviewThreadCount: 0,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeEnabled: false,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    headRefOid: "head-2",
    headRefName: "feature/AIDE-24",
    worktreeId: null,
    worktreeHighlightColor: null,
    createdAt: new Date(3).toISOString(),
    ...overrides,
  };
}

function storedWorktreeRecord() {
  return {
    id: "worktree-1",
    codebaseId: "codebase-1",
    folder: "/repo-feature",
    branch: "feature/AIDE-24",
    baseBranchOverride: null,
    missingAt: null,
    tags: [],
    builds: [],
    pullRequest: {
      worktreeId: "worktree-1",
      githubId: "pull-request-1",
      number: 24,
      title: "Persist pull requests",
      url: "https://github.com/acme/widgets/pull/24",
      repositoryGithubId: "repository-github-1",
      repositoryNameWithOwner: "acme/widgets",
      repositoryUrl: "https://github.com/acme/widgets",
      labelsJson: JSON.stringify(["ready"]),
      jiraKey: "AIDE-24",
      reviewDecision: "APPROVED",
      unresolvedReviewThreadCount: 0,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      autoMergeEnabled: false,
      viewerCanEnableAutoMerge: true,
      viewerCanDisableAutoMerge: false,
      headRefOid: "head-2",
      headRefName: "feature/AIDE-24",
      githubCreatedAt: new Date("2026-07-01T00:00:00.000Z"),
      createdAt: new Date("2026-07-01T00:00:00.000Z"),
      updatedAt: new Date("2026-07-01T00:00:00.000Z"),
    },
    codebase: {
      defaultBranch: "main",
      jobs: [],
      agent: { baseRepoDirectory: null },
      repository: {
        canonicalOrigin: "github.com/acme/widgets",
        jiraBranchRegex: null,
      },
    },
  };
}

function autoSyncWorktreeRecord() {
  return {
    id: "worktree-1",
    codebaseId: "codebase-1",
    folder: "/repo",
    gitDirectory: "/repo/.git",
    baseBranchOverride: null,
    missingAt: null,
    availability: "AVAILABLE",
    codebase: {
      agentId: "agent-1",
      defaultBranch: "main",
      agent: {
        lastSeenAt: new Date(),
        disconnectedAt: null,
        capabilitiesJson: JSON.stringify([WORKTREE_AUTO_SYNC_JOB_KIND]),
      },
      repository: { canonicalOrigin: "github.com/openai/codex" },
    },
  };
}

describe("WorktreesService", () => {
  beforeEach(() => vi.clearAllMocks());

  test("dispatches a reviewed primary switch idempotently and rejects changed checkout identity", async () => {
    const payload = {
      codebaseId: "codebase-1",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      expectedOrigin: "github.com/openai/codex",
      expectedBranch: "feature/reviewed",
      expectedHeadSha: "a".repeat(40),
      branch: "main",
      mergeCommitSha: "b".repeat(40),
    };
    const runnable = {
      id: "worktree-1",
      ...payload,
      primary: true,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        agentId: "agent-1",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify([
            WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
            OPERATION_RESOURCES_CAPABILITY,
          ]),
        },
        repository: { canonicalOrigin: payload.expectedOrigin },
      },
    };
    getPrismaClient.mockResolvedValue({
      worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "switch-job" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService;
    const worktrees = service(control);
    const input = {
      ...payload,
      worktreeId: "worktree-1",
      requestId: "merge-1",
    };
    await expect(worktrees.postMergeSwitch(input)).resolves.toEqual({
      id: "switch-job",
    });
    expect(createJob).toHaveBeenCalledWith({
      agentId: "agent-1",
      codebaseId: "codebase-1",
      worktreeId: "worktree-1",
      kind: WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
      payload,
      idempotencyKey: "worktree:post-merge-switch:merge-1:worktree-1",
      timeoutSeconds: 180,
    });
    for (const mismatch of [
      { folder: "/different" },
      { gitDirectory: "/different/.git" },
      { expectedOrigin: "github.com/another/repo" },
    ]) {
      await expect(
        worktrees.postMergeSwitch({ ...input, ...mismatch }),
      ).rejects.toThrow("identity changed");
    }
    runnable.primary = false;
    await expect(worktrees.postMergeSwitch(input)).rejects.toThrow(
      "identity changed",
    );
    expect(createJob).toHaveBeenCalledOnce();
  });

  test("classifies current default branches and derives maintenance pauses independently of their base", () => {
    const original = storedWorktreeRecord();
    const record = {
      ...original,
      branch: "release/1",
      baseBranchOverride: "develop",
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      hasConflicts: false,
      rebaseInProgress: false,
      pushStatus: "BEHIND",
      availability: "AVAILABLE",
      codebase: {
        ...original.codebase,
        availability: "AVAILABLE",
        remoteBranchesJson: '["main","release/1"]',
        agent: {
          ...original.codebase.agent,
          capabilitiesJson: JSON.stringify([
            CODEBASE_DEFAULT_BRANCHES_CAPABILITY,
          ]),
          lastSeenAt: new Date(),
          disconnectedAt: null,
        },
        repository: {
          ...original.codebase.repository,
          keepBaseBranchUpToDate: true,
          defaultBranchPatternsJson: '["release/*"]',
        },
      },
    };
    const view = () =>
      (
        service() as unknown as {
          view(value: typeof record): {
            isDefaultBranch: boolean;
            defaultBranchUpdateEnabled: boolean;
            defaultBranchUpdatePaused: boolean;
          };
        }
      ).view(record);
    expect(view()).toMatchObject({
      isDefaultBranch: true,
      defaultBranchUpdateEnabled: true,
      defaultBranchUpdatePaused: false,
    });
    record.hasUnstagedChanges = true;
    expect(view().defaultBranchUpdatePaused).toBe(true);
    record.hasUnstagedChanges = false;
    expect(view().defaultBranchUpdatePaused).toBe(false);
    record.pushStatus = "DIVERGED";
    expect(view().defaultBranchUpdatePaused).toBe(true);
    record.pushStatus = "BEHIND";
    record.codebase.remoteBranchesJson = '["main"]';
    expect(view().defaultBranchUpdatePaused).toBe(true);
    record.branch = "feature/new";
    expect(view()).toMatchObject({
      isDefaultBranch: false,
      defaultBranchUpdateEnabled: false,
      defaultBranchUpdatePaused: false,
    });
    record.branch = "main";
    expect(view().isDefaultBranch).toBe(true);
    record.codebase.agent.capabilitiesJson = "[]";
    expect(view().defaultBranchUpdateEnabled).toBe(false);
  });

  test("keeps overview codebases ordered by repository and checkout when branches change", async () => {
    const original = storedWorktreeRecord();
    const repository = {
      ...original.codebase.repository,
      id: "repository-1",
      name: "universal-search",
    };
    const agent = {
      ...original.codebase.agent,
      id: "agent-1",
      name: "Server-5",
    };
    const row = (
      id: string,
      codebaseId: string,
      folder: string,
      branch: string,
      repo = repository,
    ) => ({
      ...original,
      id,
      codebaseId,
      branch,
      folder: `${folder}/${id}`,
      pullRequest: null,
      codebase: {
        ...original.codebase,
        id: codebaseId,
        folder,
        agent,
        repository: repo,
      },
    });
    const checkoutA = row("a-main", "codebase-z", "/repos/a", "main");
    const checkoutAFeature = row(
      "a-feature",
      "codebase-z",
      "/repos/a",
      "feature/b",
    );
    const checkoutB = row("b-main", "codebase-a", "/repos/b", "feature/a");
    const sameNameRepository = row(
      "other-main",
      "codebase-other",
      "/repos/0",
      "main",
      { ...repository, id: "repository-2" },
    );
    const ios = row("ios-main", "codebase-ios", "/repos/ios", "main", {
      ...repository,
      id: "repository-0",
      name: "universal-search-ios",
    });
    const findMany = vi.fn();
    getPrismaClient.mockResolvedValue({
      worktree: {
        deleteMany: vi.fn(),
        findMany,
        count: vi.fn().mockResolvedValue(0),
      },
      worktreeTag: { findMany: vi.fn().mockResolvedValue([]) },
      worktreeSettings: {
        upsert: vi.fn().mockResolvedValue({ editorVariant: "CODE" }),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      worktreeMove: { findMany: vi.fn().mockResolvedValue([]) },
      workflow: { findMany: vi.fn().mockResolvedValue([]) },
    });
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {
        storedSummaries: vi.fn().mockResolvedValue(new Map()),
      } as unknown as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
    );

    for (const branch of ["main", "feature/0", "main"]) {
      checkoutA.branch = branch;
      // A branch change can alter the query's first-seen codebase order.
      const records =
        branch === "main"
          ? [checkoutB, checkoutAFeature, checkoutA, sameNameRepository, ios]
          : [checkoutA, checkoutB, checkoutAFeature, sameNameRepository, ios];
      findMany.mockResolvedValue(records);
      const overview = await worktrees.overview(undefined, undefined, true);
      const codebases = overview.agents[0]!.codebases;
      expect(codebases.map((group) => group.codebase.id)).toEqual([
        "codebase-z",
        "codebase-a",
        "codebase-other",
        "codebase-ios",
      ]);
      expect(codebases[0]!.worktrees.map((worktree) => worktree.id)).toEqual(
        branch === "main" ? ["a-feature", "a-main"] : ["a-main", "a-feature"],
      );
      expect(
        codebases[0]!.worktrees.find((worktree) => worktree.id === "a-main")!
          .isDefaultBranch,
      ).toBe(branch === "main");
    }
  });

  test("notifies after a successful new worktree projection with a worktree link", async () => {
    let complete: ((job: Record<string, unknown>) => Promise<void>) | undefined;
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) => {
        if (kind === WORKTREE_BRANCH_JOB_KIND) complete = handler;
      }),
    } as unknown as AgentControlService;
    const notification = { id: "notification-created" };
    const notifications = {
      recordInTransaction: vi.fn().mockResolvedValue(notification),
      created: vi.fn(),
    };
    const tx = {
      codebase: {
        findUnique: vi.fn().mockResolvedValue({ localBranchesJson: "[]" }),
        update: vi.fn(),
      },
      worktree: {
        upsert: vi.fn().mockResolvedValue({
          id: "new-worktree",
          highlightColor: "amber",
          initialHighlightApplied: true,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    getPrismaClient.mockResolvedValue({
      $transaction: vi.fn((callback) => callback(tx)),
    });
    new WorktreesService(
      control,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
      undefined,
      notifications as unknown as NotificationsService,
    );
    const job = {
      codebaseId: "codebase-1",
      worktreeId: null,
      status: "SUCCEEDED",
      resultJson: JSON.stringify({
        worktree: report().worktrees[0],
        baseBranch: "main",
      }),
    };
    await complete!(job);
    expect(notifications.recordInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        dedupeKey: "worktree-created:new-worktree",
        typeKey: "WORKTREE_CREATED",
        href: "/dashboard/worktrees/new-worktree",
        worktreeId: "new-worktree",
        highlightColor: "amber",
      }),
    );
    expect(notifications.created).toHaveBeenCalledWith(notification);
    notifications.recordInTransaction.mockClear();
    await complete!({ ...job, worktreeId: "existing-worktree" });
    await complete!({ ...job, status: "FAILED" });
    expect(notifications.recordInTransaction).not.toHaveBeenCalled();
  });

  test("projects a branch rename without replacing the worktree or its base branch", async () => {
    let complete: ((job: Record<string, unknown>) => Promise<void>) | undefined;
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) => {
        if (kind === WORKTREE_BRANCH_JOB_KIND) complete = handler;
      }),
    } as unknown as AgentControlService;
    const inventory = report();
    const original = inventory.worktrees[0]!;
    const item = { ...original, branch: "feature/AIDE-42" };
    const localBranchesJson = JSON.stringify([item.branch, "main"]);
    const tx = {
      codebase: {
        findUniqueOrThrow: vi
          .fn()
          .mockResolvedValueOnce({
            localBranchesJson: JSON.stringify(inventory.localBranches),
          })
          .mockResolvedValue({ localBranchesJson }),
        update: vi.fn(),
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValue({ count: 0 }),
      },
      worktree: {
        findFirst: vi.fn().mockResolvedValue({ id: "worktree-1" }),
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValue({ count: 0 }),
      },
      worktreePullRequest: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      worktreeGitLabMergeRequest: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    getPrismaClient.mockResolvedValue({
      $transaction: vi.fn((callback) => callback(tx)),
    });
    service(control);
    const job = {
      codebaseId: "codebase-1",
      worktreeId: "worktree-1",
      status: "SUCCEEDED",
      resultJson: JSON.stringify({
        worktree: item,
        renamedFrom: original.branch,
      }),
    };

    await complete!(job);
    await complete!(job);

    const { where, data } = tx.worktree.updateMany.mock.calls[0]![0];
    expect(where).toMatchObject({
      id: "worktree-1",
      gitDirectory: item.gitDirectory,
    });
    expect(data).toMatchObject({
      branch: item.branch,
    });
    expect(data).not.toHaveProperty("baseBranchOverride");
    expect(tx.codebase.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "codebase-1" },
      data: { localBranchesJson },
    });
    expect(tx.codebase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "codebase-1",
          folder: item.folder,
          OR: [
            { lastCheckedAt: null },
            { lastCheckedAt: { lt: new Date(item.checkedAt) } },
          ],
        },
        data: expect.objectContaining({
          branch: item.branch,
          lastCheckedAt: new Date(item.checkedAt),
        }),
      }),
    );
  });

  test("reconciles a watched rename without resetting the new branch's associations", async () => {
    let complete: ((job: Record<string, unknown>) => Promise<void>) | undefined;
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) => {
        if (kind === WORKTREE_BRANCH_JOB_KIND) complete = handler;
      }),
    } as unknown as AgentControlService;
    const inventory = report();
    const original = inventory.worktrees[0]!;
    const item = { ...original, branch: "feature/AIDE-42" };
    const worktreeId = "worktree-1";
    const tx = {
      codebase: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          localBranchesJson: JSON.stringify(inventory.localBranches),
        }),
        update: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      worktree: {
        findFirst: vi.fn().mockResolvedValue({ id: worktreeId }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      worktreePullRequest: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      worktreeGitLabMergeRequest: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    getPrismaClient.mockResolvedValue({
      $transaction: vi.fn((callback) => callback(tx)),
    });
    service(control);

    await complete!({
      codebaseId: inventory.codebaseId,
      worktreeId,
      status: "SUCCEEDED",
      resultJson: JSON.stringify({
        worktree: item,
        renamedFrom: original.branch,
      }),
    });

    const identity = {
      id: worktreeId,
      codebaseId: inventory.codebaseId,
      folder: item.folder,
      gitDirectory: item.gitDirectory,
      missingAt: null,
    };
    expect(tx.worktree.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          ...identity,
          OR: [
            { lastCheckedAt: null },
            { lastCheckedAt: { lt: new Date(item.checkedAt) } },
          ],
        },
      }),
    );
    expect(tx.worktree.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { ...identity, branch: item.branch },
      select: { id: true },
    });
    expect(tx.worktree.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        ...identity,
        branch: item.branch,
        pullRequestLookupBranch: { not: item.branch },
      },
      data: {
        pullRequestLookupOrigin: null,
        pullRequestLookupBranch: null,
        pullRequestLookupAt: null,
      },
    });
    expect(tx.worktreePullRequest.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { worktreeId, headRefName: { not: item.branch } },
    });
    expect(
      tx.worktreeGitLabMergeRequest.deleteMany,
    ).toHaveBeenCalledExactlyOnceWith({
      where: { worktreeId, sourceBranch: { not: item.branch } },
    });
    expect(tx.codebase.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: inventory.codebaseId },
      data: { localBranchesJson: JSON.stringify([item.branch, "main"]) },
    });
  });

  test("rejects inventory scans started before a successful worktree deletion", async () => {
    const registerCompletionHandler = vi.fn();
    const worktrees = service({
      registerCompletionHandler,
    } as unknown as AgentControlService);
    const complete = registerCompletionHandler.mock.calls.find(
      ([kind]) => kind === "worktree.delete",
    )![1];
    const deletedAt = new Date(20);
    const codebase = {
      id: "codebase-1",
      agentId: "agent-1",
      worktreeInventoryObservedAt: null,
    };
    const updateMany = vi.fn(({ data }) => Object.assign(codebase, data));
    const transaction = vi.fn((operations) => Promise.all(operations));
    getPrismaClient.mockResolvedValue({
      codebase: { findUnique: vi.fn().mockResolvedValue(codebase), updateMany },
      worktree: {
        findUnique: vi.fn().mockResolvedValue({ codebaseId: codebase.id }),
        deleteMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
      },
      $transaction: transaction,
    });
    await complete({
      id: "delete-job",
      worktreeId: "deleted-worktree",
      status: "SUCCEEDED",
      payloadJson: JSON.stringify({ moveId: null }),
      resultJson: JSON.stringify({ deleted: true, deletedAt }),
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: codebase.id,
        OR: [
          { lastWorktreeDeletedAt: null },
          { lastWorktreeDeletedAt: { lt: deletedAt } },
        ],
      },
      data: { lastWorktreeDeletedAt: deletedAt },
    });
    await worktrees.report(codebase.agentId, [
      report(),
      { ...report(), observedAt: new Date(10).toISOString() },
      { ...report(), observedAt: deletedAt.toISOString() },
    ]);
    expect(transaction).toHaveBeenCalledOnce();
  });

  test("removes a deleted worktree even when Xcode cleanup or its warning delivery fails", async () => {
    let complete: ((job: Record<string, unknown>) => Promise<void>) | undefined;
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) => {
        if (kind === "worktree.delete") complete = handler;
      }),
    } as unknown as AgentControlService;
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const notifications = {
      recordInTransaction: vi
        .fn()
        .mockRejectedValue(new Error("notification unavailable")),
      created: vi.fn(),
    };
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue({
          codebaseId: "codebase-1",
          branch: "feature/test",
          highlightColor: "amber",
        }),
        deleteMany,
      },
      $transaction: vi.fn((input) =>
        Array.isArray(input) ? Promise.all(input) : input({}),
      ),
    });
    new WorktreesService(
      control,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
      undefined,
      notifications as unknown as NotificationsService,
    );
    await complete!({
      id: "delete-job",
      worktreeId: "deleted-worktree",
      status: "SUCCEEDED",
      error: null,
      payloadJson: JSON.stringify({ moveId: null }),
      resultJson: JSON.stringify({
        deleted: true,
        buildDataCleanup: {
          warnings: ["Permission denied removing DerivedData"],
        },
      }),
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: "deleted-worktree" },
    });
    expect(notifications.recordInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        typeKey: "WORKTREE_CLEANUP_FAILED",
        href: "/dashboard/jobs/delete-job",
        body: expect.stringContaining("Permission denied"),
      }),
    );
  });

  test("shows an active job only for a Git operation on that worktree", () => {
    const record = storedWorktreeRecord();
    const view = (jobs: Array<Record<string, unknown>>) => {
      record.codebase.jobs = jobs as never[];
      return (
        service() as unknown as {
          view(value: typeof record): { activeJob: { id: string } | null };
        }
      ).view(record).activeJob;
    };
    const job = (overrides: Record<string, unknown>) => ({
      id: "job-1",
      kind: WORKTREE_OPERATION_JOB_KIND,
      worktreeId: "worktree-1",
      payloadJson: JSON.stringify({ operation: "PUSH" }),
      ...overrides,
    });

    expect(view([job({})])).toMatchObject({ id: "job-1" });
    expect(view([job({ worktreeId: "worktree-2" })])).toBeNull();
    expect(view([job({ kind: "command.run" })])).toBeNull();
    expect(view([job({ kind: WORKTREE_DIFF_ASSET_JOB_KIND })])).toBeNull();
    expect(
      view([
        job({ payloadJson: JSON.stringify({ operation: "OPEN_EDITOR" }) }),
      ]),
    ).toBeNull();
  });

  test("projects only each worktree's execution blockers while preserving artifact activity", () => {
    const source = storedWorktreeRecord();
    const descriptor = (gitDirectory: string) =>
      JSON.stringify({
        version: 1,
        resources: [
          {
            kind: "WORKTREE",
            key: `agent-1:worktree:${gitDirectory}`,
            mode: "BUILD",
            agentId: "agent-1",
            codebaseId: "codebase-1",
          },
        ],
      });
    const own = {
      id: "own-build",
      kind: IOS_BUILD_JOB_KIND,
      status: "RUNNING",
      codebaseId: "codebase-1",
      worktreeId: "worktree-1",
      payloadJson: "{}",
      operationResourcesJson: descriptor("/repo/.git"),
    };
    const sibling = {
      ...own,
      id: "sibling-build",
      worktreeId: "worktree-2",
      operationResourcesJson: descriptor("/repo/.git/worktrees/sibling"),
    };
    const record = {
      ...source,
      codebaseId: "codebase-1",
      gitDirectory: "/repo/.git",
      codebase: {
        ...source.codebase,
        agentId: "agent-1",
        agent: {
          ...source.codebase.agent,
          id: "agent-1",
          capabilitiesJson: JSON.stringify([OPERATION_RESOURCES_CAPABILITY]),
        },
        jobs: [own, sibling],
      },
    };
    const project = (value: unknown) =>
      (
        service() as unknown as {
          view(value: unknown): {
            blockingJob: { id: string } | null;
            activeJobs: Array<{ id: string }>;
          };
        }
      ).view(value);
    expect(project(record).blockingJob?.id).toBe("own-build");
    expect(project(record).activeJobs.map(({ id }) => id)).toEqual([
      "own-build",
    ]);
    expect(
      project({
        ...record,
        id: "worktree-2",
        gitDirectory: "/repo/.git/worktrees/sibling",
      }).blockingJob?.id,
    ).toBe("sibling-build");
    const artifact = {
      ...own,
      id: "export",
      kind: "ios.archive.export",
      operationResourcesJson: JSON.stringify({
        version: 1,
        resources: [
          {
            kind: "PATH",
            key: "/Builds/previous",
            path: "/Builds/previous",
            mode: "WRITE",
            agentId: "agent-1",
            codebaseId: "codebase-1",
          },
        ],
      }),
    };
    const artifactsOnly = project({
      ...record,
      codebase: {
        ...record.codebase,
        jobs: [artifact, { ...own, status: "QUEUED" }],
      },
    });
    expect(artifactsOnly.blockingJob).toBeNull();
    expect(artifactsOnly.activeJobs).toHaveLength(2);
    const interrupted = {
      ...own,
      status: "CANCELLED",
      executionToken: "cleanup-owner",
    };
    expect(
      project({
        ...record,
        codebase: { ...record.codebase, jobs: [interrupted] },
      }).blockingJob?.id,
    ).toBe("own-build");
    expect(
      project({
        ...record,
        codebase: {
          ...record.codebase,
          jobs: [{ ...interrupted, executionToken: null }],
        },
      }).blockingJob,
    ).toBeNull();
  });

  test("requests an immediate reconcile from every codebase agent", async () => {
    getPrismaClient.mockResolvedValue({
      codebase: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { agentId: "agent-1" },
            { agentId: "agent-1" },
            { agentId: "agent-2" },
          ]),
      },
    });
    const requestCodebaseReconcile = vi.fn().mockReturnValue(2);
    const control = {
      registerCompletionHandler: vi.fn(),
      requestCodebaseReconcile,
    } as unknown as AgentControlService;

    await expect(service(control).requestRefresh()).resolves.toBe(2);
    expect(requestCodebaseReconcile).toHaveBeenCalledWith([
      "agent-1",
      "agent-1",
      "agent-2",
    ]);
  });

  test.each(["SYNC", "FINALIZE"] as const)(
    "pins %s Auto Sync jobs to the configured branch when no build is active",
    async (phase) => {
      const runnable = autoSyncWorktreeRecord();
      const findFirst = vi.fn().mockResolvedValue(null);
      getPrismaClient.mockResolvedValue({
        worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
        agentJob: { findFirst },
        worktreeMove: { findFirst: vi.fn().mockResolvedValue(null) },
      });
      const createJob = vi.fn().mockResolvedValue({ id: "job-1" });
      const control = {
        registerCompletionHandler: vi.fn(),
        createJob,
      } as unknown as AgentControlService;

      await service(control).createAutoSyncJob(
        "worktree-1",
        phase,
        "feature/configured",
        "request-1",
      );

      expect(createJob).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: WORKTREE_AUTO_SYNC_JOB_KIND,
          payload: expect.objectContaining({
            expectedBranch: "feature/configured",
            phase,
          }),
        }),
      );
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          codebaseId: "codebase-1",
          kind: IOS_BUILD_JOB_KIND,
          status: { in: ["QUEUED", "RUNNING"] },
        },
      });
    },
  );

  test.each([
    ["QUEUED", "SYNC"],
    ["RUNNING", "SYNC"],
    ["QUEUED", "FINALIZE"],
    ["RUNNING", "FINALIZE"],
  ] as const)(
    "defers %s builds before creating a %s Auto Sync job in the same codebase",
    async (status, phase) => {
      const runnable = autoSyncWorktreeRecord();
      const findFirst = vi.fn(async ({ where }) =>
        where.kind === IOS_BUILD_JOB_KIND
          ? {
              id: "build-job",
              codebaseId: runnable.codebaseId,
              worktreeId: "sibling-worktree",
              kind: IOS_BUILD_JOB_KIND,
              status,
            }
          : null,
      );
      getPrismaClient.mockResolvedValue({
        worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
        agentJob: { findFirst },
        worktreeMove: { findFirst: vi.fn().mockResolvedValue(null) },
      });
      const createJob = vi.fn().mockResolvedValue({ id: "sync-job" });
      const control = {
        registerCompletionHandler: vi.fn(),
        createJob,
      } as unknown as AgentControlService;
      const worktrees = service(control);

      await expect(
        worktrees.createAutoSyncJob(
          runnable.id,
          phase,
          "feature/configured",
          "request-1",
        ),
      ).rejects.toBeInstanceOf(CodebaseBusyError);

      expect(createJob).not.toHaveBeenCalled();
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          codebaseId: runnable.codebaseId,
          kind: IOS_BUILD_JOB_KIND,
          status: { in: ["QUEUED", "RUNNING"] },
        },
      });

      findFirst.mockResolvedValue(null);
      await expect(
        worktrees.createAutoSyncJob(
          runnable.id,
          phase,
          "feature/configured",
          "request-2",
        ),
      ).resolves.toEqual({ id: "sync-job" });
      expect(createJob).toHaveBeenCalledOnce();
    },
  );

  test.each(["worktree-1", "sibling-worktree"])(
    "queues modern Auto Sync beside a build on %s for resource admission",
    async (buildWorktreeId) => {
      const runnable = autoSyncWorktreeRecord();
      runnable.codebase.agent.capabilitiesJson = JSON.stringify([
        WORKTREE_AUTO_SYNC_JOB_KIND,
        OPERATION_RESOURCES_CAPABILITY,
      ]);
      const findFirst = vi.fn().mockResolvedValue({
        id: "build",
        status: "RUNNING",
        kind: IOS_BUILD_JOB_KIND,
        worktreeId: buildWorktreeId,
      });
      getPrismaClient.mockResolvedValue({
        worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
        agentJob: { findFirst },
        worktreeMove: { findFirst },
      });
      const createJob = vi.fn().mockResolvedValue({ id: "sync-job" });
      await expect(
        service({
          registerCompletionHandler: vi.fn(),
          createJob,
        } as unknown as AgentControlService).createAutoSyncJob(
          runnable.id,
          "SYNC",
          "feature/current",
          "modern-request",
        ),
      ).resolves.toMatchObject({ id: "sync-job" });
      expect(findFirst).not.toHaveBeenCalled();
      expect(createJob).toHaveBeenCalledWith(
        expect.objectContaining({
          worktreeId: runnable.id,
          kind: WORKTREE_AUTO_SYNC_JOB_KIND,
        }),
      );
    },
  );

  test("allows Auto Sync when this codebase's build has finished and another codebase is building", async () => {
    const runnable = autoSyncWorktreeRecord();
    const builds = [
      {
        codebaseId: runnable.codebaseId,
        kind: IOS_BUILD_JOB_KIND,
        status: "SUCCEEDED",
      },
      {
        codebaseId: "other-codebase",
        kind: IOS_BUILD_JOB_KIND,
        status: "RUNNING",
      },
    ];
    const findFirst = vi.fn(async ({ where }) =>
      builds.find(
        (build) =>
          build.codebaseId === where.codebaseId &&
          build.kind === where.kind &&
          where.status.in.includes(build.status),
      ),
    );
    getPrismaClient.mockResolvedValue({
      worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
      agentJob: { findFirst },
      worktreeMove: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "sync-job" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService;

    await expect(
      service(control).createAutoSyncJob(
        runnable.id,
        "SYNC",
        "feature/configured",
        "request-1",
      ),
    ).resolves.toEqual({ id: "sync-job" });

    expect(createJob).toHaveBeenCalledOnce();
  });

  test("batches preparation worktrees under one codebase-serialized job", async () => {
    const preparation = {
      id: "preparation-1",
      kind: "WRITE",
      path: "empty.txt",
      contents: Uint8Array.from([]),
      definitionHash: "hash-1",
    };
    const codebase = {
      id: "codebase-1",
      agentId: "agent-1",
      agent: {
        lastSeenAt: new Date(),
        disconnectedAt: null,
        capabilitiesJson: JSON.stringify([WORKTREE_PREPARATION_JOB_KIND]),
      },
      repository: {
        canonicalOrigin: "github.com/openai/codex",
        preparations: [preparation],
      },
    };
    getPrismaClient.mockResolvedValue({
      worktree: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "worktree-1",
            codebaseId: "codebase-1",
            folder: "/repo",
            gitDirectory: "/repo/.git",
            missingAt: null,
            availability: "AVAILABLE",
            codebase,
          },
          {
            id: "worktree-2",
            codebaseId: "codebase-1",
            folder: "/repo-feature",
            gitDirectory: "/repo/.git/worktrees/repo-feature",
            missingAt: null,
            availability: "AVAILABLE",
            codebase,
          },
        ]),
      },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "job-1" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService;

    await expect(
      service(control).runPreparations(
        ["worktree-1", "worktree-2"],
        "APPLY",
        "request-1",
      ),
    ).resolves.toMatchObject({ jobs: [{ id: "job-1" }], skipped: [] });
    expect(createJob).toHaveBeenCalledOnce();
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        codebaseId: "codebase-1",
        worktreeId: null,
        kind: WORKTREE_PREPARATION_JOB_KIND,
        payload: expect.objectContaining({
          codebaseId: "codebase-1",
          worktrees: [
            expect.objectContaining({ worktreeId: "worktree-1" }),
            expect.objectContaining({ worktreeId: "worktree-2" }),
          ],
        }),
      }),
    );
  });

  test("includes repository preparations without a source guard for single branch changes", async () => {
    const preparation = {
      id: "preparation-1",
      kind: "DELETE",
      path: "local.txt",
      contents: null,
      definitionHash: "hash-1",
    };
    const runnable = {
      id: "worktree-1",
      codebaseId: "codebase-1",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      branch: "main",
      baseBranchOverride: null,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        id: "codebase-1",
        repositoryId: "repository-1",
        agentId: "agent-1",
        folder: "/repo",
        defaultBranch: "main",
        localBranchesJson: JSON.stringify(["main", "release"]),
        remoteBranchesJson: JSON.stringify(["main"]),
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify([
            WORKTREE_BRANCH_JOB_KIND,
            WORKTREE_PREPARATION_JOB_KIND,
          ]),
        },
        repository: {
          canonicalOrigin: "github.com/openai/codex",
          preparations: [preparation],
        },
      },
    };
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue(runnable),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      agentJob: { findFirst: vi.fn().mockResolvedValue(null) },
      worktreeMove: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "job-1" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService;

    await service(control).changeWorktreeBranch({
      worktreeId: "worktree-1",
      selection: {
        mode: "EXISTING",
        branchName: "release",
        baseBranch: "main",
      },
      requestId: "request-1",
    });

    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          preparations: [expect.objectContaining({ id: "preparation-1" })],
        }),
      }),
    );
    expect(createJob.mock.calls[0]?.[0].payload).not.toHaveProperty(
      "expectedBranch",
    );
  });

  test("pins guarded deletion jobs to the expected branch", async () => {
    const runnable = {
      id: "worktree-1",
      codebaseId: "codebase-1",
      folder: "/repo-linked",
      gitDirectory: "/repo/.git/worktrees/repo-linked",
      branch: "feature/AIDE-71",
      headSha: "pr-head",
      primary: false,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        agentId: "agent-1",
        folder: "/repo",
        defaultBranch: "main",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify([
            "worktree.delete",
            "worktree.delete.xcode-cleanup",
          ]),
          derivedDataLocationMode: "ABSOLUTE",
          derivedDataPath: "/Volumes/Builds/DerivedData",
        },
        repository: { canonicalOrigin: "github.com/openai/codex" },
      },
    };
    getPrismaClient.mockResolvedValue({
      worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
      agentJob: { findFirst: vi.fn().mockResolvedValue(null) },
      worktreeMove: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "delete-job" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService;
    const worktrees = service(control);

    await expect(
      worktrees.deleteWorktree({
        worktreeId: "worktree-1",
        deleteRemoteBranch: false,
        requireClean: true,
        expectedBranch: "feature/other",
        expectedHeadSha: "pr-head",
        requestId: "request-1",
      }),
    ).rejects.toThrow("branch changed");
    await expect(
      worktrees.deleteWorktree({
        worktreeId: "worktree-1",
        deleteRemoteBranch: false,
        requireClean: true,
        expectedBranch: "feature/AIDE-71",
        expectedHeadSha: "other-head",
        requestId: "request-2",
      }),
    ).rejects.toThrow("HEAD changed");
    await worktrees.deleteWorktree({
      worktreeId: "worktree-1",
      deleteRemoteBranch: false,
      requireClean: true,
      expectedBranch: "feature/AIDE-71",
      expectedHeadSha: "pr-head",
      requestId: "request-3",
    });

    expect(createJob).toHaveBeenCalledOnce();
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          branch: "feature/AIDE-71",
          expectedHeadSha: "pr-head",
          derivedData: {
            mode: "ABSOLUTE",
            path: "/Volumes/Builds/DerivedData",
          },
        }),
      }),
    );
  });

  test("discovers an exact branch pull request and persists the association", async () => {
    const pullRequest = githubPullRequest();
    const pullRequestsForBranches = vi
      .fn()
      .mockResolvedValue(new Map([["feature/AIDE-24", pullRequest]]));
    const github = {
      pullRequestsForBranches,
      pullRequestLiveStatuses: vi.fn().mockResolvedValue(new Map()),
      effectiveCacheTtlSeconds: vi.fn().mockResolvedValue(300),
    } as unknown as GitHubService;
    const jira = {
      cachedTicket: vi.fn(),
      ticket: vi.fn(),
    } as unknown as JiraService;
    const blockingJob = {
      id: "job-blocking",
      status: "RUNNING",
      kind: "codebase.refresh",
      worktreeId: null,
      payloadJson: "{}",
    };
    const worktree = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      headSha: "head-2",
      codeStateHash: "state-2",
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      folder: "/repo",
      baseBranchOverride: null,
      pullRequest: null,
      pullRequestLookupOrigin: null,
      pullRequestLookupBranch: null,
      pullRequestLookupAt: null,
      tags: [],
      builds: [
        {
          id: "build-latest",
          status: "SUCCEEDED",
          action: "BUILD",
          destinationType: "SIMULATOR",
          snapshotJson: JSON.stringify({
            worktree: { headSha: "head-1", codeStateHash: "state-1" },
          }),
          destinationJson: JSON.stringify({
            type: "SIMULATOR",
            id: "SIM-1",
            name: "iPhone 17 Pro",
            platform: "iOS Simulator",
            osVersion: "26.0",
            state: "Booted",
          }),
          createdAt: new Date(4),
          artifacts: [
            {
              id: "artifact-1",
              kind: "APK",
              checksum: "sha256:artifact",
              metadataJson: '{"signed":true,"applicationId":"com.example.app"}',
            },
          ],
        },
      ],
      codebase: {
        id: "codebase-1",
        defaultBranch: "main",
        jobs: [blockingJob],
        agent: { id: "agent-1", baseRepoDirectory: "/repo" },
        repository: {
          id: "repository-1",
          canonicalOrigin: "github.com/acme/widgets",
          jiraBranchRegex: null,
          _count: { preparations: 1 },
        },
      },
    };
    const findMany = vi.fn().mockResolvedValue([worktree]);
    const worktreeUpdate = vi.fn().mockResolvedValue(worktree);
    const pullRequestUpsert = vi.fn().mockResolvedValue(undefined);
    const quickActionWorkflow = {
      id: "workflow-1",
      name: "Prepare review",
      description: "",
      quickActionKind: "STANDARD",
      activeVersion: {
        triggers: [
          {
            kind: "RESOURCE_MANUAL",
            configJson: JSON.stringify({ resourceKind: "WORKTREE" }),
          },
        ],
      },
      quickActionRepositories: [{ repositoryId: "repository-1" }],
    };
    getPrismaClient.mockResolvedValue({
      worktree: {
        deleteMany: vi.fn(),
        findMany,
        update: worktreeUpdate,
        count: vi.fn().mockResolvedValue(0),
      },
      worktreePullRequest: {
        upsert: pullRequestUpsert,
        deleteMany: vi.fn(),
      },
      $transaction: vi.fn(async (operation) => {
        if (typeof operation === "function") {
          return operation({
            worktree: { update: worktreeUpdate },
            worktreePullRequest: {
              upsert: pullRequestUpsert,
              deleteMany: vi.fn(),
            },
          });
        }
        return Promise.all(operation);
      }),
      gitHubSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      worktreeTag: { findMany: vi.fn().mockResolvedValue([]) },
      worktreeSettings: {
        upsert: vi.fn().mockResolvedValue({
          id: "default",
          editorVariant: "CODE",
        }),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      worktreeMove: { findMany: vi.fn().mockResolvedValue([]) },
      workflow: { findMany: vi.fn().mockResolvedValue([quickActionWorkflow]) },
    });
    const worktrees = new WorktreesService(
      {
        registerCompletionHandler: vi.fn(),
      } as unknown as AgentControlService,
      jira,
      github,
      undefined,
      undefined,
      pipelineStatus,
    );

    const initial = await worktrees.overview();
    expect(initial.agents[0]?.codebases[0]?.worktrees[0]?.latestBuild).toEqual({
      ...worktree.builds[0],
      outOfDate: true,
    });
    expect(initial.agents[0]?.codebases[0]?.blockingJob).toBe(blockingJob);
    expect(initial.agents[0]?.codebases[0]?.hasPreparations).toBe(true);
    expect(initial.agents[0]?.codebases[0]?.worktrees[0]?.activeJob).toBeNull();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          codebase: expect.objectContaining({
            include: expect.objectContaining({
              repository: expect.objectContaining({
                include: expect.objectContaining({
                  _count: { select: { preparations: true } },
                }),
              }),
              jobs: expect.objectContaining({
                where: expect.objectContaining({
                  OR: expect.arrayContaining([
                    { status: { in: ["QUEUED", "RUNNING", "CANCELLING"] } },
                    { executionToken: { not: null } },
                  ]),
                }),
              }),
            }),
          }),
          builds: expect.objectContaining({
            orderBy: { createdAt: "desc" },
            select: expect.objectContaining({
              destinationJson: true,
              artifacts: {
                select: {
                  id: true,
                  kind: true,
                  checksum: true,
                  metadataJson: true,
                },
              },
            }),
            take: 1,
          }),
        }),
      }),
    );
    expect(initial.agents[0]?.codebases[0]?.worktrees[0]?.pullRequest).toEqual(
      pullRequest,
    );
    expect(initial.agents[0]?.codebases[0]?.quickActions).toEqual([
      quickActionWorkflow,
    ]);
    expect(pullRequestsForBranches).toHaveBeenCalledWith(
      "github.com/acme/widgets",
      ["feature/AIDE-24"],
      expect.objectContaining({ requestSource: "WORKTREES" }),
    );
    expect(pullRequestUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { worktreeId: "worktree-1" } }),
    );
  });

  test.each([
    { label: "reviewer assignment", changes: { requestedReviewerCount: 1 } },
    { label: "request opener", changes: { authorLogin: "another-user" } },
  ])("persists a changed $label during live refresh", async ({ changes }) => {
    const current = githubPullRequest({
      reviewDecision: "REVIEW_REQUIRED",
      requestedReviewerCount: 0,
    });
    const updated = { ...current, ...changes };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktreePullRequest: { updateMany },
    });
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {
        pullRequestLiveStatuses: vi
          .fn()
          .mockResolvedValue(new Map([["pull-request-1", updated]])),
        effectiveCacheTtlSeconds: vi.fn().mockResolvedValue(300),
      } as unknown as GitHubService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      pullRequestLookupOrigin: "github.com/acme/widgets",
      pullRequestLookupBranch: "feature/AIDE-24",
      pullRequestLookupAt: new Date(),
      pullRequest: current,
      codebase: {
        repository: { canonicalOrigin: "github.com/acme/widgets" },
      },
    };

    await (
      worktrees as unknown as {
        synchronizePullRequests(values: unknown[]): Promise<void>;
      }
    ).synchronizePullRequests([target]);

    expect(target.pullRequest).toMatchObject(changes);
    expect(updateMany).toHaveBeenCalledWith({
      where: { worktreeId: "worktree-1", githubId: "pull-request-1" },
      data: expect.objectContaining({
        reviewDecision: "REVIEW_REQUIRED",
        ...changes,
      }),
    });
  });

  test("replaces a terminal pull request in the same synchronization cycle", async () => {
    const current = githubPullRequest();
    const replacement = githubPullRequest({
      id: "pull-request-2",
      number: 25,
      title: "Replacement pull request",
    });
    const upsert = vi.fn().mockResolvedValue(undefined);
    const update = vi.fn().mockResolvedValue(undefined);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      gitHubSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      worktreePullRequest: { updateMany: vi.fn(), deleteMany },
      worktree: { update },
      $transaction: vi.fn(async (operation) => {
        if (typeof operation !== "function") return Promise.all(operation);
        return operation({
          worktree: { update },
          worktreePullRequest: { upsert, deleteMany },
        });
      }),
    });
    const pullRequestLiveStatuses = vi
      .fn()
      .mockResolvedValue(
        new Map([["pull-request-1", { ...current, state: "CLOSED" }]]),
      );
    const pullRequestsForBranches = vi
      .fn()
      .mockResolvedValue(new Map([["feature/AIDE-24", replacement]]));
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {
        pullRequestLiveStatuses,
        pullRequestsForBranches,
        effectiveCacheTtlSeconds: vi.fn().mockResolvedValue(300),
      } as unknown as GitHubService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      pullRequestLookupOrigin: "github.com/acme/widgets",
      pullRequestLookupBranch: "feature/AIDE-24",
      pullRequestLookupAt: new Date(),
      pullRequest: current,
      codebase: {
        repository: { canonicalOrigin: "github.com/acme/widgets" },
      },
    };

    await (
      worktrees as unknown as {
        synchronizePullRequests(values: unknown[]): Promise<void>;
      }
    ).synchronizePullRequests([target]);

    expect(target.pullRequest).toBe(replacement);
    expect(pullRequestsForBranches).toHaveBeenCalledWith(
      "github.com/acme/widgets",
      ["feature/AIDE-24"],
      expect.objectContaining({ force: true, allowStaleOnError: false }),
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ githubId: "pull-request-2" }),
      }),
    );
  });

  test("keeps the last-known pull request when replacement discovery fails", async () => {
    const current = githubPullRequest();
    const deleteMany = vi.fn();
    getPrismaClient.mockResolvedValue({
      gitHubSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      worktreePullRequest: { updateMany: vi.fn(), deleteMany },
    });
    const pullRequestsForBranches = vi
      .fn()
      .mockRejectedValue(new Error("GitHub unavailable"));
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {
        pullRequestLiveStatuses: vi
          .fn()
          .mockResolvedValue(
            new Map([["pull-request-1", { ...current, state: "MERGED" }]]),
          ),
        pullRequestsForBranches,
        effectiveCacheTtlSeconds: vi.fn().mockResolvedValue(300),
      } as unknown as GitHubService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      pullRequestLookupOrigin: "github.com/acme/widgets",
      pullRequestLookupBranch: "feature/AIDE-24",
      pullRequestLookupAt: new Date(),
      pullRequest: current,
      codebase: {
        repository: { canonicalOrigin: "github.com/acme/widgets" },
      },
    };

    await (
      worktrees as unknown as {
        synchronizePullRequests(values: unknown[]): Promise<void>;
      }
    ).synchronizePullRequests([target]);

    expect(target.pullRequest).toBe(current);
    expect(pullRequestsForBranches).toHaveBeenCalledOnce();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  test("forced refresh preserves the stored snapshot when GitHub fails", async () => {
    const transaction = vi.fn();
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue({
          id: "worktree-1",
          codebaseId: "codebase-1",
          branch: "feature/AIDE-24",
          missingAt: null,
          codebase: {
            repository: { canonicalOrigin: "github.com/acme/widgets" },
          },
        }),
      },
      $transaction: transaction,
    });
    const pullRequestsForBranches = vi
      .fn()
      .mockRejectedValue(new Error("GitHub unavailable"));
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      { pullRequestsForBranches } as unknown as GitHubService,
    );

    await expect(worktrees.refreshPullRequest("worktree-1")).rejects.toThrow(
      "GitHub unavailable",
    );
    expect(pullRequestsForBranches).toHaveBeenCalledWith(
      "github.com/acme/widgets",
      ["feature/AIDE-24"],
      {
        force: true,
        allowStaleOnError: false,
        requestSource: "WORKTREES",
      },
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  test("persists fresh merge readiness and hydrates the canonical pipeline snapshot", async () => {
    const record = storedWorktreeRecord();
    const worktreeUpdate = vi.fn().mockResolvedValue(undefined);
    const pullRequestUpsert = vi.fn(async ({ update }) => {
      Object.assign(record.pullRequest, update);
    });
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue(record),
        findUniqueOrThrow: vi.fn().mockResolvedValue(record),
        update: worktreeUpdate,
      },
      worktreePullRequest: {
        upsert: pullRequestUpsert,
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      $transaction: vi.fn(async (operation) =>
        operation({
          worktree: { update: worktreeUpdate },
          worktreePullRequest: {
            upsert: pullRequestUpsert,
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          },
        }),
      ),
    });
    const canonicalSnapshot = {
      repositoryGithubId: "repository-github-1",
      repositoryNameWithOwner: "acme/widgets",
      repositoryUrl: "https://github.com/acme/widgets",
      headSha: "head-2",
      pipelineStatus: "FAILURE",
      revision: 8,
      updatedAt: "2026-07-26T12:00:00.000Z",
      pipelines: [
        {
          id: "pipeline-1",
          name: "CI",
          status: "FAILURE",
          url: null,
          checkSuiteId: "suite-1",
          canRetry: true,
          retryUnavailableReason: null,
          jobs: [],
        },
      ],
    };
    const snapshots = vi.fn().mockResolvedValue([canonicalSnapshot]);
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {
        pullRequestsForBranches: vi.fn().mockResolvedValue(
          new Map([
            [
              "feature/AIDE-24",
              githubPullRequest({
                mergeable: "CONFLICTING",
                mergeStateStatus: "DIRTY",
              }),
            ],
          ]),
        ),
      } as unknown as GitHubService,
      undefined,
      undefined,
      { snapshots } as never,
    );

    const result = await worktrees.refreshPullRequest("worktree-1");

    expect(snapshots).toHaveBeenCalledWith([
      {
        repositoryGithubId: "repository-github-1",
        headSha: "head-2",
      },
    ]);
    expect(result.pullRequest).toMatchObject({
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      pipelineStatus: "FAILURE",
      pipelineRevision: 8,
      pipelines: [expect.objectContaining({ id: "pipeline-1" })],
    });
  });

  test("hydrates canonical pipeline snapshots in hidden worktree views", async () => {
    const record = storedWorktreeRecord();
    getPrismaClient.mockResolvedValue({
      worktree: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([record]),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    });
    const snapshots = vi.fn().mockResolvedValue([
      {
        repositoryGithubId: "repository-github-1",
        repositoryNameWithOwner: "acme/widgets",
        repositoryUrl: "https://github.com/acme/widgets",
        headSha: "head-2",
        pipelineStatus: "SUCCESS",
        revision: 9,
        updatedAt: "2026-07-26T12:01:00.000Z",
        pipelines: [],
      },
    ]);
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      { snapshots } as never,
    );

    await expect(worktrees.hidden()).resolves.toEqual([
      expect.objectContaining({
        pullRequest: expect.objectContaining({
          pipelineStatus: "SUCCESS",
          pipelineRevision: 9,
        }),
      }),
    ]);
  });

  test("attaches current-commit GitLab pipelines to their worktree", async () => {
    const pipelinesForCommit = vi.fn().mockResolvedValue([
      {
        id: "pipeline-42",
        projectId: "project-1",
        iid: "42",
        ref: "feature/AIDE-24",
        branch: "feature/AIDE-24",
        sha: "head-2",
        source: "push",
        status: "SUCCESS",
        webUrl: "https://gitlab.com/acme/widgets/-/pipelines/42",
        mergeRequests: [],
        worktreeId: null,
        worktreeHighlightColor: null,
        startedAt: null,
        createdAt: null,
        updatedAt: null,
        finishedAt: null,
        duration: null,
        queuedDuration: null,
      },
    ]);
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
      {
        projectForCanonicalOrigin: vi
          .fn()
          .mockResolvedValue({ id: "project-1" }),
        pipelinesForCommit,
      } as unknown as GitLabService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      headSha: "head-2",
      highlightColor: "blue",
      pullRequestLookupOrigin: null,
      pullRequestLookupBranch: null,
      pullRequestLookupAt: null,
      pullRequest: null,
      gitLabMergeRequest: null,
      gitLabPipelines: [],
      codebase: {
        repository: { canonicalOrigin: "gitlab.com/acme/widgets" },
      },
    };

    await (
      worktrees as unknown as {
        hydrateGitLabPipelines(values: unknown[]): Promise<void>;
      }
    ).hydrateGitLabPipelines([target]);

    expect(pipelinesForCommit).toHaveBeenCalledWith("project-1", "head-2", {
      force: true,
      onWarning: expect.any(Function),
    });
    expect(target.gitLabPipelines).toEqual([
      expect.objectContaining({
        id: "pipeline-42",
        worktreeId: "worktree-1",
        worktreeHighlightColor: "blue",
      }),
    ]);
  });

  test("attaches GitLab approval and discussion summaries to their worktree", async () => {
    const mergeRequest = {
      id: "merge-request-24",
      iid: 24,
      projectId: "project-1",
    };
    const mergeRequestSummary = vi.fn().mockResolvedValue({
      ...mergeRequest,
      approvalState: "APPROVED",
      unresolvedDiscussionsCount: 2,
    });
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
      { mergeRequestSummary } as unknown as GitLabService,
    );
    const target = {
      gitLabMergeRequest: mergeRequest,
    };

    await (
      worktrees as unknown as {
        hydrateGitLabMergeRequestSummaries(values: unknown[]): Promise<void>;
      }
    ).hydrateGitLabMergeRequestSummaries([target]);

    expect(mergeRequestSummary).toHaveBeenCalledWith(mergeRequest, undefined);
    expect(target.gitLabMergeRequest).toEqual(
      expect.objectContaining({
        approvalState: "APPROVED",
        unresolvedDiscussionsCount: 2,
      }),
    );
  });

  test("refreshes GitLab merge readiness while a pipeline status is still pending", async () => {
    const mergeRequestForBranch = vi
      .fn()
      .mockRejectedValue(new Error("GitLab temporarily unavailable"));
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
      {
        projectForCanonicalOrigin: vi
          .fn()
          .mockResolvedValue({ id: "project-1" }),
        mergeRequestForBranch,
      } as unknown as GitLabService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      pullRequestLookupOrigin: "gitlab.com/acme/widgets",
      pullRequestLookupBranch: "feature/AIDE-24",
      pullRequestLookupAt: new Date(),
      gitLabMergeRequest: { detailedMergeStatus: "ci_still_running" },
      codebase: {
        repository: { canonicalOrigin: "gitlab.com/acme/widgets" },
      },
    };
    const synchronize = () =>
      (
        worktrees as unknown as {
          synchronizeGitLabMergeRequests(values: unknown[]): Promise<void>;
        }
      ).synchronizeGitLabMergeRequests([target]);

    await synchronize();

    expect(mergeRequestForBranch).toHaveBeenCalledWith(
      "project-1",
      "feature/AIDE-24",
      true,
    );

    target.gitLabMergeRequest.detailedMergeStatus = "mergeable";
    await synchronize();
    expect(mergeRequestForBranch).toHaveBeenCalledTimes(1);
  });

  test("honors a recent successful negative pull request lookup", async () => {
    getPrismaClient.mockResolvedValue({
      gitHubSettings: {
        findUnique: vi.fn().mockResolvedValue({ cacheTtlSeconds: 300 }),
      },
    });
    const pullRequestsForBranches = vi.fn();
    const pullRequestLiveStatuses = vi.fn();
    const effectiveCacheTtlSeconds = vi.fn().mockResolvedValue(300);
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {
        pullRequestsForBranches,
        pullRequestLiveStatuses,
        effectiveCacheTtlSeconds,
      } as unknown as GitHubService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      pullRequestLookupOrigin: "github.com/acme/widgets",
      pullRequestLookupBranch: "feature/AIDE-24",
      pullRequestLookupAt: new Date(),
      pullRequest: null,
      codebase: {
        repository: { canonicalOrigin: "github.com/acme/widgets" },
      },
    };

    await (
      worktrees as unknown as {
        synchronizePullRequests(values: unknown[]): Promise<void>;
      }
    ).synchronizePullRequests([target]);

    expect(pullRequestsForBranches).not.toHaveBeenCalled();
    expect(pullRequestLiveStatuses).not.toHaveBeenCalled();
    expect(effectiveCacheTtlSeconds).toHaveBeenCalledWith(
      "GitHubWorktreePullRequests",
    );
  });

  test("retries negative pull request discovery using the operation TTL", async () => {
    const worktreeUpdate = vi.fn().mockResolvedValue(undefined);
    const pullRequestDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
    getPrismaClient.mockResolvedValue({
      worktree: { update: worktreeUpdate },
      worktreePullRequest: { deleteMany: pullRequestDeleteMany },
      $transaction: vi.fn(async (operation) => {
        if (typeof operation !== "function") return Promise.all(operation);
        return operation({
          worktree: { update: worktreeUpdate },
          worktreePullRequest: { deleteMany: pullRequestDeleteMany },
        });
      }),
    });
    const pullRequestsForBranches = vi
      .fn()
      .mockResolvedValue(new Map([["feature/AIDE-24", null]]));
    const effectiveCacheTtlSeconds = vi.fn().mockResolvedValue(60);
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {
        pullRequestsForBranches,
        pullRequestLiveStatuses: vi.fn(),
        effectiveCacheTtlSeconds,
      } as unknown as GitHubService,
    );
    const target = {
      id: "worktree-1",
      branch: "feature/AIDE-24",
      pullRequestLookupOrigin: "github.com/acme/widgets",
      pullRequestLookupBranch: "feature/AIDE-24",
      pullRequestLookupAt: new Date(Date.now() - 61_000),
      pullRequest: null,
      codebase: {
        repository: { canonicalOrigin: "github.com/acme/widgets" },
      },
    };

    await (
      worktrees as unknown as {
        synchronizePullRequests(values: unknown[]): Promise<void>;
      }
    ).synchronizePullRequests([target]);

    expect(effectiveCacheTtlSeconds).toHaveBeenCalledWith(
      "GitHubWorktreePullRequests",
    );
    expect(pullRequestsForBranches).toHaveBeenCalledWith(
      "github.com/acme/widgets",
      ["feature/AIDE-24"],
      expect.objectContaining({ requestSource: "WORKTREES" }),
    );
  });

  test("resolves the linked ticket key from a worktree branch", async () => {
    getPrismaClient.mockResolvedValue({
      worktree: {
        findFirst: vi.fn().mockResolvedValue({
          branch: "feature/aide-42-workflow-support",
          codebase: { repository: { jiraBranchRegex: "([a-z]+-\\d+)" } },
        }),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    });

    await expect(service().ticketKeyForWorktree("worktree-1")).resolves.toBe(
      "AIDE-42",
    );
  });

  test("binds reviewer ticket lookup to the expected branch in the same database snapshot", async () => {
    const findFirst = vi.fn().mockResolvedValue({
      branch: "feature/aide-42-workflow-support",
      codebase: { repository: { jiraBranchRegex: "([a-z]+-\\d+)" } },
    });
    getPrismaClient.mockResolvedValue({
      worktree: { findFirst },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    });
    await expect(
      service().ticketKeyForWorktree(
        "worktree-1",
        "feature/aide-42-workflow-support",
      ),
    ).resolves.toBe("AIDE-42");
    findFirst.mockResolvedValue({
      branch: "feature/aide-99",
      codebase: { repository: { jiraBranchRegex: "([a-z]+-\\d+)" } },
    });
    await expect(
      service().ticketKeyForWorktree(
        "worktree-1",
        "feature/aide-42-workflow-support",
      ),
    ).rejects.toThrow("worktree branch changed");
    findFirst.mockResolvedValue(null);
    await expect(
      service().ticketKeyForWorktree(
        "worktree-1",
        "feature/aide-42-workflow-support",
      ),
    ).rejects.toThrow("worktree branch changed");
  });

  test("falls back to the default branch regex when the repo has none", async () => {
    const findUnique = vi
      .fn()
      .mockResolvedValue({ defaultJiraBranchRegex: "([a-z]+-\\d+)" });
    getPrismaClient.mockResolvedValue({
      worktree: {
        findFirst: vi.fn().mockResolvedValue({
          branch: "bugfix/aide-7",
          codebase: { repository: { jiraBranchRegex: null } },
        }),
      },
      codebaseSettings: { findUnique },
    });

    await expect(service().ticketKeyForWorktree("worktree-1")).resolves.toBe(
      "AIDE-7",
    );
    expect(findUnique).toHaveBeenCalledWith({ where: { id: "default" } });
  });

  test("hydrates workflow sessions from the branch without reading GitHub", async () => {
    getPrismaClient.mockResolvedValue({
      worktree: {
        findFirst: vi.fn().mockResolvedValue({
          id: "worktree-1",
          folder: "/repo-feature",
          branch: "feature/APP-42",
          baseBranchOverride: "release",
          headSha: "abc123",
          rebaseInProgress: false,
          hasConflicts: false,
          pushStatus: "READY",
          hasStagedChanges: false,
          hasUnstagedChanges: false,
          pullRequest: {
            worktreeId: "worktree-1",
            githubId: "pull-request-1",
            number: 42,
            title: "Ship persisted PR context",
            url: "https://github.com/acme/widgets/pull/42",
            repositoryGithubId: "github-repository-1",
            repositoryNameWithOwner: "acme/widgets",
            repositoryUrl: "https://github.com/acme/widgets",
            labelsJson: JSON.stringify(["ready"]),
            jiraKey: "APP-99",
            pipelineStatus: "SUCCESS",
            pipelinesJson: "[]",
            reviewDecision: "APPROVED",
            unresolvedReviewThreadCount: 2,
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            autoMergeEnabled: false,
            viewerCanEnableAutoMerge: true,
            viewerCanDisableAutoMerge: false,
            headRefOid: "abc123",
            headRefName: "feature/APP-42",
            githubCreatedAt: new Date("2026-07-01T00:00:00.000Z"),
            createdAt: new Date("2026-07-01T00:00:00.000Z"),
            updatedAt: new Date("2026-07-01T00:00:00.000Z"),
          },
          codebase: {
            id: "codebase-1",
            folder: "/repo",
            agentId: "agent-1",
            defaultBranch: "main",
            agent: {
              id: "agent-1",
              name: "Studio Mac",
              hostname: "studio.local",
            },
            repository: {
              id: "repository-1",
              name: "Widgets",
              displayOrigin: "github.com/acme/widgets",
              canonicalOrigin: "github.com/acme/widgets",
              jiraBranchRegex: "([A-Z]+-\\d+)",
            },
          },
        }),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    });
    const worktrees = new WorktreesService(
      { registerCompletionHandler: vi.fn() } as unknown as AgentControlService,
      {} as JiraService,
      {} as GitHubService,
      undefined,
      undefined,
      pipelineStatus,
    );

    const session =
      await worktrees.workflowSessionDataForWorktree("worktree-1");

    expect(session).toMatchObject({
      worktree: { id: "worktree-1", baseBranch: "release" },
      codebase: { id: "codebase-1", agentId: "agent-1" },
      agent: { id: "agent-1", name: "Studio Mac" },
      repo: {
        id: "repository-1",
        name: "Widgets",
        url: "github.com/acme/widgets",
      },
      // The branch regex is the only source of the key, so the pull request's
      // own APP-99 does not win.
      ticket: { key: "APP-42" },
      pr: {
        id: "pull-request-1",
        number: 42,
        headBranch: "feature/APP-42",
        headSha: "abc123",
        unresolvedReviewThreadCount: 2,
      },
    });
  });

  test("resolves pull-request workflow data from its persisted worktree", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        worktreeId: "worktree-1",
        repositoryNameWithOwner: "Acme/Widgets",
      },
    ]);
    getPrismaClient.mockResolvedValue({
      worktreePullRequest: { findMany },
    });
    const worktrees = service();
    const snapshot = {
      worktree: { id: "worktree-1" },
      pr: { number: 42, title: "Stored pull request" },
    };
    const workflowSessionDataForWorktree = vi
      .spyOn(worktrees, "workflowSessionDataForWorktree")
      .mockResolvedValue(snapshot);

    await expect(
      worktrees.workflowSessionDataForPullRequest("ACME", "Widgets", 42),
    ).resolves.toEqual(snapshot);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        number: 42,
        worktree: { missingAt: null },
      },
      select: { worktreeId: true, repositoryNameWithOwner: true },
      orderBy: { updatedAt: "desc" },
    });
    expect(workflowSessionDataForWorktree).toHaveBeenCalledWith("worktree-1");
  });

  test("returns no pull-request workflow data without a persisted snapshot", async () => {
    getPrismaClient.mockResolvedValue({
      worktreePullRequest: { findMany: vi.fn().mockResolvedValue([]) },
    });

    await expect(
      service().workflowSessionDataForPullRequest("acme", "widgets", 42),
    ).resolves.toEqual({});
  });

  test("records a deduplicated workflow event after creating a worktree", async () => {
    let completeBranch:
      ((job: Record<string, unknown>) => Promise<void>) | undefined;
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) => {
        if (kind === WORKTREE_BRANCH_JOB_KIND) completeBranch = handler;
      }),
    } as unknown as AgentControlService;
    const item = report().worktrees[0]!;
    const projected = {
      id: "worktree-created",
      codebaseId: "codebase-1",
      folder: item.folder,
      branch: item.branch,
      headSha: item.headSha,
      baseBranchOverride: "main",
      pushStatus: "READY",
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      codebase: {
        id: "codebase-1",
        folder: "/repo",
        agentId: "agent-1",
        defaultBranch: "main",
        repository: {
          id: "repository-1",
          name: "Widgets",
          canonicalOrigin: "github.com/acme/widgets",
          displayOrigin: "github.com/acme/widgets",
          jiraBranchRegex: "([A-Z]+-\\d+)",
        },
        agent: {
          id: "agent-1",
          name: "Studio Mac",
          hostname: "studio.local",
        },
      },
    };
    const transaction = {
      worktreeSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      codebase: {
        findUnique: vi.fn().mockResolvedValue({ localBranchesJson: "[]" }),
        update: vi.fn(),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn(),
        upsert: vi.fn().mockResolvedValue({ id: projected.id }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    getPrismaClient.mockResolvedValue({
      worktree: {
        findFirst: vi.fn().mockResolvedValue(projected),
        findUnique: vi.fn().mockResolvedValue(projected),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn((callback) => callback(transaction)),
    });
    const record = vi.fn().mockResolvedValue({ id: "event-1" });
    new WorktreesService(
      control,
      {
        cachedTicket: vi.fn().mockResolvedValue({
          issueKey: "AIDE-24",
          projectKey: "AIDE",
          summary: "Add workflow session context",
          status: "In Progress",
        }),
      } as unknown as JiraService,
      {} as GitHubService,
      undefined,
      { record } as never,
    );

    await completeBranch?.({
      codebaseId: "codebase-1",
      worktreeId: null,
      status: "SUCCEEDED",
      resultJson: JSON.stringify({ worktree: item, baseBranch: "main" }),
    });

    expect(record).toHaveBeenCalledWith({
      kind: "WORKTREE_CREATED",
      subjectKey: "worktree-created",
      dedupeKey: "worktree-created:worktree-created",
      payload: expect.objectContaining({
        sessionData: expect.objectContaining({
          repo: expect.objectContaining({
            name: "Widgets",
            url: "github.com/acme/widgets",
          }),
          worktree: expect.objectContaining({ id: "worktree-created" }),
          codebase: expect.objectContaining({ agentId: "agent-1" }),
          agent: expect.objectContaining({
            id: "agent-1",
            name: "Studio Mac",
          }),
          ticket: expect.objectContaining({
            key: "AIDE-24",
            title: "Add workflow session context",
          }),
        }),
      }),
    });

    record.mockClear();
    await completeBranch?.({
      codebaseId: "codebase-1",
      worktreeId: "worktree-created",
      status: "SUCCEEDED",
      resultJson: JSON.stringify({ worktree: item, baseBranch: "main" }),
    });
    await completeBranch?.({
      codebaseId: "codebase-1",
      worktreeId: null,
      status: "FAILED",
      resultJson: null,
    });
    expect(record).not.toHaveBeenCalled();
  });

  test("projects a successful commit's returned worktree inventory", async () => {
    const handlers = new Map<string, (job: never) => Promise<void>>();
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) =>
        handlers.set(kind, handler),
      ),
    } as unknown as AgentControlService;
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue({
          id: "worktree-1",
          codebaseId: "codebase-1",
        }),
        updateMany,
      },
    });
    const publish = vi.spyOn(agentEventBus, "publish");
    service(control);
    const item = {
      ...report().worktrees[0]!,
      headSha: "def",
      ahead: 2,
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      checkedAt: new Date(4).toISOString(),
    };

    await handlers.get(WORKTREE_COMMIT_JOB_KIND)!({
      worktreeId: "worktree-1",
      status: "SUCCEEDED",
      resultJson: JSON.stringify({ worktree: item }),
    } as never);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "worktree-1",
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(4) } }],
      },
      data: expect.objectContaining({
        headSha: "def",
        ahead: 2,
        hasStagedChanges: false,
        hasUnstagedChanges: false,
        lastCheckedAt: new Date(4),
      }),
    });
    expect(publish).toHaveBeenCalledWith(WORKTREE_CHANGED_TOPIC, {
      worktreeOverviewChanged: {
        worktreeId: "worktree-1",
        codebaseId: "codebase-1",
      },
    });
    publish.mockRestore();
  });

  test("returns null when the worktree is missing or has no ticket", async () => {
    getPrismaClient.mockResolvedValue({
      worktree: { findFirst: vi.fn().mockResolvedValue(null) },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      service().ticketKeyForWorktree("missing-worktree"),
    ).resolves.toBeNull();
  });

  test("upserts inventory and tombstones rows absent from a complete scan", async () => {
    const transaction = {
      codebase: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      worktree: {
        upsert: vi.fn().mockResolvedValue({
          id: "worktree-1",
          branch: "feature/AIDE-24",
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      codebase: {
        findUnique: vi.fn().mockResolvedValue({
          id: "codebase-1",
          agentId: "agent-1",
        }),
      },
      worktree: {
        deleteMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
      },
      $transaction: vi.fn((callback) => callback(transaction)),
    };
    getPrismaClient.mockResolvedValue(prisma);

    await service().report("agent-1", [report()]);

    expect(transaction.codebase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "codebase-1",
          worktreeInventoryObservedAt: null,
          lastWorktreeDeletedAt: null,
        },
        data: expect.objectContaining({
          defaultBranch: "main",
          remoteBranchesJson: JSON.stringify(["main", "release"]),
        }),
      }),
    );
    expect(transaction.worktree.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          codebaseId_gitDirectory: {
            codebaseId: "codebase-1",
            gitDirectory: "/repo/.git",
          },
        },
        update: {},
      }),
    );
    expect(transaction.worktree.updateMany).toHaveBeenCalledWith({
      where: {
        id: "worktree-1",
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(3) } }],
      },
      data: expect.objectContaining({
        branch: "feature/AIDE-24",
        headSha: "abc",
        lastCheckedAt: new Date(3),
        missingAt: null,
      }),
    });
    expect(transaction.worktree.updateMany).toHaveBeenCalledWith({
      where: {
        codebaseId: "codebase-1",
        missingAt: null,
        gitDirectory: { notIn: ["/repo/.git"] },
      },
      data: { missingAt: expect.any(Date) },
    });
  });

  test("announces a scan only when it changed what is stored", async () => {
    // Agents report every codebase on every scan; views reread on the event.
    const codebase: Record<string, unknown> = {
      id: "codebase-1",
      agentId: "agent-1",
    };
    const stored: Record<string, unknown> = {
      id: "worktree-1",
      gitDirectory: "/repo/.git",
      folder: "/repo",
      missingAt: null,
    };
    let known = [stored];
    let tombstoned = 0;
    const transaction = {
      codebase: {
        updateMany: vi.fn(({ data }) => {
          Object.assign(codebase, data);
          return { count: 1 };
        }),
      },
      worktree: {
        upsert: vi.fn(async () => ({ ...stored })),
        updateMany: vi.fn(async ({ where, data }) => {
          if (where.id) {
            Object.assign(stored, data);
            return { count: 1 };
          }
          return { count: tombstoned };
        }),
      },
      worktreePullRequest: { deleteMany: vi.fn() },
    };
    getPrismaClient.mockResolvedValue({
      codebase: { findUnique: vi.fn(async () => ({ ...codebase })) },
      worktree: {
        deleteMany: vi.fn(),
        findMany: vi.fn(async () => known),
      },
      $transaction: vi.fn((callback) => callback(transaction)),
    });
    const publish = vi.spyOn(agentEventBus, "publish");
    const announced = () =>
      publish.mock.calls.filter(([topic]) => topic === WORKTREE_CHANGED_TOPIC)
        .length;
    const scan = (
      worktree: Record<string, unknown> = {},
      overrides: Record<string, unknown> = {},
    ) =>
      service().report("agent-1", [
        {
          ...report(),
          ...overrides,
          worktrees: [{ ...report().worktrees[0]!, ...worktree }],
        } as ReturnType<typeof report>,
      ]);

    await scan();
    expect(announced()).toBe(1);

    // The same state seen again, only later, is not news.
    await scan({ checkedAt: new Date(40).toISOString() });
    await scan({ checkedAt: new Date(50).toISOString() });
    expect(announced()).toBe(1);

    await scan({ headSha: "def", checkedAt: new Date(60).toISOString() });
    expect(announced()).toBe(2);
    await scan(
      { headSha: "def", checkedAt: new Date(70).toISOString() },
      { remoteBranches: ["main"] },
    );
    expect(announced()).toBe(3);

    // A worktree that disappeared, and one never seen before, both count.
    tombstoned = 1;
    await scan(
      { headSha: "def", checkedAt: new Date(80).toISOString() },
      { remoteBranches: ["main"] },
    );
    expect(announced()).toBe(4);
    tombstoned = 0;
    known = [];
    await scan(
      { headSha: "def", checkedAt: new Date(90).toISOString() },
      { remoteBranches: ["main"] },
    );
    expect(announced()).toBe(5);
    publish.mockRestore();
  });

  test.each([null, new Date(10).toISOString(), new Date(20).toISOString()])(
    "ignores an inventory snapshot older than the accepted scan: %s",
    async (observedAt) => {
      const transaction = vi.fn();
      getPrismaClient.mockResolvedValue({
        codebase: {
          findUnique: vi.fn().mockResolvedValue({
            id: "codebase-1",
            agentId: "agent-1",
            worktreeInventoryObservedAt: new Date(20),
          }),
        },
        worktree: {
          findMany: vi.fn().mockResolvedValue([]),
          deleteMany: vi.fn(),
        },
        $transaction: transaction,
      });
      await service().report("agent-1", [{ ...report(), observedAt }]);
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  test("does not project a scan that loses its atomic inventory watermark race", async () => {
    const transaction = {
      codebase: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      worktree: { upsert: vi.fn(), updateMany: vi.fn() },
    };
    getPrismaClient.mockResolvedValue({
      codebase: {
        findUnique: vi.fn().mockResolvedValue({
          id: "codebase-1",
          agentId: "agent-1",
          worktreeInventoryObservedAt: new Date(1),
        }),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn(),
      },
      $transaction: vi.fn((run) => run(transaction)),
    });
    await service().report("agent-1", [
      { ...report(), observedAt: new Date(10).toISOString() },
    ]);
    expect(transaction.codebase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "codebase-1",
          AND: [
            {
              OR: [
                { worktreeInventoryObservedAt: null },
                { worktreeInventoryObservedAt: { lt: new Date(10) } },
              ],
            },
            {
              OR: [
                { lastWorktreeDeletedAt: null },
                { lastWorktreeDeletedAt: { lt: new Date(10) } },
              ],
            },
          ],
        },
      }),
    );
    expect(transaction.worktree.upsert).not.toHaveBeenCalled();
    expect(transaction.worktree.updateMany).not.toHaveBeenCalled();
  });

  test("keeps worktrees created or refreshed after a complete snapshot from being tombstoned", async () => {
    const observedAt = new Date(10);
    const transaction = {
      codebase: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      worktree: {
        upsert: vi
          .fn()
          .mockResolvedValue({ id: "worktree-1", branch: "feature/AIDE-24" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    getPrismaClient.mockResolvedValue({
      codebase: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "codebase-1", agentId: "agent-1" }),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn(),
      },
      $transaction: vi.fn((run) => run(transaction)),
    });
    await service().report("agent-1", [
      { ...report(), observedAt: observedAt.toISOString() },
    ]);
    expect(transaction.worktree.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          codebaseId: "codebase-1",
          missingAt: null,
          createdAt: { lte: observedAt },
          OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: observedAt } }],
        }),
        data: { missingAt: expect.any(Date) },
      }),
    );
  });

  test("does not tombstone saved worktrees after an incomplete scan", async () => {
    const transaction = {
      codebase: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      worktree: {
        upsert: vi.fn().mockResolvedValue({
          id: "worktree-1",
          branch: "feature/AIDE-24",
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      codebase: {
        findUnique: vi.fn().mockResolvedValue({
          id: "codebase-1",
          agentId: "agent-1",
        }),
      },
      worktree: {
        deleteMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
      },
      $transaction: vi.fn((callback) => callback(transaction)),
    };
    getPrismaClient.mockResolvedValue(prisma);

    await service().report("agent-1", [report(false)]);

    expect(transaction.worktree.updateMany).toHaveBeenCalledTimes(1);
    expect(transaction.worktree.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { missingAt: expect.any(Date) } }),
    );
  });

  test("preserves fetch failures until another attempt and records new errors", async () => {
    const transaction = {
      codebase: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      worktree: { upsert: vi.fn(), updateMany: vi.fn() },
    };
    const prisma = {
      codebase: {
        findUnique: vi.fn().mockResolvedValue({
          id: "codebase-1",
          agentId: "agent-1",
        }),
      },
      worktree: {
        deleteMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
      },
      $transaction: vi.fn((callback) => callback(transaction)),
    };
    getPrismaClient.mockResolvedValue(prisma);
    const withoutFetch = {
      ...report(false),
      fetchedAt: null,
      fetchAttemptedAt: null,
      fetchError: null,
      worktrees: [],
    };

    await service().report("agent-1", [
      withoutFetch,
      { ...withoutFetch, fetchError: "Inventory failed" },
    ]);

    expect(
      transaction.codebase.updateMany.mock.calls[0]?.[0].data,
    ).not.toHaveProperty("lastFetchError");
    expect(
      transaction.codebase.updateMany.mock.calls[1]?.[0].data,
    ).toMatchObject({
      lastFetchError: "Inventory failed",
    });
  });

  test("rejects global tag names that differ only by case", async () => {
    const prisma = {
      worktreeTag: {
        findMany: vi.fn().mockResolvedValue([{ id: "tag-1", name: "Ready" }]),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);

    await expect(
      service().saveTag({ name: "ready", color: "green" }),
    ).rejects.toThrow("Tag names must be unique");
  });

  test("accepts activity only from the agent that owns the worktree", async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({
      id: "worktree-1",
      codebaseId: "codebase-1",
      branch: "feature/AIDE-24",
    });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktree: { findFirst, updateMany },
    });
    const activity = {
      codebaseId: "codebase-1",
      gitDirectory: "/repo/.git",
      branch: "feature/AIDE-24",
      headSha: "def",
      upstream: "origin/feature/AIDE-24",
      ahead: 1,
      behind: 0,
      syncState: "AHEAD" as const,
      baseAhead: 2,
      baseBehind: 0,
      hasStagedChanges: false,
      hasUnstagedChanges: true,
      observedAt: new Date(0).toISOString(),
    };

    await expect(
      service().reportActivity("agent-1", activity),
    ).resolves.toEqual({
      worktreeId: "worktree-1",
      branch: "feature/AIDE-24",
      headSha: "def",
      upstream: "origin/feature/AIDE-24",
      ahead: 1,
      behind: 0,
      syncState: "AHEAD",
      baseAhead: 2,
      baseBehind: 0,
      hasStagedChanges: false,
      hasUnstagedChanges: true,
      observedAt: activity.observedAt,
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "worktree-1",
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(0) } }],
      },
      data: {
        branch: "feature/AIDE-24",
        headSha: "def",
        upstream: "origin/feature/AIDE-24",
        ahead: 1,
        behind: 0,
        syncState: "AHEAD",
        baseAhead: 2,
        baseBehind: 0,
        lastCheckedAt: new Date(0),
        hasStagedChanges: false,
        hasUnstagedChanges: true,
        cleanForAutoBuild: false,
      },
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ codebase: { agentId: "agent-1" } }),
      }),
    );

    findFirst.mockResolvedValueOnce(null);
    await expect(service().reportActivity("agent-2", activity)).rejects.toThrow(
      "source was not found",
    );
  });

  test("atomically ignores activity older than the stored observation", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    getPrismaClient.mockResolvedValue({
      worktree: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: "worktree-1", codebaseId: "codebase-1" }),
        updateMany,
      },
    });
    const publish = vi.spyOn(agentEventBus, "publish");

    await service().reportActivity("agent-1", {
      codebaseId: "codebase-1",
      gitDirectory: "/repo/.git",
      branch: "stale-branch",
      observedAt: new Date(5).toISOString(),
    });

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "worktree-1",
          OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(5) } }],
        },
      }),
    );
    expect(publish).not.toHaveBeenCalledWith(
      WORKTREE_CHANGED_TOPIC,
      expect.anything(),
    );
    publish.mockRestore();
  });

  test("deletes a hidden inspection job when inspection fails", async () => {
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob: vi.fn().mockResolvedValue({ id: "inspect-1" }),
      getJob: vi.fn().mockResolvedValue({
        id: "inspect-1",
        status: "FAILED",
        resultJson: null,
        error: "Inspection failed",
      }),
    } as unknown as AgentControlService;
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue({
          id: "worktree-1",
          codebaseId: "codebase-1",
          folder: "/repo",
          gitDirectory: "/repo/.git",
          baseBranchOverride: null,
          missingAt: null,
          availability: "AVAILABLE",
          codebase: {
            agentId: "agent-1",
            defaultBranch: "main",
            agent: {
              lastSeenAt: new Date(),
              disconnectedAt: null,
              capabilitiesJson: JSON.stringify(["worktree.inspect"]),
            },
            repository: { canonicalOrigin: "github.com/openai/codex" },
          },
        }),
      },
      agentJob: { findFirst: vi.fn().mockResolvedValue(null), deleteMany },
      worktreeMove: { findFirst: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      service(control).inspect("worktree-1", "request-1"),
    ).rejects.toThrow("Inspection failed");
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: "inspect-1",
        visibility: "SYSTEM",
        AND: [SETTLED_AGENT_JOB_WHERE],
      },
    });
  });

  describe("inspection job notifications", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function inspection() {
      const getJob = vi.fn().mockResolvedValue({
        id: "inspect-1",
        status: "RUNNING",
      });
      const cancelJob = vi.fn().mockResolvedValue({});
      const createJob = vi.fn().mockResolvedValue({ id: "inspect-1" });
      const findFirst = vi.fn().mockResolvedValue(null);
      getPrismaClient.mockResolvedValue({
        worktree: {
          findUnique: vi.fn().mockResolvedValue({
            id: "worktree-1",
            codebaseId: "codebase-1",
            folder: "/repo",
            gitDirectory: "/repo/.git",
            baseBranchOverride: null,
            missingAt: null,
            availability: "AVAILABLE",
            codebase: {
              agentId: "agent-1",
              defaultBranch: "main",
              agent: {
                lastSeenAt: new Date(),
                disconnectedAt: null,
                capabilitiesJson: JSON.stringify(["worktree.inspect"]),
              },
              repository: { canonicalOrigin: "github.com/openai/codex" },
            },
          }),
        },
        agentJob: {
          findFirst,
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      });
      const control = {
        registerCompletionHandler: vi.fn(),
        getJob,
        cancelJob,
        createJob,
      } as unknown as AgentControlService;
      const completed = {
        id: "inspect-1",
        status: "SUCCEEDED",
        resultJson: JSON.stringify({ detail: { commits: [], changes: [] } }),
        error: null,
      };
      return { control, getJob, cancelJob, createJob, findFirst, completed };
    }

    test("loads completed inspection results when the completion event is missed", async () => {
      const { control, getJob, cancelJob, completed } = inspection();
      const result = service(control).inspect("worktree-1", "request-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(getJob).toHaveBeenCalledOnce();

      getJob.mockResolvedValue(completed);
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(result).resolves.toMatchObject({ commits: [], changes: [] });
      expect(cancelJob).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    test("continues behind a finished blocking job without a completion event", async () => {
      const { control, getJob, createJob, findFirst, completed } = inspection();
      findFirst.mockResolvedValueOnce({
        id: "blocking-job",
        idempotencyKey: "another-request",
        kind: "worktree.operation",
      });
      const result = service(control).inspect("worktree-1", "request-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(createJob).not.toHaveBeenCalled();

      getJob.mockResolvedValue(completed);
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(result).resolves.toMatchObject({ commits: [], changes: [] });
      expect(createJob).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    test("uses the final persisted result at the deadline before cancelling", async () => {
      const { control, getJob, cancelJob, completed } = inspection();
      const deadline = Date.now() + 30_000;
      getJob.mockImplementation(() =>
        Promise.resolve(
          Date.now() >= deadline
            ? completed
            : { id: "inspect-1", status: "RUNNING" },
        ),
      );
      const result = service(control).inspect("worktree-1", "request-1");

      await vi.advanceTimersByTimeAsync(30_000);

      await expect(result).resolves.toMatchObject({ commits: [], changes: [] });
      expect(cancelJob).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    test("still responds immediately to events after a fallback poll", async () => {
      const { control, getJob, completed } = inspection();
      const result = service(control).inspect("worktree-1", "request-1");
      await vi.advanceTimersByTimeAsync(1_000);

      getJob.mockResolvedValue(completed);
      agentEventBus.publish(agentJobChangedTopic("inspect-1"), {});
      await vi.advanceTimersByTimeAsync(0);

      await expect(result).resolves.toMatchObject({ commits: [], changes: [] });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("workflow Git state refresh", () => {
    function refreshFixture() {
      const runnable = {
        id: "worktree-1",
        codebaseId: "codebase-1",
        folder: "/repo/linked",
        gitDirectory: "/repo/.git/worktrees/linked",
        missingAt: null,
        availability: "AVAILABLE",
        hasConflicts: true,
        rebaseInProgress: true,
        codebase: {
          agentId: "agent-1",
          agent: {
            lastSeenAt: new Date(),
            disconnectedAt: null,
            capabilitiesJson: JSON.stringify([WORKTREE_GIT_INSPECT_JOB_KIND]),
          },
          repository: { canonicalOrigin: "github.com/acme/widgets" },
        },
      };
      const state = {
        dirty: false,
        hasConflicts: false,
        rebaseInProgress: false,
        mergeInProgress: false,
      };
      const completed = {
        status: "SUCCEEDED",
        resultJson: JSON.stringify({ state }),
        error: null,
      };
      const createJob = vi.fn().mockResolvedValue({ id: "refresh-job" });
      const getJob = vi.fn().mockResolvedValue(completed);
      const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
      getPrismaClient.mockResolvedValue({
        worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
        agentJob: {
          findFirst: vi.fn().mockResolvedValue(null),
          deleteMany,
        },
      });
      const instance = service({
        registerCompletionHandler: vi.fn(),
        createJob,
        getJob,
      } as unknown as AgentControlService);
      return { instance, state, completed, createJob, getJob, deleteMany };
    }

    test("waits for a fresh agent read instead of returning persisted flags", async () => {
      const fixture = refreshFixture();
      const completion = Promise.withResolvers<typeof fixture.completed>();
      fixture.getJob.mockReturnValueOnce(completion.promise);

      const refreshing = fixture.instance.refreshGitState(
        "worktree-1",
        "workflow-request",
      );
      await vi.waitFor(() => expect(fixture.getJob).toHaveBeenCalledOnce());
      expect(fixture.deleteMany).not.toHaveBeenCalled();
      completion.resolve(fixture.completed);

      await expect(refreshing).resolves.toEqual(fixture.state);
      expect(fixture.createJob).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "agent-1",
          codebaseId: "codebase-1",
          worktreeId: "worktree-1",
          kind: WORKTREE_GIT_INSPECT_JOB_KIND,
          payload: {
            action: "REFRESH",
            codebaseId: "codebase-1",
            folder: "/repo/linked",
            gitDirectory: "/repo/.git/worktrees/linked",
            expectedOrigin: "github.com/acme/widgets",
          },
          visibility: "SYSTEM",
        }),
      );
      expect(fixture.deleteMany).toHaveBeenCalledWith({
        where: {
          id: "refresh-job",
          visibility: "SYSTEM",
          AND: [SETTLED_AGENT_JOB_WHERE],
        },
      });
    });

    test("reads again after an earlier refresh succeeds", async () => {
      const fixture = refreshFixture();
      await fixture.instance.refreshGitState("worktree-1", "first-request");
      const changed = { ...fixture.state, dirty: true, hasConflicts: true };
      fixture.getJob.mockResolvedValue({
        ...fixture.completed,
        resultJson: JSON.stringify({ state: changed }),
      });

      await expect(
        fixture.instance.refreshGitState("worktree-1", "next-request"),
      ).resolves.toEqual(changed);
      expect(fixture.createJob).toHaveBeenCalledTimes(2);
      expect(fixture.deleteMany).toHaveBeenCalledTimes(2);
    });

    test.each([
      {
        status: "FAILED",
        resultJson: null,
        error: "Agent could not read Git status",
        message: "Agent could not read Git status",
      },
      {
        status: "SUCCEEDED",
        resultJson: JSON.stringify({ state: { dirty: false } }),
        error: null,
        message: "hasConflicts",
      },
    ])("fails closed and cleans up incomplete reads: $status", async (job) => {
      const fixture = refreshFixture();
      fixture.getJob.mockResolvedValue(job);

      await expect(
        fixture.instance.refreshGitState("worktree-1", "workflow-request"),
      ).rejects.toThrow(job.message);
      expect(fixture.deleteMany).toHaveBeenCalledOnce();
    });
  });

  describe("concurrent read-only inspections", () => {
    function inspection() {
      const runnable = {
        id: "worktree-1",
        codebaseId: "codebase-1",
        folder: "/repo",
        gitDirectory: "/repo/.git",
        branch: "feature/one",
        headSha: "head-1",
        codeStateHash: "state-1",
        baseBranchOverride: null as string | null,
        missingAt: null,
        availability: "AVAILABLE",
        codebase: {
          agentId: "agent-1",
          defaultBranch: "main",
          agent: {
            lastSeenAt: new Date(),
            disconnectedAt: null,
            capabilitiesJson: JSON.stringify([
              "worktree.git.inspect",
              "worktree.diff.inspect",
            ]),
          },
          repository: { canonicalOrigin: "github.com/acme/widgets" },
        },
      };
      const state = {
        dirty: true,
        branches: [],
        branchesTruncated: false,
        stashes: [],
        stashesTruncated: false,
      };
      const diff = { patch: "+ready" };
      const completed = {
        status: "SUCCEEDED",
        resultJson: JSON.stringify({ state, diff }),
        error: null,
      };
      const completion = Promise.withResolvers<typeof completed>();
      const getJob = vi.fn(() => completion.promise);
      const createJob = vi.fn().mockResolvedValue({ id: "inspection-job" });
      const findUnique = vi.fn(async () => structuredClone(runnable));
      const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
      getPrismaClient.mockResolvedValue({
        worktree: { findUnique },
        agentJob: { findFirst: vi.fn().mockResolvedValue(null), deleteMany },
      });
      const control = {
        registerCompletionHandler: vi.fn(),
        createJob,
        getJob,
      } as unknown as AgentControlService;
      const instance = service(control);
      const read = (kind: "state" | "diff", requestId: string) =>
        kind === "state"
          ? instance.inspectGitState("worktree-1", requestId)
          : instance.inspectDiff("worktree-1", { scope: "BRANCH" }, requestId);
      return {
        instance,
        read,
        runnable,
        state,
        diff,
        completed,
        completion,
        getJob,
        createJob,
        findUnique,
        deleteMany,
      };
    }

    test.each(["state", "diff"] as const)(
      "shares concurrent %s reads and cleans up once without caching results",
      async (kind) => {
        const fixture = inspection();
        const first = fixture.read(kind, "first-request");
        const second =
          kind === "state"
            ? fixture.read(kind, "second-request")
            : fixture.instance.inspectDiff(
                "worktree-1",
                {
                  scope: "BRANCH",
                  path: null,
                  previousPath: null,
                  commitSha: null,
                },
                "second-request",
              );
        await vi.waitFor(() => expect(fixture.getJob).toHaveBeenCalledOnce());
        expect(fixture.findUnique).toHaveBeenCalledTimes(2);
        expect(fixture.createJob).toHaveBeenCalledOnce();

        fixture.completion.resolve(fixture.completed);
        await expect(Promise.all([first, second])).resolves.toEqual([
          fixture[kind],
          fixture[kind],
        ]);
        expect(fixture.deleteMany).toHaveBeenCalledOnce();

        await fixture.read(kind, "fresh-request");
        expect(fixture.createJob).toHaveBeenCalledTimes(2);
        expect(fixture.deleteMany).toHaveBeenCalledTimes(2);
      },
    );

    test.each(["state", "diff"] as const)(
      "rechecks availability before joining an in-flight %s read",
      async (kind) => {
        const fixture = inspection();
        const first = fixture.read(kind, "first-request");
        await vi.waitFor(() => expect(fixture.getJob).toHaveBeenCalledOnce());
        fixture.runnable.availability = "UNAVAILABLE";

        await expect(fixture.read(kind, "second-request")).rejects.toThrow(
          "Worktree is unavailable",
        );
        fixture.completion.resolve(fixture.completed);
        await first;
        expect(fixture.createJob).toHaveBeenCalledOnce();
      },
    );

    test.each(["state", "diff"] as const)(
      "releases failed %s reads so later requests can retry",
      async (kind) => {
        const fixture = inspection();
        const results = Promise.allSettled([
          fixture.read(kind, "first-request"),
          fixture.read(kind, "second-request"),
        ]);
        await vi.waitFor(() => expect(fixture.getJob).toHaveBeenCalledOnce());
        fixture.completion.reject(new Error("Agent connection failed"));
        expect((await results).map((result) => result.status)).toEqual([
          "rejected",
          "rejected",
        ]);
        expect(fixture.deleteMany).toHaveBeenCalledOnce();

        fixture.getJob.mockResolvedValue(fixture.completed);
        await fixture.read(kind, "retry-request");
        expect(fixture.createJob).toHaveBeenCalledTimes(2);
      },
    );

    test.each(["state", "diff"] as const)(
      "keeps %s reads separate when checkout identity changes",
      async (kind) => {
        for (const field of [
          "id",
          "codebaseId",
          "folder",
          "gitDirectory",
          "branch",
          "headSha",
          "codeStateHash",
          "baseBranchOverride",
        ] as const) {
          const fixture = inspection();
          const first = fixture.read(kind, "first-request");
          await vi.waitFor(() => expect(fixture.getJob).toHaveBeenCalledOnce());
          fixture.runnable[field] = "changed";
          const second = fixture.read(kind, "second-request");
          await vi.waitFor(() =>
            expect(fixture.createJob).toHaveBeenCalledTimes(2),
          );
          fixture.completion.resolve(fixture.completed);
          await Promise.all([first, second]);
          expect(fixture.deleteMany).toHaveBeenCalledTimes(2);
        }
      },
    );

    test.each([
      { scope: "STAGED" },
      { scope: "BRANCH", path: "after.swift" },
      { scope: "BRANCH", previousPath: "before.swift" },
      { scope: "BRANCH", commitSha: "commit-2" },
    ] satisfies Array<Parameters<WorktreesService["inspectDiff"]>[1]>)(
      "keeps diff selections separate: %j",
      async (selection) => {
        const fixture = inspection();
        const first = fixture.instance.inspectDiff(
          "worktree-1",
          { scope: "BRANCH" },
          "first-request",
        );
        const second = fixture.instance.inspectDiff(
          "worktree-1",
          selection,
          "second-request",
        );
        await vi.waitFor(() =>
          expect(fixture.createJob).toHaveBeenCalledTimes(2),
        );
        fixture.completion.resolve(fixture.completed);
        await Promise.all([first, second]);
      },
    );
  });

  test("waits for a racing diff job and retries lazy diff inspection", async () => {
    const conflict = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["codebaseId"] },
    });
    const createJob = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ id: "diff-2" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
      getJob: vi.fn((id: string) =>
        Promise.resolve(
          id === "diff-active"
            ? {
                id,
                status: "SUCCEEDED",
                resultJson: '{"diff":{"files":[]}}',
                error: null,
              }
            : {
                id,
                status: "SUCCEEDED",
                resultJson: '{"diff":{"patch":"+ready"}}',
                error: null,
              },
        ),
      ),
    } as unknown as AgentControlService;
    const runnable = {
      id: "worktree-1",
      codebaseId: "codebase-1",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      baseBranchOverride: null,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        agentId: "agent-1",
        defaultBranch: "main",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify(["worktree.diff.inspect"]),
        },
        repository: { canonicalOrigin: "github.com/openai/codex" },
      },
    };
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "diff-active",
        idempotencyKey: "another-request",
        kind: "worktree.diff.inspect",
      })
      .mockResolvedValueOnce(null);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
      agentJob: { findFirst, deleteMany },
    });

    await expect(
      service(control).inspectDiff(
        "worktree-1",
        { scope: "BRANCH", path: "Sources/App.swift" },
        "request-2",
      ),
    ).resolves.toEqual({ patch: "+ready" });
    expect(createJob).toHaveBeenCalledTimes(2);
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: "diff-2",
        visibility: "SYSTEM",
        AND: [SETTLED_AGENT_JOB_WHERE],
      },
    });
  });

  test("holds a Git state inspection behind unrelated codebase work", async () => {
    const createJob = vi.fn().mockResolvedValue({ id: "git-state-1" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
      getJob: vi.fn((id: string) =>
        Promise.resolve({
          id,
          status: "SUCCEEDED",
          resultJson:
            id === "sync-active"
              ? "{}"
              : JSON.stringify({
                  state: {
                    dirty: true,
                    branches: [],
                    branchesTruncated: false,
                    stashes: [],
                    stashesTruncated: false,
                  },
                }),
          error: null,
        }),
      ),
    } as unknown as AgentControlService;
    const runnable = {
      id: "worktree-1",
      codebaseId: "codebase-1",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      baseBranchOverride: null,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        agentId: "agent-1",
        defaultBranch: "main",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify([WORKTREE_GIT_INSPECT_JOB_KIND]),
        },
        repository: { canonicalOrigin: "github.com/openai/codex" },
      },
    };
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: "sync-active",
        idempotencyKey: "another-request",
        kind: "worktree.operation",
      })
      .mockResolvedValueOnce(null);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
      agentJob: { findFirst, deleteMany },
    });

    await expect(
      service(control).inspectGitState("worktree-1", "request-1"),
    ).resolves.toMatchObject({ dirty: true });
    expect(findFirst).toHaveBeenCalledTimes(2);
    expect(createJob).toHaveBeenCalledOnce();
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({ kind: WORKTREE_GIT_INSPECT_JOB_KIND }),
    );
  });

  test("serializes diff image transfers behind other diff jobs", async () => {
    const createJob = vi.fn().mockResolvedValue({ id: "asset-job" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
      getJob: vi.fn((id: string) =>
        Promise.resolve({
          id,
          status: "SUCCEEDED",
          resultJson: '{"exitCode":0}',
          error: null,
        }),
      ),
    } as unknown as AgentControlService;
    const runnable = {
      id: "worktree-1",
      codebaseId: "codebase-1",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      baseBranchOverride: null,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        agentId: "agent-1",
        defaultBranch: "main",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify([WORKTREE_DIFF_ASSET_JOB_KIND]),
        },
        repository: { canonicalOrigin: "github.com/openai/codex" },
      },
    };
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: "diff-active",
        idempotencyKey: "another-request",
        kind: "worktree.diff.inspect",
      })
      .mockResolvedValueOnce(null);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktree: { findUnique: vi.fn().mockResolvedValue(runnable) },
      agentJob: { findFirst, deleteMany },
    });

    await service(control).prepareDiffAsset(
      "worktree-1",
      {
        scope: "STAGED",
        path: "after.png",
        previousPath: "before.png",
        side: "BEFORE",
      },
      "upload-1",
    );

    expect(createJob).toHaveBeenCalledOnce();
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: WORKTREE_DIFF_ASSET_JOB_KIND,
        payload: expect.objectContaining({ previousPath: "before.png" }),
      }),
    );
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: "asset-job",
        visibility: "SYSTEM",
        AND: [SETTLED_AGENT_JOB_WHERE],
      },
    });
  });

  test("starts a demand-scoped watcher and stops it after unsubscribe", async () => {
    const createJob = vi
      .fn()
      .mockResolvedValueOnce({ id: "watch-start" })
      .mockResolvedValueOnce({ id: "watch-stop" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
      getJob: vi.fn((id: string) =>
        Promise.resolve({
          id,
          status: "SUCCEEDED",
          resultJson: '{"exitCode":0}',
          error: null,
        }),
      ),
    } as unknown as AgentControlService;
    const runnable = {
      id: "worktree-1",
      codebaseId: "codebase-1",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      baseBranchOverride: null,
      missingAt: null,
      availability: "AVAILABLE",
      codebase: {
        agentId: "agent-1",
        defaultBranch: "main",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify(["worktree.watch"]),
        },
        repository: { canonicalOrigin: "github.com/openai/codex" },
      },
    };
    const prisma = {
      worktree: {
        findUnique: vi.fn().mockResolvedValue(runnable),
        findFirst: vi.fn().mockResolvedValue({ id: "worktree-1" }),
      },
      agentJob: {
        findFirst: vi.fn().mockResolvedValue({ id: "active-operation" }),
        deleteMany: vi.fn(),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);
    const worktrees = service(control);
    const iterator = worktrees.subscribeInspection("worktree-1");
    const next = iterator.next();
    await vi.waitFor(() => expect(control.createJob).toHaveBeenCalledTimes(1));

    await worktrees.reportActivity("agent-1", {
      codebaseId: "codebase-1",
      gitDirectory: "/repo/.git",
      observedAt: new Date(0).toISOString(),
    });
    await expect(next).resolves.toMatchObject({
      value: {
        worktreeInspectionChanged: { worktreeId: "worktree-1" },
      },
    });
    await iterator.return(undefined);

    expect(control.createJob).toHaveBeenCalledTimes(2);
    expect(prisma.agentJob.findFirst).not.toHaveBeenCalled();
    expect(control.createJob).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: "worktree.watch",
        payload: expect.objectContaining({ action: "START" }),
      }),
    );
    expect(control.createJob).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: "worktree.watch",
        payload: expect.objectContaining({ action: "STOP" }),
      }),
    );
    expect(createJob.mock.calls[0]?.[0]).not.toHaveProperty("codebaseId");
    expect(createJob.mock.calls[1]?.[0]).not.toHaveProperty("codebaseId");
  });

  test("starts a durable move only for a clean matching repository checkout", async () => {
    const source = {
      id: "worktree-source",
      codebaseId: "codebase-source",
      folder: "/source-linked",
      gitDirectory: "/source/.git/worktrees/source-linked",
      branch: "feature/move",
      headSha: "abc",
      primary: false,
      missingAt: null,
      availability: "AVAILABLE",
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      pushStatus: "READY",
      codebase: {
        id: "codebase-source",
        agentId: "agent-source",
        repositoryId: "repository-1",
        folder: "/source",
        defaultBranch: "main",
        agent: {
          lastSeenAt: new Date(),
          disconnectedAt: null,
          capabilitiesJson: JSON.stringify([
            WORKTREE_MOVE_PUSH_JOB_KIND,
            "worktree.delete",
          ]),
        },
        repository: {
          canonicalOrigin: "github.com/openai/codex",
        },
      },
    };
    const target = {
      id: "codebase-target",
      agentId: "agent-target",
      repositoryId: "repository-1",
      folder: "/target",
      defaultBranch: "main",
      availability: "AVAILABLE",
      agent: {
        lastSeenAt: new Date(),
        disconnectedAt: null,
        capabilitiesJson: JSON.stringify([WORKTREE_MOVE_CHECKOUT_JOB_KIND]),
      },
      repository: { canonicalOrigin: "github.com/openai/codex" },
    };
    const move = {
      id: "move-1",
      requestId: "request-1",
      sourceWorktreeId: source.id,
      sourceCodebaseId: source.codebaseId,
      targetCodebaseId: target.id,
      targetWorktreeId: null,
      destinationMode: "NEW",
      branch: source.branch,
      headSha: source.headSha,
      baseBranch: "main",
      deleteSource: true,
      status: "PUSHING",
      sourceJobId: null,
    };
    const update = vi.fn().mockImplementation(({ data }) => ({
      ...move,
      ...data,
    }));
    getPrismaClient.mockResolvedValue({
      worktree: {
        findUnique: vi.fn().mockResolvedValue(source),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      codebase: { findUnique: vi.fn().mockResolvedValue(target) },
      agentJob: { findFirst: vi.fn().mockResolvedValue(null) },
      worktreeMove: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(move),
        update,
      },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "push-job" });
    const control = {
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService;

    await expect(
      service(control).moveWorktree({
        sourceWorktreeId: source.id,
        targetCodebaseId: target.id,
        targetWorktreeId: null,
        deleteSource: true,
        requestId: "request-1",
      }),
    ).resolves.toMatchObject({ sourceJobId: "push-job" });
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: WORKTREE_MOVE_PUSH_JOB_KIND,
        agentId: "agent-source",
        payload: expect.objectContaining({
          branch: "feature/move",
          expectedHeadSha: "abc",
        }),
      }),
    );
  });

  test("advances a successful source push into destination checkout", async () => {
    const handlers = new Map<string, (job: never) => Promise<void>>();
    const createJob = vi.fn().mockResolvedValue({ id: "checkout-job" });
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) =>
        handlers.set(kind, handler),
      ),
      createJob,
    } as unknown as AgentControlService;
    const move = {
      id: "move-1",
      sourceWorktreeId: "source-worktree",
      sourceCodebaseId: "source-codebase",
      targetCodebaseId: "target-codebase",
      targetWorktreeId: null,
      destinationMode: "NEW",
      branch: "feature/move",
      headSha: "abc",
      baseBranch: "main",
      status: "PUSHING",
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktreeMove: {
        findUnique: vi.fn().mockResolvedValue(move),
        updateMany,
      },
      codebase: {
        findUnique: vi.fn().mockResolvedValue({
          id: "target-codebase",
          agentId: "target-agent",
          folder: "/target",
          agent: {
            lastSeenAt: new Date(),
            disconnectedAt: null,
            capabilitiesJson: JSON.stringify([WORKTREE_MOVE_CHECKOUT_JOB_KIND]),
          },
          repository: { canonicalOrigin: "github.com/openai/codex" },
        }),
      },
      worktree: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    service(control);

    await handlers.get(WORKTREE_MOVE_PUSH_JOB_KIND)!({
      id: "push-job",
      payloadJson: JSON.stringify({ moveId: move.id }),
      status: "SUCCEEDED",
      resultJson: JSON.stringify({
        branch: move.branch,
        headSha: move.headSha,
      }),
      error: null,
    } as never);

    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: WORKTREE_MOVE_CHECKOUT_JOB_KIND,
        agentId: "target-agent",
      }),
    );
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "CHECKING_OUT",
          targetJobId: "checkout-job",
        }),
      }),
    );
  });

  test("persists a recoverable stash decision from destination checkout", async () => {
    const handlers = new Map<string, (job: never) => Promise<void>>();
    const control = {
      registerCompletionHandler: vi.fn((kind, handler) =>
        handlers.set(kind, handler),
      ),
    } as unknown as AgentControlService;
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      worktreeMove: {
        findUnique: vi.fn().mockResolvedValue({
          id: "move-1",
          sourceWorktreeId: "source-worktree",
          sourceCodebaseId: "source-codebase",
          status: "CHECKING_OUT",
        }),
        updateMany,
      },
    });
    service(control);

    await handlers.get(WORKTREE_MOVE_CHECKOUT_JOB_KIND)!({
      id: "checkout-job",
      payloadJson: JSON.stringify({ moveId: "move-1" }),
      status: "SUCCEEDED",
      resultJson: JSON.stringify({
        outcome: "NEEDS_STASH",
        message: "README.md would be overwritten",
      }),
      error: null,
    } as never);

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "AWAITING_STASH",
          error: "README.md would be overwritten",
        }),
      }),
    );
  });
});

describe("worktreeDisplayPath", () => {
  test("uses the agent repository root for paths inside it", () => {
    expect(
      worktreeDisplayPath(
        "/Users/test/Repositories/codex/.worktrees/feature",
        "/Users/test/Repositories",
      ),
    ).toBe("codex/.worktrees/feature");
  });

  test("uses the full directory for worktrees outside the repository root", () => {
    expect(
      worktreeDisplayPath(
        "/Users/test/Worktrees/feature",
        "/Users/test/Repositories",
      ),
    ).toBe("/Users/test/Worktrees/feature");
  });

  test("uses the full directory when no root is configured", () => {
    expect(worktreeDisplayPath("/Users/test/Repositories/codex", null)).toBe(
      "/Users/test/Repositories/codex",
    );
  });

  test("handles Windows repository directories on a non-Windows server", () => {
    expect(
      worktreeDisplayPath(
        "C:\\Users\\test\\Repositories\\codex",
        "C:\\Users\\test\\Repositories",
      ),
    ).toBe("codex");
    expect(
      worktreeDisplayPath(
        "D:\\Worktrees\\feature",
        "C:\\Users\\test\\Repositories",
      ),
    ).toBe("D:\\Worktrees\\feature");
  });
  test.each([
    [true, "SPREAD", null, "stone"],
    [true, "RANDOM", null, "sky"],
    [false, "SPREAD", null, null],
    [true, "SPREAD", "red", "red"],
  ])(
    "automatic colors enabled=%s mode=%s preserve=%s",
    async (enabled, mode, existing, expected) => {
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      let complete:
        ((job: Record<string, unknown>) => Promise<void>) | undefined;
      const control = {
        registerCompletionHandler: vi.fn((kind, handler) => {
          if (kind === WORKTREE_BRANCH_JOB_KIND) complete = handler;
        }),
      } as unknown as AgentControlService;
      const projected = {
        id: "created",
        highlightColor: existing,
        initialHighlightApplied: false,
      };
      const update = vi.fn(async ({ data }) => {
        Object.assign(projected, data);
        return projected;
      });
      const tx = {
        codebase: {
          findUnique: vi.fn().mockResolvedValue({ localBranchesJson: "[]" }),
          update: vi.fn(),
        },
        worktreeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            autoAssignHighlightColor: enabled,
            highlightColorMode: mode,
          }),
        },
        worktree: {
          upsert: vi.fn().mockResolvedValue(projected),
          update,
          findMany: vi
            .fn()
            .mockResolvedValue([
              { highlightColor: "gray" },
              { highlightColor: "red" },
            ]),
        },
      };
      getPrismaClient.mockResolvedValue({
        $transaction: vi.fn((callback) => callback(tx)),
      });
      service(control);
      const job = {
        codebaseId: "codebase-1",
        worktreeId: null,
        status: "SUCCEEDED",
        resultJson: JSON.stringify({
          worktree: report().worktrees[0],
          baseBranch: "main",
        }),
      };
      await complete!(job);
      expect(projected.highlightColor).toBe(expected);
      expect(projected.initialHighlightApplied).toBe(true);
      projected.highlightColor = null;
      await complete!(job);
      expect(projected.highlightColor).toBeNull();
      expect(update).toHaveBeenCalledOnce();
      vi.restoreAllMocks();
    },
  );
});
