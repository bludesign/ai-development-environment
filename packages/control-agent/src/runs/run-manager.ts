import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type {
  AgentGraphQLClient,
  RunAttachment,
  RunCommand,
  RunRecord,
} from "../graphql-client.js";
import { configPath } from "../config.js";
import {
  isRetryableAgentError,
  MAX_AGENT_REQUEST_ATTEMPTS,
  waitForAgentRetry,
} from "../request-errors.js";
import {
  captureGitCheckpoint,
  compareGitCheckpoint,
  restoreGitCheckpoint,
  type GitCheckpointReference,
} from "./git-checkpoint.js";
import { RunJournal } from "./journal.js";
import { createProviderAdapterRegistry } from "./adapter-registry.js";
import type {
  ProviderAdapter,
  ProviderCallbacks,
  ProviderHandle,
  ProviderImportWorktree,
  ProviderUsage,
  StagedAttachment,
} from "./provider.js";

import { RepositoryCoordinator } from "../repository-coordinator.js";
import {
  withExecutionJournal,
  recoverExecution,
  forgetExecution,
} from "../execution-recovery.js";
import type { OperationResource } from "@ai-development-environment/agent-contract/operation-resources";
import { DELETE_FINISHED_NATIVE_COMMAND } from "@ai-development-environment/agent-contract/runs";

type RunExecutionIdentity = {
  agentId: string;
  jobId: string;
  executionToken: string;
};
const execFileAsync = promisify(execFile);
const IMPORT_INTERVAL_MS = 5 * 60 * 1_000;
const COMMAND_RECONCILIATION_INTERVAL_MS = 10_000;

type ActiveRun = {
  handle: ProviderHandle;
  attemptId: string;
  commandId: string;
  journal: RunJournal;
  settled: Promise<void>;
  interrupted: boolean;
};

function safeFilename(value: string): string {
  return (
    value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || "attachment"
  );
}

function latestNativeId(run: Pick<RunRecord, "attempts"> | null | undefined) {
  return [...(run?.attempts ?? [])]
    .sort((left, right) => right.generation - left.generation)
    .find(({ nativeId }) => nativeId)?.nativeId;
}

function totalCost(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const found = totalCost(candidate);
      if (found !== null) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of ["totalCost", "cost", "estimatedCost"]) {
    const candidate = record[key];
    if (typeof candidate === "number" && Number.isFinite(candidate))
      return candidate;
  }
  for (const key of ["totals", "data", "sessions", "session"]) {
    const found = totalCost(record[key]);
    if (found !== null) return found;
  }
  return null;
}

export class RunManager {
  private readonly adapters = createProviderAdapterRegistry();
  private readonly active = new Map<string, ActiveRun>();
  private readonly executingCommands = new Set<string>();
  private readonly pendingQuestions = new Map<string, Set<string>>();
  private readonly deferredSteering = new Map<string, RunCommand[]>();
  private readonly runQueues = new Map<string, Promise<void>>();
  private readonly interruptionRequests = new Map<
    string,
    "PAUSED" | "CANCELLED"
  >();
  private importTimer?: ReturnType<typeof setTimeout>;
  private importTask?: Promise<void>;
  private readonly importedSnapshots = new Map<string, string>();
  private commandTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private readonly shutdown = new AbortController();
  private startupRecoveryPending = true;
  private readonly unverifiedProviderRecoveries = new Set<string>();

  private readonly providerExecutions = new Map<string, RunExecutionIdentity>();

  constructor(
    private readonly client: AgentGraphQLClient,
    private readonly repositoryCoordinator = new RepositoryCoordinator(),
  ) {}

  async start(): Promise<void> {
    if (typeof this.client.pendingRunCommands !== "function") {
      this.startupRecoveryPending = false;
      return;
    }
    // Historical imports must not hold up command recovery or the WebSocket.
    void this.syncImports();
    try {
      const commands = await this.client.pendingRunCommands();
      await this.reconcilePendingCommands(commands, true);
    } catch (error) {
      console.error(
        "Initial run command reconciliation failed; continuing:",
        error instanceof Error ? error.message : error,
      );
    }
    this.scheduleCommandReconciliation();
  }

  isStartupRecoveryPending(): boolean {
    return this.startupRecoveryPending;
  }

  private updateStartupRecovery(commands: RunCommand[]): boolean {
    const pending = new Set(
      commands
        .filter((command) => command.executionToken)
        .map((command) => command.id),
    );
    for (const id of this.unverifiedProviderRecoveries)
      if (!pending.has(id)) this.unverifiedProviderRecoveries.delete(id);
    const legacy = commands.some(
      (command) =>
        !this.executingCommands.has(command.id) &&
        command.run.kind === "SESSION" &&
        command.run.origin === "MANAGED" &&
        command.executionToken?.startsWith("run:") &&
        ["START", "PLAY_PLAN", "CONTINUE", "REVISE_ANSWER"].includes(
          command.type,
        ),
    );
    this.startupRecoveryPending =
      legacy || this.unverifiedProviderRecoveries.size > 0;
    return legacy;
  }

