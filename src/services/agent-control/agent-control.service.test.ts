import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { ANDROID_BUILD_DATA_CAPABILITY } from "@ai-development-environment/agent-contract/build-data";
import {
  ANDROID_BUILD_JOB_KIND,
  IOS_ARTIFACT_DOWNLOAD_JOB_KIND,
  IOS_BUILD_JOB_KIND,
  IOS_DESTINATIONS_JOB_KIND,
  IOS_XCODES_INSPECT_JOB_KIND,
} from "@ai-development-environment/agent-contract/builds";
import { CODEBASE_BRANCHES_DELETE_JOB_KIND } from "@ai-development-environment/agent-contract/codebases";
import {
  WORKTREE_OPERATION_JOB_KIND,
  WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
} from "@ai-development-environment/agent-contract/worktrees";

import { CodebaseBusyError } from "@/lib/codebase-busy";

const getPrismaClient = vi.hoisted(() => vi.fn());

vi.mock("@/data/prisma-client", () => ({
  getPrismaClient: async () => {
    const prisma = await getPrismaClient();
    prisma.agent ??= {};
    prisma.agent.findUnique ??= vi
      .fn()
      .mockResolvedValue({ capabilitiesJson: "[]" });
    prisma.operationHolder ??= {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      upsert: vi.fn(async ({ create }) => ({
        ...create,
        state: "REQUESTED",
        resources: [],
        createdAt: new Date(),
      })),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    prisma.$transaction ??= async (body: (transaction: unknown) => unknown) =>
      body(prisma);
    return prisma;
  },
}));

import {
  AgentControlService,
  SUPPORTED_AGENT_JOBS,
  validateJob,
} from "./agent-control.service";
import {
  WORKTREE_CHANGED_TOPIC,
  agentEventBus,
  agentEventsTopic,
  agentJobChangedTopic,
} from "./event-bus";

function persistedJob(status: string, resultJson: string | null = null) {
  return {
    id: "job-1",
    agentId: "agent-1",
    status,
    resultJson,
  };
}

test("accepts only complete reviewed post-merge switch jobs", () => {
  const payload = {
    codebaseId: "codebase",
    folder: "/repo",
    gitDirectory: "/repo/.git",
    expectedOrigin: "github.com/example/repo",
    expectedBranch: "feature/reviewed",
    expectedHeadSha: "a".repeat(40),
    branch: "main",
    mergeCommitSha: "b".repeat(40),
  };
  expect(SUPPORTED_AGENT_JOBS).toContain(WORKTREE_POST_MERGE_SWITCH_JOB_KIND);
  expect(() =>
    validateJob(WORKTREE_POST_MERGE_SWITCH_JOB_KIND, payload),
  ).not.toThrow();
  expect(() =>
    validateJob(WORKTREE_POST_MERGE_SWITCH_JOB_KIND, {
      ...payload,
      mergeCommitSha: null,
    }),
  ).toThrow();
  expect(() =>
    validateJob(WORKTREE_POST_MERGE_SWITCH_JOB_KIND, {
      ...payload,
      force: true,
    }),
  ).toThrow();
});

describe("AgentControlService.getJobCommandName", () => {
  beforeEach(() => vi.clearAllMocks());

  test("uses the run's original name after the command definition is renamed", async () => {
    const attempt = {
      run: {
        snapshotName: "Run tests",
        command: { name: "Renamed test command" },
      },
    };
    const findUnique = vi.fn().mockResolvedValue(attempt);
    getPrismaClient.mockResolvedValue({ commandRunAttempt: { findUnique } });

    await expect(
      new AgentControlService().getJobCommandName({
        id: "command-job",
        kind: "command.run",
      }),
    ).resolves.toBe("Run tests");
    expect(findUnique).toHaveBeenCalledWith({
      where: { agentJobId: "command-job" },
      select: { run: { select: { snapshotName: true } } },
    });
  });

  test("returns null when the command run relation is unavailable", async () => {
    getPrismaClient.mockResolvedValue({
      commandRunAttempt: { findUnique: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      new AgentControlService().getJobCommandName({
        id: "missing-command-job",
        kind: "command.run",
      }),
    ).resolves.toBeNull();
  });

  test("does not query command runs for other operations", async () => {
    await expect(
      new AgentControlService().getJobCommandName({
        id: "build-job",
        kind: "ios.build.run",
      }),
    ).resolves.toBeNull();
    expect(getPrismaClient).not.toHaveBeenCalled();
  });
});

describe("AgentControlService worktree job updates", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  test.each([
    { worktreeId: "worktree-1", codebaseId: "codebase-1" },
    { worktreeId: null, codebaseId: "codebase-1" },
    { worktreeId: "worktree-1", codebaseId: null },
  ])(
    "invalidates the affected worktree scope when a command is cancelled: %j",
    async (scope) => {
      const job = {
        ...persistedJob("RUNNING"),
        ...scope,
        kind: "command.run",
      };
      getPrismaClient.mockResolvedValue({
        agentJob: {
          findUnique: vi.fn().mockResolvedValue(job),
          updateManyAndReturn: vi.fn(async ({ data }) => [{ ...job, ...data }]),
        },
      });
      const publish = vi.spyOn(agentEventBus, "publish");

      await expect(
        new AgentControlService().cancelJob(job.id),
      ).resolves.toMatchObject({ status: "CANCELLING" });

      expect(publish).toHaveBeenCalledWith(WORKTREE_CHANGED_TOPIC, {
        worktreeOverviewChanged: scope,
      });
    },
  );

  test("keeps unscoped agent jobs from invalidating the worktree overview", async () => {
    const job = {
      ...persistedJob("RUNNING"),
      kind: "command.run",
      worktreeId: null,
      codebaseId: null,
    };
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn().mockResolvedValue(job),
        updateManyAndReturn: vi.fn(async ({ data }) => [{ ...job, ...data }]),
      },
    });
    const publish = vi.spyOn(agentEventBus, "publish");

    await new AgentControlService().cancelJob(job.id);

    expect(publish).not.toHaveBeenCalledWith(
      WORKTREE_CHANGED_TOPIC,
      expect.anything(),
    );
  });

  test.each([1, 0])(
    "publishes completion after releasing the execution owner, including a concurrent completion (%s updated)",
    async (updatedCount) => {
      let job = {
        ...persistedJob("CANCELLING"),
        kind: "command.run",
        worktreeId: "worktree-1",
        codebaseId: "codebase-1",
        executionToken: "execution-owner" as string | null,
      };
      let holderState = "HELD";
      getPrismaClient.mockResolvedValue({
        agentJob: {
          findUnique: vi.fn(async () => job),
          updateMany: vi.fn(async () => {
            // A competing completion can win the status update while this
            // request still owns the cleanup acknowledgement.
            job = { ...job, status: "CANCELLED" };
            return { count: updatedCount };
          }),
          update: vi.fn(async ({ data }) => {
            job = { ...job, ...data };
            return job;
          }),
        },
        operationHolder: {
          findUnique: vi.fn(async () => ({
            id: "holder-1",
            state: holderState,
            executionToken: "execution-owner",
          })),
          update: vi.fn(async ({ data }) => {
            holderState = data.state;
          }),
        },
      });
      const originalPublish = agentEventBus.publish.bind(agentEventBus);
      const publish = vi.spyOn(agentEventBus, "publish");
      const cleanupAtPublication: unknown[] = [];
      publish.mockImplementation((topic, value) => {
        if (topic === WORKTREE_CHANGED_TOPIC)
          cleanupAtPublication.push({
            executionToken: job.executionToken,
            holderState,
          });
        originalPublish(topic, value);
      });

      await expect(
        new AgentControlService().completeJob(
          job.agentId,
          job.id,
          "CANCELLED",
          { exitCode: null },
          null,
          "execution-owner",
        ),
      ).resolves.toMatchObject({
        status: "CANCELLED",
        executionToken: null,
      });

      expect(cleanupAtPublication).toEqual([
        { executionToken: null, holderState: "RELEASED" },
      ]);
      expect(publish).toHaveBeenCalledWith(agentJobChangedTopic(job.id), {
        agentJobChanged: job,
      });
    },
  );

  test("invalidates the codebase overview after persisting a queued operation", async () => {
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }) => data),
      },
      agentAuditEvent: { create: vi.fn() },
    });
    const publish = vi.spyOn(agentEventBus, "publish");

    const job = await new AgentControlService().createJob({
      agentId: "agent-1",
      codebaseId: "codebase-1",
      kind: "codebase.git.inspect",
      payload: {
        action: "STATE",
        codebaseId: "codebase-1",
        folder: "/repo",
        expectedOrigin: "github.com/openai/codex",
      },
      idempotencyKey: "worktree-overview-queued-operation",
    });

    expect(job.status).toBe("QUEUED");
    expect(publish).toHaveBeenCalledWith(WORKTREE_CHANGED_TOPIC, {
      worktreeOverviewChanged: {
        worktreeId: null,
        codebaseId: "codebase-1",
      },
    });
  });
});

