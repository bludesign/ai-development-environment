import "server-only";

import {
  actionCenterRequestId,
  actionCenterSettings,
  requestReason,
  type ActionCenterRequests,
  type ActionCenterRequestView,
} from "./action-center-requests";

import { randomUUID } from "node:crypto";

import { getPrismaClient } from "@/data/prisma-client";
import type { PrismaClient } from "@/generated/prisma/client";
import { filterAsyncIterator } from "@/lib/filter-async-iterator";
import {
  agentEventBus,
  ACTION_CENTER_CHANGED_TOPIC,
  ACTION_CENTER_SETTINGS_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
  WORKTREE_CHANGED_TOPIC,
} from "@/services/agent-control";
import { getSessionValue } from "@/lib/workflows/session";

import {
  queryActionCenterIndex,
  queryFullActionCenterRequests,
  type ActionCenterIndexCursor,
  type ActionCenterIndexRow,
} from "./action-center-index";
import { FAILED_REQUEST_PIPELINE_STATUSES } from "./request-pipeline-status";

const RESOURCE_KINDS = [
  "PLAN",
  "SESSION",
  "BUILD",
  "WORKFLOW",
  "WORKTREE",
  "PULL_REQUEST",
  "MERGE_REQUEST",
] as const;

export type ActionCenterResourceKind = (typeof RESOURCE_KINDS)[number];
export type ActionCenterReason =
  | "QUESTION"
  | "BLOCKED"
  | "FAILED"
  | "UNRUN_BUILD"
  | "REVIEW_REQUIRED"
  | "READY_TO_MERGE"
  | "DIRTY_WORKTREE"
  | "WORKTREE_WITHOUT_REQUEST"
  | "ACTIVE";

export type ActionCenterQuestionBatchView = {
  id: string;
  sourceKind: string | null;
  error: string | null;
  createdAt: string;
  questions: Array<{
    field: unknown;
    id: string;
    position: number;
    header: string | null;
    prompt: string;
    multiSelect: boolean;
    allowCustom: boolean;
    options: Array<{
      id: string;
      position: number;
      label: string;
      description: string | null;
    }>;
  }>;
};

export type ActionCenterItemView = {
  request?: ActionCenterRequestView | null;
  key: string;
  resourceKind: ActionCenterResourceKind;
  reason: ActionCenterReason;
  secondaryReason?: ActionCenterReason;
  resourceId: string;
  href: string;
  displayNumber: number | null;
  label: string;
  summary: string | null;
  status: string;
  phase: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  worktree: {
    id: string;
    folder: string;
    branch: string | null;
    headSha?: string | null;
    codebaseRepositoryId?: string;
    highlightColor: string | null;
  } | null;
  questionBatches: ActionCenterQuestionBatchView[];
  buildRun: {
    buildId: string;
    destinationType: string;
    preferredDestination: unknown;
  } | null;
  failureFingerprint: string | null;
  dismissalFingerprint: string | null;
};

type AcknowledgeInput = {
  resourceKind: string;
  resourceId: string;
  failureFingerprint: string;
};

type DismissInput = {
  resourceKind: string;
  resourceId: string;
  dismissalFingerprint: string;
};

const questionInclude = {
  questions: {
    orderBy: { position: "asc" as const },
    include: { options: { orderBy: { position: "asc" as const } } },
  },
} as const;

const worktreeInclude = {
  codebase: {
    select: {
      repositoryId: true,
      agent: { select: { baseRepoDirectory: true, name: true } },
    },
  },
} as const;

async function loadWorktrees(
  prisma: Pick<PrismaClient, "worktree">,
  ids: string[],
) {
  if (!ids.length) return [];
  return prisma.worktree.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      folder: true,
      branch: true,
      highlightColor: true,
      headSha: true,
      createdAt: true,
      codebase: {
        select: {
          ...worktreeInclude.codebase.select,
          repository: { select: { name: true } },
        },
      },
    },
  });
}

