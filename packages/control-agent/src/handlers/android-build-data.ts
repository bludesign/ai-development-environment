import { constants, type Dirent } from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  isDeletableAndroidBuildDataDirectoryKind,
  type AndroidBuildDataDirectoryKind,
  type BuildDataAndroidCheckout,
  type BuildDataDeleteSource,
  type BuildDataDeleteTarget,
  type BuildDataScanEntry,
  type BuildDataScanResult,
} from "@ai-development-environment/agent-contract/build-data";

import { captureCommand } from "../capture-command.js";

const directoryKinds = {
  build: "MODULE_BUILD_OUTPUT",
  ".gradle": "PROJECT_GRADLE_CACHE",
  ".cxx": "NATIVE_BUILD_OUTPUT",
  ".idea": "PROJECT_IDE_SETTINGS",
} as const;
const projectMarkers = ["settings.gradle", "settings.gradle.kts"];
const moduleMarkers = ["build.gradle", "build.gradle.kts"];
const skippedDirectories = new Set([
  "build",
  "node_modules",
  "vendor",
  "DerivedData",
]);
const maxCheckoutDirectories = 4_096;
const maxCheckoutDepth = 12;
const androidPlugin =
  /["']com\.android\.(?:application|library|dynamic-feature|test|asset-pack|lint)["']|\bcom\.android\.tools\.build:gradle\b/;

type CheckoutDirectory = {
  path: string;
  kind: AndroidBuildDataDirectoryKind;
  hasGradleMarker: boolean;
  knownModule: boolean;
};

type GradleProject = {
  android: boolean;
  hasSettings: boolean;
  directories: CheckoutDirectory[];
};

// Workspace path, then module path, then the Git identities from its cache records.
export type RecordedGradleModules = Map<string, Map<string, Set<string>>>;

function isWithin(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

function isCheckoutRelativePath(path: string): boolean {
  return (
    !isAbsolute(path) &&
    (path === "." ||
      path
        .split(sep)
        .every(
          (part) => part && part !== ".." && part !== "." && part !== ".git",
        ))
  );
}

function containsFile(entries: Dirent[], names: string[]): boolean {
  return entries.some((entry) => entry.isFile() && names.includes(entry.name));
}

function containsGitMetadata(entries: Dirent[]): boolean {
  return entries.some((entry) => entry.name.toLowerCase() === ".git");
}

function hostRoots() {
  const configured = (value: string | undefined, fallback: string) =>
    value && isAbsolute(value) ? resolve(value) : fallback;
  const home = homedir();
  const gradle = configured(
    process.env.GRADLE_USER_HOME,
    join(home, ".gradle"),
  );
  const android = configured(
    process.env.ANDROID_USER_HOME,
    join(home, ".android"),
  );
  const emulator = configured(process.env.ANDROID_EMULATOR_HOME, android);
  const avd = configured(process.env.ANDROID_AVD_HOME, join(emulator, "avd"));
  return {
    gradle,
    android,
    emulator,
    avd,
    studio: join(home, "Library", "Caches", "Google"),
  };
}

async function canonicalDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || (await realpath(path)) !== path) return null;
  return info;
}

async function hasGradleApkOutput(path: string): Promise<boolean> {
  return Boolean(
    await canonicalDirectory(join(path, "outputs", "apk")).catch(() => null),
  );
}

async function hasGradleSettingsAncestor(
  modulePath: string,
  workspacePath: string,
  signal: AbortSignal,
): Promise<boolean> {
  let parent = dirname(modulePath);
  for (let depth = 0; depth < maxCheckoutDepth; depth++) {
    signal.throwIfAborted();
    if (!isWithin(workspacePath, parent)) return false;
    const entries = await readdir(parent, { withFileTypes: true });
    if (parent !== workspacePath && containsGitMetadata(entries)) return false;
    if (containsFile(entries, projectMarkers)) return true;
    if (parent === workspacePath) return false;
    parent = dirname(parent);
  }
  return false;
}

