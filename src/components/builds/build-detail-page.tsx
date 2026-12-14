"use client";

import type { XcodeIdentity } from "@ai-development-environment/agent-contract/builds";

import {
  useBreadcrumbLabel,
  useBreadcrumbFallback,
} from "@/components/breadcrumb-labels-provider";
import { BuildArtifactDownload } from "./build-artifact-download";
import { AndroidInstallButton } from "./android-install-button";

import { OutOfDateBadge } from "@/components/builds/out-of-date-badge";

import {
  Archive,
  ArrowLeft,
  Check,
  Copy,
  FileJson,
  ChartNoAxesColumn,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Trash2,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ConfirmationDialog } from "@/components/confirmation-dialog";
import {
  decodeTerminalBase64,
  TerminalOutputCard,
} from "@/components/common/terminal-output-card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { DateTime } from "@/components/common/date-time";
import { DetailItem, DetailList } from "@/components/common/detail-list";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Link, useRouter } from "@/i18n/navigation";
import { copyText, createClientId } from "@/lib/browser-utils";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
  onControlPlaneRecovery,
} from "@/lib/control-plane-client";
import { onPageVisible } from "@/lib/live-refresh";
import { getBrowserWebSocketSnapshot } from "@/lib/websocket-status";
import { createRefreshCoalescer } from "@/lib/refresh-coalescer";
import { buildLogRanges } from "@/lib/build-log-ranges";
import type { PublicOrigin } from "@/lib/public-origin";
import { cn } from "@/lib/utils";
import {
  worktreeHighlightAccentClasses,
  worktreeHighlightBackgroundClasses,
} from "@/lib/worktree-highlight";

import { buildStatusVariant } from "./build-format";
import { ExportArchiveDialog } from "./export-archive-dialog";
import { IosInstallButton, latestInstallArtifact } from "./ios-install-button";
import {
  BuildConfigurationLabel,
  buildConfigurationName,
} from "./build-configuration-label";
import { RebuildButton } from "./rebuild-button";
import { RunBuildControls } from "./run-build-controls";
import {
  isRunnableBuildArtifact,
  isInstallableApk,
  platformLabel,
  type BuildLogChunk,
  type BuildRecord,
  type BuildReport,
} from "./types";

const OFFLINE_RECONCILE_INTERVAL_MS = 2_000;
const STREAMING_RECONCILE_INTERVAL_MS = 15_000;
const BUILD_DETAIL_FIELDS = `
  id requestId jobId status action platform destinationType destination snapshot commandSummary artifactDirectory errorCode error warnings outOfDate blockedReason
  createdAt startedAt finishedAt durationMs updatedAt
  worktree { id highlightColor }
  configuration {
  id name iconKey scheme buildConfiguration defaultAction advancedSettings autoExport exportSettings createdAt updatedAt
    source { id kind relativePath }
  }
  androidConfiguration { id name }
  artifacts { id kind relativePath sizeBytes checksum metadata createdAt }
  reports {
    id kind source status summary error createdAt updatedAt finishedAt
    artifact { id kind relativePath sizeBytes checksum metadata createdAt }
  }
  scriptExecutions { id phase position nameSnapshot status exitCode durationMs causedBuildFailure outputRelativePath error }
  deployments {
    id batchId destination status commandSummary outputRelativePath error createdAt startedAt finishedAt
    targetAgent { id name hostname osVersion architecture connectionStatus }
    transfer { id status uploadOffset uploadLength downloadOffset checksum error createdAt updatedAt finishedAt }
  }
  exports { id status settings commandSummary outputRelativePath error createdAt startedAt finishedAt }
`;

const LOG_FIELDS = `id scope scopeId sequence phase stream dataBase64 byteLength createdAt`;
const EMPTY_LOG_CHUNKS: BuildLogChunk[] = [];

/** Acronyms that title casing would otherwise mangle, such as IPA into "Ipa". */
const PRESERVED_ACRONYMS = new Set(["APK", "IPA", "PKG"]);

function humanizeConstant(value: string): string {
  return value
    .split("_")
    .filter(Boolean)
    .map((part) =>
      PRESERVED_ACRONYMS.has(part)
        ? part
        : `${part.charAt(0).toLocaleUpperCase()}${part.slice(1).toLocaleLowerCase()}`,
    )
    .join(" ");
}

function humanizeIdentifier(value: string): string {
  return humanizeConstant(
    value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_"),
  );
}

function transferProgressPercent(
  transfer: NonNullable<BuildRecord["deployments"][number]["transfer"]>,
): number {
  if (!transfer.uploadLength) return 0;
  const offset =
    transfer.status === "DOWNLOADING"
      ? transfer.downloadOffset
      : transfer.uploadOffset;
  return Math.min(100, (offset / transfer.uploadLength) * 100);
}

const ADVANCED_SETTING_ORDER = [
  "packageResolution",
  "disablePackageRepositoryCache",
  "signingStyle",
  "developmentTeam",
  "codeSignIdentity",
  "provisioningProfileSpecifier",
  "productBundleIdentifier",
  "allowProvisioningUpdates",
  "allowProvisioningDeviceRegistration",
  "testPlan",
  "codeCoverage",
  "parseTestResults",
  "parallelTesting",
  "parallelTestingWorkers",
  "collectDsyms",
  "onlyTesting",
  "skipTesting",
  "buildSettingOverrides",
  "priorBuildForTestingId",
  "priorTestProductsPath",
  "priorXctestrunPath",
] as const;

const ADVANCED_SETTING_DEFAULTS: Record<string, unknown> = {
  packageResolution: "DEFAULT",
  disablePackageRepositoryCache: false,
  signingStyle: "PROJECT_DEFAULT",
  developmentTeam: null,
  codeSignIdentity: null,
  provisioningProfileSpecifier: null,
  productBundleIdentifier: null,
  allowProvisioningUpdates: false,
  allowProvisioningDeviceRegistration: false,
  testPlan: null,
  codeCoverage: false,
  parseTestResults: true,
  parallelTesting: null,
  parallelTestingWorkers: null,
  collectDsyms: null,
  onlyTesting: [],
  skipTesting: [],
  buildSettingOverrides: {},
  priorBuildForTestingId: null,
  priorTestProductsPath: null,
  priorXctestrunPath: null,
};

function advancedSettingHasValue(key: string, value: unknown) {
  if (Object.hasOwn(ADVANCED_SETTING_DEFAULTS, key)) {
    return (
      JSON.stringify(value) !== JSON.stringify(ADVANCED_SETTING_DEFAULTS[key])
    );
  }
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    value === false
  ) {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function mergeBuildLogChunks(
  current: BuildLogChunk[],
  incoming: BuildLogChunk[],
): BuildLogChunk[] {
  const chunks = new Map(current.map((chunk) => [chunk.id, chunk]));
  for (const chunk of incoming) chunks.set(chunk.id, chunk);
  return [...chunks.values()].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.sequence - right.sequence ||
      left.id.localeCompare(right.id),
  );
}

