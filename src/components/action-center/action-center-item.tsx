"use client";

import { useState } from "react";
import {
  CheckCheck,
  ClipboardList,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Hammer,
  MessagesSquare,
  X,
  Waypoints,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";

import {
  WorktreeQuickActionBadges,
  WorktreeQuickActions,
} from "./worktree-quick-actions";
import { RequestMergeAction, RequestStatus } from "./request-status";
import { DateTime } from "@/components/common/date-time";
import { RunBuildControls } from "@/components/builds/run-build-controls";
import { useRunLabels } from "@/components/runs/run-labels";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { Link } from "@/i18n/navigation";
import { formatEnumLabel } from "@/lib/enum-label";
import { cn } from "@/lib/utils";
import {
  worktreeHighlightAccentClasses,
  worktreeHighlightBackgroundClasses,
} from "@/lib/worktree-highlight";

import { useActionCenter } from "./action-center-provider";
import { ActionCenterQuestionForm } from "./action-center-question-form";
import type {
  ActionCenterItem as ActionCenterItemView,
  ActionCenterResourceKind,
} from "./types";

const KIND_ICONS: Record<ActionCenterResourceKind, LucideIcon> = {
  PLAN: ClipboardList,
  SESSION: MessagesSquare,
  BUILD: Hammer,
  WORKFLOW: Waypoints,
  WORKTREE: FolderGit2,
  PULL_REQUEST: GitPullRequest,
  MERGE_REQUEST: GitPullRequest,
};

function itemTitle(item: ActionCenterItemView, kind: string): string {
  if (item.resourceKind === "PLAN" || item.resourceKind === "SESSION") {
    return `${kind} #${item.displayNumber}`;
  }
  if (item.resourceKind === "WORKFLOW" && item.displayNumber !== null) {
    return `${item.label} #${item.displayNumber}`;
  }
  if (item.request)
    return `${item.request.provider === "GITHUB" ? "#" : "!"}${item.request.number} ${item.label}`;
  return item.label;
}

function worktreeName(folder: string): string {
  const normalized = folder.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || folder;
}

function reasonClass(
  reason: ActionCenterItemView["reason"],
): string | undefined {
  if (
    reason === "QUESTION" ||
    reason === "REVIEW_REQUIRED" ||
    reason === "DIRTY_WORKTREE" ||
    reason === "WORKTREE_WITHOUT_REQUEST"
  )
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  if (reason === "UNRUN_BUILD")
    return "border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300";
  if (reason === "ACTIVE" || reason === "READY_TO_MERGE")
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  return undefined;
}

export function ActionCenterItem({
  item,
  compact = false,
}: {
  item: ActionCenterItemView;
  compact?: boolean;
}) {
  const t = useTranslations("actionCenter");
  const worktreesT = useTranslations("worktrees");
  const runLabels = useRunLabels();
  const { acknowledge, dismiss, refresh, reportError } = useActionCenter();
  const [acknowledging, setAcknowledging] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const Icon = KIND_ICONS[item.resourceKind];
  const kind = t(`kinds.${item.resourceKind}`);
  const title = itemTitle(item, kind);
  const isWorktree = item.resourceKind === "WORKTREE";
  const color = item.worktree?.highlightColor;
  const worktreePath = item.worktree
    ? (item.worktree.relativePath ?? worktreeName(item.worktree.folder))
    : null;
  const worktreeLocation =
    isWorktree && item.summary
      ? `${item.summary} · ${worktreePath}`
      : worktreePath;
  const worktreeLabel = item.worktree
    ? `${worktreeLocation}${item.worktree.branch ? ` · ${item.worktree.branch}` : ""}`
    : null;
  const branch =
    item.request?.branch ??
    item.worktree?.branch ??
    (isWorktree ? worktreesT("detached") : "—");
  const rawWorktreeSummary =
    item.resourceKind === "WORKFLOW" &&
    item.worktree &&
    item.summary === `WORKTREE:${item.worktree.id}`;
  const agentRun =
    item.resourceKind === "PLAN" || item.resourceKind === "SESSION";
  const statusLabel = agentRun
    ? runLabels.status(item.status)
    : formatEnumLabel(item.status);
  const phaseLabel = item.phase
    ? agentRun
      ? runLabels.phase(item.phase)
      : formatEnumLabel(item.phase)
    : null;
  const reasonBadges = [item.reason, item.secondaryReason].map((reason) => {
    if (!reason || (item.request && reason === "FAILED")) return null;
    return (
      <Badge
        key={reason}
        className={cn(
          compact && "h-4 px-1.5 py-0 text-[9px] leading-none",
          reasonClass(reason),
        )}
        variant={reason === "FAILED" ? "destructive" : "outline"}
      >
        {t(`reasons.${reason}`)}
      </Badge>
    );
  });

  const acknowledgeFailure = async () => {
    setAcknowledging(true);
    try {
      await acknowledge(item);
    } catch {
      // The provider exposes the error in both Action Center surfaces.
    } finally {
      setAcknowledging(false);
    }
  };

  const dismissItem = async () => {
    setDismissing(true);
    try {
      await dismiss(item);
    } catch {
      // The provider exposes the error in both Action Center surfaces.
    } finally {
      setDismissing(false);
    }
  };

  const actions = (
    <div
      className={cn(
        "flex shrink-0 flex-wrap items-center",
        compact ? "gap-1" : "gap-2",
      )}
    >
      {item.request && <RequestMergeAction item={item} compact={compact} />}
      {item.reason === "FAILED" &&
        item.request?.codebaseRepositoryId &&
        item.worktree && (
          <WorktreeQuickActions
            key={`${item.worktree.id}:${item.request.headSha}`}
            kind="FAILING_PIPELINE"
            compact={compact}
            name={title}
            repositoryId={item.request.codebaseRepositoryId}
            worktreeId={item.worktree.id}
            branch={item.request.branch}
            headSha={item.request.headSha}
            failingPipelines={item.request.failingPipelines ?? []}
          />
        )}
      {!compact && isWorktree && item.worktree?.codebaseRepositoryId && (
        <WorktreeQuickActions
          key={`${item.worktree.id}:${item.worktree.branch}:${item.worktree.headSha}`}
          kind="STANDARD"
          name={worktreeLabel ?? title}
          repositoryId={item.worktree.codebaseRepositoryId}
          worktreeId={item.worktree.id}
          branch={item.worktree.branch}
          headSha={item.worktree.headSha}
        />
      )}
      {item.buildRun && (
        <RunBuildControls
          buildId={item.buildRun.buildId}
          compact={compact}
          destinationType={item.buildRun.destinationType}
          onCompleted={refresh}
          onError={reportError}
          preferredDestination={item.buildRun.preferredDestination}
          size={compact ? "xs" : "sm"}
        />
      )}
      {item.failureFingerprint && (
        <Button
          aria-label={
            compact ? t("acknowledgeNamed", { name: title }) : undefined
          }
          disabled={acknowledging}
          onClick={() => void acknowledgeFailure()}
          size={compact ? "icon-xs" : "sm"}
          title={compact ? t("acknowledge") : undefined}
          type="button"
          variant="outline"
        >
          {acknowledging ? <Spinner /> : <CheckCheck />}
          {!compact && t("acknowledge")}
        </Button>
      )}
      {item.dismissalFingerprint && (
        <Button
          aria-label={compact ? t("dismissNamed", { name: title }) : undefined}
          disabled={dismissing}
          onClick={() => void dismissItem()}
          size={compact ? "icon-xs" : "sm"}
          title={compact ? t("dismiss") : undefined}
          type="button"
          variant="outline"
        >
          {dismissing ? <Spinner /> : <X />}
          {!compact && t("dismiss")}
        </Button>
      )}
    </div>
  );

  const worktreeLink = (item.worktree || (compact && item.request)) && (
    <Link
      className="flex min-w-0 max-w-full items-center gap-1 overflow-hidden font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
      href={
        item.worktree ? `/dashboard/worktrees/${item.worktree.id}` : item.href
      }
      title={compact ? undefined : (worktreeLabel ?? undefined)}
    >
      <GitBranch className="size-3 shrink-0" />
      <span className="min-w-0 truncate">
        {compact || isWorktree ? branch : worktreeLabel}
      </span>
    </Link>
  );
  const worktree =
    compact && worktreeLink ? (
      <HoverCard openDelay={200}>
        <HoverCardTrigger asChild>{worktreeLink}</HoverCardTrigger>
        <HoverCardContent
          align="start"
          className="w-72 max-w-[calc(100vw-2rem)] space-y-1 break-words"
          side="right"
        >
          {item.request && (
            <p className="text-xs font-medium">{item.request.repositoryName}</p>
          )}
          <p className="font-mono text-xs break-all">{branch}</p>
          {worktreeLocation && (
            <p className="font-mono text-xs break-all text-muted-foreground">
              {worktreeLocation}
            </p>
          )}
        </HoverCardContent>
      </HoverCard>
    ) : (
      worktreeLink
    );

  if (compact) {
    const question = item.questionBatches[0]?.questions[0];
    const description = isWorktree ? worktreeLocation : item.label;
    return (
      <div
        className={cn(
          "space-y-1.5 overflow-hidden border-b border-l-4 px-2 py-1.5 last:border-b-0",
          color
            ? cn(
                worktreeHighlightAccentClasses[color],
                worktreeHighlightBackgroundClasses[color],
              )
            : // Uncolored items keep the sidebar's neutral stripe and wash so
              // every row reads as a card, matching the notifications feed.
              "border-l-border bg-sidebar-accent/30 hover:bg-sidebar-accent/60",
        )}
        data-slot="action-center-compact-item"
      >
        <div className="flex items-start gap-1.5">
          <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <Link
              className="block truncate text-sm font-medium hover:underline"
              href={item.href}
            >
              {title}
            </Link>
            {item.resourceKind !== "WORKFLOW" &&
              description &&
              description !== title && (
                <p className="line-clamp-2 break-words text-xs leading-tight text-muted-foreground">
                  {description}
                </p>
              )}
          </div>
          {!item.request && (
            <div className="flex flex-col items-end gap-1">{reasonBadges}</div>
          )}
        </div>
        {item.request && (
          <RequestStatus item={item} compact>
            {reasonBadges}
          </RequestStatus>
        )}
        {question && (
          <p className="line-clamp-2 break-words text-xs leading-tight font-medium">
            {question.header || question.prompt}
          </p>
        )}
        {agentRun && item.status === "QUEUED" && (
          <p className="truncate text-xs leading-tight text-muted-foreground">
            {statusLabel}
            {phaseLabel && item.phase !== item.status ? ` · ${phaseLabel}` : ""}
          </p>
        )}
        {item.error && (
          <p className="line-clamp-2 break-words text-xs leading-tight text-destructive">
            {item.error}
          </p>
        )}
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5">
          <div className="min-w-0 overflow-hidden">{worktree}</div>
          {actions}
        </div>
      </div>
    );
  }

  return (
    <Card
      className={cn(
        "min-w-0",
        color && "border-l-4",
        color && worktreeHighlightAccentClasses[color],
        color && worktreeHighlightBackgroundClasses[color],
      )}
    >
      <CardHeader>
        <div className="flex min-w-0 items-start gap-3">
          <div className="mt-0.5 shrink-0 rounded-md border bg-background p-2">
            <Icon className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <CardTitle className="min-w-0 text-base">
              {item.request ? (
                <span className="flex min-w-0 gap-1.5">
                  <a
                    className="shrink-0 hover:underline"
                    href={item.request.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {item.request.provider === "GITHUB" ? "#" : "!"}
                    {item.request.number}
                  </a>
                  <Link
                    aria-label={title}
                    className="min-w-0 truncate hover:underline"
                    href={item.href}
                  >
                    {item.label}
                  </Link>
                </span>
              ) : (
                <Link
                  className="block truncate hover:underline"
                  href={item.href}
                >
                  {title}
                </Link>
              )}
            </CardTitle>
            <CardDescription
              className={cn(
                "mt-1 break-words",
                !item.request && "line-clamp-2",
              )}
            >
              {item.request ? (
                item.request.repositoryName
              ) : isWorktree ? (
                worktreeLocation
              ) : rawWorktreeSummary && item.worktree ? (
                <Link
                  className="block max-w-full truncate font-mono hover:text-foreground hover:underline"
                  href={`/dashboard/worktrees/${item.worktree.id}`}
                  title={worktreeLabel ?? undefined}
                >
                  {worktreePath}
                </Link>
              ) : item.resourceKind === "PLAN" ||
                item.resourceKind === "SESSION" ? (
                item.label
              ) : (
                item.summary || item.label
              )}
            </CardDescription>
          </div>
        </div>
        <CardAction>{actions}</CardAction>
      </CardHeader>
      <CardContent className="space-y-4">
        {item.request ? (
          <RequestStatus item={item}>
            {reasonBadges}
            <span className="text-xs text-muted-foreground">
              <DateTime value={item.updatedAt} />
            </span>
          </RequestStatus>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {reasonBadges}
            {isWorktree && item.worktree?.codebaseRepositoryId && (
              <WorktreeQuickActionBadges
                repositoryId={item.worktree.codebaseRepositoryId}
                worktreeId={item.worktree.id}
              />
            )}
            {!isWorktree && <Badge variant="secondary">{statusLabel}</Badge>}
            {item.phase && item.phase !== item.status && (
              <Badge variant="outline">{phaseLabel}</Badge>
            )}
            <span className="text-xs text-muted-foreground">
              <DateTime value={item.updatedAt} />
            </span>
          </div>
        )}
        {worktree}
        {item.error && (
          <Alert variant="destructive">
            <AlertDescription className="break-words">
              {item.error}
            </AlertDescription>
          </Alert>
        )}
        {item.questionBatches.map((batch) => (
          <ActionCenterQuestionForm batch={batch} item={item} key={batch.id} />
        ))}
      </CardContent>
    </Card>
  );
}
