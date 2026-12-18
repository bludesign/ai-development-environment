import type {
  MergeBaseBranchUpdateInput,
  MergeBaseBranchUpdateOptions,
} from "@/services/worktrees/merge-base-branch-updates";
export type GitHubPullRequestScope = "MINE" | "REVIEW_REQUESTED" | "REPOSITORY";

export type GitHubPullRequestState = "OPEN" | "CLOSED" | "MERGED";

export type GitHubPullRequestStateFilter = GitHubPullRequestState | "ALL";

export type GitHubPipelineStatus =
  "ERROR" | "EXPECTED" | "FAILURE" | "PENDING" | "SUCCESS" | "NONE";

export type GitHubPipelineState =
  | "ACTION_REQUIRED"
  | "CANCELLED"
  | "ERROR"
  | "EXPECTED"
  | "FAILURE"
  | "IN_PROGRESS"
  | "NEUTRAL"
  | "PENDING"
  | "QUEUED"
  | "SKIPPED"
  | "STALE"
  | "STARTUP_FAILURE"
  | "SUCCESS"
  | "TIMED_OUT"
  | "NONE";

export type GitHubReviewDecision =
  "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";

export type GitHubMergeMethod = "MERGE" | "REBASE" | "SQUASH";

export type GitHubPipelineRetryUnavailableReason =
  | "GITHUB_APP_NOT_CONFIGURED"
  | "NOT_COMPLETED"
  | "NOT_GITHUB_ACTIONS"
  | "WORKFLOW_RUN_UNAVAILABLE"
  | "HISTORICAL_ATTEMPT";

export type GitHubPipelineObservationSource =
  "LEGACY" | "GRAPHQL" | "REST" | "WEBHOOK" | "MUTATION";

export type GitHubSettingsView = {
  defaultMergeMethod: GitHubMergeMethod;
  emptyMergeCommitDescription: boolean;
  defaultMoveTicketToDone: boolean;
  defaultDeleteWorktree: boolean;
  tokenConfigured: boolean;
  defaultJiraKeyRegex: string;
  actionsNotificationPollIntervalSeconds: number;
  cacheTtlSeconds: number;
  updatedAt: string;
};

export type GitHubAuthentication = "PAT" | "APP";
export type GitHubCallSource = "LIVE" | "CACHE" | "ERROR";
export type GitHubApiType = "GRAPHQL" | "REST";
export type GitHubRequestSource =
  | "GITHUB_API"
  | "GITHUB_SETTINGS"
  | "COMMENTS_PAGE"
  | "CODEBASE_REPOSITORY"
  | "PULL_REQUESTS_PAGE"
  | "PULL_REQUEST_DETAILS"
  | "ACTIONS_PAGE"
  | "SIDEBAR_COUNTS"
  | "ACTION_CENTER_REQUESTS"
  | "WORKTREES"
  | "WORKTREE_PIPELINES"
  | "WORKTREE_AUTOMATION"
  | "AUTO_RETRY"
  | "WORKFLOW_AUTOMATION"
  | "ACTIONS_NOTIFICATIONS"
  | "CACHE_MANAGEMENT";

export type GitHubRateLimitSnapshotView = {
  authentication: GitHubAuthentication;
  resource: string;
  limit: number;
  remaining: number;
  used: number;
  resetAt: string;
  observedAt: string;
};

export type GitHubMetricWindow = {
  window: string;
  total: number;
  live: number;
  cache: number;
  errors: number;
  averageMs: number;
  pointsUsed: number;
  pointsAvoided: number;
};

export type GitHubOperationMetric = {
  operation: string;
  windows: GitHubMetricWindow[];
};

export type GitHubApiTypeMetric = {
  apiType: GitHubApiType;
  windows: GitHubMetricWindow[];
};

export type GitHubRequestSourceMetric = {
  requestSource: GitHubRequestSource;
  windows: GitHubMetricWindow[];
};

export type GitHubCacheMetrics = {
  windows: GitHubMetricWindow[];
  apiTypes: GitHubApiTypeMetric[];
  operations: GitHubOperationMetric[];
  requestSources: GitHubRequestSourceMetric[];
};

export type GitHubCacheTtlOverrideView = {
  operation: string;
  ttlSeconds: number;
  builtIn: boolean;
  createdAt: string;
  updatedAt: string;
};

