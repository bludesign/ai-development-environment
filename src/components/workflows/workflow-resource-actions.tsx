"use client";

import { Workflow } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { controlPlaneRequest } from "@/lib/control-plane-client";

import {
  useWorkflowQuickActions,
  WorkflowQuickActionMenuItems,
} from "./workflow-quick-action-menu";
import { WorkflowResourcePanel } from "./workflow-resource-panel";

export type WorkflowMenuResource = {
  kind: "GITHUB_PIPELINE" | "GITHUB_JOB";
  id: string;
  repositoryId: string | null;
  sessionData: Record<string, unknown>;
};

export function WorkflowResourceMenuItems({
  resource,
  onError,
  onOpenLinked,
}: {
  resource: WorkflowMenuResource;
  onError: (error: string | null) => void;
  onOpenLinked: () => void;
}) {
  const t = useTranslations("workflows");
  const workflows = useWorkflowQuickActions(
    "GITHUB_ACTIONS",
    resource.kind,
    resource.repositoryId,
  );
  const [triggering, setTriggering] = useState<string | null>(null);

  const trigger = useCallback(
    async (workflowId: string, choice: string | null) => {
      setTriggering(workflowId);
      try {
        await controlPlaneRequest(
          `mutation TriggerGitHubResourceWorkflow($input: TriggerWorkflowInput!) {
            triggerWorkflow(input: $input) { id }
          }`,
          {
            input: {
              workflowId,
              sessionData: resource.sessionData,
              resourceKind: resource.kind,
              resourceId: resource.id,
              subjectKey: `${resource.kind}:${resource.id}`,
              choice,
            },
          },
        );
        onError(null);
      } catch (value) {
        onError(value instanceof Error ? value.message : String(value));
      } finally {
        setTriggering(null);
      }
    },
    [onError, resource],
  );

  return (
    <>
      {workflows.length ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t("quickActions")}</DropdownMenuLabel>
          <WorkflowQuickActionMenuItems
            workflows={workflows}
            triggering={triggering}
            onRun={trigger}
          />
        </>
      ) : null}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={onOpenLinked}>
        <Workflow /> {t("resourceWorkflows")}
      </DropdownMenuItem>
    </>
  );
}

export function WorkflowResourceDialog({
  resource,
  open,
  onOpenChange,
}: {
  resource: WorkflowMenuResource;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("workflows");
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>{t("resourceWorkflows")}</DialogTitle>
          <DialogDescription>
            {t("resourceWorkflowsDescription")}
          </DialogDescription>
        </DialogHeader>
        <WorkflowResourcePanel
          resourceId={resource.id}
          resourceKind={resource.kind}
          sessionData={resource.sessionData}
        />
      </DialogContent>
    </Dialog>
  );
}
