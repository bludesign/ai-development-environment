import { POST_MERGE_SWITCH_FIELDS } from "@/components/github/post-merge-switch-client";

export const PULL_REQUEST_FIELDS =
  "id number title url otherAuthorUsername repositoryGithubId repositoryNameWithOwner repositoryUrl labels jiraKey pipelineStatus pipelineRevision pipelines { id name status url checkSuiteId canRetry retryUnavailableReason workflowRunId jobs { id name status url canRetry retryUnavailableReason steps { number name status } } } reviewDecision requestedReviewerCount unresolvedReviewThreadCount state isDraft mergeable mergeStateStatus autoMergeEnabled viewerCanEnableAutoMerge viewerCanDisableAutoMerge headRefOid headRefName createdAt";

export const WORKTREE_QUICK_ACTION_FIELDS = `
  id name description quickActionIconKey quickActionButtonVariant
  hasPlainTrigger(resourceKind: "WORKTREE")
  triggerChoices(resourceKind: "WORKTREE") { key label description }
`;

export const WORKTREE_HEAD_PIPELINE_FIELDS = `
  gitHubPipelineRepositoryId
  gitHubHeadPipelineStatus {
    repositoryGithubId repositoryNameWithOwner repositoryUrl headSha pipelineStatus revision updatedAt
    pipelines {
      id name status url checkSuiteId canRetry retryUnavailableReason workflowRunId workflowId runNumber runAttempt
      jobs { id name status url canRetry retryUnavailableReason steps { number name status } runAttempt }
    }
  }
`;

export const SOURCE_CONTROL_REQUEST_FIELDS = `
  provider id number title url otherAuthorUsername isDraft headRefName headRefOid createdAt
  ... on GitLabMergeRequest {
    projectId state worktreeId detailedMergeStatus approvalState reviewers { id } unresolvedDiscussionsCount
    mergeWhenPipelineSucceeds mergeOperation { autoMerge autoSync state worktreeId ${POST_MERGE_SWITCH_FIELDS} }
  }
`;

export const GITLAB_PIPELINE_STATUS_FIELDS = `
  id projectId iid ref branch sha source status webUrl
  mergeRequests { projectId iid title webUrl sourceBranch }
  worktreeId worktreeHighlightColor startedAt createdAt updatedAt finishedAt duration queuedDuration
`;

const worktreeFields = (pipelineFields: string) => `
  id canAssignReviewers codebaseId gitDirectory folder relativePath primary branch isDefaultBranch defaultBranchUpdateEnabled defaultBranchUpdatePaused headSha upstream ahead behind syncState
  baseBranch baseBranchOverride baseAhead baseBehind hasStagedChanges hasUnstagedChanges rebaseInProgress hasConflicts highlightColor availability statusError
  pushStatus
  ticketKey ticketTitle ticketStatus lastCheckedAt missingAt createdAt updatedAt
  tags { id name color createdAt updatedAt }
  activeJob { id agentId kind commandName payload status idempotencyKey result error timeoutSeconds createdAt startedAt finishedAt updatedAt }
  blockingJob { id agentId kind status error createdAt startedAt finishedAt updatedAt }
  activeJobs { id agentId kind commandName payload status error createdAt startedAt finishedAt updatedAt }
  autoSync { worktreeId state conflictWorkflowId conflictWorkflowChoice pipelineWorkflowId pipelineWorkflowChoice lastError pauseReason lastSyncedAt updatedAt }
  autoMerge { ${POST_MERGE_SWITCH_FIELDS} autoSync worktreeId state repositoryNameWithOwner pullRequestNumber branch mergeMethod commitHeadline commitBody authorEmail deleteWorktree moveTicketToDone ticketKey lastError updatedAt }
  pullRequest { ${PULL_REQUEST_FIELDS} }
  sourceControlRequest { ${SOURCE_CONTROL_REQUEST_FIELDS} }
  gitLabPipelines { ${pipelineFields} }
  latestBuild {
    id status action destinationType destination outOfDate createdAt
    artifacts { id kind checksum metadata }
  }
`;

export const WORKTREE_FIELDS = worktreeFields(
  `${GITLAB_PIPELINE_STATUS_FIELDS} canRetry canCancel`,
);
export const WORKTREE_LIST_FIELDS = worktreeFields(
  GITLAB_PIPELINE_STATUS_FIELDS,
);

export const CODEBASE_FIELDS = `
  id folder observedOrigin branch headSha upstream ahead behind syncState availability statusError
  defaultBranch localBranches remoteBranches lastCheckedAt lastFetchedAt lastFetchAttemptAt lastFetchError createdAt updatedAt
`;

export const WORKTREE_SYNC_BATCH_FIELDS = `
  id status appId agentId createdAt updatedAt finishedAt
  items {
    id worktreeId codebaseId agentId agentName repositoryId repositoryName
    branch baseBranch folder ticketKey ticketTitle baseBehind status jobId error
    createdAt startedAt finishedAt
  }
`;

export const INSPECT_WORKTREE_MUTATION = `mutation InspectWorktree($id: ID!, $requestId: ID!) {
  inspectWorktree(id: $id, requestId: $requestId) {
    commits { sha subject message authorName authoredAt additions deletions }
    changes { path previousPath changeType staged unstaged untracked conflicted stagedAdditions stagedDeletions unstagedAdditions unstagedDeletions }
    branchChanges { path previousPath changeType additions deletions binary image }
    commitsTruncated changesTruncated branchChangesTruncated commitSigningEnabled
  }
}`;

export const INSPECT_WORKTREE_DIFF_MUTATION = `mutation InspectWorktreeDiff($input: WorktreeDiffInput!) {
  inspectWorktreeDiff(input: $input) {
    files { path previousPath changeType additions deletions binary image }
    patch image binary truncated beforeAvailable afterAvailable
  }
}`;