export type GitHubApiCallView = {
  id: string;
  authentication: GitHubAuthentication;
  apiType: GitHubApiType;
  method: string;
  endpoint: string;
  operation: string;
  requestSource: GitHubRequestSource;
  requestSummary: string;
  variables: unknown;
  source: GitHubCallSource;
  durationMs: number;
  statusCode: number | null;
  error: string | null;
  servedStale: boolean;
  pointCost: number | null;
  pointsAvoided: number;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitUsed: number | null;
  rateLimitResetAt: string | null;
  rateLimitResource: string | null;
  createdAt: string;
};

export type GitHubApiCallFilters = {
  apiType?: GitHubApiType;
  requestSource?: GitHubRequestSource;
  source?: GitHubCallSource;
};

export type GitHubCachedEntryView = {
  id: string;
  authentication: GitHubAuthentication;
  operation: string;
  endpoint: string;
  fetchedAt: string;
  pointCost: number | null;
  stale: boolean;
};

export type GitHubCachedEntryDetail = GitHubCachedEntryView & {
  query: string;
  variables: unknown;
  response: unknown;
};

export type GitHubPaginatedResult<T> = {
  items: T[];
  total: number;
  limit: number;
  offset: number;
};

export type GitHubAppSettingsView = {
  configured: boolean;
  appId: string | null;
  installationId: string | null;
  privateKeyConfigured: boolean;
  keyFingerprint: string | null;
  appSlug: string | null;
  appOwnerLogin: string | null;
  appOwnerType: string | null;
  accountLogin: string | null;
  repositorySelection: string | null;
  actionsPermission: string | null;
  checksPermission: string | null;
  commitStatusesPermission: string | null;
  webhookEvents: string[];
  enhancedPipelineWebhooksEnabled: boolean;
  enhancedPipelineWebhooksReady: boolean;
  enhancedPipelineWebhooksMissing: string[];
  verifiedAt: string | null;
  webhookConfigured: boolean;
  webhookUrl: string | null;
  webhookConfiguredAt: string | null;
  webhookLastReceivedAt: string | null;
  webhookLastOutcome: string | null;
  webhookLastError: string | null;
  updatedAt: string | null;
};

export type GitHubWebhookDeliveryView = {
  deliveryId: string;
  event: string;
  action: string | null;
  repositoryName: string | null;
  workflowRunId: string | null;
  outcome: string;
  error: string | null;
  receivedAt: string;
  processedAt: string | null;
};

export type GitHubWebhookDeliveryPage =
  GitHubPaginatedResult<GitHubWebhookDeliveryView> & {
    enabled: boolean;
  };

export type GitHubAuditContext = {
  actor: "control-plane" | "auto-retry" | "workflow";
  ipAddress: string | null;
  autoRetryRuleId?: string | null;
  autoRetryExecutionId?: string | null;
};

export type GitHubViewer = {
  login: string;
  name: string | null;
  avatarUrl: string;
  url: string;
};

export type GitHubRepositoryView = {
  id: string;
  githubId: string;
  owner: string;
  name: string;
  nameWithOwner: string;
  url: string;
  jiraKeyRegex: string | null;
};

export type GitHubRepositoryCandidate = {
  githubId: string;
  nameWithOwner: string;
  url: string;
  isPrivate: boolean;
  managed: boolean;
};

export type GitHubRepositoryCandidatePage = {
  items: GitHubRepositoryCandidate[];
  hasNextPage: boolean;
  endCursor: string | null;
};

export type GitHubPipelineView = {
  id: string;
  name: string;
  status: GitHubPipelineState;
  url: string | null;
  checkSuiteId: string | null;
  canRetry: boolean;
  retryUnavailableReason: GitHubPipelineRetryUnavailableReason | null;
  jobs: GitHubWorkflowJobView[];
  workflowRunId?: string | null;
  workflowId?: string | null;
  runNumber?: number | null;
  runAttempt?: number | null;
};

export type GitHubPipelineStatusKeyInput = {
  repositoryGithubId: string;
  headSha: string;
};

export type GitHubPipelineStatusSubscriptionInput = {
  snapshotKeys?: GitHubPipelineStatusKeyInput[] | null;
  recordKeys?: GitHubPipelineRecordKeyInput[] | null;
  replayCurrent?: boolean | null;
};

