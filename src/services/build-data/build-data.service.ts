import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { OPERATION_RESOURCES_CAPABILITY } from "@ai-development-environment/agent-contract/operation-resources";

import {
  ANDROID_BUILD_DATA_CAPABILITY,
  ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY,
  BUILD_DATA_DELETE_JOB_KIND,
  BUILD_DATA_SCAN_JOB_KIND,
  BUILD_DATA_SIZE_JOB_KIND,
  GRADLE_CACHE_ONLY_CAPABILITY,
  GRADLE_WORKTREE_CLEANUP_CAPABILITY,
  buildDataDeletePayload,
  buildDataScanPayload,
  buildDataTargetsPayload,
  isDeletableAndroidBuildDataDirectoryKind,
  isCacheOnlyGradleTarget,
  parseBuildDataDeleteResult,
  parseBuildDataScanResult,
  parseBuildDataSizeResult,
  type AndroidBuildDataDirectoryKind,
  type BuildDataAndroidCheckout,
  type BuildDataScanEntry,
} from "@ai-development-environment/agent-contract/build-data";

import { getPrismaClient } from "@/data/prisma-client";
import type { Prisma } from "@/generated/prisma/client";
import {
  agentOnlineWindowMs,
  AgentControlService,
  agentEventBus,
  BUILD_DATA_CHANGED_TOPIC,
  buildDataCollectionChangedTopic,
} from "@/services/agent-control";
import { worktreeDisplayPath } from "@/services/worktrees/worktrees.service";
import {
  effectiveBuildsDirectory,
  managedDerivedDataRoot,
} from "@/services/builds/build-directory";
import {
  executingResourcesByWorktree,
  type DerivedDataActiveResource,
} from "@/services/disk-space/executing-work";
import { buildDataWorktree } from "./worktree-ownership";

const COLLECTION_DEADLINE_MS = 60_000;
const SCAN_TIMEOUT_SECONDS = 45;
const OPERATION_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;
const HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
const CLEANUP_LEASE_MS = OPERATION_TIMEOUT_SECONDS * 1_000;
const LOCK_LOOKUP_BATCH_SIZE = 250;
const TERMINAL_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
  "INVALID",
]);

const collectionInclude = {
  agents: { include: { agent: true } },
  jobs: { orderBy: { createdAt: "asc" as const } },
} as const;

type LoadedCollection = Prisma.BuildDataCollectionGetPayload<{
  include: typeof collectionInclude;
}>;

type PersistedAgent = LoadedCollection["agents"][number]["agent"];

export type BuildDataAgentStatus =
  | "QUEUING"
  | "QUEUED"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED"
  | "TIMED_OUT"
  | "OFFLINE"
  | "UNSUPPORTED"
  | "INVALID";

export type BuildDataEntryView = {
  id: string;
  name: string;
  kind: BuildDataScanEntry["kind"];
  androidDirectoryKind: AndroidBuildDataDirectoryKind | null;
  directoryPath: string | null;
  canDelete: boolean;
  cacheOnly?: true;
  checkoutIdentity: string | null;
  deviceSupportPlatform: string | null;
  status: "READY" | "UNLINKED" | "PENDING" | "SHARED_CACHE";
  workspacePath: string | null;
  gitDirectory: string | null;
  worktreeId: string | null;
  worktreePath: string | null;
  sizeBytes: number | null;
  operation: "IDLE" | "SIZING" | "DELETING";
  error: string | null;
  agent: PersistedAgent;
  path: string;
  rootPath: string;
  modifiedAt: string | null;
  volumeId: string | null;
  locked: boolean;
  activeResources: DerivedDataActiveResource[];
};

export type BuildDataCollectionSnapshot = {
  id: string;
  status: "COLLECTING" | "COMPLETED";
  createdAt: string;
  deadlineAt: string;
  finishedAt: string | null;
  progress: {
    eligibleCount: number;
    finishedCount: number;
    successfulCount: number;
    agents: Array<{
      agent: PersistedAgent;
      status: BuildDataAgentStatus;
      jobId: string | null;
      error: string | null;
      warnings: string[];
    }>;
  };
  entries: BuildDataEntryView[];
};

function online(agent: PersistedAgent): boolean {
  return (
    agent.lastSeenAt !== null &&
    Date.now() - agent.lastSeenAt.getTime() <= agentOnlineWindowMs(agent) &&
    agent.disconnectedAt === null
  );
}