  private async reconcilePendingCommands(
    commands: RunCommand[],
    startup: boolean,
  ): Promise<void> {
    if (this.updateStartupRecovery(commands)) return;
    const recovery = commands.filter(
      (command) =>
        !this.executingCommands.has(command.id) &&
        (Boolean(command.executionToken) ||
          (startup && command.status === "RUNNING")),
    );
    if (recovery.length) {
      this.startupRecoveryPending = true;
      await Promise.all(recovery.map((command) => this.execute(command, true)));
    }
    this.updateStartupRecovery(commands);
    if (this.startupRecoveryPending) return;
    const recovered = new Set(recovery.map((command) => command.id));
    for (const command of commands)
      if (!recovered.has(command.id)) this.execute(command);
  }

  private scheduleCommandReconciliation(): void {
    if (this.stopped || this.commandTimer) return;
    this.commandTimer = setTimeout(() => {
      this.commandTimer = undefined;
      void this.reconcileCommands();
    }, COMMAND_RECONCILIATION_INTERVAL_MS);
    this.commandTimer.unref();
  }

  private async reconcileCommands(): Promise<void> {
    try {
      const commands = await this.client.pendingRunCommands();
      await this.reconcilePendingCommands(commands, false);
    } catch (error) {
      console.error(
        "Run command reconciliation failed; retrying:",
        error instanceof Error ? error.message : error,
      );
    } finally {
      this.scheduleCommandReconciliation();
    }
  }

