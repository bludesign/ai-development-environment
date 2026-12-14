import { generateBranchName } from "../runs/branch-naming.js";
import { jiraBranchNameCandidates } from "@ai-development-environment/agent-contract/worktrees";
import { randomUUID } from "node:crypto";
import { createWriteStream, watch, type FSWatcher } from "node:fs";
import { mkdtemp, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { spawnExecutionProcess as spawn } from "../execution-recovery.js";

import { normalizeGitOrigin } from "@ai-development-environment/agent-contract/codebases";
import {
  worktreeBranchJobPayload,
  worktreeAutoSyncJobPayload,
  worktreeCommitJobPayload,
  worktreeDeleteJobPayload,
  worktreeDiffPayload,
  worktreeGitInspectPayload,
  worktreeGitOperationPayload,
  worktreeJobPayload,
  worktreeMoveCheckoutJobPayload,
  worktreeMovePushJobPayload,
  worktreePreparationJobPayload,
  worktreeWatchJobPayload,
  type WorktreeActivityReport,
  type WorktreeChange,
  type WorktreeCommit,
  type WorktreeDetail,
  type WorktreeDiffFile,
  type WorktreeInventoryItem,
  type WorktreePushStatus,
  type WorktreeRefreshState,
} from "@ai-development-environment/agent-contract/worktrees";

import { captureCommand, type CaptureResult } from "../capture-command.js";
import { worktreeCodeStateHash } from "../git-code-state.js";
import { withRepositoryMetadata } from "../repository-metadata.js";
import {
  fetchSyncSnapshot,
  fetchPinnedRef,
  snapshotPushLease,
  pinnedForcePushArguments,
  saveSyncPushLease,
  readSyncPushLease,
  clearSyncPushLease,
} from "../git-sync-snapshot.js";
import {
  inspectCodebaseGitState,
  inspectCodebaseStashDiff,
  runCodebaseGitOperation,
} from "./codebases.js";
import {
  executeWorktreePreparations,
  preparationConflictPaths,
  suspendWorktreePreparations,
  type WorktreePreparationResult,
} from "./worktree-preparations.js";
import type { AgentJobHandler, AgentJobHandlerContext } from "./index.js";
import { deleteBuildData, ownedWorktreeBuildData } from "./build-data.js";
import type { BuildDataDeleteResult } from "@ai-development-environment/agent-contract/build-data";

const successfulProcess = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
} as const;
const WATCH_DEBOUNCE_MS = 500;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
]);

type ActiveWorktreeWatch = {
  watchId: string;
  codebaseId: string;
  gitDirectory: string;
  folder: string;
  baseBranch: string | null;
  timeoutMs: number;
  watchers: FSWatcher[];
  reporter: AgentJobHandlerContext["reportWorktreeActivity"];
  timer: ReturnType<typeof setTimeout> | null;
  reporting: boolean;
  pending: boolean;
  headIdentity: string | null;
};

const activeWorktreeWatches = new Map<string, ActiveWorktreeWatch>();

function statusChangeState(value: string): {
  hasStagedChanges: boolean;
  hasUnstagedChanges: boolean;
  hasConflicts: boolean;
} {
  const entries = value.split("\0").filter(Boolean);
  let hasStagedChanges = false;
  let hasUnstagedChanges = false;
  let hasConflicts = false;
  for (let index = 0; index < entries.length; index += 1) {
    const code = entries[index]!.slice(0, 2);
    const untracked = code === "??";
    if (["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(code)) {
      hasConflicts = true;
    }
    if (!untracked && code[0] !== " " && code[0] !== "?" && code[0] !== "!") {
      hasStagedChanges = true;
    }
    if (untracked || (code[1] !== " " && code[1] !== "?" && code[1] !== "!")) {
      hasUnstagedChanges = true;
    }
    if ((code[0] === "R" || code[0] === "C") && entries[index + 1]) {
      index += 1;
    }
  }
  return { hasStagedChanges, hasUnstagedChanges, hasConflicts };
}

async function rebaseInProgress(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const pathResult = await git(
      folder,
      ["rev-parse", "--git-path", name],
      timeoutMs,
      signal,
    );
    if (pathResult.exitCode !== 0) continue;
    const candidate = pathResult.stdout.trim();
    if (!candidate) continue;
    try {
      await stat(isAbsolute(candidate) ? candidate : join(folder, candidate));
      return true;
    } catch {
      // Check the other rebase backend.
    }
  }
  return false;
}

