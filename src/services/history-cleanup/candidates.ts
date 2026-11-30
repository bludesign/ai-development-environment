import { getPrismaClient } from "@/data/prisma-client";
import {
  ACTIVE_BUILD_STATUSES,
  activeBuildDeployment,
  activeBuildExport,
  buildHistoryWhere,
  type BuildHistoryFilter,
} from "@/services/builds/builds.service";
import {
  crashReportWhere,
  dsymWhere,
  type CrashReportFilter,
  type DsymFilter,
} from "@/services/crashes/crashes.service";
import {
  pendingNativeDeletion,
  runListWhere,
  runsWithRetainedExecutions,
  TERMINAL_STATUSES,
  type RunListFilter,
} from "@/services/runs/runs.service";
import {
  matchesTelemetryQuery,
  sourcesForView,
  validateTelemetryQuery,
} from "@/services/telemetry/matching";
import { viewEntry } from "@/services/telemetry/telemetry.service";
import type {
  TelemetryQueryInput,
  TelemetryView,
} from "@/services/telemetry/types";

export type OlderThanResource =
  | "BUILDS"
  | "CONSOLE_LOGS"
  | "ANALYTICS_EVENTS"
  | "UNIFIED"
  | "CRASHES"
  | "DSYMS"
  | "SESSIONS"
  | "PLANS";
export type DeleteOlderThanInput = {
  resource: OlderThanResource;
  days: number;
  builds?: BuildHistoryFilter | null;
  runs?: Omit<RunListFilter, "kind"> | null;
  crashes?: CrashReportFilter | null;
  dsyms?: DsymFilter | null;
  telemetry?: TelemetryQueryInput | null;
};

type Candidate = {
  id: string;
  timestamp: string;
  label: string;
  excluded?: boolean;
  source?: string;
};
type Position = { id: string; time: Date };
const PAGE_SIZE = 500;
const createdOrder = [{ createdAt: "asc" }, { id: "asc" }] as const;

function windowWhere(
  field: "createdAt" | "clientTime",
  cutoff: Date,
  after: Position | null,
) {
  return {
    [field]: { lt: cutoff },
    ...(after
      ? {
          OR: [
            { [field]: { gt: after.time } },
            { [field]: after.time, id: { gt: after.id } },
          ],
        }
      : {}),
  };
}

/** Advance by the last database row even when the whole page fails an in-memory filter. */
async function scan<Row extends { id: string }>(
  read: (after: Position | null) => Promise<Row[]>,
  time: (row: Row) => Date,
  project: (row: Row) => Omit<Candidate, "id" | "timestamp"> | null,
  visit: (candidate: Candidate) => void,
) {
  let after: Position | null = null;
  while (true) {
    const rows: Row[] = await read(after);
    for (const row of rows) {
      const details = project(row);
      if (details)
        visit({
          ...details,
          label: details.label.slice(0, 200),
          id: row.id,
          timestamp: time(row).toISOString(),
        });
    }
    if (rows.length < PAGE_SIZE) return;
    const last = rows[rows.length - 1]!;
    after = { id: last.id, time: time(last) };
  }
}

function buildSnapshot(value: string): {
  repository?: { name?: string };
  worktree?: { branch?: string };
  configuration?: { name?: string };
} {
  try {
    return JSON.parse(value) ?? {};
  } catch {
    return {};
  }
}

const resources = {
  BUILDS: "builds",
  CRASHES: "crashes",
  DSYMS: "dsyms",
  SESSIONS: "runs",
  PLANS: "runs",
  CONSOLE_LOGS: "telemetry",
  ANALYTICS_EVENTS: "telemetry",
  UNIFIED: "telemetry",
} as const;
const telemetryViews = {
  CONSOLE_LOGS: "CONSOLE",
  ANALYTICS_EVENTS: "ANALYTICS",
  UNIFIED: "UNIFIED",
} as const;

