import { publishIntegrationConfiguration } from "@/services/integration-configuration-events";
import "server-only";
import {
  cachedReviewerDirectory,
  clearReviewerDirectory,
} from "@/services/reviewers/directory-cache";
import {
  externalPipelineActionsService,
  eligibleExternalJob,
  activeStates,
  type ExternalAction,
  type ActionOrigin,
} from "./external-pipeline-actions";
import {
  combineExternalStatuses,
  type GitLabCommitStatus,
} from "./external-statuses";

import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { normalizeGitOrigin } from "@ai-development-environment/agent-contract/codebases";

import { getPrismaClient } from "@/data/prisma-client";
import {
  hasLocalSourceWorktrees,
  recoverMergeReservations,
  withMergeReservation,
} from "@/services/operation-locks/operation-locks.service";
import {
  MergeSyncNotSubmittedError,
  type MergeSyncReadiness,
} from "@/services/worktrees/merge-branch-sync";
import type { BulkMergeReview } from "@/services/worktrees/bulk-merge-review";
import { requestStatusBlocker } from "@/services/action-center/request-pipeline-status";
import { mapIntegrationRequests } from "@/services/integration-request";
import { checkedOutBranchCandidates } from "@/services/pipeline-scope";
import type { PipelineScope } from "@/lib/pipeline-scope";
import {
  CREDENTIALS,
  CredentialService,
  encodeJsonCredential,
} from "@/services/credentials";
import {
  gitlabConnectionSettings,
  readConnectionCredentials,
  readConnectionSettings,
  type GitLabConnectionSettings,
} from "@/services/credentials/connection-settings";
import type { WorkflowEventsService } from "@/services/workflows/workflow-events.service";
import type { PollingService } from "@/services/polling";
import { agentEventBus } from "@/services/agent-control";
import type { GitLabMergeService } from "./gitlab-merge.service";
import {
  GitLabCommentsFeed,
  type GitLabCommentsInput,
} from "./gitlab-comments";
import type { NotificationsService } from "@/services/notifications";
import {
  ACTIVE_GITLAB_PIPELINE_STATUSES,
  isActiveGitLabPipeline,
} from "./pipeline-status";
import { latestGitLabPipelines } from "@/lib/worktree-failing-pipelines";
import type { PipelineCI } from "@/services/worktrees/pipeline-repair";

import type {
  GitLabApiCallView,
  GitLabAutoRetryRuleView,
  GitLabCacheEntryDetailView,
  GitLabCacheEntryView,
  GitLabDiscussionView,
  GitLabJobView,
  GitLabMergeRequestDetailView,
  GitLabMergeRequestScope,
  GitLabMergeRequestState,
  GitLabMergeRequestSummaryField,
  GitLabMergeRequestView,
  SubmitGitLabMergeRequestMergeInput,
  GitLabPipelineMergeRequestView,
  GitLabPipelineStatus,
  GitLabPipelineView,
  GitLabProjectCandidateView,
  GitLabProjectView,
  GitLabRequestSource,
  GitLabReviewOutcome,
  GitLabSettingsView,
  GitLabUserView,
  GitLabWebhookDeliveryView,
  GitLabWebhookSetupView,
  Paginated,
} from "./types";

const SETTINGS_ID = "default";
const MIN_GITLAB_VERSION = { major: 19, minor: 2 };
const MIN_TTL_SECONDS = 0;
const MAX_TTL_SECONDS = 24 * 60 * 60;
const MAX_PAGE_SIZE = 100;
const MAX_PIPELINES_PER_PAGE = 200;
const MAX_BRANCH_LOOKUP_PAGES = 10;
const WEBHOOK_REPLAY_WINDOW_SECONDS = 5 * 60;
export const GITLAB_PIPELINE_STATUS_CHANGED_TOPIC =
  "gitlab:pipeline-status-changed";
const WEBHOOK_EVENTS = {
  merge_requests_events: true,
  note_events: true,
  pipeline_events: true,
  job_events: true,
  push_events: true,
  enable_ssl_verification: true,
} as const;

type QueryValue = string | number | boolean | null | undefined;
type Query = Record<string, QueryValue | QueryValue[]>;
type WebhookSecrets = Record<string, string>;

function projectCacheInvalidation(projectId: string) {
  return {
    OR: [
      {
        endpoint: {
          contains: `/projects/${encodeURIComponent(projectId)}/`,
        },
      },
      {
        // Global lists can contain this project's newly created or updated MRs.
        operation: {
          in: [
            "GitLabMergeRequests",
            "GitLabCommentMergeRequests",
            "GitLabWorktreeMergeRequests",
          ],
        },
        endpoint: { contains: "/api/v4/merge_requests?" },
      },
    ],
  };
}

type RateLimit = {
  limit: number | null;
  remaining: number | null;
  resetAt: Date | null;
  requestId: string | null;
};

type RawResponse<T> = {
  servedStale?: boolean;
  data: T;
  status: number;
  headers: Headers;
  endpoint: string;
  rateLimit: RateLimit;
};

type RawGitLabUser = {
  id: number;
  username: string;
  name: string;
  avatar_url?: string | null;
  web_url: string;
};

type RawGitLabProject = {
  id: number;
  name: string;
  path_with_namespace: string;
  web_url: string;
  default_branch?: string | null;
  visibility: string;
  merge_method?: string;
  automatic_rebase_enabled?: boolean;
  squash_option?: string;
  remove_source_branch_after_merge?: boolean;
};

type PipelineFilters = {
  scope?: PipelineScope | null;
  ref?: string | null;
  status?: GitLabPipelineStatus | null;
  statuses?: GitLabPipelineStatus[] | null;
  source?: string | null;
};

type RawGitLabPipeline = {
  scope_branch?: string;
  id: number;
  iid?: number | null;
  project_id: number;
  ref: string;
  sha: string;
  source: string;
  status: string;
  web_url: string;
  started_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  finished_at?: string | null;
  duration?: number | null;
  queued_duration?: number | null;
};

type RawGitLabJob = {
  id: number;
  pipeline: { id: number };
  name: string;
  stage: string;
  status: string;
  ref: string;
  web_url: string;
  allow_failure: boolean;
  created_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration?: number | null;
  queued_duration?: number | null;
  retried?: boolean;
};

type RawGitLabMergeRequest = {
  id: number;
  iid: number;
  project_id: number;
  references?: { full?: string };
  source_project_id?: number | null;
  head_pipeline?: RawGitLabPipeline | null;
  user?: { can_merge?: boolean };
  merge_user?: RawGitLabUser | null;
  should_remove_source_branch?: boolean;
  force_remove_source_branch?: boolean;
  squash?: boolean;
  title: string;
  description?: string | null;
  state: string;
  draft?: boolean;
  web_url: string;
  source_branch: string;
  target_branch: string;
  sha: string;
  author: RawGitLabUser;
  reviewers?: RawGitLabUser[];
  labels?: string[];
  detailed_merge_status?: string;
  diverged_commits_count?: number | null;
  merge_when_pipeline_succeeds?: boolean;
  squash_on_merge?: boolean;
  has_conflicts?: boolean;
  blocking_discussions_resolved?: boolean;
  changes_count?: string | null;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
};

type RawGitLabDiscussion = {
  id: string;
  individual_note: boolean;
  notes: Array<{
    id: number;
    body: string;
    author: RawGitLabUser;
    created_at: string;
    updated_at: string;
    system: boolean;
    resolvable: boolean;
    resolved?: boolean | null;
    resolved_by?: RawGitLabUser | null;
    web_url?: string | null;
    position?: {
      new_path?: string | null;
      old_path?: string | null;
      old_line?: number | null;
      new_line?: number | null;
    } | null;
  }>;
};

export class GitLabRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number | null,
    readonly requestId: string | null = null,
  ) {
    super(message);
    this.name = "GitLabRequestError";
  }
}

function json(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [
        key,
        canonicalize((value as Record<string, unknown>)[key]),
      ]),
  );
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

const SENSITIVE_REQUEST_KEY =
  /(?:authorization|password|private.?key|secret|signature|token)$/i;

function sanitizeRequestValue(
  value: unknown,
  key = "",
  insideVariables = false,
): unknown {
  if (SENSITIVE_REQUEST_KEY.test(key) || (insideVariables && key === "value")) {
    return "[REDACTED]";
  }
  const childInsideVariables = insideVariables || key === "variables";
  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeRequestValue(item, "", childInsideVariables),
    );
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([itemKey, item]) => [
      itemKey,
      sanitizeRequestValue(item, itemKey, childInsideVariables),
    ]),
  );
}

export function gitLabMutationRequestSummary(body: unknown): string {
  return stableStringify(sanitizeRequestValue(body ?? {})).slice(0, 1000);
}

function sanitizedError(error: unknown, token?: string | null): string {
  const raw = error instanceof Error ? error.message : String(error);
  return (token ? raw.replaceAll(token, "[REDACTED]") : raw).slice(0, 1000);
}