async function gitStatePathExists(
  folder: string,
  name: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const result = requireSuccess(
    await git(
      folder,
      ["rev-parse", "--path-format=absolute", "--git-path", name],
      timeoutMs,
      signal,
    ),
    `Could not resolve Git state path ${name}`,
  );
  const candidate = result.stdout.trim();
  if (!candidate || result.outputTruncated) {
    throw new Error(`Could not resolve Git state path ${name}`);
  }
  return pathExists(candidate);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function inspectWorktreeRefreshState(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WorktreeRefreshState> {
  const [status, rebaseMerge, rebaseApply, mergeInProgress] = await Promise.all(
    [
      git(
        folder,
        [
          "--no-optional-locks",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ],
        timeoutMs,
        signal,
      ),
      gitStatePathExists(folder, "rebase-merge", timeoutMs, signal),
      gitStatePathExists(folder, "rebase-apply", timeoutMs, signal),
      gitStatePathExists(folder, "MERGE_HEAD", timeoutMs, signal),
    ],
  );
  requireSuccess(status, "Could not refresh worktree Git status");
  if (status.outputTruncated) {
    throw new Error("Worktree Git status exceeded the output limit");
  }
  return {
    dirty: Boolean(status.stdout),
    hasConflicts: statusChangeState(status.stdout).hasConflicts,
    rebaseInProgress: rebaseMerge || rebaseApply,
    mergeInProgress,
  };
}

function cleanForAutoBuild(state: WorktreeRefreshState): boolean {
  return !state.dirty && !state.mergeInProgress && !state.rebaseInProgress;
}

export async function inspectAutoBuildState(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const deadline = Date.now() + timeoutMs;
  try {
    const state = await inspectWorktreeRefreshState(folder, timeoutMs, signal);
    let clean = cleanForAutoBuild(state);
    if (clean && (await pathExists(join(folder, ".gitmodules")))) {
      // Git's --ignore-submodules=none override only applies to direct children.
      const modules = requireSuccess(
        await git(
          folder,
          [
            "submodule",
            "foreach",
            "--quiet",
            "--recursive",
            'printf "%s\\0" "$PWD"',
          ],
          deadline - Date.now(),
          signal,
        ),
        "Could not inspect initialized submodules",
      );
      if (modules.outputTruncated) return null;
      for (const path of modules.stdout.split("\0").filter(Boolean)) {
        const nested = await inspectWorktreeRefreshState(
          path,
          deadline - Date.now(),
          signal,
        );
        if (!cleanForAutoBuild(nested)) {
          clean = false;
          break;
        }
      }
    }
    signal.throwIfAborted();
    return { ...state, cleanForAutoBuild: clean };
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

async function reportedWorktreeState(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const strict = await inspectAutoBuildState(folder, timeoutMs, signal);
  // A clean strict status is also clean under the repository's submodule
  // settings. For dirty or incomplete results, preserve the usual Git status.
  let statusText = "";
  if (!strict || strict.dirty) {
    const status = await git(
      folder,
      [
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
      ],
      timeoutMs,
      signal,
    );
    if (status.exitCode === 0) statusText = status.stdout;
  }
  return {
    ...statusChangeState(statusText),
    rebaseInProgress:
      strict?.rebaseInProgress ??
      (await rebaseInProgress(folder, timeoutMs, signal)),
    cleanForAutoBuild: strict?.cleanForAutoBuild ?? false,
  };
}

async function rebaseBranch(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | null> {
  for (const name of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
    const pathResult = await git(
      folder,
      ["rev-parse", "--git-path", name],
      timeoutMs,
      signal,
    );
    if (pathResult.exitCode !== 0) continue;
    const candidate = pathResult.stdout.trim();
    if (!candidate) continue;
    try {
      const headName = (
        await readFile(
          isAbsolute(candidate) ? candidate : join(folder, candidate),
          "utf8",
        )
      ).trim();
      if (headName.startsWith("refs/heads/")) {
        return headName.slice("refs/heads/".length);
      }
    } catch {
      // Check the other rebase backend.
    }
  }
  return null;
}

function closeWorktreeWatch(entry: ActiveWorktreeWatch): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  for (const watcher of entry.watchers) watcher.close();
  entry.watchers.length = 0;
}

export function closeAllWorktreeWatches(): void {
  for (const entry of activeWorktreeWatches.values()) {
    closeWorktreeWatch(entry);
  }
  activeWorktreeWatches.clear();
}

/** Exposes watch ownership so callers can observe that STOP has completed. */
export function worktreeWatchIsActive(
  gitDirectory: string,
  watchId: string,
): boolean {
  return activeWorktreeWatches.get(gitDirectory)?.watchId === watchId;
}

async function flushWorktreeActivity(entry: ActiveWorktreeWatch) {
  if (activeWorktreeWatches.get(entry.gitDirectory) !== entry) return;
  if (entry.reporting) {
    entry.pending = true;
    return;
  }
  entry.reporting = true;
  entry.pending = false;
  try {
    const signal = new AbortController().signal;
    const [changes, symbolicBranch, headResult, codeStateHash] =
      await Promise.all([
        reportedWorktreeState(entry.folder, entry.timeoutMs, signal),
        currentBranch(entry.folder, entry.timeoutMs, signal),
        git(entry.folder, ["rev-parse", "HEAD"], entry.timeoutMs, signal),
        worktreeCodeStateHash(entry.folder, entry.timeoutMs, signal),
      ]);
    const branch =
      symbolicBranch ??
      (changes.rebaseInProgress
        ? await rebaseBranch(entry.folder, entry.timeoutMs, signal)
        : null);
    const headSha = headResult.exitCode === 0 ? headResult.stdout.trim() : null;
    const headIdentity = headSha ? `${branch ?? ""}\0${headSha}` : null;
    const report: WorktreeActivityReport = {
      codebaseId: entry.codebaseId,
      gitDirectory: entry.gitDirectory,
      codeStateHash,
      ...changes,
      pushStatus: await worktreePushStatus(
        entry.folder,
        branch,
        changes,
        entry.timeoutMs,
        signal,
      ),
      observedAt: new Date().toISOString(),
    };
    if (headIdentity && headIdentity !== entry.headIdentity) {
      const upstreamResult = branch
        ? await git(
            entry.folder,
            [
              "rev-parse",
              "--abbrev-ref",
              "--symbolic-full-name",
              "@{upstream}",
            ],
            entry.timeoutMs,
            signal,
          )
        : null;
      const upstream =
        upstreamResult?.exitCode === 0 ? upstreamResult.stdout.trim() : null;
      const upstreamCounts = upstream
        ? await counts(
            entry.folder,
            "HEAD...@{upstream}",
            entry.timeoutMs,
            signal,
          )
        : { ahead: null, behind: null };
      const baseCounts = entry.baseBranch
        ? await counts(
            entry.folder,
            `HEAD...refs/remotes/origin/${entry.baseBranch}`,
            entry.timeoutMs,
            signal,
          )
        : { ahead: null, behind: null };
      Object.assign(report, {
        branch,
        headSha,
        upstream,
        ahead: upstreamCounts.ahead,
        behind: upstreamCounts.behind,
        syncState: worktreeSyncState(branch, upstream, upstreamCounts),
        baseAhead: baseCounts.ahead,
        baseBehind: baseCounts.behind,
      } satisfies Partial<WorktreeActivityReport>);
    }
    await entry.reporter(report);
    if (headIdentity) entry.headIdentity = headIdentity;
  } catch (error) {
    console.error(
      "Could not report worktree activity:",
      error instanceof Error ? error.message : error,
    );
  } finally {
    entry.reporting = false;
    if (
      entry.pending &&
      activeWorktreeWatches.get(entry.gitDirectory) === entry
    ) {
      scheduleWorktreeActivity(entry);
    }
  }
}

function scheduleWorktreeActivity(entry: ActiveWorktreeWatch): void {
  entry.pending = true;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void flushWorktreeActivity(entry);
  }, WATCH_DEBOUNCE_MS);
  entry.timer.unref();
}

type WorktreeEntry = {
  folder: string;
  headSha: string | null;
  branch: string | null;
  detached: boolean;
  prunable: boolean;
};

function cleanError(value: unknown): string {
  return (value instanceof Error ? value.message : String(value))
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
    .slice(0, 2_000);
}

async function command(
  executable: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CaptureResult> {
  return captureCommand({ command: executable, args, timeoutMs, signal, env });
}

async function git(
  folder: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CaptureResult> {
  const execute = () =>
    command("git", ["-C", folder, ...args], timeoutMs, signal, {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    });
  return args[0] === "fetch" || args[0] === "stash"
    ? withRepositoryMetadata(folder, execute, signal)
    : execute();
}

function requireSuccess(
  result: CaptureResult,
  fallback: string,
): CaptureResult {
  if (result.cancelled) throw new Error("Worktree operation was cancelled");
  if (result.timedOut) throw new Error("Worktree operation timed out");
  if (result.exitCode !== 0)
    throw new Error(cleanError(result.stderr || fallback));
  return result;
}

function parseWorktreeList(value: string): WorktreeEntry[] {
  return value
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((block) => {
      const lines = block.split("\n");
      const field = (prefix: string) =>
        lines.find((line) => line.startsWith(prefix))?.slice(prefix.length) ??
        null;
      const branchRef = field("branch ");
      return {
        folder: field("worktree ") ?? "",
        headSha: field("HEAD "),
        branch: branchRef?.replace(/^refs\/heads\//, "") ?? null,
        detached: lines.includes("detached"),
        prunable: lines.some((line) => line.startsWith("prunable")),
      };
    })
    .filter((entry) => Boolean(entry.folder));
}

async function gitDirectory(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  const result = requireSuccess(
    await git(
      folder,
      ["rev-parse", "--path-format=absolute", "--git-dir"],
      timeoutMs,
      signal,
    ),
    "Could not resolve the worktree Git directory",
  );
  return realpath(result.stdout.trim());
}

async function origin(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  const result = requireSuccess(
    await git(folder, ["remote", "get-url", "origin"], timeoutMs, signal),
    "Repository does not have an origin remote",
  );
  return normalizeGitOrigin(result.stdout.trim()).canonicalOrigin;
}

async function validateWorktree<
  T extends { folder: string; gitDirectory: string; expectedOrigin: string },
>(input: T, timeoutMs: number, signal: AbortSignal): Promise<string> {
  const folder = await realpath(input.folder);
  if (!(await stat(folder)).isDirectory())
    throw new Error("Worktree is missing");
  const observedGitDirectory = await gitDirectory(folder, timeoutMs, signal);
  if (observedGitDirectory !== input.gitDirectory) {
    throw new Error("Worktree identity changed; refresh the page");
  }
  if ((await origin(folder, timeoutMs, signal)) !== input.expectedOrigin) {
    throw new Error("Worktree origin changed; refresh the codebase");
  }
  return folder;
}

async function counts(
  folder: string,
  range: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ ahead: number | null; behind: number | null }> {
  const result = await git(
    folder,
    ["rev-list", "--left-right", "--count", range],
    timeoutMs,
    signal,
  );
  if (result.exitCode !== 0) return { ahead: null, behind: null };
  const [left, right] = result.stdout.trim().split(/\s+/).map(Number);
  return Number.isInteger(left) && Number.isInteger(right)
    ? { ahead: left, behind: right }
    : { ahead: null, behind: null };
}

function worktreeSyncState(
  branch: string | null,
  upstream: string | null,
  upstreamCounts: { ahead: number | null; behind: number | null },
) {
  return !branch
    ? ("DETACHED" as const)
    : !upstream
      ? ("NO_UPSTREAM" as const)
      : upstreamCounts.ahead === null || upstreamCounts.behind === null
        ? ("UNKNOWN" as const)
        : upstreamCounts.ahead > 0 && upstreamCounts.behind > 0
          ? ("DIVERGED" as const)
          : upstreamCounts.ahead > 0
            ? ("AHEAD" as const)
            : upstreamCounts.behind > 0
              ? ("BEHIND" as const)
              : ("IN_SYNC" as const);
}

async function worktreePushStatus(
  folder: string,
  branch: string | null,
  changes: { hasStagedChanges: boolean; hasUnstagedChanges: boolean },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WorktreePushStatus> {
  if (changes.hasStagedChanges || changes.hasUnstagedChanges) return "DIRTY";
  if (!branch) return "DETACHED";
  const remoteRef = `refs/remotes/origin/${branch}`;
  if (!(await refExists(folder, remoteRef, timeoutMs, signal))) return "READY";
  const remoteCounts = await counts(
    folder,
    `HEAD...${remoteRef}`,
    timeoutMs,
    signal,
  );
  if (remoteCounts.ahead === null || remoteCounts.behind === null) {
    return "UNKNOWN";
  }
  if (remoteCounts.behind > 0 && remoteCounts.ahead > 0) return "DIVERGED";
  if (remoteCounts.behind > 0) return "BEHIND";
  return "READY";
}

export async function inspectWorktreeItem(
  folderValue: string,
  rootFolder: string,
  baseBranch: string | null,
  primary: boolean,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WorktreeInventoryItem> {
  const checkedAt = new Date().toISOString();
  try {
    const folder = await realpath(folderValue);
    const [gitDir, symbolicBranch, headResult, changes] = await Promise.all([
      gitDirectory(folder, timeoutMs, signal),
      currentBranch(folder, timeoutMs, signal),
      git(folder, ["rev-parse", "HEAD"], timeoutMs, signal),
      reportedWorktreeState(folder, timeoutMs, signal),
    ]);
    const branch =
      symbolicBranch ??
      (changes.rebaseInProgress
        ? await rebaseBranch(folder, timeoutMs, signal)
        : null);
    const upstreamResult = branch
      ? await git(
          folder,
          ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
          timeoutMs,
          signal,
        )
      : null;
    const upstream =
      upstreamResult?.exitCode === 0 ? upstreamResult.stdout.trim() : null;
    const upstreamCounts = upstream
      ? await counts(folder, "HEAD...@{upstream}", timeoutMs, signal)
      : { ahead: null, behind: null };
    const baseCounts = baseBranch
      ? await counts(
          folder,
          `HEAD...refs/remotes/origin/${baseBranch}`,
          timeoutMs,
          signal,
        )
      : { ahead: null, behind: null };
    const syncState = worktreeSyncState(branch, upstream, upstreamCounts);
    return {
      gitDirectory: gitDir,
      folder,
      relativePath: relative(rootFolder, folder) || ".",
      primary,
      branch,
      headSha: headResult.exitCode === 0 ? headResult.stdout.trim() : null,
      codeStateHash: await worktreeCodeStateHash(folder, timeoutMs, signal),
      upstream,
      ahead: upstreamCounts.ahead,
      behind: upstreamCounts.behind,
      syncState,
      baseAhead: baseCounts.ahead,
      baseBehind: baseCounts.behind,
      ...changes,
      pushStatus: await worktreePushStatus(
        folder,
        branch,
        changes,
        timeoutMs,
        signal,
      ),
      availability: "AVAILABLE",
      error: null,
      checkedAt,
    };
  } catch (error) {
    return {
      gitDirectory: folderValue,
      folder: folderValue,
      relativePath: relative(rootFolder, folderValue) || ".",
      primary,
      branch: null,
      headSha: null,
      codeStateHash: null,
      upstream: null,
      ahead: null,
      behind: null,
      syncState: "UNKNOWN",
      baseAhead: null,
      baseBehind: null,
      hasStagedChanges: false,
      hasUnstagedChanges: false,
      rebaseInProgress: false,
      hasConflicts: false,
      pushStatus: "UNKNOWN",
      availability: "ERROR",
      error: cleanError(error),
      checkedAt,
    };
  }
}

export async function discoverWorktrees(
  rootFolderValue: string,
  baseOverrides: Map<string, string | null>,
  knownDefaultBranch: string | null,
  timeoutMs: number,
  signal: AbortSignal,
  withInspection?: (
    gitDirectory: string,
    task: () => Promise<WorktreeInventoryItem>,
    folder: string,
  ) => Promise<WorktreeInventoryItem>,
): Promise<{
  complete: boolean;
  defaultBranch: string | null;
  localBranches: string[];
  remoteBranches: string[];
  worktrees: WorktreeInventoryItem[];
}> {
  const rootFolder = await realpath(rootFolderValue);
  const listWorktrees = async () => {
    const list = requireSuccess(
      await git(
        rootFolder,
        ["worktree", "list", "--porcelain"],
        timeoutMs,
        signal,
      ),
      "Could not list Git worktrees",
    );
    if (list.outputTruncated)
      throw new Error("Git worktree list was truncated");
    return parseWorktreeList(list.stdout).filter((entry) => !entry.prunable);
  };
  const entries = await listWorktrees();
  const remoteHead = await git(
    rootFolder,
    ["ls-remote", "--symref", "origin", "HEAD"],
    timeoutMs,
    signal,
  );
  let defaultBranch =
    remoteHead.stdout.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD/m)?.[1] ??
    null;
  const defaultResult = await git(
    rootFolder,
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    timeoutMs,
    signal,
  );
  if (!defaultBranch) {
    const localDefaultBranch =
      defaultResult.exitCode === 0
        ? defaultResult.stdout.trim().replace(/^origin\//, "")
        : null;
    defaultBranch = localDefaultBranch || knownDefaultBranch;
  }
  const [localBranchesResult, remoteBranchesResult] = await Promise.all([
    git(
      rootFolder,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
      timeoutMs,
      signal,
    ),
    git(
      rootFolder,
      ["for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/origin"],
      timeoutMs,
      signal,
    ),
  ]);
  const localBranches = localBranchesResult.stdout
    .split("\n")
    .map((branch) => branch.trim())
    .filter(Boolean)
    .sort((first, second) => first.localeCompare(second));
  const remoteBranches = remoteBranchesResult.stdout
    .split("\n")
    .map((branch) => branch.trim())
    .filter((branch) => branch && branch !== "HEAD")
    .sort((first, second) => first.localeCompare(second));
  let worktrees: WorktreeInventoryItem[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    let identity: string | null = null;
    try {
      identity = await gitDirectory(entry.folder, timeoutMs, signal);
    } catch {
      // inspectWorktreeItem reports the inaccessible entry.
    }
    const inspect = () =>
      inspectWorktreeItem(
        entry.folder,
        rootFolder,
        (identity && baseOverrides.get(identity)) || defaultBranch,
        index === 0,
        timeoutMs,
        signal,
      );
    worktrees.push(
      await (identity && withInspection
        ? withInspection(identity, inspect, entry.folder)
        : inspect()),
    );
  }
  // A deletion can finish while inspection waits for the checkout lock.
  // Never report a vanished checkout under the error fallback's folder identity.
  if (
    worktrees.some((item) => !item.primary && item.availability === "ERROR")
  ) {
    const registered = new Set(
      (await listWorktrees()).map((entry) => entry.folder),
    );
    worktrees = worktrees.filter(
      (item, index) => item.primary || registered.has(entries[index]!.folder),
    );
  }
  return {
    complete: true,
    defaultBranch,
    localBranches,
    remoteBranches,
    worktrees,
  };
}

function parseNumstat(
  value: string,
): Map<string, [number | null, number | null]> {
  const result = new Map<string, [number | null, number | null]>();
  const entries = value.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!entry) continue;
    const [added, deleted, ...pathParts] = entry.split("\t");
    let path = pathParts.join("\t");
    if (!path && entries[index + 1] && entries[index + 2]) {
      path = entries[index + 2]!;
      index += 2;
    }
    if (!path) continue;
    result.set(path, [
      added === "-" ? null : Number(added),
      deleted === "-" ? null : Number(deleted),
    ]);
  }
  return result;
}

async function untrackedLines(
  folder: string,
  path: string,
): Promise<number | null> {
  try {
    const file = await stat(`${folder}/${path}`);
    if (!file.isFile() || file.size > 1024 * 1024) return null;
    const contents = await readFile(`${folder}/${path}`);
    if (contents.includes(0)) return null;
    const text = contents.toString("utf8");
    return text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  } catch {
    return null;
  }
}

async function inspectChanges(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ changes: WorktreeChange[]; truncated: boolean }> {
  const [statusResult, stagedResult, unstagedResult] = await Promise.all([
    git(
      folder,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      timeoutMs,
      signal,
    ),
    git(folder, ["diff", "--cached", "--numstat", "-z"], timeoutMs, signal),
    git(folder, ["diff", "--numstat", "-z"], timeoutMs, signal),
  ]);
  requireSuccess(statusResult, "Could not inspect worktree changes");
  const stagedCounts = parseNumstat(stagedResult.stdout);
  const unstagedCounts = parseNumstat(unstagedResult.stdout);
  const values = statusResult.stdout.split("\0").filter(Boolean);
  const changes: WorktreeChange[] = [];
  for (
    let index = 0;
    index < values.length && changes.length < 501;
    index += 1
  ) {
    const value = values[index]!;
    const code = value.slice(0, 2);
    const path = value.slice(3);
    const previousPath =
      (code[0] === "R" || code[0] === "C") && values[index + 1]
        ? values[index + 1]!
        : null;
    if (previousPath) index += 1;
    const untracked = code === "??";
    const conflicted = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(
      code,
    );
    const staged = !untracked && code[0] !== " " && code[0] !== "?";
    const unstaged = !untracked && code[1] !== " " && code[1] !== "?";
    const stagedCount = stagedCounts.get(path) ?? [null, null];
    const unstagedCount = unstagedCounts.get(path) ?? [null, null];
    const untrackedCount = untracked
      ? await untrackedLines(folder, path)
      : null;
    changes.push({
      path,
      previousPath,
      changeType: untracked ? "ADDED" : conflicted ? "CONFLICTED" : code,
      staged,
      unstaged,
      untracked,
      conflicted,
      stagedAdditions: stagedCount[0],
      stagedDeletions: stagedCount[1],
      unstagedAdditions: untracked ? untrackedCount : unstagedCount[0],
      unstagedDeletions: untracked ? 0 : unstagedCount[1],
    });
  }
  return { changes: changes.slice(0, 500), truncated: changes.length > 500 };
}

function imagePath(path: string): boolean {
  const extension = path.slice(path.lastIndexOf(".")).toLocaleLowerCase();
  return IMAGE_EXTENSIONS.has(extension);
}

function parseNameStatus(value: string): Array<{
  path: string;
  previousPath: string | null;
  changeType: string;
}> {
  const entries = value.split("\0").filter(Boolean);
  const files: Array<{
    path: string;
    previousPath: string | null;
    changeType: string;
  }> = [];
  for (let index = 0; index < entries.length;) {
    const status = entries[index++] ?? "M";
    const renamed = status.startsWith("R") || status.startsWith("C");
    const first = entries[index++] ?? "";
    const second = renamed ? (entries[index++] ?? "") : null;
    const path = second ?? first;
    if (!path) continue;
    files.push({
      path,
      previousPath: renamed ? first : null,
      changeType: status[0] ?? "M",
    });
  }
  return files;
}

async function diffFiles(
  folder: string,
  range: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WorktreeDiffFile[]> {
  const [status, counts] = await Promise.all([
    git(folder, ["diff", "--name-status", "-z", range], timeoutMs, signal),
    git(folder, ["diff", "--numstat", "-z", range], timeoutMs, signal),
  ]);
  requireSuccess(status, "Could not inspect changed files");
  requireSuccess(counts, "Could not inspect changed line counts");
  const numstat = parseNumstat(counts.stdout);
  return parseNameStatus(status.stdout).map((file) => {
    const [additions, deletions] = numstat.get(file.path) ?? [null, null];
    return {
      ...file,
      additions,
      deletions,
      binary: additions === null && deletions === null,
      image: imagePath(file.path),
    };
  });
}

async function inspectBranchChanges(
  folder: string,
  baseBranch: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ changes: WorktreeDiffFile[]; truncated: boolean }> {
  const mergeBase = requireSuccess(
    await git(
      folder,
      ["merge-base", `refs/remotes/origin/${baseBranch}`, "HEAD"],
      timeoutMs,
      signal,
    ),
    "Could not determine the base-branch merge base",
  ).stdout.trim();
  const files = await diffFiles(
    folder,
    `${mergeBase}..HEAD`,
    timeoutMs,
    signal,
  );
  return { changes: files.slice(0, 500), truncated: files.length > 500 };
}

async function inspectCommits(
  folder: string,
  baseBranch: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ commits: WorktreeCommit[]; truncated: boolean }> {
  const result = requireSuccess(
    await git(
      folder,
      [
        "log",
        "--max-count=101",
        "--format=%x1e%H%x1f%s%x1f%an%x1f%aI%x1f%B%x00",
        "--numstat",
        `refs/remotes/origin/${baseBranch}..HEAD`,
      ],
      timeoutMs,
      signal,
    ),
    "Could not inspect base-relative commits",
  );
  const commits = result.stdout
    .split("\x1e")
    .filter(Boolean)
    .map((block) => {
      const [header = "", stats = ""] = block.split("\x00");
      const [
        sha = "",
        subject = "",
        authorName = "",
        authoredAt = "",
        ...messageParts
      ] = header.split("\x1f");
      const message = messageParts.join("\x1f").replace(/\n$/, "");
      let additions = 0;
      let deletions = 0;
      for (const line of stats.trim().split("\n")) {
        const [added, deleted] = line.split("\t");
        if (/^\d+$/.test(added ?? "")) additions += Number(added);
        if (/^\d+$/.test(deleted ?? "")) deletions += Number(deleted);
      }
      return {
        sha,
        subject,
        message,
        authorName,
        authoredAt,
        additions,
        deletions,
      };
    });
  return { commits: commits.slice(0, 100), truncated: commits.length > 100 };
}

export async function inspectWorktreeDetail(
  folder: string,
  baseBranch: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WorktreeDetail> {
  const [commitResult, changeResult, branchResult, signingResult] =
    await Promise.all([
      inspectCommits(folder, baseBranch, timeoutMs, signal),
      inspectChanges(folder, timeoutMs, signal),
      inspectBranchChanges(folder, baseBranch, timeoutMs, signal),
      git(
        folder,
        ["config", "--bool", "--get", "commit.gpgsign"],
        timeoutMs,
        signal,
      ),
    ]);
  return {
    commits: commitResult.commits,
    changes: changeResult.changes,
    branchChanges: branchResult.changes,
    commitsTruncated: commitResult.truncated,
    changesTruncated: changeResult.truncated,
    branchChangesTruncated: branchResult.truncated,
    commitSigningEnabled:
      signingResult.exitCode === 0 && signingResult.stdout.trim() === "true",
  };
}

type DiffSide =
  | { kind: "GIT"; specification: string }
  | { kind: "FILE"; path: string }
  | null;

async function baseMergeCommit(
  folder: string,
  baseBranch: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  return requireSuccess(
    await git(
      folder,
      ["merge-base", `refs/remotes/origin/${baseBranch}`, "HEAD"],
      timeoutMs,
      signal,
    ),
    "Could not determine the base-branch merge base",
  ).stdout.trim();
}

async function validateDisplayedCommit(
  folder: string,
  baseBranch: string,
  commitSha: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (!/^[0-9a-f]{7,64}$/i.test(commitSha)) {
    throw new Error("Commit SHA is invalid");
  }
  const base = await baseMergeCommit(folder, baseBranch, timeoutMs, signal);
  const [afterBase, beforeHead] = await Promise.all([
    git(
      folder,
      ["merge-base", "--is-ancestor", base, commitSha],
      timeoutMs,
      signal,
    ),
    git(
      folder,
      ["merge-base", "--is-ancestor", commitSha, "HEAD"],
      timeoutMs,
      signal,
    ),
  ]);
  if (afterBase.exitCode !== 0 || beforeHead.exitCode !== 0) {
    throw new Error("Commit is outside the displayed branch history");
  }
}

async function parentCommit(
  folder: string,
  commitSha: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | null> {
  const result = await git(
    folder,
    ["rev-parse", `${commitSha}^`],
    timeoutMs,
    signal,
  );
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

async function gitObjectExists(
  folder: string,
  specification: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  return (
    (await git(folder, ["cat-file", "-e", specification], timeoutMs, signal))
      .exitCode === 0
  );
}

async function comparisonSides(
  input: ReturnType<typeof worktreeDiffPayload>,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ before: DiffSide; after: DiffSide }> {
  if (!input.path) return { before: null, after: null };
  const path = input.path;
  const previousPath = input.previousPath ?? path;
  const currentPath = join(folder, path);
  if (input.scope === "UNTRACKED") {
    return { before: null, after: { kind: "FILE", path: currentPath } };
  }
  if (input.scope === "STAGED") {
    return {
      before: { kind: "GIT", specification: `HEAD:${previousPath}` },
      after: { kind: "GIT", specification: `:${path}` },
    };
  }
  if (input.scope === "UNSTAGED") {
    return {
      before: { kind: "GIT", specification: `:${path}` },
      after: { kind: "FILE", path: currentPath },
    };
  }
  if (input.scope === "COMMIT") {
    const commitSha = input.commitSha!;
    await validateDisplayedCommit(
      folder,
      input.baseBranch,
      commitSha,
      timeoutMs,
      signal,
    );
    const parent = await parentCommit(folder, commitSha, timeoutMs, signal);
    return {
      before: parent
        ? { kind: "GIT", specification: `${parent}:${previousPath}` }
        : null,
      after: { kind: "GIT", specification: `${commitSha}:${path}` },
    };
  }
  const base = await baseMergeCommit(
    folder,
    input.baseBranch,
    timeoutMs,
    signal,
  );
  return {
    before: { kind: "GIT", specification: `${base}:${previousPath}` },
    after: { kind: "GIT", specification: `HEAD:${path}` },
  };
}

function requestedDiffPaths(
  input: ReturnType<typeof worktreeDiffPayload>,
): string[] {
  if (!input.path) return [];
  if (
    input.previousPath &&
    ["STAGED", "COMMIT", "BRANCH"].includes(input.scope)
  ) {
    return [input.previousPath, input.path];
  }
  return [input.path];
}

async function readBoundedFile(
  path: string,
  limit: number,
): Promise<{ contents: Buffer; oversized: boolean }> {
  const file = await open(path, "r");
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new Error("Changed path is not a file");
    if (metadata.size > limit) {
      return { contents: Buffer.alloc(0), oversized: true };
    }
    const buffer = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return {
      contents: buffer.subarray(0, Math.min(length, limit)),
      oversized: length > limit,
    };
  } finally {
    await file.close();
  }
}

function untrackedTextPatch(path: string, contents: Buffer): string {
  const text = contents.toString("utf8");
  const lines = text ? text.split("\n") : [];
  if (text.endsWith("\n")) lines.pop();
  const patch = [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
  ];
  if (lines.length) {
    patch.push(
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
    );
    if (!text.endsWith("\n")) patch.push("\\ No newline at end of file");
  }
  return patch.join("\n");
}

async function availableSide(
  side: DiffSide,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (!side) return false;
  if (side.kind === "GIT") {
    return gitObjectExists(folder, side.specification, timeoutMs, signal);
  }
  try {
    const resolved = await realpath(side.path);
    const difference = relative(folder, resolved);
    return (
      difference !== ".." &&
      !difference.startsWith("../") &&
      (await stat(resolved)).isFile()
    );
  } catch {
    return false;
  }
}

async function inspectRequestedDiff(
  input: ReturnType<typeof worktreeDiffPayload>,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  if (!input.path) {
    if (input.scope === "COMMIT") {
      await validateDisplayedCommit(
        folder,
        input.baseBranch,
        input.commitSha!,
        timeoutMs,
        signal,
      );
      const parent = await parentCommit(
        folder,
        input.commitSha!,
        timeoutMs,
        signal,
      );
      const files = await diffFiles(
        folder,
        parent ? `${parent}..${input.commitSha}` : input.commitSha!,
        timeoutMs,
        signal,
      );
      return { files: files.slice(0, 500), truncated: files.length > 500 };
    }
    if (input.scope === "BRANCH") {
      const result = await inspectBranchChanges(
        folder,
        input.baseBranch,
        timeoutMs,
        signal,
      );
      return { files: result.changes, truncated: result.truncated };
    }
    throw new Error("A file path is required for this diff scope");
  }
  if (input.scope === "COMMIT") {
    await validateDisplayedCommit(
      folder,
      input.baseBranch,
      input.commitSha!,
      timeoutMs,
      signal,
    );
  }
  await validateChangedPath(input, folder, timeoutMs, signal);
  const args = ["diff", "--no-color", "--no-ext-diff", "--unified=3"];
  let oversized = false;
  if (input.scope === "STAGED") args.push("--cached");
  if (input.scope === "COMMIT") {
    const parent = await parentCommit(
      folder,
      input.commitSha!,
      timeoutMs,
      signal,
    );
    args.push(parent ?? `${input.commitSha}^`, input.commitSha!);
  } else if (input.scope === "BRANCH") {
    args.push(
      await baseMergeCommit(folder, input.baseBranch, timeoutMs, signal),
      "HEAD",
    );
  }
  args.push("--", ...requestedDiffPaths(input));
  let patch: string;
  if (input.scope === "UNTRACKED") {
    const bounded = await readBoundedFile(
      join(folder, input.path),
      MAX_DIFF_BYTES,
    );
    const contents = bounded.contents;
    if (bounded.oversized || contents.includes(0)) {
      oversized = bounded.oversized;
      patch = "";
    } else {
      patch = untrackedTextPatch(input.path, contents);
    }
  } else {
    patch = requireSuccess(
      await git(folder, args, timeoutMs, signal),
      "Could not load the file diff",
    ).stdout;
  }
  const sides = await comparisonSides(input, folder, timeoutMs, signal);
  const [beforeAvailable, afterAvailable] = await Promise.all([
    availableSide(sides.before, folder, timeoutMs, signal),
    availableSide(sides.after, folder, timeoutMs, signal),
  ]);
  return {
    files: [],
    patch,
    image: imagePath(input.path),
    binary: !patch && !imagePath(input.path) && !oversized,
    truncated: oversized || Buffer.byteLength(patch) >= MAX_DIFF_BYTES,
    beforeAvailable,
    afterAvailable,
  };
}

async function validateChangedPath(
  input: ReturnType<typeof worktreeDiffPayload>,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (!input.path) throw new Error("A changed file path is required");
  let result: CaptureResult;
  if (input.scope === "UNTRACKED") {
    result = await git(
      folder,
      ["ls-files", "--others", "--exclude-standard", "-z", "--", input.path],
      timeoutMs,
      signal,
    );
  } else {
    const args = ["diff", "--name-status", "-z"];
    if (input.scope === "STAGED") args.push("--cached");
    if (input.scope === "COMMIT") {
      await validateDisplayedCommit(
        folder,
        input.baseBranch,
        input.commitSha!,
        timeoutMs,
        signal,
      );
      const parent = await parentCommit(
        folder,
        input.commitSha!,
        timeoutMs,
        signal,
      );
      args.push(parent ?? `${input.commitSha}^`, input.commitSha!);
    } else if (input.scope === "BRANCH") {
      args.push(
        await baseMergeCommit(folder, input.baseBranch, timeoutMs, signal),
        "HEAD",
      );
    }
    args.push("--", ...requestedDiffPaths(input));
    result = await git(folder, args, timeoutMs, signal);
  }
  requireSuccess(result, "Could not validate the changed file");
  const requested =
    input.scope === "UNTRACKED"
      ? result.stdout.split("\0").filter(Boolean).includes(input.path)
      : parseNameStatus(result.stdout).some(
          (file) =>
            file.path === input.path &&
            (!input.previousPath || file.previousPath === input.previousPath),
        );
  if (!requested) {
    throw new Error("The requested file is outside the displayed diff");
  }
}

export const inspectWorktreeDiff: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeDiffPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  return {
    ...successfulProcess,
    diff: await inspectRequestedDiff(input, folder, timeoutMs, signal),
  };
};

function imageContentType(path: string): string {
  const extension = path.slice(path.lastIndexOf(".")).toLocaleLowerCase();
  return (
    {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".avif": "image/avif",
      ".bmp": "image/bmp",
    }[extension] ?? "application/octet-stream"
  );
}

async function writeGitObject(
  folder: string,
  specification: string,
  destination: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      "git",
      ["-C", folder, "cat-file", "blob", specification],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const output = createWriteStream(destination, { mode: 0o600 });
    let stderr = "";
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectPromise(error instanceof Error ? error : new Error(String(error)));
    };
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(0, 4_000);
    });
    child.stdout.pipe(output);
    child.once("error", fail);
    output.once("error", fail);
    const terminate = () => child.kill("SIGTERM");
    const timer = setTimeout(() => {
      terminate();
      fail(new Error("Image extraction timed out"));
    }, timeoutMs);
    timer.unref();
    const abort = () => {
      terminate();
      fail(new Error("Image extraction was cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (settled) return;
      if (code !== 0) {
        fail(new Error(cleanError(stderr || "Could not extract image")));
        return;
      }
      output.end(() => {
        if (settled) return;
        settled = true;
        resolvePromise();
      });
    });
  });
}

export const downloadWorktreeDiffAsset: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = worktreeDiffPayload(payload);
  if (!input.path || !input.uploadId || !input.side) {
    throw new Error("Diff image path, side, and upload ID are required");
  }
  if (!imagePath(input.path)) throw new Error("Diff asset is not an image");
  if (!context?.uploadBuildArtifact) {
    throw new Error("This agent cannot upload diff images");
  }
  const folder = await validateWorktree(input, timeoutMs, signal);
  await validateChangedPath(input, folder, timeoutMs, signal);
  const sides = await comparisonSides(input, folder, timeoutMs, signal);
  const selected = input.side === "BEFORE" ? sides.before : sides.after;
  if (
    !selected ||
    !(await availableSide(selected, folder, timeoutMs, signal))
  ) {
    throw new Error("The requested image side is unavailable");
  }
  let uploadPath: string;
  let temporaryDirectory: string | null = null;
  try {
    if (selected.kind === "FILE") {
      uploadPath = await realpath(selected.path);
      const difference = relative(folder, uploadPath);
      if (difference === ".." || difference.startsWith("../")) {
        throw new Error("Diff image resolves outside the worktree");
      }
    } else {
      const size = requireSuccess(
        await git(
          folder,
          ["cat-file", "-s", selected.specification],
          timeoutMs,
          signal,
        ),
        "Could not inspect diff image",
      ).stdout.trim();
      if (!/^\d+$/.test(size) || Number(size) > 20 * 1024 * 1024) {
        throw new Error("Diff image exceeds the 20 MiB limit");
      }
      temporaryDirectory = await mkdtemp(join(tmpdir(), "ade-diff-image-"));
      uploadPath = join(temporaryDirectory, basename(input.path));
      await writeGitObject(
        folder,
        selected.specification,
        uploadPath,
        timeoutMs,
        signal,
      );
    }
    const information = await stat(uploadPath);
    if (!information.isFile() || information.size > 20 * 1024 * 1024) {
      throw new Error("Diff image exceeds the 20 MiB limit");
    }
    await context.uploadBuildArtifact({
      uploadId: input.uploadId,
      path: uploadPath,
      filename: basename(input.path),
      contentType: imageContentType(input.path),
      signal,
      timeoutMs,
    });
    return successfulProcess;
  } finally {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
};

export const watchWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = worktreeWatchJobPayload(payload);
  const current = activeWorktreeWatches.get(input.gitDirectory);
  if (input.action === "STOP") {
    if (current?.watchId === input.watchId) {
      closeWorktreeWatch(current);
      activeWorktreeWatches.delete(input.gitDirectory);
    }
    return successfulProcess;
  }

  if (!context) throw new Error("Worktree activity reporting is unavailable");
  const folder = await validateWorktree(input, timeoutMs, signal);
  if (current?.watchId === input.watchId) return successfulProcess;
  if (current) {
    closeWorktreeWatch(current);
    activeWorktreeWatches.delete(input.gitDirectory);
  }

  const entry: ActiveWorktreeWatch = {
    watchId: input.watchId,
    codebaseId: input.codebaseId,
    gitDirectory: input.gitDirectory,
    folder,
    baseBranch: input.baseBranch,
    timeoutMs: Math.min(timeoutMs, 30_000),
    watchers: [],
    reporter: context.reportWorktreeActivity,
    timer: null,
    reporting: false,
    pending: false,
    headIdentity: null,
  };
  activeWorktreeWatches.set(input.gitDirectory, entry);
  try {
    for (const target of new Set([folder, input.gitDirectory])) {
      const watcher = watch(target, { recursive: true }, () =>
        scheduleWorktreeActivity(entry),
      );
      watcher.on("error", (error) => {
        console.error(
          `Worktree watcher failed for ${target}:`,
          error instanceof Error ? error.message : error,
        );
      });
      watcher.unref();
      entry.watchers.push(watcher);
    }
    scheduleWorktreeActivity(entry);
  } catch (error) {
    closeWorktreeWatch(entry);
    activeWorktreeWatches.delete(input.gitDirectory);
    throw error;
  }
  return successfulProcess;
};

export const inspectWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeJobPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  if (!input.baseBranch) throw new Error("A base branch is required");
  return {
    ...successfulProcess,
    detail: await inspectWorktreeDetail(
      folder,
      input.baseBranch,
      timeoutMs,
      signal,
    ),
  };
};

export const inspectWorktreeGit: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeGitInspectPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  if (input.action !== "STASH_DIFF") {
    return {
      ...successfulProcess,
      state:
        input.action === "REFRESH"
          ? await inspectWorktreeRefreshState(folder, timeoutMs, signal)
          : await inspectCodebaseGitState(folder, timeoutMs, signal),
    };
  }
  return {
    ...successfulProcess,
    diff: await inspectCodebaseStashDiff(
      folder,
      input.stashOid,
      timeoutMs,
      signal,
    ),
  };
};

