import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { arch, tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { spawnExecutionProcess as spawn } from "../execution-recovery.js";

import {
  AUTO_BUILD_CHECKOUT_CHANGED,
  parseBuildDeploymentPayload,
  parseBuildDeletePayload,
  parseBuildArtifactDownloadPayload,
  parseBuildArtifactTransferUploadPayload,
  parseBuildAgentRunDestinationsPayload,
  parseBuildDestinationsPayload,
  parseBuildExportPayload,
  parseBuildJobPayload,
  parseBuildReportPayload,
  parseBuildRunDestinationsPayload,
  parseBuildRemoteDeploymentPayload,
  parseBuildSourceDiscoverPayload,
  parseBuildSourceParsePayload,
  parseBuildXcodesPayload,
  sameXcode,
  genericBuildDestinations,
  buildDestinationPlatform,
  buildDestinationSpecifier,
  buildPlatformForXcode,
  buildXcodePlatform,
  xcodeCommandPrefix,
  resolveCollectDsyms,
  DSYMS_ARTIFACT_FILENAME,
  DSYMS_ARTIFACT_KIND,
  type BuildAction,
  type BuildAdvancedSettings,
  type BuildDestination,
  type BuildAgentRunDestinationsPayload,
  type BuildExportPayload,
  type BuildExportSettings,
  type BuildJobPayload,
  type BuildLogChunk,
  type BuildPlatform,
  type BuildProgressReport,
  type BuildReportKind,
  type BuildScriptExecutionProgress,
  type BuildSigningRequirement,
  type BuildSourceSnapshot,
} from "@ai-development-environment/agent-contract/builds";

export { genericBuildDestinations };
import { normalizeGitOrigin } from "@ai-development-environment/agent-contract/codebases";
import { plistDocument } from "@ai-development-environment/agent-contract/plist";

import { captureCommand, type CaptureResult } from "../capture-command.js";
import { worktreeCodeStateHash } from "../git-code-state.js";
import { withRepositoryMetadata } from "../repository-metadata.js";
import {
  activeXcode,
  installedXcodes,
  requireSelectedXcode,
} from "../xcode-installations.js";
import type { ProcessResult } from "../process-runner.js";
import type { AgentJobHandler, AgentJobHandlerContext } from "./index.js";
import { inspectAutoBuildState } from "./worktrees.js";
import { needsExportProfiles, resolveExportSigning } from "./export-signing.js";
import { inspectSigningAssets } from "./signing.js";
import type { OperationResource } from "@ai-development-environment/agent-contract/operation-resources";

const successfulProcess = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
} as const;
const DISCOVERY_LIMIT = 500;
const SKIP_DIRECTORIES = new Set([
  ".git",
  ".build",
  ".next",
  "DerivedData",
  "build",
  "node_modules",
]);

type CommandResult = ProcessResult & {
  output: string;
  stdout?: string;
};

type Artifact = {
  kind: string;
  relativePath: string;
  sizeBytes: number | null;
  checksum: string | null;
  metadata: Record<string, unknown>;
};

function cleanError(value: unknown): string {
  return createRedactor(process.env)(
    value instanceof Error ? value.message : String(value),
  )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
    .slice(0, 4_000);
}

function command(
  executable: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CaptureResult> {
  return captureCommand({
    command: executable,
    args,
    timeoutMs,
    signal,
    cwd,
    env,
  });
}

async function commandToFile(
  executable: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
  cwd: string,
  env: NodeJS.ProcessEnv,
  destination: string,
): Promise<CaptureResult> {
  const output = await open(destination, "wx", 0o600);
  try {
    return await captureCommand({
      command: executable,
      args,
      timeoutMs,
      signal,
      cwd,
      env,
      stdoutFileDescriptor: output.fd,
    });
  } finally {
    await output.close();
  }
}

function requireSuccess(
  result: CaptureResult,
  fallback: string,
): CaptureResult {
  if (result.cancelled) throw new Error("Operation was cancelled");
  if (result.timedOut) throw new Error("Operation timed out");
  if (result.exitCode !== 0) {
    throw new Error(cleanError(result.stderr || result.stdout || fallback));
  }
  return result;
}

export async function validateWorktree(
  input: {
    folder: string;
    gitDirectory: string;
    expectedOrigin: string;
  },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  const folder = await realpath(input.folder);
  if (!(await stat(folder)).isDirectory())
    throw new Error("Worktree is missing");
  const gitDirectory = requireSuccess(
    await command(
      "git",
      ["-C", folder, "rev-parse", "--path-format=absolute", "--git-dir"],
      timeoutMs,
      signal,
      folder,
      { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    ),
    "Could not resolve the worktree Git directory",
  ).stdout.trim();
  if ((await realpath(gitDirectory)) !== input.gitDirectory) {
    throw new Error("Worktree identity changed; refresh the page");
  }
  const origin = requireSuccess(
    await command(
      "git",
      ["-C", folder, "remote", "get-url", "origin"],
      timeoutMs,
      signal,
      folder,
      { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    ),
    "Repository does not have an origin remote",
  ).stdout.trim();
  if (normalizeGitOrigin(origin).canonicalOrigin !== input.expectedOrigin) {
    throw new Error("Worktree origin changed; refresh the codebase");
  }
  return folder;
}

export async function verifyQueuedBuildCheckout(
  folder: string,
  expected: {
    branch?: string | null;
    headSha?: string | null;
    requireCleanWorktree?: boolean;
  },
  timeoutMs: number,
  signal: AbortSignal,
) {
  return withRepositoryMetadata(
    folder,
    async () => {
      const [branch, head] = await Promise.all([
        command(
          "git",
          ["-C", folder, "symbolic-ref", "--quiet", "--short", "HEAD"],
          timeoutMs,
          signal,
        ),
        command(
          "git",
          ["-C", folder, "rev-parse", "--verify", "--quiet", "HEAD"],
          timeoutMs,
          signal,
        ),
      ]);
      signal.throwIfAborted();
      if (
        (expected.branch !== undefined &&
          (branch.exitCode === 0 ? branch.stdout.trim() : null) !==
            expected.branch) ||
        (expected.headSha !== undefined &&
          (head.exitCode === 0 ? head.stdout.trim() : null) !==
            expected.headSha)
      ) {
        if (expected.requireCleanWorktree) {
          return skipAutomaticBuild(
            "The worktree branch or commit changed while the automatic build was queued",
          );
        }
        throw new Error(
          "The build worktree branch or commit changed while queued; refresh and start a new build",
        );
      }
      if (expected.requireCleanWorktree) {
        if (!expected.headSha) {
          return skipAutomaticBuild(
            "The worktree does not have a commit to build",
          );
        }
        const state = await inspectAutoBuildState(folder, timeoutMs, signal);
        if (!state) {
          return skipAutomaticBuild("Could not verify the worktree Git status");
        }
        if (!state.cleanForAutoBuild) {
          return skipAutomaticBuild(
            "The worktree became dirty or a Git operation is in progress",
          );
        }
      }
    },
    signal,
  );
}

function skipAutomaticBuild(error: string) {
  return {
    ...successfulProcess,
    exitCode: 1,
    cancelled: true,
    error,
    errorCode: AUTO_BUILD_CHECKOUT_CHANGED,
  };
}

export function containedPath(root: string, relativePath: string): string {
  const target = resolve(root, relativePath);
  const difference = relative(root, target);
  if (
    difference === ".." ||
    difference.startsWith(`..${sep}`) ||
    isAbsolute(difference)
  ) {
    throw new Error("Path must stay within the worktree");
  }
  return target;
}

async function validateSource(
  root: string,
  source: BuildSourceSnapshot,
): Promise<string> {
  const target = containedPath(root, source.relativePath);
  const resolved = await realpath(target);
  const difference = relative(root, resolved);
  if (
    difference === ".." ||
    difference.startsWith(`..${sep}`) ||
    isAbsolute(difference)
  ) {
    throw new Error("Build source resolves outside the worktree");
  }
  const information = await stat(resolved);
  if (source.kind === "PACKAGE" && !information.isFile()) {
    throw new Error("Package.swift is missing");
  }
  if (source.kind !== "PACKAGE" && !information.isDirectory()) {
    throw new Error("Xcode source is missing");
  }
  return resolved;
}

async function discoverSourcesInFolder(folder: string) {
  const sources: Array<{ kind: string; relativePath: string }> = [];
  const queue = [folder];
  while (queue.length && sources.length < DISCOVERY_LIMIT) {
    const current = queue.shift()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = join(current, entry.name);
      const path = relative(folder, absolute).split(sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".xcodeproj")) {
          sources.push({ kind: "PROJECT", relativePath: path });
        } else if (entry.name.endsWith(".xcworkspace")) {
          sources.push({ kind: "WORKSPACE", relativePath: path });
        } else if (!SKIP_DIRECTORIES.has(entry.name)) {
          queue.push(absolute);
        }
      } else if (
        entry.isFile() &&
        entry.name === "Package.swift" &&
        current === folder
      ) {
        sources.push({ kind: "PACKAGE", relativePath: "Package.swift" });
      }
      if (sources.length >= DISCOVERY_LIMIT) break;
    }
  }
  return sources.sort((first, second) =>
    first.relativePath.localeCompare(second.relativePath),
  );
}

function parseJson(value: string, name: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${name} is not an object`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Could not parse ${name}: ${cleanError(error)}`);
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort((first, second) =>
    first.localeCompare(second),
  );
}

function sourceArguments(
  source: BuildSourceSnapshot,
  absolutePath: string,
): string[] {
  if (source.kind === "PROJECT") return ["-project", absolutePath];
  if (source.kind === "WORKSPACE") return ["-workspace", absolutePath];
  return [];
}

async function xcodeList(
  source: BuildSourceSnapshot,
  absolutePath: string,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
) {
  const cwd = source.kind === "PACKAGE" ? folder : folder;
  const result = requireSuccess(
    await command(
      "xcrun",
      [
        "xcodebuild",
        ...sourceArguments(source, absolutePath),
        "-list",
        "-json",
      ],
      timeoutMs,
      signal,
      cwd,
      env,
    ),
    "Could not inspect the Xcode source",
  );
  return parseJson(result.stdout, "xcodebuild list output");
}

function metadataFromList(value: Record<string, unknown>) {
  const container =
    (value.project as Record<string, unknown> | undefined) ??
    (value.workspace as Record<string, unknown> | undefined) ??
    {};
  return {
    schemes: strings(container.schemes),
    configurations: strings(container.configurations),
  };
}

export async function workspaceProjectPaths(
  workspacePath: string,
  folder: string,
): Promise<string[]> {
  const contentsPath = join(workspacePath, "contents.xcworkspacedata");
  let contents: string;
  try {
    contents = await readFile(contentsPath, "utf8");
  } catch {
    return [];
  }
  const locations = [...contents.matchAll(/\blocation\s*=\s*["']([^"']+)["']/g)]
    .map((match) => match[1]!)
    .flatMap((location) => {
      const separator = location.indexOf(":");
      if (separator < 0) return [];
      const kind = location.slice(0, separator);
      if (kind !== "group" && kind !== "container") return [];
      const escaped = location
        .slice(separator + 1)
        .replaceAll("&amp;", "&")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'");
      try {
        return [decodeURIComponent(escaped)];
      } catch {
        return [];
      }
    })
    .filter((path) => path.endsWith(".xcodeproj"));
  const projects: string[] = [];
  for (const location of locations) {
    const candidate = resolve(dirname(workspacePath), location);
    const difference = relative(folder, candidate);
    if (
      difference === ".." ||
      difference.startsWith(`..${sep}`) ||
      isAbsolute(difference)
    ) {
      continue;
    }
    try {
      const resolved = await realpath(candidate);
      const resolvedDifference = relative(folder, resolved);
      if (
        resolvedDifference === ".." ||
        resolvedDifference.startsWith(`..${sep}`) ||
        isAbsolute(resolvedDifference) ||
        !(await stat(resolved)).isDirectory()
      ) {
        continue;
      }
      projects.push(resolved);
    } catch {
      // Ignore missing and broken workspace references while parsing others.
    }
  }
  return uniqueSorted(projects);
}

async function workspaceConfigurations(
  workspacePath: string,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const candidates = (await workspaceProjectPaths(workspacePath, folder)).slice(
    0,
    50,
  );
  const configurations: string[] = [];
  for (const candidate of candidates) {
    const result = await command(
      "xcrun",
      ["xcodebuild", "-project", candidate, "-list", "-json"],
      Math.min(timeoutMs, 30_000),
      signal,
      folder,
      env,
    );
    if (result.exitCode !== 0) continue;
    configurations.push(
      ...metadataFromList(parseJson(result.stdout, "project list output"))
        .configurations,
    );
  }
  return uniqueSorted(configurations);
}

export function testPlanNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return uniqueSorted(
    value.flatMap((entry): string[] => {
      if (typeof entry === "string") return [entry];
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        return [];
      const name = (entry as Record<string, unknown>).name;
      return typeof name === "string" ? [name] : [];
    }),
  );
}

async function testPlans(
  source: BuildSourceSnapshot,
  absolutePath: string,
  folder: string,
  scheme: string | null,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (!scheme) return [];
  const result = await command(
    "xcrun",
    [
      "xcodebuild",
      ...sourceArguments(source, absolutePath),
      "-scheme",
      scheme,
      "-showTestPlans",
      "-json",
    ],
    Math.min(timeoutMs, 30_000),
    signal,
    folder,
    env,
  );
  if (result.exitCode !== 0) return [];
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (Array.isArray(parsed)) return uniqueSorted(strings(parsed));
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      return uniqueSorted(
        testPlanNames(record.testPlans).concat(testPlanNames(record.plans)),
      );
    }
  } catch {
    return uniqueSorted(
      result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.endsWith(":")),
    );
  }
  return [];
}

