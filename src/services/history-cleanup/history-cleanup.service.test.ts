// @vitest-environment node
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { createHistoryCleanupResolvers } from "@/graphql/resolvers/history-cleanup";
import type { GraphQLContext } from "@/services/graphql-server/graphql-server.service";
import { AgentControlService } from "@/services/agent-control";
import { BuildsService } from "@/services/builds/builds.service";
import { IOS_BUILD_DELETE_JOB_KIND } from "@ai-development-environment/agent-contract/builds";
import { RunsService } from "@/services/runs/runs.service";
import { TelemetryService } from "@/services/telemetry/telemetry.service";
import type { DeleteOlderThanInput } from "./candidates";
import { HistoryCleanupService } from "./history-cleanup.service";

const getPrismaClient = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));

const directory = mkdtempSync(join(tmpdir(), "aide-cleanup-test-"));
const databasePath = join(directory, "history.db");
const db = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: databasePath }),
});
const builds = {
  deleteBuilds: vi.fn(async (ids: string[]) => {
    if (ids.includes("broken"))
      throw new Error("Artifact directory unavailable");
    return (await db.build.deleteMany({ where: { id: { in: ids } } })).count;
  }),
};
const crashes = { deleteCrashReports: vi.fn(), deleteDsyms: vi.fn() };
const service = new HistoryCleanupService({
  builds,
  crashes,
  runs: new RunsService(),
  telemetry: new TelemetryService(),
});
const old = new Date("2020-01-01T00:00:00Z");

beforeAll(async () => {
  // Replay migrations in memory to avoid syncing every schema change to disk in CI.
  const database = new Database(":memory:");
  try {
    for (const migration of readdirSync("prisma/migrations").sort()) {
      const sql = join("prisma/migrations", migration, "migration.sql");
      if (existsSync(sql)) database.exec(readFileSync(sql, "utf8"));
    }
    await database.backup(databasePath);
  } finally {
    database.close();
  }
  getPrismaClient.mockResolvedValue(db);
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});

test("previews all matching telemetry across pages, fixes the cutoff, and rejects a same-count substitution", async () => {
  const input = { resource: "UNIFIED", days: 1 } as const;
  const time = new Date("2025-06-03T12:00:00Z").getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  try {
    const atCutoff = new Date(time - 86_400_000);
    await db.telemetryEntry.createMany({
      data: [
        ...Array.from({ length: 503 }, (_, i) => ({
          id: String(i).padStart(3, "0"),
          entryType: i % 2 ? "ANALYTICS" : "CONSOLE",
          clientTime: old,
          category: "debug",
        })),
        { id: "marker", entryType: "SEPARATOR", clientTime: old },
        { id: "boundary", entryType: "CONSOLE", clientTime: atCutoff },
      ],
    });
    const first = await service.preview(input, { first: 2 });
    expect(first).toMatchObject({
      totalCount: 503,
      consoleCount: 252,
      analyticsCount: 251,
      excludedCount: 0,
      cutoff: atCutoff.toISOString(),
    });
    expect(first.items.map((row) => row.id)).toEqual(["000", "001"]);
    clock.mockReturnValue(time + 60000);
    const last = await service.preview(input, {
      offset: 500,
      first: 7,
      previewToken: first.token,
    });
    expect(last.token).toBe(first.token);
    expect(last.items.map((row) => row.id)).toEqual(["500", "501", "502"]);
    expect(
      await service.preview({ resource: "ANALYTICS_EVENTS", days: 1 }),
    ).toMatchObject({ totalCount: 251, consoleCount: 0 });
    const consoleOnly = await service.preview({
      resource: "CONSOLE_LOGS",
      days: 1,
      telemetry: { view: "CONSOLE", quickFilters: { category: ["debug"] } },
    });
    expect(consoleOnly.totalCount).toBe(252);
    await db.telemetryEntry.update({
      where: { id: "000" },
      data: { id: "replacement" },
    });
    await expect(service.delete(input, first.token)).rejects.toMatchObject({
      extensions: { code: "STALE_PREVIEW" },
    });
    expect(await db.telemetryEntry.count()).toBe(505);
    clock.mockReturnValue(time);
    const preview = await service.preview(input);
    expect(await service.delete(input, preview.token)).toEqual({
      deletedCount: 503,
      failedCount: 0,
      queuedCount: 0,
      error: null,
    });
    expect(
      (await db.telemetryEntry.findMany({ orderBy: { id: "asc" } })).map(
        (row) => row.id,
      ),
    ).toEqual(["boundary", "marker"]);
  } finally {
    clock.mockRestore();
  }
});