describe("AgentControlService branch deletion progress", () => {
  beforeEach(() => vi.clearAllMocks());
  test("publishes durable outcomes only for the owning agent and selected local targets, without replacing replays", async () => {
    let job = {
      ...persistedJob("RUNNING"),
      kind: CODEBASE_BRANCHES_DELETE_JOB_KIND,
      payloadJson: JSON.stringify({
        codebaseId: "checkout",
        folder: "/repo",
        expectedOrigin: "example.com/app",
        defaultBranch: "main",
        force: false,
        targets: [
          {
            codebaseId: "checkout",
            branch: "old",
            expectedHeadSha: "a".repeat(40),
          },
        ],
      }),
    };
    const update = vi.fn(async ({ data }) => {
      job = { ...job, ...data };
      return job;
    });
    const transaction = {
      agentJob: { findUnique: vi.fn(async () => job), update },
    };
    getPrismaClient.mockResolvedValue({
      $transaction: async (body: (value: typeof transaction) => unknown) =>
        body(transaction),
    });
    const service = new AgentControlService();
    const result = {
      codebaseId: "checkout",
      branch: "old",
      outcome: "DELETED" as const,
      reason: null,
    };
    await expect(
      service.reportBranchDeletionResult("other-agent", job.id, result),
    ).rejects.toThrow("not found for this agent");
    await expect(
      service.reportBranchDeletionResult(job.agentId, job.id, {
        ...result,
        branch: "unselected",
      }),
    ).rejects.toThrow("not a target");
    await service.reportBranchDeletionResult(job.agentId, job.id, result);
    await service.reportBranchDeletionResult(job.agentId, job.id, result);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0].where).toEqual({
      id: job.id,
      status: "RUNNING",
    });
    expect(JSON.parse(job.resultJson!)).toEqual({
      branchDeletionResults: [result],
    });
  });
  test("retains known deleted outcomes when a cleanup job fails without its final payload", async () => {
    const partial = JSON.stringify({
      branchDeletionResults: [
        {
          codebaseId: "checkout",
          branch: "old",
          outcome: "DELETED",
          reason: null,
        },
      ],
    });
    const job = {
      ...persistedJob("RUNNING", partial),
      kind: CODEBASE_BRANCHES_DELETE_JOB_KIND,
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(job)
          .mockResolvedValueOnce({ ...job, status: "FAILED" }),
        updateMany,
      },
    });
    await new AgentControlService().completeJob(
      job.agentId,
      job.id,
      "FAILED",
      null,
      "Connection lost",
    );
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ resultJson: partial }),
      }),
    );
  });
});

