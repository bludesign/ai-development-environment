"use client";

import type {
  AndroidBuildDataDirectoryKind,
  BuildDataScanEntryKind,
} from "@ai-development-environment/agent-contract/build-data";
import {
  ArrowUpRight,
  Calculator,
  Check,
  Lock,
  MoreHorizontal,
  RefreshCw,
  Trash2,
  Unlock,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  useActiveAgent,
  usePageAgentFilter,
} from "@/components/active-agent/active-agent-provider";
import {
  ALL_PAGE_AGENTS,
  PageAgentFilter,
} from "@/components/active-agent/page-agent-filter";
import { AGENT_FIELDS } from "@/components/agents/graphql-fields";
import type { Agent } from "@/components/agents/types";
import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { DiskSpaceMonitor } from "@/components/disk-space/disk-space-monitor";
import { WorkflowResourcePanel } from "@/components/workflows/workflow-resource-panel";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DateTime } from "@/components/common/date-time";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Link } from "@/i18n/navigation";
import { createClientId } from "@/lib/browser-utils";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
  onControlPlaneConnected,
} from "@/lib/control-plane-client";
import { onPageVisible } from "@/lib/live-refresh";
import { dayKey, formatDateValue } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { rowLinkClass } from "@/lib/row-activation";

type AgentProgress = {
  agent: Agent;
  status:
    | "QUEUING"
    | "QUEUED"
    | "RUNNING"
    | "SUCCEEDED"
    | "FAILED"
    | "CANCELLED"
    | "TIMED_OUT"
    | "OFFLINE"
    | "UNSUPPORTED"
    | "INVALID";
  jobId: string | null;
  error: string | null;
  warnings: string[];
};

type DerivedDataEntry = {
  id: string;
  name: string;
  kind: BuildDataScanEntryKind;
  androidDirectoryKind: AndroidBuildDataDirectoryKind | null;
  directoryPath: string | null;
  canDelete: boolean;
  deviceSupportPlatform?: string | null;
  status: "READY" | "UNLINKED" | "PENDING" | "SHARED_CACHE";
  workspacePath: string | null;
  worktreeId: string | null;
  worktreePath: string | null;
  sizeBytes: number | null;
  operation: "IDLE" | "SIZING" | "DELETING";
  error: string | null;
  agent: Agent;
  modifiedAt?: string | null;
  volumeId?: string | null;
  locked?: boolean;
  activeResources?: Array<{
    kind: string;
    id: string;
    label: string;
    href: string;
  }>;
};

type DerivedDataCollection = {
  id: string;
  status: "COLLECTING" | "COMPLETED";
  createdAt: string;
  deadlineAt: string;
  finishedAt: string | null;
  progress: {
    eligibleCount: number;
    finishedCount: number;
    successfulCount: number;
    agents: AgentProgress[];
  };
  entries: DerivedDataEntry[];
};

type HistoryItem = {
  id: string;
  agentId: string | null;
  agentName: string;
  folderName: string;
  worktreeId: string | null;
  worktreePath: string | null;
  source: "USER" | "AUTOMATIC";
  entryKind: DerivedDataEntry["kind"];
  deletedAt: string;
};

const COLLECTION_FIELDS = `
  id status createdAt deadlineAt finishedAt
  progress {
    eligibleCount finishedCount successfulCount
    agents { agent { ${AGENT_FIELDS} } status jobId error warnings }
  }
  entries(includeAndroidDirectories: true) {
    id name kind androidDirectoryKind directoryPath canDelete deviceSupportPlatform
    status workspacePath worktreeId worktreePath sizeBytes operation error
    modifiedAt volumeId locked activeResources { kind id label href }
    agent { ${AGENT_FIELDS} }
  }
`;