test("applies historical branch filters and protects builds with active work while reporting each outcome", async () => {
  await db.build.createMany({
    data: ["ready", "busy", "exporting", "deploying", "broken", "other"].map(
      (id) => ({
        id,
        requestKey: id,
        requestId: id,
        action: "BUILD",
        destinationType: "GENERIC",
        destinationJson: "{}",
        commandSummary: "build",
        artifactDirectory: join(directory, id),
        snapshotJson: JSON.stringify({
          worktree: { branch: id === "other" ? "feature" : "main" },
        }),
        status: id === "busy" ? "RUNNING" : "SUCCEEDED",
        createdAt: old,
      }),
    ),
  });
  await db.buildExport.create({
    data: {
      id: "export",
      buildId: "exporting",
      requestId: "export",
      settingsSnapshotJson: "{}",
      commandSummary: "export",
      status: "PREPARING",
    },
  });
  await db.buildDeployment.create({
    data: {
      id: "deploy",
      buildId: "deploying",
      batchId: "deploy",
      requestId: "deploy",
      destinationJson: "{}",
      destinationKey: "device",
      commandSummary: "deploy",
      status: "RUNNING",
    },
  });
  const input = {
    resource: "BUILDS",
    days: 1,
    builds: { branch: "main" },
  } as const;
  const preview = await service.preview(input);
  expect(preview).toMatchObject({ totalCount: 2, excludedCount: 3 });
  expect(await service.delete(input, preview.token)).toEqual({
    deletedCount: 1,
    queuedCount: 0,
    failedCount: 1,
    error: "Artifact directory unavailable",
  });
  expect(await db.build.count()).toBe(5);
});

test("limits runs to the page kind and archive and distinguishes native deletion from immediate removal", async () => {
  await db.agent.create({
    data: {
      id: "agent",
      name: "fixture",
      hostname: "fixture",
      version: "1",
      osVersion: "test",
      architecture: "arm64",
      capabilitiesJson: "[]",
      secretHash: "fixture",
      lastSeenAt: old,
    },
  });
  await db.agentRun.createMany({
    data: ["native", "immediate", "active", "archived", "plan"].map(
      (id, i) => ({
        id,
        kind: id === "plan" ? "PLAN" : "SESSION",
        displayNumber: i + 1,
        provider: "CODEX",
        status: id === "active" ? "PAUSED" : "COMPLETED",
        repositoryName: "Example",
        initialPrompt: "test",
        model: "test",
        createdAt: old,
        agentId: id === "native" ? "agent" : null,
        archivedAt: id === "archived" ? old : null,
      }),
    ),
  });
  await db.runAttempt.create({
    data: {
      id: "attempt",
      runId: "native",
      nativeId: "thread",
      generation: 1,
      status: "COMPLETED",
    },
  });
  const input = {
    resource: "SESSIONS",
    days: 30,
    runs: { search: "Example" },
  } as const;
  const preview = await service.preview(input);
  expect(preview).toMatchObject({ totalCount: 2, excludedCount: 1 });
  expect(await service.preview({ resource: "PLANS", days: 30 })).toMatchObject({
    totalCount: 1,
  });
  expect(await service.delete(input, preview.token)).toEqual({
    deletedCount: 1,
    queuedCount: 1,
    failedCount: 0,
    error: null,
  });
  expect(
    await db.runCommand.findFirst({ where: { runId: "native" } }),
  ).toMatchObject({ type: "DELETE_NATIVE", status: "QUEUED" });
  expect(await service.preview(input)).toMatchObject({
    totalCount: 0,
    excludedCount: 2,
  });
  expect(
    await service.preview({
      resource: "SESSIONS",
      days: 30,
      runs: { archive: "ARCHIVED", agentId: "agent" },
    }),
  ).toMatchObject({ totalCount: 0 });
  const runs = new RunsService();
  const command = await db.runCommand.findFirstOrThrow({
    where: { runId: "native" },
  });
  await db.agentRun.update({
    where: { id: "native" },
    data: { status: "IN_PROGRESS", phase: "IMPORTED_SYNCED" },
  });
  await expect(runs.claimCommand("agent", command.id)).rejects.toThrow(
    "no longer finished",
  );
  expect(
    await db.runCommand.findUniqueOrThrow({ where: { id: command.id } }),
  ).toMatchObject({ status: "FAILED" });
  // Retrying a later preview must restore its age guard in the command payload.
  await db.agentRun.update({
    where: { id: "native" },
    data: { status: "COMPLETED" },
  });
  const retry = await service.preview(input);
  expect(await service.delete(input, retry.token)).toMatchObject({
    queuedCount: 1,
  });
  // An old agent dispatches by the returned command type. It must reject this
  // claim instead of executing the unconditional DELETE_NATIVE handler.
  expect((await runs.claimCommand("agent", command.id)).type).toBe(
    "DELETE_NATIVE_IF_FINISHED",
  );
  await db.agentRun.update({
    where: { id: "native" },
    data: { status: "IN_PROGRESS", phase: "IMPORTED_SYNCED" },
  });
  expect(
    await runs.completeCommand("agent", command.id, "SUCCEEDED"),
  ).toMatchObject({ status: "FAILED" });
  expect(
    await db.agentRun.findUnique({ where: { id: "native" } }),
  ).toMatchObject({ status: "IN_PROGRESS" });
});