describe("AgentControlService.completeJob", () => {
  beforeEach(() => vi.clearAllMocks());

  test("persists each cleanup warning once while preserving the original build outcome and execution claim", async () => {
    const job = {
      ...persistedJob("RUNNING"),
      kind: "ios.build.run",
      executionToken: "owner",
      error: null,
    };
    const holder = { id: "holder", state: "HELD", executionToken: "owner" };
    const updateHolder = vi.fn(async ({ data }) => Object.assign(holder, data));
    const updateJob = vi.fn(async ({ data }) => Object.assign(job, data));
    const updateMany = vi.fn(async ({ data }) => {
      Object.assign(job, data);
      return { count: 1 };
    });
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn(async () => job),
        updateMany,
        update: updateJob,
      },
      operationHolder: {
        findUnique: vi.fn(async () => holder),
        update: updateHolder,
      },
    });
    const service = new AgentControlService();
    const project = vi.fn(async () => undefined);
    service.registerCompletionHandler("ios.build.run", project);
    const result = {
      exitCode: 0,
      artifacts: [{ kind: "RUNNABLE_APP", relativePath: "products/App.app" }],
      reports: [{ kind: "CODE_COVERAGE" }],
      warnings: ["Process inspection timed out"],
    };
    const pendingCleanupLogs = [
      {
        sequence: 2,
        message: "Process group 123 (leader absent)",
        createdAt: "2026-11-30T10:00:00.000Z",
      },
    ];
    await service.completeJob(
      "agent-1",
      "job-1",
      "SUCCEEDED",
      { ...result, pendingCleanupLogs },
      null,
      "owner",
      false,
    );
    expect(job.status).toBe("SUCCEEDED");
    expect(JSON.parse(job.resultJson!)).toEqual(result);
    expect(project).toHaveBeenCalledOnce();
    expect(project).not.toHaveBeenCalledWith(
      expect.objectContaining({ pendingCleanupLogs }),
    );
    expect(updateHolder).not.toHaveBeenCalled();
    expect(job.executionToken).toBe("owner");
    const furtherWarning = "Process ownership could not be verified";
    const merged = {
      ...result,
      warnings: [...result.warnings, furtherWarning],
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await service.completeJob(
        "agent-1",
        "job-1",
        "FAILED",
        {
          exitCode: 1,
          artifacts: [],
          reports: [],
          warnings: [furtherWarning, furtherWarning],
        },
        "Late cleanup error",
        "owner",
        false,
      );
    }
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany).toHaveBeenLastCalledWith({
      where: {
        id: job.id,
        executionToken: "owner",
        resultJson: JSON.stringify(result),
      },
      data: { resultJson: JSON.stringify(merged) },
    });
    expect(project).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "SUCCEEDED",
        error: null,
        resultJson: JSON.stringify(merged),
      }),
    );
    expect(updateHolder).not.toHaveBeenCalled();
    expect(job.executionToken).toBe("owner");
    const verifiedResult = { pendingCleanupLogs, artifacts: [], exitCode: 1 };
    await expect(
      service.completeJob(
        job.agentId,
        job.id,
        "SUCCEEDED",
        { pendingCleanupLogs: [{ ...pendingCleanupLogs[0], sequence: -1 }] },
        null,
        "owner",
      ),
    ).rejects.toThrow("Invalid pending cleanup log entry");
    project.mockRejectedValueOnce(new Error("Log persistence unavailable"));
    await expect(
      service.completeJob(
        job.agentId,
        job.id,
        "SUCCEEDED",
        verifiedResult,
        null,
        "owner",
      ),
    ).rejects.toThrow("Log persistence unavailable");
    expect(holder.state).toBe("HELD");
    expect(job.executionToken).toBe("owner");
    await service.completeJob(
      "agent-1",
      "job-1",
      "SUCCEEDED",
      verifiedResult,
      null,
      "owner",
    );
    expect(holder.state).toBe("RELEASED");
    expect(project).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pendingCleanupLogs,
        resultJson: JSON.stringify(merged),
        status: "SUCCEEDED",
      }),
    );
    expect(job.executionToken).toBeNull();
    expect(JSON.parse(job.resultJson!)).toEqual(merged);
    // An old delivery retried after release cannot append further log entries.
    await service.completeJob(
      job.agentId,
      job.id,
      "SUCCEEDED",
      verifiedResult,
      null,
      "owner",
    );
    expect(project).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ pendingCleanupLogs }),
    );
  });

  test("rejects completion from a different execution owner before releasing its resources", async () => {
    const holderUpdate = vi.fn();
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn().mockResolvedValue({
          ...persistedJob("RUNNING"),
          executionToken: "current-owner",
        }),
      },
      operationHolder: { update: holderUpdate },
    });
    await expect(
      new AgentControlService().completeJob(
        "agent-1",
        "job-1",
        "SUCCEEDED",
        { exitCode: 0 },
        null,
        "stale-owner",
      ),
    ).rejects.toThrow("execution token");
    expect(holderUpdate).not.toHaveBeenCalled();
  });

  test("preserves the first terminal status and result on duplicate completion", async () => {
    const succeeded = persistedJob("SUCCEEDED", '{"exitCode":0}');
    const prisma = {
      agentJob: {
        findUnique: vi.fn().mockResolvedValue(succeeded),
        updateMany: vi.fn(),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);

    const result = await new AgentControlService().completeJob(
      "agent-1",
      "job-1",
      "FAILED",
      null,
      "late failure",
    );

    expect(result).toBe(succeeded);
    expect(prisma.agentJob.updateMany).not.toHaveBeenCalled();
  });

  test("preserves a terminal state won by a concurrent cancellation", async () => {
    const running = persistedJob("RUNNING");
    const cancelled = persistedJob("CANCELLED");
    const prisma = {
      agentJob: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(running)
          .mockResolvedValueOnce(cancelled),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);

    const result = await new AgentControlService().completeJob(
      "agent-1",
      "job-1",
      "SUCCEEDED",
      { exitCode: 0 },
      null,
    );

    expect(result).toBe(cancelled);
  });
});

