"use client";

import { CircleStop, FilePenLine, RotateCcw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { controlPlaneRequest } from "@/lib/control-plane-client";
import { mapIntegrationRequests } from "@/services/integration-request";
import type { GitLabPipelineView } from "@/services/gitlab";
import { GitLabPipelinesTable, pipelineKey } from "./pipelines-table";

type Capabilities = { canRetry: boolean; canCancel: boolean };
type Outcome = "accepted" | "skipped" | "failed" | "partial" | "uncertain";
type Result = {
  pipeline: GitLabPipelineView;
  outcome: Outcome;
  message?: string;
};
type Action = "RETRY" | "CANCEL";
const revision = (row: GitLabPipelineView) =>
  `${pipelineKey(row)}:${row.status}:${row.updatedAt}`;

async function execute(
  pipeline: GitLabPipelineView,
  action: Action,
): Promise<Result> {
  try {
    const {
      runGitLabPipelineAction: { execution, skipped },
    } = await controlPlaneRequest<{
      runGitLabPipelineAction: {
        skipped: boolean;
        execution: { status: string; message: string | null } | null;
      };
    }>(
      `mutation GitLabBulkPipelineAction($projectId: ID!, $pipelineId: ID!, $action: ExternalPipelineAction!) {
      runGitLabPipelineAction(projectId: $projectId, pipelineId: $pipelineId, action: $action, skipIneligible: true) {
        skipped execution {status message}
      }
    }`,
      { projectId: pipeline.projectId, pipelineId: pipeline.id, action },
    );
    const outcome: Outcome = skipped
      ? "skipped"
      : execution?.status === "FAILED"
        ? "failed"
        : execution?.status === "PARTIAL"
          ? "partial"
          : execution === null || execution.status === "ACCEPTED"
            ? "accepted"
            : "uncertain";
    return { pipeline, outcome, message: execution?.message ?? undefined };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A lost response doesn't tell us whether the provider received the action.
    const unknown =
      error instanceof TypeError ||
      /timed? ?out|network|HTTP 50[234]/i.test(message);
    return { pipeline, outcome: unknown ? "uncertain" : "failed", message };
  }
}

export function EditableGitLabPipelines({
  pipelines,
  disabled,
  perform,
  onChanged,
  pollIntervalSeconds,
}: {
  pipelines: GitLabPipelineView[];
  disabled: boolean;
  perform: (request: () => Promise<unknown>) => Promise<void>;
  onChanged: () => Promise<void>;
  pollIntervalSeconds: number;
}) {
  const t = useTranslations("gitlabPages");
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [results, setResults] = useState<Result[]>([]);
  const [pending, setPending] = useState<Action | null>(null);
  const [checked, setChecked] = useState(
    new Map<string, Capabilities | null>(),
  );
  const targets = useMemo(
    () => pipelines.filter((row) => selected.has(pipelineKey(row))),
    [pipelines, selected],
  );

  // A live refresh can remove a selected row. Never transfer selection to a
  // different row at the same position, or reselect a row that later returns.
  if (targets.length < selected.size)
    setSelected(new Set(targets.map(pipelineKey)));

  // Check only the selection. The provider reads job data for each capability
  // query, so keep concurrency low and retain answers for unchanged rows.
  // Keep the queue stable across polling responses. Commit each small batch
  // before starting the next one so a changed selection cannot discard work.
  const batch = JSON.stringify(
    targets
      .filter((row) => !checked.has(revision(row)))
      .slice(0, 9)
      .map((row) => ({
        projectId: row.projectId,
        pipelineId: row.id,
        key: revision(row),
      })),
  );
  const checking = batch !== "[]";
  useEffect(() => {
    if (!checking || pending) return;
    const rows: { projectId: string; pipelineId: string; key: string }[] =
      JSON.parse(batch);
    const controller = new AbortController();
    const { signal } = controller;
    void mapIntegrationRequests(
      rows,
      async ({ projectId, pipelineId }) => {
        if (signal.aborted) return;
        try {
          const { gitlabPipeline } = await controlPlaneRequest<{
            gitlabPipeline: Capabilities;
          }>(
            `query GitLabPipelineEligibility($projectId: ID!, $pipelineId: ID!) {
            gitlabPipeline(projectId: $projectId, pipelineId: $pipelineId) { canRetry canCancel }
          }`,
            { projectId, pipelineId },
            { signal },
          );
          return gitlabPipeline;
        } catch {
          return null;
        }
      },
      3,
    ).then((answers) => {
      if (signal.aborted) return;
      setChecked((current) => {
        const next = new Map(current);
        rows.forEach(({ key }, index) => next.set(key, answers[index] ?? null));
        return next;
      });
    });
    return () => controller.abort();
  }, [batch, checking, pending]);

  const eligible = (row: GitLabPipelineView, action: Action) =>
    checked.get(revision(row))?.[action === "RETRY" ? "canRetry" : "canCancel"];
  const unavailable = targets.filter(
    (row) => checked.get(revision(row)) === null,
  ).length;
  const changeSelection = (next: Set<string>) => {
    setSelected(next);
    setResults([]);
    setChecked(
      (current) =>
        new Map(
          targets
            .filter(
              (row) => next.has(pipelineKey(row)) && current.has(revision(row)),
            )
            .map((row) => [revision(row), current.get(revision(row)) ?? null]),
        ),
    );
  };
  const submit = (action: Action) => {
    if (disabled || pending || checking) return;
    const eligibleRows = targets.filter((row) => eligible(row, action));
    if (!eligibleRows.length) return;
    const skipped: Result[] = targets
      .filter((row) => !eligible(row, action))
      .map((pipeline) => ({ pipeline, outcome: "skipped" }));
    void perform(async () => {
      setPending(action);
      try {
        const completed = await mapIntegrationRequests(
          eligibleRows,
          (row) => execute(row, action),
          3,
        );
        setResults([...completed, ...skipped]);
        setSelected(new Set());
        setChecked(new Map());
      } finally {
        setPending(null);
      }
    });
  };

  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || (!editing && !pipelines.length)}
          onClick={() => {
            setEditing(!editing);
            changeSelection(new Set());
          }}
        >
          <FilePenLine />
          {t(editing ? "done" : "edit")}
        </Button>
        {editing && targets.length > 0 && (
          <>
            <span
              className="mr-auto text-sm text-muted-foreground"
              role="status"
            >
              {t("selectedPipelines", { count: targets.length })}
              {checking && <> · {t("checkingActions")}</>}
              {unavailable > 0 && (
                <> · {t("uncheckedPipelines", { count: unavailable })}</>
              )}
            </span>
            {(["RETRY", "CANCEL"] as const).map((action) => {
              const count = targets.filter((row) =>
                eligible(row, action),
              ).length;
              return (
                <Button
                  key={action}
                  size="sm"
                  variant="outline"
                  disabled={disabled || !!pending || !count || checking}
                  onClick={() => submit(action)}
                >
                  {pending === action ? (
                    <Spinner />
                  ) : action === "RETRY" ? (
                    <RotateCcw />
                  ) : (
                    <CircleStop />
                  )}
                  {t(action === "RETRY" ? "retry" : "cancel")} ({count})
                </Button>
              );
            })}
          </>
        )}
      </div>
      {results.length > 0 && (
        <Alert
          className="rounded-none border-x-0 border-t-0"
          variant={
            results.some(
              (result) => !["accepted", "skipped"].includes(result.outcome),
            )
              ? "destructive"
              : "default"
          }
        >
          <AlertDescription>
            <span>
              {(
                [
                  "accepted",
                  "skipped",
                  "failed",
                  "partial",
                  "uncertain",
                ] as const
              )
                .flatMap((outcome) => {
                  const count = results.filter(
                    (result) => result.outcome === outcome,
                  ).length;
                  return count ? [t(`batch.${outcome}`, { count })] : [];
                })
                .join(" · ")}
            </span>
            {results.some((row) => row.outcome !== "accepted") && (
              <details>
                <summary className="cursor-pointer">
                  {t("batch.details")}
                </summary>
                <ul className="max-h-48 overflow-y-auto">
                  {results
                    .filter((row) => row.outcome !== "accepted")
                    .map(({ pipeline, outcome, message }) => (
                      <li key={pipelineKey(pipeline)}>
                        <a
                          className="underline"
                          target="_blank"
                          rel="noreferrer"
                          href={pipeline.webUrl}
                        >
                          #{pipeline.iid ?? pipeline.id} ·{" "}
                          {pipeline.branch || pipeline.ref}
                        </a>
                        {" · "}
                        {t(`batch.${outcome}`, { count: 1 })}
                        {message && ` · ${message}`}
                      </li>
                    ))}
                </ul>
              </details>
            )}
          </AlertDescription>
        </Alert>
      )}
      <GitLabPipelinesTable
        pipelines={pipelines}
        onChanged={onChanged}
        pollIntervalSeconds={pollIntervalSeconds}
        selection={
          editing
            ? {
                selected,
                onChange: changeSelection,
                disabled: disabled || !!pending,
              }
            : undefined
        }
      />
    </Card>
  );
}