function buildSetting(
  settings: Record<string, unknown>,
  key: string,
): string | null {
  const value = settings[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function signingPlatform(settings: Record<string, unknown>): string | null {
  const platform = buildSetting(settings, "PLATFORM_NAME");
  if (platform === "iphoneos") return "iOS";
  if (platform === "watchos") return "watchOS";
  if (platform === "appletvos") return "tvOS";
  if (platform === "xros") return "visionOS";
  if (platform === "macosx") return "macOS";
  return platform;
}

function requiresProvisioningProfile(productType: unknown): boolean {
  return (
    typeof productType === "string" &&
    (productType.includes("application") ||
      productType.includes("app-extension") ||
      productType === "com.apple.product-type.extensionkit-extension" ||
      productType.includes("watchkit"))
  );
}

function pbxObject(
  objects: Record<string, unknown>,
  id: unknown,
): Record<string, unknown> | null {
  if (typeof id !== "string") return null;
  const value = objects[id];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Follows target dependencies while returning only products that need profiles. */
export function dependentSigningTargetNamesFromPbxProject(
  value: unknown,
  rootTargetNames: string[],
): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const rawObjects = (value as Record<string, unknown>).objects;
  if (
    !rawObjects ||
    typeof rawObjects !== "object" ||
    Array.isArray(rawObjects)
  )
    return [];
  const objects = rawObjects as Record<string, unknown>;
  const roots = new Set(rootTargetNames);
  const targetEntries = Object.entries(objects).filter(([, target]) => {
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      return false;
    }
    const record = target as Record<string, unknown>;
    return (
      (record.isa === "PBXNativeTarget" ||
        record.isa === "PBXAggregateTarget") &&
      typeof record.name === "string"
    );
  });
  const queue = targetEntries
    .filter(([, target]) =>
      roots.has((target as Record<string, unknown>).name as string),
    )
    .map(([id]) => id);
  const visited = new Set(queue);
  const signingTargets: string[] = [];
  while (queue.length) {
    const target = pbxObject(objects, queue.shift());
    if (!target || !Array.isArray(target.dependencies)) continue;
    for (const dependencyId of target.dependencies) {
      const dependency = pbxObject(objects, dependencyId);
      const dependentTargetId = dependency?.target;
      if (typeof dependentTargetId !== "string") continue;
      const dependentTarget = pbxObject(objects, dependentTargetId);
      if (!dependentTarget) continue;
      if (!visited.has(dependentTargetId)) {
        visited.add(dependentTargetId);
        queue.push(dependentTargetId);
      }
      const name = dependentTarget.name;
      if (
        typeof name === "string" &&
        !roots.has(name) &&
        requiresProvisioningProfile(dependentTarget.productType)
      ) {
        signingTargets.push(name);
      }
    }
  }
  return uniqueSorted(signingTargets);
}

/** Extracts signable app and extension targets from `xcodebuild -showBuildSettings -json`. */
export function signingRequirementsFromBuildSettings(
  value: unknown,
): BuildSigningRequirement[] {
  if (!Array.isArray(value)) return [];
  const requirements = new Map<string, BuildSigningRequirement>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawSettings = record.buildSettings;
    if (
      !rawSettings ||
      typeof rawSettings !== "object" ||
      Array.isArray(rawSettings)
    ) {
      continue;
    }
    const settings = rawSettings as Record<string, unknown>;
    const bundleId = buildSetting(settings, "PRODUCT_BUNDLE_IDENTIFIER");
    if (!bundleId || buildSetting(settings, "CODE_SIGNING_ALLOWED") === "NO") {
      continue;
    }
    const productType = buildSetting(settings, "PRODUCT_TYPE") ?? "";
    if (productType && !requiresProvisioningProfile(productType)) {
      continue;
    }
    const target =
      (typeof record.target === "string" && record.target.trim()) || bundleId;
    const requirement: BuildSigningRequirement = {
      bundleId,
      name:
        buildSetting(settings, "PRODUCT_NAME") ??
        buildSetting(settings, "FULL_PRODUCT_NAME") ??
        target,
      target,
      platform: signingPlatform(settings),
      teamId: buildSetting(settings, "DEVELOPMENT_TEAM"),
      provisioningProfileSpecifier:
        buildSetting(settings, "PROVISIONING_PROFILE_SPECIFIER") ??
        buildSetting(settings, "PROVISIONING_PROFILE"),
    };
    const existing = requirements.get(bundleId);
    if (
      !existing ||
      (!existing.provisioningProfileSpecifier &&
        requirement.provisioningProfileSpecifier)
    ) {
      requirements.set(bundleId, requirement);
    }
  }
  return [...requirements.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function mergeSigningRequirements(
  requirements: BuildSigningRequirement[],
): BuildSigningRequirement[] {
  const merged = new Map<string, BuildSigningRequirement>();
  for (const requirement of requirements) {
    const existing = merged.get(requirement.bundleId);
    if (
      !existing ||
      (!existing.provisioningProfileSpecifier &&
        requirement.provisioningProfileSpecifier)
    ) {
      merged.set(requirement.bundleId, requirement);
    }
  }
  return [...merged.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

async function dependentSigningRequirements(
  source: BuildSourceSnapshot,
  absolutePath: string,
  folder: string,
  rootTargetNames: string[],
  configuration: string,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): Promise<BuildSigningRequirement[]> {
  const projects =
    source.kind === "PROJECT"
      ? [absolutePath]
      : source.kind === "WORKSPACE"
        ? await workspaceProjectPaths(absolutePath, folder)
        : [];
  const targets: Array<{ project: string; name: string }> = [];
  for (const project of projects.slice(0, 50)) {
    const converted = await command(
      "plutil",
      ["-convert", "json", "-o", "-", join(project, "project.pbxproj")],
      Math.min(timeoutMs, 15_000),
      signal,
      folder,
    );
    if (converted.exitCode !== 0) continue;
    const names = dependentSigningTargetNamesFromPbxProject(
      parseJson(converted.stdout, "Xcode project graph"),
      rootTargetNames,
    );
    targets.push(...names.map((name) => ({ project, name })));
  }
  const requirements: BuildSigningRequirement[] = [];
  for (const target of targets.slice(0, 50)) {
    const result = await command(
      "xcrun",
      [
        "xcodebuild",
        "-project",
        target.project,
        "-target",
        target.name,
        "-configuration",
        configuration,
        "-showBuildSettings",
        "-json",
      ],
      Math.min(timeoutMs, 60_000),
      signal,
      folder,
      env,
    );
    if (result.exitCode !== 0) continue;
    try {
      requirements.push(
        ...signingRequirementsFromBuildSettings(JSON.parse(result.stdout)),
      );
    } catch {
      // Preserve the scheme-level requirements when one dependency is stale.
    }
  }
  return requirements;
}

async function inspectSigningRequirements(
  source: BuildSourceSnapshot,
  absolutePath: string,
  folder: string,
  scheme: string | null,
  configuration: string | null,
  platform: BuildPlatform,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): Promise<BuildSigningRequirement[]> {
  if (!scheme || !configuration) return [];
  const destination = genericBuildDestinations("ARCHIVE", [platform])[0];
  if (!destination) return [];
  const result = requireSuccess(
    await command(
      "xcrun",
      [
        "xcodebuild",
        ...sourceArguments(source, absolutePath),
        "-scheme",
        scheme,
        "-configuration",
        configuration,
        "-destination",
        buildDestinationSpecifier(destination),
        "-showBuildSettings",
        "-json",
      ],
      Math.min(timeoutMs, 60_000),
      signal,
      folder,
      env,
    ),
    "Could not inspect signing requirements",
  );
  try {
    const direct = signingRequirementsFromBuildSettings(
      JSON.parse(result.stdout),
    );
    const dependent = await dependentSigningRequirements(
      source,
      absolutePath,
      folder,
      direct.map((requirement) => requirement.target),
      configuration,
      timeoutMs,
      signal,
      env,
    );
    return mergeSigningRequirements([...direct, ...dependent]);
  } catch (error) {
    throw new Error(
      `Could not parse Xcode signing requirements: ${cleanError(error)}`,
    );
  }
}

export const discoverBuildSources: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = parseBuildSourceDiscoverPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  return {
    ...successfulProcess,
    sources: await discoverSourcesInFolder(folder),
  };
};

async function resolveBuildXcode(
  developerDir: string | null,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const xcode = developerDir
    ? await requireSelectedXcode(developerDir, timeoutMs, signal)
    : await activeXcode(timeoutMs, signal);
  if (!xcode)
    throw new Error(
      "Could not identify the agent's active Xcode. Select an installed Xcode.",
    );
  return xcode;
}

export const inspectInstalledXcodes: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = parseBuildXcodesPayload(payload);
  await validateWorktree(input, timeoutMs, signal);
  if (input.xcodeDeveloperDir !== undefined) {
    return {
      ...successfulProcess,
      xcode: await resolveBuildXcode(
        input.xcodeDeveloperDir,
        timeoutMs,
        signal,
      ),
    };
  }
  return {
    ...successfulProcess,
    xcodes: await installedXcodes(timeoutMs, signal),
  };
};

export const parseBuildSourceMetadata: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = parseBuildSourceParsePayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  const absolutePath = await validateSource(folder, input.source);
  const xcode = await requireSelectedXcode(
    input.xcodeDeveloperDir,
    timeoutMs,
    signal,
  );
  const env = inspectionEnvironment(xcode?.developerDir);
  const [list, version] = await Promise.all([
    xcodeList(input.source, absolutePath, folder, timeoutMs, signal, env),
    command("xcrun", ["xcodebuild", "-version"], 15_000, signal, folder, env),
  ]);
  const metadata = metadataFromList(list);
  const configurations =
    input.source.kind === "PACKAGE"
      ? ["Debug", "Release"]
      : input.source.kind === "WORKSPACE" &&
          metadata.configurations.length === 0
        ? await workspaceConfigurations(
            absolutePath,
            folder,
            timeoutMs,
            signal,
            env,
          )
        : metadata.configurations;
  const [plans, destinations] = await Promise.all([
    testPlans(
      input.source,
      absolutePath,
      folder,
      input.scheme,
      timeoutMs,
      signal,
      env,
    ),
    input.scheme && input.configuration
      ? xcodeDestinations(
          input.source,
          absolutePath,
          input.scheme,
          input.configuration,
          folder,
          timeoutMs,
          signal,
          xcode?.developerDir,
        )
      : [],
  ]);
  const platforms = [
    ...new Set(
      destinations
        .filter((destination) => destination.available)
        .map(buildDestinationPlatform)
        .filter((platform) => !platform.endsWith("_DESIGNED_FOR_IPAD")),
    ),
  ];
  const signingPlatform =
    input.platform ?? (platforms.includes("IOS") ? "IOS" : platforms[0]);
  const signingRequirements =
    signingPlatform &&
    destinations.some(
      (destination) =>
        destination.available &&
        destination.type !== "SIMULATOR" &&
        buildDestinationPlatform(destination) === signingPlatform,
    )
      ? await inspectSigningRequirements(
          input.source,
          absolutePath,
          folder,
          input.scheme,
          input.configuration,
          signingPlatform,
          timeoutMs,
          signal,
          env,
        )
      : [];
  return {
    ...successfulProcess,
    schemes: uniqueSorted(metadata.schemes),
    configurations: uniqueSorted(configurations),
    testPlans: plans,
    signingRequirements,
    platforms,
    xcodeVersion:
      version.exitCode === 0
        ? version.stdout.trim().replace(/\n+/g, " · ")
        : null,
    headSha: input.headSha,
  };
};

/** Xcode 27 still emits these rows as text when -json is present. */
export function parseXcodeDestinations(output: string): BuildDestination[] {
  const destinations: BuildDestination[] = [];
  let available: boolean | undefined;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(Available destinations|Destinations compatible)\b/.test(trimmed)) {
      available = true;
      continue;
    }
    if (
      /^(Ineligible destinations|Destinations incompatible)\b/.test(trimmed)
    ) {
      available = false;
      continue;
    }
    if (
      available === undefined ||
      !trimmed.startsWith("{") ||
      !trimmed.endsWith("}")
    )
      continue;
    const body = trimmed.slice(1, -1).trim();
    const keys = [
      ...body.matchAll(
        /(?:^|,\s+)(platform|arch|variant|id|OS|name|error):\s*/g,
      ),
    ];
    const values = Object.fromEntries(
      keys.map((match, index) => [
        match[1],
        body
          .slice(match.index + match[0].length, keys[index + 1]?.index)
          .trim(),
      ]),
    );
    const { platform, id, variant, arch: architecture, error } = values;
    if (!platform || !id) continue;
    const platformId = buildPlatformForXcode(platform, variant);
    if (!platformId) continue;
    const type = platform.endsWith(" Simulator")
      ? "SIMULATOR"
      : platform === "macOS"
        ? "LOCAL_MAC"
        : "PHYSICAL_DEVICE";
    destinations.push({
      type,
      id,
      name: values.name || id,
      platform,
      platformId,
      ...(variant ? { variant } : {}),
      ...(architecture ? { architecture } : {}),
      osVersion: values.OS ?? null,
      state: null,
      ...(id.endsWith(":placeholder") ? { generic: true } : {}),
      available: available && !error,
      ...(error ? { unavailableReason: error } : {}),
    });
  }
  return destinations;
}

async function xcodeDestinations(
  source: BuildSourceSnapshot,
  absolutePath: string,
  scheme: string,
  configuration: string,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
  developerDir?: string,
): Promise<BuildDestination[]> {
  const result = requireSuccess(
    await command(
      "xcrun",
      [
        "xcodebuild",
        ...sourceArguments(source, absolutePath),
        "-scheme",
        scheme,
        "-configuration",
        configuration,
        "-showdestinations",
      ],
      Math.min(timeoutMs, 60_000),
      signal,
      folder,
      xcodeEnvironment(developerDir),
    ),
    "Could not inspect Xcode destinations",
  );
  return parseXcodeDestinations(result.stdout);
}

export function simulatorDestinations(
  value: unknown,
  includeUnavailable = false,
): BuildDestination[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const devices = (value as Record<string, unknown>).devices;
  if (!devices || typeof devices !== "object" || Array.isArray(devices))
    return [];
  const rawTypes = (value as Record<string, unknown>).devicetypes;
  const rawRuntimes = (value as Record<string, unknown>).runtimes;
  const runtimes = new Map<string, Record<string, unknown>>();
  if (Array.isArray(rawRuntimes)) {
    for (const raw of rawRuntimes) {
      const runtime = jsonObject(raw);
      if (runtime && typeof runtime.identifier === "string")
        runtimes.set(runtime.identifier, runtime);
    }
  }
  const deviceTypes = new Map<string, string>();
  if (Array.isArray(rawTypes))
    for (const raw of rawTypes) {
      if (
        raw &&
        typeof raw === "object" &&
        typeof raw.identifier === "string" &&
        typeof raw.name === "string"
      )
        deviceTypes.set(raw.identifier, raw.name);
    }
  const result: BuildDestination[] = [];
  for (const [runtime, entries] of Object.entries(devices)) {
    const runtimeParts = /\.SimRuntime\.([A-Za-z]+)-([\d-]+)/.exec(runtime);
    if (!runtimeParts || !Array.isArray(entries)) continue;
    const metadata = runtimes.get(runtime);
    const platformId = buildPlatformForXcode(
      typeof metadata?.platform === "string"
        ? metadata.platform
        : runtimeParts[1]!,
    );
    if (!platformId) continue;
    const osVersion =
      typeof metadata?.version === "string"
        ? metadata.version
        : runtimeParts[2]!.replace(/-$/, "").replaceAll("-", ".");
    for (const raw of entries) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const device = raw as Record<string, unknown>;
      const available = device.isAvailable === true;
      if (
        (!available && !includeUnavailable) ||
        typeof device.udid !== "string"
      )
        continue;
      result.push({
        ...(typeof device.deviceTypeIdentifier === "string" &&
        deviceTypes.has(device.deviceTypeIdentifier)
          ? { deviceType: deviceTypes.get(device.deviceTypeIdentifier)! }
          : {}),
        type: "SIMULATOR",
        id: device.udid,
        name: typeof device.name === "string" ? device.name : device.udid,
        platform: buildXcodePlatform(platformId, "SIMULATOR"),
        platformId,
        osVersion,
        state:
          typeof device.state === "string"
            ? device.state
            : available
              ? null
              : "Unavailable",
        available,
      });
    }
  }
  return result;
}

function nestedString(value: unknown, paths: string[][]): string | null {
  for (const path of paths) {
    let current: unknown = value;
    for (const key of path) {
      if (!current || typeof current !== "object" || Array.isArray(current)) {
        current = null;
        break;
      }
      current = (current as Record<string, unknown>)[key];
    }
    if (typeof current === "string" && current) return current;
  }
  return null;
}

export function physicalDestinations(
  value: unknown,
  includeUnavailable = false,
  requireLaunch = false,
): BuildDestination[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const result = (value as Record<string, unknown>).result;
  const devices =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>).devices
      : null;
  if (!Array.isArray(devices)) return [];
  return devices.flatMap((raw): BuildDestination[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const hardwareId = nestedString(raw, [
      ["properties", "hardware", "udid"],
      ["hardwareProperties", "udid"],
    ]);
    const id =
      nestedString(raw, [["identifier"], ["deviceProperties", "identifier"]]) ??
      hardwareId;
    const platform = nestedString(raw, [
      ["properties", "hardware", "platform"],
      ["hardwareProperties", "platform"],
      ["deviceProperties", "osType"],
    ]);
    const platformId = platform
      ? buildPlatformForXcode(platform.trim())
      : "IOS";
    if (!id || !platformId || platformId === "MACOS") return [];
    const reality = nestedString(raw, [
      ["properties", "hardware", "reality"],
      ["hardwareProperties", "reality"],
    ])
      ?.trim()
      .toLowerCase();
    const transport = nestedString(raw, [
      ["properties", "connection", "transportType"],
      ["connectionProperties", "transportType"],
    ])
      ?.trim()
      .toLowerCase();
    const visibility = nestedString(raw, [
      ["visibilityClass"],
      ["properties", "state", "visibilityClass"],
    ])
      ?.trim()
      .toLowerCase();
    if (
      reality === "simulated" ||
      (!reality && (visibility === "simulators" || transport === "samemachine"))
    )
      return [];
    const connectionState = nestedString(raw, [
      ["properties", "connection", "state"],
      ["connectionProperties", "tunnelState"],
      ["deviceProperties", "connectionState"],
    ])
      ?.trim()
      .toLowerCase();
    const paired =
      nestedString(raw, [
        ["properties", "connection", "pairingState"],
        ["connectionProperties", "pairingState"],
      ])
        ?.trim()
        .toLowerCase() === "paired";
    // An idle device can have a detected transport without an active tunnel.
    const connected = connectionState === "connected";
    const connectedOrPaired =
      connected ||
      (paired && (transport === "wired" || transport === "localnetwork"));
    const rawCapabilities = jsonObject(raw)?.capabilities;
    const capabilityIds = Array.isArray(rawCapabilities)
      ? rawCapabilities.map(
          (capability) => jsonObject(capability)?.featureIdentifier,
        )
      : [];
    const cannotLaunch =
      requireLaunch &&
      // iOS may advertise fewer features until devicectl opens the tunnel.
      platformId !== "IOS" &&
      Array.isArray(rawCapabilities) &&
      (!capabilityIds.includes("com.apple.coredevice.feature.installapp") ||
        !capabilityIds.includes(
          "com.apple.coredevice.feature.launchapplication",
        ));
    const available = connectedOrPaired && !cannotLaunch;
    const state = connected
      ? "Connected"
      : available
        ? "Available (paired)"
        : connectionState &&
            [
              "disconnected",
              "unavailable",
              "offline",
              "notconnected",
              "not_connected",
              "not connected",
            ].includes(connectionState)
          ? "Unavailable"
          : "Unknown";
    if (!available && !includeUnavailable) {
      return [];
    }
    return [
      {
        type: "PHYSICAL_DEVICE",
        id,
        name:
          nestedString(raw, [
            ["properties", "state", "name"],
            ["deviceProperties", "name"],
            ["name"],
          ]) ?? id,
        platform: buildXcodePlatform(platformId, "PHYSICAL_DEVICE"),
        platformId,
        ...(hardwareId && hardwareId !== id ? { xcodeId: hardwareId } : {}),
        osVersion: nestedString(raw, [
          ["properties", "software", "osVersionNumber", "stringValue"],
          ["properties", "software", "osVersionNumber"],
          ["deviceProperties", "osVersionNumber"],
          ["deviceProperties", "osVersion"],
        ]),
        state,
        available,
        ...(cannotLaunch && connectedOrPaired
          ? {
              unavailableReason:
                "This device does not currently support app installation and launch",
            }
          : {}),
      },
    ];
  });
}