export type GitHubPipelineRecordKeyInput = {
  repositoryGithubId: string;
  workflowRunId: string;
};

export type GitHubPipelineStatusSnapshotView = {
  repositoryGithubId: string;
  repositoryNameWithOwner: string;
  repositoryUrl: string;
  headSha: string;
  pipelineStatus: GitHubPipelineStatus;
  pipelines: GitHubPipelineView[];
  revision: number;
  updatedAt: string;
};

export type GitHubPipelineRecordView = GitHubPipelineView & {
  repositoryGithubId: string;
  headSha: string;
  revision: number;
  isCurrent: boolean;
};

export type GitHubPipelineStatusChangeView = {
  snapshot: GitHubPipelineStatusSnapshotView;
  changedPipeline: GitHubPipelineRecordView | null;
};

export type GitHubWorkflowJobStepView = {
  number: number;
  name: string;
  status: GitHubPipelineState;
};

export type GitHubWorkflowJobView = {
  id: string;
  name: string;
  status: GitHubPipelineState;
  url: string | null;
  canRetry: boolean;
  retryUnavailableReason: GitHubPipelineRetryUnavailableReason | null;
  steps: GitHubWorkflowJobStepView[];
  runAttempt?: number | null;
};

export type GitHubWorkflowRunActor = {
  login: string;
  avatarUrl: string;
  url: string;
};

export type GitHubWorkflowRunAttemptView = {
  workflowRunId: string;
  runAttempt: number;
  status: GitHubPipelineState;
  url: string;
  triggeringActor: GitHubWorkflowRunActor | null;
  startedAt: string;
  createdAt: string;
  updatedAt: string;
  jobs: GitHubWorkflowJobView[];
};

export type GitHubRepositoryWorkflowView = {
  id: string;
  name: string;
  path: string;
  state: string;
  url: string;
  jobNames: string[];
};

export type GitHubActionsRepositoryView = {
  id: string;
  nameWithOwner: string;
  url: string;
};

export type GitHubActionsRepositoryErrorView = {
  codebaseRepositoryId: string;
  nameWithOwner: string;
  message: string;
};

export type GitHubActionsPullRequestView = {
  number: number;
  url: string;
  otherAuthorUsername?: string | null;
};

export type GitHubActionsWorkflowRunView = {
  id: string;
  workflowId: string;
  repositoryGithubId: string;
  codebaseRepositoryId: string;
  repositoryNameWithOwner: string;
  repositoryUrl: string;
  name: string;
  displayTitle: string;
  runNumber: number;
  runAttempt: number;
  event: string;
  status: GitHubPipelineState;
  url: string;
  headBranch: string | null;
  headSha: string;
  checkSuiteId: string | null;
  canRetry: boolean;
  retryUnavailableReason: GitHubPipelineRetryUnavailableReason | null;
  pullRequests: GitHubActionsPullRequestView[];
  jiraKey: string | null;
  worktreeId: string | null;
  worktreeHighlightColor: string | null;
  startedAt: string;
  createdAt: string;
  updatedAt: string;
};

export type GitHubAutoRetryScope =
  "WORKFLOW_RUN" | "WORKTREE_BRANCH" | "PULL_REQUEST" | "REPOSITORY";

export type GitHubAutoRetryMode = "COUNT" | "FAILURE";
export type GitHubAutoRetryFailureStrategy = "FAILED_JOBS" | "ALL_JOBS";
export type GitHubAutoRetryRuleStatus =
  "ACTIVE" | "PAUSED" | "COMPLETED" | "EXHAUSTED" | "ERROR";

export type GitHubAutoRetryTargetView = {
  id: string;
  workflowId: string | null;
  workflowRunId: string | null;
  jobName: string | null;
};

export type GitHubAutoRetryExecutionView = {
  id: string;
  workflowRunId: string;
  workflowId: string;
  targetKey: string;
  status: string;
  observedAttempt: number;
  automaticRetries: number;
  lastStatus: GitHubPipelineState | null;
  lastError: string | null;
  updatedAt: string;
};