export async function visitOlderCandidates(
  input: DeleteOlderThanInput,
  cutoff: Date,
  visit: (candidate: Candidate) => void,
) {
  const filterName = resources[input.resource];
  for (const name of [
    "builds",
    "crashes",
    "dsyms",
    "runs",
    "telemetry",
  ] as const) {
    if (input[name] != null && name !== filterName)
      throw new Error(`Unexpected ${name} filters for ${input.resource}`);
  }
  const db = await getPrismaClient();
  switch (input.resource) {
    case "BUILDS": {
      const filter = input.builds ?? {};
      return scan(
        (after) =>
          db.build.findMany({
            where: {
              AND: [
                buildHistoryWhere(filter),
                windowWhere("createdAt", cutoff, after),
              ],
            },
            orderBy: [...createdOrder],
            take: PAGE_SIZE,
            select: {
              id: true,
              createdAt: true,
              snapshotJson: true,
              action: true,
              status: true,
              _count: {
                select: {
                  deployments: { where: activeBuildDeployment },
                  exports: { where: activeBuildExport },
                },
              },
            },
          }),
        (row) => row.createdAt,
        (row) => {
          const snapshot = buildSnapshot(row.snapshotJson);
          if (filter.branch && filter.branch !== snapshot.worktree?.branch)
            return null;
          return {
            label: [
              snapshot.repository?.name,
              snapshot.worktree?.branch,
              snapshot.configuration?.name,
              row.action,
            ]
              .filter(Boolean)
              .join(" · "),
            excluded:
              ACTIVE_BUILD_STATUSES.includes(row.status) ||
              Boolean(row._count.deployments || row._count.exports),
          };
        },
        visit,
      );
    }
    case "SESSIONS":
    case "PLANS": {
      if (
        input.runs?.archive &&
        !["ACTIVE", "ARCHIVED", "ALL"].includes(input.runs.archive)
      )
        throw new Error("Unknown run archive filter");
      const kind = input.resource === "PLANS" ? "PLAN" : "SESSION";
      const where = runListWhere({ ...input.runs, kind });
      return scan(
        async (after) => {
          const rows = await db.agentRun.findMany({
            where: { AND: [where, windowWhere("createdAt", cutoff, after)] },
            orderBy: [...createdOrder],
            take: PAGE_SIZE,
            select: {
              id: true,
              createdAt: true,
              displayNumber: true,
              status: true,
              repositoryName: true,
              branch: true,
              _count: {
                select: { commands: { where: pendingNativeDeletion } },
              },
            },
          });
          const retained = await runsWithRetainedExecutions(
            db,
            rows.map((row) => row.id),
          );
          return rows.map((row) => ({
            ...row,
            retainedExecution: retained.has(row.id),
          }));
        },
        (row) => row.createdAt,
        (row) => ({
          label: [`#${row.displayNumber}`, row.repositoryName, row.branch]
            .filter(Boolean)
            .join(" · "),
          excluded:
            !TERMINAL_STATUSES.has(row.status) ||
            row._count.commands > 0 ||
            row.retainedExecution,
        }),
        visit,
      );
    }
    case "CRASHES": {
      const where = crashReportWhere(input.crashes ?? {});
      return scan(
        (after) =>
          db.crashReport.findMany({
            where: { AND: [where, windowWhere("createdAt", cutoff, after)] },
            orderBy: [...createdOrder],
            take: PAGE_SIZE,
            select: {
              id: true,
              createdAt: true,
              signatureTitle: true,
              appName: true,
              filename: true,
            },
          }),
        (row) => row.createdAt,
        (row) => ({
          label: [row.appName, row.signatureTitle || row.filename]
            .filter(Boolean)
            .join(" · "),
        }),
        visit,
      );
    }
    case "DSYMS": {
      const where = dsymWhere(input.dsyms ?? {});
      return scan(
        (after) =>
          db.dsym.findMany({
            where: {
              AND: [where, { upload: { createdAt: { lt: cutoff } } }],
              ...(after && {
                OR: [
                  { upload: { createdAt: { gt: after.time } } },
                  { upload: { createdAt: after.time }, id: { gt: after.id } },
                ],
              }),
            },
            orderBy: [{ upload: { createdAt: "asc" } }, { id: "asc" }],
            take: PAGE_SIZE,
            select: {
              id: true,
              upload: { select: { createdAt: true } },
              bundleName: true,
              shortVersion: true,
              bundleVersion: true,
            },
          }),
        (row) => row.upload.createdAt,
        (row) => ({
          label: [row.bundleName, row.shortVersion, row.bundleVersion]
            .filter(Boolean)
            .join(" · "),
        }),
        visit,
      );
    }
    case "ANALYTICS_EVENTS":
    case "CONSOLE_LOGS":
    case "UNIFIED": {
      const view: TelemetryView = telemetryViews[input.resource];
      const query = input.telemetry ?? { view };
      if (query.view !== view)
        throw new Error(
          "Telemetry filter view does not match the selected resource",
        );
      validateTelemetryQuery(query);
      const filtered = Boolean(
        query.search ||
        query.advancedFilter?.conditions.length ||
        Object.values(query.quickFilters ?? {}).some((values) => values.length),
      );
      return scan(
        (after) =>
          db.telemetryEntry.findMany({
            where: {
              entryType: { in: sourcesForView(view) },
              ...windowWhere("clientTime", cutoff, after),
            },
            orderBy: [{ clientTime: "asc" }, { id: "asc" }],
            take: PAGE_SIZE,
          }),
        (row) => row.clientTime,
        (row) =>
          filtered && !matchesTelemetryQuery(viewEntry(row), query)
            ? null
            : {
                label: row.message || row.eventName || row.id,
                source: row.entryType,
              },
        visit,
      );
    }
  }
}
