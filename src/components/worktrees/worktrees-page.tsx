"use client";

import { OutOfDateBadge } from "@/components/builds/out-of-date-badge";
import { WorktreeActiveOperations } from "./worktree-active-operations";
import { WorktreeMergeFollowUps } from "./worktree-merge-follow-ups";

import { useActiveAgent } from "@/components/active-agent/active-agent-provider";

import { createLiveRefresh } from "@/lib/live-refresh";
import {
  createRefreshCoalescer,
  type RefreshCoalescer,
} from "@/lib/refresh-coalescer";

import {
  ANDROID_BUILD_JOB_KIND,
  IOS_BUILD_JOB_KIND,
} from "@ai-development-environment/agent-contract/builds";
import {
  WORKTREE_BRANCH_RENAME_CAPABILITY,
  WORKTREE_PUBLISH_CAPABILITY,
  type WorktreeOperation,
} from "@ai-development-environment/agent-contract/worktrees";
import {
  Archive,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Copy,
  Code2,
  Download,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Grid2X2,
  List,
  LockOpen,
  MoreHorizontal,
  MoveRight,
  Paintbrush,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Tags,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  FormEvent,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { buildStatusVariant } from "@/components/builds/build-format";
import { displayedRepositoryPath as displayedWorktreePath } from "@/lib/agent-paths";
import { useRebuildBuild } from "@/components/builds/rebuild-button";
import { RunBuildControls } from "@/components/builds/run-build-controls";
import { StartBuildButton } from "@/components/builds/start-build-dialog";
import { isRunnableBuildArtifact } from "@/components/builds/types";
import {
  AutoMergeButton,
  AutoSyncButton,
} from "@/components/worktrees/worktree-automation-buttons";
import { WorkflowQuickActions } from "@/components/workflows/workflow-quick-actions";
import { CommandQuickActions } from "@/components/commands/command-quick-actions";
import { CustomCommandDialog } from "@/components/commands/custom-command-dialog";
import { PipelineMenu } from "@/components/github/pipeline-menu";
import { PullRequestMenu } from "@/components/github/pull-request-menu";
import { AssignReviewersButton } from "@/components/reviewers/assign-reviewers-button";
import { WorktreeReviewStatusPopover } from "@/components/reviewers/worktree-review-status-popover";
import { MergeRequestMenu } from "@/components/gitlab/merge-request-menu";
import { gitLabCommentsHref } from "@/components/gitlab/merge-request-links";
import {
  GitLabApprovalBadge,
  gitLabStatusColors,
} from "@/components/gitlab/merge-request-status";
import { GitLabWorktreePipelinesMenu } from "@/components/gitlab/worktree-pipelines-menu";
import { pullRequestCommentsHref } from "@/components/github/pull-request-links";
import { JiraTicketDrawer } from "@/components/jira/ticket-drawer";
import { useJiraTicketChanges } from "@/components/jira/use-jira-ticket-changes";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import {
  SearchableSelect,
  type SearchableSelectOption,
} from "@/components/common/searchable-select";
import { Spinner } from "@/components/ui/spinner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Textarea } from "@/components/ui/textarea";
import { copyText, createClientId } from "@/lib/browser-utils";
import { formatDateValue } from "@/lib/date-format";
import { worktreeHighlightSurfaceClasses } from "@/lib/worktree-highlight";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
  onControlPlaneRecovery,
} from "@/lib/control-plane-client";
import { cn } from "@/lib/utils";
import { Link, useRouter } from "@/i18n/navigation";
import { useSearchParams } from "next/navigation";
import type { JiraTicketDetail } from "@/services/jira/types";

import {
  WorktreeBranchForm,
  type WorktreeBranchSelection,
  type WorktreeBranchTarget,
} from "./worktree-branch-form";
import { QuickActionsRow } from "./quick-actions-row";
import { WorktreeDetailPanel } from "./worktree-detail-panel";
import { WorktreeFetchProgress } from "./worktree-fetch-progress";
import { WorktreeLoadingStatus } from "./worktree-loading-status";
import { useWorktreeLoading } from "./use-worktree-loading";
import { useIntegrationAvailability } from "./use-integration-availability";
import { useWorktreeFetch } from "./use-worktree-fetch";
import {
  CODEBASE_FIELDS,
  WORKTREE_FIELDS,
  WORKTREE_HEAD_PIPELINE_FIELDS,
  WORKTREE_QUICK_ACTION_FIELDS,
  WORKTREE_LIST_FIELDS,
  WORKTREE_SYNC_BATCH_FIELDS,
} from "./worktree-graphql";
import {
  inspectWorktree,
  useLiveWorktree,
  useQueuedWorktreeInspection,
  useWorktreeActivitySubscription,
  type WorktreeActivity,
} from "./worktree-inspection";
import {
  waitForWorktreeJob,
  waitForWorktreeMove,
  waitForWorktreeOperationJob,
} from "./worktree-jobs";
import { WorktreeErrorAlert } from "./worktree-error-alert";
import { WorktreeRunBadges } from "./worktree-run-badges";
import { WorktreeFailingPipelineItem } from "./worktree-failing-pipeline-item";
import { WorktreeRebaseConflictItem } from "./worktree-rebase-conflict-item";
import { WorktreeBulkBranch } from "./worktree-bulk-branch";
import { WorktreeBulkMerge } from "./worktree-bulk-merge";
import { WorktreeBulkSync } from "./worktree-bulk-sync";
import {
  shouldNavigateWorktreeSurface,
  worktreeDetailHref,
} from "./worktree-navigation";

import type {
  Worktree,
  WorktreeAgentGroup,
  WorktreeCodebaseGroup,
  WorktreeDetail,
  WorktreeLatestBuild,
  WorktreeMove,
  WorktreeOverview,
  WorktreeTag,
} from "./types";

const COLORS = [
  "gray",
  "stone",
  "red",
  "rose",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "lavender",
  "maroon",
  "brown",
  "olive",
  "navy",
] as const;
const LAYOUT_KEY = "worktrees-layout";
const GROUP_BY_KEY = "worktrees-group-by";
/** This is where people watch their own operations, so stay close to live. */
const OVERVIEW_EVENT_REFRESH_INTERVAL_MS = 1_000;
const OVERVIEW_RECONCILE_INTERVAL_MS = 30_000;
const FILTERS_KEY = "worktrees-filters";
const ALL_FILTER_VALUE = "__all__";
const DIRTY_FILTER_VALUE = "dirty";
const CLEAN_FILTER_VALUE = "clean";
const NON_DEFAULT_BRANCH_FILTER_VALUE = "non-default";
const OPEN_PULL_REQUEST_FILTER_VALUE = "open-pull-requests";

export type WorktreeListFilters = {
  query: string;
  agentId: string | null;
  repositoryId: string | null;
  dirty: boolean | null;
  nonDefaultBranch: boolean;
  openPullRequests?: boolean;
};

type StoredFilters = {
  query: string;
  agentId: string;
  repositoryId: string;
  changes: string;
  branches: string;
};

// The app scoped views keep their own filters so switching between an app and
// the full list never overwrites the other's selection.
function filtersStorageKey(appId?: string) {
  return appId ? `${FILTERS_KEY}:${appId}` : FILTERS_KEY;
}

function readStoredFilters(appId?: string): StoredFilters {
  const fallback: StoredFilters = {
    query: "",
    agentId: ALL_FILTER_VALUE,
    repositoryId: ALL_FILTER_VALUE,
    changes: ALL_FILTER_VALUE,
    branches: ALL_FILTER_VALUE,
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(filtersStorageKey(appId));
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const stored = parsed as Record<string, unknown>;
    return {
      query: typeof stored.query === "string" ? stored.query : fallback.query,
      agentId:
        typeof stored.agentId === "string" ? stored.agentId : fallback.agentId,
      repositoryId:
        typeof stored.repositoryId === "string"
          ? stored.repositoryId
          : fallback.repositoryId,
      changes:
        stored.changes === DIRTY_FILTER_VALUE ||
        stored.changes === CLEAN_FILTER_VALUE
          ? stored.changes
          : fallback.changes,
      branches:
        stored.branches === NON_DEFAULT_BRANCH_FILTER_VALUE ||
        stored.branches === OPEN_PULL_REQUEST_FILTER_VALUE
          ? stored.branches
          : fallback.branches,
    };
  } catch {
    return fallback;
  }
}

export function worktreeIsDirty(
  worktree: Pick<Worktree, "hasStagedChanges" | "hasUnstagedChanges">,
) {
  return worktree.hasStagedChanges || worktree.hasUnstagedChanges;
}

export function applyJiraTicketToWorktreeOverview(
  overview: WorktreeOverview,
  ticket: Pick<JiraTicketDetail, "key" | "summary" | "status">,
): WorktreeOverview {
  const issueKey = ticket.key.trim().toUpperCase();
  return {
    ...overview,
    agents: overview.agents.map((agentGroup) => ({
      ...agentGroup,
      codebases: agentGroup.codebases.map((group) => ({
        ...group,
        worktrees: group.worktrees.map((worktree) =>
          worktree.ticketKey?.trim().toUpperCase() === issueKey
            ? {
                ...worktree,
                ticketTitle: ticket.summary,
                ticketStatus: ticket.status,
              }
            : worktree,
        ),
      })),
    })),
  };
}

function matchesWorktreeSearch(values: Array<unknown>, query: string) {
  return values.some(
    (value) =>
      (typeof value === "string" || typeof value === "number") &&
      String(value).toLocaleLowerCase().includes(query),
  );
}

export function filterWorktreeAgentGroups(
  agents: WorktreeAgentGroup[],
  filters: WorktreeListFilters,
): WorktreeAgentGroup[] {
  const query = filters.query.trim().toLocaleLowerCase();
  if (
    !query &&
    !filters.agentId &&
    !filters.repositoryId &&
    filters.dirty === null &&
    !filters.nonDefaultBranch &&
    !filters.openPullRequests
  ) {
    return agents;
  }
  return agents.flatMap((agentGroup) => {
    if (filters.agentId && agentGroup.agent.id !== filters.agentId) return [];
    const agentMatches =
      query.length > 0 &&
      matchesWorktreeSearch(
        [agentGroup.agent.id, agentGroup.agent.name, agentGroup.agent.hostname],
        query,
      );
    const codebases = agentGroup.codebases.flatMap((group) => {
      if (
        filters.repositoryId &&
        group.repository.id !== filters.repositoryId
      ) {
        return [];
      }
      const groupMatches =
        query.length > 0 &&
        matchesWorktreeSearch(
          [
            group.repository.id,
            group.repository.name,
            group.repository.description,
            group.repository.canonicalOrigin,
            group.repository.displayOrigin,
            group.codebase.id,
            group.codebase.folder,
            group.codebase.observedOrigin,
            group.codebase.branch,
            group.codebase.defaultBranch,
          ],
          query,
        );
      const searched =
        !query || agentMatches || groupMatches
          ? group.worktrees
          : group.worktrees.filter((worktree) =>
              matchesWorktreeSearch(
                [
                  worktree.id,
                  worktree.branch,
                  worktree.folder,
                  worktree.relativePath,
                  worktree.ticketKey,
                  worktree.ticketTitle,
                  worktree.ticketStatus,
                  worktree.pullRequest?.number,
                  worktree.pullRequest?.title,
                  worktree.pullRequest?.repositoryNameWithOwner,
                  worktree.pullRequest?.jiraKey,
                  ...worktree.tags.map((tag) => tag.name),
                ],
                query,
              ),
            );
      const changedWorktrees =
        filters.dirty === null
          ? searched
          : searched.filter(
              (worktree) => worktreeIsDirty(worktree) === filters.dirty,
            );
      const branchWorktrees = filters.nonDefaultBranch
        ? changedWorktrees.filter(
            (worktree) => !worktreeIsDefaultBranch(worktree, group),
          )
        : changedWorktrees;
      const worktrees = filters.openPullRequests
        ? branchWorktrees.filter(
            (worktree) => worktree.pullRequest?.state === "OPEN",
          )
        : branchWorktrees;
      return worktrees.length ? [{ ...group, worktrees }] : [];
    });
    return codebases.length ? [{ ...agentGroup, codebases }] : [];
  });
}

export type WorktreeRepositoryGroup = {
  repository: WorktreeCodebaseGroup["repository"];
  entries: Array<{
    agentGroup: WorktreeAgentGroup;
    group: WorktreeCodebaseGroup;
  }>;
};

function worktreeIsDefaultBranch(
  worktree: Worktree,
  group: WorktreeCodebaseGroup,
) {
  return (
    worktree.isDefaultBranch ??
    Boolean(worktree.branch && worktree.branch === group.codebase.defaultBranch)
  );
}

/** Keep defaults last within each checkout subgroup without moving subgroups. */
export function defaultBranchSections<
  T extends { group: WorktreeCodebaseGroup },
>(entries: T[]): T[] {
  return entries.map((entry) => {
    const ordinary: Worktree[] = [];
    const defaults: Worktree[] = [];
    for (const worktree of entry.group.worktrees) {
      (worktreeIsDefaultBranch(worktree, entry.group)
        ? defaults
        : ordinary
      ).push(worktree);
    }
    return {
      ...entry,
      group: { ...entry.group, worktrees: [...ordinary, ...defaults] },
    };
  });
}

export function groupWorktreesByRepository(
  agents: WorktreeAgentGroup[],
): WorktreeRepositoryGroup[] {
  const repositories = new Map<string, WorktreeRepositoryGroup>();
  agents.forEach((agentGroup) =>
    agentGroup.codebases.forEach((group) => {
      const existing = repositories.get(group.repository.id);
      if (existing) existing.entries.push({ agentGroup, group });
      else
        repositories.set(group.repository.id, {
          repository: group.repository,
          entries: [{ agentGroup, group }],
        });
    }),
  );
  return [...repositories.values()].sort((left, right) =>
    left.repository.name.localeCompare(right.repository.name),
  );
}

export { displayedWorktreePath };

function replaceIssueParam(issueKey: string | null) {
  const params = new URLSearchParams(window.location.search);
  if (issueKey) params.set("issue", issueKey);
  else params.delete("issue");
  const query = params.toString();
  window.history.pushState(
    null,
    "",
    `${window.location.pathname}${query ? `?${query}` : ""}`,
  );
}

type Layout = "cards" | "table";
type GroupBy = "agent" | "repository";

export function worktreeChangeActionState(
  worktree: Pick<Worktree, "hasStagedChanges" | "hasUnstagedChanges">,
) {
  const hasChanges = worktreeIsDirty(worktree);
  const allChangesStaged =
    worktree.hasStagedChanges && !worktree.hasUnstagedChanges;
  return {
    hasChanges,
    stageOperation: allChangesStaged
      ? ("UNSTAGE_ALL" as const)
      : ("STAGE_ALL" as const),
  };
}

export function worktreeBranchIsTaken(
  overview: WorktreeOverview,
  codebaseId: string,
  branch: string,
  excludingWorktreeId: string,
): boolean {
  return overview.agents.some((agentGroup) =>
    agentGroup.codebases.some(
      (group) =>
        group.codebase.id === codebaseId &&
        group.worktrees.some(
          (candidate) =>
            candidate.id !== excludingWorktreeId && candidate.branch === branch,
        ),
    ),
  );
}

const tagColorClasses: Record<string, string> = {
  gray: "border-slate-500/40 bg-slate-500/15 text-slate-700 dark:text-slate-300",
  stone:
    "border-stone-500/40 bg-stone-500/15 text-stone-700 dark:text-stone-300",
  red: "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300",
  rose: "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300",
  orange:
    "border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-300",
  amber:
    "border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300",
  yellow:
    "border-yellow-500/40 bg-yellow-500/15 text-yellow-800 dark:text-yellow-300",
  lime: "border-lime-500/40 bg-lime-500/15 text-lime-800 dark:text-lime-300",
  green:
    "border-green-500/40 bg-green-500/15 text-green-700 dark:text-green-300",
  emerald:
    "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  teal: "border-teal-500/40 bg-teal-500/15 text-teal-700 dark:text-teal-300",
  cyan: "border-cyan-500/40 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
  sky: "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300",
  blue: "border-blue-500/40 bg-blue-500/15 text-blue-700 dark:text-blue-300",
  indigo:
    "border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
  violet:
    "border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300",
  purple:
    "border-purple-500/40 bg-purple-500/15 text-purple-700 dark:text-purple-300",
  fuchsia:
    "border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300",
  pink: "border-pink-500/40 bg-pink-500/15 text-pink-700 dark:text-pink-300",
  lavender:
    "border-lavender-500/40 bg-lavender-500/15 text-lavender-700 dark:text-lavender-300",
  maroon:
    "border-maroon-500/40 bg-maroon-500/15 text-maroon-700 dark:text-maroon-300",
  brown:
    "border-brown-500/40 bg-brown-500/15 text-brown-700 dark:text-brown-300",
  olive:
    "border-olive-500/40 bg-olive-500/15 text-olive-700 dark:text-olive-300",
  navy: "border-navy-500/40 bg-navy-500/15 text-navy-700 dark:text-navy-300",
};