  execute(command: RunCommand, startup = false): Promise<void> | undefined {
    if (this.stopped || this.executingCommands.has(command.id)) return;
    if (
      !startup &&
      this.startupRecoveryPending &&
      typeof this.client.pendingRunCommands === "function"
    )
      return;
    this.executingCommands.add(command.id);
    const interruption =
      command.type === "CANCEL"
        ? "CANCELLED"
        : command.type === "PAUSE"
          ? "PAUSED"
          : null;
    if (
      interruption &&
      (interruption === "CANCELLED" ||
        !this.interruptionRequests.has(command.runId))
    ) {
      this.interruptionRequests.set(command.runId, interruption);
    }
    const priority = interruption !== null;
    const previous = priority
      ? Promise.resolve()
      : (this.runQueues.get(command.runId) ?? Promise.resolve());
    const running = previous
      .catch(() => undefined)
      .then(() => this.runCommand(command, startup))
      .catch((error) => {
        console.error(
          `Run command ${command.id} failed:`,
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        const deferred = (this.deferredSteering.get(command.runId) ?? []).some(
          ({ id }) => id === command.id,
        );
        const active = this.active.get(command.runId)?.commandId === command.id;
        if (!deferred && !active) this.executingCommands.delete(command.id);
        if (!priority && this.runQueues.get(command.runId) === running) {
          this.runQueues.delete(command.runId);
        }
        if (
          !this.runQueues.has(command.runId) &&
          !this.active.has(command.runId)
        ) {
          this.interruptionRequests.delete(command.runId);
        }
      });
    if (!priority) this.runQueues.set(command.runId, running);
    return running;
  }

  private async runCommand(
    command: RunCommand,
    startup: boolean,
  ): Promise<void> {
    const protectedStart =
      process.platform !== "win32" &&
      command.run.kind === "SESSION" &&
      command.run.origin === "MANAGED" &&
      ["START", "PLAY_PLAN", "CONTINUE", "REVISE_ANSWER"].includes(
        command.type,
      );
    const token =
      command.executionToken ?? (protectedStart ? randomUUID() : undefined);
    const claimed = token
      ? await this.client.claimRunCommand(command.id, token)
      : await this.client.claimRunCommand(command.id);
    if (claimed.executionToken && !claimed.executionToken.startsWith("run:"))
      this.providerExecutions.set(command.id, {
        agentId: command.agentId,
        jobId: `provider:${command.id}`,
        executionToken: claimed.executionToken,
      });
    const recoveringExecution = Boolean(
      command.executionToken &&
      this.active.get(command.runId)?.commandId !== command.id,
    );
    if (
      ((startup && command.status === "RUNNING") || recoveringExecution) &&
      [
        "START",
        "PLAY_PLAN",
        "CONTINUE",
        "REVISE_ANSWER",
        "STEER",
        "ANSWER",
        "CANCEL_QUESTION",
        "PAUSE",
        "CANCEL",
        "PREPARE_ANSWER_REVISION",
      ].includes(command.type)
    ) {
      const identity = this.providerExecutions.get(command.id);
      if (claimed.executionToken?.startsWith("run:"))
        throw new Error(
          "Legacy provider cleanup cannot be verified automatically; the source worktree remains protected",
        );
      if (identity) {
        this.unverifiedProviderRecoveries.add(command.id);
        const resource = await this.runStabilityResource(claimed);
        await this.repositoryCoordinator.withResources(
          [resource],
          () => recoverExecution(identity, this.shutdown.signal),
          this.shutdown.signal,
        );
        this.unverifiedProviderRecoveries.delete(command.id);
      }
      const latest = [...claimed.run.attempts].sort(
        (left, right) => right.generation - left.generation,
      )[0];
      if (latest) {
        await this.retry(() =>
          this.client.finishRunAttempt(latest.id, {
            status: "PAUSED",
            phase: "RECOVERY_PAUSED",
            error: "Control agent restarted while this run was active",
          }),
        );
      }
      await this.completeCommand(
        claimed.id,
        "FAILED",
        identity
          ? "Interrupted provider processes stopped and verified; execution was not replayed"
          : "Control agent restarted; destructive work was not replayed",
      );
      return;
    }

    try {
      switch (claimed.type) {
        case "START":
        case "PLAY_PLAN":
        case "CONTINUE":
          await this.startRun(claimed);
          return;
        case "PAUSE":
        case "CANCEL":
          await this.interruptRun(claimed);
          return;
        case "STEER":
          await this.steerRun(claimed);
          return;
        case "ANSWER":
          await this.answerRun(claimed);
          return;
        case "CANCEL_QUESTION": {
          const active = this.active.get(claimed.runId);
          if (!active?.handle.cancelQuestion)
            throw new Error("Native form cancellation is unavailable");
          await active.handle.cancelQuestion(
            String(claimed.payload.nativeRequestId),
          );
          await this.completeCommand(claimed.id, "SUCCEEDED");
          return;
        }
        case "PREPARE_ANSWER_REVISION":
          await this.prepareAnswerRevision(claimed);
          return;
        case "REVISE_ANSWER":
          await this.reviseAnswer(claimed);
          return;
        case DELETE_FINISHED_NATIVE_COMMAND:
        case "DELETE_NATIVE":
          await this.deleteNative(claimed);
          return;
        default:
          throw new Error(`Unsupported run command ${claimed.type}`);
      }
    } catch (error) {
      const identity = this.providerExecutions.get(claimed.id);
      if (identity) {
        // Preparation can spawn Git mutators before a provider handle exists.
        // An error acknowledgement is safe only after those processes settle.
        try {
          await recoverExecution(identity, this.shutdown.signal);
        } catch (cleanupError) {
          this.unverifiedProviderRecoveries.add(claimed.id);
          throw cleanupError;
        }
      }
      await this.completeCommand(
        claimed.id,
        "FAILED",
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  private async runStabilityResource(
    command: RunCommand,
  ): Promise<OperationResource> {
    const worktree = command.run.worktree;
    if (!worktree) throw new Error("Run worktree is unavailable");
    const gitDirectory =
      worktree.gitDirectory ??
      (
        await execFileAsync("git", [
          "-C",
          worktree.folder,
          "rev-parse",
          "--path-format=absolute",
          "--git-dir",
        ])
      ).stdout.trim();
    const canonicalGitDirectory = await realpath(gitDirectory);
    return {
      kind: "WORKTREE",
      key: `${command.agentId}:build-stability:${canonicalGitDirectory}`,
      mode: "READ",
      agentId: command.agentId,
      ...(worktree.codebaseId ? { codebaseId: worktree.codebaseId } : {}),
    };
  }

  private async startRun(command: RunCommand): Promise<void> {
    const identity = this.providerExecutions.get(command.id);
    if (!identity) {
      await this.startRunWithProvider(command);
      return;
    }
    const resource = await this.runStabilityResource(command);
    const started = Promise.withResolvers<void>();
    // Startup, provider cleanup, and final checkpoints share one journal and
    // source lease. Completion is acknowledged only after final cleanup.
    const lifecycle = this.repositoryCoordinator.withResources(
      [resource],
      async () => {
        try {
          return await withExecutionJournal(identity, async (execution) => {
            const active = await this.startRunWithProvider(
              command,
              (handle) => ({
                get nativeId() {
                  return handle.nativeId;
                },
                completion: (async () => {
                  try {
                    return await handle.completion;
                  } finally {
                    // The final checkpoint needs a stable source, but its Git
                    // processes must remain recoverable under this grant.
                    await execution.cleanupProcesses();
                  }
                })(),
                interrupt: (reason) => handle.interrupt(reason),
                steer: (prompt, attachments) =>
                  handle.steer(prompt, attachments),
                answer: (id, answers) => handle.answer(id, answers),
                ...(handle.cancelQuestion
                  ? {
                      cancelQuestion: (id: string) =>
                        handle.cancelQuestion!(id),
                    }
                  : {}),
              }),
              execution.settle,
            );
            started.resolve();
            await active?.settled;
          });
        } catch (error) {
          // A failed cleanup retains the durable source claim and is retried;
          // process death or a terminal status is not a cleanup acknowledgement.
          while (!this.stopped) {
            try {
              await recoverExecution(identity, this.shutdown.signal);
              break;
            } catch (cleanupError) {
              console.error(
                `Run ${command.runId} cleanup is not verified; source protection remains held:`,
                cleanupError instanceof Error
                  ? cleanupError.message
                  : String(cleanupError),
              );
              await waitForAgentRetry(1_000, this.shutdown.signal);
            }
          }
          throw error;
        }
      },
      this.shutdown.signal,
    );
    void lifecycle.then(
      () => {
        started.resolve();
      },
      (error) => {
        started.reject(error);
      },
    );
    await started.promise;
  }

  private async startRunWithProvider(
    command: RunCommand,
    protect?: (handle: ProviderHandle) => ProviderHandle,
    beforeCompletion?: () => Promise<void>,
  ): Promise<ActiveRun | undefined> {
    const { run } = command;
    if (!run.worktree) throw new Error("Run worktree is unavailable");
    if (this.active.has(run.id)) throw new Error("Run is already active");
    const adapter = this.adapters.get(run.provider);
    if (!adapter) throw new Error(`Provider ${run.provider} is unavailable`);

    const attempt = await this.retry(
      () => this.client.beginRunAttempt(run.id),
      5,
    );
    if (command.type === "REVISE_ANSWER") {
      await this.retry(
        () =>
          this.client.applyRunAnswerRevision(
            String(command.payload.batchId ?? ""),
            String(command.payload.revisionId ?? ""),
            attempt.id,
          ),
        5,
      );
    }
    const journal = new RunJournal(run.id, attempt.id);
    const initialInput =
      command.type === "CONTINUE"
        ? {
            prompt: "Continue from where you stopped.",
            attachments: [] as RunAttachment[],
          }
        : command.type === "REVISE_ANSWER"
          ? run.inputs.find(
              ({ id }) => id === String(command.payload.inputId ?? ""),
            )!
          : run.inputs[0]!;
    if (!initialInput) throw new Error("Run input is unavailable");
    const attachments = await this.stageAttachments(
      run.id,
      initialInput.attachments,
    );
    const baseline = await captureGitCheckpoint(
      run.worktree.folder,
      run.id,
      command.type === "CONTINUE" ? "CONTINUE" : "START",
    );
    await this.retry(
      () => this.client.reportRunCheckpoint(run.id, attempt.id, baseline),
      5,
    );
    const resumeNativeId =
      command.type === "CONTINUE"
        ? latestNativeId(run)
        : command.type === "PLAY_PLAN"
          ? latestNativeId(run.sourcePlan)
          : run.parentRun &&
              run.parentRun.provider === run.provider &&
              String(command.payload.followUpMode ?? "") === "RESUME"
            ? latestNativeId(run.parentRun)
            : undefined;

    const interruption = this.interruptionRequests.get(run.id);
    if (interruption) {
      await beforeCompletion?.();
      await this.retry(
        () =>
          this.client.finishRunAttempt(attempt.id, {
            status: interruption,
            phase: interruption,
          }),
        5,
      );
      await this.completeCommand(command.id, "SUCCEEDED");
      await rm(join(dirname(configPath()), "runs", run.id, "attachments"), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
      return;
    }

    const callbacks: ProviderCallbacks = {
      onNativeId: async (nativeId, providerVersion, sessionInfo) => {
        await this.retry(() =>
          this.client.updateRunAttemptNativeId(
            attempt.id,
            nativeId,
            providerVersion,
            {
              workingDirectory: run.worktree!.folder,
              ...sessionInfo,
              activityLogPath: journal.eventsPath,
            },
          ),
        );
      },
      onEvent: async (event) => {
        await journal.append(event);
        try {
          await journal.flush(this.client);
        } catch (error) {
          console.error(
            `Run ${run.id} event upload deferred:`,
            error instanceof Error ? error.message : error,
          );
        }
      },
      onQuestion: async (nativeRequestId, questions) => {
        const pending = this.pendingQuestions.get(run.id) ?? new Set<string>();
        pending.add(nativeRequestId);
        this.pendingQuestions.set(run.id, pending);
        const eventSequence = await journal.latestSequence();
        const batch = await this.retry(() =>
          this.client.reportRunQuestion({
            runId: run.id,
            attemptId: attempt.id,
            nativeRequestId,
            eventSequence,
            questions,
          }),
        );
        try {
          const checkpoint = await captureGitCheckpoint(
            run.worktree!.folder,
            run.id,
            "QUESTION",
          );
          await this.retry(() =>
            this.client.reportRunCheckpoint(run.id, attempt.id, {
              ...checkpoint,
              questionBatchId: batch.id,
            }),
          );
        } catch (error) {
          console.error(
            `Run ${run.id} question checkpoint failed:`,
            error instanceof Error ? error.message : error,
          );
        }
      },
      onUsage: async (usage) => {
        await this.retry(() =>
          this.client.reportRunUsage(
            run.id,
            attempt.id,
            usage as unknown as Record<string, unknown>,
          ),
        );
      },
      onQuestionResolved: async (nativeRequestId, resolution) => {
        await this.retry(() =>
          this.client.reportRunQuestionResolution({
            runId: run.id,
            nativeRequestId,
            ...resolution,
          }),
        );
        if (resolution.status !== "PENDING") {
          await this.releaseQuestion(run.id, nativeRequestId);
        }
      },
    };

    let handle: ProviderHandle;
    try {
      handle = await adapter.start(
        {
          run,
          prompt: initialInput.prompt,
          attachments,
          resumeNativeId: resumeNativeId || undefined,
          fork: command.type !== "CONTINUE",
          mcpServer: run.mcpToolNames?.length
            ? (this.client.mcpServerDescriptor(run.id) ?? undefined)
            : undefined,
        },
        callbacks,
      );
    } catch (error) {
      await this.retry(
        () =>
          this.client.finishRunAttempt(attempt.id, {
            status: "FAILED",
            error: error instanceof Error ? error.message : String(error),
          }),
        5,
      );
      throw error;
    }
    if (protect) handle = protect(handle);
    const active: ActiveRun = {
      handle,
      attemptId: attempt.id,
      commandId: command.id,
      journal,
      settled: Promise.resolve(),
      interrupted: false,
    };
    this.active.set(run.id, active);
    active.settled = this.finishRun(
      command,
      attempt.id,
      handle,
      journal,
      adapter,
      baseline,
      beforeCompletion,
    ).catch((error) => {
      if (!this.stopped) {
        console.error(
          `Run ${run.id} finalization failed:`,
          error instanceof Error ? error.message : error,
        );
      }
    });
    const requestedAfterStart = this.interruptionRequests.get(run.id);
    if (requestedAfterStart)
      await this.interruptActive(active, requestedAfterStart);
    void active.settled;
    return active;
  }

  private async finishRun(
    command: RunCommand,
    attemptId: string,
    handle: ProviderHandle,
    journal: RunJournal,
    adapter: ProviderAdapter,
    baseline: GitCheckpointReference,
    beforeCompletion?: () => Promise<void>,
  ): Promise<void> {
    const { run } = command;
    try {
      const completion = await handle.completion;
      await journal.flush(this.client).catch(() => undefined);
      if (run.worktree) {
        const finalCheckpoint = await captureGitCheckpoint(
          run.worktree.folder,
          run.id,
          "FINAL",
        );
        const comparison = await compareGitCheckpoint(
          run.worktree.folder,
          baseline,
          finalCheckpoint,
        );
        await this.retryFinalization(() =>
          this.client.reportRunCheckpoint(run.id, attemptId, {
            ...finalCheckpoint,
            diffPatch: comparison.worktreePatch || null,
            diffSummary: comparison.worktreeSummary || null,
          }),
        );
      }
      const nativeId = handle.nativeId || latestNativeId(run);
      if (nativeId) {
        const usage = await this.estimatedCost(run.provider, nativeId);
        if (usage) {
          await this.client
            .reportRunUsage(
              run.id,
              attemptId,
              usage as unknown as Record<string, unknown>,
            )
            .catch(() => undefined);
        }
      }
      await beforeCompletion?.();
      await this.retryFinalization(() =>
        this.client.finishRunAttempt(attemptId, {
          status: completion.status,
          finalOutput: completion.finalOutput,
          error: completion.error,
        }),
      );
      await this.retryFinalization(() =>
        this.completeProviderCommand(
          command.id,
          completion.status === "FAILED" ? "FAILED" : "SUCCEEDED",
          completion.error,
        ),
      );
    } catch (error) {
      if (this.stopped) return;
      await beforeCompletion?.();
      await this.retryFinalization(() =>
        this.client.finishRunAttempt(attemptId, {
          status: "FAILED",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      await this.retryFinalization(() =>
        this.completeProviderCommand(
          command.id,
          "FAILED",
          error instanceof Error ? error.message : String(error),
        ),
      );
    } finally {
      if (this.active.get(run.id)?.attemptId === attemptId)
        this.active.delete(run.id);
      this.interruptionRequests.delete(run.id);
      this.executingCommands.delete(command.id);
      await rm(join(dirname(configPath()), "runs", run.id, "attachments"), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
      void adapter;
    }
  }

  private async interruptActive(
    active: ActiveRun,
    reason: "PAUSED" | "CANCELLED",
  ): Promise<void> {
    if (active.interrupted) return;
    active.interrupted = true;
    await active.handle.interrupt(reason);
  }

  private async interruptRun(command: RunCommand): Promise<void> {
    const active = this.active.get(command.runId);
    if (!active) {
      const latest = [...command.run.attempts].sort(
        (left, right) => right.generation - left.generation,
      )[0];
      if (latest) {
        await this.retry(
          () =>
            this.client.finishRunAttempt(latest.id, {
              status: command.type === "PAUSE" ? "PAUSED" : "CANCELLED",
              phase: command.type === "PAUSE" ? "RECOVERY_PAUSED" : "CANCELLED",
            }),
          5,
        );
      }
    } else {
      await this.interruptActive(
        active,
        command.type === "PAUSE" ? "PAUSED" : "CANCELLED",
      );
      await active.settled;
    }
    this.pendingQuestions.delete(command.runId);
    const deferred = this.deferredSteering.get(command.runId) ?? [];
    this.deferredSteering.delete(command.runId);
    await Promise.all(
      deferred.map((entry) =>
        this.completeCommand(
          entry.id,
          "FAILED",
          "Run was interrupted before queued steering could be sent",
        ),
      ),
    );
    for (const entry of deferred) this.executingCommands.delete(entry.id);
    await this.completeCommand(command.id, "SUCCEEDED");
  }

  private async steerRun(command: RunCommand): Promise<void> {
    if (
      command.payload.queuedBehindQuestion &&
      this.pendingQuestions.get(command.runId)?.size
    ) {
      const deferred = this.deferredSteering.get(command.runId) ?? [];
      deferred.push(command);
      this.deferredSteering.set(command.runId, deferred);
      return;
    }
    await this.sendSteering(command);
  }

  private async sendSteering(command: RunCommand): Promise<void> {
    const active = this.active.get(command.runId);
    if (!active) throw new Error("Run is not active on this agent");
    const inputId = String(command.payload.inputId ?? "");
    const input = command.run.inputs.find(({ id }) => id === inputId);
    if (!input) throw new Error("Steering input not found");
    const attachments = await this.stageAttachments(
      command.runId,
      input.attachments,
    );
    await active.handle.steer(input.prompt, attachments);
    await this.completeCommand(command.id, "SUCCEEDED");
    this.executingCommands.delete(command.id);
  }

  private async releaseQuestion(
    runId: string,
    requestId: string,
  ): Promise<void> {
    const pending = this.pendingQuestions.get(runId);
    pending?.delete(requestId);
    if (pending?.size) return;
    this.pendingQuestions.delete(runId);
    // Native interruption cancels its forms. Do not resume deferred input as
    // those cancellation events arrive; interruptRun will fail the commands.
    const active = this.active.get(runId);
    if (!active || active.interrupted || this.interruptionRequests.has(runId))
      return;
    const deferred = this.deferredSteering.get(runId) ?? [];
    this.deferredSteering.delete(runId);
    for (const steering of deferred) await this.sendSteering(steering);
  }

  private async answerRun(command: RunCommand): Promise<void> {
    const active = this.active.get(command.runId);
    if (!active) throw new Error("Run is not active on this agent");
    const requestId = String(command.payload.nativeRequestId ?? "");
    await active.handle.answer(requestId, command.payload.answers);
    await this.releaseQuestion(command.runId, requestId);
    await this.completeCommand(command.id, "SUCCEEDED");
  }

  private checkpointFromCommand(command: RunCommand): GitCheckpointReference {
    const value = command.payload.checkpoint;
    if (!value || typeof value !== "object")
      throw new Error("Question checkpoint is missing");
    const checkpoint = value as Record<string, unknown>;
    const optional = (key: string) =>
      typeof checkpoint[key] === "string" ? String(checkpoint[key]) : null;
    return {
      headSha: optional("headSha"),
      branch: optional("branch"),
      upstreamSha: optional("upstreamSha"),
      indexTree: optional("indexTree"),
      worktreeTree: optional("worktreeTree"),
      refName: optional("refName"),
    };
  }

  private async prepareAnswerRevision(command: RunCommand): Promise<void> {
    if (!command.run.worktree) throw new Error("Run worktree is unavailable");
    const active = this.active.get(command.runId);
    if (active) {
      await this.interruptActive(active, "PAUSED");
      await active.settled;
    }
    const current = await captureGitCheckpoint(
      command.run.worktree.folder,
      command.runId,
      "PRE_ANSWER_REVISION",
    );
    const latestAttempt = [...command.run.attempts].sort(
      (left, right) => right.generation - left.generation,
    )[0];
    await this.retry(
      () =>
        this.client.reportRunCheckpoint(
          command.runId,
          latestAttempt?.id ?? null,
          current,
        ),
      5,
    );
    const preview = await compareGitCheckpoint(
      command.run.worktree.folder,
      this.checkpointFromCommand(command),
      current,
    );
    await this.retry(
      () =>
        this.client.reportRunAnswerRevisionPreview(
          String(command.payload.batchId ?? ""),
          preview.rollbackPatch,
          preview.pushedCommitWarning,
        ),
      5,
    );
    await this.completeCommand(command.id, "SUCCEEDED");
  }

  private async reviseAnswer(command: RunCommand): Promise<void> {
    const worktree = command.run.worktree;
    if (!worktree) throw new Error("Run worktree is unavailable");
    const prepare = async () => {
      if (command.payload.rollback === false) {
        const preserved = await captureGitCheckpoint(
          worktree.folder,
          command.runId,
          "ANSWER_ROLLBACK",
        );
        await this.retry(
          () => this.client.reportRunCheckpoint(command.runId, null, preserved),
          5,
        );
        return;
      }
      const stashRef = await restoreGitCheckpoint(
        worktree.folder,
        this.checkpointFromCommand(command),
        {
          stash: Boolean(command.payload.stash),
          message: `AIDE run ${command.runId} before answer revision`,
        },
      );
      const restored = await captureGitCheckpoint(
        worktree.folder,
        command.runId,
        "ANSWER_ROLLBACK",
      );
      await this.retry(
        () =>
          this.client.reportRunCheckpoint(command.runId, null, {
            ...restored,
            stashRef,
          }),
        5,
      );
    };
    const identity = this.providerExecutions.get(command.id);
    if (identity) await withExecutionJournal(identity, prepare);
    else await prepare();
    await this.startRun(command);
  }

  private async deleteNative(command: RunCommand): Promise<void> {
    if (!command.run.worktree) throw new Error("Run worktree is unavailable");
    const cwd = command.run.worktree.folder;
    const adapter = this.adapters.get(command.run.provider);
    if (!adapter)
      throw new Error(`Provider ${command.run.provider} is unavailable`);
    const nativeIds = [
      ...new Set(
        command.run.attempts.flatMap(({ nativeId }) =>
          nativeId ? [nativeId] : [],
        ),
      ),
    ];
    const finishedOnly =
      command.type === DELETE_FINISHED_NATIVE_COMMAND ||
      command.payload.finishedOnly === true;
    const active = this.active.get(command.runId);
    if (finishedOnly) {
      if (
        active ||
        !["COMPLETED", "FAILED", "CANCELLED"].includes(command.run.status)
      )
        throw new Error("The run is no longer finished. Its history was kept.");
      // Check every attempt before removing any part of a multi-attempt run.
      if (nativeIds.length > 1) {
        for (const id of nativeIds) await adapter.assertInactive(id, cwd);
      }
      for (const id of nativeIds) await adapter.delete(id, cwd, true);
      await this.completeCommand(command.id, "SUCCEEDED");
      return;
    }
    if (active) {
      this.interruptionRequests.set(command.runId, "CANCELLED");
      await this.interruptActive(active, "CANCELLED");
      await active.settled;
    } else if (command.run.status === "IN_PROGRESS") {
      const latest = [...command.run.attempts].sort(
        (left, right) => right.generation - left.generation,
      )[0];
      if (latest) {
        await this.retry(
          () =>
            this.client.finishRunAttempt(latest.id, {
              status: "CANCELLED",
              phase: "CANCELLED",
            }),
          5,
        );
      }
    }
    this.pendingQuestions.delete(command.runId);
    const deferred = this.deferredSteering.get(command.runId) ?? [];
    this.deferredSteering.delete(command.runId);
    await Promise.all(
      deferred.map((entry) =>
        this.completeCommand(
          entry.id,
          "FAILED",
          "Run was deleted before queued steering could be sent",
        ),
      ),
    );
    for (const entry of deferred) this.executingCommands.delete(entry.id);
    for (const id of nativeIds) {
      try {
        await adapter.delete(id, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/(?:not found|unknown (?:session|thread)|\b404\b)/i.test(message))
          throw error;
      }
    }
    await this.completeCommand(command.id, "SUCCEEDED");
  }

  private async stageAttachments(
    runId: string,
    attachments: RunAttachment[],
  ): Promise<StagedAttachment[]> {
    if (!attachments.length) return [];
    const directory = join(dirname(configPath()), "runs", runId, "attachments");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return Promise.all(
      attachments.map(async (attachment) => {
        const path = join(
          directory,
          `${attachment.id}-${safeFilename(attachment.filename)}`,
        );
        await this.client.downloadRunAttachment(attachment, path);
        return { ...attachment, path };
      }),
    );
  }

  private async estimatedCost(
    provider: RunRecord["provider"],
    nativeId: string,
  ): Promise<ProviderUsage | null> {
    // OpenCode 2 reports authoritative per-attempt usage through the client;
    // ccusage's older OpenCode reader can recount earlier session history.
    if (provider === "OPENCODE") return null;
    const command = provider.toLowerCase();
    for (const offline of [false, true]) {
      try {
        const args = [command, "session", "--id", nativeId, "--json"];
        if (offline) args.push("--offline");
        const { stdout } = await execFileAsync("ccusage", args, {
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
        const parsed = JSON.parse(stdout) as unknown;
        const cost = totalCost(parsed);
        if (cost !== null) {
          return {
            model: "estimated-total",
            estimatedCost: cost,
            pricingSource: offline ? "ccusage-offline" : "ccusage",
          };
        }
      } catch {
        // Retry once with ccusage's cached pricing catalog.
      }
    }
    return null;
  }

  private syncImports(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.importTask) {
      this.importTask = this.syncImportsInternal().finally(() => {
        this.importTask = undefined;
      });
    }
    return this.importTask;
  }

  private async syncImportsInternal(): Promise<void> {
    if (this.stopped) return;
    if (this.importTimer) clearTimeout(this.importTimer);
    this.importTimer = undefined;
    try {
      const codebases = await this.client.agentCodebases();
      if (this.stopped) return;
      const worktrees: ProviderImportWorktree[] = codebases.flatMap(
        (codebase) =>
          codebase.worktrees.map((worktree) => ({
            id: worktree.id,
            folder: worktree.folder,
            branch: worktree.branch,
          })),
      );
      for (const adapter of this.adapters.values()) {
        if (this.stopped) return;
        try {
          const catalog = await adapter.catalog?.(worktrees);
          if (this.stopped) return;
          await this.client.reportRunProviderImportStatus(
            adapter.key,
            "SYNCING",
            undefined,
            { ...catalog, capabilities: adapter.capabilities },
          );
          if (this.stopped) return;
          const runs = await adapter.discover(worktrees);
          if (this.stopped) return;
          // Activity snapshots can be much larger than list metadata. Keep
          // requests bounded across sessions without truncating any history.
          let batch: Array<Record<string, unknown>> = [];
          let batchBytes = 0;
          let snapshots: Array<[string, string]> = [];
          const upload = async () => {
            await this.client.importProviderRuns(adapter.key, batch);
            // Failed requests must be retried on the next scan, including
            // requests whose acknowledgement was lost after persistence.
            for (const [key, digest] of snapshots) {
              this.importedSnapshots.set(key, digest);
            }
            batch = [];
            batchBytes = 0;
            snapshots = [];
          };
          for (const run of runs) {
            if (this.stopped) return;
            const serialized = JSON.stringify(run);
            const key = JSON.stringify([
              adapter.key,
              run.nativeId,
              run.worktreeId,
            ]);
            const digest = createHash("sha256")
              .update(serialized)
              .digest("hex");
            const active = [
              "ACTIVE",
              "RUNNING",
              "STARTING",
              "IN_PROGRESS",
              "WAITING_FOR_ANSWER",
            ].includes(run.status?.toUpperCase() ?? "");
            // Active imports also reconcile collisions with managed sessions.
            if (!active && this.importedSnapshots.get(key) === digest) continue;
            const bytes = Buffer.byteLength(serialized, "utf8");
            if (batch.length && batchBytes + bytes > 4 * 1024 * 1024) {
              await upload();
            }
            batch.push(run as unknown as Record<string, unknown>);
            batchBytes += bytes;
            snapshots.push([key, digest]);
          }
          await upload();
        } catch (error) {
          if (this.stopped) return;
          await this.client
            .reportRunProviderImportStatus(
              adapter.key,
              "FAILED",
              error instanceof Error ? error.message : String(error),
            )
            .catch(() => undefined);
          console.error(
            `${adapter.key} history sync failed:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    } catch (error) {
      if (!this.stopped) {
        console.error(
          "Provider history sync failed:",
          error instanceof Error ? error.message : error,
        );
      }
    } finally {
      if (!this.stopped) {
        this.importTimer = setTimeout(
          () => void this.syncImports(),
          IMPORT_INTERVAL_MS,
        );
        this.importTimer.unref();
      }
    }
  }

  private retryFinalization<T>(operation: () => Promise<T>): Promise<T> {
    // Completion must survive transient outages without replaying the provider
    // or changing its result. Permanent errors and shutdown still stop retries.
    return this.retry(operation, Infinity);
  }

  private async retry<T>(
    operation: () => Promise<T>,
    attempts = MAX_AGENT_REQUEST_ATTEMPTS,
  ): Promise<T> {
    let delay = 1_000;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (
          this.stopped ||
          attempt >= attempts ||
          !isRetryableAgentError(error)
        )
          throw error;
        await waitForAgentRetry(delay, this.shutdown.signal);
        if (this.stopped) throw error;
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private completeProviderCommand(
    id: string,
    status: "SUCCEEDED" | "FAILED",
    error?: string,
  ): Promise<unknown> {
    return this.providerExecutions.has(id)
      ? this.completeCommand(id, status, error)
      : this.client.completeRunCommand(id, status, error);
  }

  private completeCommand(
    id: string,
    status: "SUCCEEDED" | "FAILED",
    error?: string,
  ): Promise<unknown> {
    return this.retry(async () => {
      const identity = this.providerExecutions.get(id);
      const result = identity
        ? await this.client.completeRunCommand(
            id,
            status,
            error,
            identity.executionToken,
          )
        : error === undefined
          ? await this.client.completeRunCommand(id, status)
          : await this.client.completeRunCommand(id, status, error);
      if (identity) {
        forgetExecution(identity);
        this.providerExecutions.delete(id);
      }
      return result;
    }, 5);
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.shutdown.abort();
    if (this.importTimer) clearTimeout(this.importTimer);
    if (this.commandTimer) clearTimeout(this.commandTimer);
    for (const active of this.active.values()) {
      await active.handle.interrupt("PAUSED").catch(() => undefined);
    }
    await Promise.allSettled([
      this.importTask,
      ...this.adapters.values().map((adapter) => adapter.close?.()),
    ]);
  }
}