async function listPhysicalDevices(
  timeoutMs: number,
  signal: AbortSignal,
  options: { developerDir?: string; requireLaunch?: boolean } = {},
): Promise<BuildDestination[]> {
  const directory = await mkdtemp(join(tmpdir(), "ade-devices-"));
  const output = join(directory, "devices.json");
  try {
    const result = await command(
      "xcrun",
      [
        "devicectl",
        "list",
        "devices",
        "--quiet",
        "--timeout",
        String(Math.max(5, Math.round(Math.min(timeoutMs, 30_000) / 1_000))),
        "--json-output",
        output,
      ],
      Math.min(timeoutMs, 35_000),
      signal,
      undefined,
      inspectionEnvironment(options.developerDir),
    );
    if (result.exitCode !== 0) return [];
    return physicalDestinations(
      JSON.parse(await readFile(output, "utf8")),
      true,
      options.requireLaunch,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function physicalBuildDestination(
  destination: BuildDestination,
  timeoutMs: number,
  signal: AbortSignal,
  developerDir?: string,
): Promise<BuildDestination> {
  if (
    destination.type !== "PHYSICAL_DEVICE" ||
    destination.generic ||
    destination.xcodeId
  )
    return destination;
  // Legacy build snapshots and clients only carry the deployment identifier.
  // Keep that ID and use the hardware UDID only for Xcode's destination flag.
  const devices = await listPhysicalDevices(
    Math.min(timeoutMs, 10_000),
    signal,
    { developerDir },
  ).catch(() => []);
  const device = devices.find(
    (candidate) =>
      buildDestinationPlatform(candidate) ===
        buildDestinationPlatform(destination) &&
      candidate.id.toLowerCase() === destination.id.toLowerCase(),
  );
  return device?.xcodeId
    ? { ...destination, xcodeId: device.xcodeId }
    : destination;
}

export const inspectBuildDestinations: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = parseBuildDestinationsPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  const absolutePath = await validateSource(folder, input.source);
  const xcode = await requireSelectedXcode(
    input.xcodeDeveloperDir,
    timeoutMs,
    signal,
  );
  const developerDir = xcode?.developerDir;
  const platform = input.platform ?? "IOS";
  if (platform === "IOS") {
    // Scheme discovery can resolve Swift packages and delay device selection.
    // Xcode checks the selected iOS destination during build preflight.
    const generic = genericBuildDestinations(input.action, [platform]);
    if (input.action === "ARCHIVE")
      return { ...successfulProcess, destinations: generic };
    const [simulators, physical] = await Promise.all([
      listSimulators(folder, timeoutMs, signal, { developerDir }),
      listPhysicalDevices(timeoutMs, signal, { developerDir }),
    ]);
    return {
      ...successfulProcess,
      destinations: [
        ...generic,
        ...[...simulators, ...physical].filter(
          (destination) => buildDestinationPlatform(destination) === platform,
        ),
      ],
    };
  }
  const [destinations, simulators, physical] = await Promise.all([
    xcodeDestinations(
      input.source,
      absolutePath,
      input.scheme,
      input.configuration,
      folder,
      timeoutMs,
      signal,
      developerDir,
    ),
    input.action === "ARCHIVE" ||
    buildXcodePlatform(platform, "LOCAL_MAC") === "macOS"
      ? []
      : listSimulators(folder, timeoutMs, signal, { developerDir }),
    input.action === "ARCHIVE" ||
    buildXcodePlatform(platform, "LOCAL_MAC") === "macOS"
      ? []
      : listPhysicalDevices(timeoutMs, signal, { developerDir }),
  ]);
  const matching = destinations.filter(
    (entry) => buildDestinationPlatform(entry) === platform,
  );
  const generic = genericBuildDestinations(input.action, [platform]).flatMap(
    (entry) => {
      const placeholder = matching.find(
        (candidate) => candidate.type === entry.type && candidate.generic,
      );
      if (placeholder)
        return [
          {
            ...entry,
            available: placeholder.available,
            unavailableReason: placeholder.unavailableReason,
          },
        ];
      return entry.type === "LOCAL_MAC" &&
        matching.some(
          (candidate) => candidate.type === "LOCAL_MAC" && candidate.available,
        )
        ? [entry]
        : [];
    },
  );
  if (input.action === "ARCHIVE")
    return { ...successfulProcess, destinations: generic };
  const devices = matching
    .filter((entry) => !entry.generic)
    .map((entry) => {
      const inventory = (
        entry.type === "SIMULATOR" ? simulators : physical
      ).find((device) => device.id === entry.id || device.xcodeId === entry.id);
      if (!inventory) return entry;
      return {
        ...entry,
        id: inventory.id,
        ...(entry.type === "PHYSICAL_DEVICE" ? { xcodeId: entry.id } : {}),
        deviceType: inventory.deviceType,
        osVersion: entry.osVersion ?? inventory.osVersion,
        state: inventory.state,
        available: entry.available && inventory.available,
      };
    });
  // Xcode can report the same simulator once per runnable architecture.
  const byId = new Map<string, BuildDestination>();
  for (const entry of devices) {
    const key = `${entry.type}:${entry.id}`;
    const previous = byId.get(key);
    if (
      !previous ||
      (!previous.available && entry.available) ||
      (previous.available === entry.available &&
        entry.architecture === (arch() === "x64" ? "x86_64" : arch()))
    )
      byId.set(key, entry);
  }
  return {
    ...successfulProcess,
    destinations: [...generic, ...byId.values()],
  };
};

async function listSimulators(
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
  options: { developerDir?: string; requireInventory?: boolean } = {},
): Promise<BuildDestination[]> {
  const result = await command(
    "xcrun",
    ["simctl", "list", "-j"],
    Math.min(timeoutMs, 30_000),
    signal,
    folder,
    inspectionEnvironment(options.developerDir),
  );
  if (options.requireInventory)
    requireSuccess(result, "Could not inspect available simulators");
  return result.exitCode === 0
    ? simulatorDestinations(JSON.parse(result.stdout), true)
    : [];
}

async function localMacDestination(
  platformId: BuildPlatform,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<BuildDestination> {
  const [version, console] = await Promise.all([
    command(
      "/usr/bin/sw_vers",
      ["-productVersion"],
      Math.min(timeoutMs, 5_000),
      signal,
    ),
    stat("/dev/console").catch(() => null),
  ]);
  const architecture = arch() === "x64" ? "x86_64" : arch();
  const designed = platformId === "MACOS_DESIGNED_FOR_IPAD";
  const available =
    console !== null &&
    console.uid !== 0 &&
    console.uid === process.getuid?.() &&
    (!designed || architecture === "arm64");
  return {
    type: "LOCAL_MAC",
    id: "local-mac",
    name: "My Mac",
    platform: "macOS",
    platformId,
    architecture,
    ...(designed
      ? { variant: "Designed for iPad" }
      : platformId === "MAC_CATALYST"
        ? { variant: "Mac Catalyst" }
        : {}),
    osVersion: version.exitCode === 0 ? version.stdout.trim() || null : null,
    state: available ? "Available" : "Unavailable",
    available,
    ...(available
      ? {}
      : {
          unavailableReason:
            designed && architecture !== "arm64"
              ? "Designed for iPad requires an Apple silicon Mac"
              : "Sign in to the Mac with the control agent's account to launch apps",
        }),
  };
}

async function runDestinations(
  input: BuildAgentRunDestinationsPayload,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
  allowLocalMac: boolean,
): Promise<BuildDestination[]> {
  const platforms = input.platforms ?? [input.platform ?? "IOS"];
  const type = input.destinationType;
  const [devices, macs] = await Promise.all([
    type === "SIMULATOR"
      ? listSimulators(folder, timeoutMs, signal, { requireInventory: true })
      : type === "PHYSICAL_DEVICE"
        ? listPhysicalDevices(timeoutMs, signal, { requireLaunch: true })
        : [],
    allowLocalMac
      ? Promise.all(
          platforms
            .filter(
              (platform) =>
                buildXcodePlatform(platform, "LOCAL_MAC") === "macOS",
            )
            .map((platform) =>
              localMacDestination(platform, timeoutMs, signal),
            ),
        )
      : [],
  ]);
  return [
    ...devices.filter((destination) =>
      platforms.includes(buildDestinationPlatform(destination)),
    ),
    ...(platforms.includes("VISIONOS_DESIGNED_FOR_IPAD")
      ? devices
          .filter((destination) => destination.platformId === "VISIONOS")
          .map((destination) => ({
            ...destination,
            platformId: "VISIONOS_DESIGNED_FOR_IPAD" as const,
            variant: "Designed for iPad",
          }))
      : []),
    ...macs,
  ];
}

export const inspectBuildRunDestinations: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = parseBuildRunDestinationsPayload(payload);
  const folder = await validateWorktree(input, timeoutMs, signal);
  return {
    ...successfulProcess,
    destinations: await runDestinations(input, folder, timeoutMs, signal, true),
  };
};

export const inspectAgentBuildRunDestinations: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
) => {
  const input = parseBuildAgentRunDestinationsPayload(payload);
  return {
    ...successfulProcess,
    destinations: await runDestinations(
      input,
      process.cwd(),
      timeoutMs,
      signal,
      false,
    ),
  };
};

function sensitiveValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(
      ([key, value]) =>
        Boolean(value) &&
        /(token|secret|password|passwd|credential|private.?key|api.?key|cookie|authorization)/i.test(
          key,
        ),
    )
    .map(([, value]) => value!)
    .filter((value) => value.length >= 4)
    .sort((first, second) => second.length - first.length);
}

export function createRedactor(env: NodeJS.ProcessEnv) {
  const secrets = sensitiveValues(env);
  return (raw: string): string => {
    let value = raw;
    for (const secret of secrets)
      value = value.split(secret).join("[REDACTED]");
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]")
      .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/g, "$1[REDACTED]@")
      .replace(
        /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*[^\s]+/gi,
        "$1=[REDACTED]",
      )
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
        "[REDACTED PRIVATE KEY]",
      );
  };
}

export class BuildLogger {
  private static readonly MAX_CHUNK_BYTES = 128 * 1024;
  private static readonly MAX_BATCH_BYTES = 128 * 1024;
  private readonly stream;
  private readonly redact;
  private sequence = 0;
  private pending: BuildLogChunk[] = [];
  private pendingBytes = 0;
  private flushChain = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closePromise: Promise<void> | null = null;
  private redactingPrivateKey = false;

  constructor(
    private readonly buildId: string,
    private readonly context: AgentJobHandlerContext | undefined,
    rawLogPath: string,
    env: NodeJS.ProcessEnv,
  ) {
    this.stream = createWriteStream(rawLogPath, { flags: "a", mode: 0o600 });
    this.redact = createRedactor(env);
  }

  emit(
    phase: string,
    stream: "STDOUT" | "STDERR" | "SYSTEM",
    message: string,
    scope = "BUILD",
    scopeId = this.buildId,
    extraStream?: ReturnType<typeof createWriteStream>,
  ): void {
    this.write(phase, stream, `${message}\r\n`, scope, scopeId, extraStream);
  }

  write(
    phase: string,
    stream: "STDOUT" | "STDERR" | "SYSTEM",
    output: string,
    scope = "BUILD",
    scopeId = this.buildId,
    extraStream?: ReturnType<typeof createWriteStream>,
  ): void {
    const ending = output.match(/(?:\r\n|\r|\n)$/)?.[0] ?? "";
    const message = ending ? output.slice(0, -ending.length) : output;
    const startsPrivateKey = /-----BEGIN [^-]*PRIVATE KEY-----/i.test(message);
    const endsPrivateKey = /-----END [^-]*PRIVATE KEY-----/i.test(message);
    if (startsPrivateKey) this.redactingPrivateKey = true;
    const sanitized = this.redactingPrivateKey
      ? "[REDACTED PRIVATE KEY]"
      : this.redact(message);
    if (endsPrivateKey) this.redactingPrivateKey = false;
    const createdAt = new Date().toISOString();
    const terminalOutput = `${sanitized}${ending}`;
    const line = `[${createdAt}] [${phase}] [${stream}] ${sanitized}${ending || "\n"}`;
    this.stream.write(line);
    extraStream?.write(line);
    for (const data of splitUtf8(terminalOutput, BuildLogger.MAX_CHUNK_BYTES)) {
      const bytes = Buffer.from(data, "utf8");
      this.pending.push({
        scope,
        scopeId,
        sequence: this.sequence++,
        phase,
        stream,
        dataBase64: bytes.toString("base64"),
        byteLength: bytes.byteLength,
        createdAt,
      });
      this.pendingBytes += bytes.byteLength;
      if (
        this.pending.length >= 200 ||
        this.pendingBytes >= BuildLogger.MAX_BATCH_BYTES
      ) {
        this.flush();
      }
    }
    if (this.pending.length && !this.timer) {
      this.timer = setTimeout(() => this.flush(), 25);
      this.timer.unref();
    }
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const chunks = this.pending.splice(0);
    this.pendingBytes = 0;
    if (!chunks.length || !this.context?.appendBuildLogChunks) return;
    this.flushChain = this.flushChain.then(async () => {
      try {
        await this.context!.appendBuildLogChunks!(this.buildId, chunks);
      } catch (error) {
        console.error("Could not append build log chunks:", cleanError(error));
      }
    });
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.flush();
      await this.flushChain;
      await new Promise<void>((resolveClose) => this.stream.end(resolveClose));
    })();
    return this.closePromise;
  }
}

function splitUtf8(value: string, maximumBytes: number): string[] {
  if (!value) return [];
  const parts: string[] = [];
  let part = "";
  let byteLength = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (part && byteLength + characterBytes > maximumBytes) {
      parts.push(part);
      part = "";
      byteLength = 0;
    }
    part += character;
    byteLength += characterBytes;
  }
  if (part) parts.push(part);
  return parts;
}

function terminateProcess(
  child: ReturnType<typeof spawn>,
): ReturnType<typeof setTimeout> | null {
  if (child.exitCode !== null || child.killed) return null;
  try {
    if (child.pid) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, 5_000);
  timer.unref();
  return timer;
}

export function runLoggedCommand(options: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  logger: BuildLogger;
  phase: string;
  scope?: string;
  scopeId?: string;
  additionalLogPath?: string;
}): Promise<CommandResult> {
  return new Promise((resolveCommand, reject) => {
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let output = "";
    let stdout = "";
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let extraStream: ReturnType<typeof createWriteStream> | undefined;
    if (options.additionalLogPath) {
      extraStream = createWriteStream(options.additionalLogPath, {
        flags: "a",
        mode: 0o600,
      });
    }
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: {
        ...options.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FORCE_COLOR: "1",
        CLICOLOR_FORCE: "1",
      },
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    options.logger.emit(
      options.phase,
      "SYSTEM",
      `Running ${options.command} ${options.args.map((arg) => JSON.stringify(arg)).join(" ")}`,
      options.scope,
      options.scopeId,
      extraStream,
    );
    const attach = (
      stream: NodeJS.ReadableStream,
      kind: "STDOUT" | "STDERR",
    ) => {
      const decoder = new StringDecoder("utf8");
      let remainder = "";
      const drain = (final = false) => {
        while (remainder) {
          const delimiter = remainder.search(/[\r\n]/);
          if (delimiter < 0 && !final) return;
          let end = delimiter < 0 ? remainder.length : delimiter + 1;
          if (
            remainder[delimiter] === "\r" &&
            remainder[delimiter + 1] === "\n"
          ) {
            end += 1;
          }
          const record = remainder.slice(0, end);
          remainder = remainder.slice(end);
          output = `${output}${record}`.slice(-64_000);
          if (kind === "STDOUT" && options.phase === "PREFLIGHT")
            stdout += record;
          options.logger.write(
            options.phase,
            kind,
            record,
            options.scope,
            options.scopeId,
            extraStream,
          );
        }
      };
      stream.on("data", (chunk: Buffer) => {
        remainder += decoder.write(chunk);
        drain();
      });
      stream.on("end", () => {
        remainder += decoder.end();
        drain(true);
      });
    };
    attach(child.stdout, "STDOUT");
    attach(child.stderr, "STDERR");
    const timeout = setTimeout(() => {
      timedOut = true;
      options.logger.emit(options.phase, "SYSTEM", "Command timed out");
      killTimer ??= terminateProcess(child);
    }, options.timeoutMs);
    timeout.unref();
    const abort = () => {
      cancelled = true;
      options.logger.emit(options.phase, "SYSTEM", "Cancellation requested");
      killTimer ??= terminateProcess(child);
    };
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", abort);
      extraStream?.end();
      reject(error);
    });
    child.once("close", (exitCode, closeSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", abort);
      extraStream?.end();
      resolveCommand({
        exitCode,
        signal: closeSignal,
        timedOut,
        cancelled,
        output,
        stdout,
      });
    });
  });
}

export function minimalEnvironment(
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const keys = [
    "PATH",
    "HOME",
    "TMPDIR",
    "DEVELOPER_DIR",
    "LANG",
    "LC_ALL",
    "USER",
    "LOGNAME",
    "SHELL",
    "SSH_AUTH_SOCK",
  ];
  return {
    ...Object.fromEntries(
      keys.flatMap((key) =>
        process.env[key] ? [[key, process.env[key]!]] : [],
      ),
    ),
    ...extra,
  };
}

