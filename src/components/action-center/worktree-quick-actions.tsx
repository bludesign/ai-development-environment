"use client";

import { MoreHorizontal } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  useWorkflowQuickActions,
  WorkflowQuickActionMenuItems,
} from "@/components/workflows/workflow-quick-action-menu";
import {
  useWorktreeQuickAction,
  WorkflowQuickActionBadges,
} from "@/components/workflows/workflow-quick-actions";
import { refreshWorkflowTargetSummary } from "@/components/workflows/workflow-target-summaries";
import type { FailingPipeline } from "@/services/worktrees/pipeline-repair";

import { useActionCenter } from "./action-center-provider";

type WorktreeQuickActionsProps = {
  name: string;
  repositoryId: string;
  worktreeId: string;
} & (
  | {
      kind: "FAILING_PIPELINE";
      compact: boolean;
      branch: string;
      headSha: string;
      failingPipelines: FailingPipeline[];
    }
  | {
      kind: "STANDARD";
      compact?: false;
      branch: string | null;
      headSha: string | null;
    }
);

function pipelineSessionData(failingPipelines: FailingPipeline[]) {
  return {
    worktree: {
      // GraphQL returns null for optional IDs that worktree quick actions omit.
      failingPipelines: failingPipelines.map(
        ({ repositoryGithubId, projectId, workflowRunId, ...failure }) => ({
          ...failure,
          ...(repositoryGithubId && { repositoryGithubId }),
          ...(projectId && { projectId }),
          ...(workflowRunId && { workflowRunId }),
        }),
      ),
    },
  };
}

function useAvailableWorkflows(
  kind: WorktreeQuickActionsProps["kind"],
  repositoryId: string,
) {
  return useWorkflowQuickActions(kind, "WORKTREE", repositoryId).filter(
    ({ hasPlainTrigger, triggerChoices }) =>
      hasPlainTrigger || triggerChoices.length,
  );
}

export function WorktreeQuickActionBadges({
  repositoryId,
  worktreeId,
}: Pick<WorktreeQuickActionsProps, "repositoryId" | "worktreeId">) {
  const workflows = useAvailableWorkflows("STANDARD", repositoryId);
  if (!workflows.length) return null;
  return (
    <WorkflowQuickActionBadges worktreeId={worktreeId} workflows={workflows} />
  );
}

export function WorktreeQuickActions(props: WorktreeQuickActionsProps) {
  const { kind, compact, name, repositoryId, worktreeId, branch, headSha } =
    props;
  const t = useTranslations("actionCenter");
  const workflowsT = useTranslations("workflows");
  const { reportError, refresh } = useActionCenter();
  const workflows = useAvailableWorkflows(kind, repositoryId);
  const { triggering, trigger } = useWorktreeQuickAction({
    worktreeId,
    expectedWorktree: { branch, headSha },
    onError: reportError,
    refresh: async () => {
      if (kind !== "STANDARD") return refresh();
      await Promise.all([
        refresh(),
        refreshWorkflowTargetSummary({
          resourceKind: "WORKTREE",
          resourceId: worktreeId,
        }),
      ]);
    },
    // The server hydrates the current worktree context from its ID.
    sessionData:
      props.kind === "FAILING_PIPELINE"
        ? pipelineSessionData(props.failingPipelines)
        : {},
  });
  if (!workflows.length) return null;

  const label = t(
    kind === "FAILING_PIPELINE"
      ? "failedPipelineActionsNamed"
      : "worktreeActionsNamed",
    { name },
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={label}
          aria-busy={triggering !== null}
          className={
            compact ? "pointer-coarse:size-8" : "pointer-coarse:size-9"
          }
          size={compact ? "icon-xs" : "icon-sm"}
          title={label}
          type="button"
          variant="outline"
        >
          {triggering ? <Spinner /> : <MoreHorizontal />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-60 max-w-[calc(100vw-2rem)] pointer-coarse:[&_[role=menuitem]]:min-h-10"
        collisionPadding={8}
      >
        <DropdownMenuLabel>{workflowsT("quickActions")}</DropdownMenuLabel>
        <WorkflowQuickActionMenuItems
          workflows={workflows}
          triggering={triggering}
          onRun={trigger}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