test("retries an unprojected native deletion and commits its acknowledgement with the run deletion", async () => {
  const id = "unprojected";
  const agentId = `${id}-agent`;
  await db.agent.create({
    data: {
      id: agentId,
      name: agentId,
      hostname: agentId,
      version: "1",
      osVersion: "test",
      architecture: "arm64",
      secretHash: agentId,
      capabilitiesJson: "[]",
    },
  });
  const original = `${id}-original`;
  const key = `${id}:delete-native`;
  await db.agentRun.create({
    data: {
      id,
      agentId,
      kind: "SESSION",
      displayNumber: 1003,
      provider: "CODEX",
      status: "COMPLETED",
      model: "test",
      initialPrompt: id,
      repositoryName: "Demo",
      createdAt: old,
      attempts: {
        create: { id, nativeId: id, generation: 1, status: "COMPLETED" },
      },
      commands: {
        create: {
          id: original,
          agentId,
          type: "DELETE_NATIVE",
          sequence: 0,
          status: "SUCCEEDED",
          payloadJson: '{"finishedOnly":true}',
          idempotencyKey: key,
        },
      },
    },
  });
  const input = { resource: "SESSIONS", days: 1, runs: { agentId } } as const;
  const preview = await service.preview(input);
  expect(await service.delete(input, preview.token)).toMatchObject({
    queuedCount: 1,
    failedCount: 0,
  });
  const retry = await db.runCommand.findUniqueOrThrow({
    where: { idempotencyKey: key },
  });
  expect(retry.id).not.toBe(original);
  expect(retry.status).toBe("QUEUED");
  const runs = new RunsService();
  // A delayed acknowledgement from the legacy command cannot consume the new attempt.
  await runs.completeCommand(agentId, original, "SUCCEEDED");
  expect((await runs.claimCommand(agentId, retry.id)).type).toBe(
    "DELETE_NATIVE_IF_FINISHED",
  );

  const interrupted = db.$extends({
    query: {
      agentRun: {
        async delete() {
          throw new Error("Interrupted run deletion");
        },
      },
    },
  });
  getPrismaClient.mockResolvedValueOnce(interrupted);
  await expect(
    runs.completeCommand(agentId, retry.id, "SUCCEEDED"),
  ).rejects.toThrow("Interrupted run deletion");
  expect(
    await db.runCommand.findUnique({ where: { id: retry.id } }),
  ).toMatchObject({ status: "RUNNING" });
  expect(
    await runs.completeCommand(agentId, retry.id, "SUCCEEDED"),
  ).toMatchObject({ status: "SUCCEEDED" });
  expect(await db.agentRun.findUnique({ where: { id } })).toBeNull();
});