export type GitHubAutoRetryRuleView = {
  id: string;
  scope: GitHubAutoRetryScope;
  codebaseRepositoryId: string;
  repositoryGithubId: string | null;
  worktreeId: string | null;
  branch: string | null;
  pullRequestNumber: number | null;
  allWorkflows: boolean;
  mode: GitHubAutoRetryMode;
  retryLimit: number | null;
  failureStrategy: GitHubAutoRetryFailureStrategy;
  status: GitHubAutoRetryRuleStatus;
  enabled: boolean;
  lastError: string | null;
  targets: GitHubAutoRetryTargetView[];
  executions: GitHubAutoRetryExecutionView[];
  createdAt: string;
  updatedAt: string;
};

export type SaveGitHubAutoRetryRuleInput = {
  id?: string | null;
  scope: GitHubAutoRetryScope;
  codebaseRepositoryId: string;
  repositoryGithubId?: string | null;
  worktreeId?: string | null;
  branch?: string | null;
  pullRequestNumber?: number | null;
  allWorkflows: boolean;
  mode: GitHubAutoRetryMode;
  retryLimit?: number | null;
  failureStrategy: GitHubAutoRetryFailureStrategy;
  targets: Array<{
    workflowId?: string | null;
    workflowRunId?: string | null;
    jobName?: string | null;
  }>;
};

export type GitHubActionsWorkflowRunPage = {
  items: GitHubActionsWorkflowRunView[];
  repositories: GitHubActionsRepositoryView[];
  repositoryErrors: GitHubActionsRepositoryErrorView[];
  hasNextPage: boolean;
  endCursor: string | null;
};

export type GitHubPullRequestView = {
  sourceOrigin?: string | null;
  updatedAt?: string;
  /** Original GraphQL response time in milliseconds, including on cache hits. */
  headFetchedAt?: number;
  id: string;
  number: number;
  title: string;
  authorLogin?: string | null;
  authorViewerCacheOnly?: boolean;
  otherAuthorUsername?: string | null;
  url: string;
  repositoryGithubId: string;
  repositoryNameWithOwner: string;
  repositoryUrl: string;
  labels: string[];
  jiraKey: string | null;
  pipelineStatus: GitHubPipelineStatus;
  pipelines: GitHubPipelineView[];
  pipelineRevision?: number;
  reviewDecision: GitHubReviewDecision;
  requestedReviewerCount?: number | null;
  unresolvedReviewThreadCount: number;
  state: GitHubPullRequestState;
  isDraft: boolean;
  mergeable: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  mergeStateStatus: string;
  autoMergeEnabled: boolean;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
  headRefOid: string;
  headRefName: string;
  worktreeId: string | null;
  worktreeHighlightColor: string | null;
  createdAt: string;
};

export type GitHubPullRequestLiveStatus = Pick<
  GitHubPullRequestView,
  | "id"
  | "headFetchedAt"
  | "authorLogin"
  | "pipelineStatus"
  | "pipelines"
  | "pipelineRevision"
  | "reviewDecision"
  | "requestedReviewerCount"
  | "unresolvedReviewThreadCount"
  | "state"
  | "isDraft"
  | "mergeable"
  | "mergeStateStatus"
  | "autoMergeEnabled"
  | "viewerCanEnableAutoMerge"
  | "viewerCanDisableAutoMerge"
  | "headRefOid"
>;

export type GitHubPullRequestObservation = {
  id: string;
  fetchedAt: number;
  updatedAt?: string;
  snapshot: GitHubPipelineStatusSnapshotView;
  reviewDecision: GitHubReviewDecision;
  isDraft: boolean;
  state: GitHubPullRequestState;
};

export type GitHubPullRequestActor = {
  login: string;
  avatarUrl: string;
  url: string;
};

export type GitHubReviewComment = {
  id: string;
  body: string;
  bodyText: string;
  bodyHtml: string;
  url: string;
  author: GitHubPullRequestActor | null;
  createdAt: string;
  updatedAt: string;
};

export type GitHubReviewThreadPullRequest = {
  id: string;
  number: number;
  title: string;
  url: string;
  repositoryNameWithOwner: string;
  worktreeId: string | null;
  worktreeHighlightColor: string | null;
};

export type GitHubReviewThread = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  subjectType: "FILE" | "LINE";
  path: string;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  viewerCanReply: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  resolvedBy: GitHubPullRequestActor | null;
  pullRequest: GitHubReviewThreadPullRequest;
  rootComment: GitHubReviewComment;
  replies: GitHubReviewComment[];
};

