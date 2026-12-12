import { beforeEach, describe, expect, test, vi } from "vitest";

const getPrismaClient = vi.hoisted(() => vi.fn());

vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

import {
  agentEventBus,
  ACTION_CENTER_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
} from "@/services/agent-control";

import { ActionCenterService } from "./action-center.service";

const at = (hour: number) =>
  new Date(`2026-07-26T${String(hour).padStart(2, "0")}:00:00.000Z`);
const worktree = {
  id: "worktree-1",
  folder: "feature-aide",
  branch: "feature/AIDE-101-action-center",
  highlightColor: "blue",
};
const questionBatch = {
  id: "batch-1",
  createdAt: at(9),
  error: "Native submission was rejected",
  questions: [
    {
      id: "question-1",
      fieldJson: JSON.stringify({
        key: "approach",
        type: "string",
        options: [{ value: "recommended", label: "Recommended" }],
      }),
      position: 0,
      header: "Approach",
      prompt: "Which approach should be used?",
      multiSelect: false,
      allowCustom: true,
      options: [
        {
          id: "option-1",
          position: 0,
          label: "Recommended",
          description: "Use the recommended approach.",
        },
      ],
    },
  ],
};

function build(overrides: Record<string, unknown>) {
  return {
    id: "build-active",
    worktreeId: "worktree-1",
    codebaseId: "codebase-1",
    configurationId: "configuration-1",
    status: "RUNNING",
    destinationType: "SIMULATOR",
    destinationJson: JSON.stringify({
      type: "SIMULATOR",
      id: "sim-1",
      name: "iPhone 17 Pro",
      platform: "iOS Simulator",
      osVersion: "26.0",
      state: "Booted",
    }),
    error: null,
    createdAt: at(8),
    startedAt: at(8),
    finishedAt: null,
    updatedAt: at(8),
    worktree,
    codebase: { repository: { name: "aide" } },
    configuration: { name: "Debug" },
    artifacts: [],
    deployments: [],
    ...overrides,
  };
}

const reasonPriority = {
  QUESTION: 0,
  BLOCKED: 1,
  FAILED: 2,
  UNRUN_BUILD: 3,
  ACTIVE: 7,
} as const;

function actionCenterIndex(acknowledgedResourceIds: string[] = []) {
  const acknowledged = new Set(acknowledgedResourceIds);
  const rows = [
    {
      resourceKind: "PLAN",
      resourceId: "plan-question",
      reason: "QUESTION",
      key: "PLAN:plan-question",
      updatedAt: at(12).toISOString(),
    },
    {
      resourceKind: "WORKFLOW",
      resourceId: "workflow-blocked",
      reason: "BLOCKED",
      key: "WORKFLOW:workflow-blocked",
      updatedAt: at(10).toISOString(),
    },
    {
      resourceKind: "SESSION",
      resourceId: "session-failed",
      reason: "FAILED",
      key: "SESSION:session-failed",
      updatedAt: at(11).toISOString(),
    },
    {
      resourceKind: "BUILD",
      resourceId: "build-failed",
      reason: "FAILED",
      key: "BUILD:build-failed",
      updatedAt: at(9).toISOString(),
    },
    {
      resourceKind: "BUILD",
      resourceId: "build-unrun-new",
      reason: "UNRUN_BUILD",
      key: "BUILD:build-unrun-new",
      updatedAt: at(7).toISOString(),
    },
    {
      resourceKind: "BUILD",
      resourceId: "build-active",
      reason: "ACTIVE",
      key: "BUILD:build-active",
      updatedAt: at(8).toISOString(),
    },
  ]
    .filter(({ resourceId }) => !acknowledged.has(resourceId))
    .map((row) => ({
      ...row,
      priority: reasonPriority[row.reason as keyof typeof reasonPriority],
    }));

  return vi.fn().mockImplementation((query: string, ...values: unknown[]) => {
    if (query.includes("COUNT(*)")) {
      return Promise.resolve([
        {
          totalCount: rows.length,
          needsAttentionCount: rows.filter(({ reason }) => reason !== "ACTIVE")
            .length,
        },
      ]);
    }
    const hasCursor = values[2] === 1;
    const cursorPriority = Number(values[3]);
    const cursorUpdatedAt = String(values[5]);
    const cursorKey = String(values[7]);
    const limit = Number(values[8]);
    const remaining = hasCursor
      ? rows.filter((row) => {
          const { priority } = row;
          return (
            priority > cursorPriority ||
            (priority === cursorPriority &&
              (row.updatedAt < cursorUpdatedAt ||
                (row.updatedAt === cursorUpdatedAt && row.key > cursorKey)))
          );
        })
      : rows;
    return Promise.resolve(remaining.slice(0, limit));
  });
}