const colorSwatchClasses: Record<string, string> = {
  gray: "border-slate-600 bg-slate-500",
  stone: "border-stone-600 bg-stone-500",
  red: "border-red-600 bg-red-500",
  rose: "border-rose-600 bg-rose-500",
  orange: "border-orange-600 bg-orange-500",
  amber: "border-amber-600 bg-amber-500",
  yellow: "border-yellow-600 bg-yellow-500",
  lime: "border-lime-600 bg-lime-500",
  green: "border-green-600 bg-green-500",
  emerald: "border-emerald-600 bg-emerald-500",
  teal: "border-teal-600 bg-teal-500",
  cyan: "border-cyan-600 bg-cyan-500",
  sky: "border-sky-600 bg-sky-500",
  blue: "border-blue-600 bg-blue-500",
  indigo: "border-indigo-600 bg-indigo-500",
  violet: "border-violet-600 bg-violet-500",
  purple: "border-purple-600 bg-purple-500",
  fuchsia: "border-fuchsia-600 bg-fuchsia-500",
  pink: "border-pink-600 bg-pink-500",
  lavender: "border-lavender-600 bg-lavender-500",
  maroon: "border-maroon-600 bg-maroon-500",
  brown: "border-brown-600 bg-brown-500",
  olive: "border-olive-600 bg-olive-500",
  navy: "border-navy-600 bg-navy-500",
};

/**
 * Swatches sit on a toggle, whose hover and selected states both paint
 * `bg-muted` — which would wash the swatch out to gray exactly when the user is
 * pointing at or has picked it. These pin the fill to the swatch's own color in
 * those states so selection reads purely as the ring around it.
 */
const colorSwatchStateClasses: Record<string, string> = {
  gray: "hover:bg-slate-500 data-[state=on]:bg-slate-500",
  stone: "hover:bg-stone-500 data-[state=on]:bg-stone-500",
  red: "hover:bg-red-500 data-[state=on]:bg-red-500",
  rose: "hover:bg-rose-500 data-[state=on]:bg-rose-500",
  orange: "hover:bg-orange-500 data-[state=on]:bg-orange-500",
  amber: "hover:bg-amber-500 data-[state=on]:bg-amber-500",
  yellow: "hover:bg-yellow-500 data-[state=on]:bg-yellow-500",
  lime: "hover:bg-lime-500 data-[state=on]:bg-lime-500",
  green: "hover:bg-green-500 data-[state=on]:bg-green-500",
  emerald: "hover:bg-emerald-500 data-[state=on]:bg-emerald-500",
  teal: "hover:bg-teal-500 data-[state=on]:bg-teal-500",
  cyan: "hover:bg-cyan-500 data-[state=on]:bg-cyan-500",
  sky: "hover:bg-sky-500 data-[state=on]:bg-sky-500",
  blue: "hover:bg-blue-500 data-[state=on]:bg-blue-500",
  indigo: "hover:bg-indigo-500 data-[state=on]:bg-indigo-500",
  violet: "hover:bg-violet-500 data-[state=on]:bg-violet-500",
  purple: "hover:bg-purple-500 data-[state=on]:bg-purple-500",
  fuchsia: "hover:bg-fuchsia-500 data-[state=on]:bg-fuchsia-500",
  pink: "hover:bg-pink-500 data-[state=on]:bg-pink-500",
  lavender: "hover:bg-lavender-500 data-[state=on]:bg-lavender-500",
  maroon: "hover:bg-maroon-500 data-[state=on]:bg-maroon-500",
  brown: "hover:bg-brown-500 data-[state=on]:bg-brown-500",
  olive: "hover:bg-olive-500 data-[state=on]:bg-olive-500",
  navy: "hover:bg-navy-500 data-[state=on]:bg-navy-500",
};

function reviewClass(value: string) {
  if (value === "APPROVED")
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  if (value === "CHANGES_REQUESTED")
    return "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300";
  return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
}