function formatBytes(value: number, locale: string): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const index = Math.min(
    Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024)),
    units.length - 1,
  );
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(
    value / 1024 ** index,
  )} ${units[index]}`;
}

export function BuildDataPage() {
  const { activeAgentId, ready } = useActiveAgent();
  const [selectedAgentId, setSelectedAgentId] = usePageAgentFilter(
    "build-data",
    ALL_PAGE_AGENTS,
  );
  const agentId =
    activeAgentId ??
    (selectedAgentId === ALL_PAGE_AGENTS ? null : selectedAgentId);

  return (
    <BuildDataScope
      agentId={agentId}
      key={agentId ?? ALL_PAGE_AGENTS}
      ready={ready}
      filter={
        <PageAgentFilter
          value={selectedAgentId}
          onValueChange={setSelectedAgentId}
        />
      }
    />
  );
}

function BuildDataScope({
  agentId,
  ready,
  filter,
}: {
  agentId: string | null;
  ready: boolean;
  filter: ReactNode;
}) {
  const t = useTranslations("buildData");
  const tc = useTranslations("common");
  const locale = useLocale();
  const [collectionId, setCollectionId] = useState(createClientId);
  const [collection, setCollection] = useState<DerivedDataCollection | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [armedDeleteKey, setArmedDeleteKey] = useState<string | null>(null);
  const armedDeleteTimer = useRef<number | null>(null);
  const [operationBusy, setOperationBusy] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyVersion, setHistoryVersion] = useState(0);
  const collectionRef = useRef<DerivedDataCollection | null>(null);
  const scopeLifecycle = useRef<AbortController | null>(null);
  const collectionRequest = useRef<AbortController | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const collectionVersion = useRef(0);
  const operationBusyRef = useRef(false);

  const applyCollection = useCallback((next: DerivedDataCollection) => {
    if (
      collectionRef.current?.id === next.id &&
      collectionRef.current.status === "COMPLETED" &&
      next.status === "COLLECTING"
    )
      return;
    collectionRef.current = next;
    collectionVersion.current += 1;
    setCollection(next);
    setLoading(false);
    setError(null);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let reconciling = false;
    let starting = true;
    collectionRef.current = null;
    collectionVersion.current += 1;
    const startVersion = collectionVersion.current;
    const controller = new AbortController();
    collectionRequest.current = controller;
    const subscription = controlPlaneSubscriptions().subscribe<{
      derivedDataCollectionChanged: DerivedDataCollection;
    }>(
      {
        query: `subscription DerivedDataCollectionChanged($id: ID!) {
          derivedDataCollectionChanged(id: $id) { ${COLLECTION_FIELDS} }
        }`,
        variables: { id: collectionId },
      },
      {
        next: (value) => {
          if (!disposed && value.data?.derivedDataCollectionChanged) {
            applyCollection(value.data.derivedDataCollectionChanged);
          }
        },
        error: () => undefined,
        complete: () => undefined,
      },
    );
    const reconcile = async () => {
      if (disposed || reconciling || operationBusyRef.current) return;
      reconciling = true;
      const version = collectionVersion.current;
      try {
        const data = await controlPlaneRequest<{
          derivedDataCollection: DerivedDataCollection | null;
        }>(
          `query DerivedDataCollection($id: ID!) {
            derivedDataCollection(id: $id) { ${COLLECTION_FIELDS} }
          }`,
          { id: collectionId },
          { signal: controller.signal },
        );
        if (
          !disposed &&
          version === collectionVersion.current &&
          data.derivedDataCollection
        ) {
          applyCollection(data.derivedDataCollection);
        }
      } catch {
        // The start mutation or subscription can still deliver the collection.
      } finally {
        reconciling = false;
      }
    };
    void controlPlaneRequest<{ refreshDerivedData: DerivedDataCollection }>(
      `mutation RefreshDerivedData($requestId: ID!, $agentId: ID) {
        refreshDerivedData(requestId: $requestId, agentId: $agentId) { ${COLLECTION_FIELDS} }
      }`,
      { requestId: collectionId, agentId },
      { signal: controller.signal, cancelBeforeDispatch: true },
    )
      .then(
        (data) =>
          !disposed &&
          startVersion === collectionVersion.current &&
          applyCollection(data.refreshDerivedData),
      )
      .catch((value) => {
        if (disposed) return;
        setError(value instanceof Error ? value.message : String(value));
        setLoading(false);
      })
      .finally(() => {
        starting = false;
      });
    const timer = window.setInterval(() => {
      const current = collectionRef.current;
      if (
        !current ||
        current.status !== "COMPLETED" ||
        operationBusyRef.current ||
        current.entries.some((entry) => entry.operation !== "IDLE")
      )
        void reconcile();
    }, 2_000);
    const recover = () => {
      if (!starting) void reconcile();
    };
    const offConnected = onControlPlaneConnected(recover);
    // Returning to a tab fires both focus and visibilitychange; read once.
    const offVisible = onPageVisible(recover);
    return () => {
      disposed = true;
      controller.abort();
      offConnected();
      offVisible();
      subscription();
      window.clearInterval(timer);
    };
  }, [agentId, applyCollection, collectionId, ready]);

  const loadHistory = useCallback(
    async (after?: string | null) => {
      historyRequest.current?.abort();
      const controller = new AbortController();
      historyRequest.current = controller;
      setHistoryLoading(true);
      try {
        const data = await controlPlaneRequest<{
          derivedDataDeletionHistory: {
            items: HistoryItem[];
            nextCursor: string | null;
          };
        }>(
          `query DerivedDataDeletionHistory($after: ID, $agentId: ID) {
          derivedDataDeletionHistory(first: 100, after: $after, agentId: $agentId, includeAndroidDirectories: true) {
            items { id agentId agentName folderName worktreeId worktreePath source entryKind deletedAt }
            nextCursor
          }
        }`,
          { after: after ?? null, agentId },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setHistory((current) =>
          after
            ? [...current, ...data.derivedDataDeletionHistory.items]
            : data.derivedDataDeletionHistory.items,
        );
        setHistoryCursor(data.derivedDataDeletionHistory.nextCursor);
      } catch (value) {
        if (!controller.signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      } finally {
        if (!controller.signal.aborted) setHistoryLoading(false);
      }
    },
    [agentId],
  );

  useEffect(() => {
    const controller = new AbortController();
    scopeLifecycle.current = controller;
    return () => {
      controller.abort();
      if (armedDeleteTimer.current) {
        window.clearTimeout(armedDeleteTimer.current);
      }
      historyRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(() => void loadHistory(), 0);
    return () => window.clearTimeout(timer);
  }, [historyVersion, loadHistory, ready]);

  const allEntries = collection?.entries ?? [];
  const derivedDataEntries = allEntries.filter(
    (entry) =>
      entry.kind === "PROJECT" ||
      entry.kind === "PENDING" ||
      entry.kind === "SHARED_CACHE",
  );
  const androidProjectEntries = allEntries.filter(
    (entry) =>
      entry.kind === "GRADLE_PROJECT" ||
      (entry.kind === "ANDROID_DIRECTORY" && entry.workspacePath !== null),
  );
  const androidSharedEntries = allEntries.filter(
    (entry) =>
      entry.kind === "ANDROID_DIRECTORY" && entry.workspacePath === null,
  );
  const deviceSupportEntries = allEntries.filter(
    (entry) => entry.kind === "DEVICE_SUPPORT",
  );
  const activeOperation = allEntries.some(
    (entry) => entry.operation !== "IDLE",
  );
  const actionsBlocked =
    loading ||
    collection?.status !== "COMPLETED" ||
    activeOperation ||
    operationBusy;

  const runOperation = async (
    operation: "calculateDerivedDataSizes" | "deleteDerivedDataEntries",
    entryIds: string[],
    overrideProtection = false,
  ) => {
    if (!collection) return;
    const signal = collectionRequest.current?.signal;
    operationBusyRef.current = true;
    const version = ++collectionVersion.current;
    setOperationBusy(true);
    setError(null);
    try {
      const data = await controlPlaneRequest<
        Record<string, DerivedDataCollection>
      >(
        `mutation BuildDataOperation($collectionId: ID!, $entryIds: [ID!]!, $requestId: ID!${
          operation === "deleteDerivedDataEntries"
            ? ", $overrideProtection: Boolean"
            : ""
        }) {
          ${operation}(collectionId: $collectionId, entryIds: $entryIds, requestId: $requestId${
            operation === "deleteDerivedDataEntries"
              ? ", overrideProtection: $overrideProtection"
              : ""
          }) {
            ${COLLECTION_FIELDS}
          }
        }`,
        {
          collectionId: collection.id,
          entryIds,
          requestId: createClientId(),
          overrideProtection,
        },
      );
      if (signal?.aborted) return;
      if (version === collectionVersion.current)
        applyCollection(data[operation]);
      if (operation === "deleteDerivedDataEntries") {
        setSelected(new Set());
        setArmedDeleteKey(null);
      }
    } catch (value) {
      if (!signal?.aborted)
        setError(value instanceof Error ? value.message : String(value));
    } finally {
      operationBusyRef.current = false;
      if (!signal?.aborted) setOperationBusy(false);
    }
  };

  const previousHistoryState = useRef<{
    id: string;
    count: number;
    deleting: boolean;
  } | null>(null);
  const deleting = allEntries.some((entry) => entry.operation === "DELETING");
  useEffect(() => {
    if (!collection || loading) return;
    const previous = previousHistoryState.current;
    previousHistoryState.current = {
      id: collection.id,
      count: collection.entries.length,
      deleting,
    };
    if (
      !previous ||
      previous.id !== collection.id ||
      deleting ||
      !(previous.deleting || previous.count > collection.entries.length)
    )
      return;
    const timer = window.setTimeout(
      () => setHistoryVersion((value) => value + 1),
      0,
    );
    return () => window.clearTimeout(timer);
  }, [collection, deleting, loading]);

  const refresh = () => {
    setLoading(true);
    setError(null);
    setSelected(new Set());
    setArmedDeleteKey(null);
    setCollectionId(createClientId());
  };

  const inlineDelete = (key: string, entryIds: string[], confirmed = false) => {
    const deletableEntries = allEntries.filter(
      (entry) => entry.canDelete && entryIds.includes(entry.id),
    );
    if (deletableEntries.length === 0) return;
    if (!confirmed && armedDeleteKey !== key) {
      setArmedDeleteKey(key);
      if (armedDeleteTimer.current) {
        window.clearTimeout(armedDeleteTimer.current);
      }
      armedDeleteTimer.current = window.setTimeout(
        () => setArmedDeleteKey(null),
        5_000,
      );
      return;
    }
    if (armedDeleteTimer.current) {
      window.clearTimeout(armedDeleteTimer.current);
      armedDeleteTimer.current = null;
    }
    setArmedDeleteKey(null);
    const protectedEntries = deletableEntries.filter(
      (entry) => entry.locked || (entry.activeResources?.length ?? 0) > 0,
    );
    if (protectedEntries.length) {
      const details = protectedEntries
        .map((entry) => {
          const resources = entry.activeResources
            ?.map((item) => item.label)
            .join(", ");
          return `${entry.directoryPath ?? entry.name}${entry.locked ? " (locked)" : ""}${resources ? ` (${resources})` : ""}`;
        })
        .join("\n");
      if (!window.confirm(t("protectedDeleteWarning", { details }))) return;
    }
    void runOperation(
      "deleteDerivedDataEntries",
      deletableEntries.map((entry) => entry.id),
      protectedEntries.length > 0,
    );
  };

  const setLocked = async (entry: DerivedDataEntry, locked: boolean) => {
    if (!collection) return;
    const signal = collectionRequest.current?.signal;
    setOperationBusy(true);
    try {
      const data = await controlPlaneRequest<{
        setDerivedDataEntryLocked: DerivedDataCollection;
      }>(
        `mutation SetDerivedDataEntryLocked($collectionId: ID!, $entryId: ID!, $locked: Boolean!) {
          setDerivedDataEntryLocked(collectionId: $collectionId, entryId: $entryId, locked: $locked) {
            ${COLLECTION_FIELDS}
          }
        }`,
        { collectionId: collection.id, entryId: entry.id, locked },
      );
      if (!signal?.aborted) applyCollection(data.setDerivedDataEntryLocked);
    } catch (value) {
      if (!signal?.aborted)
        setError(value instanceof Error ? value.message : String(value));
    } finally {
      if (!signal?.aborted) setOperationBusy(false);
    }
  };

  function selectEntries(ids: string[], checked: boolean) {
    setArmedDeleteKey(null);
    setSelected((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function dismissDelete(key: string) {
    if (armedDeleteKey !== key) return;
    if (armedDeleteTimer.current) {
      window.clearTimeout(armedDeleteTimer.current);
      armedDeleteTimer.current = null;
    }
    setArmedDeleteKey(null);
  }

  const cacheCardActions = {
    actionsBlocked,
    armedDeleteKey,
    onDelete: inlineDelete,
    onDismissDelete: dismissDelete,
    onLock: setLocked,
    onSelect: selectEntries,
    selected,
  };
  const groupedHistory = useMemo(() => {
    const groups = new Map<string, { label: string; items: HistoryItem[] }>();
    for (const item of history) {
      const date = new Date(item.deletedAt);
      const key = dayKey(date) ?? item.deletedAt;
      const group = groups.get(key) ?? {
        label: formatDateValue(date, "long", { locale, showTime: false }),
        items: [],
      };
      group.items.push(item);
      groups.set(key, group);
    }
    return [...groups.values()];
  }, [history, locale]);
  return (
    <section className="mx-auto flex w-full max-w-[1500px] flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t("title")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("description")}
          </p>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          {filter}
          <Button
            disabled={!allEntries.length || actionsBlocked}
            onClick={() =>
              void runOperation(
                "calculateDerivedDataSizes",
                allEntries.map((entry) => entry.id),
              )
            }
            variant="outline"
          >
            <Calculator /> {t("calculateSizes")}
          </Button>
          <Button
            disabled={loading || activeOperation || operationBusy}
            onClick={refresh}
            variant="outline"
          >
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            {t("refresh")}
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {ready && <DiskSpaceMonitor agentId={agentId} />}

      {collection && <ProgressPanel collection={collection} />}

      {collection && (
        <WorkflowResourcePanel
          resourceId={collection.id}
          resourceKind="BUILD_DATA_COLLECTION"
          sessionData={{ buildData: { id: collection.id } }}
        />
      )}

      {loading && !collection ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> {t("loading")}
        </p>
      ) : (
        <>
          <Card className="gap-0 py-0">
            <CardHeader>
              <CardTitle>{t("derivedDataTitle")}</CardTitle>
              <CardDescription>{t("derivedDataDescription")}</CardDescription>
            </CardHeader>
            <BuildCacheTable
              {...cacheCardActions}
              entries={derivedDataEntries}
              section="xcode"
            />
          </Card>
          <Card className="gap-0 py-0">
            <CardHeader>
              <CardTitle role="heading" aria-level={2}>
                {t("androidTitle")}
              </CardTitle>
              <CardDescription>{t("androidDescription")}</CardDescription>
            </CardHeader>
            <section aria-labelledby="android-project-build-data">
              <h3
                className="px-4 pt-4 pb-2 text-sm font-medium"
                id="android-project-build-data"
              >
                {t("androidProjectsTitle")}
              </h3>
              <BuildCacheTable
                {...cacheCardActions}
                entries={androidProjectEntries}
                section="androidProject"
              />
            </section>
            <section
              aria-labelledby="android-shared-build-data"
              className="border-t"
            >
              <div className="flex items-center gap-2 px-4 pt-4 pb-2">
                <h3
                  className="text-sm font-medium"
                  id="android-shared-build-data"
                >
                  {t("androidSharedTitle")}
                </h3>
                <Badge variant="secondary">{t("inventoryOnly")}</Badge>
              </div>
              <BuildCacheTable
                {...cacheCardActions}
                entries={androidSharedEntries}
                section="androidShared"
              />
            </section>
          </Card>
        </>
      )}

      {(!loading || collection) && (
        <DeviceSupportCard
          activeOperation={actionsBlocked}
          entries={deviceSupportEntries}
          locale={locale}
          onDelete={(entryId) =>
            inlineDelete(`device:${entryId}`, [entryId], true)
          }
          onDeleteMany={(entryIds) =>
            inlineDelete("device:bulk", entryIds, true)
          }
          onSelectionChange={(entryId, checked) =>
            selectEntries([entryId], checked)
          }
          selected={selected}
        />
      )}

      <Card className="gap-0 py-0">
        <CardHeader className="max-sm:has-data-[slot=card-action]:grid-cols-1">
          <CardTitle>{t("history")}</CardTitle>
          <CardDescription>{t("historyDescription")}</CardDescription>
          {history.length > 0 && (
            <CardAction className="max-sm:col-start-1 max-sm:row-start-3 max-sm:row-span-1 max-sm:mt-3 max-sm:justify-self-stretch">
              <ConfirmationDialog
                actionLabel={t("clearHistory")}
                cancelLabel={tc("cancel")}
                description={t(
                  agentId
                    ? "clearAgentHistoryDescription"
                    : "clearHistoryDescription",
                )}
                onConfirm={async () => {
                  const signal = scopeLifecycle.current?.signal;
                  try {
                    await controlPlaneRequest(
                      `mutation ClearDerivedDataDeletionHistory($agentId: ID) {
                        clearDerivedDataDeletionHistory(agentId: $agentId)
                      }`,
                      { agentId },
                    );
                    if (!signal?.aborted)
                      setHistoryVersion((value) => value + 1);
                  } catch (value) {
                    if (!signal?.aborted)
                      setError(
                        value instanceof Error ? value.message : String(value),
                      );
                  }
                }}
                title={t("clearHistoryTitle")}
                trigger={
                  <Button size="sm" variant="outline">
                    <Trash2 /> {t("clearHistory")}
                  </Button>
                }
              />
            </CardAction>
          )}
        </CardHeader>
        {historyLoading && history.length === 0 ? (
          <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
            <Spinner /> {t("loadingHistory")}
          </p>
        ) : history.length === 0 ? (
          <Empty className="py-8">
            <EmptyHeader>
              <EmptyDescription>{t("noHistory")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("folder")}</TableHead>
                  <TableHead>{t("worktree")}</TableHead>
                  <TableHead>{t("agent")}</TableHead>
                  <TableHead>{t("deleted")}</TableHead>
                  <TableHead>{t("sourceLabel")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {groupedHistory.map((group) => (
                  <Fragment key={group.label}>
                    <TableRow className="bg-muted/20 hover:bg-muted/20">
                      <TableCell
                        className="py-1.5 text-xs font-normal text-muted-foreground"
                        colSpan={5}
                      >
                        {group.label}
                      </TableCell>
                    </TableRow>
                    {group.items.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs">
                              {item.folderName}
                            </span>
                            {item.entryKind === "GRADLE_PROJECT" && (
                              <Badge variant="outline">
                                {t("gradleTitle")}
                              </Badge>
                            )}
                            {item.entryKind === "ANDROID_DIRECTORY" && (
                              <Badge variant="outline">
                                {t("androidTitle")}
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {item.worktreePath ?? "—"}
                        </TableCell>
                        <TableCell>{item.agentName}</TableCell>
                        <TableCell>
                          <DateTime
                            kind="time"
                            relativeToday
                            value={item.deletedAt}
                          />
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary">
                            {t(`source.${item.source}`)}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
            {historyCursor && (
              <div className="border-t p-3 text-center">
                <Button
                  disabled={historyLoading}
                  onClick={() => void loadHistory(historyCursor)}
                  variant="outline"
                >
                  {historyLoading && <Spinner />} {t("loadMore")}
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
    </section>
  );
}

function BuildCacheTable({
  actionsBlocked,
  armedDeleteKey,
  entries,
  onDelete,
  onDismissDelete,
  onLock,
  onSelect,
  section,
  selected,
}: {
  actionsBlocked: boolean;
  armedDeleteKey: string | null;
  entries: DerivedDataEntry[];
  onDelete: (key: string, ids: string[]) => void;
  onDismissDelete: (key: string) => void;
  onLock: (entry: DerivedDataEntry, locked: boolean) => Promise<void>;
  onSelect: (ids: string[], checked: boolean) => void;
  section: "xcode" | "androidProject" | "androidShared";
  selected: Set<string>;
}) {
  const t = useTranslations("buildData");
  const locale = useLocale();
  const shared = section === "androidShared";
  const deletableEntries = entries.filter((entry) => entry.canDelete);
  const selectedEntries = deletableEntries.filter((entry) =>
    selected.has(entry.id),
  );
  const allSelected =
    deletableEntries.length > 0 &&
    selectedEntries.length === deletableEntries.length;
  const someSelected = selectedEntries.length > 0 && !allSelected;
  const bulkDeleteKey = `bulk:${section}:${selectedEntries
    .map((entry) => entry.id)
    .sort()
    .join(":")}`;
  const bulkDeleteArmed = armedDeleteKey === bulkDeleteKey;
  if (entries.length === 0) {
    return (
      <Empty className="py-8">
        <EmptyHeader>
          {section === "xcode" && <EmptyTitle>{t("emptyTitle")}</EmptyTitle>}
          <EmptyDescription>
            {t(
              {
                xcode: "emptyDescription",
                androidProject: "androidProjectsEmpty",
                androidShared: "androidSharedEmpty",
              }[section],
            )}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <>
      {!shared && selectedEntries.length > 0 && (
        <div className="flex items-center justify-between gap-3 border-b p-3">
          <p className="text-sm">
            {t("selected", { count: selectedEntries.length })}
          </p>
          <Button
            className="w-40"
            disabled={actionsBlocked}
            onClick={() =>
              onDelete(
                bulkDeleteKey,
                selectedEntries.map((entry) => entry.id),
              )
            }
            size="sm"
            variant={bulkDeleteArmed ? "destructive" : "outline"}
          >
            {bulkDeleteArmed ? <Check /> : <Trash2 />}
            {bulkDeleteArmed ? t("confirmDelete") : t("deleteSelected")}
          </Button>
        </div>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            {!shared && (
              <TableHead className="w-12">
                <Checkbox
                  aria-label={t(
                    section === "xcode" ? "selectAll" : "selectAllAndroid",
                  )}
                  disabled={deletableEntries.length === 0}
                  checked={
                    allSelected ? true : someSelected ? "indeterminate" : false
                  }
                  onCheckedChange={(checked) =>
                    onSelect(
                      deletableEntries.map(({ id }) => id),
                      checked === true,
                    )
                  }
                />
              </TableHead>
            )}
            <TableHead>{t("folder")}</TableHead>
            {!shared && (
              <TableHead>
                {t(section === "xcode" ? "worktree" : "checkout")}
              </TableHead>
            )}
            <TableHead>{t("modified")}</TableHead>
            <TableHead>{t("size")}</TableHead>
            <TableHead>{t("agent")}</TableHead>
            {!shared && (
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t("actions")}</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {entries.map((entry) => {
            const displayPath = entry.directoryPath ?? entry.name;
            return (
              <TableRow key={entry.id}>
                {!shared && (
                  <TableCell>
                    {entry.canDelete && (
                      <Checkbox
                        aria-label={t("selectEntry", {
                          name: displayPath,
                        })}
                        checked={selected.has(entry.id)}
                        onCheckedChange={(checked) =>
                          onSelect([entry.id], checked === true)
                        }
                      />
                    )}
                  </TableCell>
                )}
                <TableCell>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="break-all font-mono text-xs">
                      {displayPath}
                    </span>
                    {entry.kind === "GRADLE_PROJECT" && (
                      <Badge variant="outline">{t("managedGradleCache")}</Badge>
                    )}
                    {entry.androidDirectoryKind && (
                      <Badge variant="outline">
                        {t(
                          `androidDirectoryKind.${entry.androidDirectoryKind}`,
                        )}
                      </Badge>
                    )}
                    {!shared && entry.status !== "READY" && (
                      <Badge variant="secondary">
                        {t(`status.${entry.status}`)}
                      </Badge>
                    )}
                    {!shared && !entry.canDelete && (
                      <Badge variant="secondary">{t("inventoryOnly")}</Badge>
                    )}
                    {entry.operation !== "IDLE" && <Spinner />}
                    {entry.locked && (
                      <Badge variant="success">
                        <Lock /> {t("locked")}
                      </Badge>
                    )}
                  </div>
                  {(entry.activeResources?.length ?? 0) > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {entry.activeResources?.map((resource) => (
                        <Link
                          href={resource.href}
                          key={`${resource.kind}:${resource.id}`}
                        >
                          <Badge variant="secondary">{resource.label}</Badge>
                        </Link>
                      ))}
                    </div>
                  )}
                  {entry.error && (
                    <p className="mt-1 text-xs text-destructive">
                      {entry.error}
                    </p>
                  )}
                </TableCell>
                {!shared && (
                  <TableCell className="font-mono text-xs">
                    {entry.worktreeId && entry.worktreePath ? (
                      <Link
                        className="underline-offset-4 hover:underline"
                        href={`/dashboard/worktrees/${entry.worktreeId}`}
                      >
                        {entry.worktreePath}
                      </Link>
                    ) : entry.kind === "ANDROID_DIRECTORY" ? (
                      (entry.worktreePath ?? entry.workspacePath ?? "—")
                    ) : (
                      "—"
                    )}
                  </TableCell>
                )}
                <TableCell className="whitespace-nowrap text-xs">
                  {entry.modifiedAt ? (
                    <DateTime value={entry.modifiedAt} />
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell className="tabular-nums">
                  {entry.sizeBytes === null
                    ? "—"
                    : formatBytes(entry.sizeBytes, locale)}
                </TableCell>
                <TableCell>
                  <Link
                    className={cn(rowLinkClass, "inline-block")}
                    href={`/dashboard/agents/${entry.agent.id}`}
                  >
                    {entry.agent.name}
                  </Link>
                </TableCell>
                {!shared && (
                  <TableCell className="w-12 text-right">
                    {entry.canDelete && (
                      <div className="flex items-center justify-end gap-1.5">
                        <DropdownMenu
                          onOpenChange={(open) => {
                            if (!open) onDismissDelete(`row:${entry.id}`);
                          }}
                        >
                          <DropdownMenuTrigger asChild>
                            <Button
                              aria-label={t("entryActions", {
                                name: displayPath,
                              })}
                              disabled={actionsBlocked}
                              size="icon-sm"
                              variant="ghost"
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-48">
                            <DropdownMenuItem
                              onSelect={() => void onLock(entry, !entry.locked)}
                            >
                              {entry.locked ? <Unlock /> : <Lock />}
                              {entry.locked
                                ? t(
                                    entry.kind === "ANDROID_DIRECTORY"
                                      ? "unlockAndroidDirectory"
                                      : "unlock",
                                  )
                                : t("lock")}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={(event) => {
                                if (armedDeleteKey !== `row:${entry.id}`) {
                                  event.preventDefault();
                                }
                                onDelete(`row:${entry.id}`, [entry.id]);
                              }}
                              variant={
                                armedDeleteKey === `row:${entry.id}`
                                  ? "destructive"
                                  : "default"
                              }
                            >
                              {armedDeleteKey === `row:${entry.id}` ? (
                                <Check />
                              ) : (
                                <Trash2 />
                              )}
                              {armedDeleteKey === `row:${entry.id}`
                                ? t("confirmDelete")
                                : t("delete")}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </>
  );
}

function DeviceSupportCard({
  entries,
  selected,
  activeOperation,
  locale,
  onSelectionChange,
  onDelete,
  onDeleteMany,
}: {
  entries: DerivedDataEntry[];
  selected: Set<string>;
  activeOperation: boolean;
  locale: string;
  onSelectionChange: (entryId: string, checked: boolean) => void;
  onDelete: (entryId: string) => void;
  onDeleteMany: (entryIds: string[]) => void;
}) {
  const t = useTranslations("buildData");
  const tc = useTranslations("common");
  const selectedEntries = entries.filter((entry) => selected.has(entry.id));
  const allSelected =
    entries.length > 0 && selectedEntries.length === entries.length;
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="max-sm:has-data-[slot=card-action]:grid-cols-1">
        <CardTitle>{t("deviceSupportTitle")}</CardTitle>
        <CardDescription>{t("deviceSupportDescription")}</CardDescription>
        <CardAction className="flex flex-wrap items-start gap-2 max-sm:col-start-1 max-sm:row-start-3 max-sm:row-span-1 max-sm:mt-3 max-sm:justify-self-stretch">
          <Button asChild size="sm" variant="outline">
            <Link href="/system/simulators">
              <ArrowUpRight /> {t("manageSimulators")}
            </Link>
          </Button>
          {selectedEntries.length > 0 && (
            <ConfirmationDialog
              actionLabel={t("deleteSelected")}
              cancelLabel={tc("cancel")}
              description={t("deleteDeviceSupportDescription", {
                count: selectedEntries.length,
              })}
              onConfirm={() =>
                onDeleteMany(selectedEntries.map((entry) => entry.id))
              }
              title={t("deleteDeviceSupportTitle")}
              trigger={
                <Button disabled={activeOperation} size="sm" variant="outline">
                  <Trash2 /> {t("deleteSelected")}
                </Button>
              }
            />
          )}
        </CardAction>
      </CardHeader>
      {entries.length === 0 ? (
        <Empty className="py-8">
          <EmptyHeader>
            <EmptyDescription>{t("noDeviceSupport")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-12">
                <Checkbox
                  aria-label={t("selectAllDeviceSupport")}
                  checked={
                    allSelected
                      ? true
                      : selectedEntries.length
                        ? "indeterminate"
                        : false
                  }
                  onCheckedChange={(checked) => {
                    for (const entry of entries) {
                      onSelectionChange(entry.id, checked === true);
                    }
                  }}
                />
              </TableHead>
              <TableHead>{t("deviceSupportPlatform")}</TableHead>
              <TableHead>{t("deviceSupportVersion")}</TableHead>
              <TableHead>{t("size")}</TableHead>
              <TableHead>{t("agent")}</TableHead>
              <TableHead className="w-12">
                <span className="sr-only">{t("actions")}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map((entry) => (
              <TableRow key={entry.id}>
                <TableCell>
                  <Checkbox
                    aria-label={t("selectEntry", { name: entry.name })}
                    checked={selected.has(entry.id)}
                    onCheckedChange={(checked) =>
                      onSelectionChange(entry.id, checked === true)
                    }
                  />
                </TableCell>
                <TableCell>{entry.deviceSupportPlatform ?? "—"}</TableCell>
                <TableCell>
                  <span className="font-mono text-xs">{entry.name}</span>
                  {entry.operation !== "IDLE" && <Spinner className="ml-2" />}
                  {entry.error && (
                    <p className="mt-1 text-xs text-destructive">
                      {entry.error}
                    </p>
                  )}
                </TableCell>
                <TableCell className="tabular-nums">
                  {entry.sizeBytes === null
                    ? "—"
                    : formatBytes(entry.sizeBytes, locale)}
                </TableCell>
                <TableCell>
                  <Link
                    className={cn(rowLinkClass, "inline-block")}
                    href={`/dashboard/agents/${entry.agent.id}`}
                  >
                    {entry.agent.name}
                  </Link>
                </TableCell>
                <TableCell>
                  <ConfirmationDialog
                    actionLabel={t("delete")}
                    cancelLabel={tc("cancel")}
                    description={t("deleteDeviceSupportDescription", {
                      count: 1,
                    })}
                    onConfirm={() => onDelete(entry.id)}
                    title={t("deleteDeviceSupportTitle")}
                    trigger={
                      <Button
                        aria-label={t("entryActions", { name: entry.name })}
                        disabled={activeOperation}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <Trash2 />
                      </Button>
                    }
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}

function ProgressPanel({ collection }: { collection: DerivedDataCollection }) {
  const t = useTranslations("buildData");
  const problems = collection.progress.agents.filter(
    (item) => item.status !== "SUCCEEDED" || item.warnings.length > 0,
  );
  if (collection.status === "COMPLETED" && problems.length === 0) return null;
  return (
    <Alert>
      <AlertDescription className="space-y-1">
        <p className="flex items-center gap-2 font-medium">
          {collection.status === "COLLECTING" && <Spinner />}
          {t("progress", {
            complete: collection.progress.finishedCount,
            total: collection.progress.eligibleCount,
          })}
        </p>
        {problems.map((item) => (
          <p key={item.agent.id}>
            {item.agent.name}: {t(`agentStatus.${item.status}`)}
            {item.error ? ` — ${item.error}` : ""}
            {item.warnings.length ? ` — ${item.warnings.join("; ")}` : ""}
          </p>
        ))}
      </AlertDescription>
    </Alert>
  );
}