export const commitWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeCommitJobPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  const runGit = async (args: string[], fallback: string) =>
    requireSuccess(await git(folder, args, timeoutMs, signal), fallback);

  if (input.stageAll) {
    await runGit(["add", "--all"], "Could not stage worktree changes");
  } else {
    const current = await inspectChanges(folder, timeoutMs, signal);
    const byPath = new Map(
      current.changes.map((change) => [change.path, change]),
    );
    const selected = input.paths.map((path) => {
      const change = byPath.get(path);
      if (!change) throw new Error(`Worktree change no longer exists: ${path}`);
      return change;
    });
    const head = await git(
      folder,
      ["rev-parse", "--verify", "HEAD"],
      timeoutMs,
      signal,
    );
    if (head.exitCode === 0) {
      await runGit(
        ["reset", "--mixed", "HEAD", "--"],
        "Could not reset the Git index",
      );
    } else {
      await runGit(
        ["rm", "--cached", "-r", "--ignore-unmatch", "."],
        "Could not reset the Git index",
      );
    }
    const selectedPaths = [
      ...new Set(
        selected.flatMap((change) =>
          change.previousPath
            ? [change.previousPath, change.path]
            : [change.path],
        ),
      ),
    ];
    await runGit(
      ["--literal-pathspecs", "add", "--all", "--", ...selectedPaths],
      "Could not stage selected worktree changes",
    );
  }

  const staged = await git(
    folder,
    ["diff", "--cached", "--quiet", "--exit-code"],
    timeoutMs,
    signal,
  );
  if (staged.exitCode === 0) throw new Error("No staged changes to commit");
  if (staged.exitCode !== 1)
    requireSuccess(staged, "Could not inspect staged changes");

  let signed = input.signed;
  if (signed === null) {
    const configured = await git(
      folder,
      ["config", "--bool", "--get", "commit.gpgsign"],
      timeoutMs,
      signal,
    );
    signed = configured.exitCode === 0 && configured.stdout.trim() === "true";
  }
  await runGit(
    ["commit", signed ? "--gpg-sign" : "--no-gpg-sign", "-m", input.message],
    "Commit failed",
  );
  const sha = runGit(["rev-parse", "HEAD"], "Could not read the new commit");
  const subject = runGit(
    ["log", "-1", "--format=%s"],
    "Could not read the new commit subject",
  );
  const [shaResult, subjectResult] = await Promise.all([sha, subject]);
  return {
    ...successfulProcess,
    commit: {
      sha: shaResult.stdout.trim(),
      subject: subjectResult.stdout.trim(),
      signed,
    },
    worktree: await inspectWorktreeItem(
      folder,
      folder,
      input.baseBranch,
      false,
      Math.min(timeoutMs, 30_000),
      signal,
    ),
  };
};

