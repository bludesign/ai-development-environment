import type { ActionCenterRequestView } from "@/services/action-center/action-center-requests";
import type { BuildDestination } from "@/components/builds/types";

export type ActionCenterResourceKind =
  | "PLAN"
  | "SESSION"
  | "BUILD"
  | "WORKFLOW"
  | "WORKTREE"
  | "PULL_REQUEST"
  | "MERGE_REQUEST";

export type ActionCenterReason =
  | "QUESTION"
  | "BLOCKED"
  | "FAILED"
  | "UNRUN_BUILD"
  | "DIRTY_WORKTREE"
  | "WORKTREE_WITHOUT_REQUEST"
  | "REVIEW_REQUIRED"
  | "READY_TO_MERGE"
  | "ACTIVE";

export type ActionCenterQuestion = {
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
};

export type ActionCenterQuestionBatch = {
  id: string;
  sourceKind: string | null;
  createdAt: string;
  questions: ActionCenterQuestion[];
};

export type ActionCenterItem = {
  request?: ActionCenterRequestView | null;
  key: string;
  resourceKind: ActionCenterResourceKind;
  reason: ActionCenterReason;
  secondaryReason: ActionCenterReason | null;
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
    codebaseRepositoryId: string | null;
    headSha: string | null;
    folder: string;
    relativePath: string;
    branch: string | null;
    highlightColor: string | null;
  } | null;
  questionBatches: ActionCenterQuestionBatch[];
  buildRun: {
    buildId: string;
    destinationType: BuildDestination["type"];
    preferredDestination: BuildDestination;
  } | null;
  failureFingerprint: string | null;
  dismissalFingerprint: string | null;
};

export type ActionCenterPageView = {
  warnings?: string[];
  items: ActionCenterItem[];
  nextCursor: string | null;
  totalCount: number;
  needsAttentionCount: number;
  activeCount: number;
};

export const ACTION_CENTER_ITEM_FIELDS = `
  key resourceKind reason secondaryReason resourceId href displayNumber label summary status phase error
  createdAt updatedAt failureFingerprint dismissalFingerprint
  request {
    provider repositoryId repositoryName number branch headSha url draft
    pipelineStatus pipelineUrl approvalStatus isMine requiresMyApproval canMerge mergeBlockedReason behindCount needsRebase
    codebaseRepositoryId
    failingPipelines { provider id status url headSha repositoryGithubId projectId workflowRunId }
  }
  worktree { id folder relativePath branch highlightColor codebaseRepositoryId headSha }
  questionBatches {
    id sourceKind createdAt
    questions {
      id position header prompt multiSelect allowCustom
      options { id position label description }
    }
  }
  buildRun { buildId destinationType preferredDestination }
`;
