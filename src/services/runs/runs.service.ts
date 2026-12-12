import { SETTLED_AGENT_JOB_WHERE } from "@/services/agent-control/job-cleanup";
import { OPERATION_RESOURCES_CAPABILITY } from "@ai-development-environment/agent-contract/operation-resources";
import { workflowQueueUsesWorktree } from "@/services/workflows/workflow-queue-scope";
import { filterAsyncIterator } from "@/lib/filter-async-iterator";
import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { Prisma } from "@/generated/prisma/client";
import type { McpToolSnapshot } from "@/services/tools/types";
import {
  admitOperation,
  releaseOperation,
  ResourceBusyError,
} from "@/services/operation-locks/operation-locks.service";
import { getPrismaClient } from "@/data/prisma-client";
import {
  RUNS_CHANGED_TOPIC,
  ACTION_CENTER_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
  agentOnlineWindowMs,
  agentEventBus,
  agentEventsTopic,
  agentJobChangedTopic,
  runChangedTopic,
  runEventTopic,
  runQuestionTopic,
} from "@/services/agent-control";
import type { AgentControlService } from "@/services/agent-control";
import {
  DELETE_FINISHED_NATIVE_COMMAND,
  RUN_SESSION_READ_JOB_KIND,
  getRunSessionInfo,
  mergeRunSessionInfo,
  normalizeRunSessionInfo,
  runMetadataRecord,
  type RunSessionInfo,
  type RunSubagentSnapshot,
} from "@ai-development-environment/agent-contract/runs";
import {
  parseRunQuestionField,
  runFormAnswers,
} from "@ai-development-environment/agent-contract/run-forms";
import type { NotificationsService } from "@/services/notifications";
import type { DiskSpaceService } from "@/services/disk-space";

import {
  MAX_RUN_INPUT_ATTACHMENT_BYTES,
  cloneRunAttachments,
  removeRunAttachmentFiles,
} from "./attachment-store";
import {
  projectClaudeSubagents,
  subagentMessageEvents,
  syncRunSubagents,
} from "./subagents";

const SOURCE_EXECUTION_COMMANDS = new Set([
  "START",
  "PLAY_PLAN",
  "CONTINUE",
  "REVISE_ANSWER",
]);

const RUN_KINDS = ["PLAN", "SESSION"] as const;
const PROVIDERS = ["CODEX", "CLAUDE", "OPENCODE"] as const;
const resumedRunCleanupError =
  "The run is no longer finished. Its history was kept.";
const retainedRunCleanupError =
  "The agent still holds this run's worktree. Its history was kept.";

function requiresFinishedRun(command: { type: string; payloadJson: string }) {
  return (
    command.type === "DELETE_NATIVE" &&
    runMetadataRecord(command.payloadJson).finishedOnly === true
  );
}

export const pendingNativeDeletion = {
  type: "DELETE_NATIVE",
  status: { in: ["QUEUED", "RUNNING"] },
};
export const TERMINAL_STATUSES = new Set(["COMPLETED", "CANCELLED", "FAILED"]);

/** A reaped run can be terminal while its agent still owns the worktree. */
export async function runsWithRetainedExecutions(
  db: Prisma.TransactionClient,
  runIds: string[],
): Promise<Set<string>> {
  if (!runIds.length) return new Set();
  const rows = await db.$queryRaw<{ runId: string }[]>`
    SELECT DISTINCT c.runId FROM RunCommand c
    JOIN OperationHolder h ON h.ownerKind = 'AGENT_RUN' AND h.ownerId = c.id
    WHERE c.runId IN (${Prisma.join(runIds)}) AND h.state IN ('HELD', 'RELEASING')
  `;
  return new Set(rows.map(({ runId }) => runId));
}

async function requireSettledExecution(
  db: Prisma.TransactionClient,
  runId: string,
) {
  if ((await runsWithRetainedExecutions(db, [runId])).size) {
    throw new Error(retainedRunCleanupError);
  }
}

async function completeFinishedNativeDeletion(
  transaction: Prisma.TransactionClient,
  commandId: string,
) {
  const { run, ...command } = await transaction.runCommand.findUniqueOrThrow({
    where: { id: commandId },
    include: {
      run: {
        select: {
          status: true,
          inputs: {
            select: { attachments: { select: { storagePath: true } } },
          },
        },
      },
    },
  });
  if (command.status !== "RUNNING") return { command, paths: [] };
  let blocker: string | null = null;
  if (!TERMINAL_STATUSES.has(run.status)) blocker = resumedRunCleanupError;
  else if (
    (await runsWithRetainedExecutions(transaction, [command.runId])).size
  )
    blocker = retainedRunCleanupError;
  const updated = await transaction.runCommand.update({
    where: { id: commandId },
    data: {
      status: blocker ? "FAILED" : "SUCCEEDED",
      error: blocker,
      finishedAt: new Date(),
    },
  });
  if (blocker) return { command: updated, paths: [] };
  await transaction.agentRun.delete({ where: { id: command.runId } });
  return {
    command: updated,
    paths: run.inputs.flatMap(({ attachments }) =>
      attachments.map(({ storagePath }) => storagePath),
    ),
  };
}

const ANSWER_REVISION_LEASE_PURPOSE = "ANSWER_REVISION";
const ATTEMPT_TERMINAL_STATUSES = [
  "PAUSED",
  "COMPLETED",
  "CANCELLED",
  "FAILED",
  "SUPERSEDED",
];
const MAX_LIST_SIZE = 200;
const RUN_REAPER_INTERVAL_MS = 60_000;
const RUN_REAP_GRACE_MS = 2 * 60_000;

type RunKind = (typeof RUN_KINDS)[number];
type Provider = (typeof PROVIDERS)[number];

export type RunMcpPresetResolver = (
  kind: RunKind,
  ids: string[],
) => Promise<{
  presetIds: string[];
  toolNames: string[];
  snapshot?: McpToolSnapshot;
}>;

export type RunConfigurationInput = {
  kind: string;
  worktreeId: string;
  jiraIssueKey?: string | null;
  provider: string;
  model: string;
  effort?: string | null;
  webSearchEnabled?: boolean | null;
  prompt: string;
  attachmentIds?: string[] | null;
  mcpPresetIds?: string[] | null;
  draftId?: string | null;
  sourcePlanId?: string | null;
  parentRunId?: string | null;
  followUpMode?: string | null;
  contextMode?: string | null;
  worktreeConcurrencyLimit?: number | null;
  /** Internal owner used to admit steps launched by an exclusive workflow. */
  workflowRunId?: string | null;
  /** Null inherits the owning workflow's current successful completion setting. */
  completionNotificationsEnabled?: boolean | null;
};

export type SaveRunDraftInput = Omit<
  RunConfigurationInput,
  | "draftId"
  | "sourcePlanId"
  | "parentRunId"
  | "followUpMode"
  | "contextMode"
  | "worktreeConcurrencyLimit"
  | "workflowRunId"
  | "completionNotificationsEnabled"
> & { id?: string | null };

export type RunEventInput = {
  id: string;
  sequence: number;
  type: string;
  summary: string;
  searchText?: string | null;
  detailMarkdown?: string | null;
  raw?: unknown;
  createdAt?: string | null;
};

export type RunQuestionInput = {
  field?: unknown;
  id?: string | null;
  header?: string | null;
  prompt: string;
  multiSelect?: boolean | null;
  allowCustom?: boolean | null;
  options?: Array<{ label: string; description?: string | null }> | null;
};

export type ImportedRunInput = {
  nativeId: string;
  worktreeId: string;
  kind?: string | null;
  status?: string | null;
  archived?: boolean | null;
  model?: string | null;
  effort?: string | null;
  prompt?: string | null;
  finalOutput?: string | null;
  branch?: string | null;
  jiraIssueKey?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  rawMetadata?: unknown;
  sessionInfo?: RunSessionInfo | null;
  events?: RunEventInput[] | null;
  subagents?: RunSubagentSnapshot[] | null;
  usage?: Array<Parameters<RunsService["reportUsage"]>[3]> | null;
  estimatedCost?: number | null;
  pricingSource?: string | null;
};

function enumValue<T extends readonly string[]>(
  values: T,
  value: string,
  label: string,
): T[number] {
  const normalized = value.trim().toUpperCase();
  if (!values.includes(normalized as T[number])) {
    throw new Error(`${label} is not supported`);
  }
  return normalized as T[number];
}

function requiredText(value: string, label: string, maximum: number): string {
  const result = value.trim();
  if (!result) throw new Error(`${label} is required`);
  if (result.length > maximum) throw new Error(`${label} is too long`);
  return result;
}

function optionalText(
  value: string | null | undefined,
  maximum: number,
): string | null {
  const result = value?.trim() || null;
  if (result && result.length > maximum) throw new Error("Value is too long");
  return result;
}

function optionalJiraIssueKey(value: string | null | undefined): string | null {
  return optionalText(value, 100)?.toUpperCase() ?? null;
}

function worktreeConcurrencyLimit(
  kind: RunKind,
  value: number | null | undefined,
): number {
  const result = value ?? (kind === "SESSION" ? 1 : 0);
  if (!Number.isInteger(result) || result < 0 || result > 32) {
    throw new Error("Worktree concurrency limit must be between 0 and 32");
  }
  return result;
}

function queueEntryPrecedes(
  leftAt: Date,
  leftId: string,
  rightAt: Date,
  rightId: string,
): boolean {
  const difference = leftAt.getTime() - rightAt.getTime();
  return difference < 0 || (difference === 0 && leftId < rightId);
}

function parseDate(value: string | null | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function runHref(run: { id: string; kind: string }): string {
  return `/ai/${run.kind === "PLAN" ? "plans" : "sessions"}/${encodeURIComponent(run.id)}`;
}

/**
 * A run produced output: its own page and the lists that show it change.
 * A working run reports this every few seconds, so it stays off the topics
 * every open tab rereads for.
 */
function publishRunActivity(runId: string, stateChanged = false): void {
  const payload = { runChanged: { id: runId } };
  agentEventBus.publish(runChangedTopic(runId), payload);
  agentEventBus.publish(RUNS_CHANGED_TOPIC, { ...payload, stateChanged });
}

/** A run changed state, which the sidebar totals and Action Center count. */
function publishRun(runId: string): void {
  publishRunActivity(runId, true);
  agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
    sidebarStatusChanged: true,
  });
  agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
    actionCenterChanged: true,
  });
}

function publishCommand(command: unknown, agentId: string): void {
  agentEventBus.publish(agentEventsTopic(agentId), {
    agentEvents: {
      type: "RUN_COMMAND_AVAILABLE",
      job: null,
      runCommand: command,
    },
  });
}

export async function nextDisplayNumber(
  transaction: Prisma.TransactionClient,
  kind: RunKind,
): Promise<number> {
  const sequence = await transaction.runNumberSequence.upsert({
    where: { kind },
    create: { kind, nextValue: 1 },
    update: { nextValue: { increment: 1 } },
  });
  return sequence.nextValue - 1;
}

async function nextCommandSequence(
  transaction: Prisma.TransactionClient,
  runId: string,
): Promise<number> {
  const last = await transaction.runCommand.findFirst({
    where: { runId },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });
  return (last?.sequence ?? -1) + 1;
}

const runCommandInclude = {
  run: {
    include: {
      worktree: true,
      inputs: { include: { attachments: true } },
      attempts: true,
      sourcePlan: { include: { attempts: true } },
      parentRun: { include: { attempts: true } },
    },
  },
} as const;

async function enqueueCommand(
  transaction: Prisma.TransactionClient,
  input: {
    runId: string;
    agentId: string;
    type: string;
    payload?: unknown;
    idempotencyKey?: string;
  },
) {
  const sequence = await nextCommandSequence(transaction, input.runId);
  return transaction.runCommand.create({
    data: {
      id: randomUUID(),
      runId: input.runId,
      agentId: input.agentId,
      sequence,
      type: input.type,
      payloadJson: JSON.stringify(input.payload ?? {}),
      idempotencyKey:
        input.idempotencyKey ?? `${input.runId}:${sequence}:${input.type}`,
    },
    include: runCommandInclude,
  });
}

const runInclude = {
  worktree: {
    include: {
      codebase: { include: { repository: true, agent: true } },
    },
  },
  attempts: { orderBy: { generation: "asc" as const } },
  inputs: {
    orderBy: { sequence: "asc" as const },
    include: { attachments: true },
  },
  modelUsage: { orderBy: { model: "asc" as const } },
  toolCalls: { orderBy: { sequence: "asc" as const } },
  questionBatches: {
    orderBy: { createdAt: "asc" as const },
    include: {
      questions: {
        orderBy: { position: "asc" as const },
        include: { options: { orderBy: { position: "asc" as const } } },
      },
      answerRevisions: { orderBy: { revision: "asc" as const } },
      checkpoint: true,
    },
  },
  sourcePlan: true,
  playedSession: true,
  parentRun: true,
  followUps: { orderBy: { createdAt: "asc" as const } },
  checkpoints: { orderBy: { createdAt: "asc" as const } },
} as const;

const SESSION_FILE_JOB_TIMEOUT_MS = 60_000;

function agentOnline(agent: {
  lastSeenAt: Date | null;
  disconnectedAt: Date | null;
  heartbeatIntervalSeconds: number | null;
}): boolean {
  return (
    agent.lastSeenAt !== null &&
    Date.now() - agent.lastSeenAt.getTime() <= agentOnlineWindowMs(agent) &&
    agent.disconnectedAt === null
  );
}

