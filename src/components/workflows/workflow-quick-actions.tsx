"use client";

import { CirclePause, CircleStop, ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
import {
  useWorkflowTargetSummary,
  type WorkflowActiveRunSummary,
} from "./workflow-target-summaries";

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

function useQuickActionRuns(worktreeId: string) {
  const summary = useWorkflowTargetSummary({
    resourceKind: "WORKTREE",
    resourceId: worktreeId,
  });
  const [managingRun, setManagingRun] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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

  return {
    active,
    error: error ?? summary.error,
    setError,
    refresh: summary.refresh,
    menu: { disabled: managingRun !== null, onManage: lifecycle },
  };
}

function WorkflowRunMenu({
  name,
  runs,
  variant,
  disabled,
  onManage,
}: {
  name: string;
  runs: WorkflowActiveRunSummary[];
  variant: "badge" | "split" | "standalone";
  disabled: boolean;
  onManage: (runId: string, action: "pause" | "cancel") => Promise<void>;
}) {
  const t = useTranslations("workflows");
  const label = t("manageRuns", { name });
  const count =
    runs.length > 1 ? t("runCount", { count: runs.length }) : undefined;
  const indicator = (
    <>
      <Spinner aria-hidden="true" className="shrink-0" />
      {variant !== "split" && <span className="truncate">{name}</span>}
      {runs.length > 1 && (
        <span className="text-xs tabular-nums">{runs.length}</span>
      )}
    </>
  );
  return (
    <DropdownMenu>
      {variant === "badge" ? (
        <Badge
          asChild
          variant="outline"
          className="max-w-full cursor-pointer border-blue-500/40 bg-blue-500/10 text-blue-700 hover:bg-blue-500/20 data-[state=open]:bg-blue-500/20 pointer-coarse:h-8 dark:text-blue-300"
        >
          <DropdownMenuTrigger
            aria-label={label}
            aria-description={count}
            title={label}
          >
            {indicator}
          </DropdownMenuTrigger>
        </Badge>
      ) : (
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={label}
            aria-description={count}
            className={variant === "split" ? "rounded-r-none" : undefined}
            size="sm"
            variant="outline"
          >
            {indicator}
          </Button>
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="start" className="min-w-48">
        {runs.map((run, index) => (
          <div key={run.id}>
            {index > 0 && <DropdownMenuSeparator />}
            {runs.length > 1 && (
              <DropdownMenuLabel className="text-xs text-muted-foreground">
                {t("runNumber", { number: run.displayNumber })}
              </DropdownMenuLabel>
            )}
            {["RUNNING", "WAITING", "BLOCKED"].includes(run.status) && (
              <DropdownMenuItem
                disabled={disabled}
                onSelect={() => void onManage(run.id, "pause")}
              >
                <CirclePause />
                {t("pause")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={disabled}
              onSelect={() => void onManage(run.id, "cancel")}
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
  );
}

export function WorkflowQuickActionBadges({
  worktreeId,
  workflows,
}: {
  worktreeId: string;
  workflows: Pick<QuickActionWorkflow, "id" | "name">[];
}) {
  const { active, error, menu } = useQuickActionRuns(worktreeId);
  return (
    <>
      {workflows.map(({ id, name }) =>
        active[id]?.length ? (
          <WorkflowRunMenu
            key={id}
            name={name}
            runs={active[id]}
            variant="badge"
            {...menu}
          />
        ) : null,
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </>
  );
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
  const { active, error, setError, refresh, menu } =
    useQuickActionRuns(worktreeId);
  const { triggering, trigger } = useWorktreeQuickAction({
    worktreeId,
    sessionData,
    onError: setError,
    refresh,
  });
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
                <WorkflowRunMenu
                  name={workflow.name}
                  runs={runs}
                  variant={canLaunch ? "split" : "standalone"}
                  {...menu}
                />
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
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
