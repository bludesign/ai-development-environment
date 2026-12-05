import "server-only";

import { createHash, randomUUID } from "node:crypto";

import {
  ANDROID_BUILD_DATA_CAPABILITY,
  BUILD_DATA_DELETE_JOB_KIND,
  GRADLE_WORKTREE_CLEANUP_CAPABILITY,
  buildDataDeletePayload,
  parseBuildDataDeleteResult,
} from "@ai-development-environment/agent-contract/build-data";
import {
  DEFAULT_DISK_SPACE_PRESSURE_THRESHOLD_GIB,
  DEFAULT_DISK_SPACE_THRESHOLD_GIB,
  DISK_SPACE_POLL_INTERVAL_SECONDS,
  DISK_SPACE_STALE_AFTER_SECONDS,
  isMonitoredDiskSpaceVolume,
  monitoredDiskSpaceVolumes,
  parseAgentDiskSpaceReport,
  type AgentDiskSpaceEntryReport,
  type AgentDiskSpaceVolumeReport,
} from "@ai-development-environment/agent-contract/disk-space";

import { getPrismaClient } from "@/data/prisma-client";
import type { Agent, AgentDiskSpaceState } from "@/generated/prisma/client";
import {
  AgentControlService,
  agentOnlineWindowMs,
  agentEventBus,
  DISK_SPACE_CHANGED_TOPIC,
  POLLING_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
} from "@/services/agent-control";
import { worktreeDisplayPath } from "@/services/worktrees/worktrees.service";
import { buildDataWorktree } from "@/services/build-data/worktree-ownership";
import {
  effectiveBuildsDirectory,
  managedDerivedDataRoot,
  managedGradleRoot,
} from "@/services/builds/build-directory";

import { executingResourcesByWorktree } from "./executing-work";
import { diskSpaceSessionData, type DiskSpaceSessionData } from "./snapshot";

const GIB = 1024 ** 3;
const CLEANUP_LEASE_MS = 10 * 60_000;
const CLEANUP_JOB_TIMEOUT_SECONDS = 10 * 60;

type StoredEntry = AgentDiskSpaceEntryReport & {
  worktreeId: string | null;
  worktreePath: string | null;
};

export type DiskSpaceAgentStatus =
  | "DISABLED"
  | "STALE"
  | "IDLE"
  | "CLEANUP_REQUIRED"
  | "DELETING"
  | "PRESSURE"
  | "CRITICAL"
  | "ERROR";

export type DiskSpaceSettingsView = {
  normalThresholdGiB: number;
  pressureThresholdGiB: number;
  pollIntervalSeconds: number;
  staleAfterSeconds: number;
};

export type DiskSpaceVolumeView = AgentDiskSpaceVolumeReport & {
  status: DiskSpaceAgentStatus;
  effectiveThresholdBytes: number;
  monitored: boolean;
};

export const NO_MONITORED_VOLUME_WARNING =
  "No build data volume was reported, so free space is not being monitored for this agent";

export type AgentDiskSpaceView = {
  agent: Agent;
  enabled: boolean;
  status: DiskSpaceAgentStatus;
  pressureMode: "NORMAL" | "MANUAL" | "AUTOMATIC";
  manualPressureMode: boolean;
  automaticPressureMode: boolean;
  lastReportedAt: string | null;
  lastError: string | null;
  warnings: string[];
  volumes: DiskSpaceVolumeView[];
};

export type DiskSpaceChangeReason =
  | "SETTINGS_UPDATED"
  | "REPORT_RECEIVED"
  | "MONITORING_CHANGED"
  | "MANUAL_PRESSURE_CHANGED"
  | "AUTOMATIC_PRESSURE_CHANGED"
  | "CLEANUP_SKIPPED"
  | "CLEANUP_STARTED"
  | "CLEANUP_START_FAILED"
  | "CLEANUP_COMPLETED";

export type DiskSpaceCleanupChange = {
  jobId: string;
  status: string;
  source: "AUTOMATIC";
  error: string | null;
  targets: ReturnType<typeof buildDataDeletePayload>["targets"];
  deleted: unknown[];
};

export type DiskSpaceChangedPayload = {
  diskSpaceChanged: string;
  diskSpaceChange: {
    id: string;
    reason: DiskSpaceChangeReason;
    cleanup: DiskSpaceCleanupChange | null;
  };
};