describe("AgentControlService protected cancellation", () => {
  test.each(["QUEUED", "CANCELLING"])(
    "finalizes an unclaimed %s command without waiting for the agent",
    async (status) => {
      const job = {
        ...persistedJob(status),
        kind: "command.run",
        codebaseId: "codebase-1",
        executionToken: null,
        startedAt: null,
      };
      const updateManyAndReturn = vi.fn(async ({ data }) => [
        { ...job, ...data },
      ]);
      getPrismaClient.mockResolvedValue({
        agentJob: {
          findUnique: vi.fn().mockResolvedValue(job),
          updateManyAndReturn,
        },
      });
      const service = new AgentControlService();
      const project = vi.fn();
      service.registerCompletionHandler(job.kind, project);

      const cancelled = await service.cancelJob(job.id);

      expect(cancelled.status).toBe("CANCELLED");
      expect(updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: job.id, status },
        data: { status: "CANCELLED", finishedAt: expect.any(Date) },
      });
      expect(project).toHaveBeenCalledWith(cancelled);
    },
  );

  test("keeps an executing build in cancelling until its owner acknowledges cleanup", async () => {
    const job = {
      ...persistedJob("RUNNING"),
      kind: "ios.build.run",
      executionToken: "build-owner",
    };
    const updateManyAndReturn = vi.fn(async ({ data }) => [
      { ...job, ...data },
    ]);
    const holderUpdate = vi.fn();
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn().mockResolvedValue(job),
        updateManyAndReturn,
      },
      operationHolder: { update: holderUpdate },
    });
    expect(await new AgentControlService().cancelJob("job-1")).toMatchObject({
      status: "CANCELLING",
    });
    expect(updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: "job-1", status: "RUNNING" },
      data: { status: "CANCELLING" },
    });
    expect(holderUpdate).not.toHaveBeenCalled();
  });

  test.each(["simulators.reset", "command.run"])(
    "preserves the resource holder when a %s job is claimed during cancellation",
    async (kind) => {
      const queued = {
        ...persistedJob("QUEUED"),
        kind,
        operationResourcesJson: "{}",
        executionToken: null,
      };
      const running = { ...queued, status: "RUNNING", executionToken: "owner" };
      const updateManyAndReturn = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ ...running, status: "CANCELLING" }]);
      const holderUpdate = vi.fn();
      getPrismaClient.mockResolvedValue({
        agentJob: {
          findUnique: vi
            .fn()
            .mockResolvedValueOnce(queued)
            .mockResolvedValueOnce(running),
          updateManyAndReturn,
        },
        operationHolder: { update: holderUpdate },
      });

      await expect(
        new AgentControlService().cancelJob(queued.id),
      ).resolves.toMatchObject({
        status: "CANCELLING",
        executionToken: "owner",
      });
      expect(updateManyAndReturn).toHaveBeenNthCalledWith(1, {
        where: { id: queued.id, status: "QUEUED" },
        data: { status: "CANCELLED", finishedAt: expect.any(Date) },
      });
      expect(updateManyAndReturn).toHaveBeenNthCalledWith(2, {
        where: { id: queued.id, status: "RUNNING" },
        data: { status: "CANCELLING" },
      });
      expect(holderUpdate).not.toHaveBeenCalled();
    },
  );
});

describe("AgentControlService.claimJob", () => {
  beforeEach(() => vi.clearAllMocks());

  test.each([IOS_BUILD_JOB_KIND, IOS_DESTINATIONS_JOB_KIND])(
    "leaves a %s pin alone if another agent claim won the race",
    async (kind) => {
      const pin = {
        xcodeDeveloperDir: "/Applications/Xcode.app/Contents/Developer",
      };
      const queued = {
        ...persistedJob("QUEUED"),
        kind,
        payloadJson: JSON.stringify(
          kind === IOS_BUILD_JOB_KIND ? { advancedSettings: pin } : pin,
        ),
      };
      const update = vi.fn();
      getPrismaClient.mockResolvedValue({
        derivedDataCleanupLease: { deleteMany: vi.fn() },
        agent: {
          findUnique: vi
            .fn()
            .mockResolvedValue({ capabilitiesJson: JSON.stringify([kind]) }),
        },
        agentJob: {
          findUnique: vi
            .fn()
            .mockResolvedValueOnce(queued)
            .mockResolvedValueOnce({
              ...queued,
              status: "RUNNING",
              executionToken: "owner",
            }),
          update,
        },
      });
      const service = new AgentControlService();
      const project = vi.fn();
      service.registerCompletionHandler(kind, project);
      await expect(
        service.claimJob(queued.agentId, queued.id, "other"),
      ).rejects.toThrow("RUNNING");
      expect(update).not.toHaveBeenCalled();
      expect(project).not.toHaveBeenCalled();
    },
  );

  test("does not expire a cleanup lease after it is linked to a job", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
    getPrismaClient.mockResolvedValue({
      derivedDataCleanupLease: {
        deleteMany,
        findUnique: vi.fn().mockResolvedValue({
          worktreeId: "worktree-1",
          jobId: "delete-1",
          expiresAt: new Date(0),
        }),
      },
      agentJob: {
        findUnique: vi.fn().mockResolvedValue({
          agentId: "agent-1",
          status: "QUEUED",
          worktreeId: "worktree-1",
          kind: IOS_BUILD_JOB_KIND,
          payloadJson: "{}",
        }),
      },
    });

    await expect(
      new AgentControlService().claimJob("agent-1", "build-1"),
    ).rejects.toThrow("cleanup is in progress");
    expect(deleteMany).toHaveBeenCalledWith({
      where: { jobId: null, expiresAt: { lte: expect.any(Date) } },
    });
  });

  test.each([IOS_BUILD_JOB_KIND, ANDROID_BUILD_JOB_KIND])(
    "blocks an older agent from claiming a guarded %s job",
    async (kind) => {
      getPrismaClient.mockResolvedValue({
        agent: {
          findUnique: vi.fn().mockResolvedValue({
            capabilitiesJson: JSON.stringify([kind, "build.clean-worktree.v1"]),
          }),
        },
        derivedDataCleanupLease: {
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        agentJob: {
          findUnique: vi.fn().mockResolvedValue({
            agentId: "agent-1",
            status: "QUEUED",
            worktreeId: "worktree-1",
            kind,
            payloadJson: JSON.stringify({ requireCleanWorktree: true }),
          }),
        },
      });

      await expect(
        new AgentControlService().claimJob("agent-1", "build-1"),
      ).rejects.toThrow("Update the build agent to run automatic builds");
    },
  );

  test.each([
    ["buildData.size", { cacheOnly: true }],
    ["buildData.delete", { cacheOnly: true }],
    ["buildData.delete", { kind: "GRADLE_PROJECT", worktreeId: null }],
    ["buildData.delete", { kind: "GRADLE_PROJECT", worktreeId: "old" }],
    ["buildData.delete", { gitDirectory: "/repo/.git/worktrees/tree" }],
    ["buildData.size", { gitDirectory: "/repo/.git/worktrees/tree" }],
    ["buildData.delete", {}],
  ])(
    "blocks a downgraded agent from claiming a scoped %s job",
    async (kind, scope) => {
      getPrismaClient.mockResolvedValue({
        derivedDataCleanupLease: { deleteMany: vi.fn() },
        agentJob: {
          findUnique: vi.fn().mockResolvedValue({
            agentId: "agent-1",
            status: "QUEUED",
            kind,
            payloadJson: JSON.stringify({
              targets: [
                {
                  path: "/Builds/.android-gradle/old/hash",
                  rootPath: "/Builds/.android-gradle/old",
                  ...scope,
                },
              ],
            }),
          }),
        },
      });
      await expect(
        new AgentControlService().claimJob("agent-1", "cache-job"),
      ).rejects.toThrow("Update the agent");
    },
  );
});