test("uses indexed dSYM bundles and crash upload dates with their existing list filters", async () => {
  await db.crashReport.createMany({
    data: ["disk", "crash", "recent"].map((id) => ({
      id,
      format: id === "disk" ? "DISK_WRITES_IPS" : "CRASH",
      source: "UPLOAD",
      filename: id,
      storagePath: id,
      sha256: id,
      sizeBytes: 1,
      signature: "signal",
      signatureTitle: "failure",
      normalizedJson: "{}",
      crashedAt: old,
      createdAt: id === "recent" ? new Date() : old,
    })),
  });
  await db.dsymUpload.createMany({
    data: ["ready", "processing", "new-upload"].map((id) => ({
      id,
      filename: id,
      sizeBytes: 1,
      source: "UPLOAD",
      status: id === "processing" ? "PROCESSING" : "READY",
      projectName: "Demo",
      createdAt: id === "new-upload" ? new Date() : old,
    })),
  });
  await db.dsym.createMany({
    data: ["ready", "processing", "new-upload"].map((id) => ({
      id,
      uploadId: id,
      bundleName: "Demo.dSYM",
      binaryName: "Demo",
      dwarfPath: id,
      dwarfSha256: id,
      dwarfSizeBytes: 1,
      createdAt: new Date(),
    })),
  });
  for (const [input, deleteMethod, id] of [
    [
      {
        resource: "CRASHES",
        days: 1,
        crashes: { kind: "CRASH", signature: "signal" },
      },
      crashes.deleteCrashReports,
      "crash",
    ],
    [
      { resource: "DSYMS", days: 1, dsyms: { projectName: "Demo" } },
      crashes.deleteDsyms,
      "ready",
    ],
  ] as const) {
    const preview = await service.preview(input);
    expect(preview.items).toEqual([
      expect.objectContaining({ id, timestamp: old.toISOString() }),
    ]);
    deleteMethod.mockResolvedValue(1);
    expect(await service.delete(input, preview.token)).toMatchObject({
      deletedCount: 1,
      failedCount: 0,
    });
    expect(deleteMethod).toHaveBeenCalledWith([id]);
  }
});

test("rejects mismatched filters, invalid inputs and agent credentials on both operations", async () => {
  const input: DeleteOlderThanInput = { resource: "BUILDS", days: 1 };
  await expect(service.preview({ ...input, days: 0 })).rejects.toThrow(
    "positive whole",
  );
  await expect(service.preview({ ...input, days: 1.5 })).rejects.toThrow(
    "positive whole",
  );
  await expect(service.preview(input, { first: 0 })).rejects.toThrow(
    "page size",
  );
  await expect(service.preview({ ...input, crashes: {} })).rejects.toThrow(
    "Unexpected",
  );
  await expect(
    service.preview({
      resource: "UNIFIED",
      days: 1,
      telemetry: { view: "CONSOLE" },
    }),
  ).rejects.toThrow("does not match");
  for (const timestamp of ["0001", "-0"]) {
    await expect(
      service.delete(input, timestamp + "." + "0".repeat(64)),
    ).rejects.toMatchObject({ extensions: { code: "STALE_PREVIEW" } });
  }
  const resolvers = createHistoryCleanupResolvers(service);
  const context = { agentId: "agent" } as GraphQLContext;
  expect(() =>
    resolvers.Query.previewDeleteOlderThan(null, { input }, context),
  ).toThrow("Agent credentials");
  expect(() =>
    resolvers.Mutation.deleteOlderThan(
      null,
      { input, previewToken: "bad" },
      context,
    ),
  ).toThrow("Agent credentials");
});

