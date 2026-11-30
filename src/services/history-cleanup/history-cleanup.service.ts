import { createHmac, timingSafeEqual } from "node:crypto";
import { getAppSecrets } from "@/lib/app-secret";
import { GraphQLError } from "graphql";
import type { BuildsService } from "@/services/builds/builds.service";
import type { CrashesService } from "@/services/crashes/crashes.service";
import type { RunsService } from "@/services/runs/runs.service";
import { stableJson } from "@/services/telemetry/fields";
import type { TelemetryService } from "@/services/telemetry/telemetry.service";
import type { DeleteOlderThanInput } from "./candidates";

type Services = {
  builds: Pick<BuildsService, "deleteBuilds">;
  crashes: Pick<CrashesService, "deleteDsyms" | "deleteCrashReports">;
  runs: Pick<RunsService, "deleteRunsWithOutcome">;
  telemetry: Pick<TelemetryService, "clearSelected">;
};

export type PreviewOptions = {
  previewToken?: string | null;
  offset?: number | null;
  first?: number | null;
};

function stalePreview() {
  return new GraphQLError(
    "The deletion preview changed. Preview the records again.",
    {
      extensions: { code: "STALE_PREVIEW" },
    },
  );
}

function cutoffFor(
  input: DeleteOlderThanInput,
  token: string | null | undefined,
) {
  if (!Number.isInteger(input.days) || input.days < 1)
    throw new Error("Days must be a positive whole number");
  const latest = Date.now() - input.days * 86_400_000;
  if (!Number.isFinite(new Date(latest).getTime()))
    throw new Error("The number of days exceeds the supported date range");
  if (token == null) return new Date(latest);
  const match = /^(-?\d{1,16})\.[a-f0-9]{64}$/.exec(token);
  const timestamp = match ? Number(match[1]) : NaN;
  if (
    String(timestamp) !== match?.[1] ||
    !Number.isFinite(new Date(timestamp).getTime()) ||
    timestamp > latest
  )
    throw stalePreview();
  return new Date(timestamp);
}

async function review(
  input: DeleteOlderThanInput,
  options: PreviewOptions,
  confirmedIds?: string[],
) {
  const offset = options.offset ?? 0;
  const first = options.first ?? 25;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(first) ||
    first < 1 ||
    first > 100
  ) {
    throw new Error("Use a non-negative offset and a page size from 1 to 100");
  }
  const cutoff = cutoffFor(input, options.previewToken);
  const hash = createHmac(
    "sha256",
    getAppSecrets().historyCleanupSecret,
  ).update(stableJson([input, cutoff.toISOString()]));
  const items: Array<{ id: string; label: string; timestamp: string }> = [];
  let totalCount = 0;
  let excludedCount = 0;
  let analyticsCount = 0;
  let consoleCount = 0;

  // Domains register their control-plane services during server initialization.
  // Load their list predicates after the schema itself has finished loading.
  const { visitOlderCandidates } = await import("./candidates");
  await visitOlderCandidates(
    input,
    cutoff,
    ({ id, label, timestamp, excluded, source }) => {
      if (excluded) {
        excludedCount += 1;
        return;
      }
      // Stable order and length-delimited JSON distinguish equal-sized sets, even if
      // late telemetry arrives with an old event timestamp.
      hash.update(JSON.stringify([id, timestamp, label, source]));
      if (totalCount >= offset && items.length < first)
        items.push({ id, label, timestamp });
      if (source === "CONSOLE") consoleCount += 1;
      if (source === "ANALYTICS") analyticsCount += 1;
      confirmedIds?.push(id);
      totalCount += 1;
    },
  );
  const token = `${cutoff.getTime()}.${hash.digest("hex")}`;
  if (
    options.previewToken != null &&
    (options.previewToken.length !== token.length ||
      !timingSafeEqual(Buffer.from(options.previewToken), Buffer.from(token)))
  )
    throw stalePreview();
  return {
    token,
    cutoff: cutoff.toISOString(),
    totalCount,
    excludedCount,
    analyticsCount,
    consoleCount,
    items,
  };
}

export class HistoryCleanupService {
  constructor(private readonly services: Services) {}

  preview(input: DeleteOlderThanInput, options: PreviewOptions = {}) {
    return review(input, options);
  }

  async delete(input: DeleteOlderThanInput, previewToken: string) {
    if (!previewToken) throw stalePreview();
    const ids: string[] = [];
    await review(input, { previewToken, first: 1 }, ids);
    const result = {
      deletedCount: 0,
      queuedCount: 0,
      failedCount: 0,
      error: null as string | null,
    };
    // File and native deletion have per-record side effects. Isolating each one
    // gives an accurate partial outcome if a particular file or agent fails.
    const telemetry = ["CONSOLE_LOGS", "ANALYTICS_EVENTS", "UNIFIED"].includes(
      input.resource,
    );
    const batchSize = telemetry ? 500 : 1;
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize);
      try {
        let deleted = 0;
        let queued = 0;
        switch (input.resource) {
          case "BUILDS":
            deleted = await this.services.builds.deleteBuilds(batch, true);
            break;
          case "CRASHES":
            deleted = await this.services.crashes.deleteCrashReports(batch);
            break;
          case "DSYMS":
            deleted = await this.services.crashes.deleteDsyms(batch);
            break;
          case "SESSIONS":
          case "PLANS": {
            const runs = await this.services.runs.deleteRunsWithOutcome(
              batch,
              true,
            );
            deleted = runs.deletedCount;
            queued = runs.queuedCount;
            break;
          }
          default:
            deleted = await this.services.telemetry.clearSelected({
              ids: batch,
            });
        }
        result.deletedCount += deleted;
        result.queuedCount += queued;
        if (deleted + queued < batch.length) {
          result.failedCount += batch.length - deleted - queued;
          result.error ??=
            "Some reviewed records disappeared or became ineligible during deletion.";
        }
      } catch (error) {
        result.failedCount += batch.length;
        result.error ??= error instanceof Error ? error.message : String(error);
      }
    }
    return result;
  }
}
