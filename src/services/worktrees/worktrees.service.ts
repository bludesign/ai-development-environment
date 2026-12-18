import { isDefaultWorktreeBranch } from "@/lib/default-branches";
import { SETTLED_AGENT_JOB_WHERE } from "@/services/agent-control/job-cleanup";
import {
  JIRA_BRANCH_GENERATE_JOB_KIND,
  jiraBranchNameCandidates,
  renderJiraBranchPrompt,
  parseJiraAiBranchNaming,
} from "@ai-development-environment/agent-contract/worktrees";
import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";

import {
  parseCodebaseGitState,
  CODEBASE_DEFAULT_BRANCHES_CAPABILITY,
} from "@ai-development-environment/agent-contract/codebases";
import { IOS_BUILD_JOB_KIND } from "@ai-development-environment/agent-contract/builds";
import {
  parseCodebaseWorktreeReport,
  parseWorktreeActivityReport,
  parseWorktreeInventoryItem,
  parseWorktreeRefreshState,
  validGitBranchName,
  WORKTREE_BRANCH_EXPECTED_SOURCE_CAPABILITY,
  WORKTREE_BRANCH_JOB_KIND,
  WORKTREE_BRANCH_RENAME_CAPABILITY,
  WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
  worktreePostMergeSwitchJobPayload,
  WORKTREE_COMMIT_JOB_KIND,
  WORKTREE_AUTO_SYNC_JOB_KIND,
  WORKTREE_REVIEWED_SYNC_CAPABILITY,
  WORKTREE_REVIEWED_SYNC_FINALIZE_CAPABILITY,
  WORKTREE_DELETE_JOB_KIND,
  WORKTREE_DELETE_BUILD_DATA_CAPABILITY,
  WORKTREE_GIT_INSPECT_JOB_KIND,
  WORKTREE_GIT_OPERATION_JOB_KIND,
  WORKTREE_GIT_OPERATIONS,
  WORKTREE_INSPECT_JOB_KIND,
  WORKTREE_DIFF_JOB_KIND,
  WORKTREE_DIFF_ASSET_JOB_KIND,
  WORKTREE_MOVE_CHECKOUT_JOB_KIND,
  WORKTREE_MOVE_PUSH_JOB_KIND,
  WORKTREE_OPERATION_JOB_KIND,
  WORKTREE_PUBLISH_CAPABILITY,
  WORKTREE_PREPARATION_JOB_KIND,
  WORKTREE_PREPARATION_ACTIONS,
  WORKTREE_PREPARATION_STATES,
  WORKTREE_OPERATIONS,
  WORKTREE_WATCH_JOB_KIND,
  type CodebaseWorktreeReport,
  type WorktreeActivityReport,
  type WorktreeAutoSyncPhase,
  type WorktreeMergeSyncGuard,
  type WorktreeEditorVariant,
  type WorktreeGitOperation,
  type WorktreeOperation,
  type WorktreePreparationAction,
  type WorktreePreparationState,
  type WorktreeDiffScope,
  type WorktreePostMergeSwitchPayload,
} from "@ai-development-environment/agent-contract/worktrees";

import { getPrismaClient } from "@/data/prisma-client";
import type { ActionCenterRequestView } from "@/services/action-center/action-center-requests";
import { mapIntegrationRequests } from "@/services/integration-request";
import { compileRe2 } from "@/lib/re2.server";
import {
  jobConflictsWithWorktree,
  jobHasRepositoryBarrier,
} from "@/lib/operation-availability";
import { OPERATION_RESOURCES_CAPABILITY } from "@ai-development-environment/agent-contract/operation-resources";
import {
  sourceBranchResource,
  type OperationDescriptor,
} from "@ai-development-environment/agent-contract/operation-resources";
import {
  admitOperation,
  releaseOperation,
} from "@/services/operation-locks/operation-locks.service";
import { worktreeOperationResource } from "@/services/operation-locks/job-resources";
import type { Prisma } from "@/generated/prisma/client";
import {
  ACTIVE_CODEBASE_BLOCKING_JOB_WHERE,
  CodebaseBusyError,
  isActiveCodebaseJobConflict,
} from "@/lib/codebase-busy";
import {
  isResourceTriggerKind,
  workflowResourceKind,
} from "@/lib/workflows/definition";
import { mergeSessionData } from "@/lib/workflows/session";
import {
  agentOnlineWindowMs,
  AgentControlService,
  agentEventBus,
  agentJobChangedTopic,
  WORKTREE_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
  worktreeInspectionTopic,
} from "@/services/agent-control";
import {
  GitHubPipelineStatusService,
  type GitHubService,
} from "@/services/github";
import type {
  GitHubPipelineStatusSnapshotView,
  GitHubPullRequestLiveStatus,
  GitHubPullRequestView,
} from "@/services/github/types";
import type { JiraService } from "@/services/jira";
import { jiraBranchCandidates } from "@/services/jira";
import type {
  GitLabService,
  GitLabMergeRequestView,
  GitLabMergeRequestSummaryField,
  GitLabPipelineView,
} from "@/services/gitlab";
import type { SkillsService } from "@/services/skills";
import type {
  NotificationsService,
  NotificationRecord,
} from "@/services/notifications";
import type { WorkflowEventsService } from "@/services/workflows/workflow-events.service";
import { buildOutOfDate } from "@/services/builds/build-freshness";
import type { BuildsService } from "@/services/builds/builds.service";
import {
  effectiveBuildsDirectory,
  managedDerivedDataRoot,
} from "@/services/builds/build-directory";
import { overallPreparationState, preparationPayload } from "./preparations";
import {
  branchBatchScopeWhere,
  branchBatchTargetInclude,
  BranchBatchSkipError,
  bulkBranchChangeJobKey,
  WorktreeBranchBatchService,
  type BranchBatchTarget,
  type BranchBatchTargetGuard,
  type BranchBatchTargetSelection,
} from "./worktree-branch-batch.service";
import { WorktreeSyncService } from "./worktree-sync.service";
import { WorktreeAutoBuildService } from "./worktree-auto-build.service";

const SETTINGS_ID = "default";
const ACTIVE_STATUSES = ["QUEUED", "RUNNING"];
const ACTIVE_WORKTREE_GIT_JOB_KINDS = [
  WORKTREE_OPERATION_JOB_KIND,
  WORKTREE_COMMIT_JOB_KIND,
  WORKTREE_AUTO_SYNC_JOB_KIND,
  WORKTREE_GIT_OPERATION_JOB_KIND,
  WORKTREE_BRANCH_JOB_KIND,
  WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
  WORKTREE_MOVE_PUSH_JOB_KIND,
  WORKTREE_MOVE_CHECKOUT_JOB_KIND,
  WORKTREE_DELETE_JOB_KIND,
  WORKTREE_PREPARATION_JOB_KIND,
];
const ACTIVE_WORKTREE_GIT_JOB_KIND_SET = new Set(ACTIVE_WORKTREE_GIT_JOB_KINDS);
const ACTIVE_BUILD_STATUSES = ["QUEUED", "PREPARING", "RUNNING"];
const ACTIVE_MOVE_STATUSES = [
  "PUSHING",
  "CHECKING_OUT",
  "AWAITING_STASH",
  "CLEANING_UP",
];
const MISSING_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const INTERACTIVE_TIMEOUT_MS = 30_000;
const JOB_STATUS_POLL_INTERVAL_MS = 1_000;