function inspectionEnvironment(developerDir?: string): NodeJS.ProcessEnv {
  return developerDir
    ? { ...process.env, DEVELOPER_DIR: developerDir }
    : process.env;
}

function xcodeEnvironment(developerDir?: string | null): NodeJS.ProcessEnv {
  return minimalEnvironment({
    ...(developerDir && { DEVELOPER_DIR: developerDir }),
    NSUnbufferedIO: "YES",
  });
}

function testArguments(settings: BuildAdvancedSettings): string[] {
  const args: string[] = [];
  if (settings.testPlan) args.push("-testPlan", settings.testPlan);
  if (settings.codeCoverage) args.push("-enableCodeCoverage", "YES");
  if (settings.parallelTesting !== null) {
    args.push(
      "-parallel-testing-enabled",
      settings.parallelTesting ? "YES" : "NO",
    );
  }
  if (settings.parallelTestingWorkers !== null) {
    args.push(
      "-parallel-testing-worker-count",
      String(settings.parallelTestingWorkers),
    );
  }
  for (const test of settings.onlyTesting) args.push(`-only-testing:${test}`);
  for (const test of settings.skipTesting) args.push(`-skip-testing:${test}`);
  return args;
}

function advancedArguments(
  settings: BuildAdvancedSettings,
  action: BuildAction,
): string[] {
  const args: string[] = [];
  if (settings.packageResolution === "RESOLVED_ONLY") {
    args.push("-onlyUsePackageVersionsFromResolvedFile");
  } else if (settings.packageResolution === "SKIP_UPDATES") {
    args.push("-skipPackageUpdates");
  } else if (settings.packageResolution === "DISABLE_AUTOMATIC") {
    args.push("-disableAutomaticPackageResolution");
  }
  if (settings.disablePackageRepositoryCache) {
    args.push("-disablePackageRepositoryCache");
  }
  if (settings.signingStyle !== "PROJECT_DEFAULT") {
    args.push(
      `CODE_SIGN_STYLE=${settings.signingStyle === "AUTOMATIC" ? "Automatic" : "Manual"}`,
    );
  }
  if (settings.developmentTeam)
    args.push(`DEVELOPMENT_TEAM=${settings.developmentTeam}`);
  if (settings.codeSignIdentity)
    args.push(`CODE_SIGN_IDENTITY=${settings.codeSignIdentity}`);
  if (settings.provisioningProfileSpecifier) {
    args.push(
      `PROVISIONING_PROFILE_SPECIFIER=${settings.provisioningProfileSpecifier}`,
    );
  }
  if (settings.productBundleIdentifier) {
    args.push(`PRODUCT_BUNDLE_IDENTIFIER=${settings.productBundleIdentifier}`);
  }
  if (settings.allowProvisioningUpdates) args.push("-allowProvisioningUpdates");
  if (settings.allowProvisioningDeviceRegistration) {
    args.push("-allowProvisioningDeviceRegistration");
  }
  args.push(...testArguments(settings));
  // Crash symbolication needs the separate dSYM bundle; an explicit override
  // is the user's choice and wins.
  if (
    resolveCollectDsyms(settings, action) &&
    !settings.buildSettingOverrides.DEBUG_INFORMATION_FORMAT
  ) {
    args.push("DEBUG_INFORMATION_FORMAT=dwarf-with-dsym");
  }
  for (const [key, value] of Object.entries(settings.buildSettingOverrides)) {
    args.push(`${key}=${value}`);
  }
  return args;
}

function actionArgument(action: BuildAction): string {
  return {
    BUILD: "build",
    TEST: "test",
    ANALYZE: "analyze",
    ARCHIVE: "archive",
    BUILD_FOR_TESTING: "build-for-testing",
    TEST_WITHOUT_BUILDING: "test-without-building",
  }[action];
}

export function xcodeBuildArguments(input: BuildJobPayload): string[] {
  const resultBundle = join(input.artifactDirectory, "result.xcresult");
  const sourcePath = containedPath(input.folder, input.source.relativePath);
  const usesCapturedTestProducts = input.action === "TEST_WITHOUT_BUILDING";
  const args = [
    "xcodebuild",
    ...(usesCapturedTestProducts
      ? []
      : [
          ...sourceArguments(input.source, sourcePath),
          "-scheme",
          input.scheme,
          "-configuration",
          input.configuration,
        ]),
    "-destination",
    buildDestinationSpecifier(input.destination),
    "-hideShellScriptEnvironment",
    "-resultBundlePath",
    resultBundle,
    ...(input.derivedDataPath
      ? ["-derivedDataPath", input.derivedDataPath]
      : []),
    ...(usesCapturedTestProducts
      ? testArguments(input.advancedSettings)
      : advancedArguments(input.advancedSettings, input.action)),
  ];
  if (input.action === "ARCHIVE") {
    args.push(
      "-archivePath",
      join(input.artifactDirectory, "archive.xcarchive"),
    );
  }
  if (input.action === "BUILD_FOR_TESTING") {
    args.push(
      "-testProductsPath",
      join(input.artifactDirectory, "test-products.xctestproducts"),
    );
  }
  if (
    input.action === "TEST_WITHOUT_BUILDING" &&
    input.advancedSettings.priorTestProductsPath
  ) {
    args.push(
      "-testProductsPath",
      input.advancedSettings.priorTestProductsPath,
    );
  }
  if (
    input.action === "TEST_WITHOUT_BUILDING" &&
    !input.advancedSettings.priorTestProductsPath &&
    input.advancedSettings.priorXctestrunPath
  ) {
    args.push("-xctestrun", input.advancedSettings.priorXctestrunPath);
  }
  args.push(actionArgument(input.action));
  return args;
}

export function xcodeBuildSettingsArguments(
  input: BuildJobPayload,
  folder = input.folder,
): string[] {
  return [
    "xcodebuild",
    ...sourceArguments(
      input.source,
      containedPath(folder, input.source.relativePath),
    ),
    "-scheme",
    input.scheme,
    "-configuration",
    input.configuration,
    "-destination",
    buildDestinationSpecifier(input.destination),
    ...(input.derivedDataPath
      ? ["-derivedDataPath", input.derivedDataPath]
      : []),
    ...advancedArguments(input.advancedSettings, input.action),
    "-showBuildSettings",
    "-json",
  ];
}

function commandSummary(commandName: string, args: string[]): string {
  return [commandName, ...args]
    .map((value) =>
      /^[A-Za-z0-9_./:=,-]+$/.test(value) ? value : JSON.stringify(value),
    )
    .join(" ");
}

export function classifyFailure(output: string): string {
  if (
    /scheme .* is not currently configured|does not contain a scheme|scheme .* not found/i.test(
      output,
    )
  ) {
    return "MISSING_SCHEME";
  }
  if (
    /unable to find a destination|device.*(unavailable|disconnected)|destination.*not found/i.test(
      output,
    )
  ) {
    return "DESTINATION_UNAVAILABLE";
  }
  if (
    /provisioning profile|code sign|signing certificate|requires a development team/i.test(
      output,
    )
  ) {
    return "SIGNING_FAILED";
  }
  if (
    /package resolution|could not resolve package|failed fetching|Package\.resolved/i.test(
      output,
    )
  ) {
    return "PACKAGE_RESOLUTION_FAILED";
  }
  return "XCODEBUILD_FAILED";
}

type ScriptExecutionResult = {
  phase: "PRE_BUILD" | "POST_BUILD";
  position: number;
  status: Exclude<BuildScriptExecutionProgress["status"], "RUNNING">;
  exitCode: number | null;
  durationMs: number;
  causedBuildFailure: boolean;
  outputRelativePath: string;
  error: string | null;
};

export async function runHook(options: {
  input: Pick<
    BuildJobPayload,
    "buildId" | "artifactDirectory" | "server" | "telemetry" | "endpointPaths"
  >;
  folder: string;
  developerDir?: string;
  script: BuildJobPayload["scripts"][number];
  phase: "PRE_BUILD" | "POST_BUILD";
  source: string;
  contextPath: string;
  hookContext: Record<string, unknown>;
  logger: BuildLogger;
  signal: AbortSignal;
}): Promise<ScriptExecutionResult> {
  const phaseDirectory = options.phase === "PRE_BUILD" ? "pre" : "post";
  const directory = join(
    options.input.artifactDirectory,
    "hooks",
    phaseDirectory,
  );
  const prefix = `${String(options.script.position).padStart(3, "0")}-${options.script.id}`;
  const file = join(directory, `${prefix}.mjs`);
  const runner = join(directory, `${prefix}.runner.mjs`);
  const log = join(directory, `${prefix}.log`);
  const started = Date.now();
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(file, `${options.source}\n`, { mode: 0o600 });
    await writeFile(
      options.contextPath,
      `${JSON.stringify(options.hookContext, null, 2)}\n`,
      { mode: 0o600 },
    );
    await writeFile(
      runner,
      `import { readFile } from "node:fs/promises";
const hookModule = await import(${JSON.stringify(`./${basename(file)}`)});
if (hookModule.default !== undefined && typeof hookModule.default !== "function") {
  throw new TypeError("The default build hook export must be a function");
}
if (typeof hookModule.default === "function") {
  const build = JSON.parse(await readFile(process.env.BUILD_CONTEXT_PATH, "utf8"));
  await hookModule.default(build);
}
`,
      { mode: 0o600 },
    );
    const result = await runLoggedCommand({
      command: process.execPath,
      args: [runner],
      cwd: options.folder,
      env: minimalEnvironment({
        ...(options.developerDir && { DEVELOPER_DIR: options.developerDir }),
        BUILD_ID: options.input.buildId,
        BUILD_PHASE: options.phase,
        BUILD_CONTEXT_PATH: options.contextPath,
        BUILD_ARTIFACT_DIRECTORY: options.input.artifactDirectory,
        ...(options.input.server
          ? {
              SERVER_LOCAL_BASE_URL: options.input.server.localBaseUrl,
              SERVER_REMOTE_BASE_URL: options.input.server.remoteBaseUrl,
              SERVER_PROXY_BASE_URL: options.input.server.proxyBaseUrl ?? "",
              SERVER_BASE_URL: options.input.server.selectedBaseUrl,
              SERVER_URL_KIND: options.input.server.selectedUrlKind,
            }
          : {}),
        ...Object.fromEntries(
          Object.entries(options.input.endpointPaths ?? {}).map(
            ([key, value]) => [
              `${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}_PATH`,
              value,
            ],
          ),
        ),
        ...(options.input.telemetry
          ? {
              CONSOLE_LOG_COLLECTION_ENABLED: String(
                options.input.telemetry.consoleCollectionEnabled,
              ),
              ANALYTICS_EVENT_COLLECTION_ENABLED: String(
                options.input.telemetry.analyticsCollectionEnabled,
              ),
            }
          : {}),
      }),
      timeoutMs: options.script.timeoutSeconds * 1_000,
      signal: options.signal,
      logger: options.logger,
      phase: options.phase,
      scope: "BUILD",
      scopeId: options.input.buildId,
      additionalLogPath: log,
    });
    const failed = result.exitCode !== 0 || result.timedOut;
    return {
      phase: options.phase,
      position: options.script.position,
      status: result.cancelled
        ? "CANCELLED"
        : result.timedOut
          ? "TIMED_OUT"
          : failed
            ? "FAILED"
            : "SUCCEEDED",
      exitCode: result.exitCode,
      durationMs: Date.now() - started,
      causedBuildFailure:
        failed && options.script.failureBehavior === "FAIL_BUILD",
      outputRelativePath: relative(options.input.artifactDirectory, log),
      error: failed ? cleanError(result.output || "Build hook failed") : null,
    };
  } catch (hookError) {
    const error = cleanError(hookError);
    options.logger.emit(options.phase, "STDERR", error);
    return {
      phase: options.phase,
      position: options.script.position,
      status: options.signal.aborted ? "CANCELLED" : "FAILED",
      exitCode: null,
      durationMs: Date.now() - started,
      causedBuildFailure:
        !options.signal.aborted &&
        options.script.failureBehavior === "FAIL_BUILD",
      outputRelativePath: relative(options.input.artifactDirectory, log),
      error,
    };
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function pathSize(path: string): Promise<number> {
  const information = await stat(path);
  if (information.isFile()) return information.size;
  if (!information.isDirectory()) return 0;
  let size = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    size += await pathSize(join(path, entry.name));
  }
  return size;
}

export async function fileChecksum(path: string): Promise<string | null> {
  try {
    const information = await stat(path);
    if (!information.isFile()) return null;
    const hash = createHash("sha256");
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex");
  } catch {
    return null;
  }
}

async function plistString(
  plistPath: string,
  keyPath: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const result = await command(
      "/usr/bin/plutil",
      ["-extract", keyPath, "raw", "-o", "-", plistPath],
      Math.min(timeoutMs, 5_000),
      signal,
    );
    const value = result.stdout.trim();
    return result.exitCode === 0 && value ? value : null;
  } catch {
    return null;
  }
}

type ArchiveApplicationProperties = {
  bundleIdentifier: string | null;
  bundleShortVersion: string | null;
  bundleVersion: string | null;
  applicationName: string | null;
};

/**
 * Reads the app's identity from the archive's Info.plist. `ApplicationProperties`
 * holds exactly the keys an over-the-air install manifest needs, and the archive
 * is already on disk — reading them back out of the exported IPA would mean
 * globbing an unknown app name out of a multi-hundred-megabyte zip.
 */
export async function archiveApplicationProperties(
  archivePath: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ArchiveApplicationProperties> {
  const plistPath = join(archivePath, "Info.plist");
  const read = (key: string) =>
    plistString(plistPath, `ApplicationProperties.${key}`, timeoutMs, signal);
  const [bundleIdentifier, bundleShortVersion, bundleVersion, applicationPath] =
    await Promise.all([
      read("CFBundleIdentifier"),
      read("CFBundleShortVersionString"),
      read("CFBundleVersion"),
      read("ApplicationPath"),
    ]);
  return {
    bundleIdentifier,
    bundleShortVersion,
    bundleVersion,
    applicationName: applicationPath
      ? basename(applicationPath).replace(/\.app$/, "")
      : null,
  };
}

async function artifact(
  root: string,
  kind: string,
  path: string,
  metadata: Record<string, unknown> = {},
): Promise<Artifact> {
  return {
    kind,
    relativePath: relative(root, path).split(sep).join("/"),
    sizeBytes: await pathSize(path),
    checksum: await fileChecksum(path),
    metadata,
  };
}

type GeneratedBuildReport = {
  kind: BuildReportKind;
  status: "READY" | "FAILED";
  artifact: Artifact | null;
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  error: string | null;
  additionalArtifacts?: Artifact[];
};

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function testDetails(node: Record<string, unknown>): string[] {
  const own =
    typeof node.details === "string" && node.details.trim()
      ? [node.details.trim()]
      : typeof node.name === "string" &&
          ["Failure Message", "Runtime Warning"].includes(String(node.nodeType))
        ? [node.name]
        : [];
  const children = Array.isArray(node.children) ? node.children : [];
  return [
    ...own,
    ...children.flatMap((child) => {
      const object = jsonObject(child);
      return object ? testDetails(object) : [];
    }),
  ];
}

function testSourceFile(
  node: Record<string, unknown>,
  suite: string | null,
): { file: string | null; filePath: string | null } {
  const explicit = [
    node.filePath,
    node.sourceFilePath,
    node.fileName,
    node.sourceFile,
  ].find((value): value is string => typeof value === "string" && !!value);
  if (explicit) {
    return { file: basename(explicit), filePath: explicit };
  }
  const identifier =
    typeof node.nodeIdentifier === "string" ? node.nodeIdentifier : "";
  const identifierOwner = identifier.split("/")[0]?.trim();
  return {
    file: identifierOwner || suite,
    filePath: null,
  };
}

function normalizeTestResults(value: unknown): {
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
} {
  const root = jsonObject(value);
  if (!root || !Array.isArray(root.testNodes)) {
    throw new Error("xcresulttool returned invalid test results JSON");
  }
  const tests: Array<Record<string, unknown>> = [];
  const visit = (
    raw: unknown,
    context: {
      plan: string | null;
      configuration: string | null;
      bundle: string | null;
      suite: string | null;
    },
  ) => {
    const node = jsonObject(raw);
    if (!node) return;
    const nodeType = typeof node.nodeType === "string" ? node.nodeType : "";
    const name = typeof node.name === "string" ? node.name : "";
    const next = {
      plan: nodeType === "Test Plan" ? name : context.plan,
      configuration:
        nodeType === "Test Plan Configuration" ? name : context.configuration,
      bundle: /test bundle$/.test(nodeType) ? name : context.bundle,
      suite: nodeType === "Test Suite" ? name : context.suite,
    };
    if (nodeType === "Test Case") {
      const result = typeof node.result === "string" ? node.result : "unknown";
      const sourceFile = testSourceFile(node, next.suite);
      tests.push({
        identifier:
          typeof node.nodeIdentifier === "string" ? node.nodeIdentifier : name,
        name,
        ...next,
        ...sourceFile,
        result,
        durationSeconds:
          typeof node.durationInSeconds === "number"
            ? node.durationInSeconds
            : null,
        tags: Array.isArray(node.tags)
          ? node.tags.filter((tag): tag is string => typeof tag === "string")
          : [],
        details: [...new Set(testDetails(node))],
      });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, next);
    }
  };
  for (const node of root.testNodes) {
    visit(node, {
      plan: null,
      configuration: null,
      bundle: null,
      suite: null,
    });
  }
  const count = (result: string) =>
    tests.filter((test) => test.result === result).length;
  return {
    summary: {
      total: tests.length,
      passed: count("Passed"),
      failed: count("Failed"),
      skipped: count("Skipped"),
      expectedFailures: count("Expected Failure"),
      unknown: tests.filter(
        (test) =>
          !["Passed", "Failed", "Skipped", "Expected Failure"].includes(
            String(test.result),
          ),
      ).length,
      durationSeconds: tests.reduce(
        (total, test) => total + Number(test.durationSeconds ?? 0),
        0,
      ),
    },
    data: {
      devices: Array.isArray(root.devices) ? root.devices : [],
      configurations: Array.isArray(root.testPlanConfigurations)
        ? root.testPlanConfigurations
        : [],
      tests,
    },
  };
}