export function WorktreesPage({
  appId,
  scopeRepositoryIds,
}: {
  appId?: string;
  scopeRepositoryIds?: string[];
}) {
  const t = useTranslations("worktrees");
  const searchParams = useSearchParams();
  const [jiraIssueKey, setJiraIssueKey] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get("issue");
  });
  const [overview, setOverview] = useState<WorktreeOverview | null>(null);
  const [layout, setLayout] = useState<Layout>(() => {
    if (typeof window === "undefined") return "cards";
    const saved = window.localStorage.getItem(LAYOUT_KEY);
    return saved === "table" ? "table" : "cards";
  });
  const [groupBy, setGroupBy] = useState<GroupBy>(() => {
    if (typeof window === "undefined") return "agent";
    const saved = window.localStorage.getItem(GROUP_BY_KEY);
    return saved === "repository" ? "repository" : "agent";
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inspectionRefreshToken, setInspectionRefreshToken] = useState(0);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const globalAgent = useActiveAgent();
  const activeAgentTranslations = useTranslations("activeAgent");
  const [storedFilters] = useState(() => readStoredFilters(appId));
  const [query, setQuery] = useState(storedFilters.query);
  const [agentFilter, setAgentFilter] = useState(storedFilters.agentId);
  const [repositoryFilter, setRepositoryFilter] = useState(
    storedFilters.repositoryId,
  );
  const [savedChangesFilter, setChangesFilter] = useState(
    storedFilters.changes,
  );
  const [savedBranchFilter, setBranchFilter] = useState(storedFilters.branches);
  const requestedChanges = searchParams.get("changes");
  const requestedBranches = searchParams.get("branches");
  const changesFilter =
    requestedChanges === "all"
      ? ALL_FILTER_VALUE
      : requestedChanges === DIRTY_FILTER_VALUE ||
          requestedChanges === CLEAN_FILTER_VALUE
        ? requestedChanges
        : savedChangesFilter;
  const branchFilter =
    requestedBranches === "all"
      ? ALL_FILTER_VALUE
      : requestedBranches === NON_DEFAULT_BRANCH_FILTER_VALUE ||
          requestedBranches === OPEN_PULL_REQUEST_FILTER_VALUE
        ? requestedBranches
        : savedBranchFilter;

  const updateLinkedFilter = (key: "changes" | "branches", value: string) => {
    if (!searchParams.has(key)) return;
    const params = new URLSearchParams(window.location.search);
    params.set(key, value === ALL_FILTER_VALUE ? "all" : value);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?${params}${window.location.hash}`,
    );
  };
  const latestLoad = useRef(0);
  const integrations = useIntegrationAvailability();
  const {
    timings,
    begin: beginLoad,
    failed: failLoad,
    saved: savedLoad,
    forceNext,
    retry: retryEnrichment,
  } = useWorktreeLoading(appId, setOverview, { integrations });

  const overviewOwner = useRef<RefreshCoalescer | null>(null);
  const load = useCallback(
    // Background invalidations display errors through fetchOverview. Explicit
    // completion refreshes below retain the rejection so success is truthful.
    () =>
      overviewOwner.current?.refresh().catch(() => undefined) ??
      Promise.resolve(),
    [],
  );
  const refreshPage = useCallback(async () => {
    const owner = overviewOwner.current;
    if (!owner) return;
    await owner.refresh();
    if (overviewOwner.current === owner)
      setInspectionRefreshToken((value) => value + 1);
  }, []);
  const fetchOperation = useWorktreeFetch({
    scopeKey: appId ?? "all-worktrees",
    refreshPage,
  });
  const fetchOverview = useCallback(
    async (signal: AbortSignal) => {
      const request = ++latestLoad.current;
      beginLoad();
      try {
        const data = await controlPlaneRequest<{
          worktreeOverview: WorktreeOverview;
        }>(
          `query WorktreeOverview($appId: ID) {
          worktreeOverview(appId: $appId, savedOnly: true) {
            durationMs
            hiddenCount
            inProgressRunCounts { worktreeId sessionCount planCount }
            settings { editorVariant updatedAt }
            tags { id name color createdAt updatedAt }
            activeMoves {
              id sourceWorktreeId sourceCodebaseId targetCodebaseId targetWorktreeId destinationMode
              branch headSha deleteSource status sourceJobId targetJobId cleanupJobId error warning
              createdAt updatedAt finishedAt
            }
            activeSyncBatches { ${WORKTREE_SYNC_BATCH_FIELDS} }
            agents {
              agent { id name hostname capabilities baseRepoDirectory connectionStatus }
              codebases {
                hasPreparations iosBuildConfigured androidProjectEnabled androidBuildConfigured
                blockingJob { id agentId kind status error createdAt startedAt finishedAt updatedAt }
                quickActions { ${WORKTREE_QUICK_ACTION_FIELDS} }
                mergeConflictQuickActions { ${WORKTREE_QUICK_ACTION_FIELDS} }
                failingPipelineQuickActions { ${WORKTREE_QUICK_ACTION_FIELDS} }
                repository { id canonicalOrigin displayOrigin name description jiraBranchRegex defaultBranchPatterns keepBaseBranchUpToDate createdAt updatedAt }
                codebase { ${CODEBASE_FIELDS} }
                worktrees { ${WORKTREE_HEAD_PIPELINE_FIELDS} ${WORKTREE_LIST_FIELDS} }
              }
            }
          }
        }`,
          { appId: appId ?? null },
          { signal },
        );
        if (request !== latestLoad.current || signal.aborted) return;
        savedLoad(data.worktreeOverview);
        setLoadError(null);
      } catch (value) {
        if (signal.aborted) return;
        if (request === latestLoad.current && !signal.aborted)
          setLoadError(value instanceof Error ? value.message : String(value));
        if (request === latestLoad.current)
          failLoad(value instanceof Error ? value.message : String(value));
        throw value;
      } finally {
        if (request === latestLoad.current && !signal.aborted)
          setLoading(false);
      }
    },
    [appId, beginLoad, failLoad, savedLoad],
  );

  useJiraTicketChanges(() => void load());

  useEffect(() => {
    const owner = createRefreshCoalescer(fetchOverview);
    overviewOwner.current = owner;
    const recovery = onControlPlaneRecovery(
      (event) => {
        const refresh = event?.initialConnection
          ? owner.refreshIfIdle()
          : owner.refresh();
        void refresh.catch(() => undefined);
      },
      { includeInitial: true },
    );
    return () => {
      owner.dispose();
      recovery();
      if (overviewOwner.current === owner) overviewOwner.current = null;
    };
  }, [fetchOverview]);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    // Every agent scan and every build step reports here. A burst costs one
    // saved read, a hidden tab reads nothing, and the poll only covers an
    // event the socket dropped.
    const live = createLiveRefresh(() => load(), {
      minIntervalMs: OVERVIEW_EVENT_REFRESH_INTERVAL_MS,
      pollMs: OVERVIEW_RECONCILE_INTERVAL_MS,
    });
    const subscriptions = controlPlaneSubscriptions();
    const unsubscribeWorktrees = subscriptions.subscribe(
      {
        query:
          "subscription WorktreesChanged { worktreeOverviewChanged { worktreeId codebaseId } }",
      },
      {
        next: () => live.invalidate(),
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const unsubscribeBuilds = subscriptions.subscribe(
      { query: "subscription WorktreeBuildsChanged { buildsChanged { id } }" },
      {
        next: () => live.invalidate(),
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const unsubscribeRepositorySettings = subscriptions.subscribe<{
      codebaseOverviewChanged: {
        codebaseId: string | null;
        repositoryId: string | null;
      };
    }>(
      {
        query:
          "subscription WorktreeRepositorySettingsChanged { codebaseOverviewChanged { codebaseId repositoryId } }",
      },
      {
        next: (value) => {
          const change = value.data?.codebaseOverviewChanged;
          if (change?.repositoryId && change.codebaseId === null)
            live.invalidate();
        },
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const unsubscribeWorkflows = subscriptions.subscribe(
      {
        query:
          "subscription WorktreeQuickActionsChanged { workflowChanges { definitionsChanged } }",
      },
      {
        next: (value) => {
          if (
            (
              value.data?.workflowChanges as
                { definitionsChanged?: boolean } | undefined
            )?.definitionsChanged
          )
            live.invalidate();
        },
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const unsubscribeAgentRuns = subscriptions.subscribe(
      {
        query:
          "subscription WorktreeAgentRunsChanged($appId: ID) { agentRunListChanged(appId: $appId, stateOnly: true) }",
        variables: { appId: appId ?? null },
      },
      {
        next: () => live.invalidate(),
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const unsubscribeGitLabPipelines = subscriptions.subscribe(
      {
        query:
          "subscription WorktreeGitLabPipelinesChanged { gitlabPipelineStatusChanged { id } }",
      },
      {
        next: () => live.invalidate(),
        error: () => undefined,
        complete: () => undefined,
      },
    );
    return () => {
      window.clearTimeout(initial);
      live.dispose();
      latestLoad.current += 1;
      unsubscribeWorktrees();
      unsubscribeBuilds();
      unsubscribeRepositorySettings();
      unsubscribeWorkflows();
      unsubscribeAgentRuns();
      unsubscribeGitLabPipelines();
    };
  }, [load, appId]);

  useEffect(() => {
    const syncIssueFromUrl = () =>
      setJiraIssueKey(new URLSearchParams(window.location.search).get("issue"));
    window.addEventListener("popstate", syncIssueFromUrl);
    return () => window.removeEventListener("popstate", syncIssueFromUrl);
  }, []);

  useEffect(() => {
    window.localStorage.setItem(
      filtersStorageKey(appId),
      JSON.stringify({
        query,
        agentId: agentFilter,
        repositoryId: repositoryFilter,
        changes: changesFilter,
        branches: branchFilter,
      } satisfies StoredFilters),
    );
  }, [
    agentFilter,
    appId,
    branchFilter,
    changesFilter,
    query,
    repositoryFilter,
  ]);

  const selectJiraIssue = (issueKey: string | null) => {
    replaceIssueParam(issueKey);
    setJiraIssueKey(issueKey);
  };

  const setLayoutAndRemember = (next: Layout) => {
    setLayout(next);
    window.localStorage.setItem(LAYOUT_KEY, next);
  };

  const setGroupByAndRemember = (next: GroupBy) => {
    setGroupBy(next);
    window.localStorage.setItem(GROUP_BY_KEY, next);
  };

  const refresh = async () => {
    setLoading(true);
    setBusy(true);
    try {
      await controlPlaneRequest(
        `mutation RefreshWorktrees {
          refreshWorktrees
        }`,
      );
      forceNext();
      await refreshPage();
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
      setLoading(false);
    }
  };

  const fetchNow = () =>
    fetchOperation.start(
      overview?.agents.flatMap(({ agent, codebases }) =>
        codebases.map(({ repository, codebase }) => ({
          codebaseId: codebase.id,
          repositoryName: repository.name,
          agentName: agent.name,
          folder: codebase.folder,
        })),
      ) ?? [],
    );

  const updateLocalWorktree = (
    next: Worktree,
    pullRequestRefreshed = false,
  ) => {
    setOverview((current) =>
      current
        ? {
            ...current,
            agents: current.agents.map((agent) => ({
              ...agent,
              codebases: agent.codebases.map((group) => ({
                ...group,
                worktrees: group.worktrees.map((worktree) =>
                  worktree.id === next.id
                    ? {
                        ...worktree,
                        ...next,
                        ticketKey: next.ticketKey ?? worktree.ticketKey,
                        ticketTitle: next.ticketTitle ?? worktree.ticketTitle,
                        ticketStatus:
                          next.ticketStatus ?? worktree.ticketStatus,
                        pullRequest: pullRequestRefreshed
                          ? next.pullRequest
                          : (next.pullRequest ?? worktree.pullRequest),
                      }
                    : worktree,
                ),
              })),
            })),
          }
        : current,
    );
  };

  const updateLocalJiraTicket = (ticket: JiraTicketDetail) => {
    setOverview((current) =>
      current ? applyJiraTicketToWorktreeOverview(current, ticket) : current,
    );
  };

  const repositoryOptions = useMemo(() => {
    const repositories = new Map<
      string,
      { id: string; name: string; displayOrigin: string }
    >();
    overview?.agents.forEach((agentGroup) =>
      agentGroup.codebases.forEach((group) =>
        repositories.set(group.repository.id, {
          id: group.repository.id,
          name: group.repository.name,
          displayOrigin: group.repository.displayOrigin,
        }),
      ),
    );
    return [...repositories.values()].sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  }, [overview]);
  // A remembered filter can point at an agent or repository that no longer
  // exists, so ignore it until the saved selection is available again.
  const localAgentFilter =
    !overview ||
    agentFilter === ALL_FILTER_VALUE ||
    overview.agents.some((agentGroup) => agentGroup.agent.id === agentFilter)
      ? agentFilter
      : ALL_FILTER_VALUE;
  const activeAgentFilter = globalAgent.activeAgentId ?? localAgentFilter;
  const activeRepositoryFilter =
    !overview ||
    repositoryFilter === ALL_FILTER_VALUE ||
    repositoryOptions.some((repository) => repository.id === repositoryFilter)
      ? repositoryFilter
      : ALL_FILTER_VALUE;
  const filteredAgents = useMemo(
    () =>
      filterWorktreeAgentGroups(overview?.agents ?? [], {
        query,
        agentId:
          activeAgentFilter === ALL_FILTER_VALUE ? null : activeAgentFilter,
        repositoryId:
          activeRepositoryFilter === ALL_FILTER_VALUE
            ? null
            : activeRepositoryFilter,
        dirty:
          changesFilter === ALL_FILTER_VALUE
            ? null
            : changesFilter === DIRTY_FILTER_VALUE,
        nonDefaultBranch: branchFilter === NON_DEFAULT_BRANCH_FILTER_VALUE,
        openPullRequests: branchFilter === OPEN_PULL_REQUEST_FILTER_VALUE,
      }),
    [
      activeAgentFilter,
      activeRepositoryFilter,
      branchFilter,
      changesFilter,
      overview,
      query,
    ],
  );
  const repositoryGroups = useMemo(
    () => groupWorktreesByRepository(filteredAgents),
    [filteredAgents],
  );
  const filtersActive =
    Boolean(query.trim()) ||
    activeAgentFilter !== ALL_FILTER_VALUE ||
    activeRepositoryFilter !== ALL_FILTER_VALUE ||
    changesFilter !== ALL_FILTER_VALUE ||
    branchFilter !== ALL_FILTER_VALUE;

  const renderHeader = (mergeTrigger: React.ReactNode) => (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={busy || fetchOperation.active}
          onClick={() => void refresh()}
          variant="outline"
        >
          <RefreshCw className={loading ? "animate-spin" : undefined} />{" "}
          {t("refresh")}
        </Button>
        <Button
          disabled={busy || fetchOperation.active || !overview?.agents.length}
          onClick={() => void fetchNow()}
          variant="outline"
        >
          {fetchOperation.active ? (
            <Spinner aria-hidden="true" />
          ) : (
            <Download />
          )}{" "}
          {fetchOperation.active && fetchOperation.batch
            ? t(`fetchProgress.${fetchOperation.batch.phase}`)
            : t("fetchNow")}
        </Button>
        <WorktreeBulkSync
          agentId={globalAgent.activeAgentId}
          appId={appId}
          disabled={busy || fetchOperation.active || !overview?.agents.length}
          key={`${appId ?? "all"}:${globalAgent.activeAgentId ?? "all"}`}
          onReload={refreshPage}
          overview={overview}
          scopeRepositoryIds={scopeRepositoryIds}
        />
        {mergeTrigger}
        <WorktreeBulkBranch
          agentId={globalAgent.activeAgentId}
          agents={filteredAgents}
          allAgents={overview?.agents ?? []}
          appId={appId}
          disabled={busy || fetchOperation.active || !overview}
          key={`branch:${appId ?? "all"}:${globalAgent.activeAgentId ?? "all"}`}
          onReload={refreshPage}
        />
        <Button onClick={() => setHiddenOpen(true)} variant="outline">
          <Archive /> {t("hidden", { count: overview?.hiddenCount ?? 0 })}
        </Button>
        <Select
          onValueChange={(value) => {
            if (value === "agent" || value === "repository") {
              setGroupByAndRemember(value);
            }
          }}
          value={groupBy}
        >
          <SelectTrigger aria-label={t("groupBy")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="agent">{t("groupByAgent")}</SelectItem>
            <SelectItem value="repository">{t("groupByRepository")}</SelectItem>
          </SelectContent>
        </Select>
        <ToggleGroup
          aria-label={`${t("cards")} / ${t("table")}`}
          onValueChange={(value) => {
            if (value === "cards" || value === "table") {
              setLayoutAndRemember(value);
            }
          }}
          spacing={0}
          type="single"
          value={layout}
          variant="outline"
        >
          <ToggleGroupItem
            aria-label={t("cards")}
            className="px-2"
            value="cards"
          >
            <Grid2X2 />
          </ToggleGroupItem>
          <ToggleGroupItem
            aria-label={t("table")}
            className="px-2"
            value="table"
          >
            <List />
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
    </div>
  );

  return (
    <section className="flex w-full flex-col gap-6">
      <WorktreeMergeFollowUps
        groups={overview?.agents.flatMap((agent) => agent.codebases) ?? []}
      />
      <WorktreeBulkMerge
        agentId={globalAgent.activeAgentId}
        appId={appId}
        disabled={busy || fetchOperation.active || !overview}
        key={`merge:${appId ?? "all"}:${globalAgent.activeAgentId ?? "all"}`}
        onReload={refreshPage}
        renderHeader={renderHeader}
      />

      <WorktreeLoadingStatus
        timings={timings}
        onRetry={retryEnrichment}
        onRetrySaved={() => void load()}
      />

      {fetchOperation.batch && (
        <WorktreeFetchProgress
          batch={fetchOperation.batch}
          onDismiss={fetchOperation.dismiss}
          onRetry={() => void fetchOperation.retryPageUpdate()}
        />
      )}

      <WorktreeErrorAlert error={error} onDismiss={() => setError(null)} />
      <WorktreeErrorAlert error={loadError} />
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      {overview && overview.agents.length > 0 && (
        <div
          aria-label={t("filters")}
          className="flex flex-wrap items-start gap-2"
          role="search"
        >
          <div className="relative min-w-0 flex-[2_1_18rem]">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={t("searchWorktrees")}
              className="pl-9"
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("searchWorktreesPlaceholder")}
              type="search"
              value={query}
            />
          </div>
          <div className="min-w-0 flex-[1_1_12rem]">
            <SearchableSelect
              disabled={Boolean(globalAgent.activeAgentId)}
              onValueChange={setAgentFilter}
              value={activeAgentFilter}
              options={[
                { value: ALL_FILTER_VALUE, label: t("allAgents") },
                ...overview.agents.map(({ agent }) => ({
                  value: agent.id,
                  label: agent.name,
                  keywords: agent.hostname,
                })),
                ...(globalAgent.activeAgentId &&
                !overview.agents.some(
                  ({ agent }) => agent.id === globalAgent.activeAgentId,
                )
                  ? [
                      {
                        value: globalAgent.activeAgentId,
                        label:
                          globalAgent.activeAgent?.name ??
                          activeAgentTranslations("unavailable"),
                      },
                    ]
                  : []),
              ]}
              ariaLabel={t("filterByAgent")}
              placeholder={t("allAgents")}
              searchPlaceholder={activeAgentTranslations("search")}
              emptyMessage={activeAgentTranslations("empty")}
            />
            {globalAgent.activeAgentId && (
              <p className="mt-1 text-xs text-muted-foreground">
                {activeAgentTranslations("controlled")}
              </p>
            )}
          </div>
          <div className="min-w-0 flex-[1_1_12rem]">
            <SearchableSelect
              onValueChange={setRepositoryFilter}
              value={activeRepositoryFilter}
              options={[
                { value: ALL_FILTER_VALUE, label: t("allRepositories") },
                ...repositoryOptions.map((repository) => ({
                  value: repository.id,
                  label: repository.name,
                  keywords: repository.displayOrigin,
                })),
              ]}
              ariaLabel={t("filterByRepository")}
              placeholder={t("allRepositories")}
              searchPlaceholder={t("searchRepositories")}
              emptyMessage={t("noRepositories")}
            />
          </div>
          <div className="min-w-0 flex-[1_1_12rem]">
            <Select
              onValueChange={(value) => {
                setChangesFilter(value);
                updateLinkedFilter("changes", value);
              }}
              value={changesFilter}
            >
              <SelectTrigger
                aria-label={t("filterByChanges")}
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_FILTER_VALUE}>
                  {t("allWorktrees")}
                </SelectItem>
                <SelectItem value={DIRTY_FILTER_VALUE}>
                  {t("dirtyWorktrees")}
                </SelectItem>
                <SelectItem value={CLEAN_FILTER_VALUE}>
                  {t("cleanWorktrees")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 flex-[1_1_12rem]">
            <Select
              onValueChange={(value) => {
                setBranchFilter(value);
                updateLinkedFilter("branches", value);
              }}
              value={branchFilter}
            >
              <SelectTrigger
                aria-label={t("filterByBranch")}
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_FILTER_VALUE}>
                  {t("allBranches")}
                </SelectItem>
                <SelectItem value={NON_DEFAULT_BRANCH_FILTER_VALUE}>
                  {t("nonDefaultBranches")}
                </SelectItem>
                <SelectItem value={OPEN_PULL_REQUEST_FILTER_VALUE}>
                  {t("openPullRequests")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {overview && overview.activeMoves.length > 0 && (
        <ActiveWorktreeMoves
          moves={overview.activeMoves}
          onError={setError}
          onNotice={setNotice}
          onReload={load}
        />
      )}

      {overview && (
        <CreateWorktreeCard
          onCreated={async () => {
            await load();
            setNotice(t("worktreeCreated"));
          }}
          overview={overview}
        />
      )}

      {!globalAgent.ready || (loading && !overview) ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> {t("loading")}
        </p>
      ) : !overview?.agents.length ? (
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <GitBranch />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : filtersActive && filteredAgents.length === 0 ? (
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Search />
            </EmptyMedia>
            <EmptyTitle>{t("noMatchingWorktrees")}</EmptyTitle>
            <EmptyDescription>
              {t("noMatchingWorktreesDescription")}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : groupBy === "repository" ? (
        repositoryGroups.map((repositoryGroup) => (
          <RepositorySection
            appId={appId}
            allTags={overview.tags}
            editorVariant={overview.settings.editorVariant}
            inspectionRefreshToken={inspectionRefreshToken}
            key={repositoryGroup.repository.id}
            layout={layout}
            onManageTags={() => setTagManagerOpen(true)}
            onOpenTicket={(issueKey) => selectJiraIssue(issueKey)}
            onReload={load}
            onUpdate={updateLocalWorktree}
            overview={overview}
            repositoryGroup={repositoryGroup}
          />
        ))
      ) : (
        filteredAgents.map((agentGroup) => (
          <AgentSection
            appId={appId}
            agentGroup={agentGroup}
            allTags={overview.tags}
            editorVariant={overview.settings.editorVariant}
            inspectionRefreshToken={inspectionRefreshToken}
            key={agentGroup.agent.id}
            layout={layout}
            onManageTags={() => setTagManagerOpen(true)}
            onOpenTicket={(issueKey) => selectJiraIssue(issueKey)}
            onReload={load}
            onUpdate={updateLocalWorktree}
            overview={overview}
          />
        ))
      )}

      <TagManagerDialog
        onChanged={load}
        onOpenChange={setTagManagerOpen}
        open={tagManagerOpen}
        tags={overview?.tags ?? []}
      />
      <HiddenWorktreesDialog
        appId={appId}
        onChanged={load}
        onOpenChange={setHiddenOpen}
        open={hiddenOpen}
      />
      <JiraTicketDrawer
        issueKey={jiraIssueKey}
        onClose={() => selectJiraIssue(null)}
        onTicketChange={updateLocalJiraTicket}
      />
    </section>
  );
}

function ActiveWorktreeMoves({
  moves,
  onReload,
  onError,
  onNotice,
}: {
  moves: WorktreeMove[];
  onReload: () => Promise<void>;
  onError: (value: string | null) => void;
  onNotice: (value: string | null) => void;
}) {
  const t = useTranslations("worktrees");
  const [busyId, setBusyId] = useState<string | null>(null);
  const retry = async (move: WorktreeMove) => {
    setBusyId(move.id);
    try {
      await controlPlaneRequest(
        `mutation RetryWorktreeMove($id: ID!) {
          retryWorktreeMoveWithStash(id: $id) { id status }
        }`,
        { id: move.id },
      );
      const completed = await waitForWorktreeMove(move.id);
      if (completed.status === "FAILED") {
        throw new Error(completed.error || t("moveFailed"));
      }
      onNotice(
        completed.status === "SUCCEEDED_WITH_WARNING"
          ? completed.warning || t("moveCompletedWithWarning")
          : t("moveCompleted"),
      );
      onError(null);
      await onReload();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };
  const cancel = async (move: WorktreeMove) => {
    setBusyId(move.id);
    try {
      await controlPlaneRequest(
        `mutation CancelWorktreeMove($id: ID!) {
          cancelWorktreeMove(id: $id) { id status }
        }`,
        { id: move.id },
      );
      onNotice(t("moveCancelled"));
      onError(null);
      await onReload();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };
  return (
    <div className="space-y-2">
      {moves.map((move) => (
        <Alert key={move.id}>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-medium">
                {t("moveProgress", { branch: move.branch })}
              </p>
              <p className="text-muted-foreground">
                {move.status === "AWAITING_STASH"
                  ? move.error || t("moveNeedsStash")
                  : t(`moveStatus.${move.status}`)}
              </p>
            </div>
            {move.status === "AWAITING_STASH" ? (
              <div className="flex gap-2">
                <Button
                  disabled={busyId === move.id}
                  onClick={() => void cancel(move)}
                  size="sm"
                  variant="outline"
                >
                  {t("cancelMove")}
                </Button>
                <Button
                  disabled={busyId === move.id}
                  onClick={() => void retry(move)}
                  size="sm"
                >
                  {busyId === move.id && <Spinner />}
                  {t("stashAndContinue")}
                </Button>
              </div>
            ) : (
              <Spinner />
            )}
          </AlertDescription>
        </Alert>
      ))}
    </div>
  );
}

function branchTarget(
  group: WorktreeCodebaseGroup,
  worktree?: Worktree,
): WorktreeBranchTarget {
  return {
    codebaseId: group.codebase.id,
    ...(worktree ? { worktreeId: worktree.id } : {}),
    defaultBranch: group.codebase.defaultBranch,
    currentBranch: worktree?.branch,
    currentBaseBranch: worktree?.baseBranch,
    localBranches: group.codebase.localBranches,
    remoteBranches: group.codebase.remoteBranches,
    unavailableBranches: group.worktrees.flatMap((candidate) =>
      candidate.branch && candidate.id !== worktree?.id
        ? [candidate.branch]
        : [],
    ),
  };
}

function CreateWorktreeCard({
  overview,
  onCreated,
}: {
  overview: WorktreeOverview;
  onCreated: () => Promise<void>;
}) {
  const t = useTranslations("worktrees");
  const eligible = overview.agents.flatMap((agentGroup) =>
    agentGroup.codebases.flatMap((group) =>
      agentGroup.agent.connectionStatus === "ONLINE" &&
      agentGroup.agent.capabilities.includes("worktree.branch") &&
      group.codebase.availability === "AVAILABLE" &&
      !group.blockingJob
        ? [{ agentGroup, group }]
        : [],
    ),
  );
  const [codebaseId, setCodebaseId] = useState(
    eligible.length === 1 ? eligible[0]!.group.codebase.id : "",
  );
  const [busy, setBusy] = useState(false);
  const effectiveCodebaseId = eligible.some(
    (entry) => entry.group.codebase.id === codebaseId,
  )
    ? codebaseId
    : eligible.length === 1
      ? eligible[0]!.group.codebase.id
      : "";
  const selected = eligible.find(
    (entry) => entry.group.codebase.id === effectiveCodebaseId,
  );
  const options: SearchableSelectOption[] = eligible.map(
    ({ agentGroup, group }) => ({
      value: group.codebase.id,
      label: `${group.repository.name} · ${agentGroup.agent.name}`,
      description: group.codebase.folder,
      keywords: `${group.repository.displayOrigin} ${agentGroup.agent.hostname}`,
    }),
  );
  const create = async (selection: WorktreeBranchSelection) => {
    if (!selected) throw new Error(t("selectCodebase"));
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        createWorktree: { id: string };
      }>(
        `mutation CreateWorktree($input: CreateWorktreeInput!) {
          createWorktree(input: $input) { id }
        }`,
        {
          input: {
            codebaseId: selected.group.codebase.id,
            selection,
            requestId: createClientId(),
          },
        },
      );
      await waitForWorktreeJob(data.createWorktree.id);
      await onCreated();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("createWorktree")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <Label className="mb-1.5 block">{t("repositoryCheckout")}</Label>
          <SearchableSelect
            ariaLabel={t("repositoryCheckout")}
            disabled={busy || options.length === 0}
            emptyMessage={t("noEligibleCodebases")}
            onValueChange={setCodebaseId}
            options={options}
            placeholder={t("selectCodebase")}
            searchPlaceholder={t("searchCodebases")}
            value={effectiveCodebaseId}
          />
        </div>
        {selected ? (
          <WorktreeBranchForm
            busy={busy}
            key={selected.group.codebase.id}
            onSubmit={create}
            submitLabel={t("createWorktree")}
            target={branchTarget(selected.group)}
          />
        ) : (
          <p className="text-sm text-muted-foreground">
            {options.length
              ? t("selectCodebaseHelp")
              : t("noEligibleCodebases")}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

type WorktreeSectionProps = {
  appId?: string;
  layout: Layout;
  allTags: WorktreeTag[];
  editorVariant: WorktreeOverview["settings"]["editorVariant"];
  inspectionRefreshToken: number;
  onReload: () => Promise<void>;
  onUpdate: (worktree: Worktree, pullRequestRefreshed?: boolean) => void;
  onManageTags: () => void;
  onOpenTicket: (issueKey: string) => void;
  overview: WorktreeOverview;
};

function AgentStatusBadge({ agent }: { agent: WorktreeAgentGroup["agent"] }) {
  const t = useTranslations("worktrees");
  const online = agent.connectionStatus === "ONLINE";
  return (
    <Badge variant={online ? "success" : "secondary"}>
      {online ? t("online") : t("offline")}
    </Badge>
  );
}

function CodebaseWorktrees({
  agentGroup,
  group,
  layout,
  ...props
}: WorktreeSectionProps & {
  agentGroup: WorktreeAgentGroup;
  group: WorktreeCodebaseGroup;
}) {
  const shared = {
    ...props,
    agentName: agentGroup.agent.name,
    baseRepoDirectory: agentGroup.agent.baseRepoDirectory,
    branchManagementEnabled:
      agentGroup.agent.connectionStatus === "ONLINE" &&
      agentGroup.agent.capabilities.includes("worktree.branch"),
    group,
    liveUpdatesEnabled:
      agentGroup.agent.connectionStatus === "ONLINE" &&
      agentGroup.agent.capabilities.includes("worktree.watch"),
  };
  if (layout !== "cards") return <WorktreeTable {...shared} />;
  return (
    <div className="space-y-3">
      {group.worktrees.map((worktree) => (
        <WorktreeCard {...shared} key={worktree.id} worktree={worktree} />
      ))}
    </div>
  );
}

function AgentSection({
  agentGroup,
  ...props
}: WorktreeSectionProps & { agentGroup: WorktreeAgentGroup }) {
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2 border-b pb-2">
        <h2 className="text-lg font-semibold">{agentGroup.agent.name}</h2>
        <AgentStatusBadge agent={agentGroup.agent} />
      </div>
      {defaultBranchSections(
        agentGroup.codebases.map((group) => ({ group })),
      ).map(({ group }) => (
        <section className="space-y-3" key={group.codebase.id}>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h3 className="font-medium">{group.repository.name}</h3>
              <p className="font-mono text-xs text-muted-foreground">
                {group.repository.displayOrigin}
              </p>
            </div>
            <FetchAge codebase={group.codebase} />
          </div>
          <CodebaseWorktrees {...props} agentGroup={agentGroup} group={group} />
        </section>
      ))}
    </section>
  );
}

function RepositorySection({
  repositoryGroup,
  ...props
}: WorktreeSectionProps & { repositoryGroup: WorktreeRepositoryGroup }) {
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 border-b pb-2">
        <h2 className="text-lg font-semibold">
          {repositoryGroup.repository.name}
        </h2>
        <span className="font-mono text-xs text-muted-foreground">
          {repositoryGroup.repository.displayOrigin}
        </span>
      </div>
      {defaultBranchSections(repositoryGroup.entries).map(
        ({ agentGroup, group }) => (
          <section className="space-y-3" key={group.codebase.id}>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-medium">{agentGroup.agent.name}</h3>
                <AgentStatusBadge agent={agentGroup.agent} />
              </div>
              <FetchAge codebase={group.codebase} />
            </div>
            <CodebaseWorktrees
              {...props}
              agentGroup={agentGroup}
              group={group}
            />
          </section>
        ),
      )}
    </section>
  );
}

function FetchAge({
  codebase,
}: {
  codebase: WorktreeCodebaseGroup["codebase"];
}) {
  const t = useTranslations("worktrees");
  const locale = useLocale();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setNow(new Date().getTime());
    const initial = window.setTimeout(update, 0);
    const timer = window.setInterval(update, 1_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, []);
  const age =
    codebase.lastFetchedAt && now !== null
      ? Math.max(0, now - new Date(codebase.lastFetchedAt).getTime())
      : null;
  const value =
    age === null
      ? t("neverFetched")
      : age < 60_000
        ? t("secondsAgo", { count: Math.floor(age / 1_000) })
        : formatDateValue(codebase.lastFetchedAt, "relative", {
            locale,
            now: now ?? undefined,
          });
  return (
    <span
      className={cn(
        "text-xs text-muted-foreground",
        codebase.lastFetchError && "text-destructive",
      )}
      title={codebase.lastFetchError ?? undefined}
    >
      {t("lastFetched", { value })}
    </span>
  );
}

function WorktreeCard(props: Omit<WorktreeItemProps, "onError">) {
  const { inspectionRefreshToken, onReload } = props;
  const { worktree, applyActivity, setUnstagedChanges } = useLiveWorktree(
    props.worktree,
    props.group,
    props.overview.agents.find((entry) =>
      entry.codebases.some(
        (group) => group.codebase.id === props.group.codebase.id,
      ),
    )?.agent,
  );
  const [operationError, setOperationError] = useState<string | null>(null);
  const liveProps = { ...props, worktree, onError: setOperationError };
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<WorktreeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [inspectionError, setInspectionError] = useState<string | null>(null);
  const detailRequest = useRef(0);
  const lastInspectionRefreshToken = useRef(inspectionRefreshToken);
  const t = useTranslations("worktrees");
  const router = useRouter();
  const inspect = useCallback(async () => {
    const request = ++detailRequest.current;
    setDetailLoading(true);
    try {
      const next = await inspectWorktree(worktree.id);
      if (request !== detailRequest.current) return;
      setDetail(next);
      setUnstagedChanges(
        next.changes.some(
          (change) => change.unstaged || change.untracked || change.conflicted,
        ),
      );
      setInspectionError(null);
    } catch (value) {
      if (request === detailRequest.current)
        setInspectionError(
          value instanceof Error ? value.message : String(value),
        );
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  }, [setUnstagedChanges, worktree.id]);
  const refreshInspection = useQueuedWorktreeInspection(inspect);
  const handleActivity = useCallback(
    (activity: WorktreeActivity) => {
      applyActivity(activity);
      if (
        typeof activity.headSha === "string" &&
        activity.branch !== worktree.branch
      )
        void onReload();
      if (expanded) void refreshInspection();
    },
    [applyActivity, expanded, refreshInspection, onReload, worktree.branch],
  );
  useWorktreeActivitySubscription(
    worktree.id,
    props.liveUpdatesEnabled && worktree.availability === "AVAILABLE",
    handleActivity,
  );
  useEffect(() => {
    if (lastInspectionRefreshToken.current === inspectionRefreshToken) return;
    lastInspectionRefreshToken.current = inspectionRefreshToken;
    if (!expanded) return;
    const timer = window.setTimeout(() => void refreshInspection(), 0);
    return () => window.clearTimeout(timer);
  }, [expanded, inspectionRefreshToken, refreshInspection]);
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (!next || detail) return;
    void refreshInspection();
  };
  const isDefault = worktreeIsDefaultBranch(worktree, props.group);
  const highlightColor = worktree.highlightColor ?? (isDefault ? "gray" : null);
  return (
    <Card
      className={cn(
        "cursor-pointer transition-colors hover:bg-muted/30",
        highlightColor && worktreeHighlightSurfaceClasses[highlightColor],
      )}
      onClick={(event) => {
        if (shouldNavigateWorktreeSurface(event)) {
          router.push(worktreeDetailHref(worktree.id));
        }
      }}
    >
      <CardHeader className="grid-cols-1! @md/card-header:grid-cols-[minmax(0,1fr)_auto]!">
        <CardTitle className="min-w-0">
          <div className="flex items-center gap-2">
            <Button
              aria-expanded={expanded}
              className="h-auto min-w-0 flex-1 justify-start gap-1 p-1 text-left"
              onClick={() => void toggle()}
              variant="ghost"
            >
              {expanded ? <ChevronDown /> : <ChevronRight />}
              <span className="truncate font-mono">
                {worktree.branch ??
                  worktree.headSha?.slice(0, 10) ??
                  t("detached")}
              </span>
            </Button>
            <WorktreeRunBadges
              counts={props.overview.inProgressRunCounts?.find(
                (count) => count.worktreeId === worktree.id,
              )}
            />
          </div>
          {(worktree.ticketKey || worktree.ticketTitle) && (
            <WorktreeTicketLink {...liveProps} />
          )}
        </CardTitle>
        <CardAction className="col-start-1 row-span-1 row-start-auto flex max-w-full flex-wrap items-center justify-start gap-1 justify-self-start @md/card-header:col-start-2 @md/card-header:row-span-2 @md/card-header:row-start-1 @md/card-header:justify-end @md/card-header:justify-self-end">
          {isDefault && <Badge variant="outline">{t("defaultBranch")}</Badge>}
          <OriginStatusBadges worktree={worktree} />
          {worktreeIsDirty(worktree) && (
            <Badge variant="destructive">{t("dirty")}</Badge>
          )}
          <WorktreeMenus {...liveProps} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <WorktreeMetadata
          {...liveProps}
          showPullRequest={!isDefault}
          detailsExpanded={expanded}
          onToggleDetails={toggle}
        />
        <WorktreeFailingPipelineItem
          worktree={worktree}
          workflows={props.group.failingPipelineQuickActions}
        />
        <WorktreeRebaseConflictItem
          group={props.group}
          onCompleted={props.onReload}
          onError={setOperationError}
          worktree={worktree}
        />
        {detailLoading && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> {t("loadingDetails")}
          </p>
        )}
        {expanded && <WorktreeErrorAlert error={inspectionError} />}
        {expanded && detail && (
          <WorktreeDetailPanel
            detail={detail}
            inline
            worktreeId={worktree.id}
            worktreeFolder={worktree.folder}
          />
        )}
      </CardContent>
      <CardFooter
        className="flex-col items-stretch gap-2"
        data-worktree-navigation-ignore
      >
        <WorktreeErrorAlert
          error={operationError}
          onDismiss={() => setOperationError(null)}
        />
        <ActionRow
          {...liveProps}
          onCompleted={async () => {
            await props.onReload();
            if (expanded) await refreshInspection();
          }}
          showRunCommand
        />
        <QuickActionsRow
          first={
            <WorkflowQuickActions
              className="w-auto"
              sessionData={{
                worktree: {
                  id: worktree.id,
                  path: worktree.folder,
                  branch: worktree.branch,
                  baseBranch: worktree.baseBranch,
                  headSha: worktree.headSha,
                },
                codebase: {
                  id: props.group.codebase.id,
                  folder: props.group.codebase.folder,
                },
                repo: {
                  id: props.group.repository.id,
                  name: props.group.repository.name,
                  url: props.group.repository.displayOrigin,
                  displayOrigin: props.group.repository.displayOrigin,
                },
              }}
              worktreeId={worktree.id}
              workflows={props.group.quickActions ?? []}
            />
          }
          second={
            <CommandQuickActions
              agentCapabilities={
                props.overview.agents.find((agentGroup) =>
                  agentGroup.codebases.some(
                    (group) => group.codebase.id === props.group.codebase.id,
                  ),
                )?.agent.capabilities ?? []
              }
              className="w-auto"
              worktreeId={worktree.id}
            />
          }
        />
      </CardFooter>
    </Card>
  );
}

export type WorktreeItemProps = {
  appId?: string;
  worktree: Worktree;
  group: WorktreeCodebaseGroup;
  allTags: WorktreeTag[];
  agentName: string;
  baseRepoDirectory: string | null;
  branchManagementEnabled: boolean;
  editorVariant: WorktreeOverview["settings"]["editorVariant"];
  inspectionRefreshToken: number;
  liveUpdatesEnabled: boolean;
  onReload: () => Promise<void>;
  onUpdate: (worktree: Worktree, pullRequestRefreshed?: boolean) => void;
  onError: (error: string | null) => void;
  onManageTags: () => void;
  onOpenTicket: (issueKey: string) => void;
  onDeleted?: () => void;
  onMoved?: (move: WorktreeMove) => void;
  overview: WorktreeOverview;
};

function WorktreeDetailsLink({ worktree }: { worktree: Worktree }) {
  const t = useTranslations("worktrees");
  const branch =
    worktree.branch ?? worktree.headSha?.slice(0, 10) ?? t("detached");
  const label = t("openWorktreeDetails", { branch });
  return (
    <Button asChild size="icon-sm" variant="ghost">
      <Link
        aria-label={label}
        href={worktreeDetailHref(worktree.id)}
        title={label}
      >
        <ArrowRight />
      </Link>
    </Button>
  );
}

export function WorktreeTicketLink({
  worktree,
  onOpenTicket,
  compact = false,
}: Pick<WorktreeItemProps, "worktree" | "onOpenTicket"> & {
  compact?: boolean;
}) {
  const label = `${worktree.ticketKey ?? ""}${
    worktree.ticketTitle
      ? `${worktree.ticketKey ? " — " : ""}${worktree.ticketTitle}`
      : ""
  }`;
  return (
    <div
      className={cn(
        "flex max-w-full flex-wrap items-center gap-1.5 font-normal",
        compact ? "mt-0.5 text-xs" : "mt-1 text-sm",
      )}
    >
      {!worktree.ticketKey ? (
        <p className="min-w-0 truncate text-muted-foreground" title={label}>
          {label}
        </p>
      ) : (
        <Button
          className="h-auto min-w-0 justify-start truncate p-0 text-left font-normal"
          onClick={() => onOpenTicket(worktree.ticketKey!)}
          title={label}
          type="button"
          variant="link"
        >
          {label}
        </Button>
      )}
      {worktree.ticketStatus &&
        (worktree.ticketKey ? (
          <Badge asChild variant="secondary">
            <button
              onClick={() => onOpenTicket(worktree.ticketKey!)}
              type="button"
            >
              {worktree.ticketStatus}
            </button>
          </Badge>
        ) : (
          <Badge variant="secondary">{worktree.ticketStatus}</Badge>
        ))}
    </div>
  );
}

export function WorktreeMetadata(
  props: WorktreeItemProps & {
    detailsExpanded?: boolean;
    onToggleDetails?: () => void;
    showPullRequest?: boolean;
  },
) {
  const {
    worktree,
    group,
    agentName,
    baseRepoDirectory,
    detailsExpanded,
    onToggleDetails,
  } = props;
  const t = useTranslations("worktrees");
  const baseUnavailable =
    !group.codebase.defaultBranch && !worktree.baseBranchOverride;
  return (
    <div className="space-y-3 text-sm">
      <div className="grid gap-3 md:grid-cols-2">
        <Info
          label={t("path")}
          mono
          value={displayedWorktreePath(worktree.folder, baseRepoDirectory)}
        />
        <BaseBranchControl {...props} />
      </div>
      <MetadataRow label={t("upToDate")}>
        <BaseFreshnessBadge worktree={worktree} />
        {worktree.defaultBranchUpdateEnabled && (
          <Badge variant="outline">
            {t(
              worktree.defaultBranchUpdatePaused
                ? "defaultBranchUpdatePaused"
                : "defaultBranchUpdateEnabled",
            )}
          </Badge>
        )}
        <span className="pl-6 text-xs text-muted-foreground">{t("agent")}</span>
        <Badge variant="outline">{agentName}</Badge>
      </MetadataRow>
      <WorktreeTagsMenu {...props} />
      {props.showPullRequest !== false && (
        <MetadataRow label={t("pullRequest")}>
          <PullRequestBadges
            detailsExpanded={detailsExpanded}
            onPipelinesChanged={props.onReload}
            onToggleDetails={onToggleDetails}
            worktree={worktree}
          />
        </MetadataRow>
      )}
      {worktree.latestBuild && (
        <LatestBuildRow
          build={worktree.latestBuild}
          onCompleted={props.onReload}
          onError={props.onError}
        />
      )}
      {(worktree.statusError || baseUnavailable) && (
        <div className="flex flex-wrap items-center gap-2">
          {worktree.statusError && (
            <span className="text-xs text-destructive">
              {worktree.statusError}
            </span>
          )}
          {baseUnavailable && (
            <span className="text-xs text-destructive">
              {t("baseUnavailable")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function LatestBuildRow({
  build,
  onCompleted,
  onError,
}: {
  build: WorktreeLatestBuild;
  onCompleted: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const t = useTranslations("worktrees");
  const buildsT = useTranslations("builds");
  const runnable =
    build.status === "SUCCEEDED" &&
    build.artifacts.some(isRunnableBuildArtifact);
  const { rebuild, rebuilding } = useRebuildBuild({
    buildId: build.id,
    onCompleted: () => onCompleted(),
    onError,
  });
  return (
    <MetadataRow label={t("latestBuild")}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Badge asChild variant="outline">
            <button type="button">
              {buildsT(`actions.${build.action}`)}
              <ChevronDown />
            </button>
          </Badge>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-36">
          <DropdownMenuItem asChild>
            <Link href={`/dashboard/builds/${build.id}`}>
              <ExternalLink />
              {buildsT("viewBuild")}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={rebuilding}
            onSelect={() => void rebuild()}
          >
            {rebuilding ? <Spinner /> : <RotateCcw />}
            {buildsT("rebuild")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Badge asChild variant={buildStatusVariant(build.status)}>
        <Link href={`/dashboard/builds/${build.id}`}>
          {buildsT(`statuses.${build.status}`)}
        </Link>
      </Badge>
      {build.outOfDate && (
        <OutOfDateBadge
          buildId={build.id}
          onCompleted={() => onCompleted()}
          onError={onError}
        />
      )}
      {runnable && (
        <RunBuildControls
          buildId={build.id}
          destinationType={build.destinationType}
          onCompleted={onCompleted}
          onError={onError}
          preferredDestination={build.destination}
          size="sm"
        />
      )}
    </MetadataRow>
  );
}

function MetadataRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="w-24 shrink-0 text-xs text-muted-foreground">{label}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {children}
      </div>
    </div>
  );
}

export function WorktreeTagsMenu({
  compact = false,
  ...props
}: WorktreeItemProps & { compact?: boolean }) {
  const { worktree } = props;
  const t = useTranslations("worktrees");
  return (
    <div className="flex flex-wrap items-center gap-2">
      {!compact && (
        <span className="w-24 shrink-0 text-xs text-muted-foreground">
          {t("tags")}
        </span>
      )}
      <WorktreeMenus
        {...props}
        contentAlign={compact ? "end" : "start"}
        contentAlignOffset={compact ? 0 : -100}
        trigger={
          <Button
            aria-label={`${t("tags")}: ${worktree.branch ?? t("detached")}`}
            className={cn(
              "h-auto min-h-7 max-w-full justify-start px-1 py-1 text-left font-normal",
              !compact && "-mx-1",
            )}
            type="button"
            variant="ghost"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              {worktree.tags.map((tag) => (
                <TagBadge key={tag.id} tag={tag} />
              ))}
              {!worktree.tags.length && (
                <span className="text-muted-foreground">—</span>
              )}
            </span>
          </Button>
        }
      />
    </div>
  );
}

export function BaseFreshnessBadge({ worktree }: { worktree: Worktree }) {
  const t = useTranslations("worktrees");
  const current = worktree.baseBehind === 0;
  return (
    <Badge
      className={
        current
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : worktree.baseBehind === null || worktree.isDefaultBranch
            ? undefined
            : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
      }
      variant="outline"
    >
      {worktree.baseBehind === null
        ? t("unknown")
        : current
          ? t("yes")
          : t(worktree.isDefaultBranch ? "commitsBehindBase" : "notUpToDate", {
              count: worktree.baseBehind,
            })}
    </Badge>
  );
}

export function PullRequestBadges({
  worktree,
  detailsExpanded,
  onPipelinesChanged,
  onToggleDetails,
}: {
  worktree: Worktree;
  detailsExpanded?: boolean;
  onPipelinesChanged?: () => Promise<void>;
  onToggleDetails?: () => void;
}) {
  const t = useTranslations("worktrees");
  const commits = worktree.baseAhead ?? 0;
  const gitLabMergeRequest =
    worktree.sourceControlRequest?.provider === "GITLAB"
      ? worktree.sourceControlRequest
      : null;
  return (
    <>
      {worktree.pullRequest ? (
        <>
          <PullRequestMenu
            label={`PR #${worktree.pullRequest.number}`}
            pullRequest={worktree.pullRequest}
            requestSource="WORKTREES"
          />
          <PipelineMenu
            pipelineStatus={worktree.pullRequest.pipelineStatus}
            pipelines={worktree.pullRequest.pipelines}
            pipelineRevision={worktree.pullRequest.pipelineRevision}
            headSha={worktree.pullRequest.headRefOid}
            repositoryId={worktree.pullRequest.repositoryGithubId}
            repositoryNameWithOwner={
              worktree.pullRequest.repositoryNameWithOwner
            }
            repositoryUrl={worktree.pullRequest.repositoryUrl}
            requestSource="WORKTREES"
          />
          <WorktreeReviewStatusPopover
            key={`github:${worktree.id}:${worktree.pullRequest.id}`}
            requestId={worktree.pullRequest.id}
            requestLabel={`PR #${worktree.pullRequest.number}`}
            requestUrl={worktree.pullRequest.url}
            worktreeId={worktree.id}
          >
            <Badge className={reviewClass(worktree.pullRequest.reviewDecision)}>
              {t(
                `review.${
                  worktree.pullRequest.reviewDecision === "REVIEW_REQUIRED" &&
                  (worktree.pullRequest.requestedReviewerCount ?? 0) > 0
                    ? "REVIEW_REQUESTED"
                    : worktree.pullRequest.reviewDecision
                }`,
              )}
            </Badge>
          </WorktreeReviewStatusPopover>
          <Badge
            asChild
            className={
              worktree.pullRequest.unresolvedReviewThreadCount === 0
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
            }
          >
            <Link href={pullRequestCommentsHref(worktree.pullRequest)}>
              {t("comments", {
                count: worktree.pullRequest.unresolvedReviewThreadCount,
              })}
            </Link>
          </Badge>
        </>
      ) : gitLabMergeRequest ? (
        <MergeRequestMenu
          label={`MR !${gitLabMergeRequest.number}`}
          mergeRequest={{
            iid: gitLabMergeRequest.number,
            projectId: gitLabMergeRequest.projectId,
            title: gitLabMergeRequest.title,
            webUrl: gitLabMergeRequest.url,
            otherAuthorUsername: gitLabMergeRequest.otherAuthorUsername,
            state: gitLabMergeRequest.state,
            worktreeId: gitLabMergeRequest.worktreeId,
          }}
        />
      ) : null}
      <GitLabWorktreePipelinesMenu
        onChanged={onPipelinesChanged}
        pipelines={worktree.gitLabPipelines ?? []}
      />
      {gitLabMergeRequest ? (
        <>
          <WorktreeReviewStatusPopover
            key={`gitlab:${worktree.id}:${gitLabMergeRequest.id}`}
            requestId={gitLabMergeRequest.id}
            requestLabel={`MR !${gitLabMergeRequest.number}`}
            requestUrl={gitLabMergeRequest.url}
            worktreeId={worktree.id}
          >
            <GitLabApprovalBadge
              state={gitLabMergeRequest.approvalState}
              reviewRequested={Boolean(gitLabMergeRequest.reviewers?.length)}
            />
          </WorktreeReviewStatusPopover>
          {gitLabMergeRequest.projectId ? (
            <Badge
              asChild
              className={
                gitLabMergeRequest.unresolvedDiscussionsCount == null
                  ? gitLabStatusColors.neutral
                  : gitLabMergeRequest.unresolvedDiscussionsCount === 0
                    ? gitLabStatusColors.success
                    : gitLabStatusColors.warning
              }
            >
              <Link
                href={gitLabCommentsHref({
                  projectId: gitLabMergeRequest.projectId,
                  iid: gitLabMergeRequest.number,
                })}
              >
                {t("comments", {
                  count: gitLabMergeRequest.unresolvedDiscussionsCount ?? "—",
                })}
              </Link>
            </Badge>
          ) : null}
        </>
      ) : null}
      {!worktree.pullRequest &&
      !gitLabMergeRequest &&
      !(worktree.gitLabPipelines ?? []).length &&
      commits === 0 ? (
        <span className="text-muted-foreground">—</span>
      ) : null}
      {commits > 0 &&
        (onToggleDetails ? (
          <Badge asChild variant="secondary">
            <button
              aria-expanded={detailsExpanded}
              onClick={onToggleDetails}
              type="button"
            >
              {t("branchCommits", { count: commits })}
            </button>
          </Badge>
        ) : (
          <Badge variant="secondary">
            {t("branchCommits", { count: commits })}
          </Badge>
        ))}
    </>
  );
}

