"use client";

import { CirclePause, CircleStop, ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { ConfigurationIcon } from "@/components/builds/configuration-icon";
import { Link } from "@/i18n/navigation";
import { controlPlaneRequest } from "@/lib/control-plane-client";
import { cn } from "@/lib/utils";

import {
  WorkflowChoiceMenu,
  type WorkflowTriggerChoice,
} from "./workflow-choice-menu";
import { useWorkflowTargetSummary } from "./workflow-target-summaries";

type QuickActionWorkflow = {
  id: string;
  name: string;
  description: string;
  quickActionIconKey: string;
  quickActionButtonVariant: "default" | "outline" | "secondary" | "destructive";
  triggerChoices?: WorkflowTriggerChoice[];
  hasPlainTrigger?: boolean;
};

type WorkflowQuickActionsProps = {
  worktreeId: string;
  sessionData: Record<string, unknown>;
  workflows: QuickActionWorkflow[];
  className?: string;
  activeOnly?: boolean;
  canLaunch?: boolean;
};

export function WorkflowQuickActions(props: WorkflowQuickActionsProps) {
  if (!props.workflows.length) return null;
  return <WorkflowQuickActionButtons {...props} />;
}

export function useWorktreeQuickAction({
  worktreeId,
  expectedWorktree,
  sessionData,
  onError,
  refresh,
}: {
  worktreeId: string;
  expectedWorktree?: { branch: string | null; headSha: string | null };
  sessionData: Record<string, unknown>;
  onError: (error: string | null) => void;
  refresh: () => Promise<void>;
}) {
  const [triggering, setTriggering] = useState<string | null>(null);

  const trigger = async (workflowId: string, choice: string | null) => {
    setTriggering(workflowId);
    onError(null);
    try {
      await controlPlaneRequest<{
        triggerWorkflow: { id: string };
      }>(
        `mutation RunWorktreeQuickAction($input: TriggerWorkflowInput!) {
          triggerWorkflow(input: $input) { id }
        }`,
        {
          input: {
            workflowId,
            sessionData,
            resourceKind: "WORKTREE",
            resourceId: worktreeId,
            ...(expectedWorktree && { expectedWorktree }),
            subjectKey: `WORKTREE:${worktreeId}`,
            choice,
          },
        },
      );
      await refresh();
    } catch (value) {
      onError(value instanceof Error ? value.message : String(value));
    } finally {
      setTriggering(null);
    }
  };
  return { triggering, trigger };
}

function WorkflowQuickActionButtons({
  worktreeId,
  sessionData,
  workflows,
  className,
  activeOnly = false,
  canLaunch = true,
}: WorkflowQuickActionsProps) {
  const t = useTranslations("workflows");
  const summary = useWorkflowTargetSummary({
    resourceKind: "WORKTREE",
    resourceId: worktreeId,
  });
  const [managingRun, setManagingRun] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { triggering, trigger } = useWorktreeQuickAction({
    worktreeId,
    sessionData,
    onError: setError,
    refresh: summary.refresh,
  });
  const active: Record<string, typeof summary.activeRuns> = {};
  for (const run of summary.activeRuns)
    (active[run.workflowId] ??= []).push(run);

  const lifecycle = async (runId: string, action: "pause" | "cancel") => {
    setManagingRun(runId);
    setError(null);
    try {
      const mutation =
        action === "pause" ? "pauseWorkflowRun" : "cancelWorkflowRun";
      await controlPlaneRequest(
        `mutation WorktreeQuickActionLifecycle($id: ID!) { ${mutation}(id: $id) { id status } }`,
        { id: runId },
      );
      await summary.refresh();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setManagingRun(null);
    }
  };

  const displayedError = error ?? summary.error;
  const visibleWorkflows =
    activeOnly || !canLaunch
      ? workflows.filter(
          (workflow) =>
            active[workflow.id]?.length || triggering === workflow.id,
        )
      : workflows;
  if (!visibleWorkflows.length) return null;

  return (
    <div className={cn("w-full space-y-2", className)}>
      <div className="flex flex-wrap gap-2">
        {visibleWorkflows.map((workflow) => {
          const runs = active[workflow.id] ?? [];
          const busy = runs.length > 0 || triggering === workflow.id;
          return (
            <div className="flex" key={workflow.id}>
              {runs.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      aria-label={t("manageRuns", { name: workflow.name })}
                      className={canLaunch ? "rounded-r-none" : undefined}
                      size="sm"
                      variant="outline"
                    >
                      <Spinner />
                      {!canLaunch && <span>{workflow.name}</span>}
                      {runs.length > 1 && (
                        <span className="text-xs tabular-nums">
                          {runs.length}
                        </span>
                      )}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-48">
                    {runs.map((run, index) => (
                      <div key={run.id}>
                        {index > 0 && <DropdownMenuSeparator />}
                        {runs.length > 1 && (
                          <DropdownMenuLabel className="text-xs text-muted-foreground">
                            {t("runNumber", { number: run.displayNumber })}
                          </DropdownMenuLabel>
                        )}
                        {["RUNNING", "WAITING", "BLOCKED"].includes(
                          run.status,
                        ) && (
                          <DropdownMenuItem
                            disabled={managingRun !== null}
                            onSelect={() => void lifecycle(run.id, "pause")}
                          >
                            <CirclePause />
                            {t("pause")}
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          disabled={managingRun !== null}
                          onSelect={() => void lifecycle(run.id, "cancel")}
                        >
                          <CircleStop />
                          {t("cancelRun")}
                        </DropdownMenuItem>
                        <DropdownMenuItem asChild>
                          <Link href={`/dashboard/workflows/runs/${run.id}`}>
                            <ExternalLink />
                            {t("quickActionView")}
                          </Link>
                        </DropdownMenuItem>
                      </div>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {canLaunch && (
                <WorkflowChoiceMenu
                  button={
                    <Button
                      className={
                        runs.length > 0 ? "-ml-px rounded-l-none" : undefined
                      }
                      disabled={triggering !== null}
                      size="sm"
                      title={
                        busy
                          ? t("startAnotherRun", { name: workflow.name })
                          : workflow.description || workflow.name
                      }
                      variant={workflow.quickActionButtonVariant}
                    >
                      {triggering === workflow.id ? (
                        <Spinner />
                      ) : (
                        <ConfigurationIcon
                          iconKey={workflow.quickActionIconKey}
                        />
                      )}
                      {workflow.name}
                    </Button>
                  }
                  choices={workflow.triggerChoices ?? []}
                  hasPlainTrigger={workflow.hasPlainTrigger ?? false}
                  onRun={(choice) => void trigger(workflow.id, choice)}
                />
              )}
            </div>
          );
        })}
      </div>
      {displayedError && (
        <Alert variant="destructive">
          <AlertDescription>{displayedError}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
