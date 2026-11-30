import { buildCleanupLogChunk } from "@ai-development-environment/agent-contract/builds";
import {
  ProcessInspectionTimeoutError,
  UnverifiedProcessGroupError,
  type ExecutionCompletion,
} from "./execution-recovery.js";
import type { AgentGraphQLClient, AgentJob } from "./graphql-client.js";
import { waitForAgentRetry } from "./request-errors.js";

const INSPECTION_WARNING =
  "Process inspection timed out after 30 seconds. The completed build result and artifacts were preserved; process cleanup will be retried.";
const OWNERSHIP_WARNING =
  "The agent could not verify process ownership during cleanup. See the Cleanup entry in the build log for process details.";

type BuildCleanup = {
  job: AgentJob;
  client: AgentGraphQLClient;
  status: AgentJob["status"];
  completion: ExecutionCompletion;
  checkpoint: (completion: ExecutionCompletion) => void;
  settle: () => Promise<void>;
  signal: AbortSignal;
};

function recordCleanupWarning(cleanup: BuildCleanup, cause: unknown): boolean {
  const { completion, job, checkpoint } = cleanup;
  const warning =
    cause instanceof UnverifiedProcessGroupError
      ? OWNERSHIP_WARNING
      : cause instanceof ProcessInspectionTimeoutError
        ? INSPECTION_WARNING
        : undefined;
  if (!warning) return false;

  const warnings = (completion.result.warnings ??= []);
  const isNewWarning = !warnings.includes(warning);
  if (isNewWarning) warnings.push(warning);

  if (cause instanceof UnverifiedProcessGroupError) {
    const diagnostics = (completion.cleanupDiagnostics ??= []);
    if (
      !diagnostics.some((entry) =>
        entry.fingerprint
          ? entry.fingerprint === cause.fingerprint
          : entry.message === cause.diagnostic,
      )
    ) {
      diagnostics.push({
        fingerprint: cause.fingerprint,
        message: cause.diagnostic,
        createdAt: new Date().toISOString(),
      });
      checkpoint(completion);
      console.warn(`Job ${job.id} [Cleanup] ${cause.diagnostic}`);
      return true;
    }
  }
  if (isNewWarning) checkpoint(completion);
  return true;
}

async function flushDiagnostics({
  job,
  completion,
  client,
  checkpoint,
}: BuildCleanup): Promise<void> {
  const entries = completion.cleanupDiagnostics ?? [];
  const payload = job.payload;
  for (
    let sequence = completion.uploadedCleanupDiagnostics ?? 0;
    sequence < entries.length;
    sequence++
  ) {
    if (
      !payload ||
      typeof payload !== "object" ||
      !("buildId" in payload) ||
      typeof payload.buildId !== "string"
    ) {
      console.warn(`Job ${job.id} has no build ID for its cleanup log`);
      return;
    }
    const entry = entries[sequence]!;
    try {
      await client.appendBuildLogChunks(payload.buildId, [
        buildCleanupLogChunk(job.id, { ...entry, sequence }),
      ]);
    } catch (error) {
      console.warn(
        `Could not upload cleanup diagnostic for job ${job.id}:`,
        error instanceof Error ? error.message : error,
      );
      return;
    }
    completion.uploadedCleanupDiagnostics = sequence + 1;
    checkpoint(completion);
  }
}

// If log delivery was interrupted, send the remaining entries with the normal
// verified acknowledgement. The server persists them before releasing the grant.
export function buildAcknowledgementResult(completion: ExecutionCompletion) {
  const first = completion.uploadedCleanupDiagnostics ?? 0;
  const pending = completion.cleanupDiagnostics?.slice(first);
  if (!pending?.length) return completion.result;
  return {
    ...completion.result,
    pendingCleanupLogs: pending.map(({ message, createdAt }, index) => ({
      sequence: first + index,
      message,
      createdAt,
    })),
  };
}

/** Publish the actual build outcome while its execution claim still protects cleanup. */
export async function settleCompletedBuild(
  cleanup: BuildCleanup,
): Promise<void> {
  const { job, client, status, completion, settle, signal } = cleanup;
  const warnings = completion.result.warnings ?? [];
  if (
    !warnings.includes(INSPECTION_WARNING) &&
    !warnings.includes(OWNERSHIP_WARNING)
  ) {
    try {
      await settle();
      return;
    } catch (error) {
      if (!recordCleanupWarning(cleanup, error)) throw error;
    }
  }

  // A recovered journal can already have a warning or a log awaiting upload.
  // Report both even if all of the processes have exited since the last attempt.
  let publishedWarningCount = 0;
  while (!signal.aborted) {
    const warningCount = completion.result.warnings!.length;
    if (publishedWarningCount !== warningCount) {
      try {
        await client.completeJob(
          job.id,
          status,
          completion.result,
          completion.error,
          job.executionToken,
          false,
        );
        publishedWarningCount = warningCount;
      } catch (error) {
        console.warn(
          `Could not report deferred cleanup for job ${job.id}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    await flushDiagnostics(cleanup);
    try {
      await settle();
      return;
    } catch (error) {
      if (!recordCleanupWarning(cleanup, error)) {
        console.error(
          `Build ${job.id} cleanup verification will retry:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    await waitForAgentRetry(1_000, signal);
  }
  throw new Error(
    "Build cleanup interrupted by agent shutdown; its result remains protected",
  );
}