export function OriginStatusBadges({ worktree }: { worktree: Worktree }) {
  const t = useTranslations("worktrees");
  if (
    worktree.syncState === "IN_SYNC" ||
    (worktree.ahead === 0 && worktree.behind === 0)
  ) {
    return (
      <Badge
        className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
        variant="outline"
      >
        {t("inSync")}
      </Badge>
    );
  }
  const ahead = worktree.ahead ?? 0;
  const behind = worktree.behind ?? 0;
  if (ahead > 0 || behind > 0) {
    return (
      <>
        {ahead > 0 && (
          <Badge
            className="border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300"
            variant="outline"
          >
            <ArrowUp data-icon="inline-start" />
            {t("ahead", { count: ahead })}
          </Badge>
        )}
        {behind > 0 && (
          <Badge
            className="border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300"
            variant="outline"
          >
            <ArrowDown data-icon="inline-start" />
            {t("behind", { count: behind })}
          </Badge>
        )}
      </>
    );
  }
  return <Badge variant="outline">{syncText(worktree, t)}</Badge>;
}

function syncText(
  worktree: Worktree,
  t: ReturnType<typeof useTranslations<"worktrees">>,
) {
  if (worktree.syncState === "AHEAD")
    return t("ahead", { count: worktree.ahead ?? 0 });
  if (worktree.syncState === "BEHIND")
    return t("behind", { count: worktree.behind ?? 0 });
  if (worktree.syncState === "DIVERGED") return t("diverged");
  if (worktree.syncState === "IN_SYNC") return t("upToDate");
  if (worktree.syncState === "NO_UPSTREAM") return t("unpublished");
  if (worktree.syncState === "DETACHED") return t("detached");
  return t("unknown");
}