function normalizeCoverage(value: unknown): {
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
} {
  const root = jsonObject(value);
  if (!root || !Array.isArray(root.targets)) {
    throw new Error("xccov returned invalid coverage JSON");
  }
  const files = root.targets.flatMap((rawTarget) => {
    const target = jsonObject(rawTarget);
    if (!target || !Array.isArray(target.files)) return [];
    const targetName = typeof target.name === "string" ? target.name : "";
    return target.files.flatMap((rawFile) => {
      const file = jsonObject(rawFile);
      if (!file) return [];
      return [
        {
          target: targetName,
          name: typeof file.name === "string" ? file.name : "",
          path: typeof file.path === "string" ? file.path : "",
          coveredLines:
            typeof file.coveredLines === "number" ? file.coveredLines : 0,
          executableLines:
            typeof file.executableLines === "number" ? file.executableLines : 0,
          lineCoverage:
            typeof file.lineCoverage === "number" ? file.lineCoverage : 0,
        },
      ];
    });
  });
  return {
    summary: {
      coveredLines:
        typeof root.coveredLines === "number" ? root.coveredLines : 0,
      executableLines:
        typeof root.executableLines === "number" ? root.executableLines : 0,
      lineCoverage:
        typeof root.lineCoverage === "number" ? root.lineCoverage : 0,
      targetCount: root.targets.length,
      fileCount: files.length,
    },
    data: { files },
  };
}

async function writeJsonReport(
  input: { artifactDirectory: string },
  kind: BuildReportKind,
  timeoutMs: number,
  signal: AbortSignal,
  developerDir?: string,
): Promise<GeneratedBuildReport> {
  const resultBundle = join(input.artifactDirectory, "result.xcresult");
  const filename =
    kind === "TEST_RESULTS" ? "test-results.json" : "code-coverage.json";
  const destination = join(input.artifactDirectory, filename);
  const temporary = `${destination}.tmp-${randomUUID()}`;
  try {
    if (!(await pathExists(resultBundle))) {
      throw new Error("The build result bundle is unavailable");
    }
    const args =
      kind === "TEST_RESULTS"
        ? [
            "xcresulttool",
            "get",
            "test-results",
            "tests",
            "--path",
            "result.xcresult",
            "--format",
            "json",
          ]
        : ["xccov", "view", "--report", "--json", "result.xcresult"];
    requireSuccess(
      await commandToFile(
        "xcrun",
        args,
        timeoutMs,
        signal,
        input.artifactDirectory,
        xcodeEnvironment(developerDir),
        temporary,
      ),
      `Could not generate ${filename}`,
    );
    const serialized = await readFile(temporary, "utf8");
    const parsed: unknown = JSON.parse(serialized);
    const normalized =
      kind === "TEST_RESULTS"
        ? normalizeTestResults(parsed)
        : normalizeCoverage(parsed);
    await rename(temporary, destination);
    return {
      kind,
      status: "READY",
      artifact: await artifact(
        input.artifactDirectory,
        kind === "TEST_RESULTS" ? "TEST_RESULTS_JSON" : "CODE_COVERAGE_JSON",
        destination,
      ),
      ...normalized,
      error: null,
    };
  } catch (error) {
    await rm(temporary, { force: true });
    return {
      kind,
      status: "FAILED",
      artifact: null,
      summary: {},
      data: {},
      error: cleanError(error),
    };
  }
}

type CoverageChange = {
  path: string;
  changeType: string;
  lines: number[];
};

async function gitCommand(
  folder: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CaptureResult> {
  return command("git", ["-C", folder, ...args], timeoutMs, signal, undefined, {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  });
}

function changedLinesFromPatch(value: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let path: string | null = null;
  for (const line of value.split("\n")) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4);
      path = raw === "/dev/null" ? null : raw.replace(/^b\//, "");
      if (path && !result.has(path)) result.set(path, new Set());
      continue;
    }
    if (!path || !line.startsWith("@@")) continue;
    const match = /\+(\d+)(?:,(\d+))?/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    const lines = result.get(path)!;
    for (let number = start; number < start + count; number += 1) {
      lines.add(number);
    }
  }
  return result;
}

function changeTypesFromStatus(value: string): Map<string, string> {
  const entries = value.split("\0").filter(Boolean);
  const result = new Map<string, string>();
  for (let index = 0; index < entries.length;) {
    const status = entries[index++] ?? "M";
    const renamed = status.startsWith("R") || status.startsWith("C");
    const first = entries[index++] ?? "";
    const second = renamed ? (entries[index++] ?? "") : null;
    const path = second ?? first;
    if (path) result.set(path, status[0] ?? "M");
  }
  return result;
}

export async function snapshotCoverageChanges(
  baseBranch: string | null | undefined,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CoverageChange[]> {
  return withRepositoryMetadata(
    folder,
    () => snapshotCoverageChangesLocked(baseBranch, folder, timeoutMs, signal),
    signal,
  );
}

async function snapshotCoverageChangesLocked(
  baseBranch: string | null | undefined,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CoverageChange[]> {
  if (!baseBranch) throw new Error("A base branch is required");
  const base = requireSuccess(
    await gitCommand(
      folder,
      ["merge-base", `refs/remotes/origin/${baseBranch}`, "HEAD"],
      timeoutMs,
      signal,
    ),
    "Could not determine the coverage merge base",
  ).stdout.trim();
  const [patch, status, untracked] = await Promise.all([
    gitCommand(
      folder,
      ["diff", "--no-color", "--unified=0", base, "--"],
      timeoutMs,
      signal,
    ),
    gitCommand(
      folder,
      ["diff", "--name-status", "-z", base, "--"],
      timeoutMs,
      signal,
    ),
    gitCommand(
      folder,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      timeoutMs,
      signal,
    ),
  ]);
  requireSuccess(patch, "Could not inspect changed coverage lines");
  requireSuccess(status, "Could not inspect coverage change types");
  requireSuccess(untracked, "Could not inspect untracked coverage files");
  const lines = changedLinesFromPatch(patch.stdout);
  const types = changeTypesFromStatus(status.stdout);
  for (const path of untracked.stdout.split("\0").filter(Boolean)) {
    try {
      const contents = await readFile(join(folder, path));
      if (contents.includes(0)) continue;
      const lineCount = contents.length
        ? contents.toString("utf8").split("\n").length -
          (contents.toString("utf8").endsWith("\n") ? 1 : 0)
        : 0;
      lines.set(
        path,
        new Set(Array.from({ length: lineCount }, (_, index) => index + 1)),
      );
      types.set(path, "A");
    } catch {
      // Files can disappear while the build is preparing.
    }
  }
  return [...new Set([...lines.keys(), ...types.keys()])].map((path) => ({
    path,
    changeType: types.get(path) ?? "M",
    lines: [...(lines.get(path) ?? [])].sort((a, b) => a - b),
  }));
}

/** One file's per-line coverage, as read out of an `xccov` archive view. */
export type FileCoverageLines = {
  /** Executable lines the run executed, across the whole file. */
  coveredLineNumbers: number[];
  /** Executable lines the run never executed, across the whole file. */
  uncoveredLineNumbers: number[];
  /** Executed lines among `changedLines` only. */
  changedCovered: number;
  /** Executable lines among `changedLines` only. */
  changedExecutable: number;
};

const EMPTY_COVERAGE_LINES: FileCoverageLines = {
  coveredLineNumbers: [],
  uncoveredLineNumbers: [],
  changedCovered: 0,
  changedExecutable: 0,
};

/**
 * Splits an `xccov view --file` line array into covered and uncovered line
 * numbers, while counting the changed-line subset the summary reports on.
 *
 * The whole file is recorded, not just the changed lines: the diff viewer
 * paints context lines too, and this is the only pass that ever sees per-line
 * data — the archive never leaves the build machine. The counters stay scoped
 * to `changedLines`, which is what `changedLineCoverage` has always meant.
 */
export function fileCoverageLines(
  lineData: unknown,
  changedLines: number[],
): FileCoverageLines {
  if (!Array.isArray(lineData)) return EMPTY_COVERAGE_LINES;
  const changed = new Set(changedLines);
  const coveredLineNumbers: number[] = [];
  const uncoveredLineNumbers: number[] = [];
  let changedCovered = 0;
  let changedExecutable = 0;
  for (const rawLine of lineData) {
    const line = jsonObject(rawLine);
    if (line?.isExecutable !== true || typeof line.line !== "number") continue;
    const executed =
      typeof line.executionCount === "number" && line.executionCount > 0;
    (executed ? coveredLineNumbers : uncoveredLineNumbers).push(line.line);
    if (changed.has(line.line)) {
      changedExecutable += 1;
      if (executed) changedCovered += 1;
    }
  }
  return {
    coveredLineNumbers: coveredLineNumbers.sort((a, b) => a - b),
    uncoveredLineNumbers: uncoveredLineNumbers.sort((a, b) => a - b),
    changedCovered,
    changedExecutable,
  };
}

async function addChangedCoverage(
  report: GeneratedBuildReport,
  changes: CoverageChange[],
  input: BuildJobPayload,
  folder: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<GeneratedBuildReport> {
  if (report.status !== "READY") return report;
  const rawFiles = Array.isArray(report.data.files) ? report.data.files : [];
  const coveragePaths = rawFiles.flatMap((raw) => {
    const file = jsonObject(raw);
    return file && typeof file.path === "string" ? [file.path] : [];
  });
  const changedFiles: Array<Record<string, unknown>> = [];
  let changedCoveredLines = 0;
  let changedExecutableLines = 0;
  for (const change of changes) {
    const coveragePath = coveragePaths.find(
      (candidate) =>
        relative(folder, candidate).split(sep).join("/") === change.path,
    );
    let lines = EMPTY_COVERAGE_LINES;
    if (coveragePath && change.lines.length) {
      const temporary = join(
        input.artifactDirectory,
        `.changed-coverage-${randomUUID()}.json`,
      );
      try {
        const result = await commandToFile(
          "xcrun",
          [
            "xccov",
            "view",
            "--archive",
            "--file",
            coveragePath,
            "--json",
            "result.xcresult",
          ],
          timeoutMs,
          signal,
          input.artifactDirectory,
          xcodeEnvironment(input.advancedSettings.xcodeDeveloperDir),
          temporary,
        );
        if (result.exitCode === 0 && !result.cancelled && !result.timedOut) {
          const parsed = jsonObject(
            JSON.parse(await readFile(temporary, "utf8")),
          );
          lines = fileCoverageLines(parsed?.[coveragePath], change.lines);
        }
      } finally {
        await rm(temporary, { force: true });
      }
    }
    changedCoveredLines += lines.changedCovered;
    changedExecutableLines += lines.changedExecutable;
    changedFiles.push({
      path: change.path,
      changeType: change.changeType,
      changedCoveredLines: lines.changedCovered,
      changedExecutableLines: lines.changedExecutable,
      changedLineCoverage: lines.changedExecutable
        ? lines.changedCovered / lines.changedExecutable
        : null,
      coveredLineNumbers: lines.coveredLineNumbers,
      uncoveredLineNumbers: lines.uncoveredLineNumbers,
    });
  }
  const summary = {
    ...report.summary,
    changedCoveredLines,
    changedExecutableLines,
    changedLineCoverage: changedExecutableLines
      ? changedCoveredLines / changedExecutableLines
      : null,
  };
  const data = { ...report.data, changedFiles };
  const destination = join(input.artifactDirectory, "worktree-coverage.json");
  const temporary = `${destination}.tmp-${randomUUID()}`;
  await writeFile(temporary, JSON.stringify({ summary, data }, null, 2), {
    mode: 0o600,
  });
  await rename(temporary, destination);
  return {
    ...report,
    summary,
    data,
    additionalArtifacts: [
      await artifact(
        input.artifactDirectory,
        "WORKTREE_COVERAGE_JSON",
        destination,
      ),
    ],
  };
}

type BuildSettingEntry = {
  target: string;
  buildSettings: Record<string, string>;
};

function parseBuildSettings(value: string): BuildSettingEntry[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((raw): BuildSettingEntry[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const record = raw as Record<string, unknown>;
    if (!record.buildSettings || typeof record.buildSettings !== "object")
      return [];
    return [
      {
        target: typeof record.target === "string" ? record.target : "",
        buildSettings: Object.fromEntries(
          Object.entries(
            record.buildSettings as Record<string, unknown>,
          ).flatMap(([key, setting]) =>
            typeof setting === "string" ? [[key, setting]] : [],
          ),
        ),
      },
    ];
  });
}

function destinationSDK(destination: BuildDestination) {
  const simulator = destination.type === "SIMULATOR";
  switch (buildDestinationPlatform(destination)) {
    case "IOS":
    case "MACOS_DESIGNED_FOR_IPAD":
    case "VISIONOS_DESIGNED_FOR_IPAD":
      return {
        name: simulator ? "iphonesimulator" : "iphoneos",
        minimum: "IPHONEOS_DEPLOYMENT_TARGET",
      };
    case "TVOS":
      return {
        name: simulator ? "appletvsimulator" : "appletvos",
        minimum: "TVOS_DEPLOYMENT_TARGET",
      };
    case "WATCHOS":
      return {
        name: simulator ? "watchsimulator" : "watchos",
        minimum: "WATCHOS_DEPLOYMENT_TARGET",
      };
    case "VISIONOS":
      return {
        name: simulator ? "xrsimulator" : "xros",
        minimum: "XROS_DEPLOYMENT_TARGET",
      };
    case "MACOS":
    case "MAC_CATALYST":
      return { name: "macosx", minimum: "MACOSX_DEPLOYMENT_TARGET" };
    case "ANDROID":
      throw new Error("Android does not use an Xcode SDK");
  }
}

function matchesDestinationSDK(
  settings: Record<string, string>,
  destination: BuildDestination,
): boolean {
  const name = settings.PLATFORM_NAME;
  if (name && name !== destinationSDK(destination).name) return false;
  if (name !== "macosx") return true;
  const catalyst =
    settings.EFFECTIVE_PLATFORM_NAME === "-maccatalyst" ||
    settings.SDK_VARIANT === "iosmac";
  return (
    catalyst === (buildDestinationPlatform(destination) === "MAC_CATALYST")
  );
}

export function runnablePlatformMetadata(
  destination: BuildDestination,
  settings: Record<string, string>,
) {
  const platformId = buildDestinationPlatform(destination);
  const compatiblePlatforms: BuildPlatform[] = [platformId];
  const sdk = destinationSDK(destination);
  const architectures = (settings.ARCHS ?? settings.VALID_ARCHS ?? "")
    .split(/\s+/)
    .filter(Boolean);
  const deviceFamilies = settings.TARGETED_DEVICE_FAMILY?.split(/,\s*/) ?? [];
  const eligibleIOSApp =
    platformId === "IOS" &&
    deviceFamilies.some((family) => family === "1" || family === "2");
  if (
    eligibleIOSApp &&
    destination.type === "PHYSICAL_DEVICE" &&
    settings.SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD === "YES" &&
    architectures.includes("arm64")
  ) {
    compatiblePlatforms.push("MACOS_DESIGNED_FOR_IPAD");
  }
  if (
    eligibleIOSApp &&
    settings.SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD === "YES"
  ) {
    compatiblePlatforms.push("VISIONOS_DESIGNED_FOR_IPAD");
  }
  return {
    platformId,
    compatiblePlatforms,
    destinationType: destination.type,
    variant: destination.variant ?? null,
    architectures,
    minimumOSVersion: settings[sdk.minimum] ?? null,
    sdkName: settings.SDK_NAME ?? null,
  };
}

async function findFiles(
  root: string,
  predicate: (name: string) => boolean,
  limit = 20,
): Promise<string[]> {
  const results: string[] = [];
  const queue = [root];
  while (queue.length && results.length < limit) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (entry.isFile() && predicate(entry.name)) results.push(path);
      if (results.length >= limit) break;
    }
  }
  return results;
}

type DsymUuid = { uuid: string; arch: string; name: string };

/** Reads `dwarfdump --uuid` lines: `UUID: <uuid> (<arch>) <path>`. */
export function parseDwarfdumpUuids(output: string): DsymUuid[] {
  const found: DsymUuid[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^UUID:\s+([0-9A-Fa-f-]{36})\s+\(([^)]+)\)\s+(.+)$/.exec(
      line.trim(),
    );
    if (match) {
      found.push({
        uuid: match[1]!.toUpperCase(),
        arch: match[2]!,
        name: basename(match[3]!),
      });
    }
  }
  return found;
}