export const operateWorktreeGit: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeGitOperationPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  await runCodebaseGitOperation(folder, input, timeoutMs, signal);
  return {
    ...successfulProcess,
    worktree: await inspectWorktreeItem(
      folder,
      folder,
      input.baseBranch,
      false,
      Math.min(timeoutMs, 30_000),
      signal,
    ),
    state: await inspectCodebaseGitState(
      folder,
      Math.min(timeoutMs, 30_000),
      signal,
    ),
  };
};

async function refExists(
  folder: string,
  ref: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const result = await git(
    folder,
    ["show-ref", "--verify", "--quiet", ref],
    timeoutMs,
    signal,
  );
  return result.exitCode === 0;
}

async function resolveHead(
  folder: string,
  ref: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  return requireSuccess(
    await git(folder, ["rev-parse", ref], timeoutMs, signal),
    `Could not resolve ${ref}`,
  ).stdout.trim();
}

async function isAncestor(
  folder: string,
  ancestor: string,
  descendant: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const result = await git(
    folder,
    ["merge-base", "--is-ancestor", ancestor, descendant],
    timeoutMs,
    signal,
  );
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  requireSuccess(result, "Could not compare Git history");
  return false;
}

async function statusState(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const result = requireSuccess(
    await git(
      folder,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      timeoutMs,
      signal,
    ),
    "Could not inspect worktree changes",
  );
  return statusChangeState(result.stdout);
}

function hasChanges(changes: {
  hasStagedChanges: boolean;
  hasUnstagedChanges: boolean;
}) {
  return changes.hasStagedChanges || changes.hasUnstagedChanges;
}

