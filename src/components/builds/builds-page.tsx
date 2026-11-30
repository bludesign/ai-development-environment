"use client";

import { DeleteOlderThanSheet } from "@/components/common/delete-older-than-sheet";

import { OutOfDateBadge } from "@/components/builds/out-of-date-badge";

import { Hammer, Plus, ScrollText, Trash2, TriangleAlert } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DateTime } from "@/components/common/date-time";
import { SearchableSelect } from "@/components/common/searchable-select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Link, useRouter } from "@/i18n/navigation";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
  onControlPlaneRecovery,
} from "@/lib/control-plane-client";
import { createLiveRefresh } from "@/lib/live-refresh";
import { createRefreshCoalescer } from "@/lib/refresh-coalescer";
import { readCursorWindow } from "@/lib/read-cursor-window";
import { dayKey, formatDateValue } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import {
  worktreeHighlightAccentClasses,
  worktreeHighlightBackgroundClasses,
} from "@/lib/worktree-highlight";

import {
  buildDuration,
  buildSnapshotName,
  buildStatusVariant,
} from "./build-format";
import { BUILD_LIST_FIELDS } from "./graphql-fields";
import { BuildConfigurationLabel } from "./build-configuration-label";
import { IosInstallButton, latestInstallArtifact } from "./ios-install-button";
import { AndroidInstallButton } from "./android-install-button";
import type { PublicOrigin } from "@/lib/public-origin";
import { BuildConfigurations } from "./build-configurations";
import { BuildIconPicker } from "./build-icon-picker";
import { ConfigurationIcon } from "./configuration-icon";
import { RebuildButton } from "./rebuild-button";
import {
  isRunnableBuildArtifact,
  isInstallableApk,
  platformLabel,
  type BuildRecord,
  type BuildScript,
} from "./types";
import { RunBuildControls } from "./run-build-controls";
import { useBuildTimeTicker } from "./use-build-time-ticker";

/** The largest page the server returns. */
const HISTORY_RECONCILE_PAGE_SIZE = 200;
/** This is where people watch their own builds, so stay close to live. */
const HISTORY_EVENT_REFRESH_INTERVAL_MS = 1_000;
const SCRIPT_FIELDS = `
  id name iconKey repositories { id name } preBuildScript postBuildScript enabledByDefault timeoutSeconds failureBehavior lockScope createdAt updatedAt
`;

const PRE_BUILD_TEMPLATE = `export default async function preBuild({
  buildId, branch, destination, action, server, endpointPaths, telemetry,
}) {
  // Runs before the build from the worktree root.
  const consoleLogsUrl = new URL(endpointPaths.consoleLogs, server.selectedBaseUrl).href;
  // server includes all three base URLs and the selected URL kind.
  // telemetry contains the collection-enabled flags.
}`;

const POST_BUILD_TEMPLATE = `export default async function postBuild({
  buildId,
  branch,
  destination,
  action,
  buildFolder,
  failed,
  cancelled,
  errorCode,
  error,
  server,
  endpointPaths,
  telemetry,
  }) {
    // Runs after every build attempt from the worktree root.
    // telemetry is the same immutable URL and collection-settings snapshot.
  }`;

const STATUSES = [
  "ALL",
  "QUEUED",
  "PREPARING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
] as const;