function prisma(
  overrides: Record<string, unknown> = {},
  acknowledgedResourceIds: string[] = [],
) {
  const plan = {
    id: "plan-question",
    kind: "PLAN",
    displayNumber: 4,
    status: "IN_PROGRESS",
    phase: "WAITING_FOR_ANSWER",
    initialPrompt: "Choose how the Action Center should be organized.",
    repositoryName: "aide",
    branch: worktree.branch,
    error: null,
    createdAt: at(7),
    finishedAt: null,
    updatedAt: at(12),
    worktree,
    questionBatches: [questionBatch],
  };
  const sessionFailure = {
    ...plan,
    id: "session-failed",
    kind: "SESSION",
    displayNumber: 7,
    status: "FAILED",
    phase: "FAILED",
    initialPrompt: "Implement the Action Center.",
    error: "Provider stopped unexpectedly",
    finishedAt: at(11),
    updatedAt: at(11),
    questionBatches: [],
  };
  const blockedWorkflow = {
    id: "workflow-blocked",
    displayNumber: 2,
    status: "BLOCKED",
    phase: "SESSION_DATA_INVALID",
    generation: 0,
    triggerSubjectKey: "AIDE-101",
    blockedReason: "Required worktree data is missing",
    error: null,
    queuedAt: at(6),
    finishedAt: null,
    createdAt: at(6),
    updatedAt: at(10),
    sessionDataJson: JSON.stringify({ worktree: { id: worktree.id } }),
    workflow: { name: "Implement ticket" },
    attempts: [],
  };
  const activeBuild = build({});
  const failedBuild = build({
    id: "build-failed",
    status: "FAILED",
    error: "xcodebuild failed",
    finishedAt: at(9),
    updatedAt: at(9),
  });
  const newestUnrun = build({
    id: "build-unrun-new",
    status: "SUCCEEDED",
    createdAt: at(7),
    finishedAt: at(7),
    updatedAt: at(7),
    artifacts: [{ kind: "RUNNABLE_APP" }],
  });
  const olderUnrun = build({
    id: "build-unrun-old",
    status: "SUCCEEDED",
    createdAt: at(5),
    finishedAt: at(5),
    updatedAt: at(5),
    artifacts: [{ kind: "RUNNABLE_APP" }],
  });
  const allBuilds = [activeBuild, failedBuild, newestUnrun, olderUnrun];
  return {
    $queryRawUnsafe: actionCenterIndex(acknowledgedResourceIds),
    agentRun: {
      findMany: vi
        .fn()
        .mockImplementation(({ where }) =>
          Promise.resolve(
            [plan, sessionFailure].filter((run) =>
              where.id.in.includes(run.id),
            ),
          ),
        ),
    },
    workflowRun: {
      findMany: vi
        .fn()
        .mockImplementation(({ where }) =>
          Promise.resolve(
            [blockedWorkflow].filter((run) => where.id.in.includes(run.id)),
          ),
        ),
    },
    build: {
      findMany: vi
        .fn()
        .mockImplementation(({ where }) =>
          Promise.resolve(
            allBuilds.filter((candidate) => where.id.in.includes(candidate.id)),
          ),
        ),
    },
    worktree: { findMany: vi.fn().mockResolvedValue([worktree]) },
    ...overrides,
  };
}