export type GitHubReviewThreadPage = {
  viewerLogin: string;
  pullRequests: GitHubReviewThreadPullRequest[];
  threads: GitHubReviewThread[];
  truncated: boolean;
};

export type GitHubReviewThreadState = {
  id: string;
  isResolved: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  resolvedBy: GitHubPullRequestActor | null;
};

export type GitHubPullRequestDetail = GitHubPullRequestView & {
  codebaseRepositoryId: string | null;
  body: string;
  bodyHtml: string;
  author: GitHubPullRequestActor | null;
  assignees: GitHubPullRequestActor[];
  reviewThreads: GitHubReviewThread[];
  baseRefName: string;
  headRefName: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergeable: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  additions: number;
  deletions: number;
  changedFiles: number | null;
  commitCount: number;
  updatedAt: string;
  mergedAt: string | null;
  worktreeId: string | null;
  worktreeHighlightColor: string | null;
};

export type GitHubPullRequestMergeOptions =
  import("@/services/worktrees/merge-branch-sync").MergeConflictWorkflowFields & {
    state?: "OPEN" | "CLOSED" | "MERGED";
    canSwitchToDefaultBranch?: boolean;
    defaultSwitchToDefaultBranch?: boolean;
    switchToDefaultBranchName?: string | null;
    switchToDefaultBranchUnavailableReason?: string | null;
    baseRefName?: string;
    canAutoMergeWithSync?: boolean;
    autoSyncBlockedReason?: string | null;
    defaultAutoSync?: boolean;
    autoMergeOperation?: {
      worktreeId?: string;
      postMergeSwitch?:
        | import("@/services/worktrees/post-merge-switch").PostMergeSwitchStatus
        | null;
      autoSync: boolean;
      state: string;
      lastError: string | null;
    } | null;
    baseBranchUpdateOptions?: MergeBaseBranchUpdateOptions | null;
    defaultMethod: GitHubMergeMethod | null;
    defaultMoveTicketToDone: boolean;
    defaultDeleteWorktree: boolean;
    headRefName: string;
    headRepositoryNameWithOwner: string | null;
    worktreeId: string | null;
    worktreeFolder: string | null;
    canDeleteWorktree: boolean;
    ticketKey: string | null;
    ticketDoneStatusConfigured: boolean;
    availableMethods: GitHubMergeMethod[];
    commitEmails: string[];
    defaultCommitEmail: string | null;
    defaultCommitHeadline: string;
    defaultCommitBody: string;
    canMerge: boolean;
    canEnableAutoMerge: boolean;
    autoMergeEnabled: boolean;
    viewerCanDisableAutoMerge: boolean;
    mergeStateStatus: string;
    headRefOid: string;
    blockedReason: string | null;
  };

export type GitHubPullRequestAutomationState = {
  baseRefName?: string;
  mergeCommitSha?: string | null;
  id: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  url: string;
  mergedAt: string | null;
  headRefOid: string;
  headRefName: string;
  headRepositoryNameWithOwner: string | null;
  mergeable: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  mergeStateStatus: string;
  autoMergeEnabled: boolean;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
};

export type GitHubPullRequestMergeInput = {
  switchToDefaultBranch?: boolean;
  baseBranchUpdate?: MergeBaseBranchUpdateInput | null;
  owner: string;
  name: string;
  number: number;
  method: GitHubMergeMethod;
  commitHeadline: string;
  commitBody: string;
  authorEmail?: string | null;
  worktreeId?: string | null;
  moveTicketToDone?: boolean;
  deleteWorktree?: boolean;
};

export type GitHubPullRequestMergeResult = {
  worktreeId?: string | null;
  postMergeSwitch?:
    | import("@/services/worktrees/post-merge-switch").PostMergeSwitchStatus
    | null;
  mergeCommitSha?: string | null;
  headRefOid?: string;
  baseRefName?: string;
  postMergeError?: string | null;
  ticketKey?: string | null;
  id: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  url: string;
  mergedAt: string | null;
};

export type GitHubPullRequestPage = {
  items: GitHubPullRequestView[];
  truncated: boolean;
  hasNextPage: boolean;
  endCursor: string | null;
};