describe("Android Build Data claims", () => {
  test.each([
    [
      "buildData.scan",
      { mode: "DEFAULT", path: null, worktrees: [], androidCheckouts: [] },
    ],
    [
      "buildData.size",
      {
        targets: [
          {
            path: "/Users/build/.gradle/caches",
            rootPath: "/Users/build/.gradle",
            androidDirectoryKind: "GRADLE_USER_CACHE",
          },
        ],
      },
    ],
  ])("requires an updated agent to claim %s", async (kind, payload) => {
    getPrismaClient.mockResolvedValue({
      derivedDataCleanupLease: { deleteMany: vi.fn() },
      agent: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ capabilitiesJson: JSON.stringify([kind]) }),
      },
      agentJob: {
        findUnique: vi.fn().mockResolvedValue({
          agentId: "agent-1",
          status: "QUEUED",
          kind,
          payloadJson: JSON.stringify(payload),
        }),
      },
    });
    await expect(
      new AgentControlService().claimJob("agent-1", "android-job"),
    ).rejects.toThrow("Update the agent to manage Android directories");
  });

  test("blocks older Android agents from claiming scans with registered modules", async () => {
    const kind = "buildData.scan";
    getPrismaClient.mockResolvedValue({
      derivedDataCleanupLease: { deleteMany: vi.fn() },
      agent: {
        findUnique: vi.fn().mockResolvedValue({
          capabilitiesJson: JSON.stringify([
            kind,
            ANDROID_BUILD_DATA_CAPABILITY,
          ]),
        }),
      },
      agentJob: {
        findUnique: vi.fn().mockResolvedValue({
          agentId: "agent-1",
          status: "QUEUED",
          kind,
          payloadJson: JSON.stringify({
            mode: "DEFAULT",
            path: null,
            worktrees: [],
            androidCheckouts: [
              {
                folder: "/Repos/Android",
                projectPaths: ["."],
                modulePaths: ["app"],
              },
            ],
          }),
        }),
      },
    });
    await expect(
      new AgentControlService().claimJob("agent-1", "android-job"),
    ).rejects.toThrow("Update the agent to scan registered Gradle modules");
  });
});

describe("AgentControlService.createJob", () => {
  beforeEach(() => vi.clearAllMocks());

  test("requires cleanup jobs to use registered agent, folder, origin, and default branch", async () => {
    const payload = {
      codebaseId: "checkout",
      folder: "/registered",
      expectedOrigin: "example.com/app",
      defaultBranch: "main",
      force: true,
      targets: [
        {
          codebaseId: "checkout",
          branch: "old",
          expectedHeadSha: "a".repeat(40),
        },
      ],
    };
    const input = {
      agentId: "agent",
      codebaseId: "checkout",
      kind: CODEBASE_BRANCHES_DELETE_JOB_KIND,
      payload,
      idempotencyKey: "request",
    };
    const existing = { id: "job" };
    getPrismaClient.mockResolvedValue({
      codebase: {
        findUnique: vi.fn().mockResolvedValue({
          id: "checkout",
          agentId: "agent",
          folder: "/registered",
          defaultBranch: "main",
          repository: { canonicalOrigin: "example.com/app" },
        }),
      },
      agentJob: { findUnique: vi.fn().mockResolvedValue(existing) },
    });
    const service = new AgentControlService();
    await expect(
      service.createJob({ ...input, codebaseId: null }),
    ).rejects.toThrow("must use deleteCodebaseBranches");
    await expect(
      service.createJob({ ...input, agentId: "other" }),
    ).rejects.toThrow("not found for this agent");
    for (const field of ["folder", "expectedOrigin", "defaultBranch"]) {
      await expect(
        service.createJob({
          ...input,
          payload: { ...payload, [field]: "other" },
        }),
      ).rejects.toThrow("no longer matches the registered codebase");
    }
    await expect(service.createJob(input)).resolves.toBe(existing);
  });

  const gitInspect = {
    agentId: "agent-1",
    codebaseId: "codebase-1",
    kind: "codebase.git.inspect",
    payload: {
      action: "STATE",
      codebaseId: "codebase-1",
      folder: "/repo",
      expectedOrigin: "github.com/openai/codex",
    },
    idempotencyKey: "codebase:git:state:request-1:codebase-1",
  };

  test("reports a busy codebase instead of leaking the unique violation", async () => {
    // AgentJob_codebaseId_active_key keeps one non-iOS job active per codebase.
    // Tripping it used to escape as a raw Prisma P2002, which reached the UI as
    // an "Invalid prisma.agentJob.create() invocation" stack trace.
    const conflict = Object.assign(
      new Error("Unique constraint failed on the fields: (`codebaseId`)"),
      { code: "P2002", meta: { target: ["codebaseId"] } },
    );
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(conflict),
      },
    });

    await expect(
      new AgentControlService().createJob(gitInspect),
    ).rejects.toThrow(CodebaseBusyError);
  });

  test("still rethrows unrelated create failures", async () => {
    const failure = new Error("database is locked");
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(failure),
      },
    });

    await expect(
      new AgentControlService().createJob(gitInspect),
    ).rejects.toThrow("database is locked");
  });

  test("returns the winner of an idempotency race rather than a busy error", async () => {
    const winner = { id: "job-1", ccusageCollectionId: null };
    const conflict = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["agentId", "idempotencyKey"] },
    });
    getPrismaClient.mockResolvedValue({
      agentJob: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(winner),
        create: vi.fn().mockRejectedValue(conflict),
      },
    });

    await expect(new AgentControlService().createJob(gitInspect)).resolves.toBe(
      winner,
    );
  });
});