function capabilities(agent: PersistedAgent): string[] {
  try {
    const value: unknown = JSON.parse(agent.capabilitiesJson);
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function initialStatus(agent: PersistedAgent): BuildDataAgentStatus {
  if (!online(agent)) return "OFFLINE";
  if (!capabilities(agent).includes(BUILD_DATA_SCAN_JOB_KIND)) {
    return "UNSUPPORTED";
  }
  return "QUEUING";
}

function parseResult(value: string | null): unknown {
  return value === null ? null : JSON.parse(value);
}

function androidScanCheckouts(payloadJson: string) {
  try {
    return buildDataScanPayload(parseResult(payloadJson)).androidCheckouts;
  } catch {
    return undefined;
  }
}

async function buildDataLockKeys(
  prisma: Awaited<ReturnType<typeof getPrismaClient>>,
  entries: BuildDataEntryView[],
): Promise<Set<string>> {
  const keys = new Set<string>();
  // Each entry contributes two parameters to SQLite's filter.
  for (
    let offset = 0;
    offset < entries.length;
    offset += LOCK_LOOKUP_BATCH_SIZE
  ) {
    const batch = entries.slice(offset, offset + LOCK_LOOKUP_BATCH_SIZE);
    const locks = await prisma.derivedDataLock.findMany({
      where: {
        OR: batch.map(({ agent, path }) => ({ agentId: agent.id, path })),
      },
      select: { agentId: true, path: true },
    });
    for (const { agentId, path } of locks) keys.add(`${agentId}\0${path}`);
  }
  return keys;
}

async function registeredAndroidCheckouts(
  prisma: Awaited<ReturnType<typeof getPrismaClient>>,
  agentId: string,
  includeModulePaths: boolean,
): Promise<BuildDataAndroidCheckout[]> {
  const codebases = await prisma.codebase.findMany({
    where: { agentId },
    select: {
      folder: true,
      availability: true,
      worktrees: {
        where: { missingAt: null, availability: "AVAILABLE" },
        select: { folder: true, gitDirectory: true },
      },
      repository: {
        select: {
          projects: {
            where: { type: "ANDROID_APP" },
            select: {
              androidConfigurations: {
                select: { projectPath: true, module: true },
              },
            },
          },
        },
      },
    },
  });
  const checkouts = new Map<string, BuildDataAndroidCheckout>();
  for (const codebase of codebases) {
    const configurations = codebase.repository.projects.flatMap(
      ({ androidConfigurations }) => androidConfigurations,
    );
    const projectPaths = [
      ...new Set(configurations.map(({ projectPath }) => projectPath)),
    ];
    const modulePaths = includeModulePaths
      ? [
          ...new Set(
            configurations.map(({ projectPath, module }) =>
              posix.join(projectPath, module.slice(1).replaceAll(":", "/")),
            ),
          ),
        ]
      : [];
    const paths = {
      projectPaths,
      ...(modulePaths.length ? { modulePaths } : {}),
    };
    if (
      codebase.availability === "AVAILABLE" &&
      !checkouts.has(codebase.folder)
    ) {
      checkouts.set(codebase.folder, { folder: codebase.folder, ...paths });
    }
    for (const { folder, gitDirectory } of codebase.worktrees) {
      checkouts.set(folder, { folder, gitDirectory, ...paths });
    }
  }
  return [...checkouts.values()];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function operationTargetPaths(job: {
  kind: string;
  payloadJson: string;
}): string[] {
  const payload = parseResult(job.payloadJson);
  const targets =
    job.kind === BUILD_DATA_DELETE_JOB_KIND
      ? buildDataDeletePayload(payload).targets
      : buildDataTargetsPayload(payload).targets;
  return targets.map((target) => target.path);
}

function invalidOperationResultError(
  kind: typeof BUILD_DATA_SIZE_JOB_KIND | typeof BUILD_DATA_DELETE_JOB_KIND,
  error: unknown,
): string {
  const operation = kind === BUILD_DATA_DELETE_JOB_KIND ? "delete" : "size";
  return `Invalid Build Data ${operation} result: ${errorMessage(error)}`;
}

function applyOperationError(
  views: Map<string, BuildDataEntryView>,
  job: { agentId: string; kind: string; payloadJson: string },
  error: string,
): void {
  try {
    for (const path of operationTargetPaths(job)) {
      const view = views.get(entryId(job.agentId, path));
      if (view) view.error = error;
    }
  } catch {
    // Operation payloads are validated before the jobs are created.
  }
}

function entryId(agentId: string, path: string): string {
  return createHash("sha256")
    .update(agentId)
    .update("\0")
    .update(path)
    .digest("base64url");
}

export class BuildDataService {
  private initialized = false;
  private nextHistoryPruneAt = 0;
  private historyPrune: Promise<void> | null = null;

  constructor(private readonly agentControlService: AgentControlService) {
    this.agentControlService.registerCompletionHandler(
      BUILD_DATA_DELETE_JOB_KIND,
      (job) => this.projectDeletion(job),
    );
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.pruneHistory();
    this.initialized = true;
  }

  async refresh(
    requestId?: string | null,
    agentId: string | null = null,
  ): Promise<BuildDataCollectionSnapshot> {
    await this.initialize();
    const id = requestId?.trim() || randomUUID();
    await this.ensureCollection(id, agentId);
    return (await this.getCollection(id))!;
  }

  async getCollection(id: string): Promise<BuildDataCollectionSnapshot | null> {
    await this.initialize();
    let collection = await this.loadCollection(id);
    if (!collection) return null;
    if (
      !collection.finishedAt &&
      collection.deadlineAt.getTime() <= Date.now()
    ) {
      await this.expireCollection(collection);
      collection = (await this.loadCollection(id)) ?? collection;
    }
    const snapshot = await this.snapshot(collection);
    if (snapshot.status === "COMPLETED" && !collection.finishedAt) {
      const finishedAt = new Date();
      const prisma = await getPrismaClient();
      await prisma.buildDataCollection.updateMany({
        where: { id, finishedAt: null },
        data: { finishedAt },
      });
      snapshot.finishedAt = finishedAt.toISOString();
    }
    return snapshot;
  }

  async *subscribe(
    id: string,
  ): AsyncIterableIterator<BuildDataCollectionSnapshot> {
    await this.initialize();
    const events = agentEventBus.iterate(buildDataCollectionChangedTopic(id));
    try {
      const current = await this.getCollection(id);
      if (current) yield current;
      while (true) {
        const event = await events.next();
        if (event.done) return;
        const snapshot = await this.getCollection(id);
        if (snapshot) yield snapshot;
      }
    } finally {
      await events.return?.();
    }
  }

  async calculateSizes(
    collectionId: string,
    entryIds: string[],
    requestId: string,
  ): Promise<BuildDataCollectionSnapshot> {
    const snapshot = await this.requireCollection(collectionId);
    await this.createTargetJobs(
      snapshot,
      entryIds,
      requestId,
      BUILD_DATA_SIZE_JOB_KIND,
    );
    return (await this.getCollection(collectionId))!;
  }

  async deleteEntries(
    collectionId: string,
    entryIds: string[],
    requestId: string,
    overrideProtection = false,
  ): Promise<BuildDataCollectionSnapshot> {
    const snapshot = await this.requireCollection(collectionId);
    await this.createTargetJobs(
      snapshot,
      entryIds,
      requestId,
      BUILD_DATA_DELETE_JOB_KIND,
      overrideProtection,
    );
    return (await this.getCollection(collectionId))!;
  }

  async history(
    first = 100,
    after?: string | null,
    agentId: string | null = null,
    includeAndroidDirectories = true,
  ) {
    await this.initialize();
    await this.pruneHistory();
    const take = Math.max(1, Math.min(first, 200));
    const prisma = await getPrismaClient();
    const scope = {
      ...(agentId === null ? {} : { agentId }),
      ...(includeAndroidDirectories
        ? {}
        : { entryKind: { not: "ANDROID_DIRECTORY" } }),
    };
    const cursor = after
      ? await prisma.buildDataDeletionHistory.findUnique({
          where: { id: after, ...scope },
          select: { id: true, deletedAt: true },
        })
      : null;
    const items = await prisma.buildDataDeletionHistory.findMany({
      where: {
        ...scope,
        deletedAt: { gte: new Date(Date.now() - HISTORY_RETENTION_MS) },
        ...(cursor
          ? {
              OR: [
                { deletedAt: { lt: cursor.deletedAt } },
                { deletedAt: cursor.deletedAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
      take: take + 1,
    });
    const hasMore = items.length > take;
    const page = items.slice(0, take);
    return {
      items: page,
      nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async clearHistory(agentId: string | null = null): Promise<number> {
    await this.initialize();
    const prisma = await getPrismaClient();
    return (
      await prisma.buildDataDeletionHistory.deleteMany(
        agentId === null ? undefined : { where: { agentId } },
      )
    ).count;
  }

  private async ensureCollection(
    id: string,
    agentId: string | null,
  ): Promise<void> {
    const prisma = await getPrismaClient();
    const select = { agentId: true } as const;
    let collection = await prisma.buildDataCollection.findUnique({
      where: { id },
      select,
    });
    if (!collection) {
      const agents =
        (await this.agentControlService.listAgents()) as PersistedAgent[];
      const members =
        agentId === null
          ? agents
          : agents.filter((agent) => agent.id === agentId);
      if (agentId !== null && members.length === 0)
        throw new Error("Agent not found");
      try {
        collection = await prisma.buildDataCollection.create({
          data: {
            id,
            agentId,
            deadlineAt: new Date(Date.now() + COLLECTION_DEADLINE_MS),
            agents: {
              create: members.map((agent) => ({
                agentId: agent.id,
                initialStatus: initialStatus(agent),
              })),
            },
          },
          select,
        });
        this.publish(id);
      } catch (error) {
        collection = await prisma.buildDataCollection.findUnique({
          where: { id },
          select,
        });
        if (!collection) throw error;
      }
    }
    if (collection.agentId !== agentId) {
      throw new Error(
        "Build Data request ID already belongs to a different agent scope",
      );
    }
    await this.ensureScanJobs(id);
  }

  private async ensureScanJobs(collectionId: string): Promise<void> {
    const prisma = await getPrismaClient();
    const collection = await prisma.buildDataCollection.findUnique({
      where: { id: collectionId },
      select: { deadlineAt: true, finishedAt: true },
    });
    if (
      !collection ||
      collection.finishedAt ||
      collection.deadlineAt <= new Date()
    ) {
      return;
    }
    const members = await prisma.buildDataCollectionAgent.findMany({
      where: { collectionId, initialStatus: "QUEUING" },
      include: { agent: true },
    });
    const jobs = await prisma.agentJob.findMany({
      where: {
        buildDataCollectionId: collectionId,
        kind: BUILD_DATA_SCAN_JOB_KIND,
      },
      select: { agentId: true },
    });
    const agentsWithJobs = new Set(jobs.map((job) => job.agentId));
    for (const member of members) {
      if (agentsWithJobs.has(member.agentId)) continue;
      try {
        const worktrees = await prisma.worktree.findMany({
          where: {
            missingAt: null,
            codebase: { agentId: member.agentId },
          },
          select: { id: true, folder: true },
        });
        const supported = capabilities(member.agent);
        const androidCheckouts = supported.includes(
          ANDROID_BUILD_DATA_CAPABILITY,
        )
          ? await registeredAndroidCheckouts(
              prisma,
              member.agentId,
              supported.includes(ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY),
            )
          : undefined;
        await this.agentControlService.createJob({
          agentId: member.agentId,
          kind: BUILD_DATA_SCAN_JOB_KIND,
          payload: {
            mode: member.agent.derivedDataLocationMode,
            path: member.agent.derivedDataPath,
            ...(supported.includes(OPERATION_RESOURCES_CAPABILITY)
              ? {
                  managedRoot: effectiveBuildsDirectory(member.agent)
                    ? managedDerivedDataRoot(
                        effectiveBuildsDirectory(member.agent)!,
                      )
                    : null,
                }
              : {}),
            worktrees,
            ...(androidCheckouts === undefined ? {} : { androidCheckouts }),
          },
          idempotencyKey: `build-data:scan:${collectionId}`,
          timeoutSeconds: SCAN_TIMEOUT_SECONDS,
          buildDataCollectionId: collectionId,
          visibility: "SYSTEM",
        });
      } catch (error) {
        await prisma.buildDataCollectionAgent.update({
          where: {
            collectionId_agentId: { collectionId, agentId: member.agentId },
          },
          data: {
            initialStatus: "FAILED",
            error: error instanceof Error ? error.message : String(error),
          },
        });
        this.publish(collectionId);
      }
    }
  }

  private async createTargetJobs(
    snapshot: BuildDataCollectionSnapshot,
    requestedIds: string[],
    requestId: string,
    kind: typeof BUILD_DATA_SIZE_JOB_KIND | typeof BUILD_DATA_DELETE_JOB_KIND,
    overrideProtection = false,
  ): Promise<void> {
    const uniqueIds = [...new Set(requestedIds)];
    if (!uniqueIds.length)
      throw new Error("Select at least one Build Data entry");
    const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
    const selected = uniqueIds.map((id) => {
      const entry = entries.get(id);
      if (!entry)
        throw new Error("A selected Build Data entry is no longer available");
      return entry;
    });
    if (
      kind === BUILD_DATA_DELETE_JOB_KIND &&
      selected.some(({ canDelete }) => !canDelete)
    ) {
      throw new Error("Read-only Build Data entries cannot be deleted");
    }
    if (kind === BUILD_DATA_DELETE_JOB_KIND && !overrideProtection) {
      const protectedEntries = selected.filter(
        (entry) => entry.locked || entry.activeResources.length > 0,
      );
      if (protectedEntries.length) {
        throw new Error(
          `Explicit override confirmation is required to delete protected Build Data: ${protectedEntries
            .map((entry) => entry.name)
            .join(", ")}`,
        );
      }
    }
    const groups = new Map<string, BuildDataEntryView[]>();
    for (const entry of selected) {
      const group = groups.get(entry.agent.id) ?? [];
      group.push(entry);
      groups.set(entry.agent.id, group);
    }
    const prisma = await getPrismaClient();
    const readyGroups: Array<{
      agentId: string;
      entries: BuildDataEntryView[];
    }> = [];
    for (const [agentId, group] of groups) {
      const selectedAgent = group[0]!.agent;
      const currentAgent = await prisma.agent.findUnique({
        where: { id: agentId },
      });
      if (!currentAgent || !online(currentAgent)) {
        throw new Error(
          `${selectedAgent.name} is offline; reconnect it before running this operation`,
        );
      }
      const supported = capabilities(currentAgent);
      if (!supported.includes(kind)) {
        throw new Error(
          `${selectedAgent.name} must be updated before this operation can run`,
        );
      }
      if (
        group.some(({ kind }) => kind === "ANDROID_DIRECTORY") &&
        !supported.includes(ANDROID_BUILD_DATA_CAPABILITY)
      ) {
        throw new Error(
          `Update ${selectedAgent.name} to manage Android directories`,
        );
      }
      if (
        group.some(isCacheOnlyGradleTarget) &&
        !supported.includes(GRADLE_CACHE_ONLY_CAPABILITY)
      ) {
        throw new Error(
          `Update ${selectedAgent.name} to size or delete unlinked Gradle caches`,
        );
      }
      if (
        group.some(
          (entry) =>
            entry.kind === "GRADLE_PROJECT" && !isCacheOnlyGradleTarget(entry),
        ) &&
        !supported.includes(GRADLE_WORKTREE_CLEANUP_CAPABILITY)
      ) {
        throw new Error(
          `Update ${selectedAgent.name} to size or delete linked Gradle build data`,
        );
      }
      readyGroups.push({ agentId, entries: group });
    }
    for (const { agentId, entries: group } of readyGroups) {
      const leasedWorktrees =
        kind === BUILD_DATA_DELETE_JOB_KIND
          ? [
              ...new Map(
                group
                  .filter(
                    (
                      entry,
                    ): entry is BuildDataEntryView & { worktreeId: string } =>
                      Boolean(entry.worktreeId),
                  )
                  .map((entry) => [entry.worktreeId, entry]),
              ).values(),
            ]
          : [];
      const acquiredWorktreeIds: string[] = [];
      try {
        for (const entry of leasedWorktrees) {
          await prisma.derivedDataCleanupLease.create({
            data: {
              worktreeId: entry.worktreeId,
              agentId,
              path: entry.path,
              source: "USER",
              expiresAt: new Date(Date.now() + CLEANUP_LEASE_MS),
            },
          });
          acquiredWorktreeIds.push(entry.worktreeId);
        }
        if (
          !overrideProtection &&
          group.some(({ kind }) => kind === "ANDROID_DIRECTORY") &&
          acquiredWorktreeIds.length
        ) {
          const active =
            await executingResourcesByWorktree(acquiredWorktreeIds);
          if (
            acquiredWorktreeIds.some((id) => (active.get(id)?.length ?? 0) > 0)
          ) {
            throw new Error(
              "Work started on a selected worktree. Refresh Build Data before deleting it.",
            );
          }
        }
        const job = await this.agentControlService.createJob({
          agentId,
          kind,
          payload: {
            targets: group.map((entry) => ({
              path: entry.path,
              rootPath: entry.rootPath,
              ...(isCacheOnlyGradleTarget(entry) ? { cacheOnly: true } : {}),
              ...(entry.kind === "GRADLE_PROJECT" &&
              !isCacheOnlyGradleTarget(entry) &&
              entry.gitDirectory
                ? { gitDirectory: entry.gitDirectory }
                : {}),
              ...(kind === BUILD_DATA_DELETE_JOB_KIND &&
              entry.kind === "GRADLE_PROJECT"
                ? { kind: entry.kind, worktreeId: entry.worktreeId }
                : {}),
              ...(entry.androidDirectoryKind
                ? {
                    androidDirectoryKind: entry.androidDirectoryKind,
                    ...(entry.workspacePath
                      ? { workspacePath: entry.workspacePath }
                      : {}),
                    ...(kind === BUILD_DATA_DELETE_JOB_KIND
                      ? {
                          kind: entry.kind,
                          worktreeId: entry.worktreeId,
                          worktreePath: entry.worktreePath,
                          name: entry.directoryPath,
                          gitDirectory: entry.gitDirectory,
                          checkoutIdentity: entry.checkoutIdentity,
                        }
                      : {}),
                  }
                : {}),
            })),
          },
          idempotencyKey: `${kind}:${snapshot.id}:${requestId}:${agentId}`,
          timeoutSeconds: OPERATION_TIMEOUT_SECONDS,
          buildDataCollectionId: snapshot.id,
          visibility: "SYSTEM",
        });
        if (leasedWorktrees.length) {
          await prisma.derivedDataCleanupLease.updateMany({
            where: {
              worktreeId: {
                in: leasedWorktrees.map((entry) => entry.worktreeId),
              },
              jobId: null,
            },
            data: { jobId: job.id },
          });
        }
      } catch (error) {
        if (acquiredWorktreeIds.length) {
          await prisma.derivedDataCleanupLease.deleteMany({
            where: {
              worktreeId: { in: acquiredWorktreeIds },
              source: "USER",
              jobId: null,
            },
          });
        }
        throw error;
      }
    }
  }

  private async requireCollection(
    id: string,
  ): Promise<BuildDataCollectionSnapshot> {
    const collection = await this.getCollection(id);
    if (!collection) throw new Error("Build Data collection not found");
    if (collection.status !== "COMPLETED") {
      throw new Error("Wait for the Build Data scan to finish");
    }
    return collection;
  }

  private async loadCollection(id: string): Promise<LoadedCollection | null> {
    const prisma = await getPrismaClient();
    return prisma.buildDataCollection.findUnique({
      where: { id },
      include: collectionInclude,
    });
  }

  private progress(collection: LoadedCollection) {
    const scanJobs = new Map(
      collection.jobs
        .filter((job) => job.kind === BUILD_DATA_SCAN_JOB_KIND)
        .map((job) => [job.agentId, job]),
    );
    const agents = collection.agents.map((member) => {
      const job = scanJobs.get(member.agentId);
      let status = member.initialStatus as BuildDataAgentStatus;
      let error = member.error;
      let warnings: string[] = [];
      if (member.initialStatus === "QUEUING" && job) {
        status = job.status as BuildDataAgentStatus;
        error = job.error;
        if (job.status === "SUCCEEDED") {
          try {
            warnings = parseBuildDataScanResult(
              parseResult(job.resultJson),
            ).warnings;
          } catch (parseError) {
            status = "INVALID";
            error =
              parseError instanceof Error
                ? parseError.message
                : String(parseError);
          }
        }
      }
      return {
        agent: member.agent,
        status,
        jobId: job?.id ?? null,
        error,
        warnings,
      };
    });
    const eligible = agents.filter(
      ({ status }) => status !== "OFFLINE" && status !== "UNSUPPORTED",
    );
    const finished = eligible.filter(({ status }) =>
      TERMINAL_STATUSES.has(status),
    );
    return {
      agents,
      eligibleCount: eligible.length,
      finishedCount: finished.length,
      successfulCount: eligible.filter(({ status }) => status === "SUCCEEDED")
        .length,
    };
  }

  private async snapshot(
    collection: LoadedCollection,
  ): Promise<BuildDataCollectionSnapshot> {
    const progress = this.progress(collection);
    const entries = await this.entries(collection, false);
    return {
      id: collection.id,
      status:
        progress.finishedCount === progress.eligibleCount
          ? "COMPLETED"
          : "COLLECTING",
      createdAt: collection.createdAt.toISOString(),
      deadlineAt: collection.deadlineAt.toISOString(),
      finishedAt: collection.finishedAt?.toISOString() ?? null,
      progress,
      entries,
    };
  }

  private async entries(
    collection: LoadedCollection,
    includeDeleted: boolean,
  ): Promise<BuildDataEntryView[]> {
    const prisma = await getPrismaClient();
    const agentById = new Map(
      collection.agents.map((member) => [member.agentId, member.agent]),
    );
    const worktrees = await prisma.worktree.findMany({
      where: {
        missingAt: null,
        codebase: { agentId: { in: [...agentById.keys()] } },
      },
      include: { codebase: { select: { agentId: true } } },
    });
    const worktreesByAgent = new Map<string, typeof worktrees>();
    for (const worktree of worktrees) {
      const group = worktreesByAgent.get(worktree.codebase.agentId) ?? [];
      group.push(worktree);
      worktreesByAgent.set(worktree.codebase.agentId, group);
    }

    const views = new Map<string, BuildDataEntryView>();
    for (const job of collection.jobs) {
      if (job.kind !== BUILD_DATA_SCAN_JOB_KIND || job.status !== "SUCCEEDED")
        continue;
      const agent = agentById.get(job.agentId);
      if (!agent) continue;
      let report;
      try {
        report = parseBuildDataScanResult(parseResult(job.resultJson));
      } catch {
        continue;
      }
      const androidCheckouts = androidScanCheckouts(job.payloadJson);
      const checkoutGitDirectories = new Map(
        androidCheckouts?.map(({ folder, gitDirectory }) => [
          posix.normalize(folder).replace(/\/+$/, ""),
          gitDirectory,
        ]),
      );
      for (const entry of report.entries) {
        const android = entry.kind === "ANDROID_DIRECTORY";
        if (android && !androidCheckouts) continue;
        const worktree = buildDataWorktree(
          entry,
          worktreesByAgent.get(job.agentId) ?? [],
        );
        const localAndroid = android && entry.workspacePath !== null;
        const directoryPath = android
          ? entry.workspacePath
            ? posix.relative(entry.workspacePath, entry.path)
            : entry.path
          : null;
        if (
          localAndroid &&
          (!directoryPath ||
            directoryPath === ".." ||
            directoryPath.startsWith("../"))
        )
          continue;
        const id = entryId(job.agentId, entry.path);
        views.set(id, {
          id,
          name: entry.name,
          kind: entry.kind,
          androidDirectoryKind: entry.androidDirectoryKind ?? null,
          directoryPath,
          canDelete:
            !android ||
            Boolean(
              entry.canDelete &&
              entry.checkoutIdentity &&
              entry.androidDirectoryKind &&
              isDeletableAndroidBuildDataDirectoryKind(
                entry.androidDirectoryKind,
              ) &&
              entry.workspacePath &&
              worktree?.availability === "AVAILABLE" &&
              worktree.gitDirectory ===
                checkoutGitDirectories.get(entry.workspacePath),
            ),
          ...(entry.kind === "GRADLE_PROJECT" && androidCheckouts
            ? { cacheOnly: true }
            : {}),
          checkoutIdentity: entry.checkoutIdentity ?? null,
          deviceSupportPlatform:
            entry.kind === "DEVICE_SUPPORT"
              ? (entry.deviceSupportPlatform ?? "iOS")
              : null,
          status:
            entry.kind === "DEVICE_SUPPORT" || localAndroid
              ? "READY"
              : entry.kind === "PENDING"
                ? "PENDING"
                : entry.kind === "SHARED_CACHE" || android
                  ? "SHARED_CACHE"
                  : worktree
                    ? "READY"
                    : "UNLINKED",
          workspacePath: entry.workspacePath,
          gitDirectory: worktree?.gitDirectory ?? null,
          worktreeId: worktree?.id ?? null,
          worktreePath: worktree
            ? worktreeDisplayPath(worktree.folder, agent.baseRepoDirectory)
            : null,
          sizeBytes: null,
          operation: "IDLE",
          error: null,
          agent,
          path: entry.path,
          rootPath: entry.rootPath,
          modifiedAt: entry.modifiedAt,
          volumeId: entry.volumeId,
          locked: false,
          activeResources: [],
        });
      }
    }

    const deleteJobsToProject: LoadedCollection["jobs"] = [];
    for (const job of collection.jobs) {
      if (job.kind === BUILD_DATA_SIZE_JOB_KIND && job.status === "SUCCEEDED") {
        try {
          const { sizes } = parseBuildDataSizeResult(
            parseResult(job.resultJson),
          );
          const cacheOnlyPaths = new Set(
            buildDataTargetsPayload(parseResult(job.payloadJson))
              .targets.filter(isCacheOnlyGradleTarget)
              .map(({ path }) => path),
          );
          for (const size of sizes) {
            const view = views.get(entryId(job.agentId, size.path));
            if (!view) continue;
            if (
              view.kind === "GRADLE_PROJECT" &&
              isCacheOnlyGradleTarget(view) !== cacheOnlyPaths.has(size.path)
            )
              continue;
            view.sizeBytes = size.sizeBytes;
            view.error = size.error;
          }
        } catch (error) {
          applyOperationError(
            views,
            job,
            invalidOperationResultError(BUILD_DATA_SIZE_JOB_KIND, error),
          );
        }
      }
      if (
        job.kind === BUILD_DATA_DELETE_JOB_KIND &&
        job.status === "SUCCEEDED"
      ) {
        let result;
        try {
          result = parseBuildDataDeleteResult(parseResult(job.resultJson));
        } catch (error) {
          applyOperationError(
            views,
            job,
            invalidOperationResultError(BUILD_DATA_DELETE_JOB_KIND, error),
          );
          continue;
        }

        if (!includeDeleted && result.deleted.some((item) => item.deleted)) {
          deleteJobsToProject.push(job);
        }
        for (const deletion of result.deleted) {
          const id = entryId(job.agentId, deletion.path);
          const view = views.get(id);
          if (!view) continue;
          if (deletion.deleted && !includeDeleted) views.delete(id);
          else view.error = deletion.error;
        }
      }
      if (job.status === "QUEUED" || job.status === "RUNNING") {
        if (
          job.kind !== BUILD_DATA_SIZE_JOB_KIND &&
          job.kind !== BUILD_DATA_DELETE_JOB_KIND
        ) {
          continue;
        }
        try {
          for (const path of operationTargetPaths(job)) {
            const view = views.get(entryId(job.agentId, path));
            if (view) {
              view.operation =
                job.kind === BUILD_DATA_DELETE_JOB_KIND ? "DELETING" : "SIZING";
            }
          }
        } catch {
          // Job payloads were validated at creation time.
        }
      }
      if (
        job.status !== "SUCCEEDED" &&
        TERMINAL_STATUSES.has(job.status) &&
        (job.kind === BUILD_DATA_SIZE_JOB_KIND ||
          job.kind === BUILD_DATA_DELETE_JOB_KIND)
      ) {
        try {
          for (const path of operationTargetPaths(job)) {
            const view = views.get(entryId(job.agentId, path));
            if (view) view.error = job.error || "Build Data operation failed";
          }
        } catch {
          // Job payloads were validated at creation time.
        }
      }
    }
    // Completion persists the job result before projecting history. Commit
    // the history before a reader can observe the deletion in the collection.
    if (deleteJobsToProject.length) {
      const projections = await prisma.buildDataDeleteProjection.findMany({
        where: { jobId: { in: deleteJobsToProject.map((job) => job.id) } },
        select: { jobId: true },
      });
      const projectedJobIds = new Set(projections.map(({ jobId }) => jobId));
      for (const job of deleteJobsToProject) {
        if (!projectedJobIds.has(job.id)) await this.projectDeletion(job);
      }
    }
    const visible = [...views.values()];
    const worktreeIds = visible
      .map((entry) => entry.worktreeId)
      .filter((id): id is string => Boolean(id));
    const [lockedKeys, activeResources] = await Promise.all([
      buildDataLockKeys(prisma, visible),
      executingResourcesByWorktree(worktreeIds),
    ]);
    for (const entry of visible) {
      entry.locked = lockedKeys.has(`${entry.agent.id}\0${entry.path}`);
      entry.activeResources = entry.worktreeId
        ? (activeResources.get(entry.worktreeId) ?? [])
        : [];
    }
    return visible.sort(
      (first, second) =>
        first.agent.name.localeCompare(second.agent.name) ||
        (first.modifiedAt === null
          ? 1
          : second.modifiedAt === null
            ? -1
            : new Date(first.modifiedAt).getTime() -
              new Date(second.modifiedAt).getTime()) ||
        first.name.localeCompare(second.name),
    );
  }

  async setEntryLocked(
    collectionId: string,
    entryIdValue: string,
    locked: boolean,
  ): Promise<BuildDataCollectionSnapshot> {
    const snapshot = await this.requireCollection(collectionId);
    const entry = snapshot.entries.find(
      (candidate) => candidate.id === entryIdValue,
    );
    if (!entry) throw new Error("Build Data entry not found");
    if (!entry.canDelete)
      throw new Error("Read-only Build Data entries cannot be locked");
    const prisma = await getPrismaClient();
    if (locked) {
      await prisma.derivedDataLock.upsert({
        where: { agentId_path: { agentId: entry.agent.id, path: entry.path } },
        create: { id: randomUUID(), agentId: entry.agent.id, path: entry.path },
        update: {},
      });
    } else {
      await prisma.derivedDataLock.deleteMany({
        where: { agentId: entry.agent.id, path: entry.path },
      });
    }
    this.publish(collectionId);
    return (await this.getCollection(collectionId))!;
  }

  private async expireCollection(collection: LoadedCollection): Promise<void> {
    const prisma = await getPrismaClient();
    const agentsWithJobs = new Set(
      collection.jobs
        .filter((job) => job.kind === BUILD_DATA_SCAN_JOB_KIND)
        .map((job) => job.agentId),
    );
    await prisma.buildDataCollectionAgent.updateMany({
      where: {
        collectionId: collection.id,
        initialStatus: "QUEUING",
        agentId: { notIn: [...agentsWithJobs] },
      },
      data: { initialStatus: "TIMED_OUT" },
    });
    await this.agentControlService.timeoutBuildDataCollectionJobs(
      collection.id,
    );
    this.publish(collection.id);
  }

  private async projectDeletion(job: {
    id: string;
    agentId: string;
    buildDataCollectionId: string | null;
    status: string;
    resultJson: string | null;
    payloadJson: string;
    error: string | null;
  }): Promise<void> {
    if (job.status !== "SUCCEEDED" || !job.resultJson) {
      return;
    }
    await this.pruneHistory();
    const prisma = await getPrismaClient();
    if (
      await prisma.buildDataDeleteProjection.findUnique({
        where: { jobId: job.id },
      })
    ) {
      return;
    }
    let deleted: ReturnType<typeof parseBuildDataDeleteResult>["deleted"];
    try {
      deleted = parseBuildDataDeleteResult(
        parseResult(job.resultJson),
      ).deleted.filter((item) => item.deleted);
    } catch (error) {
      const projectionError = invalidOperationResultError(
        BUILD_DATA_DELETE_JOB_KIND,
        error,
      );
      try {
        await prisma.buildDataDeleteProjection.create({
          data: { jobId: job.id, error: projectionError },
        });
      } catch (createError) {
        const projected = await prisma.buildDataDeleteProjection.findUnique({
          where: { jobId: job.id },
        });
        if (!projected) throw createError;
      }
      return;
    }
    if (!deleted.length) {
      await prisma.buildDataDeleteProjection.create({
        data: { jobId: job.id },
      });
      return;
    }
    const payload = buildDataDeletePayload(parseResult(job.payloadJson));
    const collection = job.buildDataCollectionId
      ? await this.loadCollection(job.buildDataCollectionId)
      : null;
    const views = collection ? await this.entries(collection, true) : [];
    const byPath = new Map(
      views
        .filter((entry) => entry.agent.id === job.agentId)
        .map((entry) => [entry.path, entry]),
    );
    const targetsByPath = new Map(
      payload.targets.map((target) => [target.path, target]),
    );
    const agent = await prisma.agent.findUnique({ where: { id: job.agentId } });
    if (!agent) return;
    try {
      await prisma.$transaction(async (transaction) => {
        const existing = await transaction.buildDataDeleteProjection.findUnique(
          {
            where: { jobId: job.id },
          },
        );
        if (existing) return;
        await transaction.buildDataDeleteProjection.create({
          data: { jobId: job.id },
        });
        for (const deletion of deleted) {
          const entry = byPath.get(deletion.path);
          const target = targetsByPath.get(deletion.path);
          const requestedWorktreeId =
            target?.worktreeId ?? entry?.worktreeId ?? null;
          const worktreeId = requestedWorktreeId
            ? ((
                await transaction.worktree.findUnique({
                  where: { id: requestedWorktreeId },
                  select: { id: true },
                })
              )?.id ?? null)
            : null;
          await transaction.buildDataDeletionHistory.create({
            data: {
              id: randomUUID(),
              agentId: job.agentId,
              agentName: agent.name,
              folderName: target?.name ?? entry?.name ?? deletion.path,
              worktreeId,
              worktreePath: target?.worktreePath ?? entry?.worktreePath ?? null,
              source: payload.source,
              entryKind: target?.kind ?? entry?.kind ?? "PROJECT",
              jobId: job.id,
              targetKey: entry?.id ?? entryId(job.agentId, deletion.path),
            },
          });
        }
      });
    } catch (error) {
      const projected = await prisma.buildDataDeleteProjection.findUnique({
        where: { jobId: job.id },
      });
      if (!projected) throw error;
    }
  }

  private async pruneHistory(): Promise<void> {
    if (this.historyPrune) return this.historyPrune;
    if (Date.now() < this.nextHistoryPruneAt) return;
    this.historyPrune = (async () => {
      const prisma = await getPrismaClient();
      await prisma.buildDataDeletionHistory.deleteMany({
        where: {
          deletedAt: { lt: new Date(Date.now() - HISTORY_RETENTION_MS) },
        },
      });
      this.nextHistoryPruneAt = Date.now() + 60_000;
    })();
    try {
      await this.historyPrune;
    } finally {
      this.historyPrune = null;
    }
  }

  private publish(id: string): void {
    const change = { id, changeId: randomUUID() };
    agentEventBus.publish(BUILD_DATA_CHANGED_TOPIC, {
      buildDataCollectionChanged: change,
    });
    agentEventBus.publish(buildDataCollectionChangedTopic(id), {
      buildDataCollectionChanged: change,
    });
  }
}