test("protects build artifacts while an export or cross-agent deployment is in progress", async () => {
  const agentId = "build-agent";
  await db.agent.create({
    data: {
      id: agentId,
      hostname: agentId,
      name: agentId,
      secretHash: agentId,
      version: "1",
      architecture: "arm64",
      osVersion: "macOS",
      capabilitiesJson: JSON.stringify([IOS_BUILD_DELETE_JOB_KIND]),
      lastSeenAt: new Date(),
    },
  });
  const repo = await db.codebaseRepository.create({
    data: {
      id: "repo",
      name: "Demo",
      canonicalOrigin: "demo",
      displayOrigin: "demo",
    },
  });
  await db.codebase.create({
    data: {
      id: "codebase",
      repositoryId: repo.id,
      agentId,
      folder: "/demo",
      observedOrigin: "demo",
    },
  });
  const id = "race";
  await db.build.create({
    data: {
      id,
      agentId,
      repositoryId: repo.id,
      codebaseId: "codebase",
      status: "SUCCEEDED",
      action: "BUILD",
      requestId: id,
      requestKey: id,
      destinationType: "GENERIC",
      destinationJson: "{}",
      snapshotJson: "{}",
      commandSummary: "",
      artifactDirectory: join(directory, id),
      createdAt: old,
    },
  });
  const control = new AgentControlService();
  const realCreateJob = control.createJob.bind(control);
  vi.spyOn(control, "createJob").mockImplementationOnce(
    async (job, onStored) => {
      await db.buildExport.create({
        data: {
          id: "race-export",
          buildId: id,
          requestId: "start-export",
          settingsSnapshotJson: "{}",
          commandSummary: "export",
        },
      });
      return realCreateJob(job, onStored);
    },
  );
  const guarded = new HistoryCleanupService({
    builds: new BuildsService(control),
    crashes,
    runs: new RunsService(),
    telemetry: new TelemetryService(),
  });
  const input = {
    resource: "BUILDS",
    builds: { repositoryId: repo.id },
    days: 1,
  } as const;
  const preview = await guarded.preview(input);
  expect(preview.items.map((row) => row.id)).toEqual([id]);
  expect(await guarded.delete(input, preview.token)).toMatchObject({
    deletedCount: 0,
    failedCount: 1,
    error: "The build is no longer eligible for deletion",
  });
  expect(
    await db.agentJob.count({
      where: { agentId, kind: IOS_BUILD_DELETE_JOB_KIND },
    }),
  ).toBe(0);
  expect(await db.build.count({ where: { id } })).toBe(1);
  await db.buildExport.delete({ where: { id: "race-export" } });
  const beforeTransfer = await guarded.preview(input);
  vi.mocked(control.createJob).mockImplementationOnce(async (job, onStored) => {
    await db.buildDeployment.create({
      data: {
        id: "race-deployment",
        buildId: id,
        batchId: "batch",
        requestId: "start-deployment",
        destinationJson: "{}",
        destinationKey: "device",
        commandSummary: "deploy",
        status: "TRANSFERRING",
      },
    });
    return realCreateJob(job, onStored);
  });
  expect(await guarded.delete(input, beforeTransfer.token)).toMatchObject({
    deletedCount: 0,
    failedCount: 1,
    error: "The build is no longer eligible for deletion",
  });
  expect(await guarded.preview(input)).toMatchObject({
    totalCount: 0,
    excludedCount: 1,
  });
  await expect(new BuildsService(control).deleteBuilds([id])).rejects.toThrow(
    "running deployments or exports",
  );
  expect(
    await db.agentJob.count({
      where: { agentId, kind: IOS_BUILD_DELETE_JOB_KIND },
    }),
  ).toBe(0);
  await db.buildDeployment.update({
    where: { id: "race-deployment" },
    data: { status: "SUCCEEDED" },
  });
  const next = await guarded.preview(input);
  expect(await guarded.delete(input, next.token)).toMatchObject({
    deletedCount: 1,
    failedCount: 0,
  });
  expect(
    await db.agentJob.count({
      where: { agentId, kind: IOS_BUILD_DELETE_JOB_KIND },
    }),
  ).toBe(1);
  expect(await db.build.count({ where: { id } })).toBe(0);
});

