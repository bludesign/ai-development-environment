import {
  lstat,
  opendir,
  readdir,
  realpath,
  readFile,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

import {
  buildDataScanPayload,
  buildDataDeletePayload,
  buildDataTargetsPayload,
  MANAGED_GRADLE_CACHE_DIRECTORY,
  type BuildDataDeleteResult,
  type BuildDataDeleteTarget,
  type BuildDataScanEntry,
  type BuildDataSizeResult,
  type BuildDataTarget,
  type DerivedDataLocationMode,
} from "@ai-development-environment/agent-contract/build-data";
import { parsePlist } from "@ai-development-environment/agent-contract/plist";
import type {
  AgentDiskSpaceConfiguration,
  AgentDiskSpaceReport,
  DiskSpaceVolumeRole,
} from "@ai-development-environment/agent-contract/disk-space";

import { captureCommand } from "../capture-command.js";
import {
  gradleCheckoutIdentity,
  scanAndroidBuildData,
  validateAndroidBuildDataDelete,
  verifyGradleDirectoryContents,
  type RecordedGradleModules,
} from "./android-build-data.js";
import type { AgentJobHandler } from "./index.js";

export { gradleCheckoutIdentity } from "./android-build-data.js";

const successfulProcess = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
} as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeRelativePath(value: string): boolean {
  if (!value || value.includes("\0") || isAbsolute(value)) return false;
  const normalized = value.replaceAll("\\", "/");
  return (
    normalized !== "." &&
    normalized.split("/").every((part) => part && part !== ".." && part !== ".")
  );
}

export async function configuredRoots(
  payload: ReturnType<typeof buildDataScanPayload>,
): Promise<string[]> {
  const roots = await legacyConfiguredRoots(payload);
  if (payload.managedRoot) {
    if (!isAbsolute(payload.managedRoot))
      throw new Error("Managed Derived Data root must be absolute");
    roots.push(resolve(payload.managedRoot));
  }
  return [...new Set(roots)];
}

async function legacyConfiguredRoots(
  payload: ReturnType<typeof buildDataScanPayload>,
): Promise<string[]> {
  if (payload.mode === "DEFAULT") {
    return [join(homedir(), "Library", "Developer", "Xcode", "DerivedData")];
  }
  if (payload.mode === "ABSOLUTE") {
    if (!payload.path || !isAbsolute(payload.path)) {
      throw new Error("Absolute Derived Data mode requires an absolute path");
    }
    return [resolve(payload.path)];
  }
  if (!payload.path || !safeRelativePath(payload.path)) {
    throw new Error("Relative Derived Data mode requires a safe relative path");
  }
  return payload.worktrees.map((worktree) =>
    resolve(worktree.folder, payload.path!),
  );
}

