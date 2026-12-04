import { statfsSync } from "node:fs";
import { OPERATION_RESOURCES_CAPABILITY } from "@ai-development-environment/agent-contract/operation-resources";
import {
  arch,
  cpus,
  freemem,
  hostname,
  platform,
  release,
  totalmem,
} from "node:os";

import { CCUSAGE_REPORT_JOB_KIND } from "@ai-development-environment/agent-contract";
import {
  ANDROID_BUILD_DATA_CAPABILITY,
  ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY,
  BUILD_DATA_JOB_KINDS,
  GRADLE_CACHE_ONLY_CAPABILITY,
  GRADLE_WORKTREE_CLEANUP_CAPABILITY,
} from "@ai-development-environment/agent-contract/build-data";
import { SIMULATOR_JOB_KINDS } from "@ai-development-environment/agent-contract/simulators";
import {
  CODEBASE_JOB_KINDS,
  CODEBASE_DEFAULT_BRANCHES_CAPABILITY,
  CODEBASE_RECONCILE_EVENT_CAPABILITY,
} from "@ai-development-environment/agent-contract/codebases";
import {
  WORKTREE_BRANCH_EXPECTED_SOURCE_CAPABILITY,
  WORKTREE_BRANCH_RENAME_CAPABILITY,
  WORKTREE_JOB_KINDS,
  WORKTREE_PUBLISH_CAPABILITY,
  WORKTREE_PUSH_EVIDENCE_CAPABILITY,
  WORKTREE_REVIEWED_SYNC_CAPABILITY,
  WORKTREE_REVIEWED_SYNC_FINALIZE_CAPABILITY,
  WORKTREE_DELETE_BUILD_DATA_CAPABILITY,
} from "@ai-development-environment/agent-contract/worktrees";
import { SKILL_JOB_KINDS } from "@ai-development-environment/agent-contract/skills";
import { RUN_SESSION_READ_JOB_KIND } from "@ai-development-environment/agent-contract/runs";
import {
  IOS_BUILD_JOB_KINDS,
  CLEAN_WORKTREE_BUILD_CAPABILITY,
  AUTO_BUILD_READINESS_CAPABILITY,
  ANDROID_BUILD_JOB_KIND,
  ANDROID_SOURCE_DISCOVER_JOB_KIND,
  ANDROID_SOURCE_INSPECT_JOB_KIND,
  ANDROID_BUILD_DELETE_JOB_KIND,
  ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND,
  ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  ANDROID_RUN_DESTINATIONS_JOB_KIND,
  ANDROID_DEPLOY_JOB_KIND,
  ANDROID_REMOTE_DEPLOY_JOB_KIND,
  XCODE_MULTIPLATFORM_BUILD_CAPABILITY,
} from "@ai-development-environment/agent-contract/builds";
import { androidTools } from "./android-tools.js";
import { ANDROID_SIMULATORS_CAPABILITY } from "@ai-development-environment/agent-contract/simulators";
import { SIGNING_ASSET_JOB_KINDS } from "@ai-development-environment/agent-contract/signing-assets";
import { WORKFLOW_JOB_KINDS } from "@ai-development-environment/agent-contract/workflows";
import { COMMAND_RUN_JOB_KIND } from "@ai-development-environment/agent-contract/commands";
import { COVERAGE_JOB_KINDS } from "@ai-development-environment/agent-contract/coverage";
import { CRASH_JOB_KINDS } from "@ai-development-environment/agent-contract/crashes";
import { CLI_HEALTH_JOB_KIND } from "@ai-development-environment/agent-contract/cli-health";
import { TAILSCALE_SERVE_JOB_KINDS } from "@ai-development-environment/agent-contract/tailscale";

import packageManifest from "../package.json" with { type: "json" };

// esbuild embeds the manifest so the standalone Homebrew executable keeps its version.
export const AGENT_VERSION =
  process.env.CONTROL_AGENT_VERSION ?? packageManifest.version;

const PORTABLE_AGENT_CAPABILITIES = [
  CLI_HEALTH_JOB_KIND,
  "build.clean-worktree.v1", // Older servers recognize the original guard.
  CLEAN_WORKTREE_BUILD_CAPABILITY,
  AUTO_BUILD_READINESS_CAPABILITY,
  COMMAND_RUN_JOB_KIND,
  CCUSAGE_REPORT_JOB_KIND,
  ...CODEBASE_JOB_KINDS,
  CODEBASE_RECONCILE_EVENT_CAPABILITY,
  CODEBASE_DEFAULT_BRANCHES_CAPABILITY,
  ...WORKTREE_JOB_KINDS,
  WORKTREE_BRANCH_EXPECTED_SOURCE_CAPABILITY,
  WORKTREE_BRANCH_RENAME_CAPABILITY,
  WORKTREE_PUBLISH_CAPABILITY,
  WORKTREE_PUSH_EVIDENCE_CAPABILITY,
  WORKTREE_REVIEWED_SYNC_CAPABILITY,
  WORKTREE_REVIEWED_SYNC_FINALIZE_CAPABILITY,
  ...SKILL_JOB_KINDS,
  ...COVERAGE_JOB_KINDS,
  "runs.protocol.v1",
  "runs.provider.codex",
  "runs.provider.claude",
  "runs.provider.opencode",
  RUN_SESSION_READ_JOB_KIND,
  ...WORKFLOW_JOB_KINDS,
] as const;

