import { generateTicketBranch } from "../runs/branch-naming.js";
import type { OperationResource } from "@ai-development-environment/agent-contract/operation-resources";
import { JIRA_BRANCH_GENERATE_JOB_KIND } from "@ai-development-environment/agent-contract/worktrees";
import { CCUSAGE_REPORT_JOB_KIND } from "@ai-development-environment/agent-contract";
import {
  BUILD_DATA_DELETE_JOB_KIND,
  BUILD_DATA_SCAN_JOB_KIND,
  BUILD_DATA_SIZE_JOB_KIND,
} from "@ai-development-environment/agent-contract/build-data";
import {
  SIMULATOR_ACTION_JOB_KIND,
  SIMULATOR_CREATE_JOB_KIND,
  SIMULATOR_INSPECT_JOB_KIND,
  SIMULATOR_INVENTORY_JOB_KIND,
  SIMULATOR_RESET_JOB_KIND,
} from "@ai-development-environment/agent-contract/simulators";
import type { BuildProgressReport } from "@ai-development-environment/agent-contract/builds";
import {
  CODEBASE_BROWSE_JOB_KIND,
  CODEBASE_BRANCHES_DELETE_JOB_KIND,
  CODEBASE_CLONE_JOB_KIND,
  CODEBASE_CLONE_INSPECT_JOB_KIND,
  CODEBASE_FETCH_JOB_KIND,
  CODEBASE_GIT_INSPECT_JOB_KIND,
  CODEBASE_GIT_OPERATION_JOB_KIND,
  CODEBASE_INSPECT_JOB_KIND,
  CODEBASE_REFRESH_JOB_KIND,
  type CodebaseBranchDeletionOutcome,
} from "@ai-development-environment/agent-contract/codebases";
import {
  COMMAND_RUN_JOB_KIND,
  type CommandOutputChunk,
} from "@ai-development-environment/agent-contract/commands";

import { COVERAGE_IMPORT_JOB_KIND } from "@ai-development-environment/agent-contract/coverage";
import { CRASH_SYMBOLICATE_JOB_KIND } from "@ai-development-environment/agent-contract/crashes";
import { CLI_HEALTH_JOB_KIND } from "@ai-development-environment/agent-contract/cli-health";