describe("pipeline repair job dispatch", () => {
  const input = {
    agentId: "agent-1",
    codebaseId: "codebase-1",
    worktreeId: "worktree-1",
    kind: WORKTREE_OPERATION_JOB_KIND,
    payload: {
      codebaseId: "codebase-1",
      folder: "/repair",
      gitDirectory: "/repo/.git/worktrees/repair",
      expectedOrigin: "github.com/team/repository",
      operation: "PUSH",
    },
    idempotencyKey: "repair-push",
    pipelineRepairAttemptId: "attempt-1",
  };

  function database(active: boolean, child = false) {
    const transaction = {
      workflowStepAttempt: {
        findFirst: vi.fn().mockResolvedValue(
          active
            ? {
                id: "attempt-1",
                runId: "repair-run",
                run: {
                  id: "repair-run",
                  idempotencyKey: child
                    ? "subworkflow:child-key"
                    : "auto-pipeline-repair:repair:0",
                  parentRunId: child ? "root-run" : null,
                  status: "RUNNING",
                },
              }
            : null,
        ),
      },
      workflowRun: {
        findUnique: vi.fn().mockResolvedValue({
          id: "root-run",
          idempotencyKey: "auto-pipeline-repair:repair:0",
          parentRunId: null,
          status: "CANCELLED",
        }),
      },
      agentJob: { create: vi.fn(async ({ data }) => data) },
      workflowRunResourceLink: { create: vi.fn() },
      operationHolder: {
        upsert: vi.fn(async ({ create }) => ({ ...create, resources: [] })),
      },
    };
    getPrismaClient.mockResolvedValue({
      $transaction: async (operation: (value: typeof transaction) => unknown) =>
        operation(transaction),
      agentJob: { findUnique: vi.fn().mockResolvedValue(null) },
      agentAuditEvent: { create: vi.fn() },
    });
    return transaction;
  }

  test("records ownership in the job creation transaction", async () => {
    const transaction = database(true);
    const job = await new AgentControlService().createJob(input);

    expect(job.status).toBe("QUEUED");
    expect(transaction.workflowRunResourceLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        runId: "repair-run",
        attemptId: "attempt-1",
        kind: "AGENT_JOB",
        resourceId: job.id,
      }),
    });
  });

  test("never queues the job when cancellation won the dispatch race", async () => {
    const transaction = database(false);

    await expect(new AgentControlService().createJob(input)).rejects.toThrow(
      "The pipeline repair attempt is no longer active",
    );
    expect(transaction.workflowStepAttempt.findFirst).toHaveBeenCalledWith({
      where: {
        id: "attempt-1",
        status: "RUNNING",
        supersededAt: null,
        run: { status: { in: ["RUNNING", "WAITING"] } },
      },
      select: {
        id: true,
        runId: true,
        run: {
          select: {
            id: true,
            idempotencyKey: true,
            parentRunId: true,
            status: true,
          },
        },
      },
    });
    expect(transaction.agentJob.create).not.toHaveBeenCalled();
    expect(transaction.workflowRunResourceLink.create).not.toHaveBeenCalled();
  });

  test("rejects a descendant job once the root repair is cancelled", async () => {
    const transaction = database(true, true);

    await expect(new AgentControlService().createJob(input)).rejects.toThrow(
      "The parent pipeline repair is no longer active",
    );
    expect(transaction.workflowRun.findUnique).toHaveBeenCalledWith({
      where: { id: "root-run" },
      select: {
        id: true,
        idempotencyKey: true,
        parentRunId: true,
        status: true,
      },
    });
    expect(transaction.agentJob.create).not.toHaveBeenCalled();
  });
});