function iso(value: Date): string {
  return value.toISOString();
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function runHref(kind: string, id: string): string {
  return `/ai/${kind === "PLAN" ? "plans" : "sessions"}/${encodeURIComponent(id)}`;
}

function workflowHref(id: string): string {
  return `/dashboard/workflows/runs/${encodeURIComponent(id)}`;
}

function buildHref(id: string): string {
  return `/dashboard/builds/${encodeURIComponent(id)}`;
}

function failureFingerprint(
  kind: ActionCenterResourceKind,
  id: string,
  timestamp: Date,
  generation?: number,
): string {
  return [kind, id, generation ?? 0, timestamp.toISOString()].join(":");
}

function unrunBuildFingerprint(id: string): string {
  return `BUILD:${id}:UNRUN_BUILD`;
}

function encodeCursor(row: ActionCenterIndexRow, scope: string): string {
  return Buffer.from(
    JSON.stringify({
      priority: Number(row.priority),
      updatedAt: row.updatedAt,
      key: row.key,
      scope,
    } satisfies ActionCenterIndexCursor),
  ).toString("base64url");
}

function decodeCursor(
  value: string | null | undefined,
  scope: string,
): ActionCenterIndexCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as Partial<ActionCenterIndexCursor>;
    if (
      typeof parsed.priority !== "number" ||
      typeof parsed.updatedAt !== "string" ||
      typeof parsed.key !== "string"
    ) {
      return null;
    }
    if (parsed.scope && parsed.scope !== scope)
      throw new Error(
        "Action Center cursor belongs to another surface or filter",
      );
    return parsed as ActionCenterIndexCursor;
  } catch {
    return null;
  }
}

function mapQuestionBatch(
  batch: {
    id: string;
    createdAt: Date;
    error?: string | null;
    questions: Array<{
      fieldJson?: string | null;
      id: string;
      position: number;
      header: string | null;
      prompt: string;
      multiSelect: boolean;
      allowCustom: boolean;
      options: Array<{
        id: string;
        position: number;
        label: string;
        description: string | null;
      }>;
    }>;
  },
  sourceKind: string | null,
): ActionCenterQuestionBatchView {
  return {
    id: batch.id,
    sourceKind,
    error: batch.error ?? null,
    createdAt: iso(batch.createdAt),
    questions: batch.questions.map(({ fieldJson, ...question }) => ({
      ...question,
      field: fieldJson ? parseJson(fieldJson) : null,
    })),
  };
}

function compactPrompt(value: string, maximum = 220): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maximum
    ? `${normalized.slice(0, maximum - 1)}…`
    : normalized;
}

function workflowWorktreeId(sessionDataJson: string): string | null {
  const value = getSessionValue(parseJson(sessionDataJson), "worktree.id");
  return typeof value === "string" && value ? value : null;
}

export class ActionCenterService {
  constructor(private readonly requests?: ActionCenterRequests) {}

  settings() {
    return actionCenterSettings();
  }

  async saveSettings(input: {
    hideUnapprovedRequestsInSidebar?: boolean | null;
    hideRunningPipelineRequestsInSidebar?: boolean | null;
    maximumRequestAgeDays: number;
    showMyRequestsInSidebar: boolean;
    showReviewRequestsInSidebar: boolean;
    confirmClearAllNotifications?: boolean | null;
    showIntegrationCountsInSidebar?: boolean | null;
    showAllPipelines?: boolean | null;
    includeCheckedOutBranches?: boolean | null;
    showWorktreeCountsInSidebar?: boolean | null;
    showDirtyWorktreesInActionCenter?: boolean | null;
    showDirtyWorktreesInSidebar?: boolean | null;
    showWorktreesWithoutRequestInActionCenter?: boolean | null;
    showWorktreesWithoutRequestInSidebar?: boolean | null;
  }) {
    if (
      !Number.isInteger(input.maximumRequestAgeDays) ||
      input.maximumRequestAgeDays < 0
    )
      throw new Error("Maximum request age must be a non-negative integer");
    const prisma = await getPrismaClient();
    const preferences = {
      ...input,
      hideRunningPipelineRequestsInSidebar:
        input.hideRunningPipelineRequestsInSidebar ?? undefined,
      hideUnapprovedRequestsInSidebar:
        input.hideUnapprovedRequestsInSidebar ?? undefined,
      confirmClearAllNotifications:
        input.confirmClearAllNotifications ?? undefined,
      showIntegrationCountsInSidebar:
        input.showIntegrationCountsInSidebar ?? undefined,
      showAllPipelines: input.showAllPipelines ?? undefined,
      includeCheckedOutBranches: input.includeCheckedOutBranches ?? undefined,
      showWorktreeCountsInSidebar:
        input.showWorktreeCountsInSidebar ?? undefined,
      showDirtyWorktreesInActionCenter:
        input.showDirtyWorktreesInActionCenter ?? undefined,
      showDirtyWorktreesInSidebar:
        input.showDirtyWorktreesInSidebar ?? undefined,
      showWorktreesWithoutRequestInActionCenter:
        input.showWorktreesWithoutRequestInActionCenter ?? undefined,
      showWorktreesWithoutRequestInSidebar:
        input.showWorktreesWithoutRequestInSidebar ?? undefined,
    };
    const result = await prisma.actionCenterSettings.upsert({
      where: { id: "default" },
      create: { id: "default", ...preferences },
      update: preferences,
    });
    agentEventBus.publish(ACTION_CENTER_SETTINGS_CHANGED_TOPIC, {
      actionCenterSettingsChanged: result,
    });
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
    void this.requests?.refresh().catch(() => undefined);
    return result;
  }