import { runCommand } from "./commands.js";
import { deleteLocalBranches } from "./branches.js";
import { postMergeSwitch } from "./post-merge-switch.js";
import { cloneCodebase, inspectCloneDestination } from "./codebase-clone.js";
import { importCoverageReport } from "./coverage.js";
import { symbolicateCrash } from "./crashes.js";
import { runCliHealth } from "./cli-health.js";
import { inspectIosSigning } from "./signing.js";
import { runCcusage } from "./ccusage.js";
import { deleteBuildData, scanBuildData, sizeBuildData } from "./build-data.js";
import {
  createSimulator,
  inspectSimulator,
  inventorySimulators,
  performSimulatorAction,
  resetSimulators,
} from "./simulators.js";
import type { ProcessLog, ProcessResult } from "../process-runner.js";
import type { FetchedCodebaseRefresh } from "../refresh-fetched-codebase.js";
import {
  browseCodebaseDirectories,
  fetchCodebase,
  inspectCodebaseGit,
  inspectCodebaseFolder,
  operateCodebaseGit,
  refreshCodebase,
} from "./codebases.js";
import {
  WORKTREE_INSPECT_JOB_KIND,
  WORKTREE_AUTO_SYNC_JOB_KIND,
  WORKTREE_BRANCH_JOB_KIND,
  WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
  WORKTREE_COMMIT_JOB_KIND,
  WORKTREE_DELETE_JOB_KIND,
  WORKTREE_DIFF_JOB_KIND,
  WORKTREE_DIFF_ASSET_JOB_KIND,
  WORKTREE_GIT_INSPECT_JOB_KIND,
  WORKTREE_GIT_OPERATION_JOB_KIND,
  WORKTREE_MOVE_CHECKOUT_JOB_KIND,
  WORKTREE_MOVE_PUSH_JOB_KIND,
  WORKTREE_OPERATION_JOB_KIND,
  WORKTREE_PREPARATION_JOB_KIND,
  WORKTREE_WATCH_JOB_KIND,
  type WorktreeActivityReport,
} from "@ai-development-environment/agent-contract/worktrees";
import {
  SKILL_APPLY_JOB_KIND,
  SKILL_READ_JOB_KIND,
  SKILL_SCAN_JOB_KIND,
} from "@ai-development-environment/agent-contract/skills";
import { RUN_SESSION_READ_JOB_KIND } from "@ai-development-environment/agent-contract/runs";
import {
  WORKFLOW_GIT_CHECKPOINT_JOB_KIND,
  WORKFLOW_TERMINAL_JOB_KIND,
} from "@ai-development-environment/agent-contract/workflows";
import { applySkills, readSkills, scanSkills } from "./skills.js";
import { readRunSession } from "./runs.js";
import { runWorkflowGitCheckpoint, runWorkflowTerminal } from "./workflows.js";
import {
  inspectWorktree,
  inspectWorktreeDiff,
  inspectWorktreeGit,
  downloadWorktreeDiffAsset,
  branchWorktree,
  commitWorktree,
  deleteWorktree,
  checkoutMovedWorktree,
  operateWorktreeGit,
  pushMovedWorktree,
  operateWorktree,
  prepareWorktree,
  autoSyncWorktree,
  watchWorktree,
} from "./worktrees.js";
import {
  deployIosBuild,
  deployTransferredIosBuild,
  deleteIosBuild,
  downloadIosBuildArtifact,
  discoverBuildSources,
  exportIosArchive,
  generateIosBuildReport,
  inspectInstalledXcodes,
  inspectBuildDestinations,
  inspectBuildRunDestinations,
  inspectAgentBuildRunDestinations,
  parseBuildSourceMetadata,
  runIosBuild,
  uploadTransferredIosBuildArtifact,
} from "./builds.js";
import {
  IOS_BUILD_JOB_KIND,
  IOS_BUILD_DELETE_JOB_KIND,
  IOS_ARTIFACT_DOWNLOAD_JOB_KIND,
  IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  IOS_AGENT_RUN_DESTINATIONS_JOB_KIND,
  IOS_DEPLOY_JOB_KIND,
  IOS_REMOTE_DEPLOY_JOB_KIND,
  IOS_DESTINATIONS_JOB_KIND,
  IOS_RUN_DESTINATIONS_JOB_KIND,
  IOS_EXPORT_JOB_KIND,
  IOS_TEST_RESULTS_JOB_KIND,
  IOS_COVERAGE_REPORT_JOB_KIND,
  IOS_SIGNING_INSPECT_JOB_KIND,
  IOS_SOURCE_DISCOVER_JOB_KIND,
  IOS_SOURCE_PARSE_JOB_KIND,
  IOS_XCODES_INSPECT_JOB_KIND,
  ANDROID_BUILD_JOB_KIND,
  ANDROID_SOURCE_DISCOVER_JOB_KIND,
  ANDROID_SOURCE_INSPECT_JOB_KIND,
  ANDROID_BUILD_DELETE_JOB_KIND,
  ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND,
  ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  ANDROID_RUN_DESTINATIONS_JOB_KIND,
  ANDROID_DEPLOY_JOB_KIND,
  ANDROID_REMOTE_DEPLOY_JOB_KIND,
} from "@ai-development-environment/agent-contract/builds";
import {
  runAndroidBuild,
  discoverAndroidSources,
  inspectAndroidSource,
  inspectAndroidRunDestinations,
  deployAndroidBuild,
  deployTransferredAndroidBuild,
} from "./android-builds.js";
import {
  SIGNING_ASSET_JOB_KINDS,
  SIGNING_ASSETS_SCAN_JOB_KIND,
  SIGNING_IDENTITY_DELETE_JOB_KIND,
  SIGNING_IDENTITY_IMPORT_JOB_KIND,
  SIGNING_PROFILE_DELETE_JOB_KIND,
  SIGNING_PROFILE_INSTALL_JOB_KIND,
  SIGNING_PROFILE_READ_JOB_KIND,
} from "@ai-development-environment/agent-contract/signing-assets";
import {
  deleteSigningIdentity,
  deleteSigningProfile,
  importSigningIdentity,
  installSigningProfile,
  readSigningProfile,
  scanSigningAssets,
} from "./signing.js";
import type { BuildLogChunk } from "@ai-development-environment/agent-contract/builds";
import {
  TAILSCALE_SERVE_INSPECT_JOB_KIND,
  TAILSCALE_SERVE_REMOVE_JOB_KIND,
  TAILSCALE_SERVE_UPSERT_JOB_KIND,
} from "@ai-development-environment/agent-contract/tailscale";
import {
  inspectTailscaleServe,
  removeTailscaleServe,
  upsertTailscaleServe,
} from "./tailscale.js";