export function BaseBranchControl(
  props: WorktreeItemProps & { compact?: boolean },
) {
  const { worktree, group, onUpdate, onError, compact = false } = props;
  const t = useTranslations("worktrees");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const inheritValue = "__inherit_remote_default__";
  const branches = Array.from(
    new Set(
      [
        worktree.baseBranchOverride,
        group.codebase.defaultBranch,
        ...group.codebase.remoteBranches,
      ].filter((branch): branch is string => Boolean(branch)),
    ),
  );
  const save = async (next: string) => {
    setSaving(true);
    try {
      const data = await controlPlaneRequest<{
        updateWorktreeBaseBranch: Worktree;
      }>(
        `mutation UpdateWorktreeBase($id: ID!, $baseBranch: String) {
          updateWorktreeBaseBranch(id: $id, baseBranch: $baseBranch) { ${WORKTREE_FIELDS} }
        }`,
        { id: worktree.id, baseBranch: next || null },
      );
      onUpdate(data.updateWorktreeBaseBranch);
      onError(null);
      setEditing(false);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="min-w-0">
      {!compact && (
        <p className="text-xs text-muted-foreground">{t("baseBranch")}</p>
      )}
      <div
        className={cn(
          "flex min-h-6 min-w-0 items-center gap-1",
          !compact && "mt-0.5",
        )}
      >
        {editing ? (
          <Select
            disabled={saving}
            onOpenChange={setEditing}
            onValueChange={(next) =>
              void save(next === inheritValue ? "" : next)
            }
            open={editing}
            value={
              worktree.baseBranchOverride ??
              (group.codebase.defaultBranch ? inheritValue : undefined)
            }
          >
            <SelectTrigger
              aria-label={t("baseBranch")}
              className="h-7 min-w-40 max-w-full font-mono text-xs"
              size="sm"
            >
              <SelectValue placeholder={t("baseUnavailable")} />
            </SelectTrigger>
            <SelectContent align="start">
              {group.codebase.defaultBranch && (
                <SelectItem value={inheritValue}>
                  {group.codebase.defaultBranch} · {t("inheritBase")}
                </SelectItem>
              )}
              {branches.map((branch) => (
                <SelectItem key={branch} value={branch}>
                  {branch}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <>
            <span
              className="truncate font-mono text-xs"
              title={worktree.baseBranch ?? undefined}
            >
              {worktree.baseBranch ?? "—"}
            </span>
            <Button
              aria-label={t("editBase")}
              onClick={() => setEditing(true)}
              size="icon-xs"
              variant="ghost"
            >
              <Pencil />
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

type MoveTargetEntry = {
  agentGroup: WorktreeAgentGroup;
  group: WorktreeCodebaseGroup;
};

function moveTargets(props: WorktreeItemProps): MoveTargetEntry[] {
  const sourceAgent = props.overview.agents.find((agentGroup) =>
    agentGroup.codebases.some(
      (group) => group.codebase.id === props.group.codebase.id,
    ),
  );
  if (!sourceAgent) return [];
  return props.overview.agents.flatMap((agentGroup) =>
    agentGroup.agent.id === sourceAgent.agent.id
      ? []
      : agentGroup.codebases.flatMap((group) =>
          group.repository.id === props.group.repository.id
            ? [{ agentGroup, group }]
            : [],
        ),
  );
}

function targetAvailable(entry: MoveTargetEntry) {
  return (
    entry.agentGroup.agent.connectionStatus === "ONLINE" &&
    entry.agentGroup.agent.capabilities.includes("worktree.move.checkout") &&
    entry.group.codebase.availability === "AVAILABLE" &&
    !entry.group.blockingJob
  );
}

function moveDisabledReason(
  props: WorktreeItemProps,
  targets: MoveTargetEntry[],
  t: ReturnType<typeof useTranslations<"worktrees">>,
) {
  const sourceAgent = props.overview.agents.find((agentGroup) =>
    agentGroup.codebases.some(
      (group) => group.codebase.id === props.group.codebase.id,
    ),
  );
  if (
    !sourceAgent ||
    sourceAgent.agent.connectionStatus !== "ONLINE" ||
    !sourceAgent.agent.capabilities.includes("worktree.move.push")
  ) {
    return t("moveBlocked.agent");
  }
  if (
    props.worktree.availability !== "AVAILABLE" ||
    props.group.blockingJob ||
    props.worktree.blockingJob ||
    props.worktree.rebaseInProgress ||
    props.overview.activeMoves.some(
      (move) =>
        move.sourceWorktreeId === props.worktree.id ||
        move.targetWorktreeId === props.worktree.id,
    )
  ) {
    return t("moveBlocked.busy");
  }
  if (!props.worktree.branch || !props.worktree.headSha) {
    return t("moveBlocked.detached");
  }
  if (
    props.worktree.hasStagedChanges ||
    props.worktree.hasUnstagedChanges ||
    props.worktree.pushStatus === "DIRTY"
  ) {
    return t("moveBlocked.dirty");
  }
  if (props.worktree.pushStatus === "BEHIND") {
    return t("moveBlocked.behind");
  }
  if (props.worktree.pushStatus === "DIVERGED") {
    return t("moveBlocked.diverged");
  }
  if (props.worktree.pushStatus !== "READY") {
    return t("moveBlocked.unknown");
  }
  if (!targets.some((entry) => targetAvailable(entry))) {
    return t("moveBlocked.destination");
  }
  return null;
}

export function WorktreeMenus(
  props: WorktreeItemProps & {
    contentAlign?: "start" | "end";
    contentAlignOffset?: number;
    trigger?: React.ReactElement;
  },
) {
  const {
    worktree,
    allTags,
    editorVariant,
    onUpdate,
    onError,
    onManageTags,
    contentAlign = "end",
    contentAlignOffset = 0,
    trigger,
  } = props;
  const t = useTranslations("worktrees");
  const [changeOpen, setChangeOpen] = useState(false);
  const [branchToRename, setBranchToRename] = useState<string | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [changeBusy, setChangeBusy] = useState(false);
  const [pullRequestBusy, setPullRequestBusy] = useState(false);
  const [failedSelection, setFailedSelection] =
    useState<WorktreeBranchSelection | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const renameBranchOnMenuClose = useRef<string | null>(null);
  const openChangeBranchOnMenuClose = useRef(false);
  const targets = moveTargets(props);
  const moveReason = moveDisabledReason(props, targets, t);
  const sourceAgent = props.overview.agents.find((agentGroup) =>
    agentGroup.codebases.some(
      (group) => group.codebase.id === props.group.codebase.id,
    ),
  );
  // The rendered group can omit siblings through filters or default-branch sections.
  const sourceGroup =
    sourceAgent?.codebases.find(
      (group) => group.codebase.id === props.group.codebase.id,
    ) ?? props.group;
  const deleteDisabled =
    !sourceAgent ||
    sourceAgent.agent.connectionStatus !== "ONLINE" ||
    !sourceAgent.agent.capabilities.includes("worktree.delete") ||
    worktree.availability !== "AVAILABLE" ||
    Boolean(props.group.blockingJob || props.worktree.blockingJob) ||
    worktree.rebaseInProgress ||
    props.overview.activeMoves.some(
      (move) =>
        move.sourceWorktreeId === props.worktree.id ||
        move.targetWorktreeId === props.worktree.id,
    );
  const assigned = new Set(worktree.tags.map((tag) => tag.id));
  const assign = async (tagId: string, checked: boolean) => {
    const tagIds = checked
      ? [...assigned, tagId]
      : [...assigned].filter((id) => id !== tagId);
    try {
      const data = await controlPlaneRequest<{ setWorktreeTags: Worktree }>(
        `mutation SetWorktreeTags($id: ID!, $tagIds: [ID!]!) { setWorktreeTags(id: $id, tagIds: $tagIds) { ${WORKTREE_FIELDS} } }`,
        { id: worktree.id, tagIds },
      );
      onUpdate(data.setWorktreeTags);
      onError(null);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  const highlight = async (color: string | null) => {
    try {
      const data = await controlPlaneRequest<{
        updateWorktreeHighlight: Worktree;
      }>(
        `mutation HighlightWorktree($id: ID!, $color: String) { updateWorktreeHighlight(id: $id, color: $color) { ${WORKTREE_FIELDS} } }`,
        { id: worktree.id, color },
      );
      onUpdate(data.updateWorktreeHighlight);
      onError(null);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  const refreshPullRequest = async () => {
    setPullRequestBusy(true);
    try {
      const data = await controlPlaneRequest<{
        refreshWorktreePullRequest: Worktree;
      }>(
        `mutation RefreshWorktreePullRequest($id: ID!) {
          refreshWorktreePullRequest(id: $id) { ${WORKTREE_FIELDS} }
        }`,
        { id: worktree.id },
      );
      onUpdate(data.refreshWorktreePullRequest, true);
      onError(null);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setPullRequestBusy(false);
    }
  };
  const changeBranch = async (
    selection: WorktreeBranchSelection,
    stashOnFailure = false,
  ) => {
    setChangeBusy(true);
    try {
      const data = await controlPlaneRequest<{
        changeWorktreeBranch: { id: string };
      }>(
        `mutation ChangeWorktreeBranch($input: ChangeWorktreeBranchInput!) {
          changeWorktreeBranch(input: $input) { id }
        }`,
        {
          input: {
            worktreeId: worktree.id,
            selection,
            requestId: createClientId(),
            stashOnFailure,
          },
        },
      );
      await waitForWorktreeJob(data.changeWorktreeBranch.id);
      await props.onReload();
      setFailedSelection(null);
      setRetryError(null);
      setChangeOpen(false);
      onError(null);
    } finally {
      setChangeBusy(false);
    }
  };
  const recover = async () => {
    if (!failedSelection) return;
    try {
      setRetryError(null);
      await changeBranch(failedSelection, true);
    } catch (value) {
      setRetryError(value instanceof Error ? value.message : String(value));
    }
  };
  const defaultBranch = props.group.codebase.defaultBranch;
  // Git refuses to check a branch out twice, so hide the shortcut whenever a
  // sibling worktree already holds the default branch. The overview is used
  // instead of the rendered group because filters can hide that sibling.
  const defaultBranchTaken = Boolean(
    defaultBranch &&
    worktreeBranchIsTaken(
      props.overview,
      props.group.codebase.id,
      defaultBranch,
      worktree.id,
    ),
  );
  const branchChangeDisabled =
    !props.branchManagementEnabled ||
    worktree.availability !== "AVAILABLE" ||
    Boolean(props.group.blockingJob || props.worktree.blockingJob) ||
    worktree.rebaseInProgress;
  const changeToDefaultBranch = async () => {
    if (!defaultBranch) return;
    try {
      await changeBranch({
        mode: "EXISTING",
        branchName: defaultBranch,
        baseBranch: defaultBranch,
      });
    } catch (value) {
      onError(value instanceof Error ? value.message : String(value));
    }
  };
  return (
    <>
      <Popover
        onOpenChange={(open) => {
          setChangeOpen(open);
          if (!open) {
            setFailedSelection(null);
            setRetryError(null);
          }
        }}
        open={changeOpen}
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild ref={menuTrigger}>
            <PopoverAnchor asChild>
              {trigger ?? (
                <Button
                  aria-label={t("customize")}
                  size="icon-sm"
                  variant="ghost"
                >
                  <MoreHorizontal />
                </Button>
              )}
            </PopoverAnchor>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align={contentAlign}
            alignOffset={contentAlignOffset}
            className="w-72"
            onCloseAutoFocus={(event) => {
              if (renameBranchOnMenuClose.current) {
                event.preventDefault();
                setBranchToRename(renameBranchOnMenuClose.current);
                renameBranchOnMenuClose.current = null;
                return;
              }
              if (!openChangeBranchOnMenuClose.current) return;
              openChangeBranchOnMenuClose.current = false;
              event.preventDefault();
              setChangeOpen(true);
            }}
          >
            <DropdownMenuItem
              onSelect={() => {
                void copyText(worktree.folder).catch((error) =>
                  onError(String(error)),
                );
              }}
            >
              <Copy /> {t("copyPath")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!worktree.branch}
              onSelect={() => {
                if (!worktree.branch) return;
                void copyText(worktree.branch).catch((error) =>
                  onError(String(error)),
                );
              }}
            >
              <GitBranch /> {t("copyBranchName")}
            </DropdownMenuItem>
            {targets.length > 0 && (
              <DropdownMenuItem
                disabled={Boolean(moveReason)}
                onSelect={() => setMoveOpen(true)}
                title={moveReason ?? undefined}
              >
                <MoveRight /> {t("moveToAgent")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={
                branchChangeDisabled ||
                !worktree.branch ||
                !sourceAgent?.agent.capabilities.includes(
                  WORKTREE_BRANCH_RENAME_CAPABILITY,
                )
              }
              onSelect={() => {
                renameBranchOnMenuClose.current = worktree.branch;
              }}
            >
              <Pencil /> {t("renameBranch")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={branchChangeDisabled}
              onSelect={() => {
                openChangeBranchOnMenuClose.current = true;
              }}
            >
              <GitBranch /> {t("changeBranch")}
            </DropdownMenuItem>
            {defaultBranch && !defaultBranchTaken && (
              <DropdownMenuItem
                disabled={
                  branchChangeDisabled ||
                  changeBusy ||
                  worktree.branch === defaultBranch
                }
                onSelect={() => void changeToDefaultBranch()}
              >
                {changeBusy ? <Spinner /> : <GitBranch />}{" "}
                {t("changeBranchToDefault", { branch: defaultBranch })}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={
                worktree.availability !== "AVAILABLE" ||
                Boolean(
                  props.group.blockingJob || props.worktree.blockingJob,
                ) ||
                worktree.rebaseInProgress ||
                !sourceAgent?.agent.capabilities.includes("worktree.commit") ||
                (!worktree.hasStagedChanges && !worktree.hasUnstagedChanges)
              }
              onSelect={() => setCommitOpen(true)}
            >
              <GitCommitHorizontal /> {t("commit")}
            </DropdownMenuItem>
            {editorVariant !== "NONE" && (
              <OperationMenuItem
                icon={<Code2 />}
                label={
                  editorVariant === "CODE_INSIDERS"
                    ? t("openInsiders")
                    : t("openCode")
                }
                operation="OPEN_EDITOR"
                disabled={worktree.availability !== "AVAILABLE"}
                // The editor opens on the agent, so the menu's own reload is
                // all there is to wait for.
                props={{ ...props, onCompleted: props.onReload }}
              />
            )}
            <DropdownMenuItem asChild>
              <Link href={`/dashboard/codebases/${props.group.codebase.id}`}>
                <Code2 /> {t("viewCodebase")}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link
                href={`/dashboard/codebases/repositories/${props.group.repository.id}`}
              >
                <FolderGit2 /> {t("viewRepository")}
              </Link>
            </DropdownMenuItem>
            {worktree.branch &&
              /^github\.com\/[^/]+\/[^/]+$/i.test(
                props.group.repository.canonicalOrigin,
              ) && (
                <DropdownMenuItem
                  disabled={pullRequestBusy}
                  onSelect={() => void refreshPullRequest()}
                >
                  {pullRequestBusy ? <Spinner /> : <RefreshCw />}{" "}
                  {t("refreshPullRequest")}
                </DropdownMenuItem>
              )}
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center gap-1.5 leading-none">
              <Tags className="size-3" />
              <span>{t("tags")}</span>
            </DropdownMenuLabel>
            {allTags.map((tag) => (
              <DropdownMenuCheckboxItem
                checked={assigned.has(tag.id)}
                key={tag.id}
                onCheckedChange={(checked) =>
                  void assign(tag.id, Boolean(checked))
                }
              >
                <span
                  className={cn(
                    "size-3 rounded-full border",
                    colorSwatchClasses[tag.color],
                  )}
                />{" "}
                {tag.name}
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuItem onSelect={onManageTags}>
              <Plus /> {t("manageTags")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center justify-between gap-1.5 py-0 leading-none">
              <span className="flex items-center gap-1.5">
                <Paintbrush className="size-3" />
                <span>{t("highlight")}</span>
              </span>
              <Button
                aria-label={t("clearHighlight")}
                className="size-6"
                disabled={!worktree.highlightColor}
                onClick={(event) => {
                  event.stopPropagation();
                  void highlight(null);
                }}
                size="icon-sm"
                variant="ghost"
              >
                <Trash2 className="size-3" />
              </Button>
            </DropdownMenuLabel>
            <ToggleGroup
              aria-label={t("highlight")}
              className="grid w-full grid-cols-8 gap-1 px-1.5 pb-1"
              onClick={(event) => event.stopPropagation()}
              onValueChange={(value) => {
                if (value) void highlight(value);
              }}
              size="sm"
              spacing={1}
              type="single"
              value={worktree.highlightColor ?? ""}
              variant="outline"
            >
              {COLORS.map((color) => (
                <ToggleGroupItem
                  aria-label={color}
                  className={cn(
                    "aspect-square h-auto w-full min-w-0 p-0",
                    colorSwatchClasses[color],
                    colorSwatchStateClasses[color],
                    "data-[state=on]:ring-2 data-[state=on]:ring-foreground",
                  )}
                  key={color}
                  value={color}
                />
              ))}
            </ToggleGroup>
            {!worktree.primary && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={deleteDisabled}
                  onSelect={() => setDeleteOpen(true)}
                  variant="destructive"
                >
                  <Trash2 /> {t("deleteWorktree")}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <PopoverContent
          align={contentAlign}
          className="z-60 w-[min(28rem,calc(100vw-2rem))]"
        >
          <div className="mb-4">
            <h3 className="font-semibold">{t("changeBranch")}</h3>
            <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
              {displayedWorktreePath(worktree.folder, props.baseRepoDirectory)}
            </p>
          </div>
          <WorktreeBranchForm
            busy={changeBusy}
            onSubmit={(selection) => changeBranch(selection)}
            onSubmitError={(selection) => {
              setFailedSelection(
                worktree.hasStagedChanges || worktree.hasUnstagedChanges
                  ? selection
                  : null,
              );
            }}
            recovery={
              failedSelection ? (
                <Alert>
                  <AlertDescription className="space-y-2">
                    <p>{t("stashRetryHelp")}</p>
                    {retryError && (
                      <p className="text-destructive">{retryError}</p>
                    )}
                    <Button
                      disabled={changeBusy}
                      onClick={() => void recover()}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {changeBusy && <Spinner />}
                      {t("stashAndRetry")}
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : null
            }
            submitLabel={t("changeBranch")}
            target={branchTarget(sourceGroup, worktree)}
          />
        </PopoverContent>
      </Popover>
      {branchToRename && (
        <RenameWorktreeBranchDialog
          expectedBranch={branchToRename}
          onClose={() => setBranchToRename(null)}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            menuTrigger.current?.focus();
          }}
          onReload={props.onReload}
          worktreeId={worktree.id}
        />
      )}
      {moveOpen && (
        <MoveWorktreeDialog
          onOpenChange={setMoveOpen}
          open={moveOpen}
          props={props}
          targets={targets.filter((entry) => targetAvailable(entry))}
        />
      )}
      {commitOpen && (
        <CommitWorktreeDialog
          onOpenChange={setCommitOpen}
          onReload={props.onReload}
          open={commitOpen}
          worktree={worktree}
        />
      )}
      {!worktree.primary && deleteOpen && (
        <DeleteWorktreeDialog
          onOpenChange={setDeleteOpen}
          open={deleteOpen}
          props={props}
        />
      )}
    </>
  );
}

function RenameWorktreeBranchDialog({
  expectedBranch,
  onClose,
  onCloseAutoFocus,
  onReload,
  worktreeId,
}: {
  expectedBranch: string;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  onReload: () => Promise<void>;
  worktreeId: string;
}) {
  const t = useTranslations("worktrees");
  const [name, setName] = useState(expectedBranch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const branchName = name.trim();
  const canSubmit =
    !busy && Boolean(branchName) && branchName !== expectedBranch;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const data = await controlPlaneRequest<{
        renameWorktreeBranch: { id: string };
      }>(
        `mutation RenameWorktreeBranch($input: RenameWorktreeBranchInput!) {
          renameWorktreeBranch(input: $input) { id }
        }`,
        {
          input: {
            worktreeId,
            expectedBranch,
            branchName,
            requestId: createClientId(),
          },
        },
      );
      await waitForWorktreeJob(data.renameWorktreeBranch.id);
      onClose();
      await onReload();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t("renameBranch")}</DialogTitle>
          <DialogDescription>{t("renameBranchDescription")}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="space-y-1.5">
            <Label htmlFor="worktree-rename-branch">{t("branchName")}</Label>
            <Input
              autoCapitalize="none"
              disabled={busy}
              id="worktree-rename-branch"
              onChange={(event) => setName(event.target.value)}
              spellCheck={false}
              value={name}
            />
          </div>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button
              disabled={busy}
              onClick={onClose}
              type="button"
              variant="outline"
            >
              {t("cancel")}
            </Button>
            <Button disabled={!canSubmit} type="submit">
              {busy && <Spinner />}
              {t("renameBranch")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CommitWorktreeDialog({
  worktree,
  open,
  onOpenChange,
  onReload,
}: {
  worktree: Worktree;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReload: () => Promise<void>;
}) {
  const t = useTranslations("worktrees");
  const [detail, setDetail] = useState<WorktreeDetail | null>(null);
  const [message, setMessage] = useState("");
  const [signed, setSigned] = useState(false);
  const [stageAll, setStageAll] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void inspectWorktree(worktree.id)
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        setSigned(next.commitSigningEnabled === true);
        setSelected(
          new Set(
            next.changes
              .filter((change) => change.staged)
              .map((change) => change.path),
          ),
        );
      })
      .catch((value) => {
        if (!cancelled)
          setError(value instanceof Error ? value.message : String(value));
      });
    return () => {
      cancelled = true;
    };
  }, [worktree.id]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const data = await controlPlaneRequest<{
        commitWorktree: { id: string };
      }>(
        `mutation CommitWorktree($input: CommitWorktreeInput!) {
          commitWorktree(input: $input) { id }
        }`,
        {
          input: {
            worktreeId: worktree.id,
            message,
            signed,
            stageAll,
            paths: stageAll ? [] : [...selected],
            requestId: createClientId(),
          },
        },
      );
      await waitForWorktreeJob(data.commitWorktree.id);
      await onReload();
      onOpenChange(false);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-h-[min(42rem,calc(100vh-2rem))] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("commitTitle")}</DialogTitle>
          <DialogDescription>{t("commitDescription")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="worktree-commit-message">
              {t("commitMessage")}
            </Label>
            <Textarea
              autoFocus
              id="worktree-commit-message"
              onChange={(event) => setMessage(event.target.value)}
              placeholder={t("commitMessagePlaceholder")}
              rows={4}
              value={message}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={signed}
              onCheckedChange={(checked) => setSigned(Boolean(checked))}
            />
            {t("signedCommit")}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={stageAll}
              onCheckedChange={(checked) => setStageAll(Boolean(checked))}
            />
            {t("stageAll")}
          </label>
          {!stageAll && detail && (
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-2">
              {detail.changes.map((change) => (
                <label
                  className="flex items-start gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted"
                  key={change.path}
                >
                  <Checkbox
                    checked={selected.has(change.path)}
                    onCheckedChange={(checked) => {
                      setSelected((current) => {
                        const next = new Set(current);
                        if (checked) next.add(change.path);
                        else next.delete(change.path);
                        return next;
                      });
                    }}
                  />
                  <span className="break-all font-mono text-xs">
                    {change.path}
                  </span>
                </label>
              ))}
            </div>
          )}
          {!detail && !error && <Spinner />}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button
            disabled={busy}
            onClick={() => onOpenChange(false)}
            variant="outline"
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={
              busy ||
              !detail ||
              !message.trim() ||
              (!stageAll && selected.size === 0)
            }
            onClick={() => void submit()}
          >
            {busy && <Spinner />} {t("commit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MoveWorktreeDialog({
  props,
  targets,
  open,
  onOpenChange,
}: {
  props: WorktreeItemProps;
  targets: MoveTargetEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("worktrees");
  const initialTargetId =
    targets.length === 1 ? targets[0]!.group.codebase.id : "";
  const [targetCodebaseId, setTargetCodebaseId] = useState(initialTargetId);
  const [destination, setDestination] = useState("__new__");
  const [deleteSource, setDeleteSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [awaitingMove, setAwaitingMove] = useState<WorktreeMove | null>(null);
  const effectiveTargetId = targets.some(
    (entry) => entry.group.codebase.id === targetCodebaseId,
  )
    ? targetCodebaseId
    : targets.length === 1
      ? targets[0]!.group.codebase.id
      : "";
  const selected = targets.find(
    (entry) => entry.group.codebase.id === effectiveTargetId,
  );
  const options: SearchableSelectOption[] = targets.map((entry) => ({
    value: entry.group.codebase.id,
    label: `${entry.agentGroup.agent.name} · ${entry.group.repository.name}`,
    description: entry.group.codebase.folder,
    keywords: `${entry.agentGroup.agent.hostname} ${entry.group.repository.displayOrigin}`,
  }));
  const selectedWorktree = selected?.group.worktrees.find(
    (worktree) => worktree.id === destination,
  );
  const branchHolder = selected?.group.worktrees.find(
    (worktree) => worktree.branch === props.worktree.branch,
  );
  const canDeleteSource =
    !props.worktree.primary &&
    props.overview.agents.some(
      (agentGroup) =>
        agentGroup.codebases.some(
          (group) => group.codebase.id === props.group.codebase.id,
        ) && agentGroup.agent.capabilities.includes("worktree.delete"),
    );

  const finish = async (move: WorktreeMove) => {
    if (move.status === "AWAITING_STASH") {
      setAwaitingMove(move);
      await props.onReload();
      return;
    }
    if (move.status === "FAILED") {
      throw new Error(move.error || t("moveFailed"));
    }
    if (move.status === "CANCELLED") {
      throw new Error(t("moveCancelled"));
    }
    props.onError(
      move.status === "SUCCEEDED_WITH_WARNING" ? move.warning : null,
    );
    await props.onReload();
    props.onMoved?.(move);
    onOpenChange(false);
  };
  const start = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const data = await controlPlaneRequest<{
        moveWorktree: WorktreeMove;
      }>(
        `mutation MoveWorktree($input: MoveWorktreeInput!) {
          moveWorktree(input: $input) {
            id sourceWorktreeId sourceCodebaseId targetCodebaseId targetWorktreeId destinationMode
            branch headSha deleteSource status sourceJobId targetJobId cleanupJobId error warning
            createdAt updatedAt finishedAt
          }
        }`,
        {
          input: {
            sourceWorktreeId: props.worktree.id,
            targetCodebaseId: selected.group.codebase.id,
            targetWorktreeId: destination === "__new__" ? null : destination,
            deleteSource,
            requestId: createClientId(),
          },
        },
      );
      await finish(await waitForWorktreeMove(data.moveWorktree.id));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };
  const retry = async () => {
    if (!awaitingMove) return;
    setBusy(true);
    setError(null);
    try {
      await controlPlaneRequest(
        `mutation RetryMove($id: ID!) {
          retryWorktreeMoveWithStash(id: $id) { id status }
        }`,
        { id: awaitingMove.id },
      );
      await finish(await waitForWorktreeMove(awaitingMove.id));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!awaitingMove) return;
    setBusy(true);
    try {
      await controlPlaneRequest(
        `mutation CancelMove($id: ID!) {
          cancelWorktreeMove(id: $id) { id status }
        }`,
        { id: awaitingMove.id },
      );
      await props.onReload();
      onOpenChange(false);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onOpenChange={(next) => !busy && onOpenChange(next)} open={open}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("moveToAgent")}</DialogTitle>
          <DialogDescription>
            {t("moveDescription", { branch: props.worktree.branch ?? "" })}
          </DialogDescription>
        </DialogHeader>
        {awaitingMove ? (
          <Alert>
            <AlertDescription className="space-y-3">
              <p>{awaitingMove.error || t("moveNeedsStash")}</p>
              <p className="text-muted-foreground">{t("moveStashHelp")}</p>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-4">
            <div>
              <Label className="mb-1.5 block">{t("destinationAgent")}</Label>
              <SearchableSelect
                ariaLabel={t("destinationAgent")}
                disabled={busy}
                emptyMessage={t("noMoveDestinations")}
                onValueChange={(value) => {
                  setTargetCodebaseId(value);
                  setDestination("__new__");
                }}
                options={options}
                placeholder={t("selectDestinationAgent")}
                searchPlaceholder={t("searchDestinationAgents")}
                value={effectiveTargetId}
              />
            </div>
            {selected && (
              <div>
                <Label className="mb-1.5 block">
                  {t("destinationWorktree")}
                </Label>
                <Select
                  disabled={busy}
                  onValueChange={setDestination}
                  value={destination}
                >
                  <SelectTrigger aria-label={t("destinationWorktree")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem
                      disabled={Boolean(branchHolder)}
                      value="__new__"
                    >
                      {t("createDestinationWorktree")}
                    </SelectItem>
                    {selected.group.worktrees
                      .filter(
                        (worktree) => worktree.availability === "AVAILABLE",
                      )
                      .map((worktree) => (
                        <SelectItem
                          disabled={
                            Boolean(worktree.blockingJob) ||
                            (Boolean(branchHolder) &&
                              branchHolder!.id !== worktree.id)
                          }
                          key={worktree.id}
                          value={worktree.id}
                        >
                          {worktree.branch ?? t("detached")} ·{" "}
                          {worktree.relativePath}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {selectedWorktree &&
              (selectedWorktree.hasStagedChanges ||
                selectedWorktree.hasUnstagedChanges) && (
                <Alert>
                  <AlertDescription>
                    {t("dirtyDestinationWarning")}
                  </AlertDescription>
                </Alert>
              )}
            <div className="flex items-start gap-2">
              <Checkbox
                checked={deleteSource}
                disabled={!canDeleteSource || busy}
                id={`delete-source-${props.worktree.id}`}
                onCheckedChange={(checked) => setDeleteSource(Boolean(checked))}
              />
              <div>
                <Label htmlFor={`delete-source-${props.worktree.id}`}>
                  {t("deleteOldWorktree")}
                </Label>
                {!canDeleteSource && (
                  <p className="text-xs text-muted-foreground">
                    {t("deleteOldWorktreeDisabled")}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button
            disabled={busy}
            onClick={() => (awaitingMove ? void cancel() : onOpenChange(false))}
            variant="outline"
          >
            {awaitingMove ? t("cancelMove") : t("cancel")}
          </Button>
          <Button
            disabled={
              busy ||
              (!awaitingMove &&
                (!selected || Boolean(selectedWorktree?.blockingJob)))
            }
            onClick={() => (awaitingMove ? void retry() : void start())}
          >
            {busy && <Spinner />}
            {awaitingMove ? t("stashAndContinue") : t("moveWorktree")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteWorktreeDialog({
  props,
  open,
  onOpenChange,
}: {
  props: WorktreeItemProps;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("worktrees");
  const [deleteRemote, setDeleteRemote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remoteExists = Boolean(
    props.worktree.branch &&
    (props.group.codebase.remoteBranches.includes(props.worktree.branch) ||
      props.worktree.upstream === `origin/${props.worktree.branch}`),
  );
  const defaultRemote =
    props.worktree.branch === props.group.codebase.defaultBranch;
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      const data = await controlPlaneRequest<{
        deleteWorktree: { id: string };
      }>(
        `mutation DeleteWorktree($input: DeleteWorktreeInput!) {
          deleteWorktree(input: $input) { id }
        }`,
        {
          input: {
            worktreeId: props.worktree.id,
            deleteRemoteBranch: deleteRemote,
            requestId: createClientId(),
          },
        },
      );
      await waitForWorktreeJob(data.deleteWorktree.id);
      await props.onReload();
      props.onError(null);
      props.onDeleted?.();
      onOpenChange(false);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog onOpenChange={(next) => !busy && onOpenChange(next)} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("deleteWorktree")}</DialogTitle>
          <DialogDescription>
            {t("deleteWorktreeDescription", {
              path: displayedWorktreePath(
                props.worktree.folder,
                props.baseRepoDirectory,
              ),
            })}
          </DialogDescription>
        </DialogHeader>
        <Alert variant="destructive">
          <AlertDescription>{t("deleteWorktreeWarning")}</AlertDescription>
        </Alert>
        {remoteExists && (
          <div className="flex items-start gap-2">
            <Checkbox
              checked={deleteRemote}
              disabled={busy || defaultRemote}
              id={`delete-remote-${props.worktree.id}`}
              onCheckedChange={(checked) => setDeleteRemote(Boolean(checked))}
            />
            <div>
              <Label htmlFor={`delete-remote-${props.worktree.id}`}>
                {t("deleteRemoteBranch", {
                  branch: props.worktree.branch ?? "",
                })}
              </Label>
              {defaultRemote && (
                <p className="text-xs text-muted-foreground">
                  {t("defaultRemoteProtected")}
                </p>
              )}
            </div>
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button
            disabled={busy}
            onClick={() => onOpenChange(false)}
            variant="outline"
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={busy}
            onClick={() => void remove()}
            variant="destructive"
          >
            {busy && <Spinner />}
            {t("deleteWorktree")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PrimaryWorktreeActions(
  props: Pick<
    WorktreeItemProps,
    "appId" | "group" | "overview" | "worktree"
  > & { onCompleted: () => Promise<void>; includeReviewers?: boolean },
) {
  const { worktree } = props;
  const { appId } = props;
  const t = useTranslations("worktrees");
  const agent = props.overview.agents.find((entry) =>
    entry.codebases.some(
      (codebase) => codebase.codebase.id === props.group.codebase.id,
    ),
  )?.agent;
  const appleSupported =
    agent?.capabilities.includes(IOS_BUILD_JOB_KIND) ?? false;
  const androidSupported =
    agent?.capabilities.includes(ANDROID_BUILD_JOB_KIND) ?? false;
  const appleEnabled =
    appleSupported && props.group.iosBuildConfigured !== false;
  const androidConfigured = props.group.androidBuildConfigured === true;
  const androidEnabled = androidSupported && androidConfigured;
  const androidSettings =
    props.group.androidProjectEnabled ||
    androidConfigured ||
    (androidSupported && !appleSupported);
  const online = agent?.connectionStatus === "ONLINE";
  const worktreeAvailable = worktree.availability === "AVAILABLE";
  const buildReady = appleEnabled || androidEnabled;
  const buildDisabledForSettings =
    online &&
    worktreeAvailable &&
    !buildReady &&
    (androidSettings || appleSupported);
  const runUnavailable = !worktreeAvailable || !online;
  let disabledReason: string | null = null;
  if (!online) {
    disabledReason = t("agentOffline");
  } else if (!worktreeAvailable) {
    disabledReason = t("worktreeUnavailable");
  } else if (!buildReady) {
    if (androidSettings) {
      disabledReason = t(
        androidConfigured
          ? "androidBuildToolchainUnavailable"
          : "androidBuildNotConfigured",
      );
    } else if (appleSupported) {
      disabledReason = t(
        androidSupported ? "mobileBuildNotConfigured" : "iosBuildNotConfigured",
      );
    } else {
      disabledReason = t("agentUnsupported");
    }
  }
  return (
    <div className="flex flex-wrap gap-2">
      {props.includeReviewers !== false && (
        <AssignReviewersButton
          onCompleted={props.onCompleted}
          worktree={worktree}
        />
      )}
      <StartBuildButton
        androidEnabled={androidEnabled}
        appleEnabled={appleEnabled}
        buildSettingsHref={
          buildDisabledForSettings
            ? `/dashboard/codebases/repositories/${props.group.repository.id}${androidSettings ? "?tab=android-app" : ""}`
            : undefined
        }
        codebaseId={props.group.codebase.id}
        disabled={runUnavailable || !buildReady}
        disabledReason={disabledReason}
        onStarted={() => void props.onCompleted()}
        worktreeId={worktree.id}
      />
      {runUnavailable ? (
        <Button disabled size="sm" variant="outline">
          <Terminal /> {t("newSession")}
        </Button>
      ) : (
        <Button asChild size="sm" variant="outline">
          <Link
            href={`/ai/drafts/new?kind=session&worktree=${worktree.id}${appId ? `&app=${encodeURIComponent(appId)}` : ""}`}
          >
            <Terminal /> {t("newSession")}
          </Link>
        </Button>
      )}
      {runUnavailable ? (
        <Button disabled size="sm" variant="outline">
          <ClipboardList /> {t("newPlan")}
        </Button>
      ) : (
        <Button asChild size="sm" variant="outline">
          <Link
            href={`/ai/drafts/new?kind=plan&worktree=${worktree.id}${appId ? `&app=${encodeURIComponent(appId)}` : ""}`}
          >
            <ClipboardList /> {t("newPlan")}
          </Link>
        </Button>
      )}
    </div>
  );
}

export function ActionRow(
  props: WorktreeItemProps & {
    onCompleted: () => Promise<void>;
    showRunCommand?: boolean;
  },
) {
  const { worktree } = props;
  const t = useTranslations("worktrees");
  const [customCommandOpen, setCustomCommandOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const openCommandOnMenuClose = useRef(false);
  const capabilities = props.overview.agents.find((entry) =>
    entry.codebases.some(
      (codebase) => codebase.codebase.id === props.group.codebase.id,
    ),
  )?.agent.capabilities;
  const commandSupported = capabilities?.includes("command.run");
  const { branch, upstream } = worktree;
  const publishTrackedBranch = Boolean(
    branch &&
    upstream &&
    upstream.slice(upstream.indexOf("/") + 1) !== branch &&
    capabilities?.includes(WORKTREE_PUBLISH_CAPABILITY),
  );
  const pushOperation = publishTrackedBranch ? "PUBLISH" : "PUSH";
  const pushLabel =
    upstream && !publishTrackedBranch ? t("push") : t("publish");
  const unavailable =
    worktree.availability !== "AVAILABLE" ||
    Boolean(props.group.blockingJob || props.worktree.blockingJob) ||
    worktree.rebaseInProgress;
  const changeActions = worktreeChangeActionState(worktree);
  const isDefault = worktreeIsDefaultBranch(worktree, props.group);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <PrimaryWorktreeActions {...props} includeReviewers={false} />
      <OperationButton
        icon={<Download />}
        label={t("pull")}
        operation="PULL"
        props={props}
        disabled={unavailable || !worktree.upstream || worktree.behind === 0}
      />
      {!isDefault && (
        <OperationButton
          confirm
          icon={<RefreshCw />}
          label={t("sync")}
          operation="SYNC"
          props={props}
          disabled={
            unavailable ||
            !worktree.upstream ||
            !worktree.baseBranch ||
            worktree.baseBehind === 0
          }
        />
      )}
      {!isDefault && (
        <OperationButton
          confirm
          icon={<GitMerge />}
          label={t("rebase")}
          operation="REBASE"
          props={props}
          disabled={
            unavailable || !worktree.baseBranch || worktree.baseBehind === 0
          }
        />
      )}
      {!isDefault && (
        <OperationButton
          icon={<Upload />}
          label={pushLabel}
          operation={pushOperation}
          props={props}
          disabled={unavailable || !worktree.branch}
        />
      )}
      {!isDefault && (
        <AutoSyncButton
          conflictWorkflows={props.group.mergeConflictQuickActions ?? []}
          pipelineWorkflows={props.group.failingPipelineQuickActions}
          disabled={unavailable || !worktree.upstream || !worktree.baseBranch}
          onCompleted={props.onCompleted}
          onError={props.onError}
          worktree={worktree}
        />
      )}
      {!isDefault && (
        <AutoMergeButton
          conflictWorkflows={props.group.mergeConflictQuickActions ?? []}
          disabled={unavailable}
          onCompleted={props.onCompleted}
          onError={props.onError}
          worktree={worktree}
        />
      )}
      <AssignReviewersButton
        onCompleted={props.onCompleted}
        worktree={worktree}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={moreButton} size="sm" variant="outline">
            <MoreHorizontal /> {t("moreActions")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (!openCommandOnMenuClose.current) return;
            openCommandOnMenuClose.current = false;
            event.preventDefault();
            setCustomCommandOpen(true);
          }}
        >
          {props.showRunCommand && (
            <>
              <DropdownMenuItem
                disabled={!commandSupported || Boolean(worktree.missingAt)}
                onSelect={() => {
                  openCommandOnMenuClose.current = true;
                }}
              >
                <Terminal /> {t("runCommand")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {isDefault && (
            <>
              <OperationMenuItem
                confirm
                icon={<RefreshCw />}
                label={t("sync")}
                operation="SYNC"
                props={props}
                disabled={
                  unavailable ||
                  !worktree.upstream ||
                  !worktree.baseBranch ||
                  worktree.baseBehind === 0
                }
              />
              <OperationMenuItem
                confirm
                icon={<GitMerge />}
                label={t("rebase")}
                operation="REBASE"
                props={props}
                disabled={
                  unavailable ||
                  !worktree.baseBranch ||
                  worktree.baseBehind === 0
                }
              />
              <OperationMenuItem
                icon={<Upload />}
                label={pushLabel}
                operation={pushOperation}
                props={props}
                disabled={unavailable || !worktree.branch}
              />
              <DropdownMenuSeparator />
            </>
          )}
          {publishTrackedBranch && (
            <OperationMenuItem
              icon={<Upload />}
              label={t("push")}
              operation="PUSH"
              props={props}
              disabled={unavailable}
            />
          )}
          <OperationMenuItem
            confirm
            icon={<Upload />}
            label={t("forcePush")}
            operation="FORCE_PUSH"
            props={props}
            disabled={unavailable || !worktree.upstream}
          />
          <OperationMenuItem
            confirm
            icon={<RotateCcw />}
            label={t("reset")}
            operation="RESET"
            props={props}
            disabled={unavailable || !worktree.upstream}
          />
          <OperationMenuItem
            confirm
            icon={<LockOpen />}
            label={t("clearLock")}
            operation="CLEAR_LOCK"
            props={props}
            disabled={unavailable}
          />
          <OperationMenuItem
            icon={<Archive />}
            label={t("stashAll")}
            operation="STASH_ALL"
            props={props}
            disabled={unavailable || !changeActions.hasChanges}
          />
          <OperationMenuItem
            icon={<Check />}
            label={
              changeActions.stageOperation === "UNSTAGE_ALL"
                ? t("unstageAll")
                : t("stageAll")
            }
            operation={changeActions.stageOperation}
            props={props}
            disabled={unavailable || !changeActions.hasChanges}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      {customCommandOpen && (
        <CustomCommandDialog
          onClose={() => setCustomCommandOpen(false)}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            moreButton.current?.focus();
          }}
          worktreeId={worktree.id}
        />
      )}
      <WorktreeActiveOperations worktree={worktree} />
    </div>
  );
}

type OperationProps = {
  props: WorktreeItemProps & { onCompleted: () => Promise<void> };
  operation: WorktreeOperation;
  label: string;
  icon: React.ReactNode;
  confirm?: boolean;
  disabled?: boolean;
};

/**
 * Runs one worktree operation, arming a confirmation first when the operation
 * discards work. Shared by the row's buttons and the overflow menu's items, so
 * an operation behaves the same wherever it is offered.
 */
function useWorktreeOperation({
  props,
  operation,
  confirm = false,
}: Pick<OperationProps, "props" | "operation" | "confirm">) {
  const t = useTranslations("worktrees");
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [forcePreparations, setForcePreparations] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );
  const run = async () => {
    if (confirm && !armed) {
      setArmed(true);
      timer.current = window.setTimeout(() => setArmed(false), 5_000);
      return;
    }
    setBusy(true);
    setArmed(false);
    try {
      const data = await controlPlaneRequest<{
        runWorktreeOperation: { id: string };
      }>(
        `mutation RunWorktreeOperation($input: RunWorktreeOperationInput!) { runWorktreeOperation(input: $input) { id } }`,
        {
          input: {
            worktreeId: props.worktree.id,
            operation,
            ...(operation === "PUBLISH"
              ? { expectedBranch: props.worktree.branch }
              : {}),
            requestId: createClientId(),
            ...(forcePreparations ? { forcePreparations: true } : {}),
          },
        },
      );
      props.onError(null);
      await props.onCompleted();
      const result = await waitForWorktreeOperationJob(
        data.runWorktreeOperation.id,
      );
      await props.onCompleted();
      if (result?.outcome === "PREPARATION_CONFLICT") {
        setForcePreparations(true);
        setArmed(true);
        props.onError(
          t("preparationConflict", {
            paths: result.preparationConflictPaths.join(", "),
          }),
        );
        return;
      }
      setForcePreparations(false);
    } catch (value) {
      try {
        await props.onCompleted();
      } catch {
        // Preserve the operation failure while allowing live state to catch up.
      }
      props.onError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  return { armed, busy, forcePreparations, run };
}

function OperationButton({
  props,
  operation,
  label,
  icon,
  confirm = false,
  disabled = false,
}: OperationProps) {
  const t = useTranslations("worktrees");
  const { armed, busy, forcePreparations, run } = useWorktreeOperation({
    props,
    operation,
    confirm,
  });

  return (
    <Button
      disabled={disabled || busy}
      onClick={() => void run()}
      size="sm"
      variant={armed ? "destructive" : "outline"}
    >
      {busy ? <Spinner /> : armed ? <Check /> : icon}{" "}
      {armed
        ? forcePreparations
          ? t("forcePreparationOperation")
          : t("confirmAction")
        : label}
    </Button>
  );
}

function OperationMenuItem({
  props,
  operation,
  label,
  icon,
  confirm = false,
  disabled = false,
}: OperationProps) {
  const t = useTranslations("worktrees");
  const { armed, busy, run } = useWorktreeOperation({
    props,
    operation,
    confirm,
  });

  return (
    <DropdownMenuItem
      disabled={disabled || busy}
      onSelect={(event) => {
        // The first select on a confirming operation only arms it, so the menu
        // has to stay open for the second one.
        if (confirm && !armed) event.preventDefault();
        void run();
      }}
      variant={armed ? "destructive" : "default"}
    >
      {busy ? <Spinner /> : armed ? <Check /> : icon}
      {armed ? t("confirmAction") : label}
    </DropdownMenuItem>
  );
}

function WorktreeTable(props: Omit<WorktreeItemProps, "worktree" | "onError">) {
  const t = useTranslations("worktrees");
  return (
    <div className="rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("branch")}</TableHead>
            <TableHead>{t("path")}</TableHead>
            <TableHead>{t("baseBranch")}</TableHead>
            <TableHead>{t("upToDate")}</TableHead>
            <TableHead>{t("tags")}</TableHead>
            <TableHead>{t("pullRequest")}</TableHead>
            <TableHead>{t("origin")}</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.group.worktrees.map((worktree) => (
            <WorktreeTableRows
              {...props}
              key={worktree.id}
              worktree={worktree}
            />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function WorktreeTableRows(props: Omit<WorktreeItemProps, "onError">) {
  const { baseRepoDirectory, inspectionRefreshToken, onReload } = props;
  const { worktree, applyActivity, setUnstagedChanges } = useLiveWorktree(
    props.worktree,
    props.group,
    props.overview.agents.find((entry) =>
      entry.codebases.some(
        (group) => group.codebase.id === props.group.codebase.id,
      ),
    )?.agent,
  );
  const [operationError, setOperationError] = useState<string | null>(null);
  const liveProps = { ...props, worktree, onError: setOperationError };
  const t = useTranslations("worktrees");
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<WorktreeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [inspectionError, setInspectionError] = useState<string | null>(null);
  const detailRequest = useRef(0);
  const lastInspectionRefreshToken = useRef(inspectionRefreshToken);
  const inspect = useCallback(async () => {
    const request = ++detailRequest.current;
    setDetailLoading(true);
    try {
      const next = await inspectWorktree(worktree.id);
      if (request !== detailRequest.current) return;
      setDetail(next);
      setUnstagedChanges(
        next.changes.some(
          (change) => change.unstaged || change.untracked || change.conflicted,
        ),
      );
      setInspectionError(null);
    } catch (value) {
      if (request === detailRequest.current)
        setInspectionError(
          value instanceof Error ? value.message : String(value),
        );
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  }, [setUnstagedChanges, worktree.id]);
  const refreshInspection = useQueuedWorktreeInspection(inspect);
  const handleActivity = useCallback(
    (activity: WorktreeActivity) => {
      applyActivity(activity);
      if (
        typeof activity.headSha === "string" &&
        activity.branch !== worktree.branch
      )
        void onReload();
      if (expanded) void refreshInspection();
    },
    [applyActivity, expanded, refreshInspection, onReload, worktree.branch],
  );
  useWorktreeActivitySubscription(
    worktree.id,
    props.liveUpdatesEnabled && worktree.availability === "AVAILABLE",
    handleActivity,
  );
  useEffect(() => {
    if (lastInspectionRefreshToken.current === inspectionRefreshToken) return;
    lastInspectionRefreshToken.current = inspectionRefreshToken;
    if (!expanded) return;
    const timer = window.setTimeout(() => void refreshInspection(), 0);
    return () => window.clearTimeout(timer);
  }, [expanded, inspectionRefreshToken, refreshInspection]);
  const expand = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !detail) void refreshInspection();
  };
  const isDefault = worktreeIsDefaultBranch(worktree, props.group);
  const highlightColor = worktree.highlightColor ?? (isDefault ? "gray" : null);
  const highlight =
    highlightColor && worktreeHighlightSurfaceClasses[highlightColor];
  return (
    <Fragment>
      <TableRow
        className={cn(
          "cursor-pointer transition-colors hover:bg-muted/50",
          highlight,
        )}
        onClick={(event) => {
          if (shouldNavigateWorktreeSurface(event)) {
            router.push(worktreeDetailHref(worktree.id));
          }
        }}
      >
        <TableCell>
          <div className="flex items-center justify-between gap-2">
            <Button
              aria-expanded={expanded}
              className="min-w-0 max-w-full px-0 font-mono"
              onClick={() => void expand()}
              variant="ghost"
            >
              {expanded ? <ChevronDown /> : <ChevronRight />}
              <span className="truncate">
                {worktree.branch ?? t("detached")}
              </span>
            </Button>
            <WorktreeRunBadges
              counts={props.overview.inProgressRunCounts?.find(
                (count) => count.worktreeId === worktree.id,
              )}
            />
          </div>
          {(worktree.ticketKey || worktree.ticketTitle) && (
            <WorktreeTicketLink {...liveProps} compact />
          )}
        </TableCell>
        <TableCell className="font-mono text-xs">
          {displayedWorktreePath(worktree.folder, baseRepoDirectory)}
        </TableCell>
        <TableCell>
          <BaseBranchControl {...liveProps} compact />
        </TableCell>
        <TableCell>
          <BaseFreshnessBadge worktree={worktree} />
        </TableCell>
        <TableCell>
          <WorktreeTagsMenu {...liveProps} compact />
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-1.5">
            <PullRequestBadges
              detailsExpanded={expanded}
              onPipelinesChanged={props.onReload}
              onToggleDetails={expand}
              worktree={worktree}
            />
          </div>
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-1">
            {isDefault && <Badge variant="outline">{t("defaultBranch")}</Badge>}
            <OriginStatusBadges worktree={worktree} />
            {worktreeIsDirty(worktree) && (
              <Badge variant="destructive">{t("dirty")}</Badge>
            )}
          </div>
        </TableCell>
        <TableCell>
          <div className="flex items-center justify-end gap-1">
            <WorktreeDetailsLink worktree={worktree} />
            <WorktreeMenus {...liveProps} />
          </div>
        </TableCell>
      </TableRow>
      <TableRow className={cn(highlight)}>
        <TableCell className="space-y-2" colSpan={8}>
          <WorktreeFailingPipelineItem
            worktree={worktree}
            workflows={props.group.failingPipelineQuickActions}
          />
          <WorktreeRebaseConflictItem
            group={props.group}
            onCompleted={props.onReload}
            onError={setOperationError}
            worktree={worktree}
          />
          <WorktreeErrorAlert
            error={operationError}
            onDismiss={() => setOperationError(null)}
          />
          <ActionRow
            {...liveProps}
            onCompleted={async () => {
              await props.onReload();
              if (expanded) await refreshInspection();
            }}
          />
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow className={cn(highlight)}>
          <TableCell colSpan={8}>
            <WorktreeErrorAlert error={inspectionError} />
            {detailLoading && !detail ? (
              <Spinner />
            ) : detail ? (
              <WorktreeDetailPanel
                detail={detail}
                inline
                worktreeId={worktree.id}
                worktreeFolder={worktree.folder}
              />
            ) : null}
          </TableCell>
        </TableRow>
      )}
    </Fragment>
  );
}

function TagBadge({ tag }: { tag: WorktreeTag }) {
  return <Badge className={tagColorClasses[tag.color]}>{tag.name}</Badge>;
}

function Info({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={cn(
          "flex min-h-6 items-center truncate",
          mono && "font-mono text-xs",
        )}
        title={value}
      >
        {value}
      </p>
    </div>
  );
}

export function TagManagerDialog({
  open,
  onOpenChange,
  tags,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tags: WorktreeTag[];
  onChanged: () => Promise<void>;
}) {
  const t = useTranslations("worktrees");
  const [editing, setEditing] = useState<WorktreeTag | null>(null);
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>("blue");
  const [error, setError] = useState<string | null>(null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await controlPlaneRequest(
        `mutation SaveTag($input: SaveWorktreeTagInput!) { saveWorktreeTag(input: $input) { id } }`,
        { input: { id: editing?.id ?? null, name, color } },
      );
      setEditing(null);
      setName("");
      setColor("blue");
      setError(null);
      await onChanged();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };
  const remove = async (id: string) => {
    try {
      await controlPlaneRequest(
        "mutation DeleteTag($id: ID!) { deleteWorktreeTag(id: $id) }",
        { id },
      );
      await onChanged();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("manageTags")}</DialogTitle>
          <DialogDescription>{t("manageTagsDescription")}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <ItemGroup className="gap-2">
          {tags.map((tag) => (
            <Item key={tag.id} size="sm" variant="outline">
              <ItemContent>
                <ItemTitle>
                  <TagBadge tag={tag} />
                </ItemTitle>
              </ItemContent>
              <ItemActions>
                <Button
                  onClick={() => {
                    setEditing(tag);
                    setName(tag.name);
                    setColor(tag.color);
                  }}
                  size="sm"
                  variant="outline"
                >
                  {t("edit")}
                </Button>
                <Button
                  onClick={() => void remove(tag.id)}
                  size="icon-sm"
                  variant="destructive"
                >
                  <Trash2 />
                </Button>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
        <form className="space-y-3 border-t pt-3" onSubmit={save}>
          <Label htmlFor="tag-name">
            {editing ? t("editTag") : t("createTag")}
          </Label>
          <Input
            id="tag-name"
            maxLength={40}
            onChange={(event) => setName(event.target.value)}
            required
            value={name}
          />
          <ToggleGroup
            aria-label={t("highlight")}
            className="grid w-full grid-cols-12 gap-1"
            onValueChange={(value) => {
              if (value) setColor(value);
            }}
            size="sm"
            spacing={1}
            type="single"
            value={color}
            variant="outline"
          >
            {COLORS.map((item) => (
              <ToggleGroupItem
                aria-label={item}
                className={cn(
                  "aspect-square h-auto w-full min-w-0 p-0",
                  colorSwatchClasses[item],
                  colorSwatchStateClasses[item],
                  "data-[state=on]:ring-2 data-[state=on]:ring-foreground",
                )}
                key={item}
                value={item}
              />
            ))}
          </ToggleGroup>
          <DialogFooter>
            <Button type="submit">
              <Save /> {t("saveTag")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function HiddenWorktreesDialog({
  appId,
  open,
  onOpenChange,
  onChanged,
}: {
  appId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: () => Promise<void>;
}) {
  const t = useTranslations("worktrees");
  const [items, setItems] = useState<Worktree[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const data = await controlPlaneRequest<{ hiddenWorktrees: Worktree[] }>(
        `query HiddenWorktrees($appId: ID) { hiddenWorktrees(appId: $appId) { ${WORKTREE_LIST_FIELDS} } }`,
        { appId: appId ?? null },
      );
      setItems(data.hiddenWorktrees);
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  }, [appId]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [open, load]);
  const purge = async (id?: string) => {
    try {
      await controlPlaneRequest(
        id
          ? "mutation PurgeHidden($id: ID!) { purgeHiddenWorktree(id: $id) }"
          : "mutation PurgeAllHidden { purgeAllHiddenWorktrees }",
        id ? { id } : undefined,
      );
      await load();
      await onChanged();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("hiddenTitle")}</DialogTitle>
          <DialogDescription>{t("hiddenDescription")}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="max-h-96 overflow-y-auto">
          {items.length ? (
            <ItemGroup className="gap-2">
              {items.map((item) => (
                <Item key={item.id} variant="outline">
                  <ItemMedia variant="icon">
                    <GitBranch />
                  </ItemMedia>
                  <ItemContent className="min-w-0">
                    <ItemTitle className="font-mono">
                      {item.branch ?? t("detached")}
                    </ItemTitle>
                    <ItemDescription className="truncate" title={item.folder}>
                      {item.folder}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      onClick={() => void purge(item.id)}
                      size="sm"
                      variant="destructive"
                    >
                      <Trash2 /> {t("purge")}
                    </Button>
                  </ItemActions>
                </Item>
              ))}
            </ItemGroup>
          ) : (
            <Empty className="border-0 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Archive />
                </EmptyMedia>
                <EmptyTitle>{t("noHidden")}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          )}
        </div>
        <DialogFooter>
          {items.length > 0 && !appId && (
            <Button onClick={() => void purge()} variant="destructive">
              <Trash2 /> {t("purgeAll")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