async function hasAndroidEvidence(
  path: string,
  children: Dirent[],
): Promise<boolean> {
  const manifest = join(path, "src", "main", "AndroidManifest.xml");
  if (
    await lstat(manifest)
      .then(
        async (info) =>
          info.isFile() && (await realpath(manifest)) === manifest,
      )
      .catch(() => false)
  )
    return true;

  for (const name of [...moduleMarkers, ...projectMarkers]) {
    if (!containsFile(children, [name])) continue;
    const script = await open(
      join(path, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => null);
    if (!script) continue;
    try {
      if (!(await script.stat()).isFile()) continue;
      const content = Buffer.alloc(64 * 1024);
      const { bytesRead } = await script.read(content);
      if (androidPlugin.test(content.toString("utf8", 0, bytesRead)))
        return true;
    } finally {
      await script.close();
    }
  }
  for (const name of ["apk", "bundle", "aar"]) {
    if (
      await canonicalDirectory(join(path, "build", "outputs", name)).catch(
        () => null,
      )
    )
      return true;
  }
  return false;
}

export async function gradleCheckoutIdentity(
  gitDirectory: string,
): Promise<string> {
  const { dev, ino } = await lstat(gitDirectory, { bigint: true });
  return `${dev}:${ino}`;
}

function gradleModuleOutputIdentity(identity: string, path: string): string {
  // Carry the scan's exact module output through deletion even if its cache is gone.
  const digest = createHash("sha256")
    .update(JSON.stringify([identity, path]))
    .digest("hex");
  return `gradle-module-v1:${digest}`;
}

function git(cwd: string, args: string[], signal: AbortSignal) {
  return captureCommand({
    command: "git",
    args,
    cwd,
    timeoutMs: 5_000,
    signal,
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

async function checkoutIdentity(
  cwd: string,
  workspacePath: string,
  gitDirectory: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!isAbsolute(gitDirectory)) return undefined;
  const checkout = await git(
    cwd,
    ["rev-parse", "--show-toplevel", "--absolute-git-dir"],
    signal,
  );
  signal.throwIfAborted();
  const prefix = `${workspacePath}\n`;
  if (
    checkout.exitCode !== 0 ||
    checkout.outputTruncated ||
    !checkout.stdout.startsWith(prefix)
  )
    return undefined;
  const observed = checkout.stdout.slice(prefix.length).replace(/\n$/, "");
  if (
    (await realpath(observed)) !== gitDirectory ||
    !(await canonicalDirectory(gitDirectory))
  )
    return undefined;
  return gradleCheckoutIdentity(gitDirectory);
}

async function ignoredAndUntracked(
  workspacePath: string,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  const pathspec = `./${relative(workspacePath, path)}/`;
  const [ignored, tracked] = await Promise.all([
    git(workspacePath, ["check-ignore", "-q", "--", pathspec], signal),
    git(
      workspacePath,
      ["--literal-pathspecs", "ls-files", "--cached", "-z", "--", pathspec],
      signal,
    ),
  ]);
  signal.throwIfAborted();
  return (
    ignored.exitCode === 0 &&
    tracked.exitCode === 0 &&
    !tracked.outputTruncated &&
    !tracked.stdout
  );
}

async function protectedHostRoots() {
  const configured = Object.values(hostRoots());
  const canonical = await Promise.all(
    configured.map((path) => realpath(path).catch(() => path)),
  );
  return [...new Set([...configured, ...canonical])];
}

function overlapsHostRoot(path: string, roots: string[]): boolean {
  return roots.some((root) => isWithin(root, path) || isWithin(path, root));
}

export async function scanAndroidBuildData(
  checkouts: BuildDataAndroidCheckout[],
  recordedModules: RecordedGradleModules,
  signal: AbortSignal,
): Promise<BuildDataScanResult> {
  const entries = new Map<string, BuildDataScanEntry>();
  const warnings: string[] = [];
  const warn = (path: string, error: unknown) => {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      warnings.push(
        `${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
  };
  const addDirectory = async (
    path: string,
    name: string,
    androidDirectoryKind: AndroidBuildDataDirectoryKind,
    workspacePath: string | null,
  ) => {
    signal.throwIfAborted();
    try {
      const info = await canonicalDirectory(path);
      if (!info || entries.has(path)) return;
      const entry: BuildDataScanEntry = {
        path,
        rootPath: dirname(path),
        name,
        kind: "ANDROID_DIRECTORY",
        androidDirectoryKind,
        workspacePath,
        modifiedAt: info.mtime.toISOString(),
        volumeId: String(info.dev),
        canDelete: false,
      };
      entries.set(path, entry);
      return entry;
    } catch (error) {
      warn(path, error);
    }
  };

  const { gradle, android, avd, studio } = hostRoots();
  const protectedRoots = await protectedHostRoots();
  await addDirectory(
    join(gradle, "caches"),
    "caches",
    "GRADLE_USER_CACHE",
    null,
  );
  await addDirectory(
    join(gradle, "wrapper", "dists"),
    "wrapper/dists",
    "GRADLE_WRAPPER_DISTRIBUTIONS",
    null,
  );
  await addDirectory(
    join(android, "build-cache"),
    "build-cache",
    "ANDROID_BUILD_CACHE",
    null,
  );
  await addDirectory(avd, basename(avd), "ANDROID_AVD_DATA", null);
  try {
    for (const entry of await readdir(studio, { withFileTypes: true })) {
      signal.throwIfAborted();
      if (
        entry.isDirectory() &&
        /^AndroidStudio(?:Preview)?\d/i.test(entry.name)
      )
        await addDirectory(
          join(studio, entry.name),
          entry.name,
          "ANDROID_STUDIO_CACHE",
          null,
        );
    }
  } catch (error) {
    warn(studio, error);
  }

  const checkoutRoots = new Set(
    checkouts
      .filter(({ folder }) => isAbsolute(folder))
      .map(({ folder }) => resolve(folder)),
  );
  const seenCheckouts = new Set<string>();
  for (const { folder, gitDirectory, projectPaths, modulePaths } of checkouts) {
    signal.throwIfAborted();
    if (!isAbsolute(folder)) continue;
    const workspacePath = resolve(folder);
    if (seenCheckouts.has(workspacePath)) continue;
    seenCheckouts.add(workspacePath);
    try {
      if (!(await canonicalDirectory(workspacePath))) continue;
    } catch (error) {
      warn(workspacePath, error);
      continue;
    }

    const nestedRoots = [...checkoutRoots].filter(
      (root) => root !== workspacePath && isWithin(workspacePath, root),
    );
    const configuredProjects = new Set(
      projectPaths
        .filter(isCheckoutRelativePath)
        .map((path) => join(workspacePath, path)),
    );
    const configuredModules = new Set(
      modulePaths
        ?.filter(isCheckoutRelativePath)
        .map((path) => join(workspacePath, path)),
    );
    const cachedModules = recordedModules.get(workspacePath);
    let identity: string | undefined;
    if (cachedModules && gitDirectory) {
      try {
        identity = await checkoutIdentity(
          workspacePath,
          workspacePath,
          gitDirectory,
          signal,
        );
      } catch (error) {
        warn(workspacePath, error);
      }
    }
    const projects: GradleProject[] = [];
    const queue: Array<{
      path: string;
      depth: number;
      parentProject?: GradleProject;
    }> = [...new Set([workspacePath, ...configuredProjects])].map((path) => ({
      path,
      depth: 0,
    }));
    const queued = new Set(queue.map(({ path }) => path));
    const deletable: Array<{
      entry: BuildDataScanEntry;
      knownModule: boolean;
    }> = [];
    let truncated = false;
    for (
      let index = 0;
      index < queue.length && index < maxCheckoutDirectories;
      index++
    ) {
      signal.throwIfAborted();
      const { path, depth, parentProject } = queue[index]!;
      if (
        nestedRoots.some((root) => isWithin(root, path)) ||
        protectedRoots.some((root) => isWithin(root, path))
      )
        continue;
      try {
        if (!(await canonicalDirectory(path))) continue;
        const children = await readdir(path, { withFileTypes: true });
        if (path !== workspacePath && containsGitMetadata(children)) continue;
        const hasBuildScript = containsFile(children, moduleMarkers);
        const hasSettings = containsFile(children, projectMarkers);
        const isProject =
          configuredProjects.has(path) ||
          hasSettings ||
          (hasBuildScript && containsFile(children, ["gradlew"]));
        const project: GradleProject | undefined = isProject
          ? {
              android: configuredProjects.has(path),
              hasSettings,
              directories: [],
            }
          : parentProject;
        if (isProject && project) projects.push(project);
        // Gradle subprojects can use custom scripts or be configured by the root.
        const knownModule =
          !isProject &&
          !hasBuildScript &&
          project?.hasSettings === true &&
          (configuredModules.has(path) ||
            (identity !== undefined &&
              cachedModules?.get(path)?.has(identity) === true)) &&
          children.some(
            (child) => child.isDirectory() && child.name === "build",
          ) &&
          (await hasGradleApkOutput(join(path, "build")));
        if (project && (isProject || hasBuildScript || knownModule)) {
          if (!project.android)
            project.android =
              knownModule || (await hasAndroidEvidence(path, children));
          for (const child of children) {
            if (
              !child.isDirectory() ||
              !Object.hasOwn(directoryKinds, child.name)
            )
              continue;
            const kind =
              directoryKinds[child.name as keyof typeof directoryKinds];
            if (knownModule && kind !== "MODULE_BUILD_OUTPUT") continue;
            if (
              !isProject &&
              (kind === "PROJECT_GRADLE_CACHE" ||
                kind === "PROJECT_IDE_SETTINGS")
            )
              continue;
            const output = join(path, child.name);
            if (
              nestedRoots.some((root) => isWithin(output, root)) ||
              overlapsHostRoot(output, protectedRoots)
            )
              continue;
            project.directories.push({
              path: output,
              kind,
              hasGradleMarker: hasBuildScript || hasSettings,
              knownModule,
            });
          }
        }
        for (const child of children) {
          if (
            !child.isDirectory() ||
            child.name.startsWith(".") ||
            skippedDirectories.has(child.name)
          )
            continue;
          const childPath = join(path, child.name);
          if (queued.has(childPath)) continue;
          if (
            depth >= maxCheckoutDepth ||
            queue.length >= maxCheckoutDirectories
          ) {
            truncated = true;
            continue;
          }
          queued.add(childPath);
          queue.push({
            path: childPath,
            depth: depth + 1,
            parentProject: project,
          });
        }
      } catch (error) {
        warn(path, error);
      }
    }
    if (truncated || queue.length > maxCheckoutDirectories)
      warnings.push(
        `${workspacePath}: Android build directory discovery reached its scan limit`,
      );
    const androidProjects = projects.filter(({ android }) => android);
    const idea = join(workspacePath, ".idea");
    if (
      androidProjects.length &&
      !overlapsHostRoot(idea, protectedRoots) &&
      !nestedRoots.some((root) => isWithin(idea, root))
    ) {
      await addDirectory(idea, ".idea", "PROJECT_IDE_SETTINGS", workspacePath);
    }
    for (const project of androidProjects) {
      for (const {
        path,
        kind,
        hasGradleMarker,
        knownModule,
      } of project.directories) {
        const entry = await addDirectory(
          path,
          relative(workspacePath, path),
          kind,
          workspacePath,
        );
        if (
          entry &&
          (hasGradleMarker || knownModule) &&
          isDeletableAndroidBuildDataDirectoryKind(kind)
        )
          deletable.push({ entry, knownModule });
      }
    }
    if (!gitDirectory || deletable.length === 0) continue;
    try {
      const verifiedIdentity =
        identity ??
        (await checkoutIdentity(
          workspacePath,
          workspacePath,
          gitDirectory,
          signal,
        ));
      if (!verifiedIdentity) continue;
      for (let index = 0; index < deletable.length; index += 8) {
        await Promise.all(
          deletable
            .slice(index, index + 8)
            .map(async ({ entry, knownModule }) => {
              if (
                !(await ignoredAndUntracked(workspacePath, entry.path, signal))
              )
                return;
              entry.canDelete = true;
              entry.checkoutIdentity = knownModule
                ? gradleModuleOutputIdentity(verifiedIdentity, entry.path)
                : verifiedIdentity;
            }),
        );
      }
    } catch (error) {
      warn(workspacePath, error);
    }
  }
  return { entries: [...entries.values()], warnings };
}

export async function verifyGradleDirectoryContents(
  path: string,
  signal: AbortSignal,
  device?: number,
): Promise<void> {
  signal.throwIfAborted();
  const info = await canonicalDirectory(path);
  if (!info || info.dev !== (device ?? (await lstat(dirname(path))).dev))
    throw new Error(
      "Gradle cleanup cannot cross a filesystem boundary or follow a symbolic link",
    );
  const directory = await opendir(path);
  for await (const child of directory) {
    signal.throwIfAborted();
    if (child.name.toLowerCase() === ".git")
      throw new Error("Gradle cleanup cannot remove a nested Git checkout");
    if (child.isDirectory())
      await verifyGradleDirectoryContents(
        join(path, child.name),
        signal,
        info.dev,
      );
  }
}

export async function validateAndroidBuildDataDelete(
  target: BuildDataDeleteTarget,
  source: BuildDataDeleteSource,
  signal: AbortSignal,
): Promise<void> {
  const {
    androidDirectoryKind,
    path,
    rootPath,
    worktreeId,
    workspacePath,
    gitDirectory,
    checkoutIdentity: expectedIdentity,
  } = target;
  if (
    !isDeletableAndroidBuildDataDirectoryKind(androidDirectoryKind) ||
    source !== "USER"
  )
    throw new Error("This Android Build Data directory is read-only");
  if (
    !worktreeId ||
    !workspacePath ||
    !gitDirectory ||
    !expectedIdentity ||
    !isAbsolute(workspacePath) ||
    path === workspacePath ||
    !isWithin(workspacePath, path) ||
    directoryKinds[basename(path) as keyof typeof directoryKinds] !==
      androidDirectoryKind ||
    overlapsHostRoot(path, await protectedHostRoots())
  )
    throw new Error(
      "Android Build Data directory no longer matches its worktree",
    );
  const children = await readdir(rootPath, { withFileTypes: true });
  const hasGradleMarker =
    containsFile(children, projectMarkers) ||
    containsFile(children, moduleMarkers);
  const identity = await checkoutIdentity(
    rootPath,
    workspacePath,
    gitDirectory,
    signal,
  );
  const matchesGradleOutput =
    identity &&
    ((hasGradleMarker && identity === expectedIdentity) ||
      (androidDirectoryKind === "MODULE_BUILD_OUTPUT" &&
        gradleModuleOutputIdentity(identity, path) === expectedIdentity &&
        !containsGitMetadata(children) &&
        (await hasGradleApkOutput(path)) &&
        (await hasGradleSettingsAncestor(rootPath, workspacePath, signal))));
  if (
    !matchesGradleOutput ||
    !(await ignoredAndUntracked(workspacePath, path, signal))
  )
    throw new Error(
      "Android Build Data is no longer verified as generated and untracked",
    );
  await verifyGradleDirectoryContents(path, signal);
}