export type AgentJobHandlerContext = {
  agentId: string;
  worktreeId?: string | null;
  withOperationResources?: <T>(
    resources: readonly OperationResource[],
    task: () => Promise<T>,
  ) => Promise<T>;
  tryWithOperationResources?: <T>(
    resources: readonly OperationResource[],
    task: () => Promise<T>,
  ) => Promise<{ ran: false } | { ran: true; result: T }>;
  reportBranchDeletionResult?: (
    result: CodebaseBranchDeletionOutcome,
  ) => Promise<unknown>;
  reportWorktreeActivity: (input: WorktreeActivityReport) => Promise<unknown>;
  refreshFetchedCodebase?: (input: FetchedCodebaseRefresh) => Promise<string>;
  reportBuildProgress?: (input: BuildProgressReport) => Promise<unknown>;
  /** Finalize while all learned build output-path reservations remain held. */
  finalizeBuildResult?: (result: ProcessResult) => Promise<void>;
  reportBuildDeploymentLaunched?: (
    deploymentId: string,
    launchedAt: string,
  ) => Promise<unknown>;
  appendBuildLogChunks?: (
    buildId: string,
    chunks: BuildLogChunk[],
  ) => Promise<unknown>;
  uploadBuildArtifact?: (input: {
    uploadId: string;
    path: string;
    filename: string;
    contentType: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }) => Promise<unknown>;
  uploadBuildArtifactTransfer?: (input: {
    transferId: string;
    path: string;
    filename: string;
    contentType: string;
    checksum: string;
    signal: AbortSignal;
  }) => Promise<void>;
  downloadBuildArtifactTransfer?: (input: {
    transferId: string;
    path: string;
    signal: AbortSignal;
  }) => Promise<{ filename: string; contentType: string; checksum: string }>;
  downloadDsymDwarf?: (input: {
    downloadPath: string;
    path: string;
    sizeBytes: number;
    sha256: string;
    signal: AbortSignal;
  }) => Promise<void>;
  claimSigningSecretTransfer?: (transferId: string) => Promise<{
    p12Base64: string;
    passphrase: string;
  }>;
  claimWorkflowJobSecrets?: () => Promise<
    Array<{ name: string; value: string }>
  >;
  appendCommandOutput?: (
    attemptId: string,
    chunks: CommandOutputChunk[],
  ) => Promise<unknown>;
};

export type AgentJobHandler = (
  payload: unknown,
  timeoutMs: number,
  signal: AbortSignal,
  onLog: (log: ProcessLog) => Promise<void>,
  context?: AgentJobHandlerContext,
) => Promise<ProcessResult>;