function positiveInt(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseGitLabRateLimitHeaders(headers: Headers): RateLimit {
  const reset = positiveInt(headers.get("ratelimit-reset"));
  return {
    limit: positiveInt(headers.get("ratelimit-limit")),
    remaining: positiveInt(headers.get("ratelimit-remaining")),
    resetAt: reset === null ? null : new Date(reset * 1000),
    requestId: headers.get("x-request-id"),
  };
}

function pageValue(value: string | null): number | null {
  const parsed = positiveInt(value);
  return parsed && parsed > 0 ? parsed : null;
}

function mapUser(user: RawGitLabUser): GitLabUserView {
  return {
    id: String(user.id),
    username: user.username,
    name: user.name,
    avatarUrl: user.avatar_url ?? null,
    webUrl: user.web_url,
  };
}

export function mapGitLabPipelineStatus(status: string): GitLabPipelineStatus {
  const normalized = status.toUpperCase();
  const supported = new Set<string>([
    "CREATED",
    "WAITING_FOR_RESOURCE",
    "PREPARING",
    "PENDING",
    "RUNNING",
    "SUCCESS",
    "FAILED",
    "CANCELED",
    "CANCELING",
    "WAITING_FOR_CALLBACK",
    "SKIPPED",
    "MANUAL",
    "SCHEDULED",
  ]);
  return supported.has(normalized)
    ? (normalized as GitLabPipelineStatus)
    : "UNKNOWN";
}

function mapPipeline(pipeline: RawGitLabPipeline): GitLabPipelineView {
  return {
    id: String(pipeline.id),
    projectId: String(pipeline.project_id),
    iid: pipeline.iid == null ? null : String(pipeline.iid),
    ref: pipeline.ref,
    branch: pipeline.scope_branch ?? pipeline.ref,
    sha: pipeline.sha,
    source: pipeline.source,
    status: mapGitLabPipelineStatus(pipeline.status),
    webUrl: pipeline.web_url,
    mergeRequests: [],
    worktreeId: null,
    worktreeHighlightColor: null,
    startedAt: pipeline.started_at ?? null,
    createdAt: pipeline.created_at ?? null,
    updatedAt: pipeline.updated_at ?? null,
    finishedAt: pipeline.finished_at ?? null,
    duration: pipeline.duration ?? null,
    queuedDuration: pipeline.queued_duration ?? null,
  };
}

function gitLabPipelineCI(pipelines: GitLabPipelineView[]): PipelineCI {
  if (
    pipelines.some(
      ({ status }) => isActiveGitLabPipeline(status) || status === "SCHEDULED",
    )
  )
    return { passed: false, failures: [] };

  const passed =
    pipelines.some(({ status }) => status === "SUCCESS") &&
    pipelines.every(({ status }) => ["SUCCESS", "SKIPPED"].includes(status));
  const failed = pipelines.filter(({ status }) => status === "FAILED");
  const terminalStatus =
    pipelines.find(({ status }) => ["CANCELED", "MANUAL"].includes(status))
      ?.status ?? pipelines.find(({ status }) => status === "SKIPPED")?.status;
  return {
    passed,
    failures: failed.map(({ id, status, webUrl, sha, projectId }) => ({
      provider: "GITLAB",
      id,
      status,
      url: webUrl || null,
      headSha: sha,
      projectId,
    })),
    ...(failed.length
      ? {
          failureKey: JSON.stringify(
            failed.map(({ id, updatedAt }) => [id, updatedAt]).sort(),
          ),
        }
      : !passed && terminalStatus
        ? { terminalStatus }
        : {}),
  };
}

export function resolveGitLabPipelineBranch(
  pipeline: Pick<GitLabPipelineView, "ref" | "source"> &
    Partial<Pick<GitLabPipelineView, "projectId">>,
  mergeRequests: GitLabPipelineMergeRequestView[],
): string {
  const syntheticRef = pipeline.ref.match(
    /^refs\/merge-requests\/(\d+)\/(?:head|merge)$/,
  );
  const matchingMergeRequest = syntheticRef
    ? mergeRequests.find(
        (mergeRequest) =>
          mergeRequest.iid === Number(syntheticRef[1]) &&
          (!pipeline.projectId ||
            mergeRequest.projectId === pipeline.projectId),
      )
    : mergeRequests.find(
        (mergeRequest) => mergeRequest.sourceBranch === pipeline.ref,
      );
  if (matchingMergeRequest) return matchingMergeRequest.sourceBranch;
  if (
    !syntheticRef &&
    pipeline.source === "merge_request_event" &&
    mergeRequests.length === 1
  ) {
    return mergeRequests[0].sourceBranch;
  }
  return pipeline.ref;
}

function mapJob(job: RawGitLabJob): GitLabJobView {
  return {
    kind: "NATIVE",
    targetUrl: null,
    author: null,
    canRetry:
      !job.retried && ["success", "failed", "canceled"].includes(job.status),
    canCancel: false,
    id: String(job.id),
    pipelineId: String(job.pipeline.id),
    name: job.name,
    stage: job.stage,
    status: mapGitLabPipelineStatus(job.status),
    ref: job.ref,
    webUrl: job.web_url,
    allowFailure: job.allow_failure,
    createdAt: job.created_at ?? null,
    startedAt: job.started_at ?? null,
    finishedAt: job.finished_at ?? null,
    duration: job.duration ?? null,
    queuedDuration: job.queued_duration ?? null,
    retried: job.retried ?? false,
  };
}

type MergeRequestApprovals = {
  approvals_required?: number;
  approvals_left?: number;
  user_has_approved?: boolean;
  approved_by?: Array<{ user: { id: number } }>;
};

function mergeRequestApprovalState(
  mr: GitLabMergeRequestView,
  approval: MergeRequestApprovals | null,
) {
  const required = approval?.approvals_required ?? null;
  const left = approval?.approvals_left ?? null;
  if (mr.detailedMergeStatus === "requested_changes")
    return "CHANGES_REQUESTED";
  if (mr.detailedMergeStatus === "not_approved" || (left != null && left > 0))
    return "REVIEW_REQUIRED";
  if (required != null && required > 0) return left === 0 ? "APPROVED" : null;
  if (approval?.approved_by?.length) return "APPROVED";
  if (
    required === 0 ||
    (required === null && left === null && Array.isArray(approval?.approved_by))
  )
    return "NOT_REQUIRED";
  return null;
}

function mapMergeRequest(mr: RawGitLabMergeRequest): GitLabMergeRequestView {
  return {
    id: String(mr.id),
    iid: mr.iid,
    projectId: String(mr.project_id),
    projectPath: mr.references?.full?.replace(/!\d+$/, "") ?? null,
    sourceProjectId:
      mr.source_project_id == null ? null : String(mr.source_project_id),
    headPipeline: mr.head_pipeline
      ? mapPipeline({
          ...mr.head_pipeline,
          project_id: mr.head_pipeline.project_id ?? mr.project_id,
        })
      : null,
    title: mr.title,
    description: mr.description ?? "",
    state: mr.state.toUpperCase(),
    draft: mr.draft ?? false,
    webUrl: mr.web_url,
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    sha: mr.sha,
    author: mapUser(mr.author),
    reviewers: (mr.reviewers ?? []).map(mapUser),
    labels: mr.labels ?? [],
    detailedMergeStatus: mr.detailed_merge_status ?? "unchecked",
    behindCount: mr.diverged_commits_count ?? null,
    mergeWhenPipelineSucceeds: mr.merge_when_pipeline_succeeds ?? false,
    squashOnMerge: mr.squash_on_merge ?? mr.squash ?? false,
    hasConflicts: mr.has_conflicts ?? false,
    blockingDiscussionsResolved: mr.blocking_discussions_resolved ?? true,
    createdAt: mr.created_at,
    updatedAt: mr.updated_at,
    mergedAt: mr.merged_at ?? null,
    mergeCommitSha: mr.merge_commit_sha ?? null,
    squashCommitSha: mr.squash_commit_sha ?? null,
  };
}

export function mapGitLabDiscussion(
  discussion: RawGitLabDiscussion,
): GitLabDiscussionView {
  return {
    id: discussion.id,
    individualNote: discussion.individual_note,
    notes: discussion.notes.map((note) => ({
      id: String(note.id),
      webUrl: note.web_url ?? null,
      filePath: note.position?.new_path ?? note.position?.old_path ?? null,
      oldLine: note.position?.old_line ?? null,
      newLine: note.position?.new_line ?? null,
      body: note.body,
      author: mapUser(note.author),
      createdAt: note.created_at,
      updatedAt: note.updated_at,
      system: note.system,
      resolvable: note.resolvable,
      resolved: note.resolved ?? false,
      resolvedBy: note.resolved_by ? mapUser(note.resolved_by) : null,
    })),
  };
}

function mapProject(row: {
  id: string;
  name: string;
  pathWithNamespace: string;
  webUrl: string;
  defaultBranch: string | null;
  visibility: string;
  enabled: boolean;
  webhookId: string | null;
  webhookState: string;
  webhookError: string | null;
  webhookConfiguredAt: Date | null;
  webhookLastReceivedAt: Date | null;
}): GitLabProjectView {
  return {
    ...row,
    webhookConfiguredAt: row.webhookConfiguredAt?.toISOString() ?? null,
    webhookLastReceivedAt: row.webhookLastReceivedAt?.toISOString() ?? null,
  };
}

export function normalizeGitLabBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("The GitLab instance URL is not a valid URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("The GitLab instance URL must use HTTPS");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "The GitLab instance URL must not contain credentials, a query, or a fragment",
    );
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

function apiRoot(baseUrl: string): URL {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/v4/`;
  return url;
}

export function gitLabVersionSupported(version: string): boolean {
  const match = version.match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (
    major > MIN_GITLAB_VERSION.major ||
    (major === MIN_GITLAB_VERSION.major && minor >= MIN_GITLAB_VERSION.minor)
  );
}

function buildQuery(query: Query | undefined): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of Object.keys(query ?? {}).sort()) {
    const values = Array.isArray(query?.[key]) ? query?.[key] : [query?.[key]];
    for (const value of values ?? []) {
      if (value !== undefined && value !== null)
        params.append(key, String(value));
    }
  }
  return params;
}

export function gitLabRestCacheKey(input: {
  baseUrl: string;
  operation: string;
  path: string;
  query?: Query;
}): string {
  return createHash("sha256")
    .update(
      stableStringify({
        instance: createHash("sha256").update(input.baseUrl).digest("hex"),
        operation: input.operation,
        path: input.path,
        query: [...buildQuery(input.query).entries()].sort(
          ([firstKey, firstValue], [secondKey, secondValue]) =>
            firstKey.localeCompare(secondKey) ||
            firstValue.localeCompare(secondValue),
        ),
      }),
    )
    .digest("hex");
}

export function serializeGitLabResponseHeaders(headers: Headers): string {
  return JSON.stringify(Object.fromEntries(headers.entries()));
}

export function parseGitLabResponseHeaders(
  value: string | null | undefined,
): Headers {
  if (!value) return new Headers();
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return new Headers();
    }
    return new Headers(
      Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      ),
    );
  } catch {
    return new Headers();
  }
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function owns(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function changeCurrent(value: unknown): unknown {
  if (Array.isArray(value)) return value[1];
  const change = recordValue(value);
  return change.current;
}

function reviewerChange(value: unknown): {
  previous: Array<Record<string, unknown>>;
  current: Array<Record<string, unknown>>;
} {
  const change = recordValue(value);
  const values = Array.isArray(value)
    ? value
    : [change.previous, change.current];
  const reviewers = (candidate: unknown) =>
    Array.isArray(candidate)
      ? candidate.map(recordValue).filter((item) => Object.keys(item).length)
      : [];
  return {
    previous: reviewers(values[0]),
    current: reviewers(values[1]),
  };
}

export function gitLabWebhookTriggerKinds(
  payload: Record<string, unknown>,
): string[] {
  const kind = String(payload.object_kind ?? "").toLowerCase();
  const attributes = recordValue(payload.object_attributes);
  const changes = recordValue(payload.changes);
  const action = String(attributes.action ?? "").toLowerCase();
  const status = String(attributes.status ?? "").toLowerCase();
  const triggerKinds: string[] = [];

  if (kind === "merge_request") {
    const becameReady =
      action === "update" &&
      owns(changes, "draft") &&
      changeCurrent(changes.draft) === false;
    if (["open", "reopen"].includes(action) || becameReady) {
      triggerKinds.push("GITLAB_MR_STATE");
    }
    if (["close", "merge"].includes(action)) {
      triggerKinds.push("GITLAB_MR_CLOSED");
    }
    if (
      action === "update" &&
      typeof attributes.oldrev === "string" &&
      attributes.oldrev.trim()
    ) {
      triggerKinds.push("GITLAB_MR_SYNCHRONIZED");
    }
    if (action === "approved" || action === "approval") {
      triggerKinds.push("GITLAB_REVIEW_APPROVED");
    }
    if (action === "update" && owns(changes, "labels")) {
      triggerKinds.push("GITLAB_MR_LABEL");
    }
  } else if (kind === "note") {
    const mergeRequest = recordValue(payload.merge_request);
    if (!Object.keys(mergeRequest).length) return [];
    triggerKinds.push("GITLAB_REVIEW_COMMENT", "GITLAB_NOTE_COMMAND");
    const body = String(attributes.note ?? "");
    if (body.includes("/submit_review requested_changes")) {
      triggerKinds.push("GITLAB_REVIEW_CHANGES_REQUESTED");
    }
    if (body.includes("/submit_review approve")) {
      triggerKinds.push("GITLAB_REVIEW_APPROVED");
    }
  } else if (kind === "pipeline") {
    triggerKinds.push("GITLAB_PIPELINE_STATUS_CHANGED");
    if (["success", "failed", "canceled", "skipped"].includes(status)) {
      triggerKinds.push("GITLAB_PIPELINE_RESULT");
    }
    if (status === "failed") triggerKinds.push("GITLAB_PIPELINE_FAILED");
    if (status === "success") triggerKinds.push("GITLAB_PIPELINE_SUCCEEDED");
  } else if (kind === "build") {
    triggerKinds.push("GITLAB_JOB_STATUS_CHANGED");
  } else if (kind === "push") {
    const project = recordValue(payload.project);
    const defaultBranch = String(project.default_branch ?? "");
    const ref = String(payload.ref ?? "");
    if (defaultBranch && ref === `refs/heads/${defaultBranch}`) {
      triggerKinds.push("GITLAB_PUSH_DEFAULT");
    }
  }

  return [...new Set(triggerKinds)];
}

export function gitLabWebhookRequestsReview(
  payload: Record<string, unknown>,
  viewer: { id: string | null; username: string | null },
): boolean {
  if (String(payload.object_kind ?? "").toLowerCase() !== "merge_request") {
    return false;
  }
  if (!viewer.id && !viewer.username) return false;
  const attributes = recordValue(payload.object_attributes);
  const action = String(attributes.action ?? "").toLowerCase();
  const matchesViewer = (reviewer: Record<string, unknown>) =>
    (viewer.id != null && String(reviewer.id ?? "") === viewer.id) ||
    (viewer.username != null &&
      String(reviewer.username ?? "").toLowerCase() ===
        viewer.username.toLowerCase());

  if (["open", "reopen"].includes(action)) {
    return Array.isArray(payload.reviewers)
      ? payload.reviewers.map(recordValue).some(matchesViewer)
      : false;
  }
  if (action !== "update") return false;
  const changes = recordValue(payload.changes);
  if (!owns(changes, "reviewers")) return false;
  const reviewers = reviewerChange(changes.reviewers);
  const current = reviewers.current.find(matchesViewer);
  if (!current) return false;
  return (
    current.re_requested === true || !reviewers.previous.some(matchesViewer)
  );
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

export function gitLabWebhookProjectId(
  payload: Record<string, unknown>,
): string | null {
  const project = payload.project;
  if (project && typeof project === "object" && "id" in project) {
    return String((project as { id: unknown }).id);
  }
  return typeof payload.project_id === "number"
    ? String(payload.project_id)
    : null;
}

export function verifyGitLabWebhookSignature(input: {
  rawBody: string;
  webhookId: string;
  timestamp: string;
  signature: string;
  signingToken: string;
  now?: number;
}): void {
  const seconds = Number(input.timestamp);
  const now = input.now ?? Date.now();
  if (
    !Number.isFinite(seconds) ||
    Math.abs(now / 1000 - seconds) > WEBHOOK_REPLAY_WINDOW_SECONDS
  ) {
    throw new Error("GitLab webhook timestamp is outside the replay window");
  }
  if (!input.signingToken.startsWith("whsec_")) {
    throw new Error("Invalid GitLab webhook signing token");
  }
  const key = Buffer.from(input.signingToken.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key)
    .update(`${input.webhookId}.${input.timestamp}.${input.rawBody}`)
    .digest();
  const candidates = input.signature.split(/\s+/).flatMap((item) => {
    const [version, encoded] = item.split(",", 2);
    if (version !== "v1" || !encoded) return [];
    try {
      return [Buffer.from(encoded, "base64")];
    } catch {
      return [];
    }
  });
  if (
    !candidates.some(
      (candidate) =>
        candidate.length === expected.length &&
        timingSafeEqual(candidate, expected),
    )
  ) {
    throw new Error("Invalid GitLab webhook signature");
  }
}

export class GitLabService {
  private mergeCoordinator?: GitLabMergeService;
  private readonly commentFeed = new GitLabCommentsFeed();

  setMergeCoordinator(coordinator: GitLabMergeService): void {
    this.mergeCoordinator = coordinator;
  }

  mergeOptions(projectId: string, iid: number, worktreeId?: string | null) {
    if (!this.mergeCoordinator)
      throw new Error("GitLab merge service is unavailable");
    return this.mergeCoordinator.options(projectId, iid, worktreeId);
  }

  private async mergeRequestApprovals(
    projectId: string,
    iid: number,
    force: boolean,
    allowStaleOnError = !force,
  ) {
    const response = await this.get<MergeRequestApprovals>({
      path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}/approvals`,
      operation: "GitLabMergeRequestApprovals",
      source: "MERGE_REQUESTS_PAGE",
      allowStaleOnError,
      force,
    });
    return response.data;
  }

  async actionCenterApproval(
    projectId: string,
    iid: number,
    viewerId: string,
    force = false,
  ): Promise<boolean> {
    const approval = await this.mergeRequestApprovals(
      projectId,
      iid,
      force,
      false,
    );
    return (
      approval.user_has_approved ??
      approval.approved_by?.some(({ user }) => String(user.id) === viewerId) ??
      false
    );
  }

  submitMerge(input: SubmitGitLabMergeRequestMergeInput) {
    if (!this.mergeCoordinator)
      throw new Error("GitLab merge service is unavailable");
    return this.mergeCoordinator.submit(input);
  }

  cancelAutoMerge(projectId: string, iid: number) {
    if (!this.mergeCoordinator)
      throw new Error("GitLab merge service is unavailable");
    return this.mergeCoordinator.cancel(projectId, iid);
  }

  retryMergeFollowUps(projectId: string, iid: number) {
    if (!this.mergeCoordinator)
      throw new Error("GitLab merge service is unavailable");
    return this.mergeCoordinator.retryFollowUps(projectId, iid);
  }

  async mergeOperation(projectId: string, iid: number) {
    return this.mergeCoordinator?.operation(projectId, iid) ?? null;
  }

  async worktreeMergeOperations(worktreeIds: string[]) {
    return this.mergeCoordinator?.worktreeMergeOperations(worktreeIds) ?? [];
  }

  async mergeReadiness(projectId: string, iid: number, force = true) {
    const mr = (
      await this.get<RawGitLabMergeRequest>({
        path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}`,
        operation: "GitLabMergeReadiness",
        source: "MERGE_REQUEST_DETAILS",
        query: {
          include_rebase_in_progress: true,
          include_diverged_commits_count: true,
        },
        force,
        allowStaleOnError: false,
      })
    ).data;
    const project = (
      await this.get<RawGitLabProject>({
        path: `/projects/${encodeURIComponent(projectId)}`,
        operation: "GitLabMergeProjectPolicy",
        source: "MERGE_REQUEST_DETAILS",
        force,
        allowStaleOnError: false,
      })
    ).data;
    return {
      mr: mapMergeRequest(mr),
      project,
      canMerge: mr.user?.can_merge === true,
      autoMergeUserId:
        mr.merge_user?.id == null ? null : String(mr.merge_user.id),
      removeSourceBranch:
        mr.should_remove_source_branch ??
        project.remove_source_branch_after_merge ??
        false,
      forceRemoveSourceBranch: mr.force_remove_source_branch ?? false,
    };
  }

  async mergeRequestState(projectId: string, iid: number, force = true) {
    return mapMergeRequest(
      (
        await this.get<RawGitLabMergeRequest>({
          path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}`,
          operation: "GitLabMergeRequest",
          source: "MERGE_REQUEST_DETAILS",
          force,
          allowStaleOnError: !force,
          query: { include_rebase_in_progress: true },
        })
      ).data,
    );
  }

  async branchPipelineCI(
    canonicalOrigin: string,
    branch: string,
    linkedMergeRequest?: { projectId: string; iid: number } | null,
  ) {
    const project = await this.projectForCanonicalOrigin(canonicalOrigin);
    if (!project) return { headSha: null };
    const { data } = await this.get<{ commit: { id: string } }>({
      path: `/projects/${encodeURIComponent(project.id)}/repository/branches/${encodeURIComponent(branch)}`,
      operation: "GitLabWorktreeBranchRevision",
      source: "WORKTREES",
      force: true,
      allowStaleOnError: false,
    });
    const headSha = data.commit.id;
    const pipelines = await this.allPages<RawGitLabPipeline>({
      path: `/projects/${encodeURIComponent(project.id)}/pipelines`,
      operation: "GitLabWorktreePipelineRepair",
      source: "WORKTREES",
      query: { sha: headSha, ref: branch, order_by: "id", sort: "desc" },
      force: true,
      allowStaleOnError: false,
    });
    const target = { branch, headSha };
    const latest = latestGitLabPipelines(
      pipelines
        .map(mapPipeline)
        .filter(
          (pipeline) =>
            pipeline.projectId === project.id &&
            pipeline.source !== "merge_request_event",
        ),
      target,
    );
    if (linkedMergeRequest) {
      const { projectId, iid } = linkedMergeRequest;
      const mr = await this.mergeRequestState(projectId, iid, true).catch(
        (error) => {
          if (error instanceof GitLabRequestError && error.statusCode === 404)
            return null;
          throw error;
        },
      );
      if (
        mr?.state === "OPENED" &&
        mr.projectId === projectId &&
        mr.iid === iid &&
        mr.sourceProjectId === project.id &&
        mr.sourceBranch === branch &&
        mr.sha === headSha
      ) {
        const pipeline = await this.mergeRequestPipelineForRevision(mr);
        if (
          pipeline &&
          (pipeline.source === "merge_request_event" || !latest.length)
        )
          latest.push(pipeline);
      }
    }
    return { headSha, ci: gitLabPipelineCI(latest) };
  }

  private async mergeTargetRevision(projectId: string, branch: string) {
    return (
      await this.get<{ commit: { id: string } }>({
        path: `/projects/${encodeURIComponent(projectId)}/repository/branches/${encodeURIComponent(branch)}`,
        operation: "GitLabMergeTargetRevision",
        source: "MERGE_REQUEST_DETAILS",
        force: true,
        allowStaleOnError: false,
      })
    ).data.commit.id;
  }

  private async mergeRequestPipelineForRevision(
    mr: GitLabMergeRequestView,
    targetSha?: string,
  ) {
    const pipeline = mr.headPipeline;
    if (!pipeline) return null;
    if (pipeline.sha === mr.sha) return pipeline;
    if (pipeline.source !== "merge_request_event") return null;

    const currentTarget =
      targetSha ??
      (await this.mergeTargetRevision(mr.projectId, mr.targetBranch));
    try {
      const commit = (
        await this.get<{ parent_ids: string[] }>({
          path: `/projects/${encodeURIComponent(pipeline.projectId)}/repository/commits/${encodeURIComponent(pipeline.sha)}`,
          operation: "GitLabMergePipelineParents",
          source: "MERGE_REQUEST_DETAILS",
          force: true,
          allowStaleOnError: false,
        })
      ).data;
      return commit.parent_ids.includes(mr.sha) &&
        commit.parent_ids.includes(currentTarget)
        ? pipeline
        : null;
    } catch (error) {
      if (error instanceof GitLabRequestError && error.statusCode === 404)
        return null;
      throw error;
    }
  }

  async managedMergeReadiness(
    projectId: string,
    iid: number,
  ): Promise<MergeSyncReadiness> {
    const { mr, project, canMerge } = await this.mergeReadiness(projectId, iid);
    const source = mr.sourceProjectId
      ? await this.mergeProject(mr.sourceProjectId)
      : null;
    const targetOrigin = normalizeGitOrigin(project.web_url).canonicalOrigin;
    const targetSha = await this.mergeTargetRevision(
      projectId,
      mr.targetBranch,
    );
    const pipeline = await this.mergeRequestPipelineForRevision(mr, targetSha);
    const pipelineCI = gitLabPipelineCI(pipeline ? [pipeline] : []);
    const permanent = !canMerge
      ? "Your GitLab account cannot merge this request."
      : mr.draft
        ? "Mark this merge request ready before merging."
        : ["policies_denied", "requested_changes"].includes(
              mr.detailedMergeStatus,
            )
          ? "GitLab policy or requested changes block this merge."
          : null;
    return {
      state:
        mr.state === "OPENED"
          ? "OPEN"
          : mr.state === "MERGED"
            ? "MERGED"
            : "CLOSED",
      headSha: mr.sha,
      sourceOrigin: source
        ? normalizeGitOrigin(source.web_url).canonicalOrigin
        : "",
      sourceBranch: mr.sourceBranch,
      targetOrigin,
      targetUrl: `${project.web_url.replace(/\/$/, "")}.git`,
      targetBranch: mr.targetBranch,
      targetSha,
      ciPassed: pipelineCI.passed,
      pipelineCI,
      canMerge:
        canMerge &&
        mr.detailedMergeStatus === "mergeable" &&
        !mr.draft &&
        !mr.hasConflicts,
      blocker: permanent,
      hasConflicts: mr.hasConflicts || mr.detailedMergeStatus === "conflict",
      nativeAutoMerge: mr.mergeWhenPipelineSucceeds,
    };
  }

  async mergeProject(projectId: string, force = false) {
    return (
      await this.get<RawGitLabProject>({
        path: `/projects/${encodeURIComponent(projectId)}`,
        operation: "GitLabMergeProject",
        source: "MERGE_REQUEST_DETAILS",
        ...(force ? { force: true, allowStaleOnError: false } : {}),
      })
    ).data;
  }

  async cancelAutoMergeDirect(projectId: string, iid: number) {
    await this.mutate({
      method: "POST",
      path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}/cancel_merge_when_pipeline_succeeds`,
      operation: "GitLabCancelAutoMerge",
      source: "MERGE_REQUEST_DETAILS",
      invalidateProjectId: projectId,
    });
  }

  private async allPages<T>(input: {
    path: string;
    operation: string;
    source: GitLabRequestSource;
    query?: Query;
    force?: boolean;
    allowStaleOnError?: boolean;
    inferPagination?: boolean;
  }) {
    const items: T[] = [];
    let page = 1;
    const seen = new Set<number>();
    while (!seen.has(page)) {
      seen.add(page);
      const response = await this.get<T[]>({
        ...input,
        query: { ...input.query, per_page: 100, page },
      });
      items.push(...response.data);
      const nextHeader = response.headers.get("x-next-page");
      const next =
        pageValue(nextHeader) ??
        (input.inferPagination &&
        nextHeader === null &&
        response.data.length === 100
          ? page + 1
          : null);
      if (!next) break;
      if (seen.has(next))
        throw new Error("GitLab returned a repeated pagination cursor");
      page = next;
    }
    return items;
  }

  private async enrichMergeRequest(
    mr: GitLabMergeRequestView,
    discussions?: GitLabDiscussionView[],
    onWarning?: (
      message: string,
      preserveFields?: GitLabMergeRequestSummaryField[],
    ) => void,
    force = false,
  ) {
    if (!discussions)
      mr = {
        ...mr,
        ...(await this.mergeRequestState(mr.projectId, mr.iid, force).catch(
          () => {
            onWarning?.("Could not refresh GitLab merge readiness. Try again.");
            return mr;
          },
        )),
      };
    const prefix = `/projects/${encodeURIComponent(mr.projectId)}/merge_requests/${mr.iid}`;
    const [approval, threads, context] = await Promise.all([
      this.mergeRequestApprovals(mr.projectId, mr.iid, force).catch(() => {
        onWarning?.("Could not refresh GitLab approvals. Try again.", [
          "APPROVAL_STATE",
        ]);
        return null;
      }),
      discussions
        ? Promise.resolve(discussions)
        : this.allPages<RawGitLabDiscussion>({
            path: `${prefix}/discussions`,
            operation: "GitLabMergeRequestDiscussions",
            source: "MERGE_REQUESTS_PAGE",
            force,
            allowStaleOnError: !force,
          })
            .then((items) => items.map(mapGitLabDiscussion))
            .catch(() => {
              onWarning?.("Could not refresh GitLab discussions. Try again.", [
                "UNRESOLVED_DISCUSSIONS_COUNT",
              ]);
              return null;
            }),
      this.mergeCoordinator?.summary(mr).catch(() => ({})) ??
        Promise.resolve({}),
    ]);
    return {
      ...mr,
      ...context,
      headPipeline: mr.headPipeline ?? null,
      approvalState: mergeRequestApprovalState(mr, approval),
      approvalsRequired: approval?.approvals_required ?? null,
      approvalsLeft: approval?.approvals_left ?? null,
      unresolvedDiscussionsCount: threads
        ? threads.filter((d) =>
            d.notes.some((n) => n.resolvable && !n.resolved),
          ).length
        : null,
    };
  }

  private autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private cacheGeneration = 0;
  private readonly reviewerDirectoryRefreshes = new Map<
    string,
    Promise<Awaited<ReturnType<GitLabService["reviewerDirectories"]>>>
  >();
  private readonly getRequests = new Map<
    string,
    Promise<RawResponse<unknown>>
  >();

  private invalidatePendingGets(): void {
    this.cacheGeneration += 1;
    this.getRequests.clear();
  }

  constructor(
    private readonly credentials = new CredentialService(),
    private readonly workflowEvents?: WorkflowEventsService,
    private readonly polling?: PollingService,
    private readonly notifications?: NotificationsService,
  ) {
    if (this.polling) {
      this.polling.register({
        id: "server:gitlab-auto-retry",
        kind: "GITLAB_AUTO_RETRY",
        runtime: "SERVER",
        enabled: true,
        cadenceSeconds: 60,
        details: {},
      });
      queueMicrotask(() => void this.pollAutoRetry());
    }
  }

  subscribePipelineStatuses() {
    return agentEventBus.iterate<{
      gitlabPipelineStatusChanged: GitLabPipelineView;
    }>(GITLAB_PIPELINE_STATUS_CHANGED_TOPIC);
  }

  private publishPipeline(pipeline: GitLabPipelineView): void {
    agentEventBus.publish(GITLAB_PIPELINE_STATUS_CHANGED_TOPIC, {
      gitlabPipelineStatusChanged: pipeline,
    });
  }

  private scheduleAutoRetry(seconds: number): void {
    if (!this.polling) return;
    if (this.autoRetryTimer) clearTimeout(this.autoRetryTimer);
    const delay = Math.max(30, seconds) * 1_000;
    this.autoRetryTimer = setTimeout(() => void this.pollAutoRetry(), delay);
    this.autoRetryTimer.unref();
    this.polling.schedule(
      "server:gitlab-auto-retry",
      new Date(Date.now() + delay),
    );
  }

  private async pollAutoRetry(): Promise<void> {
    if (!this.polling) return;
    let interval = 60;
    try {
      const settings = await this.getSettings();
      interval = settings.pipelinePollIntervalSeconds;
      this.polling.configure("server:gitlab-auto-retry", {
        enabled: settings.configured,
        cadenceSeconds: interval,
      });
      if (settings.configured) {
        await this.polling.run(
          "server:gitlab-auto-retry",
          () => this.reconcileAutoRetries(),
          (activeRules) => ({ activeRules }),
        );
      }
    } catch {
      // Polling status exposes the error and the scheduled run retries it.
    } finally {
      this.scheduleAutoRetry(interval);
    }
  }

  private async connection(): Promise<{
    baseUrl: string;
    token: string;
  }> {
    const [settings, token] = await readConnectionCredentials(
      CREDENTIALS.gitlabConnectionSettings,
      CREDENTIALS.gitlabAccessToken,
      () =>
        Promise.all([
          readConnectionSettings(
            this.credentials,
            CREDENTIALS.gitlabConnectionSettings,
            gitlabConnectionSettings,
          ),
          this.credentials.getText(CREDENTIALS.gitlabAccessToken),
        ]),
    );
    if (!settings || !token)
      throw new Error("GitLab credentials are not configured");
    return { baseUrl: settings.value.baseUrl, token };
  }

  private endpoint(baseUrl: string, path: string, query?: Query): URL {
    if (!path.startsWith("/"))
      throw new Error("GitLab API paths must be relative");
    const root = apiRoot(baseUrl);
    const url = new URL(path.slice(1), root);
    if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) {
      throw new Error(
        "GitLab API request escaped the configured instance root",
      );
    }
    url.search = buildQuery(query).toString();
    return url;
  }

  private async fetchRaw<T>(input: {
    baseUrl: string;
    token: string;
    path: string;
    method?: string;
    query?: Query;
    body?: unknown;
    timeoutMs?: number;
  }): Promise<RawResponse<T>> {
    const url = this.endpoint(input.baseUrl, input.path, input.query);
    const timeoutMs =
      input.timeoutMs ??
      (!input.method || input.method === "GET" ? 30_000 : null);
    const response = await fetch(url, {
      method: input.method ?? "GET",
      headers: {
        Accept: "application/json",
        "PRIVATE-TOKEN": input.token,
        ...(input.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
      cache: "no-store",
      redirect: "manual",
      // Keep the deadline active through response.text(), including slow bodies.
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const metadata = parseGitLabRateLimitHeaders(response.headers);
    if (response.status >= 300 && response.status < 400) {
      throw new GitLabRequestError(
        "GitLab redirected the API request; configure the canonical instance URL",
        response.status,
        metadata.requestId,
      );
    }
    const text = await response.text();
    const parsed = text ? json(text) : null;
    if (!response.ok) {
      const detail =
        parsed && typeof parsed === "object" && "message" in parsed
          ? JSON.stringify((parsed as { message: unknown }).message)
          : text;
      throw new GitLabRequestError(
        `GitLab API request failed (${response.status})${detail ? `: ${detail.slice(0, 500)}` : ""}`,
        response.status,
        metadata.requestId,
      );
    }
    return {
      data: parsed as T,
      status: response.status,
      headers: response.headers,
      endpoint: url.toString(),
      rateLimit: metadata,
    };
  }

  private async recordRateLimit(
    metadata: RateLimit,
    resource = "REST",
  ): Promise<void> {
    if (metadata.limit === null || metadata.remaining === null) return;
    const prisma = await getPrismaClient();
    await prisma.gitLabRateLimitSnapshot.upsert({
      where: { resource },
      create: {
        id: randomUUID(),
        resource,
        limit: metadata.limit,
        remaining: metadata.remaining,
        resetAt: metadata.resetAt,
        observedAt: new Date(),
      },
      update: {
        limit: metadata.limit,
        remaining: metadata.remaining,
        resetAt: metadata.resetAt,
        observedAt: new Date(),
      },
    });
  }

  private async logCall(input: {
    method: string;
    endpoint: string;
    operation: string;
    requestSource: GitLabRequestSource;
    requestSummary: string;
    source: "LIVE" | "CACHE" | "ERROR";
    durationMs: number;
    statusCode?: number | null;
    error?: string | null;
    servedStale?: boolean;
    rateLimit?: RateLimit | null;
  }): Promise<void> {
    const prisma = await getPrismaClient();
    await prisma.gitLabApiCallLog.create({
      data: {
        id: randomUUID(),
        method: input.method,
        endpoint: input.endpoint,
        operation: input.operation,
        requestSource: input.requestSource,
        requestSummary: input.requestSummary,
        source: input.source,
        durationMs: input.durationMs,
        statusCode: input.statusCode ?? null,
        error: input.error ?? null,
        servedStale: input.servedStale ?? false,
        rateLimitLimit: input.rateLimit?.limit ?? null,
        rateLimitRemaining: input.rateLimit?.remaining ?? null,
        rateLimitResetAt: input.rateLimit?.resetAt ?? null,
        requestId: input.rateLimit?.requestId ?? null,
      },
    });
  }

  private async ttl(operation: string): Promise<number> {
    const prisma = await getPrismaClient();
    const [override, settings] = await Promise.all([
      prisma.gitLabRestCacheTtlOverride.findUnique({ where: { operation } }),
      prisma.gitLabSettings.upsert({
        where: { id: SETTINGS_ID },
        create: { id: SETTINGS_ID },
        update: {},
      }),
    ]);
    return (
      override?.ttlSeconds ??
      (operation === "GitLabReviewerDirectory" && settings.cacheTtlSeconds > 0
        ? 86400
        : settings.cacheTtlSeconds)
    );
  }

  private async get<T>(input: {
    path: string;
    operation: string;
    source: GitLabRequestSource;
    query?: Query;
    force?: boolean;
    allowStaleOnError?: boolean;
    maxAgeSeconds?: number;
  }): Promise<RawResponse<T>> {
    const generation = this.cacheGeneration;
    const connection = await this.connection();
    const endpoint = this.endpoint(
      connection.baseUrl,
      input.path,
      input.query,
    ).toString();
    const request = { path: input.path, query: input.query ?? {} };
    const cacheKey = gitLabRestCacheKey({
      baseUrl: connection.baseUrl,
      operation: input.operation,
      path: input.path,
      query: input.query,
    });
    const prisma = await getPrismaClient();
    const ttl = Math.min(
      await this.ttl(input.operation),
      input.maxAgeSeconds ?? Infinity,
    );
    const cached =
      ttl > 0
        ? await prisma.gitLabRestCacheEntry.findUnique({ where: { cacheKey } })
        : null;
    if (
      cached &&
      input.force !== true &&
      Date.now() - cached.fetchedAt.getTime() < ttl * 1000
    ) {
      await this.logCall({
        method: "GET",
        endpoint,
        operation: input.operation,
        requestSource: input.source,
        requestSummary: stableStringify(request),
        source: "CACHE",
        durationMs: 0,
        statusCode: 200,
      });
      return {
        data: json(cached.responseJson) as T,
        status: 200,
        headers: parseGitLabResponseHeaders(cached.responseHeadersJson),
        endpoint,
        rateLimit: {
          limit: null,
          remaining: null,
          resetAt: null,
          requestId: null,
        },
      };
    }
    const startedAt = Date.now();
    try {
      const flightKey = `${generation}\0${createHash("sha256").update(connection.token).digest("hex")}\0${cacheKey}`;
      let pending = this.getRequests.get(flightKey);
      if (!pending) {
        pending = (async () => {
          const response = await this.fetchRaw<T>({
            ...connection,
            path: input.path,
            query: input.query,
          });
          await Promise.all([
            // A mutation, webhook, or credential change may have invalidated this
            // read while GitLab was answering. Do not resurrect its cache entry.
            ttl > 0 && generation === this.cacheGeneration
              ? prisma.gitLabRestCacheEntry.upsert({
                  where: { cacheKey },
                  create: {
                    id: randomUUID(),
                    cacheKey,
                    endpoint,
                    operation: input.operation,
                    requestJson: stableStringify(request),
                    responseJson: JSON.stringify(response.data),
                    responseHeadersJson: serializeGitLabResponseHeaders(
                      response.headers,
                    ),
                    fetchedAt: new Date(),
                  },
                  update: {
                    endpoint,
                    operation: input.operation,
                    requestJson: stableStringify(request),
                    responseJson: JSON.stringify(response.data),
                    responseHeadersJson: serializeGitLabResponseHeaders(
                      response.headers,
                    ),
                    fetchedAt: new Date(),
                  },
                })
              : Promise.resolve(),
            this.recordRateLimit(response.rateLimit),
            this.logCall({
              method: "GET",
              endpoint,
              operation: input.operation,
              requestSource: input.source,
              requestSummary: stableStringify(request),
              source: "LIVE",
              durationMs: Date.now() - startedAt,
              statusCode: response.status,
              rateLimit: response.rateLimit,
            }),
          ]);
          return response;
        })();
        this.getRequests.set(flightKey, pending);
        const settled = () => {
          if (this.getRequests.get(flightKey) === pending)
            this.getRequests.delete(flightKey);
        };
        void pending.then(settled, settled);
      }
      return (await pending) as RawResponse<T>;
    } catch (error) {
      const statusCode =
        error instanceof GitLabRequestError ? error.statusCode : null;
      if (ttl > 0 && cached && input.allowStaleOnError !== false) {
        await this.logCall({
          method: "GET",
          endpoint,
          operation: input.operation,
          requestSource: input.source,
          requestSummary: stableStringify(request),
          source: "CACHE",
          durationMs: Date.now() - startedAt,
          statusCode,
          error: sanitizedError(error, connection.token),
          servedStale: true,
        });
        return {
          data: json(cached.responseJson) as T,
          servedStale: true,
          status: 200,
          headers: parseGitLabResponseHeaders(cached.responseHeadersJson),
          endpoint,
          rateLimit: {
            limit: null,
            remaining: null,
            resetAt: null,
            requestId: null,
          },
        };
      }
      await this.logCall({
        method: "GET",
        endpoint,
        operation: input.operation,
        requestSource: input.source,
        requestSummary: stableStringify(request),
        source: "ERROR",
        durationMs: Date.now() - startedAt,
        statusCode,
        error: sanitizedError(error, connection.token),
      });
      throw error;
    }
  }

  private async mutate<T>(input: {
    method: "POST" | "PUT" | "DELETE";
    path: string;
    operation: string;
    source: GitLabRequestSource;
    body?: unknown;
    invalidateProjectId?: string;
    expectedBaseUrl?: string;
  }): Promise<T> {
    this.invalidatePendingGets();
    const connection = await this.connection();
    if (input.expectedBaseUrl && connection.baseUrl !== input.expectedBaseUrl)
      throw new MergeSyncNotSubmittedError(
        "The configured GitLab instance changed before merging.",
      );
    const endpoint = this.endpoint(connection.baseUrl, input.path).toString();
    const startedAt = Date.now();
    try {
      const response = await this.fetchRaw<T>({
        ...connection,
        path: input.path,
        method: input.method,
        body: input.body,
        timeoutMs: input.expectedBaseUrl ? 30_000 : undefined,
      });
      await Promise.all([
        this.recordRateLimit(response.rateLimit),
        this.logCall({
          method: input.method,
          endpoint,
          operation: input.operation,
          requestSource: input.source,
          requestSummary: gitLabMutationRequestSummary(input.body),
          source: "LIVE",
          durationMs: Date.now() - startedAt,
          statusCode: response.status,
          rateLimit: response.rateLimit,
        }),
        this.invalidateCache(input.invalidateProjectId),
      ]);
      publishIntegrationConfiguration("gitlab");
      return response.data;
    } catch (error) {
      await this.logCall({
        method: input.method,
        endpoint,
        operation: input.operation,
        requestSource: input.source,
        requestSummary: gitLabMutationRequestSummary(input.body),
        source: "ERROR",
        durationMs: Date.now() - startedAt,
        statusCode:
          error instanceof GitLabRequestError ? error.statusCode : null,
        error: sanitizedError(error, connection.token),
      });
      throw error;
    }
  }

  private async invalidateCache(projectId?: string): Promise<void> {
    this.invalidatePendingGets();
    if (!projectId) await clearReviewerDirectory("GITLAB");
    const prisma = await getPrismaClient();
    await prisma.gitLabRestCacheEntry.deleteMany(
      projectId
        ? {
            where: {
              AND: [
                projectCacheInvalidation(projectId),
                { operation: { not: "GitLabReviewerDirectory" } },
              ],
            },
          }
        : undefined,
    );
  }

  async getSettings(): Promise<GitLabSettingsView> {
    const prisma = await getPrismaClient();
    const [row, connection, tokenConfigured] = await Promise.all([
      prisma.gitLabSettings.upsert({
        where: { id: SETTINGS_ID },
        create: { id: SETTINGS_ID },
        update: {},
      }),
      readConnectionSettings(
        this.credentials,
        CREDENTIALS.gitlabConnectionSettings,
        gitlabConnectionSettings,
      ),
      this.credentials.isConfigured(CREDENTIALS.gitlabAccessToken),
    ]);
    const viewer =
      row.currentUserId &&
      row.currentUsername &&
      row.currentUserName &&
      row.currentUserWebUrl
        ? {
            id: row.currentUserId,
            username: row.currentUsername,
            name: row.currentUserName,
            avatarUrl: row.currentUserAvatarUrl,
            webUrl: row.currentUserWebUrl,
          }
        : null;
    return {
      configured: Boolean(connection && tokenConfigured && row.verifiedAt),
      tokenConfigured,
      baseUrl: connection?.value.baseUrl ?? null,
      version: row.version,
      revision: row.revision,
      viewer,
      pipelinePollIntervalSeconds: row.pipelinePollIntervalSeconds,
      cacheTtlSeconds: row.cacheTtlSeconds,
      memberProjectsOnly: row.memberProjectsOnly,
      defaultSquash: row.defaultSquash,
      defaultMoveTicketToDone: row.defaultMoveTicketToDone,
      defaultDeleteWorktree: row.defaultDeleteWorktree,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async verify(settings: GitLabConnectionSettings, token: string) {
    const [user, version] = await Promise.all([
      this.fetchRaw<RawGitLabUser>({
        baseUrl: settings.baseUrl,
        token,
        path: "/user",
      }),
      this.fetchRaw<{ version: string; revision?: string }>({
        baseUrl: settings.baseUrl,
        token,
        path: "/version",
      }),
    ]);
    if (!gitLabVersionSupported(version.data.version)) {
      throw new Error(
        `GitLab ${MIN_GITLAB_VERSION.major}.${MIN_GITLAB_VERSION.minor} or later is required; the instance reported ${version.data.version}`,
      );
    }
    return { user: user.data, version: version.data };
  }

  async saveSettings(input: {
    baseUrl: string;
    accessToken?: string | null;
    pipelinePollIntervalSeconds?: number | null;
  }): Promise<GitLabSettingsView> {
    const baseUrl = normalizeGitLabBaseUrl(input.baseUrl);
    const existingToken = await this.credentials.getText(
      CREDENTIALS.gitlabAccessToken,
    );
    const token = input.accessToken?.trim() || existingToken;
    if (!token)
      throw new Error("A GitLab access token with api scope is required");
    const pollInterval = input.pipelinePollIntervalSeconds ?? 60;
    if (
      !Number.isInteger(pollInterval) ||
      pollInterval < 30 ||
      pollInterval > 3600
    ) {
      throw new Error(
        "GitLab pipeline polling interval must be from 30 to 3600 seconds",
      );
    }
    const verified = await this.verify({ baseUrl }, token);
    const entries = [
      {
        descriptor: CREDENTIALS.gitlabConnectionSettings,
        value: encodeJsonCredential({ baseUrl }),
      },
      ...(input.accessToken?.trim() || !existingToken
        ? [
            {
              descriptor: CREDENTIALS.gitlabAccessToken,
              value: Buffer.from(token, "utf8"),
            },
          ]
        : []),
    ];
    await this.credentials.setMany(entries, async (transaction) => {
      await transaction.gitLabSettings.upsert({
        where: { id: SETTINGS_ID },
        create: {
          id: SETTINGS_ID,
          currentUserId: String(verified.user.id),
          currentUsername: verified.user.username,
          currentUserName: verified.user.name,
          currentUserAvatarUrl: verified.user.avatar_url ?? null,
          currentUserWebUrl: verified.user.web_url,
          version: verified.version.version,
          revision: verified.version.revision ?? null,
          verifiedAt: new Date(),
          pipelinePollIntervalSeconds: pollInterval,
        },
        update: {
          currentUserId: String(verified.user.id),
          currentUsername: verified.user.username,
          currentUserName: verified.user.name,
          currentUserAvatarUrl: verified.user.avatar_url ?? null,
          currentUserWebUrl: verified.user.web_url,
          version: verified.version.version,
          revision: verified.version.revision ?? null,
          verifiedAt: new Date(),
          pipelinePollIntervalSeconds: pollInterval,
        },
      });
    });
    await this.invalidateCache();
    return this.getSettings();
  }

  async savePreferences(input: {
    memberProjectsOnly?: boolean | null;
    defaultSquash?: boolean | null;
    defaultMoveTicketToDone?: boolean | null;
    defaultDeleteWorktree?: boolean | null;
  }): Promise<GitLabSettingsView> {
    const prisma = await getPrismaClient();
    await prisma.gitLabSettings.upsert({
      where: { id: SETTINGS_ID },
      create: {
        id: SETTINGS_ID,
        memberProjectsOnly: input.memberProjectsOnly ?? true,
        defaultSquash: input.defaultSquash ?? true,
        defaultMoveTicketToDone: input.defaultMoveTicketToDone ?? false,
        defaultDeleteWorktree: input.defaultDeleteWorktree ?? false,
      },
      update: {
        ...(input.memberProjectsOnly == null
          ? {}
          : { memberProjectsOnly: input.memberProjectsOnly }),
        ...(input.defaultSquash == null
          ? {}
          : { defaultSquash: input.defaultSquash }),
        ...(input.defaultMoveTicketToDone == null
          ? {}
          : { defaultMoveTicketToDone: input.defaultMoveTicketToDone }),
        ...(input.defaultDeleteWorktree == null
          ? {}
          : { defaultDeleteWorktree: input.defaultDeleteWorktree }),
      },
    });
    return this.getSettings();
  }

  async testConnection(): Promise<GitLabSettingsView> {
    const connection = await this.connection();
    const verified = await this.verify(
      { baseUrl: connection.baseUrl },
      connection.token,
    );
    const prisma = await getPrismaClient();
    await prisma.gitLabSettings.upsert({
      where: { id: SETTINGS_ID },
      create: {
        id: SETTINGS_ID,
        currentUserId: String(verified.user.id),
        currentUsername: verified.user.username,
        currentUserName: verified.user.name,
        currentUserAvatarUrl: verified.user.avatar_url ?? null,
        currentUserWebUrl: verified.user.web_url,
        version: verified.version.version,
        revision: verified.version.revision ?? null,
        verifiedAt: new Date(),
      },
      update: {
        currentUserId: String(verified.user.id),
        currentUsername: verified.user.username,
        currentUserName: verified.user.name,
        currentUserAvatarUrl: verified.user.avatar_url ?? null,
        currentUserWebUrl: verified.user.web_url,
        version: verified.version.version,
        revision: verified.version.revision ?? null,
        verifiedAt: new Date(),
      },
    });
    return this.getSettings();
  }

  async clearCredentials(force = false): Promise<GitLabSettingsView> {
    const projects = await this.projects();
    const failures: string[] = [];
    for (const project of projects.filter((item) => item.webhookId)) {
      try {
        await this.removeProjectWebhook(project.id);
      } catch {
        failures.push(project.pathWithNamespace);
      }
    }
    if (failures.length && !force) {
      throw new Error(
        `Could not remove AIDE-managed webhooks from: ${failures.join(", ")}. Retry or force removal.`,
      );
    }
    await this.credentials.deleteMany([
      CREDENTIALS.gitlabConnectionSettings,
      CREDENTIALS.gitlabAccessToken,
      CREDENTIALS.gitlabWebhookSigningSecrets,
    ]);
    this.invalidatePendingGets();
    const prisma = await getPrismaClient();
    await prisma.$transaction([
      prisma.gitLabProject.deleteMany(),
      prisma.gitLabRestCacheEntry.deleteMany(),
      prisma.gitLabSettings.upsert({
        where: { id: SETTINGS_ID },
        create: { id: SETTINGS_ID },
        update: {
          currentUserId: null,
          currentUsername: null,
          currentUserName: null,
          currentUserAvatarUrl: null,
          currentUserWebUrl: null,
          version: null,
          revision: null,
          verifiedAt: null,
        },
      }),
    ]);
    return this.getSettings();
  }

  async projects(): Promise<GitLabProjectView[]> {
    const prisma = await getPrismaClient();
    return (
      await prisma.gitLabProject.findMany({
        orderBy: { pathWithNamespace: "asc" },
      })
    ).map(mapProject);
  }

  async projectForCanonicalOrigin(
    canonicalOrigin: string,
  ): Promise<GitLabProjectView | null> {
    const settings = await this.getSettings();
    if (!settings.configured || !settings.baseUrl) return null;
    const base = new URL(settings.baseUrl);
    const root = `${base.host}${base.pathname}`
      .replace(/\/+$/, "")
      .toLowerCase();
    const normalized = canonicalOrigin
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    return (
      (await this.projects()).find(
        (project) =>
          normalized ===
          `${root}/${project.pathWithNamespace}`
            .replace(/\/+/g, "/")
            .toLowerCase(),
      ) ?? null
    );
  }

  async mergeRequestForBranch(
    projectId: string,
    branch: string,
    force = false,
    { allowStaleOnError = !force }: { allowStaleOnError?: boolean } = {},
  ): Promise<GitLabMergeRequestView | null> {
    const lookup = {
      operation: "GitLabWorktreeMergeRequests",
      source: "WORKTREES" as const,
      query: {
        scope: "all",
        state: "opened",
        source_branch: branch,
        order_by: "updated_at",
        sort: "desc",
      },
      force,
      allowStaleOnError,
    };
    const matches = (mr: RawGitLabMergeRequest) =>
      mr.source_branch === branch && String(mr.source_project_id) === projectId;

    // Check access to this project first. Its list contains incoming MRs,
    // including those from other forks with the same branch name.
    const { data } = await this.get<RawGitLabMergeRequest[]>({
      ...lookup,
      path: `/projects/${encodeURIComponent(projectId)}/merge_requests`,
      query: { ...lookup.query, per_page: 1 },
    });
    if (data[0] && matches(data[0])) return mapMergeRequest(data[0]);

    // Outgoing MRs against another project only appear in the global list.
    // Common branch names can match thousands of unrelated public projects.
    let missingSource = data.some((mr) => mr.source_project_id == null);
    for (let page = 1; page <= MAX_BRANCH_LOOKUP_PAGES; page++) {
      const response = await this.get<RawGitLabMergeRequest[]>({
        ...lookup,
        path: "/merge_requests",
        query: { ...lookup.query, page, per_page: MAX_PAGE_SIZE },
      });
      const request = response.data.find(matches);
      if (request) return mapMergeRequest(request);
      missingSource ||= response.data.some(
        (mr) => mr.source_project_id == null,
      );
      const next = response.headers.get("x-next-page");
      if (
        next === "" ||
        (next === null && response.data.length < MAX_PAGE_SIZE)
      ) {
        if (missingSource)
          throw new Error(
            "GitLab could not confirm the merge request source project.",
          );
        return null;
      }
      if (next !== null && pageValue(next) !== page + 1)
        throw new Error(
          "GitLab returned an invalid merge request pagination cursor.",
        );
    }
    throw new Error(
      "GitLab branch lookup exceeded the merge request page limit.",
    );
  }

  async mergeRequestSummary(
    mergeRequest: GitLabMergeRequestView,
    onWarning?: (
      message: string,
      preserveFields?: GitLabMergeRequestSummaryField[],
    ) => void,
  ): Promise<GitLabMergeRequestView> {
    return this.enrichMergeRequest(mergeRequest, undefined, onWarning);
  }

  async availableProjects(
    search?: string | null,
    page = 1,
    perPage = 50,
  ): Promise<Paginated<GitLabProjectCandidateView>> {
    const size = Math.max(1, Math.min(MAX_PAGE_SIZE, perPage));
    const settings = await this.getSettings();
    const response = await this.get<RawGitLabProject[]>({
      path: "/projects",
      operation: "GitLabAvailableProjects",
      source: "GITLAB_SETTINGS",
      query: {
        ...(settings.memberProjectsOnly ? { membership: true } : {}),
        simple: true,
        order_by: "path",
        sort: "asc",
        search: search?.trim() || undefined,
        page,
        per_page: size,
      },
    });
    const prisma = await getPrismaClient();
    const managed = new Set(
      (await prisma.gitLabProject.findMany({ select: { id: true } })).map(
        (item) => item.id,
      ),
    );
    return {
      items: response.data.map((project) => ({
        id: String(project.id),
        name: project.name,
        pathWithNamespace: project.path_with_namespace,
        webUrl: project.web_url,
        defaultBranch: project.default_branch ?? null,
        visibility: project.visibility,
        alreadyManaged: managed.has(String(project.id)),
      })),
      total:
        positiveInt(response.headers.get("x-total")) ?? response.data.length,
      page,
      perPage: size,
      nextPage: pageValue(response.headers.get("x-next-page")),
    };
  }

  async accessibleProjects(
    search?: string | null,
    page = 1,
    perPage = 25,
  ): Promise<Paginated<GitLabProjectCandidateView>> {
    page = Math.max(1, page);
    const size = Math.max(1, Math.min(MAX_PAGE_SIZE, perPage));
    const settings = await this.getSettings();
    const response = await this.get<RawGitLabProject[]>({
      path: "/projects",
      operation: "GitLabAccessibleProjects",
      source: "MERGE_REQUESTS_PAGE",
      query: {
        ...(settings.memberProjectsOnly ? { membership: true } : {}),
        simple: true,
        search_namespaces: true,
        with_merge_requests_enabled: true,
        order_by: "path",
        sort: "asc",
        search: search?.trim() || undefined,
        page,
        per_page: size,
      },
    });
    const managed = new Set(
      (await this.projects()).map((project) => project.id),
    );
    return {
      items: response.data.map((project) => ({
        id: String(project.id),
        name: project.name,
        pathWithNamespace: project.path_with_namespace,
        webUrl: project.web_url,
        defaultBranch: project.default_branch ?? null,
        visibility: project.visibility,
        alreadyManaged: managed.has(String(project.id)),
      })),
      total:
        positiveInt(response.headers.get("x-total")) ?? response.data.length,
      page,
      perPage: size,
      nextPage: pageValue(response.headers.get("x-next-page")),
    };
  }

  async comments(input: GitLabCommentsInput = {}) {
    const [settings, connection, projects] = await Promise.all([
      this.getSettings(),
      this.connection(),
      this.projects(),
    ]);
    if (!settings.viewer)
      throw new Error("Verify the GitLab connection before loading comments.");
    const projectPath = (mr: GitLabMergeRequestView) => {
      if (mr.projectPath) return mr;
      const path = new URL(mr.webUrl).pathname;
      const base = new URL(connection.baseUrl).pathname.replace(/\/$/, "");
      return {
        ...mr,
        projectPath: decodeURIComponent(
          path
            .slice(base.length)
            .replace(/^\//, "")
            .replace(/\/-\/merge_requests\/\d+.*$/, ""),
        ),
      };
    };
    return this.commentFeed.load(
      input,
      {
        identity: createHash("sha256")
          .update(
            JSON.stringify([
              connection.baseUrl,
              connection.token,
              settings.viewer.id,
            ]),
          )
          .digest("hex"),
        viewer: settings.viewer,
        projectIds: projects
          .filter((project) => project.enabled)
          .map((project) => project.id),
      },
      {
        discover: async (source, refresh) => {
          const response = await this.get<RawGitLabMergeRequest[]>({
            path: source.projectId
              ? `/projects/${encodeURIComponent(source.projectId)}/merge_requests`
              : "/merge_requests",
            operation: "GitLabCommentMergeRequests",
            source: "COMMENTS_PAGE",
            allowStaleOnError: false,
            force: refresh,
            query: {
              scope: source.scope,
              state: "opened",
              order_by: "updated_at",
              sort: "desc",
              page: source.page,
              per_page: 25,
            },
          });
          return {
            items: response.data.map((mr) => projectPath(mapMergeRequest(mr))),
            nextPage: pageValue(response.headers.get("x-next-page")),
          };
        },
        request: async (projectId, iid, refresh) =>
          projectPath(
            mapMergeRequest(
              (
                await this.get<RawGitLabMergeRequest>({
                  path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}`,
                  operation: "GitLabMergeRequest",
                  source: "COMMENTS_PAGE",
                  allowStaleOnError: false,
                  force: refresh,
                  query: { include_rebase_in_progress: true },
                })
              ).data,
            ),
          ),
        discussions: async (mr, page, refresh) => {
          const response = await this.get<RawGitLabDiscussion[]>({
            path: `/projects/${encodeURIComponent(mr.projectId)}/merge_requests/${mr.iid}/discussions`,
            operation: "GitLabCommentDiscussions",
            source: "COMMENTS_PAGE",
            allowStaleOnError: false,
            force: refresh,
            query: { page, per_page: 50 },
          });
          return {
            items: response.data.map(mapGitLabDiscussion),
            nextPage: pageValue(response.headers.get("x-next-page")),
          };
        },
        discussion: async (mr, id, refresh) =>
          mapGitLabDiscussion(
            (
              await this.get<RawGitLabDiscussion>({
                path: `/projects/${encodeURIComponent(mr.projectId)}/merge_requests/${mr.iid}/discussions/${encodeURIComponent(id)}`,
                operation: "GitLabDiscussion",
                source: "COMMENTS_PAGE",
                allowStaleOnError: false,
                force: refresh,
              })
            ).data,
          ),
        enrich: async (mr) => ({
          ...mr,
          ...(await this.mergeCoordinator?.summary(mr)),
        }),
      },
    );
  }

  async addProject(projectId: string): Promise<GitLabProjectView[]> {
    const project = (
      await this.get<RawGitLabProject>({
        path: `/projects/${encodeURIComponent(projectId)}`,
        operation: "GitLabProject",
        source: "GITLAB_SETTINGS",
        force: true,
      })
    ).data;
    const prisma = await getPrismaClient();
    await prisma.gitLabProject.upsert({
      where: { id: String(project.id) },
      create: {
        id: String(project.id),
        name: project.name,
        pathWithNamespace: project.path_with_namespace,
        webUrl: project.web_url,
        defaultBranch: project.default_branch ?? null,
        visibility: project.visibility,
      },
      update: {
        name: project.name,
        pathWithNamespace: project.path_with_namespace,
        webUrl: project.web_url,
        defaultBranch: project.default_branch ?? null,
        visibility: project.visibility,
        enabled: true,
      },
    });
    return this.projects();
  }

  private async webhookSecrets(): Promise<WebhookSecrets> {
    const value = await this.credentials.getJson<unknown>(
      CREDENTIALS.gitlabWebhookSigningSecrets,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  }

  private signingToken(): string {
    return `whsec_${randomBytes(32).toString("base64")}`;
  }

  private normalizeWebhookUrl(value: string): string {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error(
        "GitLab webhook URL must be a public HTTPS URL without credentials, query, or fragment",
      );
    }
    return url.toString();
  }

  async configureProjectWebhook(
    projectId: string,
    callbackUrl: string,
  ): Promise<GitLabWebhookSetupView> {
    await this.credentials.assertWritable();
    const url = this.normalizeWebhookUrl(callbackUrl);
    const secrets = await this.webhookSecrets();
    const signingToken = secrets[projectId] ?? this.signingToken();
    const prisma = await getPrismaClient();
    const project = await prisma.gitLabProject.findUnique({
      where: { id: projectId },
    });
    if (!project) throw new Error("The GitLab project is not managed by AIDE");
    let hookId = project.webhookId;
    let manual = false;
    let errorMessage: string | null = null;
    try {
      const body = {
        url,
        name: "AIDE",
        description: "AIDE merge request and pipeline events",
        signing_token: signingToken,
        ...WEBHOOK_EVENTS,
      };
      if (hookId) {
        await this.mutate({
          method: "PUT",
          path: `/projects/${encodeURIComponent(projectId)}/hooks/${encodeURIComponent(hookId)}`,
          operation: "GitLabUpdateProjectWebhook",
          source: "WEBHOOK_MANAGEMENT",
          body,
          invalidateProjectId: projectId,
        });
      } else {
        const hook = await this.mutate<{ id: number }>({
          method: "POST",
          path: `/projects/${encodeURIComponent(projectId)}/hooks`,
          operation: "GitLabCreateProjectWebhook",
          source: "WEBHOOK_MANAGEMENT",
          body,
          invalidateProjectId: projectId,
        });
        hookId = String(hook.id);
      }
    } catch (error) {
      if (
        error instanceof GitLabRequestError &&
        [401, 403, 404].includes(error.statusCode ?? 0)
      ) {
        manual = true;
        hookId = null;
        errorMessage =
          "Automatic setup requires the Maintainer or Owner role. Configure this project webhook manually.";
      } else {
        throw error;
      }
    }
    await this.credentials.setJson(
      CREDENTIALS.gitlabWebhookSigningSecrets,
      { ...secrets, [projectId]: signingToken },
      async (transaction) => {
        await transaction.gitLabProject.update({
          where: { id: projectId },
          data: {
            webhookId: hookId,
            webhookState: manual ? "MANUAL_REQUIRED" : "CONFIGURED",
            webhookError: errorMessage,
            webhookConfiguredAt: manual ? null : new Date(),
          },
        });
      },
    );
    const updated = await prisma.gitLabProject.findUniqueOrThrow({
      where: { id: projectId },
    });
    return {
      project: mapProject(updated),
      callbackUrl: url,
      signingToken: manual ? signingToken : null,
      manualConfigurationRequired: manual,
    };
  }

  async removeProjectWebhook(projectId: string): Promise<GitLabProjectView> {
    const prisma = await getPrismaClient();
    const project = await prisma.gitLabProject.findUnique({
      where: { id: projectId },
    });
    if (!project) throw new Error("The GitLab project is not managed by AIDE");
    if (project.webhookId) {
      await this.mutate({
        method: "DELETE",
        path: `/projects/${encodeURIComponent(projectId)}/hooks/${encodeURIComponent(project.webhookId)}`,
        operation: "GitLabDeleteProjectWebhook",
        source: "WEBHOOK_MANAGEMENT",
        invalidateProjectId: projectId,
      });
    }
    const secrets = await this.webhookSecrets();
    delete secrets[projectId];
    await this.credentials.setJson(
      CREDENTIALS.gitlabWebhookSigningSecrets,
      secrets,
      async (transaction) => {
        await transaction.gitLabProject.update({
          where: { id: projectId },
          data: {
            webhookId: null,
            webhookState: "NOT_CONFIGURED",
            webhookError: null,
            webhookConfiguredAt: null,
          },
        });
      },
    );
    return mapProject(
      await prisma.gitLabProject.findUniqueOrThrow({
        where: { id: projectId },
      }),
    );
  }

  async removeProject(
    projectId: string,
    force = false,
  ): Promise<GitLabProjectView[]> {
    const prisma = await getPrismaClient();
    const project = await prisma.gitLabProject.findUnique({
      where: { id: projectId },
    });
    if (!project) return this.projects();
    if (project.webhookId) {
      try {
        await this.removeProjectWebhook(projectId);
      } catch (error) {
        if (!force) throw error;
      }
    }
    const secrets = await this.webhookSecrets();
    delete secrets[projectId];
    await this.credentials.setJson(
      CREDENTIALS.gitlabWebhookSigningSecrets,
      secrets,
      async (transaction) => {
        await transaction.gitLabProject.delete({ where: { id: projectId } });
      },
    );
    await this.invalidateCache(projectId);
    return this.projects();
  }

  async webhooksEnabled(): Promise<boolean> {
    const prisma = await getPrismaClient();
    return (
      (await prisma.gitLabProject.count({
        where: { webhookState: { in: ["CONFIGURED", "MANUAL_REQUIRED"] } },
      })) > 0
    );
  }

  async mergeRequests(input: {
    scope: GitLabMergeRequestScope;
    projectScope?: "MANAGED" | "ALL";
    force?: boolean;
    projectId?: string | null;
    state?: GitLabMergeRequestState | null;
    page?: number;
    perPage?: number;
    createdAfter?: string | null;
  }): Promise<Paginated<GitLabMergeRequestView>> {
    const page = Math.max(1, input.page ?? 1);
    const perPage = Math.max(1, Math.min(MAX_PAGE_SIZE, input.perPage ?? 25));
    if (input.projectScope === "MANAGED" && !input.projectId) {
      const projects = (await this.projects()).filter(
        (project) => project.enabled,
      );
      const pages = await mapIntegrationRequests(projects, (project) =>
        this.allPages<RawGitLabMergeRequest>({
          path: `/projects/${encodeURIComponent(project.id)}/merge_requests`,
          operation: "GitLabMergeRequests",
          source: "MERGE_REQUESTS_PAGE",
          force: input.force,
          allowStaleOnError: !input.force,
          query: {
            scope:
              input.scope === "MINE"
                ? "created_by_me"
                : input.scope === "REVIEW_REQUESTED"
                  ? "reviews_for_me"
                  : "all",
            state:
              input.state && input.state !== "ALL"
                ? input.state.toLowerCase()
                : "all",
            order_by: "updated_at",
            sort: "desc",
            created_after: input.createdAfter ?? undefined,
          },
        }),
      );
      const items = pages
        .flat()
        .sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) ||
            String(a.project_id).localeCompare(String(b.project_id)) ||
            b.iid - a.iid,
        );
      const offset = (page - 1) * perPage;
      return {
        items: await mapIntegrationRequests(
          items.slice(offset, offset + perPage),
          (mr) =>
            this.enrichMergeRequest(
              mapMergeRequest(mr),
              undefined,
              undefined,
              input.force,
            ),
        ),
        total: items.length,
        page,
        perPage,
        nextPage: offset + perPage < items.length ? page + 1 : null,
      };
    }
    if (input.scope === "PROJECT" && !input.projectId) {
      throw new Error(
        "A project is required for project-scoped merge requests",
      );
    }
    const path = input.projectId
      ? `/projects/${encodeURIComponent(input.projectId)}/merge_requests`
      : "/merge_requests";
    const scope =
      input.scope === "MINE"
        ? "created_by_me"
        : input.scope === "REVIEW_REQUESTED"
          ? "reviews_for_me"
          : "all";
    const response = await this.get<RawGitLabMergeRequest[]>({
      path,
      operation: "GitLabMergeRequests",
      source: "MERGE_REQUESTS_PAGE",
      force: input.force,
      allowStaleOnError: !input.force,
      query: {
        scope,
        state:
          input.state && input.state !== "ALL"
            ? input.state.toLowerCase()
            : "all",
        order_by: "updated_at",
        sort: "desc",
        page,
        per_page: perPage,
        created_after: input.createdAfter ?? undefined,
      },
    });
    return {
      items: await mapIntegrationRequests(response.data, (mr) =>
        this.enrichMergeRequest(
          mapMergeRequest(mr),
          undefined,
          undefined,
          input.force,
        ),
      ),
      total:
        positiveInt(response.headers.get("x-total")) ?? response.data.length,
      page,
      perPage,
      nextPage: pageValue(response.headers.get("x-next-page")),
    };
  }

  async mergeRequest(
    projectId: string,
    iid: number,
  ): Promise<GitLabMergeRequestDetailView> {
    const prefix = `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}`;
    const [mr, commits, discussions, pipelines, raw] = await Promise.all([
      this.mergeRequestState(projectId, iid, false),
      this.allPages<unknown>({
        path: `${prefix}/commits`,
        operation: "GitLabMergeRequestCommits",
        source: "MERGE_REQUEST_DETAILS",
      }),
      this.allPages<RawGitLabDiscussion>({
        path: `${prefix}/discussions`,
        operation: "GitLabMergeRequestDiscussions",
        source: "MERGE_REQUEST_DETAILS",
      }),
      this.allPages<RawGitLabPipeline>({
        path: `${prefix}/pipelines`,
        operation: "GitLabMergeRequestPipelines",
        source: "MERGE_REQUEST_DETAILS",
      }),
      this.get<RawGitLabMergeRequest>({
        path: prefix,
        operation: "GitLabMergeRequest",
        source: "MERGE_REQUEST_DETAILS",
        query: { include_rebase_in_progress: true },
      }),
    ]);
    const mappedDiscussions = discussions.map(mapGitLabDiscussion);
    const enrichedMr = await this.enrichMergeRequest(mr, mappedDiscussions);
    const mergeRequests: GitLabPipelineMergeRequestView[] = [
      {
        projectId: enrichedMr.projectId,
        iid: enrichedMr.iid,
        title: enrichedMr.title,
        webUrl: enrichedMr.webUrl,
        sourceBranch: enrichedMr.sourceBranch,
        author: enrichedMr.author,
      },
    ];
    const withRequestContext = (
      pipeline: GitLabPipelineView,
    ): GitLabPipelineView => {
      const branch = resolveGitLabPipelineBranch(pipeline, mergeRequests);
      const worktreeMatches = branch === enrichedMr.sourceBranch;
      return {
        ...pipeline,
        branch,
        mergeRequests,
        worktreeId: worktreeMatches ? (enrichedMr.worktreeId ?? null) : null,
        worktreeHighlightColor: worktreeMatches
          ? (enrichedMr.worktreeHighlightColor ?? null)
          : null,
      };
    };
    return {
      ...enrichedMr,
      headPipeline: enrichedMr.headPipeline
        ? withRequestContext(enrichedMr.headPipeline)
        : null,
      changesCount: raw.data.changes_count ?? null,
      commitsCount: commits.length,
      discussions: mappedDiscussions,
      pipelines: pipelines.map((pipeline) =>
        withRequestContext(
          mapPipeline({
            ...pipeline,
            project_id: pipeline.project_id ?? Number(enrichedMr.projectId),
            source: pipeline.source ?? "unknown",
          }),
        ),
      ),
    };
  }

  async createMergeRequest(input: {
    projectId: string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description?: string | null;
    reviewerIds?: string[] | null;
    labels?: string[] | null;
    removeSourceBranch?: boolean | null;
    squash?: boolean | null;
  }): Promise<GitLabMergeRequestView> {
    const data = await this.mutate<RawGitLabMergeRequest>({
      method: "POST",
      path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests`,
      operation: "GitLabCreateMergeRequest",
      source: "MERGE_REQUESTS_PAGE",
      body: {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        description: input.description ?? undefined,
        reviewer_ids: input.reviewerIds?.map(Number),
        labels: input.labels?.join(","),
        remove_source_branch: input.removeSourceBranch ?? undefined,
        squash: input.squash ?? undefined,
      },
      invalidateProjectId: input.projectId,
    });
    return mapMergeRequest(data);
  }

  async updateMergeRequest(input: {
    projectId: string;
    iid: number;
    title?: string | null;
    description?: string | null;
    stateEvent?: "CLOSE" | "REOPEN" | null;
    reviewerIds?: string[] | null;
    labels?: string[] | null;
  }): Promise<GitLabMergeRequestView> {
    const data = await this.mutate<RawGitLabMergeRequest>({
      method: "PUT",
      path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}`,
      operation: "GitLabUpdateMergeRequest",
      source: "MERGE_REQUEST_DETAILS",
      body: {
        title: input.title ?? undefined,
        description: input.description ?? undefined,
        state_event: input.stateEvent?.toLowerCase(),
        reviewer_ids: input.reviewerIds?.map(Number),
        labels: input.labels?.join(","),
      },
      invalidateProjectId: input.projectId,
    });
    return mapMergeRequest(data);
  }

  /** Reviewer reads use the same instance boundary, credentials and REST cache. */
  async reviewerRest<T>(
    path: string,
    query: Query = {},
    force = false,
    worktree = false,
    directory = false,
    onCache?: (stale: boolean) => void,
  ): Promise<T> {
    const response = await this.get<T>({
      path,
      query,
      operation: directory
        ? "GitLabReviewerDirectory"
        : "GitLabReviewerDiscovery",
      source: worktree ? "WORKTREES" : "GITLAB_SETTINGS",
      force,
      allowStaleOnError: directory,
    });
    onCache?.(response.servedStale === true);
    return response.data;
  }

  async reviewerEligibility<T>(
    query: string,
    variables: Record<string, unknown>,
    refresh = false,
    onCache?: (stale: boolean) => void,
    ref = "",
  ): Promise<T> {
    const connection = await this.connection();
    return cachedReviewerDirectory({
      provider: "GITLAB",
      scope: `${connection.baseUrl}:${connection.token}:${ref}`,
      endpoint: JSON.stringify({ query, variables }),
      force: refresh,
      load: () => this.reviewerGraphql<T>(query, variables),
      onCache,
    });
  }

  /** GraphQL supplies CODEOWNERS section identity omitted by the REST API. */
  async reviewerGraphql<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    return this.graphql<T>(query, variables, {
      method: "GET",
      operation: "GitLabReviewerApprovalRules",
      requestSource: "WORKTREES",
    });
  }

  private async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    request: {
      method: "GET" | "POST";
      operation: string;
      requestSource: GitLabRequestSource;
    },
  ): Promise<T> {
    const connection = await this.connection();
    const endpoint = `${connection.baseUrl.replace(/\/+$/, "")}/api/graphql`;
    const url = new URL(endpoint);
    const post = request.method === "POST";
    if (!post) {
      url.searchParams.set("query", query);
      url.searchParams.set("variables", JSON.stringify(variables));
    }
    const startedAt = Date.now();
    let statusCode: number | null = null;
    try {
      const response = await fetch(url, {
        method: request.method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${connection.token}`,
          ...(post ? { "Content-Type": "application/json" } : {}),
        },
        body: post ? JSON.stringify({ query, variables }) : undefined,
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      statusCode = response.status;
      const rateLimit = parseGitLabRateLimitHeaders(response.headers);
      await this.recordRateLimit(rateLimit, "GRAPHQL");
      const body = (await response.json()) as {
        data?: T;
        errors?: Array<{ message?: string }>;
      };
      if (!response.ok || body.errors?.length || !body.data) {
        throw new GitLabRequestError(
          body.errors
            ?.map((error) => error.message)
            .filter(Boolean)
            .join("; ") || `GitLab GraphQL request failed (${response.status})`,
          response.status,
        );
      }
      await this.logCall({
        ...request,
        endpoint,
        requestSummary: stableStringify({ variables }),
        source: "LIVE",
        durationMs: Date.now() - startedAt,
        statusCode,
        rateLimit,
      });
      return body.data;
    } catch (error) {
      await this.logCall({
        ...request,
        endpoint,
        requestSummary: stableStringify({ variables }),
        source: "ERROR",
        durationMs: Date.now() - startedAt,
        statusCode,
        error: sanitizedError(error, connection.token),
      });
      throw new GitLabRequestError(
        sanitizedError(error, connection.token),
        statusCode,
      );
    }
  }

  async addMergeRequestReviewers(input: {
    projectId: string;
    iid: number;
    expectedId: string;
    reviewerIds: string[];
    removeReviewerIds?: string[];
  }): Promise<void> {
    const path = `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}`;
    const current = (
      await this.get<RawGitLabMergeRequest>({
        path,
        operation: "GitLabReviewerAssignmentState",
        source: "WORKTREES",
        force: true,
        allowStaleOnError: false,
      })
    ).data;
    if (String(current.id) !== input.expectedId || current.state !== "opened") {
      throw new Error(
        "The merge request changed or is no longer open. Refresh before assigning reviewers.",
      );
    }
    const removals = new Set(
      (input.removeReviewerIds ?? []).map((id) => Number(id)),
    );
    const reviewerIds = [
      ...new Set([
        ...(current.reviewers ?? []).map((user) => user.id),
        ...input.reviewerIds.map((id) => Number(id)),
      ]),
    ].filter((id) => !removals.has(id));
    if (reviewerIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error("Reviewer IDs must be valid GitLab user IDs");
    }
    await this.mutate({
      method: "PUT",
      path,
      operation: "GitLabAssignReviewers",
      source: "WORKTREES",
      body: { reviewer_ids: reviewerIds },
      invalidateProjectId: input.projectId,
    });
  }

  async hasPendingReviewDrafts(projectId: string, iid: number) {
    const { data } = await this.get<unknown[]>({
      path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}/draft_notes`,
      operation: "GitLabReviewDrafts",
      source: "MERGE_REQUEST_DETAILS",
      query: { per_page: 1 },
      force: true,
      allowStaleOnError: false,
      // Draft text is private. Never persist this response in the REST cache.
      maxAgeSeconds: 0,
    });
    if (!Array.isArray(data)) throw new Error("Unable to verify GitLab drafts");
    return data.length > 0;
  }

  async addMergeRequestNote(projectId: string, iid: number, body: string) {
    await this.mutate({
      method: "POST",
      path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}/notes`,
      operation: "GitLabAddMergeRequestNote",
      source: "MERGE_REQUEST_DETAILS",
      body: { body },
      invalidateProjectId: projectId,
    });
  }

  async approveMergeRequest(projectId: string, iid: number, sha: string) {
    await this.mutate({
      method: "POST",
      path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${iid}/approve`,
      operation: "GitLabApproveMergeRequest",
      source: "MERGE_REQUEST_DETAILS",
      body: { sha },
      invalidateProjectId: projectId,
    });
  }

  // This mutation changes only the reviewer's decision. The /submit_review
  // quick action would also publish every pending draft and its quick actions.
  async requestMergeRequestChanges(
    projectId: string,
    iid: number,
    projectPath: string,
  ) {
    this.invalidatePendingGets();
    const data = await this.graphql<{
      mergeRequestRequestChanges: {
        errors: string[];
        mergeRequest: { id: string } | null;
      } | null;
    }>(
      `mutation RequestChanges($projectPath: ID!, $iid: String!) {
        mergeRequestRequestChanges(input: { projectPath: $projectPath, iid: $iid }) {
          errors
          mergeRequest { id }
        }
      }`,
      { projectPath, iid: String(iid) },
      {
        method: "POST",
        operation: "GitLabRequestChanges",
        requestSource: "MERGE_REQUEST_DETAILS",
      },
    );
    const result = data.mergeRequestRequestChanges;
    if (!result?.mergeRequest || result.errors.length)
      throw new Error("GitLab could not request changes");
    await this.invalidateCache(projectId);
    publishIntegrationConfiguration("gitlab");
  }

  async submitReview(input: {
    projectId: string;
    iid: number;
    outcome: GitLabReviewOutcome;
    body?: string | null;
  }): Promise<boolean> {
    const action =
      input.outcome === "APPROVE"
        ? "approve"
        : input.outcome === "REQUEST_CHANGES"
          ? "requested_changes"
          : "reviewed";
    await this.mutate({
      method: "POST",
      path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}/notes`,
      operation: "GitLabSubmitReview",
      source: "MERGE_REQUEST_DETAILS",
      body: {
        body: [input.body?.trim(), `/submit_review ${action}`]
          .filter(Boolean)
          .join("\n\n"),
      },
      invalidateProjectId: input.projectId,
    });
    return true;
  }

  async replyToDiscussion(input: {
    projectId: string;
    iid: number;
    discussionId: string;
    body: string;
  }): Promise<GitLabDiscussionView> {
    await this.mutate({
      method: "POST",
      path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}/discussions/${encodeURIComponent(input.discussionId)}/notes`,
      operation: "GitLabReplyToDiscussion",
      source: "COMMENTS_PAGE",
      body: { body: input.body },
      invalidateProjectId: input.projectId,
    });
    const discussion = await this.get<RawGitLabDiscussion>({
      path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}/discussions/${encodeURIComponent(input.discussionId)}`,
      operation: "GitLabDiscussion",
      source: "COMMENTS_PAGE",
      force: true,
    });
    return mapGitLabDiscussion(discussion.data);
  }

  async setDiscussionResolved(input: {
    projectId: string;
    iid: number;
    discussionId: string;
    resolved: boolean;
  }): Promise<GitLabDiscussionView> {
    const data = await this.mutate<RawGitLabDiscussion>({
      method: "PUT",
      path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}/discussions/${encodeURIComponent(input.discussionId)}`,
      operation: "GitLabResolveDiscussion",
      source: "COMMENTS_PAGE",
      body: { resolved: input.resolved },
      invalidateProjectId: input.projectId,
    });
    return mapGitLabDiscussion(data);
  }

  async mergeMergeRequest(input: {
    projectId: string;
    iid: number;
    squash?: boolean | null;
    removeSourceBranch?: boolean | null;
    autoMerge?: boolean | null;
    sha?: string | null;
  }): Promise<GitLabMergeRequestView> {
    if (!this.mergeCoordinator) return this.mergeMergeRequestDirect(input);
    const sha =
      input.sha ||
      (await this.mergeRequestState(input.projectId, input.iid)).sha;
    return (await this.mergeCoordinator.submit({ ...input, sha })).mergeRequest;
  }

  async mergeMergeRequestDirect(
    input: {
      projectId: string;
      iid: number;
      squash?: boolean | null;
      removeSourceBranch?: boolean | null;
      autoMerge?: boolean | null;
      sha?: string | null;
      mergeCommitMessage?: string | null;
      squashCommitMessage?: string | null;
    },
    review?: BulkMergeReview,
  ): Promise<GitLabMergeRequestView> {
    const mr = await this.mergeRequestState(input.projectId, input.iid);
    if (!mr.sourceProjectId)
      throw new Error("The merge request source project is unavailable.");
    const source = await this.mergeProject(mr.sourceProjectId);
    const sourceOrigin = normalizeGitOrigin(source.web_url).canonicalOrigin;
    const matchesReview = (request: GitLabMergeRequestView) =>
      !review ||
      (sourceOrigin === review.sourceOrigin &&
        request.sourceProjectId === mr.sourceProjectId &&
        request.sourceBranch === review.sourceBranch &&
        request.targetBranch === review.targetBranch &&
        request.sha === review.headSha);
    await recoverMergeReservations(
      sourceOrigin,
      mr.sourceBranch,
      async (recovery?: {
        provider?: string;
        projectId?: string;
        iid?: number;
      }) =>
        recovery?.provider === "GITLAB" &&
        recovery.projectId === input.projectId &&
        recovery.iid === input.iid &&
        mr.state !== "OPENED",
    );
    if (
      input.autoMerge &&
      (await hasLocalSourceWorktrees(sourceOrigin, mr.sourceBranch))
    )
      throw new Error("Use managed Auto Merge for a linked worktree.");
    return withMergeReservation(
      sourceOrigin,
      mr.sourceBranch,
      async (reservation) => {
        const [fresh, approval] = await Promise.all([
          this.mergeRequestState(input.projectId, input.iid),
          review?.requireActionCenterReadiness
            ? this.mergeRequestApprovals(
                input.projectId,
                input.iid,
                true,
              ).catch(() => null)
            : null,
        ]);
        if (
          review &&
          (!matchesReview(fresh) ||
            fresh.state !== "OPENED" ||
            fresh.draft ||
            fresh.hasConflicts ||
            fresh.mergeWhenPipelineSucceeds ||
            fresh.detailedMergeStatus !== "mergeable")
        )
          throw new MergeSyncNotSubmittedError(
            "The reviewed GitLab source, target or merge readiness changed.",
          );
        if (
          fresh.sourceProjectId !== mr.sourceProjectId ||
          fresh.sourceBranch !== mr.sourceBranch ||
          fresh.sha !== mr.sha
        )
          throw new Error("The merge request source changed before merging.");
        if (review?.requireActionCenterReadiness) {
          const reason = requestStatusBlocker(
            fresh.headPipeline?.status ?? "NONE",
            mergeRequestApprovalState(fresh, approval) ?? "UNKNOWN",
          );
          if (reason) throw new MergeSyncNotSubmittedError(reason);
          if (
            fresh.headPipeline &&
            !(await this.mergeRequestPipelineForRevision(fresh).catch(
              () => null,
            ))
          )
            throw new MergeSyncNotSubmittedError(
              "Could not confirm a GitLab pipeline for the reviewed revision.",
            );
        }
        await reservation.markSubmitted();
        try {
          const data = await this.mutate<RawGitLabMergeRequest>({
            method: "PUT",
            path: `/projects/${encodeURIComponent(input.projectId)}/merge_requests/${input.iid}/merge`,
            operation: "GitLabMergeMergeRequest",
            source: "MERGE_REQUEST_DETAILS",
            body: {
              squash: input.squash ?? undefined,
              should_remove_source_branch:
                input.removeSourceBranch ?? undefined,
              auto_merge: input.autoMerge ?? undefined,
              sha: input.sha ?? fresh.sha,
              merge_commit_message:
                input.mergeCommitMessage?.trim() || undefined,
              squash_commit_message:
                input.squashCommitMessage?.trim() || undefined,
            },
            invalidateProjectId: input.projectId,
            expectedBaseUrl: review?.instanceUrl,
          });
          const merged = mapMergeRequest(data);
          if (review && (merged.state !== "MERGED" || !matchesReview(merged)))
            throw new Error("GitLab did not confirm the reviewed merge.");
          return merged;
        } catch (error) {
          if (error instanceof MergeSyncNotSubmittedError) throw error;
          const status =
            error instanceof GitLabRequestError ? error.statusCode : null;
          const rejected =
            status !== null &&
            status < 500 &&
            status !== 408 &&
            (!review || (status >= 400 && status !== 429));
          if (rejected && !review) throw error;
          let staleReview = false;
          try {
            const observed = await this.mergeRequestState(
              input.projectId,
              input.iid,
            );
            if (observed.state === "MERGED" && matchesReview(observed))
              return observed;
            staleReview = Boolean(
              review && status === 409 && !matchesReview(observed),
            );
          } catch {
            /* Keep the reservation until provider state can be verified. */
          }
          if (staleReview)
            throw new MergeSyncNotSubmittedError(
              "The reviewed GitLab source or target changed.",
            );
          if (rejected) throw error;
          const uncertain =
            error instanceof Error ? error : new Error(String(error));
          Object.assign(uncertain, {
            mergeOutcomeUnknown: true,
            mergeRecovery: {
              provider: "GITLAB",
              projectId: input.projectId,
              iid: input.iid,
            },
          });
          throw uncertain;
        }
      },
      { provider: "GITLAB", projectId: input.projectId, iid: input.iid },
    );
  }

  private async pipelineMergeRequests(
    projectId: string,
    sha: string,
    strict = false,
  ): Promise<GitLabPipelineMergeRequestView[]> {
    try {
      const response = await this.allPages<RawGitLabMergeRequest>({
        path: `/projects/${encodeURIComponent(projectId)}/repository/commits/${encodeURIComponent(sha)}/merge_requests`,
        operation: "GitLabPipelineMergeRequests",
        source: "PIPELINES_PAGE",
        query: { per_page: 100 },
        allowStaleOnError: !strict,
      });
      return response.map((mergeRequest) => ({
        projectId: String(mergeRequest.project_id),
        iid: mergeRequest.iid,
        title: mergeRequest.title,
        webUrl: mergeRequest.web_url,
        sourceBranch: mergeRequest.source_branch,
        author: mergeRequest.author
          ? {
              id: String(mergeRequest.author.id),
              username: mergeRequest.author.username,
            }
          : null,
        targetBranch: mergeRequest.target_branch,
        sourceProjectId:
          mergeRequest.source_project_id == null
            ? null
            : String(mergeRequest.source_project_id),
        targetProjectId: String(mergeRequest.project_id),
      }));
    } catch (error) {
      if (strict) throw error;
      // Commit association is supplementary; keep the pipeline visible when
      // the endpoint is unavailable or the token cannot read the repository.
      return [];
    }
  }

  private async pipelineWorktrees(
    projectId: string,
    branches: string[],
  ): Promise<Map<string, { id: string; highlightColor: string | null }>> {
    const links = new Map<
      string,
      { id: string; highlightColor: string | null }
    >();
    const names = [...new Set(branches.filter(Boolean))];
    if (!names.length) return links;
    const prisma = await getPrismaClient();
    const project = await prisma.gitLabProject.findUnique({
      where: { id: projectId },
      select: { webUrl: true },
    });
    if (!project) return links;
    const canonicalOrigin = normalizeGitOrigin(project.webUrl).canonicalOrigin;
    const repository = await prisma.codebaseRepository.findUnique({
      where: { canonicalOrigin },
      select: { id: true },
    });
    if (!repository) return links;
    const worktrees = await prisma.worktree.findMany({
      where: {
        missingAt: null,
        branch: { in: names },
        codebase: { repositoryId: repository.id },
      },
      orderBy: { updatedAt: "desc" },
      select: { id: true, branch: true, highlightColor: true },
    });
    for (const worktree of worktrees) {
      if (!worktree.branch || links.has(worktree.branch)) continue;
      links.set(worktree.branch, {
        id: worktree.id,
        highlightColor: worktree.highlightColor,
      });
    }
    return links;
  }

  private async enrichPipelines(
    projectId: string,
    pipelines: GitLabPipelineView[],
  ): Promise<GitLabPipelineView[]> {
    if (!pipelines.length) return pipelines;
    const mergeRequestsBySha = new Map(
      await mapIntegrationRequests(
        [...new Set(pipelines.map((pipeline) => pipeline.sha))],
        async (sha) =>
          [sha, await this.pipelineMergeRequests(projectId, sha)] as const,
      ),
    );
    // Synthetic MR refs can point at a merge SHA that the commit association endpoint omits.
    for (const pipeline of pipelines) {
      const match = pipeline.ref.match(
        /^refs\/merge-requests\/(\d+)\/(?:head|merge)$/,
      );
      const associated = mergeRequestsBySha.get(pipeline.sha) ?? [];
      if (
        !match ||
        associated.some(
          (mr) => mr.projectId === projectId && mr.iid === Number(match[1]),
        )
      )
        continue;
      try {
        const { data: mr } = await this.get<RawGitLabMergeRequest>({
          path: `/projects/${encodeURIComponent(projectId)}/merge_requests/${match[1]}`,
          operation: "GitLabPipelineMergeRequestRef",
          source: "PIPELINES_PAGE",
        });
        mergeRequestsBySha.set(pipeline.sha, [
          ...associated,
          {
            projectId: String(mr.project_id),
            iid: mr.iid,
            title: mr.title,
            webUrl: mr.web_url,
            sourceBranch: mr.source_branch,
            targetBranch: mr.target_branch,
            sourceProjectId:
              mr.source_project_id == null
                ? null
                : String(mr.source_project_id),
            targetProjectId: String(mr.project_id),
          },
        ]);
      } catch {
        /* MR association remains nullable when the token cannot read it. */
      }
    }
    const branches = pipelines.map((pipeline) =>
      resolveGitLabPipelineBranch(
        pipeline,
        mergeRequestsBySha.get(pipeline.sha) ?? [],
      ),
    );
    const worktrees = await this.pipelineWorktrees(projectId, branches);
    return pipelines.map((pipeline, index) => {
      const branch = branches[index] ?? pipeline.ref;
      const worktree = worktrees.get(branch);
      return {
        ...pipeline,
        branch,
        mergeRequests: mergeRequestsBySha.get(pipeline.sha) ?? [],
        worktreeId: worktree?.id ?? null,
        worktreeHighlightColor: worktree?.highlightColor ?? null,
      };
    });
  }

  private async observePipelines(
    pipelines: GitLabPipelineView[],
  ): Promise<void> {
    if (!pipelines.length) return;
    const prisma = await getPrismaClient();
    await prisma.$transaction(async (transaction) => {
      for (const pipeline of pipelines) {
        const snapshot = await transaction.gitLabPipelineSnapshot.upsert({
          where: {
            projectId_headSha: {
              projectId: pipeline.projectId,
              headSha: pipeline.sha,
            },
          },
          create: {
            id: randomUUID(),
            projectId: pipeline.projectId,
            headSha: pipeline.sha,
            status: pipeline.status,
            lastObservedAt: new Date(),
          },
          update: { status: pipeline.status, lastObservedAt: new Date() },
        });
        await transaction.gitLabPipelineRecord.upsert({
          where: {
            snapshotId_pipelineId: {
              snapshotId: snapshot.id,
              pipelineId: pipeline.id,
            },
          },
          create: {
            id: randomUUID(),
            snapshotId: snapshot.id,
            pipelineId: pipeline.id,
            ref: pipeline.ref,
            status: pipeline.status,
            webUrl: pipeline.webUrl,
            source: pipeline.source,
            gitlabUpdatedAt: pipeline.updatedAt
              ? new Date(pipeline.updatedAt)
              : null,
            lastObservedAt: new Date(),
          },
          update: {
            ref: pipeline.ref,
            status: pipeline.status,
            webUrl: pipeline.webUrl,
            source: pipeline.source,
            gitlabUpdatedAt: pipeline.updatedAt
              ? new Date(pipeline.updatedAt)
              : null,
            lastObservedAt: new Date(),
          },
        });
      }
    });
  }

  private async eligibleCheckout(projectId: string, branch: string) {
    // The integration cache is invalidated on account changes. Keep checks short
    // lived, since a maintainer can protect a branch while it is checked out.
    const { data } = await this.get<{ default: boolean; protected: boolean }>({
      path: `/projects/${encodeURIComponent(projectId)}/repository/branches/${encodeURIComponent(branch)}`,
      operation: "GitLabPipelineBranchProtection",
      source: "PIPELINES_PAGE",
      maxAgeSeconds: 60,
      allowStaleOnError: false,
    }).catch((error: unknown) => {
      if (error instanceof GitLabRequestError && error.statusCode === 404)
        return { data: null };
      throw error;
    });
    if (!data) return false;
    if (
      typeof data.default !== "boolean" ||
      typeof data.protected !== "boolean"
    )
      throw new Error("GitLab did not report pipeline branch protection");
    return !data.default && !data.protected;
  }

  // For a sparse history it is cheaper to identify candidate SHAs from the
  // viewer's requests than to look up every unrelated commit in the project.
  // This is only a prefilter. Each hit still needs a project-specific GitLab
  // association, and incomplete histories fall back to checking every SHA.
  private async pipelineCommitCandidates(requests: RawGitLabMergeRequest[]) {
    const shas = new Set<string>();
    const histories = new Map<RawGitLabMergeRequest, Set<number>>();
    const complete = await mapIntegrationRequests(requests, async (mr) => {
      if (
        !mr.sha ||
        (mr.state === "merged" &&
          (mr.merge_commit_sha === undefined ||
            mr.squash_commit_sha === undefined))
      )
        return false;
      const prefix = `/projects/${mr.project_id}/merge_requests/${mr.iid}`;
      const commits = await this.allPages<{ id: string }>({
        path: `${prefix}/commits`,
        operation: "GitLabMergeRequestCommits",
        source: "PIPELINES_PAGE",
        inferPagination: true,
        allowStaleOnError: false,
      });
      if (!commits.some((commit) => commit.id === mr.sha)) return false;
      for (const commit of commits) {
        if (!commit.id) return false;
        shas.add(commit.id);
      }
      if (mr.merge_commit_sha) shas.add(mr.merge_commit_sha);
      if (mr.squash_commit_sha) shas.add(mr.squash_commit_sha);
      if (mr.head_pipeline?.sha) shas.add(mr.head_pipeline.sha);
      // Pipelines created before a force push can refer to commits that
      // disappeared from the current MR diff.
      const history = await this.allPages<RawGitLabPipeline>({
        path: `${prefix}/pipelines`,
        operation: "GitLabScopedPipelines",
        source: "PIPELINES_PAGE",
        inferPagination: true,
        allowStaleOnError: false,
      });
      for (const row of history) {
        if (!row.sha || row.id == null) return false;
        shas.add(row.sha);
      }
      histories.set(mr, new Set(history.map((row) => row.id)));
      return true;
    });
    return complete.every(Boolean) ? { shas, histories } : null;
  }

  private async pipelineScopeContext(
    projectIds: string[],
    scope: PipelineScope,
  ) {
    const includedProjects = new Set(projectIds);
    const checkouts = new Map<string, Set<string>>();
    // ALL includes every run in configured projects and keeps the authored
    // request runs that live in an otherwise unmanaged source fork.
    const managed = new Set(projectIds);
    let forkDiscoveryError: Error | undefined;
    const requests = (
      await mapIntegrationRequests(projectIds, async (projectId) => {
        const authored = await this.allPages<RawGitLabMergeRequest>({
          path: `/projects/${encodeURIComponent(projectId)}/merge_requests`,
          operation: "GitLabPipelineScopeRequests",
          source: "PIPELINES_PAGE",
          allowStaleOnError: false,
          inferPagination: true,
          query: { scope: "created_by_me", state: "all" },
        }).catch((error: unknown) => {
          if (scope !== "ALL") throw error;
          // CI can be readable even when merge requests are disabled. For
          // temporary failures, show managed rows but keep the total unconfirmed.
          if (
            error instanceof GitLabRequestError &&
            [403, 404].includes(error.statusCode ?? 0)
          )
            return [];
          forkDiscoveryError =
            error instanceof Error ? error : new Error(String(error));
          return [];
        });
        if (scope === "RELEVANT") {
          const project = await (
            await getPrismaClient()
          ).gitLabProject.findUnique({
            where: { id: projectId },
            select: { webUrl: true, defaultBranch: true },
          });
          if (project) {
            const { canonicalOrigin } = normalizeGitOrigin(project.webUrl);
            const branches = await checkedOutBranchCandidates(
              canonicalOrigin,
              project.defaultBranch,
            );
            if (branches.size) checkouts.set(projectId, branches);
          }
        }
        return authored;
      })
    ).flat();
    const own = new Map(
      requests.map((mr) => [`${mr.project_id}:${mr.iid}`, mr]),
    );
    for (const mr of requests) {
      if (mr.source_project_id != null)
        includedProjects.add(String(mr.source_project_id));
    }
    const branchChecks = new Map<string, Promise<boolean>>();
    const byCommit = new Map<
      string,
      Promise<GitLabPipelineMergeRequestView[]>
    >();
    // Avoid eagerly walking hundreds of MRs for a dense first page. Switch
    // strategies only after the individual lookups outweigh the MR reads.
    const indexAfter = Math.max(20, requests.length * 4);
    let candidates:
      ReturnType<typeof this.pipelineCommitCandidates> | undefined;
    // A non-null result both qualifies the row and resolves synthetic MR refs
    // for the branch filter. A deployment keeps its actual branch name.
    const match = async (
      pipeline: RawGitLabPipeline,
    ): Promise<string | null> => {
      const projectId = String(pipeline.project_id);
      if (scope === "ALL" && managed.has(projectId)) return pipeline.ref;
      const mrRef = /^refs\/merge-requests\/(\d+)\//.exec(pipeline.ref);
      if (mrRef) {
        const direct = own.get(`${projectId}:${mrRef[1]}`);
        if (direct) return direct.source_branch;
        // A shared commit cannot identify a synthetic ref. For a source
        // fork, verify the pipeline ID in the target MR's history.
        for (const mr of requests) {
          if (
            mr.source_project_id === pipeline.project_id &&
            mr.iid === Number(mrRef[1]) &&
            (await this.mergeRequestHasPipeline(mr, pipeline.id))
          )
            return mr.source_branch;
        }
        return null;
      }
      const branch = pipeline.ref.replace(/^refs\/heads\//, "");
      let checkoutError: unknown;
      if (checkouts.get(projectId)?.has(branch)) {
        const key = `${projectId}:${branch}`;
        let check = branchChecks.get(key);
        if (!check) {
          check = this.eligibleCheckout(projectId, branch);
          branchChecks.set(key, check);
        }
        try {
          if (await check) return branch;
        } catch (error) {
          // Authorship can still establish membership independently.
          checkoutError = error;
        }
      }
      // Check active rows directly on both surfaces, even if GitLab hasn't
      // yet reflected a new commit in its MR history.
      const historical = !isActiveGitLabPipeline(
        mapGitLabPipelineStatus(pipeline.status),
      );
      if (historical && byCommit.size >= indexAfter)
        candidates ??= this.pipelineCommitCandidates(requests).catch(
          () => null,
        );
      const index = historical ? await candidates : undefined;
      const commitKey = `${projectId}:${pipeline.sha}`;
      let associations = byCommit.get(commitKey);
      if (
        !associations &&
        requests.length &&
        (!index || index.shas.has(pipeline.sha))
      ) {
        associations = this.pipelineMergeRequests(
          projectId,
          pipeline.sha,
          true,
        );
        byCommit.set(commitKey, associations);
      }
      if (associations) {
        for (const mr of await associations) {
          if (own.has(`${mr.projectId}:${mr.iid}`)) return branch;
        }
      }
      // A force push can remove old commit associations for the source branch.
      for (const mr of requests) {
        if (
          mr.source_project_id !== pipeline.project_id ||
          mr.source_branch !== branch
        )
          continue;
        if (
          index
            ? index.histories.get(mr)?.has(pipeline.id)
            : await this.mergeRequestHasPipeline(mr, pipeline.id)
        )
          return mr.source_branch;
      }
      if (checkoutError) throw checkoutError;
      return null;
    };
    return {
      forkDiscoveryError,
      projectIds:
        scope === "ALL" || requests.length || checkouts.size
          ? [...includedProjects]
          : [],
      optionalProject: (id: string) =>
        !managed.has(id) || (scope !== "ALL" && !checkouts.has(id)),
      match,
    };
  }

  private async mergeRequestHasPipeline(
    mr: RawGitLabMergeRequest,
    pipelineId: number,
  ) {
    let nextPage: number | null = 1;
    const seenPages = new Set<number>();
    while (nextPage !== null) {
      const page: number = nextPage;
      if (seenPages.has(page))
        throw new Error("GitLab returned a repeated pagination cursor");
      seenPages.add(page);
      const response = await this.get<RawGitLabPipeline[]>({
        path: `/projects/${encodeURIComponent(String(mr.project_id))}/merge_requests/${mr.iid}/pipelines`,
        operation: "GitLabScopedPipelines",
        source: "PIPELINES_PAGE",
        allowStaleOnError: false,
        query: { page, per_page: MAX_PAGE_SIZE },
      });
      if (response.data.some((row) => row.id === pipelineId)) return true;
      const nextHeader = response.headers.get("x-next-page");
      nextPage =
        pageValue(nextHeader) ??
        (nextHeader === null && response.data.length === MAX_PAGE_SIZE
          ? page + 1
          : null);
    }
    return false;
  }

  private async scopedPipelineRows(
    projectId: string,
    limit: number,
    filters: PipelineFilters,
    statuses: GitLabPipelineStatus[],
  ) {
    const scope = filters.scope ?? "ALL";
    const context = await this.pipelineScopeContext([projectId], scope);
    const streams = context.projectIds.flatMap((id) =>
      (statuses.length ? statuses : [null]).map((status) => ({
        projectId: id,
        status,
        nextPage: 1 as number | null,
        rows: [] as RawGitLabPipeline[],
        offset: 0,
        seenPages: new Set<number>(),
      })),
    );
    const readHead = async (stream: (typeof streams)[number]) => {
      while (stream.offset === stream.rows.length && stream.nextPage !== null) {
        const page = stream.nextPage;
        if (stream.seenPages.has(page))
          throw new Error("GitLab returned a repeated pagination cursor");
        stream.seenPages.add(page);
        const response = await this.get<RawGitLabPipeline[]>({
          path: `/projects/${encodeURIComponent(stream.projectId)}/pipelines`,
          operation: "GitLabScopedPipelines",
          source: "PIPELINES_PAGE",
          allowStaleOnError: false,
          force: scope === "ALL",
          query: {
            page,
            per_page: MAX_PAGE_SIZE,
            order_by: "id",
            sort: "desc",
            status: stream.status?.toLowerCase(),
            ref:
              scope === "ALL" && stream.projectId === projectId
                ? filters.ref || undefined
                : undefined,
            source: filters.source || undefined,
          },
        }).catch((error: unknown) => {
          // MR pipelines can remain readable in either project after CI access
          // to the other changes. Only checked-out target branches require its CI.
          if (
            context.optionalProject(stream.projectId) &&
            error instanceof GitLabRequestError &&
            [403, 404].includes(error.statusCode ?? 0)
          )
            return { data: [], headers: new Headers({ "x-next-page": "" }) };
          throw error;
        });
        stream.rows = response.data.map((pipeline) => ({
          ...pipeline,
          project_id: pipeline.project_id ?? Number(stream.projectId),
        }));
        stream.offset = 0;
        const nextHeader = response.headers.get("x-next-page");
        stream.nextPage =
          pageValue(nextHeader) ??
          (nextHeader === null && response.data.length === MAX_PAGE_SIZE
            ? page + 1
            : null);
      }
    };
    const rows: RawGitLabPipeline[] = [];
    const seen = new Set<string>();
    // Merge the newest results across projects and statuses before slicing a
    // page. Only inspect enough candidates to establish whether Next exists.
    let exhausted = false;
    while (!exhausted && rows.length < limit) {
      const batch: RawGitLabPipeline[] = [];
      const batchSize = Math.min(4, limit - rows.length);
      while (batch.length < batchSize) {
        const depleted = streams.filter(
          (stream) =>
            stream.offset === stream.rows.length && stream.nextPage !== null,
        );
        if (depleted.length) await mapIntegrationRequests(depleted, readHead);
        const stream = streams
          .filter((entry) => entry.offset < entry.rows.length)
          .sort((a, b) => {
            const left = a.rows[a.offset];
            const right = b.rows[b.offset];
            return (
              right.id - left.id ||
              String(left.project_id).localeCompare(String(right.project_id))
            );
          })[0];
        if (!stream) {
          exhausted = true;
          break;
        }
        const pipeline = stream.rows[stream.offset++];
        if (
          (statuses.length &&
            !statuses.includes(mapGitLabPipelineStatus(pipeline.status))) ||
          (filters.source && pipeline.source !== filters.source)
        )
          continue;
        const id = `${pipeline.project_id}:${pipeline.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        batch.push(pipeline);
      }
      const branches = await mapIntegrationRequests(batch, context.match);
      batch.forEach((pipeline, index) => {
        const branch = branches[index];
        if (branch === null) return;
        if (
          filters.ref &&
          pipeline.ref !== filters.ref &&
          pipeline.ref !== `refs/heads/${filters.ref}` &&
          branch !== filters.ref
        )
          return;
        rows.push({ ...pipeline, scope_branch: branch });
      });
    }
    return {
      rows,
      totalIsExact:
        !context.forkDiscoveryError &&
        streams.every(
          (stream) =>
            stream.offset === stream.rows.length && stream.nextPage === null,
        ),
    };
  }

  /** Poll only active provider pages, using the list's membership rules. */
  async activePipelinesCount(
    scope: PipelineScope = "RELEVANT",
  ): Promise<number> {
    if (!(await this.getSettings()).configured) return 0;
    const projects = (await this.projects()).filter(
      (project) => project.enabled !== false,
    );
    const context = await this.pipelineScopeContext(
      projects.map(({ id }) => id),
      scope,
    );
    if (context.forkDiscoveryError) throw context.forkDiscoveryError;
    const reads = context.projectIds.flatMap((projectId) =>
      ACTIVE_GITLAB_PIPELINE_STATUSES.map((status) => ({ projectId, status })),
    );
    const pages = await mapIntegrationRequests(
      reads,
      async ({ projectId, status }) => {
        try {
          const rows = await this.allPages<RawGitLabPipeline>({
            path: `/projects/${encodeURIComponent(projectId)}/pipelines`,
            operation: "GitLabPipelines",
            source: "PIPELINES_PAGE",
            allowStaleOnError: false,
            inferPagination: true,
            query: { status: status.toLowerCase() },
          });
          return rows.map((row) => ({
            ...row,
            project_id: row.project_id ?? Number(projectId),
          }));
        } catch (error) {
          // A historical fork may be deleted. A failed managed project lookup
          // must not replace a known good count with a partial one.
          if (
            !projects.some((project) => project.id === projectId) &&
            error instanceof GitLabRequestError &&
            [403, 404].includes(error.statusCode ?? 0)
          )
            return [];
          throw error;
        }
      },
    );
    const active = new Map<string, RawGitLabPipeline>();
    for (const pipeline of pages.flat()) {
      if (isActiveGitLabPipeline(mapGitLabPipelineStatus(pipeline.status)))
        active.set(`${pipeline.project_id}:${pipeline.id}`, pipeline);
    }
    const matches = await mapIntegrationRequests(
      [...active.values()],
      context.match,
    );
    return matches.filter((branch) => branch !== null).length;
  }

  /** Count all project pipelines for consumers explicitly opting into all users. */
  async allActivePipelinesCount(): Promise<number> {
    if (!(await this.getSettings()).configured) return 0;
    const projects = await this.projects();
    const requests = projects.flatMap(({ id }) =>
      ACTIVE_GITLAB_PIPELINE_STATUSES.map((status) => ({
        projectId: id,
        status: status.toLowerCase(),
      })),
    );
    const counts = await mapIntegrationRequests(
      requests,
      async ({ projectId, status }) => {
        const read = (page: number, perPage: number) =>
          this.get<RawGitLabPipeline[]>({
            path: `/projects/${encodeURIComponent(projectId)}/pipelines`,
            operation: "GitLabPipelines",
            source: "PIPELINES_PAGE",
            allowStaleOnError: false,
            query: { status, page, per_page: perPage },
          });
        const first = await read(1, 1);
        if (!Array.isArray(first.data))
          throw new Error(
            "GitLab returned an invalid active pipelines response",
          );
        const total = positiveInt(first.headers.get("x-total"));
        if (total !== null) return total;
        if (first.data.length === 0 || first.headers.get("x-next-page") === "")
          return first.data.length;

        // Some instances omit total headers. Fetch full pages rather than making
        // one request for every active pipeline after the lightweight probe.
        let count = 0;
        let page = 1;
        const seen = new Set<number>();
        while (!seen.has(page)) {
          seen.add(page);
          const response = await read(page, MAX_PAGE_SIZE);
          if (!Array.isArray(response.data))
            throw new Error(
              "GitLab returned an invalid active pipelines response",
            );
          count += response.data.length;
          const nextHeader = response.headers.get("x-next-page");
          if (
            nextHeader === "" ||
            (nextHeader === null && response.data.length < MAX_PAGE_SIZE)
          )
            return count;
          const next = nextHeader === null ? page + 1 : pageValue(nextHeader);
          if (!next || next <= page || seen.has(next))
            throw new Error(
              "GitLab returned an invalid pipeline pagination cursor",
            );
          page = next;
        }
        throw new Error(
          "GitLab returned a repeated pipeline pagination cursor",
        );
      },
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  async pipelines(
    projectId: string,
    page = 1,
    perPage = 25,
    filters: PipelineFilters = {},
  ): Promise<Paginated<GitLabPipelineView>> {
    const size = Math.max(1, Math.min(MAX_PIPELINES_PER_PAGE, perPage));
    const statuses = [
      ...new Set(filters.statuses ?? (filters.status ? [filters.status] : [])),
    ];
    if (filters.scope || statuses.length > 1 || size > MAX_PAGE_SIZE) {
      const offset = (Math.max(1, page) - 1) * size;
      const { rows, totalIsExact } = await this.scopedPipelineRows(
        projectId,
        offset + size + 1,
        filters,
        statuses,
      );
      const grouped = new Map<string, GitLabPipelineView[]>();
      for (const row of rows.slice(offset, offset + size)) {
        const mapped = mapPipeline(row);
        grouped.set(mapped.projectId, [
          ...(grouped.get(mapped.projectId) ?? []),
          mapped,
        ]);
      }
      const enriched = (
        await mapIntegrationRequests([...grouped], ([id, pipelines]) =>
          this.enrichPipelines(id, pipelines),
        )
      ).flat();
      const byId = new Map(
        enriched.map((pipeline) => [
          `${pipeline.projectId}:${pipeline.id}`,
          pipeline,
        ]),
      );
      const items = rows
        .slice(offset, offset + size)
        .map((pipeline) => byId.get(`${pipeline.project_id}:${pipeline.id}`)!);
      await this.observePipelines(items);
      return {
        items,
        total: rows.length,
        totalIsExact,
        page,
        perPage: size,
        nextPage: offset + size < rows.length ? page + 1 : null,
      };
    }
    const response = await this.get<RawGitLabPipeline[]>({
      path: `/projects/${encodeURIComponent(projectId)}/pipelines`,
      operation: "GitLabPipelines",
      source: "PIPELINES_PAGE",
      force: true,
      query: {
        page,
        per_page: size,
        order_by: "id",
        sort: "desc",
        ref: filters.ref || undefined,
        status: statuses[0]?.toLowerCase(),
        source: filters.source || undefined,
      },
    });
    const items = await this.enrichPipelines(
      projectId,
      response.data.map(mapPipeline),
    );
    await this.observePipelines(items);
    return {
      items,
      total:
        positiveInt(response.headers.get("x-total")) ?? response.data.length,
      page,
      perPage: size,
      nextPage: pageValue(response.headers.get("x-next-page")),
    };
  }

  async pipelinesForCommit(
    projectId: string,
    headSha: string,
    options: { force?: boolean; onWarning?: (message: string) => void } = {},
  ): Promise<GitLabPipelineView[]> {
    const response = await this.get<RawGitLabPipeline[]>({
      path: `/projects/${encodeURIComponent(projectId)}/pipelines`,
      operation: "GitLabWorktreePipelines",
      source: "WORKTREES",
      force: options.force ?? false,
      maxAgeSeconds: 30,
      query: {
        sha: headSha,
        per_page: MAX_PAGE_SIZE,
        order_by: "id",
        sort: "desc",
      },
      allowStaleOnError: true,
    });
    if (response.servedStale)
      options.onWarning?.(
        "GitLab pipeline refresh failed or timed out; showing saved status. Try Refresh to retry.",
      );
    const pipelines = await this.enrichPipelines(
      projectId,
      response.data.map(mapPipeline),
    );
    await this.observePipelines(pipelines);
    return pipelines;
  }

  /** Saved pipeline status only: no network, action checks, or observation writes. */
  async storedPipelines(
    keys: Array<{ projectId: string; headSha: string }>,
  ): Promise<Map<string, GitLabPipelineView[]>> {
    if (!keys.length) return new Map();
    const prisma = await getPrismaClient();
    const snapshots = await prisma.gitLabPipelineSnapshot.findMany({
      where: { OR: keys },
      include: { records: true },
    });
    return new Map(
      snapshots.map((snapshot) => [
        `${snapshot.projectId}\0${snapshot.headSha}`,
        snapshot.records.map((record) => ({
          ...mapPipeline({
            id: Number(record.pipelineId),
            project_id: Number(snapshot.projectId),
            ref: record.ref,
            sha: snapshot.headSha,
            source: record.source,
            status: record.status.toLowerCase(),
            web_url: record.webUrl,
          }),
          updatedAt: record.gitlabUpdatedAt?.toISOString() ?? null,
        })),
      ]),
    );
  }

  async pipeline(
    projectId: string,
    pipelineId: string,
    strict = false,
  ): Promise<GitLabPipelineView> {
    const pipeline = mapPipeline(
      (
        await this.get<RawGitLabPipeline>({
          path: `/projects/${encodeURIComponent(projectId)}/pipelines/${encodeURIComponent(pipelineId)}`,
          operation: "GitLabPipeline",
          source: "PIPELINES_PAGE",
          force: true,
          allowStaleOnError: !strict,
        })
      ).data,
    );
    await this.observePipelines([pipeline]);
    return (await this.enrichPipelines(projectId, [pipeline]))[0] ?? pipeline;
  }

  async pipelineJobs(
    projectId: string,
    pipelineId: string,
    strict = false,
    knownPipeline?: GitLabPipelineView,
  ): Promise<GitLabJobView[]> {
    const native = (
      await this.allPages<RawGitLabJob>({
        path: `/projects/${encodeURIComponent(projectId)}/pipelines/${encodeURIComponent(pipelineId)}/jobs`,
        operation: "GitLabPipelineJobs",
        source: "PIPELINES_PAGE",
        query: { include_retried: true },
        force: true,
        allowStaleOnError: !strict,
      })
    ).map(mapJob);
    const pipeline =
      knownPipeline ?? (await this.pipeline(projectId, pipelineId, strict));
    const [bridges, statuses, match] = await Promise.all([
      this.allPages<RawGitLabJob>({
        path: `/projects/${encodeURIComponent(projectId)}/pipelines/${encodeURIComponent(pipelineId)}/bridges`,
        operation: "GitLabPipelineBridges",
        source: "PIPELINES_PAGE",
        query: { include_retried: true },
        force: true,
        allowStaleOnError: !strict,
      }),
      this.allPages<GitLabCommitStatus>({
        path: `/projects/${encodeURIComponent(projectId)}/repository/commits/${encodeURIComponent(pipeline.sha)}/statuses`,
        operation: "GitLabPipelineExternalStatuses",
        source: "PIPELINES_PAGE",
        query: { all: true, pipeline_id: pipelineId },
        force: true,
        allowStaleOnError: !strict,
      }),
      externalPipelineActionsService.repositoryForProject(projectId),
    ]);
    const nativeIds = new Set([
      ...native.map((job) => job.id),
      ...bridges.map((job) => String(job.id)),
    ]);
    const hasExternal = statuses.some(
      (status) =>
        String(status.pipeline_id) === pipeline.id &&
        !nativeIds.has(String(status.id)),
    );
    const currentStatuses = hasExternal
      ? await this.allPages<GitLabCommitStatus>({
          path: `/projects/${encodeURIComponent(projectId)}/repository/commits/${encodeURIComponent(pipeline.sha)}/statuses`,
          operation: "GitLabPipelineCurrentStatuses",
          source: "PIPELINES_PAGE",
          query: { all: false, pipeline_id: pipelineId },
          force: true,
          allowStaleOnError: !strict,
        })
      : [];
    const config = match
      ? await externalPipelineActionsService.configuration(match.repository.id)
      : null;
    const jobs = combineExternalStatuses(
      pipeline,
      native,
      bridges.map((job) => ({ ...mapJob(job), kind: "BRIDGE" })),
      statuses,
      {
        retry: !!config?.enabled && !!config.retryScript.trim(),
        cancel: !!config?.enabled && !!config.cancelScript.trim(),
      },
      new Set(currentStatuses.map((status) => String(status.id))),
    );
    const prisma = await getPrismaClient();
    await prisma.gitLabPipelineRecord.updateMany({
      where: { pipelineId, snapshot: { projectId } },
      data: { jobsJson: JSON.stringify(jobs), lastObservedAt: new Date() },
    });
    return jobs;
  }

  async createPipeline(
    projectId: string,
    ref: string,
    variables: Array<{ key: string; value: string }> = [],
  ): Promise<GitLabPipelineView> {
    const pipeline = mapPipeline(
      await this.mutate<RawGitLabPipeline>({
        method: "POST",
        path: `/projects/${encodeURIComponent(projectId)}/pipeline`,
        operation: "GitLabCreatePipeline",
        source: "PIPELINES_PAGE",
        body: {
          ref,
          variables: variables.map((item) => ({
            ...item,
            variable_type: "env_var",
          })),
        },
        invalidateProjectId: projectId,
      }),
    );
    await this.observePipelines([pipeline]);
    this.publishPipeline(pipeline);
    return pipeline;
  }

  async pipelineActionCapabilities(
    projectId: string,
    pipelineId: string,
    pipeline?: GitLabPipelineView,
  ) {
    const jobs = await this.pipelineJobs(
      projectId,
      pipelineId,
      false,
      pipeline,
    );
    return {
      canRetry: jobs.some((job) =>
        job.kind === "EXTERNAL"
          ? job.canRetry
          : !job.retried && ["FAILED", "CANCELED"].includes(job.status),
      ),
      canCancel: jobs.some((job) =>
        job.kind === "EXTERNAL"
          ? job.canCancel
          : !job.retried && activeStates.has(job.status),
      ),
    };
  }

  private async nativePipelineAction(
    projectId: string,
    pipelineId: string,
    action: ExternalAction,
  ) {
    const pipeline = mapPipeline(
      await this.mutate<RawGitLabPipeline>({
        method: "POST",
        path: `/projects/${encodeURIComponent(projectId)}/pipelines/${encodeURIComponent(pipelineId)}/${action.toLowerCase()}`,
        operation:
          action === "RETRY" ? "GitLabRetryPipeline" : "GitLabCancelPipeline",
        source: "PIPELINES_PAGE",
        invalidateProjectId: projectId,
      }),
    );
    await this.observePipelines([pipeline]);
    this.publishPipeline(pipeline);
    return pipeline;
  }

  async externalPipelineActionRevision(
    projectId: string,
    action: ExternalAction,
    jobs: GitLabJobView[],
  ) {
    const match = await externalPipelineActionsService.preflight(
      projectId,
      action,
      jobs,
    );
    if (!match || !("revision" in match))
      throw new Error("External pipeline action is unavailable");
    return match.revision;
  }

  async dispatchPipelineAction(
    projectId: string,
    pipelineId: string,
    action: ExternalAction,
    origin: ActionOrigin = "MANUAL",
    jobId?: string,
    scope?: {
      externalJobs: GitLabJobView[];
      nativeAllowed: boolean;
      reviewedExternalRevision?: string | null;
    },
    skipIneligible = false,
  ) {
    const pipeline = await this.pipeline(projectId, pipelineId, true);
    const jobs = await this.pipelineJobs(projectId, pipelineId, true, pipeline);
    const selectedJob = jobId
      ? jobs.find((job) => job.id === jobId && job.kind === "EXTERNAL")
      : undefined;
    if (jobId && !selectedJob)
      throw new Error("External job not found in the selected pipeline");
    const eligible = jobs.filter(
      (job) =>
        eligibleExternalJob(job, action, origin === "AUTOMATIC") &&
        (!skipIneligible ||
          (action === "RETRY" ? job.canRetry : job.canCancel)) &&
        (!jobId || job.id === jobId) &&
        (!scope || scope.externalJobs.some((target) => target.id === job.id)),
    );
    if (jobId && !eligible.length)
      throw new Error(
        "This external status is no longer eligible for the requested action",
      );
    if (
      scope?.reviewedExternalRevision !== undefined &&
      (eligible.length !== scope.externalJobs.length ||
        eligible.some(
          (job) =>
            !scope.externalJobs.some(
              (target) => target.id === job.id && target.status === job.status,
            ),
        ))
    )
      throw new Error("External pipeline jobs changed after confirmation");
    const native =
      !jobId &&
      scope?.nativeAllowed !== false &&
      jobs.some(
        (job) =>
          job.kind !== "EXTERNAL" &&
          !job.retried &&
          (action === "RETRY"
            ? ["FAILED", "CANCELED"].includes(job.status)
            : activeStates.has(job.status)),
      );
    if (!eligible.length) {
      if (!native && skipIneligible)
        return { pipeline, execution: null, skipped: true };
      if (jobId || scope) {
        if (!native) throw new Error("No eligible pipeline work remains");
      }
      return {
        skipped: !native && jobs.length > 0,
        pipeline:
          native || !jobs.length
            ? await this.nativePipelineAction(projectId, pipelineId, action)
            : pipeline,
        execution: null,
      };
    }
    // Configuration and credential preflight happen before either component is sent.
    const connection = await this.connection();
    const execution = await externalPipelineActionsService.execute({
      projectId,
      pipeline,
      jobs: eligible,
      selectedJob,
      action,
      origin,
      reviewedRevision: scope?.reviewedExternalRevision ?? undefined,
      native: native
        ? () => this.nativePipelineAction(projectId, pipelineId, action)
        : undefined,
      baseUrl: connection.baseUrl,
    });
    const refreshed = await this.pipeline(projectId, pipelineId);
    await this.pipelineJobs(projectId, pipelineId);
    this.publishPipeline(refreshed);
    return { pipeline: refreshed, execution, skipped: false };
  }

  async retryPipeline(
    projectId: string,
    pipelineId: string,
    origin: ActionOrigin = "MANUAL",
  ): Promise<GitLabPipelineView> {
    const result = await this.dispatchPipelineAction(
      projectId,
      pipelineId,
      "RETRY",
      origin,
    );
    if (
      result.execution &&
      ["FAILED", "PARTIAL", "UNCERTAIN"].includes(result.execution.status)
    )
      throw new Error(
        `${result.execution.status}: ${result.execution.message}`,
      );
    return result.pipeline;
  }
  async cancelPipeline(
    projectId: string,
    pipelineId: string,
    origin: ActionOrigin = "MANUAL",
  ): Promise<GitLabPipelineView> {
    const result = await this.dispatchPipelineAction(
      projectId,
      pipelineId,
      "CANCEL",
      origin,
    );
    if (
      result.execution &&
      ["FAILED", "PARTIAL", "UNCERTAIN"].includes(result.execution.status)
    )
      throw new Error(
        `${result.execution.status}: ${result.execution.message}`,
      );
    return result.pipeline;
  }

  async retryJob(projectId: string, jobId: string): Promise<GitLabJobView> {
    return mapJob(
      await this.mutate<RawGitLabJob>({
        method: "POST",
        path: `/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/retry`,
        operation: "GitLabRetryJob",
        source: "PIPELINES_PAGE",
        invalidateProjectId: projectId,
      }),
    );
  }

  async reviewerDirectories() {
    const prisma = await getPrismaClient();
    const [entries, projects, ttl] = await Promise.all([
      prisma.gitLabRestCacheEntry.findMany({
        where: { operation: "GitLabReviewerDirectory" },
      }),
      prisma.gitLabProject.findMany(),
      this.ttl("GitLabReviewerDirectory"),
    ]);
    const groups = new Map<string, { fetchedAt: Date; people: Set<string> }>();
    for (const entry of entries) {
      const request = json(entry.requestJson) as { path?: string };
      const projectId = request.path?.match(
        /^\/projects\/([^/]+)\/members\/all$/,
      )?.[1];
      if (!projectId) continue;
      const group = groups.get(projectId) ?? {
        fetchedAt: entry.fetchedAt,
        people: new Set<string>(),
      };
      if (entry.fetchedAt < group.fetchedAt) group.fetchedAt = entry.fetchedAt;
      const people = json(entry.responseJson);
      if (Array.isArray(people))
        for (const person of people)
          if (person && typeof person === "object" && "id" in person)
            group.people.add(String(person.id));
      groups.set(projectId, group);
    }
    return [...groups].map(([id, group]) => ({
      id,
      repository:
        projects.find((project) => project.id === id)?.pathWithNamespace ?? id,
      memberCount: group.people.size,
      fetchedAt: group.fetchedAt.toISOString(),
      expiresAt: new Date(group.fetchedAt.getTime() + ttl * 1000).toISOString(),
      stale: Date.now() - group.fetchedAt.getTime() >= ttl * 1000,
    }));
  }

  async deleteReviewerDirectory(projectId: string) {
    if (!/^[0-9]+$/.test(projectId))
      throw new Error("Invalid GitLab project ID");
    this.invalidatePendingGets();
    const prisma = await getPrismaClient();
    await prisma.gitLabRestCacheEntry.deleteMany({
      where: {
        operation: "GitLabReviewerDirectory",
        endpoint: { contains: `/projects/${projectId}/` },
      },
    });
    await clearReviewerDirectory("GITLAB");
    return true;
  }

  async refreshReviewerDirectory(projectId: string) {
    const connection = await this.connection();
    const key = `${this.cacheGeneration}:${createHash("sha256").update(`${connection.baseUrl}:${connection.token}`).digest("hex")}:${projectId}`;
    let pending = this.reviewerDirectoryRefreshes.get(key);
    if (!pending) {
      pending = this.refreshReviewerDirectoryNow(projectId);
      this.reviewerDirectoryRefreshes.set(key, pending);
      const settled = () => {
        if (this.reviewerDirectoryRefreshes.get(key) === pending)
          this.reviewerDirectoryRefreshes.delete(key);
      };
      void pending.then(settled, settled);
    }
    return pending;
  }

  private async refreshReviewerDirectoryNow(projectId: string) {
    if (!/^[0-9]+$/.test(projectId))
      throw new Error("Invalid GitLab project ID");
    const connection = await this.connection();
    const generation = this.cacheGeneration;
    const path = `/projects/${projectId}/members/all`;
    const operation = "GitLabReviewerDirectory";
    const pages: Array<{
      query: Query;
      response: RawResponse<Array<{ id: number }>>;
    }> = [];
    for (let page = 1; ; page++) {
      const query = { per_page: 100, page };
      const startedAt = Date.now();
      const response = await this.fetchRaw<Array<{ id: number }>>({
        ...connection,
        path,
        query,
      });
      await Promise.all([
        this.recordRateLimit(response.rateLimit),
        this.logCall({
          method: "GET",
          endpoint: response.endpoint,
          operation,
          requestSource: "GITLAB_SETTINGS",
          requestSummary: stableStringify({ path, query }),
          source: "LIVE",
          durationMs: Date.now() - startedAt,
          statusCode: response.status,
        }),
      ]);
      pages.push({ query, response });
      if (response.data.length < 100) break;
      if (page >= 1000)
        throw new Error(
          "GitLab reviewer directory exceeds the supported pagination limit",
        );
    }
    if (generation !== this.cacheGeneration)
      throw new Error(
        "GitLab configuration or cache changed during directory refresh. Retry the refresh.",
      );
    const prisma = await getPrismaClient();
    await prisma.$transaction(async (tx) => {
      await tx.gitLabRestCacheEntry.deleteMany({
        where: {
          operation,
          endpoint: { contains: `/projects/${projectId}/members/all?` },
        },
      });
      for (const { query, response } of pages) {
        const cacheKey = gitLabRestCacheKey({
          baseUrl: connection.baseUrl,
          operation,
          path,
          query,
        });
        const data = {
          endpoint: response.endpoint,
          operation,
          requestJson: stableStringify({ path, query }),
          responseJson: JSON.stringify(response.data),
          responseHeadersJson: serializeGitLabResponseHeaders(response.headers),
          fetchedAt: new Date(),
        };
        await tx.gitLabRestCacheEntry.upsert({
          where: { cacheKey },
          create: { id: randomUUID(), cacheKey, ...data },
          update: data,
        });
      }
    });
    await clearReviewerDirectory("GITLAB");
    return this.reviewerDirectories();
  }

  async cachedEntries(
    limit = 50,
    offset = 0,
  ): Promise<{
    items: GitLabCacheEntryView[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const prisma = await getPrismaClient();
    const [rows, total] = await Promise.all([
      prisma.gitLabRestCacheEntry.findMany({
        orderBy: { fetchedAt: "desc" },
        take: limit,
        skip: offset,
      }),
      prisma.gitLabRestCacheEntry.count(),
    ]);
    const now = Date.now();
    const items = await Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        operation: row.operation,
        endpoint: row.endpoint,
        fetchedAt: row.fetchedAt.toISOString(),
        stale:
          now - row.fetchedAt.getTime() >=
          (await this.ttl(row.operation)) * 1000,
      })),
    );
    return { items, total, limit, offset };
  }

  async cacheMetrics(): Promise<{
    entries: number;
    calls: number;
    liveCalls: number;
    cacheHits: number;
    errors: number;
    staleFallbacks: number;
    averageDurationMs: number;
  }> {
    const prisma = await getPrismaClient();
    const [entries, calls] = await Promise.all([
      prisma.gitLabRestCacheEntry.count(),
      prisma.gitLabApiCallLog.findMany({
        select: { source: true, servedStale: true, durationMs: true },
      }),
    ]);
    const duration = calls.reduce((sum, call) => sum + call.durationMs, 0);
    return {
      entries,
      calls: calls.length,
      liveCalls: calls.filter(({ source }) => source === "LIVE").length,
      cacheHits: calls.filter(({ source }) => source === "CACHE").length,
      errors: calls.filter(({ source }) => source === "ERROR").length,
      staleFallbacks: calls.filter(({ servedStale }) => servedStale).length,
      averageDurationMs: calls.length ? duration / calls.length : 0,
    };
  }

  async cachedEntry(id: string): Promise<GitLabCacheEntryDetailView | null> {
    const prisma = await getPrismaClient();
    const row = await prisma.gitLabRestCacheEntry.findUnique({ where: { id } });
    if (!row) return null;
    return {
      id: row.id,
      operation: row.operation,
      endpoint: row.endpoint,
      fetchedAt: row.fetchedAt.toISOString(),
      stale:
        Date.now() - row.fetchedAt.getTime() >=
        (await this.ttl(row.operation)) * 1000,
      request: json(row.requestJson),
      response: json(row.responseJson),
    };
  }

  async clearCache(): Promise<boolean> {
    await clearReviewerDirectory("GITLAB");
    await this.invalidateCache();
    return true;
  }

  async deleteCachedEntry(id: string): Promise<boolean> {
    this.invalidatePendingGets();
    const prisma = await getPrismaClient();
    return (
      (await prisma.gitLabRestCacheEntry.deleteMany({ where: { id } })).count >
      0
    );
  }

  async updateCacheTtl(ttlMinutes: number): Promise<GitLabSettingsView> {
    const ttlSeconds = ttlMinutes * 60;
    if (
      !Number.isInteger(ttlMinutes) ||
      ttlSeconds < 0 ||
      ttlSeconds > MAX_TTL_SECONDS
    ) {
      throw new Error(
        "GitLab cache TTL must be an integer from 0 to 1440 minutes (0 disables caching)",
      );
    }
    const prisma = await getPrismaClient();
    await prisma.gitLabSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID, cacheTtlSeconds: ttlSeconds },
      update: { cacheTtlSeconds: ttlSeconds },
    });
    return this.getSettings();
  }

  async apiCalls(
    limit = 50,
    offset = 0,
  ): Promise<{
    items: GitLabApiCallView[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const prisma = await getPrismaClient();
    const [rows, total] = await Promise.all([
      prisma.gitLabApiCallLog.findMany({
        orderBy: { createdAt: "desc" },
        take: limit,
        skip: offset,
      }),
      prisma.gitLabApiCallLog.count(),
    ]);
    return {
      items: rows.map((row) => ({
        ...row,
        source: row.source as "LIVE" | "CACHE" | "ERROR",
        rateLimitResetAt: row.rateLimitResetAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
      total,
      limit,
      offset,
    };
  }

  async webhookDeliveries(
    limit = 50,
    offset = 0,
  ): Promise<{
    items: GitLabWebhookDeliveryView[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const prisma = await getPrismaClient();
    const [rows, total] = await Promise.all([
      prisma.gitLabWebhookDelivery.findMany({
        orderBy: { receivedAt: "desc" },
        take: limit,
        skip: offset,
      }),
      prisma.gitLabWebhookDelivery.count(),
    ]);
    return {
      items: rows.map((row) => ({
        id: row.id,
        webhookId: row.webhookId,
        eventType: row.eventType,
        projectId: row.projectId,
        objectKind: row.objectKind,
        action: row.action,
        outcome: row.outcome,
        error: row.error,
        receivedAt: row.receivedAt.toISOString(),
        processedAt: row.processedAt?.toISOString() ?? null,
      })),
      total,
      limit,
      offset,
    };
  }

  async rateLimitSnapshots() {
    const prisma = await getPrismaClient();
    return (
      await prisma.gitLabRateLimitSnapshot.findMany({
        orderBy: { observedAt: "desc" },
      })
    ).map((row) => ({
      ...row,
      resetAt: row.resetAt?.toISOString() ?? null,
      observedAt: row.observedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async cacheTtlOverrides() {
    const prisma = await getPrismaClient();
    return (
      await prisma.gitLabRestCacheTtlOverride.findMany({
        orderBy: { operation: "asc" },
      })
    ).map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async saveCacheTtlOverride(operation: string, ttlSeconds: number) {
    const normalized = operation.trim();
    if (!normalized) throw new Error("GitLab cache operation is required");
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < MIN_TTL_SECONDS ||
      ttlSeconds > MAX_TTL_SECONDS
    ) {
      throw new Error(
        "GitLab cache TTL must be an integer from 0 to 86400 seconds (0 disables caching)",
      );
    }
    const prisma = await getPrismaClient();
    await prisma.gitLabRestCacheTtlOverride.upsert({
      where: { operation: normalized },
      create: { operation: normalized, ttlSeconds },
      update: { ttlSeconds },
    });
    return this.cacheTtlOverrides();
  }

  async deleteCacheTtlOverride(operation: string) {
    const prisma = await getPrismaClient();
    await prisma.gitLabRestCacheTtlOverride.deleteMany({
      where: { operation },
    });
    return this.cacheTtlOverrides();
  }

  async autoRetryRules(
    projectId?: string | null,
  ): Promise<GitLabAutoRetryRuleView[]> {
    const prisma = await getPrismaClient();
    const rules = await prisma.gitLabAutoRetryRule.findMany({
      where: projectId ? { projectId } : undefined,
      include: { executions: { orderBy: { createdAt: "desc" } } },
      orderBy: { updatedAt: "desc" },
    });
    return rules.map((rule) => ({
      ...rule,
      lastAttemptAt: rule.lastAttemptAt?.toISOString() ?? null,
      createdAt: rule.createdAt.toISOString(),
      updatedAt: rule.updatedAt.toISOString(),
      executions: rule.executions.map((execution) => ({
        ...execution,
        createdAt: execution.createdAt.toISOString(),
        updatedAt: execution.updatedAt.toISOString(),
      })),
    }));
  }

  async saveAutoRetryRule(input: {
    id?: string | null;
    projectId: string;
    pipelineId?: string | null;
    enabled?: boolean | null;
    maxAttempts: number;
  }): Promise<GitLabAutoRetryRuleView> {
    if (
      !Number.isInteger(input.maxAttempts) ||
      input.maxAttempts < 1 ||
      input.maxAttempts > 100
    ) {
      throw new Error("GitLab auto-retry attempts must be from 1 to 100");
    }
    const project = await (
      await getPrismaClient()
    ).gitLabProject.findUnique({
      where: { id: input.projectId },
    });
    if (!project?.enabled)
      throw new Error("A managed GitLab project is required");
    const prisma = await getPrismaClient();
    const existingRule = input.id
      ? null
      : await prisma.gitLabAutoRetryRule.findFirst({
          where: {
            projectId: input.projectId,
            pipelineId: input.pipelineId ?? null,
          },
          select: { id: true },
        });
    const id = input.id ?? existingRule?.id ?? randomUUID();
    await prisma.gitLabAutoRetryRule.upsert({
      where: { id },
      create: {
        id,
        projectId: input.projectId,
        pipelineId: input.pipelineId ?? null,
        enabled: input.enabled ?? true,
        maxAttempts: input.maxAttempts,
      },
      update: {
        projectId: input.projectId,
        pipelineId: input.pipelineId ?? null,
        enabled: input.enabled ?? true,
        maxAttempts: input.maxAttempts,
      },
    });
    queueMicrotask(() => void this.reconcileAutoRetries());
    return (await this.autoRetryRules()).find((rule) => rule.id === id)!;
  }

  async deleteAutoRetryRule(id: string): Promise<boolean> {
    const prisma = await getPrismaClient();
    return (
      (await prisma.gitLabAutoRetryRule.deleteMany({ where: { id } })).count > 0
    );
  }

  private async autoRetryFailedPipeline(
    projectId: string,
    pipelineId: string,
  ): Promise<void> {
    const prisma = await getPrismaClient();
    const rules = await prisma.gitLabAutoRetryRule.findMany({
      where: {
        projectId,
        enabled: true,
      },
    });
    if (!rules.length) return;
    const pipeline = await this.pipeline(projectId, pipelineId);
    const jobs = await this.pipelineJobs(projectId, pipelineId);
    for (const rule of rules) {
      if (
        !(await externalPipelineActionsService.ruleApplies(
          rule,
          pipeline,
          jobs,
        ))
      )
        continue;
      const attempts = await prisma.gitLabAutoRetryExecution.count({
        where: { ruleId: rule.id, pipelineId },
      });
      const externalCandidates = jobs.filter((job) =>
        eligibleExternalJob(job, "RETRY", true),
      );
      try {
        await externalPipelineActionsService.preflight(
          projectId,
          "RETRY",
          externalCandidates,
        );
      } catch (error) {
        await prisma.gitLabAutoRetryRule.update({
          where: { id: rule.id },
          data: { lastError: sanitizedError(error), lastAttemptAt: new Date() },
        });
        continue;
      }
      const externalJobs = await externalPipelineActionsService.automaticJobs(
        rule,
        pipeline,
        jobs,
      );
      const nativeAllowed =
        (!rule.pipelineId || rule.pipelineId === pipelineId) &&
        attempts < rule.maxAttempts &&
        jobs.some(
          (job) =>
            job.kind !== "EXTERNAL" &&
            !job.retried &&
            ["FAILED", "CANCELED"].includes(job.status),
        );
      if (!nativeAllowed && !externalJobs.length) continue;
      const attempt = attempts + 1;
      let execution;
      try {
        execution = await prisma.gitLabAutoRetryExecution.create({
          data: {
            id: randomUUID(),
            ruleId: rule.id,
            pipelineId,
            attempt,
            status: "RUNNING",
          },
        });
      } catch {
        // Another worker can win the native attempt while this worker owns external observations.
        // No request was sent here, so release those observations for a bounded later attempt.
        await externalPipelineActionsService.finishAutomatic(
          rule.id,
          pipeline,
          externalJobs,
          "FAILED",
        );
        continue;
      }
      let externalOutcomeRecorded = false;
      try {
        const dispatched = await this.dispatchPipelineAction(
          projectId,
          pipelineId,
          "RETRY",
          "AUTOMATIC",
          undefined,
          { externalJobs, nativeAllowed },
        );
        if (dispatched.execution)
          await externalPipelineActionsService.finishAutomatic(
            rule.id,
            pipeline,
            externalJobs,
            dispatched.execution.externalStatus,
          );
        externalOutcomeRecorded = true;
        if (
          dispatched.execution &&
          ["FAILED", "PARTIAL", "UNCERTAIN"].includes(
            dispatched.execution.status,
          )
        )
          throw new Error(
            `${dispatched.execution.status}: ${dispatched.execution.message}`,
          );
        await prisma.$transaction([
          prisma.gitLabAutoRetryExecution.update({
            where: { id: execution.id },
            data: { status: "RETRIED" },
          }),
          prisma.gitLabAutoRetryRule.update({
            where: { id: rule.id },
            data: {
              attempts: { increment: 1 },
              lastAttemptAt: new Date(),
              lastError: null,
            },
          }),
        ]);
      } catch (error) {
        if (!externalOutcomeRecorded)
          await externalPipelineActionsService.finishAutomatic(
            rule.id,
            pipeline,
            externalJobs,
            "FAILED",
          );
        const message = sanitizedError(error);
        await prisma.$transaction([
          prisma.gitLabAutoRetryExecution.update({
            where: { id: execution.id },
            data: { status: "FAILED", lastError: message },
          }),
          prisma.gitLabAutoRetryRule.update({
            where: { id: rule.id },
            data: { lastAttemptAt: new Date(), lastError: message },
          }),
        ]);
      }
    }
  }

  async reconcileAutoRetries(): Promise<number> {
    const prisma = await getPrismaClient();
    const rules = await prisma.gitLabAutoRetryRule.findMany({
      where: { enabled: true },
      select: { projectId: true },
      distinct: ["projectId"],
    });
    for (const { projectId } of rules) {
      const page = await this.pipelines(projectId, 1, 100);
      const match =
        await externalPipelineActionsService.repositoryForProject(projectId);
      const externalEnabled = match
        ? (
            await externalPipelineActionsService.configuration(
              match.repository.id,
            )
          ).enabled
        : false;
      for (const pipeline of page.items) {
        if (
          ["FAILED", "CANCELED"].includes(pipeline.status) ||
          (externalEnabled && ["SUCCESS", "SKIPPED"].includes(pipeline.status))
        )
          await this.autoRetryFailedPipeline(projectId, pipeline.id);
      }
    }
    return rules.length;
  }

  private async recordWebhookWorkflowEvents(input: {
    messageId: string;
    eventType: string;
    projectId: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.workflowEvents) return;
    const value = (key: string) => {
      const candidate = input.payload[key];
      return candidate &&
        typeof candidate === "object" &&
        !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)
        : {};
    };
    const project = value("project");
    const attributes = value("object_attributes");
    const user = value("user");
    const kind = String(input.payload.object_kind ?? "").toLowerCase();
    const sessionData: Record<string, unknown> = {
      repo: {
        provider: "GITLAB",
        gitlabProjectId: input.projectId,
        name: project.name ?? null,
        pathWithNamespace: project.path_with_namespace ?? null,
        webUrl: project.web_url ?? null,
      },
      actor: {
        id: user.id ?? null,
        username: user.username ?? null,
        name: user.name ?? null,
      },
    };
    if (kind === "merge_request") {
      sessionData.pr = {
        provider: "GITLAB",
        id: attributes.id ?? null,
        iid: attributes.iid ?? null,
        number: attributes.iid ?? null,
        title: attributes.title ?? null,
        description: attributes.description ?? null,
        state: attributes.state ?? null,
        action: attributes.action ?? null,
        isDraft: attributes.draft ?? false,
        headRefName: attributes.source_branch ?? null,
        headRefOid:
          attributes.last_commit && typeof attributes.last_commit === "object"
            ? ((attributes.last_commit as Record<string, unknown>).id ?? null)
            : null,
        targetBranch: attributes.target_branch ?? null,
        url: attributes.url ?? null,
        labels: input.payload.labels ?? attributes.labels ?? [],
      };
    } else if (kind === "pipeline") {
      sessionData.pipeline = {
        id: attributes.id ?? null,
        status: attributes.status ?? null,
        ref: attributes.ref ?? null,
        sha: attributes.sha ?? null,
        source: attributes.source ?? null,
      };
    } else if (kind === "build") {
      sessionData.job = {
        id: input.payload.build_id ?? null,
        name: input.payload.build_name ?? null,
        stage: input.payload.build_stage ?? null,
        status: input.payload.build_status ?? null,
      };
      sessionData.pipeline = { id: value("pipeline").id ?? null };
    } else if (kind === "note") {
      const mergeRequest = value("merge_request");
      sessionData.pr = {
        provider: "GITLAB",
        id: mergeRequest.id ?? null,
        iid: mergeRequest.iid ?? null,
        number: mergeRequest.iid ?? null,
        title: mergeRequest.title ?? null,
        state: mergeRequest.state ?? null,
        headRefName: mergeRequest.source_branch ?? null,
        targetBranch: mergeRequest.target_branch ?? null,
        url: mergeRequest.url ?? null,
      };
      sessionData.comment = {
        id: attributes.id ?? null,
        body: attributes.note ?? null,
        url: attributes.url ?? null,
        author: {
          id: user.id ?? null,
          username: user.username ?? null,
          name: user.name ?? null,
        },
      };
    } else if (kind === "push") {
      sessionData.push = {
        ref: input.payload.ref ?? null,
        before: input.payload.before ?? null,
        after: input.payload.after ?? null,
        commits: input.payload.commits ?? [],
      };
    }

    const triggerKinds = gitLabWebhookTriggerKinds(input.payload);
    await Promise.all(
      [...new Set(triggerKinds)].map((triggerKind) =>
        this.workflowEvents!.record({
          kind: triggerKind,
          subjectKey: `${input.projectId}:${String(attributes.iid ?? attributes.id ?? input.messageId)}`,
          dedupeKey: `gitlab:${input.messageId}:${triggerKind}`,
          payload: { sessionData, providerEvent: input.payload },
        }),
      ),
    );
  }

  private async recordWebhookNotification(input: {
    messageId: string;
    projectId: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.notifications) return;
    const attributes =
      input.payload.object_attributes &&
      typeof input.payload.object_attributes === "object"
        ? (input.payload.object_attributes as Record<string, unknown>)
        : {};
    const kind = String(input.payload.object_kind ?? "").toLowerCase();
    let typeKey:
      | "GITLAB_PIPELINE_SUCCEEDED"
      | "GITLAB_PIPELINE_FAILED"
      | "GITLAB_REVIEW_REQUESTED"
      | null = null;
    let href = "/gitlab/merge-requests";
    let title = "GitLab update";
    let body = "GitLab reported an update.";
    let resourceKind = "GITLAB_MERGE_REQUEST";
    let resourceId = `${input.projectId}:${String(attributes.iid ?? attributes.id ?? input.messageId)}`;
    if (kind === "pipeline") {
      const status = String(attributes.status ?? "").toLowerCase();
      if (status === "success") typeKey = "GITLAB_PIPELINE_SUCCEEDED";
      if (status === "failed") typeKey = "GITLAB_PIPELINE_FAILED";
      if (!typeKey) return;
      const pipelineId = String(attributes.id ?? "");
      href = `/gitlab/pipelines?project=${encodeURIComponent(input.projectId)}&pipeline=${encodeURIComponent(pipelineId)}`;
      title =
        status === "success"
          ? "GitLab pipeline succeeded"
          : "GitLab pipeline failed";
      body = `${String(attributes.ref ?? "Pipeline")} · #${pipelineId}`;
      resourceKind = "GITLAB_PIPELINE";
      resourceId = `${input.projectId}:${pipelineId}`;
    } else if (kind === "merge_request") {
      const settings = await (
        await getPrismaClient()
      ).gitLabSettings.findUnique({
        where: { id: SETTINGS_ID },
        select: { currentUserId: true, currentUsername: true },
      });
      if (
        !gitLabWebhookRequestsReview(input.payload, {
          id: settings?.currentUserId ?? null,
          username: settings?.currentUsername ?? null,
        })
      ) {
        return;
      }
      typeKey = "GITLAB_REVIEW_REQUESTED";
      const iid = String(attributes.iid ?? "");
      href = `/gitlab/merge-requests/${encodeURIComponent(input.projectId)}/${encodeURIComponent(iid)}`;
      title = "GitLab review requested";
      body = String(attributes.title ?? `Merge request !${iid}`);
    }
    if (!typeKey) return;
    const prisma = await getPrismaClient();
    const notification = await prisma.$transaction((transaction) =>
      this.notifications!.recordInTransaction(transaction, {
        dedupeKey: `gitlab:${input.messageId}:${typeKey}`,
        typeKey,
        title,
        body,
        href,
        resourceKind,
        resourceId,
      }),
    );
    this.notifications.created(notification);
  }

  async handleWebhook(input: {
    rawBody: string;
    headers: Headers;
  }): Promise<{ duplicate: boolean }> {
    const messageId = input.headers.get("webhook-id");
    const timestamp = input.headers.get("webhook-timestamp");
    const signature = input.headers.get("webhook-signature");
    const eventType = input.headers.get("x-gitlab-event") ?? "Unknown Hook";
    if (!messageId || !timestamp || !signature) {
      throw new Error("Missing GitLab Standard Webhook signature headers");
    }
    const seconds = Number(timestamp);
    if (
      !Number.isFinite(seconds) ||
      Math.abs(Date.now() / 1000 - seconds) > WEBHOOK_REPLAY_WINDOW_SECONDS
    ) {
      throw new Error("GitLab webhook timestamp is outside the replay window");
    }
    const payload = json(input.rawBody);
    if (!payload || typeof payload !== "object")
      throw new Error("Invalid GitLab webhook JSON");
    const source = payload as Record<string, unknown>;
    const projectId = gitLabWebhookProjectId(source);
    if (!projectId)
      throw new Error("GitLab webhook payload does not identify a project");
    const secrets = await this.webhookSecrets();
    const token = secrets[projectId];
    if (!token?.startsWith("whsec_"))
      throw new Error("No signing token is configured for this GitLab project");
    verifyGitLabWebhookSignature({
      rawBody: input.rawBody,
      webhookId: messageId,
      timestamp,
      signature,
      signingToken: token,
    });
    const prisma = await getPrismaClient();
    const objectAttributes = source.object_attributes;
    const action =
      objectAttributes &&
      typeof objectAttributes === "object" &&
      "action" in objectAttributes
        ? String((objectAttributes as { action: unknown }).action)
        : null;
    const deliveryData = {
      eventType,
      projectId,
      objectKind:
        typeof source.object_kind === "string" ? source.object_kind : null,
      action,
      outcome: "RECEIVED",
      error: null,
      payloadJson: input.rawBody.slice(0, 1_000_000),
      receivedAt: new Date(seconds * 1000),
      processedAt: null,
    };
    try {
      await prisma.gitLabWebhookDelivery.create({
        data: {
          id: randomUUID(),
          webhookId: messageId,
          ...deliveryData,
        },
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const retried = await prisma.gitLabWebhookDelivery.updateMany({
        where: {
          webhookId: messageId,
          outcome: { notIn: ["PROCESSED", "IGNORED"] },
        },
        data: deliveryData,
      });
      if (retried.count === 0) return { duplicate: true };
    }
    const finish = async (outcome: string, error: string | null = null) => {
      await prisma.gitLabWebhookDelivery.update({
        where: { webhookId: messageId },
        data: { outcome, error, processedAt: new Date() },
      });
    };
    try {
      this.invalidatePendingGets();
      await prisma.$transaction([
        prisma.gitLabProject.updateMany({
          where: { id: projectId },
          data: { webhookLastReceivedAt: new Date(), webhookError: null },
        }),
        prisma.gitLabRestCacheEntry.deleteMany({
          where: projectCacheInvalidation(projectId),
        }),
      ]);
      publishIntegrationConfiguration("gitlab");
      this.mergeCoordinator?.wake();
      await this.recordWebhookWorkflowEvents({
        messageId,
        eventType,
        projectId,
        payload: source,
      });
      await this.recordWebhookNotification({
        messageId,
        projectId,
        payload: source,
      });
      if (
        String(source.object_kind ?? "").toLowerCase() === "pipeline" &&
        ["failed", "canceled", "success", "skipped"].includes(
          String(
            source.object_attributes &&
              typeof source.object_attributes === "object" &&
              "status" in source.object_attributes
              ? (source.object_attributes as { status: unknown }).status
              : "",
          ).toLowerCase(),
        )
      ) {
        const attributes = source.object_attributes as Record<string, unknown>;
        if (attributes.id != null) {
          await this.autoRetryFailedPipeline(projectId, String(attributes.id));
        }
      }
      if (String(source.object_kind ?? "").toLowerCase() === "pipeline") {
        const attributes = source.object_attributes as Record<string, unknown>;
        if (attributes.id != null) {
          try {
            this.publishPipeline(
              await this.pipeline(projectId, String(attributes.id)),
            );
          } catch {
            // The durable webhook record remains authoritative if refresh fails.
          }
        }
      }
      await finish("PROCESSED");
      return { duplicate: false };
    } catch (error) {
      await finish("ERROR", sanitizedError(error, token));
      throw error;
    }
  }
}
