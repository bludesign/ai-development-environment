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
import { useWorktreeQuickAction } from "@/components/workflows/workflow-quick-actions";
import type { FailingPipeline } from "@/services/worktrees/pipeline-repair";

import { useActionCenter } from "./action-center-provider";

export function RequestPipelineActions({
  compact,
  name,
  repositoryId,
  worktreeId,
  branch,
  headSha,
  failingPipelines,
}: {
  compact: boolean;
  name: string;
  repositoryId: string;
  worktreeId: string;
  branch: string;
  headSha: string;
  failingPipelines: FailingPipeline[];
}) {
  const t = useTranslations("actionCenter");
  const workflowsT = useTranslations("workflows");
  const { reportError, refresh } = useActionCenter();
  const workflows = useWorkflowQuickActions(
    "FAILING_PIPELINE",
    "WORKTREE",
    repositoryId,
  ).filter(
    ({ hasPlainTrigger, triggerChoices }) =>
      hasPlainTrigger || triggerChoices.length,
  );
  const { triggering, trigger } = useWorktreeQuickAction({
    worktreeId,
    expectedWorktree: { branch, headSha },
    onError: reportError,
    refresh,
    sessionData: {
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
    },
  });
  if (!workflows.length) return null;

  const label = t("failedPipelineActionsNamed", { name });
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
