import {
  execFile,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { RunSessionInfo } from "@ai-development-environment/agent-contract/runs";

import {
  spawnExecutionProcess as spawn,
  executionEnvironment,
} from "../execution-recovery.js";
import { findCodexSessionFile } from "../handlers/runs.js";
import {
  codexImportedHistory,
  readCodexTranscriptMetadata,
} from "./codex-import.js";

import { findExecutable } from "../executable-lookup.js";

import {
  answerArrays,
  asRecord,
  firstString,
  type ProviderAdapter,
  type ProviderCallbacks,
  type ProviderCatalog,
  type ProviderCompletion,
  type ProviderHandle,
  type ProviderImportedRun,
  type ProviderImportWorktree,
  type ProviderQuestion,
  type ProviderStartInput,
  type ProviderUsage,
  type StagedAttachment,
} from "./provider.js";

type JsonRpcMessage = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
};

const execFileAsync = promisify(execFile);

function missingCodexThread(error: unknown, id: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === -32600 &&
    (error.message === `thread not found: ${id}` ||
      error.message === `no rollout found for thread id ${id}`)
  );
}

async function codexSessionInfo(
  thread: Record<string, unknown>,
  cwd: string,
): Promise<RunSessionInfo> {
  const path =
    typeof thread.path === "string" && thread.path
      ? thread.path
      : await findCodexSessionFile(
          String(thread.id),
          homedir(),
          process.env.CODEX_HOME,
        ).catch(() => null);
  return {
    workingDirectory:
      typeof thread.cwd === "string" && thread.cwd ? thread.cwd : cwd,
    ...(path ? { nativeTranscriptPath: path } : {}),
  };
}

export function codexAppServerArgs(modelCatalogPath: string): string[] {
  return [
    "app-server",
    "-c",
    `model_catalog_json=${JSON.stringify(modelCatalogPath)}`,
    "--listen",
    "stdio://",
  ];
}

export function codexRunConfig(
  input: Pick<ProviderStartInput, "run" | "mcpServer" | "textOnly">,
  savedConfig: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    web_search: input.run.webSearchEnabled ? "live" : "disabled",
    ...(input.textOnly
      ? {
          mcp_servers: Object.fromEntries(
            Object.keys(asRecord(savedConfig.mcp_servers)).map((name) => [
              name,
              { enabled: false },
            ]),
          ),
          plugins: Object.fromEntries(
            Object.keys(asRecord(savedConfig.plugins)).map((name) => [
              name,
              { enabled: false },
            ]),
          ),
          apps: {
            _default: { enabled: false },
            ...Object.fromEntries(
              Object.keys(asRecord(savedConfig.apps))
                .filter((name) => name !== "_default")
                .map((name) => [name, { enabled: false }]),
            ),
          },
          project_doc_max_bytes: 0,
          features: {
            shell_tool: false,
            apply_patch_freeform: false,
            multi_agent: false,
            js_repl: false,
            apps: false,
            view_image_tool: false,
          },
        }
      : {}),
    ...(input.mcpServer && !input.textOnly
      ? {
          mcp_servers: {
            [input.mcpServer.name]: {
              url: input.mcpServer.url,
              http_headers: input.mcpServer.headers,
            },
          },
        }
      : {}),
  };
}

/**
 * Codex app-server includes cached input in its total input count. The shared
 * usage contract keeps cache reads separate, so subtract that subset before
 * the catalog prices ordinary input and cache reads at their respective rates.
 */
export function codexTokenUsage(value: unknown, model: string): ProviderUsage {
  const total = asRecord(value);
  const inputTokens = Number(total.inputTokens ?? total.input_tokens ?? 0);
  const cacheReadTokens = Number(
    total.cachedInputTokens ?? total.cache_read_tokens ?? 0,
  );
  return {
    model,
    inputTokens: Math.max(0, inputTokens - cacheReadTokens),
    outputTokens: Number(total.outputTokens ?? total.output_tokens ?? 0),
    reasoningTokens: Number(
      total.reasoningTokens ?? total.reasoning_tokens ?? 0,
    ),
    cacheReadTokens,
    cacheWriteTokens: Number(
      total.cacheWriteTokens ?? total.cache_write_tokens ?? 0,
    ),
    pricingSource: "codex-app-server",
  };
}

