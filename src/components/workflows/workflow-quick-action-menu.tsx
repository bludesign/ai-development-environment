"use client";

import { CirclePlay } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { ConfigurationIcon } from "@/components/builds/configuration-icon";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
  onControlPlaneRecovery,
} from "@/lib/control-plane-client";

import type { WorkflowTriggerChoice } from "./workflow-choice-menu";

type QuickActionKind = "STANDARD" | "FAILING_PIPELINE" | "GITHUB_ACTIONS";
type ResourceKind = "WORKTREE" | "GITHUB_PIPELINE" | "GITHUB_JOB";

type QuickAction = {
  id: string;
  name: string;
  description: string;
  quickActionIconKey: string;
  triggerChoices: WorkflowTriggerChoice[];
  hasPlainTrigger: boolean;
};

const quickActionCache = new Map<string, Promise<QuickAction[]>>();
const cacheListeners = new Set<() => void>();
let cacheController = new AbortController();
let disposeCacheSubscription: (() => void) | null = null;

function clearQuickActions() {
  // Prevent the transport from sharing an in-flight query with the next lookup.
  cacheController.abort();
  cacheController = new AbortController();
  quickActionCache.clear();
}

function loadQuickActions(
  key: string,
  kind: QuickActionKind,
  resourceKind: ResourceKind,
  repositoryId: string | null,
) {
  const existing = quickActionCache.get(key);
  if (existing) return existing;
  const request = controlPlaneRequest<{
    workflowQuickActions: QuickAction[];
  }>(
    `query WorkflowQuickActions(
      $kind: WorkflowQuickActionKind!
      $resourceKind: String!
      $repositoryId: ID
    ) {
      workflowQuickActions(
        kind: $kind
        resourceKind: $resourceKind
        repositoryId: $repositoryId
      ) {
        id name description quickActionIconKey
        hasPlainTrigger(resourceKind: $resourceKind)
        triggerChoices(resourceKind: $resourceKind) { key label description }
      }
    }`,
    { kind, resourceKind, repositoryId },
    { signal: cacheController.signal },
  ).then(({ workflowQuickActions }) => workflowQuickActions);
  quickActionCache.set(key, request);
  void request.catch(() => {
    if (quickActionCache.get(key) === request) quickActionCache.delete(key);
  });
  return request;
}

function ensureCacheInvalidation() {
  if (disposeCacheSubscription || typeof window === "undefined") return;
  const invalidate = () => {
    clearQuickActions();
    for (const listener of cacheListeners) listener();
  };
  const dispose = controlPlaneSubscriptions().subscribe<{
    workflowChanges: { definitionsChanged: boolean };
  }>(
    {
      query:
        "subscription QuickActionChanges { workflowChanges { definitionsChanged } }",
    },
    {
      next: (result) => {
        if (result.data?.workflowChanges.definitionsChanged) invalidate();
      },
      error: () => undefined,
      complete: () => undefined,
    },
  );
  const recover = onControlPlaneRecovery(invalidate);
  disposeCacheSubscription = () => {
    dispose();
    recover();
  };
}

export function useWorkflowQuickActions(
  kind: QuickActionKind,
  resourceKind: ResourceKind,
  repositoryId: string | null,
) {
  const key = JSON.stringify([kind, resourceKind, repositoryId]);
  const [result, setResult] = useState<{
    key: string;
    revision: number;
    workflows: QuickAction[];
  } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    ensureCacheInvalidation();
    const invalidate = () => setRevision((current) => current + 1);
    cacheListeners.add(invalidate);
    return () => {
      cacheListeners.delete(invalidate);
      if (!cacheListeners.size) {
        disposeCacheSubscription?.();
        disposeCacheSubscription = null;
        clearQuickActions();
      }
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    void loadQuickActions(key, kind, resourceKind, repositoryId)
      .then((workflows) => {
        if (!cancelled) setResult({ key, revision, workflows });
      })
      .catch(() => {
        if (!cancelled) setResult(null);
      });
    return () => {
      cancelled = true;
    };
  }, [key, kind, resourceKind, repositoryId, revision]);
  // Hide old actions immediately when the repository or published triggers change.
  return result?.key === key && result.revision === revision
    ? result.workflows
    : [];
}

export function WorkflowQuickActionMenuItems({
  workflows,
  triggering,
  onRun,
}: {
  workflows: QuickAction[];
  triggering: string | null;
  onRun: (workflowId: string, choice: string | null) => void;
}) {
  const t = useTranslations("workflows");
  const mobile = useIsMobile();
  const disabled = triggering !== null;
  return workflows.map((workflow) => {
    const label = (
      <>
        {triggering === workflow.id ? (
          <Spinner />
        ) : (
          <ConfigurationIcon iconKey={workflow.quickActionIconKey} />
        )}
        <span className="min-w-0 wrap-anywhere">{workflow.name}</span>
      </>
    );
    if (!workflow.triggerChoices?.length) {
      return (
        <DropdownMenuItem
          disabled={disabled || !workflow.hasPlainTrigger}
          key={workflow.id}
          onSelect={() => onRun(workflow.id, null)}
          title={workflow.description || undefined}
        >
          {label}
        </DropdownMenuItem>
      );
    }

    const choices = (
      <>
        {workflow.hasPlainTrigger && (
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => onRun(workflow.id, null)}
          >
            <CirclePlay /> {t("run")}
          </DropdownMenuItem>
        )}
        {workflow.triggerChoices.map((choice) => (
          <DropdownMenuItem
            disabled={disabled}
            key={choice.key}
            onSelect={() => onRun(workflow.id, choice.key)}
            title={choice.description || undefined}
          >
            <CirclePlay />{" "}
            <span className="min-w-0 wrap-anywhere">{choice.label}</span>
          </DropdownMenuItem>
        ))}
      </>
    );
    if (mobile) {
      return (
        <DropdownMenuGroup key={workflow.id} aria-label={workflow.name}>
          <DropdownMenuLabel className="flex items-center gap-1.5 [&_svg]:shrink-0">
            {label}
          </DropdownMenuLabel>
          {choices}
        </DropdownMenuGroup>
      );
    }
    return (
      <DropdownMenuSub key={workflow.id}>
        <DropdownMenuSubTrigger disabled={disabled}>
          {label}
        </DropdownMenuSubTrigger>
        <DropdownMenuPortal>
          <DropdownMenuSubContent
            collisionPadding={8}
            className="max-h-(--radix-dropdown-menu-content-available-height) max-w-64 overflow-y-auto"
          >
            {choices}
          </DropdownMenuSubContent>
        </DropdownMenuPortal>
      </DropdownMenuSub>
    );
  });
}
