import { beforeEach, describe, expect, test, vi } from "vitest";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

const getPrismaClient = vi.hoisted(() => vi.fn());

vi.mock("@/data/prisma-client", () => ({ getPrismaClient }));
vi.mock("@/services/disk-space/executing-work", () => ({
  executingResourcesByWorktree: vi.fn(
    async (ids: string[]) => new Map(ids.map((id) => [id, []])),
  ),
}));

import type { AgentControlService } from "@/services/agent-control";
import {
  ANDROID_BUILD_DATA_CAPABILITY,
  ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY,
  GRADLE_CACHE_ONLY_CAPABILITY,
  GRADLE_WORKTREE_CLEANUP_CAPABILITY,
} from "@ai-development-environment/agent-contract/build-data";

import { BuildDataService } from "./build-data.service";
import { createBuildDataResolvers } from "@/graphql/resolvers/build-data";
import { PrismaClient } from "@/generated/prisma/client";

function agent() {
  return {
    id: "agent-1",
    name: "Builder",
    hostname: "builder.local",
    version: "0.1.0",
    osVersion: "macOS",
    architecture: "arm64",
    cpuModel: null,
    memoryTotalBytes: null,
    memoryFreeBytes: null,
    diskTotalBytes: null,
    diskFreeBytes: null,
    capabilitiesJson: '["buildData.scan","buildData.size","buildData.delete"]',
    secretHash: "hash",
    baseRepoDirectory: "/Repos",
    derivedDataLocationMode: "DEFAULT",
    derivedDataPath: null,
    ipAddress: null,
    lastSeenAt: new Date(),
    disconnectedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

const unlockedEntries = () => ({
  derivedDataLock: { findMany: vi.fn().mockResolvedValue([]) },
});

function collectionWithOperation(operation?: {
  id: string;
  kind: "buildData.size" | "buildData.delete";
  resultJson: string;
}) {
  const persistedAgent = agent();
  return {
    id: "collection-1",
    deadlineAt: new Date(Date.now() + 60_000),
    finishedAt: new Date(),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    agents: [
      {
        collectionId: "collection-1",
        agentId: persistedAgent.id,
        initialStatus: "QUEUING",
        error: null,
        agent: persistedAgent,
      },
    ],
    jobs: [
      {
        id: "scan-1",
        agentId: persistedAgent.id,
        kind: "buildData.scan",
        status: "SUCCEEDED",
        resultJson: JSON.stringify({
          entries: [
            {
              path: "/DerivedData/App-hash",
              rootPath: "/DerivedData",
              name: "App-hash",
              kind: "PROJECT",
              workspacePath: null,
            },
          ],
          warnings: [],
        }),
        error: null,
        payloadJson: "{}",
        createdAt: new Date(0),
      },
      ...(operation
        ? [
            {
              ...operation,
              agentId: persistedAgent.id,
              buildDataCollectionId: "collection-1",
              status: "SUCCEEDED",
              error: null,
              payloadJson: JSON.stringify({
                targets: [
                  {
                    path: "/DerivedData/App-hash",
                    rootPath: "/DerivedData",
                  },
                ],
              }),
              createdAt: new Date(1),
            },
          ]
        : []),
    ],
  };
}

describe("BuildDataService", () => {
  beforeEach(() => vi.clearAllMocks());

  test("matches WorkspacePath to the longest same-agent worktree and overlays calculated size", async () => {
    const persistedAgent = agent();
    const collection = {
      id: "collection-1",
      deadlineAt: new Date(Date.now() + 60_000),
      finishedAt: new Date(),
      createdAt: new Date(0),
      updatedAt: new Date(0),
      agents: [
        {
          collectionId: "collection-1",
          agentId: persistedAgent.id,
          initialStatus: "QUEUING",
          error: null,
          agent: persistedAgent,
        },
      ],
      jobs: [
        {
          id: "scan-1",
          agentId: persistedAgent.id,
          kind: "buildData.scan",
          status: "SUCCEEDED",
          resultJson: JSON.stringify({
            entries: [
              {
                path: "/DerivedData/App-hash",
                rootPath: "/DerivedData",
                name: "App-hash",
                kind: "PROJECT",
                workspacePath: "/Repos/App/Sub/App.xcodeproj",
              },
              {
                path: "/DerivedData/Starting-hash",
                rootPath: "/DerivedData",
                name: "Starting-hash",
                kind: "PENDING",
                workspacePath: null,
              },
            ],
            warnings: [],
          }),
          error: null,
          payloadJson: "{}",
          createdAt: new Date(0),
        },
        {
          id: "size-1",
          agentId: persistedAgent.id,
          kind: "buildData.size",
          status: "SUCCEEDED",
          resultJson: JSON.stringify({
            sizes: [
              { path: "/DerivedData/App-hash", sizeBytes: 4096, error: null },
            ],
          }),
          error: null,
          payloadJson: JSON.stringify({
            targets: [
              { path: "/DerivedData/App-hash", rootPath: "/DerivedData" },
            ],
          }),
          createdAt: new Date(1),
        },
      ],
    };
    const prisma = {
      ...unlockedEntries(),
      buildDataDeletionHistory: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "worktree-root",
            folder: "/Repos/App",
            codebase: { agentId: "agent-1" },
          },
          {
            id: "worktree-nested",
            folder: "/Repos/App/Sub",
            codebase: { agentId: "agent-1" },
          },
        ]),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);
    const agentControl = {
      registerCompletionHandler: vi.fn(),
    } as unknown as AgentControlService;

    const snapshot = await new BuildDataService(agentControl).getCollection(
      "collection-1",
    );

    expect(snapshot?.entries[0]).toMatchObject({
      name: "App-hash",
      status: "READY",
      worktreeId: "worktree-nested",
      worktreePath: "App/Sub",
      sizeBytes: 4096,
    });
    expect(snapshot?.entries[1]).toMatchObject({
      name: "Starting-hash",
      status: "PENDING",
      worktreeId: null,
      worktreePath: null,
    });
  });

  test("prunes records older than 90 days and returns cursor-paginated history", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 2 });
    const items = [
      { id: "new", deletedAt: new Date(), folderName: "New" },
      { id: "older", deletedAt: new Date(1), folderName: "Older" },
    ];
    getPrismaClient.mockResolvedValue({
      buildDataDeletionHistory: {
        deleteMany,
        findUnique: vi.fn(),
        findMany: vi.fn().mockResolvedValue(items),
      },
    });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
    } as unknown as AgentControlService);

    const page = await service.history(1);

    expect(deleteMany).toHaveBeenCalledWith({
      where: { deletedAt: { lt: expect.any(Date) } },
    });
    expect(page.items).toEqual([items[0]]);
    expect(page.nextCursor).toBe("new");
  });

  test("scopes history at the cursor and data queries and clears only the selected agent", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const findUnique = vi
      .fn()
      .mockResolvedValue({ id: "cursor", deletedAt: new Date() });
    const findMany = vi.fn().mockResolvedValue([]);
    getPrismaClient.mockResolvedValue({
      buildDataDeletionHistory: { deleteMany, findUnique, findMany },
    });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
    } as unknown as AgentControlService);

    await service.history(3, "cursor", "agent-1");
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "cursor", agentId: "agent-1" } }),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 4,
        where: expect.objectContaining({
          agentId: "agent-1",
          OR: expect.any(Array),
        }),
      }),
    );
    await service.history(3, "cursor", "agent-1", false);
    const legacyScope = {
      agentId: "agent-1",
      entryKind: { not: "ANDROID_DIRECTORY" },
    };
    expect(findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "cursor", ...legacyScope },
      }),
    );
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining(legacyScope),
      }),
    );
    expect(await service.clearHistory("agent-1")).toBe(1);
    expect(deleteMany).toHaveBeenLastCalledWith({
      where: { agentId: "agent-1" },
    });
  });

  test("labels legacy Device Support entries as iOS and preserves reported platforms", async () => {
    const collection = collectionWithOperation();
    collection.jobs[0]!.resultJson = JSON.stringify({
      entries: [
        {
          path: "/Xcode/iOS DeviceSupport/26.2",
          rootPath: "/Xcode/iOS DeviceSupport",
          name: "26.2",
          kind: "DEVICE_SUPPORT",
          workspacePath: null,
        },
        {
          path: "/Xcode/tvOS DeviceSupport/26.2",
          rootPath: "/Xcode/tvOS DeviceSupport",
          name: "26.2",
          kind: "DEVICE_SUPPORT",
          deviceSupportPlatform: "tvOS",
          workspacePath: null,
        },
      ],
      warnings: [],
    });
    getPrismaClient.mockResolvedValue({
      ...unlockedEntries(),
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      buildDataDeletionHistory: { deleteMany: vi.fn() },
      worktree: { findMany: vi.fn().mockResolvedValue([]) },
    });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
    } as unknown as AgentControlService);

    const result = await service.getCollection(collection.id);
    expect(
      result?.entries.map((entry) => entry.deviceSupportPlatform).sort(),
    ).toEqual(["iOS", "tvOS"]);
  });

  test("scopes a new scan to one agent and rejects reuse of its request ID with a different scope", async () => {
    const collection = collectionWithOperation();
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(collection)
      .mockResolvedValueOnce(collection)
      .mockResolvedValueOnce({ agentId: "agent-1" });
    const create = vi.fn().mockResolvedValue({ agentId: "agent-1" });
    const listAgents = vi
      .fn()
      .mockResolvedValue([agent(), { ...agent(), id: "agent-2" }]);
    getPrismaClient.mockResolvedValue({
      ...unlockedEntries(),
      buildDataDeletionHistory: { deleteMany: vi.fn() },
      buildDataCollection: { findUnique, create },
      worktree: { findMany: vi.fn().mockResolvedValue([]) },
    });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
      listAgents,
    } as unknown as AgentControlService);

    await service.refresh("collection-1", "agent-1");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          agentId: "agent-1",
          agents: {
            create: [{ agentId: "agent-1", initialStatus: "QUEUING" }],
          },
        }),
      }),
    );
    await expect(service.refresh("collection-1", "agent-2")).rejects.toThrow(
      "different agent scope",
    );
  });

  test("sends registered and pending Android checkouts only to capable agents", async () => {
    const collection = collectionWithOperation();
    const capableAgent = collection.agents[0]!.agent;
    capableAgent.capabilitiesJson = JSON.stringify([
      "buildData.scan",
      ANDROID_BUILD_DATA_CAPABILITY,
      ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY,
    ]);
    const directoriesAgent = {
      ...agent(),
      id: "android-directories",
      capabilitiesJson: JSON.stringify([
        "buildData.scan",
        ANDROID_BUILD_DATA_CAPABILITY,
      ]),
    };
    const legacyAgent = { ...agent(), id: "legacy" };
    const codebaseFindMany = vi.fn().mockResolvedValue([
      {
        folder: "/Repos/Android",
        availability: "AVAILABLE",
        worktrees: [
          { folder: "/Repos/Android", gitDirectory: "/Repos/Android/.git" },
          {
            folder: "/Repos/Feature",
            gitDirectory: "/Repos/Android/.git/worktrees/feature",
          },
        ],
        repository: {
          projects: [
            {
              androidConfigurations: [
                { projectPath: "android", module: ":app" },
                { projectPath: "android", module: ":app" },
                { projectPath: "android", module: ":wear:app" },
                { projectPath: "android", module: ":" },
              ],
            },
          ],
        },
      },
      {
        folder: "/Repos/Pending",
        availability: "AVAILABLE",
        worktrees: [],
        repository: { projects: [] },
      },
    ]);
    getPrismaClient.mockResolvedValue({
      ...unlockedEntries(),
      buildDataDeletionHistory: { deleteMany: vi.fn() },
      buildDataCollection: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ agentId: null })
          .mockResolvedValueOnce({
            deadlineAt: collection.deadlineAt,
            finishedAt: null,
          })
          .mockResolvedValue(collection),
      },
      buildDataCollectionAgent: {
        findMany: vi.fn().mockResolvedValue([
          { agentId: capableAgent.id, agent: capableAgent },
          { agentId: directoriesAgent.id, agent: directoriesAgent },
          { agentId: legacyAgent.id, agent: legacyAgent },
        ]),
      },
      agentJob: { findMany: vi.fn().mockResolvedValue([]) },
      codebase: { findMany: codebaseFindMany },
      worktree: { findMany: vi.fn().mockResolvedValue([]) },
    });
    const createJob = vi.fn().mockResolvedValue({ id: "scan" });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService);

    await service.refresh(collection.id);
    expect(codebaseFindMany).toHaveBeenCalledTimes(2);
    expect(codebaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { agentId: capableAgent.id } }),
    );
    expect(codebaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { agentId: directoriesAgent.id } }),
    );
    expect(createJob).toHaveBeenCalledTimes(3);
    for (const [targetAgent, modulePaths] of [
      [capableAgent, ["android/app", "android/wear/app", "android"]],
      [directoriesAgent, undefined],
    ] as const) {
      const paths = {
        projectPaths: ["android"],
        ...(modulePaths ? { modulePaths } : {}),
      };
      expect(createJob).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: targetAgent.id,
          payload: expect.objectContaining({
            androidCheckouts: [
              {
                folder: "/Repos/Android",
                gitDirectory: "/Repos/Android/.git",
                ...paths,
              },
              {
                folder: "/Repos/Feature",
                gitDirectory: "/Repos/Android/.git/worktrees/feature",
                ...paths,
              },
              { folder: "/Repos/Pending", projectPaths: [] },
            ],
          }),
        }),
      );
    }
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: legacyAgent.id,
        payload: { mode: "DEFAULT", path: null, worktrees: [] },
      }),
    );
  });

  test("rejects operations when an agent went offline after its scan", async () => {
    const collection = collectionWithOperation();
    const prisma = {
      ...unlockedEntries(),
      buildDataDeletionHistory: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      agent: {
        findUnique: vi.fn().mockResolvedValue({
          ...collection.agents[0]!.agent,
          disconnectedAt: new Date(),
        }),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);
    const createJob = vi.fn();
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService);
    const snapshot = await service.getCollection(collection.id);

    await expect(
      service.deleteEntries(
        collection.id,
        [snapshot!.entries[0]!.id],
        "request-1",
      ),
    ).rejects.toThrow("Builder is offline");
    expect(createJob).not.toHaveBeenCalled();
  });

  test("keeps user deletion payloads compatible with legacy agents", async () => {
    const collection = collectionWithOperation();
    const prisma = {
      ...unlockedEntries(),
      buildDataDeletionHistory: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      agent: {
        findUnique: vi.fn().mockResolvedValue(collection.agents[0]!.agent),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);
    const createJob = vi.fn().mockResolvedValue({ id: "delete-1" });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService);
    const snapshot = await service.getCollection(collection.id);

    await service.deleteEntries(
      collection.id,
      [snapshot!.entries[0]!.id],
      "request-1",
    );

    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "buildData.delete",
        payload: {
          targets: [
            {
              path: "/DerivedData/App-hash",
              rootPath: "/DerivedData",
            },
          ],
        },
      }),
    );
  });

  test("sizes Android inventory and only queues cleanup for its verified checkout folders", async () => {
    const collection = collectionWithOperation();
    const persistedAgent = collection.agents[0]!.agent;
    persistedAgent.capabilitiesJson = JSON.stringify([
      ...JSON.parse(persistedAgent.capabilitiesJson),
      ANDROID_BUILD_DATA_CAPABILITY,
      GRADLE_CACHE_ONLY_CAPABILITY,
    ]);
    const worktree = {
      id: "android",
      folder: "/Repos/Android",
      gitDirectory: "/Repos/Android/.git",
      availability: "AVAILABLE",
      codebase: { agentId: persistedAgent.id },
    };
    const output = {
      name: "build",
      path: "/Repos/Android/nested/app/build",
      rootPath: "/Repos/Android/nested/app",
      workspacePath: worktree.folder,
      kind: "ANDROID_DIRECTORY",
      androidDirectoryKind: "MODULE_BUILD_OUTPUT",
      canDelete: true,
      checkoutIdentity: "42:17",
    };
    const fallback = {
      ...output,
      path: "/Repos/Unregistered/app/build",
      rootPath: "/Repos/Unregistered/app",
      workspacePath: "/Repos/Unregistered",
    };
    const shared = {
      path: "/Users/build/.gradle/caches",
      rootPath: "/Users/build/.gradle",
      workspacePath: null,
      name: "caches",
      kind: "ANDROID_DIRECTORY",
      androidDirectoryKind: "GRADLE_USER_CACHE",
      canDelete: false,
    };
    const managed = {
      path: "/Builds/.android-gradle/android/cdb4ee2aea69cc6a",
      rootPath: "/Builds/.android-gradle/android",
      name: "nested",
      workspacePath: worktree.folder,
      kind: "GRADLE_PROJECT",
    };
    collection.jobs[0]!.payloadJson = JSON.stringify({
      mode: "DEFAULT",
      path: null,
      worktrees: [{ id: worktree.id, folder: worktree.folder }],
      androidCheckouts: [
        {
          folder: worktree.folder,
          gitDirectory: worktree.gitDirectory,
          projectPaths: ["nested"],
        },
        { folder: fallback.workspacePath, projectPaths: ["."] },
      ],
    });
    collection.jobs[0]!.resultJson = JSON.stringify({
      entries: [output, fallback, shared, managed],
      warnings: [],
    });
    const worktreeFindMany = vi.fn().mockResolvedValue([worktree]);
    const lease = { create: vi.fn(), updateMany: vi.fn() };
    getPrismaClient.mockResolvedValue({
      ...unlockedEntries(),
      buildDataDeletionHistory: { deleteMany: vi.fn() },
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      worktree: { findMany: worktreeFindMany },
      agent: { findUnique: vi.fn().mockResolvedValue(persistedAgent) },
      derivedDataCleanupLease: lease,
    });
    const createJob = vi.fn().mockResolvedValue({ id: "operation-job" });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
      createJob,
    } as unknown as AgentControlService);
    const snapshot = (await service.getCollection(collection.id))!;
    const byPath = new Map(
      snapshot.entries.map((entry) => [entry.path, entry]),
    );
    const outputEntry = byPath.get(output.path)!;
    const fallbackEntry = byPath.get(fallback.path)!;
    const sharedEntry = byPath.get(shared.path)!;
    const managedEntry = byPath.get(managed.path)!;
    expect(outputEntry).toMatchObject({
      directoryPath: "nested/app/build",
      worktreeId: worktree.id,
      canDelete: true,
      deviceSupportPlatform: null,
      status: "READY",
    });
    expect(fallbackEntry).toMatchObject({
      directoryPath: "app/build",
      worktreeId: null,
      canDelete: false,
    });
    expect(sharedEntry).toMatchObject({
      directoryPath: shared.path,
      status: "SHARED_CACHE",
      canDelete: false,
    });
    const resolveEntries =
      createBuildDataResolvers(service).DerivedDataCollection.entries;
    expect(resolveEntries(snapshot, {})).toEqual([managedEntry]);
    expect(
      resolveEntries(snapshot, { includeAndroidDirectories: true }),
    ).toEqual(snapshot.entries);

    await expect(
      service.deleteEntries(
        collection.id,
        [outputEntry.id, sharedEntry.id],
        "mixed",
        true,
      ),
    ).rejects.toThrow("Read-only");
    await expect(
      service.setEntryLocked(collection.id, fallbackEntry.id, true),
    ).rejects.toThrow("Read-only");
    expect(createJob).not.toHaveBeenCalled();

    await service.calculateSizes(
      collection.id,
      [sharedEntry.id, managedEntry.id],
      "size",
    );
    expect(createJob).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "buildData.size",
        payload: {
          targets: [
            {
              path: shared.path,
              rootPath: shared.rootPath,
              androidDirectoryKind: shared.androidDirectoryKind,
            },
            { path: managed.path, rootPath: managed.rootPath, cacheOnly: true },
          ],
        },
      }),
    );
    await service.deleteEntries(collection.id, [outputEntry.id], "delete");
    expect(lease.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ worktreeId: worktree.id }),
    });
    expect(createJob).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "buildData.delete",
        payload: {
          targets: [
            {
              path: output.path,
              rootPath: output.rootPath,
              workspacePath: worktree.folder,
              gitDirectory: worktree.gitDirectory,
              kind: output.kind,
              name: "nested/app/build",
              androidDirectoryKind: output.androidDirectoryKind,
              checkoutIdentity: output.checkoutIdentity,
              worktreeId: worktree.id,
              worktreePath: "Android",
            },
          ],
        },
      }),
    );
    worktreeFindMany.mockResolvedValue([
      { ...worktree, gitDirectory: "/Repos/Replacement/.git" },
    ]);
    await expect(
      service.deleteEntries(collection.id, [outputEntry.id], "stale", true),
    ).rejects.toThrow("Read-only");
  });

  test("loads cleanup locks across a large Android inventory", async () => {
    const collection = collectionWithOperation();
    const agentId = collection.agents[0]!.agentId;
    const workspacePath = "/Repos/Android";
    const entries = Array.from({ length: 550 }, (_, index) => {
      const rootPath = `${workspacePath}/module-${index}`;
      return {
        path: `${rootPath}/build`,
        rootPath,
        workspacePath,
        name: `module-${index}/build`,
        kind: "ANDROID_DIRECTORY",
        androidDirectoryKind: "MODULE_BUILD_OUTPUT",
      };
    });
    collection.jobs[0]!.payloadJson = JSON.stringify({
      mode: "DEFAULT",
      path: null,
      worktrees: [],
      androidCheckouts: [{ folder: workspacePath, projectPaths: ["."] }],
    });
    collection.jobs[0]!.resultJson = JSON.stringify({ entries, warnings: [] });

    const sqlite = new PrismaClient({
      adapter: new PrismaBetterSqlite3({ url: ":memory:" }),
    });
    try {
      await sqlite.$executeRaw`CREATE TABLE DerivedDataLock (id TEXT PRIMARY KEY, agentId TEXT NOT NULL, path TEXT NOT NULL, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`;
      const lockedPaths = [entries[0]!.path, entries[549]!.path];
      await sqlite.derivedDataLock.createMany({
        data: lockedPaths.map((path, index) => ({
          id: `lock-${index}`,
          agentId,
          path,
        })),
      });
      getPrismaClient.mockResolvedValue({
        derivedDataLock: sqlite.derivedDataLock,
        buildDataDeletionHistory: { deleteMany: vi.fn() },
        buildDataCollection: {
          findUnique: vi.fn().mockResolvedValue(collection),
        },
        worktree: { findMany: vi.fn().mockResolvedValue([]) },
      });
      const service = new BuildDataService({
        registerCompletionHandler: vi.fn(),
      } as unknown as AgentControlService);

      const snapshot = await service.getCollection(collection.id);

      expect(snapshot?.entries).toHaveLength(entries.length);
      expect(
        snapshot?.entries
          .filter(({ locked }) => locked)
          .map(({ path }) => path),
      ).toEqual(lockedPaths);
    } finally {
      await sqlite.$disconnect();
    }
  });

  test.each(["calculateSizes", "deleteEntries"] as const)(
    "%s requires cache-only support when a different worktree occupies the recorded path",
    async (operation) => {
      const rootPath = "/Builds/.android-gradle/old";
      const path = `${rootPath}/cdb4ee2aea69cc6a`;
      const collection = collectionWithOperation({
        id: "previous-size",
        kind: "buildData.size",
        resultJson: JSON.stringify({
          sizes: [{ path, sizeBytes: 6000, error: null }],
        }),
      });
      collection.jobs[0]!.resultJson = JSON.stringify({
        entries: [
          {
            path,
            rootPath,
            kind: "GRADLE_PROJECT",
            name: "App",
            workspacePath: "/Repos/App",
          },
        ],
        warnings: [],
      });
      collection.jobs[1]!.payloadJson = JSON.stringify({
        targets: [{ path, rootPath }],
      });
      const currentAgent = agent();
      const owner = {
        id: "replacement",
        folder: "/Repos/App",
        gitDirectory: "/Repos/.git/worktrees/App",
        codebase: { agentId: currentAgent.id },
      };
      getPrismaClient.mockResolvedValue({
        ...unlockedEntries(),
        buildDataDeletionHistory: { deleteMany: vi.fn() },
        buildDataCollection: {
          findUnique: vi.fn().mockResolvedValue(collection),
        },
        worktree: {
          findMany: vi.fn().mockResolvedValue([owner]),
        },
        agent: { findUnique: vi.fn().mockResolvedValue(currentAgent) },
        derivedDataCleanupLease: { create: vi.fn(), updateMany: vi.fn() },
      });
      const createJob = vi.fn().mockResolvedValue({ id: "operation-1" });
      const service = new BuildDataService({
        registerCompletionHandler: vi.fn(),
        createJob,
      } as unknown as AgentControlService);
      const snapshot = await service.getCollection(collection.id);
      const entry = snapshot!.entries[0]!;
      expect(entry).toMatchObject({ status: "UNLINKED", sizeBytes: null });
      const submit = () =>
        service[operation](collection.id, [entry.id], "request");
      await expect(submit()).rejects.toThrow("Update Builder");
      expect(createJob).not.toHaveBeenCalled();

      currentAgent.capabilitiesJson = JSON.stringify([
        ...JSON.parse(currentAgent.capabilitiesJson),
        GRADLE_CACHE_ONLY_CAPABILITY,
      ]);
      await submit();
      expect(createJob).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: {
            targets: [
              expect.objectContaining({ path, rootPath, cacheOnly: true }),
            ],
          },
        }),
      );
      collection.jobs[1]!.payloadJson = JSON.stringify({
        targets: [{ path, rootPath, cacheOnly: true }],
      });
      expect(
        (await service.getCollection(collection.id))!.entries[0]?.sizeBytes,
      ).toBe(6000);
      owner.id = "old";
      await expect(submit()).rejects.toThrow("Update Builder");
      currentAgent.capabilitiesJson = JSON.stringify([
        ...JSON.parse(currentAgent.capabilitiesJson),
        GRADLE_WORKTREE_CLEANUP_CAPABILITY,
      ]);
      await submit();
      expect(createJob).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: {
            targets: [
              expect.objectContaining({
                path,
                rootPath,
                gitDirectory: owner.gitDirectory,
              }),
            ],
          },
        }),
      );
    },
  );

  test("holds provisional user cleanup leases for the full job timeout", async () => {
    const collection = collectionWithOperation();
    collection.jobs[0]!.resultJson = JSON.stringify({
      entries: [
        {
          path: "/DerivedData/App-hash",
          rootPath: "/DerivedData",
          name: "App-hash",
          kind: "PROJECT",
          workspacePath: "/Repos/App/App.xcodeproj",
        },
      ],
      warnings: [],
    });
    const createLease = vi.fn().mockResolvedValue({});
    const prisma = {
      ...unlockedEntries(),
      buildDataDeletionHistory: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "worktree-1",
            folder: "/Repos/App",
            codebase: { agentId: "agent-1" },
          },
        ]),
      },
      agent: {
        findUnique: vi.fn().mockResolvedValue(collection.agents[0]!.agent),
      },
      derivedDataCleanupLease: {
        create: createLease,
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    getPrismaClient.mockResolvedValue(prisma);
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
      createJob: vi.fn().mockResolvedValue({ id: "delete-1" }),
    } as unknown as AgentControlService);
    const snapshot = await service.getCollection(collection.id);
    const startedAt = Date.now();

    await service.deleteEntries(
      collection.id,
      [snapshot!.entries[0]!.id],
      "request-1",
    );

    const expiresAt = createLease.mock.calls[0]?.[0].data.expiresAt as Date;
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(
      startedAt + 7 * 24 * 60 * 60 * 1_000,
    );
  });

  test.each([
    {
      kind: "buildData.size" as const,
      resultJson: JSON.stringify({ sizes: "invalid" }),
      expectedError:
        "Invalid Build Data size result: build data size result.sizes must be an array",
    },
    {
      kind: "buildData.delete" as const,
      resultJson: JSON.stringify({ deleted: "invalid" }),
      expectedError:
        "Invalid Build Data delete result: build data delete result.deleted must be an array",
    },
  ])("surfaces an invalid $kind result on its target entry", async (input) => {
    const collection = collectionWithOperation({ id: "operation-1", ...input });
    getPrismaClient.mockResolvedValue({
      ...unlockedEntries(),
      buildDataDeletionHistory: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      buildDataCollection: {
        findUnique: vi.fn().mockResolvedValue(collection),
      },
      worktree: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    });
    const service = new BuildDataService({
      registerCompletionHandler: vi.fn(),
    } as unknown as AgentControlService);

    const snapshot = await service.getCollection(collection.id);

    expect(snapshot!.entries[0]).toMatchObject({
      operation: "IDLE",
      error: input.expectedError,
    });
  });

  test.each([
    {
      kind: "GRADLE_PROJECT",
      rootPath: "/Builds/.android-gradle/worktree-1",
      leaf: "cdb4ee2aea69cc6a",
      name: "Android app",
      details: {},
      target: { cacheOnly: true },
    },
    {
      kind: "ANDROID_DIRECTORY",
      rootPath: "/Repos/App/app",
      leaf: "build",
      name: "app/build",
      details: {
        androidDirectoryKind: "MODULE_BUILD_OUTPUT",
        canDelete: true,
        checkoutIdentity: "42:55",
      },
      target: {
        androidDirectoryKind: "MODULE_BUILD_OUTPUT",
        workspacePath: "/Repos/App",
        gitDirectory: "/Repos/App/.git",
        checkoutIdentity: "42:55",
        worktreeId: "worktree-1",
      },
    },
  ])(
    "records completed $kind deletions before hiding the entry",
    async ({ kind, rootPath, leaf, name, details, target }) => {
      const path = `${rootPath}/${leaf}`;
      const collection = collectionWithOperation({
        id: "delete-1",
        kind: "buildData.delete",
        resultJson: JSON.stringify({
          deleted: [{ path, deleted: true, error: null }],
        }),
      });
      collection.jobs[0]!.resultJson = JSON.stringify({
        entries: [
          {
            path,
            rootPath,
            name,
            kind,
            workspacePath: "/Repos/App",
            ...details,
          },
        ],
        warnings: [],
      });
      if (kind === "ANDROID_DIRECTORY") {
        collection.jobs[0]!.payloadJson = JSON.stringify({
          mode: "DEFAULT",
          path: null,
          worktrees: [],
          androidCheckouts: [
            {
              folder: "/Repos/App",
              projectPaths: ["."],
              gitDirectory: "/Repos/App/.git",
            },
          ],
        });
      }
      collection.jobs[1]!.payloadJson = JSON.stringify({
        targets: [{ path, rootPath, kind, name, ...target }],
      });
      let projected = false;
      const history: Array<Record<string, unknown>> = [];
      const createHistory = vi.fn(
        async ({ data }: { data: Record<string, unknown> }) =>
          history.push(data),
      );
      const prisma = {
        ...unlockedEntries(),
        agent: { findUnique: vi.fn().mockResolvedValue(agent()) },
        buildDataCollection: {
          findUnique: vi.fn().mockResolvedValue(collection),
        },
        buildDataDeleteProjection: {
          findUnique: vi.fn(async () =>
            projected ? { jobId: "delete-1" } : null,
          ),
          findMany: vi.fn(async () =>
            projected ? [{ jobId: "delete-1" }] : [],
          ),
          create: vi.fn(async () => {
            projected = true;
          }),
        },
        buildDataDeletionHistory: {
          create: createHistory,
          deleteMany: vi.fn(async (query?: unknown) => ({
            count: query ? 0 : history.splice(0).length,
          })),
          findMany: vi.fn(async () => [...history]),
        },
        worktree: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ id: "worktree-1" }),
        },
      };
      getPrismaClient.mockResolvedValue({
        ...prisma,
        $transaction: async (
          callback: (transaction: typeof prisma) => unknown,
        ) => callback(prisma),
      });
      const service = new BuildDataService({
        registerCompletionHandler: vi.fn(),
      } as unknown as AgentControlService);

      const snapshot = await service.getCollection(collection.id);

      expect(snapshot?.entries).toEqual([]);
      expect((await service.history()).items).toEqual([
        expect.objectContaining({
          entryKind: kind,
          folderName: name,
          jobId: "delete-1",
          source: "USER",
        }),
      ]);

      await expect(service.clearHistory()).resolves.toBe(1);
      prisma.buildDataDeleteProjection.findUnique.mockClear();
      await service.getCollection(collection.id);
      expect((await service.history()).items).toEqual([]);
      expect(createHistory).toHaveBeenCalledTimes(1);
      expect(
        prisma.buildDataDeleteProjection.findUnique,
      ).not.toHaveBeenCalled();
    },
  );

  test("records malformed delete results as invalid projections without retrying", async () => {
    let completionHandler:
      | Parameters<AgentControlService["registerCompletionHandler"]>[1]
      | undefined;
    const registerCompletionHandler = vi.fn((kind, handler) => {
      if (kind === "buildData.delete") completionHandler = handler;
    });
    const projection = {
      jobId: "delete-1",
      error:
        "Invalid Build Data delete result: build data delete result.deleted must be an array",
    };
    const create = vi.fn().mockResolvedValue(projection);
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(projection);
    getPrismaClient.mockResolvedValue({
      buildDataDeletionHistory: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      buildDataDeleteProjection: { findUnique, create },
    });
    new BuildDataService({
      registerCompletionHandler,
    } as unknown as AgentControlService);
    const job = {
      id: "delete-1",
      agentId: "agent-1",
      codebaseId: null,
      worktreeId: null,
      buildDataCollectionId: "collection-1",
      kind: "buildData.delete",
      payloadJson: JSON.stringify({
        targets: [{ path: "/DerivedData/App-hash", rootPath: "/DerivedData" }],
      }),
      status: "SUCCEEDED",
      resultJson: JSON.stringify({ deleted: "invalid" }),
      error: null,
    };

    await expect(completionHandler!(job)).resolves.toBeUndefined();
    await expect(completionHandler!(job)).resolves.toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ data: projection });
  });
});