  async refresh(forcePullRequests = false) {
    return this.requests
      ? this.requests.refresh(undefined, forcePullRequests)
      : true;
  }

  private applyProviderWarning(request: ActionCenterRequestView) {
    if (
      this.requests
        ?.getWarnings()
        .some((warning) => warning.startsWith(request.provider))
    ) {
      request.canMerge = false;
      request.mergeBlockedReason =
        "Provider refresh is incomplete. Open the request to recheck readiness.";
    }
  }

  async bulkMergeRequests(only?: {
    provider: ActionCenterRequestView["provider"];
    id: string;
  }): Promise<ActionCenterRequestView[]> {
    if (!this.requests) return [];
    let id: string | undefined;
    if (only) {
      // A retained batch may resume before the first account scan on startup.
      if (this.requests.currentAccountKey(only.provider) === undefined)
        await this.requests.refresh([only.provider]);
      const account = this.requests.currentAccountKey(only.provider);
      if (!account) return [];
      id = actionCenterRequestId(only.provider, account, only.id);
    }
    const records = await queryFullActionCenterRequests(
      await getPrismaClient(),
      id,
    );
    const requests: ActionCenterRequestView[] = [];
    for (const { provider, accountKey, payloadJson } of records) {
      // The connection may have changed while the saved queue was being read.
      if (
        (provider !== "GITHUB" && provider !== "GITLAB") ||
        this.requests.currentAccountKey(provider) !== accountKey
      )
        continue;
      const { request } = JSON.parse(payloadJson) as {
        request: ActionCenterRequestView;
      };
      if (request.provider !== provider) continue;
      this.applyProviderWarning(request);
      requests.push(request);
    }
    return requests;
  }

