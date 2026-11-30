import { AsyncLocalStorage } from "node:async_hooks";
import {
  spawn as nativeSpawn,
  execFileSync,
  type SpawnOptions,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { configPath } from "./config.js";
import type { ProcessResult } from "./process-runner.js";

export type ExecutionCompletion = {
  status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT";
  result: ProcessResult;
  error?: string;
  cleanupDiagnostics?: Array<{
    message: string;
    createdAt: string;
    fingerprint?: string;
  }>;
  uploadedCleanupDiagnostics?: number;
};

export class ProcessInspectionTimeoutError extends Error {
  constructor() {
    super("Process inspection timed out after 30 seconds");
    this.name = "ProcessInspectionTimeoutError";
  }
}

export class UnverifiedProcessGroupError extends Error {
  constructor(
    readonly group: number,
    readonly diagnostic: string,
    readonly fingerprint: string = diagnostic,
  ) {
    super(
      `Execution cleanup is not verified for process group ${group}; stop the original processes and recovery will retry`,
    );
    this.name = "UnverifiedProcessGroupError";
  }
}

type ExecutionIdentity = {
  agentId: string;
  jobId: string;
  executionToken: string;
};
type ExecutionJournal = ExecutionIdentity & {
  version: 1;
  state: "RUNNING" | "SETTLING" | "SETTLED";
  marker: string;
  groups: number[];
  completion?: ExecutionCompletion;
};
const executions = new AsyncLocalStorage<ExecutionJournal>();
export function executionEnvironment(): Record<string, string> {
  const journal = executions.getStore();
  return journal ? { AIDE_EXECUTION_MARKER: journal.marker } : {};
}
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const journalPath = (identity: ExecutionIdentity) =>
  join(
    dirname(configPath()),
    "executions",
    `${digest(`${identity.agentId}\0${identity.jobId}\0${identity.executionToken}`)}.json`,
  );

function persist(journal: ExecutionJournal): void {
  const path = journalPath(journal);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(journal)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
    if (process.platform !== "win32") {
      const directory = openSync(dirname(path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

// No user command can run until its process group is durably recorded. If the
// agent dies before START, IPC disconnect exits this gate without spawning it.
const PROCESS_GATE = `
import { spawn } from 'node:child_process';
const [marker, command, serializedArgs] = process.argv.slice(2);
let started = false;
process.on('disconnect', () => { if (!started) process.exit(0); });
process.once('message', () => {
  started = true;
  const child = spawn(command, JSON.parse(serializedArgs), { stdio: ['inherit', 'inherit', 'inherit'], env: process.env, shell: false });
  child.once('error', (error) => { console.error(error.message); process.exitCode = 127; process.disconnect?.(); });
  child.once('close', (code, signal) => {
    if (signal) { try { process.kill(process.pid, signal); } catch { process.exitCode = 1; } }
    else process.exitCode = code ?? 1;
    process.disconnect?.();
  });
});
`;

function processGatePath(): string {
  const path = join(dirname(configPath()), "process-gate.mjs");
  try {
    if (readFileSync(path, "utf8") === PROCESS_GATE) return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, PROCESS_GATE, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

/** Native spawn outside a granted job; a journaled process-group gate inside. */
export const spawnExecutionProcess: typeof nativeSpawn = ((
  command: string,
  args: readonly string[] = [],
  options: SpawnOptions = {},
) => {
  const journal = executions.getStore();
  if (!journal) return nativeSpawn(command, args, options);
  if (journal.state !== "RUNNING")
    throw new Error("Cannot start a process after execution cleanup begins");
  if (options.shell)
    throw new Error(
      "Execution recovery requires an explicit command interpreter",
    );
  const baseStdio = Array.isArray(options.stdio)
    ? options.stdio.slice(0, 3)
    : [
        options.stdio ?? "pipe",
        options.stdio ?? "pipe",
        options.stdio ?? "pipe",
      ];
  const child = nativeSpawn(
    process.execPath,
    [
      processGatePath(),
      `aide-execution:${journal.marker}`,
      command,
      JSON.stringify(args),
    ],
    {
      ...options,
      detached: process.platform !== "win32",
      env: {
        ...(options.env ?? process.env),
        AIDE_EXECUTION_MARKER: journal.marker,
      },
      stdio: [...baseStdio, "ipc"] as SpawnOptions["stdio"],
    },
  );
  const nativeKill = child.kill.bind(child);
  let wasSignalled = false;
  child.kill = (signal: NodeJS.Signals | number = "SIGTERM") => {
    if (child.exitCode !== null || child.signalCode !== null)
      return nativeKill(signal);
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, signal);
        wasSignalled = true;
        nativeKill(signal);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    return nativeKill(signal);
  };
  child.once("spawn", () => {
    if (!child.pid || child.killed || wasSignalled) return;
    if (journal.state !== "RUNNING") {
      child.kill("SIGTERM");
      return;
    }
    try {
      journal.groups.push(child.pid);
      persist(journal);
      child.send?.({ start: true }, (error) => {
        if (error) child.kill("SIGTERM");
      });
    } catch (error) {
      // The gate has not received START, so failure cannot leave a mutator.
      child.kill("SIGTERM");
      child.emit(
        "error",
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  });
  return child;
}) as typeof nativeSpawn;

type ProcessEntry = {
  pid: number;
  group: number;
  state: string;
  command: string;
};

function processTable(environment = false): ProcessEntry[] {
  // Keep BSD selection options together: procps rejects BSD `eww` combined
  // with the macOS-style `-axo` selector, so cleanup must use `ax` on both.
  const args = environment
    ? ["axeww", "-o", "pid=,pgid=,stat=,command="]
    : ["axww", "-o", "pid=,pgid=,stat=,command="];
  let output: string;
  try {
    output = execFileSync("/bin/ps", args, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      throw new ProcessInspectionTimeoutError();
    throw error;
  }
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return match
      ? [
          {
            pid: Number(match[1]),
            group: Number(match[2]),
            state: match[3]!,
            command: match[4]!,
          },
        ]
      : [];
  });
}

function liveMembers(group: number): ProcessEntry[] {
  return processTable().filter(
    (entry) => entry.group === group && !entry.state.startsWith("Z"),
  );
}

type GroupMember = { pid: number; markerMatch: "yes" | "no" | "unknown" };

/** An unverified group retains the observations used for the ownership check. */
function unverifiedMembers(
  group: number,
  marker: string,
  members: ProcessEntry[],
): GroupMember[] | undefined {
  const leader = members.find((entry) => entry.pid === group);
  if (leader?.command.includes(`aide-execution:${marker}`)) return;
  const inspected = new Map(
    processTable(true)
      .filter((entry) => entry.group === group)
      .map((entry) => [entry.pid, entry.command]),
  );
  const observations: GroupMember[] = members.map(({ pid, command }) => {
    const withEnvironment = inspected.get(pid);
    if (withEnvironment?.includes(`AIDE_EXECUTION_MARKER=${marker}`))
      return { pid, markerMatch: "yes" };
    // ps can omit either the entire process or its environment.
    const markerMatch =
      !withEnvironment || withEnvironment === command ? "unknown" : "no";
    return { pid, markerMatch };
  });
  const verified = leader
    ? observations.some(
        ({ pid, markerMatch }) => pid === group && markerMatch === "yes",
      )
    : observations.every(({ markerMatch }) => markerMatch === "yes");
  return verified ? undefined : observations;
}

function unverifiedGroupError(
  group: number,
  members: GroupMember[],
): UnverifiedProcessGroupError {
  // Name lookups can race process exit and ps can intermittently omit the
  // environment. Use all members and the ownership decision for each PID.
  const sorted = members.toSorted((a, b) => a.pid - b.pid);
  const fingerprint = digest(
    JSON.stringify([
      group,
      sorted.map(({ pid, markerMatch }) => [pid, markerMatch === "yes"]),
    ]),
  );
  // Give precedence to the members that prevented verification. Emit names
  // from a separate executable-only lookup; argv and environments can contain secrets.
  const listed = [
    ...sorted.filter(({ markerMatch }) => markerMatch !== "yes"),
    ...sorted.filter(({ markerMatch }) => markerMatch === "yes"),
  ].slice(0, 20);
  const names = new Map<number, string>();
  try {
    const output = execFileSync(
      "/bin/ps",
      ["-p", listed.map(({ pid }) => pid).join(","), "-o", "pid=,pgid=,comm="],
      {
        encoding: "utf8",
        timeout: 1_000,
        maxBuffer: 128 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    for (const line of output.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (match && Number(match[2]) === group) {
        const name = basename(match[3]!.trim())
          .replace(/[^\p{L}\p{N}_. +()-]/gu, "?")
          .slice(0, 80);
        if (name) names.set(Number(match[1]), name);
      }
    }
  } catch {
    // A failed or raced diagnostic lookup must not change the cleanup decision.
  }
  const leader = members.some(({ pid }) => pid === group)
    ? "present"
    : "absent";
  const details = listed.map(
    ({ pid, markerMatch }) =>
      `PID ${pid} ${names.get(pid) ?? "unknown"} (marker match: ${markerMatch})`,
  );
  if (members.length > listed.length)
    details.push(`${members.length - listed.length} more omitted`);
  return new UnverifiedProcessGroupError(
    group,
    `Process group ${group} (leader ${leader}): ${details.join(", ")}.`,
    fingerprint,
  );
}

const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });

async function cleanupGroups(
  journal: ExecutionJournal,
  signal?: AbortSignal,
): Promise<void> {
  // START is sent only after recording a group. Pending gates cannot start
  // after settlement changes the journal state, so an empty journal is safe.
  if (!journal.groups.length) return;
  const groups = new Set(journal.groups);
  const ownGroup =
    process.platform !== "win32"
      ? processTable().find((entry) => entry.pid === process.pid)?.group
      : process.pid;
  // Hooks and build tools may detach a helper into another process group.
  // The inherited marker keeps that descendant tied to its execution grant.
  if (process.platform !== "win32") {
    for (const entry of processTable(true)) {
      if (entry.command.includes(`AIDE_EXECUTION_MARKER=${journal.marker}`))
        groups.add(entry.group);
    }
  }
  for (const group of groups) {
    if (
      !Number.isSafeInteger(group) ||
      group <= 1 ||
      group === process.pid ||
      group === ownGroup
    )
      throw new Error(
        "Invalid execution process group; cleanup could not be verified",
      );
    if (process.platform === "win32")
      throw new Error(
        "Interrupted process cleanup requires verification on this platform; the execution claim remains protected",
      );
    let members = liveMembers(group);
    if (!members.length) continue;
    const leader = members.find((entry) => entry.pid === group);
    const unverified = unverifiedMembers(group, journal.marker, members);
    if (unverified) {
      // A different leader proves that the original group ended and its id was
      // reused. Never signal that unrelated process.
      if (leader && journal.groups.includes(group)) continue;
      throw unverifiedGroupError(group, unverified);
    }
    try {
      process.kill(-group, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const grace = Date.now() + 2_000;
    while (
      (members = liveMembers(group)).length &&
      Date.now() < grace &&
      !signal?.aborted
    )
      await delay(25, signal);
    if (members.length) {
      // Verify identity again before escalation; a PID can be reused meanwhile.
      if (unverifiedMembers(group, journal.marker, members))
        throw new Error(
          `Execution process group ${group} changed identity before cleanup completed`,
        );
      try {
        process.kill(-group, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    const deadline = Date.now() + 3_000;
    while (liveMembers(group).length) {
      if (signal?.aborted || Date.now() >= deadline)
        throw new Error(
          `Execution process group ${group} is still active; its claim remains protected`,
        );
      await delay(25, signal);
    }
  }
}

export async function withExecutionJournal<T>(
  identity: ExecutionIdentity,
  task: (execution: {
    cleanupProcesses: () => Promise<void>;
    settle: () => Promise<void>;
    checkpointCompletion: (completion: ExecutionCompletion) => void;
  }) => Promise<T>,
): Promise<T> {
  const journal: ExecutionJournal = {
    ...identity,
    version: 1,
    state: "RUNNING",
    marker: digest(identity.executionToken),
    groups: [],
  };
  persist(journal);
  let settling: Promise<void> | undefined;
  const settle = (): Promise<void> => {
    if (journal.state === "SETTLED") return Promise.resolve();
    return (settling ??= (async () => {
      // Inherited async callbacks must not start another process while the
      // final cleanup is proving that this execution has stopped.
      journal.state = "SETTLING";
      persist(journal);
      await cleanupGroups(journal);
      journal.state = "SETTLED";
      persist(journal);
    })().finally(() => {
      settling = undefined;
    }));
  };
  try {
    return await executions.run(journal, () =>
      task({
        cleanupProcesses: () => cleanupGroups(journal),
        settle,
        checkpointCompletion: (completion) => {
          journal.completion = completion;
          persist(journal);
        },
      }),
    );
  } finally {
    await settle();
  }
}

function readExecutionJournal(
  identity: ExecutionIdentity,
): ExecutionJournal | undefined {
  let journal: ExecutionJournal;
  try {
    journal = JSON.parse(readFileSync(journalPath(identity), "utf8"));
  } catch (error) {
    // A grant without a journal could not have started a user command.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      "Execution journal cannot be read; its claim remains protected",
    );
  }
  if (
    !journal ||
    journal.version !== 1 ||
    journal.agentId !== identity.agentId ||
    journal.jobId !== identity.jobId ||
    journal.executionToken !== identity.executionToken ||
    journal.marker !== digest(identity.executionToken) ||
    !Array.isArray(journal.groups)
  )
    throw new Error(
      "Execution journal identity is invalid; its claim remains protected",
    );
  return journal;
}

/** A finished build survives a restart even when process inspection failed. */
export function executionCompletion(
  identity: ExecutionIdentity,
): ExecutionCompletion | undefined {
  const completion = readExecutionJournal(identity)?.completion;
  if (
    completion &&
    (!["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(
      completion.status,
    ) ||
      !completion.result ||
      typeof completion.result !== "object" ||
      typeof completion.result.cancelled !== "boolean" ||
      typeof completion.result.timedOut !== "boolean" ||
      !(
        completion.result.exitCode === null ||
        Number.isInteger(completion.result.exitCode)
      ) ||
      (completion.cleanupDiagnostics !== undefined &&
        (!Array.isArray(completion.cleanupDiagnostics) ||
          !completion.cleanupDiagnostics.every(
            (entry) =>
              typeof entry?.message === "string" &&
              (entry.fingerprint === undefined ||
                (typeof entry.fingerprint === "string" &&
                  entry.fingerprint.length > 0)) &&
              typeof entry.createdAt === "string" &&
              Number.isFinite(Date.parse(entry.createdAt)),
          ))) ||
      (completion.uploadedCleanupDiagnostics !== undefined &&
        (!Number.isInteger(completion.uploadedCleanupDiagnostics) ||
          completion.uploadedCleanupDiagnostics < 0 ||
          completion.uploadedCleanupDiagnostics >
            (completion.cleanupDiagnostics?.length ?? 0))))
  )
    throw new Error(
      "Execution completion checkpoint is invalid; its claim remains protected",
    );
  return completion;
}

/** Update recovery reporting without losing process groups or settlement state. */
export function checkpointRecoveredCompletion(
  identity: ExecutionIdentity,
  completion: ExecutionCompletion,
): void {
  const journal = readExecutionJournal(identity);
  if (!journal?.completion)
    throw new Error("Build execution completion checkpoint is unavailable");
  journal.completion = completion;
  persist(journal);
}

/** Prove interrupted commands are gone before acknowledging their server grant. */
export async function recoverExecution(
  identity: ExecutionIdentity,
  signal?: AbortSignal,
): Promise<void> {
  const journal = readExecutionJournal(identity);
  if (!journal) return;
  if (journal.state !== "SETTLED") {
    await cleanupGroups(journal, signal);
    journal.state = "SETTLED";
    persist(journal);
  }
}

export function forgetExecution(identity: ExecutionIdentity): void {
  try {
    rmSync(journalPath(identity), { force: true });
  } catch (error) {
    console.error(
      "Could not remove a settled execution journal:",
      error instanceof Error ? error.message : error,
    );
  }
}