async function waitForJobUpdate(
  nextEvent: Promise<unknown>,
  deadline: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      nextEvent.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          Math.min(
            JOB_STATUS_POLL_INTERVAL_MS,
            Math.max(0, deadline - Date.now()),
          ),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const WORKTREE_COLORS = [
  "gray",
  "stone",
  "red",
  "rose",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "lavender",
  "maroon",
  "brown",
  "olive",
  "navy",
] as const;

const activeWorktreeJobsWhere: Prisma.AgentJobWhereInput = {
  OR: [
    { status: { in: ["QUEUED", "RUNNING", "CANCELLING"] } },
    { executionToken: { not: null } },
  ],
};
const worktreeInclude = {
  codebase: {
    include: {
      agent: {
        include: {
          jobs: {
            where: activeWorktreeJobsWhere,
            orderBy: { createdAt: "desc" as const },
          },
        },
      },
      repository: {
        include: {
          _count: { select: { preparations: true } },
          projects: {
            where: { type: { in: ["IOS_APP", "ANDROID_APP"] as string[] } },
            include: {
              configurations: { select: { id: true } },
              androidConfigurations: { select: { id: true }, take: 1 },
            },
          },
        },
      },
      jobs: {
        where: activeWorktreeJobsWhere,
        orderBy: { createdAt: "desc" as const },
      },
    },
  },
  tags: { include: { tag: true } },
  builds: {
    orderBy: { createdAt: "desc" as const },
    take: 1,
    select: {
      id: true,
      status: true,
      action: true,
      destinationType: true,
      destinationJson: true,
      snapshotJson: true,
      createdAt: true,
      finishedAt: true,
      artifacts: {
        select: { id: true, kind: true, checksum: true, metadataJson: true },
      },
    },
  },
  autoBuild: true,
  autoSync: true,
  autoMerge: true,
  pullRequest: true,
  gitLabMergeRequest: true,
  _count: {
    select: {
      builds: { where: { status: { in: ACTIVE_BUILD_STATUSES } } },
    },
  },
} as const;

type WorktreeRecord = Prisma.WorktreeGetPayload<{
  include: typeof worktreeInclude;
}>;

type StoredPullRequest = NonNullable<WorktreeRecord["pullRequest"]>;
type StoredGitLabMergeRequest = NonNullable<
  WorktreeRecord["gitLabMergeRequest"]
>;

function isWorktreeGitJob(
  job: WorktreeRecord["codebase"]["jobs"][number],
): boolean {
  if (!ACTIVE_WORKTREE_GIT_JOB_KIND_SET.has(job.kind)) return false;
  if (job.kind !== WORKTREE_OPERATION_JOB_KIND) return true;
  try {
    const payload: unknown = JSON.parse(job.payloadJson);
    return (
      Boolean(payload) &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      typeof (payload as Record<string, unknown>).operation === "string" &&
      (payload as Record<string, unknown>).operation !== "OPEN_EDITOR"
    );
  } catch {
    return false;
  }
}

type PullRequestTarget = {
  id: string;
  branch: string | null;
  headSha: string | null;
  highlightColor: string | null;
  pullRequestLookupOrigin: string | null;
  pullRequestLookupBranch: string | null;
  pullRequestLookupAt: Date | null;
  pullRequest: GitHubPullRequestView | null;
  gitLabMergeRequest: GitLabMergeRequestView | null;
  gitLabProjectId: string | null;
  gitLabPipelines: GitLabPipelineView[];
  codebase: { repository: { canonicalOrigin: string } };
};
export type WorktreeEnrichmentKind =
  "GITHUB" | "GITLAB_MERGE_REQUESTS" | "GITLAB_PIPELINES" | "JIRA";
type EnrichmentWarning = {
  worktreeId: string;
  message: string;
  preserveFields: GitLabMergeRequestSummaryField[];
};
type EnrichmentReporter = (
  worktree: PullRequestTarget,
  message: string,
  preserveFields?: GitLabMergeRequestSummaryField[],
) => void;

function inventoryCutoffs(observedAt: Date | null): Prisma.CodebaseWhereInput {
  // An undated legacy scan is only safe before any dated scan or deletion.
  if (!observedAt)
    return { worktreeInventoryObservedAt: null, lastWorktreeDeletedAt: null };
  return {
    AND: [
      {
        OR: [
          { worktreeInventoryObservedAt: null },
          { worktreeInventoryObservedAt: { lt: observedAt } },
        ],
      },
      {
        OR: [
          { lastWorktreeDeletedAt: null },
          { lastWorktreeDeletedAt: { lt: observedAt } },
        ],
      },
    ],
  };
}

/** Whether writing these values would change the stored row. */
function storedValuesDiffer(
  stored: Record<string, unknown>,
  values: Record<string, unknown>,
): boolean {
  return Object.entries(values).some(([key, value]) => {
    // Prisma leaves a column alone when its value is undefined.
    if (value === undefined) return false;
    const current = stored[key];
    return value instanceof Date
      ? !(current instanceof Date) || current.getTime() !== value.getTime()
      : current !== value;
  });
}
function repositoryScope(appId?: string | null, worktreeId?: string | null) {
  return {
    ...(appId ? { apps: { some: { appId } } } : {}),
    ...(worktreeId
      ? { codebases: { some: { worktrees: { some: { id: worktreeId } } } } }
      : {}),
  };
}
type WorktreePayloadSource = {
  id: string;
  codebaseId: string;
  folder: string;
  gitDirectory: string;
  baseBranchOverride: string | null;
  codebase: {
    defaultBranch: string | null;
    repository: { canonicalOrigin: string };
  };
};
type WorktreeWatchPayload = {
  codebaseId: string;
  folder: string;
  gitDirectory: string;
  expectedOrigin: string;
  baseBranch: string | null;
};
type WorktreeWatchDemand = {
  subscribers: number;
  watchId: string;
  agentId: string;
  worktreeId: string;
  codebaseId: string;
  payload: WorktreeWatchPayload;
  started: Promise<void>;
};

export type WorktreeBranchSelection = {
  mode: "NEW" | "EXISTING" | "TICKET";
  branchName?: string | null;
  ticketKey?: string | null;
  baseBranch: string;
};

type RunnableCodebase = Prisma.CodebaseGetPayload<{
  include: {
    agent: true;
    repository: { include: { preparations: true } };
  };
}>;

function online(agent: {
  lastSeenAt: Date | null;
  disconnectedAt: Date | null;
  heartbeatIntervalSeconds?: number | null;
}): boolean {
  return (
    agent.lastSeenAt !== null &&
    Date.now() - agent.lastSeenAt.getTime() <= agentOnlineWindowMs(agent) &&
    agent.disconnectedAt === null
  );
}

function capabilities(agent: { capabilitiesJson: string }): string[] {
  try {
    const value: unknown = JSON.parse(agent.capabilitiesJson);
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseBranches(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function ticketKey(branch: string | null, pattern: string): string | null {
  if (!branch || !pattern) return null;
  try {
    const match = compileRe2(pattern, {
      flags: "i",
      label: "Jira branch regex",
    }).exec(branch);
    const key = (match?.[1] ?? match?.[0])?.trim();
    return key ? key.toUpperCase() : null;
  } catch {
    return null;
  }
}

function jsonArray<T>(value: string): T[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function jsonObject<T>(value: string): T {
  return JSON.parse(value) as T;
}

function storedGitLabMergeRequestView(
  value: StoredGitLabMergeRequest,
): GitLabMergeRequestView {
  return {
    id: value.gitlabId,
    iid: value.iid,
    projectId: value.projectId,
    title: value.title,
    description: value.description,
    state: value.state,
    draft: value.draft,
    webUrl: value.webUrl,
    sourceBranch: value.sourceBranch,
    targetBranch: value.targetBranch,
    sha: value.sha,
    author: jsonObject(value.authorJson),
    reviewers: jsonArray(value.reviewersJson),
    labels: jsonArray(value.labelsJson),
    detailedMergeStatus: value.detailedMergeStatus,
    mergeWhenPipelineSucceeds: value.mergeWhenPipelineSucceeds,
    squashOnMerge: value.squashOnMerge,
    hasConflicts: value.hasConflicts,
    blockingDiscussionsResolved: value.blockingDiscussionsResolved,
    createdAt: value.gitlabCreatedAt.toISOString(),
    updatedAt: value.gitlabUpdatedAt.toISOString(),
    mergedAt: value.mergedAt?.toISOString() ?? null,
  };
}

function gitLabMergeRequestData(value: GitLabMergeRequestView) {
  return {
    sourceControlProvider: "GITLAB",
    gitlabId: value.id,
    iid: value.iid,
    projectId: value.projectId,
    title: value.title,
    description: value.description,
    webUrl: value.webUrl,
    state: value.state,
    draft: value.draft,
    sourceBranch: value.sourceBranch,
    targetBranch: value.targetBranch,
    sha: value.sha,
    authorJson: JSON.stringify(value.author),
    reviewersJson: JSON.stringify(value.reviewers),
    labelsJson: JSON.stringify(value.labels),
    detailedMergeStatus: value.detailedMergeStatus,
    mergeWhenPipelineSucceeds: value.mergeWhenPipelineSucceeds,
    squashOnMerge: value.squashOnMerge,
    hasConflicts: value.hasConflicts,
    blockingDiscussionsResolved: value.blockingDiscussionsResolved,
    gitlabCreatedAt: new Date(value.createdAt),
    gitlabUpdatedAt: new Date(value.updatedAt),
    mergedAt: value.mergedAt ? new Date(value.mergedAt) : null,
  };
}

function storedPullRequestView(
  value: StoredPullRequest,
  pipelineSnapshot?: GitHubPipelineStatusSnapshotView | null,
): GitHubPullRequestView {
  return {
    id: value.githubId,
    number: value.number,
    title: value.title,
    authorLogin: value.authorLogin,
    url: value.url,
    repositoryGithubId: value.repositoryGithubId,
    repositoryNameWithOwner: value.repositoryNameWithOwner,
    repositoryUrl: value.repositoryUrl,
    labels: jsonArray<string>(value.labelsJson),
    jiraKey: value.jiraKey,
    pipelineStatus: pipelineSnapshot?.pipelineStatus ?? "NONE",
    pipelines: pipelineSnapshot?.pipelines ?? [],
    pipelineRevision: pipelineSnapshot?.revision ?? 0,
    reviewDecision:
      value.reviewDecision as GitHubPullRequestView["reviewDecision"],
    requestedReviewerCount: value.requestedReviewerCount,
    unresolvedReviewThreadCount: value.unresolvedReviewThreadCount,
    state: value.state as GitHubPullRequestView["state"],
    isDraft: value.isDraft,
    mergeable: value.mergeable as GitHubPullRequestView["mergeable"],
    mergeStateStatus: value.mergeStateStatus,
    autoMergeEnabled: value.autoMergeEnabled,
    viewerCanEnableAutoMerge: value.viewerCanEnableAutoMerge,
    viewerCanDisableAutoMerge: value.viewerCanDisableAutoMerge,
    headRefOid: value.headRefOid,
    headRefName: value.headRefName,
    worktreeId: value.worktreeId,
    worktreeHighlightColor: null,
    createdAt: value.githubCreatedAt.toISOString(),
  };
}

function pullRequestData(value: GitHubPullRequestView) {
  return {
    githubId: value.id,
    number: value.number,
    title: value.title,
    authorLogin: value.authorLogin ?? null,
    url: value.url,
    repositoryGithubId: value.repositoryGithubId,
    repositoryNameWithOwner: value.repositoryNameWithOwner,
    repositoryUrl: value.repositoryUrl,
    labelsJson: JSON.stringify(value.labels),
    jiraKey: value.jiraKey,
    reviewDecision: value.reviewDecision,
    requestedReviewerCount: value.requestedReviewerCount ?? 0,
    unresolvedReviewThreadCount: value.unresolvedReviewThreadCount,
    state: value.state,
    isDraft: value.isDraft,
    mergeable: value.mergeable,
    mergeStateStatus: value.mergeStateStatus,
    autoMergeEnabled: value.autoMergeEnabled,
    viewerCanEnableAutoMerge: value.viewerCanEnableAutoMerge,
    viewerCanDisableAutoMerge: value.viewerCanDisableAutoMerge,
    headRefOid: value.headRefOid,
    headRefName: value.headRefName,
    githubCreatedAt: new Date(value.createdAt),
  };
}

function pullRequestLiveData(value: GitHubPullRequestLiveStatus) {
  return {
    authorLogin: value.authorLogin,
    reviewDecision: value.reviewDecision,
    requestedReviewerCount: value.requestedReviewerCount ?? 0,
    unresolvedReviewThreadCount: value.unresolvedReviewThreadCount,
    state: value.state,
    isDraft: value.isDraft,
    mergeable: value.mergeable,
    mergeStateStatus: value.mergeStateStatus,
    autoMergeEnabled: value.autoMergeEnabled,
    viewerCanEnableAutoMerge: value.viewerCanEnableAutoMerge,
    viewerCanDisableAutoMerge: value.viewerCanDisableAutoMerge,
    headRefOid: value.headRefOid,
  };
}

function workflowPullRequestData(value: GitHubPullRequestView) {
  return {
    ...value,
    headBranch: value.headRefName,
    headSha: value.headRefOid,
    merged: value.state === "MERGED",
  };
}

function windowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function worktreeDisplayPath(
  folder: string,
  baseRepoDirectory: string | null,
): string {
  if (!baseRepoDirectory) return folder;
  const usesWindowsPaths = windowsPath(baseRepoDirectory);
  if (usesWindowsPaths !== windowsPath(folder)) return folder;
  const path = usesWindowsPaths ? win32 : posix;
  const relativePath = path.relative(baseRepoDirectory, folder);
  if (
    path.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`)
  ) {
    return folder;
  }
  return relativePath || ".";
}

function resultObject(job: {
  status: string;
  resultJson: string | null;
  error: string | null;
}) {
  if (job.status !== "SUCCEEDED" || !job.resultJson) {
    throw new Error(job.error || "Worktree job failed");
  }
  const value: unknown = JSON.parse(job.resultJson);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Worktree job returned an invalid result");
  }
  return value as Record<string, unknown>;
}

export class WorktreesService {
  private syncService?: WorktreeSyncService;
  private branchBatchService?: WorktreeBranchBatchService;

  get syncBatches(): WorktreeSyncService {
    return (this.syncService ??= new WorktreeSyncService(
      this,
      this.agentControl,
    ));
  }

  get branchBatches(): WorktreeBranchBatchService {
    return (this.branchBatchService ??= new WorktreeBranchBatchService(
      this,
      this.agentControl,
    ));
  }

  private readonly preparationInspections = new Map<
    string,
    ReturnType<AgentControlService["createJob"]>
  >();
  private readonly gitStateInspections = new Map<
    string,
    Promise<ReturnType<typeof parseCodebaseGitState>>
  >();
  private readonly diffInspections = new Map<string, Promise<object>>();
  private readonly watchDemand = new Map<string, WorktreeWatchDemand>();
  readonly autoBuilds?: WorktreeAutoBuildService;

  constructor(
    private readonly agentControl: AgentControlService,
    private readonly jiraService: JiraService,
    private readonly gitHubService: GitHubService,
    private readonly skillsService?: SkillsService,
    private readonly workflowEvents?: WorkflowEventsService,
    private readonly pipelineStatus = new GitHubPipelineStatusService(),
    private readonly gitLabService?: GitLabService,
    private readonly notifications?: NotificationsService,
    builds?: BuildsService,
  ) {
    if (builds) {
      this.autoBuilds = new WorktreeAutoBuildService(
        builds,
        (worktreeId, codebaseId) => this.publish(worktreeId, codebaseId),
      );
    }
    this.agentControl.registerCompletionHandler(
      WORKTREE_OPERATION_JOB_KIND,
      (job) => this.projectOperation(job),
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_COMMIT_JOB_KIND,
      (job) => this.projectOperation(job),
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_AUTO_SYNC_JOB_KIND,
      (job) => this.projectOperation(job),
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_GIT_OPERATION_JOB_KIND,
      (job) => this.projectOperation(job),
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
      (job) => this.projectPostMergeSwitch(job),
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_BRANCH_JOB_KIND,
      (job) => this.projectBranchOperation(job),
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_MOVE_PUSH_JOB_KIND,
      async (job) => {
        await this.advanceMoveAfterPush(job);
        if (job.operationResourcesJson)
          await this.releaseFinishedMoveResources(this.moveIdFromJob(job));
      },
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_MOVE_CHECKOUT_JOB_KIND,
      async (job) => {
        await this.advanceMoveAfterCheckout(job);
        if (job.operationResourcesJson)
          await this.releaseFinishedMoveResources(this.moveIdFromJob(job));
      },
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_DELETE_JOB_KIND,
      async (job) => {
        await this.projectDeleteOperation(job);
        const payload = JSON.parse(job.payloadJson) as { moveId?: string };
        if (job.operationResourcesJson && payload.moveId)
          await this.releaseFinishedMoveResources(payload.moveId);
      },
    );
    this.agentControl.registerCompletionHandler(
      WORKTREE_PREPARATION_JOB_KIND,
      (job) => this.projectPreparationOperation(job),
    );
  }

  async preparationOverview() {
    const prisma = await getPrismaClient();
    const [repositories, worktrees, statuses, activeJobs] = await Promise.all([
      prisma.codebaseRepository.findMany({
        where: { codebases: { some: {} } },
        include: {
          preparations: { orderBy: [{ kind: "asc" }, { path: "asc" }] },
        },
        orderBy: [{ name: "asc" }, { canonicalOrigin: "asc" }],
      }),
      prisma.worktree.findMany({
        include: worktreeInclude,
        orderBy: [
          { codebase: { repository: { name: "asc" } } },
          { codebase: { agent: { name: "asc" } } },
          { primary: "desc" },
          { branch: "asc" },
          { folder: "asc" },
        ],
      }),
      prisma.worktreePreparationStatus.findMany(),
      prisma.agentJob.findMany({
        where: {
          kind: WORKTREE_PREPARATION_JOB_KIND,
          status: { in: ACTIVE_STATUSES },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    const statusMap = new Map(
      statuses.map((status) => [
        `${status.worktreeId}\0${status.preparationId}`,
        status,
      ]),
    );
    const activeMap = new Map<string, (typeof activeJobs)[number]>();
    for (const job of activeJobs) {
      if (job.worktreeId) activeMap.set(job.worktreeId, job);
      try {
        const payload: unknown = JSON.parse(job.payloadJson);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          continue;
        }
        const targets = (payload as Record<string, unknown>).worktrees;
        if (!Array.isArray(targets)) continue;
        for (const target of targets) {
          if (
            target &&
            typeof target === "object" &&
            !Array.isArray(target) &&
            typeof (target as Record<string, unknown>).worktreeId === "string"
          ) {
            activeMap.set(
              String((target as Record<string, unknown>).worktreeId),
              job,
            );
          }
        }
      } catch {
        // A malformed payload will fail on the agent; it should not break the overview.
      }
    }
    const worktreesByRepository = new Map<string, WorktreeRecord[]>();
    for (const worktree of worktrees) {
      const repositoryId = worktree.codebase.repositoryId;
      worktreesByRepository.set(repositoryId, [
        ...(worktreesByRepository.get(repositoryId) ?? []),
        worktree,
      ]);
    }
    return {
      repositories: repositories.map((repository) => ({
        repository,
        worktrees: (worktreesByRepository.get(repository.id) ?? []).map(
          (worktree) => {
            const supported =
              !worktree.missingAt &&
              worktree.availability === "AVAILABLE" &&
              online(worktree.codebase.agent) &&
              capabilities(worktree.codebase.agent).includes(
                WORKTREE_PREPARATION_JOB_KIND,
              );
            const fileStatuses = repository.preparations.map((preparation) => {
              const current = statusMap.get(
                `${worktree.id}\0${preparation.id}`,
              );
              const currentState =
                current?.definitionHash === preparation.definitionHash
                  ? (current.state as WorktreePreparationState)
                  : "PENDING";
              return {
                preparation,
                state: currentState,
                message: current?.message ?? null,
                checkedAt:
                  current?.definitionHash === preparation.definitionHash
                    ? current.checkedAt
                    : null,
              };
            });
            return {
              worktree: this.view(worktree),
              agent: worktree.codebase.agent,
              supported,
              unsupportedReason: supported
                ? null
                : worktree.missingAt || worktree.availability !== "AVAILABLE"
                  ? "Worktree is unavailable"
                  : !online(worktree.codebase.agent)
                    ? "Agent is offline"
                    : "Agent must be updated to use preparations",
              overallState: overallPreparationState(
                fileStatuses.map((status) => status.state),
              ),
              statuses: fileStatuses,
              activeJob: activeMap.get(worktree.id) ?? null,
            };
          },
        ),
      })),
    };
  }

  async runPreparations(
    worktreeIds: string[],
    action: WorktreePreparationAction,
    requestId: string,
  ) {
    if (!requestId.trim()) throw new Error("requestId is required");
    if (!WORKTREE_PREPARATION_ACTIONS.includes(action)) {
      throw new Error("Unknown preparation action");
    }
    const ids = [...new Set(worktreeIds)];
    if (ids.length !== worktreeIds.length || ids.length > 500) {
      throw new Error(
        "worktreeIds must be unique and contain at most 500 values",
      );
    }
    const prisma = await getPrismaClient();
    const worktrees = await prisma.worktree.findMany({
      where: { id: { in: ids } },
      include: {
        codebase: {
          include: {
            agent: true,
            repository: { include: { preparations: true } },
          },
        },
      },
    });
    const byId = new Map(worktrees.map((worktree) => [worktree.id, worktree]));
    const jobs = [];
    const skipped: Array<{ worktreeId: string; reason: string }> = [];
    const runnableByCodebase = new Map<string, (typeof worktrees)[number][]>();
    for (const id of ids) {
      const worktree = byId.get(id);
      let reason: string | null = null;
      if (
        !worktree ||
        worktree.missingAt ||
        worktree.availability !== "AVAILABLE"
      ) {
        reason = "Worktree is unavailable";
      } else if (!online(worktree.codebase.agent)) {
        reason = "Agent is offline";
      } else if (
        !capabilities(worktree.codebase.agent).includes(
          WORKTREE_PREPARATION_JOB_KIND,
        )
      ) {
        reason = "Agent must be updated to use preparations";
      }
      if (reason || !worktree) {
        skipped.push({
          worktreeId: id,
          reason: reason ?? "Worktree not found",
        });
        continue;
      }
      const lane = capabilities(worktree.codebase.agent).includes(
        OPERATION_RESOURCES_CAPABILITY,
      )
        ? worktree.id
        : worktree.codebaseId;
      runnableByCodebase.set(lane, [
        ...(runnableByCodebase.get(lane) ?? []),
        worktree,
      ]);
    }
    for (const [lane, targets] of runnableByCodebase) {
      const first = targets[0]!;
      const codebaseId = first.codebaseId;
      try {
        jobs.push(
          await this.createPreparationJob(
            {
              agentId: first.codebase.agentId,
              codebaseId,
              worktreeId: targets.length === 1 ? first.id : null,
              kind: WORKTREE_PREPARATION_JOB_KIND,
              payload: {
                codebaseId,
                expectedOrigin: first.codebase.repository.canonicalOrigin,
                action,
                preparations:
                  first.codebase.repository.preparations.map(
                    preparationPayload,
                  ),
                worktrees: targets.map((worktree) => ({
                  worktreeId: worktree.id,
                  folder: worktree.folder,
                  gitDirectory: worktree.gitDirectory,
                })),
              },
              idempotencyKey: `worktree:prepare:${action.toLowerCase()}:${requestId}:${lane}`,
              timeoutSeconds: 600,
            },
            action === "INSPECT",
          ),
        );
      } catch (error) {
        for (const target of targets) {
          skipped.push({
            worktreeId: target.id,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return { jobs, skipped };
  }

  private createPreparationJob(
    input: Parameters<AgentControlService["createJob"]>[0],
    reuse: boolean,
  ) {
    if (!reuse) return this.agentControl.createJob(input);
    const payloadJson = JSON.stringify(input.payload);
    const key = JSON.stringify([input.agentId, input.codebaseId, payloadJson]);
    const pending = this.preparationInspections.get(key);
    if (pending) return pending;
    const request = (async () => {
      const prisma = await getPrismaClient();
      const existing = await prisma.agentJob.findFirst({
        where: {
          agentId: input.agentId,
          codebaseId: input.codebaseId,
          kind: input.kind,
          status: { in: ["QUEUED", "RUNNING"] },
          payloadJson,
        },
      });
      return existing ?? this.agentControl.createJob(input);
    })().finally(() => this.preparationInspections.delete(key));
    this.preparationInspections.set(key, request);
    return request;
  }

  async settings() {
    const prisma = await getPrismaClient();
    return prisma.worktreeSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID, editorVariant: "CODE" },
      update: {},
    });
  }

  async saveSettings(
    value:
      | WorktreeEditorVariant
      | {
          editorVariant?: WorktreeEditorVariant | null;
          autoAssignHighlightColor?: boolean | null;
          highlightColorMode?: string | null;
        },
  ) {
    const input = typeof value === "string" ? { editorVariant: value } : value;
    const editorVariant = input.editorVariant ?? undefined;
    if (
      editorVariant &&
      !["CODE", "CODE_INSIDERS", "NONE"].includes(editorVariant)
    ) {
      throw new Error("Unknown editor setting");
    }
    const prisma = await getPrismaClient();
    if (
      input.highlightColorMode &&
      !["SPREAD", "RANDOM"].includes(input.highlightColorMode)
    )
      throw new Error("Unknown highlight color mode");
    const data = {
      editorVariant,
      autoAssignHighlightColor: input.autoAssignHighlightColor ?? undefined,
      highlightColorMode: input.highlightColorMode ?? undefined,
    };
    const settings = await prisma.worktreeSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID, ...data },
      update: data,
    });
    this.publish(null, null);
    return settings;
  }

  async requestRefresh() {
    const prisma = await getPrismaClient();
    const codebases = await prisma.codebase.findMany({
      select: { agentId: true },
    });
    return this.agentControl.requestCodebaseReconcile(
      codebases.map((codebase) => codebase.agentId),
    );
  }

  private async cleanupExpired() {
    const prisma = await getPrismaClient();
    await prisma.worktree.deleteMany({
      where: {
        missingAt: { lt: new Date(Date.now() - MISSING_RETENTION_MS) },
      },
    });
  }

  private view(worktree: WorktreeRecord, defaultRegex = "") {
    const pattern =
      worktree.codebase.repository.jiraBranchRegex ?? defaultRegex;
    const associationMatches =
      (!worktree.pullRequestLookupOrigin &&
        !worktree.pullRequestLookupBranch) ||
      (worktree.pullRequestLookupOrigin?.toLowerCase() ===
        worktree.codebase.repository.canonicalOrigin.toLowerCase() &&
        worktree.pullRequestLookupBranch === worktree.branch);
    const pullRequest =
      associationMatches && worktree.pullRequest
        ? storedPullRequestView(worktree.pullRequest)
        : null;
    const gitLabMergeRequest =
      associationMatches && worktree.gitLabMergeRequest
        ? storedGitLabMergeRequestView(worktree.gitLabMergeRequest)
        : null;
    const isDefaultBranch = isDefaultWorktreeBranch(worktree);
    const defaultBranchUpdateEnabled =
      isDefaultBranch &&
      worktree.codebase.repository.keepBaseBranchUpToDate &&
      capabilities(worktree.codebase.agent).includes(
        CODEBASE_DEFAULT_BRANCHES_CAPABILITY,
      );
    const defaultBranchUpdatePaused = Boolean(
      defaultBranchUpdateEnabled &&
      (worktree.hasStagedChanges ||
        worktree.hasUnstagedChanges ||
        worktree.hasConflicts ||
        worktree.rebaseInProgress ||
        worktree.pushStatus === "DIVERGED" ||
        worktree.availability !== "AVAILABLE" ||
        worktree.codebase.availability !== "AVAILABLE" ||
        worktree.missingAt ||
        !online(worktree.codebase.agent) ||
        !parseBranches(worktree.codebase.remoteBranchesJson).includes(
          worktree.branch!,
        )),
    );
    return {
      ...worktree,
      isDefaultBranch,
      defaultBranchUpdateEnabled,
      defaultBranchUpdatePaused,
      relativePath: worktreeDisplayPath(
        worktree.folder,
        worktree.codebase.agent.baseRepoDirectory,
      ),
      tags: worktree.tags.map((assignment) => assignment.tag),
      activeJob:
        worktree.codebase.jobs.find(
          (job) => job.worktreeId === worktree.id && isWorktreeGitJob(job),
        ) ?? null,
      activeJobs: worktree.codebase.jobs.filter(
        (job) =>
          job.worktreeId === worktree.id ||
          jobConflictsWithWorktree(job, worktree),
      ),
      blockingJob:
        [
          ...worktree.codebase.jobs,
          ...(worktree.codebase.agent.jobs ?? []),
        ].find((job) => jobConflictsWithWorktree(job, worktree)) ?? null,
      baseBranch:
        worktree.baseBranchOverride ?? worktree.codebase.defaultBranch ?? null,
      ticketKey: ticketKey(worktree.branch, String(pattern)),
      ticketTitle: null as string | null,
      ticketStatus: null as string | null,
      pullRequest,
      gitHubHeadPipelineStatus: null as GitHubPipelineStatusSnapshotView | null,
      gitHubPipelineRepositoryId:
        pullRequest && pullRequest.headRefOid === worktree.headSha
          ? pullRequest.repositoryGithubId
          : null,
      gitLabMergeRequest,
      sourceControlRequest: gitLabMergeRequest ?? pullRequest,
      gitLabProjectId: null as string | null,
      gitLabPipelines: [] as GitLabPipelineView[],
      latestBuild: worktree.builds?.[0]
        ? {
            ...worktree.builds[0],
            outOfDate: buildOutOfDate({
              ...worktree.builds[0],
              worktree,
            }),
          }
        : null,
    };
  }

  private async storeBranchRequest(
    worktreeId: string,
    canonicalOrigin: string,
    branch: string,
    request: GitHubPullRequestView | GitLabMergeRequestView | null,
    expectedLookupAt?: Date | null,
  ): Promise<void> {
    const prisma = await getPrismaClient();
    await prisma.$transaction(async (transaction) => {
      await transaction.worktree.update({
        where: {
          id: worktreeId,
          // A new checkout or lookup may have won during a background scan.
          ...(expectedLookupAt !== undefined && {
            branch,
            missingAt: null,
            availability: "AVAILABLE",
            codebase: {
              availability: "AVAILABLE",
              repository: { canonicalOrigin },
            },
            pullRequestLookupAt: expectedLookupAt,
          }),
        },
        data: {
          pullRequestLookupOrigin: canonicalOrigin,
          pullRequestLookupBranch: branch,
          pullRequestLookupAt: new Date(),
        },
      });
      if (request && "headRefName" in request) {
        const data = pullRequestData(request);
        await transaction.worktreePullRequest.upsert({
          where: { worktreeId },
          create: { worktreeId, ...data },
          update: data,
        });
      } else {
        await transaction.worktreePullRequest.deleteMany({
          where: { worktreeId },
        });
      }
      if (request && "sourceBranch" in request) {
        const data = gitLabMergeRequestData(request);
        await transaction.worktreeGitLabMergeRequest?.upsert({
          where: { worktreeId },
          create: { worktreeId, ...data },
          update: data,
        });
      } else {
        await transaction.worktreeGitLabMergeRequest?.deleteMany({
          where: { worktreeId },
        });
      }
    });
  }

  async resolveActionCenterLinks(cards: ActionCenterRequestView[]) {
    const sourceKey = (origin: string, branch: string) =>
      `${origin.toLowerCase()}\0${branch}`;
    const linked = cards.filter(
      (card): card is ActionCenterRequestView & { sourceOrigin: string } =>
        Boolean(card.sourceOrigin && card.branch),
    );
    const sources = Map.groupBy(linked, (card) =>
      sourceKey(card.sourceOrigin, card.branch),
    );
    if (!sources.size) return;
    const prisma = await getPrismaClient();
    const rows = await prisma.worktree.findMany({
      where: {
        missingAt: null,
        availability: "AVAILABLE",
        codebase: { availability: "AVAILABLE" },
        branch: { in: [...new Set(linked.map((card) => card.branch))] },
      },
      select: {
        id: true,
        branch: true,
        pullRequestLookupAt: true,
        codebase: {
          select: { repository: { select: { canonicalOrigin: true } } },
        },
        pullRequest: { select: { url: true, state: true, headRefName: true } },
        gitLabMergeRequest: {
          select: { webUrl: true, state: true, sourceBranch: true },
        },
      },
    });
    const missing = rows.flatMap((row) => {
      const origin = row.codebase.repository.canonicalOrigin;
      if (!row.branch) return [];
      const matches = sources.get(sourceKey(origin, row.branch));
      if (!matches) return [];
      const pr = row.pullRequest;
      const mr = row.gitLabMergeRequest;
      if (
        matches.some((card) =>
          card.provider === "GITHUB"
            ? pr?.state === "OPEN" &&
              pr.headRefName === row.branch &&
              pr.url === card.url
            : mr?.state === "OPENED" &&
              mr.sourceBranch === row.branch &&
              mr.webUrl === card.url,
        )
      )
        return [];
      return [{ ...row, origin, branch: row.branch, matches }];
    });
    // Batch GitHub refs by origin. For GitLab the queue identifies the exact
    // target project and IID, even when the source fork isn't managed locally.
    const groups = Map.groupBy(missing, ({ matches, origin }) =>
      matches[0].provider === "GITHUB" ? origin : matches[0].url,
    );
    await mapIntegrationRequests([...groups.values()], async (group) => {
      const {
        origin,
        matches: [card],
      } = group[0];
      const requests = new Map<
        string,
        GitHubPullRequestView | GitLabMergeRequestView
      >();
      if (card.provider === "GITHUB") {
        const prs = await this.actionCenterBranchRequests(
          "GITHUB",
          origin,
          [...new Set(group.map((row) => row.branch))],
          true,
        ).catch(() => null);
        if (!prs) return;
        for (const [branch, pr] of prs)
          if (
            pr &&
            "headRefName" in pr &&
            pr.state === "OPEN" &&
            pr.headRefName === branch &&
            pr.sourceOrigin?.toLowerCase() === origin.toLowerCase()
          )
            requests.set(branch, pr);
      } else {
        const mr = await this.gitLabService
          ?.mergeRequestState(card.repositoryId, card.number, true)
          .catch(() => null);
        if (
          !mr ||
          mr.state !== "OPENED" ||
          !mr.sourceProjectId ||
          mr.sourceProjectId !== card.sourceProjectId ||
          mr.sourceBranch !== card.branch
        )
          return;
        requests.set(mr.sourceBranch, mr);
      }
      for (const row of group) {
        const request = requests.get(row.branch);
        if (!request) continue;
        const url = "headRefName" in request ? request.url : request.webUrl;
        if (!row.matches.some((match) => match.url === url)) continue;
        try {
          await this.storeBranchRequest(
            row.id,
            row.origin,
            row.branch,
            request,
            row.pullRequestLookupAt,
          );
        } catch (error) {
          // A checkout or another discovery can win while the provider responds.
          if ((error as { code?: string }).code !== "P2025") throw error;
        }
      }
    });
  }

  private async actionCenterBranchRequests(
    provider: "GITHUB" | "GITLAB",
    canonicalOrigin: string,
    branches: string[],
    force: boolean,
  ) {
    if (provider === "GITHUB")
      return this.gitHubService.pullRequestsForBranches(
        canonicalOrigin,
        branches,
        {
          requestSource: "ACTION_CENTER_REQUESTS",
          force,
          allowStaleOnError: false,
        },
      );

    const results = new Map<string, GitLabMergeRequestView | null>();
    const gitlab = this.gitLabService;
    const project = await gitlab?.projectForCanonicalOrigin(canonicalOrigin);
    if (!project || !gitlab) return results;
    await mapIntegrationRequests(branches, async (branch) => {
      const result = await gitlab
        .mergeRequestForBranch(project.id, branch, force, {
          allowStaleOnError: false,
        })
        .catch(() => undefined);
      if (result !== undefined) results.set(branch, result);
    });
    return results;
  }

  /** The Action Center request feed is scoped by viewer and age. Only a
   * successful branch lookup can establish the absence of an open request. */
  async verifyWorktreesWithoutRequest(
    provider: "GITHUB" | "GITLAB",
    force: boolean,
    isCurrent: () => boolean = () => true,
  ) {
    const prisma = await getPrismaClient();
    const rows = await prisma.worktree.findMany({
      where: {
        missingAt: null,
        availability: "AVAILABLE",
        codebase: { availability: "AVAILABLE" },
        branch: { not: null },
        baseAhead: { gt: 0 },
      },
      select: {
        id: true,
        branch: true,
        pullRequestLookupAt: true,
        pullRequestLookupOrigin: true,
        pullRequestLookupBranch: true,
        pullRequest: { select: { githubId: true, state: true } },
        gitLabMergeRequest: { select: { gitlabId: true, state: true } },
        codebase: {
          select: {
            defaultBranch: true,
            repository: {
              select: {
                canonicalOrigin: true,
                defaultBranchPatternsJson: true,
              },
            },
          },
        },
      },
    });
    const targets = rows.flatMap((row) => {
      const { canonicalOrigin } = row.codebase.repository;
      if (!row.branch || isDefaultWorktreeBranch(row)) return [];
      if (
        provider === "GITHUB" &&
        !/^github\.com\/[^/]+\/[^/]+$/i.test(canonicalOrigin)
      )
        return [];
      if (provider === "GITLAB" && /^github\.com\//i.test(canonicalOrigin))
        return [];
      const linkedId =
        provider === "GITHUB"
          ? row.pullRequest?.githubId
          : row.gitLabMergeRequest?.gitlabId;
      const linkedState =
        provider === "GITHUB"
          ? row.pullRequest?.state
          : row.gitLabMergeRequest?.state;
      const lookupMatches =
        row.pullRequestLookupAt !== null &&
        row.pullRequestLookupBranch === row.branch &&
        row.pullRequestLookupOrigin?.toLowerCase() ===
          canonicalOrigin.toLowerCase();
      return [
        {
          ...row,
          branch: row.branch,
          canonicalOrigin,
          linkedId,
          linkedState,
          lookupMatches,
        },
      ];
    });
    const groups = Map.groupBy(targets, (target) => target.canonicalOrigin);
    const verified: Array<{
      id: string;
      branch: string;
      canonicalOrigin: string;
    }> = [];
    await mapIntegrationRequests(
      [...groups],
      async ([canonicalOrigin, group]) => {
        if (!isCurrent()) return;
        const branches = [...new Set(group.map(({ branch }) => branch))].sort();
        const lookup = (names: string[], refresh: boolean) =>
          this.actionCenterBranchRequests(
            provider,
            canonicalOrigin,
            names,
            refresh,
          ).catch(() => null);
        const requests = await lookup(branches, force);
        if (!requests || !isCurrent()) return;
        // A single-branch refresh can attach or clear a request after GitHub
        // cached this batch. Confirm both kinds of disagreement before writing.
        const conflicts = new Set(
          group
            .filter(({ branch, linkedId, linkedState, lookupMatches }) => {
              if (force || (!linkedId && !lookupMatches)) return false;
              const request = requests.get(branch);
              return (
                request !== undefined &&
                (request?.id !== linkedId || request?.state !== linkedState)
              );
            })
            .map(({ branch }) => branch),
        );
        const refreshed = conflicts.size
          ? await lookup([...conflicts], true)
          : null;
        for (const row of group) {
          if (!isCurrent()) return;
          const { id, branch, linkedId, linkedState } = row;
          const request = (conflicts.has(branch) ? refreshed : requests)?.get(
            branch,
          );
          if (request === undefined) continue;
          if (
            !row.lookupMatches ||
            linkedId !== request?.id ||
            linkedState !== request?.state
          ) {
            try {
              await this.storeBranchRequest(
                id,
                canonicalOrigin,
                branch,
                request,
                row.pullRequestLookupAt,
              );
            } catch (error) {
              if ((error as { code?: string })?.code === "P2025") continue;
              throw error;
            }
          }
          if (request === null) verified.push({ id, branch, canonicalOrigin });
        }
      },
      // GitHub batches per origin. GitLab runs a bounded set of branches per project.
      provider === "GITLAB" ? 1 : undefined,
    );
    return isCurrent() ? verified : [];
  }

  private async clearPullRequest(
    worktreeId: string,
    clearLookup = true,
  ): Promise<void> {
    const prisma = await getPrismaClient();
    const gitLabDelete = prisma.worktreeGitLabMergeRequest?.deleteMany({
      where: { worktreeId },
    });
    await prisma.$transaction([
      prisma.worktreePullRequest.deleteMany({ where: { worktreeId } }),
      ...(gitLabDelete ? [gitLabDelete] : []),
      ...(clearLookup
        ? [
            prisma.worktree.update({
              where: { id: worktreeId },
              data: {
                pullRequestLookupOrigin: null,
                pullRequestLookupBranch: null,
                pullRequestLookupAt: null,
              },
            }),
          ]
        : []),
    ]);
  }

  private async synchronizePullRequests(
    worktrees: PullRequestTarget[],
    warn?: EnrichmentReporter,
  ): Promise<void> {
    const prisma = await getPrismaClient();
    const retryAfterMs =
      (await this.gitHubService.effectiveCacheTtlSeconds(
        "GitHubWorktreePullRequests",
      )) * 1_000;
    const forceDiscovery = new Set<string>();
    const terminalFallbacks = new Map<string, GitHubPullRequestView>();

    for (const worktree of worktrees) {
      const origin = worktree.codebase.repository.canonicalOrigin;
      const lookupMatches =
        Boolean(worktree.branch) &&
        worktree.pullRequestLookupOrigin?.toLowerCase() ===
          origin.toLowerCase() &&
        worktree.pullRequestLookupBranch === worktree.branch;
      if (
        !lookupMatches &&
        (worktree.pullRequest ||
          worktree.pullRequestLookupOrigin ||
          worktree.pullRequestLookupBranch ||
          worktree.pullRequestLookupAt)
      ) {
        await this.clearPullRequest(worktree.id);
        worktree.pullRequest = null;
        worktree.gitLabMergeRequest = null;
        worktree.pullRequestLookupOrigin = null;
        worktree.pullRequestLookupBranch = null;
        worktree.pullRequestLookupAt = null;
      }
    }

    const linked = worktrees.filter((worktree) => worktree.pullRequest);
    if (linked.length) {
      try {
        const statuses = await this.gitHubService.pullRequestLiveStatuses(
          linked.flatMap((worktree) =>
            worktree.pullRequest ? [worktree.pullRequest.id] : [],
          ),
          { requestSource: "WORKTREES" },
        );
        for (const worktree of linked) {
          const current = worktree.pullRequest;
          if (!current) continue;
          const status = statuses.get(current.id) ?? null;
          if (!status || status.state !== "OPEN") {
            terminalFallbacks.set(worktree.id, current);
            worktree.pullRequest = null;
            forceDiscovery.add(worktree.id);
            continue;
          }
          const next = { ...current, ...status };
          const data = pullRequestLiveData(next);
          const currentData = pullRequestLiveData(current);
          if (JSON.stringify(data) !== JSON.stringify(currentData)) {
            await prisma.worktreePullRequest.updateMany({
              where: { worktreeId: worktree.id, githubId: current.id },
              data,
            });
            worktree.pullRequest = next;
          }
        }
      } catch {
        for (const worktree of linked)
          warn?.(
            worktree,
            "Could not refresh GitHub pull request status. Try again.",
          );
        // Stored PR state remains usable when the optional live refresh fails.
      }
    }

    const now = Date.now();
    const candidates = worktrees.filter((worktree) => {
      if (worktree.pullRequest || !worktree.branch) return false;
      const origin = worktree.codebase.repository.canonicalOrigin;
      if (!/^github\.com\/[^/]+\/[^/]+$/i.test(origin)) return false;
      if (forceDiscovery.has(worktree.id)) return true;
      const lookupMatches =
        worktree.pullRequestLookupOrigin?.toLowerCase() ===
          origin.toLowerCase() &&
        worktree.pullRequestLookupBranch === worktree.branch;
      return (
        !lookupMatches ||
        !worktree.pullRequestLookupAt ||
        now - worktree.pullRequestLookupAt.getTime() >= retryAfterMs
      );
    });
    const groups = new Map<string, PullRequestTarget[]>();
    for (const worktree of candidates) {
      const origin = worktree.codebase.repository.canonicalOrigin;
      const key = `${forceDiscovery.has(worktree.id) ? "force" : "cached"}\0${origin}`;
      groups.set(key, [...(groups.get(key) ?? []), worktree]);
    }
    await Promise.all(
      [...groups.entries()].map(async ([key, targets]) => {
        const force = key.startsWith("force\0");
        const origin = targets[0]!.codebase.repository.canonicalOrigin;
        try {
          const found = await this.gitHubService.pullRequestsForBranches(
            origin,
            targets.flatMap((target) => (target.branch ? [target.branch] : [])),
            {
              force,
              allowStaleOnError: !force,
              requestSource: "WORKTREES",
            },
          );
          await Promise.all(
            targets.map(async (target) => {
              const branch = target.branch!;
              const pullRequest = found.get(branch) ?? null;
              await this.storeBranchRequest(
                target.id,
                origin,
                branch,
                pullRequest,
              );
              target.pullRequest = pullRequest;
              target.pullRequestLookupOrigin = origin;
              target.pullRequestLookupBranch = branch;
              target.pullRequestLookupAt = new Date();
            }),
          );
        } catch {
          for (const target of targets) {
            const fallback = terminalFallbacks.get(target.id);
            if (fallback) target.pullRequest = fallback;
          }
          // Discovery is optional in an overview; a manual refresh surfaces errors.
          for (const target of targets)
            warn?.(
              target,
              "Could not discover GitHub pull requests. Try again.",
            );
        }
      }),
    );
  }

  private async synchronizeGitLabMergeRequests(
    worktrees: PullRequestTarget[],
    warn?: EnrichmentReporter,
    projectMap?: Map<string, { id: string } | null>,
  ): Promise<void> {
    if (!this.gitLabService) return;
    const now = Date.now();
    const retryAfterMs = 5 * 60 * 1_000;
    const projects = projectMap ?? (await this.gitLabProjects(worktrees, warn));
    await mapIntegrationRequests(worktrees, async (worktree) => {
      if (!worktree.branch) return;
      const origin = worktree.codebase.repository.canonicalOrigin;
      const project = projects.get(origin);
      if (!project) return;
      const lookupMatches =
        worktree.pullRequestLookupOrigin?.toLowerCase() ===
          origin.toLowerCase() &&
        worktree.pullRequestLookupBranch === worktree.branch;
      const pipelineReadinessPending =
        worktree.gitLabMergeRequest?.detailedMergeStatus === "ci_still_running";
      if (
        lookupMatches &&
        worktree.pullRequestLookupAt &&
        now - worktree.pullRequestLookupAt.getTime() < retryAfterMs &&
        !pipelineReadinessPending
      ) {
        return;
      }
      try {
        const mergeRequest = await this.gitLabService!.mergeRequestForBranch(
          project.id,
          worktree.branch,
          pipelineReadinessPending,
        );
        await this.storeBranchRequest(
          worktree.id,
          origin,
          worktree.branch,
          mergeRequest,
        );
        worktree.gitLabMergeRequest = mergeRequest;
        worktree.pullRequest = null;
        worktree.pullRequestLookupOrigin = origin;
        worktree.pullRequestLookupBranch = worktree.branch;
        worktree.pullRequestLookupAt = new Date();
      } catch {
        // Provider discovery is optional in overview responses.
        warn?.(worktree, "Could not refresh GitLab merge requests. Try again.");
      }
    });
  }

  private async hydratePullRequestPipelines(
    worktrees: PullRequestTarget[],
  ): Promise<void> {
    const snapshots = await this.pipelineStatus.snapshots(
      worktrees.flatMap((worktree) =>
        worktree.pullRequest
          ? [
              {
                repositoryGithubId: worktree.pullRequest.repositoryGithubId,
                headSha: worktree.pullRequest.headRefOid,
              },
            ]
          : [],
      ),
    );
    const byKey = new Map(
      snapshots.map((snapshot) => [
        `${snapshot.repositoryGithubId}\u0000${snapshot.headSha}`,
        snapshot,
      ]),
    );
    for (const worktree of worktrees) {
      if (!worktree.pullRequest) continue;
      const snapshot = byKey.get(
        `${worktree.pullRequest.repositoryGithubId}\u0000${worktree.pullRequest.headRefOid}`,
      );
      worktree.pullRequest = {
        ...worktree.pullRequest,
        pipelineStatus:
          snapshot?.pipelineStatus ?? worktree.pullRequest.pipelineStatus,
        pipelines: snapshot?.pipelines ?? worktree.pullRequest.pipelines,
        pipelineRevision:
          snapshot?.revision ?? worktree.pullRequest.pipelineRevision ?? 0,
      };
    }
  }

  private async hydrateGitHubHeadPipelines(
    worktrees: Array<ReturnType<WorktreesService["view"]>>,
  ): Promise<void> {
    const targets = worktrees.flatMap((worktree) => {
      const { headSha, pullRequest } = worktree;
      const origin = worktree.codebase.repository.canonicalOrigin;
      const name = /^github\.com\/([^/]+\/[^/]+)$/i.exec(origin)?.[1];
      if (!headSha || !name || pullRequest?.headRefOid === headSha) return [];
      const repositoryName = name.toLowerCase();
      const pullRequestRepositoryId =
        pullRequest?.repositoryNameWithOwner.toLowerCase() === repositoryName
          ? pullRequest.repositoryGithubId
          : null;
      return [{ worktree, repositoryName, headSha, pullRequestRepositoryId }];
    });
    if (!targets.length) return;

    const trackedRepositories = new Map<string, string>();
    if (
      targets.some(({ pullRequestRepositoryId }) => !pullRequestRepositoryId)
    ) {
      const prisma = await getPrismaClient();
      const repositories = await prisma.gitHubRepository.findMany({
        select: { githubId: true, nameWithOwner: true },
      });
      for (const { githubId, nameWithOwner } of repositories)
        trackedRepositories.set(nameWithOwner.toLowerCase(), githubId);
    }

    const keys = new Map<
      string,
      { repositoryGithubId: string; headSha: string }
    >();
    const unknownHeads = new Map<string, Set<string>>();
    for (const {
      worktree,
      repositoryName,
      headSha,
      pullRequestRepositoryId,
    } of targets) {
      const repositoryGithubId =
        trackedRepositories.get(repositoryName) ?? pullRequestRepositoryId;
      if (repositoryGithubId) {
        worktree.gitHubPipelineRepositoryId = repositoryGithubId;
        keys.set(`${repositoryGithubId}\0${headSha}`, {
          repositoryGithubId,
          headSha,
        });
      } else {
        const repositoryHeads =
          unknownHeads.get(repositoryName) ?? new Set<string>();
        repositoryHeads.add(headSha);
        unknownHeads.set(repositoryName, repositoryHeads);
      }
    }
    const [knownSnapshots, untrackedSnapshots] = await Promise.all([
      this.pipelineStatus.snapshots([...keys.values()]),
      this.pipelineStatus.snapshotsForRepositoryHeads(unknownHeads),
    ]);
    const byKey = new Map(
      knownSnapshots.map((snapshot) => [
        `${snapshot.repositoryGithubId}\0${snapshot.headSha}`,
        snapshot,
      ]),
    );
    const byName = new Map(
      untrackedSnapshots.map((snapshot) => [
        `${snapshot.repositoryNameWithOwner.toLowerCase()}\0${snapshot.headSha}`,
        snapshot,
      ]),
    );
    for (const { worktree, repositoryName, headSha } of targets) {
      const repositoryGithubId = worktree.gitHubPipelineRepositoryId;
      const snapshot =
        (repositoryGithubId
          ? byKey.get(`${repositoryGithubId}\0${headSha}`)
          : byName.get(`${repositoryName}\0${headSha}`)) ?? null;
      worktree.gitHubHeadPipelineStatus = snapshot;
      worktree.gitHubPipelineRepositoryId =
        snapshot?.repositoryGithubId ?? repositoryGithubId;
    }
  }

  private async hydrateGitLabPipelines(
    worktrees: PullRequestTarget[],
    warn?: EnrichmentReporter,
    force = true,
    projectMap?: Map<string, { id: string } | null>,
  ): Promise<void> {
    if (!this.gitLabService) return;
    const projects = projectMap ?? (await this.gitLabProjects(worktrees, warn));
    const groups = new Map<
      string,
      { projectId: string; headSha: string; targets: PullRequestTarget[] }
    >();
    for (const worktree of worktrees) {
      const project = projects.get(
        worktree.codebase.repository.canonicalOrigin,
      );
      worktree.gitLabProjectId = project?.id ?? null;
      if (!project || !worktree.headSha) continue;
      const key = `${project.id}\0${worktree.headSha}`;
      const group = groups.get(key) ?? {
        projectId: project.id,
        headSha: worktree.headSha,
        targets: [],
      };
      group.targets.push(worktree);
      groups.set(key, group);
    }
    await mapIntegrationRequests(
      [...groups.values()],
      async ({ projectId, headSha, targets }) => {
        try {
          const pipelines = await this.gitLabService!.pipelinesForCommit(
            projectId,
            headSha,
            {
              force,
              onWarning: (message) =>
                targets.forEach((target) => warn?.(target, message)),
            },
          );
          for (const worktree of targets)
            worktree.gitLabPipelines = pipelines.map((pipeline) => ({
              ...pipeline,
              worktreeId: worktree.id,
              worktreeHighlightColor: worktree.highlightColor,
            }));
        } catch {
          // GitLab pipeline metadata is optional in worktree responses.
          for (const target of targets)
            warn?.(
              target,
              "Could not refresh GitLab pipelines; saved status is still available. Try again.",
            );
        }
      },
    );
  }

  private async hydrateGitLabMergeRequestSummaries(
    worktrees: PullRequestTarget[],
    warn?: EnrichmentReporter,
  ): Promise<void> {
    if (!this.gitLabService) return;
    await mapIntegrationRequests(worktrees, async (worktree) => {
      if (!worktree.gitLabMergeRequest) return;
      try {
        worktree.gitLabMergeRequest =
          await this.gitLabService!.mergeRequestSummary(
            worktree.gitLabMergeRequest,
            warn
              ? (message, preserveFields) =>
                  warn(worktree, message, preserveFields)
              : undefined,
          );
      } catch {
        // Approval and discussion summaries are optional in worktree responses.
        warn?.(
          worktree,
          "Could not refresh GitLab approval and discussion details. Try again.",
          ["APPROVAL_STATE", "UNRESOLVED_DISCUSSIONS_COUNT"],
        );
      }
    });
  }

  private async gitLabProjects(
    worktrees: PullRequestTarget[],
    warn?: EnrichmentReporter,
  ) {
    const origins = [
      ...new Set(
        worktrees.map((item) => item.codebase.repository.canonicalOrigin),
      ),
    ];
    return new Map(
      await mapIntegrationRequests(origins, async (origin) => {
        try {
          return [
            origin,
            await this.gitLabService!.projectForCanonicalOrigin(origin),
          ] as const;
        } catch {
          for (const target of worktrees)
            if (target.codebase.repository.canonicalOrigin === origin)
              warn?.(
                target,
                "Could not read GitLab project settings. Check the GitLab connection and try again.",
              );
          return [origin, null] as const;
        }
      }),
    );
  }

  private async hydrateJira(
    views: Array<ReturnType<WorktreesService["view"]>>,
    savedOnly: boolean,
    warn?: EnrichmentReporter,
  ) {
    const keys = [
      ...new Set(
        views.flatMap((item) => (item.ticketKey ? [item.ticketKey] : [])),
      ),
    ];
    const tickets = savedOnly
      ? await this.jiraService.storedSummaries(keys)
      : new Map(
          await mapIntegrationRequests(keys, async (key) => {
            try {
              return [key, await this.jiraService.summary(key, true)] as const;
            } catch {
              for (const view of views)
                if (view.ticketKey === key)
                  warn?.(
                    view,
                    "Could not refresh this Jira summary. Try again.",
                  );
              return [key, null] as const;
            }
          }),
        );
    for (const view of views) {
      const ticket = view.ticketKey ? tickets.get(view.ticketKey) : null;
      view.ticketTitle = ticket?.summary ?? null;
      view.ticketStatus = ticket?.status ?? null;
    }
  }

  private async hydrateStoredMetadata(
    views: Array<ReturnType<WorktreesService["view"]>>,
  ) {
    await Promise.all([
      this.hydratePullRequestPipelines(views),
      this.hydrateJira(views, true),
      (async () => {
        if (!this.gitLabService) return;
        const projects = await this.gitLabProjects(views);
        const keys = new Map<string, { projectId: string; headSha: string }>();
        for (const view of views) {
          const project = projects.get(
            view.codebase.repository.canonicalOrigin,
          );
          if (project && view.headSha)
            keys.set(`${project.id}\0${view.headSha}`, {
              projectId: project.id,
              headSha: view.headSha,
            });
        }
        const stored = await this.gitLabService.storedPipelines([
          ...keys.values(),
        ]);
        for (const view of views) {
          const project = projects.get(
            view.codebase.repository.canonicalOrigin,
          );
          view.gitLabProjectId = project?.id ?? null;
          view.gitLabPipelines = (
            stored.get(`${project?.id}\0${view.headSha}`) ?? []
          ).map((pipeline) => ({
            ...pipeline,
            worktreeId: view.id,
            worktreeHighlightColor: view.highlightColor,
          }));
        }
      })(),
    ]);
  }

  async enrichment({
    appId,
    worktreeId,
    kind,
    force = false,
  }: {
    appId?: string | null;
    worktreeId?: string | null;
    kind: WorktreeEnrichmentKind;
    force?: boolean;
  }) {
    const started = performance.now();
    const prisma = await getPrismaClient();
    const [rows, settings] = await Promise.all([
      prisma.worktree.findMany({
        where: {
          missingAt: null,
          codebase: { repository: repositoryScope(appId, worktreeId) },
        },
        include: worktreeInclude,
      }),
      prisma.codebaseSettings.findUnique({ where: { id: "default" } }),
    ]);
    const views = rows.map((row) =>
      this.view(row, settings?.defaultJiraBranchRegex ?? ""),
    );
    let targets =
      kind === "GITHUB"
        ? views.filter((view) =>
            /^github\.com\//i.test(view.codebase.repository.canonicalOrigin),
          )
        : views;
    const warnings: EnrichmentWarning[] = [];
    const failedIds = new Set<string>();
    const warn: EnrichmentReporter = (
      worktree,
      message,
      preserveFields = [],
    ) => {
      warnings.push({ worktreeId: worktree.id, message, preserveFields });
    };
    const fail: EnrichmentReporter = (worktree, message) => {
      failedIds.add(worktree.id);
      warn(worktree, message);
    };
    try {
      const projects =
        kind.startsWith("GITLAB") && this.gitLabService
          ? await this.gitLabProjects(targets, fail)
          : new Map<string, { id: string } | null>();
      if (kind.startsWith("GITLAB"))
        targets = targets.filter((view) =>
          projects.get(view.codebase.repository.canonicalOrigin),
        );
      switch (kind) {
        case "GITHUB":
          await this.synchronizePullRequests(targets, fail);
          await this.hydratePullRequestPipelines(targets);
          break;
        case "GITLAB_MERGE_REQUESTS":
          await this.synchronizeGitLabMergeRequests(targets, fail, projects);
          // Optional summary failures must not discard a successful discovery.
          await this.hydrateGitLabMergeRequestSummaries(targets, warn);
          break;
        case "GITLAB_PIPELINES":
          await this.hydrateGitLabPipelines(targets, fail, force, projects);
          break;
        case "JIRA":
          await this.hydrateJira(targets, false, fail);
          break;
        default:
          throw new Error("Unknown worktree enrichment kind");
      }
    } catch {
      for (const target of targets)
        fail(target, "Could not refresh optional metadata. Try again.");
    }
    return {
      updates: targets
        .filter((view) => !failedIds.has(view.id))
        .map((view) => ({
          worktree: {
            ...view,
            sourceControlRequest: view.gitLabMergeRequest ?? view.pullRequest,
          },
          canonicalOrigin: view.codebase.repository.canonicalOrigin,
        })),
      durationMs: performance.now() - started,
      warnings,
    };
  }

  private async hydratedView(worktree: WorktreeRecord, defaultRegex = "") {
    const view = this.view(worktree, defaultRegex);
    await Promise.all([
      this.hydratePullRequestPipelines([view]),
      this.hydrateGitLabPipelines([view]),
      this.hydrateGitLabMergeRequestSummaries([view]),
    ]);
    view.sourceControlRequest = view.gitLabMergeRequest ?? view.pullRequest;
    return view;
  }

  async refreshPullRequest(id: string) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id },
      include: worktreeInclude,
    });
    if (!worktree || worktree.missingAt) throw new Error("Worktree not found");
    const origin = worktree.codebase.repository.canonicalOrigin;
    if (!worktree.branch)
      throw new Error("A named worktree branch is required");
    const gitLabProject =
      await this.gitLabService?.projectForCanonicalOrigin(origin);
    if (gitLabProject) {
      const mergeRequest = await this.gitLabService!.mergeRequestForBranch(
        gitLabProject.id,
        worktree.branch,
        true,
      );
      await this.storeBranchRequest(id, origin, worktree.branch, mergeRequest);
      const updated = await prisma.worktree.findUniqueOrThrow({
        where: { id },
        include: worktreeInclude,
      });
      this.publish(id, worktree.codebaseId);
      return this.hydratedView(updated);
    }
    if (!/^github\.com\/[^/]+\/[^/]+$/i.test(origin)) {
      throw new Error(
        "The worktree repository does not match configured GitHub or GitLab projects",
      );
    }
    const found = await this.gitHubService.pullRequestsForBranches(
      origin,
      [worktree.branch],
      {
        force: true,
        allowStaleOnError: false,
        requestSource: "WORKTREES",
      },
    );
    await this.storeBranchRequest(
      id,
      origin,
      worktree.branch,
      found.get(worktree.branch) ?? null,
    );
    const updated = await prisma.worktree.findUniqueOrThrow({
      where: { id },
      include: worktreeInclude,
    });
    this.publish(id, worktree.codebaseId);
    return this.hydratedView(updated);
  }

  async attachPullRequestForBranch(
    canonicalOrigin: string,
    branch: string,
    pullRequest: GitHubPullRequestView,
  ): Promise<number> {
    const prisma = await getPrismaClient();
    const candidates = await prisma.worktree.findMany({
      where: { branch, missingAt: null },
      select: {
        id: true,
        codebaseId: true,
        codebase: {
          select: { repository: { select: { canonicalOrigin: true } } },
        },
      },
    });
    const matches = candidates.filter(
      (worktree) =>
        worktree.codebase.repository.canonicalOrigin.toLowerCase() ===
        canonicalOrigin.toLowerCase(),
    );
    await Promise.all(
      matches.map(async (worktree) => {
        await this.storeBranchRequest(
          worktree.id,
          canonicalOrigin,
          branch,
          pullRequest,
        );
        this.publish(worktree.id, worktree.codebaseId);
      }),
    );
    return matches.length;
  }

  async overview(
    appId?: string | null,
    worktreeId?: string | null,
    savedOnly = false,
  ) {
    const started = performance.now();
    await this.cleanupExpired();
    const prisma = await getPrismaClient();
    const scope = repositoryScope(appId, worktreeId);
    const [
      worktrees,
      tags,
      settings,
      codebaseSettings,
      hiddenCount,
      activeMoves,
    ] = await Promise.all([
      prisma.worktree.findMany({
        where: {
          missingAt: null,
          ...(appId || worktreeId
            ? {
                codebase: {
                  repository: scope,
                },
              }
            : {}),
        },
        include: worktreeInclude,
        orderBy: [
          { codebase: { agent: { name: "asc" } } },
          { codebase: { repository: { name: "asc" } } },
          { primary: "desc" },
          { branch: "asc" },
          { folder: "asc" },
        ],
      }),
      prisma.worktreeTag.findMany({ orderBy: { name: "asc" } }),
      this.settings(),
      prisma.codebaseSettings.findUnique({ where: { id: "default" } }),
      prisma.worktree.count({
        where: {
          missingAt: { not: null },
          ...(appId || worktreeId
            ? {
                codebase: {
                  repository: scope,
                },
              }
            : {}),
        },
      }),
      prisma.worktreeMove.findMany({
        where: { status: { in: ACTIVE_MOVE_STATUSES } },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const defaultRegex = codebaseSettings?.defaultJiraBranchRegex ?? "";
    const views = worktrees.map((worktree) =>
      this.view(worktree, defaultRegex),
    );
    const scopedCodebaseIds = new Set(views.map((item) => item.codebase.id));
    const scopedActiveMoves =
      appId || worktreeId
        ? activeMoves.filter(
            (move) =>
              scopedCodebaseIds.has(move.sourceCodebaseId) ||
              scopedCodebaseIds.has(move.targetCodebaseId),
          )
        : activeMoves;
    const repositoryIds = [
      ...new Set(views.map((item) => item.codebase.repository.id)),
    ];
    const quickActionWorkflows = await prisma.workflow.findMany({
      where: {
        enabled: true,
        archivedAt: null,
        activeVersionId: { not: null },
        quickActionKind: {
          in: ["STANDARD", "MERGE_CONFLICT", "FAILING_PIPELINE"],
        },
        OR: [
          { quickActionRepositories: { none: {} } },
          {
            quickActionRepositories: {
              some: { repositoryId: { in: repositoryIds } },
            },
          },
        ],
      },
      include: {
        activeVersion: { include: { triggers: true } },
        quickActionRepositories: { select: { repositoryId: true } },
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const eligibleQuickActions = quickActionWorkflows.filter((workflow) =>
      workflow.activeVersion?.triggers.some((trigger) => {
        if (!isResourceTriggerKind(trigger.kind)) return false;
        try {
          return (
            workflowResourceKind(JSON.parse(trigger.configJson)) === "WORKTREE"
          );
        } catch {
          return false;
        }
      }),
    );

    if (savedOnly) {
      await this.hydrateStoredMetadata(views);
      // Keep the first worktree response independent of provider requests.
      for (const view of views) {
        if (view.pullRequest) view.pullRequest.authorViewerCacheOnly = true;
      }
    } else {
      await this.synchronizePullRequests(views);
      await this.synchronizeGitLabMergeRequests(views);
      await Promise.all([
        this.hydratePullRequestPipelines(views),
        this.hydrateGitLabPipelines(views),
        this.hydrateGitLabMergeRequestSummaries(views),
        this.hydrateJira(views, false),
      ]);
    }
    for (const item of views)
      item.sourceControlRequest = item.gitLabMergeRequest ?? item.pullRequest;

    type View = (typeof views)[number];
    type CodebaseGroup = {
      codebase: View["codebase"];
      repository: View["codebase"]["repository"];
      worktrees: View[];
      blockingJob: View["codebase"]["jobs"][number] | null;
      hasPreparations: boolean;
      iosBuildConfigured: boolean;
      androidProjectEnabled: boolean;
      androidBuildConfigured: boolean;
      quickActions: typeof eligibleQuickActions;
      mergeConflictQuickActions: typeof eligibleQuickActions;
      failingPipelineQuickActions: typeof eligibleQuickActions;
    };
    type AgentGroup = {
      agent: View["codebase"]["agent"];
      codebases: CodebaseGroup[];
      codebaseMap: Map<string, CodebaseGroup>;
    };
    const agentGroups = new Map<string, AgentGroup>();
    for (const worktree of views) {
      const agent = worktree.codebase.agent;
      let agentGroup = agentGroups.get(agent.id);
      if (!agentGroup) {
        agentGroup = { agent, codebases: [], codebaseMap: new Map() };
        agentGroups.set(agent.id, agentGroup);
      }
      let codebaseGroup = agentGroup.codebaseMap.get(worktree.codebase.id);
      if (!codebaseGroup) {
        const androidProject = worktree.codebase.repository.projects?.find(
          (project) => project.type === "ANDROID_APP",
        );
        const repositoryActions = eligibleQuickActions.filter(
          (workflow) =>
            workflow.quickActionRepositories.length === 0 ||
            workflow.quickActionRepositories.some(
              ({ repositoryId }) =>
                repositoryId === worktree.codebase.repository.id,
            ),
        );
        codebaseGroup = {
          codebase: worktree.codebase,
          repository: worktree.codebase.repository,
          worktrees: [],
          blockingJob:
            worktree.codebase.jobs.find(jobHasRepositoryBarrier) ?? null,
          hasPreparations: Boolean(
            worktree.codebase.repository._count?.preparations,
          ),
          iosBuildConfigured:
            worktree.codebase.repository.projects?.some(
              (project) => project.type === "IOS_APP",
            ) ?? false,
          androidProjectEnabled: Boolean(androidProject),
          androidBuildConfigured: Boolean(
            androidProject?.androidConfigurations.length,
          ),
          quickActions: repositoryActions.filter(
            (workflow) => workflow.quickActionKind === "STANDARD",
          ),
          mergeConflictQuickActions: repositoryActions.filter(
            (workflow) => workflow.quickActionKind === "MERGE_CONFLICT",
          ),
          failingPipelineQuickActions: repositoryActions.filter(
            (workflow) => workflow.quickActionKind === "FAILING_PIPELINE",
          ),
        };
        agentGroup.codebaseMap.set(worktree.codebase.id, codebaseGroup);
        agentGroup.codebases.push(codebaseGroup);
      }
      codebaseGroup.worktrees.push(worktree);
    }
    await this.hydrateGitHubHeadPipelines(
      [...agentGroups.values()].flatMap(({ codebases }) =>
        codebases.flatMap(({ failingPipelineQuickActions, worktrees }) =>
          failingPipelineQuickActions.length ? worktrees : [],
        ),
      ),
    );
    return {
      agents: [...agentGroups.values()].map((group) => ({
        agent: group.agent,
        codebases: group.codebases.sort(
          (left, right) =>
            left.repository.name.localeCompare(right.repository.name) ||
            left.repository.id.localeCompare(right.repository.id) ||
            left.codebase.folder.localeCompare(right.codebase.folder) ||
            left.codebase.id.localeCompare(right.codebase.id),
        ),
      })),
      tags,
      settings,
      hiddenCount,
      activeMoves: scopedActiveMoves,
      syncScope: { appId, worktreeId },
      durationMs: performance.now() - started,
    };
  }

  async inProgressRunCounts(worktreeIds: string[]) {
    if (!worktreeIds.length) return [];
    const prisma = await getPrismaClient();
    const groups = await prisma.agentRun.groupBy({
      by: ["worktreeId", "kind"],
      where: {
        worktreeId: { in: worktreeIds },
        kind: { in: ["PLAN", "SESSION"] },
        status: "IN_PROGRESS",
        archivedAt: null,
      },
      _count: { _all: true },
    });
    const counts = new Map<
      string,
      { worktreeId: string; planCount: number; sessionCount: number }
    >();
    for (const { worktreeId, kind, _count } of groups) {
      if (!worktreeId) continue;
      const count = counts.get(worktreeId) ?? {
        worktreeId,
        planCount: 0,
        sessionCount: 0,
      };
      if (kind === "PLAN") count.planCount = _count._all;
      if (kind === "SESSION") count.sessionCount = _count._all;
      counts.set(worktreeId, count);
    }
    return [...counts.values()];
  }

  async hidden(appId?: string | null) {
    await this.cleanupExpired();
    const prisma = await getPrismaClient();
    const settings = await prisma.codebaseSettings.findUnique({
      where: { id: "default" },
    });
    const worktrees = await prisma.worktree.findMany({
      where: {
        missingAt: { not: null },
        ...(appId
          ? {
              codebase: {
                repository: { apps: { some: { appId } } },
              },
            }
          : {}),
      },
      include: worktreeInclude,
      orderBy: { missingAt: "desc" },
    });
    const views = worktrees.map((worktree) =>
      this.view(worktree, settings?.defaultJiraBranchRegex ?? ""),
    );
    await this.hydratePullRequestPipelines(views);
    return views;
  }

  async report(agentId: string, values: CodebaseWorktreeReport[]) {
    const prisma = await getPrismaClient();
    const updatedIds: string[] = [];
    let deploymentTargetsChanged = false;
    for (const value of values.slice(0, 100)) {
      const report = parseCodebaseWorktreeReport(value);
      const codebase = await prisma.codebase.findUnique({
        where: { id: report.codebaseId },
      });
      if (!codebase || codebase.agentId !== agentId) {
        throw new Error("Codebase not found for this agent");
      }
      const observedAt = report.observedAt ? new Date(report.observedAt) : null;
      if (
        [
          codebase.worktreeInventoryObservedAt,
          codebase.lastWorktreeDeletedAt,
        ].some((cutoff) => cutoff && (!observedAt || observedAt <= cutoff))
      )
        continue;
      const inventory = report.worktrees
        .slice(0, 1_000)
        .map((item) => parseWorktreeInventoryItem(item));
      const previous = await prisma.worktree.findMany({
        where: { codebaseId: codebase.id },
        select: { gitDirectory: true, folder: true, missingAt: true },
      });
      const previousByGitDirectory = new Map(
        previous.map((item) => [item.gitDirectory, item]),
      );
      const reportedGitDirectories = new Set(
        inventory.map((item) => item.gitDirectory),
      );
      const targetsChanged =
        inventory.some((item) => {
          const known = previousByGitDirectory.get(item.gitDirectory);
          return (
            !known || known.folder !== item.folder || known.missingAt !== null
          );
        }) ||
        (report.complete &&
          previous.some(
            (item) =>
              item.missingAt === null &&
              !reportedGitDirectories.has(item.gitDirectory),
          ));
      // Agents report every codebase on every scan, changed or not. Views
      // reread on this event, so it is published only for a scan that found
      // something different from what is stored.
      let changed = false;
      await prisma.$transaction(async (transaction) => {
        const codebaseData = {
          defaultBranch: report.defaultBranch,
          localBranchesJson: JSON.stringify(report.localBranches),
          remoteBranchesJson: JSON.stringify(report.remoteBranches),
          ...(report.fetchedAt
            ? { lastFetchedAt: new Date(report.fetchedAt) }
            : {}),
          ...(report.fetchAttemptedAt
            ? {
                lastFetchAttemptAt: new Date(report.fetchAttemptedAt),
                lastFetchError: report.fetchError,
              }
            : report.fetchError
              ? { lastFetchError: report.fetchError }
              : {}),
        };
        // A deletion or a newer report may have committed since the initial read.
        const accepted = await transaction.codebase.updateMany({
          where: { id: codebase.id, ...inventoryCutoffs(observedAt) },
          data: { ...codebaseData, worktreeInventoryObservedAt: observedAt },
        });
        if (!accepted.count) return;
        deploymentTargetsChanged ||= targetsChanged;
        if (storedValuesDiffer(codebase, codebaseData)) changed = true;
        const identities: string[] = [];
        for (const item of inventory) {
          identities.push(item.gitDirectory);
          const data = this.inventoryData(item);
          const worktree = await transaction.worktree.upsert({
            where: {
              codebaseId_gitDirectory: {
                codebaseId: codebase.id,
                gitDirectory: item.gitDirectory,
              },
            },
            create: {
              id: randomUUID(),
              codebaseId: codebase.id,
              gitDirectory: item.gitDirectory,
              ...data,
            },
            update: {},
          });
          const branchChanged = worktree.branch !== item.branch;
          const updated = await transaction.worktree.updateMany({
            where: {
              id: worktree.id,
              OR: [
                { lastCheckedAt: null },
                { lastCheckedAt: { lt: new Date(item.checkedAt) } },
              ],
            },
            data: {
              ...data,
              missingAt: null,
              ...(branchChanged
                ? {
                    pullRequestLookupOrigin: null,
                    pullRequestLookupBranch: null,
                    pullRequestLookupAt: null,
                  }
                : {}),
            },
          });
          if (branchChanged && updated.count > 0) {
            await transaction.worktreePullRequest.deleteMany({
              where: { worktreeId: worktree.id },
            });
          }
          const known = previousByGitDirectory.get(item.gitDirectory);
          // The time of the scan itself is not a change worth announcing.
          const { lastCheckedAt: _scannedAt, ...state } = data;
          if (
            !known ||
            (updated.count > 0 &&
              (known.missingAt !== null || storedValuesDiffer(worktree, state)))
          )
            changed = true;
          updatedIds.push(worktree.id);
        }
        if (report.complete) {
          const missing = await transaction.worktree.updateMany({
            where: {
              codebaseId: codebase.id,
              missingAt: null,
              ...(observedAt
                ? {
                    createdAt: { lte: observedAt },
                    OR: [
                      { lastCheckedAt: null },
                      { lastCheckedAt: { lte: observedAt } },
                    ],
                  }
                : {}),
              ...(identities.length
                ? { gitDirectory: { notIn: identities } }
                : {}),
            },
            data: { missingAt: new Date() },
          });
          if (missing.count > 0) changed = true;
        }
      });
      if (changed) this.publish(null, codebase.id);
    }
    await this.cleanupExpired();
    if (deploymentTargetsChanged) {
      await this.skillsService?.requestAutoReconcile();
    }
    return prisma.worktree.findMany({
      where: { id: { in: updatedIds } },
      include: worktreeInclude,
    });
  }

  async reportActivity(agentId: string, value: WorktreeActivityReport) {
    const report = parseWorktreeActivityReport(value);
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findFirst({
      where: {
        codebaseId: report.codebaseId,
        gitDirectory: report.gitDirectory,
        missingAt: null,
        codebase: { agentId },
      },
      select: { id: true, codebaseId: true, branch: true },
    });
    if (!worktree) throw new Error("Worktree activity source was not found");
    const hasCommitStatus =
      report.branch !== undefined ||
      report.headSha !== undefined ||
      report.upstream !== undefined ||
      report.ahead !== undefined ||
      report.behind !== undefined ||
      report.syncState !== undefined ||
      report.baseAhead !== undefined ||
      report.baseBehind !== undefined;
    let observationAccepted = true;
    const hasState =
      hasCommitStatus ||
      report.hasStagedChanges !== undefined ||
      report.hasUnstagedChanges !== undefined ||
      report.cleanForAutoBuild !== undefined ||
      report.rebaseInProgress !== undefined ||
      report.hasConflicts !== undefined ||
      report.codeStateHash !== undefined ||
      report.pushStatus !== undefined;
    if (hasState) {
      const branchChanged =
        report.branch !== undefined && report.branch !== worktree.branch;
      const updated = await prisma.worktree.updateMany({
        where: {
          id: worktree.id,
          OR: [
            { lastCheckedAt: null },
            { lastCheckedAt: { lt: new Date(report.observedAt) } },
          ],
        },
        data: {
          ...(report.branch === undefined ? {} : { branch: report.branch }),
          ...(branchChanged
            ? {
                pullRequestLookupOrigin: null,
                pullRequestLookupBranch: null,
                pullRequestLookupAt: null,
              }
            : {}),
          ...(report.headSha === undefined ? {} : { headSha: report.headSha }),
          ...(report.upstream === undefined
            ? {}
            : { upstream: report.upstream }),
          ...(report.ahead === undefined ? {} : { ahead: report.ahead }),
          ...(report.behind === undefined ? {} : { behind: report.behind }),
          ...(report.syncState === undefined
            ? {}
            : { syncState: report.syncState }),
          ...(report.baseAhead === undefined
            ? {}
            : { baseAhead: report.baseAhead }),
          ...(report.baseBehind === undefined
            ? {}
            : { baseBehind: report.baseBehind }),
          lastCheckedAt: new Date(report.observedAt),
          cleanForAutoBuild: report.cleanForAutoBuild ?? false,
          ...(report.hasStagedChanges === undefined
            ? {}
            : { hasStagedChanges: report.hasStagedChanges }),
          ...(report.hasUnstagedChanges === undefined
            ? {}
            : { hasUnstagedChanges: report.hasUnstagedChanges }),
          ...(report.rebaseInProgress === undefined
            ? {}
            : { rebaseInProgress: report.rebaseInProgress }),
          ...(report.hasConflicts === undefined
            ? {}
            : { hasConflicts: report.hasConflicts }),
          ...(report.codeStateHash === undefined
            ? {}
            : { codeStateHash: report.codeStateHash }),
          ...(report.pushStatus === undefined
            ? {}
            : { pushStatus: report.pushStatus }),
        },
      });
      observationAccepted = updated.count > 0;
      if (observationAccepted) {
        if (branchChanged) {
          await prisma.worktreePullRequest.deleteMany({
            where: { worktreeId: worktree.id },
          });
        }
        this.publish(worktree.id, worktree.codebaseId);
      }
    }
    const activity = {
      worktreeId: worktree.id,
      ...(report.branch === undefined ? {} : { branch: report.branch }),
      ...(report.headSha === undefined ? {} : { headSha: report.headSha }),
      ...(report.upstream === undefined ? {} : { upstream: report.upstream }),
      ...(report.ahead === undefined ? {} : { ahead: report.ahead }),
      ...(report.behind === undefined ? {} : { behind: report.behind }),
      ...(report.syncState === undefined
        ? {}
        : { syncState: report.syncState }),
      ...(report.baseAhead === undefined
        ? {}
        : { baseAhead: report.baseAhead }),
      ...(report.baseBehind === undefined
        ? {}
        : { baseBehind: report.baseBehind }),
      ...(report.hasStagedChanges === undefined
        ? {}
        : { hasStagedChanges: report.hasStagedChanges }),
      ...(report.hasUnstagedChanges === undefined
        ? {}
        : { hasUnstagedChanges: report.hasUnstagedChanges }),
      ...(report.rebaseInProgress === undefined
        ? {}
        : { rebaseInProgress: report.rebaseInProgress }),
      ...(report.hasConflicts === undefined
        ? {}
        : { hasConflicts: report.hasConflicts }),
      ...(report.pushStatus === undefined
        ? {}
        : { pushStatus: report.pushStatus }),
      observedAt: report.observedAt,
    };
    if (this.watchDemand.has(worktree.id) && observationAccepted) {
      agentEventBus.publish(worktreeInspectionTopic(worktree.id), {
        worktreeInspectionChanged: activity,
      });
    }
    return activity;
  }

  private inventoryData(item: ReturnType<typeof parseWorktreeInventoryItem>) {
    return {
      folder: item.folder,
      relativePath: item.relativePath,
      primary: item.primary,
      branch: item.branch,
      headSha: item.headSha,
      codeStateHash: item.codeStateHash ?? null,
      upstream: item.upstream,
      ahead: item.ahead,
      behind: item.behind,
      syncState: item.syncState,
      baseAhead: item.baseAhead,
      baseBehind: item.baseBehind,
      hasStagedChanges: item.hasStagedChanges ?? false,
      hasUnstagedChanges: item.hasUnstagedChanges ?? false,
      cleanForAutoBuild: item.cleanForAutoBuild ?? false,
      rebaseInProgress: item.rebaseInProgress ?? false,
      hasConflicts: item.hasConflicts ?? false,
      pushStatus: item.pushStatus ?? "UNKNOWN",
      availability: item.availability,
      statusError: item.error,
      lastCheckedAt: new Date(item.checkedAt),
    };
  }

  async updateBaseBranch(id: string, branchValue: string | null) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id },
      include: { codebase: true },
    });
    if (!worktree || worktree.missingAt) throw new Error("Worktree not found");
    const branch = branchValue?.trim() || null;
    if (
      branch &&
      !parseBranches(worktree.codebase.remoteBranchesJson).includes(branch)
    ) {
      throw new Error(
        "The selected origin branch is unavailable; fetch and try again",
      );
    }
    const updated = await prisma.worktree.update({
      where: { id },
      data: { baseBranchOverride: branch },
      include: worktreeInclude,
    });
    this.publish(id, worktree.codebaseId);
    await this.restartWatch(id);
    return this.hydratedView(updated);
  }

  private requireColor(color: string | null): string | null {
    if (color === null || color === "") return null;
    if (!(WORKTREE_COLORS as readonly string[]).includes(color)) {
      throw new Error("Unknown worktree color");
    }
    return color;
  }

  async updateHighlight(id: string, colorValue: string | null) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.update({
      where: { id },
      data: {
        highlightColor: this.requireColor(colorValue),
        initialHighlightApplied: true,
      },
      include: worktreeInclude,
    });
    this.publish(id, worktree.codebaseId);
    return this.hydratedView(worktree);
  }

  async setTags(id: string, tagIds: string[]) {
    const prisma = await getPrismaClient();
    const unique = [...new Set(tagIds)].slice(0, 100);
    const count = await prisma.worktreeTag.count({
      where: { id: { in: unique } },
    });
    if (count !== unique.length)
      throw new Error("One or more tags were not found");
    await prisma.$transaction([
      prisma.worktreeTagAssignment.deleteMany({ where: { worktreeId: id } }),
      ...(unique.length
        ? [
            prisma.worktreeTagAssignment.createMany({
              data: unique.map((tagId) => ({ worktreeId: id, tagId })),
            }),
          ]
        : []),
    ]);
    const worktree = await prisma.worktree.findUniqueOrThrow({
      where: { id },
      include: worktreeInclude,
    });
    this.publish(id, worktree.codebaseId);
    return this.hydratedView(worktree);
  }

  async saveTag(input: { id?: string | null; name: string; color: string }) {
    const name = input.name.trim();
    if (!name || name.length > 40)
      throw new Error("Tag names must contain 1–40 characters");
    const color = this.requireColor(input.color)!;
    const prisma = await getPrismaClient();
    const tags = await prisma.worktreeTag.findMany();
    const caseInsensitiveDuplicate = tags.find(
      (tag) => tag.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
    );
    if (caseInsensitiveDuplicate && caseInsensitiveDuplicate.id !== input.id) {
      throw new Error("Tag names must be unique");
    }
    const tag = input.id
      ? await prisma.worktreeTag.update({
          where: { id: input.id },
          data: { name, color },
        })
      : await prisma.worktreeTag.create({
          data: { id: randomUUID(), name, color },
        });
    this.publish(null, null);
    return tag;
  }

  async deleteTag(id: string) {
    const prisma = await getPrismaClient();
    const deleted = await prisma.worktreeTag.deleteMany({ where: { id } });
    if (deleted.count) this.publish(null, null);
    return deleted.count > 0;
  }

  private async repositoryTakenBranches(repositoryId: string) {
    const prisma = await getPrismaClient();
    const codebases = await prisma.codebase.findMany({
      where: { repositoryId },
      select: {
        localBranchesJson: true,
        remoteBranchesJson: true,
        worktrees: {
          where: { missingAt: null },
          select: { branch: true },
        },
      },
    });
    return new Set(
      codebases.flatMap((codebase) => [
        ...parseBranches(codebase.localBranchesJson),
        ...parseBranches(codebase.remoteBranchesJson),
        ...codebase.worktrees.flatMap((worktree) =>
          worktree.branch ? [worktree.branch] : [],
        ),
      ]),
    );
  }

  private requireBaseBranch(codebase: RunnableCodebase, value: string) {
    const baseBranch = value.trim();
    if (
      !baseBranch ||
      !parseBranches(codebase.remoteBranchesJson).includes(baseBranch)
    ) {
      throw new Error(
        "The selected origin base branch is unavailable; fetch and try again",
      );
    }
    return baseBranch;
  }

  private async ticketContext(input: {
    codebaseId: string;
    worktreeId?: string | null;
    ticketKey: string;
  }) {
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id: input.codebaseId },
      include: { agent: true, repository: true },
    });
    if (!codebase) throw new Error("Codebase not found");
    let currentBranch: string | null = null;
    if (input.worktreeId) {
      const worktree = await prisma.worktree.findFirst({
        where: {
          id: input.worktreeId,
          codebaseId: input.codebaseId,
          missingAt: null,
        },
        select: { branch: true },
      });
      if (!worktree) throw new Error("Worktree not found for this codebase");
      currentBranch = worktree.branch;
    }
    const ticket = await this.jiraService.branchTicket(input.ticketKey);
    return { codebase, currentBranch, ticket };
  }

  private async aiTicketNaming(
    codebase: Pick<RunnableCodebase, "id" | "agentId" | "agent">,
    initialTicket: Awaited<ReturnType<JiraService["branchTicket"]>>,
  ) {
    if (!online(codebase.agent)) throw new Error("Agent is offline");
    if (!capabilities(codebase.agent).includes(JIRA_BRANCH_GENERATE_JOB_KIND))
      throw new Error("Update this agent to use AI branch naming");
    const ticket = /\{\{\s*ticket\.description\s*\}\}/.test(
      initialTicket.branchNamingPrompt,
    )
      ? await this.jiraService.branchTicket(initialTicket.ticketKey, true)
      : initialTicket;
    const naming = parseJiraAiBranchNaming({
      provider: ticket.branchNamingProvider,
      model: ticket.branchNamingModel,
      effort: ticket.branchNamingEffort,
      prompt: renderJiraBranchPrompt(ticket.branchNamingPrompt, {
        key: ticket.ticketKey,
        type: ticket.ticketType ?? "",
        title: ticket.ticketTitle,
        description: ticket.ticketDescription ?? "",
      }),
    });
    const prisma = await getPrismaClient();
    const sync = await prisma.runProviderSync.findUnique({
      where: {
        agentId_provider: {
          agentId: codebase.agentId,
          provider: naming.provider,
        },
      },
    });
    if (
      !capabilities(codebase.agent).includes(
        `runs.provider.${naming.provider.toLowerCase()}`,
      ) ||
      sync?.status === "FAILED"
    )
      throw new Error(`${naming.provider} is unavailable on this agent`);
    const catalog = sync?.catalogJson
      ? (JSON.parse(sync.catalogJson) as {
          models?: Array<{ id: string; efforts?: string[] }>;
          worktrees?: Record<string, unknown>;
        })
      : null;
    const model = catalog?.models?.find((entry) => entry.id === naming.model);
    if (naming.model !== "default" && !model)
      throw new Error(
        `Model ${naming.model} is unavailable on this agent; select an available model in Jira project settings`,
      );
    if (
      model?.efforts?.length &&
      naming.effort &&
      naming.effort !== "auto" &&
      !model.efforts.includes(naming.effort)
    )
      throw new Error("The selected model does not support this effort");
    return naming;
  }

  private async ticketBranch(
    codebase: { repositoryId: string },
    ticketKeyValue: string | null | undefined,
    currentBranch: string | null,
    override?: string | null,
  ) {
    const ticket = await this.jiraService.branchTicket(
      ticketKeyValue?.trim() ?? "",
    );
    let candidates: string[];
    if (override != null && override.trim())
      candidates = jiraBranchNameCandidates(override);
    else if (ticket.branchNamingMode === "AI")
      throw new Error("Generate an AI branch name before previewing it");
    else
      candidates = await jiraBranchCandidates(ticket.branchNamingScript, {
        ticketKey: ticket.ticketKey,
        type: ticket.ticketType ?? "",
        title: ticket.ticketTitle,
      });
    const taken = await this.repositoryTakenBranches(codebase.repositoryId);
    const available = candidates.filter(
      (candidate) => candidate === currentBranch || !taken.has(candidate),
    );
    if (!available.length)
      throw new Error("Every generated ticket branch name is already taken");
    return { ticket, candidates: available };
  }

  async worktreeTicketBranchContext(input: {
    codebaseId: string;
    worktreeId?: string | null;
    ticketKey: string;
  }) {
    const { codebase, currentBranch, ticket } = await this.ticketContext(input);
    const branchName =
      ticket.branchNamingMode === "AI"
        ? null
        : (await this.ticketBranch(codebase, ticket.ticketKey, currentBranch))
            .candidates[0]!;
    return {
      ticketKey: ticket.ticketKey,
      ticketTitle: ticket.ticketTitle,
      ticketType: ticket.ticketType,
      projectKey: ticket.projectKey,
      branchNamingMode: ticket.branchNamingMode ?? "JAVASCRIPT",
      branchName,
    };
  }

  async generateTicketBranch(input: {
    codebaseId: string;
    worktreeId?: string | null;
    ticketKey: string;
    requestId: string;
  }) {
    const { codebase, currentBranch, ticket } = await this.ticketContext(input);
    if (ticket.branchNamingMode !== "AI")
      throw new Error("AI branch naming is not enabled for this Jira project");
    const naming = await this.aiTicketNaming(codebase, ticket);
    return this.agentControl.createJob({
      agentId: codebase.agentId,
      codebaseId: codebase.id,
      worktreeId: input.worktreeId ?? null,
      kind: JIRA_BRANCH_GENERATE_JOB_KIND,
      payload: {
        naming,
        takenBranches: [
          ...(await this.repositoryTakenBranches(codebase.repositoryId)),
        ],
        currentBranch,
      },
      idempotencyKey: `jira:branch:generate:${input.requestId}:${codebase.id}`,
      timeoutSeconds: 120,
    });
  }

  async previewTicketBranch(input: {
    codebaseId: string;
    worktreeId?: string | null;
    ticketKey: string;
  }) {
    const context = await this.worktreeTicketBranchContext(input);
    if (context.branchName)
      return { ...context, branchName: context.branchName };
    const job = await this.generateTicketBranch({
      ...input,
      requestId: randomUUID(),
    });
    const deadline = Date.now() + 125_000;
    while (Date.now() < deadline) {
      const completed = await this.agentControl.getJob(job.id);
      if (!completed) throw new Error("Branch generation job disappeared");
      if (completed.status === "SUCCEEDED") {
        const branchName = (
          JSON.parse(completed.resultJson ?? "{}") as { branchName?: string }
        ).branchName;
        return {
          ...context,
          branchName: jiraBranchNameCandidates(branchName ?? "")[0]!,
        };
      }
      if (!["QUEUED", "RUNNING"].includes(completed.status))
        throw new Error(completed.error ?? "Branch generation failed");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await this.agentControl.cancelJob(job.id);
    throw new Error("Branch generation timed out");
  }

  /**
   * The Jira ticket key a live worktree's branch resolves to, or null when the
   * branch matches no ticket pattern. Mirrors the derivation `view` performs for
   * the overview, but as a focused lookup so callers (e.g. workflow triggers)
   * can seed the linked ticket without loading the full worktree payload.
   */
  async ticketKeyForWorktree(
    worktreeId: string,
    expectedBranch?: string,
  ): Promise<string | null> {
    const prisma = await getPrismaClient();
    const [worktree, settings] = await Promise.all([
      prisma.worktree.findFirst({
        where: { id: worktreeId, missingAt: null },
        select: {
          branch: true,
          codebase: {
            select: { repository: { select: { jiraBranchRegex: true } } },
          },
        },
      }),
      prisma.codebaseSettings.findUnique({ where: { id: SETTINGS_ID } }),
    ]);
    if (expectedBranch !== undefined && worktree?.branch !== expectedBranch) {
      throw new Error(
        "The worktree branch changed. Open the original Jira ticket to update its status.",
      );
    }
    if (!worktree) return null;
    const pattern =
      worktree.codebase.repository.jiraBranchRegex ??
      settings?.defaultJiraBranchRegex ??
      "";
    return ticketKey(worktree.branch, pattern);
  }

  async workflowSessionDataForWorktree(
    worktreeId: string,
    options: { includeMissing?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const prisma = await getPrismaClient();
    const [worktree, settings] = await Promise.all([
      prisma.worktree.findFirst({
        where: {
          id: worktreeId,
          ...(options.includeMissing ? {} : { missingAt: null }),
        },
        select: {
          id: true,
          folder: true,
          branch: true,
          baseBranchOverride: true,
          headSha: true,
          upstream: true,
          ahead: true,
          behind: true,
          syncState: true,
          baseAhead: true,
          baseBehind: true,
          rebaseInProgress: true,
          hasConflicts: true,
          pushStatus: true,
          hasStagedChanges: true,
          hasUnstagedChanges: true,
          missingAt: true,
          pullRequest: true,
          codebase: {
            select: {
              id: true,
              folder: true,
              agentId: true,
              branch: true,
              headSha: true,
              defaultBranch: true,
              agent: {
                select: {
                  id: true,
                  name: true,
                  hostname: true,
                },
              },
              repository: {
                select: {
                  id: true,
                  name: true,
                  displayOrigin: true,
                  canonicalOrigin: true,
                  jiraBranchRegex: true,
                },
              },
            },
          },
        },
      }),
      prisma.codebaseSettings.findUnique({ where: { id: SETTINGS_ID } }),
    ]);
    if (!worktree) return {};
    const repository = worktree.codebase.repository;
    const pattern =
      repository.jiraBranchRegex ?? settings?.defaultJiraBranchRegex ?? "";
    // The branch remains authoritative for worktree ticket correlation. The
    // persisted PR snapshot is seeded independently below without a GitHub read.
    const issueKey = ticketKey(worktree.branch, pattern);
    let ticket: Awaited<ReturnType<JiraService["cachedTicket"]>> = null;
    if (issueKey) {
      try {
        ticket = await this.jiraService.cachedTicket(issueKey);
      } catch {
        // Ticket metadata is optional; the branch-derived key remains useful.
      }
    }
    const pullRequestPipelineSnapshot = worktree.pullRequest
      ? await this.pipelineStatus.snapshot({
          repositoryGithubId: worktree.pullRequest.repositoryGithubId,
          headSha: worktree.pullRequest.headRefOid,
        })
      : null;
    return {
      worktree: {
        id: worktree.id,
        path: worktree.folder,
        branch: worktree.branch,
        baseBranch:
          worktree.baseBranchOverride ?? worktree.codebase.defaultBranch,
        headSha: worktree.headSha,
        upstream: worktree.upstream,
        ahead: worktree.ahead,
        behind: worktree.behind,
        syncState: worktree.syncState,
        baseAhead: worktree.baseAhead,
        baseBehind: worktree.baseBehind,
        rebaseInProgress: worktree.rebaseInProgress,
        hasConflicts: worktree.hasConflicts,
        pushStatus: worktree.pushStatus,
        dirty: worktree.hasStagedChanges || worktree.hasUnstagedChanges,
        missingAt: worktree.missingAt?.toISOString() ?? null,
      },
      codebase: {
        id: worktree.codebase.id,
        folder: worktree.codebase.folder,
        agentId: worktree.codebase.agentId,
        branch: worktree.codebase.branch,
        headSha: worktree.codebase.headSha,
      },
      agent: worktree.codebase.agent,
      repo: {
        id: repository.id,
        name: repository.name,
        url: repository.displayOrigin,
        canonicalOrigin: repository.canonicalOrigin,
        displayOrigin: repository.displayOrigin,
        defaultBranch: worktree.codebase.defaultBranch,
      },
      ...(worktree.pullRequest
        ? {
            pr: workflowPullRequestData(
              storedPullRequestView(
                worktree.pullRequest,
                pullRequestPipelineSnapshot,
              ),
            ),
          }
        : {}),
      ...(issueKey
        ? {
            ticket: {
              key: issueKey,
              title: ticket?.summary ?? null,
              status: ticket?.status ?? null,
              projectKey: ticket?.projectKey ?? null,
            },
          }
        : {}),
    };
  }

  async workflowSessionDataForPullRequest(
    owner: string,
    repository: string,
    number: number,
  ): Promise<Record<string, unknown>> {
    const normalizedOwner = owner.trim().toLowerCase();
    const normalizedRepository = repository.trim().toLowerCase();
    if (!normalizedOwner || !normalizedRepository) return {};
    if (!Number.isInteger(number) || number < 1) return {};

    const prisma = await getPrismaClient();
    const pullRequests = await prisma.worktreePullRequest.findMany({
      where: {
        number,
        worktree: { missingAt: null },
      },
      select: { worktreeId: true, repositoryNameWithOwner: true },
      orderBy: { updatedAt: "desc" },
    });
    const expectedRepository = `${normalizedOwner}/${normalizedRepository}`;
    const pullRequest = pullRequests.find(
      ({ repositoryNameWithOwner }) =>
        repositoryNameWithOwner.toLowerCase() === expectedRepository,
    );
    return pullRequest
      ? this.workflowSessionDataForWorktree(pullRequest.worktreeId)
      : {};
  }

  private async resolveBranchSelection(
    codebase: RunnableCodebase,
    selection: WorktreeBranchSelection,
    currentWorktree: { id: string; branch: string | null } | null,
  ) {
    const baseBranch = this.requireBaseBranch(codebase, selection.baseBranch);
    if (selection.mode === "TICKET") {
      const ticket = await this.jiraService.branchTicket(
        selection.ticketKey ?? "",
      );
      if (ticket.branchNamingMode === "AI" && !selection.branchName?.trim()) {
        const naming = await this.aiTicketNaming(codebase, ticket);
        return {
          baseBranch,
          mode: "NEW" as const,
          candidates: [],
          aiNaming: {
            naming,
            takenBranches: [
              ...(await this.repositoryTakenBranches(codebase.repositoryId)),
            ],
            currentBranch: currentWorktree?.branch ?? null,
          },
        };
      }
      const { candidates } = await this.ticketBranch(
        codebase,
        selection.ticketKey,
        currentWorktree?.branch ?? null,
        selection.branchName,
      );
      return { baseBranch, mode: "NEW" as const, candidates };
    }
    const branch = selection.branchName?.trim() ?? "";
    if (!validGitBranchName(branch)) {
      throw new Error("Enter a valid Git branch name");
    }
    if (selection.mode === "NEW") {
      const taken = await this.repositoryTakenBranches(codebase.repositoryId);
      if (taken.has(branch))
        throw new Error(`Branch ${branch} is already taken`);
      return { baseBranch, mode: "NEW" as const, candidates: [branch] };
    }
    if (selection.mode !== "EXISTING") {
      throw new Error("Unknown worktree branch mode");
    }
    const exists = new Set([
      ...parseBranches(codebase.localBranchesJson),
      ...parseBranches(codebase.remoteBranchesJson),
    ]).has(branch);
    if (!exists) {
      throw new Error(
        `Existing branch ${branch} is unavailable; refresh and try again`,
      );
    }
    const prisma = await getPrismaClient();
    const checkedOutElsewhere = await prisma.worktree.findFirst({
      where: {
        codebaseId: codebase.id,
        branch,
        missingAt: null,
        ...(currentWorktree ? { id: { not: currentWorktree.id } } : {}),
      },
      select: { id: true },
    });
    if (checkedOutElsewhere) {
      throw new Error(`Branch ${branch} is checked out in another worktree`);
    }
    return { baseBranch, mode: "EXISTING" as const, candidates: [branch] };
  }

  async createWorktree(input: {
    codebaseId: string;
    selection: WorktreeBranchSelection;
    requestId: string;
  }) {
    const codebase = await this.requireRunnableCodebase(input.codebaseId);
    const resolved = await this.resolveBranchSelection(
      codebase,
      input.selection,
      null,
    );
    return this.agentControl.createJob({
      agentId: codebase.agentId,
      codebaseId: codebase.id,
      kind: WORKTREE_BRANCH_JOB_KIND,
      payload: {
        codebaseId: codebase.id,
        rootFolder: codebase.folder,
        folder: null,
        gitDirectory: null,
        expectedOrigin: codebase.repository.canonicalOrigin,
        baseBranch: resolved.baseBranch,
        action: "CREATE",
        mode: resolved.mode,
        candidates: resolved.candidates,
        ...(resolved.aiNaming ? { aiNaming: resolved.aiNaming } : {}),
        stashOnFailure: false,
        preparations: (codebase.repository.preparations ?? []).map(
          preparationPayload,
        ),
      },
      idempotencyKey: `worktree:branch:create:${input.requestId}:${codebase.id}`,
      timeoutSeconds: 600,
    });
  }

  async changeWorktreeBranch(input: {
    worktreeId: string;
    selection: WorktreeBranchSelection;
    requestId: string;
    stashOnFailure?: boolean | null;
  }) {
    const worktree = await this.requireRunnable(
      input.worktreeId,
      WORKTREE_BRANCH_JOB_KIND,
    );
    if (
      (worktree.codebase.repository.preparations?.length ?? 0) > 0 &&
      !capabilities(worktree.codebase.agent).includes(
        WORKTREE_PREPARATION_JOB_KIND,
      )
    ) {
      throw new Error("Agent must be updated to apply repository preparations");
    }
    const resolved = await this.resolveBranchSelection(
      worktree.codebase,
      input.selection,
      { id: worktree.id, branch: worktree.branch },
    );
    return this.enqueueBranchChange(
      worktree,
      resolved,
      `worktree:branch:change:${input.requestId}:${worktree.id}`,
      Boolean(input.stashOnFailure),
    );
  }

  async renameWorktreeBranch(input: {
    worktreeId: string;
    expectedBranch: string;
    branchName: string;
    requestId: string;
  }) {
    if (!input.requestId.trim()) throw new Error("requestId is required");
    const branch = input.branchName.trim();
    if (!validGitBranchName(branch))
      throw new Error("Enter a valid Git branch name");
    if (branch === input.expectedBranch)
      throw new Error("Enter a different branch name");
    const worktree = await this.requireRunnable(
      input.worktreeId,
      WORKTREE_BRANCH_RENAME_CAPABILITY,
    );
    const idempotencyKey = `worktree:branch:rename:${input.requestId}:${worktree.id}`;
    if (!worktree.branch || worktree.branch !== input.expectedBranch) {
      const existing = await this.agentControl.getJobByIdempotencyKey(
        worktree.codebase.agentId,
        idempotencyKey,
      );
      if (existing) return existing;
      throw new Error("The worktree branch changed after selection");
    }
    if (worktree.rebaseInProgress)
      throw new Error("Finish the rebase before renaming the branch");
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_BRANCH_JOB_KIND,
      payload: {
        action: "RENAME",
        codebaseId: worktree.codebaseId,
        rootFolder: worktree.codebase.folder,
        folder: worktree.folder,
        gitDirectory: worktree.gitDirectory,
        expectedOrigin: worktree.codebase.repository.canonicalOrigin,
        expectedBranch: worktree.branch,
        branch,
        baseBranch:
          worktree.baseBranchOverride ?? worktree.codebase.defaultBranch,
      },
      idempotencyKey,
      timeoutSeconds: 90,
    });
  }

  bulkBranchTargetIssue(
    worktree: BranchBatchTarget,
    selection: BranchBatchTargetSelection,
  ): string | null {
    const { codebase } = worktree;
    if (worktree.missingAt || worktree.availability !== "AVAILABLE")
      return "Worktree is unavailable";
    if (codebase.availability !== "AVAILABLE") return "Codebase is unavailable";
    if (worktree.branch !== selection.expectedBranch)
      return "The worktree branch changed after selection";
    if (worktree.branch === selection.branchName)
      return "The worktree is already on the destination branch";
    if (!online(codebase.agent)) return "Agent is offline";
    const supported = capabilities(codebase.agent);
    if (
      !supported.includes(WORKTREE_BRANCH_JOB_KIND) ||
      !supported.includes(WORKTREE_BRANCH_EXPECTED_SOURCE_CAPABILITY)
    )
      return "Agent must be updated to use Bulk Change Branch";
    if (
      codebase.repository.preparations.length > 0 &&
      !supported.includes(WORKTREE_PREPARATION_JOB_KIND)
    )
      return "Agent must be updated to apply repository preparations";
    if (worktree.rebaseInProgress || worktree.hasConflicts)
      return "Resolve the current rebase or conflicts before changing branches";
    const remoteBranches = parseBranches(codebase.remoteBranchesJson);
    if (!remoteBranches.includes(selection.baseBranch))
      return "The selected origin base branch is unavailable; fetch and try again";
    const exists =
      remoteBranches.includes(selection.branchName) ||
      parseBranches(codebase.localBranchesJson).includes(selection.branchName);
    if (
      codebase.worktrees.some(({ branch }) => branch === selection.branchName)
    )
      return `Branch ${selection.branchName} is checked out in another worktree`;
    if (selection.mode === "EXISTING")
      return exists
        ? null
        : `Existing branch ${selection.branchName} is unavailable; refresh and try again`;
    return exists ? `Branch ${selection.branchName} is already taken` : null;
  }

  async dispatchBulkBranchChange(
    snapshot: BranchBatchTargetGuard,
    selection: BranchBatchTargetSelection,
    appId: string | null,
  ) {
    const prisma = await getPrismaClient();
    const target = await prisma.worktree.findFirst({
      where: {
        id: snapshot.worktreeId,
        ...branchBatchScopeWhere({ appId, agentId: snapshot.agentId }),
      },
      include: branchBatchTargetInclude,
    });
    if (!target)
      throw new BranchBatchSkipError(
        "The worktree was removed or left this scope",
      );
    if (
      target.codebaseId !== snapshot.codebaseId ||
      target.codebase.repositoryId !== snapshot.repositoryId ||
      target.folder !== snapshot.folder ||
      target.gitDirectory !== snapshot.gitDirectory ||
      target.codebase.repository.canonicalOrigin !== snapshot.expectedOrigin
    )
      throw new BranchBatchSkipError(
        "The worktree identity changed after selection",
      );
    const issue = this.bulkBranchTargetIssue(target, selection);
    if (issue) throw new BranchBatchSkipError(issue);
    await this.requireIdleLegacyCodebase(target.codebase);
    return this.enqueueBranchChange(
      target,
      {
        baseBranch: selection.baseBranch,
        mode: selection.mode === "EXISTING" ? "EXISTING" : "NEW",
        candidates: [selection.branchName],
        expectedBranch: selection.expectedBranch,
      },
      bulkBranchChangeJobKey(snapshot.id, target.id),
      false,
    );
  }

  private enqueueBranchChange(
    worktree: Pick<
      BranchBatchTarget,
      "id" | "codebaseId" | "folder" | "gitDirectory"
    > & {
      codebase: RunnableCodebase;
    },
    resolved: {
      baseBranch: string;
      mode: "NEW" | "EXISTING";
      candidates: string[];
      expectedBranch?: string | null;
      aiNaming?: Awaited<
        ReturnType<WorktreesService["resolveBranchSelection"]>
      >["aiNaming"];
    },
    idempotencyKey: string,
    stashOnFailure: boolean,
  ) {
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_BRANCH_JOB_KIND,
      payload: {
        codebaseId: worktree.codebaseId,
        rootFolder: worktree.codebase.folder,
        folder: worktree.folder,
        gitDirectory: worktree.gitDirectory,
        expectedOrigin: worktree.codebase.repository.canonicalOrigin,
        baseBranch: resolved.baseBranch,
        action: "CHANGE",
        mode: resolved.mode,
        candidates: resolved.candidates,
        ...(resolved.expectedBranch !== undefined
          ? { expectedBranch: resolved.expectedBranch }
          : {}),
        ...(resolved.aiNaming ? { aiNaming: resolved.aiNaming } : {}),
        stashOnFailure,
        preparations: (worktree.codebase.repository.preparations ?? []).map(
          preparationPayload,
        ),
      },
      idempotencyKey,
      timeoutSeconds: 600,
    });
  }

  async getMove(id: string) {
    const prisma = await getPrismaClient();
    return prisma.worktreeMove.findUnique({ where: { id } });
  }

  async moveWorktree(input: {
    sourceWorktreeId: string;
    targetCodebaseId: string;
    targetWorktreeId?: string | null;
    deleteSource: boolean;
    requestId: string;
  }) {
    const prisma = await getPrismaClient();
    const existing = await prisma.worktreeMove.findUnique({
      where: {
        sourceWorktreeId_requestId: {
          sourceWorktreeId: input.sourceWorktreeId,
          requestId: input.requestId,
        },
      },
    });
    if (existing) return existing;
    const source = await this.requireRunnable(
      input.sourceWorktreeId,
      WORKTREE_MOVE_PUSH_JOB_KIND,
    );
    if (!source.branch || !source.headSha) {
      throw new Error("A named source branch is required");
    }
    if (
      source.hasStagedChanges ||
      source.hasUnstagedChanges ||
      source.pushStatus !== "READY"
    ) {
      throw new Error(
        "The source branch must be clean and safely pushable before moving",
      );
    }
    if (input.deleteSource && source.primary) {
      throw new Error("The primary worktree cannot be deleted after moving");
    }
    if (
      input.deleteSource &&
      !capabilities(source.codebase.agent).includes(WORKTREE_DELETE_JOB_KIND)
    ) {
      throw new Error(
        "Source agent must be updated to remove the old worktree",
      );
    }
    const target = await this.requireRunnableCodebase(
      input.targetCodebaseId,
      WORKTREE_MOVE_CHECKOUT_JOB_KIND,
    );
    if (
      source.codebase.repositoryId !== target.repositoryId ||
      source.codebase.agentId === target.agentId
    ) {
      throw new Error(
        "The destination must be the same repository on another agent",
      );
    }
    const targetWorktree = input.targetWorktreeId
      ? await prisma.worktree.findFirst({
          where: {
            id: input.targetWorktreeId,
            codebaseId: target.id,
            missingAt: null,
            availability: "AVAILABLE",
          },
        })
      : null;
    if (input.targetWorktreeId && !targetWorktree) {
      throw new Error("Destination worktree not found");
    }
    const branchConflict = await prisma.worktree.findFirst({
      where: {
        codebaseId: target.id,
        branch: source.branch,
        missingAt: null,
        ...(targetWorktree ? { id: { not: targetWorktree.id } } : {}),
      },
      select: { id: true },
    });
    if (branchConflict) {
      throw new Error(
        "The source branch is already checked out in another destination worktree",
      );
    }
    const baseBranch = target.defaultBranch ?? source.codebase.defaultBranch;
    if (!baseBranch) {
      throw new Error("The destination default branch is unavailable");
    }
    const moveId = randomUUID();
    const modernMove =
      capabilities(source.codebase.agent).includes(
        OPERATION_RESOURCES_CAPABILITY,
      ) && capabilities(target.agent).includes(OPERATION_RESOURCES_CAPABILITY);
    const destinationPaths = windowsPath(target.folder) ? win32 : posix;
    const destinationFolder =
      targetWorktree?.folder ??
      destinationPaths.join(
        destinationPaths.dirname(target.folder),
        `${destinationPaths.basename(target.folder)}-${source.branch.replaceAll("/", "-")}`,
      );
    const moveResources: OperationDescriptor = {
      version: 1,
      resources: [
        worktreeOperationResource(source, source.codebase.agentId, "WRITE"),
        {
          kind: "PATH",
          key: `${source.codebase.agentId}:path:${source.folder}`,
          path: source.folder,
          mode: "WRITE",
          agentId: source.codebase.agentId,
          codebaseId: source.codebaseId,
        },
        ...(targetWorktree
          ? [worktreeOperationResource(targetWorktree, target.agentId, "WRITE")]
          : []),
        {
          kind: "PATH",
          key: `${target.agentId}:path:${destinationFolder}`,
          path: destinationFolder,
          mode: "WRITE",
          agentId: target.agentId,
          codebaseId: target.id,
        },
        sourceBranchResource(
          source.codebase.repository.canonicalOrigin,
          source.branch,
        ),
        ...(targetWorktree?.branch
          ? [
              sourceBranchResource(
                target.repository.canonicalOrigin,
                targetWorktree.branch,
              ),
            ]
          : []),
      ],
    };
    let move;
    try {
      const createMove = (transaction: Pick<typeof prisma, "worktreeMove">) =>
        transaction.worktreeMove.create({
          data: {
            id: moveId,
            requestId: input.requestId,
            sourceWorktreeId: source.id,
            sourceCodebaseId: source.codebaseId,
            targetCodebaseId: target.id,
            targetWorktreeId: targetWorktree?.id ?? null,
            destinationMode: targetWorktree ? "EXISTING" : "NEW",
            branch: source.branch!,
            headSha: source.headSha!,
            baseBranch,
            deleteSource: input.deleteSource,
            status: "PUSHING",
            ...(modernMove
              ? { operationHolderId: `WORKTREE_MOVE:${moveId}` }
              : {}),
          },
        });
      move = modernMove
        ? await prisma.$transaction(async (transaction) => {
            await admitOperation(
              transaction,
              "WORKTREE_MOVE",
              moveId,
              moveResources,
              moveId,
            );
            return createMove(transaction);
          })
        : await createMove(prisma);
    } catch (error) {
      const concurrent = await prisma.worktreeMove.findUnique({
        where: {
          sourceWorktreeId_requestId: {
            sourceWorktreeId: input.sourceWorktreeId,
            requestId: input.requestId,
          },
        },
      });
      if (concurrent) return concurrent;
      throw error;
    }
    try {
      const job = await this.agentControl.createJob({
        agentId: source.codebase.agentId,
        codebaseId: source.codebaseId,
        worktreeId: source.id,
        kind: WORKTREE_MOVE_PUSH_JOB_KIND,
        payload: {
          moveId: move.id,
          codebaseId: source.codebaseId,
          folder: source.folder,
          gitDirectory: source.gitDirectory,
          expectedOrigin: source.codebase.repository.canonicalOrigin,
          branch: source.branch,
          expectedHeadSha: source.headSha,
        },
        idempotencyKey: `worktree:move:push:${move.id}`,
        timeoutSeconds: 600,
      });
      move = await prisma.worktreeMove.update({
        where: { id: move.id },
        data: { sourceJobId: job.id },
      });
      this.publish(source.id, source.codebaseId);
      return move;
    } catch (error) {
      await prisma.worktreeMove.update({
        where: { id: move.id },
        data: {
          status: "FAILED",
          error: error instanceof Error ? error.message : String(error),
          finishedAt: new Date(),
        },
      });
      if (modernMove) await releaseOperation("WORKTREE_MOVE", move.id, move.id);
      throw error;
    }
  }

  async retryWorktreeMoveWithStash(id: string) {
    const prisma = await getPrismaClient();
    const move = await prisma.worktreeMove.findUnique({ where: { id } });
    if (!move || move.status !== "AWAITING_STASH") {
      throw new Error("This move is not waiting for a stash decision");
    }
    const job = await this.createMoveCheckoutJob(move, true);
    const updated = await prisma.worktreeMove.updateMany({
      where: { id, status: "AWAITING_STASH" },
      data: {
        status: "CHECKING_OUT",
        targetJobId: job.id,
        error: null,
      },
    });
    if (updated.count !== 1) {
      const current = await prisma.worktreeMove.findUniqueOrThrow({
        where: { id },
      });
      if (current.status !== "AWAITING_STASH") return current;
      throw new Error("The move state changed; refresh and try again");
    }
    this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
    return prisma.worktreeMove.findUniqueOrThrow({ where: { id } });
  }

  async cancelWorktreeMove(id: string) {
    const prisma = await getPrismaClient();
    const move = await prisma.worktreeMove.findUnique({ where: { id } });
    if (!move || move.status !== "AWAITING_STASH") {
      throw new Error(
        "Only a move waiting for a stash decision can be cancelled",
      );
    }
    const updated = await prisma.worktreeMove.update({
      where: { id },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    if (move.operationHolderId)
      await releaseOperation("WORKTREE_MOVE", move.id, move.id);
    this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
    return updated;
  }

  async deleteWorktree(input: {
    worktreeId: string;
    deleteRemoteBranch: boolean;
    requestId: string;
    requireClean?: boolean;
    expectedBranch?: string | null;
    expectedHeadSha?: string | null;
  }) {
    const worktree = await this.requireRunnable(
      input.worktreeId,
      WORKTREE_DELETE_JOB_KIND,
    );
    if (worktree.primary)
      throw new Error("The primary worktree cannot be deleted");
    if (
      input.expectedBranch !== undefined &&
      worktree.branch !== input.expectedBranch
    ) {
      throw new Error("The worktree branch changed before deletion");
    }
    if (
      input.requireClean === true &&
      input.expectedHeadSha !== undefined &&
      worktree.headSha !== input.expectedHeadSha
    ) {
      throw new Error("The worktree HEAD changed before deletion");
    }
    if (
      input.deleteRemoteBranch &&
      (!worktree.branch || worktree.branch === worktree.codebase.defaultBranch)
    ) {
      throw new Error("The default remote branch cannot be deleted");
    }
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_DELETE_JOB_KIND,
      payload: {
        moveId: null,
        codebaseId: worktree.codebaseId,
        rootFolder: worktree.codebase.folder,
        ...(capabilities(worktree.codebase.agent).includes(
          WORKTREE_DELETE_BUILD_DATA_CAPABILITY,
        )
          ? {
              derivedData: {
                mode:
                  worktree.codebase.agent.derivedDataLocationMode ?? "DEFAULT",
                path: worktree.codebase.agent.derivedDataPath ?? null,
                ...(capabilities(worktree.codebase.agent).includes(
                  OPERATION_RESOURCES_CAPABILITY,
                )
                  ? {
                      managedRoot: effectiveBuildsDirectory(
                        worktree.codebase.agent,
                      )
                        ? managedDerivedDataRoot(
                            effectiveBuildsDirectory(worktree.codebase.agent)!,
                          )
                        : null,
                    }
                  : {}),
              },
            }
          : {}),
        folder: worktree.folder,
        gitDirectory: worktree.gitDirectory,
        expectedOrigin: worktree.codebase.repository.canonicalOrigin,
        branch:
          input.expectedBranch === undefined
            ? worktree.branch
            : input.expectedBranch,
        defaultBranch: worktree.codebase.defaultBranch,
        deleteRemoteBranch: input.deleteRemoteBranch,
        requireClean: input.requireClean ?? false,
        expectedHeadSha:
          input.requireClean === true
            ? (input.expectedHeadSha ?? worktree.headSha)
            : null,
      },
      idempotencyKey: `worktree:delete:${input.requestId}:${worktree.id}`,
      timeoutSeconds: 600,
    });
  }

  async inspect(id: string, requestId: string) {
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_INSPECT_JOB_KIND,
      true,
    );
    const job = await this.createSerializedCodebaseJob({
      resourceScheduling: capabilities(worktree.codebase.agent).includes(
        OPERATION_RESOURCES_CAPABILITY,
      ),
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_INSPECT_JOB_KIND,
      payload: this.payload(worktree),
      idempotencyKey: `worktree:inspect:${requestId}:${id}`,
      timeoutSeconds: 30,
      visibility: "SYSTEM",
    });
    try {
      const completed = await this.waitForJob(job.id);
      const detail = resultObject(completed).detail;
      if (!detail || typeof detail !== "object") {
        throw new Error("Invalid worktree detail");
      }
      const normalized = detail as Record<string, unknown>;
      const changes = Array.isArray(normalized.changes)
        ? normalized.changes.map((change) =>
            change && typeof change === "object" && !Array.isArray(change)
              ? {
                  ...(change as Record<string, unknown>),
                  changeType:
                    typeof (change as Record<string, unknown>).changeType ===
                    "string"
                      ? (change as Record<string, unknown>).changeType
                      : "MODIFIED",
                }
              : change,
          )
        : [];
      const result = {
        ...normalized,
        changes,
        branchChanges: Array.isArray(normalized.branchChanges)
          ? normalized.branchChanges
          : [],
        branchChangesTruncated: normalized.branchChangesTruncated === true,
      };
      if (this.workflowEvents) {
        const conflicts = changes.filter(
          (change) =>
            change &&
            typeof change === "object" &&
            !Array.isArray(change) &&
            (change as Record<string, unknown>).conflicted === true,
        );
        const sessionData = mergeSessionData(
          await this.workflowSessionDataForWorktree(worktree.id),
          {
            repo: {
              id: worktree.codebase.repository.id,
              name: worktree.codebase.repository.name,
              url: worktree.codebase.repository.displayOrigin,
              canonicalOrigin: worktree.codebase.repository.canonicalOrigin,
              displayOrigin: worktree.codebase.repository.displayOrigin,
              defaultBranch: worktree.codebase.defaultBranch,
            },
            codebase: {
              id: worktree.codebase.id,
              folder: worktree.codebase.folder,
              agentId: worktree.codebase.agentId,
            },
            worktree: {
              id: worktree.id,
              path: worktree.folder,
              branch: worktree.branch,
              headSha: worktree.headSha,
              conflicted: conflicts.length > 0,
              conflicts,
            },
          },
        );
        await this.workflowEvents.record({
          kind: "WORKTREE_CONFLICT",
          subjectKey: worktree.id,
          dedupeKey: `worktree-conflict:${worktree.id}:${requestId}`,
          payload: {
            ...sessionData,
            sessionData,
            cursorValue: conflicts.length
              ? conflicts.map((change) =>
                  String((change as Record<string, unknown>).path ?? ""),
                )
              : [],
          },
        });
      }
      return result;
    } finally {
      const prisma = await getPrismaClient();
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async inspectDiff(
    id: string,
    input: {
      scope: WorktreeDiffScope;
      path?: string | null;
      previousPath?: string | null;
      commitSha?: string | null;
    },
    requestId: string,
  ) {
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_DIFF_JOB_KIND,
      true,
    );
    const identity = this.payload(worktree);
    if (!identity.baseBranch) throw new Error("A base branch is required");
    const payload = {
      ...identity,
      baseBranch: identity.baseBranch,
      scope: input.scope,
      path: input.path ?? null,
      previousPath: input.previousPath ?? null,
      commitSha: input.commitSha ?? null,
      uploadId: null,
      side: null,
    };
    const key = JSON.stringify([
      worktree.codebase.agentId,
      worktree.id,
      worktree.branch,
      worktree.headSha,
      worktree.codeStateHash,
      payload,
    ]);
    return this.coalesceInspection(this.diffInspections, key, async () => {
      const job = await this.createSerializedCodebaseJob({
        resourceScheduling: capabilities(worktree.codebase.agent).includes(
          OPERATION_RESOURCES_CAPABILITY,
        ),
        agentId: worktree.codebase.agentId,
        codebaseId: worktree.codebaseId,
        worktreeId: worktree.id,
        kind: WORKTREE_DIFF_JOB_KIND,
        payload,
        idempotencyKey: `worktree:diff:${requestId}:${id}`,
        timeoutSeconds: 30,
        visibility: "SYSTEM",
      });
      try {
        const completed = await this.waitForJob(job.id);
        const diff = resultObject(completed).diff;
        if (!diff || typeof diff !== "object") {
          throw new Error("Invalid worktree diff result");
        }
        return diff;
      } finally {
        const prisma = await getPrismaClient();
        await prisma.agentJob.deleteMany({
          where: {
            AND: [SETTLED_AGENT_JOB_WHERE],
            id: job.id,
            visibility: "SYSTEM",
          },
        });
      }
    });
  }

  async prepareDiffAsset(
    id: string,
    input: {
      scope: WorktreeDiffScope;
      path: string;
      previousPath?: string | null;
      commitSha?: string | null;
      side: "BEFORE" | "AFTER";
    },
    uploadId: string,
  ): Promise<void> {
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_DIFF_ASSET_JOB_KIND,
      true,
    );
    const identity = this.payload(worktree);
    if (!identity.baseBranch) throw new Error("A base branch is required");
    const job = await this.createSerializedCodebaseJob({
      resourceScheduling: capabilities(worktree.codebase.agent).includes(
        OPERATION_RESOURCES_CAPABILITY,
      ),
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_DIFF_ASSET_JOB_KIND,
      payload: {
        ...identity,
        baseBranch: identity.baseBranch,
        scope: input.scope,
        path: input.path,
        previousPath: input.previousPath ?? null,
        commitSha: input.commitSha ?? null,
        uploadId,
        side: input.side,
      },
      idempotencyKey: `worktree:diff-asset:${uploadId}:${id}`,
      timeoutSeconds: 60,
      visibility: "SYSTEM",
    });
    try {
      resultObject(await this.waitForJob(job.id));
    } finally {
      const prisma = await getPrismaClient();
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async diffAssetAgentId(id: string): Promise<string | null> {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id },
      select: { codebase: { select: { agentId: true } } },
    });
    return worktree?.codebase.agentId ?? null;
  }

  async runOperation(
    id: string,
    operation: WorktreeOperation,
    requestId: string,
    forcePreparations = false,
    options?: {
      expectedBranch?: string | null;
      pipelineRepairAttemptId?: string;
    },
  ) {
    const { expectedBranch, pipelineRepairAttemptId } = options ?? {};
    if (!WORKTREE_OPERATIONS.includes(operation))
      throw new Error("Unknown worktree operation");
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_OPERATION_JOB_KIND,
      operation === "OPEN_EDITOR",
    );
    if (operation === "PUBLISH") {
      if (
        !capabilities(worktree.codebase.agent).includes(
          WORKTREE_PUBLISH_CAPABILITY,
        )
      )
        throw new Error("Agent must be updated to publish a branch");
      if (
        !worktree.branch ||
        (expectedBranch != null && worktree.branch !== expectedBranch)
      )
        throw new Error("The worktree branch changed after selection");
    }
    const settings = await this.settings();
    const preparations = worktree.codebase.repository.preparations ?? [];
    if (
      preparations.length > 0 &&
      !capabilities(worktree.codebase.agent).includes(
        WORKTREE_PREPARATION_JOB_KIND,
      )
    ) {
      throw new Error("Agent must be updated to use repository preparations");
    }
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_OPERATION_JOB_KIND,
      payload: {
        ...this.payload(worktree),
        operation,
        ...(operation === "PUBLISH" ? { expectedBranch: worktree.branch } : {}),
        forcePreparations,
        preparations: preparations.map(preparationPayload),
        ...(operation === "OPEN_EDITOR"
          ? { editorVariant: settings.editorVariant }
          : {}),
      },
      idempotencyKey: `worktree:operation:${requestId}:${id}`,
      timeoutSeconds: operation === "OPEN_EDITOR" ? 30 : 600,
      ...(pipelineRepairAttemptId ? { pipelineRepairAttemptId } : {}),
    });
  }

  async commitWorktree(input: {
    worktreeId: string;
    message: string;
    signed?: boolean | null;
    stageAll?: boolean | null;
    paths?: string[] | null;
    requestId: string;
    pipelineRepairAttemptId?: string;
  }) {
    if (!input.requestId.trim()) throw new Error("requestId is required");
    if (!input.message.trim()) throw new Error("Commit message is required");
    const stageAll = input.stageAll !== false;
    const paths = input.paths ?? [];
    if (!stageAll && paths.length === 0) {
      throw new Error("A partial commit requires at least one path");
    }
    const worktree = await this.requireRunnable(
      input.worktreeId,
      WORKTREE_COMMIT_JOB_KIND,
    );
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_COMMIT_JOB_KIND,
      payload: {
        ...this.payload(worktree),
        message: input.message,
        signed: input.signed ?? null,
        stageAll,
        paths,
      },
      idempotencyKey: `worktree:commit:${input.requestId}:${input.worktreeId}`,
      timeoutSeconds: 120,
      ...(input.pipelineRepairAttemptId
        ? { pipelineRepairAttemptId: input.pipelineRepairAttemptId }
        : {}),
    });
  }

  async createAutoSyncJob(
    id: string,
    phase: WorktreeAutoSyncPhase,
    expectedBranch: string,
    requestId: string,
    forcePreparations = false,
    expectedIdentity?: {
      codebaseId: string;
      agentId: string;
      folder: string;
      gitDirectory: string;
      baseBranch?: string;
      expectedOrigin: string;
    },
    mergeGuard?: WorktreeMergeSyncGuard,
  ) {
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_AUTO_SYNC_JOB_KIND,
    );
    if (
      !capabilities(worktree.codebase.agent).includes(
        OPERATION_RESOURCES_CAPABILITY,
      )
    ) {
      const prisma = await getPrismaClient();
      const activeBuild = await prisma.agentJob.findFirst({
        where: {
          codebaseId: worktree.codebaseId,
          kind: IOS_BUILD_JOB_KIND,
          status: { in: ACTIVE_STATUSES },
        },
      });
      if (activeBuild)
        throw new CodebaseBusyError(
          "A build is active for this codebase; update the agent for worktree-scoped concurrency",
        );
    }
    if (isDefaultWorktreeBranch(worktree))
      throw new Error("Default branches cannot use Auto Sync");
    const payload = this.payload(worktree);
    if (
      mergeGuard &&
      !capabilities(worktree.codebase.agent).includes(
        phase === "FINALIZE"
          ? WORKTREE_REVIEWED_SYNC_FINALIZE_CAPABILITY
          : WORKTREE_REVIEWED_SYNC_CAPABILITY,
      )
    )
      throw new Error("Update the agent to use Auto Merge branch syncing");
    if (
      expectedIdentity &&
      (worktree.branch !== expectedBranch ||
        worktree.codebaseId !== expectedIdentity.codebaseId ||
        worktree.codebase.agentId !== expectedIdentity.agentId ||
        payload.folder !== expectedIdentity.folder ||
        payload.gitDirectory !== expectedIdentity.gitDirectory ||
        (expectedIdentity.baseBranch !== undefined &&
          payload.baseBranch !== expectedIdentity.baseBranch) ||
        payload.expectedOrigin !== expectedIdentity.expectedOrigin)
    )
      throw new Error("Worktree changed before Bulk Sync could be dispatched");
    if (!payload.baseBranch && !mergeGuard)
      throw new Error("Auto Sync requires a base branch");
    if (
      (worktree.codebase.repository.preparations?.length ?? 0) > 0 &&
      !capabilities(worktree.codebase.agent).includes(
        WORKTREE_PREPARATION_JOB_KIND,
      )
    ) {
      throw new Error("Agent must be updated to use repository preparations");
    }
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_AUTO_SYNC_JOB_KIND,
      payload: {
        ...payload,
        expectedBranch,
        baseBranch: mergeGuard?.targetBranch ?? payload.baseBranch,
        ...(mergeGuard ? { mergeGuard } : {}),
        phase,
        forcePreparations,
        preparations: (worktree.codebase.repository.preparations ?? []).map(
          preparationPayload,
        ),
      },
      idempotencyKey: `worktree:auto-sync:${phase.toLowerCase()}:${requestId}:${id}`,
      timeoutSeconds: 600,
    });
  }

  publishAutomationChange(
    worktreeId: string | null,
    codebaseId: string | null = null,
  ): void {
    this.publish(worktreeId, codebaseId);
  }

  async refreshGitState(id: string, requestId: string) {
    if (!requestId.trim()) throw new Error("requestId is required");
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_GIT_INSPECT_JOB_KIND,
      true,
    );
    const job = await this.createSerializedCodebaseJob({
      resourceScheduling: capabilities(worktree.codebase.agent).includes(
        OPERATION_RESOURCES_CAPABILITY,
      ),
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_GIT_INSPECT_JOB_KIND,
      payload: {
        action: "REFRESH",
        codebaseId: worktree.codebaseId,
        folder: worktree.folder,
        gitDirectory: worktree.gitDirectory,
        expectedOrigin: worktree.codebase.repository.canonicalOrigin,
      },
      idempotencyKey: `worktree:git:refresh:${requestId}:${id}`,
      timeoutSeconds: 30,
      visibility: "SYSTEM",
    });
    try {
      const completed = await this.waitForJob(job.id);
      return parseWorktreeRefreshState(resultObject(completed).state);
    } finally {
      const prisma = await getPrismaClient();
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async inspectGitState(id: string, requestId: string) {
    if (!requestId.trim()) throw new Error("requestId is required");
    const worktree = await this.requireRunnable(
      id,
      WORKTREE_GIT_INSPECT_JOB_KIND,
      true,
    );
    const key = JSON.stringify([
      worktree.codebase.agentId,
      worktree.id,
      worktree.branch,
      worktree.headSha,
      worktree.codeStateHash,
      this.payload(worktree),
    ]);
    return this.coalesceInspection(this.gitStateInspections, key, async () => {
      const job = await this.createSerializedCodebaseJob({
        resourceScheduling: capabilities(worktree.codebase.agent).includes(
          OPERATION_RESOURCES_CAPABILITY,
        ),
        agentId: worktree.codebase.agentId,
        codebaseId: worktree.codebaseId,
        worktreeId: worktree.id,
        kind: WORKTREE_GIT_INSPECT_JOB_KIND,
        payload: {
          action: "STATE",
          codebaseId: worktree.codebaseId,
          folder: worktree.folder,
          gitDirectory: worktree.gitDirectory,
          expectedOrigin: worktree.codebase.repository.canonicalOrigin,
        },
        idempotencyKey: `worktree:git:state:${requestId}:${id}`,
        timeoutSeconds: 30,
        visibility: "SYSTEM",
      });
      try {
        const completed = await this.waitForJob(job.id);
        return parseCodebaseGitState(resultObject(completed).state);
      } finally {
        const prisma = await getPrismaClient();
        await prisma.agentJob.deleteMany({
          where: {
            AND: [SETTLED_AGENT_JOB_WHERE],
            id: job.id,
            visibility: "SYSTEM",
          },
        });
      }
    });
  }

  /** Share active reads; the owner alone creates and cleans up the agent job. */
  private coalesceInspection<T>(
    inspections: Map<string, Promise<T>>,
    key: string,
    inspect: () => Promise<T>,
  ): Promise<T> {
    const existing = inspections.get(key);
    if (existing) return existing;
    const pending = inspect().finally(() => {
      if (inspections.get(key) === pending) inspections.delete(key);
    });
    inspections.set(key, pending);
    return pending;
  }

  async postMergeSwitch(
    input: WorktreePostMergeSwitchPayload & {
      worktreeId: string;
      requestId: string;
    },
  ) {
    if (!input.requestId.trim()) throw new Error("requestId is required");
    const { worktreeId, requestId, ...value } = input;
    const payload = worktreePostMergeSwitchJobPayload(value);
    const worktree = await this.requireRunnable(
      worktreeId,
      WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
    );
    if (
      !worktree.primary ||
      worktree.codebaseId !== payload.codebaseId ||
      worktree.folder !== payload.folder ||
      worktree.gitDirectory !== payload.gitDirectory ||
      worktree.codebase.repository.canonicalOrigin !== payload.expectedOrigin
    )
      throw new Error(
        "The linked primary worktree identity changed after merge.",
      );
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId,
      kind: WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
      payload,
      idempotencyKey: `worktree:post-merge-switch:${requestId}:${worktreeId}`,
      timeoutSeconds: 180,
    });
  }

  async runGitOperation(input: {
    worktreeId: string;
    operation: WorktreeGitOperation;
    branch?: string | null;
    stashOid?: string | null;
    stashChanges?: boolean | null;
    requestId: string;
  }) {
    if (!input.requestId.trim()) throw new Error("requestId is required");
    if (!WORKTREE_GIT_OPERATIONS.includes(input.operation)) {
      throw new Error("Unknown worktree Git operation");
    }
    const worktree = await this.requireRunnable(
      input.worktreeId,
      WORKTREE_GIT_OPERATION_JOB_KIND,
    );
    return this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: WORKTREE_GIT_OPERATION_JOB_KIND,
      payload: {
        codebaseId: worktree.codebaseId,
        folder: worktree.folder,
        gitDirectory: worktree.gitDirectory,
        expectedOrigin: worktree.codebase.repository.canonicalOrigin,
        baseBranch:
          worktree.baseBranchOverride ??
          worktree.codebase.defaultBranch ??
          null,
        defaultBranch: worktree.codebase.defaultBranch,
        operation: input.operation,
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.stashOid ? { stashOid: input.stashOid } : {}),
        ...(input.operation === "SWITCH_BRANCH"
          ? { stashChanges: Boolean(input.stashChanges) }
          : {}),
      },
      idempotencyKey: `worktree:git:${input.operation}:${input.requestId}:${input.worktreeId}`,
      timeoutSeconds: input.operation === "PULL_BRANCH" ? 300 : 60,
    });
  }

  private payload(worktree: WorktreePayloadSource) {
    return {
      codebaseId: worktree.codebaseId,
      folder: worktree.folder,
      gitDirectory: worktree.gitDirectory,
      expectedOrigin: worktree.codebase.repository.canonicalOrigin,
      baseBranch:
        worktree.baseBranchOverride ?? worktree.codebase.defaultBranch ?? null,
    };
  }

  /**
   * Creates a job that only reads the codebase, holding until the single active
   * job slot frees up rather than failing the moment someone else holds it.
   *
   * Read-only work — diffs and inspections — used to collide with whatever the
   * UI happened to be polling at that instant, so a sub-second status refresh
   * could fail a whole workflow run. Waiting for the current job to finish costs
   * nothing and removes the race; callers still get {@link CodebaseBusyError}
   * once the budget runs out, and can hold longer if they are able to.
   */
  private async createSerializedCodebaseJob(
    input: Parameters<AgentControlService["createJob"]>[0] & {
      codebaseId: string;
      resourceScheduling?: boolean;
    },
  ) {
    if (input.resourceScheduling) return this.agentControl.createJob(input);
    const prisma = await getPrismaClient();
    const deadline = Date.now() + INTERACTIVE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const active = await prisma.agentJob.findFirst({
        where: {
          codebaseId: input.codebaseId,
          ...ACTIVE_CODEBASE_BLOCKING_JOB_WHERE,
        },
        select: { id: true, idempotencyKey: true, kind: true },
      });
      if (active) {
        if (active.idempotencyKey === input.idempotencyKey) {
          return this.agentControl.createJob(input);
        }
        await this.waitForCodebaseJob(active.id, deadline);
        continue;
      }
      try {
        return await this.agentControl.createJob(input);
      } catch (error) {
        if (!isActiveCodebaseJobConflict(error)) throw error;
      }
    }
    throw new CodebaseBusyError();
  }

  private async waitForCodebaseJob(jobId: string, deadline: number) {
    const events = agentEventBus.iterate(agentJobChangedTopic(jobId));
    let nextEvent = events.next();
    try {
      while (true) {
        const job = await this.agentControl.getJob(jobId);
        if (!job || !ACTIVE_STATUSES.includes(job.status)) return;
        if (Date.now() >= deadline) throw new CodebaseBusyError();
        // Events are process-local; re-read persisted status if a notification
        // is missed or completion was handled by another server process.
        if (await waitForJobUpdate(nextEvent, deadline))
          nextEvent = events.next();
      }
    } finally {
      await events.return?.();
    }
  }

  private async requireRunnable(
    id: string,
    capability: string,
    allowBusy = false,
  ) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id },
      include: {
        codebase: {
          include: {
            agent: true,
            repository: { include: { preparations: true } },
          },
        },
      },
    });
    if (
      !worktree ||
      worktree.missingAt ||
      worktree.availability !== "AVAILABLE"
    ) {
      throw new Error("Worktree is unavailable");
    }
    if (!online(worktree.codebase.agent)) throw new Error("Agent is offline");
    if (!capabilities(worktree.codebase.agent).includes(capability)) {
      throw new Error("Agent must be updated to use worktrees");
    }
    if (!allowBusy) await this.requireIdleLegacyCodebase(worktree.codebase);
    return worktree;
  }

  private async requireIdleLegacyCodebase({
    id,
    agent,
  }: Pick<RunnableCodebase, "id" | "agent">) {
    if (capabilities(agent).includes(OPERATION_RESOURCES_CAPABILITY)) return;
    const prisma = await getPrismaClient();
    const [active, activeMove] = await Promise.all([
      prisma.agentJob.findFirst({
        where: { codebaseId: id, ...ACTIVE_CODEBASE_BLOCKING_JOB_WHERE },
      }),
      prisma.worktreeMove.findFirst({
        where: {
          status: { in: ACTIVE_MOVE_STATUSES },
          OR: [{ sourceCodebaseId: id }, { targetCodebaseId: id }],
        },
      }),
    ]);
    if (active || activeMove) throw new CodebaseBusyError();
  }

  private async requireRunnableCodebase(
    id: string,
    capability = WORKTREE_BRANCH_JOB_KIND,
  ): Promise<RunnableCodebase> {
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id },
      include: {
        agent: true,
        repository: { include: { preparations: true } },
      },
    });
    if (!codebase || codebase.availability !== "AVAILABLE") {
      throw new Error("Codebase is unavailable");
    }
    if (!online(codebase.agent)) throw new Error("Agent is offline");
    if (!capabilities(codebase.agent).includes(capability)) {
      throw new Error("Agent must be updated to create or change worktrees");
    }
    if (
      (codebase.repository.preparations?.length ?? 0) > 0 &&
      !capabilities(codebase.agent).includes(WORKTREE_PREPARATION_JOB_KIND)
    ) {
      throw new Error("Agent must be updated to apply repository preparations");
    }
    if (capabilities(codebase.agent).includes(OPERATION_RESOURCES_CAPABILITY))
      return codebase;
    const [active, activeMove] = await Promise.all([
      prisma.agentJob.findFirst({
        where: { codebaseId: id, ...ACTIVE_CODEBASE_BLOCKING_JOB_WHERE },
      }),
      prisma.worktreeMove.findFirst({
        where: {
          status: { in: ACTIVE_MOVE_STATUSES },
          OR: [{ sourceCodebaseId: id }, { targetCodebaseId: id }],
        },
      }),
    ]);
    if (active || activeMove) throw new CodebaseBusyError();
    return codebase;
  }

  async purge(id: string) {
    const prisma = await getPrismaClient();
    const removed = await prisma.worktree.deleteMany({
      where: { id, missingAt: { not: null } },
    });
    if (removed.count) this.publish(id, null);
    return removed.count > 0;
  }

  async purgeAll() {
    const prisma = await getPrismaClient();
    const removed = await prisma.worktree.deleteMany({
      where: { missingAt: { not: null } },
    });
    if (removed.count) this.publish(null, null);
    return removed.count;
  }

  subscribe() {
    return agentEventBus.iterate(WORKTREE_CHANGED_TOPIC);
  }

  async *subscribeInspection(worktreeId: string) {
    const events = agentEventBus.iterate<{
      worktreeInspectionChanged: {
        worktreeId: string;
        hasStagedChanges?: boolean;
        hasUnstagedChanges?: boolean;
        observedAt: string;
      };
    }>(worktreeInspectionTopic(worktreeId));
    let acquired = false;
    try {
      await this.acquireWatch(worktreeId);
      acquired = true;
      for await (const event of events) yield event;
    } finally {
      await events.return?.();
      if (acquired) await this.releaseWatch(worktreeId);
    }
  }

  private async acquireWatch(worktreeId: string) {
    const current = this.watchDemand.get(worktreeId);
    if (current) {
      current.subscribers += 1;
      await current.started;
      return;
    }
    const worktree = await this.requireRunnable(
      worktreeId,
      WORKTREE_WATCH_JOB_KIND,
      true,
    );
    const watchId = randomUUID();
    const payload = this.payload(worktree);
    const demand = {
      subscribers: 1,
      watchId,
      agentId: worktree.codebase.agentId,
      worktreeId: worktree.id,
      codebaseId: worktree.codebaseId,
      payload,
      started: Promise.resolve(),
    } satisfies WorktreeWatchDemand;
    demand.started = this.runWatchAction(demand, "START");
    this.watchDemand.set(worktreeId, demand);
    try {
      await demand.started;
    } catch (error) {
      if (this.watchDemand.get(worktreeId) === demand) {
        this.watchDemand.delete(worktreeId);
      }
      throw error;
    }
  }

  private async releaseWatch(worktreeId: string) {
    const demand = this.watchDemand.get(worktreeId);
    if (!demand) return;
    demand.subscribers -= 1;
    if (demand.subscribers > 0) return;
    this.watchDemand.delete(worktreeId);
    try {
      await demand.started;
      await this.runWatchAction(demand, "STOP");
    } catch (error) {
      console.error(
        "Could not stop worktree watcher:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  private async runWatchAction(
    demand: WorktreeWatchDemand,
    action: "START" | "STOP",
  ) {
    const job = await this.agentControl.createJob({
      agentId: demand.agentId,
      worktreeId: demand.worktreeId,
      kind: WORKTREE_WATCH_JOB_KIND,
      payload: { ...demand.payload, action, watchId: demand.watchId },
      idempotencyKey: `worktree:watch:${action}:${demand.watchId}`,
      timeoutSeconds: 30,
      visibility: "SYSTEM",
    });
    try {
      resultObject(await this.waitForJob(job.id));
    } finally {
      const prisma = await getPrismaClient();
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async refreshBaseBranchWatch(worktreeId: string, codebaseId: string) {
    this.publish(worktreeId, codebaseId);
    await this.restartWatch(worktreeId);
  }

  private async restartWatch(worktreeId: string) {
    const previous = this.watchDemand.get(worktreeId);
    if (!previous) return;
    try {
      await previous.started;
      if (this.watchDemand.get(worktreeId) !== previous) return;
      await this.runWatchAction(previous, "STOP");
      if (this.watchDemand.get(worktreeId) !== previous) return;
      const worktree = await this.requireRunnable(
        worktreeId,
        WORKTREE_WATCH_JOB_KIND,
        true,
      );
      const demand = {
        subscribers: previous.subscribers,
        watchId: randomUUID(),
        agentId: worktree.codebase.agentId,
        worktreeId: worktree.id,
        codebaseId: worktree.codebaseId,
        payload: this.payload(worktree),
        started: Promise.resolve(),
      } satisfies WorktreeWatchDemand;
      demand.started = this.runWatchAction(demand, "START");
      this.watchDemand.set(worktreeId, demand);
      await demand.started;
    } catch (error) {
      console.error(
        "Could not restart worktree watcher:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  private publish(worktreeId: string | null, codebaseId: string | null) {
    this.autoBuilds?.requestReconcile();
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
    agentEventBus.publish(WORKTREE_CHANGED_TOPIC, {
      worktreeOverviewChanged: { worktreeId, codebaseId },
    });
  }

  private moveIdFromJob(job: { payloadJson: string }): string {
    const payload: unknown = JSON.parse(job.payloadJson);
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      typeof (payload as Record<string, unknown>).moveId !== "string"
    ) {
      throw new Error("Move job is missing its workflow identifier");
    }
    return String((payload as Record<string, unknown>).moveId);
  }

  private async failMove(id: string, expectedStatus: string, error: string) {
    const prisma = await getPrismaClient();
    const updated = await prisma.worktreeMove.updateMany({
      where: { id, status: expectedStatus },
      data: { status: "FAILED", error, finishedAt: new Date() },
    });
    if (updated.count) this.publish(null, null);
  }

  private async releaseFinishedMoveResources(id: string) {
    const prisma = await getPrismaClient();
    const move = await prisma.worktreeMove.findUnique({ where: { id } });
    if (move?.operationHolderId && !ACTIVE_MOVE_STATUSES.includes(move.status))
      await releaseOperation("WORKTREE_MOVE", move.id, move.id);
  }

  private async createMoveCheckoutJob(
    move: {
      id: string;
      targetCodebaseId: string;
      targetWorktreeId: string | null;
      destinationMode: string;
      branch: string;
      headSha: string;
      baseBranch: string;
    },
    stashOnFailure: boolean,
  ) {
    const prisma = await getPrismaClient();
    const target = await prisma.codebase.findUnique({
      where: { id: move.targetCodebaseId },
      include: {
        agent: true,
        repository: { include: { preparations: true } },
      },
    });
    if (!target) throw new Error("Destination codebase no longer exists");
    if (!online(target.agent)) throw new Error("Destination agent is offline");
    if (!capabilities(target.agent).includes(WORKTREE_MOVE_CHECKOUT_JOB_KIND)) {
      throw new Error("Destination agent must be updated to move worktrees");
    }
    if (
      (target.repository.preparations?.length ?? 0) > 0 &&
      !capabilities(target.agent).includes(WORKTREE_PREPARATION_JOB_KIND)
    ) {
      throw new Error(
        "Destination agent must be updated to apply preparations",
      );
    }
    const targetWorktree = move.targetWorktreeId
      ? await prisma.worktree.findFirst({
          where: {
            id: move.targetWorktreeId,
            codebaseId: target.id,
            missingAt: null,
            availability: "AVAILABLE",
          },
        })
      : null;
    if (move.destinationMode === "EXISTING" && !targetWorktree) {
      throw new Error("Destination worktree is no longer available");
    }
    return this.agentControl.createJob({
      agentId: target.agentId,
      codebaseId: target.id,
      worktreeId: targetWorktree?.id ?? null,
      kind: WORKTREE_MOVE_CHECKOUT_JOB_KIND,
      payload: {
        moveId: move.id,
        codebaseId: target.id,
        rootFolder: target.folder,
        folder: targetWorktree?.folder ?? null,
        gitDirectory: targetWorktree?.gitDirectory ?? null,
        expectedOrigin: target.repository.canonicalOrigin,
        branch: move.branch,
        expectedHeadSha: move.headSha,
        baseBranch: move.baseBranch,
        mode: move.destinationMode,
        stashOnFailure,
        preparations: (target.repository.preparations ?? []).map(
          preparationPayload,
        ),
      },
      idempotencyKey: `worktree:move:checkout:${move.id}:${
        stashOnFailure ? "stash" : "initial"
      }`,
      timeoutSeconds: 600,
    });
  }

  private async advanceMoveAfterPush(job: {
    id: string;
    payloadJson: string;
    status: string;
    resultJson: string | null;
    error: string | null;
  }) {
    const moveId = this.moveIdFromJob(job);
    const prisma = await getPrismaClient();
    const move = await prisma.worktreeMove.findUnique({
      where: { id: moveId },
    });
    if (
      !move ||
      move.status !== "PUSHING" ||
      (move.sourceJobId && move.sourceJobId !== job.id)
    ) {
      return;
    }
    if (job.status !== "SUCCEEDED") {
      await this.failMove(
        move.id,
        "PUSHING",
        job.error || "Could not push the source branch",
      );
      return;
    }
    const result = resultObject(job);
    if (result.headSha !== move.headSha || result.branch !== move.branch) {
      await this.failMove(
        move.id,
        "PUSHING",
        "The source push returned an unexpected branch",
      );
      return;
    }
    try {
      const checkout = await this.createMoveCheckoutJob(move, false);
      await prisma.worktreeMove.updateMany({
        where: { id: move.id, status: "PUSHING" },
        data: { status: "CHECKING_OUT", targetJobId: checkout.id },
      });
      this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
    } catch (error) {
      await this.failMove(
        move.id,
        "PUSHING",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async projectMoveDestination(
    move: {
      id: string;
      operationHolderId?: string | null;
      targetCodebaseId: string;
      targetWorktreeId: string | null;
      baseBranch: string;
    },
    rawWorktree: unknown,
  ) {
    const item = parseWorktreeInventoryItem(rawWorktree);
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id: move.targetCodebaseId },
      select: { localBranchesJson: true, agentId: true },
    });
    if (!codebase) throw new Error("Destination codebase no longer exists");
    const branches = new Set(parseBranches(codebase.localBranchesJson));
    if (item.branch) branches.add(item.branch);
    let targetWorktreeId = move.targetWorktreeId;
    let notification: NotificationRecord | null = null;
    await prisma.$transaction(async (transaction) => {
      await transaction.codebase.update({
        where: { id: move.targetCodebaseId },
        data: {
          ...(move.operationHolderId
            ? { worktreeInventoryObservedAt: new Date() }
            : {}),
          localBranchesJson: JSON.stringify(
            [...branches].sort((first, second) => first.localeCompare(second)),
          ),
        },
      });
      if (targetWorktreeId) {
        const updated = await transaction.worktree.updateMany({
          where: {
            id: targetWorktreeId,
            codebaseId: move.targetCodebaseId,
          },
          data: {
            ...this.inventoryData(item),
            gitDirectory: item.gitDirectory,
            baseBranchOverride: move.baseBranch,
            missingAt: null,
          },
        });
        if (updated.count !== 1) {
          throw new Error("Destination worktree no longer exists");
        }
      } else {
        const projected = await transaction.worktree.upsert({
          where: {
            codebaseId_gitDirectory: {
              codebaseId: move.targetCodebaseId,
              gitDirectory: item.gitDirectory,
            },
          },
          create: {
            id: randomUUID(),
            codebaseId: move.targetCodebaseId,
            gitDirectory: item.gitDirectory,
            ...this.inventoryData(item),
            baseBranchOverride: move.baseBranch,
          },
          update: {
            ...this.inventoryData(item),
            baseBranchOverride: move.baseBranch,
            missingAt: null,
          },
        });
        targetWorktreeId = projected.id;
        notification = await this.worktreeCreatedNotification(
          transaction,
          projected.id,
          item,
          projected.highlightColor,
        );
      }
      if (move.operationHolderId) {
        const resource = worktreeOperationResource(
          {
            gitDirectory: item.gitDirectory,
            codebaseId: move.targetCodebaseId,
          },
          codebase.agentId,
          "WRITE",
        );
        const known = await transaction.operationResource.findFirst({
          where: { holderId: move.operationHolderId, key: resource.key },
        });
        if (!known)
          await transaction.operationResource.create({
            data: {
              id: randomUUID(),
              holderId: move.operationHolderId,
              ...resource,
            },
          });
        const pathKey = `${codebase.agentId}:path:${item.folder}`;
        const knownPath = await transaction.operationResource.findFirst({
          where: {
            holderId: move.operationHolderId,
            kind: "PATH",
            key: pathKey,
          },
        });
        if (!knownPath)
          await transaction.operationResource.create({
            data: {
              id: randomUUID(),
              holderId: move.operationHolderId,
              kind: "PATH",
              key: pathKey,
              path: item.folder,
              mode: "WRITE",
              agentId: codebase.agentId,
              codebaseId: move.targetCodebaseId,
            },
          });
      }
      await transaction.worktreeMove.update({
        where: { id: move.id },
        data: { targetWorktreeId },
      });
    });
    this.notifications?.created(notification);
    this.publish(targetWorktreeId ?? null, move.targetCodebaseId);
    await this.skillsService?.requestAutoReconcile();
    return targetWorktreeId!;
  }

  private async scheduleMoveCleanup(moveId: string) {
    const prisma = await getPrismaClient();
    const move = await prisma.worktreeMove.findUniqueOrThrow({
      where: { id: moveId },
    });
    const source = await prisma.worktree.findUnique({
      where: { id: move.sourceWorktreeId },
      include: { codebase: { include: { agent: true, repository: true } } },
    });
    if (!source || source.missingAt || source.primary) {
      await prisma.worktreeMove.update({
        where: { id: move.id },
        data: {
          status: "SUCCEEDED_WITH_WARNING",
          warning:
            "Destination is ready, but the source worktree could not be removed",
          finishedAt: new Date(),
        },
      });
      this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
      return;
    }
    try {
      const cleanup = await this.agentControl.createJob({
        agentId: source.codebase.agentId,
        codebaseId: source.codebaseId,
        worktreeId: source.id,
        kind: WORKTREE_DELETE_JOB_KIND,
        payload: {
          moveId: move.id,
          codebaseId: source.codebaseId,
          rootFolder: source.codebase.folder,
          ...(capabilities(source.codebase.agent).includes(
            WORKTREE_DELETE_BUILD_DATA_CAPABILITY,
          )
            ? {
                derivedData: {
                  mode:
                    source.codebase.agent.derivedDataLocationMode ?? "DEFAULT",
                  path: source.codebase.agent.derivedDataPath ?? null,
                  ...(capabilities(source.codebase.agent).includes(
                    OPERATION_RESOURCES_CAPABILITY,
                  )
                    ? {
                        managedRoot: effectiveBuildsDirectory(
                          source.codebase.agent,
                        )
                          ? managedDerivedDataRoot(
                              effectiveBuildsDirectory(source.codebase.agent)!,
                            )
                          : null,
                      }
                    : {}),
                },
              }
            : {}),
          folder: source.folder,
          gitDirectory: source.gitDirectory,
          expectedOrigin: source.codebase.repository.canonicalOrigin,
          branch: source.branch,
          defaultBranch: source.codebase.defaultBranch,
          deleteRemoteBranch: false,
          requireClean: true,
          expectedHeadSha: move.headSha,
        },
        idempotencyKey: `worktree:move:cleanup:${move.id}`,
        timeoutSeconds: 600,
      });
      await prisma.worktreeMove.updateMany({
        where: {
          id: move.id,
          status: {
            in: ["PUSHING", "CHECKING_OUT", "AWAITING_STASH"],
          },
        },
        data: { status: "CLEANING_UP", cleanupJobId: cleanup.id },
      });
      this.publish(source.id, source.codebaseId);
    } catch (error) {
      await prisma.worktreeMove.update({
        where: { id: move.id },
        data: {
          status: "SUCCEEDED_WITH_WARNING",
          warning: error instanceof Error ? error.message : String(error),
          finishedAt: new Date(),
        },
      });
      this.publish(source.id, source.codebaseId);
    }
  }

  private async advanceMoveAfterCheckout(job: {
    id: string;
    payloadJson: string;
    status: string;
    resultJson: string | null;
    error: string | null;
  }) {
    const moveId = this.moveIdFromJob(job);
    const prisma = await getPrismaClient();
    const move = await prisma.worktreeMove.findUnique({
      where: { id: moveId },
    });
    if (
      !move ||
      !["PUSHING", "CHECKING_OUT", "AWAITING_STASH"].includes(move.status) ||
      (move.targetJobId && move.targetJobId !== job.id)
    ) {
      return;
    }
    if (job.status !== "SUCCEEDED") {
      await this.failMove(
        move.id,
        move.status,
        job.error || "Could not check out the destination branch",
      );
      return;
    }
    const result = resultObject(job);
    if (result.outcome === "NEEDS_STASH") {
      await prisma.worktreeMove.updateMany({
        where: {
          id: move.id,
          status: {
            in: ["PUSHING", "CHECKING_OUT", "AWAITING_STASH"],
          },
        },
        data: {
          status: "AWAITING_STASH",
          error:
            typeof result.message === "string"
              ? result.message
              : "Destination changes block the branch switch",
        },
      });
      this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
      return;
    }
    if (result.outcome !== "CHECKED_OUT" || !result.worktree) {
      await this.failMove(
        move.id,
        move.status,
        "Destination checkout returned an invalid result",
      );
      return;
    }
    const targetWorktreeId = await this.projectMoveDestination(
      move,
      result.worktree,
    );
    await this.projectPreparationResults(targetWorktreeId, job.resultJson!);
    if (move.deleteSource) {
      await this.scheduleMoveCleanup(move.id);
    } else {
      await prisma.worktreeMove.update({
        where: { id: move.id },
        data: { status: "SUCCEEDED", error: null, finishedAt: new Date() },
      });
      this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
    }
  }

  private async projectDeleteOperation(job: {
    id: string;
    payloadJson: string;
    worktreeId: string | null;
    status: string;
    error: string | null;
    resultJson?: string | null;
  }) {
    let cleanupWarnings: string[] = [];
    let deletedAt: Date | null = null;
    try {
      const result = JSON.parse(job.resultJson ?? "{}");
      if (
        typeof result?.deletedAt === "string" &&
        !Number.isNaN(Date.parse(result.deletedAt))
      ) {
        deletedAt = new Date(result.deletedAt);
      }
      if (Array.isArray(result?.buildDataCleanup?.warnings)) {
        cleanupWarnings = result.buildDataCleanup.warnings.filter(
          (warning: unknown): warning is string =>
            typeof warning === "string" && warning.length > 0,
        );
      }
    } catch {
      // Older agents may omit deletion details.
    }
    const payload: unknown = JSON.parse(job.payloadJson);
    const moveId =
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      typeof (payload as Record<string, unknown>).moveId === "string"
        ? String((payload as Record<string, unknown>).moveId)
        : null;
    const prisma = await getPrismaClient();
    // A deletion invalidates older scans without observing other checkouts or
    // branches. Keep their observation timestamp available for delayed jobs.
    const deletionQueries = (worktreeId: string, codebaseId?: string) => [
      ...(deletedAt && codebaseId
        ? [
            prisma.codebase.updateMany({
              where: {
                id: codebaseId,
                OR: [
                  { lastWorktreeDeletedAt: null },
                  { lastWorktreeDeletedAt: { lt: deletedAt } },
                ],
              },
              data: { lastWorktreeDeletedAt: deletedAt },
            }),
          ]
        : []),
      prisma.worktree.deleteMany({ where: { id: worktreeId } }),
    ];
    if (moveId) {
      const move = await prisma.worktreeMove.findUnique({
        where: { id: moveId },
      });
      if (
        !move ||
        !["PUSHING", "CHECKING_OUT", "AWAITING_STASH", "CLEANING_UP"].includes(
          move.status,
        ) ||
        (move.cleanupJobId && move.cleanupJobId !== job.id)
      ) {
        return;
      }
      if (job.status !== "SUCCEEDED") {
        await prisma.worktreeMove.update({
          where: { id: move.id },
          data: {
            status: "SUCCEEDED_WITH_WARNING",
            warning:
              job.error ||
              "Destination is ready, but the source worktree was retained",
            finishedAt: new Date(),
          },
        });
        this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
        return;
      }
      await prisma.$transaction([
        ...deletionQueries(move.sourceWorktreeId, move.sourceCodebaseId),
        prisma.worktreeMove.update({
          where: { id: move.id },
          data: {
            status: cleanupWarnings.length
              ? "SUCCEEDED_WITH_WARNING"
              : "SUCCEEDED",
            warning: cleanupWarnings.length ? cleanupWarnings.join("\n") : null,
            finishedAt: new Date(),
          },
        }),
      ]);
      this.publish(move.sourceWorktreeId, move.sourceCodebaseId);
      return;
    }
    if (job.status !== "SUCCEEDED" || !job.worktreeId) return;
    const worktree = await prisma.worktree.findUnique({
      where: { id: job.worktreeId },
      select: { codebaseId: true, branch: true, highlightColor: true },
    });
    await prisma.$transaction(
      deletionQueries(job.worktreeId, worktree?.codebaseId),
    );
    this.publish(job.worktreeId, worktree?.codebaseId ?? null);
    if (cleanupWarnings.length && this.notifications) {
      try {
        const notification = await prisma.$transaction((transaction) =>
          this.notifications!.recordInTransaction(transaction, {
            dedupeKey: `worktree-cleanup-warning:${job.id}`,
            typeKey: "WORKTREE_CLEANUP_FAILED",
            title: "Worktree deleted; build data cleanup needs attention",
            body: [worktree?.branch, ...cleanupWarnings]
              .filter(Boolean)
              .join(" · ")
              .slice(0, 1_000),
            href: `/dashboard/jobs/${encodeURIComponent(job.id)}`,
            resourceKind: "AGENT_JOB",
            resourceId: job.id,
            highlightColor: worktree?.highlightColor ?? null,
          }),
        );
        this.notifications.created(notification);
      } catch (error) {
        if (process.env.NODE_ENV !== "test")
          console.error("Worktree cleanup warning notification failed:", error);
      }
    }
  }

  private async projectPostMergeSwitch(job: {
    agentId: string;
    codebaseId: string | null;
    worktreeId: string | null;
    payloadJson: string;
    resultJson: string | null;
    status: string;
  }) {
    if (
      !job.codebaseId ||
      !job.worktreeId ||
      job.status !== "SUCCEEDED" ||
      !job.resultJson
    )
      return;
    const payload = worktreePostMergeSwitchJobPayload(
      JSON.parse(job.payloadJson),
    );
    const result = resultObject({ ...job, error: null });
    if (!result.worktree) return;
    const item = parseWorktreeInventoryItem(result.worktree);
    if (
      !item.primary ||
      item.availability !== "AVAILABLE" ||
      item.branch !== payload.branch ||
      item.folder !== payload.folder ||
      item.gitDirectory !== payload.gitDirectory ||
      job.codebaseId !== payload.codebaseId
    )
      return;
    await this.projectOperation(job, { ...payload, agentId: job.agentId });
    const checkedAt = new Date(item.checkedAt);
    const prisma = await getPrismaClient();
    const changed = await prisma.$transaction(async (transaction) => {
      const current = await transaction.worktree.findUnique({
        where: { id: job.worktreeId! },
        include: { codebase: { include: { repository: true } } },
      });
      if (
        !current ||
        !current.primary ||
        current.missingAt ||
        current.codebaseId !== payload.codebaseId ||
        current.folder !== payload.folder ||
        current.gitDirectory !== payload.gitDirectory ||
        current.lastCheckedAt?.getTime() !== checkedAt.getTime() ||
        current.branch !== item.branch ||
        current.headSha !== item.headSha
      )
        return false;
      const codebase = current.codebase;
      if (
        codebase.agentId !== job.agentId ||
        codebase.folder !== payload.folder ||
        codebase.repository.canonicalOrigin !== payload.expectedOrigin
      )
        return false;
      // A targeted result may add its known branch, but must not overwrite a
      // newer checkout observation or full branch inventory.
      const branches = new Set(parseBranches(codebase.localBranchesJson));
      branches.add(payload.branch);
      const updated = await transaction.codebase.updateMany({
        where: {
          id: job.codebaseId!,
          agentId: job.agentId,
          folder: payload.folder,
          repository: { canonicalOrigin: payload.expectedOrigin },
          localBranchesJson: codebase.localBranchesJson,
          AND: [
            {
              OR: [
                { lastCheckedAt: null },
                { lastCheckedAt: { lt: checkedAt } },
              ],
            },
            {
              OR: [
                { worktreeInventoryObservedAt: null },
                { worktreeInventoryObservedAt: { lte: checkedAt } },
              ],
            },
            {
              OR: [
                { localBranchInventoryAttemptedAt: null },
                { localBranchInventoryAttemptedAt: { lte: checkedAt } },
              ],
            },
          ],
        },
        data: {
          branch: item.branch,
          headSha: item.headSha,
          upstream: item.upstream,
          ahead: item.ahead,
          behind: item.behind,
          syncState: item.syncState,
          availability: item.availability,
          statusError: item.error,
          lastCheckedAt: checkedAt,
          localBranchesJson: JSON.stringify(
            [...branches].sort((left, right) => left.localeCompare(right)),
          ),
        },
      });
      return updated.count > 0;
    });
    if (changed) this.publish(job.worktreeId, job.codebaseId);
  }

  private async projectOperation(
    job: {
      worktreeId: string | null;
      resultJson: string | null;
      status: string;
    },
    expected?: WorktreePostMergeSwitchPayload & { agentId: string },
  ) {
    if (!job.worktreeId || !job.resultJson) return;
    await this.projectPreparationResults(job.worktreeId, job.resultJson);
    if (job.status !== "SUCCEEDED") return;
    const result = resultObject({ ...job, error: null });
    if (!result.worktree) return;
    const item = parseWorktreeInventoryItem(result.worktree);
    const prisma = await getPrismaClient();
    const current = await prisma.worktree.findUnique({
      where: { id: job.worktreeId },
    });
    if (!current) return;
    const checkedAt = new Date(item.checkedAt);
    const updated = await prisma.worktree.updateMany({
      where: {
        id: current.id,
        ...(expected
          ? {
              codebaseId: expected.codebaseId,
              folder: expected.folder,
              gitDirectory: expected.gitDirectory,
              primary: true,
              missingAt: null,
              codebase: {
                agentId: expected.agentId,
                folder: expected.folder,
                repository: { canonicalOrigin: expected.expectedOrigin },
              },
            }
          : {}),
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: checkedAt } }],
      },
      data: {
        branch: item.branch,
        headSha: item.headSha,
        upstream: item.upstream,
        ahead: item.ahead,
        behind: item.behind,
        syncState: item.syncState,
        baseAhead: item.baseAhead,
        baseBehind: item.baseBehind,
        hasStagedChanges: item.hasStagedChanges ?? false,
        hasUnstagedChanges: item.hasUnstagedChanges ?? false,
        cleanForAutoBuild: item.cleanForAutoBuild ?? false,
        rebaseInProgress: item.rebaseInProgress ?? false,
        hasConflicts: item.hasConflicts ?? false,
        pushStatus: item.pushStatus ?? "UNKNOWN",
        availability: item.availability,
        statusError: item.error,
        lastCheckedAt: checkedAt,
      },
    });
    if (updated.count > 0) {
      this.publish(current.id, current.codebaseId);
    }
  }

  private async projectBranchOperation(job: {
    codebaseId: string | null;
    worktreeId: string | null;
    resultJson: string | null;
    status: string;
  }) {
    if (!job.codebaseId || job.status !== "SUCCEEDED" || !job.resultJson) {
      return;
    }
    const result = resultObject({ ...job, error: null });
    if (!result.worktree) return;
    if (job.worktreeId && typeof result.renamedFrom === "string") {
      await this.projectBranchRename(
        job.codebaseId,
        job.worktreeId,
        result.renamedFrom,
        parseWorktreeInventoryItem(result.worktree),
      );
      return;
    }
    if (typeof result.baseBranch !== "string") return;
    const baseBranch = result.baseBranch;
    const item = parseWorktreeInventoryItem(result.worktree);
    const prisma = await getPrismaClient();
    let worktreeId = job.worktreeId;
    let notification: NotificationRecord | null = null;
    const projected = await prisma.$transaction(async (transaction) => {
      const codebase = await transaction.codebase.findUnique({
        where: { id: job.codebaseId! },
        select: { localBranchesJson: true },
      });
      if (!codebase) return false;
      const branchSet = new Set(parseBranches(codebase.localBranchesJson));
      if (item.branch) branchSet.add(item.branch);
      if (job.worktreeId) {
        const updated = await transaction.worktree.updateMany({
          where: { id: job.worktreeId, codebaseId: job.codebaseId! },
          data: {
            ...this.inventoryData(item),
            gitDirectory: item.gitDirectory,
            baseBranchOverride: baseBranch,
            missingAt: null,
          },
        });
        if (updated.count !== 1) throw new Error("Worktree no longer exists");
      }
      await transaction.codebase.update({
        where: { id: job.codebaseId! },
        data: {
          localBranchesJson: JSON.stringify(
            [...branchSet].sort((first, second) => first.localeCompare(second)),
          ),
        },
      });
      if (job.worktreeId) return;
      const projected = await transaction.worktree.upsert({
        where: {
          codebaseId_gitDirectory: {
            codebaseId: job.codebaseId!,
            gitDirectory: item.gitDirectory,
          },
        },
        create: {
          id: randomUUID(),
          codebaseId: job.codebaseId!,
          gitDirectory: item.gitDirectory,
          ...this.inventoryData(item),
          baseBranchOverride: baseBranch,
        },
        update: {
          ...this.inventoryData(item),
          baseBranchOverride: baseBranch,
          missingAt: null,
        },
      });
      worktreeId = projected.id;
      let highlightColor = projected.highlightColor;
      if (!projected.initialHighlightApplied) {
        const settings = await transaction.worktreeSettings.findUnique({
          where: { id: SETTINGS_ID },
        });
        let color = projected.highlightColor;
        if (!color && settings?.autoAssignHighlightColor !== false) {
          const worktrees = await transaction.worktree.findMany({
            where: {
              codebaseId: job.codebaseId!,
              missingAt: null,
              availability: "AVAILABLE",
            },
            select: { highlightColor: true },
          });
          const counts = new Map<string, number>();
          for (const entry of worktrees)
            if (entry.highlightColor)
              counts.set(
                entry.highlightColor,
                (counts.get(entry.highlightColor) ?? 0) + 1,
              );
          color =
            settings?.highlightColorMode === "RANDOM"
              ? WORKTREE_COLORS[
                  Math.floor(Math.random() * WORKTREE_COLORS.length)
                ]
              : WORKTREE_COLORS.reduce((best, candidate) =>
                  (counts.get(candidate) ?? 0) < (counts.get(best) ?? 0)
                    ? candidate
                    : best,
                );
        }
        await transaction.worktree.update({
          where: { id: projected.id },
          data: { highlightColor: color, initialHighlightApplied: true },
        });
        highlightColor = color;
      }
      notification = await this.worktreeCreatedNotification(
        transaction,
        projected.id,
        item,
        highlightColor,
      );
    });
    if (projected === false) return;
    this.notifications?.created(notification);
    this.publish(worktreeId ?? null, job.codebaseId);
    if (worktreeId) {
      await this.projectPreparationResults(worktreeId, job.resultJson);
    }
    if (!job.worktreeId && worktreeId) {
      await this.recordWorktreeCreated(worktreeId);
    }
    await this.skillsService?.requestAutoReconcile();
    if (job.worktreeId) await this.restartWatch(job.worktreeId);
  }

  private async projectBranchRename(
    codebaseId: string,
    worktreeId: string,
    previousBranch: string,
    item: ReturnType<typeof parseWorktreeInventoryItem>,
  ) {
    const branch = item.branch;
    if (!branch || branch === previousBranch) return;
    const checkedAt = new Date(item.checkedAt);
    const lastCheckedBeforeRename = [
      { lastCheckedAt: null },
      { lastCheckedAt: { lt: checkedAt } },
    ];
    const identity = {
      id: worktreeId,
      codebaseId,
      folder: item.folder,
      gitDirectory: item.gitDirectory,
      missingAt: null,
    };
    const prisma = await getPrismaClient();
    const changed = await prisma.$transaction(async (transaction) => {
      const worktree = await transaction.worktree.updateMany({
        where: { ...identity, OR: lastCheckedBeforeRename },
        data: this.inventoryData(item),
      });
      // A newer watcher or inventory observation may already show the rename.
      if (
        !worktree.count &&
        !(await transaction.worktree.findFirst({
          where: { ...identity, branch },
          select: { id: true },
        }))
      )
        return false;

      const lookup = await transaction.worktree.updateMany({
        where: {
          ...identity,
          branch,
          pullRequestLookupBranch: { not: branch },
        },
        data: {
          pullRequestLookupOrigin: null,
          pullRequestLookupBranch: null,
          pullRequestLookupAt: null,
        },
      });
      const pullRequest = await transaction.worktreePullRequest.deleteMany({
        where: { worktreeId, headRefName: { not: branch } },
      });
      const mergeRequest =
        await transaction.worktreeGitLabMergeRequest.deleteMany({
          where: { worktreeId, sourceBranch: { not: branch } },
        });
      const codebase = await transaction.codebase.findUniqueOrThrow({
        where: { id: codebaseId },
        select: {
          localBranchesJson: true,
          localBranchInventoryAttemptedAt: true,
          worktreeInventoryObservedAt: true,
        },
      });
      const branches = new Set(parseBranches(codebase.localBranchesJson));
      const removedPreviousBranch = branches.delete(previousBranch);
      const inventoryChanged =
        (removedPreviousBranch || !branches.has(branch)) &&
        [
          codebase.localBranchInventoryAttemptedAt,
          codebase.worktreeInventoryObservedAt,
        ].every((observedAt) => !observedAt || observedAt <= checkedAt);
      if (inventoryChanged) {
        branches.add(branch);
        await transaction.codebase.update({
          where: { id: codebaseId },
          data: {
            localBranchesJson: JSON.stringify(
              [...branches].sort((first, second) =>
                first.localeCompare(second),
              ),
            ),
          },
        });
      }
      const primary = item.primary
        ? await transaction.codebase.updateMany({
            where: {
              id: codebaseId,
              folder: item.folder,
              OR: lastCheckedBeforeRename,
            },
            data: {
              branch,
              headSha: item.headSha,
              upstream: item.upstream,
              ahead: item.ahead,
              behind: item.behind,
              syncState: item.syncState,
              availability: item.availability,
              statusError: item.error,
              lastCheckedAt: checkedAt,
            },
          })
        : { count: 0 };
      return (
        inventoryChanged ||
        [worktree, lookup, pullRequest, mergeRequest, primary].some(
          ({ count }) => count > 0,
        )
      );
    });
    if (changed) {
      this.publish(worktreeId, codebaseId);
      await this.skillsService?.requestAutoReconcile();
      await this.restartWatch(worktreeId);
    }
  }

  private async projectPreparationOperation(job: {
    worktreeId: string | null;
    resultJson: string | null;
  }) {
    if (!job.resultJson) return;
    let result: unknown;
    try {
      result = JSON.parse(job.resultJson);
    } catch {
      return;
    }
    const projectedWorktrees: string[] = [];
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const batch = (result as Record<string, unknown>).worktrees;
      if (Array.isArray(batch)) {
        for (const raw of batch.slice(0, 500)) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const target = raw as Record<string, unknown>;
          if (
            typeof target.worktreeId !== "string" ||
            !Array.isArray(target.preparations)
          ) {
            continue;
          }
          await this.projectPreparationResults(
            target.worktreeId,
            JSON.stringify({
              checkedAt: target.checkedAt,
              preparations: target.preparations,
            }),
          );
          projectedWorktrees.push(target.worktreeId);
        }
      }
    }
    if (projectedWorktrees.length === 0 && job.worktreeId) {
      await this.projectPreparationResults(job.worktreeId, job.resultJson);
      projectedWorktrees.push(job.worktreeId);
    }
    const prisma = await getPrismaClient();
    for (const worktreeId of projectedWorktrees) {
      const worktree = await prisma.worktree.findUnique({
        where: { id: worktreeId },
        select: { codebaseId: true },
      });
      this.publish(worktreeId, worktree?.codebaseId ?? null);
    }
  }

  private async projectPreparationResults(
    worktreeId: string,
    resultJson: string,
  ): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(resultJson);
    } catch {
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const result = value as Record<string, unknown>;
    if (!Array.isArray(result.preparations)) return;
    const checkedAt =
      typeof result.checkedAt === "string" &&
      !Number.isNaN(Date.parse(result.checkedAt))
        ? new Date(result.checkedAt)
        : new Date();
    const prisma = await getPrismaClient();
    for (const raw of result.preparations.slice(0, 500)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (
        typeof item.id !== "string" ||
        typeof item.definitionHash !== "string" ||
        typeof item.state !== "string" ||
        !WORKTREE_PREPARATION_STATES.includes(
          item.state as WorktreePreparationState,
        )
      ) {
        continue;
      }
      const exists = await prisma.codebaseRepositoryPreparation.findUnique({
        where: { id: item.id },
        select: { id: true },
      });
      if (!exists) continue;
      await prisma.worktreePreparationStatus.upsert({
        where: {
          worktreeId_preparationId: {
            worktreeId,
            preparationId: item.id,
          },
        },
        create: {
          worktreeId,
          preparationId: item.id,
          definitionHash: item.definitionHash,
          state: item.state,
          message: typeof item.message === "string" ? item.message : null,
          checkedAt,
        },
        update: {
          definitionHash: item.definitionHash,
          state: item.state,
          message: typeof item.message === "string" ? item.message : null,
          checkedAt,
        },
      });
    }
  }

  private async worktreeCreatedNotification(
    transaction: Prisma.TransactionClient,
    worktreeId: string,
    item: { branch: string | null; relativePath: string },
    highlightColor: string | null,
  ): Promise<NotificationRecord | null> {
    return (
      this.notifications?.recordInTransaction(transaction, {
        dedupeKey: `worktree-created:${worktreeId}`,
        typeKey: "WORKTREE_CREATED",
        title: "Worktree created",
        body: (item.branch || item.relativePath).slice(0, 1_000),
        href: `/dashboard/worktrees/${encodeURIComponent(worktreeId)}`,
        resourceKind: "WORKTREE",
        resourceId: worktreeId,
        worktreeId,
        highlightColor,
      }) ?? null
    );
  }

  private async recordWorktreeCreated(worktreeId: string): Promise<void> {
    if (!this.workflowEvents) return;
    const sessionData = await this.workflowSessionDataForWorktree(worktreeId);
    if (!Object.keys(sessionData).length) return;
    await this.workflowEvents.record({
      kind: "WORKTREE_CREATED",
      subjectKey: worktreeId,
      dedupeKey: `worktree-created:${worktreeId}`,
      payload: { ...sessionData, sessionData },
    });
  }

  private async waitForJob(jobId: string) {
    const events = agentEventBus.iterate(agentJobChangedTopic(jobId));
    let nextEvent = events.next();
    const deadline = Date.now() + INTERACTIVE_TIMEOUT_MS;
    try {
      while (true) {
        const job = await this.agentControl.getJob(jobId);
        if (!job) throw new Error("Worktree job disappeared");
        if (
          ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(job.status)
        ) {
          return job;
        }
        // Check the database at the deadline before cancelling: a completed job
        // must still succeed even when its completion notification was lost.
        if (Date.now() >= deadline) {
          await this.agentControl.cancelJob(jobId);
          throw new Error("Agent did not respond in time");
        }
        if (await waitForJobUpdate(nextEvent, deadline))
          nextEvent = events.next();
      }
    } finally {
      await events.return?.();
    }
  }
}