const MACOS_AGENT_CAPABILITIES = [
  ANDROID_BUILD_DATA_CAPABILITY,
  ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY,
  WORKTREE_DELETE_BUILD_DATA_CAPABILITY,
  GRADLE_CACHE_ONLY_CAPABILITY,
  GRADLE_WORKTREE_CLEANUP_CAPABILITY,
  ...BUILD_DATA_JOB_KINDS,
  ...SIMULATOR_JOB_KINDS,
  ...IOS_BUILD_JOB_KINDS,
  XCODE_MULTIPLATFORM_BUILD_CAPABILITY,
  ...SIGNING_ASSET_JOB_KINDS,
  // `atos` ships with Xcode, so only a Mac can name crash frames.
  ...CRASH_JOB_KINDS,
] as const;

const UNIX_AGENT_CAPABILITIES = [
  OPERATION_RESOURCES_CAPABILITY,
  ...TAILSCALE_SERVE_JOB_KINDS,
] as const;

export function capabilitiesForPlatform(
  targetPlatform: NodeJS.Platform,
): string[] {
  return [
    ...PORTABLE_AGENT_CAPABILITIES,
    ...(targetPlatform === "darwin" || targetPlatform === "linux"
      ? UNIX_AGENT_CAPABILITIES
      : []),
    ...(targetPlatform === "darwin" ? MACOS_AGENT_CAPABILITIES : []),
  ];
}

export function operatingSystemVersion(
  targetPlatform: NodeJS.Platform,
  kernelRelease: string,
): string {
  const name =
    targetPlatform === "darwin"
      ? "macOS"
      : targetPlatform === "win32"
        ? "Windows"
        : targetPlatform === "linux"
          ? "Linux"
          : targetPlatform;
  return `${name} ${kernelRelease}`;
}

export const AGENT_CAPABILITIES = capabilitiesForPlatform(process.platform);

async function androidCapabilities(signal?: AbortSignal): Promise<string[]> {
  if (process.platform !== "darwin") return [];
  const { adb, emulator, avdmanager, apkanalyzer, apksigner, hasWorkingJava } =
    androidTools();
  const java = await hasWorkingJava(signal);
  return [
    ANDROID_BUILD_DELETE_JOB_KIND,
    ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND,
    ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
    ANDROID_SOURCE_DISCOVER_JOB_KIND,
    ...(java ? [ANDROID_SOURCE_INSPECT_JOB_KIND] : []),
    ...(java && apkanalyzer && apksigner ? [ANDROID_BUILD_JOB_KIND] : []),
    ...(adb
      ? [
          ANDROID_RUN_DESTINATIONS_JOB_KIND,
          ANDROID_DEPLOY_JOB_KIND,
          ANDROID_REMOTE_DEPLOY_JOB_KIND,
        ]
      : []),
    ...(adb && emulator && avdmanager && java
      ? [ANDROID_SIMULATORS_CAPABILITY]
      : []),
  ];
}

export type AgentInventory = {
  hostname: string;
  version: string;
  osVersion: string;
  architecture: string;
  cpuModel: string;
  memoryTotalBytes: number;
  memoryFreeBytes: number;
  diskTotalBytes: number;
  diskFreeBytes: number;
  capabilities: string[];
  defaultBuildsDirectory?: string;
};

export async function collectInventory(
  signal?: AbortSignal,
): Promise<AgentInventory> {
  const disk = statfsSync("/", { bigint: true });
  return {
    hostname: hostname(),
    version: AGENT_VERSION,
    osVersion: operatingSystemVersion(platform(), release()),
    architecture: arch(),
    cpuModel: (cpus()[0]?.model ?? "Unknown").replace(/^Apple\s+/, ""),
    memoryTotalBytes: totalmem(),
    memoryFreeBytes: freemem(),
    diskTotalBytes: Number(disk.blocks * disk.bsize),
    diskFreeBytes: Number(disk.bavail * disk.bsize),
    capabilities: [
      ...AGENT_CAPABILITIES,
      ...(await androidCapabilities(signal)),
    ],
  };
}