async function currentBranch(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | null> {
  const result = await git(
    folder,
    ["branch", "--show-current"],
    timeoutMs,
    signal,
  );
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

async function branchChangeSource(
  folder: string,
  expectedBranch: string | null | undefined,
  timeoutMs: number,
  signal: AbortSignal,
) {
  if (expectedBranch === undefined)
    return currentBranch(folder, timeoutMs, signal);
  const result = await git(
    folder,
    ["symbolic-ref", "-q", "HEAD"],
    timeoutMs,
    signal,
  );
  const ref =
    result.exitCode === 1 && !result.cancelled && !result.timedOut
      ? null
      : requireSuccess(
          result,
          "Could not verify the worktree source branch",
        ).stdout.trim();
  const expectedRef =
    expectedBranch === null ? null : `refs/heads/${expectedBranch}`;
  if (ref !== expectedRef) {
    const actual = ref?.replace(/^refs\/heads\//, "") ?? "detached HEAD";
    throw new Error(
      `The worktree branch changed after selection. Expected ${expectedBranch ?? "detached HEAD"}, found ${actual}.`,
    );
  }
  return expectedBranch;
}

async function chooseNewBranch(
  folder: string,
  candidates: string[],
  allowedCurrentBranch: string | null,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  for (const candidate of candidates) {
    if (candidate === allowedCurrentBranch) return candidate;
    const [local, remote] = await Promise.all([
      refExists(folder, `refs/heads/${candidate}`, timeoutMs, signal),
      refExists(folder, `refs/remotes/origin/${candidate}`, timeoutMs, signal),
    ]);
    if (!local && !remote) return candidate;
  }
  throw new Error("Every generated ticket branch name is already taken");
}

async function validateBranchRoot(
  input: { rootFolder: string; expectedOrigin: string; baseBranch: string },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  const rootFolder = await realpath(input.rootFolder);
  if (!(await stat(rootFolder)).isDirectory()) {
    throw new Error("Base repository is missing");
  }
  if ((await origin(rootFolder, timeoutMs, signal)) !== input.expectedOrigin) {
    throw new Error("Repository origin changed; refresh the codebase");
  }
  if (
    !(await refExists(
      rootFolder,
      `refs/remotes/origin/${input.baseBranch}`,
      timeoutMs,
      signal,
    ))
  ) {
    throw new Error(
      "The selected origin base branch is unavailable; fetch and try again",
    );
  }
  return rootFolder;
}

async function existingBranchArgs(
  folder: string,
  branch: string,
  action: "CREATE" | "CHANGE",
  targetFolder: string | null,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string[]> {
  const [local, remote] = await Promise.all([
    refExists(folder, `refs/heads/${branch}`, timeoutMs, signal),
    refExists(folder, `refs/remotes/origin/${branch}`, timeoutMs, signal),
  ]);
  if (!local && !remote) {
    throw new Error(
      `Existing branch ${branch} is unavailable; refresh and try again`,
    );
  }
  if (action === "CREATE") {
    return local
      ? ["worktree", "add", targetFolder!, branch]
      : [
          "worktree",
          "add",
          "--track",
          "-b",
          branch,
          targetFolder!,
          `refs/remotes/origin/${branch}`,
        ];
  }
  return local
    ? ["switch", branch]
    : ["switch", "--track", "-c", branch, `refs/remotes/origin/${branch}`];
}

export const branchWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = worktreeBranchJobPayload(payload);
  if (input.action === "RENAME") {
    return renameWorktreeBranch(input, timeoutMs, signal);
  }
  if (input.aiNaming) {
    const branchName = await generateBranchName(input.aiNaming.naming, signal);
    input.candidates = jiraBranchNameCandidates(branchName).filter(
      (branch) =>
        branch === input.aiNaming!.currentBranch ||
        !input.aiNaming!.takenBranches.includes(branch),
    );
    if (!input.candidates.length)
      throw new Error("Every generated ticket branch name is already taken");
  }
  const rootFolder = await validateBranchRoot(input, timeoutMs, signal);
  const changeFolder =
    input.action === "CHANGE"
      ? await validateWorktree(
          {
            codebaseId: input.codebaseId,
            folder: input.folder!,
            gitDirectory: input.gitDirectory!,
            expectedOrigin: input.expectedOrigin,
            baseBranch: input.baseBranch,
          },
          timeoutMs,
          signal,
        )
      : null;
  const selectBranch = (beforeBranch: string | null) =>
    input.mode === "NEW"
      ? chooseNewBranch(
          rootFolder,
          input.candidates,
          beforeBranch,
          timeoutMs,
          signal,
        )
      : input.candidates[0]!;
  const createBranch = changeFolder ? null : await selectBranch(null);
  const targetFolder =
    changeFolder ??
    join(
      dirname(rootFolder),
      `${basename(rootFolder)}-${createBranch!.replaceAll("/", "-")}`,
    );

  const execute = async () => {
    const beforeBranch = changeFolder
      ? await branchChangeSource(
          changeFolder,
          input.expectedBranch,
          timeoutMs,
          signal,
        )
      : null;
    const branch = createBranch ?? (await selectBranch(beforeBranch));
    return finishBranchWorktree(
      input,
      rootFolder,
      targetFolder,
      branch,
      beforeBranch,
      timeoutMs,
      signal,
    );
  };
  return context?.withOperationResources
    ? context.withOperationResources(
        [
          {
            kind: "PATH",
            key: targetFolder,
            path: targetFolder,
            agentId: context.agentId,
            codebaseId: input.codebaseId,
            mode: "WRITE",
          },
        ],
        execute,
      )
    : execute();
};

async function renameWorktreeBranch(
  input: Extract<
    ReturnType<typeof worktreeBranchJobPayload>,
    { action: "RENAME" }
  >,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const folder = await validateWorktree(input, timeoutMs, signal);
  const rootFolder = await realpath(input.rootFolder);
  await withRepositoryMetadata(
    folder,
    async () => {
      await branchChangeSource(folder, input.expectedBranch, timeoutMs, signal);
      await renameLocalBranch(
        folder,
        input.expectedBranch,
        input.branch,
        timeoutMs,
        signal,
      );
    },
    signal,
  );
  const worktree = await inspectWorktreeItem(
    folder,
    rootFolder,
    input.baseBranch,
    folder === rootFolder,
    Math.min(timeoutMs, 30_000),
    signal,
  );
  if (worktree.availability !== "AVAILABLE") {
    throw new Error(worktree.error || "Could not inspect the renamed branch");
  }
  return {
    ...successfulProcess,
    worktree,
    branch: input.branch,
    renamedFrom: input.expectedBranch,
  };
}

async function renameLocalBranch(
  folder: string,
  source: string,
  target: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const rename = (
    from: string,
    to: string,
    operationSignal: AbortSignal = signal,
  ) =>
    git(folder, ["branch", "-m", "--", from, to], timeoutMs, operationSignal);
  const failure = "Could not rename the worktree branch";
  if (source.toLowerCase() !== target.toLowerCase()) {
    requireSuccess(await rename(source, target), failure);
    return;
  }

  const exactBranchExists = async (
    name: string,
    operationSignal: AbortSignal = signal,
  ) => {
    const ref = `refs/heads/${name}`;
    return requireSuccess(
      await git(
        folder,
        ["for-each-ref", "--format=%(refname)", ref],
        timeoutMs,
        operationSignal,
      ),
      "Could not verify the branch name",
    )
      .stdout.split(/\r?\n/)
      .includes(ref);
  };
  if (await exactBranchExists(target)) {
    throw new Error(`A branch named '${target}' already exists`);
  }

  // A loose ref on a case-insensitive volume can resolve under both names.
  const temporary = `aide-rename-${randomUUID()}`;
  let temporaryMoveSucceeded = false;
  try {
    requireSuccess(await rename(source, temporary), failure);
    temporaryMoveSucceeded = true;
    requireSuccess(await rename(temporary, target), failure);
    if (!(await exactBranchExists(target))) {
      throw new Error(`Git could not store the exact branch name '${target}'`);
    }
  } catch (error) {
    const recoverySignal = new AbortController().signal;
    try {
      const temporaryExists = await exactBranchExists(
        temporary,
        recoverySignal,
      );
      // Git may have moved the ref before reporting a failure updating HEAD.
      if (temporaryMoveSucceeded && !temporaryExists) {
        requireSuccess(
          await rename(target, temporary, recoverySignal),
          "Could not move the branch to its temporary name",
        );
      }
      if (temporaryMoveSucceeded || temporaryExists) {
        requireSuccess(
          await rename(temporary, source, recoverySignal),
          "Could not restore the original branch name",
        );
      }
    } catch (recoveryError) {
      throw new Error(
        `${cleanError(error)}. Could not restore '${source}': ${cleanError(recoveryError)}`,
      );
    }
    throw error;
  }
}

async function finishBranchWorktree(
  input: Exclude<
    ReturnType<typeof worktreeBranchJobPayload>,
    { action: "RENAME" }
  >,
  rootFolder: string,
  targetFolder: string,
  branch: string,
  beforeBranch: string | null,
  timeoutMs: number,
  signal: AbortSignal,
) {
  if (input.action === "CREATE") {
    try {
      await stat(targetFolder);
      throw new Error(`Worktree folder already exists: ${targetFolder}`);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
  }

  let args: string[];
  if (input.mode === "EXISTING") {
    args = await existingBranchArgs(
      rootFolder,
      branch,
      input.action,
      input.action === "CREATE" ? targetFolder : null,
      timeoutMs,
      signal,
    );
  } else if (input.action === "CREATE") {
    args = [
      "worktree",
      "add",
      "--no-track",
      "-b",
      branch,
      targetFolder,
      `refs/remotes/origin/${input.baseBranch}`,
    ];
  } else if (branch === beforeBranch) {
    args = [];
  } else {
    args = [
      "switch",
      "--no-track",
      "-c",
      branch,
      `refs/remotes/origin/${input.baseBranch}`,
    ];
  }

  let stashed = false;
  let preparationsSuspended = false;
  const reapplyPreparations = () =>
    executeWorktreePreparations(
      targetFolder,
      input.preparations,
      "APPLY",
      timeoutMs,
      signal,
    );
  if (
    args.length > 0 &&
    input.action === "CHANGE" &&
    input.preparations.length > 0
  ) {
    const suspended = await suspendWorktreePreparations(
      targetFolder,
      input.preparations,
      timeoutMs,
      signal,
      true,
    );
    preparationsSuspended = true;
    const failed = suspended.filter((item) => item.state === "ERROR");
    if (failed.length > 0) {
      await reapplyPreparations();
      throw new Error(
        failed.map((item) => item.message ?? "Preparation failed").join("; "),
      );
    }
  }
  if (args.length > 0) {
    try {
      let switched = await git(
        input.action === "CREATE" ? rootFolder : targetFolder,
        args,
        timeoutMs,
        signal,
      );
      if (
        switched.exitCode !== 0 &&
        input.action === "CHANGE" &&
        input.stashOnFailure
      ) {
        const stash = requireSuccess(
          await git(
            targetFolder,
            [
              "stash",
              "push",
              "--include-untracked",
              "-m",
              `Automatic stash before switching to ${branch}`,
            ],
            timeoutMs,
            signal,
          ),
          "Could not stash worktree changes",
        );
        stashed = !stash.stdout.toLowerCase().includes("no local changes");
        switched = await git(targetFolder, args, timeoutMs, signal);
        if (switched.exitCode !== 0) {
          throw new Error(
            `${cleanError(switched.stderr || "Branch switch failed after stashing")}. The stash was preserved.`,
          );
        }
      } else {
        requireSuccess(
          switched,
          input.action === "CREATE"
            ? "Could not create the worktree"
            : "Could not change the worktree branch",
        );
      }
    } catch (error) {
      if (preparationsSuspended) await reapplyPreparations();
      throw error;
    }
  }

  let preparations: WorktreePreparationResult[] = [];
  if (input.preparations.length > 0) {
    preparations = await reapplyPreparations();
    const failed = preparations.filter((item) => item.state === "ERROR");
    if (failed.length > 0 && input.action === "CREATE") {
      await git(
        rootFolder,
        ["worktree", "remove", "--force", targetFolder],
        timeoutMs,
        signal,
      );
      if (input.mode === "NEW") {
        await git(rootFolder, ["branch", "-D", branch], timeoutMs, signal);
      }
      throw new Error(
        failed.map((item) => item.message ?? "Preparation failed").join("; "),
      );
    }
  }

  const worktree = await inspectWorktreeItem(
    targetFolder,
    rootFolder,
    input.baseBranch,
    targetFolder === rootFolder,
    Math.min(timeoutMs, 30_000),
    signal,
  );
  if (worktree.availability !== "AVAILABLE") {
    throw new Error(worktree.error || "Could not inspect the updated worktree");
  }
  return {
    ...successfulProcess,
    worktree,
    branch,
    baseBranch: input.baseBranch,
    stashed,
    checkedAt: new Date().toISOString(),
    preparations,
  };
}

export const pushMovedWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeMovePushJobPayload(payload);
  const folder = await validateWorktree(
    {
      codebaseId: input.codebaseId,
      folder: input.folder,
      gitDirectory: input.gitDirectory,
      expectedOrigin: input.expectedOrigin,
      baseBranch: null,
    },
    timeoutMs,
    signal,
  );
  const [branch, headSha, changes] = await Promise.all([
    currentBranch(folder, timeoutMs, signal),
    resolveHead(folder, "HEAD", timeoutMs, signal),
    statusState(folder, timeoutMs, signal),
  ]);
  if (branch !== input.branch || headSha !== input.expectedHeadSha) {
    throw new Error("The source branch changed; refresh and try again");
  }
  if (hasChanges(changes)) {
    throw new Error("Commit or discard source changes before moving");
  }
  requireSuccess(
    await git(folder, ["fetch", "origin"], timeoutMs, signal),
    "Could not fetch origin before moving",
  );
  const remoteRef = `refs/remotes/origin/${branch}`;
  if (
    (await refExists(folder, remoteRef, timeoutMs, signal)) &&
    !(await isAncestor(folder, remoteRef, "HEAD", timeoutMs, signal))
  ) {
    throw new Error(
      "The origin branch contains commits that must be pulled before moving",
    );
  }
  requireSuccess(
    await git(
      folder,
      ["push", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`],
      timeoutMs,
      signal,
    ),
    "Could not push the source branch",
  );
  const pushedHeadSha = await resolveHead(folder, "HEAD", timeoutMs, signal);
  if (pushedHeadSha !== input.expectedHeadSha) {
    throw new Error("The source branch changed while it was being pushed");
  }
  return {
    ...successfulProcess,
    moveId: input.moveId,
    branch,
    headSha: pushedHeadSha,
  };
};

async function updateLocalBranchForMove(
  rootFolder: string,
  branch: string,
  expectedHeadSha: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const localRef = `refs/heads/${branch}`;
  if (!(await refExists(rootFolder, localRef, timeoutMs, signal))) return false;
  const localHead = await resolveHead(rootFolder, localRef, timeoutMs, signal);
  if (localHead === expectedHeadSha) return true;
  if (
    !(await isAncestor(
      rootFolder,
      localHead,
      expectedHeadSha,
      timeoutMs,
      signal,
    ))
  ) {
    throw new Error(
      `Local branch ${branch} has commits that are not on origin; move them before retrying`,
    );
  }
  requireSuccess(
    await git(
      rootFolder,
      ["branch", "-f", branch, expectedHeadSha],
      timeoutMs,
      signal,
    ),
    `Could not fast-forward local branch ${branch}`,
  );
  return true;
}

async function checkedOutBranchFolder(
  rootFolder: string,
  branch: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const result = requireSuccess(
    await git(
      rootFolder,
      ["worktree", "list", "--porcelain"],
      timeoutMs,
      signal,
    ),
    "Could not list destination worktrees",
  );
  return parseWorktreeList(result.stdout).find(
    (entry) => entry.branch === branch,
  )?.folder;
}

export const checkoutMovedWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = worktreeMoveCheckoutJobPayload(payload);
  const rootFolder = await validateBranchRoot(input, timeoutMs, signal);
  const targetFolder =
    input.mode === "NEW"
      ? join(
          dirname(rootFolder),
          `${basename(rootFolder)}-${input.branch.replaceAll("/", "-")}`,
        )
      : input.folder!;
  const execute = () =>
    finishMovedWorktree(input, rootFolder, timeoutMs, signal);
  return context?.withOperationResources
    ? context.withOperationResources(
        [
          {
            kind: "PATH",
            key: targetFolder,
            path: targetFolder,
            agentId: context.agentId,
            codebaseId: input.codebaseId,
            mode: "WRITE",
          },
        ],
        execute,
      )
    : execute();
};

async function finishMovedWorktree(
  input: ReturnType<typeof worktreeMoveCheckoutJobPayload>,
  rootFolder: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const remoteRef = `refs/remotes/origin/${input.branch}`;
  requireSuccess(
    await git(
      rootFolder,
      [
        "fetch",
        "--no-tags",
        "origin",
        `+refs/heads/${input.branch}:${remoteRef}`,
      ],
      timeoutMs,
      signal,
    ),
    `Could not fetch origin/${input.branch}`,
  );
  const remoteHead = await resolveHead(
    rootFolder,
    remoteRef,
    timeoutMs,
    signal,
  );
  if (remoteHead !== input.expectedHeadSha) {
    throw new Error(
      "The origin branch changed after the source push; refresh and retry",
    );
  }

  let targetFolder: string;
  let createdLocalBranch = false;
  let stashed = false;
  const occupiedFolder = await checkedOutBranchFolder(
    rootFolder,
    input.branch,
    timeoutMs,
    signal,
  );
  if (input.mode === "NEW") {
    if (occupiedFolder) {
      throw new Error(
        `Branch ${input.branch} is already checked out in ${occupiedFolder}`,
      );
    }
    targetFolder = join(
      dirname(rootFolder),
      `${basename(rootFolder)}-${input.branch.replaceAll("/", "-")}`,
    );
    try {
      await stat(targetFolder);
      throw new Error(`Worktree folder already exists: ${targetFolder}`);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
    const local = await updateLocalBranchForMove(
      rootFolder,
      input.branch,
      input.expectedHeadSha,
      timeoutMs,
      signal,
    );
    createdLocalBranch = !local;
    requireSuccess(
      await git(
        rootFolder,
        local
          ? ["worktree", "add", targetFolder, input.branch]
          : [
              "worktree",
              "add",
              "--track",
              "-b",
              input.branch,
              targetFolder,
              remoteRef,
            ],
        timeoutMs,
        signal,
      ),
      "Could not create the destination worktree",
    );
  } else {
    targetFolder = await validateWorktree(
      {
        codebaseId: input.codebaseId,
        folder: input.folder!,
        gitDirectory: input.gitDirectory!,
        expectedOrigin: input.expectedOrigin,
        baseBranch: input.baseBranch,
      },
      timeoutMs,
      signal,
    );
    const targetBranch = await currentBranch(targetFolder, timeoutMs, signal);
    const targetChanges = await statusState(targetFolder, timeoutMs, signal);
    if (occupiedFolder) {
      const occupied = await realpath(occupiedFolder);
      if (occupied !== targetFolder) {
        throw new Error(
          `Branch ${input.branch} is checked out in another destination worktree`,
        );
      }
    }
    let switchArgs: string[];
    if (targetBranch === input.branch) {
      const localHead = await resolveHead(
        targetFolder,
        "HEAD",
        timeoutMs,
        signal,
      );
      if (
        localHead !== input.expectedHeadSha &&
        !(await isAncestor(
          targetFolder,
          localHead,
          input.expectedHeadSha,
          timeoutMs,
          signal,
        ))
      ) {
        throw new Error(
          `Local branch ${input.branch} has commits that are not on origin`,
        );
      }
      switchArgs = ["merge", "--ff-only", remoteRef];
    } else {
      const local = await updateLocalBranchForMove(
        rootFolder,
        input.branch,
        input.expectedHeadSha,
        timeoutMs,
        signal,
      );
      switchArgs = local
        ? ["switch", input.branch]
        : ["switch", "--track", "-c", input.branch, remoteRef];
    }

    if (input.stashOnFailure && hasChanges(targetChanges)) {
      const stash = requireSuccess(
        await git(
          targetFolder,
          [
            "stash",
            "push",
            "--include-untracked",
            "-m",
            `Automatic stash before moving to ${input.branch}`,
          ],
          timeoutMs,
          signal,
        ),
        "Could not stash destination changes",
      );
      stashed = !stash.stdout.toLowerCase().includes("no local changes");
    }
    const switched = await git(targetFolder, switchArgs, timeoutMs, signal);
    if (switched.exitCode !== 0) {
      if (!input.stashOnFailure && hasChanges(targetChanges)) {
        return {
          ...successfulProcess,
          moveId: input.moveId,
          outcome: "NEEDS_STASH",
          message: cleanError(
            switched.stderr || "Destination changes block the branch switch",
          ),
        };
      }
      throw new Error(
        `${cleanError(switched.stderr || "Could not check out the moved branch")}${
          stashed ? ". The destination stash was preserved." : ""
        }`,
      );
    }
  }

  requireSuccess(
    await git(
      targetFolder,
      ["branch", "--set-upstream-to", `origin/${input.branch}`, input.branch],
      timeoutMs,
      signal,
    ),
    "Could not configure the destination upstream",
  );
  const checkedOutHead = await resolveHead(
    targetFolder,
    "HEAD",
    timeoutMs,
    signal,
  );
  if (checkedOutHead !== input.expectedHeadSha) {
    throw new Error("The destination did not check out the pushed commit");
  }
  const preparations = await executeWorktreePreparations(
    targetFolder,
    input.preparations,
    "APPLY",
    timeoutMs,
    signal,
  );
  const preparationErrors = preparations.filter(
    (item) => item.state === "ERROR",
  );
  if (preparationErrors.length > 0 && input.mode === "NEW") {
    await git(
      rootFolder,
      ["worktree", "remove", "--force", targetFolder],
      timeoutMs,
      signal,
    );
    if (createdLocalBranch) {
      await git(rootFolder, ["branch", "-D", input.branch], timeoutMs, signal);
    }
    throw new Error(
      preparationErrors
        .map((item) => item.message ?? "Preparation failed")
        .join("; "),
    );
  }
  const worktree = await inspectWorktreeItem(
    targetFolder,
    rootFolder,
    input.baseBranch,
    targetFolder === rootFolder,
    Math.min(timeoutMs, 30_000),
    signal,
  );
  if (worktree.availability !== "AVAILABLE") {
    throw new Error(
      worktree.error || "Could not inspect the destination worktree",
    );
  }
  return {
    ...successfulProcess,
    moveId: input.moveId,
    outcome: "CHECKED_OUT",
    worktree,
    baseBranch: input.baseBranch,
    stashed,
    checkedAt: new Date().toISOString(),
    preparations,
  };
}

export const prepareWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreePreparationJobPayload(payload);
  if ("worktrees" in input) {
    const worktrees = [];
    for (const target of input.worktrees) {
      try {
        const folder = await validateWorktree(
          {
            codebaseId: input.codebaseId,
            folder: target.folder,
            gitDirectory: target.gitDirectory,
            expectedOrigin: input.expectedOrigin,
            baseBranch: null,
          },
          timeoutMs,
          signal,
        );
        const preparations = await executeWorktreePreparations(
          folder,
          input.preparations,
          input.action,
          timeoutMs,
          signal,
        );
        worktrees.push({
          worktreeId: target.worktreeId,
          checkedAt: new Date().toISOString(),
          preparations,
        });
      } catch (error) {
        worktrees.push({
          worktreeId: target.worktreeId,
          checkedAt: new Date().toISOString(),
          preparations: input.preparations.map((definition) => ({
            id: definition.id,
            definitionHash: definition.definitionHash,
            state: "ERROR" as const,
            message: cleanError(error),
          })),
        });
      }
    }
    return { ...successfulProcess, worktrees };
  }
  const folder = await validateWorktree(input, timeoutMs, signal);
  const preparations = await executeWorktreePreparations(
    folder,
    input.preparations,
    input.action,
    timeoutMs,
    signal,
  );
  return {
    ...successfulProcess,
    checkedAt: new Date().toISOString(),
    preparations,
  };
};

export const deleteWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = worktreeDeleteJobPayload(payload);
  const rootFolder = await realpath(input.rootFolder);
  if (!(await stat(rootFolder)).isDirectory()) {
    throw new Error("Base repository is missing");
  }
  if ((await origin(rootFolder, timeoutMs, signal)) !== input.expectedOrigin) {
    throw new Error("Repository origin changed; refresh the codebase");
  }
  const folder = await validateWorktree(
    {
      codebaseId: input.codebaseId,
      folder: input.folder,
      gitDirectory: input.gitDirectory,
      expectedOrigin: input.expectedOrigin,
      baseBranch: null,
    },
    timeoutMs,
    signal,
  );
  if (folder === rootFolder)
    throw new Error("The primary worktree cannot be deleted");
  const listed = parseWorktreeList(
    requireSuccess(
      await git(
        rootFolder,
        ["worktree", "list", "--porcelain"],
        timeoutMs,
        signal,
      ),
      "Could not list worktrees",
    ).stdout,
  );
  const listedIndex = listed.findIndex((entry) => entry.folder === folder);
  if (listedIndex <= 0)
    throw new Error("The primary worktree cannot be deleted");
  const [branch, headSha, changes] = await Promise.all([
    currentBranch(folder, timeoutMs, signal),
    resolveHead(folder, "HEAD", timeoutMs, signal),
    statusState(folder, timeoutMs, signal),
  ]);
  if (branch !== input.branch) {
    throw new Error("The worktree branch changed; refresh and try again");
  }
  if (
    input.requireClean &&
    (hasChanges(changes) || headSha !== input.expectedHeadSha)
  ) {
    throw new Error(
      "The source worktree changed after moving; it was kept for review",
    );
  }
  if (input.deleteRemoteBranch) {
    if (!branch) throw new Error("A detached worktree has no remote branch");
    if (branch === input.defaultBranch) {
      throw new Error("The default remote branch cannot be deleted");
    }
    const remote = await git(
      rootFolder,
      ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`],
      timeoutMs,
      signal,
    );
    if (remote.exitCode === 0) {
      requireSuccess(
        await git(
          rootFolder,
          ["push", "origin", "--delete", branch],
          timeoutMs,
          signal,
        ),
        `Could not delete origin/${branch}`,
      );
    } else if (remote.exitCode !== 2) {
      requireSuccess(remote, `Could not inspect origin/${branch}`);
    }
  }
  const buildDataCleanup: BuildDataDeleteResult & { warnings: string[] } = {
    deleted: [],
    warnings: [],
  };
  let buildDataTargets: Awaited<
    ReturnType<typeof ownedWorktreeBuildData>
  >["targets"] = [];
  try {
    const owned = await ownedWorktreeBuildData(
      folder,
      input.derivedData,
      timeoutMs,
      signal,
      context?.worktreeId,
    );
    buildDataTargets = owned.targets;
    buildDataCleanup.warnings.push(...owned.warnings);
  } catch (error) {
    signal.throwIfAborted();
    buildDataCleanup.warnings.push(
      `Could not inspect build data: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  requireSuccess(
    await git(
      rootFolder,
      ["worktree", "remove", "--force", folder],
      timeoutMs,
      signal,
    ),
    "Could not remove the worktree",
  );
  const deletedAt = new Date().toISOString();
  if (buildDataTargets.length) {
    try {
      const result = (await deleteBuildData(
        { targets: buildDataTargets },
        timeoutMs,
        signal,
        async () => undefined,
        context,
      )) as unknown as BuildDataDeleteResult;
      buildDataCleanup.deleted.push(...result.deleted);
      buildDataCleanup.warnings.push(
        ...result.deleted
          .filter((entry) => !entry.deleted)
          .map(
            (entry) =>
              `${entry.path}: ${entry.error ?? "Could not remove build data"}`,
          ),
      );
    } catch (error) {
      // The Git folder is already gone; report cleanup failure without retaining a ghost worktree.
      buildDataCleanup.warnings.push(
        `Could not remove build data: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (
    branch &&
    (await refExists(rootFolder, `refs/heads/${branch}`, timeoutMs, signal))
  ) {
    requireSuccess(
      await git(rootFolder, ["branch", "-D", branch], timeoutMs, signal),
      `Worktree removed, but local branch ${branch} could not be deleted`,
    );
  }
  return {
    ...successfulProcess,
    moveId: input.moveId,
    deleted: true,
    deletedAt,
    branch,
    remoteBranchDeleted: input.deleteRemoteBranch,
    buildDataCleanup,
  };
};

export const operateWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeJobPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  if (!input.operation) throw new Error("A worktree operation is required");
  const branch = await currentBranch(folder, timeoutMs, signal);
  const upstreamResult = branch
    ? await git(
        folder,
        ["rev-parse", "--abbrev-ref", "@{upstream}"],
        timeoutMs,
        signal,
      )
    : null;
  const upstream =
    upstreamResult?.exitCode === 0 ? upstreamResult.stdout.trim() : null;
  const runGit = async (args: string[], fallback: string) =>
    requireSuccess(await git(folder, args, timeoutMs, signal), fallback);
  let operationOutcome:
    "COMPLETED" | "PREPARATION_CONFLICT" | "REBASE_CONFLICT" = "COMPLETED";
  let preparationConflictPathList: string[] = [];
  let pushedHeadSha: string | undefined;
  let preparationResults: WorktreePreparationResult[] = [];

  const inspectPreparations = () =>
    executeWorktreePreparations(
      folder,
      input.preparations,
      "INSPECT",
      timeoutMs,
      signal,
    );
  const reapplyPreparations = () =>
    executeWorktreePreparations(
      folder,
      input.preparations,
      "APPLY",
      timeoutMs,
      signal,
    );
  const worktreeResult = async () =>
    inspectWorktreeItem(
      folder,
      folder,
      input.baseBranch,
      false,
      Math.min(timeoutMs, 30_000),
      signal,
    );

  switch (input.operation) {
    case "OPEN_EDITOR": {
      if (input.editorVariant === "NONE" || !input.editorVariant) {
        throw new Error("VS Code is disabled in Settings");
      }
      const app =
        input.editorVariant === "CODE_INSIDERS"
          ? "Visual Studio Code - Insiders"
          : "Visual Studio Code";
      requireSuccess(
        await command("open", ["-a", app, folder], timeoutMs, signal),
        `${app} could not be opened`,
      );
      break;
    }
    case "FORCE_PUSH": {
      if (!branch || !upstream)
        throw new Error("Force Push requires a branch with an upstream");
      const lease = await snapshotPushLease(folder, timeoutMs, signal);
      await runGit(pinnedForcePushArguments(lease), "Force push failed");
      break;
    }
    case "SYNC": {
      if (!branch || !upstream)
        throw new Error("Sync requires a branch with an upstream");
      if (!input.baseBranch) throw new Error("Sync requires a base branch");
      const statusResult = await runGit(
        ["status", "--porcelain"],
        "Could not inspect worktree changes",
      );
      if (statusResult.stdout.trim())
        throw new Error("Stash or commit changes before syncing");
      const snapshot = await fetchSyncSnapshot(
        folder,
        `refs/remotes/origin/${input.baseBranch}`,
        timeoutMs,
        signal,
        input.operation === "SYNC",
      );
      const remoteBase = snapshot.baseSha;
      if (snapshot.lease)
        await saveSyncPushLease(input.gitDirectory, snapshot.lease);
      const isCurrent = await git(
        folder,
        ["merge-base", "--is-ancestor", remoteBase, "HEAD"],
        timeoutMs,
        signal,
      );
      if (isCurrent.exitCode !== 0 && isCurrent.exitCode !== 1) {
        requireSuccess(isCurrent, "Could not compare the base branch");
      }
      if (isCurrent.exitCode === 1) {
        preparationConflictPathList = await preparationConflictPaths(
          folder,
          input.preparations,
          remoteBase,
          timeoutMs,
          signal,
        );
        if (
          preparationConflictPathList.length > 0 &&
          !input.forcePreparations
        ) {
          operationOutcome = "PREPARATION_CONFLICT";
          preparationResults = await inspectPreparations();
          return {
            ...successfulProcess,
            outcome: operationOutcome,
            preparationConflictPaths: preparationConflictPathList,
            checkedAt: new Date().toISOString(),
            preparations: preparationResults,
            worktree: await worktreeResult(),
          };
        }
        if (input.forcePreparations) {
          preparationResults = await suspendWorktreePreparations(
            folder,
            input.preparations,
            timeoutMs,
            signal,
          );
          if (preparationResults.some((item) => item.state === "ERROR")) {
            return {
              ...successfulProcess,
              exitCode: 1,
              checkedAt: new Date().toISOString(),
              preparations: preparationResults,
            };
          }
        }
      }
      const rebase =
        isCurrent.exitCode === 0
          ? null
          : await git(folder, ["rebase", remoteBase], timeoutMs, signal);
      if (rebase && rebase.exitCode !== 0) {
        const status = await git(
          folder,
          ["status", "--porcelain=v1", "-z"],
          timeoutMs,
          signal,
        );
        const conflicts =
          status.exitCode === 0 &&
          statusChangeState(status.stdout).hasConflicts;
        if (conflicts && (await rebaseInProgress(folder, timeoutMs, signal))) {
          operationOutcome = "REBASE_CONFLICT";
          const conflictsResult = await git(
            folder,
            ["diff", "--name-only", "--diff-filter=U"],
            timeoutMs,
            signal,
          );
          preparationConflictPathList =
            conflictsResult.exitCode === 0
              ? conflictsResult.stdout.split("\n").filter(Boolean)
              : [];
          preparationResults = input.preparations.map((definition) => ({
            id: definition.id,
            definitionHash: definition.definitionHash,
            state: "SUSPENDED" as const,
          }));
          return {
            ...successfulProcess,
            outcome: operationOutcome,
            preparationConflictPaths: preparationConflictPathList,
            checkedAt: new Date().toISOString(),
            preparations: preparationResults,
            worktree: await worktreeResult(),
          };
        } else {
          await git(folder, ["rebase", "--abort"], timeoutMs, signal);
        }
        if (input.forcePreparations) {
          preparationResults = await reapplyPreparations();
        }
        throw new Error(cleanError(rebase.stderr || "Rebase failed"));
      }
      const push = await git(
        folder,
        pinnedForcePushArguments(snapshot.lease!),
        timeoutMs,
        signal,
      );
      if (push.exitCode !== 0) {
        if (input.forcePreparations) {
          preparationResults = await reapplyPreparations();
        }
        requireSuccess(push, "Sync push failed");
      }
      await clearSyncPushLease(input.gitDirectory);
      preparationResults = input.forcePreparations
        ? await reapplyPreparations()
        : await inspectPreparations();
      break;
    }
    case "REBASE": {
      if (!branch) throw new Error("Rebase requires a branch");
      if (!input.baseBranch) throw new Error("Rebase requires a base branch");
      const statusResult = await runGit(
        ["status", "--porcelain"],
        "Could not inspect worktree changes",
      );
      if (statusResult.stdout.trim())
        throw new Error("Stash or commit changes before rebasing");
      const snapshot = await fetchSyncSnapshot(
        folder,
        `refs/remotes/origin/${input.baseBranch}`,
        timeoutMs,
        signal,
        false,
      );
      const remoteBase = snapshot.baseSha;
      if (snapshot.lease)
        await saveSyncPushLease(input.gitDirectory, snapshot.lease);
      const isCurrent = await git(
        folder,
        ["merge-base", "--is-ancestor", remoteBase, "HEAD"],
        timeoutMs,
        signal,
      );
      if (isCurrent.exitCode !== 0 && isCurrent.exitCode !== 1) {
        requireSuccess(isCurrent, "Could not compare the base branch");
      }
      if (isCurrent.exitCode === 1) {
        preparationConflictPathList = await preparationConflictPaths(
          folder,
          input.preparations,
          remoteBase,
          timeoutMs,
          signal,
        );
        if (
          preparationConflictPathList.length > 0 &&
          !input.forcePreparations
        ) {
          operationOutcome = "PREPARATION_CONFLICT";
          preparationResults = await inspectPreparations();
          return {
            ...successfulProcess,
            outcome: operationOutcome,
            preparationConflictPaths: preparationConflictPathList,
            checkedAt: new Date().toISOString(),
            preparations: preparationResults,
            worktree: await worktreeResult(),
          };
        }
        if (input.forcePreparations) {
          preparationResults = await suspendWorktreePreparations(
            folder,
            input.preparations,
            timeoutMs,
            signal,
          );
          if (preparationResults.some((item) => item.state === "ERROR")) {
            return {
              ...successfulProcess,
              exitCode: 1,
              checkedAt: new Date().toISOString(),
              preparations: preparationResults,
            };
          }
        }
      }
      const rebase =
        isCurrent.exitCode === 0
          ? null
          : await git(folder, ["rebase", remoteBase], timeoutMs, signal);
      if (rebase && rebase.exitCode !== 0) {
        const status = await git(
          folder,
          ["status", "--porcelain=v1", "-z"],
          timeoutMs,
          signal,
        );
        const conflicts =
          status.exitCode === 0 &&
          statusChangeState(status.stdout).hasConflicts;
        if (conflicts && (await rebaseInProgress(folder, timeoutMs, signal))) {
          operationOutcome = "REBASE_CONFLICT";
          const conflictsResult = await git(
            folder,
            ["diff", "--name-only", "--diff-filter=U"],
            timeoutMs,
            signal,
          );
          preparationConflictPathList =
            conflictsResult.exitCode === 0
              ? conflictsResult.stdout.split("\n").filter(Boolean)
              : [];
          preparationResults = input.preparations.map((definition) => ({
            id: definition.id,
            definitionHash: definition.definitionHash,
            state: "SUSPENDED" as const,
          }));
          return {
            ...successfulProcess,
            outcome: operationOutcome,
            preparationConflictPaths: preparationConflictPathList,
            checkedAt: new Date().toISOString(),
            preparations: preparationResults,
            worktree: await worktreeResult(),
          };
        } else {
          await git(folder, ["rebase", "--abort"], timeoutMs, signal);
        }
        if (input.forcePreparations) {
          preparationResults = await reapplyPreparations();
        }
        throw new Error(cleanError(rebase.stderr || "Rebase failed"));
      }
      preparationResults = input.forcePreparations
        ? await reapplyPreparations()
        : await inspectPreparations();
      break;
    }
    case "CANCEL_REBASE": {
      if (!(await rebaseInProgress(folder, timeoutMs, signal))) {
        throw new Error("No rebase is in progress");
      }
      await runGit(["rebase", "--abort"], "Could not cancel rebase");
      await clearSyncPushLease(input.gitDirectory);
      preparationResults = await reapplyPreparations();
      break;
    }
    case "PULL": {
      if (!branch || !upstream)
        throw new Error("Pull requires a branch with an upstream");
      const remote = upstream.split("/")[0] || "origin";
      const upstreamSha = await fetchPinnedRef(
        folder,
        remote,
        "@{upstream}",
        timeoutMs,
        signal,
      );
      // A fast-forward only, rather than `git pull`, whose merge-or-rebase
      // behaviour follows the checkout's own config. Diverged branches stop
      // here with Git's own message; Sync and Rebase are the ways through.
      await runGit(["merge", "--ff-only", upstreamSha], "Pull failed");
      break;
    }
    case "PUBLISH": {
      const publishBranch = input.expectedBranch;
      if (!publishBranch) throw new Error("Publish requires a named branch");
      await branchChangeSource(folder, publishBranch, timeoutMs, signal);
      const ref = `refs/heads/${publishBranch}`;
      await runGit(
        ["push", "--set-upstream", "origin", `${ref}:${ref}`],
        "Publish failed",
      );
      break;
    }
    case "PUSH": {
      if (!branch) throw new Error("Push requires a branch");
      const before = await git(
        folder,
        ["rev-parse", "HEAD"],
        timeoutMs,
        signal,
      );
      const pushed = await runGit(
        upstream
          ? ["push", "--porcelain"]
          : ["push", "--porcelain", "--set-upstream", "origin", "HEAD"],
        upstream ? "Push failed" : "Publish failed",
      );
      const after = await git(
        folder,
        ["rev-parse", "HEAD", "@{upstream}"],
        timeoutMs,
        signal,
      );
      const sha = before.stdout.trim();
      const revisions = after.stdout.trim().split("\n");
      const updatedBranch = pushed.stdout.split("\n").some((line) => {
        const [flag, refs] = line.split("\t");
        return flag === " " && refs?.endsWith(`:refs/heads/${branch}`);
      });
      if (
        updatedBranch &&
        before.exitCode === 0 &&
        after.exitCode === 0 &&
        revisions.length === 2 &&
        revisions.every((revision) => revision === sha)
      )
        pushedHeadSha = sha;
      break;
    }
    case "RESET": {
      if (!branch || !upstream)
        throw new Error("Reset requires a branch with an upstream");
      const remote = upstream.split("/")[0] || "origin";
      const upstreamSha = await fetchPinnedRef(
        folder,
        remote,
        "@{upstream}",
        timeoutMs,
        signal,
      );
      await runGit(["reset", "--hard", upstreamSha], "Reset failed");
      await runGit(["clean", "-fd"], "Could not remove untracked files");
      break;
    }
    case "CLEAR_LOCK":
      await rm(join(input.gitDirectory, "index.lock"), { force: true });
      break;
    case "STASH_ALL":
      await runGit(["stash", "push", "--include-untracked"], "Stash failed");
      break;
    case "STAGE_ALL":
      await runGit(["add", "--all"], "Stage failed");
      break;
    case "UNSTAGE_ALL":
      await runGit(["reset", "--mixed", "HEAD"], "Unstage failed");
      break;
  }

  return {
    ...successfulProcess,
    outcome: operationOutcome,
    preparationConflictPaths: preparationConflictPathList,
    checkedAt: new Date().toISOString(),
    preparations: preparationResults,
    worktree: await worktreeResult(),
    ...(pushedHeadSha ? { pushedHeadSha } : {}),
  };
};

/** Sync only the reviewed revision. Never lease against a newly fetched, unreviewed head. */
async function syncReviewedBranch(
  input: ReturnType<typeof worktreeAutoSyncJobPayload>,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const guard = input.mergeGuard!;
  const branchRef = `refs/heads/${input.expectedBranch}`;
  const run = async (args: string[], message: string) => {
    const result = await git(folder, args, timeoutMs, signal);
    if (result.exitCode !== 0)
      throw new Error(
        `${message}: ${cleanError(result.stderr || result.stdout)}`,
      );
    return result;
  };
  const head = async () =>
    (await run(["rev-parse", "HEAD"], "Could not read HEAD")).stdout.trim();
  const branch = async () =>
    (
      await run(["symbolic-ref", "HEAD"], "Could not verify the source branch")
    ).stdout.trim();
  const clean = async () => {
    if (
      (
        await run(
          ["status", "--porcelain=v1", "-z"],
          "Could not inspect changes",
        )
      ).stdout
    )
      throw new Error("Stash or commit changes before Auto Merge can sync");
  };
  const remoteRevision = async (
    remote: string,
    branch: string,
    message: string,
  ) =>
    (
      await run(
        ["ls-remote", "--heads", "--", remote, `refs/heads/${branch}`],
        message,
      )
    ).stdout
      .trim()
      .split(/\s+/)[0];
  const remoteHead = await remoteRevision(
    "origin",
    input.expectedBranch,
    "Could not read the remote source revision",
  );
  if (remoteHead !== guard.expectedHeadSha)
    throw new Error(
      "The remote source commit changed. Review it before resuming Auto Merge.",
    );
  const syncedTargetSha = guard.targetSha;
  const targetOrigin = normalizeGitOrigin(guard.targetUrl).canonicalOrigin;
  let targetTransport =
    targetOrigin === input.expectedOrigin ? "origin" : guard.targetUrl;
  if (targetTransport !== "origin" && /^https?:/.test(guard.targetUrl)) {
    const sourceUrl = (
      await run(["remote", "get-url", "origin"], "Could not read origin")
    ).stdout.trim();
    const targetUrl = new URL(guard.targetUrl);
    if (sourceUrl.startsWith("ssh://")) {
      const source = new URL(sourceUrl);
      if (source.hostname === targetUrl.hostname) {
        source.pathname = targetUrl.pathname;
        targetTransport = source.toString();
      }
    } else {
      const source = /^([^@]+@([^:]+)):/.exec(sourceUrl);
      if (source?.[2] === targetUrl.hostname)
        targetTransport = `${source[1]}:${targetUrl.pathname.replace(/^\//, "")}`;
    }
  }
  const result = async (outcome: string, headSha?: string) => ({
    ...successfulProcess,
    outcome,
    previousHeadSha: guard.expectedHeadSha,
    syncedHeadSha: headSha ?? (await head()),
    syncedTargetSha,
    checkedAt: new Date().toISOString(),
    preparations: await executeWorktreePreparations(
      folder,
      input.preparations,
      "INSPECT",
      timeoutMs,
      signal,
    ),
    worktree: await inspectWorktreeItem(
      folder,
      folder,
      input.baseBranch,
      false,
      Math.min(timeoutMs, 30_000),
      signal,
    ),
  });
  const push = async (syncedHeadSha: string) => {
    await clean();
    if ((await branch()) !== branchRef || (await head()) !== syncedHeadSha)
      throw new Error(
        "The worktree source commit or branch changed before push",
      );
    await run(
      [
        "push",
        `--force-with-lease=${branchRef}:${guard.expectedHeadSha}`,
        "origin",
        `${syncedHeadSha}:${branchRef}`,
      ],
      "Auto Merge push failed; review the local and remote revisions before resuming",
    );
    if ((await head()) !== syncedHeadSha)
      throw new Error("The worktree source commit changed during push");
    return result("SYNCED", syncedHeadSha);
  };
  if (input.phase === "FINALIZE") {
    const hasNoConflictMarkers = async (...revisions: string[]) =>
      (
        await git(
          folder,
          [
            "-c",
            "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab",
            "diff",
            "--check",
            ...revisions,
          ],
          timeoutMs,
          signal,
        )
      ).exitCode === 0;
    const rebasing = await rebaseInProgress(folder, timeoutMs, signal);
    let syncedHeadSha: string;
    if (rebasing) {
      const rebaseMatches = await Promise.any(
        ["rebase-merge", "rebase-apply"].map(async (directory) => {
          const read = (name: string) =>
            readFile(join(input.gitDirectory, directory, name), "utf8");
          const [original, onto] = await Promise.all([
            read("orig-head"),
            read("onto"),
          ]);
          if (
            original.trim() !== guard.expectedHeadSha ||
            onto.trim() !== syncedTargetSha
          )
            throw new Error(
              "Rebase revisions differ from the reviewed revisions",
            );
          return true;
        }),
      ).catch(() => false);
      if (!rebaseMatches)
        throw new Error(
          "The in-progress rebase does not match the reviewed revisions",
        );
      const unmerged = await run(
        ["ls-files", "--unmerged", "-z"],
        "Could not inspect unresolved conflicts",
      );
      if (unmerged.stdout || !(await hasNoConflictMarkers("--cached")))
        return result("UNRESOLVED");
      const continued = await command(
        "git",
        ["-C", folder, "rebase", "--continue"],
        timeoutMs,
        signal,
        {
          ...process.env,
          GIT_EDITOR: "true",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      );
      if (continued.exitCode !== 0) return result("UNRESOLVED");
      syncedHeadSha = await head();
    } else {
      const original = await run(
        ["rev-parse", "--verify", "ORIG_HEAD"],
        "Could not verify the original rebase revision",
      );
      if (original.stdout.trim() !== guard.expectedHeadSha)
        throw new Error(
          "The completed rebase does not match the reviewed source revision",
        );
      syncedHeadSha = await head();
      const finished = await run(
        ["reflog", "-1", "--format=%H%x00%gs", branchRef],
        "Could not verify how the resolved branch was updated",
      );
      const [revision, operation] = finished.stdout.trim().split("\0");
      if (
        revision !== syncedHeadSha ||
        operation !== `rebase (finish): ${branchRef} onto ${syncedTargetSha}`
      )
        throw new Error(
          "The resolved branch did not finish rebasing onto the reviewed target",
        );
    }
    await run(
      ["merge-base", "--is-ancestor", syncedTargetSha, syncedHeadSha],
      "The resolved branch does not include the reviewed merge target",
    );
    if (
      (await branch()) !== branchRef ||
      (await rebaseInProgress(folder, timeoutMs, signal)) ||
      !(await hasNoConflictMarkers(syncedTargetSha, syncedHeadSha))
    )
      return result("UNRESOLVED");
    const currentTarget = await remoteRevision(
      targetTransport,
      guard.targetBranch,
      "Could not read the remote target revision",
    );
    if (currentTarget !== syncedTargetSha)
      throw new Error(
        "The target commit changed during conflict resolution. Review it before resuming Auto Merge.",
      );
    return push(syncedHeadSha);
  }
  if ((await head()) !== guard.expectedHeadSha)
    throw new Error(
      "The worktree source commit changed. Review it before resuming Auto Merge.",
    );
  await clean();
  // Fetch the provider-reviewed target object without depending on shared FETCH_HEAD.
  await run(
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      targetTransport,
      guard.targetSha,
    ],
    "Could not fetch the merge target",
  );
  const ancestor = await git(
    folder,
    ["merge-base", "--is-ancestor", syncedTargetSha, "HEAD"],
    timeoutMs,
    signal,
  );
  if (ancestor.exitCode !== 0 && ancestor.exitCode !== 1)
    throw new Error("Could not compare the merge target");
  if ((await head()) !== guard.expectedHeadSha)
    throw new Error("The worktree source commit changed during sync");
  await clean();
  if (ancestor.exitCode === 0) return result("NO_CHANGE");
  const paths = await preparationConflictPaths(
    folder,
    input.preparations,
    syncedTargetSha,
    timeoutMs,
    signal,
  );
  if (paths.length)
    return {
      ...(await result("PREPARATION_CONFLICT")),
      preparationConflictPaths: paths,
    };
  const rebase = await git(
    folder,
    ["rebase", syncedTargetSha],
    timeoutMs,
    signal,
  );
  if (rebase.exitCode !== 0) {
    if (await rebaseInProgress(folder, timeoutMs, signal))
      return result("CONFLICT");
    throw new Error(cleanError(rebase.stderr || "Auto Merge rebase failed"));
  }
  return push(await head());
}

export const autoSyncWorktree: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = worktreeAutoSyncJobPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  const runGit = async (args: string[], fallback: string) =>
    requireSuccess(await git(folder, args, timeoutMs, signal), fallback);
  const inspectPreparations = () =>
    executeWorktreePreparations(
      folder,
      input.preparations,
      "INSPECT",
      timeoutMs,
      signal,
    );
  const reapplyPreparations = () =>
    executeWorktreePreparations(
      folder,
      input.preparations,
      "APPLY",
      timeoutMs,
      signal,
    );
  const suspendedPreparations = () =>
    input.preparations.map((definition) => ({
      id: definition.id,
      definitionHash: definition.definitionHash,
      state: "SUSPENDED" as const,
    }));
  const symbolicBranch = await currentBranch(folder, timeoutMs, signal);
  const branch =
    symbolicBranch ??
    (input.phase === "FINALIZE"
      ? await rebaseBranch(folder, timeoutMs, signal)
      : null);
  if (branch !== input.expectedBranch) {
    throw new Error(
      `Auto Sync expected branch ${input.expectedBranch}, but found ${branch ?? "detached HEAD"}`,
    );
  }
  if (input.mergeGuard)
    return syncReviewedBranch(input, folder, timeoutMs, signal);
  const upstreamResult = branch
    ? await git(
        folder,
        ["rev-parse", "--abbrev-ref", "@{upstream}"],
        timeoutMs,
        signal,
      )
    : null;
  const upstream =
    upstreamResult?.exitCode === 0 ? upstreamResult.stdout.trim() : null;
  if (input.phase === "SYNC" && (!branch || !upstream)) {
    throw new Error("Auto Sync requires a branch with an upstream");
  }

  if (input.phase === "FINALIZE") {
    let status = await runGit(
      ["status", "--porcelain=v1", "-z"],
      "Could not inspect worktree changes",
    );
    let changes = statusChangeState(status.stdout);
    const continuingRebase = await rebaseInProgress(folder, timeoutMs, signal);
    if (changes.hasConflicts && !continuingRebase) {
      return {
        ...successfulProcess,
        outcome: "UNRESOLVED",
        checkedAt: new Date().toISOString(),
        preparations: suspendedPreparations(),
        worktree: await inspectWorktreeItem(
          folder,
          folder,
          input.baseBranch,
          false,
          Math.min(timeoutMs, 30_000),
          signal,
        ),
      };
    }
    if (continuingRebase) {
      await runGit(["add", "--all"], "Could not stage resolved conflicts");
      const continued = await command(
        "git",
        ["-C", folder, "rebase", "--continue"],
        timeoutMs,
        signal,
        {
          ...process.env,
          GIT_EDITOR: "true",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      );
      if (continued.exitCode !== 0) {
        return {
          ...successfulProcess,
          outcome: "UNRESOLVED",
          checkedAt: new Date().toISOString(),
          preparations: suspendedPreparations(),
          worktree: await inspectWorktreeItem(
            folder,
            folder,
            input.baseBranch,
            false,
            Math.min(timeoutMs, 30_000),
            signal,
          ),
        };
      }
      status = await runGit(
        ["status", "--porcelain=v1", "-z"],
        "Could not inspect resolved worktree changes",
      );
      changes = statusChangeState(status.stdout);
    }
    if (
      changes.hasConflicts ||
      changes.hasStagedChanges ||
      changes.hasUnstagedChanges ||
      (await rebaseInProgress(folder, timeoutMs, signal))
    ) {
      return {
        ...successfulProcess,
        outcome: "UNRESOLVED",
        checkedAt: new Date().toISOString(),
        preparations: suspendedPreparations(),
        worktree: await inspectWorktreeItem(
          folder,
          folder,
          input.baseBranch,
          false,
          Math.min(timeoutMs, 30_000),
          signal,
        ),
      };
    }
    const finalBranch = await currentBranch(folder, timeoutMs, signal);
    const finalUpstream = finalBranch
      ? await git(
          folder,
          ["rev-parse", "--abbrev-ref", "@{upstream}"],
          timeoutMs,
          signal,
        )
      : null;
    if (
      finalBranch !== input.expectedBranch ||
      finalUpstream?.exitCode !== 0 ||
      !finalUpstream.stdout.trim()
    ) {
      throw new Error(
        `Auto Sync expected branch ${input.expectedBranch} with an upstream`,
      );
    }
    const lease = await readSyncPushLease(
      input.gitDirectory,
      input.expectedBranch,
    );
    const push = await git(
      folder,
      pinnedForcePushArguments(lease),
      timeoutMs,
      signal,
    );
    if (push.exitCode !== 0) {
      await reapplyPreparations();
      requireSuccess(push, "Auto Sync push failed");
    }
    await clearSyncPushLease(input.gitDirectory);
    const preparations = await reapplyPreparations();
    return {
      ...successfulProcess,
      outcome: "SYNCED",
      checkedAt: new Date().toISOString(),
      preparations,
      worktree: await inspectWorktreeItem(
        folder,
        folder,
        input.baseBranch,
        false,
        Math.min(timeoutMs, 30_000),
        signal,
      ),
    };
  }

  const status = await runGit(
    ["status", "--porcelain"],
    "Could not inspect worktree changes",
  );
  if (status.stdout.trim()) {
    throw new Error("Stash or commit changes before Auto Sync can continue");
  }
  const snapshot = await fetchSyncSnapshot(
    folder,
    `refs/remotes/origin/${input.baseBranch}`,
    timeoutMs,
    signal,
  );
  const remoteBase = snapshot.baseSha;
  await saveSyncPushLease(input.gitDirectory, snapshot.lease!);
  const isCurrent = await git(
    folder,
    ["merge-base", "--is-ancestor", remoteBase, "HEAD"],
    timeoutMs,
    signal,
  );
  if (isCurrent.exitCode === 0) {
    const upstreamContainsHead = await git(
      folder,
      ["merge-base", "--is-ancestor", "HEAD", "@{upstream}"],
      timeoutMs,
      signal,
    );
    if (
      upstreamContainsHead.exitCode !== 0 &&
      upstreamContainsHead.exitCode !== 1
    ) {
      throw new Error(
        cleanError(
          upstreamContainsHead.stderr ||
            "Could not compare the upstream branch",
        ),
      );
    }
    if (upstreamContainsHead.exitCode !== 0) {
      await runGit(
        pinnedForcePushArguments(snapshot.lease!),
        "Auto Sync push failed",
      );
      await clearSyncPushLease(input.gitDirectory);
      return {
        ...successfulProcess,
        outcome: "SYNCED",
        checkedAt: new Date().toISOString(),
        preparations: await inspectPreparations(),
        worktree: await inspectWorktreeItem(
          folder,
          folder,
          input.baseBranch,
          false,
          Math.min(timeoutMs, 30_000),
          signal,
        ),
      };
    }
    await clearSyncPushLease(input.gitDirectory);
    return {
      ...successfulProcess,
      outcome: "NO_CHANGE",
      checkedAt: new Date().toISOString(),
      preparations: await inspectPreparations(),
      worktree: await inspectWorktreeItem(
        folder,
        folder,
        input.baseBranch,
        false,
        Math.min(timeoutMs, 30_000),
        signal,
      ),
    };
  }

  const preparationConflictPathList = await preparationConflictPaths(
    folder,
    input.preparations,
    remoteBase,
    timeoutMs,
    signal,
  );
  if (preparationConflictPathList.length > 0 && !input.forcePreparations) {
    return {
      ...successfulProcess,
      outcome: "PREPARATION_CONFLICT",
      preparationConflictPaths: preparationConflictPathList,
      checkedAt: new Date().toISOString(),
      preparations: await inspectPreparations(),
      worktree: await inspectWorktreeItem(
        folder,
        folder,
        input.baseBranch,
        false,
        Math.min(timeoutMs, 30_000),
        signal,
      ),
    };
  }
  let preparationResults: WorktreePreparationResult[] = [];
  if (input.forcePreparations) {
    preparationResults = await suspendWorktreePreparations(
      folder,
      input.preparations,
      timeoutMs,
      signal,
    );
    if (preparationResults.some((item) => item.state === "ERROR")) {
      return {
        ...successfulProcess,
        exitCode: 1,
        checkedAt: new Date().toISOString(),
        preparations: preparationResults,
      };
    }
  }

  const rebase = await git(folder, ["rebase", remoteBase], timeoutMs, signal);
  if (rebase.exitCode !== 0) {
    const conflictStatus = await git(
      folder,
      ["status", "--porcelain=v1", "-z"],
      timeoutMs,
      signal,
    );
    const conflicts =
      conflictStatus.exitCode === 0 &&
      statusChangeState(conflictStatus.stdout).hasConflicts;
    if (conflicts && (await rebaseInProgress(folder, timeoutMs, signal))) {
      return {
        ...successfulProcess,
        outcome: "CONFLICT",
        checkedAt: new Date().toISOString(),
        preparations: suspendedPreparations(),
        worktree: await inspectWorktreeItem(
          folder,
          folder,
          input.baseBranch,
          false,
          Math.min(timeoutMs, 30_000),
          signal,
        ),
      };
    }
    await git(folder, ["rebase", "--abort"], timeoutMs, signal);
    if (input.forcePreparations) await reapplyPreparations();
    throw new Error(cleanError(rebase.stderr || "Auto Sync rebase failed"));
  }
  const push = await git(
    folder,
    pinnedForcePushArguments(snapshot.lease!),
    timeoutMs,
    signal,
  );
  if (push.exitCode !== 0) {
    if (input.forcePreparations) await reapplyPreparations();
    requireSuccess(push, "Auto Sync push failed");
  }
  await clearSyncPushLease(input.gitDirectory);
  preparationResults = input.forcePreparations
    ? await reapplyPreparations()
    : await inspectPreparations();
  return {
    ...successfulProcess,
    outcome: "SYNCED",
    checkedAt: new Date().toISOString(),
    preparations: preparationResults,
    worktree: await inspectWorktreeItem(
      folder,
      folder,
      input.baseBranch,
      false,
      Math.min(timeoutMs, 30_000),
      signal,
    ),
  };
};
