"use client";

import { MergeOperationWarnings } from "@/components/github/merge-operation-warnings";
import {
  GITHUB_CONFIGURATION_QUERY,
  readIntegrationConfiguration,
  subscribeIntegrationConfiguration,
} from "@/lib/integration-configuration";

import {
  ExternalLink,
  FileText,
  GitMerge,
  GitPullRequest,
  LockKeyhole,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Trash2,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useSearchParams } from "next/navigation";
import {
  Fragment,
  FormEvent,
  MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { SourceControlRequestBadgeLabel } from "@/components/common/source-control-request-badge-label";
import { MergeOperationLabel } from "@/components/github/post-merge-switch-client";
import { MergePullRequestButton } from "@/components/github/merge-pull-request-button";
import {
  githubMergeOperationKey,
  useMergeOperation,
} from "@/components/github/merge-operation-state";
import { PipelineMenu } from "@/components/github/pipeline-menu";
import {
  pullRequestCommentsHref,
  pullRequestDetailHref,
} from "@/components/github/pull-request-links";
import { JiraTicketDrawer } from "@/components/jira/ticket-drawer";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card } from "@/components/ui/card";
import { DateTime } from "@/components/common/date-time";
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
  DropdownMenuContent,
  DropdownMenuItem,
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
import { Item } from "@/components/ui/item";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import {
  SearchableSelect,
  type SearchableSelectOption,
} from "@/components/common/searchable-select";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Link, useRouter } from "@/i18n/navigation";
import { controlPlaneRequest } from "@/lib/control-plane-client";
import { dayKey, formatDateValue } from "@/lib/date-format";
import { isRowActivation } from "@/lib/row-activation";
import { cn } from "@/lib/utils";
import {
  worktreeHighlightBackgroundClasses,
  worktreeHighlightInsetAccentClasses,
} from "@/lib/worktree-highlight";
import type {
  GitHubMergeMethod,
  GitHubPullRequestPage,
  GitHubPullRequestScope,
  GitHubPullRequestStateFilter,
  GitHubPullRequestView,
  GitHubRepositoryCandidate,
  GitHubRepositoryCandidatePage,
  GitHubRepositoryView,
  GitHubReviewDecision,
  GitHubSettingsView,
} from "@/services/github/types";

const REPOSITORY_FIELDS =
  "id githubId owner name nameWithOwner url jiraKeyRegex";
const PULL_REQUEST_FIELDS =
  "id number title url otherAuthorUsername repositoryGithubId repositoryNameWithOwner repositoryUrl labels jiraKey pipelineStatus pipelineRevision pipelines { id name status url checkSuiteId canRetry retryUnavailableReason } reviewDecision unresolvedReviewThreadCount state headRefOid headRefName worktreeId worktreeHighlightColor createdAt";

type TabKey = "mine" | "review" | "repositories";

function pullRequestPageKey(
  tab: TabKey,
  repositoryId: string,
  state: GitHubPullRequestStateFilter,
) {
  return tab === "repositories"
    ? `${state}:repository:${repositoryId}`
    : `${state}:${tab}:${repositoryId}`;
}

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

function reviewClass(decision: GitHubReviewDecision) {
  if (decision === "APPROVED")
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  if (decision === "CHANGES_REQUESTED")
    return "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300";
  if (decision === "REVIEW_REQUIRED")
    return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  return "border-slate-500/30 bg-slate-500/10 text-slate-700 dark:text-slate-300";
}