async function workspacePath(
  plistPath: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted();
  try {
    const result = await captureCommand({
      command: "/usr/bin/plutil",
      args: ["-extract", "WorkspacePath", "raw", "-o", "-", plistPath],
      timeoutMs: Math.min(timeoutMs, 5_000),
      signal,
    });
    signal.throwIfAborted();
    const value = result.stdout.trim();
    return result.exitCode === 0 && value ? value : null;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

async function scanRoot(
  configuredRoot: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ entries: BuildDataScanEntry[]; warning: string | null }> {
  signal.throwIfAborted();
  let rootPath: string;
  try {
    rootPath = await realpath(configuredRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { entries: [], warning: null };
    }
    return {
      entries: [],
      warning: `${configuredRoot}: ${errorMessage(error)}`,
    };
  }

  let children;
  try {
    children = await readdir(rootPath, { withFileTypes: true });
  } catch (error) {
    return {
      entries: [],
      warning: `${rootPath}: ${errorMessage(error)}`,
    };
  }

  const entries: BuildDataScanEntry[] = [];
  const rootStats = await stat(rootPath);
  const volumeId = String(rootStats.dev);
  for (const child of children) {
    signal.throwIfAborted();
    if (!child.isDirectory()) continue;
    const path = join(rootPath, child.name);
    const information = await lstat(path);
    let projectPath = await workspacePath(
      join(path, "info.plist"),
      timeoutMs,
      signal,
    );
    try {
      const ownership = JSON.parse(
        await readFile(join(path, ".aide-worktree.json"), "utf8"),
      );
      if (
        ownership.version === 1 &&
        ownership.worktreeId === child.name &&
        typeof ownership.folder === "string" &&
        isAbsolute(ownership.folder)
      )
        projectPath = ownership.folder;
    } catch {
      // Legacy Xcode caches identify ownership through info.plist instead.
    }
    entries.push({
      path,
      rootPath,
      name: child.name,
      kind: projectPath
        ? "PROJECT"
        : child.name.toLocaleLowerCase().endsWith(".noindex")
          ? "SHARED_CACHE"
          : "PENDING",
      workspacePath: projectPath,
      modifiedAt: information.mtime.toISOString(),
      volumeId,
    });
  }
  entries.sort((first, second) => first.name.localeCompare(second.name));
  return { entries, warning: null };
}

async function scanDeviceSupport(
  signal: AbortSignal,
): Promise<{ entries: BuildDataScanEntry[]; warnings: string[] }> {
  const xcode = join(homedir(), "Library", "Developer", "Xcode");
  const iosRoot =
    process.env.ADE_IOS_DEVICE_SUPPORT_DIRECTORY ||
    join(xcode, "iOS DeviceSupport");
  const entries: BuildDataScanEntry[] = [];
  const warnings: string[] = [];
  const roots: [path: string, platform: string][] = [[iosRoot, "iOS"]];
  const scanned = new Set<string>();
  const suffix = " DeviceSupport";
  const warn = (path: string, error: unknown) => {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      warnings.push(`${path}: ${errorMessage(error)}`);
    }
  };

  try {
    signal.throwIfAborted();
    const root = await realpath(xcode);
    for (const child of await readdir(root, { withFileTypes: true })) {
      if (!child.isDirectory() || !child.name.endsWith(suffix)) continue;
      const platform = child.name.slice(0, -suffix.length).trim();
      if (!platform || platform === "iOS") continue;
      roots.push([
        join(root, child.name),
        platform === "xrOS" ? "visionOS" : platform,
      ]);
    }
  } catch (error) {
    warn(xcode, error);
  }
  for (const [path, platform] of roots) {
    signal.throwIfAborted();
    try {
      const rootPath = await realpath(path);
      if ((path !== iosRoot && rootPath !== path) || scanned.has(rootPath))
        continue;
      scanned.add(rootPath);
      for (const child of await readdir(rootPath, { withFileTypes: true })) {
        if (!child.isDirectory()) continue;
        entries.push({
          path: join(rootPath, child.name),
          rootPath,
          name: child.name,
          kind: "DEVICE_SUPPORT",
          deviceSupportPlatform: platform,
          workspacePath: null,
          modifiedAt: null,
          volumeId: null,
        });
      }
    } catch (error) {
      warn(path, error);
    }
  }

  entries.sort((first, second) => first.name.localeCompare(second.name));
  return { entries, warnings };
}

async function scanGradleProjects(
  root: string | null | undefined,
  signal: AbortSignal,
  includeRecordedModules = false,
): Promise<{
  rootPath: string | null;
  entries: BuildDataScanEntry[];
  warnings: string[];
  modules: RecordedGradleModules;
}> {
  const entries: BuildDataScanEntry[] = [];
  const warnings: string[] = [];
  const modules: RecordedGradleModules = new Map();
  if (
    !root ||
    !isAbsolute(root) ||
    basename(root) !== MANAGED_GRADLE_CACHE_DIRECTORY
  )
    return { rootPath: null, entries, warnings, modules };
  let scannedRoot: string | null = null;
  try {
    const canonicalRoot = await realpath(root);
    if (canonicalRoot !== join(await realpath(dirname(root)), basename(root)))
      throw new Error("Gradle project cache root must not be a symbolic link");
    const worktrees = await readdir(canonicalRoot, {
      withFileTypes: true,
    });
    scannedRoot = canonicalRoot;
    for (const worktree of worktrees) {
      signal.throwIfAborted();
      if (!worktree.isDirectory() || !/^[A-Za-z0-9_-]+$/.test(worktree.name))
        continue;
      const rootPath = join(canonicalRoot, worktree.name);
      try {
        for (const project of await readdir(rootPath, {
          withFileTypes: true,
        })) {
          signal.throwIfAborted();
          if (!project.isDirectory() || !/^[a-f0-9]{16}$/.test(project.name))
            continue;
          const path = join(rootPath, project.name);
          const marker = join(path, ".aide-android-gradle.json");
          try {
            const record = await gradleProjectRecord(path);
            const information = await lstat(path);
            entries.push({
              path,
              rootPath,
              name:
                record.projectPath === "."
                  ? basename(record.worktreePath)
                  : record.projectPath,
              kind: "GRADLE_PROJECT",
              workspacePath: record.worktreePath,
              modifiedAt: information.mtime.toISOString(),
              volumeId: String(information.dev),
            });
            if (
              includeRecordedModules &&
              typeof record.checkoutIdentity === "string"
            ) {
              const workspaceModules =
                modules.get(record.worktreePath) ??
                new Map<string, Set<string>>();
              for (const modulePath of record.modulePaths) {
                const moduleDirectory = join(
                  record.worktreePath,
                  record.projectPath,
                  modulePath,
                );
                const identities =
                  workspaceModules.get(moduleDirectory) ?? new Set<string>();
                identities.add(record.checkoutIdentity);
                workspaceModules.set(moduleDirectory, identities);
              }
              modules.set(record.worktreePath, workspaceModules);
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
              warnings.push(`${marker}: ${errorMessage(error)}`);
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          warnings.push(`${rootPath}: ${errorMessage(error)}`);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      warnings.push(`${root}: ${errorMessage(error)}`);
  }
  return { rootPath: scannedRoot, entries, warnings, modules };
}

function gradleRootBesideDerivedData(
  managedRoot: string | null | undefined,
): string | null {
  return managedRoot &&
    isAbsolute(managedRoot) &&
    basename(managedRoot) === ".worktree-derived-data"
    ? join(dirname(managedRoot), MANAGED_GRADLE_CACHE_DIRECTORY)
    : null;
}

async function gradleProjectRecord(cache: string) {
  const marker = join(cache, ".aide-android-gradle.json");
  const metadata = await lstat(marker);
  if (!metadata.isFile() || metadata.size > 16_384)
    throw new Error("Gradle project cache ownership marker is invalid");
  const {
    worktreeId,
    worktreePath,
    checkoutIdentity,
    projectPath,
    module,
    modules,
  } = JSON.parse(await readFile(marker, "utf8"));
  if (
    worktreeId !== basename(dirname(cache)) ||
    typeof worktreePath !== "string" ||
    !isAbsolute(worktreePath) ||
    typeof projectPath !== "string" ||
    (projectPath !== "." && !safeRelativePath(projectPath)) ||
    createHash("sha256").update(projectPath).digest("hex").slice(0, 16) !==
      basename(cache)
  )
    throw new Error(
      "Gradle project cache ownership marker does not match its path",
    );
  const modulePaths = new Set<string>();
  for (const name of [
    module,
    ...(Array.isArray(modules) ? modules.slice(0, 100) : []),
  ]) {
    if (
      typeof name === "string" &&
      (name === ":" ||
        /^:[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(
          name,
        ))
    )
      modulePaths.add(name.slice(1).replaceAll(":", "/"));
  }
  return {
    worktreeId,
    worktreePath,
    checkoutIdentity,
    projectPath,
    modulePaths,
  };
}

async function generatedGradleDirectories(
  target: BuildDataDeleteTarget,
  signal: AbortSignal,
  limitToCacheCapacity = false,
): Promise<string[]> {
  const cache = target.path;
  if (basename(dirname(dirname(cache))) !== MANAGED_GRADLE_CACHE_DIRECTORY)
    return [];
  const {
    worktreeId,
    worktreePath,
    checkoutIdentity,
    projectPath,
    modulePaths,
  } = await gradleProjectRecord(cache);
  if (
    target.cacheOnly ||
    target.worktreeId === null ||
    !target.gitDirectory ||
    typeof checkoutIdentity !== "string"
  )
    return [];
  if (target.worktreeId !== undefined && worktreeId !== target.worktreeId)
    throw new Error(
      "Gradle project cache no longer matches the selected worktree",
    );
  const workspace = await realpath(worktreePath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (workspace !== worktreePath) return [];
  const checkout = await captureCommand({
    command: "git",
    args: ["rev-parse", "--show-toplevel", "--absolute-git-dir"],
    cwd: workspace,
    timeoutMs: 5_000,
    signal,
  });
  signal.throwIfAborted();
  const prefix = `${workspace}\n`;
  if (
    checkout.exitCode !== 0 ||
    checkout.outputTruncated ||
    !checkout.stdout.startsWith(prefix) ||
    (await realpath(checkout.stdout.slice(prefix.length).trimEnd()).catch(
      () => null,
    )) !== target.gitDirectory ||
    (await gradleCheckoutIdentity(target.gitDirectory).catch(() => null)) !==
      checkoutIdentity
  )
    return [];

  const directories: string[] = [];
  const cacheDevice = limitToCacheCapacity ? (await stat(cache)).dev : null;
  let cacheCapacity: string | undefined;
  for (const modulePath of modulePaths) {
    signal.throwIfAborted();
    const output = join(workspace, projectPath, modulePath, "build");
    const info = await lstat(output).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info?.isDirectory() || (await realpath(output)) !== output) continue;
    if (cacheDevice !== null && info.dev !== cacheDevice) {
      cacheCapacity ??= await sharedCapacityId(
        cache,
        String(cacheDevice),
        signal,
      );
      if (
        (await sharedCapacityId(output, String(info.dev), signal)) !==
        cacheCapacity
      )
        continue;
    }
    const apkOutputs = join(output, "outputs", "apk");
    if ((await realpath(apkOutputs).catch(() => null)) !== apkOutputs) continue;
    const relativeOutput = relative(workspace, output);
    const [ignored, tracked] = await Promise.all([
      captureCommand({
        command: "git",
        args: ["check-ignore", "-q", "--", relativeOutput + "/"],
        cwd: workspace,
        timeoutMs: 5_000,
        signal,
      }),
      captureCommand({
        command: "git",
        args: ["ls-files", "-z", "--", relativeOutput + "/"],
        cwd: workspace,
        timeoutMs: 5_000,
        signal,
      }),
    ]);
    signal.throwIfAborted();
    if (
      ignored.exitCode === 0 &&
      tracked.exitCode === 0 &&
      !tracked.outputTruncated &&
      !tracked.stdout
    )
      directories.push(output);
  }
  return directories;
}

export const scanBuildData: AgentJobHandler = async (
  rawPayload,
  timeoutMs,
  signal,
) => {
  const payload = buildDataScanPayload(rawPayload);
  const roots = await configuredRoots(payload);
  const canonicalRoots = new Set<string>();
  const entries: BuildDataScanEntry[] = [];
  const warnings: string[] = [];
  for (const root of roots) {
    signal.throwIfAborted();
    let canonical = root;
    try {
      canonical = await realpath(root);
    } catch {
      // scanRoot distinguishes missing roots from actionable warnings.
    }
    if (canonicalRoots.has(canonical)) continue;
    canonicalRoots.add(canonical);
    const result = await scanRoot(root, timeoutMs, signal);
    entries.push(...result.entries);
    if (result.warning) warnings.push(result.warning);
  }
  const deviceSupport = await scanDeviceSupport(signal);
  entries.push(...deviceSupport.entries);
  warnings.push(...deviceSupport.warnings);
  const gradle = await scanGradleProjects(
    gradleRootBesideDerivedData(payload.managedRoot),
    signal,
    payload.androidCheckouts !== undefined,
  );
  entries.push(...gradle.entries);
  warnings.push(...gradle.warnings);
  if (payload.androidCheckouts) {
    const android = await scanAndroidBuildData(
      payload.androidCheckouts,
      gradle.modules,
      signal,
    );
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    for (const entry of android.entries) byPath.set(entry.path, entry);
    return {
      ...successfulProcess,
      entries: [...byPath.values()],
      warnings: [...warnings, ...android.warnings],
    };
  }
  return { ...successfulProcess, entries, warnings };
};

/** Resolve ownership before Git removes the workspace and its metadata. */
export async function ownedWorktreeBuildData(
  folder: string,
  configuration: {
    mode: DerivedDataLocationMode;
    path: string | null;
    managedRoot?: string | null;
  },
  timeoutMs: number,
  signal: AbortSignal,
  worktreeId?: string | null,
): Promise<{ targets: BuildDataTarget[]; warnings: string[] }> {
  const within = (parent: string, child: string) => {
    const path = relative(parent, child);
    return (
      path === "" ||
      (!path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
        path !== ".." &&
        !isAbsolute(path))
    );
  };
  const roots = await configuredRoots({
    ...configuration,
    worktrees: [{ id: "deleted-worktree", folder }],
  });
  const targets: BuildDataTarget[] = [];
  const warnings: string[] = [];
  for (const root of new Set(roots)) {
    const report = await scanRoot(root, timeoutMs, signal);
    if (report.warning) warnings.push(report.warning);
    for (const entry of report.entries) {
      if (
        entry.kind !== "PROJECT" ||
        !entry.workspacePath ||
        !isAbsolute(entry.workspacePath) ||
        entry.name.toLowerCase().endsWith(".noindex")
      )
        continue;
      if (
        !within(folder, resolve(entry.workspacePath)) ||
        within(folder, entry.path)
      )
        continue;
      try {
        const workspace = await realpath(entry.workspacePath);
        if (!within(folder, workspace)) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          warnings.push(`${entry.path}: ${errorMessage(error)}`);
          continue;
        }
        // A stale project path still belongs to its worktree, but never follow a linked parent.
        let ancestor = dirname(entry.workspacePath);
        while (within(folder, ancestor) && ancestor !== folder) {
          try {
            if (!within(folder, await realpath(ancestor))) ancestor = "";
            break;
          } catch (parentError) {
            if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") {
              ancestor = "";
              break;
            }
            ancestor = dirname(ancestor);
          }
        }
        if (!ancestor) continue;
      }
      targets.push({ path: entry.path, rootPath: entry.rootPath });
    }
  }
  const gradle = await scanGradleProjects(
    gradleRootBesideDerivedData(configuration.managedRoot),
    signal,
  );
  warnings.push(...gradle.warnings);
  targets.push(
    ...gradle.entries.flatMap(({ workspacePath, path, rootPath }) =>
      workspacePath &&
      resolve(workspacePath) === resolve(folder) &&
      (!worktreeId || basename(rootPath) === worktreeId)
        ? [{ path, rootPath }]
        : [],
    ),
  );
  return { targets, warnings };
}

function assertDirectChild(rootPath: string, path: string): void {
  if (!isAbsolute(rootPath) || !isAbsolute(path)) {
    throw new Error("Build Data targets must use absolute paths");
  }
  const root = resolve(rootPath);
  const target = resolve(path);
  if (
    target === root ||
    dirname(target) !== root ||
    basename(target) !== basename(path)
  ) {
    throw new Error("Build Data target must be a direct child of its root");
  }
}

async function allocatedBytes(
  path: string,
  signal: AbortSignal,
): Promise<number> {
  signal.throwIfAborted();
  const stats = await lstat(path);
  const ownBytes = Number(stats.blocks) * 512;
  if (stats.isSymbolicLink() || !stats.isDirectory()) return ownBytes;
  let total = ownBytes;
  const directory = await opendir(path);
  try {
    for await (const entry of directory) {
      signal.throwIfAborted();
      total += await allocatedBytes(join(path, entry.name), signal);
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  return total;
}

export const sizeBuildData: AgentJobHandler = async (
  rawPayload,
  _timeoutMs,
  signal,
) => {
  const payload = buildDataTargetsPayload(rawPayload);
  const sizes: BuildDataSizeResult["sizes"] = [];
  for (const target of payload.targets) {
    signal.throwIfAborted();
    try {
      assertDirectChild(target.rootPath, target.path);
      const rootPath = await realpath(target.rootPath);
      if (
        rootPath !== resolve(target.rootPath) ||
        dirname(resolve(target.path)) !== rootPath
      ) {
        throw new Error("Build Data root changed since the scan");
      }
      const stats = await lstat(target.path);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("Build Data target is not a directory");
      }
      if (
        target.androidDirectoryKind &&
        (await realpath(target.path)) !== target.path
      )
        throw new Error("Android Build Data target changed since the scan");
      const generated = target.androidDirectoryKind
        ? []
        : await generatedGradleDirectories(target, signal);
      let sizeBytes = await allocatedBytes(target.path, signal);
      for (const directory of generated)
        sizeBytes += await allocatedBytes(directory, signal);
      sizes.push({
        path: target.path,
        sizeBytes,
        error: null,
      });
    } catch (error) {
      signal.throwIfAborted();
      sizes.push({
        path: target.path,
        sizeBytes: null,
        error: errorMessage(error),
      });
    }
  }
  return { ...successfulProcess, sizes };
};

export const deleteBuildData: AgentJobHandler = async (
  rawPayload,
  _timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const payload = buildDataDeletePayload(rawPayload);
  const deleted: BuildDataDeleteResult["deleted"] = [];
  for (const target of payload.targets) {
    signal.throwIfAborted();
    try {
      const removeTarget = async () => {
        assertDirectChild(target.rootPath, target.path);
        const rootPath = await realpath(target.rootPath);
        if (
          rootPath !== resolve(target.rootPath) ||
          dirname(resolve(target.path)) !== rootPath
        ) {
          throw new Error("Build Data root changed since the scan");
        }
        const stats = await lstat(target.path);
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          throw new Error("Build Data target is not a directory");
        }
        if (target.androidDirectoryKind) {
          await validateAndroidBuildDataDelete(target, payload.source, signal);
        } else {
          const generatedDirectories = await generatedGradleDirectories(
            target,
            signal,
            payload.source === "AUTOMATIC",
          );
          for (const directory of generatedDirectories)
            await verifyGradleDirectoryContents(directory, signal);
          for (const directory of generatedDirectories) {
            await rm(directory, {
              recursive: true,
              force: false,
              maxRetries: 3,
            });
          }
        }
        signal.throwIfAborted();
        await rm(target.path, { recursive: true, force: false, maxRetries: 3 });
      };
      if (context?.withOperationResources)
        await context.withOperationResources(
          [
            {
              kind: "PATH",
              key: target.path,
              path: target.path,
              mode: "WRITE",
              agentId: context.agentId,
            },
          ],
          removeTarget,
        );
      else await removeTarget();
      deleted.push({ path: target.path, deleted: true, error: null });
    } catch (error) {
      signal.throwIfAborted();
      deleted.push({
        path: target.path,
        deleted: false,
        error: errorMessage(error),
      });
    }
  }
  return { ...successfulProcess, deleted };
};

type MutableVolume = {
  id: string;
  capacityId: string;
  totalBytes: number;
  freeBytes: number;
  roles: Set<DiskSpaceVolumeRole>;
  paths: Set<string>;
};

async function sharedCapacityId(
  canonicalPath: string,
  volumeId: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    const result = await captureCommand({
      command: "/usr/sbin/diskutil",
      args: ["info", "-plist", canonicalPath],
      timeoutMs: 5_000,
      signal,
    });
    signal.throwIfAborted();
    if (result.exitCode !== 0) return volumeId;
    const information = parsePlist(result.stdout);
    if (!information || typeof information !== "object") return volumeId;
    const container = (information as Record<string, unknown>)
      .APFSContainerReference;
    return typeof container === "string" && container.trim()
      ? `apfs:${container.trim()}`
      : volumeId;
  } catch {
    signal.throwIfAborted();
    return volumeId;
  }
}

async function inspectVolume(
  configuredPath: string,
  role: DiskSpaceVolumeRole,
  signal: AbortSignal,
  allowMissing: boolean,
): Promise<{
  canonicalPath: string;
  inspectionPath: string;
  volume: MutableVolume;
}> {
  signal.throwIfAborted();
  let canonicalPath: string;
  let inspectionPath: string;
  try {
    canonicalPath = await realpath(configuredPath);
    inspectionPath = canonicalPath;
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    const missingSegments: string[] = [];
    let candidate = resolve(configuredPath);
    for (;;) {
      signal.throwIfAborted();
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      missingSegments.unshift(basename(candidate));
      candidate = parent;
      try {
        inspectionPath = await realpath(candidate);
        canonicalPath = join(inspectionPath, ...missingSegments);
        break;
      } catch (parentError) {
        if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw parentError;
        }
      }
    }
  }
  const [information, filesystem] = await Promise.all([
    stat(inspectionPath),
    statfs(inspectionPath, { bigint: true }),
  ]);
  const id = String(information.dev);
  return {
    canonicalPath,
    inspectionPath,
    volume: {
      id,
      capacityId: id,
      totalBytes: Number(filesystem.blocks * filesystem.bsize),
      freeBytes: Number(filesystem.bavail * filesystem.bsize),
      roles: new Set([role]),
      paths: new Set([canonicalPath]),
    },
  };
}

export async function collectAgentDiskSpace(
  configuration: AgentDiskSpaceConfiguration,
  signal: AbortSignal,
): Promise<AgentDiskSpaceReport> {
  const scanPayload = buildDataScanPayload({
    mode: configuration.derivedDataLocationMode,
    path: configuration.derivedDataPath,
    managedRoot: configuration.managedDerivedDataRoot ?? null,
    worktrees: configuration.worktrees,
  });
  const roots = await configuredRoots(scanPayload);
  const gradle = await scanGradleProjects(
    configuration.managedGradleRoot,
    signal,
  );
  const requested: Array<{ path: string; role: DiskSpaceVolumeRole }> = [
    { path: "/", role: "MAIN" },
    ...(configuration.baseRepoDirectory
      ? [{ path: configuration.baseRepoDirectory, role: "BASE_REPO" as const }]
      : []),
    ...roots.map((path) => ({ path, role: "DERIVED_DATA" as const })),
    ...(gradle.rootPath
      ? [{ path: gradle.rootPath, role: "GRADLE_BUILD_DATA" as const }]
      : []),
  ];
  const warnings = [...gradle.warnings];
  const volumes = new Map<string, MutableVolume>();
  const recordVolume = async (request: {
    path: string;
    role: DiskSpaceVolumeRole;
  }) => {
    signal.throwIfAborted();
    try {
      const inspected = await inspectVolume(
        request.path,
        request.role,
        signal,
        request.role === "DERIVED_DATA",
      );
      const existing = volumes.get(inspected.volume.id);
      if (existing) {
        existing.roles.add(request.role);
        existing.paths.add(inspected.canonicalPath);
        existing.totalBytes = inspected.volume.totalBytes;
        existing.freeBytes = inspected.volume.freeBytes;
      } else {
        inspected.volume.capacityId = await sharedCapacityId(
          inspected.inspectionPath,
          inspected.volume.id,
          signal,
        );
        volumes.set(inspected.volume.id, inspected.volume);
      }
    } catch (error) {
      signal.throwIfAborted();
      warnings.push(`${request.path}: ${errorMessage(error)}`);
    }
  };
  for (const request of requested) {
    await recordVolume(request);
  }

  const entries: AgentDiskSpaceReport["entries"] = [];
  const gradlePaths = new Set(gradle.entries.map(({ path }) => path));
  const scannedRoots = new Set<string>();
  for (const root of roots) {
    signal.throwIfAborted();
    let canonical = root;
    try {
      canonical = await realpath(root);
    } catch {
      // scanRoot returns a useful warning for inaccessible roots.
    }
    if (scannedRoots.has(canonical)) continue;
    scannedRoots.add(canonical);
    const result = await scanRoot(root, 45_000, signal);
    if (result.warning) warnings.push(result.warning);
    for (const entry of result.entries) {
      if (!entry.modifiedAt || !entry.volumeId || gradlePaths.has(entry.path))
        continue;
      entries.push({
        ...entry,
        modifiedAt: entry.modifiedAt,
        volumeId: entry.volumeId,
      });
    }
  }
  for (const entry of gradle.entries) {
    if (!entry.modifiedAt || !entry.volumeId) continue;
    if (!volumes.get(entry.volumeId)?.roles.has("GRADLE_BUILD_DATA")) {
      await recordVolume({ path: entry.path, role: "GRADLE_BUILD_DATA" });
    }
    if (volumes.get(entry.volumeId)?.roles.has("GRADLE_BUILD_DATA")) {
      entries.push({
        ...entry,
        modifiedAt: entry.modifiedAt,
        volumeId: entry.volumeId,
      });
    }
  }

  return {
    observedAt: new Date().toISOString(),
    volumes: [...volumes.values()].map((volume) => ({
      id: volume.id,
      capacityId: volume.capacityId,
      totalBytes: volume.totalBytes,
      freeBytes: volume.freeBytes,
      roles: [...volume.roles],
      paths: [...volume.paths],
    })),
    entries,
    warnings: [...new Set(warnings)],
  };
}