describe("agent job validation", () => {
  test("checks Xcode paths when resolving an installation", () => {
    const input = {
      codebaseId: "codebase",
      worktreeId: "worktree",
      folder: "/repo",
      gitDirectory: "/repo/.git",
      expectedOrigin: "github.com/example/repo",
    };
    expect(() => validateJob(IOS_XCODES_INSPECT_JOB_KIND, input)).not.toThrow();
    expect(() =>
      validateJob(IOS_XCODES_INSPECT_JOB_KIND, {
        ...input,
        xcodeDeveloperDir: "Xcode.app",
      }),
    ).toThrow("Xcode path");
  });

  test("validates coverage import payloads", () => {
    expect(SUPPORTED_AGENT_JOBS).toContain("coverage.import");
    expect(() =>
      validateJob("coverage.import", {
        buildId: "build-1",
        codebaseId: "codebase-1",
        worktreeId: "worktree-1",
        folder: "/tmp/worktree-1",
        reportPath: "coverage/lcov.info",
        format: "LCOV",
        baseBranch: "main",
      }),
    ).not.toThrow();
    expect(() =>
      validateJob("coverage.import", {
        buildId: "build-1",
        codebaseId: "codebase-1",
        worktreeId: "worktree-1",
        folder: "/tmp/worktree-1",
        reportPath: "../lcov.info",
        format: "LCOV",
        baseBranch: "main",
      }),
    ).toThrow("reportPath must stay inside the worktree");
  });

  test("validates iOS artifact download payloads", () => {
    expect(SUPPORTED_AGENT_JOBS).toContain(IOS_ARTIFACT_DOWNLOAD_JOB_KIND);
    expect(() =>
      validateJob(IOS_ARTIFACT_DOWNLOAD_JOB_KIND, {
        buildId: "build-1",
        artifactDirectory: "/tmp/build-1",
        artifactRelativePath: "products/App.app",
        uploadId: "upload-1",
        codebaseId: "codebase-1",
      }),
    ).not.toThrow();
    expect(() =>
      validateJob(IOS_ARTIFACT_DOWNLOAD_JOB_KIND, {
        buildId: "build-1",
        artifactDirectory: "/tmp/build-1",
        artifactRelativePath: "../App.app",
        uploadId: "upload-1",
        codebaseId: "codebase-1",
      }),
    ).toThrow("must stay within the worktree");
  });

  test("accepts only an empty ccusage report payload", () => {
    expect(SUPPORTED_AGENT_JOBS).toContain("ccusage.report");
    expect(() => validateJob("ccusage.report", {})).not.toThrow();
    expect(() =>
      validateJob("ccusage.report", { since: "2026-01-01" }),
    ).toThrow("Unexpected ccusage.report payload field");
    expect(() => validateJob("ccusage.report", [])).toThrow(
      "payload must be an object",
    );
  });

  test("validates all Build Data job payloads", () => {
    expect(SUPPORTED_AGENT_JOBS).toEqual(
      expect.arrayContaining([
        "buildData.scan",
        "buildData.size",
        "buildData.delete",
      ]),
    );
    expect(() =>
      validateJob("buildData.scan", {
        mode: "DEFAULT",
        path: null,
        worktrees: [],
      }),
    ).not.toThrow();
    expect(() =>
      validateJob("buildData.size", {
        targets: [{ rootPath: "/DerivedData", path: "/DerivedData/App" }],
      }),
    ).not.toThrow();
    expect(() =>
      validateJob("buildData.delete", { targets: [{ path: "/tmp/App" }] }),
    ).toThrow("rootPath");
    expect(() =>
      validateJob("buildData.delete", {
        source: "AUTOMATIC",
        targets: [
          {
            path: "/DerivedData/App",
            rootPath: "/DerivedData",
            name: "App",
            kind: "PROJECT",
            worktreeId: "worktree-1",
            worktreePath: "/worktrees/App",
          },
        ],
      }),
    ).not.toThrow();
  });
});

describe("AgentControlService.requestCodebaseReconcile", () => {
  test("publishes reconcile requests only to upgraded agents", async () => {
    getPrismaClient.mockResolvedValue({
      agent: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "agent-1",
            capabilitiesJson: '["codebase.reconcile.requested"]',
          },
          { id: "agent-2", capabilitiesJson: '["codebase.refresh"]' },
        ]),
      },
    });
    const publish = vi.spyOn(agentEventBus, "publish");

    const requested = await new AgentControlService().requestCodebaseReconcile([
      "agent-1",
      "agent-1",
      "agent-2",
    ]);

    expect(requested).toBe(1);
    expect(publish).toHaveBeenCalledWith(agentEventsTopic("agent-1"), {
      agentEvents: { type: "CODEBASE_RECONCILE_REQUESTED", job: null },
    });
    expect(publish).not.toHaveBeenCalledWith(
      agentEventsTopic("agent-2"),
      expect.anything(),
    );
    publish.mockRestore();
  });
});

describe("AgentControlService cadence settings", () => {
  test("uses global scan and fetch defaults until an agent is customized", async () => {
    getPrismaClient.mockResolvedValue({
      agent: {
        findUnique: vi.fn().mockResolvedValue({
          id: "agent-1",
          codebaseScanIntervalSeconds: null,
          jobReconciliationIntervalSeconds: null,
          gitFetchIntervalSeconds: null,
          heartbeatIntervalSeconds: null,
        }),
      },
      codebaseSettings: {
        findUnique: vi.fn().mockResolvedValue({
          refreshIntervalSeconds: 90,
          fetchIntervalSeconds: 600,
        }),
      },
    });

    await expect(
      new AgentControlService().cadenceSettings("agent-1"),
    ).resolves.toEqual({
      agentId: "agent-1",
      codebaseScanIntervalSeconds: 90,
      jobReconciliationIntervalSeconds: 15,
      gitFetchIntervalSeconds: 600,
      heartbeatIntervalSeconds: 15,
    });
  });

  test("validates, saves, and pushes cadence changes to the agent", async () => {
    const settings = {
      codebaseScanIntervalSeconds: 60,
      jobReconciliationIntervalSeconds: 30,
      gitFetchIntervalSeconds: 900,
      heartbeatIntervalSeconds: 20,
    };
    const agent = { id: "agent-1", ...settings };
    const update = vi.fn().mockResolvedValue(agent);
    getPrismaClient.mockResolvedValue({
      agent: {
        update,
        findUnique: vi.fn().mockResolvedValue(agent),
      },
      codebaseSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    });
    const publish = vi.spyOn(agentEventBus, "publish");

    await expect(
      new AgentControlService().updateCadenceSettings("agent-1", settings),
    ).resolves.toEqual({ agentId: "agent-1", ...settings });
    expect(update).toHaveBeenCalledWith({
      where: { id: "agent-1" },
      data: settings,
    });
    expect(publish).toHaveBeenCalledWith(agentEventsTopic("agent-1"), {
      agentEvents: { type: "AGENT_CONFIGURATION_CHANGED", job: null },
    });
    publish.mockRestore();
  });

  test("rejects cadence values outside their operation limits", async () => {
    await expect(
      new AgentControlService().updateCadenceSettings("agent-1", {
        codebaseScanIntervalSeconds: 9,
        jobReconciliationIntervalSeconds: 15,
        gitFetchIntervalSeconds: 300,
        heartbeatIntervalSeconds: 15,
      }),
    ).rejects.toThrow(
      "Codebase scan interval must be an integer from 10 to 3600 seconds",
    );
  });
});