export function BuildsPage({
  appId,
  publicOrigin = null,
  configurationId,
  initialTab = "history",
}: {
  appId?: string;
  publicOrigin?: PublicOrigin | null;
  configurationId?: string;
  initialTab?: "history" | "scripts" | "configurations";
}) {
  const t = useTranslations("builds");
  const locale = useLocale();
  const router = useRouter();
  const buildTime = useBuildTimeTicker();
  const [builds, setBuilds] = useState<BuildRecord[]>([]);
  const [scripts, setScripts] = useState<BuildScript[]>([]);
  const [status, setStatus] = useState<(typeof STATUSES)[number]>("ALL");
  const [repositoryId, setRepositoryId] = useState("");
  const [branch, setBranch] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [repositories, setRepositories] = useState<
    Array<{ id: string; name: string; displayOrigin: string }>
  >([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState(initialTab);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [editingScript, setEditingScript] = useState<BuildScript | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const loadedCount = useRef(0);
  const listedBuildIds = useRef(new Set<string>());
  const pageRequest = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const refreshing = useRef(false);
  const historyOwner = useRef<ReturnType<typeof createRefreshCoalescer> | null>(
    null,
  );
  const scriptsOwner = useRef<ReturnType<typeof createRefreshCoalescer> | null>(
    null,
  );
  const branchesOwner = useRef<ReturnType<
    typeof createRefreshCoalescer
  > | null>(null);
  const loadRepositories = useCallback(
    async (signal: AbortSignal) => {
      if (configurationId) return;
      const fields = "repositories { id name displayOrigin }";
      const data = await controlPlaneRequest<{
        codebaseOverview?: { repositories: typeof repositories };
        app?: { repositories: typeof repositories } | null;
      }>(
        appId
          ? `query BuildHistoryRepositories($id: ID!) { app(id: $id) { ${fields} } }`
          : `query BuildHistoryRepositories { codebaseOverview { ${fields} } }`,
        appId ? { id: appId } : undefined,
        { signal },
      );
      if (!signal.aborted)
        setRepositories(
          (data.app?.repositories ?? data.codebaseOverview?.repositories ?? [])
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
    },
    [appId, configurationId],
  );
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadRepositories(controller.signal).catch((value) => {
        if (!controller.signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [loadRepositories]);
  useEffect(() => {
    const owner = createRefreshCoalescer(async (signal) => {
      setLoadingBranches(true);
      try {
        const data = await controlPlaneRequest<{ buildBranches: string[] }>(
          `query BuildHistoryBranches($appId: ID, $repositoryId: ID, $configurationId: ID) {
            buildBranches(appId: $appId, repositoryId: $repositoryId, configurationId: $configurationId)
          }`,
          {
            appId: appId ?? null,
            repositoryId: repositoryId || null,
            configurationId: configurationId ?? null,
          },
          { signal },
        );
        if (!signal.aborted) setBranches(data.buildBranches);
      } catch (value) {
        if (!signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      } finally {
        if (!signal.aborted) setLoadingBranches(false);
      }
    });
    branchesOwner.current = owner;
    const timer = window.setTimeout(() => void owner.refresh(), 0);
    return () => {
      window.clearTimeout(timer);
      owner.dispose();
      if (branchesOwner.current === owner) branchesOwner.current = null;
    };
  }, [appId, configurationId, repositoryId]);
  useEffect(() => {
    loadedCount.current = builds.length;
    listedBuildIds.current = new Set(builds.map(({ id }) => id));
  }, [builds]);
  const historyFilters = useMemo(
    () => ({
      status: status === "ALL" ? null : status,
      appId: appId ?? null,
      configurationId: configurationId ?? null,
      repositoryId: repositoryId || null,
      branch: branch || null,
    }),
    [appId, status, configurationId, repositoryId, branch],
  );
  const readPage = useCallback(
    async (after: string | null, first: number, signal: AbortSignal) => {
      const data = await controlPlaneRequest<{
        builds: { items: BuildRecord[]; nextCursor: string | null };
      }>(
        `query BuildsPage($after: ID, $first: Int!, $status: BuildStatus, $appId: ID, $configurationId: ID, $repositoryId: ID, $branch: String) {
        builds(first: $first, after: $after, status: $status, appId: $appId, configurationId: $configurationId, repositoryId: $repositoryId, branch: $branch) { items { ${BUILD_LIST_FIELDS} } nextCursor }
      }`,
        {
          after,
          first,
          ...historyFilters,
        },
        { signal },
      );
      return data.builds;
    },
    [historyFilters],
  );
  const load = useCallback(
    async (after?: string | null) => {
      if (!after) {
        await historyOwner.current?.refresh();
        return;
      }
      if (pageRequest.current || refreshing.current) return;
      const controller = new AbortController();
      pageRequest.current = controller;
      const version = generation.current;
      setLoadingMore(true);
      try {
        const page = await readPage(after, 50, controller.signal);
        if (controller.signal.aborted || version !== generation.current) return;
        setBuilds((current) => {
          const known = new Set(current.map(({ id }) => id));
          return [...current, ...page.items.filter(({ id }) => !known.has(id))];
        });
        setNextCursor(page.nextCursor);
        setError(null);
      } catch (value) {
        if (!controller.signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      } finally {
        if (pageRequest.current === controller) pageRequest.current = null;
        if (!controller.signal.aborted) setLoadingMore(false);
      }
    },
    [readPage],
  );

  useEffect(() => {
    loadedCount.current = 0;
    const owner = createRefreshCoalescer(async (signal) => {
      const version = ++generation.current;
      refreshing.current = true;
      pageRequest.current?.abort();
      pageRequest.current = null;
      setLoadingMore(false);
      try {
        // Rereading a long history in the server's largest pages keeps a
        // refresh to one request for most lists.
        const page = await readCursorWindow(
          (after, first) => readPage(after, first, signal),
          Math.max(50, loadedCount.current),
          HISTORY_RECONCILE_PAGE_SIZE,
          (item: BuildRecord) => item.id,
        );
        if (signal.aborted || version !== generation.current) return;
        setBuilds(page.items);
        setNextCursor(page.nextCursor);
        setError(null);
      } catch (value) {
        if (!signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      } finally {
        if (version === generation.current) refreshing.current = false;
        if (!signal.aborted) setLoading(false);
      }
    });
    historyOwner.current = owner;
    // A running build reports every step. A burst costs one reread, and a
    // hidden tab reads nothing until it is shown again.
    const live = createLiveRefresh(() => owner.refresh(), {
      minIntervalMs: HISTORY_EVENT_REFRESH_INTERVAL_MS,
    });
    const branchesLive = createLiveRefresh(
      () => branchesOwner.current?.refresh(),
      { minIntervalMs: HISTORY_EVENT_REFRESH_INTERVAL_MS },
    );
    const timer = window.setTimeout(() => void owner.refresh(), 0);
    const dispose = controlPlaneSubscriptions().subscribe<{
      buildsChanged: { id: string } | null;
    }>(
      {
        query: `subscription BuildsChanged($appId: ID) { buildsChanged(appId: $appId) { id } }`,
        variables: { appId: appId ?? null },
      },
      {
        next: (value) => {
          live.invalidate();
          // A build keeps its branch, so only one this list has not shown
          // yet can add to the branch filter.
          const id = value.data?.buildsChanged?.id;
          if (!id || !listedBuildIds.current.has(id)) branchesLive.invalidate();
        },
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const recover = onControlPlaneRecovery(() => {
      live.invalidate();
      branchesLive.invalidate();
    });
    return () => {
      window.clearTimeout(timer);
      dispose();
      recover();
      live.dispose();
      branchesLive.dispose();
      owner.dispose();
      pageRequest.current?.abort();
      pageRequest.current = null;
      if (historyOwner.current === owner) historyOwner.current = null;
    };
  }, [appId, readPage]);

  useEffect(() => {
    if (appId || tab !== "scripts") return;
    const owner = createRefreshCoalescer(async (signal) => {
      try {
        const data = await controlPlaneRequest<{ buildScripts: BuildScript[] }>(
          `query BuildScriptCatalog { buildScripts { ${SCRIPT_FIELDS} } }`,
          undefined,
          { signal },
        );
        if (!signal.aborted) setScripts(data.buildScripts);
      } catch (value) {
        if (!signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      }
    });
    scriptsOwner.current = owner;
    void owner.refresh();
    const dispose = controlPlaneSubscriptions().subscribe(
      {
        query: "subscription BuildScriptCatalogChanged { buildScriptsChanged }",
      },
      {
        next: () => void owner.refresh(),
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const recover = onControlPlaneRecovery(() => void owner.refresh());
    return () => {
      dispose();
      recover();
      owner.dispose();
      if (scriptsOwner.current === owner) scriptsOwner.current = null;
    };
  }, [appId, tab]);

  const deleteScript = async (id: string) => {
    try {
      await controlPlaneRequest(
        `mutation DeleteBuildScript($id: ID!) { deleteBuildScript(id: $id) }`,
        { id },
      );
      await scriptsOwner.current?.refresh();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };

  const groupedBuilds = useMemo(() => {
    const groups: Array<{
      key: string;
      dateKey: string;
      label: string;
      items: BuildRecord[];
    }> = [];
    for (const build of builds) {
      const timestamp = build.startedAt ?? build.createdAt;
      const buildDate = new Date(timestamp);
      const dateKey = dayKey(buildDate) ?? timestamp;
      const group = groups.at(-1);
      if (group?.dateKey === dateKey) group.items.push(build);
      else {
        groups.push({
          key: `${dateKey}-${build.id}`,
          dateKey,
          label: formatDateValue(buildDate, "long", {
            locale,
            showTime: false,
          }),
          items: [build],
        });
      }
    }
    return groups;
  }, [builds, locale]);

  const deleteSelected = async () => {
    if (!selected.size) return;
    setDeleting(true);
    setError(null);
    try {
      await controlPlaneRequest(
        `mutation DeleteBuilds($ids: [ID!]!) { deleteBuilds(ids: $ids) }`,
        { ids: [...selected] },
      );
      setSelected(new Set());
      setDeleteOpen(false);
      await load();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setDeleting(false);
    }
  };

  const resetHistory = () => {
    generation.current++;
    pageRequest.current?.abort();
    pageRequest.current = null;
    setSelected(new Set());
    setDeleteOpen(false);
    setBuilds([]);
    setNextCursor(null);
    setLoading(true);
    setLoadingMore(false);
    loadedCount.current = 0;
  };

  const history = (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-end gap-2">
        <DeleteOlderThanSheet
          scope={{ resource: "BUILDS", builds: historyFilters }}
          filters={[
            appId,
            configurationId,
            repositories.find((item) => item.id === repositoryId)?.name ??
              repositoryId,
            branch,
            status !== "ALL" && t(`statuses.${status}`),
          ]}
          onChanged={() => {
            setSelected(new Set());
            return load();
          }}
        />
        {selected.size > 0 && (
          <Button
            disabled={deleting}
            onClick={() => setDeleteOpen(true)}
            variant="destructive"
          >
            {deleting ? <Spinner /> : <Trash2 />}
            {t("deleteSelected", { count: selected.size })}
          </Button>
        )}
        {!configurationId && (
          <SearchableSelect
            value={repositoryId}
            onValueChange={(value) => {
              if (value === repositoryId) return;
              setRepositoryId(value);
              setBranch("");
              setBranches([]);
              setLoadingBranches(true);
              resetHistory();
            }}
            options={[
              { value: "", label: t("allRepositories") },
              ...repositories.map((repository) => ({
                value: repository.id,
                label: repository.name,
                keywords: repository.displayOrigin,
              })),
            ]}
            ariaLabel={t("filterRepository")}
            placeholder={t("allRepositories")}
            searchPlaceholder={t("searchRepositories")}
            emptyMessage={t("noRepositories")}
            className="w-48"
          />
        )}
        <SearchableSelect
          value={branch}
          onValueChange={(value) => {
            if (value === branch) return;
            setBranch(value);
            resetHistory();
          }}
          options={[
            { value: "", label: t("allBranches") },
            ...branches.map((value) => ({ value, label: value })),
          ]}
          ariaLabel={t("filterBranch")}
          placeholder={t("allBranches")}
          searchPlaceholder={t("searchBranches")}
          emptyMessage={t("noBranches")}
          loading={loadingBranches}
          className="w-48"
        />
        <Select
          onValueChange={(value) => {
            if (value === status) return;
            setStatus(value as typeof status);
            resetHistory();
          }}
          value={status}
        >
          <SelectTrigger className="w-48" aria-label={t("filterStatus")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUSES.map((value) => (
              <SelectItem key={value} value={value}>
                {value === "ALL" ? t("allStatuses") : t(`statuses.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {loading && !builds.length ? (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Spinner /> {t("loading")}
        </p>
      ) : !builds.length ? (
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Hammer />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="space-y-3">
          <Card className="gap-0 py-0">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-12">
                    <span className="sr-only">{t("selectBuilds")}</span>
                  </TableHead>
                  <TableHead>{t("build")}</TableHead>
                  <TableHead>{t("status")}</TableHead>
                  <TableHead>{t("action")}</TableHead>
                  <TableHead>{t("destination")}</TableHead>
                  <TableHead>{t("startedAt")}</TableHead>
                  <TableHead className="text-right">
                    {t("actionsLabel")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {groupedBuilds.map((group) => {
                  const groupIds = group.items.map((build) => build.id);
                  const selectedCount = groupIds.filter((id) =>
                    selected.has(id),
                  ).length;
                  return (
                    <Fragment key={group.key}>
                      <TableRow className="bg-muted/20 hover:bg-muted/20">
                        <TableCell className="py-1.5">
                          <Checkbox
                            aria-label={t("selectDate", {
                              date: group.label,
                            })}
                            checked={
                              selectedCount === groupIds.length
                                ? true
                                : selectedCount > 0
                                  ? "indeterminate"
                                  : false
                            }
                            onCheckedChange={(checked) =>
                              setSelected((current) => {
                                const next = new Set(current);
                                for (const id of groupIds) {
                                  if (checked === true) next.add(id);
                                  else next.delete(id);
                                }
                                return next;
                              })
                            }
                          />
                        </TableCell>
                        <TableCell
                          className="py-1.5 text-xs font-normal text-muted-foreground"
                          colSpan={6}
                        >
                          {group.label}
                        </TableCell>
                      </TableRow>
                      {group.items.map((build) => {
                        const names = buildSnapshotName(build);
                        const installArtifact = latestInstallArtifact(
                          build.artifacts,
                        );
                        const androidInstallArtifact =
                          build.artifacts.find(isInstallableApk);
                        const startedAt = build.startedAt ?? build.createdAt;
                        const runnable =
                          build.status === "SUCCEEDED" &&
                          build.artifacts.some(isRunnableBuildArtifact);
                        const highlightColor = build.worktree?.highlightColor;
                        return (
                          <TableRow
                            aria-label={t("viewBuild")}
                            className={cn(
                              "cursor-pointer focus-visible:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                              highlightColor &&
                                worktreeHighlightBackgroundClasses[
                                  highlightColor
                                ],
                            )}
                            key={build.id}
                            onClick={() =>
                              router.push(`/dashboard/builds/${build.id}`)
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                router.push(`/dashboard/builds/${build.id}`);
                              }
                            }}
                            role="link"
                            tabIndex={0}
                          >
                            <TableCell
                              className={cn(
                                "border-l-4 pl-2",
                                highlightColor
                                  ? worktreeHighlightAccentClasses[
                                      highlightColor
                                    ]
                                  : "border-l-transparent",
                              )}
                              onClick={(event) => event.stopPropagation()}
                              onKeyDown={(event) => event.stopPropagation()}
                            >
                              <Checkbox
                                aria-label={t("selectBuild", {
                                  id: build.id,
                                })}
                                checked={selected.has(build.id)}
                                onCheckedChange={(checked) =>
                                  setSelected((current) => {
                                    const next = new Set(current);
                                    if (checked === true) next.add(build.id);
                                    else next.delete(build.id);
                                    return next;
                                  })
                                }
                              />
                            </TableCell>
                            <TableCell className="min-w-56 whitespace-normal">
                              <Link
                                className="font-medium hover:underline"
                                href={`/dashboard/builds/${build.id}`}
                                onClick={(event) => event.stopPropagation()}
                              >
                                {names.repository}
                              </Link>
                              <p className="text-sm">
                                <BuildConfigurationLabel build={build} />
                              </p>
                              <p className="font-mono text-xs text-muted-foreground">
                                {names.worktree}
                              </p>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-wrap gap-1.5">
                                <Badge
                                  variant={buildStatusVariant(build.status)}
                                >
                                  {t(`statuses.${build.status}`)}
                                </Badge>
                                {!!build.warnings?.length && (
                                  <Badge
                                    variant="outline"
                                    className="border-amber-500/40 text-amber-700 dark:text-amber-300"
                                    title={build.warnings.join("\n")}
                                  >
                                    <TriangleAlert />
                                    {t("warnings")}
                                  </Badge>
                                )}
                                {build.outOfDate && (
                                  <OutOfDateBadge
                                    buildId={build.id}
                                    onCompleted={() => load()}
                                    onError={setError}
                                  />
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              <Badge variant="outline">
                                {t(`actions.${build.action}`)}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              {build.destination.name}
                              {build.platform && build.platform !== "IOS" && (
                                <p className="text-xs text-muted-foreground">
                                  {platformLabel(build.platform)}
                                </p>
                              )}
                            </TableCell>
                            <TableCell className="text-muted-foreground">
                              <div className="flex flex-col gap-0.5">
                                <DateTime
                                  kind="time"
                                  relativeToday
                                  value={startedAt}
                                />
                                <span className="text-xs">
                                  {t("durationValue", {
                                    duration: buildDuration(build, buildTime),
                                  })}
                                </span>
                              </div>
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex items-center justify-end gap-2">
                                <RebuildButton
                                  buildId={build.id}
                                  onCompleted={() => load()}
                                  onError={setError}
                                  size="sm"
                                />
                                {runnable && (
                                  <RunBuildControls
                                    buildId={build.id}
                                    destinationType={build.destinationType}
                                    onCompleted={load}
                                    onError={setError}
                                    preferredDestination={build.destination}
                                    size="sm"
                                  />
                                )}
                                {installArtifact && (
                                  <IosInstallButton
                                    buildId={build.id}
                                    artifactId={installArtifact.id}
                                    metadata={installArtifact.metadata}
                                    publicOrigin={publicOrigin}
                                  />
                                )}
                                {androidInstallArtifact && (
                                  <span
                                    onClick={(event) => event.stopPropagation()}
                                    onKeyDown={(event) =>
                                      event.stopPropagation()
                                    }
                                  >
                                    <AndroidInstallButton
                                      artifactId={androidInstallArtifact.id}
                                      buildId={build.id}
                                    />
                                  </span>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </Card>
          {nextCursor && (
            <div className="flex justify-center">
              <Button
                disabled={loadingMore}
                onClick={() => void load(nextCursor)}
                variant="outline"
              >
                {loadingMore && <Spinner />} {t("loadMore")}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <section className="flex w-full flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t(configurationId ? "history" : "title")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("description")}
          </p>
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {appId || configurationId ? (
        history
      ) : (
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as typeof tab)}
        >
          <TabsList>
            <TabsTrigger value="history">
              <Hammer /> {t("history")}
            </TabsTrigger>
            {!appId && !configurationId && (
              <TabsTrigger value="scripts">
                <ScrollText /> {t("buildScripts")}
              </TabsTrigger>
            )}
            {!appId && !configurationId && (
              <TabsTrigger value="configurations">
                <Hammer />
                {t("configurationsTab")}
              </TabsTrigger>
            )}
          </TabsList>
          {!appId && !configurationId && (
            <TabsContent className="pt-4" value="configurations">
              <BuildConfigurations />
            </TabsContent>
          )}
          <TabsContent value="history">{history}</TabsContent>
          {!appId && (
            <TabsContent className="space-y-4" value="scripts">
              <div className="flex justify-end">
                <Button
                  onClick={() => {
                    setEditingScript(null);
                    setScriptOpen(true);
                  }}
                >
                  <Plus /> {t("newScript")}
                </Button>
              </div>
              {!scripts.length ? (
                <Empty className="border py-12">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <ScrollText />
                    </EmptyMedia>
                    <EmptyTitle>{t("noScripts")}</EmptyTitle>
                    <EmptyDescription>
                      {t("noScriptsDescription")}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="grid gap-3 lg:grid-cols-2">
                  {scripts.map((script) => (
                    <Card key={script.id}>
                      <CardHeader>
                        <CardTitle className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-2">
                            <ConfigurationIcon
                              iconKey={script.iconKey ?? null}
                            />
                            {script.name}
                          </span>
                          {script.enabledByDefault && (
                            <Badge>{t("defaultEnabled")}</Badge>
                          )}
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                          {script.preBuildScript && (
                            <Badge variant="outline">{t("preBuild")}</Badge>
                          )}
                          {script.postBuildScript && (
                            <Badge variant="outline">{t("postBuild")}</Badge>
                          )}
                          <span>
                            {t("timeoutSeconds", {
                              count: script.timeoutSeconds,
                            })}
                          </span>
                          <span>
                            {t(`failureBehaviors.${script.failureBehavior}`)}
                          </span>
                        </div>
                        <div className="flex justify-end gap-2">
                          <Button
                            onClick={() => {
                              setEditingScript(script);
                              setScriptOpen(true);
                            }}
                            size="sm"
                            variant="outline"
                          >
                            {t("edit")}
                          </Button>
                          <Button
                            aria-label={t("deleteScript")}
                            onClick={() => void deleteScript(script.id)}
                            size="icon-sm"
                            variant="destructive"
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              )}
            </TabsContent>
          )}
        </Tabs>
      )}
      {scriptOpen && (
        <BuildScriptDialog
          onOpenChange={setScriptOpen}
          onSaved={async () => {
            await scriptsOwner.current?.refresh();
          }}
          open={scriptOpen}
          script={editingScript}
        />
      )}
      <ConfirmationDialog
        actionLabel={t("deleteBuilds")}
        cancelLabel={t("cancel")}
        description={t("deleteBuildsDescription", { count: selected.size })}
        onConfirm={deleteSelected}
        onOpenChange={setDeleteOpen}
        open={deleteOpen}
        title={t("deleteBuildsTitle", { count: selected.size })}
      />
    </section>
  );
}

function BuildScriptDialog({
  open,
  script,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  script: BuildScript | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const t = useTranslations("builds");
  const [iconKey, setIconKey] = useState(script?.iconKey ?? null);
  const [repositories, setRepositories] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [repositoryIds, setRepositoryIds] = useState(
    new Set(script?.repositories?.map((repository) => repository.id) ?? []),
  );
  const [repositorySearch, setRepositorySearch] = useState("");
  const [repositoriesLoaded, setRepositoriesLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    void controlPlaneRequest<{
      codebaseOverview: { repositories: Array<{ id: string; name: string }> };
    }>(
      `query BuildScriptRepositories { codebaseOverview { repositories { id name } } }`,
    )
      .then((data) => {
        if (!disposed) {
          setRepositories(data.codebaseOverview.repositories);
          setRepositoriesLoaded(true);
        }
      })
      .catch((error) => {
        if (!disposed) setError(String(error));
      });
    return () => {
      disposed = true;
    };
  }, []);
  const [name, setName] = useState(script?.name ?? "");
  const [pre, setPre] = useState(
    script ? (script.preBuildScript ?? "") : PRE_BUILD_TEMPLATE,
  );
  const [post, setPost] = useState(
    script ? (script.postBuildScript ?? "") : POST_BUILD_TEMPLATE,
  );
  const [enabled, setEnabled] = useState(script?.enabledByDefault ?? false);
  const [timeout, setTimeoutValue] = useState(script?.timeoutSeconds ?? 300);
  const [failure, setFailure] = useState<"FAIL_BUILD" | "CONTINUE">(
    script?.failureBehavior ?? "FAIL_BUILD",
  );
  const [lockScope, setLockScope] = useState<"WORKTREE" | "CODEBASE" | "AGENT">(
    script?.lockScope ?? "WORKTREE",
  );
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await controlPlaneRequest(
        `mutation SaveBuildScript($input: SaveBuildScriptInput!) {
          saveBuildScript(input: $input) { id }
        }`,
        {
          input: {
            id: script?.id ?? null,
            name,
            iconKey,
            ...(repositoriesLoaded
              ? { repositoryIds: [...repositoryIds] }
              : {}),
            preBuildScript: pre || null,
            postBuildScript: post || null,
            enabledByDefault: enabled,
            timeoutSeconds: timeout,
            failureBehavior: failure,
            lockScope,
          },
        },
      );
      await onSaved();
      onOpenChange(false);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{script ? t("editScript") : t("newScript")}</DialogTitle>
          <DialogDescription>{t("scriptDescription")}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="build-script-name">{t("name")}</Label>
            <Input
              id="build-script-name"
              onChange={(event) => setName(event.target.value)}
              value={name}
            />
          </div>
          <div className="space-y-2">
            <Label>{t("icon")}</Label>
            <BuildIconPicker value={iconKey} onChange={setIconKey} />
          </div>
          <div className="space-y-2">
            <Label>{t("repositories")}</Label>
            <Input
              aria-label={t("searchRepositories")}
              placeholder={t("searchRepositories")}
              value={repositorySearch}
              onChange={(event) => setRepositorySearch(event.target.value)}
            />
            <div className="max-h-40 space-y-2 overflow-y-auto rounded-lg border p-3">
              {repositories
                .filter((repository) =>
                  repository.name
                    .toLowerCase()
                    .includes(repositorySearch.toLowerCase()),
                )
                .map((repository) => (
                  <label
                    key={repository.id}
                    className="flex items-center gap-2 text-sm"
                  >
                    <Checkbox
                      checked={repositoryIds.has(repository.id)}
                      onCheckedChange={(checked) =>
                        setRepositoryIds((current) => {
                          const next = new Set(current);
                          if (checked) next.add(repository.id);
                          else next.delete(repository.id);
                          return next;
                        })
                      }
                    />
                    {repository.name}
                  </label>
                ))}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="pre-build-script">{t("preBuildScript")}</Label>
            <p className="text-xs text-muted-foreground">
              {t("preBuildScriptHelp")}
            </p>
            <Textarea
              className="font-mono text-xs"
              id="pre-build-script"
              onChange={(event) => setPre(event.target.value)}
              rows={8}
              value={pre}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="post-build-script">{t("postBuildScript")}</Label>
            <p className="text-xs text-muted-foreground">
              {t("postBuildScriptHelp")}
            </p>
            <Textarea
              className="font-mono text-xs"
              id="post-build-script"
              onChange={(event) => setPost(event.target.value)}
              rows={8}
              value={post}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="script-timeout">{t("timeout")}</Label>
              <Input
                id="script-timeout"
                min={1}
                max={3600}
                onChange={(event) =>
                  setTimeoutValue(Number(event.target.value))
                }
                type="number"
                value={timeout}
              />
            </div>
            <div className="space-y-2">
              <Label>{t("failureBehavior")}</Label>
              <Select
                onValueChange={(value) => setFailure(value as typeof failure)}
                value={failure}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="FAIL_BUILD">
                    {t("failureBehaviors.FAIL_BUILD")}
                  </SelectItem>
                  <SelectItem value="CONTINUE">
                    {t("failureBehaviors.CONTINUE")}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-2">
            <Label>{t("scriptLockScope")}</Label>
            <p className="text-xs text-muted-foreground">
              {t("scriptLockScopeHelp")}
            </p>
            <Select
              value={lockScope}
              onValueChange={(value) => setLockScope(value as typeof lockScope)}
            >
              <SelectTrigger aria-label={t("scriptLockScope")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="WORKTREE">
                  {t("scriptLockScopes.WORKTREE")}
                </SelectItem>
                <SelectItem value="CODEBASE">
                  {t("scriptLockScopes.CODEBASE")}
                </SelectItem>
                <SelectItem value="AGENT">
                  {t("scriptLockScopes.AGENT")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <label className="flex items-center gap-2">
            <Checkbox
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(Boolean(checked))}
            />
            {t("enabledByDefault")}
          </label>
        </div>
        <DialogFooter>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="outline"
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={busy || !name.trim() || (!pre.trim() && !post.trim())}
            onClick={() => void save()}
            type="button"
          >
            {busy && <Spinner />} {t("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