describe("ActionCenterService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const gitlab = { provider: "GITLAB", pipelineStatus: "FAILED" };
  const failure = {
    provider: "GITLAB",
    id: "7",
    status: "FAILED",
    headSha: "sha",
    projectId: "2",
    url: null,
  };
  test.each([
    ["legacy GitHub failure", {}, {}, "local-repo"],
    ["superseded GitHub head", { headMatches: false }, {}, null],
    [
      "GitLab failure",
      { ...gitlab, failingPipelines: [failure] },
      {},
      "local-repo",
    ],
    ["GitLab without a current failure", gitlab, {}, null],
    ["healthy", { pipelineStatus: "SUCCESS" }, {}, null],
    ["pending", { pipelineStatus: "PENDING" }, {}, null],
    ["running", { ...gitlab, pipelineStatus: "RUNNING" }, {}, null],
    ["different commit", {}, { headSha: "other" }, null],
    ["different branch", {}, { branch: "other" }, null],
    ["missing", {}, { missingAt: at(9) }, null],
    ["unavailable", {}, { availability: "UNKNOWN" }, null],
    ["unlinked", {}, null, null],
  ] as const)(
    "scopes failed pipeline actions to a matching worktree (%s)",
    async (_label, changes, checkout, repositoryId) => {
      const request = {
        provider: "GITHUB",
        repositoryId: "provider-repo",
        repositoryName: "org/app",
        number: 7,
        branch: worktree.branch,
        headSha: "sha",
        pipelineStatus: "FAILURE",
        ...changes,
      };
      const resourceKind =
        request.provider === "GITLAB" ? "MERGE_REQUEST" : "PULL_REQUEST";
      const reason = ["FAILURE", "FAILED"].includes(request.pipelineStatus)
        ? "FAILED"
        : "ACTIVE";
      const record = {
        id: "request",
        resourceKind,
        reason,
        createdAt: at(8),
        updatedAt: at(9),
        payloadJson: JSON.stringify({
          label: "request",
          worktreeId: checkout ? worktree.id : null,
          request,
        }),
      };
      const target = {
        ...worktree,
        headSha: "sha",
        missingAt: null,
        availability: "AVAILABLE",
        codebase: { repositoryId: "local-repo" },
        ...checkout,
      };
      getPrismaClient.mockResolvedValue(
        prisma({
          $queryRawUnsafe: vi
            .fn()
            .mockResolvedValueOnce([
              {
                resourceId: record.id,
                resourceKind,
                // Simulate a new pending commit between selection and hydration.
                reason:
                  request.pipelineStatus === "PENDING"
                    ? "READY_TO_MERGE"
                    : reason,
                key: `${resourceKind}:${record.id}`,
              },
            ])
            .mockResolvedValueOnce([{ totalCount: 1, needsAttentionCount: 1 }]),
          actionCenterRequest: {
            findMany: vi.fn().mockResolvedValue([record]),
          },
          worktree: { findMany: vi.fn().mockResolvedValue([target]) },
        }),
      );

      const { items } = await new ActionCenterService().list();
      expect(items[0]?.reason).toBe(reason);
      expect(items[0]?.request).toMatchObject({
        codebaseRepositoryId: repositoryId,
        failingPipelines:
          "failingPipelines" in changes ? changes.failingPipelines : [],
      });
    },
  );

  test("prioritizes questions, blockers, failures, unrun builds, and active work", async () => {
    getPrismaClient.mockResolvedValue(prisma());

    const result = await new ActionCenterService().list({ first: 50 });

    expect(result.items.map(({ key, reason }) => [key, reason])).toEqual([
      ["PLAN:plan-question", "QUESTION"],
      ["WORKFLOW:workflow-blocked", "BLOCKED"],
      ["SESSION:session-failed", "FAILED"],
      ["BUILD:build-failed", "FAILED"],
      ["BUILD:build-unrun-new", "UNRUN_BUILD"],
      ["BUILD:build-active", "ACTIVE"],
    ]);
    expect(result.items.map(({ key }) => key)).not.toContain(
      "BUILD:build-unrun-old",
    );
    expect(
      result.items.find(({ key }) => key === "BUILD:build-unrun-new")
        ?.dismissalFingerprint,
    ).toBe("BUILD:build-unrun-new:UNRUN_BUILD");
    expect(result.items[0]?.questionBatches[0]?.questions[0]?.prompt).toBe(
      "Which approach should be used?",
    );
    expect(result.items[0]?.questionBatches[0]).toMatchObject({
      error: "Native submission was rejected",
      questions: [
        {
          field: {
            key: "approach",
            type: "string",
            options: [{ value: "recommended", label: "Recommended" }],
          },
        },
      ],
    });
    expect(
      result.items[0]?.questionBatches[0]?.questions[0],
    ).not.toHaveProperty("fieldJson");
    expect(result.items[1]?.worktree).toEqual(worktree);
    expect(result).toMatchObject({
      totalCount: 6,
      needsAttentionCount: 5,
      activeCount: 1,
      nextCursor: null,
    });
  });

  test("hydrates only resources on the requested page", async () => {
    const database = prisma();
    getPrismaClient.mockResolvedValue(database);

    const result = await new ActionCenterService().list({ first: 1 });

    expect(result.items.map(({ key }) => key)).toEqual(["PLAN:plan-question"]);
    expect(result.nextCursor).not.toBeNull();
    expect(database.agentRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["plan-question"] } },
        take: 1,
      }),
    );
    expect(database.workflowRun.findMany).not.toHaveBeenCalled();
    expect(database.build.findMany).not.toHaveBeenCalled();
    expect(database.worktree.findMany).not.toHaveBeenCalled();
  });

  test("hydrates a dirty worktree alongside its workflow and uses the stable index cursor", async () => {
    const checkout = {
      ...worktree,
      availability: "AVAILABLE",
      missingAt: null,
      headSha: "current-sha",
      hasStagedChanges: false,
      hasUnstagedChanges: true,
      createdAt: at(6),
      updatedAt: at(15),
      codebase: {
        agent: { baseRepoDirectory: "/repos", name: "Studio Mac" },
        repositoryId: "local-repo",
        repository: { name: "Demo" },
      },
    };
    const row = {
      key: `WORKTREE:${checkout.id}`,
      resourceKind: "WORKTREE",
      resourceId: checkout.id,
      reason: "DIRTY_WORKTREE",
      priority: BigInt(6),
      updatedAt: at(9).toISOString(),
    };
    const database = prisma({
      $queryRawUnsafe: vi
        .fn()
        .mockResolvedValueOnce([
          {
            resourceKind: "WORKFLOW",
            resourceId: "workflow-blocked",
            key: "WORKFLOW:workflow-blocked",
            reason: "BLOCKED",
          },
          row,
          { ...row, resourceId: "other", key: "WORKTREE:other" },
        ])
        .mockResolvedValueOnce([{ totalCount: 3, needsAttentionCount: 3 }]),
      worktree: { findMany: vi.fn().mockResolvedValue([checkout]) },
    });
    getPrismaClient.mockResolvedValue(database);
    const { items, nextCursor } = await new ActionCenterService().list({
      first: 2,
    });
    expect(database.worktree.findMany).toHaveBeenCalledTimes(1);
    expect(database.worktree.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [checkout.id] } },
      }),
    );
    expect(items).toMatchObject([
      { key: "WORKFLOW:workflow-blocked", worktree: { id: checkout.id } },
      {
        key: row.key,
        resourceKind: "WORKTREE",
        reason: "DIRTY_WORKTREE",
        href: "/dashboard/worktrees/worktree-1",
        label: "Demo",
        summary: "Studio Mac",
        status: "DIRTY",
        updatedAt: row.updatedAt,
        worktree: {
          ...worktree,
          codebaseRepositoryId: "local-repo",
          headSha: "current-sha",
        },
        failureFingerprint: null,
        dismissalFingerprint: null,
      },
    ]);
    expect(
      JSON.parse(Buffer.from(nextCursor!, "base64url").toString()),
    ).toMatchObject({
      priority: 6,
      key: row.key,
      updatedAt: row.updatedAt,
    });
  });

  test("hides an acknowledged failure and paginates the mixed feed", async () => {
    const database = prisma({}, ["session-failed"]);
    getPrismaClient.mockResolvedValue(database);
    const service = new ActionCenterService();

    const first = await service.list({ first: 2 });
    const second = await service.list({ first: 20, after: first.nextCursor });

    expect(first.items.map(({ key }) => key)).toEqual([
      "PLAN:plan-question",
      "WORKFLOW:workflow-blocked",
    ]);
    expect(second.items.map(({ key }) => key)).toEqual([
      "BUILD:build-failed",
      "BUILD:build-unrun-new",
      "BUILD:build-active",
    ]);
    expect(first.totalCount).toBe(5);
  });

  test("acknowledges only the current failure fingerprint and publishes a refresh", async () => {
    const upsert = vi.fn().mockResolvedValue({});
    getPrismaClient.mockResolvedValue({
      agentRun: {
        findUnique: vi.fn().mockResolvedValue({
          id: "session-failed",
          kind: "SESSION",
          status: "FAILED",
          finishedAt: at(11),
          updatedAt: at(11),
        }),
      },
      actionCenterAcknowledgement: { upsert },
    });
    const publish = vi.spyOn(agentEventBus, "publish");
    const service = new ActionCenterService();
    const fingerprint = "SESSION:session-failed:0:2026-07-26T11:00:00.000Z";

    await expect(
      service.acknowledge({
        resourceKind: "SESSION",
        resourceId: "session-failed",
        failureFingerprint: fingerprint,
      }),
    ).resolves.toBe(true);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          resourceKind_resourceId_failureFingerprint: {
            resourceKind: "SESSION",
            resourceId: "session-failed",
            failureFingerprint: fingerprint,
          },
        },
      }),
    );
    expect(publish).toHaveBeenCalledWith("sidebar-status.changed", {
      sidebarStatusChanged: true,
    });
    await expect(
      service.acknowledge({
        resourceKind: "SESSION",
        resourceId: "session-failed",
        failureFingerprint: `${fingerprint}:stale`,
      }),
    ).rejects.toThrow("no longer current");
  });

  test("dismisses only the current newest runnable build fingerprint", async () => {
    const upsert = vi.fn().mockResolvedValue({});
    const findFirst = vi.fn().mockResolvedValue({ id: "build-unrun-new" });
    getPrismaClient.mockResolvedValue({
      build: {
        findUnique: vi.fn().mockResolvedValue({
          id: "build-unrun-new",
          status: "SUCCEEDED",
          worktreeId: "worktree-1",
          configurationId: "configuration-1",
          destinationType: "SIMULATOR",
          artifacts: [{ kind: "RUNNABLE_APP" }],
          deployments: [],
          worktree: {
            id: "worktree-1",
            availability: "AVAILABLE",
            missingAt: null,
          },
        }),
        findFirst,
      },
      actionCenterAcknowledgement: { upsert },
    });
    const publish = vi.spyOn(agentEventBus, "publish");
    const service = new ActionCenterService();
    const fingerprint = "BUILD:build-unrun-new:UNRUN_BUILD";

    await expect(
      service.dismiss({
        resourceKind: "BUILD",
        resourceId: "build-unrun-new",
        dismissalFingerprint: fingerprint,
      }),
    ).resolves.toBe(true);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          resourceKind_resourceId_failureFingerprint: {
            resourceKind: "BUILD",
            resourceId: "build-unrun-new",
            failureFingerprint: fingerprint,
          },
        },
      }),
    );
    expect(publish).toHaveBeenCalledWith("sidebar-status.changed", {
      sidebarStatusChanged: true,
    });

    await expect(
      service.dismiss({
        resourceKind: "BUILD",
        resourceId: "build-unrun-new",
        dismissalFingerprint: `${fingerprint}:stale`,
      }),
    ).rejects.toThrow("no longer current");

    findFirst.mockResolvedValueOnce({ id: "newer-build" });
    await expect(
      service.dismiss({
        resourceKind: "BUILD",
        resourceId: "build-unrun-new",
        dismissalFingerprint: fingerprint,
      }),
    ).rejects.toThrow("no longer dismissible");
  });
});

test("disk and usage status bursts do not invalidate Action Center", async () => {
  const changes = new ActionCenterService().subscribe();
  try {
    for (let index = 0; index < 8; index++)
      agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
        sidebarStatusChanged: true,
      });
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
    expect((await changes.next()).value).toEqual({ actionCenterChanged: true });
    const pending = changes.next();
    await changes.return?.();
    expect((await pending).done).toBe(true);
  } finally {
    await changes.return?.();
  }
});