function agentCapabilities(agent: { capabilitiesJson: string }): string[] {
  try {
    const value: unknown = JSON.parse(agent.capabilitiesJson);
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function jobResultObject(job: {
  status: string;
  resultJson: string | null;
  error: string | null;
}): Record<string, unknown> {
  if (job.status !== "SUCCEEDED" || !job.resultJson) {
    throw new Error(job.error || "Agent job failed");
  }
  const value: unknown = JSON.parse(job.resultJson);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Agent job returned an invalid result");
  }
  return value as Record<string, unknown>;
}

export type RunListFilter = {
  kind: string;
  agentId?: string | null;
  search?: string | null;
  archive?: string | null;
  provider?: string | null;
  origin?: string | null;
  appId?: string | null;
};

export function runListWhere(input: RunListFilter): Prisma.AgentRunWhereInput {
  const kind = enumValue(RUN_KINDS, input.kind, "Run kind");
  const search = input.search?.trim();
  const archive = input.archive?.toUpperCase() ?? "ACTIVE";
  return {
    kind,
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(archive === "ARCHIVED"
      ? { archivedAt: { not: null } }
      : archive === "ALL"
        ? {}
        : { archivedAt: null }),
    ...(input.provider
      ? { provider: input.provider.trim().toUpperCase() }
      : {}),
    ...(input.origin ? { origin: input.origin.trim().toUpperCase() } : {}),
    ...(input.appId
      ? {
          repository: {
            apps: { some: { appId: input.appId } },
          },
        }
      : {}),
    ...(search
      ? {
          OR: [
            { initialPrompt: { contains: search } },
            { repositoryName: { contains: search } },
            { branch: { contains: search } },
            { jiraIssueKey: { contains: search } },
            { model: { contains: search } },
          ],
        }
      : {}),
  };
}

export class RunsService {
  private reaperTimer?: ReturnType<typeof setInterval>;
  private mcpPresetResolver?: RunMcpPresetResolver;
  private worktreeAdmissionPromoter?: (worktreeId: string) => Promise<void>;

  constructor(
    private readonly notifications?: NotificationsService,
    private readonly agentControl?: AgentControlService,
    private readonly diskSpace?: DiskSpaceService,
  ) {}

  setMcpPresetResolver(resolver: RunMcpPresetResolver): void {
    this.mcpPresetResolver = resolver;
  }

  setWorktreeAdmissionPromoter(
    promoter: (worktreeId: string) => Promise<void>,
  ): void {
    this.worktreeAdmissionPromoter = promoter;
  }

  /**
   * Admit queued runs for one worktree/kind lane. The worktree-wide lane is the
   * first write in the transaction, which serializes workflow-exclusive and
   * per-kind admissions in SQLite. Each queued run brings its own threshold;
   * zero is unlimited, and a blocked head prevents younger entries from
   * overtaking it unless an exclusive workflow is admitting its own steps.
   */
  private async promoteQueuedLane(
    worktreeId: string,
    kind: RunKind,
  ): Promise<number> {
    const prisma = await getPrismaClient();
    const admitted = await prisma.$transaction(async (transaction) => {
      const now = new Date();
      await transaction.worktreeAdmissionLane.upsert({
        where: { worktreeId },
        create: { worktreeId },
        update: { updatedAt: now },
      });
      await transaction.worktreeRunConcurrencyLane.upsert({
        where: { worktreeId_kind: { worktreeId, kind } },
        create: { worktreeId, kind },
        update: { updatedAt: now },
      });
      await transaction.worktreeRunLease.deleteMany({
        where: {
          worktreeId,
          purpose: { not: ANSWER_REVISION_LEASE_PURPOSE },
          run: { status: { in: [...TERMINAL_STATUSES] } },
        },
      });
      await transaction.worktreeWorkflowLease.deleteMany({
        where: {
          worktreeId,
          workflowRun: { status: { in: ["SUCCEEDED", "FAILED", "CANCELLED"] } },
        },
      });
      const exclusiveLease = await transaction.worktreeWorkflowLease.findUnique(
        {
          where: { worktreeId },
        },
      );
      const exclusiveBarrier = exclusiveLease
        ? null
        : await transaction.workflowRun.findFirst({
            where: {
              worktreeId,
              status: "QUEUED",
              parentRunId: null,
              worktreeConcurrency: "EXCLUSIVE",
            },
            orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
            select: { id: true, queuedAt: true },
          });
      let active = await transaction.worktreeRunLease.count({
        where: {
          worktreeId,
          OR: [
            {
              run: {
                kind,
                origin: "MANAGED",
                status: { in: ["IN_PROGRESS", "PAUSED"] },
              },
            },
            {
              purpose: ANSWER_REVISION_LEASE_PURPOSE,
              run: { kind, origin: "MANAGED" },
            },
          ],
        },
      });
      const queued = await transaction.agentRun.findMany({
        where: {
          worktreeId,
          kind,
          origin: "MANAGED",
          status: "QUEUED",
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          agentId: true,
          createdAt: true,
          worktreeConcurrencyLimit: true,
          workflowRun: {
            select: { worktreeLeaseOwnerRunId: true },
          },
        },
      });
      const promoted: Array<{
        runId: string;
        agentId: string;
        command: unknown;
      }> = [];
      const eligible = exclusiveLease
        ? queued.filter(
            (run) =>
              run.workflowRun?.worktreeLeaseOwnerRunId ===
              exclusiveLease.workflowRunId,
          )
        : queued;
      for (const run of eligible) {
        if (
          exclusiveBarrier &&
          queueEntryPrecedes(
            exclusiveBarrier.queuedAt,
            exclusiveBarrier.id,
            run.createdAt,
            run.id,
          )
        ) {
          break;
        }
        if (
          run.worktreeConcurrencyLimit !== 0 &&
          active >= run.worktreeConcurrencyLimit
        ) {
          break;
        }
        const claimed = await transaction.agentRun.updateMany({
          where: { id: run.id, status: "QUEUED" },
          data: { status: "IN_PROGRESS", phase: "QUEUED" },
        });
        if (!claimed.count) continue;
        await transaction.worktreeRunLease.create({
          data: { id: randomUUID(), worktreeId, runId: run.id },
        });
        active += 1;
        const command = await transaction.runCommand.findFirst({
          where: { runId: run.id, status: "QUEUED" },
          orderBy: { sequence: "asc" },
          include: runCommandInclude,
        });
        if (command && run.agentId) {
          promoted.push({ runId: run.id, agentId: run.agentId, command });
        }
      }
      return promoted;
    });
    for (const run of admitted) {
      publishRun(run.runId);
      publishCommand(run.command, run.agentId);
    }
    return admitted.length;
  }

  private async promoteQueuedLaneSafely(
    worktreeId: string,
    kind: RunKind,
  ): Promise<void> {
    try {
      await this.promoteQueuedLane(worktreeId, kind);
      await this.worktreeAdmissionPromoter?.(worktreeId);
    } catch (error) {
      console.error(
        `Could not promote ${kind.toLowerCase()} queue for ${worktreeId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  /** Reconcile durable queues after startup or a missed release notification. */
  async reconcileQueuedRuns(agentId?: string): Promise<number> {
    const prisma = await getPrismaClient();
    const queued = await prisma.agentRun.findMany({
      where: {
        origin: "MANAGED",
        status: "QUEUED",
        worktreeId: { not: null },
        ...(agentId ? { agentId } : {}),
      },
      select: { worktreeId: true, kind: true },
      distinct: ["worktreeId", "kind"],
    });
    let promoted = 0;
    for (const lane of queued) {
      if (
        lane.worktreeId &&
        (lane.kind === "PLAN" || lane.kind === "SESSION")
      ) {
        promoted += await this.promoteQueuedLane(lane.worktreeId, lane.kind);
      }
    }
    return promoted;
  }

  private async waitForJob(jobId: string) {
    const events = agentEventBus.iterate(agentJobChangedTopic(jobId));
    const deadline = Date.now() + SESSION_FILE_JOB_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        const job = await this.agentControl!.getJob(jobId);
        if (!job) throw new Error("Agent job disappeared");
        if (
          ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(job.status)
        ) {
          return job;
        }
        await Promise.race([
          events.next(),
          new Promise((resolve) => setTimeout(resolve, deadline - Date.now())),
        ]);
      }
      await this.agentControl!.cancelJob(jobId);
      throw new Error("Agent did not respond in time");
    } finally {
      await events.return?.();
    }
  }

  /**
   * Returns the provider's untouched on-disk session transcript by dispatching a
   * short-lived job to the agent that owns the run. Only Claude and Codex keep a
   * single JSONL file per session; other providers have no file to hand back.
   */
  async nativeSessionFile(runId: string) {
    if (!this.agentControl) {
      throw new Error("Agent control is unavailable");
    }
    const prisma = await getPrismaClient();
    const run = await prisma.agentRun.findUnique({
      where: { id: runId },
      include: {
        attempts: { orderBy: { generation: "desc" } },
        worktree: true,
        agent: true,
      },
    });
    if (!run) throw new Error("Run not found");
    if (run.provider !== "CLAUDE" && run.provider !== "CODEX") {
      throw new Error("This provider does not store a session file");
    }
    const nativeId = run.attempts.find((attempt) => attempt.nativeId)?.nativeId;
    if (!nativeId) throw new Error("This run has no native session yet");
    if (!run.worktree) throw new Error("This run has no worktree");
    if (!run.agent || !run.agentId) {
      throw new Error("This run is not associated with an agent");
    }
    if (!agentOnline(run.agent)) throw new Error("Agent is offline");
    if (!agentCapabilities(run.agent).includes(RUN_SESSION_READ_JOB_KIND)) {
      throw new Error("Agent must be updated to export session files");
    }
    const job = await this.agentControl.createJob({
      agentId: run.agentId,
      kind: RUN_SESSION_READ_JOB_KIND,
      payload: {
        provider: run.provider,
        nativeId,
        folder: run.worktree.folder,
      },
      idempotencyKey: `runs:session:read:${runId}:${nativeId}`,
      timeoutSeconds: 60,
      visibility: "SYSTEM",
    });
    try {
      const result = jobResultObject(await this.waitForJob(job.id));
      const contentBase64 =
        typeof result.contentBase64 === "string" ? result.contentBase64 : null;
      if (!contentBase64) {
        throw new Error("Agent returned an invalid session file");
      }
      return {
        filename:
          typeof result.filename === "string" && result.filename
            ? result.filename
            : `${nativeId}.jsonl`,
        contentBase64,
      };
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  /**
   * Periodically fail runs whose owning agent has gone offline. Without this a
   * crashed or partitioned agent would leave its runs IN_PROGRESS forever and
   * keep holding the worktree lease, blocking every future run on that
   * worktree. Started once from the server-services singleton, never from the
   * per-test constructor.
   */
  startReaper(intervalMs = RUN_REAPER_INTERVAL_MS): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      void this.reapOrphanedRuns().catch((error) => {
        console.error(
          "Run reaper failed:",
          error instanceof Error ? error.message : error,
        );
      });
    }, intervalMs);
    this.reaperTimer.unref();
  }

  stopReaper(): void {
    if (this.reaperTimer) clearInterval(this.reaperTimer);
    this.reaperTimer = undefined;
  }

  async reapOrphanedRuns(now = Date.now()): Promise<number> {
    const prisma = await getPrismaClient();
    const active = await prisma.agentRun.findMany({
      where: { status: "IN_PROGRESS" },
      select: { id: true, agentId: true, worktreeId: true, kind: true },
    });
    if (!active.length) return 0;
    const agentIds = [
      ...new Set(
        active
          .map((run) => run.agentId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const agents = agentIds.length
      ? await prisma.agent.findMany({
          where: { id: { in: agentIds } },
          select: {
            id: true,
            lastSeenAt: true,
            disconnectedAt: true,
            heartbeatIntervalSeconds: true,
          },
        })
      : [];
    const onlineAgentIds = new Set(
      agents
        .filter(
          (agent) =>
            agent.disconnectedAt === null &&
            agent.lastSeenAt !== null &&
            now - agent.lastSeenAt.getTime() <=
              agentOnlineWindowMs(agent) + RUN_REAP_GRACE_MS,
        )
        .map((agent) => agent.id),
    );
    const orphanedIds = active
      .filter((run) => !run.agentId || !onlineAgentIds.has(run.agentId))
      .map((run) => run.id);
    if (!orphanedIds.length) return 0;
    const finishedAt = new Date(now);
    await prisma.$transaction(async (transaction) => {
      await transaction.runAttempt.updateMany({
        where: {
          runId: { in: orphanedIds },
          status: { notIn: ATTEMPT_TERMINAL_STATUSES },
        },
        data: { status: "FAILED", finishedAt },
      });
      await transaction.agentRun.updateMany({
        where: {
          id: { in: orphanedIds },
          status: { notIn: [...TERMINAL_STATUSES] },
        },
        data: {
          status: "FAILED",
          phase: "AGENT_OFFLINE",
          error: "Agent went offline while this run was active",
          finishedAt,
        },
      });
      await transaction.runCommand.updateMany({
        where: {
          runId: { in: orphanedIds },
          status: { in: ["QUEUED", "RUNNING"] },
        },
        data: { status: "FAILED", error: "Agent went offline", finishedAt },
      });
      await transaction.worktreeRunLease.deleteMany({
        where: { runId: { in: orphanedIds } },
      });
    });
    for (const id of orphanedIds) publishRun(id);
    const lanes = new Set(
      active
        .filter((run) => orphanedIds.includes(run.id) && run.worktreeId)
        .map((run) => `${run.worktreeId}:${run.kind}`),
    );
    for (const lane of lanes) {
      const separator = lane.lastIndexOf(":");
      const worktreeId = lane.slice(0, separator);
      const kind = lane.slice(separator + 1);
      if (kind === "PLAN" || kind === "SESSION") {
        await this.promoteQueuedLaneSafely(worktreeId, kind);
      }
    }
    return orphanedIds.length;
  }

  async list(
    input: RunListFilter & { first?: number | null; after?: string | null },
  ) {
    const first = Math.max(1, Math.min(input.first ?? 100, MAX_LIST_SIZE));
    const where = runListWhere(input);
    const prisma = await getPrismaClient();
    const [rows, totalCount] = await Promise.all([
      prisma.agentRun.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: first + 1,
        ...(input.after ? { cursor: { id: input.after }, skip: 1 } : {}),
        include: {
          worktree: true,
          sourcePlan: true,
          playedSession: true,
          modelUsage: { orderBy: { model: "asc" } },
        },
      }),
      prisma.agentRun.count({ where }),
    ]);
    return {
      items: rows.slice(0, first),
      nextCursor: rows.length > first ? rows[first - 1]!.id : null,
      totalCount,
    };
  }

  async get(id: string) {
    const prisma = await getPrismaClient();
    return prisma.agentRun.findUnique({ where: { id }, include: runInclude });
  }

  async events(input: {
    runId: string;
    search?: string | null;
    afterSequence?: number | null;
    first?: number | null;
    includeSuperseded?: boolean | null;
    beforeSequence?: number | null;
    latest?: boolean | null;
  }) {
    const prisma = await getPrismaClient();
    const first = Math.max(1, Math.min(input.first ?? 200, 500));
    const descending = Boolean(input.latest || input.beforeSequence != null);
    const rows = await prisma.runEvent.findMany({
      where: {
        runId: input.runId,
        sequence: {
          gt: input.afterSequence ?? -1,
          ...(input.beforeSequence == null ? {} : { lt: input.beforeSequence }),
        },
        ...(input.includeSuperseded ? {} : { supersededAt: null }),
        ...(input.search?.trim()
          ? { searchText: { contains: input.search.trim() } }
          : {}),
      },
      orderBy: { sequence: descending ? "desc" : "asc" },
      take: first,
    });
    return descending ? rows.reverse() : rows;
  }

  async subagents(runId: string) {
    const prisma = await getPrismaClient();
    const rows = await prisma.runSubagent.findMany({
      where: { runId, attempt: { supersededAt: null } },
      include: { _count: { select: { messages: true } } },
      orderBy: [{ startedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(({ _count, ...row }) => ({
      ...row,
      messageCount: _count.messages,
    }));
  }

  async subagentMessages(input: {
    runId: string;
    subagentId: string;
    before?: string | null;
    first?: number | null;
  }) {
    const prisma = await getPrismaClient();
    const subagent = await prisma.runSubagent.findFirst({
      where: {
        id: input.subagentId,
        runId: input.runId,
        attempt: { supersededAt: null },
      },
    });
    if (!subagent) throw new Error("Subagent not found for this run");
    if (input.before) {
      const cursor = await prisma.runSubagentMessage.findFirst({
        where: { id: input.before, subagentId: subagent.id },
      });
      if (!cursor) throw new Error("Subagent message cursor is invalid");
    }
    const first = Math.max(1, Math.min(input.first ?? 200, 500));
    const messages = await prisma.runSubagentMessage.findMany({
      where: { subagentId: subagent.id },
      orderBy: [{ createdAt: "desc" }, { sequence: "desc" }, { id: "desc" }],
      take: first + 1,
      ...(input.before ? { cursor: { id: input.before }, skip: 1 } : {}),
    });
    return {
      events: messages
        .slice(0, first)
        .reverse()
        .flatMap((message) =>
          subagentMessageEvents(message, input.runId, subagent.attemptId),
        ),
      nextCursor: messages.length > first ? messages[first - 1]!.id : null,
    };
  }

  async questions(input: {
    runId: string;
    first?: number | null;
    after?: string | null;
  }) {
    const prisma = await getPrismaClient();
    const first = Math.max(1, Math.min(input.first ?? 100, MAX_LIST_SIZE));
    const where = { runId: input.runId };
    const [rows, totalCount] = await Promise.all([
      prisma.runQuestionBatch.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: first + 1,
        ...(input.after ? { cursor: { id: input.after }, skip: 1 } : {}),
        include: {
          questions: {
            orderBy: { position: "asc" },
            include: { options: { orderBy: { position: "asc" } } },
          },
          answerRevisions: { orderBy: { revision: "asc" } },
          checkpoint: true,
        },
      }),
      prisma.runQuestionBatch.count({ where }),
    ]);
    return {
      items: rows.slice(0, first),
      nextCursor: rows.length > first ? rows[first - 1]!.id : null,
      totalCount,
    };
  }

  async usage(runId: string) {
    const prisma = await getPrismaClient();
    return prisma.agentRun.findUnique({
      where: { id: runId },
      select: {
        inputTokens: true,
        outputTokens: true,
        reasoningTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
        toolCallCount: true,
        estimatedCost: true,
        modelUsage: { orderBy: { model: "asc" } },
        toolCalls: { orderBy: { sequence: "asc" } },
      },
    });
  }

  async linkedItems(runId: string) {
    const prisma = await getPrismaClient();
    const run = await prisma.agentRun.findUnique({
      where: { id: runId },
      select: { sourcePlanId: true, parentRunId: true },
    });
    if (!run) return [];
    return prisma.agentRun.findMany({
      where: {
        OR: [
          {
            id: {
              in: [run.sourcePlanId, run.parentRunId].filter(
                (id): id is string => Boolean(id),
              ),
            },
          },
          { sourcePlanId: runId },
          { parentRunId: runId },
        ],
      },
      orderBy: { createdAt: "asc" },
    });
  }

  async drafts(
    input: {
      search?: string | null;
      archive?: string | null;
      first?: number | null;
      after?: string | null;
    } = {},
  ) {
    const prisma = await getPrismaClient();
    const first = Math.max(1, Math.min(input.first ?? 100, MAX_LIST_SIZE));
    const archive = input.archive?.toUpperCase() ?? "ACTIVE";
    const search = input.search?.trim();
    const where: Prisma.RunDraftWhereInput = {
      ...(archive === "ARCHIVED"
        ? { archivedAt: { not: null } }
        : archive === "ALL"
          ? {}
          : { archivedAt: null }),
      ...(search
        ? {
            OR: [
              { prompt: { contains: search } },
              { jiraIssueKey: { contains: search } },
              { provider: { contains: search } },
              { model: { contains: search } },
            ],
          }
        : {}),
    };
    const [rows, totalCount] = await Promise.all([
      prisma.runDraft.findMany({
        where,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: first + 1,
        ...(input.after ? { cursor: { id: input.after }, skip: 1 } : {}),
        include: { worktree: true, attachments: true },
      }),
      prisma.runDraft.count({ where }),
    ]);
    return {
      items: rows.slice(0, first),
      nextCursor: rows.length > first ? rows[first - 1]!.id : null,
      totalCount,
    };
  }

  async draft(id: string) {
    const prisma = await getPrismaClient();
    return prisma.runDraft.findUnique({
      where: { id },
      include: { worktree: true, attachments: true },
    });
  }

  async questionBatch(id: string) {
    const prisma = await getPrismaClient();
    return prisma.runQuestionBatch.findUnique({
      where: { id },
      include: {
        questions: {
          orderBy: { position: "asc" },
          include: { options: { orderBy: { position: "asc" } } },
        },
        answerRevisions: { orderBy: { revision: "asc" } },
      },
    });
  }

  async saveDraft(input: SaveRunDraftInput) {
    const kind = enumValue(RUN_KINDS, input.kind, "Run kind");
    const provider = enumValue(PROVIDERS, input.provider, "Provider");
    const prompt = requiredText(input.prompt, "Prompt", 200_000);
    const worktree = await this.requireWorktree(input.worktreeId);
    const attachmentIds = [...new Set(input.attachmentIds ?? [])];
    const mcpPresetIds = [...new Set(input.mcpPresetIds ?? [])];
    await this.requireAttachments(attachmentIds, input.id ?? undefined);
    const prisma = await getPrismaClient();
    const id = input.id ?? randomUUID();
    const saved = await prisma.$transaction(async (transaction) => {
      const draft = await transaction.runDraft.upsert({
        where: { id },
        create: {
          id,
          kind,
          worktreeId: worktree.id,
          agentId: worktree.codebase.agentId,
          jiraIssueKey: optionalJiraIssueKey(input.jiraIssueKey),
          provider,
          model: requiredText(input.model, "Model", 200),
          effort: optionalText(input.effort, 100),
          webSearchEnabled: input.webSearchEnabled !== false,
          mcpPresetIdsJson: JSON.stringify(mcpPresetIds),
          prompt,
        },
        update: {
          kind,
          worktreeId: worktree.id,
          agentId: worktree.codebase.agentId,
          jiraIssueKey: optionalJiraIssueKey(input.jiraIssueKey),
          provider,
          model: requiredText(input.model, "Model", 200),
          effort: optionalText(input.effort, 100),
          webSearchEnabled: input.webSearchEnabled !== false,
          mcpPresetIdsJson: JSON.stringify(mcpPresetIds),
          prompt,
        },
      });
      if (attachmentIds.length) {
        await transaction.runAttachment.updateMany({
          where: { id: { in: attachmentIds }, inputId: null },
          data: { draftId: id },
        });
      }
      await transaction.runAttachment.updateMany({
        where: {
          draftId: id,
          ...(attachmentIds.length ? { id: { notIn: attachmentIds } } : {}),
        },
        data: { draftId: null },
      });
      return draft;
    });
    agentEventBus.publish(RUNS_CHANGED_TOPIC, {
      runChanged: { id: saved.id },
    });
    return this.draft(saved.id);
  }

  async create(input: RunConfigurationInput) {
    return this.createInternal(input);
  }

  private async createInternal(
    input: RunConfigurationInput,
    options: { transferLeaseFromRunId?: string } = {},
  ) {
    const kind = enumValue(RUN_KINDS, input.kind, "Run kind");
    const concurrencyLimit = worktreeConcurrencyLimit(
      kind,
      input.worktreeConcurrencyLimit,
    );
    const provider = enumValue(PROVIDERS, input.provider, "Provider");
    const prompt = requiredText(input.prompt, "Prompt", 200_000);
    const model = requiredText(input.model, "Model", 200);
    const worktree = await this.requireWorktree(input.worktreeId, provider);
    await this.diskSpace?.assertWorktreeCanStart(worktree.id);
    const mcp = this.mcpPresetResolver
      ? await this.mcpPresetResolver(kind, [
          ...new Set(input.mcpPresetIds ?? []),
        ])
      : { presetIds: [], toolNames: [] };
    const attachmentIds = [...new Set(input.attachmentIds ?? [])];
    await this.requireAttachments(attachmentIds, input.draftId ?? undefined);

    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const displayNumber = await nextDisplayNumber(transaction, kind);
      const id = randomUUID();
      const firstInputId = randomUUID();
      const sourcePlan = input.sourcePlanId
        ? await transaction.agentRun.findUnique({
            where: { id: input.sourcePlanId },
          })
        : null;
      if (input.sourcePlanId) {
        if (!sourcePlan || sourcePlan.kind !== "PLAN") {
          throw new Error("Source plan was not found");
        }
        if (sourcePlan.status !== "COMPLETED" || !sourcePlan.finalOutput) {
          throw new Error("Only a completed plan with output can be run");
        }
        if (sourcePlan.playedAt)
          throw new Error("This plan has already been run");
      }
      const parent = input.parentRunId
        ? await transaction.agentRun.findUnique({
            where: { id: input.parentRunId },
          })
        : null;
      const transferredLease = options.transferLeaseFromRunId
        ? await transaction.worktreeRunLease.findUnique({
            where: { runId: options.transferLeaseFromRunId },
          })
        : null;
      const transfersSlot = transferredLease?.worktreeId === worktree.id;
      if (options.transferLeaseFromRunId) {
        await transaction.agentRun.update({
          where: { id: options.transferLeaseFromRunId },
          data: {
            status: "CANCELLED",
            phase: "SUPERSEDED_BY_FOLLOW_UP",
            finishedAt: new Date(),
          },
        });
      }

      const run = await transaction.agentRun.create({
        data: {
          id,
          kind,
          displayNumber,
          status: transfersSlot ? "IN_PROGRESS" : "QUEUED",
          phase: transfersSlot ? "QUEUED" : "WAITING_FOR_WORKTREE",
          provider,
          worktreeId: worktree.id,
          repositoryId: worktree.codebase.repository.id,
          agentId: worktree.codebase.agentId,
          jiraIssueKey: optionalJiraIssueKey(input.jiraIssueKey),
          repositoryName: worktree.codebase.repository.name,
          branch: worktree.branch,
          model,
          effort: optionalText(input.effort, 100),
          webSearchEnabled: input.webSearchEnabled !== false,
          mcpPresetIdsJson: JSON.stringify(mcp.presetIds),
          mcpToolNamesJson: JSON.stringify(mcp.toolNames),
          mcpToolSnapshotJson: mcp.snapshot
            ? JSON.stringify(mcp.snapshot)
            : null,
          worktreeConcurrencyLimit: concurrencyLimit,
          workflowRunId: input.workflowRunId ?? null,
          completionNotificationsEnabled:
            input.completionNotificationsEnabled ?? null,
          initialPrompt: prompt,
          sourcePlanId: sourcePlan?.id,
          sourcePlanNumber: sourcePlan?.displayNumber,
          parentRunId: parent?.id,
          parentRunNumber: parent?.displayNumber,
          followUpMode: optionalText(input.followUpMode, 50),
          inputs: {
            create: { id: firstInputId, sequence: 0, kind: "INITIAL", prompt },
          },
        },
      });
      if (sourcePlan) {
        await transaction.agentRun.update({
          where: { id: sourcePlan.id },
          data: { playedAt: new Date(), playedSessionNumber: displayNumber },
        });
      }
      if (transfersSlot) {
        await transaction.worktreeRunLease.update({
          where: { runId: options.transferLeaseFromRunId! },
          data: {
            runId: id,
            purpose: "RUN",
            reservationKey: null,
            acquiredAt: new Date(),
          },
        });
      }
      if (attachmentIds.length) {
        const changed = await transaction.runAttachment.updateMany({
          where: { id: { in: attachmentIds }, inputId: null },
          data: { inputId: firstInputId, draftId: null },
        });
        if (changed.count !== attachmentIds.length) {
          throw new Error("One or more attachments are no longer available");
        }
      }
      if (input.draftId) {
        await transaction.runDraft.deleteMany({ where: { id: input.draftId } });
      }
      const command = await enqueueCommand(transaction, {
        runId: id,
        agentId: worktree.codebase.agentId,
        type: input.sourcePlanId ? "PLAY_PLAN" : "START",
        payload: {
          contextMode: input.contextMode ?? null,
          sourcePlanId: input.sourcePlanId ?? null,
          parentRunId: input.parentRunId ?? null,
          followUpMode: input.followUpMode ?? null,
        },
      });
      return { run, command, transfersSlot };
    });
    publishRun(result.run.id);
    if (options.transferLeaseFromRunId)
      publishRun(options.transferLeaseFromRunId);
    if (result.transfersSlot) {
      publishCommand(result.command, result.run.agentId!);
    }
    await this.promoteQueuedLaneSafely(worktree.id, kind);
    return this.get(result.run.id);
  }

  async playPlan(
    planId: string,
    mcpPresetIds: string[] = [],
    concurrencyLimit?: number | null,
    workflowRunId?: string | null,
    completionNotificationsEnabled?: boolean | null,
  ) {
    const plan = await this.get(planId);
    if (!plan) throw new Error("Plan not found");
    if (plan.playedAt) throw new Error("This plan has already been run");
    if (!plan.worktreeId) throw new Error("Plan worktree is unavailable");
    return this.createInternal({
      kind: "SESSION",
      worktreeId: plan.worktreeId,
      jiraIssueKey: plan.jiraIssueKey,
      provider: plan.provider,
      model: plan.model,
      effort: plan.effort,
      webSearchEnabled: plan.webSearchEnabled,
      prompt: `Implement the following plan:\n\n${plan.finalOutput ?? ""}`,
      sourcePlanId: plan.id,
      parentRunId: plan.id,
      followUpMode: "PLAN_PLAY",
      contextMode: "NATIVE",
      attachmentIds: [],
      mcpPresetIds,
      worktreeConcurrencyLimit: concurrencyLimit,
      workflowRunId,
      completionNotificationsEnabled,
    });
  }

  async followUp(
    sourceId: string,
    input: Omit<RunConfigurationInput, "kind" | "worktreeId" | "parentRunId">,
  ) {
    const source = await this.get(sourceId);
    if (!source || !source.worktreeId) throw new Error("Source run not found");
    const mode = requiredText(
      input.followUpMode ?? "",
      "Follow-up mode",
      50,
    ).toUpperCase();
    if (!["RESUME", "FRESH", "RESEND"].includes(mode)) {
      throw new Error("Follow-up mode is not supported");
    }
    const transfer =
      source.kind === "SESSION" && source.status === "PAUSED"
        ? source.id
        : undefined;
    const attachmentIds =
      mode === "RESEND" && !input.attachmentIds?.length
        ? await cloneRunAttachments(
            source.inputs[0]?.attachments.map(({ id }) => id) ?? [],
          )
        : input.attachmentIds;
    let prompt =
      mode === "RESEND" && !input.prompt.trim()
        ? source.initialPrompt
        : input.prompt;
    if (mode === "RESUME" && input.provider.toUpperCase() !== source.provider) {
      const contextMode =
        input.contextMode?.toUpperCase() === "SUMMARY"
          ? "SUMMARY"
          : "NORMALIZED";
      const context =
        contextMode === "SUMMARY"
          ? source.finalOutput || "No final summary is available."
          : [
              ...source.inputs.map(
                (entry) => `[${entry.kind}]\n${entry.prompt}`,
              ),
              ...(await this.events({ runId: source.id, first: 500 })).map(
                (event) =>
                  `[${event.type}] ${event.summary}${event.detailMarkdown ? `\n${event.detailMarkdown}` : ""}`,
              ),
            ].join("\n\n");
      prompt = [
        "Continue from this normalized visible context. Hidden provider state is not available across providers.",
        context,
        `New request:\n${prompt}`,
      ]
        .join("\n\n")
        .slice(0, 2_000_000);
    }
    return this.createInternal(
      {
        ...input,
        attachmentIds,
        kind: source.kind,
        worktreeId: source.worktreeId,
        jiraIssueKey: input.jiraIssueKey ?? source.jiraIssueKey,
        parentRunId: source.id,
        followUpMode: mode,
        workflowRunId: input.workflowRunId ?? source.workflowRunId,
        prompt,
      },
      { transferLeaseFromRunId: transfer },
    );
  }

  async archive(ids: string[], archived: boolean) {
    const prisma = await getPrismaClient();
    const result = await prisma.agentRun.updateMany({
      where: { id: { in: [...new Set(ids)] } },
      data: { archivedAt: archived ? new Date() : null },
    });
    for (const id of ids) publishRun(id);
    return result.count;
  }

  async archiveDrafts(ids: string[], archived: boolean) {
    const prisma = await getPrismaClient();
    const result = await prisma.runDraft.updateMany({
      where: { id: { in: [...new Set(ids)] } },
      data: { archivedAt: archived ? new Date() : null },
    });
    agentEventBus.publish(RUNS_CHANGED_TOPIC, { runChanged: { id: "drafts" } });
    return result.count;
  }

  async deleteDrafts(ids: string[]) {
    const prisma = await getPrismaClient();
    const attachments = await prisma.runAttachment.findMany({
      where: { draftId: { in: ids } },
      select: { storagePath: true },
    });
    const result = await prisma.runDraft.deleteMany({
      where: { id: { in: [...new Set(ids)] } },
    });
    await removeRunAttachmentFiles(
      attachments.map(({ storagePath }) => storagePath),
    );
    agentEventBus.publish(RUNS_CHANGED_TOPIC, { runChanged: { id: "drafts" } });
    return result.count;
  }

  async deleteRuns(ids: string[]) {
    const result = await this.deleteRunsWithOutcome(ids);
    return result.deletedCount + result.queuedCount;
  }

  async deleteRunsWithOutcome(ids: string[], finishedOnly = false) {
    const eligible = finishedOnly
      ? {
          status: { in: [...TERMINAL_STATUSES] },
          commands: { none: pendingNativeDeletion },
        }
      : {};
    const prisma = await getPrismaClient();
    const runs = await prisma.agentRun.findMany({
      where: { ...eligible, id: { in: [...new Set(ids)] } },
      include: { attempts: true, inputs: { include: { attachments: true } } },
    });
    let deletedCount = 0;
    let queuedCount = 0;
    for (const run of runs) {
      const native = run.attempts.filter(({ nativeId }) => nativeId);
      const requiresAgentCleanup =
        Boolean(run.agentId) &&
        (native.length > 0 || run.status === "IN_PROGRESS");
      if (requiresAgentCleanup) {
        const payload = {
          attempts: native.map(({ id, nativeId }) => ({ id, nativeId })),
          ...(finishedOnly ? { finishedOnly: true } : {}),
        };
        const command = await prisma.$transaction(async (transaction) => {
          if (finishedOnly) await requireSettledExecution(transaction, run.id);
          await transaction.agentRun.update({
            where: { ...eligible, id: run.id },
            data: { phase: "DELETE_REQUESTED" },
          });
          await transaction.runQuestionBatch.updateMany({
            where: { runId: run.id, status: "PENDING" },
            data: { status: "SUPERSEDED", supersededAt: new Date() },
          });
          const idempotencyKey = `${run.id}:delete-native`;
          const existing = await transaction.runCommand.findUnique({
            where: { idempotencyKey },
            include: runCommandInclude,
          });
          if (existing?.status === "FAILED") {
            return transaction.runCommand.update({
              where: { id: existing.id },
              data: {
                status: "QUEUED",
                payloadJson: JSON.stringify(payload),
                error: null,
                claimedAt: null,
                finishedAt: null,
              },
              include: runCommandInclude,
            });
          }
          if (
            finishedOnly &&
            existing?.status === "SUCCEEDED" &&
            requiresFinishedRun(existing)
          ) {
            // Older servers could commit the acknowledgement before removing the
            // run. Have the agent recheck native activity under a fresh command ID.
            await transaction.runCommand.update({
              where: { id: existing.id },
              data: { idempotencyKey: `${idempotencyKey}:${existing.id}` },
            });
          } else if (existing) return existing;
          return enqueueCommand(transaction, {
            runId: run.id,
            agentId: run.agentId!,
            type: "DELETE_NATIVE",
            payload,
            idempotencyKey,
          });
        });
        if (command.status === "QUEUED") publishCommand(command, run.agentId!);
        queuedCount += 1;
      } else {
        const paths = run.inputs.flatMap((entry) =>
          entry.attachments.map(({ storagePath }) => storagePath),
        );
        if (finishedOnly) {
          await prisma.$transaction(async (transaction) => {
            await requireSettledExecution(transaction, run.id);
            await transaction.agentRun.delete({
              where: { ...eligible, id: run.id },
            });
          });
        } else {
          await prisma.agentRun.delete({ where: { id: run.id } });
        }
        deletedCount += 1;
        await removeRunAttachmentFiles(paths);
      }
      publishRun(run.id);
      if (run.worktreeId && (run.kind === "PLAN" || run.kind === "SESSION")) {
        await this.promoteQueuedLaneSafely(run.worktreeId, run.kind);
      }
    }
    return { deletedCount, queuedCount };
  }

  async lifecycle(
    runId: string,
    type: "PAUSE" | "CONTINUE" | "CANCEL",
    reviewed?: { status: string; phase: string; updatedAt: Date },
  ) {
    const prisma = await getPrismaClient();
    if (type === "CONTINUE") {
      const resumable = await prisma.agentRun.findUnique({
        where: { id: runId },
        select: { worktreeId: true },
      });
      if (resumable?.worktreeId) {
        await this.diskSpace?.assertWorktreeCanStart(resumable.worktreeId);
      }
    }
    const result = await prisma.$transaction(async (transaction) => {
      const run = await transaction.agentRun.findUnique({
        where: { id: runId },
      });
      if (!run || !run.agentId) throw new Error("Run not found");
      if (run.origin !== "MANAGED")
        throw new Error("Imported runs are read-only");
      // A confirmed App Intent must not silently supersede a question
      // that arrived after the preview. Check inside the command transaction.
      if (
        reviewed &&
        (run.status !== reviewed.status ||
          run.phase !== reviewed.phase ||
          run.updatedAt.getTime() !== reviewed.updatedAt.getTime() ||
          (type !== "CANCEL" &&
            (await transaction.runQuestionBatch.count({
              where: { runId, status: "PENDING" },
            })) > 0))
      )
        throw new Error("Run changed after confirmation");
      if (type !== "CONTINUE") {
        await transaction.runQuestionBatch.updateMany({
          where: { runId, status: "PENDING" },
          data: { status: "SUPERSEDED", supersededAt: new Date() },
        });
      }
      if (type === "CANCEL" && run.status === "CANCELLED") {
        return { run, command: null };
      }
      if (TERMINAL_STATUSES.has(run.status))
        throw new Error("Run is already finished");
      if (type === "CANCEL" && run.status === "QUEUED") {
        const finishedAt = new Date();
        const cancelled = await transaction.agentRun.update({
          where: { id: runId },
          data: { status: "CANCELLED", phase: "CANCELLED", finishedAt },
        });
        await transaction.runCommand.updateMany({
          where: { runId, status: "QUEUED" },
          data: {
            status: "CANCELLED",
            error: "Run was cancelled before it started",
            finishedAt,
          },
        });
        await transaction.worktreeRunLease.deleteMany({ where: { runId } });
        return { run: cancelled, command: null };
      }
      if (type === "PAUSE" && run.status !== "IN_PROGRESS") {
        throw new Error("Only an in-progress run can be paused");
      }
      if (type === "CONTINUE" && run.status !== "PAUSED") {
        throw new Error("Only a paused run can continue");
      }
      if (type === "PAUSE" && run.phase === "PAUSE_REQUESTED") {
        return { run, command: null };
      }
      if (type === "CANCEL") {
        const finishedAt = new Date();
        const cancelled = await transaction.agentRun.update({
          where: { id: runId },
          data: { status: "CANCELLED", phase: "CANCELLED", finishedAt },
        });
        await transaction.runAttempt.updateMany({
          where: {
            runId,
            status: { notIn: ["PAUSED", "COMPLETED", "CANCELLED", "FAILED"] },
          },
          data: { status: "CANCELLED", finishedAt },
        });
        await transaction.worktreeRunLease.deleteMany({ where: { runId } });
        if (run.phase === "CANCEL_REQUESTED") {
          return { run: cancelled, command: null };
        }
        const command = await enqueueCommand(transaction, {
          runId,
          agentId: run.agentId,
          type,
        });
        return { run: cancelled, command };
      }
      await transaction.agentRun.update({
        where: { id: runId },
        data:
          type === "CONTINUE"
            ? { status: "IN_PROGRESS", phase: "QUEUED", finishedAt: null }
            : { phase: "PAUSE_REQUESTED" },
      });
      const command = await enqueueCommand(transaction, {
        runId,
        agentId: run.agentId,
        type,
        payload:
          type === "CONTINUE"
            ? { prompt: "Continue from where you stopped." }
            : {},
      });
      return { run, command };
    });
    publishRun(runId);
    if (result.command) publishCommand(result.command, result.run.agentId!);
    if (
      type === "CANCEL" &&
      result.run.worktreeId &&
      (result.run.kind === "PLAN" || result.run.kind === "SESSION")
    ) {
      await this.promoteQueuedLaneSafely(
        result.run.worktreeId,
        result.run.kind,
      );
    }
    return this.get(runId);
  }

  async steer(
    runId: string,
    promptValue: string,
    attachmentIds: string[] = [],
  ) {
    const prompt = requiredText(promptValue, "Steering prompt", 200_000);
    await this.requireAttachments(attachmentIds);
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const run = await transaction.agentRun.findUnique({
        where: { id: runId },
      });
      if (!run?.agentId || run.origin !== "MANAGED")
        throw new Error("Run not found");
      if (run.status !== "IN_PROGRESS")
        throw new Error("Run is not in progress");
      const last = await transaction.runInput.findFirst({
        where: { runId },
        orderBy: { sequence: "desc" },
      });
      const inputId = randomUUID();
      await transaction.runInput.create({
        data: {
          id: inputId,
          runId,
          sequence: (last?.sequence ?? -1) + 1,
          kind: "STEERING",
          prompt,
        },
      });
      if (attachmentIds.length) {
        await transaction.runAttachment.updateMany({
          where: { id: { in: attachmentIds }, inputId: null, draftId: null },
          data: { inputId },
        });
      }
      const pending = await transaction.runQuestionBatch.count({
        where: { runId, status: "PENDING" },
      });
      const command = await enqueueCommand(transaction, {
        runId,
        agentId: run.agentId,
        type: "STEER",
        payload: { inputId, queuedBehindQuestion: pending > 0 },
      });
      return { run, command };
    });
    publishRun(runId);
    publishCommand(result.command, result.run.agentId!);
    return this.get(runId);
  }

  async answerQuestion(batchId: string, answers: unknown) {
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const batch = await transaction.runQuestionBatch.findUnique({
        where: { id: batchId },
        include: {
          run: true,
          answerRevisions: true,
          questions: { orderBy: { position: "asc" } },
        },
      });
      if (
        !batch?.runId ||
        !batch.run?.agentId ||
        batch.run.origin !== "MANAGED"
      ) {
        throw new Error("Question batch not found");
      }
      if (batch.status !== "PENDING")
        throw new Error("Question was already answered");
      if (
        batch.run.status !== "IN_PROGRESS" ||
        ["PAUSE_REQUESTED", "CANCEL_REQUESTED", "DELETE_REQUESTED"].includes(
          batch.run.phase,
        )
      ) {
        throw new Error("Run is not active");
      }
      const revision = batch.answerRevisions.length;
      const fields = batch.questions
        .filter((question) => question.fieldJson)
        .map((question) =>
          parseRunQuestionField(JSON.parse(question.fieldJson!)),
        );
      if (fields.length)
        answers = Object.fromEntries(
          Object.entries(runFormAnswers(fields, answers)).map(
            ([key, value]) => [key, { value }],
          ),
        );
      await transaction.runAnswerRevision.create({
        data: {
          id: randomUUID(),
          batchId,
          revision,
          answersJson: JSON.stringify(answers),
        },
      });
      await transaction.runQuestionBatch.update({
        where: { id: batchId },
        data: { status: "ANSWERED", answeredAt: new Date(), error: null },
      });
      await transaction.agentRun.update({
        where: { id: batch.runId },
        data: { phase: "RUNNING" },
      });
      const command = await enqueueCommand(transaction, {
        runId: batch.runId,
        agentId: batch.run.agentId,
        type: "ANSWER",
        payload: { batchId, nativeRequestId: batch.nativeRequestId, answers },
      });
      return {
        batch,
        command,
        sourceRunId: batch.runId,
        sourceAgentId: batch.run.agentId,
      };
    });
    publishRun(result.sourceRunId);
    agentEventBus.publish(runQuestionTopic(result.sourceRunId), {
      runQuestionChanged: { id: batchId, runId: result.sourceRunId },
    });
    publishCommand(result.command, result.sourceAgentId);
    return this.get(result.sourceRunId);
  }

  async cancelQuestion(batchId: string) {
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const batch = await transaction.runQuestionBatch.findUnique({
        where: { id: batchId },
        include: { run: true, questions: true },
      });
      if (
        !batch?.run?.agentId ||
        batch.run.origin !== "MANAGED" ||
        batch.run.provider !== "OPENCODE" ||
        batch.status !== "PENDING" ||
        !batch.nativeRequestId ||
        !batch.questions.some((question) => question.fieldJson)
      )
        throw new Error("Native form is not pending");
      if (
        batch.run.status !== "IN_PROGRESS" ||
        ["PAUSE_REQUESTED", "CANCEL_REQUESTED", "DELETE_REQUESTED"].includes(
          batch.run.phase,
        )
      )
        throw new Error("Run is not active");
      const command = await enqueueCommand(transaction, {
        runId: batch.run.id,
        agentId: batch.run.agentId,
        type: "CANCEL_QUESTION",
        payload: { batchId, nativeRequestId: batch.nativeRequestId },
      });
      return { run: batch.run, command };
    });
    publishCommand(result.command, result.run.agentId!);
    return this.get(result.run.id);
  }

  async resolveQuestion(
    agentId: string,
    runId: string,
    nativeRequestId: string,
    input: { status: string; answers?: unknown; error?: string | null },
  ) {
    if (!["ANSWERED", "CANCELLED", "PENDING"].includes(input.status))
      throw new Error("Invalid question resolution");
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const batch = await transaction.runQuestionBatch.findUnique({
        where: { runId_nativeRequestId: { runId, nativeRequestId } },
        include: {
          run: true,
          answerRevisions: { orderBy: { revision: "asc" } },
        },
      });
      if (!batch || batch.run?.agentId !== agentId)
        throw new Error("Question not found for this agent");
      if (
        ["SUPERSEDED", "CANCELLED"].includes(batch.status) ||
        batch.run.status !== "IN_PROGRESS"
      )
        return batch;
      // Reconciliation can observe the same native reply through events and polling.
      const nativeAnswers =
        input.answers === undefined ? undefined : JSON.stringify(input.answers);
      const latest = batch.answerRevisions.at(-1);
      if (
        input.status === "ANSWERED" &&
        (batch.status === "PENDING" ||
          (nativeAnswers !== undefined &&
            (!latest ||
              !isDeepStrictEqual(
                JSON.parse(latest.answersJson),
                input.answers,
              ))))
      ) {
        if (latest)
          await transaction.runAnswerRevision.updateMany({
            where: { batchId: batch.id, supersededAt: null },
            data: { supersededAt: new Date() },
          });
        await transaction.runAnswerRevision.create({
          data: {
            id: randomUUID(),
            batchId: batch.id,
            revision: batch.answerRevisions.length,
            answersJson: nativeAnswers ?? "{}",
          },
        });
      }
      if (input.status === "PENDING")
        await transaction.runAnswerRevision.updateMany({
          where: { batchId: batch.id, supersededAt: null },
          data: { supersededAt: new Date() },
        });
      const updated = await transaction.runQuestionBatch.update({
        where: { id: batch.id },
        data: {
          status: input.status,
          answeredAt:
            input.status === "ANSWERED"
              ? (batch.answeredAt ?? new Date())
              : null,
          error: optionalText(input.error, 20_000),
        },
      });
      const remaining = await transaction.runQuestionBatch.count({
        where: { runId, status: "PENDING" },
      });
      await transaction.agentRun.update({
        where: { id: runId },
        data: {
          phase: remaining ? "WAITING_FOR_ANSWER" : "RUNNING",
          error: optionalText(input.error, 20_000),
        },
      });
      return updated;
    });
    publishRun(runId);
    agentEventBus.publish(runQuestionTopic(runId), {
      runQuestionChanged: { id: result.id, runId },
    });
    return result;
  }

  async prepareAnswerRevision(batchId: string) {
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const batch = await transaction.runQuestionBatch.findUnique({
        where: { id: batchId },
        include: { run: true, checkpoint: true },
      });
      if (
        !batch?.runId ||
        !batch.run?.agentId ||
        !batch.run.worktreeId ||
        batch.run.origin !== "MANAGED" ||
        batch.status !== "ANSWERED" ||
        batch.supersededAt
      ) {
        throw new Error("This answer cannot be edited");
      }
      if (!batch.checkpoint?.refName || !batch.checkpoint.worktreeTree) {
        throw new Error("The checkpoint before this question is unavailable");
      }
      if (batch.run.kind === "SESSION") {
        const now = new Date();
        await transaction.worktreeAdmissionLane.upsert({
          where: { worktreeId: batch.run.worktreeId },
          create: { worktreeId: batch.run.worktreeId },
          update: { updatedAt: now },
        });
        await transaction.worktreeRunLease.deleteMany({
          where: {
            worktreeId: batch.run.worktreeId,
            purpose: { not: ANSWER_REVISION_LEASE_PURPOSE },
            run: { status: { in: [...TERMINAL_STATUSES] } },
          },
        });
        await transaction.worktreeWorkflowLease.deleteMany({
          where: {
            worktreeId: batch.run.worktreeId,
            workflowRun: {
              status: { in: ["SUCCEEDED", "FAILED", "CANCELLED"] },
            },
          },
        });
        const lease = await transaction.worktreeRunLease.findUnique({
          where: { runId: batch.runId },
        });
        const [exclusiveLease, exclusiveBarrier, competingLease] =
          await Promise.all([
            transaction.worktreeWorkflowLease.findUnique({
              where: { worktreeId: batch.run.worktreeId },
            }),
            transaction.workflowRun.findFirst({
              where: {
                worktreeId: batch.run.worktreeId,
                status: "QUEUED",
                parentRunId: null,
                worktreeConcurrency: "EXCLUSIVE",
              },
              select: { id: true },
            }),
            lease
              ? null
              : transaction.worktreeRunLease.findFirst({
                  where: {
                    worktreeId: batch.run.worktreeId,
                    run: { kind: batch.run.kind },
                  },
                }),
          ]);
        if (exclusiveLease || exclusiveBarrier || competingLease) {
          throw new Error("Another Session owns this worktree");
        }
        if (lease) {
          await transaction.worktreeRunLease.update({
            where: { runId: batch.runId },
            data: {
              purpose: ANSWER_REVISION_LEASE_PURPOSE,
              reservationKey: batchId,
            },
          });
        } else {
          await transaction.worktreeRunLease.create({
            data: {
              id: randomUUID(),
              worktreeId: batch.run.worktreeId,
              runId: batch.runId,
              purpose: ANSWER_REVISION_LEASE_PURPOSE,
              reservationKey: batchId,
            },
          });
        }
      }
      /**
       * Preparing a revision only computes the rollback preview the editor
       * shows; the reader may close it without revising. The run's own phase
       * therefore stays where it was, and only `reviseAnswer` — the button
       * that actually starts the replacement Session — moves it.
       */
      await transaction.runQuestionBatch.update({
        where: { id: batchId },
        data: {
          revisionPreparedAt: null,
          rollbackPatch: null,
          pushedCommitWarning: null,
        },
      });
      const command = await enqueueCommand(transaction, {
        runId: batch.runId,
        agentId: batch.run.agentId,
        type: "PREPARE_ANSWER_REVISION",
        payload: { batchId, checkpoint: batch.checkpoint },
      });
      return {
        batch,
        command,
        sourceRunId: batch.runId,
        sourceAgentId: batch.run.agentId,
      };
    });
    publishRun(result.sourceRunId);
    publishCommand(result.command, result.sourceAgentId);
    return this.get(result.sourceRunId);
  }

  async reviseAnswer(
    batchId: string,
    answers: unknown,
    stash: boolean,
    rollback = true,
  ) {
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const batch = await transaction.runQuestionBatch.findUnique({
        where: { id: batchId },
        include: {
          checkpoint: true,
          questions: { orderBy: { position: "asc" } },
          answerRevisions: true,
          run: {
            include: {
              inputs: { orderBy: { sequence: "asc" } },
              events: { orderBy: { sequence: "asc" } },
            },
          },
        },
      });
      if (
        !batch?.runId ||
        !batch.run?.agentId ||
        !batch.run.worktreeId ||
        batch.run.origin !== "MANAGED" ||
        batch.status !== "ANSWERED" ||
        !batch.revisionPreparedAt ||
        !batch.checkpoint?.refName
      ) {
        throw new Error("The answer revision is not ready");
      }
      const lease = await transaction.worktreeRunLease.findUnique({
        where: { runId: batch.runId },
      });
      const transfersSlot = lease?.worktreeId === batch.run.worktreeId;
      const revisionId = randomUUID();
      const revision = batch.answerRevisions.length;
      const fields = batch.questions
        .filter((question) => question.fieldJson)
        .map((question) =>
          parseRunQuestionField(JSON.parse(question.fieldJson!)),
        );
      if (fields.length)
        answers = Object.fromEntries(
          Object.entries(runFormAnswers(fields, answers)).map(
            ([key, value]) => [key, { value }],
          ),
        );
      await transaction.runAnswerRevision.create({
        data: {
          id: revisionId,
          batchId,
          revision,
          answersJson: JSON.stringify(answers),
        },
      });
      const previousInputs = batch.run.inputs
        .map((input) => `${input.kind}:\n${input.prompt}`)
        .join("\n\n");
      const transcript = batch.run.events
        .filter((event) =>
          batch.eventSequence === null
            ? event.createdAt <= batch.createdAt
            : event.sequence <= batch.eventSequence,
        )
        .map(
          (event) =>
            `[${event.type}] ${event.summary}${event.detailMarkdown ? `\n${event.detailMarkdown}` : ""}`,
        )
        .join("\n\n");
      const revisedPrompt = [
        "Continue from the linked Session at the question below using the revised answer. Treat the visible transcript as context; hidden provider state from the previous Session is unavailable.",
        previousInputs,
        transcript,
        `Questions:\n${batch.questions.map((question) => `- ${question.prompt}`).join("\n")}`,
        `Revised answer:\n${JSON.stringify(answers, null, 2)}`,
      ]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 2_000_000);
      const displayNumber = await nextDisplayNumber(transaction, "SESSION");
      const runId = randomUUID();
      const inputId = randomUUID();
      const now = new Date();
      const run = await transaction.agentRun.create({
        data: {
          id: runId,
          kind: "SESSION",
          displayNumber,
          status: transfersSlot ? "IN_PROGRESS" : "QUEUED",
          phase: transfersSlot
            ? "ANSWER_REVISION_QUEUED"
            : "WAITING_FOR_WORKTREE",
          provider: batch.run.provider,
          worktreeId: batch.run.worktreeId,
          repositoryId: batch.run.repositoryId,
          agentId: batch.run.agentId,
          jiraIssueKey: batch.run.jiraIssueKey,
          repositoryName: batch.run.repositoryName,
          branch: batch.run.branch,
          model: batch.run.model,
          effort: batch.run.effort,
          webSearchEnabled: batch.run.webSearchEnabled,
          workflowRunId: batch.run.workflowRunId,
          completionNotificationsEnabled:
            batch.run.completionNotificationsEnabled,
          worktreeConcurrencyLimit:
            batch.run.kind === "SESSION"
              ? batch.run.worktreeConcurrencyLimit
              : worktreeConcurrencyLimit("SESSION", undefined),
          initialPrompt: revisedPrompt,
          parentRunId: batch.runId,
          parentRunNumber: batch.run.displayNumber,
          followUpMode: "ANSWER_REVISION",
          inputs: {
            create: {
              id: inputId,
              sequence: 0,
              kind: "ANSWER_REVISION",
              prompt: revisedPrompt,
            },
          },
        },
      });
      if (transfersSlot) {
        await transaction.worktreeRunLease.update({
          where: { runId: batch.runId },
          data: {
            runId,
            purpose: "RUN",
            reservationKey: null,
            acquiredAt: new Date(),
          },
        });
      }
      await transaction.agentRun.update({
        where: { id: batch.runId },
        data: {
          status: "CANCELLED",
          phase: "SUPERSEDED_BY_ANSWER_REVISION",
          finishedAt: now,
        },
      });
      const command = await enqueueCommand(transaction, {
        runId,
        agentId: batch.run.agentId,
        type: "REVISE_ANSWER",
        payload: {
          batchId,
          revisionId,
          inputId,
          stash: Boolean(stash),
          rollback,
          checkpoint: batch.checkpoint,
        },
      });
      return {
        batch,
        run,
        command,
        sourceRunId: batch.runId,
        sourceAgentId: batch.run.agentId,
        transfersSlot,
      };
    });
    publishRun(result.sourceRunId);
    publishRun(result.run.id);
    if (result.transfersSlot) {
      publishCommand(result.command, result.sourceAgentId);
    }
    await this.promoteQueuedLaneSafely(result.run.worktreeId!, "SESSION");
    return this.get(result.run.id);
  }

  async pendingCommands(agentId: string) {
    await this.reconcileQueuedRuns(agentId);
    const prisma = await getPrismaClient();
    const retained = await prisma.operationHolder.findMany({
      where: {
        ownerKind: "AGENT_RUN",
        state: { in: ["HELD", "RELEASING"] },
        resources: { some: { agentId } },
      },
      select: { ownerId: true },
    });
    return prisma.runCommand.findMany({
      where: {
        agentId,
        OR: [
          { status: "RUNNING" },
          { id: { in: retained.map((holder) => holder.ownerId) } },
          { status: "QUEUED", run: { status: { not: "QUEUED" } } },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { sequence: "asc" }],
      take: 200,
      include: runCommandInclude,
    });
  }

  async claimCommand(
    agentId: string,
    commandId: string,
    executionToken?: string | null,
  ) {
    const prisma = await getPrismaClient();
    const queued = await prisma.runCommand.findUnique({
      where: { id: commandId },
      select: {
        agentId: true,
        status: true,
        type: true,
        run: {
          select: { worktreeId: true, status: true, kind: true, origin: true },
        },
      },
    });
    if (!queued || queued.agentId !== agentId) {
      throw new Error("Run command not found");
    }
    if (
      queued.status === "QUEUED" &&
      queued.run.status === "QUEUED" &&
      new Set(["START", "PLAY_PLAN", "CONTINUE", "REVISE_ANSWER"]).has(
        queued.type,
      )
    ) {
      throw new Error("Run command is waiting for the worktree");
    }
    if (queued.status === "QUEUED" && queued.run.worktreeId) {
      await this.diskSpace?.assertWorktreeCanStart(queued.run.worktreeId);
    }
    const token = executionToken?.trim() || `run:${agentId}:${commandId}`;
    let recovering = false;
    await prisma.$transaction(async (transaction) => {
      const current = await transaction.runCommand.findUnique({
        where: { id: commandId },
        include: { run: true },
      });
      if (!current || current.agentId !== agentId)
        throw new Error("Run command not found");
      if (
        current.status === "QUEUED" &&
        current.run.status === "QUEUED" &&
        SOURCE_EXECUTION_COMMANDS.has(current.type)
      )
        throw new ResourceBusyError("Run command is waiting for the worktree");
      if (
        current.run.kind === "SESSION" &&
        current.run.origin === "MANAGED" &&
        current.run.worktreeId &&
        SOURCE_EXECUTION_COMMANDS.has(current.type)
      ) {
        if (current.status === "QUEUED" && !executionToken?.trim()) {
          const agent = await transaction.agent.findUnique({
            where: { id: agentId },
            select: { capabilitiesJson: true },
          });
          if (
            agent &&
            agentCapabilities(agent).includes(OPERATION_RESOURCES_CAPABILITY)
          )
            throw new Error(
              "An execution token is required for managed Session commands; update the control agent.",
            );
        }
        const worktree = await transaction.worktree.findUnique({
          where: { id: current.run.worktreeId },
        });
        if (!worktree) throw new Error("Run worktree is unavailable");
        const existing = await transaction.operationHolder.findUnique({
          where: {
            ownerKind_ownerId: { ownerKind: "AGENT_RUN", ownerId: commandId },
          },
        });
        recovering = Boolean(
          existing &&
          ["HELD", "RELEASING"].includes(existing.state) &&
          current.status !== "QUEUED",
        );
        if (!recovering) {
          const cleanup = await transaction.runCommand.findUnique({
            where: { idempotencyKey: `${current.runId}:delete-native` },
            select: { type: true, payloadJson: true, status: true },
          });
          if (
            cleanup &&
            pendingNativeDeletion.status.in.includes(cleanup.status) &&
            requiresFinishedRun(cleanup)
          )
            throw new ResourceBusyError(
              "Run command is waiting for history cleanup",
            );
        }
        await admitOperation(
          transaction,
          "AGENT_RUN",
          commandId,
          {
            version: 1,
            resources: [
              {
                kind: "WORKTREE",
                key: `${agentId}:build-stability:${worktree.gitDirectory}`,
                mode: "READ",
                agentId,
                codebaseId: worktree.codebaseId,
              },
            ],
          },
          token,
        );
      }
      if (!recovering && !["QUEUED", "RUNNING"].includes(current.status))
        throw new Error("Run command cannot be claimed");
      const changed = await transaction.runCommand.updateMany({
        where: { id: commandId, agentId, status: "QUEUED" },
        data: { status: "RUNNING", claimedAt: new Date() },
      });
      if (current.status === "QUEUED" && changed.count !== 1)
        throw new ResourceBusyError(
          "Run command changed before execution admission",
        );
    });
    const command = await prisma.runCommand.findUnique({
      where: { id: commandId },
      include: runCommandInclude,
    });
    if (!command || command.agentId !== agentId)
      throw new Error("Run command not found");
    if (command.status !== "RUNNING" && !recovering)
      throw new Error("Run command cannot be claimed");
    // An offline agent may claim this much later. An imported native session
    // can resume in the meantime and be reported by history sync.
    if (requiresFinishedRun(command)) {
      const retained = await runsWithRetainedExecutions(prisma, [
        command.runId,
      ]);
      const error = retained.size
        ? retainedRunCleanupError
        : resumedRunCleanupError;
      if (retained.size || !TERMINAL_STATUSES.has(command.run.status)) {
        await prisma.runCommand.updateMany({
          where: { id: commandId, status: "RUNNING" },
          data: { status: "FAILED", error, finishedAt: new Date() },
        });
        publishRun(command.runId);
        throw new Error(error);
      }
      // Older agents reject this command type and cannot execute their
      // unconditional delete for a previously queued age-based cleanup.
      return { ...command, type: DELETE_FINISHED_NATIVE_COMMAND };
    }
    return command;
  }

  async completeCommand(
    agentId: string,
    commandId: string,
    status: string,
    error?: string | null,
    executionToken?: string | null,
  ) {
    const prisma = await getPrismaClient();
    const command = await prisma.runCommand.findUnique({
      where: { id: commandId },
      include: {
        run: { select: { worktreeId: true, kind: true, origin: true } },
      },
    });
    if (!command || command.agentId !== agentId)
      throw new Error("Run command not found");
    const ownsSource =
      command.run.kind === "SESSION" &&
      command.run.origin === "MANAGED" &&
      SOURCE_EXECUTION_COMMANDS.has(command.type);
    const token = executionToken?.trim() || `run:${agentId}:${commandId}`;
    if (ownsSource) {
      const holder = await prisma.operationHolder.findUnique({
        where: {
          ownerKind_ownerId: { ownerKind: "AGENT_RUN", ownerId: commandId },
        },
      });
      if (holder?.executionToken && holder.executionToken !== token)
        throw new ResourceBusyError(
          "Run execution token does not match its owner",
        );
    }
    const finishedCleanup =
      status === "SUCCEEDED" && requiresFinishedRun(command)
        ? await prisma.$transaction((transaction) =>
            completeFinishedNativeDeletion(transaction, commandId),
          )
        : null;
    const updated =
      finishedCleanup?.command ??
      (await prisma.runCommand.update({
        where: { id: commandId },
        data: {
          status: status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
          error: optionalText(error, 20_000),
          finishedAt: new Date(),
        },
      }));
    if (finishedCleanup) {
      await removeRunAttachmentFiles(finishedCleanup.paths);
    } else if (
      updated.type === "DELETE_NATIVE" &&
      updated.status === "SUCCEEDED"
    ) {
      const run = await prisma.agentRun.findUnique({
        where: { id: updated.runId },
        include: { inputs: { include: { attachments: true } } },
      });
      if (run) {
        const paths = run.inputs.flatMap((entry) =>
          entry.attachments.map(({ storagePath }) => storagePath),
        );
        await prisma.agentRun.delete({ where: { id: run.id } });
        await removeRunAttachmentFiles(paths);
      }
    } else if (updated.status === "FAILED") {
      if (updated.type === "PREPARE_ANSWER_REVISION") {
        await prisma.worktreeRunLease.deleteMany({
          where: {
            runId: updated.runId,
            purpose: ANSWER_REVISION_LEASE_PURPOSE,
          },
        });
      }
      const rejectedAnswer =
        updated.type === "ANSWER" &&
        (await prisma.runQuestionBatch.count({
          where: { runId: updated.runId, status: "PENDING" },
        }));
      await prisma.agentRun.updateMany({
        where: {
          id: updated.runId,
          status: { notIn: [...TERMINAL_STATUSES] },
        },
        data: {
          error: updated.error,
          phase: rejectedAnswer
            ? "WAITING_FOR_ANSWER"
            : `${updated.type}_FAILED`,
          ...(["START", "PLAY_PLAN", "CONTINUE"].includes(updated.type)
            ? { status: "FAILED", finishedAt: new Date() }
            : {}),
          ...(["PREPARE_ANSWER_REVISION", "REVISE_ANSWER"].includes(
            updated.type,
          )
            ? { status: "PAUSED", finishedAt: null }
            : {}),
        },
      });
      if (["START", "PLAY_PLAN", "CONTINUE"].includes(updated.type)) {
        await prisma.worktreeRunLease.deleteMany({
          where: { runId: updated.runId },
        });
      }
    } else if (["PAUSE", "CANCEL"].includes(updated.type)) {
      const terminal = updated.type === "CANCEL";
      await prisma.agentRun.updateMany({
        where: {
          id: updated.runId,
          status: { notIn: [...TERMINAL_STATUSES] },
        },
        data: {
          status: terminal ? "CANCELLED" : "PAUSED",
          phase: terminal ? "CANCELLED" : "PAUSED",
          finishedAt: terminal ? new Date() : null,
        },
      });
      if (terminal) {
        await prisma.worktreeRunLease.deleteMany({
          where: { runId: updated.runId },
        });
      }
    }
    // A startup acknowledgement without provider cleanup proof must retain
    // source stability until the execution has actually been stopped.
    if (ownsSource && !updated.error?.startsWith("Control agent restarted"))
      await releaseOperation("AGENT_RUN", commandId, token);
    publishRun(updated.runId);
    if (
      command.run.worktreeId &&
      (command.run.kind === "PLAN" || command.run.kind === "SESSION")
    ) {
      await this.promoteQueuedLaneSafely(
        command.run.worktreeId,
        command.run.kind,
      );
    }
    return updated;
  }

  async beginAttempt(agentId: string, runId: string, nativeId?: string | null) {
    const prisma = await getPrismaClient();
    const run = await prisma.agentRun.findUnique({
      where: { id: runId },
      include: { attempts: true },
    });
    if (!run || run.agentId !== agentId)
      throw new Error("Run not found for this agent");
    if (run.status === "QUEUED")
      throw new Error("Run is waiting for the worktree");
    if (TERMINAL_STATUSES.has(run.status))
      throw new Error("Run is already finished");
    const generation = run.attempts.length;
    const attempt = await prisma.runAttempt.create({
      data: {
        id: randomUUID(),
        runId,
        generation,
        nativeId: nativeId || null,
        nativeKey: nativeId ? `${agentId}:${run.provider}:${nativeId}` : null,
        status: "RUNNING",
      },
    });
    await prisma.agentRun.update({
      where: { id: runId },
      data: { phase: "RUNNING", startedAt: run.startedAt ?? new Date() },
    });
    publishRun(runId);
    return attempt;
  }

  async updateAttemptNativeId(
    agentId: string,
    attemptId: string,
    nativeId: string,
    providerVersion?: string | null,
    sessionInfo?: RunSessionInfo | null,
  ) {
    const prisma = await getPrismaClient();
    const updated = await prisma.$transaction(async (transaction) => {
      const attempt = await transaction.runAttempt.findUnique({
        where: { id: attemptId },
        include: { run: true },
      });
      if (!attempt || attempt.run.agentId !== agentId)
        throw new Error("Attempt not found");
      const nativeKey = `${agentId}:${attempt.run.provider}:${nativeId}`;
      const owner = await transaction.runAttempt.findUnique({
        where: { nativeKey },
      });
      if (owner && owner.id !== attemptId) {
        if (owner.runId !== attempt.runId) {
          throw new Error("Native provider session belongs to another run");
        }
        await transaction.runAttempt.update({
          where: { id: owner.id },
          data: { nativeKey: null },
        });
      }
      const result = await transaction.runAttempt.update({
        where: { id: attemptId },
        data: {
          nativeId,
          nativeKey,
          ...(sessionInfo
            ? {
                rawMetadataJson: JSON.stringify(
                  mergeRunSessionInfo(attempt.rawMetadataJson, sessionInfo),
                ),
              }
            : {}),
        },
      });
      if (providerVersion) {
        await transaction.agentRun.update({
          where: { id: attempt.runId },
          data: { providerVersion },
        });
      }
      return result;
    });
    publishRun(updated.runId);
    return updated;
  }

  async appendEvents(
    agentId: string,
    runId: string,
    attemptId: string | null,
    events: RunEventInput[],
  ) {
    const prisma = await getPrismaClient();
    const run = await prisma.agentRun.findUnique({ where: { id: runId } });
    if (!run || run.agentId !== agentId)
      throw new Error("Run not found for this agent");
    const eventRows = events.slice(0, 500).map((event) => {
      const summary = requiredText(event.summary, "Event summary", 2_000);
      return {
        id: event.id,
        runId,
        attemptId,
        sequence: event.sequence,
        type: requiredText(event.type, "Event type", 100).toUpperCase(),
        summary,
        searchText: optionalText(event.searchText, 100_000) ?? summary,
        detailMarkdown: optionalText(event.detailMarkdown, 500_000),
        rawJson: event.raw === undefined ? null : JSON.stringify(event.raw),
        createdAt: parseDate(event.createdAt),
      };
    });
    if (!eventRows.length) return [];
    // Persist the batch with a fixed number of round-trips instead of an
    // upsert per event followed by a full recount: streaming providers can
    // emit hundreds of events per flush, which the previous per-row loop did
    // not scale to.
    const saved = await prisma.$transaction(async (transaction) => {
      const existing = await transaction.runEvent.findMany({
        where: { id: { in: eventRows.map((row) => row.id) } },
        select: { id: true },
      });
      const existingIds = new Set(existing.map(({ id }) => id));
      const freshEvents = eventRows.filter((row) => !existingIds.has(row.id));
      if (freshEvents.length) {
        await transaction.runEvent.createMany({ data: freshEvents });
        const toolRows = freshEvents
          .filter(
            (value) =>
              value.type.includes("TOOL") && !value.type.includes("QUESTION"),
          )
          .map((value) => ({
            id: `event:${value.id}`,
            runId,
            attemptId,
            sequence: value.sequence,
            name: value.summary.split(/[\s:(]/, 1)[0] || value.type,
            status:
              value.type.includes("FAIL") || value.type.includes("ERROR")
                ? "FAILED"
                : value.type.includes("COMPLETE") ||
                    value.type.includes("RESULT")
                  ? "COMPLETED"
                  : "OBSERVED",
            inputJson: value.rawJson,
            error:
              value.type.includes("FAIL") || value.type.includes("ERROR")
                ? value.summary
                : null,
            finishedAt: value.createdAt,
          }));
        if (toolRows.length) {
          await transaction.runToolCall.createMany({ data: toolRows });
          await transaction.agentRun.update({
            where: { id: runId },
            data: {
              toolCallCount: await transaction.runToolCall.count({
                where: { runId },
              }),
            },
          });
        }
      }
      if (run.provider === "CLAUDE" && attemptId) {
        await projectClaudeSubagents(
          transaction,
          runId,
          attemptId,
          events.slice(0, 500).filter((event) => !existingIds.has(event.id)),
        );
      }
      return transaction.runEvent.findMany({
        where: { id: { in: eventRows.map((row) => row.id) } },
        orderBy: { sequence: "asc" },
      });
    });
    for (const value of saved) {
      agentEventBus.publish(runEventTopic(runId), { runEventAdded: value });
    }
    publishRunActivity(runId);
    return saved;
  }

  async reportQuestion(
    agentId: string,
    runId: string,
    attemptId: string | null,
    nativeRequestId: string | null,
    eventSequence: number | null,
    questions: RunQuestionInput[],
  ) {
    if (
      !questions.length ||
      (questions.some((question) => !question.field) &&
        questions.length > 10) ||
      questions.length > 200
    )
      throw new Error("Question batch is invalid");
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const run = await transaction.agentRun.findUnique({
        where: { id: runId },
        include: { worktree: true },
      });
      if (!run || run.agentId !== agentId)
        throw new Error("Run not found for this agent");
      if (nativeRequestId) {
        const existing = await transaction.runQuestionBatch.findUnique({
          where: { runId_nativeRequestId: { runId, nativeRequestId } },
          include: {
            questions: {
              orderBy: { position: "asc" },
              include: { options: { orderBy: { position: "asc" } } },
            },
          },
        });
        if (existing) return { batch: existing, notification: null };
      }
      const id = randomUUID();
      const batch = await transaction.runQuestionBatch.create({
        data: {
          id,
          runId,
          attemptId,
          nativeRequestId,
          eventSequence:
            Number.isInteger(eventSequence) && (eventSequence ?? -1) >= -1
              ? eventSequence
              : null,
          questions: {
            create: questions.map((question, position) => ({
              id: `${id}:${position}:${question.id || "question"}`,
              position,
              header: optionalText(question.header, 200),
              prompt: requiredText(question.prompt, "Question", 10_000),
              multiSelect: Boolean(question.multiSelect),
              allowCustom: question.allowCustom !== false,
              fieldJson: question.field
                ? JSON.stringify(parseRunQuestionField(question.field))
                : null,
              options: {
                create: (question.options ?? []).map(
                  (option, optionPosition) => ({
                    id: randomUUID(),
                    position: optionPosition,
                    label: requiredText(option.label, "Option label", 500),
                    description: optionalText(option.description, 2_000),
                  }),
                ),
              },
            })),
          },
        },
        include: { questions: { include: { options: true } } },
      });
      await transaction.agentRun.update({
        where: { id: runId },
        data: { phase: "WAITING_FOR_ANSWER" },
      });
      const notification = this.notifications
        ? await this.notifications.recordInTransaction(transaction, {
            dedupeKey: `run:${runId}:question:${id}`,
            typeKey: "RUN_NEEDS_ANSWER",
            title: `${run.kind === "PLAN" ? "Plan" : "Session"} #${run.displayNumber} needs an answer`,
            body: questions[0]!.prompt.slice(0, 1_000),
            href: runHref(run),
            resourceKind: run.kind,
            resourceId: run.id,
            worktreeId: run.worktreeId,
            highlightColor: run.worktree?.highlightColor,
          })
        : null;
      return { batch, notification };
    });
    this.notifications?.created(result.notification);
    publishRun(runId);
    agentEventBus.publish(runQuestionTopic(runId), {
      runQuestionChanged: { id: result.batch.id, runId },
    });
    return result.batch;
  }

  async reportUsage(
    agentId: string,
    runId: string,
    attemptId: string | null,
    input: {
      model: string;
      inputTokens?: number | null;
      outputTokens?: number | null;
      reasoningTokens?: number | null;
      cacheReadTokens?: number | null;
      cacheWriteTokens?: number | null;
      estimatedCost?: number | null;
      toolCallCount?: number | null;
      pricingSource?: string | null;
    },
  ) {
    const prisma = await getPrismaClient();
    const run = await prisma.agentRun.findUnique({ where: { id: runId } });
    if (!run || run.agentId !== agentId)
      throw new Error("Run not found for this agent");
    const numeric = (value?: number | null) =>
      Number.isFinite(value) && (value ?? 0) >= 0 ? Math.floor(value!) : 0;
    await prisma.$transaction(async (transaction) => {
      const usage = await transaction.runModelUsage.findFirst({
        where: { runId, attemptId, model: input.model },
      });
      const usageData = {
        inputTokens: numeric(input.inputTokens),
        outputTokens: numeric(input.outputTokens),
        reasoningTokens: numeric(input.reasoningTokens),
        cacheReadTokens: numeric(input.cacheReadTokens),
        cacheWriteTokens: numeric(input.cacheWriteTokens),
        estimatedCost: input.estimatedCost ?? null,
      };
      if (usage) {
        await transaction.runModelUsage.update({
          where: { id: usage.id },
          data: usageData,
        });
      } else {
        await transaction.runModelUsage.create({
          data: {
            id: randomUUID(),
            runId,
            attemptId,
            model: input.model,
            ...usageData,
          },
        });
      }
      const totals = await transaction.runModelUsage.aggregate({
        where: { runId },
        _sum: {
          inputTokens: true,
          outputTokens: true,
          reasoningTokens: true,
          cacheReadTokens: true,
          cacheWriteTokens: true,
          estimatedCost: true,
        },
      });
      const pricedUsage = await transaction.runModelUsage.findMany({
        where: { runId, estimatedCost: { not: null } },
        select: { model: true, estimatedCost: true },
      });
      const ccusageCost = pricedUsage.find(
        ({ model }) => model === "estimated-total",
      )?.estimatedCost;
      const observedToolCalls = await transaction.runToolCall.count({
        where: { runId },
      });
      await transaction.agentRun.update({
        where: { id: runId },
        data: {
          inputTokens: totals._sum.inputTokens ?? 0,
          outputTokens: totals._sum.outputTokens ?? 0,
          reasoningTokens: totals._sum.reasoningTokens ?? 0,
          cacheReadTokens: totals._sum.cacheReadTokens ?? 0,
          cacheWriteTokens: totals._sum.cacheWriteTokens ?? 0,
          toolCallCount: Math.max(
            observedToolCalls,
            numeric(input.toolCallCount),
          ),
          estimatedCost:
            ccusageCost ??
            (pricedUsage.length
              ? pricedUsage.reduce(
                  (total, usage) => total + (usage.estimatedCost ?? 0),
                  0,
                )
              : null),
          pricingSource: optionalText(input.pricingSource, 200),
          pricingUpdatedAt: new Date(),
        },
      });
    });
    publishRunActivity(runId);
    return this.get(runId);
  }

  async finishAttempt(
    agentId: string,
    attemptId: string,
    input: {
      status: string;
      phase?: string | null;
      finalOutput?: string | null;
      error?: string | null;
    },
  ) {
    const status = input.status.toUpperCase();
    if (!["PAUSED", "COMPLETED", "CANCELLED", "FAILED"].includes(status)) {
      throw new Error("Run completion status is invalid");
    }
    const prisma = await getPrismaClient();
    const result = await prisma.$transaction(async (transaction) => {
      const attempt = await transaction.runAttempt.findUnique({
        where: { id: attemptId },
        include: {
          run: {
            include: {
              worktree: true,
              workflowRun: {
                select: {
                  workflow: {
                    select: { completionNotificationsEnabled: true },
                  },
                },
              },
            },
          },
        },
      });
      if (!attempt || attempt.run.agentId !== agentId)
        throw new Error("Attempt not found");
      const persistedStatus = TERMINAL_STATUSES.has(attempt.run.status)
        ? attempt.run.status
        : status;
      await transaction.runAttempt.update({
        where: { id: attemptId },
        data: { status: persistedStatus, finishedAt: new Date() },
      });
      await transaction.runQuestionBatch.updateMany({
        where: { runId: attempt.runId, status: "PENDING" },
        data: { status: "SUPERSEDED", supersededAt: new Date() },
      });
      const run = TERMINAL_STATUSES.has(attempt.run.status)
        ? attempt.run
        : await transaction.agentRun.update({
            where: { id: attempt.runId },
            data: {
              status,
              phase: input.phase?.trim().toUpperCase() || status,
              finalOutput: optionalText(input.finalOutput, 2_000_000),
              error: optionalText(input.error, 20_000),
              finishedAt: status === "PAUSED" ? null : new Date(),
            },
          });
      if (TERMINAL_STATUSES.has(persistedStatus)) {
        await transaction.worktreeRunLease.deleteMany({
          where: {
            runId: run.id,
            purpose: { not: ANSWER_REVISION_LEASE_PURPOSE },
          },
        });
      }
      const typeKey =
        persistedStatus === "COMPLETED"
          ? "RUN_COMPLETED"
          : persistedStatus === "FAILED"
            ? "RUN_FAILED"
            : persistedStatus === "CANCELLED"
              ? "RUN_CANCELLED"
              : input.phase === "RECOVERY_PAUSED"
                ? "RUN_RECOVERY_PAUSED"
                : null;
      const completionNotificationsEnabled =
        run.completionNotificationsEnabled ??
        attempt.run.workflowRun?.workflow.completionNotificationsEnabled ??
        true;
      const notification =
        typeKey &&
        this.notifications &&
        (typeKey !== "RUN_COMPLETED" || completionNotificationsEnabled)
          ? await this.notifications.recordInTransaction(transaction, {
              dedupeKey: `run:${run.id}:status:${persistedStatus}:${attempt.generation}`,
              typeKey,
              title: `${run.kind === "PLAN" ? "Plan" : "Session"} #${run.displayNumber} ${persistedStatus.toLowerCase()}`,
              body:
                input.error ||
                input.finalOutput?.slice(0, 1_000) ||
                `The ${run.kind.toLowerCase()} is ${persistedStatus.toLowerCase()}.`,
              href: runHref(run),
              resourceKind: run.kind,
              resourceId: run.id,
              worktreeId: run.worktreeId,
              highlightColor: attempt.run.worktree?.highlightColor,
            })
          : null;
      return { run, notification };
    });
    this.notifications?.created(result.notification);
    publishRun(result.run.id);
    if (
      TERMINAL_STATUSES.has(result.run.status) &&
      result.run.worktreeId &&
      (result.run.kind === "PLAN" || result.run.kind === "SESSION")
    ) {
      await this.promoteQueuedLaneSafely(
        result.run.worktreeId,
        result.run.kind,
      );
    }
    return this.get(result.run.id);
  }

  async reportCheckpoint(
    agentId: string,
    runId: string,
    attemptId: string | null,
    input: {
      kind: string;
      headSha?: string | null;
      branch?: string | null;
      upstreamSha?: string | null;
      indexTree?: string | null;
      worktreeTree?: string | null;
      refName?: string | null;
      manifestJson?: string | null;
      diffSummary?: string | null;
      diffPatch?: string | null;
      stashRef?: string | null;
      questionBatchId?: string | null;
    },
  ) {
    const prisma = await getPrismaClient();
    const run = await prisma.agentRun.findUnique({ where: { id: runId } });
    if (!run || run.agentId !== agentId)
      throw new Error("Run not found for this agent");
    if (input.questionBatchId) {
      const batch = await prisma.runQuestionBatch.findUnique({
        where: { id: input.questionBatchId },
      });
      if (!batch || batch.runId !== runId)
        throw new Error("Question batch not found");
    }
    const checkpoint = await prisma.runCheckpoint.create({
      data: {
        id: randomUUID(),
        runId,
        attemptId,
        questionBatchId: input.questionBatchId ?? null,
        kind: requiredText(input.kind, "Checkpoint kind", 100).toUpperCase(),
        headSha: optionalText(input.headSha, 100),
        branch: optionalText(input.branch, 500),
        upstreamSha: optionalText(input.upstreamSha, 100),
        indexTree: optionalText(input.indexTree, 100),
        worktreeTree: optionalText(input.worktreeTree, 100),
        refName: optionalText(input.refName, 1_000),
        manifestJson: optionalText(input.manifestJson, 2_000_000),
        diffSummary: optionalText(input.diffSummary, 500_000),
        diffPatch: optionalText(input.diffPatch, 2_000_000),
        stashRef: optionalText(input.stashRef, 1_000),
      },
    });
    publishRun(runId);
    return checkpoint;
  }

  async reportAnswerRevisionPreview(
    agentId: string,
    batchId: string,
    rollbackPatch: string,
    pushedCommitWarning?: string | null,
  ) {
    const prisma = await getPrismaClient();
    const batch = await prisma.runQuestionBatch.findUnique({
      where: { id: batchId },
      include: { run: true },
    });
    if (
      !batch?.runId ||
      !batch.run ||
      batch.run.agentId !== agentId ||
      batch.run.origin !== "MANAGED"
    ) {
      throw new Error("Question batch not found for this agent");
    }
    const updated = await prisma.runQuestionBatch.update({
      where: { id: batchId },
      data: {
        revisionPreparedAt: new Date(),
        rollbackPatch: rollbackPatch.slice(0, 2_000_000),
        pushedCommitWarning: optionalText(pushedCommitWarning, 20_000),
      },
      include: {
        questions: {
          orderBy: { position: "asc" },
          include: { options: { orderBy: { position: "asc" } } },
        },
        answerRevisions: { orderBy: { revision: "asc" } },
      },
    });
    /**
     * The preview landing is not a decision — it only fills the editor the
     * reader opened — so the run keeps the status and phase it already had
     * until `reviseAnswer` supersedes it.
     */
    publishRun(batch.runId);
    agentEventBus.publish(runQuestionTopic(batch.runId), {
      runQuestionChanged: { id: batchId, runId: batch.runId },
    });
    return updated;
  }

  async applyAnswerRevision(
    agentId: string,
    batchId: string,
    revisionId: string,
    replacementAttemptId: string,
  ) {
    const prisma = await getPrismaClient();
    const runIds = await prisma.$transaction(async (transaction) => {
      const batch = await transaction.runQuestionBatch.findUnique({
        where: { id: batchId },
        include: { run: true, attempt: true },
      });
      const replacement = await transaction.runAttempt.findUnique({
        where: { id: replacementAttemptId },
        include: { run: true },
      });
      const revision = await transaction.runAnswerRevision.findUnique({
        where: { id: revisionId },
      });
      if (
        !batch?.runId ||
        !batch.run ||
        batch.run.agentId !== agentId ||
        !batch.attempt ||
        !replacement ||
        replacement.run.parentRunId !== batch.runId ||
        replacement.run.followUpMode !== "ANSWER_REVISION" ||
        !revision ||
        revision.batchId !== batchId
      ) {
        throw new Error("Answer revision cannot be applied");
      }
      const now = new Date();
      const supersededAttempts = await transaction.runAttempt.findMany({
        where: {
          runId: batch.runId,
          generation: { gte: batch.attempt.generation },
        },
        select: { id: true },
      });
      const attemptIds = supersededAttempts.map(({ id }) => id);
      await transaction.runAttempt.updateMany({
        where: { id: { in: attemptIds } },
        data: { status: "SUPERSEDED", supersededAt: now, finishedAt: now },
      });
      await transaction.runEvent.updateMany({
        where: {
          runId: batch.runId,
          sequence: { gt: batch.eventSequence ?? -1 },
          supersededAt: null,
        },
        data: { supersededAt: now },
      });
      await transaction.runToolCall.updateMany({
        where: { attemptId: { in: attemptIds }, supersededAt: null },
        data: { supersededAt: now },
      });
      await transaction.runModelUsage.updateMany({
        where: { attemptId: { in: attemptIds } },
        data: { superseded: true },
      });
      const laterBatches = await transaction.runQuestionBatch.findMany({
        where: { runId: batch.runId, createdAt: { gt: batch.createdAt } },
        select: { id: true },
      });
      const laterBatchIds = laterBatches.map(({ id }) => id);
      await transaction.runQuestionBatch.updateMany({
        where: { id: { in: laterBatchIds } },
        data: { status: "SUPERSEDED", supersededAt: now },
      });
      await transaction.runAnswerRevision.updateMany({
        where: {
          OR: [
            { batchId: { in: laterBatchIds } },
            { batchId, id: { not: revisionId } },
          ],
          supersededAt: null,
        },
        data: { supersededAt: now },
      });
      await transaction.runAnswerRevision.update({
        where: { id: revisionId },
        data: { replacementAttemptId },
      });
      await transaction.agentRun.update({
        where: { id: batch.runId },
        data: {
          status: "CANCELLED",
          phase: "SUPERSEDED_BY_ANSWER_REVISION",
          finishedAt: now,
        },
      });
      await transaction.agentRun.update({
        where: { id: replacement.runId },
        data: { status: "IN_PROGRESS", phase: "RUNNING" },
      });
      return {
        sourceRunId: batch.runId,
        replacementRunId: replacement.runId,
      };
    });
    publishRun(runIds.sourceRunId);
    publishRun(runIds.replacementRunId);
    return this.get(runIds.replacementRunId);
  }

  /** Replace imported snapshots atomically; managed runs never enter this path. */
  private async importHistory(
    runId: string,
    attemptId: string,
    record: ImportedRunInput,
  ) {
    const prisma = await getPrismaClient();
    await prisma.$transaction(async (transaction) => {
      if (record.events) {
        const events = record.events.map((event, sequence) => ({
          id: `${attemptId}:import:${event.id}`,
          runId,
          attemptId,
          sequence,
          type: requiredText(event.type, "Event type", 100).toUpperCase(),
          summary: requiredText(event.summary, "Event summary", 2_000),
          searchText: (
            event.searchText ?? JSON.stringify(event.raw ?? event.summary)
          ).slice(0, 100_000),
          detailMarkdown: event.detailMarkdown?.slice(0, 500_000) ?? null,
          rawJson: event.raw === undefined ? null : JSON.stringify(event.raw),
          createdAt:
            parseDate(event.createdAt) ??
            parseDate(record.createdAt) ??
            new Date(),
        }));
        await transaction.runToolCall.deleteMany({
          where: { runId, attemptId },
        });
        await transaction.runEvent.deleteMany({ where: { runId, attemptId } });
        for (let offset = 0; offset < events.length; offset += 500) {
          await transaction.runEvent.createMany({
            data: events.slice(offset, offset + 500),
          });
        }
        const claudeResults = new Map<
          string,
          { content: unknown; isError: boolean; createdAt: Date }
        >();
        for (const event of events) {
          const raw = event.rawJson ? JSON.parse(event.rawJson) : {};
          if (raw.type !== "user" || !Array.isArray(raw.message?.content))
            continue;
          for (const block of raw.message.content) {
            if (
              block.type === "tool_result" &&
              typeof block.tool_use_id === "string"
            ) {
              claudeResults.set(block.tool_use_id, {
                content: block.content ?? raw.tool_use_result ?? null,
                isError: block.is_error === true,
                createdAt: event.createdAt,
              });
            }
          }
        }
        const toolCalls = events.flatMap((event) => {
          const raw = event.rawJson ? JSON.parse(event.rawJson) : {};
          const claudeTool =
            raw.type === "assistant" && Array.isArray(raw.message?.content)
              ? raw.message.content.find(
                  (block: { type?: string }) => block.type === "tool_use",
                )
              : undefined;
          if (claudeTool) {
            const result = claudeResults.get(String(claudeTool.id));
            return [
              {
                id: `event:${event.id}`,
                runId,
                attemptId,
                sequence: event.sequence,
                name: String(claudeTool.name ?? "Tool"),
                status: result
                  ? result.isError
                    ? "FAILED"
                    : "COMPLETED"
                  : "OBSERVED",
                inputJson: event.rawJson,
                outputJson: JSON.stringify(result?.content ?? null),
                error: result?.isError
                  ? typeof result.content === "string"
                    ? result.content
                    : JSON.stringify(result.content)
                  : null,
                startedAt: event.createdAt,
                finishedAt: result?.createdAt ?? null,
              },
            ];
          }
          const item = raw.params?.item;
          const part = raw.properties?.part;
          const codexTool =
            item &&
            [
              "commandExecution",
              "fileChange",
              "mcpToolCall",
              "dynamicToolCall",
              "webSearch",
            ].includes(item.type);
          const opencodeTool =
            raw.type === "message.part.updated" && part?.type === "tool";
          if (!codexTool && !opencodeTool) return [];
          const state = opencodeTool ? (part.state ?? {}) : item;
          const status = String(state.status ?? "COMPLETED").toUpperCase();
          const startedAt =
            opencodeTool && typeof state.time?.start === "number"
              ? new Date(state.time.start)
              : event.createdAt;
          const finishedAt = opencodeTool
            ? typeof state.time?.end === "number"
              ? new Date(state.time.end)
              : null
            : ["INPROGRESS", "IN_PROGRESS", "RUNNING", "PENDING"].includes(
                  status,
                )
              ? null
              : event.createdAt;
          return [
            {
              id: `event:${event.id}`,
              runId,
              attemptId,
              sequence: event.sequence,
              name: opencodeTool
                ? (part.tool ?? part.name ?? "tool")
                : (item.tool ?? item.command ?? item.type),
              status:
                status === "ERROR"
                  ? "FAILED"
                  : status === "INPROGRESS"
                    ? "IN_PROGRESS"
                    : status,
              inputJson: event.rawJson,
              outputJson: JSON.stringify(
                opencodeTool
                  ? (state.result ?? state.output ?? null)
                  : (item.result ?? item.aggregatedOutput ?? null),
              ),
              error: state.error
                ? typeof state.error === "string"
                  ? state.error
                  : JSON.stringify(state.error)
                : null,
              startedAt,
              finishedAt,
            },
          ];
        });
        for (let offset = 0; offset < toolCalls.length; offset += 500) {
          await transaction.runToolCall.createMany({
            data: toolCalls.slice(offset, offset + 500),
          });
        }
        await transaction.agentRun.update({
          where: { id: runId },
          data: {
            toolCallCount: await transaction.runToolCall.count({
              where: { runId },
            }),
          },
        });
      }
      if (record.usage) {
        await transaction.runModelUsage.deleteMany({
          where: { runId, attemptId },
        });
        for (const usage of record.usage) {
          const numeric = (value?: number | null) =>
            Number.isFinite(value) && (value ?? 0) >= 0
              ? Math.floor(value!)
              : 0;
          await transaction.runModelUsage.create({
            data: {
              id: randomUUID(),
              runId,
              attemptId,
              model: requiredText(usage.model, "Model", 500),
              inputTokens: numeric(usage.inputTokens),
              outputTokens: numeric(usage.outputTokens),
              reasoningTokens: numeric(usage.reasoningTokens),
              cacheReadTokens: numeric(usage.cacheReadTokens),
              cacheWriteTokens: numeric(usage.cacheWriteTokens),
              estimatedCost: usage.estimatedCost ?? null,
            },
          });
        }
        const totals = await transaction.runModelUsage.aggregate({
          where: { runId },
          _sum: {
            inputTokens: true,
            outputTokens: true,
            reasoningTokens: true,
            cacheReadTokens: true,
            cacheWriteTokens: true,
            estimatedCost: true,
          },
        });
        await transaction.agentRun.update({
          where: { id: runId },
          data: {
            inputTokens: totals._sum.inputTokens ?? 0,
            outputTokens: totals._sum.outputTokens ?? 0,
            reasoningTokens: totals._sum.reasoningTokens ?? 0,
            cacheReadTokens: totals._sum.cacheReadTokens ?? 0,
            cacheWriteTokens: totals._sum.cacheWriteTokens ?? 0,
            estimatedCost:
              record.estimatedCost ??
              (record.usage.length &&
              record.usage.every((usage) => usage.estimatedCost != null)
                ? (totals._sum.estimatedCost ?? null)
                : null),
            pricingSource: optionalText(
              record.pricingSource ??
                [
                  ...new Set(
                    record.usage
                      .map((usage) => usage.pricingSource)
                      .filter(Boolean),
                  ),
                ].join(", "),
              200,
            ),
            pricingUpdatedAt: new Date(),
          },
        });
      } else if (record.estimatedCost !== undefined) {
        await transaction.agentRun.update({
          where: { id: runId },
          data: {
            estimatedCost: record.estimatedCost,
            pricingSource: optionalText(record.pricingSource, 200),
            pricingUpdatedAt: new Date(),
          },
        });
      }
    });
  }

  async importRuns(
    agentId: string,
    providerValue: string,
    records: ImportedRunInput[],
  ) {
    const provider = enumValue(PROVIDERS, providerValue, "Provider");
    const prisma = await getPrismaClient();
    let imported = 0;
    for (const record of records) {
      const prompt = record.prompt?.trim() || undefined;
      const nativeKey = `${agentId}:${provider}:${requiredText(record.nativeId, "Native ID", 500)}`;
      const existing = await prisma.runAttempt.findUnique({
        where: { nativeKey },
        include: { run: true },
      });
      const previousMetadata = runMetadataRecord(existing?.rawMetadataJson);
      const incomingMetadata = runMetadataRecord(record.rawMetadata);
      const incomingSessionInfo = {
        ...getRunSessionInfo(incomingMetadata),
        ...normalizeRunSessionInfo(record.sessionInfo),
      };
      const historyDigest =
        record.events || record.usage || record.estimatedCost !== undefined
          ? createHash("sha256")
              .update(
                JSON.stringify([
                  record.events,
                  record.usage,
                  record.estimatedCost,
                  record.pricingSource,
                ]),
              )
              .digest("hex")
          : undefined;
      const metadata = mergeRunSessionInfo(
        { ...previousMetadata, ...incomingMetadata },
        {
          ...getRunSessionInfo(previousMetadata),
          ...incomingSessionInfo,
        },
      );
      // A new history digest is committed only after its snapshot is persisted.
      delete metadata.importedHistoryDigest;
      delete metadata.importedSnapshotDigest;
      const providerVersion =
        provider === "CODEX" && typeof incomingMetadata.cliVersion === "string"
          ? optionalText(incomingMetadata.cliVersion, 200)
          : null;
      // Include list metadata as well as history: a prompt, archive flag or
      // status can change without any transcript events changing.
      const snapshotDigest = createHash("sha256")
        .update(
          JSON.stringify({
            ...record,
            events: historyDigest,
            usage: undefined,
          }),
        )
        .digest("hex");
      const rawMetadataJson = JSON.stringify({
        ...metadata,
        ...(historyDigest || previousMetadata.importedHistoryDigest
          ? {
              importedHistoryDigest:
                historyDigest ?? previousMetadata.importedHistoryDigest,
            }
          : {}),
        importedSnapshotDigest: snapshotDigest,
      });
      const importedStatus = (() => {
        const value = record.status?.toUpperCase() ?? "COMPLETED";
        if (
          [
            "ACTIVE",
            "RUNNING",
            "STARTING",
            "IN_PROGRESS",
            "WAITING_FOR_ANSWER",
          ].includes(value)
        )
          return "IN_PROGRESS";
        if (value === "PAUSED") return "PAUSED";
        if (value === "CANCELLED" || value === "CANCELED") return "CANCELLED";
        if (["FAILED", "ERROR", "SYSTEMERROR"].includes(value)) return "FAILED";
        return "COMPLETED";
      })();
      if (existing) {
        // Child histories are independent of managed root snapshots and their digests.
        if (provider === "CLAUDE" && record.subagents?.length) {
          const changed = await prisma.$transaction((transaction) =>
            syncRunSubagents(
              transaction,
              existing.runId,
              existing.id,
              record.subagents!,
            ),
          );
          if (changed) publishRun(existing.runId);
        }
        if (existing.run.origin === "IMPORTED") {
          const collision =
            existing.run.kind === "SESSION" && importedStatus === "IN_PROGRESS"
              ? await prisma.worktreeRunLease.findFirst({
                  where: {
                    worktreeId: existing.run.worktreeId ?? "",
                    run: {
                      kind: "SESSION",
                      origin: "MANAGED",
                      status: { in: ["IN_PROGRESS", "PAUSED"] },
                    },
                  },
                })
              : null;
          const phase = collision
            ? "IMPORTED_ACTIVE_COLLISION"
            : "IMPORTED_SYNCED";
          if (
            previousMetadata.importedSnapshotDigest === snapshotDigest &&
            existing.run.phase === phase
          )
            continue;
          const historyChanged =
            historyDigest &&
            previousMetadata.importedHistoryDigest !== historyDigest;
          await prisma.$transaction([
            prisma.runAttempt.update({
              where: { id: existing.id },
              data: {
                // Save the success digests only after history persistence.
                rawMetadataJson: historyChanged
                  ? JSON.stringify(metadata)
                  : rawMetadataJson,
              },
            }),
            prisma.agentRun.update({
              where: { id: existing.runId },
              data: {
                status: importedStatus,
                phase,
                ...(providerVersion ? { providerVersion } : {}),
                ...(prompt
                  ? {
                      initialPrompt: prompt,
                      inputs: {
                        updateMany: {
                          where: { kind: "INITIAL", sequence: 0 },
                          data: { prompt },
                        },
                      },
                    }
                  : {}),
                model: record.model || existing.run.model,
                effort:
                  record.effort === undefined
                    ? existing.run.effort
                    : optionalText(record.effort, 100),
                finalOutput:
                  record.finalOutput === undefined
                    ? existing.run.finalOutput
                    : optionalText(record.finalOutput, 2_000_000),
                branch: record.branch ?? existing.run.branch,
                jiraIssueKey: optionalJiraIssueKey(record.jiraIssueKey),
                nativeArchivedAt: record.archived
                  ? (existing.run.nativeArchivedAt ?? new Date())
                  : null,
                startedAt:
                  parseDate(record.createdAt) ?? existing.run.startedAt,
                finishedAt:
                  importedStatus === "IN_PROGRESS"
                    ? null
                    : (parseDate(record.updatedAt) ?? existing.run.finishedAt),
              },
            }),
          ]);
          if (historyChanged) {
            await this.importHistory(existing.runId, existing.id, record);
            await prisma.runAttempt.update({
              where: { id: existing.id },
              data: { rawMetadataJson },
            });
          }
          publishRun(existing.runId);
        } else {
          // Discovery may locate an older managed run's native transcript, but
          // its provider snapshot must never replace AIDE's managed history.
          const managedMetadata = mergeRunSessionInfo(
            previousMetadata,
            incomingSessionInfo,
          );
          if (
            !isDeepStrictEqual(previousMetadata, managedMetadata) ||
            (providerVersion && !existing.run.providerVersion)
          ) {
            const changed = await prisma.$transaction(async (transaction) => {
              // A startup report may have supplied a journal path since the
              // discovery lookup. Merge against the latest row atomically.
              const current = await transaction.runAttempt.findUnique({
                where: { id: existing.id },
                include: { run: true },
              });
              if (!current) return false;
              const currentMetadata = runMetadataRecord(
                current.rawMetadataJson,
              );
              const merged = mergeRunSessionInfo(
                currentMetadata,
                incomingSessionInfo,
              );
              const metadataChanged = !isDeepStrictEqual(
                currentMetadata,
                merged,
              );
              const versionChanged =
                providerVersion && !current.run.providerVersion;
              if (metadataChanged) {
                await transaction.runAttempt.update({
                  where: { id: current.id },
                  data: { rawMetadataJson: JSON.stringify(merged) },
                });
              }
              if (versionChanged) {
                await transaction.agentRun.update({
                  where: { id: current.runId },
                  data: { providerVersion },
                });
              }
              return metadataChanged || versionChanged;
            });
            if (changed) publishRun(existing.runId);
          }
        }
        continue;
      }
      const worktree = await prisma.worktree.findUnique({
        where: { id: record.worktreeId },
        include: { codebase: { include: { repository: true } } },
      });
      if (!worktree || worktree.codebase.agentId !== agentId) continue;
      const kind = record.kind?.toUpperCase() === "PLAN" ? "PLAN" : "SESSION";
      const collision =
        kind === "SESSION" && importedStatus === "IN_PROGRESS"
          ? await prisma.worktreeRunLease.findFirst({
              where: {
                worktreeId: worktree.id,
                run: {
                  kind: "SESSION",
                  origin: "MANAGED",
                  status: { in: ["IN_PROGRESS", "PAUSED"] },
                },
              },
            })
          : null;
      const displayNumber = await prisma.$transaction((transaction) =>
        nextDisplayNumber(transaction, kind),
      );
      const id = randomUUID();
      const attemptId = randomUUID();
      await prisma.agentRun.create({
        data: {
          id,
          kind,
          displayNumber,
          status: importedStatus,
          phase: collision ? "IMPORTED_ACTIVE_COLLISION" : "IMPORTED_SYNCED",
          origin: "IMPORTED",
          provider,
          providerVersion,
          worktreeId: worktree.id,
          repositoryId: worktree.codebase.repository.id,
          agentId,
          jiraIssueKey: optionalJiraIssueKey(record.jiraIssueKey),
          repositoryName: worktree.codebase.repository.name,
          branch: record.branch ?? worktree.branch,
          model: record.model || "unknown",
          effort: optionalText(record.effort, 100),
          worktreeConcurrencyLimit: worktreeConcurrencyLimit(kind, undefined),
          initialPrompt: prompt ?? "Imported provider history",
          finalOutput: optionalText(record.finalOutput, 2_000_000),
          archivedAt: record.archived ? new Date() : null,
          nativeArchivedAt: record.archived ? new Date() : null,
          startedAt: parseDate(record.createdAt),
          finishedAt: parseDate(record.updatedAt),
          createdAt: parseDate(record.createdAt),
          attempts: {
            create: {
              id: attemptId,
              generation: 0,
              nativeId: record.nativeId,
              nativeKey,
              status: "IMPORTED",
              rawMetadataJson: historyDigest
                ? JSON.stringify(metadata)
                : rawMetadataJson,
            },
          },
          inputs: {
            create: {
              id: randomUUID(),
              sequence: 0,
              kind: "INITIAL",
              prompt: prompt ?? "Imported provider history",
            },
          },
        },
      });
      if (provider === "CLAUDE" && record.subagents?.length) {
        await prisma.$transaction((transaction) =>
          syncRunSubagents(transaction, id, attemptId, record.subagents!),
        );
      }
      if (historyDigest) {
        await this.importHistory(id, attemptId, record);
        await prisma.runAttempt.update({
          where: { id: attemptId },
          data: { rawMetadataJson },
        });
      }
      publishRun(id);
      imported += 1;
    }
    await prisma.runProviderSync.upsert({
      where: { agentId_provider: { agentId, provider } },
      create: {
        id: randomUUID(),
        agentId,
        provider,
        status: "IDLE",
        lastCompletedAt: new Date(),
        importedCount: imported,
      },
      update: {
        status: "IDLE",
        lastCompletedAt: new Date(),
        lastError: null,
        importedCount: { increment: imported },
      },
    });
    return imported;
  }

  async providerCatalog(
    args: { runId?: string | null; worktreeId?: string | null } = {},
  ) {
    const prisma = await getPrismaClient();
    const scoped = Boolean(args.runId || args.worktreeId);
    const selectedWorktreeId =
      args.worktreeId ??
      (args.runId
        ? (
            await prisma.agentRun.findUnique({
              where: { id: args.runId },
              select: { worktreeId: true },
            })
          )?.worktreeId
        : null);
    const selectedAgentId = args.runId
      ? (
          await prisma.agentRun.findUnique({
            where: { id: args.runId },
            select: { agentId: true },
          })
        )?.agentId
      : args.worktreeId
        ? (
            await prisma.worktree.findUnique({
              where: { id: args.worktreeId },
              select: { codebase: { select: { agentId: true } } },
            })
          )?.codebase.agentId
        : null;
    const [agents, catalogs] =
      scoped && !selectedAgentId
        ? [[], []]
        : await Promise.all([
            prisma.agent.findMany({
              where: selectedAgentId ? { id: selectedAgentId } : undefined,
              select: {
                id: true,
                capabilitiesJson: true,
                lastSeenAt: true,
                disconnectedAt: true,
                heartbeatIntervalSeconds: true,
              },
            }),
            prisma.runProviderSync.findMany({
              where: selectedAgentId ? { agentId: selectedAgentId } : undefined,
              orderBy: { updatedAt: "desc" },
            }),
          ]);
    return PROVIDERS.map((key) => {
      const capability = `runs.provider.${key.toLowerCase()}`;
      const available = agents.some((agent) => {
        const sync = catalogs.find(
          (entry) => entry.agentId === agent.id && entry.provider === key,
        );
        return (
          !agent.disconnectedAt &&
          Boolean(agent.lastSeenAt) &&
          Date.now() - agent.lastSeenAt!.getTime() <=
            agentOnlineWindowMs(agent) &&
          (JSON.parse(agent.capabilitiesJson) as unknown[]).includes(
            capability,
          ) &&
          sync?.status !== "FAILED"
        );
      });
      const discovered = catalogs.find(
        ({ provider }) => provider === key,
      )?.catalogJson;
      const catalog = discovered
        ? (JSON.parse(discovered) as {
            worktrees?: Record<
              string,
              {
                models: Array<{
                  id: string;
                  label: string;
                  efforts: string[];
                  group?: string;
                }>;
              }
            >;
            models?: Array<{
              id: string;
              label: string;
              efforts: string[];
              group?: string;
            }>;
            capabilities?: {
              webSearch?: boolean;
              questions?: boolean;
              import?: boolean;
              pause?: boolean;
              steering?: boolean;
              resume?: boolean;
              nativeDelete?: boolean;
            };
          })
        : null;
      const models =
        selectedWorktreeId && catalog?.worktrees
          ? (catalog.worktrees[selectedWorktreeId]?.models ?? [])
          : catalog?.models;
      return {
        key,
        label:
          key === "OPENCODE"
            ? "OpenCode"
            : key === "CLAUDE"
              ? "Claude"
              : "Codex",
        available,
        models: models?.length
          ? models
          : [
              {
                id: "default",
                label: "Provider default",
                efforts: ["auto", "low", "medium", "high"],
              },
            ],
        supportsWebSearch: catalog?.capabilities?.webSearch ?? true,
        supportsQuestions: catalog?.capabilities?.questions ?? true,
        supportsImport: catalog?.capabilities?.import ?? true,
        supportsPause: catalog?.capabilities?.pause ?? true,
        supportsSteering: catalog?.capabilities?.steering ?? true,
        supportsResume: catalog?.capabilities?.resume ?? true,
        supportsNativeDelete: catalog?.capabilities?.nativeDelete ?? true,
      };
    });
  }

  async providerImportStatus() {
    const prisma = await getPrismaClient();
    return prisma.runProviderSync.findMany({
      orderBy: [{ agentId: "asc" }, { provider: "asc" }],
    });
  }

  async reportProviderImportStatus(
    agentId: string,
    providerValue: string,
    statusValue: string,
    error?: string | null,
    catalog?: unknown,
  ) {
    const provider = enumValue(PROVIDERS, providerValue, "Provider");
    const status = statusValue.trim().toUpperCase();
    if (!["SYNCING", "IDLE", "FAILED"].includes(status)) {
      throw new Error("Import status is invalid");
    }
    const prisma = await getPrismaClient();
    return prisma.runProviderSync.upsert({
      where: { agentId_provider: { agentId, provider } },
      create: {
        id: randomUUID(),
        agentId,
        provider,
        status,
        lastStartedAt: status === "SYNCING" ? new Date() : undefined,
        lastCompletedAt: status === "IDLE" ? new Date() : undefined,
        lastError: optionalText(error, 20_000),
        catalogJson:
          catalog === undefined ? undefined : JSON.stringify(catalog),
      },
      update: {
        status,
        lastStartedAt: status === "SYNCING" ? new Date() : undefined,
        lastCompletedAt: status === "IDLE" ? new Date() : undefined,
        lastError: status === "FAILED" ? optionalText(error, 20_000) : null,
        catalogJson:
          catalog === undefined ? undefined : JSON.stringify(catalog),
      },
    });
  }

  subscribeRunList(input: {
    workflowId?: string | null;
    worktreeId?: string | null;
    kind?: string | null;
    appId?: string | null;
    provider?: string | null;
    origin?: string | null;
    stateOnly?: boolean | null;
  }) {
    const source = agentEventBus.iterate<{
      runChanged: { id: string };
      stateChanged?: boolean;
    }>(
      RUNS_CHANGED_TOPIC,
      (payload) => !input.stateOnly || !!payload.stateChanged,
    );
    return filterAsyncIterator(source, async (payload) => {
      if (payload.runChanged.id === "drafts") return false;
      if (
        !input.kind &&
        !input.appId &&
        !input.provider &&
        !input.origin &&
        !input.worktreeId &&
        !input.workflowId
      )
        return true;
      const prisma = await getPrismaClient();
      const run = await prisma.agentRun.findUnique({
        where: { id: payload.runChanged.id },
        select: {
          worktreeId: true,
          workflowRun: { select: { workflowId: true } },
          kind: true,
          provider: true,
          origin: true,
          repositoryId: true,
        },
      });
      if (!run) return true;
      if (
        input.workflowId &&
        run.workflowRun?.workflowId !== input.workflowId &&
        !(await workflowQueueUsesWorktree(input.workflowId, run.worktreeId))
      )
        return false;
      if (input.worktreeId && run.worktreeId !== input.worktreeId) return false;
      if (input.kind && run.kind !== input.kind) return false;
      if (
        input.provider &&
        run.provider !== input.provider.trim().toUpperCase()
      )
        return false;
      if (input.origin && run.origin !== input.origin) return false;
      if (!input.appId) return true;
      if (!run.repositoryId) return false;
      return Boolean(
        await prisma.appRepository.findFirst({
          where: { appId: input.appId, repositoryId: run.repositoryId },
          select: { appId: true },
        }),
      );
    });
  }

  subscribeRuns() {
    return agentEventBus.iterate(RUNS_CHANGED_TOPIC);
  }

  subscribeRun(runId: string) {
    return agentEventBus.iterate(runChangedTopic(runId));
  }

  subscribeEvents(runId: string) {
    return agentEventBus.iterate(runEventTopic(runId));
  }

  subscribeQuestions(runId: string) {
    return agentEventBus.iterate(runQuestionTopic(runId));
  }

  private async requireWorktree(worktreeId: string, provider?: Provider) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id: requiredText(worktreeId, "Worktree", 500) },
      include: { codebase: { include: { repository: true, agent: true } } },
    });
    if (!worktree || worktree.availability !== "AVAILABLE") {
      throw new Error("Worktree is unavailable");
    }
    if (provider) {
      const agent = worktree.codebase.agent;
      const capabilities = JSON.parse(agent.capabilitiesJson) as unknown[];
      if (
        agent.disconnectedAt ||
        !agent.lastSeenAt ||
        Date.now() - agent.lastSeenAt.getTime() > agentOnlineWindowMs(agent) ||
        !capabilities.includes(`runs.provider.${provider.toLowerCase()}`)
      ) {
        throw new Error(`${provider} is unavailable on this worktree's agent`);
      }
      const sync = await prisma.runProviderSync.findUnique({
        where: {
          agentId_provider: {
            agentId: worktree.codebase.agentId,
            provider,
          },
        },
      });
      if (sync?.status === "FAILED") {
        throw new Error(
          `${provider} is unavailable: ${sync.lastError ?? "provider capability check failed"}`,
        );
      }
    }
    return worktree;
  }

  private async requireAttachments(ids: string[], draftId?: string) {
    if (!ids.length) return;
    if (ids.length > 100) throw new Error("Too many attachments");
    const prisma = await getPrismaClient();
    const attachments = await prisma.runAttachment.findMany({
      where: {
        id: { in: ids },
        inputId: null,
        ...(draftId
          ? { OR: [{ draftId }, { draftId: null }] }
          : { draftId: null }),
      },
    });
    if (attachments.length !== ids.length)
      throw new Error("One or more attachments are unavailable");
    if (
      attachments.reduce((total, item) => total + item.size, 0) >
      MAX_RUN_INPUT_ATTACHMENT_BYTES
    ) {
      throw new Error("Attachments exceed the 100 MB input limit");
    }
  }
}