describe("AgentControlService.updateBaseRepoDirectory", () => {
  test("stores an absolute repository directory and supports clearing it", async () => {
    const update = vi
      .fn()
      .mockResolvedValueOnce({
        id: "agent-1",
        baseRepoDirectory: "/Users/test/Repositories",
      })
      .mockResolvedValueOnce({ id: "agent-1", baseRepoDirectory: null });
    getPrismaClient.mockResolvedValue({ agent: { update } });
    const service = new AgentControlService();

    await service.updateBaseRepoDirectory(
      "agent-1",
      "/Users/test/Repositories",
    );
    await service.updateBaseRepoDirectory("agent-1", null);

    expect(update).toHaveBeenNthCalledWith(1, {
      where: { id: "agent-1" },
      data: { baseRepoDirectory: "/Users/test/Repositories" },
    });
    expect(update).toHaveBeenNthCalledWith(2, {
      where: { id: "agent-1" },
      data: { baseRepoDirectory: null },
    });
  });

  test("rejects a relative repository directory", async () => {
    await expect(
      new AgentControlService().updateBaseRepoDirectory(
        "agent-1",
        "Repositories",
      ),
    ).rejects.toThrow("must be an absolute path");
  });
});

describe("AgentControlService.renameAgent", () => {
  test("trims the new name before storing it", async () => {
    const update = vi
      .fn()
      .mockImplementation(({ data }) => ({ id: "agent-1", ...data }));
    getPrismaClient.mockResolvedValue({
      agent: {
        findUnique: vi.fn().mockResolvedValue({ id: "agent-1" }),
        update,
      },
    });

    const agent = await new AgentControlService().renameAgent(
      "agent-1",
      "  Studio Mac  ",
    );

    expect(agent.name).toBe("Studio Mac");
    expect(update).toHaveBeenCalledWith({
      where: { id: "agent-1" },
      data: { name: "Studio Mac" },
    });
  });

  test("rejects a blank or oversized name without touching the record", async () => {
    const update = vi.fn();
    getPrismaClient.mockResolvedValue({
      agent: {
        findUnique: vi.fn().mockResolvedValue({ id: "agent-1" }),
        update,
      },
    });
    const service = new AgentControlService();

    await expect(service.renameAgent("agent-1", "   ")).rejects.toThrow(
      "between 1 and 200 characters",
    );
    await expect(
      service.renameAgent("agent-1", "a".repeat(201)),
    ).rejects.toThrow("between 1 and 200 characters");
    expect(update).not.toHaveBeenCalled();
  });

  test("reports a missing agent rather than leaking a database error", async () => {
    const update = vi.fn();
    getPrismaClient.mockResolvedValue({
      agent: { findUnique: vi.fn().mockResolvedValue(null), update },
    });

    await expect(
      new AgentControlService().renameAgent("agent-gone", "Studio Mac"),
    ).rejects.toThrow("Agent not found");
    expect(update).not.toHaveBeenCalled();
  });
});

describe("AgentControlService.deleteAgent", () => {
  test("deletes an existing agent and reports success", async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: "agent-1" });
    const del = vi.fn().mockResolvedValue({ id: "agent-1" });
    getPrismaClient.mockResolvedValue({ agent: { findUnique, delete: del } });

    const result = await new AgentControlService().deleteAgent("agent-1");

    expect(result).toBe(true);
    expect(del).toHaveBeenCalledWith({ where: { id: "agent-1" } });
  });

  test("returns false and does not delete when the agent is missing", async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const del = vi.fn();
    getPrismaClient.mockResolvedValue({ agent: { findUnique, delete: del } });

    const result = await new AgentControlService().deleteAgent("agent-1");

    expect(result).toBe(false);
    expect(del).not.toHaveBeenCalled();
  });
});

describe("AgentControlService.updateDerivedDataSettings", () => {
  test("stores default, absolute, and relative settings with strict path validation", async () => {
    const update = vi
      .fn()
      .mockImplementation(({ data }) => ({ id: "agent-1", ...data }));
    getPrismaClient.mockResolvedValue({ agent: { update } });
    const service = new AgentControlService();

    await service.updateDerivedDataSettings("agent-1", "DEFAULT", null);
    await service.updateDerivedDataSettings(
      "agent-1",
      "ABSOLUTE",
      "/Users/test/DerivedData",
    );
    await service.updateDerivedDataSettings(
      "agent-1",
      "RELATIVE",
      "DerivedData",
    );

    expect(update).toHaveBeenNthCalledWith(3, {
      where: { id: "agent-1" },
      data: {
        derivedDataLocationMode: "RELATIVE",
        derivedDataPath: "DerivedData",
      },
    });
    await expect(
      service.updateDerivedDataSettings(
        "agent-1",
        "RELATIVE",
        "../DerivedData",
      ),
    ).rejects.toThrow("stay within each worktree");
    await expect(
      service.updateDerivedDataSettings("agent-1", "ABSOLUTE", "DerivedData"),
    ).rejects.toThrow("absolute path");
  });
});

describe("validateJob covers every advertised job kind", () => {
  // SUPPORTED_AGENT_JOBS is derived from the contract, but validateJob is a
  // hand-maintained chain. Adding a job kind without a matching branch here
  // dispatches fine from the agent's side and then fails at the control plane
  // with "Unsupported agent job kind", so the two must be checked together.
  test.each([...SUPPORTED_AGENT_JOBS])("%s is recognised", (kind) => {
    try {
      validateJob(kind, {});
    } catch (error) {
      // A payload complaint is expected for an empty payload; only an unknown
      // kind indicates a missing branch.
      expect(String(error)).not.toContain("Unsupported agent job kind");
    }
  });
});

describe("signing inspection payload", () => {
  test("accepts the payload the builds service dispatches", () => {
    expect(() =>
      validateJob("ios.signing.inspect", {
        buildId: "build-1",
        codebaseId: "codebase-1",
        artifactDirectory: "/Users/example/Builds/build-1",
        archiveRelativePath: "archive.xcarchive",
      }),
    ).not.toThrow();
  });

  test("rejects an archive path that escapes the build folder", () => {
    expect(() =>
      validateJob("ios.signing.inspect", {
        buildId: "build-1",
        codebaseId: "codebase-1",
        artifactDirectory: "/Users/example/Builds/build-1",
        archiveRelativePath: "../../etc/passwd",
      }),
    ).toThrow();
  });
});