async function dwarfdumpUuids(
  paths: string[],
  signal: AbortSignal,
  developerDir: string | null,
): Promise<DsymUuid[]> {
  if (!paths.length) return [];
  const result = await command(
    "xcrun",
    ["dwarfdump", "--uuid", ...paths],
    60_000,
    signal,
    undefined,
    xcodeEnvironment(developerDir),
  );
  return parseDwarfdumpUuids(result.stdout);
}

/**
 * Keeps a build's dSYMs as one zip for crash symbolication. Archives hold
 * exactly the dSYMs of what they archived. Other builds write theirs into the
 * shared products folder, which also holds dSYMs of earlier builds and other
 * schemes, so only bundles whose UUIDs match a binary this build produced are
 * kept.
 */
export async function captureDsyms(
  input: BuildJobPayload,
  entries: BuildSettingEntry[],
  signal: AbortSignal,
): Promise<Artifact | null> {
  const developerDir = input.advancedSettings.xcodeDeveloperDir;
  const sources: string[] = [];
  const archiveDsyms = join(
    input.artifactDirectory,
    "archive.xcarchive",
    "dSYMs",
  );
  if (input.action === "ARCHIVE" && (await pathExists(archiveDsyms))) {
    for (const name of await readdir(archiveDsyms)) {
      if (name.endsWith(".dSYM")) sources.push(join(archiveDsyms, name));
    }
  } else {
    const binaries = entries
      .map(({ buildSettings: settings }) =>
        settings.TARGET_BUILD_DIR && settings.EXECUTABLE_PATH
          ? join(settings.TARGET_BUILD_DIR, settings.EXECUTABLE_PATH)
          : null,
      )
      .filter((path): path is string => Boolean(path));
    const existing: string[] = [];
    for (const binary of new Set(binaries)) {
      if (await pathExists(binary)) existing.push(binary);
    }
    const built = new Set(
      (await dwarfdumpUuids(existing, signal, developerDir)).map(
        (entry) => entry.uuid,
      ),
    );
    const folders = new Set(
      entries
        .map(({ buildSettings: settings }) => settings.DWARF_DSYM_FOLDER_PATH)
        .filter((path): path is string => Boolean(path)),
    );
    for (const folder of folders) {
      if (!(await pathExists(folder))) continue;
      for (const name of await readdir(folder)) {
        if (!name.endsWith(".dSYM")) continue;
        const bundle = join(folder, name);
        const uuids = await dwarfdumpUuids([bundle], signal, developerDir);
        if (uuids.some((entry) => built.has(entry.uuid))) sources.push(bundle);
      }
    }
  }
  if (!sources.length) return null;
  const staging = join(input.artifactDirectory, "dSYMs");
  const zipPath = join(input.artifactDirectory, DSYMS_ARTIFACT_FILENAME);
  await rm(staging, { recursive: true, force: true });
  await rm(zipPath, { force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    for (const source of sources) {
      await cp(source, join(staging, basename(source)), {
        recursive: true,
        preserveTimestamps: true,
      });
    }
    const zipped = await command(
      "/usr/bin/ditto",
      ["-c", "-k", "--norsrc", "--noextattr", "--keepParent", staging, zipPath],
      10 * 60_000,
      signal,
    );
    if (zipped.exitCode !== 0) {
      throw new Error(
        `Could not zip dSYMs: ${zipped.stderr.trim() || `ditto exited with ${zipped.exitCode}`}`,
      );
    }
    const uuids = await dwarfdumpUuids(
      sources.map((source) => join(staging, basename(source))),
      signal,
      developerDir,
    );
    return await artifact(
      input.artifactDirectory,
      DSYMS_ARTIFACT_KIND,
      zipPath,
      {
        count: sources.length,
        uuids,
      },
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function captureArtifacts(
  input: BuildJobPayload,
  folder: string,
  signal: AbortSignal,
  includeProducts = true,
): Promise<Artifact[]> {
  const artifacts: Artifact[] = [];
  const resultBundle = join(input.artifactDirectory, "result.xcresult");
  if (await pathExists(resultBundle)) {
    const coverageProbe = await command(
      "xcrun",
      [
        "xccov",
        "view",
        "--report",
        "--only-targets",
        "--json",
        "result.xcresult",
      ],
      30_000,
      new AbortController().signal,
      input.artifactDirectory,
      xcodeEnvironment(input.advancedSettings.xcodeDeveloperDir),
    );
    artifacts.push(
      await artifact(input.artifactDirectory, "RESULT_BUNDLE", resultBundle, {
        testResultsAvailable: ["TEST", "TEST_WITHOUT_BUILDING"].includes(
          input.action,
        ),
        coverageAvailable: coverageProbe.exitCode === 0,
      }),
    );
  }
  if (!includeProducts) return artifacts;
  const archivePath = join(input.artifactDirectory, "archive.xcarchive");
  if (await pathExists(archivePath)) {
    artifacts.push(
      await artifact(input.artifactDirectory, "ARCHIVE", archivePath, {
        platformId: buildDestinationPlatform(input.destination),
      }),
    );
  }
  const settingsResult = await command(
    "xcrun",
    xcodeBuildSettingsArguments(input, folder),
    60_000,
    signal,
    folder,
    xcodeEnvironment(input.advancedSettings.xcodeDeveloperDir),
  );
  const collectDsyms = resolveCollectDsyms(
    input.advancedSettings,
    input.action,
  );
  if (settingsResult.exitCode !== 0) {
    if (collectDsyms) {
      const dsyms = await captureDsyms(input, [], signal);
      if (dsyms) artifacts.push(dsyms);
    }
    return artifacts;
  }
  const entries = parseBuildSettings(settingsResult.stdout);
  if (collectDsyms) {
    const dsyms = await captureDsyms(input, entries, signal);
    if (dsyms) artifacts.push(dsyms);
  }
  const apps = entries.filter((entry) => {
    const settings = entry.buildSettings;
    return (
      matchesDestinationSDK(settings, input.destination) &&
      (settings.WRAPPER_EXTENSION === "app" ||
        settings.FULL_PRODUCT_NAME?.endsWith(".app"))
    );
  });
  if (apps.length === 1) {
    const settings = apps[0]!.buildSettings;
    const productName = settings.FULL_PRODUCT_NAME ?? settings.WRAPPER_NAME;
    const source =
      settings.TARGET_BUILD_DIR && productName
        ? join(settings.TARGET_BUILD_DIR, productName)
        : null;
    if (source && (await pathExists(source))) {
      const productDirectory = join(input.artifactDirectory, "products");
      const destination = join(productDirectory, basename(source));
      await mkdir(productDirectory, { recursive: true, mode: 0o700 });
      await rm(destination, { recursive: true, force: true });
      await cp(source, destination, {
        recursive: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
      artifacts.push(
        await artifact(input.artifactDirectory, "RUNNABLE_APP", destination, {
          bundleIdentifier: settings.PRODUCT_BUNDLE_IDENTIFIER ?? null,
          target: apps[0]!.target,
          ...runnablePlatformMetadata(input.destination, settings),
        }),
      );
    }
  }
  if (input.action === "BUILD_FOR_TESTING") {
    const testDirectory = join(
      input.artifactDirectory,
      "test-products.xctestproducts",
    );
    if (await pathExists(testDirectory)) {
      artifacts.push(
        await artifact(input.artifactDirectory, "TEST_PRODUCTS", testDirectory),
      );
      for (const file of await findFiles(
        testDirectory,
        (name) => name.endsWith(".xctestrun"),
        20,
      )) {
        artifacts.push(
          await artifact(input.artifactDirectory, "XCTESTRUN", file, {
            testPlan: basename(file, ".xctestrun"),
          }),
        );
      }
    }
  }
  return artifacts;
}

export const runIosBuild: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  onLog,
  context,
) => {
  const input = parseBuildJobPayload(payload);
  if (
    !input.worktreeId ||
    /[\\/\0]/.test(input.worktreeId) ||
    input.worktreeId === "." ||
    input.worktreeId === ".."
  )
    throw new Error("Invalid build worktree identifier");
  const derivedDataPath =
    input.derivedDataPath ??
    join(
      dirname(input.artifactDirectory),
      ".worktree-derived-data",
      input.worktreeId,
    );
  if (!isAbsolute(derivedDataPath))
    throw new Error("Derived Data path must be absolute");
  const run = () =>
    runIosBuildWithPaths(
      { ...(payload as Record<string, unknown>), derivedDataPath },
      timeoutMs,
      signal,
      onLog,
      context,
    );
  const resources: OperationResource[] = [
    {
      kind: "PATH",
      key: derivedDataPath,
      path: derivedDataPath,
      mode: "WRITE",
      agentId: context?.agentId,
      codebaseId: input.codebaseId,
    },
  ];
  return context?.withOperationResources
    ? context.withOperationResources(resources, run)
    : run();
};

/** Expanded Xcode output roots outside the worktree-owned cache need shared path protection. */
export function effectiveBuildOutputPaths(
  output: string,
  folder: string,
  derivedDataPath?: string,
): string[] {
  const keys = [
    "BUILD_DIR",
    "CONFIGURATION_BUILD_DIR",
    "TARGET_BUILD_DIR",
    "BUILT_PRODUCTS_DIR",
    "OBJROOT",
    "SYMROOT",
    "PROJECT_TEMP_DIR",
    "CONFIGURATION_TEMP_DIR",
    "SHARED_PRECOMPS_DIR",
    "DERIVED_FILE_DIR",
    "DWARF_DSYM_FOLDER_PATH",
  ];
  const paths = new Set<string>();
  for (const entry of parseBuildSettings(output)) {
    for (const key of keys) {
      const value = entry.buildSettings[key];
      if (!value || value.includes("$(") || value.includes("${")) continue;
      const path = resolve(folder, value);
      if (derivedDataPath) {
        const child = relative(resolve(derivedDataPath), path);
        if (
          child === "" ||
          (child !== ".." &&
            !child.startsWith(`..${sep}`) &&
            !isAbsolute(child))
        )
          continue;
      }
      paths.add(path);
    }
  }
  return [...paths]
    .filter(
      (path, _, all) =>
        !all.some(
          (parent) => parent !== path && path.startsWith(`${parent}${sep}`),
        ),
    )
    .sort();
}

const runIosBuildWithPaths: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  onLog,
  context,
) => {
  const input = parseBuildJobPayload(payload);
  const folder = await validateWorktree(
    input,
    Math.min(timeoutMs, 60_000),
    signal,
  );
  const snapshot = payload as Record<string, unknown>;
  const skipped = await verifyQueuedBuildCheckout(
    folder,
    {
      ...(Object.hasOwn(snapshot, "branch")
        ? { branch: input.branch ?? null }
        : {}),
      ...(Object.hasOwn(snapshot, "headSha") ? { headSha: input.headSha } : {}),
      requireCleanWorktree: input.requireCleanWorktree,
    },
    Math.min(timeoutMs, 60_000),
    signal,
  );
  if (skipped) return skipped;
  await validateSource(folder, input.source);
  // Freeze the active directory for the entire test build, including its hooks.
  // Recheck the producer here in case Xcode changed after queue admission.
  const selectedXcode = input.advancedSettings.xcodeDeveloperDir;
  const xcode =
    selectedXcode || input.action === "BUILD_FOR_TESTING" || input.priorXcode
      ? await resolveBuildXcode(selectedXcode, timeoutMs, signal)
      : null;
  if (input.priorXcode && (!xcode || !sameXcode(input.priorXcode, xcode))) {
    throw new Error(
      "Select the same Xcode as the prior Build for Testing result",
    );
  }
  const developerDir = xcode?.developerDir;
  const env = xcodeEnvironment(developerDir);
  const xcodeInput = {
    ...input,
    advancedSettings: {
      ...input.advancedSettings,
      xcodeDeveloperDir: developerDir ?? null,
    },
    destination: await physicalBuildDestination(
      input.destination,
      timeoutMs,
      signal,
      developerDir,
    ),
  };
  if (input.derivedDataPath) {
    await mkdir(input.derivedDataPath, { recursive: true, mode: 0o700 });
    await writeFile(
      join(input.derivedDataPath, ".aide-worktree.json"),
      `${JSON.stringify({ version: 1, worktreeId: input.worktreeId, folder })}\n`,
      { mode: 0o600 },
    );
  }
  if (input.action === "TEST_WITHOUT_BUILDING") {
    const testProductsPath = input.advancedSettings.priorTestProductsPath;
    const xctestrunPath = input.advancedSettings.priorXctestrunPath;
    if (testProductsPath) {
      if (
        !testProductsPath.endsWith(".xctestproducts") ||
        !(await pathExists(testProductsPath)) ||
        !(await stat(testProductsPath)).isDirectory()
      ) {
        throw new Error("The captured test-products artifact is unavailable");
      }
    } else if (
      !xctestrunPath?.endsWith(".xctestrun") ||
      !(await pathExists(xctestrunPath)) ||
      !(await stat(xctestrunPath)).isFile()
    ) {
      throw new Error("The captured .xctestrun artifact is unavailable");
    }
  }
  if (
    !isAbsolute(input.artifactDirectory) ||
    basename(input.artifactDirectory) !== input.buildId
  ) {
    throw new Error("Build artifact directory is invalid");
  }
  const sourceStateHash = await withRepositoryMetadata(
    folder,
    () => worktreeCodeStateHash(folder, Math.min(timeoutMs, 60_000), signal),
    signal,
  );
  await mkdir(input.artifactDirectory, { recursive: true, mode: 0o700 });
  const rawLog = join(input.artifactDirectory, "build.log");
  const logger = new BuildLogger(input.buildId, context, rawLog, process.env);
  try {
    const scriptExecutions: ScriptExecutionResult[] = [];
    const contextPath = join(input.artifactDirectory, "context.json");
    const baseHookContext = {
      buildId: input.buildId,
      branch: input.branch ?? null,
      destination: input.destination,
      action: input.action,
      worktree: {
        id: input.worktreeId,
        folder,
        branch: input.branch ?? null,
        headSha: input.headSha,
      },
      source: input.source,
      scheme: input.scheme,
      configuration: input.configuration,
      telemetry: input.telemetry ?? null,
      server: input.server ?? null,
      endpointPaths: input.endpointPaths ?? null,
    };
    let buildResult: CommandResult | null = null;
    let preflightResult: CommandResult | null = null;
    let coverageChanges: CoverageChange[] = [];
    let errorCode: string | null = null;
    let error: string | null = null;
    let failBuild = false;
    let progressStatus: BuildProgressReport["status"] = "PREPARING";
    const reportProgress = async (
      progress: Omit<BuildProgressReport, "buildId">,
    ) => {
      try {
        await context?.reportBuildProgress?.({
          ...progress,
          buildId: input.buildId,
        });
      } catch (progressError) {
        logger.emit(progress.status, "SYSTEM", cleanError(progressError));
      }
    };
    const runReportedHook = async (options: Parameters<typeof runHook>[0]) => {
      await reportProgress({
        status: progressStatus,
        scriptExecutions: [
          {
            phase: options.phase,
            position: options.script.position,
            status: "RUNNING",
          },
        ],
      });
      const execution = await runHook({ ...options, developerDir });
      scriptExecutions.push(execution);
      await reportProgress({
        status: progressStatus,
        scriptExecutions: [execution],
      });
      return execution;
    };
    await reportProgress({
      status: "PREPARING",
      startedAt: new Date().toISOString(),
    });
    logger.emit("PREPARING", "SYSTEM", `Preparing build in ${folder}`);
    if (xcode)
      logger.emit(
        "PREPARING",
        "SYSTEM",
        `Using Xcode ${xcode.version} (${xcode.buildNumber}) at ${xcode.developerDir}`,
      );
    try {
      await onLog({
        sequence: 0,
        stream: "SYSTEM",
        message: "Preparing Apple platform build",
        createdAt: new Date().toISOString(),
      });
    } catch (progressError) {
      logger.emit("PREPARING", "SYSTEM", cleanError(progressError));
    }
    if (!signal.aborted) {
      preflightResult = await runLoggedCommand({
        command: "xcrun",
        args: xcodeBuildSettingsArguments(xcodeInput, folder),
        cwd: folder,
        env,
        timeoutMs: Math.min(timeoutMs, 180_000),
        signal,
        logger,
        phase: "PREFLIGHT",
      });
      if (preflightResult.exitCode !== 0 && !preflightResult.cancelled) {
        failBuild = true;
        errorCode = preflightResult.timedOut
          ? "TIMEOUT"
          : classifyFailure(preflightResult.output);
        error = cleanError(
          preflightResult.output ||
            "The saved scheme, configuration, or destination is unavailable",
        );
      }
      if (preflightResult.exitCode === 0 && input.destination.platformId) {
        // Xcode can return no build settings for a valid Swift package scheme.
        const reportedPlatforms = parseBuildSettings(
          preflightResult.stdout || "[]",
        ).filter(({ buildSettings }) => buildSettings.PLATFORM_NAME);
        if (
          reportedPlatforms.length > 0 &&
          !reportedPlatforms.some(({ buildSettings }) =>
            matchesDestinationSDK(buildSettings, input.destination),
          )
        ) {
          failBuild = true;
          errorCode = "DESTINATION_UNAVAILABLE";
          error =
            "Xcode resolved a different SDK than the selected build platform";
        }
      }
    }
    if (!failBuild && !signal.aborted) {
      for (const script of [...input.scripts].sort(
        (a, b) => a.position - b.position,
      )) {
        if (!script.preBuildScript) continue;
        const execution = await runReportedHook({
          input,
          folder,
          script,
          phase: "PRE_BUILD",
          source: script.preBuildScript,
          contextPath,
          hookContext: baseHookContext,
          logger,
          signal,
        });
        if (execution.causedBuildFailure) {
          failBuild = true;
          errorCode = "SCRIPT_FAILED";
          error = execution.error;
          break;
        }
        if (signal.aborted) break;
      }
    }
    if (
      !failBuild &&
      !signal.aborted &&
      input.scripts.some((script) => script.preBuildScript)
    ) {
      preflightResult = await runLoggedCommand({
        command: "xcrun",
        args: xcodeBuildSettingsArguments(xcodeInput, folder),
        cwd: folder,
        env,
        timeoutMs: Math.min(timeoutMs, 180_000),
        signal,
        logger,
        phase: "PREFLIGHT",
      });
      if (preflightResult.exitCode !== 0) {
        failBuild = true;
        errorCode = preflightResult.timedOut
          ? "TIMEOUT"
          : classifyFailure(preflightResult.output);
        error = cleanError(
          preflightResult.output ||
            "Could not resolve build outputs after pre-build hooks",
        );
      }
    }
    const finishBuild = async () => {
      try {
        if (!failBuild && !signal.aborted) {
          progressStatus = "RUNNING";
          await reportProgress({
            status: progressStatus,
            scriptExecutions: [...scriptExecutions],
          });
          if (input.worktreeCoverage) {
            try {
              coverageChanges = await snapshotCoverageChanges(
                input.baseBranch,
                folder,
                Math.min(timeoutMs, 60_000),
                signal,
              );
            } catch (coverageError) {
              logger.emit("COVERAGE", "STDERR", cleanError(coverageError));
            }
          }
          const args = xcodeBuildArguments(xcodeInput);
          buildResult = await runLoggedCommand({
            command: "xcrun",
            args,
            cwd: folder,
            env,
            timeoutMs,
            signal,
            logger,
            phase: "XCODEBUILD",
          });
          if (buildResult.exitCode !== 0 && !buildResult.cancelled) {
            failBuild = true;
            errorCode = buildResult.timedOut
              ? "TIMEOUT"
              : classifyFailure(buildResult.output);
            error = cleanError(buildResult.output || "xcodebuild failed");
          }
        }
      } finally {
        const postSignal = new AbortController().signal;
        for (const script of [...input.scripts].sort(
          (a, b) => b.position - a.position,
        )) {
          if (!script.postBuildScript) continue;
          try {
            const execution = await runReportedHook({
              input,
              folder,
              script,
              phase: "POST_BUILD",
              source: script.postBuildScript,
              contextPath,
              hookContext: {
                ...baseHookContext,
                buildFolder: input.artifactDirectory,
                failed:
                  failBuild ||
                  (!signal.aborted &&
                    buildResult !== null &&
                    buildResult.exitCode !== 0),
                cancelled:
                  signal.aborted ||
                  preflightResult?.cancelled === true ||
                  buildResult?.cancelled === true,
                errorCode,
                error,
              },
              logger,
              signal: postSignal,
            });
            if (execution.causedBuildFailure && !signal.aborted) {
              failBuild = true;
              errorCode ??= "SCRIPT_FAILED";
              error ??= execution.error;
            }
          } catch (hookError) {
            logger.emit("POST_BUILD", "STDERR", cleanError(hookError));
            if (script.failureBehavior === "FAIL_BUILD" && !signal.aborted) {
              failBuild = true;
              errorCode ??= "SCRIPT_FAILED";
              error ??= cleanError(hookError);
            }
          }
        }
      }
      let artifacts: Artifact[] = [];
      try {
        artifacts = await captureArtifacts(
          xcodeInput,
          folder,
          new AbortController().signal,
          !failBuild && !signal.aborted && buildResult?.exitCode === 0,
        );
      } catch (artifactError) {
        logger.emit("ARTIFACTS", "STDERR", cleanError(artifactError));
      }
      const reports: GeneratedBuildReport[] = [];
      const testAction = ["TEST", "TEST_WITHOUT_BUILDING"].includes(
        input.action,
      );
      const canGenerateReports = () =>
        !signal.aborted &&
        buildResult !== null &&
        !buildResult.cancelled &&
        !buildResult.timedOut;
      if (
        canGenerateReports() &&
        testAction &&
        input.advancedSettings.parseTestResults
      ) {
        const report = await writeJsonReport(
          input,
          "TEST_RESULTS",
          Math.min(timeoutMs, 120_000),
          signal,
          developerDir,
        );
        reports.push(report);
        if (report.artifact) artifacts.push(report.artifact);
        if (report.error) logger.emit("REPORTS", "STDERR", report.error);
      }
      if (canGenerateReports() && testAction && input.worktreeCoverage) {
        let report = await writeJsonReport(
          input,
          "CODE_COVERAGE",
          Math.min(timeoutMs, 120_000),
          signal,
          developerDir,
        );
        try {
          report = await addChangedCoverage(
            report,
            coverageChanges,
            xcodeInput,
            folder,
            Math.min(timeoutMs, 120_000),
            signal,
          );
        } catch (coverageError) {
          logger.emit("COVERAGE", "STDERR", cleanError(coverageError));
        }
        reports.push(report);
        if (report.artifact) artifacts.push(report.artifact);
        if (report.additionalArtifacts) {
          artifacts.push(...report.additionalArtifacts);
        }
        if (report.error) logger.emit("REPORTS", "STDERR", report.error);
      }
      await logger.close();
      if (await pathExists(rawLog)) {
        artifacts.unshift(
          await artifact(input.artifactDirectory, "RAW_LOG", rawLog),
        );
      }
      const cancelled =
        signal.aborted ||
        preflightResult?.cancelled === true ||
        buildResult?.cancelled === true;
      const timedOut =
        preflightResult?.timedOut === true || buildResult?.timedOut === true;
      const exitCode = cancelled
        ? null
        : failBuild || !buildResult
          ? 1
          : buildResult.exitCode;
      const args = xcodeBuildArguments(xcodeInput);
      const finalSignal = new AbortController().signal;
      const finalStateHash = await withRepositoryMetadata(
        folder,
        () =>
          worktreeCodeStateHash(
            folder,
            Math.min(timeoutMs, 60_000),
            finalSignal,
          ),
        finalSignal,
      );
      const codeStateObservedAt = new Date().toISOString();
      const completedResult = {
        exitCode,
        ...(xcode && { xcode }),
        signal: buildResult?.signal ?? preflightResult?.signal ?? null,
        timedOut,
        cancelled,
        errorCode,
        error,
        commandSummary:
          xcodeCommandPrefix(developerDir ?? null) +
          commandSummary("xcrun", args),
        artifacts,
        reports,
        scriptExecutions,
        sourceStateHash,
        finalStateHash,
        codeStateObservedAt,
      };
      await context?.finalizeBuildResult?.(completedResult);
      return completedResult;
    };
    let enteredProtectedBuild = false;
    try {
      const outputPaths =
        preflightResult?.exitCode === 0
          ? effectiveBuildOutputPaths(
              preflightResult.stdout ?? preflightResult.output,
              folder,
              input.derivedDataPath,
            )
          : [];
      const runProtected = () => {
        enteredProtectedBuild = true;
        return finishBuild();
      };
      return await (context?.withOperationResources
        ? context.withOperationResources(
            outputPaths.map((path) => ({
              kind: "PATH",
              key: path,
              path,
              mode: "WRITE",
              agentId: context.agentId,
              codebaseId: input.codebaseId,
            })),
            runProtected,
          )
        : runProtected());
    } catch (lockError) {
      if (enteredProtectedBuild) throw lockError;
      // Pre-build hooks may already have acquired external resources. Always
      // execute their matching cleanup when output admission is cancelled.
      failBuild = true;
      errorCode = signal.aborted ? null : "RESOURCE_LOCK_FAILED";
      error = cleanError(lockError);
      logger.emit("PREPARING", "STDERR", error);
      return await finishBuild();
    }
  } finally {
    await logger.close();
  }
};

export const generateIosBuildReport: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  onLog,
) => {
  const input = parseBuildReportPayload(payload);
  if (
    !isAbsolute(input.artifactDirectory) ||
    basename(input.artifactDirectory) !== input.buildId
  ) {
    throw new Error("Build artifact directory is invalid");
  }
  if (signal.aborted) return { ...successfulProcess, cancelled: true };
  const xcode = await requireSelectedXcode(
    input.xcodeDeveloperDir,
    timeoutMs,
    signal,
  );
  const report = await writeJsonReport(
    input,
    input.reportKind,
    Math.min(timeoutMs, 180_000),
    signal,
    xcode?.developerDir,
  );
  await onLog({
    sequence: 0,
    stream: report.status === "READY" ? "SYSTEM" : "STDERR",
    message:
      report.status === "READY"
        ? `Generated ${report.kind.toLocaleLowerCase()} report`
        : report.error || "Report generation failed",
    createdAt: new Date().toISOString(),
  });
  return {
    ...successfulProcess,
    report,
    artifacts: report.artifact ? [report.artifact] : [],
  };
};

export const deleteIosBuild: AgentJobHandler = async (
  payload,
  _timeoutMs,
  signal,
  onLog,
) => {
  const input = parseBuildDeletePayload(payload);
  if (signal.aborted) return { ...successfulProcess, cancelled: true };
  await rm(input.artifactDirectory, { recursive: true, force: true });
  await onLog({
    sequence: 0,
    stream: "SYSTEM",
    message: `Deleted build folder ${input.artifactDirectory}`,
    createdAt: new Date().toISOString(),
  });
  return successfulProcess;
};

export const downloadIosBuildArtifact: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  onLog,
  context,
) => {
  const input = parseBuildArtifactDownloadPayload(payload);
  if (!context?.uploadBuildArtifact) {
    throw new Error("This agent cannot upload build artifacts");
  }
  const root = await realpath(input.artifactDirectory);
  const target = await realpath(
    containedPath(root, input.artifactRelativePath),
  );
  const difference = relative(root, target);
  if (
    !difference ||
    difference === ".." ||
    difference.startsWith(`..${sep}`) ||
    isAbsolute(difference)
  ) {
    throw new Error("Build artifact resolves outside the build folder");
  }
  const information = await stat(target);
  let uploadPath = target;
  let filename = basename(target);
  let contentType = "application/octet-stream";
  if (filename.endsWith(".apk"))
    contentType = "application/vnd.android.package-archive";
  let temporaryArchive: string | null = null;
  try {
    if (information.isDirectory()) {
      temporaryArchive = join(
        tmpdir(),
        `ade-build-artifact-${randomUUID()}.tar.gz`,
      );
      requireSuccess(
        await command(
          "tar",
          ["-czf", temporaryArchive, "-C", dirname(target), basename(target)],
          timeoutMs,
          signal,
        ),
        "Could not package the build artifact",
      );
      uploadPath = temporaryArchive;
      filename = `${filename}.tar.gz`;
      contentType = "application/gzip";
    } else if (!information.isFile()) {
      throw new Error("Build artifact is not downloadable");
    }
    await onLog({
      sequence: 0,
      stream: "SYSTEM",
      message: `Uploading build artifact ${filename}`,
      createdAt: new Date().toISOString(),
    });
    await context.uploadBuildArtifact({
      uploadId: input.uploadId,
      path: uploadPath,
      filename,
      contentType,
      signal,
      timeoutMs,
    });
    return successfulProcess;
  } finally {
    if (temporaryArchive) {
      await rm(temporaryArchive, { force: true });
    }
  }
};

export const uploadTransferredIosBuildArtifact: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  onLog,
  context,
) => {
  const input = parseBuildArtifactTransferUploadPayload(payload);
  if (!context?.uploadBuildArtifactTransfer) {
    throw new Error("This agent cannot upload transferred build artifacts");
  }
  const root = await realpath(input.artifactDirectory);
  const target = await realpath(
    containedPath(root, input.artifactRelativePath),
  );
  const difference = relative(root, target);
  if (
    !difference ||
    difference === ".." ||
    difference.startsWith(`..${sep}`) ||
    isAbsolute(difference)
  ) {
    throw new Error("Build artifact resolves outside the build folder");
  }
  const information = await stat(target);
  let uploadPath = target;
  let filename = basename(target);
  let contentType = "application/octet-stream";
  if (filename.endsWith(".apk"))
    contentType = "application/vnd.android.package-archive";
  let temporaryArchive: string | null = null;
  try {
    if (information.isDirectory()) {
      temporaryArchive = join(
        tmpdir(),
        `ade-build-transfer-${input.transferId}-${randomUUID()}.tar.gz`,
      );
      requireSuccess(
        await command(
          "tar",
          ["-czf", temporaryArchive, "-C", dirname(target), basename(target)],
          timeoutMs,
          signal,
        ),
        "Could not package the runnable app",
      );
      uploadPath = temporaryArchive;
      filename = `${filename}.tar.gz`;
      contentType = "application/gzip";
    } else if (!information.isFile()) {
      throw new Error("Build artifact is not transferable");
    }
    const checksum = await fileChecksum(uploadPath);
    if (!checksum)
      throw new Error("Could not checksum the runnable app archive");
    await onLog({
      sequence: 0,
      stream: "SYSTEM",
      message: `Uploading ${filename} in resumable 16 MiB chunks`,
      createdAt: new Date().toISOString(),
    });
    await context.uploadBuildArtifactTransfer({
      transferId: input.transferId,
      path: uploadPath,
      filename,
      contentType,
      checksum,
      signal,
    });
    return successfulProcess;
  } finally {
    if (temporaryArchive) await rm(temporaryArchive, { force: true });
  }
};

async function runSimpleLogged(
  logger: BuildLogger,
  options: {
    args: string[];
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    phase: string;
    scopeId: string;
    logPath: string;
  },
) {
  return runLoggedCommand({
    command: "xcrun",
    args: options.args,
    cwd: options.cwd,
    env: xcodeEnvironment(),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    logger,
    phase: options.phase,
    scope: "DEPLOYMENT",
    scopeId: options.scopeId,
    additionalLogPath: options.logPath,
  });
}

export function simulatorAppArguments(
  destinationId: string,
  application = "Simulator",
): string[] {
  return ["-a", application, "--args", "-CurrentDeviceUDID", destinationId];
}

async function simulatorUIArguments(
  destinationId: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string[]> {
  const result = await command(
    "xcrun",
    ["--find", "simctl"],
    Math.min(timeoutMs, 5_000),
    signal,
    undefined,
    xcodeEnvironment(),
  );
  const executable = result.stdout.trim();
  if (result.exitCode === 0 && isAbsolute(executable)) {
    const developerDirectory = resolve(executable, "../../..");
    const deviceHub = join(
      developerDirectory,
      "..",
      "Applications",
      "DeviceHub.app",
    );
    if (await pathExists(deviceHub)) return ["-a", deviceHub];
    const simulator = join(developerDirectory, "Applications", "Simulator.app");
    if (await pathExists(simulator))
      return simulatorAppArguments(destinationId, simulator);
  }
  return simulatorAppArguments(destinationId);
}

export async function prepareMacCompatibilityApplication(
  artifactDirectory: string,
  appPath: string,
): Promise<string> {
  const root = join(artifactDirectory, "mac-compatibility");
  const name = basename(appPath);
  const application = join(root, name);
  const target = join("Wrapper", name);
  if (await pathExists(join(application, target))) return application;

  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(root, ".prepare-"));
  try {
    const staged = join(temporary, name);
    await mkdir(join(staged, "Wrapper"), { recursive: true, mode: 0o700 });
    await cp(appPath, join(staged, target), {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    await symlink(target, join(staged, "WrappedBundle"));
    try {
      await rename(staged, application);
    } catch (error) {
      if (!(await pathExists(join(application, target)))) throw error;
    }
    return application;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function requireCompatibleAppBundle(
  destination: BuildDestination,
  appPath: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (!buildDestinationPlatform(destination).endsWith("_DESIGNED_FOR_IPAD"))
    return;
  const supportedPlatform = await plistString(
    join(appPath, "Info.plist"),
    "CFBundleSupportedPlatforms.0",
    timeoutMs,
    signal,
  );
  const expected =
    destination.type === "SIMULATOR" ? "iPhoneSimulator" : "iPhoneOS";
  if (supportedPlatform !== expected)
    throw new Error("Designed for iPad requires a compatible iOS app bundle");
}

async function deployPreparedIosBuild(
  input: {
    buildId: string;
    artifactDirectory: string;
    bundleIdentifier: string;
    deployments: Array<{ id: string; destination: BuildDestination }>;
  },
  folder: string,
  appPath: string,
  timeoutMs: number,
  signal: AbortSignal,
  context: AgentJobHandlerContext | undefined,
) {
  if (!(await pathExists(appPath)) || !appPath.endsWith(".app")) {
    throw new Error("Runnable app artifact is missing");
  }
  const deploymentsDirectory = join(input.artifactDirectory, "deployments");
  await mkdir(deploymentsDirectory, { recursive: true, mode: 0o700 });
  const logger = new BuildLogger(
    input.buildId,
    context,
    join(deploymentsDirectory, "deployments.log"),
    process.env,
  );
  try {
    const outcomes: Array<Record<string, unknown>> = [];
    for (const deployment of input.deployments) {
      const directory = join(
        input.artifactDirectory,
        "deployments",
        deployment.id,
      );
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const logPath = join(directory, "deployment.log");
      const started = Date.now();
      let failure: string | null = null;
      let launchedAt: string | null = null;
      try {
        const platform = buildDestinationPlatform(deployment.destination);
        await requireCompatibleAppBundle(
          deployment.destination,
          appPath,
          timeoutMs,
          signal,
        );
        if (deployment.destination.type === "LOCAL_MAC") {
          const local = await localMacDestination(platform, timeoutMs, signal);
          if (!local.available)
            throw new Error(local.unavailableReason ?? "My Mac is unavailable");
          if (platform === "MACOS_DESIGNED_FOR_IPAD") {
            const verify = await runLoggedCommand({
              command: "/usr/bin/codesign",
              args: ["--verify", "--deep", "--strict", appPath],
              cwd: folder,
              env: xcodeEnvironment(),
              timeoutMs,
              signal,
              logger,
              phase: "SIGNATURE_VERIFY",
              scope: "DEPLOYMENT",
              scopeId: deployment.id,
              additionalLogPath: logPath,
            });
            if (verify.exitCode !== 0)
              throw new Error(
                "Designed for iPad requires an iOS app signed for this Mac",
              );
          }
          const application =
            platform === "MACOS_DESIGNED_FOR_IPAD"
              ? await prepareMacCompatibilityApplication(
                  input.artifactDirectory,
                  appPath,
                )
              : appPath;
          const launch = await runLoggedCommand({
            command: "/usr/bin/open",
            args: ["-n", application],
            cwd: folder,
            env: xcodeEnvironment(),
            timeoutMs,
            signal,
            logger,
            phase: "LAUNCH",
            scope: "DEPLOYMENT",
            scopeId: deployment.id,
            additionalLogPath: logPath,
          });
          if (launch.exitCode !== 0)
            failure = cleanError(
              launch.output || "Could not launch the app on this Mac",
            );
          else launchedAt = new Date().toISOString();
        } else if (deployment.destination.type === "SIMULATOR") {
          if (deployment.destination.state !== "Booted") {
            const boot = await runSimpleLogged(logger, {
              args: ["simctl", "boot", deployment.destination.id],
              cwd: folder,
              timeoutMs,
              signal,
              phase: "SIMULATOR_BOOT",
              scopeId: deployment.id,
              logPath,
            });
            if (
              boot.exitCode !== 0 &&
              !/current state: Booted/i.test(boot.output)
            ) {
              failure = cleanError(boot.output || "Could not boot simulator");
            }
          }
          if (!failure) {
            const openSimulator = await runLoggedCommand({
              command: "/usr/bin/open",
              args: await simulatorUIArguments(
                deployment.destination.id,
                timeoutMs,
                signal,
              ),
              cwd: folder,
              env: xcodeEnvironment(),
              timeoutMs,
              signal,
              logger,
              phase: "SIMULATOR_OPEN",
              scope: "DEPLOYMENT",
              scopeId: deployment.id,
              additionalLogPath: logPath,
            });
            if (openSimulator.exitCode !== 0) {
              logger.emit(
                "SIMULATOR_OPEN",
                "SYSTEM",
                "Could not open the simulator interface. Continuing with the app launch.",
                "DEPLOYMENT",
                deployment.id,
              );
            }
          }
          if (!failure) {
            const bootStatus = await runSimpleLogged(logger, {
              args: ["simctl", "bootstatus", deployment.destination.id, "-b"],
              cwd: folder,
              timeoutMs,
              signal,
              phase: "SIMULATOR_BOOT",
              scopeId: deployment.id,
              logPath,
            });
            if (bootStatus.exitCode !== 0)
              failure = cleanError(
                bootStatus.output || "Simulator did not finish booting",
              );
          }
          if (!failure) {
            const install = await runSimpleLogged(logger, {
              args: ["simctl", "install", deployment.destination.id, appPath],
              cwd: folder,
              timeoutMs,
              signal,
              phase: "INSTALL",
              scopeId: deployment.id,
              logPath,
            });
            if (install.exitCode !== 0)
              failure = cleanError(
                install.output || "Could not install the app",
              );
          }
          if (!failure) {
            const launch = await runSimpleLogged(logger, {
              args: [
                "simctl",
                "launch",
                deployment.destination.id,
                input.bundleIdentifier,
              ],
              cwd: folder,
              timeoutMs,
              signal,
              phase: "LAUNCH",
              scopeId: deployment.id,
              logPath,
            });
            if (launch.exitCode !== 0)
              failure = cleanError(launch.output || "Could not launch the app");
            else launchedAt = new Date().toISOString();
          }
        } else {
          const verify = await runLoggedCommand({
            command: "/usr/bin/codesign",
            args: ["--verify", "--deep", "--strict", appPath],
            cwd: folder,
            env: xcodeEnvironment(),
            timeoutMs,
            signal,
            logger,
            phase: "SIGNATURE_VERIFY",
            scope: "DEPLOYMENT",
            scopeId: deployment.id,
            additionalLogPath: logPath,
          });
          if (verify.exitCode !== 0)
            failure = cleanError(verify.output || "App signature is invalid");
          if (!failure) {
            const install = await runSimpleLogged(logger, {
              args: [
                "devicectl",
                "device",
                "install",
                "app",
                "--device",
                deployment.destination.id,
                appPath,
              ],
              cwd: folder,
              timeoutMs,
              signal,
              phase: "INSTALL",
              scopeId: deployment.id,
              logPath,
            });
            if (install.exitCode !== 0)
              failure = cleanError(
                install.output || "Could not install the app",
              );
          }
          if (!failure) {
            const launch = await runSimpleLogged(logger, {
              args: [
                "devicectl",
                "device",
                "process",
                "launch",
                "--device",
                deployment.destination.id,
                ...(platform === "IOS" ? ["--terminate-existing"] : []),
                input.bundleIdentifier,
              ],
              cwd: folder,
              timeoutMs,
              signal,
              phase: "LAUNCH",
              scopeId: deployment.id,
              logPath,
            });
            if (launch.exitCode !== 0)
              failure = cleanError(launch.output || "Could not launch the app");
            else launchedAt = new Date().toISOString();
          }
        }
      } catch (deploymentError) {
        failure = cleanError(deploymentError);
        logger.emit(
          "DEPLOYMENT",
          "STDERR",
          failure,
          "DEPLOYMENT",
          deployment.id,
        );
      }
      if (launchedAt && context?.reportBuildDeploymentLaunched) {
        try {
          await context.reportBuildDeploymentLaunched(
            deployment.id,
            launchedAt,
          );
        } catch (error) {
          // The completion result repairs a missed report without failing a successful launch.
          logger.emit(
            "LAUNCH",
            "SYSTEM",
            `Launch reporting will be retried on completion: ${cleanError(error)}`,
            "DEPLOYMENT",
            deployment.id,
          );
        }
      }
      outcomes.push({
        id: deployment.id,
        status: signal.aborted ? "CANCELLED" : failure ? "FAILED" : "SUCCEEDED",
        error: failure,
        launchedAt,
        durationMs: Date.now() - started,
        outputRelativePath: relative(input.artifactDirectory, logPath),
      });
      if (signal.aborted) break;
    }
    await logger.close();
    return {
      exitCode: outcomes.some((outcome) => outcome.status === "FAILED") ? 1 : 0,
      signal: null,
      timedOut: false,
      cancelled: signal.aborted,
      deployments: outcomes,
    };
  } finally {
    await logger.close();
  }
}

export const deployIosBuild: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = parseBuildDeploymentPayload(payload);
  const folder = await validateWorktree(
    input,
    Math.min(timeoutMs, 60_000),
    signal,
  );
  const appPath = containedPath(
    input.artifactDirectory,
    input.artifactRelativePath,
  );
  return deployPreparedIosBuild(
    input,
    folder,
    appPath,
    timeoutMs,
    signal,
    context,
  );
};

export async function createRemoteBuildStagingDirectory(
  buildId: string,
): Promise<string> {
  // macOS commonly exposes the temporary directory as /var/folders while
  // realpath() returns /private/var/folders. Canonicalize the root before any
  // containment comparison so the same directory is not treated as external.
  return realpath(
    await mkdtemp(join(tmpdir(), `ade-remote-build-${buildId}-`)),
  );
}

export const deployTransferredIosBuild: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  onLog,
  context,
) => {
  const input = parseBuildRemoteDeploymentPayload(payload);
  if (!context?.downloadBuildArtifactTransfer) {
    throw new Error("This agent cannot download transferred build artifacts");
  }
  const staging = await createRemoteBuildStagingDirectory(input.buildId);
  const archive = join(staging, "artifact.tar.gz");
  try {
    await onLog({
      sequence: 0,
      stream: "SYSTEM",
      message: "Waiting for the relayed build artifact",
      createdAt: new Date().toISOString(),
    });
    await context.downloadBuildArtifactTransfer({
      transferId: input.transferId,
      path: archive,
      signal,
    });
    const listing = await command(
      "tar",
      ["-tzf", archive],
      Math.min(timeoutMs, 120_000),
      signal,
      staging,
    );
    requireSuccess(listing, "Transferred build archive is malformed");
    const entries = listing.stdout
      .split("\n")
      .map((entry) => entry.trim().replace(/^\.\//, ""))
      .filter(Boolean);
    if (
      !entries.length ||
      entries.some(
        (entry) =>
          entry.startsWith("/") ||
          entry.split("/").some((component) => component === ".."),
      )
    ) {
      throw new Error("Transferred build archive contains an unsafe path");
    }
    const roots = new Set(entries.map((entry) => entry.split("/")[0]!));
    const root = [...roots][0];
    if (roots.size !== 1 || !root?.endsWith(".app")) {
      throw new Error("Transferred build archive must contain one app bundle");
    }
    requireSuccess(
      await command(
        "tar",
        ["-xzf", archive, "-C", staging],
        Math.min(timeoutMs, 120_000),
        signal,
        staging,
      ),
      "Could not extract the transferred app",
    );
    const appPath = await realpath(join(staging, root));
    const pathDifference = relative(staging, appPath);
    if (
      pathDifference === ".." ||
      pathDifference.startsWith(`..${sep}`) ||
      isAbsolute(pathDifference)
    ) {
      throw new Error("Transferred app resolves outside its staging directory");
    }
    return await deployPreparedIosBuild(
      {
        ...input,
        artifactDirectory: staging,
      },
      staging,
      appPath,
      timeoutMs,
      signal,
      context,
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

function exportPlist(
  settings: BuildExportSettings,
  platform?: BuildPlatform,
): string {
  const method = {
    DEBUGGING: "debugging",
    RELEASE_TESTING: "release-testing",
    ENTERPRISE: "enterprise",
    APP_STORE_CONNECT: "app-store-connect",
    MAC_APPLICATION: "mac-application",
    DEVELOPER_ID: "developer-id",
  }[settings.method];
  const mac =
    platform === "MACOS" ||
    platform === "MAC_CATALYST" ||
    settings.method === "MAC_APPLICATION" ||
    settings.method === "DEVELOPER_ID";
  const values: Record<string, unknown> = {
    destination: "export",
    method,
    signingStyle: settings.signingStyle.toLowerCase(),
    uploadSymbols: settings.uploadSymbols,
    manageAppVersionAndBuildNumber: settings.manageAppVersionAndBuildNumber,
    testFlightInternalTestingOnly: settings.testFlightInternalTestingOnly,
    stripSwiftSymbols: settings.stripSwiftSymbols,
  };
  if (settings.thinning && !mac) values.thinning = settings.thinning;
  if (settings.iCloudContainerEnvironment) {
    values.iCloudContainerEnvironment = settings.iCloudContainerEnvironment;
  }
  if (settings.distributionBundleIdentifier) {
    values.distributionBundleIdentifier = settings.distributionBundleIdentifier;
  }
  if (settings.teamId) values.teamID = settings.teamId;
  if (settings.signingCertificate)
    values.signingCertificate = settings.signingCertificate;
  if (Object.keys(settings.provisioningProfiles).length) {
    values.provisioningProfiles = settings.provisioningProfiles;
  }
  return plistDocument(values);
}

export const exportIosArchive: AgentJobHandler = async (
  payload,
  timeoutMs,
  signal,
  _onLog,
  context,
) => {
  const input = parseBuildExportPayload(payload);
  const xcode = await requireSelectedXcode(
    input.xcodeDeveloperDir,
    timeoutMs,
    signal,
  );
  const folder = await validateWorktree(
    input,
    Math.min(timeoutMs, 60_000),
    signal,
  );
  const archivePath = containedPath(
    input.artifactDirectory,
    input.archiveRelativePath,
  );
  if (!(await pathExists(archivePath)) || !archivePath.endsWith(".xcarchive")) {
    throw new Error("Archive artifact is missing");
  }
  const exportDirectory = join(
    input.artifactDirectory,
    "exports",
    input.exportId,
  );
  await mkdir(exportDirectory, { recursive: true, mode: 0o700 });
  const plistPath = join(exportDirectory, "ExportOptions.plist");
  const logPath = join(exportDirectory, "export.log");
  const logger = new BuildLogger(input.buildId, context, logPath, process.env);
  try {
    let settings = input.settings;
    if (needsExportProfiles(settings)) {
      try {
        const inspection = await inspectSigningAssets(
          archivePath,
          timeoutMs,
          signal,
          { forExport: true },
        );
        settings = resolveExportSigning(
          settings,
          input.platform ?? "IOS",
          inspection,
        );
      } catch (error) {
        signal.throwIfAborted();
        const message = `Export signing check failed. ${cleanError(error)}`;
        logger.emit("EXPORT", "SYSTEM", message, "EXPORT", input.exportId);
        throw new Error(message, { cause: error });
      }
      for (const [bundle, uuid] of Object.entries(
        settings.provisioningProfiles,
      )) {
        const source = Object.hasOwn(
          input.settings.provisioningProfiles,
          bundle,
        )
          ? "configured"
          : "inferred";
        logger.emit(
          "EXPORT",
          "SYSTEM",
          `Provisioning profile for ${bundle} (${source}): ${uuid}`,
          "EXPORT",
          input.exportId,
        );
      }
    }
    await writeFile(plistPath, exportPlist(settings, input.platform), {
      mode: 0o600,
    });
    const result = await runLoggedCommand({
      command: "xcrun",
      args: [
        "xcodebuild",
        "-exportArchive",
        "-archivePath",
        archivePath,
        "-exportPath",
        exportDirectory,
        "-exportOptionsPlist",
        plistPath,
        "-hideShellScriptEnvironment",
      ],
      cwd: folder,
      env: xcodeEnvironment(xcode?.developerDir),
      timeoutMs,
      signal,
      logger,
      phase: "EXPORT",
      scope: "EXPORT",
      scopeId: input.exportId,
    });
    await logger.close();
    return {
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      outputRelativePath: relative(input.artifactDirectory, exportDirectory),
      sizeBytes: result.exitCode === 0 ? await pathSize(exportDirectory) : null,
      error:
        result.exitCode === 0
          ? null
          : cleanError(
              result.output
                .match(/^\s*error: exportArchive [^\r\n]+/im)?.[0]
                .trim() || result.output,
            ),
      artifacts:
        result.exitCode === 0
          ? await exportedArtifacts(input, exportDirectory, archivePath, signal)
          : [],
    };
  } finally {
    await logger.close();
  }
};

/**
 * Registers the exported `.ipa` as its own artifact so it can be downloaded
 * byte-for-byte. Without this it is only reachable inside the export directory
 * artifact, which the download handler tars before upload.
 */
export async function exportedArtifacts(
  input: BuildExportPayload,
  exportDirectory: string,
  archivePath: string,
  signal: AbortSignal,
): Promise<Artifact[]> {
  if (
    input.platform === "MACOS" ||
    input.platform === "MAC_CATALYST" ||
    input.settings.method === "MAC_APPLICATION" ||
    input.settings.method === "DEVELOPER_ID"
  ) {
    const entries = await readdir(exportDirectory, { withFileTypes: true });
    return Promise.all(
      entries.flatMap((entry) => {
        const kind =
          entry.isFile() && entry.name.endsWith(".pkg")
            ? "PKG"
            : entry.isDirectory() && entry.name.endsWith(".app")
              ? "EXPORTED_APP"
              : null;
        return kind
          ? [
              artifact(
                input.artifactDirectory,
                kind,
                join(exportDirectory, entry.name),
                {
                  exportId: input.exportId,
                  exportMethod: input.settings.method,
                  platformId: input.platform ?? "MACOS",
                },
              ),
            ]
          : [];
      }),
    );
  }
  const [ipaPath] = await findFiles(
    exportDirectory,
    (name) => name.endsWith(".ipa"),
    5,
  );
  if (!ipaPath) return [];
  return [
    await artifact(input.artifactDirectory, "IPA", ipaPath, {
      exportId: input.exportId,
      exportMethod: input.settings.method,
      ...(await archiveApplicationProperties(archivePath, 10_000, signal)),
    }),
  ];
}