export function BuildDetailPage({
  buildId,
  publicOrigin,
}: {
  buildId: string;
  publicOrigin: PublicOrigin | null;
}) {
  const t = useTranslations("builds");
  const androidT = useTranslations("androidBuilds");
  const locale = useLocale();
  const router = useRouter();
  const [build, setBuild] = useState<BuildRecord | null>(null);
  useBreadcrumbLabel(
    ["dashboard", "builds", build?.id],
    build ? buildConfigurationName(build, t("custom")) : undefined,
  );
  const [logState, setLogState] = useState<{
    buildId: string;
    chunks: BuildLogChunk[];
  }>({ buildId, chunks: [] });
  const logChunks =
    logState.buildId === buildId ? logState.chunks : EMPTY_LOG_CHUNKS;
  const logChunksRef = useRef<BuildLogChunk[]>([]);
  const logsHydratedRef = useRef(false);
  const olderLogsRemain = useRef(false);
  const olderLogRequest = useRef<AbortController | null>(null);
  const [hasOlderLogs, setHasOlderLogs] = useState(false);
  const [loadingOlderLogs, setLoadingOlderLogs] = useState(false);
  const [olderLogError, setOlderLogError] = useState<string | null>(null);
  const buildEventVersion = useRef(0);
  const reconcileOwner = useRef<ReturnType<
    typeof createRefreshCoalescer
  > | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useBreadcrumbFallback(
    ["dashboard", "builds", buildId],
    Boolean(error) || (!loading && !build),
  );
  const [rebuiltBuildId, setRebuiltBuildId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reportBusy, setReportBusy] = useState<
    "TEST_RESULTS" | "CODE_COVERAGE" | null
  >(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [commandCopied, setCommandCopied] = useState(false);
  const [logsOpen, setLogsOpen] = useState(true);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const version = buildEventVersion.current;
      try {
        const data = await controlPlaneRequest<{ build: BuildRecord | null }>(
          `query BuildDetail($id: ID!) { build(id: $id) { ${BUILD_DETAIL_FIELDS} } }`,
          { id: buildId },
          { signal },
        );
        if (signal?.aborted || version !== buildEventVersion.current) return;
        setBuild(data.build);
        setError(null);
      } catch (value) {
        if (!signal?.aborted)
          setError(value instanceof Error ? value.message : String(value));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [buildId],
  );

  const mergeLogChunks = useCallback(
    (incoming: BuildLogChunk[]) => {
      const merged = mergeBuildLogChunks(logChunksRef.current, incoming);
      logChunksRef.current = merged;
      setLogState({ buildId, chunks: merged });
    },
    [buildId],
  );

  const loadOlderLogs = useCallback(async () => {
    const before = logChunksRef.current[0]?.id;
    if (!before || !olderLogsRemain.current || olderLogRequest.current) return;
    const controller = new AbortController();
    olderLogRequest.current = controller;
    setLoadingOlderLogs(true);
    setOlderLogError(null);
    try {
      const data = await controlPlaneRequest<{
        buildLogChunks: BuildLogChunk[];
      }>(
        `query BuildOlderLogs($buildId: ID!, $before: ID!) { buildLogChunks(buildId: $buildId, before: $before, first: 1000) { ${LOG_FIELDS} } }`,
        { buildId, before },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      mergeLogChunks(data.buildLogChunks);
      olderLogsRemain.current = data.buildLogChunks.length === 1000;
      setHasOlderLogs(olderLogsRemain.current);
    } catch (value) {
      if (!controller.signal.aborted)
        setOlderLogError(
          value instanceof Error ? value.message : String(value),
        );
    } finally {
      if (olderLogRequest.current === controller)
        olderLogRequest.current = null;
      if (!controller.signal.aborted) setLoadingOlderLogs(false);
    }
  }, [buildId, mergeLogChunks]);

  const catchUpLogChunks = useCallback(
    async (signal?: AbortSignal) => {
      if (!logsHydratedRef.current) return;
      while (!signal?.aborted) {
        const before = logChunksRef.current.length;
        const data = await controlPlaneRequest<{
          buildLogChunks: BuildLogChunk[];
        }>(
          `query BuildLogChunks($buildId: ID!, $knownRanges: [BuildLogRangeInput!], $from: ID) {
          buildLogChunks(buildId: $buildId, knownRanges: $knownRanges, from: $from, first: 1000) { ${LOG_FIELDS} }
        }`,
          {
            buildId,
            knownRanges: buildLogRanges(logChunksRef.current),
            from: olderLogsRemain.current ? logChunksRef.current[0]?.id : null,
          },
          { signal },
        );
        if (signal?.aborted) return;
        mergeLogChunks(data.buildLogChunks);
        if (
          data.buildLogChunks.length < 1000 ||
          logChunksRef.current.length === before
        )
          return;
      }
    },
    [buildId, mergeLogChunks],
  );

  const reconcile = useCallback(
    async (signal: AbortSignal) => {
      const version = buildEventVersion.current;
      const data = await controlPlaneRequest<{
        build: BuildRecord | null;
        buildLogChunks?: BuildLogChunk[];
      }>(
        `query BuildReconcile($id: ID!, $includeLogs: Boolean!, $knownRanges: [BuildLogRangeInput!], $from: ID) {
        build(id: $id) { ${BUILD_DETAIL_FIELDS} }
        buildLogChunks(buildId: $id, knownRanges: $knownRanges, from: $from, first: 1000) @include(if: $includeLogs) { ${LOG_FIELDS} }
      }`,
        {
          id: buildId,
          includeLogs: logsHydratedRef.current,
          knownRanges: buildLogRanges(logChunksRef.current),
          from: olderLogsRemain.current ? logChunksRef.current[0]?.id : null,
        },
        { signal },
      );
      if (signal.aborted) return;
      if (version === buildEventVersion.current) setBuild(data.build);
      if (data.buildLogChunks?.length) mergeLogChunks(data.buildLogChunks);
      if (data.buildLogChunks?.length === 1000) await catchUpLogChunks(signal);
    },
    [buildId, catchUpLogChunks, mergeLogChunks],
  );

  useEffect(() => {
    const updates = createRefreshCoalescer(reconcile);
    reconcileOwner.current = updates;
    const recover = () => {
      void updates
        .refresh()
        .catch((value) =>
          setError(value instanceof Error ? value.message : String(value)),
        );
    };
    const offRecovery = onControlPlaneRecovery(recover);
    // Returning to a tab fires both focus and visibilitychange; read once.
    const offVisible = onPageVisible(recover);
    return () => {
      offRecovery();
      updates.dispose();
      reconcileOwner.current = null;
      offVisible();
    };
  }, [reconcile]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [load]);

  useEffect(() => {
    const unsubscribeBuild = controlPlaneSubscriptions().subscribe<{
      buildSnapshotChanged: BuildRecord | null;
    }>(
      {
        query: `subscription BuildChanged($id: ID!) { buildSnapshotChanged(id: $id) { ${BUILD_DETAIL_FIELDS} } }`,
        variables: { id: buildId },
      },
      {
        next: (value) => {
          const next = value.data?.buildSnapshotChanged;
          if (value.data && "buildSnapshotChanged" in value.data) {
            buildEventVersion.current += 1;
            setBuild(next ?? null);
          }
        },
        error: () => undefined,
        complete: () => undefined,
      },
    );
    return unsubscribeBuild;
  }, [buildId]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let hydrating = true;
    let buffered: BuildLogChunk[] = [];
    logChunksRef.current = [];
    logsHydratedRef.current = false;
    olderLogsRemain.current = false;
    const unsubscribe = controlPlaneSubscriptions().subscribe<{
      buildLogChunkAdded: BuildLogChunk;
    }>(
      {
        query: `subscription BuildLogChunkAdded($buildId: ID!) {
          buildLogChunkAdded(buildId: $buildId) { ${LOG_FIELDS} }
        }`,
        variables: { buildId },
      },
      {
        next: (value) => {
          const chunk = value.data?.buildLogChunkAdded;
          if (!chunk) return;
          if (hydrating) buffered.push(chunk);
          else mergeLogChunks([chunk]);
        },
        error: () => undefined,
        complete: () => undefined,
      },
    );
    void (async () => {
      const data = await controlPlaneRequest<{
        buildLogChunks: BuildLogChunk[];
      }>(
        `query BuildLogChunks($buildId: ID!) { buildLogChunks(buildId: $buildId, latest: true, first: 1000) { ${LOG_FIELDS} } }`,
        { buildId },
        { signal: controller.signal },
      );
      const historical = data.buildLogChunks;
      if (cancelled) return;
      olderLogsRemain.current = historical.length === 1000;
      setHasOlderLogs(olderLogsRemain.current);
      if (cancelled) return;
      hydrating = false;
      logsHydratedRef.current = true;
      mergeLogChunks([...historical, ...buffered]);
      buffered = [];
    })().catch((value) => {
      if (!cancelled) {
        hydrating = false;
        logsHydratedRef.current = true;
        mergeLogChunks(buffered);
        buffered = [];
        setError(value instanceof Error ? value.message : String(value));
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
      olderLogRequest.current?.abort();
      olderLogRequest.current = null;
      unsubscribe();
    };
  }, [buildId, mergeLogChunks]);

  const activeOperation =
    build !== null &&
    (["QUEUED", "PREPARING", "RUNNING"].includes(build.status) ||
      build.deployments.some((deployment) =>
        ["QUEUED", "TRANSFERRING", "RUNNING"].includes(deployment.status),
      ) ||
      build.exports.some((entry) =>
        ["QUEUED", "RUNNING"].includes(entry.status),
      ));
  useEffect(() => {
    if (!activeOperation) return;
    // The snapshot and log subscriptions already stream an active build. This
    // read only covers what they cannot deliver: an event lost while the
    // socket was down, or a queue that moved because of another build. It is
    // frequent only while the socket is down, and a hidden tab skips it.
    let lastReconcileAt = Date.now();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      const interval =
        getBrowserWebSocketSnapshot().status === "CONNECTED"
          ? STREAMING_RECONCILE_INTERVAL_MS
          : OFFLINE_RECONCILE_INTERVAL_MS;
      if (Date.now() - lastReconcileAt < interval) return;
      lastReconcileAt = Date.now();
      void reconcileOwner.current
        ?.refresh()
        .catch((value) =>
          setError(value instanceof Error ? value.message : String(value)),
        );
    }, OFFLINE_RECONCILE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [activeOperation]);

  useEffect(() => {
    if (!commandCopied) return;
    const timer = window.setTimeout(() => setCommandCopied(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [commandCopied]);

  const cancel = async () => {
    setBusy(true);
    try {
      await controlPlaneRequest(
        `mutation CancelBuild($id: ID!) { cancelBuild(id: $id) { id status } }`,
        { id: buildId },
      );
      await load();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  };

  const deleteBuild = async () => {
    setBusy(true);
    setError(null);
    try {
      await controlPlaneRequest(
        `mutation DeleteBuild($ids: [ID!]!) { deleteBuilds(ids: $ids) }`,
        { ids: [buildId] },
      );
      router.replace("/dashboard/builds");
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
      setDeleteOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const runnable = build?.artifacts.some(isRunnableBuildArtifact);
  const apk = build?.artifacts.find((artifact) => artifact.kind === "APK");
  const installArtifact = build
    ? latestInstallArtifact(build.artifacts)
    : undefined;
  const archive = build?.artifacts.some(
    (artifact) => artifact.kind === "ARCHIVE",
  );
  const testReport = build?.reports?.find(
    (report) => report.kind === "TEST_RESULTS",
  );
  const coverageReport = build?.reports?.find(
    (report) => report.kind === "CODE_COVERAGE",
  );
  const resultBundle = build?.artifacts.find(
    (artifact) => artifact.kind === "RESULT_BUNDLE",
  );
  const testAction = build
    ? ["TEST", "TEST_WITHOUT_BUILDING"].includes(build.action)
    : false;
  const snapshot = build?.snapshot ?? {};
  const xcode = snapshot.xcode as XcodeIdentity | undefined;
  const repository = snapshot.repository as { name?: string } | undefined;
  const worktree = snapshot.worktree as
    | { branch?: string | null; folder?: string; headSha?: string | null }
    | undefined;
  const configuration = snapshot.configuration as
    | {
        name?: string;
        scheme?: string;
        buildConfiguration?: string;
        projectPath?: string;
        module?: string;
        variant?: string;
        advancedSettings?: Record<string, unknown>;
      }
    | undefined;
  const coverageAvailable =
    resultBundle?.metadata.coverageAvailable === true ||
    configuration?.advancedSettings?.codeCoverage === true;
  const highlightColor = build?.worktree?.highlightColor;

  const copyCommandSummary = async (commandSummary: string) => {
    try {
      await copyText(commandSummary);
      setCommandCopied(true);
    } catch {
      setError(t("copyFailed"));
    }
  };

  const generateReport = async (kind: "TEST_RESULTS" | "CODE_COVERAGE") => {
    setReportBusy(kind);
    setError(null);
    try {
      const field =
        kind === "TEST_RESULTS"
          ? "parseBuildTestResults"
          : "generateBuildCoverageReport";
      await controlPlaneRequest(
        `mutation GenerateBuildReport($buildId: ID!, $requestId: ID!) {
          ${field}(buildId: $buildId, requestId: $requestId) { id status error }
        }`,
        { buildId, requestId: createClientId() },
      );
      await load();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setReportBusy(null);
    }
  };

  const terminalEntries = useMemo(
    () =>
      logChunks.map((chunk) => {
        const phase = humanizeConstant(chunk.phase);
        let divider = phase;
        if (chunk.scope === "DEPLOYMENT") {
          const destination = build?.deployments.find(
            (deployment) => deployment.id === chunk.scopeId,
          )?.destination.name;
          divider = `${destination ?? humanizeConstant(chunk.scope)} · ${phase}`;
        } else if (chunk.scope === "EXPORT") {
          divider = `${t("archiveExport")} · ${phase}`;
        }
        return {
          id: chunk.id,
          data: decodeTerminalBase64(chunk.dataBase64),
          divider,
          dividerKey: `${chunk.scope}:${chunk.scopeId}:${chunk.phase}`,
        };
      }),
    [build?.deployments, logChunks, t],
  );

  if (loading) {
    return (
      <p className="mx-auto flex w-full max-w-[1500px] items-center gap-2 text-muted-foreground">
        <Spinner /> {t("loading")}
      </p>
    );
  }
  if (!build) {
    return (
      <Empty className="mx-auto w-full max-w-[1500px] border py-12">
        <EmptyHeader>
          <EmptyTitle>{t("buildNotFound")}</EmptyTitle>
          <EmptyDescription>{t("buildNotFoundDescription")}</EmptyDescription>
        </EmptyHeader>
        <Button asChild variant="outline">
          <Link href="/dashboard/builds">
            <ArrowLeft /> {t("backToBuilds")}
          </Link>
        </Button>
      </Empty>
    );
  }

  return (
    <section className="mx-auto flex min-w-0 w-full max-w-[1500px] flex-col gap-5">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {rebuiltBuildId && (
        <Alert>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {t("rebuildStarted")}
            <Link
              className="font-medium underline underline-offset-4"
              href={`/dashboard/builds/${rebuiltBuildId}`}
            >
              {t("viewBuild")}
            </Link>
          </AlertDescription>
        </Alert>
      )}
      {build.error && (
        <Alert variant="destructive">
          <AlertDescription>
            {build.errorCode ? `${build.errorCode}: ` : ""}
            {build.error}
          </AlertDescription>
        </Alert>
      )}
      {build.warnings?.map((warning) => (
        <Alert key={warning}>
          <AlertDescription>{warning}</AlertDescription>
        </Alert>
      ))}
      {build.status === "QUEUED" && build.blockedReason && (
        <Alert>
          <AlertDescription>{build.blockedReason}</AlertDescription>
        </Alert>
      )}
      <div
        data-testid="build-summary"
        className={cn(
          "flex flex-wrap items-start justify-between gap-4",
          highlightColor && "rounded-lg border-l-4 px-4 py-3",
          highlightColor && worktreeHighlightBackgroundClasses[highlightColor],
          highlightColor && worktreeHighlightAccentClasses[highlightColor],
        )}
      >
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold">
              <BuildConfigurationLabel build={build} />
            </h1>
            <Badge variant={buildStatusVariant(build.status)}>
              {t(`statuses.${build.status}`)}
            </Badge>
            <Badge variant="outline">{t(`actions.${build.action}`)}</Badge>
            {build.platform && build.platform !== "IOS" && (
              <Badge variant="outline">{platformLabel(build.platform)}</Badge>
            )}
            {build.outOfDate && (
              <OutOfDateBadge
                buildId={build.id}
                onCompleted={async (rebuilt) => {
                  setRebuiltBuildId(rebuilt.id);
                  await load();
                }}
                onError={setError}
              />
            )}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {repository?.name ?? "—"}
          </p>
          <p className="mt-1 font-mono text-xs text-muted-foreground">
            {worktree?.branch ?? worktree?.folder ?? "—"} ·{" "}
            {build.destination.name}
          </p>
          <p className="mt-1 font-mono text-xs text-muted-foreground">
            {t("buildId")}: {build.id}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <RebuildButton
            buildId={build.id}
            onCompleted={async (rebuilt) => {
              setRebuiltBuildId(rebuilt.id);
              await load();
            }}
            onError={setError}
          />
          {["QUEUED", "PREPARING", "RUNNING"].includes(build.status) && (
            <Button
              disabled={busy}
              onClick={() => void cancel()}
              variant="destructive"
            >
              {busy ? <Spinner /> : <CircleStop />} {t("cancelBuild")}
            </Button>
          )}
          {build.status === "SUCCEEDED" && runnable && (
            <RunBuildControls
              buildId={build.id}
              destinationType={build.destinationType}
              onCompleted={load}
              onError={setError}
              preferredDestination={build.destination}
            />
          )}
          {installArtifact && (
            <IosInstallButton
              buildId={build.id}
              artifactId={installArtifact.id}
              metadata={installArtifact.metadata}
              publicOrigin={publicOrigin}
              size="default"
            />
          )}
          {apk && (
            <>
              <BuildArtifactDownload artifactId={apk.id} buildId={build.id}>
                {androidT("export")}
              </BuildArtifactDownload>
              {isInstallableApk(apk) && (
                <AndroidInstallButton
                  artifactId={apk.id}
                  buildId={build.id}
                  size="default"
                />
              )}
            </>
          )}
          {build.status === "SUCCEEDED" && archive && (
            <Button onClick={() => setExportOpen(true)} variant="outline">
              <Archive /> {t("exportArchive")}
            </Button>
          )}
          {!activeOperation &&
            testAction &&
            resultBundle &&
            testReport?.status !== "READY" && (
              <Button
                disabled={reportBusy !== null}
                onClick={() => void generateReport("TEST_RESULTS")}
                variant="outline"
              >
                {reportBusy === "TEST_RESULTS" ? <Spinner /> : <FileJson />}
                {testReport?.status === "FAILED"
                  ? t("retryParseTestResults")
                  : t("parseTestResultsAction")}
              </Button>
            )}
          {!activeOperation &&
            resultBundle &&
            coverageAvailable &&
            coverageReport?.status !== "READY" && (
              <Button
                disabled={reportBusy !== null}
                onClick={() => void generateReport("CODE_COVERAGE")}
                variant="outline"
              >
                {reportBusy === "CODE_COVERAGE" ? (
                  <Spinner />
                ) : (
                  <ChartNoAxesColumn />
                )}
                {coverageReport?.status === "FAILED"
                  ? t("retryCoverageReport")
                  : t("generateCoverageReport")}
              </Button>
            )}
          {coverageReport?.status === "READY" && (
            <Button asChild variant="outline">
              <Link href={`/dashboard/builds/${build.id}/coverage`}>
                <ChartNoAxesColumn /> {t("viewCoverageReport")}
              </Link>
            </Button>
          )}
          <Button
            disabled={
              busy || ["QUEUED", "PREPARING", "RUNNING"].includes(build.status)
            }
            onClick={() => setDeleteOpen(true)}
            variant="destructive"
          >
            <Trash2 /> {t("deleteBuild")}
          </Button>
        </div>
      </div>

      {testReport && <TestResultsCard buildId={buildId} report={testReport} />}

      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
        <div className="min-w-0 space-y-5">
          {olderLogError && (
            <div
              role="alert"
              className="flex items-center gap-3 text-sm text-destructive"
            >
              <span>{olderLogError}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void loadOlderLogs()}
                disabled={loadingOlderLogs}
              >
                {t("retryOlderLogs")}
              </Button>
            </div>
          )}
          <TerminalOutputCard
            onLoadOlder={hasOlderLogs ? () => void loadOlderLogs() : undefined}
            loadingOlder={loadingOlderLogs}
            loadingOlderLabel={t("loadingOlderLogs")}
            ariaLabel={t("logs")}
            collapseLabel={t("collapseLogs")}
            emptyText={t("noLogs")}
            entries={terminalEntries}
            expandLabel={t("expandLogs")}
            fitLabel={t("fitTerminal")}
            followLabel={t("followOutput")}
            key={buildId}
            nextMatchLabel={t("nextTerminalMatch")}
            onOpenChange={setLogsOpen}
            open={logsOpen}
            previousMatchLabel={t("previousTerminalMatch")}
            rawOutputHref={`/${locale}/dashboard/builds/${encodeURIComponent(buildId)}/output`}
            rawOutputLabel={t("viewRawOutput")}
            searchLabel={t("searchTerminal")}
            sourceKey={buildId}
            title={t("logs")}
          />
          <Card>
            <CardHeader>
              <CardTitle>{t("commandSummary")}</CardTitle>
              <CardAction>
                <Button
                  aria-label={
                    commandCopied ? t("commandCopied") : t("copyCommand")
                  }
                  onClick={() => void copyCommandSummary(build.commandSummary)}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  {commandCopied ? <Check /> : <Copy />}
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              <pre className="w-full min-w-0 max-w-full overflow-x-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                {build.commandSummary}
              </pre>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("scripts")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {build.scriptExecutions.length ? (
                build.scriptExecutions.map((execution) => (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2"
                    key={execution.id}
                  >
                    <div>
                      <p className="text-sm font-medium">
                        {execution.nameSnapshot} ·{" "}
                        {humanizeConstant(execution.phase)}
                      </p>
                      {execution.error && (
                        <p className="text-xs text-destructive">
                          {execution.error}
                        </p>
                      )}
                    </div>
                    <Badge
                      className={
                        execution.status === "RUNNING"
                          ? "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300"
                          : ["QUEUED", "PENDING"].includes(execution.status)
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                            : undefined
                      }
                      variant={
                        execution.status === "FAILED"
                          ? "destructive"
                          : execution.status === "SUCCEEDED"
                            ? "success"
                            : "secondary"
                      }
                    >
                      {humanizeConstant(execution.status)}
                    </Badge>
                  </div>
                ))
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t("noScriptExecutions")}
                </p>
              )}
            </CardContent>
          </Card>
        </div>
        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t("overview")}</CardTitle>
            </CardHeader>
            <CardContent>
              <DetailList className="gap-3">
                <Detail label={t("buildId")} value={build.id} mono />
                {build.platform === "ANDROID" ? (
                  <>
                    <Detail
                      label={androidT("projectPath")}
                      value={configuration?.projectPath ?? "—"}
                      mono
                    />
                    <Detail
                      label={androidT("module")}
                      value={configuration?.module ?? "—"}
                      mono
                    />
                    <Detail
                      label={androidT("variant")}
                      value={configuration?.variant ?? "—"}
                      mono
                    />
                  </>
                ) : (
                  <>
                    <Detail
                      label={t("scheme")}
                      value={configuration?.scheme ?? "—"}
                      mono
                    />
                    <Detail
                      label={t("configuration")}
                      value={configuration?.buildConfiguration ?? "—"}
                      mono
                    />
                    {build.destinationType !== "HOST" && (
                      <Detail
                        label={t("xcode")}
                        value={
                          xcode
                            ? `Xcode ${xcode.version} (${xcode.buildNumber}) · ${xcode.developerDir}`
                            : typeof configuration?.advancedSettings
                                  ?.xcodeDeveloperDir === "string"
                              ? configuration.advancedSettings.xcodeDeveloperDir
                              : t("xcodeAgentDefault")
                        }
                        mono
                      />
                    )}
                  </>
                )}
                <Detail
                  label={t("head")}
                  value={worktree?.headSha ?? "—"}
                  mono
                />
                <Detail
                  label={t("startedAt")}
                  value={<DateTime value={build.startedAt} />}
                />
                <Detail
                  label={t("finishedAt")}
                  value={<DateTime value={build.finishedAt} />}
                />
                <Detail
                  label={t("artifactDirectory")}
                  value={build.artifactDirectory}
                  mono
                />
              </DetailList>
            </CardContent>
          </Card>
          {build.platform !== "ANDROID" && (
            <AdvancedSettingsCard settings={configuration?.advancedSettings} />
          )}
          <Card>
            <CardHeader>
              <CardTitle>{t("artifacts")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {build.artifacts.length ? (
                build.artifacts.map((artifact) => {
                  const ipa = artifact.kind === "IPA";
                  const metadata = (artifact.metadata ?? {}) as Record<
                    string,
                    unknown
                  >;
                  return (
                    <div className="rounded-lg border p-2" key={artifact.id}>
                      <div className="flex items-center justify-between gap-2">
                        <Badge variant="outline">
                          {artifact.kind === "DSYMS"
                            ? t("dsymsArtifact")
                            : humanizeConstant(artifact.kind)}
                        </Badge>
                        <BuildArtifactDownload
                          buildId={build.id}
                          artifactId={artifact.id}
                        >
                          {ipa
                            ? t("downloadIpa")
                            : artifact.kind === "APK"
                              ? androidT("download")
                              : t("downloadArtifact")}
                        </BuildArtifactDownload>
                      </div>
                      <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
                        {artifact.relativePath}
                      </p>
                      {artifact.kind === "APK" && (
                        <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                          <dl className="space-y-1">
                            {typeof metadata.applicationId === "string" && (
                              <div className="flex justify-between gap-2">
                                <dt>{androidT("applicationId")}</dt>
                                <dd className="break-all font-mono">
                                  {metadata.applicationId}
                                </dd>
                              </div>
                            )}
                            {typeof metadata.versionName === "string" && (
                              <div className="flex justify-between gap-2">
                                <dt>{androidT("version")}</dt>
                                <dd className="font-mono">
                                  {metadata.versionName}
                                </dd>
                              </div>
                            )}
                          </dl>
                          {metadata.signed !== true && (
                            <p>{androidT("unsignedApk")}</p>
                          )}
                        </div>
                      )}
                      {artifact.kind === "DSYMS" && (
                        <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>
                            {t("dsymsArtifactCount", {
                              count:
                                typeof metadata.count === "number"
                                  ? metadata.count
                                  : 0,
                            })}
                          </span>
                          <Button asChild size="sm" variant="ghost">
                            <Link
                              href={`/debugging/crashes/dsyms?buildId=${encodeURIComponent(build.id)}`}
                            >
                              {t("viewDsyms")}
                            </Link>
                          </Button>
                        </div>
                      )}
                      {ipa && (
                        <>
                          <dl className="mt-2 space-y-1 text-xs text-muted-foreground">
                            {typeof metadata.bundleIdentifier === "string" && (
                              <div className="flex justify-between gap-2">
                                <dt>{t("ipaBundleIdentifier")}</dt>
                                <dd className="break-all font-mono">
                                  {metadata.bundleIdentifier}
                                </dd>
                              </div>
                            )}
                            {typeof metadata.bundleShortVersion ===
                              "string" && (
                              <div className="flex justify-between gap-2">
                                <dt>{t("ipaBundleVersion")}</dt>
                                <dd className="font-mono">
                                  {metadata.bundleShortVersion}
                                </dd>
                              </div>
                            )}
                          </dl>
                          <div className="mt-2 flex justify-end">
                            <IosInstallButton
                              artifactId={artifact.id}
                              buildId={build.id}
                              metadata={metadata}
                              publicOrigin={publicOrigin}
                            />
                          </div>
                        </>
                      )}
                    </div>
                  );
                })
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t("noArtifacts")}
                </p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("runsAndExports")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {build.deployments.map((deployment) => (
                <div className="rounded-lg border p-2" key={deployment.id}>
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-sm font-medium">
                      {deployment.destination.name}
                    </p>
                    <div className="flex flex-col items-end gap-1">
                      <Badge
                        variant={
                          deployment.status === "FAILED"
                            ? "destructive"
                            : deployment.status === "SUCCEEDED"
                              ? "success"
                              : "outline"
                        }
                      >
                        {humanizeConstant(deployment.status)}
                      </Badge>
                      <DateTime
                        className="text-xs text-muted-foreground"
                        value={
                          deployment.finishedAt ??
                          deployment.startedAt ??
                          deployment.createdAt
                        }
                      />
                    </div>
                  </div>
                  {deployment.error && (
                    <p className="mt-1 text-xs text-destructive">
                      {deployment.error}
                    </p>
                  )}
                  {deployment.targetAgent && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t("runningOnAgent", {
                        name: deployment.targetAgent.name,
                      })}
                    </p>
                  )}
                  {deployment.transfer?.uploadLength &&
                    ["UPLOADING", "READY", "DOWNLOADING"].includes(
                      deployment.transfer.status,
                    ) && (
                      <div className="mt-2 space-y-1">
                        <div className="flex justify-between text-xs text-muted-foreground">
                          <span>
                            {humanizeConstant(deployment.transfer.status)}
                          </span>
                          <span>
                            {Math.round(
                              transferProgressPercent(deployment.transfer),
                            )}
                            %
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full bg-primary transition-[width]"
                            style={{
                              width: `${transferProgressPercent(deployment.transfer)}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}
                  {deployment.transfer?.error && !deployment.error && (
                    <p className="mt-1 text-xs text-destructive">
                      {deployment.transfer.error}
                    </p>
                  )}
                </div>
              ))}
              {build.exports.map((entry) => (
                <div className="rounded-lg border p-2" key={entry.id}>
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-sm font-medium">{t("archiveExport")}</p>
                    <div className="flex flex-col items-end gap-1">
                      <Badge
                        variant={
                          entry.status === "FAILED"
                            ? "destructive"
                            : entry.status === "SUCCEEDED"
                              ? "success"
                              : "outline"
                        }
                      >
                        {humanizeConstant(entry.status)}
                      </Badge>
                      <DateTime
                        className="text-xs text-muted-foreground"
                        value={
                          entry.finishedAt ?? entry.startedAt ?? entry.createdAt
                        }
                      />
                    </div>
                  </div>
                  {entry.outputRelativePath && (
                    <p className="mt-1 font-mono text-xs">
                      {entry.outputRelativePath}
                    </p>
                  )}
                  {entry.error && (
                    <p className="mt-1 text-xs whitespace-pre-wrap text-destructive [overflow-wrap:anywhere]">
                      {entry.error}
                    </p>
                  )}
                </div>
              ))}
              {!build.deployments.length && !build.exports.length && (
                <p className="text-sm text-muted-foreground">
                  {t("noRunsOrExports")}
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      {build.platform !== "ANDROID" && (
        <ExportArchiveDialog
          buildId={build.id}
          platform={build.platform ?? undefined}
          onOpenChange={setExportOpen}
          onSaved={load}
          open={exportOpen}
        />
      )}
      <ConfirmationDialog
        actionLabel={t("deleteBuild")}
        cancelLabel={t("cancel")}
        description={t("deleteBuildDescription")}
        onConfirm={deleteBuild}
        onOpenChange={setDeleteOpen}
        open={deleteOpen}
        title={t("deleteBuildTitle")}
      />
    </section>
  );
}

function AdvancedSettingsCard({
  settings,
}: {
  settings: Record<string, unknown> | undefined;
}) {
  const t = useTranslations("builds");
  const labels: Record<string, string> = {
    packageResolution: t("packageResolution"),
    disablePackageRepositoryCache: t("disablePackageRepositoryCache"),
    signingStyle: t("signingStyle"),
    developmentTeam: t("developmentTeam"),
    codeSignIdentity: t("codeSignIdentity"),
    provisioningProfileSpecifier: t("provisioningProfileSpecifier"),
    productBundleIdentifier: t("productBundleIdentifier"),
    allowProvisioningUpdates: t("allowProvisioningUpdates"),
    allowProvisioningDeviceRegistration: t(
      "allowProvisioningDeviceRegistration",
    ),
    testPlan: t("testPlan"),
    codeCoverage: t("codeCoverage"),
    parseTestResults: t("parseTestResults"),
    parallelTesting: t("parallelTesting"),
    parallelTestingWorkers: t("parallelTestingWorkers"),
    collectDsyms: t("collectDsyms"),
    onlyTesting: t("onlyTesting"),
    skipTesting: t("skipTesting"),
    buildSettingOverrides: t("buildSettingOverrides"),
    priorBuildForTestingId: t("priorBuildForTesting"),
    priorTestProductsPath: t("priorTestProductsPath"),
    priorXctestrunPath: t("priorXctestrunPath"),
  };
  const known = new Set<string>(ADVANCED_SETTING_ORDER);
  const keys = settings
    ? [
        ...ADVANCED_SETTING_ORDER.filter((key) => Object.hasOwn(settings, key)),
        ...Object.keys(settings)
          .filter((key) => !known.has(key))
          .sort(),
      ].filter(
        (key) =>
          key !== "xcodeDeveloperDir" &&
          advancedSettingHasValue(key, settings[key]),
      )
    : [];
  if (!settings || !keys.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("advancedSettings")}</CardTitle>
      </CardHeader>
      <CardContent>
        <DetailList className="gap-3">
          {keys.map((key) => (
            <DetailItem
              key={key}
              label={labels[key] ?? humanizeIdentifier(key)}
            >
              <AdvancedSettingValue value={settings[key]} />
            </DetailItem>
          ))}
        </DetailList>
      </CardContent>
    </Card>
  );
}

function AdvancedSettingValue({ value }: { value: unknown }) {
  const t = useTranslations("builds");
  if (typeof value === "boolean") {
    return (
      <Badge variant={value ? "default" : "secondary"}>
        {t(value ? "settingsEnabled" : "settingsDisabled")}
      </Badge>
    );
  }
  if (value === null || value === undefined || value === "") return <>—</>;
  if (Array.isArray(value)) {
    return value.length ? (
      <span className="break-words font-mono">
        {value.map(String).join(", ")}
      </span>
    ) : (
      <>—</>
    );
  }
  if (typeof value === "object") {
    const serialized = JSON.stringify(value);
    return serialized && serialized !== "{}" ? (
      <span className="break-all font-mono">{serialized}</span>
    ) : (
      <>—</>
    );
  }
  if (typeof value === "string" && /^[A-Z][A-Z0-9_]*$/.test(value)) {
    return <>{humanizeConstant(value)}</>;
  }
  return <span className="break-words font-mono">{String(value)}</span>;
}

type TestCaseResult = {
  identifier?: unknown;
  name?: unknown;
  plan?: unknown;
  configuration?: unknown;
  bundle?: unknown;
  suite?: unknown;
  file?: unknown;
  filePath?: unknown;
  result?: unknown;
  durationSeconds?: unknown;
  tags?: unknown;
  details?: unknown;
};

type TestResultFilter = "ALL" | "PASSED" | "FAILED" | "SKIPPED";

type TestSuiteGroup = {
  key: string;
  name: string | null;
  bundle: string | null;
  plan: string | null;
  configuration: string | null;
  tests: TestCaseResult[];
};

function optionalTestString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function matchesTestFilter(
  test: TestCaseResult,
  filter: TestResultFilter,
): boolean {
  if (filter === "ALL") return true;
  return String(test.result ?? "unknown").toLocaleUpperCase() === filter;
}

function groupTestSuites(tests: TestCaseResult[]): TestSuiteGroup[] {
  const groups = new Map<string, TestSuiteGroup>();
  for (const test of tests) {
    const bundle = optionalTestString(test.bundle);
    const suite = optionalTestString(test.suite);
    const plan = optionalTestString(test.plan);
    const configuration = optionalTestString(test.configuration);
    const name = suite ?? bundle;
    const key = JSON.stringify([plan, configuration, bundle, name]);
    const group = groups.get(key) ?? {
      key,
      name,
      bundle,
      plan,
      configuration,
      tests: [],
    };
    group.tests.push(test);
    groups.set(key, group);
  }
  return [...groups.values()].sort((left, right) =>
    (left.name ?? "").localeCompare(right.name ?? "", undefined, {
      numeric: true,
      sensitivity: "base",
    }),
  );
}

function testFileName(test: TestCaseResult): string | null {
  const explicit = optionalTestString(test.file);
  if (explicit) return explicit;
  const suite = optionalTestString(test.suite);
  if (suite) return suite;
  return optionalTestString(test.identifier)?.split("/")[0] ?? null;
}

function TestResultsCard({
  buildId,
  report,
}: {
  buildId: string;
  report: BuildReport;
}) {
  const revision = JSON.stringify([report.id, report.updatedAt]);
  const [loaded, setLoaded] = useState<{
    revision: string;
    data: Record<string, unknown>;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reportData =
    report.data ?? (loaded?.revision === revision ? loaded.data : {});
  useEffect(() => {
    if (report.data || report.status !== "READY") return;
    let controller = new AbortController();
    let complete = false;
    const load = () => {
      if (complete) return;
      controller.abort();
      controller = new AbortController();
      const signal = controller.signal;
      void controlPlaneRequest<{
        build: {
          reports: Array<{ id: string; data: Record<string, unknown> }>;
        } | null;
      }>(
        `query BuildTestResults($id: ID!) { build(id: $id) { reports(kind: TEST_RESULTS) { id data } } }`,
        { id: buildId },
        { signal },
      )
        .then((data) => {
          if (!signal.aborted) {
            complete = true;
            setLoaded({
              revision,
              data:
                data.build?.reports.find((item) => item.id === report.id)
                  ?.data ?? {},
            });
            setLoadError(null);
          }
        })
        .catch((error: unknown) => {
          if (!signal.aborted)
            setLoadError(
              error instanceof Error ? error.message : String(error),
            );
        });
    };
    load();
    const recover = onControlPlaneRecovery(load);
    return () => {
      controller.abort();
      recover();
    };
  }, [buildId, report.data, report.id, report.status, revision]);
  const t = useTranslations("builds");
  const [filter, setFilter] = useState<TestResultFilter>("ALL");
  const tests = Array.isArray(reportData.tests)
    ? (reportData.tests as TestCaseResult[])
    : [];
  const devices = Array.isArray(reportData.devices)
    ? (reportData.devices as Array<Record<string, unknown>>)
    : [];
  const number = (key: string) =>
    typeof report.summary[key] === "number" ? Number(report.summary[key]) : 0;
  const suites = groupTestSuites(tests).filter((suite) =>
    suite.tests.some((test) => matchesTestFilter(test, filter)),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("testResults")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {loadError ? (
          <Alert variant="destructive">
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        ) : null}
        {report.status === "READY" &&
        !report.data &&
        loaded?.revision !== revision &&
        !loadError ? (
          <Spinner />
        ) : null}
        {report.status === "FAILED" ? (
          <Alert variant="destructive">
            <AlertDescription>
              {report.error ?? t("testResultsFailed")}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline">
                {t("testTotal", { count: number("total") })}
              </Badge>
              <Badge className="bg-emerald-600 text-white dark:bg-emerald-700">
                {t("testPassed", { count: number("passed") })}
              </Badge>
              <Badge variant={number("failed") ? "destructive" : "outline"}>
                {t("testFailed", { count: number("failed") })}
              </Badge>
              <Badge
                className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                variant="outline"
              >
                {t("testSkipped", { count: number("skipped") })}
              </Badge>
              {devices.map((device, index) => (
                <Badge key={index} variant="outline">
                  {String(device.deviceName ?? device.modelName ?? "Device")} ·{" "}
                  {String(device.osVersion ?? "—")}
                </Badge>
              ))}
            </div>
            <div className="overflow-x-auto pb-1">
              <Tabs
                onValueChange={(value) => setFilter(value as TestResultFilter)}
                value={filter}
              >
                <TabsList aria-label={t("testResultFilters")}>
                  <TabsTrigger value="ALL">
                    {t("testFilterAll", { count: tests.length })}
                  </TabsTrigger>
                  <TabsTrigger value="PASSED">
                    {t("testFilterPassed", { count: number("passed") })}
                  </TabsTrigger>
                  <TabsTrigger value="FAILED">
                    {t("testFilterFailed", { count: number("failed") })}
                  </TabsTrigger>
                  <TabsTrigger value="SKIPPED">
                    {t("testFilterSkipped", { count: number("skipped") })}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
            <div className="divide-y rounded-md border">
              {suites.map((suite) => (
                <TestSuiteResultGroup
                  filter={filter}
                  group={suite}
                  key={suite.key}
                />
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function TestSuiteResultGroup({
  filter,
  group,
}: {
  filter: TestResultFilter;
  group: TestSuiteGroup;
}) {
  const t = useTranslations("builds");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const suiteName = group.name ?? t("testsWithoutSuite");
  const passed = group.tests.filter((test) => test.result === "Passed").length;
  const passRate = group.tests.length ? passed / group.tests.length : 0;
  const formattedRate = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(passRate);
  const filteredTests = group.tests.filter((test) =>
    matchesTestFilter(test, filter),
  );
  const fileGroups = new Map<string, TestCaseResult[]>();
  for (const test of filteredTests) {
    const file = testFileName(test) ?? t("testsWithoutFile");
    fileGroups.set(file, [...(fileGroups.get(file) ?? []), test]);
  }
  const metadata = [group.bundle, group.configuration, group.plan]
    .filter(Boolean)
    .join(" · ");
  return (
    <div>
      <button
        aria-expanded={open}
        aria-label={t(open ? "collapseTestSuite" : "expandTestSuite", {
          suite: suiteName,
        })}
        className="flex min-h-8 w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-muted/40"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-xs">
          {suiteName}
        </span>
        {metadata && (
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
            {metadata}
          </span>
        )}
        <Badge
          className={
            passRate === 1
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : passRate >= 0.5
                ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                : ""
          }
          variant={passRate < 0.5 ? "destructive" : "outline"}
        >
          {t("testSuitePassed", {
            passed,
            total: group.tests.length,
            percent: formattedRate,
          })}
        </Badge>
      </button>
      {open && (
        <div className="border-t bg-muted/10 p-2">
          <div className="divide-y rounded-md border bg-background">
            {[...fileGroups.entries()]
              .sort(([left], [right]) =>
                left.localeCompare(right, locale, {
                  numeric: true,
                  sensitivity: "base",
                }),
              )
              .map(([file, fileTests]) => (
                <TestFileResultGroup file={file} key={file} tests={fileTests} />
              ))}
          </div>
        </div>
      )}
    </div>
  );
}

function TestFileResultGroup({
  file,
  tests,
}: {
  file: string;
  tests: TestCaseResult[];
}) {
  const t = useTranslations("builds");
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        aria-expanded={open}
        aria-label={t(open ? "collapseTestFile" : "expandTestFile", { file })}
        className="flex min-h-8 w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-muted/40"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" />
        )}
        <span
          className="min-w-0 flex-1 truncate font-mono text-xs"
          title={file}
        >
          {file}
        </span>
        <Badge variant="outline">
          {t("testTotal", { count: tests.length })}
        </Badge>
      </button>
      {open && (
        <div className="border-t overflow-auto">
          <Table aria-label={file} className="min-w-[38rem] text-xs">
            <TableHeader>
              <TableRow>
                <TableHead className="h-8 px-2">{t("testStatus")}</TableHead>
                <TableHead className="h-8 px-2">{t("testName")}</TableHead>
                <TableHead className="h-8 px-2 text-right">
                  {t("testDuration")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tests.map((test, index) => {
                const details = Array.isArray(test.details)
                  ? test.details.filter(
                      (value): value is string => typeof value === "string",
                    )
                  : [];
                const tags = Array.isArray(test.tags)
                  ? test.tags.filter(
                      (value): value is string => typeof value === "string",
                    )
                  : [];
                const name = String(test.name ?? "—");
                const identifier = optionalTestString(test.identifier);
                return (
                  <TableRow key={`${identifier ?? name}:${index}`}>
                    <TableCell className="px-2 py-1.5">
                      <TestResultBadge
                        result={String(test.result ?? "unknown")}
                      />
                    </TableCell>
                    <TableCell className="max-w-xl px-2 py-1.5 whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-medium">{name}</span>
                        {tags.map((tag) => (
                          <Badge key={tag} variant="outline">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                      {identifier && identifier !== name && (
                        <p
                          className="truncate font-mono text-muted-foreground"
                          title={identifier}
                        >
                          {identifier}
                        </p>
                      )}
                      {details.map((detail, detailIndex) => (
                        <p className="mt-1 text-destructive" key={detailIndex}>
                          {detail}
                        </p>
                      ))}
                    </TableCell>
                    <TableCell className="px-2 py-1.5 text-right tabular-nums">
                      {typeof test.durationSeconds === "number"
                        ? `${test.durationSeconds.toFixed(3)}s`
                        : "—"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function TestResultBadge({ result }: { result: string }) {
  const normalized = result.toLocaleLowerCase();
  const className =
    normalized === "passed"
      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : normalized === "skipped"
        ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
        : normalized === "expected failure"
          ? "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300"
          : "";
  return (
    <Badge
      className={className}
      variant={normalized === "failed" ? "destructive" : "outline"}
    >
      {result}
    </Badge>
  );
}

function Detail({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <DetailItem label={label} mono={mono}>
      {value}
    </DetailItem>
  );
}