class CodexAppServer {
  private process?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly threadListeners = new Map<
    string,
    Set<(message: JsonRpcMessage) => void>
  >();
  private initialized?: Promise<void>;
  private initialization: Record<string, unknown> = {};
  private modelCatalogDirectory?: string;

  private ensureStarted(): Promise<void> {
    this.initialized ??= this.start();
    return this.initialized;
  }

  // The service PATH omits Homebrew and npm, so resolve the install once and
  // use the absolute path for every codex invocation.
  private executable(): string {
    const executable = findExecutable("codex", {
      overrideVariable: "CONTROL_AGENT_CODEX_EXECUTABLE",
    });
    if (!executable) {
      throw new Error(
        "codex was not found. Install it (brew install codex, or npm install -g @openai/codex) or set CONTROL_AGENT_CODEX_EXECUTABLE to its full path.",
      );
    }
    return executable;
  }

  private async start(): Promise<void> {
    const executable = this.executable();
    const modelCatalogPath = await this.createBundledModelCatalog(executable);
    const modelCatalogDirectory = this.modelCatalogDirectory;
    const child = spawn(executable, codexAppServerArgs(modelCatalogPath), {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.process = child;
    child.on("exit", (code, signal) => {
      const error = new Error(
        `Codex app-server exited (${code ?? signal ?? "unknown"})`,
      );
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      // Turns are driven entirely by thread notifications, so a crash would
      // otherwise leave their completion promise pending forever. Signal the
      // disconnect to every listener so active runs fail instead of hanging.
      this.broadcastDisconnect(error.message);
      this.process = undefined;
      this.initialized = undefined;
      void this.removeBundledModelCatalog(modelCatalogDirectory);
    });
    child.on("error", () => {
      void this.removeBundledModelCatalog(modelCatalogDirectory);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) console.error(`codex app-server: ${text}`);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => this.receive(line));
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    this.initialization = asRecord(
      await this.requestDirect("initialize", {
        clientInfo: {
          name: "ai-development-environment-control-agent",
          title: "AI Development Environment",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      }),
    );
    this.notify("initialized", {});
    await this.requestDirect("model/list", {
      cursor: null,
      limit: 1,
      includeHidden: false,
    });
    const modes = asRecord(
      await this.requestDirect("collaborationMode/list", {}),
    );
    const supportsPlan =
      Array.isArray(modes.data) &&
      modes.data.some((entry) => {
        const mode = asRecord(entry);
        return mode.mode === "plan" || mode.name === "plan";
      });
    if (!supportsPlan) {
      child.kill("SIGTERM");
      throw new Error(
        "Codex app-server does not expose plan collaboration mode",
      );
    }
  }

  private async createBundledModelCatalog(executable: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "aide-codex-models-"));
    try {
      // App-server expects a rich remote catalog that OpenAI-compatible model
      // proxies do not expose. A startup catalog avoids that incompatible
      // refresh without changing the configured provider used for inference.
      const { stdout } = await execFileAsync(
        executable,
        ["debug", "models", "--bundled"],
        {
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      const catalogPath = join(directory, "models.json");
      await writeFile(catalogPath, stdout, "utf8");
      this.modelCatalogDirectory = directory;
      return catalogPath;
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private async removeBundledModelCatalog(
    directory = this.modelCatalogDirectory,
  ): Promise<void> {
    if (!directory) return;
    if (this.modelCatalogDirectory === directory) {
      this.modelCatalogDirectory = undefined;
    }
    await rm(directory, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }

  private receive(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      console.error(`Ignoring malformed Codex app-server output: ${line}`);
      return;
    }
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error)
        pending.reject(
          Object.assign(
            new Error(message.error.message || "Codex request failed"),
            {
              code: message.error.code,
            },
          ),
        );
      else pending.resolve(message.result);
      return;
    }
    const params = asRecord(message.params);
    const threadId =
      typeof params.threadId === "string" ? params.threadId : undefined;
    if (threadId) {
      for (const listener of this.threadListeners.get(threadId) ?? [])
        listener(message);
    }
  }

  private write(message: JsonRpcMessage): void {
    if (!this.process?.stdin.writable)
      throw new Error("Codex app-server is unavailable");
    this.process.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
    );
  }

  private requestDirect(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  async request(method: string, params: unknown): Promise<unknown> {
    await this.ensureStarted();
    return this.requestDirect(method, params);
  }

  async writerLockHome(): Promise<string> {
    await this.ensureStarted();
    const { userAgent, codexHome } = this.initialization;
    // 0.147.0 extended the cross-process writer lock to legacy threads.
    const version =
      typeof userAgent === "string" &&
      /^[^/]+\/(\d+)\.(\d+)\.\d+(?:\s|$)/.exec(userAgent);
    if (
      !version ||
      (Number(version[1]) === 0 && Number(version[2]) < 147) ||
      typeof codexHome !== "string" ||
      !isAbsolute(codexHome)
    )
      throw new Error(
        "Verifying inactive threads requires Codex 0.147.0 or newer with a local Codex home.",
      );
    return codexHome;
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  listen(
    threadId: string,
    listener: (message: JsonRpcMessage) => void,
  ): () => void {
    const listeners = this.threadListeners.get(threadId) ?? new Set();
    listeners.add(listener);
    this.threadListeners.set(threadId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.threadListeners.delete(threadId);
    };
  }

  private broadcastDisconnect(message: string): void {
    const notification: JsonRpcMessage = {
      method: "$/serverDisconnected",
      params: { message },
    };
    for (const listeners of this.threadListeners.values()) {
      for (const listener of [...listeners]) listener(notification);
    }
  }

  async close(): Promise<void> {
    this.process?.kill("SIGTERM");
    this.process = undefined;
    this.initialized = undefined;
    await this.removeBundledModelCatalog();
  }
}

function textInput(prompt: string, attachments: StagedAttachment[]) {
  const fileNotes = attachments
    .filter((item) => !item.contentType.startsWith("image/"))
    .map((item) => `- ${item.filename}: ${item.path}`);
  return [
    {
      type: "text",
      text: fileNotes.length
        ? `${prompt}\n\nAttached files are staged at:\n${fileNotes.join("\n")}`
        : prompt,
    },
    ...attachments
      .filter((item) => item.contentType.startsWith("image/"))
      .map((item) => ({ type: "localImage", path: item.path })),
  ];
}

export function codexQuestions(value: unknown): ProviderQuestion[] {
  const candidates = asRecord(value).questions;
  if (!Array.isArray(candidates)) return [];
  return candidates.map((candidate, index) => {
    const question = asRecord(candidate);
    return {
      id: String(question.id ?? index),
      header: typeof question.header === "string" ? question.header : undefined,
      prompt: String(question.question ?? "Question"),
      allowCustom: Boolean(question.isOther),
      options: Array.isArray(question.options)
        ? question.options.map((candidate) => {
            const option = asRecord(candidate);
            return {
              label: String(option.label ?? "Option"),
              description:
                typeof option.description === "string"
                  ? option.description
                  : undefined,
            };
          })
        : [],
    };
  });
}

function answerMap(questions: ProviderQuestion[], value: unknown) {
  const arrays = answerArrays(value);
  return Object.fromEntries(
    questions.map((question, index) => [
      question.id,
      { answers: arrays[index] ?? [] },
    ]),
  );
}

export function codexCompletedFinalAnswer(
  message: JsonRpcMessage,
): string | undefined {
  if (message.method !== "item/completed") return undefined;
  const item = asRecord(asRecord(message.params).item);
  return item.type === "agentMessage" &&
    item.phase === "final_answer" &&
    typeof item.text === "string"
    ? item.text
    : undefined;
}

export class CodexAdapter implements ProviderAdapter {
  readonly key = "CODEX" as const;
  readonly capabilities = {
    webSearch: true,
    questions: true,
    import: true,
    pause: true,
    steering: true,
    resume: true,
    nativeDelete: true,
  } as const;
  private readonly server = new CodexAppServer();
  // thread/delete stops threads loaded by its own server before acquiring the
  // store's writer locks. This server never starts or resumes a thread.
  private readonly cleanupServer = new CodexAppServer();
  private readonly isolatedServers = new Set<CodexAppServer>();
  private readonly hydrationCache = new Map<
    string,
    { updatedAt: string; history: Partial<ProviderImportedRun> }
  >();

  async catalog(): Promise<ProviderCatalog> {
    const models: ProviderCatalog["models"] = [];
    let cursor: string | null = null;
    do {
      const page = asRecord(
        await this.server.request("model/list", {
          cursor,
          limit: 100,
          includeHidden: false,
        }),
      );
      for (const value of Array.isArray(page.data) ? page.data : []) {
        const model = asRecord(value);
        const efforts = Array.isArray(model.supportedReasoningEfforts)
          ? model.supportedReasoningEfforts
              .map((entry) => String(asRecord(entry).reasoningEffort ?? ""))
              .filter(Boolean)
          : [];
        models.push({
          id: String(model.model ?? model.id),
          label: String(model.displayName ?? model.model ?? model.id),
          efforts: ["auto", ...efforts.filter((effort) => effort !== "auto")],
        });
      }
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
    } while (cursor);
    return { models };
  }

  async start(
    input: ProviderStartInput,
    callbacks: ProviderCallbacks,
  ): Promise<ProviderHandle> {
    const isolated = executionEnvironment().AIDE_EXECUTION_MARKER
      ? new CodexAppServer()
      : null;
    const server = isolated ?? this.server;
    if (isolated) this.isolatedServers.add(isolated);
    const cwd = input.run.worktree!.folder;
    const sandbox =
      input.run.kind === "PLAN" ? "read-only" : "danger-full-access";
    let savedConfig: Record<string, unknown> = {};
    if (input.textOnly) {
      const response = asRecord(
        await server.request("config/read", { includeLayers: false, cwd }),
      );
      if (!response.config || typeof response.config !== "object")
        throw new Error(
          "Codex must support isolated configuration reads for AI branch naming",
        );
      savedConfig = asRecord(response.config);
    }
    const config = codexRunConfig(input, savedConfig);
    const threadResult = asRecord(
      input.resumeNativeId
        ? await server.request(
            input.fork === false ? "thread/resume" : "thread/fork",
            {
              threadId: input.resumeNativeId,
              cwd,
              model: input.run.model === "default" ? null : input.run.model,
              approvalPolicy: "never",
              sandbox,
              config,
            },
          )
        : await server.request("thread/start", {
            cwd,
            model: input.run.model === "default" ? null : input.run.model,
            approvalPolicy: "never",
            sandbox,
            config,
            ephemeral: input.textOnly ?? false,
            ...(input.textOnly
              ? {
                  baseInstructions:
                    "Generate text only. Do not use tools, inspect files, or ask questions. Return only one valid Git branch name.",
                }
              : {}),
            experimentalRawEvents: false,
          }),
    );
    const thread = asRecord(threadResult.thread);
    const nativeId = String(thread.id);
    if (!nativeId || nativeId === "undefined")
      throw new Error("Codex did not return a thread ID");
    await callbacks.onNativeId(
      nativeId,
      typeof thread.cliVersion === "string" ? thread.cliVersion : undefined,
      await codexSessionInfo(thread, cwd),
    );

    let turnId = "";
    let stopReason: "PAUSED" | "CANCELLED" | null = null;
    let finalOutput = "";
    let completedFinalAnswer: string | undefined;
    const currentFinalOutput = () => completedFinalAnswer ?? finalOutput;
    let lastUsageSignature = "";
    const pendingQuestions = new Map<
      string,
      { rpcId: string | number; questions: ProviderQuestion[] }
    >();
    let resolveCompletion!: (value: ProviderCompletion) => void;
    const completion = new Promise<ProviderCompletion>((resolve) => {
      resolveCompletion = resolve;
    });

    const unsubscribe = server.listen(nativeId, (message) => {
      void (async () => {
        const params = asRecord(message.params);
        if (message.method === "$/serverDisconnected") {
          unsubscribe();
          resolveCompletion(
            stopReason
              ? { status: stopReason, finalOutput: currentFinalOutput() }
              : {
                  status: "FAILED",
                  finalOutput: currentFinalOutput(),
                  error:
                    firstString(params.message) ||
                    "Codex app-server disconnected",
                },
          );
          return;
        }
        if (message.method === "turn/started") {
          const startedId = asRecord(params.turn).id;
          if (typeof startedId === "string") turnId = startedId;
        }
        if (
          message.method === "item/tool/requestUserInput" &&
          message.id !== undefined
        ) {
          const questions = codexQuestions(params);
          const requestId = String(message.id);
          pendingQuestions.set(requestId, { rpcId: message.id, questions });
          await callbacks.onQuestion(requestId, questions);
          return;
        }
        const text = firstString(
          params.delta ??
            params.message ??
            params.item ??
            params.plan ??
            params.error,
        );
        if (
          message.method === "item/agentMessage/delta" &&
          typeof params.delta === "string"
        ) {
          finalOutput += params.delta;
        }
        if (
          message.method === "item/plan/delta" &&
          typeof params.delta === "string"
        ) {
          finalOutput += params.delta;
        }
        completedFinalAnswer =
          codexCompletedFinalAnswer(message) ?? completedFinalAnswer;
        if (message.method === "thread/tokenUsage/updated") {
          const usage = asRecord(params.tokenUsage ?? params.usage);
          const total = asRecord(usage.total ?? usage);
          const usageSignature = JSON.stringify(total);
          if (usageSignature !== lastUsageSignature) {
            lastUsageSignature = usageSignature;
            await callbacks.onUsage(codexTokenUsage(total, input.run.model));
          }
        }
        // Streaming deltas arrive once per chunk; persisting each as its own
        // event floods the journal. The text is accumulated into finalOutput
        // and the matching completed item still emits a single event.
        if (message.method && !message.method.endsWith("/delta")) {
          await callbacks.onEvent({
            type: message.method.toUpperCase().replaceAll("/", "_"),
            summary: (text || message.method).slice(0, 2_000),
            detailMarkdown: text,
            raw: message,
          });
        }
        if (message.method === "turn/completed") {
          unsubscribe();
          const turn = asRecord(params.turn);
          const status = String(turn.status ?? "completed").toLowerCase();
          if (stopReason)
            resolveCompletion({
              status: stopReason,
              finalOutput: currentFinalOutput(),
            });
          else if (status.includes("fail")) {
            resolveCompletion({
              status: "FAILED",
              finalOutput: currentFinalOutput(),
              error: firstString(turn.error) || "Codex turn failed",
            });
          } else
            resolveCompletion({
              status: "COMPLETED",
              finalOutput: currentFinalOutput(),
            });
        }
      })().catch((error) => {
        unsubscribe();
        resolveCompletion({
          status: "FAILED",
          finalOutput: currentFinalOutput(),
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

    const resolvedModel =
      typeof threadResult.model === "string"
        ? threadResult.model
        : input.run.model;
    const turnResult = asRecord(
      await server.request("turn/start", {
        threadId: nativeId,
        input: textInput(input.prompt, input.attachments),
        model: input.run.model === "default" ? null : input.run.model,
        effort:
          input.run.effort && input.run.effort !== "auto"
            ? input.run.effort
            : null,
        approvalPolicy: "never",
        ...(input.run.kind === "PLAN"
          ? {
              collaborationMode: {
                mode: "plan",
                settings: {
                  model: resolvedModel,
                  reasoning_effort:
                    input.run.effort && input.run.effort !== "auto"
                      ? input.run.effort
                      : null,
                  developer_instructions: null,
                },
              },
            }
          : {}),
      }),
    );
    turnId = String(asRecord(turnResult.turn).id);

    return {
      nativeId,
      completion: isolated
        ? completion.finally(async () => {
            this.isolatedServers.delete(isolated);
            await isolated.close();
          })
        : completion,
      async interrupt(reason) {
        stopReason = reason;
        await server.request("turn/interrupt", { threadId: nativeId, turnId });
      },
      async steer(prompt, attachments) {
        await server.request("turn/steer", {
          threadId: nativeId,
          expectedTurnId: turnId,
          input: textInput(prompt, attachments),
        });
      },
      async answer(requestId, answers) {
        const pending = pendingQuestions.get(requestId);
        if (!pending) throw new Error("Codex question is no longer pending");
        pendingQuestions.delete(requestId);
        server.respond(pending.rpcId, {
          answers: answerMap(pending.questions, answers),
        });
      },
    };
  }

  async assertInactive(nativeId: string, cwd: string): Promise<void> {
    await this.inactiveThreadExists(nativeId, cwd);
  }

  private async inactiveThreadExists(
    nativeId: string,
    cwd: string,
  ): Promise<boolean> {
    const home = await this.cleanupServer.writerLockHome();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nativeId))
      throw new Error("Invalid Codex thread ID for cleanup");
    // A different Codex process can own an unloaded thread. Stale lock files
    // are conservatively retained until Codex sweeps them. The delete RPC
    // re-acquires the actual lock atomically if a writer appears after this check.
    const lock = await lstat(
      join(home, "thread-writer-locks", `${nativeId}.lock`),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (lock)
      throw new Error("Codex thread has a writer lock; its history was kept.");
    let thread: Record<string, unknown>;
    try {
      const response = asRecord(
        await this.cleanupServer.request("thread/read", { threadId: nativeId }),
      );
      thread = asRecord(response.thread);
    } catch (error) {
      // A metadata-only read falls back to persisted storage. This error is
      // returned when neither a live thread nor a persisted record exists.
      if (
        missingCodexThread(error, nativeId) ||
        (error instanceof Error &&
          "code" in error &&
          error.code === -32600 &&
          error.message === `thread not loaded: ${nativeId}`)
      )
        return false;
      throw error;
    }
    if (
      thread.id !== nativeId ||
      typeof thread.cwd !== "string" ||
      resolve(thread.cwd) !== resolve(cwd) ||
      asRecord(thread.status).type !== "notLoaded"
    )
      throw new Error(
        "Codex could not verify an inactive thread in this worktree.",
      );
    const page = asRecord(
      await this.cleanupServer.request("thread/turns/list", {
        threadId: nativeId,
        limit: 1,
        sortDirection: "desc",
        itemsView: "notLoaded",
      }),
    );
    const latest = asRecord(Array.isArray(page.data) ? page.data[0] : null);
    if (
      !["completed", "failed", "interrupted"].includes(String(latest.status)) ||
      typeof latest.completedAt !== "number" ||
      !Number.isFinite(latest.completedAt)
    )
      throw new Error(
        "Codex could not verify that the latest turn finished; its history was kept.",
      );
    return true;
  }

  async delete(
    nativeId: string,
    cwd: string,
    finishedOnly = false,
  ): Promise<void> {
    if (!finishedOnly) {
      await this.server.request("thread/delete", { threadId: nativeId });
      return;
    }
    if (!(await this.inactiveThreadExists(nativeId, cwd))) return;
    try {
      await this.cleanupServer.request("thread/delete", { threadId: nativeId });
    } catch (error) {
      if (!missingCodexThread(error, nativeId)) throw error;
    }
  }

  async discover(
    worktrees: ProviderImportWorktree[],
  ): Promise<ProviderImportedRun[]> {
    const results: ProviderImportedRun[] = [];
    for (const worktree of worktrees) {
      for (const archived of [false, true]) {
        let cursor: string | null = null;
        do {
          const page = asRecord(
            await this.server.request("thread/list", {
              cwd: worktree.folder,
              archived,
              cursor,
              limit: 100,
              sortDirection: "asc",
              sourceKinds: ["cli", "vscode", "exec", "appServer"],
            }),
          );
          const threads = Array.isArray(page.data) ? page.data : [];
          for (const value of threads) {
            const thread = asRecord(value);
            const updatedAtKey = String(thread.updatedAt ?? "");
            const cached = this.hydrationCache.get(String(thread.id));
            // Archiving can move the transcript without changing updatedAt.
            const sessionInfo = await codexSessionInfo(thread, worktree.folder);
            let history: Partial<ProviderImportedRun> = {};
            // Active threads can grow within one updatedAt second.
            const active = asRecord(thread.status).type === "active";
            if (active) this.hydrationCache.delete(String(thread.id));
            if (cached && cached.updatedAt === updatedAtKey && !active) {
              history = cached.history;
            } else {
              let hydratedSuccessfully = false;
              try {
                const detail = asRecord(
                  await this.server.request("thread/read", {
                    threadId: String(thread.id),
                    includeTurns: true,
                  }),
                );
                const hydrated = asRecord(detail.thread);
                if (Array.isArray(hydrated.turns)) {
                  history = codexImportedHistory(hydrated);
                  hydratedSuccessfully = true;
                }
              } catch {
                // Preserve previous enrichment when stored history is unavailable.
              }
              try {
                const path = sessionInfo.nativeTranscriptPath;
                if (path)
                  Object.assign(
                    history,
                    await readCodexTranscriptMetadata(path),
                  );
              } catch {
                // Missing local logs must not prevent metadata or activity imports.
              }
              if (
                !active &&
                hydratedSuccessfully &&
                history.model &&
                history.usage
              ) {
                this.hydrationCache.set(String(thread.id), {
                  updatedAt: updatedAtKey,
                  history,
                });
              }
            }
            results.push({
              nativeId: String(thread.id),
              worktreeId: worktree.id,
              ...history,
              status: active
                ? "IN_PROGRESS"
                : asRecord(thread.status).type === "systemError"
                  ? "FAILED"
                  : (history.status ?? "COMPLETED"),
              archived,
              prompt: String(
                thread.preview ?? thread.name ?? "Imported Codex thread",
              ),
              branch:
                firstString(asRecord(thread.gitInfo).branch) ||
                worktree.branch ||
                undefined,
              createdAt: thread.createdAt
                ? new Date(Number(thread.createdAt) * 1_000).toISOString()
                : undefined,
              updatedAt: thread.updatedAt
                ? new Date(Number(thread.updatedAt) * 1_000).toISOString()
                : undefined,
              rawMetadata: thread,
              sessionInfo,
            });
          }
          cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
        } while (cursor);
      }
    }
    return results;
  }

  async close(): Promise<void> {
    await Promise.all([
      this.server.close(),
      this.cleanupServer.close(),
      ...[...this.isolatedServers].map((server) => server.close()),
    ]);
    this.isolatedServers.clear();
  }
}