test("a run which resumed after lookup is protected by the final database delete", async () => {
  const id = "resumed";
  await db.agentRun.create({
    data: {
      id,
      kind: "PLAN",
      displayNumber: 1000,
      provider: "CODEX",
      status: "COMPLETED",
      repositoryName: "Demo",
      initialPrompt: "example",
      model: "test",
      createdAt: old,
    },
  });
  const racing = db.$extends({
    query: {
      agentRun: {
        async findMany({ args, query }) {
          const runs = await query(args);
          await db.agentRun.update({
            where: { id },
            data: { status: "IN_PROGRESS" },
          });
          return runs;
        },
      },
    },
  });
  getPrismaClient.mockResolvedValueOnce(racing);
  await expect(
    new RunsService().deleteRunsWithOutcome([id], true),
  ).rejects.toThrow();
  expect(await db.agentRun.findUnique({ where: { id } })).toMatchObject({
    status: "IN_PROGRESS",
  });
});

test.each(["HELD", "RELEASING"])(
  "age cleanup preserves a run command with a %s worktree lock",
  async (state) => {
    const id = `retained-${state}`;
    const commandId = `${id}-command`;
    const agentId = `${id}-agent`;
    await db.agent.create({
      data: {
        id: agentId,
        name: agentId,
        hostname: agentId,
        version: "1",
        osVersion: "test",
        architecture: "arm64",
        secretHash: agentId,
        capabilitiesJson: "[]",
      },
    });
    await db.agentRun.create({
      data: {
        id,
        agentId,
        kind: "SESSION",
        displayNumber: state === "HELD" ? 1001 : 1002,
        status: "FAILED",
        phase: "AGENT_OFFLINE",
        provider: "CODEX",
        model: "test",
        initialPrompt: id,
        repositoryName: "Demo",
        createdAt: old,
        commands: {
          create: {
            id: commandId,
            agentId,
            sequence: 0,
            type: "START",
            status: "FAILED",
            payloadJson: "{}",
            idempotencyKey: commandId,
          },
        },
      },
    });
    await db.operationHolder.create({
      data: { id, ownerKind: "AGENT_RUN", ownerId: commandId, state },
    });
    if (state === "RELEASING") {
      await db.runAttempt.create({
        data: { id, runId: id, nativeId: id, generation: 1, status: "FAILED" },
      });
    }
    const input = { resource: "SESSIONS", days: 1, runs: { agentId } } as const;
    expect(await service.preview(input)).toMatchObject({
      totalCount: 0,
      excludedCount: 1,
    });
    await db.operationHolder.update({
      where: { id },
      data: { state: "RELEASED" },
    });
    expect(await service.preview(input)).toMatchObject({
      totalCount: 1,
      excludedCount: 0,
    });

    // The terminal status is unchanged when a reconnecting agent recovers its command.
    const racing = db.$extends({
      query: {
        agentRun: {
          async findMany({ args, query }) {
            const runs = await query(args);
            await db.operationHolder.update({ where: { id }, data: { state } });
            return runs;
          },
        },
      },
    });
    getPrismaClient.mockResolvedValueOnce(racing);
    await expect(
      new RunsService().deleteRunsWithOutcome([id], true),
    ).rejects.toThrow("still holds");
    expect(
      await db.runCommand.findUnique({ where: { id: commandId } }),
    ).toMatchObject({ runId: id });
    expect(
      await db.runCommand.count({
        where: { runId: id, type: "DELETE_NATIVE" },
      }),
    ).toBe(0);
    if (state === "RELEASING") {
      // A command queued before the guard was introduced can still arrive.
      const deletion = await db.runCommand.create({
        data: {
          id: `${id}-delete`,
          runId: id,
          agentId,
          sequence: 1,
          type: "DELETE_NATIVE",
          payloadJson: '{"finishedOnly":true}',
          idempotencyKey: `${id}:delete-native`,
        },
      });
      const runs = new RunsService();
      await expect(runs.claimCommand(agentId, deletion.id)).rejects.toThrow(
        "still holds",
      );
      expect(
        await runs.completeCommand(agentId, deletion.id, "SUCCEEDED"),
      ).toMatchObject({
        status: "FAILED",
        error: expect.stringContaining("still holds"),
      });
      expect(await db.runCommand.count({ where: { id: commandId } })).toBe(1);
    }
  },
);