export const handlers: Readonly<Record<string, AgentJobHandler>> = {
  [JIRA_BRANCH_GENERATE_JOB_KIND]: generateTicketBranch,
  [CLI_HEALTH_JOB_KIND]: runCliHealth,
  [COMMAND_RUN_JOB_KIND]: runCommand,
  [CCUSAGE_REPORT_JOB_KIND]: runCcusage,
  [BUILD_DATA_SCAN_JOB_KIND]: scanBuildData,
  [BUILD_DATA_SIZE_JOB_KIND]: sizeBuildData,
  [BUILD_DATA_DELETE_JOB_KIND]: deleteBuildData,
  [SIMULATOR_INVENTORY_JOB_KIND]: inventorySimulators,
  [SIMULATOR_INSPECT_JOB_KIND]: inspectSimulator,
  [SIMULATOR_CREATE_JOB_KIND]: createSimulator,
  [SIMULATOR_RESET_JOB_KIND]: resetSimulators,
  [SIMULATOR_ACTION_JOB_KIND]: performSimulatorAction,
  [CODEBASE_BROWSE_JOB_KIND]: browseCodebaseDirectories,
  [CODEBASE_CLONE_JOB_KIND]: cloneCodebase,
  [CODEBASE_CLONE_INSPECT_JOB_KIND]: inspectCloneDestination,
  [CODEBASE_INSPECT_JOB_KIND]: inspectCodebaseFolder,
  [CODEBASE_REFRESH_JOB_KIND]: refreshCodebase,
  [CODEBASE_FETCH_JOB_KIND]: fetchCodebase,
  [CODEBASE_GIT_INSPECT_JOB_KIND]: inspectCodebaseGit,
  [CODEBASE_GIT_OPERATION_JOB_KIND]: operateCodebaseGit,
  [CODEBASE_BRANCHES_DELETE_JOB_KIND]: deleteLocalBranches,
  [WORKTREE_INSPECT_JOB_KIND]: inspectWorktree,
  [WORKTREE_AUTO_SYNC_JOB_KIND]: autoSyncWorktree,
  [WORKTREE_BRANCH_JOB_KIND]: branchWorktree,
  [WORKTREE_POST_MERGE_SWITCH_JOB_KIND]: postMergeSwitch,
  [WORKTREE_COMMIT_JOB_KIND]: commitWorktree,
  [WORKTREE_MOVE_PUSH_JOB_KIND]: pushMovedWorktree,
  [WORKTREE_MOVE_CHECKOUT_JOB_KIND]: checkoutMovedWorktree,
  [WORKTREE_DELETE_JOB_KIND]: deleteWorktree,
  [WORKTREE_OPERATION_JOB_KIND]: operateWorktree,
  [WORKTREE_PREPARATION_JOB_KIND]: prepareWorktree,
  [WORKTREE_GIT_INSPECT_JOB_KIND]: inspectWorktreeGit,
  [WORKTREE_GIT_OPERATION_JOB_KIND]: operateWorktreeGit,
  [WORKTREE_WATCH_JOB_KIND]: watchWorktree,
  [WORKTREE_DIFF_JOB_KIND]: inspectWorktreeDiff,
  [WORKTREE_DIFF_ASSET_JOB_KIND]: downloadWorktreeDiffAsset,
  [SKILL_SCAN_JOB_KIND]: scanSkills,
  [SKILL_READ_JOB_KIND]: readSkills,
  [SKILL_APPLY_JOB_KIND]: applySkills,
  [RUN_SESSION_READ_JOB_KIND]: readRunSession,
  [WORKFLOW_TERMINAL_JOB_KIND]: runWorkflowTerminal,
  [WORKFLOW_GIT_CHECKPOINT_JOB_KIND]: runWorkflowGitCheckpoint,
  [IOS_SOURCE_DISCOVER_JOB_KIND]: discoverBuildSources,
  [IOS_XCODES_INSPECT_JOB_KIND]: inspectInstalledXcodes,
  [IOS_SOURCE_PARSE_JOB_KIND]: parseBuildSourceMetadata,
  [IOS_DESTINATIONS_JOB_KIND]: inspectBuildDestinations,
  [IOS_RUN_DESTINATIONS_JOB_KIND]: inspectBuildRunDestinations,
  [IOS_AGENT_RUN_DESTINATIONS_JOB_KIND]: inspectAgentBuildRunDestinations,
  [IOS_BUILD_JOB_KIND]: runIosBuild,
  [ANDROID_BUILD_JOB_KIND]: runAndroidBuild,
  [ANDROID_SOURCE_DISCOVER_JOB_KIND]: discoverAndroidSources,
  [ANDROID_SOURCE_INSPECT_JOB_KIND]: inspectAndroidSource,
  [ANDROID_BUILD_DELETE_JOB_KIND]: deleteIosBuild,
  [ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND]: downloadIosBuildArtifact,
  [ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND]:
    uploadTransferredIosBuildArtifact,
  [ANDROID_RUN_DESTINATIONS_JOB_KIND]: inspectAndroidRunDestinations,
  [ANDROID_DEPLOY_JOB_KIND]: deployAndroidBuild,
  [ANDROID_REMOTE_DEPLOY_JOB_KIND]: deployTransferredAndroidBuild,
  [IOS_BUILD_DELETE_JOB_KIND]: deleteIosBuild,
  [IOS_ARTIFACT_DOWNLOAD_JOB_KIND]: downloadIosBuildArtifact,
  [IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND]: uploadTransferredIosBuildArtifact,
  [IOS_DEPLOY_JOB_KIND]: deployIosBuild,
  [IOS_REMOTE_DEPLOY_JOB_KIND]: deployTransferredIosBuild,
  [IOS_EXPORT_JOB_KIND]: exportIosArchive,
  [IOS_TEST_RESULTS_JOB_KIND]: generateIosBuildReport,
  [IOS_COVERAGE_REPORT_JOB_KIND]: generateIosBuildReport,
  [IOS_SIGNING_INSPECT_JOB_KIND]: inspectIosSigning,
  [COVERAGE_IMPORT_JOB_KIND]: importCoverageReport,
  [CRASH_SYMBOLICATE_JOB_KIND]: symbolicateCrash,
  [SIGNING_ASSETS_SCAN_JOB_KIND]: scanSigningAssets,
  [SIGNING_PROFILE_READ_JOB_KIND]: readSigningProfile,
  [SIGNING_PROFILE_INSTALL_JOB_KIND]: installSigningProfile,
  [SIGNING_PROFILE_DELETE_JOB_KIND]: deleteSigningProfile,
  [SIGNING_IDENTITY_IMPORT_JOB_KIND]: importSigningIdentity,
  [SIGNING_IDENTITY_DELETE_JOB_KIND]: deleteSigningIdentity,
  [TAILSCALE_SERVE_INSPECT_JOB_KIND]: inspectTailscaleServe,
  [TAILSCALE_SERVE_UPSERT_JOB_KIND]: upsertTailscaleServe,
  [TAILSCALE_SERVE_REMOVE_JOB_KIND]: removeTailscaleServe,
};

export { SIGNING_ASSET_JOB_KINDS };