  async list(
    input: {
      first?: number | null;
      after?: string | null;
      surface?: string | null;
      resourceKinds?: string[] | null;
    } = {},
  ) {
    const prisma = await getPrismaClient();
    const first = Math.max(1, Math.min(input.first ?? 50, 200));
    const scope = JSON.stringify([
      input.surface ?? "FULL",
      [...(input.resourceKinds ?? [])].sort(),
    ]);
    // Read requests and worktree cards with the index so a concurrent push cannot change
    // section counts, sidebar visibility or cursor order during hydration.
    const { index, selectedRows, records, worktreeRows, worktrees } =
      await prisma.$transaction(async (transaction) => {
        const index = await queryActionCenterIndex(transaction, {
          first,
          surface: input.surface,
          resourceKinds: input.resourceKinds,
          cursor: decodeCursor(input.after, scope),
          verifiedWorktrees: this.requests?.worktreesWithoutRequest(),
        });
        const selectedRows = index.rows.slice(0, first);
        const requestIds = selectedRows
          .filter(
            (row) =>
              row.resourceKind === "PULL_REQUEST" ||
              row.resourceKind === "MERGE_REQUEST",
          )
          .map((row) => row.resourceId);
        const records = requestIds.length
          ? await transaction.actionCenterRequest.findMany({
              where: { id: { in: requestIds } },
            })
          : [];
        const worktreeRows = selectedRows.filter(
          (row) => row.resourceKind === "WORKTREE",
        );
        const worktrees = await loadWorktrees(
          transaction,
          worktreeRows.map((row) => row.resourceId),
        );
        return { index, selectedRows, records, worktreeRows, worktrees };
      });
    const runIds = selectedRows.flatMap((row) =>
      row.resourceKind === "PLAN" || row.resourceKind === "SESSION"
        ? [row.resourceId]
        : [],
    );
    const workflowRunIds = selectedRows.flatMap((row) =>
      row.resourceKind === "WORKFLOW" ? [row.resourceId] : [],
    );
    const buildIds = selectedRows.flatMap((row) =>
      row.resourceKind === "BUILD" ? [row.resourceId] : [],
    );
    const [runs, workflowRuns, builds] = await Promise.all([
      runIds.length
        ? prisma.agentRun.findMany({
            where: { id: { in: runIds } },
            take: runIds.length,
            include: {
              worktree: { include: worktreeInclude },
              questionBatches: {
                where: { status: "PENDING" },
                orderBy: { createdAt: "asc" },
                include: questionInclude,
              },
            },
          })
        : Promise.resolve([]),
      workflowRunIds.length
        ? prisma.workflowRun.findMany({
            where: { id: { in: workflowRunIds } },
            take: workflowRunIds.length,
            include: {
              workflow: true,
              attempts: {
                where: { supersededAt: null },
                include: {
                  questionBatches: {
                    where: { status: "PENDING" },
                    orderBy: { createdAt: "asc" },
                    include: questionInclude,
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
      buildIds.length
        ? prisma.build.findMany({
            where: { id: { in: buildIds } },
            take: buildIds.length,
            include: {
              worktree: { include: worktreeInclude },
              codebase: { include: { repository: true } },
              configuration: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const worktreeById = new Map(
      worktrees.map((worktree) => [worktree.id, worktree]),
    );
    const workflowWorktreeIds = new Set<string>();
    for (const run of workflowRuns) {
      const id = workflowWorktreeId(run.sessionDataJson);
      if (id && !worktreeById.has(id)) workflowWorktreeIds.add(id);
    }
    for (const worktree of await loadWorktrees(prisma, [
      ...workflowWorktreeIds,
    ]))
      worktreeById.set(worktree.id, worktree);

    const indexedReasons = new Map(
      selectedRows.map((row) => [row.key, row.reason as ActionCenterReason]),
    );
    const hydratedItems: ActionCenterItemView[] = [];
    for (const {
      resourceId: id,
      key,
      updatedAt,
      reason,
      secondaryReason,
    } of worktreeRows) {
      const worktree = worktreeById.get(id);
      if (
        !worktree ||
        (reason !== "DIRTY_WORKTREE" && reason !== "WORKTREE_WITHOUT_REQUEST")
      )
        continue;
      hydratedItems.push({
        key,
        resourceKind: "WORKTREE",
        resourceId: id,
        reason,
        secondaryReason,
        href: `/dashboard/worktrees/${encodeURIComponent(id)}`,
        displayNumber: null,
        label: worktree.codebase.repository.name,
        summary: worktree.codebase.agent.name,
        status: reason === "DIRTY_WORKTREE" ? "DIRTY" : "NO_OPEN_REQUEST",
        phase: null,
        error: null,
        createdAt: iso(worktree.createdAt),
        updatedAt,
        worktree: {
          ...worktree,
          codebaseRepositoryId: worktree.codebase.repositoryId,
        },
        questionBatches: [],
        buildRun: null,
        failureFingerprint: null,
        dismissalFingerprint: null,
      });
    }

    if (records.length) {
      const parsed = records.map((record) => ({
        record,
        data: JSON.parse(record.payloadJson) as {
          label: string;
          worktreeId: string | null;
          request: ActionCenterRequestView;
        },
      }));
      const worktreeIds = parsed.flatMap(({ data }) =>
        data.worktreeId ? [data.worktreeId] : [],
      );
      const worktrees = worktreeIds.length
        ? await prisma.worktree.findMany({
            where: { id: { in: worktreeIds } },
            include: worktreeInclude,
          })
        : [];
      for (const { record, data } of parsed) {
        const request = data.request;
        const reason = requestReason(request);
        const worktree =
          worktrees.find((worktree) => worktree.id === data.worktreeId) ?? null;
        // Provider links match a source branch, but the checkout can move between scans.
        request.failingPipelines ??= [];
        request.codebaseRepositoryId =
          request.headMatches !== false &&
          worktree?.availability === "AVAILABLE" &&
          worktree.missingAt === null &&
          worktree.branch &&
          worktree.branch === request.branch &&
          worktree.headSha &&
          worktree.headSha === request.headSha &&
          FAILED_REQUEST_PIPELINE_STATUSES.includes(
            request.pipelineStatus.toUpperCase(),
          ) &&
          (request.provider === "GITHUB" || request.failingPipelines.length > 0)
            ? worktree.codebase.repositoryId
            : null;
        this.applyProviderWarning(request);
        const href =
          request.provider === "GITHUB"
            ? `/github/pull-requests/${request.repositoryName.split("/").map(encodeURIComponent).join("/")}/${request.number}`
            : `/gitlab/merge-requests/${encodeURIComponent(request.repositoryId)}/${request.number}`;
        const key = `${record.resourceKind}:${record.id}`;
        hydratedItems.push({
          key,
          resourceKind: record.resourceKind as ActionCenterResourceKind,
          reason,
          resourceId: record.id,
          href,
          displayNumber: request.number,
          label: data.label,
          summary: `${request.repositoryName} · ${request.branch}`,
          status: request.draft ? "DRAFT" : "OPEN",
          phase: null,
          error: null,
          createdAt: record.createdAt.toISOString(),
          updatedAt: record.updatedAt.toISOString(),
          worktree,
          questionBatches: [],
          buildRun: null,
          failureFingerprint: null,
          dismissalFingerprint: null,
          request,
        });
      }
    }
    for (const run of runs) {
      const key = `${run.kind}:${run.id}`;
      const reason = indexedReasons.get(key);
      if (!reason) continue;
      const questions = run.questionBatches.map((batch) =>
        mapQuestionBatch(batch, null),
      );
      const fingerprint =
        reason === "FAILED"
          ? failureFingerprint(
              run.kind as ActionCenterResourceKind,
              run.id,
              run.finishedAt ?? run.updatedAt,
            )
          : null;
      hydratedItems.push({
        key,
        resourceKind: run.kind as "PLAN" | "SESSION",
        reason,
        resourceId: run.id,
        href: runHref(run.kind, run.id),
        displayNumber: run.displayNumber,
        label: compactPrompt(run.initialPrompt),
        summary:
          [run.repositoryName, run.branch].filter(Boolean).join(" · ") || null,
        status: run.status,
        phase: run.phase,
        error: run.error,
        createdAt: iso(run.createdAt),
        updatedAt: iso(run.updatedAt),
        worktree: run.worktree,
        questionBatches: reason === "QUESTION" ? questions : [],
        buildRun: null,
        failureFingerprint: fingerprint,
        dismissalFingerprint: null,
      });
    }

    for (const run of workflowRuns) {
      const key = `WORKFLOW:${run.id}`;
      const reason = indexedReasons.get(key);
      if (!reason) continue;
      const worktreeId = workflowWorktreeId(run.sessionDataJson);
      const questions = run.attempts.flatMap((attempt) =>
        attempt.questionBatches.map((batch) =>
          mapQuestionBatch(batch, attempt.kind),
        ),
      );
      const fingerprint =
        reason === "FAILED"
          ? failureFingerprint(
              "WORKFLOW",
              run.id,
              run.finishedAt ?? run.updatedAt,
              run.generation,
            )
          : null;
      hydratedItems.push({
        key,
        resourceKind: "WORKFLOW",
        reason,
        resourceId: run.id,
        href: workflowHref(run.id),
        displayNumber: run.displayNumber,
        label: run.workflow.name,
        summary: run.triggerSubjectKey || null,
        status: run.status,
        phase: run.phase,
        error: run.blockedReason ?? run.error,
        createdAt: iso(run.createdAt),
        updatedAt: iso(run.updatedAt),
        worktree: worktreeId ? (worktreeById.get(worktreeId) ?? null) : null,
        questionBatches: reason === "QUESTION" ? questions : [],
        buildRun: null,
        failureFingerprint: fingerprint,
        dismissalFingerprint: null,
      });
    }

    for (const build of builds) {
      const key = `BUILD:${build.id}`;
      const reason = indexedReasons.get(key);
      if (!reason) continue;
      const fingerprint =
        reason === "FAILED"
          ? failureFingerprint(
              "BUILD",
              build.id,
              build.finishedAt ?? build.updatedAt,
            )
          : null;
      const repository = build.codebase?.repository.name ?? null;
      const configuration = build.configuration?.name ?? null;
      hydratedItems.push({
        key,
        resourceKind: "BUILD",
        reason,
        resourceId: build.id,
        href: buildHref(build.id),
        displayNumber: null,
        label: configuration ?? repository ?? "Xcode build",
        summary:
          [repository, build.worktree?.branch].filter(Boolean).join(" · ") ||
          null,
        status: build.status,
        phase: null,
        error: build.error,
        createdAt: iso(build.createdAt),
        updatedAt: iso(build.updatedAt),
        worktree: build.worktree,
        questionBatches: [],
        buildRun:
          reason === "UNRUN_BUILD"
            ? {
                buildId: build.id,
                destinationType: build.destinationType,
                preferredDestination: parseJson(build.destinationJson),
              }
            : null,
        failureFingerprint: fingerprint,
        dismissalFingerprint:
          reason === "UNRUN_BUILD" ? unrunBuildFingerprint(build.id) : null,
      });
    }

    const hydratedByKey = new Map(
      hydratedItems.map((item) => [item.key, item]),
    );
    const items = selectedRows.flatMap((row) =>
      hydratedByKey.has(row.key) ? [hydratedByKey.get(row.key)!] : [],
    );

    return {
      items,
      warnings: this.requests?.getWarnings() ?? [],
      nextCursor:
        index.rows.length > first
          ? encodeCursor(selectedRows[selectedRows.length - 1]!, scope)
          : null,
      totalCount: index.totalCount,
      needsAttentionCount: index.needsAttentionCount,
      activeCount: index.activeCount,
    };
  }

  async acknowledge(input: AcknowledgeInput): Promise<boolean> {
    const kind = input.resourceKind.trim().toUpperCase();
    if (!RESOURCE_KINDS.includes(kind as ActionCenterResourceKind)) {
      throw new Error("Action Center resource kind is invalid");
    }
    const resourceKind = kind as ActionCenterResourceKind;
    const prisma = await getPrismaClient();
    let current: string | null = null;
    if (resourceKind === "PLAN" || resourceKind === "SESSION") {
      const run = await prisma.agentRun.findUnique({
        where: { id: input.resourceId },
        select: {
          id: true,
          kind: true,
          status: true,
          finishedAt: true,
          updatedAt: true,
        },
      });
      if (run?.kind === resourceKind && run.status === "FAILED") {
        current = failureFingerprint(
          resourceKind,
          run.id,
          run.finishedAt ?? run.updatedAt,
        );
      }
    } else if (resourceKind === "WORKFLOW") {
      const run = await prisma.workflowRun.findUnique({
        where: { id: input.resourceId },
        select: {
          id: true,
          status: true,
          generation: true,
          finishedAt: true,
          updatedAt: true,
        },
      });
      if (run?.status === "FAILED") {
        current = failureFingerprint(
          "WORKFLOW",
          run.id,
          run.finishedAt ?? run.updatedAt,
          run.generation,
        );
      }
    } else if (resourceKind === "BUILD") {
      const build = await prisma.build.findUnique({
        where: { id: input.resourceId },
        select: { id: true, status: true, finishedAt: true, updatedAt: true },
      });
      if (build?.status === "FAILED") {
        current = failureFingerprint(
          "BUILD",
          build.id,
          build.finishedAt ?? build.updatedAt,
        );
      }
    }
    if (!current || current !== input.failureFingerprint) {
      throw new Error("Action Center failure is no longer current");
    }
    await prisma.actionCenterAcknowledgement.upsert({
      where: {
        resourceKind_resourceId_failureFingerprint: {
          resourceKind,
          resourceId: input.resourceId,
          failureFingerprint: current,
        },
      },
      create: {
        id: randomUUID(),
        resourceKind,
        resourceId: input.resourceId,
        failureFingerprint: current,
      },
      update: { acknowledgedAt: new Date() },
    });
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
    return true;
  }

  async dismiss(input: DismissInput): Promise<boolean> {
    const resourceKind = input.resourceKind.trim().toUpperCase();
    if (resourceKind !== "BUILD") {
      throw new Error("Only unrun builds can be dismissed");
    }
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { id: input.resourceId },
      include: {
        artifacts: { select: { kind: true } },
        deployments: { select: { id: true } },
        worktree: { select: { id: true, availability: true, missingAt: true } },
      },
    });
    if (
      !build ||
      build.status !== "SUCCEEDED" ||
      !build.worktree ||
      build.worktree.missingAt ||
      build.worktree.availability !== "AVAILABLE" ||
      !build.artifacts.some((artifact) => artifact.kind === "RUNNABLE_APP") ||
      build.deployments.length > 0
    ) {
      throw new Error("Action Center item is no longer dismissible");
    }
    if (build.worktreeId && build.configurationId) {
      const latest = await prisma.build.findFirst({
        where: {
          worktreeId: build.worktreeId,
          configurationId: build.configurationId,
          destinationType: build.destinationType,
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });
      if (latest?.id !== build.id) {
        throw new Error("Action Center item is no longer dismissible");
      }
    }
    const current = unrunBuildFingerprint(build.id);
    if (current !== input.dismissalFingerprint) {
      throw new Error("Action Center dismissal is no longer current");
    }
    await prisma.actionCenterAcknowledgement.upsert({
      where: {
        resourceKind_resourceId_failureFingerprint: {
          resourceKind,
          resourceId: build.id,
          failureFingerprint: current,
        },
      },
      create: {
        id: randomUUID(),
        resourceKind,
        resourceId: build.id,
        failureFingerprint: current,
      },
      update: { acknowledgedAt: new Date() },
    });
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
    return true;
  }

  subscribe() {
    const events = agentEventBus.iterate<
      | { actionCenterChanged: boolean }
      | {
          actionCenterSettingsChanged: {
            showDirtyWorktreesInActionCenter: boolean;
            showWorktreesWithoutRequestInActionCenter: boolean;
          };
        }
      | { worktreeOverviewChanged: unknown }
    >([
      ACTION_CENTER_CHANGED_TOPIC,
      ACTION_CENTER_SETTINGS_CHANGED_TOPIC,
      WORKTREE_CHANGED_TOPIC,
    ]);
    let showWorktrees: boolean | undefined;
    const changes = filterAsyncIterator(events, async (event) => {
      if ("actionCenterChanged" in event) return true;
      if ("actionCenterSettingsChanged" in event) {
        // saveSettings also sends the ordinary Action Center change signal.
        const settings = event.actionCenterSettingsChanged;
        showWorktrees =
          settings.showDirtyWorktreesInActionCenter ||
          settings.showWorktreesWithoutRequestInActionCenter;
        return false;
      }
      if (showWorktrees === undefined) {
        // A transient read failure should not end the subscription. The index
        // still enforces visibility, so invalidate and retry on the next scan.
        const settings = await this.settings().catch(() => null);
        if (settings)
          showWorktrees =
            settings.showDirtyWorktreesInActionCenter ||
            settings.showWorktreesWithoutRequestInActionCenter;
      }
      return showWorktrees ?? true;
    });
    return {
      ...changes,
      async next() {
        const result = await changes.next();
        return result.done
          ? result
          : { done: false as const, value: { actionCenterChanged: true } };
      },
    };
  }

  subscribeSettings() {
    return agentEventBus.iterate(ACTION_CENTER_SETTINGS_CHANGED_TOPIC);
  }
}