export function PullRequestsPage() {
  const t = useTranslations("pullRequests");
  const searchParams = useSearchParams();
  const locale = useLocale();
  const issueKey = searchParams.get("issue");
  const [settings, setSettings] = useState<GitHubSettingsView | null>(null);
  const [repositories, setRepositories] = useState<GitHubRepositoryView[]>([]);
  const [activeTab, setActiveTab] = useState<TabKey>("mine");
  const [pullRequestState, setPullRequestState] =
    useState<GitHubPullRequestStateFilter>("OPEN");
  const [selectedRepositoryId, setSelectedRepositoryId] = useState("");
  const [repositoryFilterId, setRepositoryFilterId] = useState("");
  const filteredRepositoryId =
    activeTab === "repositories" ? selectedRepositoryId : repositoryFilterId;
  const [pages, setPages] = useState<Record<string, GitHubPullRequestPage>>({});
  const [loadingTabs, setLoadingTabs] = useState<Record<string, boolean>>({});
  const [loadingMoreTabs, setLoadingMoreTabs] = useState<
    Record<string, boolean>
  >({});
  const [paginationErrors, setPaginationErrors] = useState<
    Record<string, string | null>
  >({});
  const [configurationLoading, setConfigurationLoading] = useState(true);
  const [configurationError, setConfigurationError] = useState<string | null>(
    null,
  );
  const [pageErrors, setPageErrors] = useState<Record<string, string | null>>(
    {},
  );
  const [managerOpen, setManagerOpen] = useState(false);
  const loadMoreTriggerRef = useRef<HTMLDivElement>(null);
  const requestGenerationsRef = useRef<Record<string, number>>({});
  const appendInFlightGenerationsRef = useRef<Record<string, number>>({});

  const configurationController = useRef<AbortController | null>(null);
  const loadConfiguration = useCallback(async () => {
    configurationController.current?.abort();
    const controller = new AbortController();
    configurationController.current = controller;
    try {
      const [settingsData, repositoryData] = await Promise.all([
        readIntegrationConfiguration<{ githubSettings: GitHubSettingsView }>(
          "github",
          GITHUB_CONFIGURATION_QUERY,
          { signal: controller.signal },
        ),
        readIntegrationConfiguration<{
          githubRepositories: GitHubRepositoryView[];
        }>(
          "github",
          `query GitHubPageRepositories { githubRepositories { ${REPOSITORY_FIELDS} } }`,
          { signal: controller.signal },
        ),
      ]);
      if (controller.signal.aborted) return;
      const data = { ...settingsData, ...repositoryData };
      setSettings(data.githubSettings);
      setRepositories(data.githubRepositories);
      setRepositoryFilterId((current) =>
        data.githubRepositories.some((repository) => repository.id === current)
          ? current
          : "",
      );
      setSelectedRepositoryId((current) =>
        data.githubRepositories.some((repository) => repository.id === current)
          ? current
          : (data.githubRepositories[0]?.id ?? ""),
      );
      setConfigurationError(null);
    } catch (value) {
      if (controller.signal.aborted) return;
      setConfigurationError(
        value instanceof Error ? value.message : String(value),
      );
    } finally {
      if (!controller.signal.aborted) setConfigurationLoading(false);
    }
  }, []);

  useEffect(() => {
    const timeout = window.setTimeout(() => void loadConfiguration(), 0);
    const dispose = subscribeIntegrationConfiguration(
      "github",
      () => void loadConfiguration(),
    );
    return () => {
      window.clearTimeout(timeout);
      dispose();
      configurationController.current?.abort();
    };
  }, [loadConfiguration]);

  const loadTab = useCallback(
    async (
      tab: TabKey,
      repositoryId: string,
      state: GitHubPullRequestStateFilter,
      options: { append: boolean; cursor?: string | null } = {
        append: false,
      },
    ) => {
      const pageKey = pullRequestPageKey(tab, repositoryId, state);
      if (tab === "repositories" && !repositoryId) return;
      const currentGeneration = requestGenerationsRef.current[pageKey] ?? 0;
      const generation = options.append
        ? currentGeneration
        : currentGeneration + 1;
      if (options.append) {
        if (
          !options.cursor ||
          appendInFlightGenerationsRef.current[pageKey] === generation
        ) {
          return;
        }
        appendInFlightGenerationsRef.current[pageKey] = generation;
        setLoadingMoreTabs((current) => ({
          ...current,
          [pageKey]: true,
        }));
      } else {
        requestGenerationsRef.current[pageKey] = generation;
        delete appendInFlightGenerationsRef.current[pageKey];
        setLoadingTabs((current) => ({ ...current, [pageKey]: true }));
        setLoadingMoreTabs((current) => ({
          ...current,
          [pageKey]: false,
        }));
      }
      setPaginationErrors((current) => ({
        ...current,
        [pageKey]: null,
      }));
      if (!options.append) {
        setPageErrors((current) => ({
          ...current,
          [pageKey]: null,
        }));
      }
      try {
        const scopedRepositoryId = repositoryId || null;
        const scope: GitHubPullRequestScope =
          tab === "repositories"
            ? "REPOSITORY"
            : tab === "review"
              ? "REVIEW_REQUESTED"
              : "MINE";
        const data = await controlPlaneRequest<{
          githubPullRequests: GitHubPullRequestPage;
        }>(
          `query GitHubPullRequests(
            $scope: GitHubPullRequestScope!
            $repositoryId: ID
            $state: GitHubPullRequestStateFilter!
            $first: Int!
            $after: String
          ) {
            githubPullRequests(
              source: PULL_REQUESTS_PAGE
              scope: $scope
              repositoryId: $repositoryId
              state: $state
              first: $first
              after: $after
            ) {
              items { ${PULL_REQUEST_FIELDS} }
              truncated
              hasNextPage
              endCursor
            }
          }`,
          {
            scope,
            repositoryId: scopedRepositoryId,
            state,
            first: 25,
            after: options.cursor ?? null,
          },
        );
        if (requestGenerationsRef.current[pageKey] !== generation) return;
        setPages((current) => ({
          ...current,
          [pageKey]:
            options.append && current[pageKey]
              ? {
                  ...data.githubPullRequests,
                  items: [
                    ...current[pageKey].items,
                    ...data.githubPullRequests.items.filter(
                      (item) =>
                        !current[pageKey].items.some(
                          (existing) => existing.id === item.id,
                        ),
                    ),
                  ],
                }
              : data.githubPullRequests,
        }));
        setPageErrors((current) => ({
          ...current,
          [pageKey]: null,
        }));
      } catch (value) {
        if (requestGenerationsRef.current[pageKey] !== generation) return;
        const message = value instanceof Error ? value.message : String(value);
        if (options.append) {
          setPaginationErrors((current) => ({
            ...current,
            [pageKey]: message,
          }));
        } else {
          setPageErrors((current) => ({
            ...current,
            [pageKey]: message,
          }));
        }
      } finally {
        if (options.append) {
          if (appendInFlightGenerationsRef.current[pageKey] === generation) {
            delete appendInFlightGenerationsRef.current[pageKey];
            setLoadingMoreTabs((current) => ({
              ...current,
              [pageKey]: false,
            }));
          }
        } else if (requestGenerationsRef.current[pageKey] === generation) {
          setLoadingTabs((current) => ({ ...current, [pageKey]: false }));
        }
      }
    },
    [],
  );

  const pageKey = pullRequestPageKey(
    activeTab,
    filteredRepositoryId,
    pullRequestState,
  );

  useEffect(() => {
    if (
      settings?.tokenConfigured &&
      (activeTab !== "repositories" || filteredRepositoryId) &&
      !pages[pageKey] &&
      !loadingTabs[pageKey] &&
      !pageErrors[pageKey]
    ) {
      const timeout = window.setTimeout(
        () => void loadTab(activeTab, filteredRepositoryId, pullRequestState),
        0,
      );
      return () => window.clearTimeout(timeout);
    }
  }, [
    activeTab,
    loadTab,
    loadingTabs,
    pageKey,
    pageErrors,
    pages,
    pullRequestState,
    filteredRepositoryId,
    settings?.tokenConfigured,
  ]);

  useEffect(() => {
    if (
      !repositories.some((repository) => repository.id === selectedRepositoryId)
    ) {
      const timeout = window.setTimeout(
        () => setSelectedRepositoryId(repositories[0]?.id ?? ""),
        0,
      );
      return () => window.clearTimeout(timeout);
    }
  }, [repositories, selectedRepositoryId]);

  const page = pages[pageKey];
  const loading = Boolean(loadingTabs[pageKey]);
  const loadingMore = Boolean(loadingMoreTabs[pageKey]);
  const paginationError = paginationErrors[pageKey] ?? null;
  const error = configurationError ?? pageErrors[pageKey] ?? null;

  useEffect(() => {
    if (
      !settings?.tokenConfigured ||
      !page?.hasNextPage ||
      !page.endCursor ||
      loading ||
      loadingMore ||
      paginationError
    ) {
      return;
    }
    const trigger = loadMoreTriggerRef.current;
    if (!trigger) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        void loadTab(activeTab, filteredRepositoryId, pullRequestState, {
          append: true,
          cursor: page.endCursor,
        });
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [
    activeTab,
    loadTab,
    loading,
    loadingMore,
    page?.endCursor,
    page?.hasNextPage,
    paginationError,
    pullRequestState,
    filteredRepositoryId,
    settings?.tokenConfigured,
  ]);

  const repositoriesChanged = (next: GitHubRepositoryView[]) => {
    setRepositories(next);
    setRepositoryFilterId((current) =>
      next.some((repository) => repository.id === current) ? current : "",
    );
    setPages({});
    setPageErrors({});
    setSelectedRepositoryId((current) =>
      next.some((repository) => repository.id === current)
        ? current
        : (next[0]?.id ?? ""),
    );
  };

  const settingsChanged = (next: GitHubSettingsView) => {
    setSettings(next);
    setPages({});
    setPageErrors({});
  };

  return (
    <section className="mx-auto flex w-full max-w-[1800px] flex-col gap-5">
      <MergeOperationWarnings provider="github" />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t("title")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("description")}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            disabled={!settings?.tokenConfigured || loading}
            onClick={() =>
              void loadTab(activeTab, filteredRepositoryId, pullRequestState)
            }
            variant="outline"
          >
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            {t("refresh")}
          </Button>
          <Button onClick={() => setManagerOpen(true)}>
            <Settings2 />
            {t("manage")}
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {configurationLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          {t("loading")}
        </div>
      ) : !settings?.tokenConfigured ? (
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <GitPullRequest />
            </EmptyMedia>
            <EmptyTitle>{t("credentialsRequired")}</EmptyTitle>
            <EmptyDescription>
              {t("credentialsRequiredDescription")}
            </EmptyDescription>
          </EmptyHeader>
          <Button asChild className="mt-4">
            <Link href="/system/settings">{t("openSettings")}</Link>
          </Button>
        </Empty>
      ) : (
        <>
          <div className="overflow-x-auto pb-1">
            <Tabs
              onValueChange={(value) => setActiveTab(value as TabKey)}
              value={activeTab}
            >
              <TabsList aria-label={t("tabsLabel")}>
                <TabsTrigger value="mine">{t("mine")}</TabsTrigger>
                <TabsTrigger value="review">{t("reviewRequests")}</TabsTrigger>
                <TabsTrigger value="repositories">
                  {t("repositories")}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Select
              onValueChange={(value) =>
                setPullRequestState(value as GitHubPullRequestStateFilter)
              }
              value={pullRequestState}
            >
              <SelectTrigger aria-label={t("stateFilter")} className="min-w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {(["ALL", "OPEN", "CLOSED", "MERGED"] as const).map((state) => (
                  <SelectItem key={state} value={state}>
                    {t(`pullRequestStates.${state}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {(activeTab !== "repositories" || repositories.length > 0) && (
              <div className="w-full min-w-0 sm:w-96">
                <SearchableSelect
                  ariaLabel={t("repositoryFilter")}
                  emptyMessage={t("noRepositoryMatches")}
                  onValueChange={
                    activeTab === "repositories"
                      ? setSelectedRepositoryId
                      : setRepositoryFilterId
                  }
                  options={[
                    ...(activeTab === "repositories"
                      ? []
                      : [{ value: "", label: t("allRepositories") }]),
                    ...repositories.map<SearchableSelectOption>(
                      (repository) => ({
                        value: repository.id,
                        label: repository.nameWithOwner,
                        keywords: `${repository.owner} ${repository.name}`,
                      }),
                    ),
                  ]}
                  placeholder={
                    activeTab === "repositories"
                      ? t("selectRepository")
                      : t("allRepositories")
                  }
                  searchPlaceholder={t("searchRepositories")}
                  value={filteredRepositoryId}
                />
              </div>
            )}
          </div>

          {page?.truncated && (
            <Alert className="border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300">
              <AlertDescription className="text-current">
                {t("truncated")}
              </AlertDescription>
            </Alert>
          )}

          {activeTab === "repositories" && repositories.length === 0 ? (
            <Empty className="border py-12">
              <EmptyHeader>
                <EmptyTitle>{t("noManagedRepositories")}</EmptyTitle>
                <EmptyDescription>{t("manageDescription")}</EmptyDescription>
              </EmptyHeader>
              <Button className="mt-4" onClick={() => setManagerOpen(true)}>
                <Plus /> {t("addRepository")}
              </Button>
            </Empty>
          ) : loading && !page ? (
            <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
              <Spinner />
              {t("loadingPullRequests")}
            </div>
          ) : page?.items.length === 0 ? (
            <Empty className="border py-12">
              <EmptyHeader>
                <EmptyTitle>{t("empty")}</EmptyTitle>
                <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : page ? (
            <PullRequestTable
              items={page.items}
              locale={locale}
              onMerged={() =>
                loadTab(activeTab, filteredRepositoryId, pullRequestState)
              }
            />
          ) : null}

          {page && page.items.length > 0 && paginationError ? (
            <Alert variant="destructive">
              <AlertDescription className="flex items-center justify-between gap-3">
                <span>{paginationError}</span>
                <Button
                  disabled={loadingMore || !page.endCursor}
                  onClick={() =>
                    void loadTab(
                      activeTab,
                      filteredRepositoryId,
                      pullRequestState,
                      { append: true, cursor: page.endCursor },
                    )
                  }
                  size="sm"
                  variant="outline"
                >
                  <RefreshCw /> {t("retryLoad")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : page?.hasNextPage && page.items.length > 0 ? (
            <div
              className="flex min-h-10 items-center justify-center gap-2 text-sm text-muted-foreground"
              ref={loadMoreTriggerRef}
              role="status"
            >
              {loadingMore && (
                <>
                  <Spinner /> {t("loadingMore")}
                </>
              )}
            </div>
          ) : null}
        </>
      )}

      <GitHubRepositoryManager
        key={settings?.updatedAt ?? "loading"}
        onRepositoriesChanged={repositoriesChanged}
        onSettingsChanged={settingsChanged}
        open={managerOpen}
        repositories={repositories}
        settings={settings}
        setOpen={setManagerOpen}
        tokenConfigured={Boolean(settings?.tokenConfigured)}
      />
      <JiraTicketDrawer
        issueKey={issueKey}
        onClose={() => replaceIssueParam(null)}
      />
    </section>
  );
}

function PullRequestTable({
  items,
  locale,
  onMerged,
}: {
  items: GitHubPullRequestView[];
  locale: string;
  onMerged: () => void | Promise<void>;
}) {
  const t = useTranslations("pullRequests");
  const router = useRouter();
  const stopRowClick = (event: MouseEvent) => event.stopPropagation();
  const groupedPullRequests = useMemo(() => {
    const groups: Array<{
      key: string;
      dateKey: string;
      label: string;
      items: GitHubPullRequestView[];
    }> = [];
    for (const pullRequest of items) {
      const date = new Date(pullRequest.createdAt);
      const dateKey = dayKey(date) ?? pullRequest.createdAt;
      const group = groups.at(-1);
      if (group?.dateKey === dateKey) {
        group.items.push(pullRequest);
      } else {
        groups.push({
          key: `${dateKey}-${pullRequest.id}`,
          dateKey,
          label: formatDateValue(date, "long", { locale, showTime: false }),
          items: [pullRequest],
        });
      }
    }
    return groups;
  }, [items, locale]);

  return (
    <Card className="gap-0 py-0">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>{t("number")}</TableHead>
            <TableHead>{t("pullRequestAndRepository")}</TableHead>
            <TableHead>{t("labels")}</TableHead>
            <TableHead>{t("ticket")}</TableHead>
            <TableHead>{t("pipeline")}</TableHead>
            <TableHead>{t("approval")}</TableHead>
            <TableHead>{t("openComments")}</TableHead>
            <TableHead>{t("age")}</TableHead>
            <TableHead className="text-right">{t("actions")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {groupedPullRequests.map((group) => (
            <Fragment key={group.key}>
              <TableRow className="bg-muted/20 hover:bg-muted/20">
                <TableCell
                  className="py-1.5 text-xs font-normal text-muted-foreground"
                  colSpan={9}
                >
                  {group.label}
                </TableCell>
              </TableRow>
              {group.items.map((pullRequest) => {
                const highlight = pullRequest.worktreeHighlightColor;
                return (
                  <TableRow
                    key={pullRequest.id}
                    className={cn(
                      "cursor-pointer",
                      highlight &&
                        worktreeHighlightBackgroundClasses[highlight],
                    )}
                    onClick={(event) => {
                      if (isRowActivation(event))
                        router.push(pullRequestDetailHref(pullRequest));
                    }}
                  >
                    <TableCell
                      className={cn(
                        highlight &&
                          worktreeHighlightInsetAccentClasses[highlight],
                      )}
                    >
                      <Badge
                        asChild
                        className="max-w-full cursor-pointer hover:bg-muted/80"
                        variant="outline"
                      >
                        <Link
                          href={pullRequestDetailHref(pullRequest)}
                          onClick={stopRowClick}
                        >
                          <SourceControlRequestBadgeLabel
                            label={`#${pullRequest.number}`}
                            otherAuthorUsername={
                              pullRequest.otherAuthorUsername
                            }
                          />
                        </Link>
                      </Badge>
                    </TableCell>
                    <TableCell className="min-w-72 whitespace-normal">
                      <div className="space-y-1">
                        <Link
                          className="font-medium hover:underline"
                          href={pullRequestDetailHref(pullRequest)}
                          onClick={stopRowClick}
                        >
                          {pullRequest.title}
                        </Link>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <a
                            className="text-muted-foreground hover:text-foreground"
                            href={pullRequest.repositoryUrl}
                            onClick={stopRowClick}
                            rel="noreferrer"
                            target="_blank"
                          >
                            {pullRequest.repositoryNameWithOwner}
                          </a>
                        </div>
                        <p className="font-mono text-xs break-all text-muted-foreground">
                          {pullRequest.headRefName}
                        </p>
                      </div>
                    </TableCell>
                    <TableCell className="min-w-40 whitespace-normal">
                      <div className="flex flex-wrap gap-1">
                        {pullRequest.labels.length > 0
                          ? pullRequest.labels.map((label) => (
                              <Badge key={label}>{label}</Badge>
                            ))
                          : "—"}
                      </div>
                    </TableCell>
                    <TableCell>
                      {pullRequest.jiraKey ? (
                        <Badge
                          asChild
                          className="cursor-pointer hover:bg-primary/80"
                        >
                          <button
                            onClick={(event) => {
                              event.stopPropagation();
                              replaceIssueParam(pullRequest.jiraKey);
                            }}
                            type="button"
                          >
                            {pullRequest.jiraKey}
                          </button>
                        </Badge>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell>
                      <PipelineMenu
                        pipelineStatus={pullRequest.pipelineStatus}
                        pipelines={pullRequest.pipelines}
                        pipelineRevision={pullRequest.pipelineRevision}
                        headSha={pullRequest.headRefOid}
                        repositoryId={pullRequest.repositoryGithubId}
                        repositoryNameWithOwner={
                          pullRequest.repositoryNameWithOwner
                        }
                        repositoryUrl={pullRequest.repositoryUrl}
                        requestSource="PULL_REQUESTS_PAGE"
                      />
                    </TableCell>
                    <TableCell>
                      <Badge
                        className={reviewClass(pullRequest.reviewDecision)}
                      >
                        {t(`reviewStates.${pullRequest.reviewDecision}`)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Badge
                        asChild
                        className={
                          pullRequest.unresolvedReviewThreadCount === 0
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        }
                      >
                        <Link
                          aria-label={t("viewOpenComments", {
                            count: pullRequest.unresolvedReviewThreadCount,
                          })}
                          href={pullRequestCommentsHref(pullRequest)}
                          onClick={stopRowClick}
                        >
                          {pullRequest.unresolvedReviewThreadCount}
                        </Link>
                      </Badge>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">
                      <div className="flex flex-col items-start gap-1.5">
                        <Badge variant="outline">
                          {t(`pullRequestStates.${pullRequest.state}`)}
                        </Badge>
                        <DateTime
                          kind="relative"
                          value={pullRequest.createdAt}
                        />
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <PullRequestActionsMenu
                        onMerged={onMerged}
                        pullRequest={pullRequest}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </Fragment>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function PullRequestActionsMenu({
  pullRequest,
  onMerged,
}: {
  pullRequest: GitHubPullRequestView;
  onMerged: () => void | Promise<void>;
}) {
  const t = useTranslations("pullRequests");
  const [mergeOpen, setMergeOpen] = useState(false);
  const { pending: merging, postMergeSwitch } = useMergeOperation(
    githubMergeOperationKey(pullRequest),
  );

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={`${t("actions")}: #${pullRequest.number}`}
            aria-busy={merging}
            onClick={(event) => event.stopPropagation()}
            size="icon-sm"
            variant="outline"
          >
            {merging ? <Spinner aria-hidden="true" /> : <MoreHorizontal />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem asChild>
            <Link href={pullRequestDetailHref(pullRequest)}>
              <FileText />
              {t("details")}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a href={pullRequest.url} rel="noreferrer" target="_blank">
              <ExternalLink />
              {t("openInGitHub")}
            </a>
          </DropdownMenuItem>
          {(pullRequest.state === "OPEN" || postMergeSwitch) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                aria-busy={merging}
                onSelect={() => setMergeOpen(true)}
              >
                {merging ? <Spinner aria-hidden="true" /> : <GitMerge />}
                <MergeOperationLabel
                  operationKey={githubMergeOperationKey(pullRequest)}
                  idleLabel={t("merge")}
                  pendingLabel={t("merging")}
                />
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <MergePullRequestButton
        onMerged={onMerged}
        onOpenChange={setMergeOpen}
        open={mergeOpen}
        pullRequest={pullRequest}
        requestSource="PULL_REQUESTS_PAGE"
        showTrigger={false}
      />
    </>
  );
}

function GitHubRepositoryManager({
  open,
  setOpen,
  repositories,
  settings,
  onRepositoriesChanged,
  onSettingsChanged,
  tokenConfigured,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  repositories: GitHubRepositoryView[];
  settings: GitHubSettingsView | null;
  onRepositoriesChanged: (repositories: GitHubRepositoryView[]) => void;
  onSettingsChanged: (settings: GitHubSettingsView) => void;
  tokenConfigured: boolean;
}) {
  const t = useTranslations("pullRequests");
  const [available, setAvailable] = useState<GitHubRepositoryCandidate[]>([]);
  const [endCursor, setEndCursor] = useState<string | null>(null);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [repositorySearch, setRepositorySearch] = useState("");
  const [nameWithOwner, setNameWithOwner] = useState("");
  const [jiraKeyRegex, setJiraKeyRegex] = useState("");
  const [defaultJiraKeyRegex, setDefaultJiraKeyRegex] = useState(
    settings?.defaultJiraKeyRegex ?? "",
  );
  const [defaultMergeMethod, setDefaultMergeMethod] =
    useState<GitHubMergeMethod>(settings?.defaultMergeMethod ?? "SQUASH");
  const [emptyMergeCommitDescription, setEmptyMergeCommitDescription] =
    useState(settings?.emptyMergeCommitDescription ?? false);
  const [defaultMoveTicketToDone, setDefaultMoveTicketToDone] = useState(
    settings?.defaultMoveTicketToDone ?? false,
  );
  const [defaultDeleteWorktree, setDefaultDeleteWorktree] = useState(
    settings?.defaultDeleteWorktree ?? false,
  );

  const [busy, setBusy] = useState(false);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAvailable = useCallback(async (after: string | null) => {
    setBrowseLoading(true);
    try {
      const data = await controlPlaneRequest<{
        githubAvailableRepositories: GitHubRepositoryCandidatePage;
      }>(
        `query GitHubAvailableRepositories($after: String) {
          githubAvailableRepositories(after: $after) {
            items { githubId nameWithOwner url isPrivate managed }
            hasNextPage
            endCursor
          }
        }`,
        { after },
      );
      setAvailable((current) =>
        after
          ? [...current, ...data.githubAvailableRepositories.items]
          : data.githubAvailableRepositories.items,
      );
      setHasNextPage(data.githubAvailableRepositories.hasNextPage);
      setEndCursor(data.githubAvailableRepositories.endCursor);
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBrowseLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !tokenConfigured || available.length > 0) return;
    const timeout = window.setTimeout(() => void loadAvailable(null), 0);
    return () => window.clearTimeout(timeout);
  }, [available.length, loadAvailable, open, tokenConfigured]);

  const addRepository = async (repositoryName: string, pattern: string) => {
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        addGitHubRepository: GitHubRepositoryView[];
      }>(
        `mutation AddGitHubRepository($input: AddGitHubRepositoryInput!) {
          addGitHubRepository(input: $input) { ${REPOSITORY_FIELDS} }
        }`,
        {
          input: {
            nameWithOwner: repositoryName,
            jiraKeyRegex: pattern || null,
          },
        },
      );
      onRepositoriesChanged(data.addGitHubRepository);
      setNameWithOwner("");
      setJiraKeyRegex("");
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  const submitManual = (event: FormEvent) => {
    event.preventDefault();
    void addRepository(nameWithOwner, jiraKeyRegex);
  };

  const saveDefaultRegex = async () => {
    if (!defaultJiraKeyRegex.trim()) {
      setError(t("invalidRegex"));
      return;
    }
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        saveGitHubSettings: GitHubSettingsView;
      }>(
        `mutation SaveDefaultGitHubJiraKeyRegex(
          $input: SaveGitHubSettingsInput!
        ) {
          saveGitHubSettings(input: $input) {
            tokenConfigured defaultJiraKeyRegex defaultMergeMethod emptyMergeCommitDescription defaultMoveTicketToDone defaultDeleteWorktree updatedAt
          }
        }`,
        { input: { defaultJiraKeyRegex } },
      );
      onSettingsChanged(data.saveGitHubSettings);
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  const saveMergeDefaults = async () => {
    setBusy(true);
    try {
      const data = await controlPlaneRequest<{
        saveGitHubSettings: GitHubSettingsView;
      }>(
        `mutation SaveGitHubMergeDefaults($input: SaveGitHubSettingsInput!) {
          saveGitHubSettings(input: $input) {
            tokenConfigured defaultJiraKeyRegex defaultMergeMethod emptyMergeCommitDescription
            defaultMoveTicketToDone defaultDeleteWorktree updatedAt
          }
        }`,
        {
          input: {
            defaultMergeMethod,
            emptyMergeCommitDescription,
            defaultMoveTicketToDone,
            defaultDeleteWorktree,
          },
        },
      );
      onSettingsChanged(data.saveGitHubSettings);
      setError(null);
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  const filteredAvailable = available.filter((candidate) =>
    candidate.nameWithOwner
      .toLowerCase()
      .includes(repositorySearch.trim().toLowerCase()),
  );

  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>{t("manageTitle")}</DialogTitle>
          <DialogDescription>{t("manageDescription")}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {!tokenConfigured ? (
          <Alert>
            <AlertDescription>
              {t("manageCredentialsRequired")}{" "}
              <Link className="text-primary underline" href="/system/settings">
                {t("openSettings")}
              </Link>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="grid min-w-0 gap-6 md:grid-cols-2">
            <section className="min-w-0 space-y-3">
              <Item className="block space-y-3 p-3" variant="outline">
                <h3 className="font-medium">{t("mergeDefaults")}</h3>
                <div className="space-y-1.5">
                  <Label htmlFor="default-merge-method">
                    {t("defaultMergeMethod")}
                  </Label>
                  <Select
                    disabled={busy}
                    value={defaultMergeMethod}
                    onValueChange={(value) =>
                      setDefaultMergeMethod(value as GitHubMergeMethod)
                    }
                  >
                    <SelectTrigger id="default-merge-method">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(["SQUASH", "MERGE", "REBASE"] as const).map(
                        (method) => (
                          <SelectItem key={method} value={method}>
                            {t(`mergeTypes.${method}`)}
                          </SelectItem>
                        ),
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="default-merge-description">
                    {t("defaultCommitDescription")}
                  </Label>
                  <Select
                    disabled={busy}
                    value={emptyMergeCommitDescription ? "empty" : "contents"}
                    onValueChange={(value) =>
                      setEmptyMergeCommitDescription(value === "empty")
                    }
                  >
                    <SelectTrigger id="default-merge-description">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="contents">
                        {t("usePullRequestContents")}
                      </SelectItem>
                      <SelectItem value="empty">
                        {t("emptyDescription")}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="default-move-jira"
                    disabled={busy}
                    checked={defaultMoveTicketToDone}
                    onCheckedChange={(value) =>
                      setDefaultMoveTicketToDone(value === true)
                    }
                  />
                  <Label htmlFor="default-move-jira">
                    {t("defaultMoveTicketToDone")}
                  </Label>
                </div>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="default-delete-worktree"
                    disabled={busy}
                    checked={defaultDeleteWorktree}
                    onCheckedChange={(value) =>
                      setDefaultDeleteWorktree(value === true)
                    }
                  />
                  <Label htmlFor="default-delete-worktree">
                    {t("defaultDeleteWorktree")}
                  </Label>
                </div>
                <Button
                  disabled={busy}
                  onClick={() => void saveMergeDefaults()}
                  type="button"
                >
                  {busy ? <Spinner /> : <Save />}
                  {t("saveMergeDefaults")}
                </Button>
              </Item>
              <h3 className="font-medium">{t("managedRepositories")}</h3>
              <Item className="block space-y-2 p-3" variant="outline">
                <Label htmlFor="default-github-jira-regex">
                  {t("defaultJiraKeyRegex")}
                </Label>
                <div className="flex gap-2">
                  <Input
                    id="default-github-jira-regex"
                    onChange={(event) =>
                      setDefaultJiraKeyRegex(event.target.value)
                    }
                    value={defaultJiraKeyRegex}
                  />
                  <Button
                    aria-label={t("saveDefaultRegex")}
                    disabled={busy}
                    onClick={() => void saveDefaultRegex()}
                    size="icon"
                    type="button"
                  >
                    {busy ? <Spinner /> : <Save />}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t("defaultJiraKeyRegexHelp")}
                </p>
              </Item>
              {repositories.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("noManagedRepositories")}
                </p>
              ) : (
                <div className="space-y-3">
                  {repositories.map((repository) => (
                    <ManagedRepositoryEditor
                      key={repository.id}
                      busy={busy}
                      onBusyChange={setBusy}
                      onError={setError}
                      onRepositoriesChanged={onRepositoriesChanged}
                      repository={repository}
                    />
                  ))}
                </div>
              )}
            </section>
            <section className="min-w-0 space-y-3">
              <h3 className="font-medium">{t("addRepository")}</h3>
              <Tabs defaultValue="browse">
                <TabsList>
                  <TabsTrigger value="browse">{t("browse")}</TabsTrigger>
                  <TabsTrigger value="manual">{t("enterManually")}</TabsTrigger>
                </TabsList>
                <TabsContent className="mt-3 space-y-2" value="browse">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      aria-label={t("searchAvailableRepositories")}
                      className="pl-8"
                      onChange={(event) =>
                        setRepositorySearch(event.target.value)
                      }
                      placeholder={t("searchAvailableRepositories")}
                      value={repositorySearch}
                    />
                  </div>
                  {filteredAvailable.map((candidate) => {
                    const managed = repositories.some(
                      (repository) =>
                        repository.githubId === candidate.githubId,
                    );
                    return (
                      <Item
                        key={candidate.githubId}
                        className="flex-nowrap p-2"
                        variant="outline"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium">
                            {candidate.nameWithOwner}
                          </p>
                          {candidate.isPrivate && (
                            <span className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                              <LockKeyhole className="size-3" />
                              {t("privateRepository")}
                            </span>
                          )}
                        </div>
                        <Button
                          disabled={busy || managed}
                          onClick={() =>
                            void addRepository(candidate.nameWithOwner, "")
                          }
                          size="sm"
                        >
                          <Plus />
                          {managed ? t("managed") : t("add")}
                        </Button>
                      </Item>
                    );
                  })}
                  {!browseLoading && filteredAvailable.length === 0 && (
                    <p className="py-4 text-center text-sm text-muted-foreground">
                      {t("noRepositoryMatches")}
                    </p>
                  )}
                  {browseLoading && (
                    <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
                      <Spinner />
                      {t("loadingRepositories")}
                    </div>
                  )}
                  {hasNextPage && (
                    <Button
                      className="w-full"
                      disabled={browseLoading}
                      onClick={() => void loadAvailable(endCursor)}
                      variant="outline"
                    >
                      {t("loadMore")}
                    </Button>
                  )}
                </TabsContent>
                <TabsContent className="mt-3" value="manual">
                  <form className="space-y-4" onSubmit={submitManual}>
                    <div>
                      <Label
                        className="mb-1.5 block"
                        htmlFor="github-repository-name"
                      >
                        {t("repositoryName")}
                      </Label>
                      <Input
                        id="github-repository-name"
                        onChange={(event) =>
                          setNameWithOwner(event.target.value)
                        }
                        placeholder="owner/repository"
                        required
                        value={nameWithOwner}
                      />
                    </div>
                    <div>
                      <Label
                        className="mb-1.5 block"
                        htmlFor="github-repository-regex"
                      >
                        {t("jiraKeyRegex")}
                      </Label>
                      <Input
                        id="github-repository-regex"
                        onChange={(event) =>
                          setJiraKeyRegex(event.target.value)
                        }
                        value={jiraKeyRegex}
                      />
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t("jiraKeyRegexOverrideHelp")}
                      </p>
                    </div>
                    <Button disabled={busy} type="submit">
                      {busy ? <Spinner /> : <Plus />}
                      {t("addRepository")}
                    </Button>
                  </form>
                </TabsContent>
              </Tabs>
            </section>
          </div>
        )}
        <DialogFooter>
          <Button onClick={() => setOpen(false)} variant="outline">
            {t("done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ManagedRepositoryEditor({
  repository,
  busy,
  onBusyChange,
  onError,
  onRepositoriesChanged,
}: {
  repository: GitHubRepositoryView;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onError: (error: string | null) => void;
  onRepositoriesChanged: (repositories: GitHubRepositoryView[]) => void;
}) {
  const t = useTranslations("pullRequests");
  const tc = useTranslations("common");
  const [pattern, setPattern] = useState(repository.jiraKeyRegex ?? "");

  const save = async () => {
    onBusyChange(true);
    try {
      const data = await controlPlaneRequest<{
        updateGitHubRepository: GitHubRepositoryView[];
      }>(
        `mutation UpdateGitHubRepository($input: UpdateGitHubRepositoryInput!) {
          updateGitHubRepository(input: $input) { ${REPOSITORY_FIELDS} }
        }`,
        { input: { id: repository.id, jiraKeyRegex: pattern || null } },
      );
      onRepositoriesChanged(data.updateGitHubRepository);
      onError(null);
    } catch (value) {
      onError(value instanceof Error ? value.message : String(value));
    } finally {
      onBusyChange(false);
    }
  };

  const remove = async () => {
    onBusyChange(true);
    try {
      const data = await controlPlaneRequest<{
        removeGitHubRepository: GitHubRepositoryView[];
      }>(
        `mutation RemoveGitHubRepository($id: ID!) {
          removeGitHubRepository(id: $id) { ${REPOSITORY_FIELDS} }
        }`,
        { id: repository.id },
      );
      onRepositoriesChanged(data.removeGitHubRepository);
      onError(null);
    } catch (value) {
      onError(value instanceof Error ? value.message : String(value));
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <Item className="block space-y-3 p-3" variant="outline">
      <div className="flex items-start justify-between gap-2">
        <a
          className="min-w-0 truncate font-medium text-primary hover:underline"
          href={repository.url}
          rel="noreferrer"
          target="_blank"
        >
          {repository.nameWithOwner}
        </a>
        <ConfirmationDialog
          actionLabel={t("removeRepository")}
          cancelLabel={tc("cancel")}
          description={t("confirmRemoveRepositoryDescription")}
          onConfirm={remove}
          title={t("confirmRemoveRepository")}
          trigger={
            <Button disabled={busy} size="icon-sm" variant="ghost">
              <Trash2 />
              <span className="sr-only">{t("removeRepository")}</span>
            </Button>
          }
        />
      </div>
      <div>
        <Label
          className="mb-1.5 block text-xs"
          htmlFor={`github-regex-${repository.id}`}
        >
          {t("jiraKeyRegex")}
        </Label>
        <div className="flex gap-2">
          <Input
            id={`github-regex-${repository.id}`}
            onChange={(event) => setPattern(event.target.value)}
            value={pattern}
          />
          <Button disabled={busy} onClick={() => void save()} size="icon">
            {busy ? <Spinner /> : <Save />}
            <span className="sr-only">{t("saveRegex")}</span>
          </Button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("jiraKeyRegexOverrideHelp")}
        </p>
      </div>
    </Item>
  );
}
