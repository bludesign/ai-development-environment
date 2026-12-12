import { getPrismaClient } from "@/data/prisma-client";
import type { ServerServices } from "@/services/server-services";
import {
  display,
  parts,
  requireCurrent,
  type Action,
  type Prepared,
} from "./contract";

export async function prepareCI(
  input: Action,
  services: ServerServices,
  ip: string | null,
): Promise<Prepared> {
  const { action, target } = input;
  const retryJob = action === "retryCIJob";
  const cancel = action === "cancelCI";
  const verb = cancel ? "Cancel" : "Retry";
  if (target.startsWith("github-")) {
    const api = services.gitHubService;
    const audit = { actor: "control-plane" as const, ipAddress: ip };
    const [repository, reference, job] = retryJob
      ? parts(target, "github-job", 3)
      : parts(target, "github-run", 2);
    // A GitHub suite uses a provider node ID. Cancellation uses a local codebase repository ID.
    const record = retryJob
      ? await (
          await getPrismaClient()
        ).gitHubPipelineRecord.findFirst({
          where: {
            checkSuiteId: reference,
            isCurrent: true,
            snapshot: { repositoryGithubId: repository },
          },
          select: {
            workflowRunId: true,
            snapshot: { select: { repositoryNameWithOwner: true } },
          },
        })
      : null;
    const runId = retryJob ? record?.workflowRunId : reference;
    const codebaseId = record
      ? (
          await (
            await getPrismaClient()
          ).codebaseRepository.findUnique({
            where: {
              canonicalOrigin:
                "github.com/" +
                record.snapshot.repositoryNameWithOwner.toLowerCase(),
            },
            select: { id: true },
          })
        )?.id
      : repository;
    requireCurrent(
      runId && codebaseId && (await api.autoRetryCredentialsReady()),
    );
    const run = await api.currentWorkflowRun(codebaseId, runId);
    requireCurrent(run.id === runId && run.codebaseRepositoryId === codebaseId);
    const summary =
      verb +
      " GitHub Actions " +
      display(run.repository) +
      " #" +
      run.runNumber +
      " attempt " +
      run.runAttempt;
    if (cancel) {
      requireCurrent(
        [
          "IN_PROGRESS",
          "QUEUED",
          "PENDING",
          "EXPECTED",
          "ACTION_REQUIRED",
        ].includes(run.status),
      );
      return {
        summary: summary + "?",
        state: run,
        perform: async () => ({
          status: (await api.cancelActionsWorkflowRun(
            codebaseId,
            runId,
            false,
            "ACTIONS_PAGE",
            audit,
          ))
            ? "submitted"
            : "unchanged",
        }),
      };
    }
    const suite = run.checkSuiteId;
    const failures = ["FAILURE", "TIMED_OUT", "ERROR", "STARTUP_FAILURE"];
    requireCurrent(suite && failures.includes(run.status));
    if (retryJob) {
      requireCurrent(
        run.repositoryGithubId === repository && suite === reference,
      );
      const item = (await api.actionsWorkflowJobs(codebaseId, runId)).find(
        (row) => row.id === job,
      );
      requireCurrent(
        item?.canRetry &&
          failures.includes(item.status) &&
          (!item.runAttempt || item.runAttempt === run.runAttempt),
      );
      return {
        summary: summary + ", job " + display(item.name) + "?",
        state: [run, item.id, item.status],
        perform: async () => ({
          status: (await api.retryWorkflowJob(
            repository,
            suite,
            job,
            "ACTIONS_PAGE",
            audit,
          ))
            ? "submitted"
            : "unchanged",
        }),
      };
    }
    return {
      summary: summary + "?",
      state: run,
      perform: async () => {
        await api.retryPipeline(
          run.repositoryGithubId,
          suite,
          "ACTIONS_PAGE",
          audit,
        );
        return { status: "submitted" };
      },
    };
  }

  const [project, id, job] = retryJob
    ? parts(target, "gitlab-job", 3)
    : parts(target, "gitlab-pipeline", 2);
  const api = services.gitLabService;
  const pipeline = await api.pipeline(project, id, true);
  requireCurrent(pipeline.id === id && pipeline.projectId === project);
  const jobs = (await api.pipelineJobs(project, id, true, pipeline)).filter(
    (row) => !row.retried && (!job || row.id === job),
  );
  const active = [
    "CREATED",
    "PREPARING",
    "PENDING",
    "RUNNING",
    "WAITING_FOR_RESOURCE",
    "WAITING_FOR_CALLBACK",
    "SCHEDULED",
  ];
  const selected = jobs.filter((item) =>
    cancel
      ? item.kind === "EXTERNAL"
        ? item.canCancel
        : active.includes(item.status)
      : item.status === "FAILED" && item.canRetry !== false,
  );
  requireCurrent(
    selected.length && (retryJob || cancel || pipeline.status === "FAILED"),
  );
  const operation = cancel ? "CANCEL" : "RETRY";
  const external = selected.filter((item) => item.kind === "EXTERNAL");
  const externalRevision = external.length
    ? await api.externalPipelineActionRevision(project, operation, external)
    : null;
  const state = [
    pipeline.sha,
    pipeline.updatedAt,
    pipeline.status,
    externalRevision,
    jobs.map((item) => [
      item.id,
      item.status,
      item.kind,
      item.canCancel,
      item.canRetry,
    ]),
  ];
  const includesCanceled =
    !job &&
    !cancel &&
    jobs.some((item) => item.kind !== "EXTERNAL" && item.status === "CANCELED");
  const summary =
    verb +
    " GitLab " +
    display(project) +
    " pipeline #" +
    display(id) +
    (job ? ", job " + display(selected[0].name) : "") +
    (external.length ? " including configured external actions" : "") +
    (includesCanceled ? " and canceled native jobs" : "") +
    "?";
  if (job && !external.length) {
    requireCurrent(selected[0].kind === "NATIVE");
    return {
      summary,
      state,
      perform: async () => {
        const result = await api.retryJob(project, job);
        return { status: "submitted", resultId: result.id };
      },
    };
  }
  return {
    summary,
    state,
    perform: async () => {
      const { execution } = await api.dispatchPipelineAction(
        project,
        id,
        operation,
        "MANUAL",
        job,
        {
          externalJobs: external,
          nativeAllowed:
            includesCanceled ||
            selected.some((item) => item.kind !== "EXTERNAL"),
          reviewedExternalRevision: externalRevision,
        },
      );
      if (execution?.status === "PARTIAL") return { status: "partial" };
      if (execution?.status === "FAILED" || execution?.status === "UNCERTAIN")
        return { status: "uncertain" };
      return { status: "submitted" };
    },
  };
}