function parseArray<T>(value: string | null | undefined): T[] {
  try {
    const parsed: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function finiteThreshold(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) {
    throw new Error(`${label} must be a positive finite GiB value`);
  }
  return value;
}

function entryKey(agentId: string, path: string): string {
  return createHash("sha256")
    .update(agentId)
    .update("\0")
    .update(path)
    .digest("base64url");
}

type DiskStatusState = Pick<
  AgentDiskSpaceState,
  | "enabled"
  | "manualPressureMode"
  | "automaticPressureMode"
  | "lastReportedAt"
  | "lastError"
  | "lastCleanupError"
  | "volumesJson"
  | "warningsJson"
>;

function projectDiskStatus(
  agentId: string,
  state: DiskStatusState | null,
  settings: DiskSpaceSettingsView,
  deleting: Set<string>,
): Omit<AgentDiskSpaceView, "agent"> {
  const enabled = state?.enabled ?? true;
  const manualPressureMode = state?.manualPressureMode ?? false;
  const automaticPressureMode = state?.automaticPressureMode ?? false;
  const pressureMode = manualPressureMode
    ? ("MANUAL" as const)
    : automaticPressureMode
      ? ("AUTOMATIC" as const)
      : ("NORMAL" as const);
  const lastReportedAt = state?.lastReportedAt ?? null;
  const stale =
    !lastReportedAt ||
    Date.now() - lastReportedAt.getTime() > settings.staleAfterSeconds * 1_000;
  const effectiveThresholdBytes =
    (manualPressureMode || automaticPressureMode
      ? settings.pressureThresholdGiB
      : settings.normalThresholdGiB) * GIB;
  const volumes = parseArray<AgentDiskSpaceVolumeReport>(state?.volumesJson);
  const monitored = monitoredDiskSpaceVolumes(volumes);
  const critical = monitored.some(
    (volume) => volume.freeBytes <= settings.pressureThresholdGiB * GIB,
  );
  const cleanupRequired = monitored.some(
    (volume) => volume.freeBytes < effectiveThresholdBytes,
  );
  let status: DiskSpaceAgentStatus = "IDLE";
  if (!enabled) status = "DISABLED";
  else if (stale) status = "STALE";
  else if (
    state?.lastError ||
    (volumes.length === 0 && parseArray<string>(state?.warningsJson).length > 0)
  )
    status = "ERROR";
  else if (critical) status = "CRITICAL";
  else if (state?.lastCleanupError) status = "ERROR";
  else if (deleting.has(agentId)) status = "DELETING";
  else if (manualPressureMode || automaticPressureMode) status = "PRESSURE";
  else if (cleanupRequired) status = "CLEANUP_REQUIRED";
  const volumeViews: DiskSpaceVolumeView[] = volumes.map((volume) => {
    const monitoredVolume = isMonitoredDiskSpaceVolume(volume);
    return {
      ...volume,
      effectiveThresholdBytes,
      monitored: monitoredVolume,
      status: !enabled
        ? "DISABLED"
        : stale
          ? "STALE"
          : // Unmonitored volumes are shown for context only; their free
            // space never escalates status.
            !monitoredVolume
            ? "IDLE"
            : volume.freeBytes <= settings.pressureThresholdGiB * GIB
              ? "CRITICAL"
              : deleting.has(agentId) &&
                  volume.freeBytes < effectiveThresholdBytes
                ? "DELETING"
                : manualPressureMode || automaticPressureMode
                  ? "PRESSURE"
                  : volume.freeBytes < effectiveThresholdBytes
                    ? "CLEANUP_REQUIRED"
                    : "IDLE",
    };
  });
  const warnings = parseArray<string>(state?.warningsJson);
  if (enabled && !stale && volumes.length > 0 && monitored.length === 0) {
    warnings.push(NO_MONITORED_VOLUME_WARNING);
  }
  return {
    enabled,
    status,
    pressureMode,
    manualPressureMode,
    automaticPressureMode,
    lastReportedAt: lastReportedAt?.toISOString() ?? null,
    lastError: state?.lastError ?? state?.lastCleanupError ?? null,
    warnings,
    volumes: volumeViews,
  };
}

export class DiskSpaceService {
  constructor(private readonly agentControl: AgentControlService) {
    this.agentControl.registerCompletionObserver((job) =>
      this.observeCompletion(job),
    );
  }

  async settings(): Promise<DiskSpaceSettingsView> {
    const prisma = await getPrismaClient();
    const row = await prisma.diskSpaceSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        normalThresholdGiB: DEFAULT_DISK_SPACE_THRESHOLD_GIB,
        pressureThresholdGiB: DEFAULT_DISK_SPACE_PRESSURE_THRESHOLD_GIB,
      },
      update: {},
    });
    return {
      normalThresholdGiB: row.normalThresholdGiB,
      pressureThresholdGiB: row.pressureThresholdGiB,
      pollIntervalSeconds: DISK_SPACE_POLL_INTERVAL_SECONDS,
      staleAfterSeconds: DISK_SPACE_STALE_AFTER_SECONDS,
    };
  }

  async updateSettings(input: {
    normalThresholdGiB: number;
    pressureThresholdGiB: number;
  }): Promise<DiskSpaceSettingsView> {
    const normalThresholdGiB = finiteThreshold(
      input.normalThresholdGiB,
      "Normal disk threshold",
    );
    const pressureThresholdGiB = finiteThreshold(
      input.pressureThresholdGiB,
      "Pressure disk threshold",
    );
    if (pressureThresholdGiB >= normalThresholdGiB) {
      throw new Error(
        "Pressure disk threshold must be lower than the normal threshold",
      );
    }
    const prisma = await getPrismaClient();
    await prisma.diskSpaceSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        normalThresholdGiB,
        pressureThresholdGiB,
      },
      update: { normalThresholdGiB, pressureThresholdGiB },
    });
    this.publish("settings", "SETTINGS_UPDATED");
    const agents = await prisma.agentDiskSpaceState.findMany({
      where: { enabled: true },
      select: { agentId: true },
    });
    for (const { agentId } of agents) void this.reconcileAgent(agentId);
    return this.settings();
  }

  async configuration(agentId: string) {
    const prisma = await getPrismaClient();
    const [agent, state, worktrees] = await Promise.all([
      prisma.agent.findUnique({ where: { id: agentId } }),
      prisma.agentDiskSpaceState.findUnique({ where: { agentId } }),
      prisma.worktree.findMany({
        where: { missingAt: null, codebase: { agentId } },
        select: { id: true, folder: true },
      }),
    ]);
    if (!agent) throw new Error("Agent not found");
    const buildsDirectory = effectiveBuildsDirectory(agent);
    return {
      enabled: state?.enabled ?? true,
      pollIntervalSeconds: DISK_SPACE_POLL_INTERVAL_SECONDS,
      baseRepoDirectory: agent.baseRepoDirectory,
      derivedDataLocationMode: agent.derivedDataLocationMode,
      derivedDataPath: agent.derivedDataPath,
      managedDerivedDataRoot: buildsDirectory
        ? managedDerivedDataRoot(buildsDirectory)
        : null,
      managedGradleRoot: buildsDirectory
        ? managedGradleRoot(buildsDirectory)
        : null,
      worktrees,
    };
  }

  async report(agentId: string, raw: unknown): Promise<void> {
    const report = parseAgentDiskSpaceReport(raw);
    const prisma = await getPrismaClient();
    const [agent, worktrees] = await Promise.all([
      prisma.agent.findUnique({ where: { id: agentId } }),
      prisma.worktree.findMany({
        where: { missingAt: null, codebase: { agentId } },
        include: { codebase: { select: { agentId: true } } },
      }),
    ]);
    if (!agent) throw new Error("Agent not found");
    const observedAt = new Date(report.observedAt);
    const entries: StoredEntry[] = report.entries.map((entry) => {
      const worktree = buildDataWorktree(entry, worktrees);
      return {
        ...entry,
        worktreeId: worktree?.id ?? null,
        worktreePath: worktree
          ? worktreeDisplayPath(worktree.folder, agent.baseRepoDirectory)
          : null,
      };
    });
    await prisma.agentDiskSpaceState.upsert({
      where: { agentId },
      create: {
        agentId,
        volumesJson: JSON.stringify(report.volumes),
        entriesJson: JSON.stringify(entries),
        warningsJson: JSON.stringify(report.warnings),
        lastReportedAt: observedAt,
        lastError: null,
      },
      update: {
        volumesJson: JSON.stringify(report.volumes),
        entriesJson: JSON.stringify(entries),
        warningsJson: JSON.stringify(report.warnings),
        lastReportedAt: observedAt,
        lastError: null,
        lastCleanupError: null,
      },
    });
    this.publish(agentId, "REPORT_RECEIVED");
    void this.reconcileAgent(agentId);
  }

  async overview(): Promise<{
    settings: DiskSpaceSettingsView;
    agents: AgentDiskSpaceView[];
  }> {
    const prisma = await getPrismaClient();
    const [settings, agents, leases] = await Promise.all([
      this.settings(),
      prisma.agent.findMany({
        orderBy: { name: "asc" },
        include: { diskSpaceState: true },
      }),
      prisma.derivedDataCleanupLease.findMany({
        where: {
          OR: [{ jobId: { not: null } }, { expiresAt: { gt: new Date() } }],
        },
        select: { agentId: true },
      }),
    ]);
    const deleting = new Set(leases.map((lease) => lease.agentId));
    return {
      settings,
      agents: agents.map((agent) => ({
        agent,
        ...projectDiskStatus(
          agent.id,
          agent.diskSpaceState,
          settings,
          deleting,
        ),
      })),
    };
  }

  async summary() {
    const prisma = await getPrismaClient();
    const [settings, agents, leases] = await Promise.all([
      this.settings(),
      prisma.agent.findMany({
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          diskSpaceState: {
            select: {
              enabled: true,
              manualPressureMode: true,
              automaticPressureMode: true,
              lastReportedAt: true,
              lastError: true,
              lastCleanupError: true,
              volumesJson: true,
              warningsJson: true,
            },
          },
        },
      }),
      prisma.derivedDataCleanupLease.findMany({
        where: {
          OR: [{ jobId: { not: null } }, { expiresAt: { gt: new Date() } }],
        },
        select: { agentId: true },
      }),
    ]);
    const deleting = new Set(leases.map((lease) => lease.agentId));
    return {
      agents: agents.map(({ diskSpaceState, ...agent }) => {
        const view = projectDiskStatus(
          agent.id,
          diskSpaceState,
          settings,
          deleting,
        );
        return {
          agent,
          enabled: view.enabled,
          status: view.status,
          volumes: view.volumes.filter((volume) => volume.monitored),
        };
      }),
    };
  }

  async agentView(agentId: string): Promise<AgentDiskSpaceView> {
    const view = (await this.overview()).agents.find(
      (entry) => entry.agent.id === agentId,
    );
    if (!view) throw new Error("Agent not found");
    return view;
  }

  async snapshot(
    agentId: string,
    changeReason: string | null = null,
  ): Promise<DiskSpaceSessionData> {
    const overview = await this.overview();
    const view = overview.agents.find((entry) => entry.agent.id === agentId);
    if (!view) throw new Error("Agent not found");
    return diskSpaceSessionData(overview.settings, view, changeReason);
  }

  async requestRefresh(agentId: string): Promise<{
    agentId: string;
    requestedAt: string;
    previousReportedAt: string | null;
  }> {
    const view = await this.agentView(agentId);
    if (!view.enabled) {
      throw new Error("Disk-space monitoring is disabled for this agent");
    }
    const requestedAt = new Date().toISOString();
    this.agentControl.requestDiskSpacePoll(agentId);
    return {
      agentId,
      requestedAt,
      previousReportedAt: view.lastReportedAt,
    };
  }

  async setMonitoring(agentId: string, enabled: boolean) {
    const prisma = await getPrismaClient();
    await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    await prisma.agentDiskSpaceState.upsert({
      where: { agentId },
      create: { agentId, enabled },
      update: {
        enabled,
        ...(!enabled
          ? { manualPressureMode: false, automaticPressureMode: false }
          : {}),
      },
    });
    if (!enabled) {
      await prisma.derivedDataCleanupLease.deleteMany({
        where: { agentId, jobId: null },
      });
    }
    this.publish(agentId, "MONITORING_CHANGED");
    this.agentControl.requestAgentConfigurationRefresh(agentId);
    return this.agentView(agentId);
  }

  async setManualPressureMode(agentId: string, enabled: boolean) {
    const prisma = await getPrismaClient();
    await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    await prisma.agentDiskSpaceState.upsert({
      where: { agentId },
      create: { agentId, manualPressureMode: enabled },
      update: { manualPressureMode: enabled },
    });
    this.publish(agentId, "MANUAL_PRESSURE_CHANGED");
    void this.reconcileAgent(agentId);
    return this.agentView(agentId);
  }

  async assertWorktreeCanStart(worktreeId: string): Promise<void> {
    const prisma = await getPrismaClient();
    await prisma.derivedDataCleanupLease.deleteMany({
      where: { worktreeId, jobId: null, expiresAt: { lte: new Date() } },
    });
    const [lease, worktree] = await Promise.all([
      prisma.derivedDataCleanupLease.findUnique({ where: { worktreeId } }),
      prisma.worktree.findUnique({
        where: { id: worktreeId },
        select: { codebase: { select: { agentId: true } } },
      }),
    ]);
    if (lease) {
      throw new Error(
        "Build Data cleanup is in progress for this worktree; try again shortly",
      );
    }
    if (worktree) await this.assertAgentCanStart(worktree.codebase.agentId);
  }

  async assertAgentCanStart(agentId: string): Promise<void> {
    const prisma = await getPrismaClient();
    const [settings, state] = await Promise.all([
      this.settings(),
      prisma.agentDiskSpaceState.findUnique({ where: { agentId } }),
    ]);
    if (!state?.enabled || !state.lastReportedAt || state.lastError) return;
    if (
      Date.now() - state.lastReportedAt.getTime() >
      settings.staleAfterSeconds * 1_000
    ) {
      return;
    }
    const volumes = monitoredDiskSpaceVolumes(
      parseArray<AgentDiskSpaceVolumeReport>(state.volumesJson),
    );
    if (
      volumes.some(
        (volume) => volume.freeBytes <= settings.pressureThresholdGiB * GIB,
      )
    ) {
      throw new Error(
        `New builds, plans, and sessions are paused because this agent has ${settings.pressureThresholdGiB} GiB or less free disk space`,
      );
    }
  }

  subscribe() {
    return agentEventBus.iterate<DiskSpaceChangedPayload>(
      DISK_SPACE_CHANGED_TOPIC,
    );
  }

  private async reconcileAgent(agentId: string): Promise<void> {
    const prisma = await getPrismaClient();
    await prisma.derivedDataCleanupLease.deleteMany({
      where: { jobId: null, expiresAt: { lte: new Date() } },
    });
    const [settings, state, locks, activeLease, agent] = await Promise.all([
      this.settings(),
      prisma.agentDiskSpaceState.findUnique({ where: { agentId } }),
      prisma.derivedDataLock.findMany({
        where: { agentId },
        select: { path: true },
      }),
      prisma.derivedDataCleanupLease.findFirst({
        where: { agentId },
      }),
      prisma.agent.findUnique({ where: { id: agentId } }),
    ]);
    if (
      !state?.enabled ||
      !state.lastReportedAt ||
      state.lastError ||
      state.lastCleanupError ||
      activeLease ||
      !agent ||
      agent.disconnectedAt !== null ||
      agent.lastSeenAt === null ||
      Date.now() - agent.lastSeenAt.getTime() > agentOnlineWindowMs(agent) ||
      !parseArray<string>(agent.capabilitiesJson).includes(
        BUILD_DATA_DELETE_JOB_KIND,
      ) ||
      Date.now() - state.lastReportedAt.getTime() >
        settings.staleAfterSeconds * 1_000
    ) {
      return;
    }
    let entries = parseArray<StoredEntry>(state.entriesJson);
    const allVolumes = parseArray<AgentDiskSpaceVolumeReport>(
      state.volumesJson,
    );
    // Capacity IDs also resolve against unmonitored volumes that share an APFS container.
    const volumes = monitoredDiskSpaceVolumes(allVolumes);
    const worktreeIds = entries
      .map((entry) => entry.worktreeId)
      .filter((id): id is string => Boolean(id));
    const active = await executingResourcesByWorktree(worktreeIds);
    const lockedPaths = new Set(locks.map((lock) => lock.path));
    const capabilities = parseArray<string>(agent.capabilitiesJson);
    const gradleCleanup = capabilities.includes(
      GRADLE_WORKTREE_CLEANUP_CAPABILITY,
    );
    const independentAndroidDirectories = capabilities.includes(
      ANDROID_BUILD_DATA_CAPABILITY,
    );
    entries = entries.filter(
      (entry) =>
        (entry.kind === "PROJECT" ||
          (gradleCleanup && entry.kind === "GRADLE_PROJECT")) &&
        Boolean(entry.worktreeId) &&
        !lockedPaths.has(entry.path) &&
        (active.get(entry.worktreeId!)?.length ?? 0) === 0,
    );

    const normalBytes = settings.normalThresholdGiB * GIB;
    const pressureBytes = settings.pressureThresholdGiB * GIB;
    const normalLow = volumes.filter(
      (volume) => volume.freeBytes < normalBytes,
    );
    const capacityId = (volume: AgentDiskSpaceVolumeReport) =>
      volume.capacityId ?? volume.id;
    const capacityByVolumeId = new Map(
      allVolumes.map((volume) => [volume.id, capacityId(volume)]),
    );
    const hasCandidate = (volume: AgentDiskSpaceVolumeReport) =>
      entries.some(
        (entry) =>
          capacityByVolumeId.get(entry.volumeId) === capacityId(volume),
      );
    let automaticPressureMode = state.automaticPressureMode;
    if (!state.manualPressureMode) {
      const shouldEnter =
        normalLow.length > 0 &&
        normalLow.some((volume) => !hasCandidate(volume));
      const shouldExit =
        automaticPressureMode &&
        (normalLow.length === 0 ||
          normalLow.every((volume) => hasCandidate(volume)));
      if (shouldEnter) automaticPressureMode = true;
      else if (shouldExit) automaticPressureMode = false;
      if (automaticPressureMode !== state.automaticPressureMode) {
        await prisma.agentDiskSpaceState.update({
          where: { agentId },
          data: { automaticPressureMode },
        });
        this.publish(agentId, "AUTOMATIC_PRESSURE_CHANGED");
      }
    }

    const pressure = state.manualPressureMode || automaticPressureMode;
    const targetBytes = pressure ? pressureBytes : normalBytes;
    const lowCapacityIds = new Set(
      volumes
        .filter((volume) => volume.freeBytes < targetBytes)
        .map(capacityId),
    );
    const candidate = entries
      .filter((entry) =>
        lowCapacityIds.has(capacityByVolumeId.get(entry.volumeId) ?? ""),
      )
      .sort(
        (first, second) =>
          new Date(first.modifiedAt).getTime() -
            new Date(second.modifiedAt).getTime() ||
          first.path.localeCompare(second.path),
      )[0];
    if (!candidate?.worktreeId) return;

    try {
      await prisma.derivedDataCleanupLease.create({
        data: {
          worktreeId: candidate.worktreeId,
          agentId,
          path: candidate.path,
          source: "AUTOMATIC",
          expiresAt: new Date(Date.now() + CLEANUP_LEASE_MS),
        },
      });
    } catch {
      return;
    }
    const becameActive = await executingResourcesByWorktree([
      candidate.worktreeId,
    ]);
    const becameLocked =
      (
        await prisma.derivedDataLock.findMany({
          where: { agentId, path: candidate.path },
          select: { path: true },
        })
      ).length > 0;
    const gradleOwner =
      candidate.kind === "GRADLE_PROJECT"
        ? await prisma.worktree.findFirst({
            where: {
              id: candidate.worktreeId,
              missingAt: null,
              codebase: { agentId },
            },
            select: { id: true, folder: true, gitDirectory: true },
          })
        : null;
    if (
      (becameActive.get(candidate.worktreeId)?.length ?? 0) > 0 ||
      becameLocked ||
      (candidate.kind === "GRADLE_PROJECT" &&
        !buildDataWorktree(candidate, gradleOwner ? [gradleOwner] : []))
    ) {
      await prisma.derivedDataCleanupLease.deleteMany({
        where: { worktreeId: candidate.worktreeId, jobId: null },
      });
      this.publish(agentId, "CLEANUP_SKIPPED");
      return;
    }
    try {
      const job = await this.agentControl.createJob({
        agentId,
        kind: BUILD_DATA_DELETE_JOB_KIND,
        payload: {
          source: "AUTOMATIC",
          targets: [
            {
              path: candidate.path,
              rootPath: candidate.rootPath,
              name: candidate.name,
              kind: candidate.kind,
              ...(gradleOwner
                ? independentAndroidDirectories
                  ? { cacheOnly: true }
                  : { gitDirectory: gradleOwner.gitDirectory }
                : {}),
              worktreeId: candidate.worktreeId,
              worktreePath: candidate.worktreePath,
            },
          ],
        },
        idempotencyKey: `disk-space:auto:${entryKey(agentId, candidate.path)}:${randomUUID()}`,
        timeoutSeconds: CLEANUP_JOB_TIMEOUT_SECONDS,
        visibility: "SYSTEM",
      });
      await prisma.derivedDataCleanupLease.update({
        where: { worktreeId: candidate.worktreeId },
        data: { jobId: job.id },
      });
      this.publish(agentId, "CLEANUP_STARTED");
    } catch (error) {
      await prisma.derivedDataCleanupLease.deleteMany({
        where: { worktreeId: candidate.worktreeId },
      });
      await prisma.agentDiskSpaceState.update({
        where: { agentId },
        data: {
          lastCleanupError:
            error instanceof Error ? error.message : String(error),
        },
      });
      this.publish(agentId, "CLEANUP_START_FAILED");
    }
  }

  private async observeCompletion(job: {
    id: string;
    agentId: string;
    kind: string;
    payloadJson: string;
    resultJson: string | null;
    status: string;
    error: string | null;
  }): Promise<void> {
    if (job.kind !== BUILD_DATA_DELETE_JOB_KIND) return;
    let source: "USER" | "AUTOMATIC" = "USER";
    let targets: ReturnType<typeof buildDataDeletePayload>["targets"] = [];
    try {
      const payload = buildDataDeletePayload(JSON.parse(job.payloadJson));
      source = payload.source;
      targets = payload.targets;
    } catch {
      // BuildDataService records malformed results; leases still need release.
    }
    const prisma = await getPrismaClient();
    const released = await prisma.derivedDataCleanupLease.deleteMany({
      where: { jobId: job.id },
    });
    if (released.count || source === "AUTOMATIC") {
      const cleanup =
        source === "AUTOMATIC"
          ? await this.automaticCleanupResult(job, targets)
          : null;
      this.publish(job.agentId, "CLEANUP_COMPLETED", cleanup);
      if (!cleanup || cleanup.status === "SUCCEEDED") {
        this.agentControl.requestDiskSpacePoll(job.agentId);
      }
    }
  }

  private async automaticCleanupResult(
    job: Parameters<DiskSpaceService["observeCompletion"]>[0],
    targets: DiskSpaceCleanupChange["targets"],
  ): Promise<DiskSpaceCleanupChange> {
    let deleted: ReturnType<typeof parseBuildDataDeleteResult>["deleted"] = [];
    let error = job.error;
    let status = job.status;
    if (status === "SUCCEEDED") {
      try {
        deleted = parseBuildDataDeleteResult(
          JSON.parse(job.resultJson ?? "null"),
        ).deleted;
        if (
          targets.some(
            ({ path }) =>
              !deleted.some((item) => item.path === path && item.deleted),
          )
        ) {
          status = "FAILED";
          error ??= deleted.find((item) => !item.deleted)?.error ?? null;
        }
      } catch (failure) {
        status = "INVALID";
        error ??= failure instanceof Error ? failure.message : String(failure);
      }
    }
    if (status !== "SUCCEEDED") {
      error ||= "Automatic Build Data cleanup failed";
      const prisma = await getPrismaClient();
      await prisma.agentDiskSpaceState.updateMany({
        where: { agentId: job.agentId },
        data: { lastCleanupError: error },
      });
    }
    return {
      jobId: job.id,
      status,
      source: "AUTOMATIC",
      error,
      targets,
      deleted,
    };
  }

  private publish(
    id: string,
    reason: DiskSpaceChangeReason,
    cleanup: DiskSpaceCleanupChange | null = null,
  ): void {
    agentEventBus.publish(DISK_SPACE_CHANGED_TOPIC, {
      diskSpaceChanged: id,
      diskSpaceChange: { id: randomUUID(), reason, cleanup },
    });
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
    agentEventBus.publish(POLLING_CHANGED_TOPIC, {
      pollingOperationChanged: `agent-disk-space:${id}`,
    });
  }
}
