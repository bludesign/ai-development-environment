import {
  JIRA_BRANCH_GENERATE_JOB_KIND,
  jiraBranchGenerationPayload,
} from "@ai-development-environment/agent-contract/worktrees";
import {
  OPERATION_RESOURCES_CAPABILITY,
  parseOperationDescriptor,
} from "@ai-development-environment/agent-contract/operation-resources";
import {
  BuildCheckoutChangedError,
  jobOperationDescriptor,
} from "@/services/operation-locks/job-resources";
import {
  findPipelineRepairRoot,
  PIPELINE_REPAIR_DISPATCH_STATUSES,
} from "@/services/worktrees/pipeline-repair";
import {
  admitOperation,
  requestOperation,
  releaseOperation,
  ResourceBusyError,
  storedDescriptor,
} from "@/services/operation-locks/operation-locks.service";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";

import {
  CCUSAGE_REPORT_JOB_KIND,
  DEFAULT_AGENT_HEARTBEAT_INTERVAL_SECONDS,
  DEFAULT_AGENT_JOB_RECONCILIATION_INTERVAL_SECONDS,
  MAX_AGENT_HEARTBEAT_INTERVAL_SECONDS,
  MAX_AGENT_JOB_RECONCILIATION_INTERVAL_SECONDS,
  MIN_AGENT_HEARTBEAT_INTERVAL_SECONDS,
  MIN_AGENT_JOB_RECONCILIATION_INTERVAL_SECONDS,
} from "@ai-development-environment/agent-contract";
import {
  COMMAND_RUN_JOB_KIND,
  parseCommandRunPayload,
} from "@ai-development-environment/agent-contract/commands";
import {
  CLI_HEALTH_JOB_KIND,
  parseCliHealthJobPayload,
} from "@ai-development-environment/agent-contract/cli-health";
import {
  COVERAGE_IMPORT_JOB_KIND,
  COVERAGE_JOB_KINDS,
  parseCoverageImportPayload,
} from "@ai-development-environment/agent-contract/coverage";
import {
  CRASH_JOB_KINDS,
  CRASH_SYMBOLICATE_JOB_KIND,
  parseCrashSymbolicationPayload,
} from "@ai-development-environment/agent-contract/crashes";
import {
  IOS_BUILD_JOB_KIND,
  ANDROID_BUILD_JOB_KINDS,
  ANDROID_BUILD_JOB_KIND,
  ANDROID_SOURCE_DISCOVER_JOB_KIND,
  ANDROID_SOURCE_INSPECT_JOB_KIND,
  ANDROID_BUILD_DELETE_JOB_KIND,
  ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND,
  ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  ANDROID_DEPLOY_JOB_KIND,
  ANDROID_REMOTE_DEPLOY_JOB_KIND,
  ANDROID_RUN_DESTINATIONS_JOB_KIND,
  AUTO_BUILD_CHECKOUT_CHANGED,
  CLEAN_WORKTREE_BUILD_CAPABILITY,
  isBuildRunJob,
  type PendingBuildCleanupLog,
  parseAndroidBuildPayload,
  parseAndroidSourcePayload,
  parseAndroidDeployPayload,
  parseAndroidRemoteDeployPayload,
  IOS_BUILD_DELETE_JOB_KIND,
  IOS_BUILD_JOB_KINDS,
  IOS_ARTIFACT_DOWNLOAD_JOB_KIND,
  IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  IOS_AGENT_RUN_DESTINATIONS_JOB_KIND,
  IOS_DEPLOY_JOB_KIND,
  IOS_REMOTE_DEPLOY_JOB_KIND,
  IOS_DESTINATIONS_JOB_KIND,
  IOS_EXPORT_JOB_KIND,
  IOS_SIGNING_INSPECT_JOB_KIND,
  IOS_TEST_RESULTS_JOB_KIND,
  IOS_COVERAGE_REPORT_JOB_KIND,
  IOS_RUN_DESTINATIONS_JOB_KIND,
  IOS_SOURCE_DISCOVER_JOB_KIND,
  IOS_XCODES_INSPECT_JOB_KIND,
  IOS_SOURCE_PARSE_JOB_KIND,
  parseBuildDeploymentPayload,
  parseBuildDestinationsPayload,
  parseBuildArtifactDownloadPayload,
  parseBuildArtifactTransferUploadPayload,
  parseBuildAgentRunDestinationsPayload,
  parseBuildExportPayload,
  parseBuildSigningInspectPayload,
  parseBuildJobPayload,
  parseBuildReportPayload,
  parseBuildDeletePayload,
  parseBuildRunDestinationsPayload,
  parseBuildRemoteDeploymentPayload,
  parseBuildSourceDiscoverPayload,
  parseBuildSourceParsePayload,
  parseBuildXcodesPayload,
  type XcodeIdentity,
} from "@ai-development-environment/agent-contract/builds";
import {
  ANDROID_BUILD_DATA_CAPABILITY,
  ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY,
  BUILD_DATA_DELETE_JOB_KIND,
  BUILD_DATA_JOB_KINDS,
  BUILD_DATA_SCAN_JOB_KIND,
  BUILD_DATA_SIZE_JOB_KIND,
  GRADLE_CACHE_ONLY_CAPABILITY,
  GRADLE_WORKTREE_CLEANUP_CAPABILITY,
  MANAGED_GRADLE_CACHE_DIRECTORY,
  buildDataDeletePayload,
  buildDataScanPayload,
  buildDataTargetsPayload,
  isCacheOnlyGradleTarget,
  parseDerivedDataLocationMode,
  type DerivedDataLocationMode,
} from "@ai-development-environment/agent-contract/build-data";
import {
  SIMULATOR_ACTION_JOB_KIND,
  SIMULATOR_CREATE_JOB_KIND,
  SIMULATOR_INSPECT_JOB_KIND,
  SIMULATOR_INVENTORY_JOB_KIND,
  SIMULATOR_JOB_KINDS,
  SIMULATOR_RESET_JOB_KIND,
  simulatorActionPayload,
  simulatorCreatePayload,
  simulatorEmptyPayload,
  simulatorInspectPayload,
} from "@ai-development-environment/agent-contract/simulators";
import {
  DEFAULT_DISK_SPACE_PRESSURE_THRESHOLD_GIB,
  DISK_SPACE_STALE_AFTER_SECONDS,
  monitoredDiskSpaceVolumes,
  type AgentDiskSpaceVolumeReport,
} from "@ai-development-environment/agent-contract/disk-space";
import {
  CODEBASE_BROWSE_JOB_KIND,
  CODEBASE_BRANCHES_DELETE_JOB_KIND,
  CODEBASE_CLONE_JOB_KIND,
  CODEBASE_CLONE_INSPECT_JOB_KIND,
  CODEBASE_FETCH_JOB_KIND,
  CODEBASE_GIT_INSPECT_JOB_KIND,
  CODEBASE_GIT_OPERATION_JOB_KIND,
  CODEBASE_INSPECT_JOB_KIND,
  CODEBASE_JOB_KINDS,
  CODEBASE_RECONCILE_EVENT_CAPABILITY,
  CODEBASE_REFRESH_JOB_KIND,
  DEFAULT_CODEBASE_RECONCILE_INTERVAL_SECONDS,
  MAX_CODEBASE_RECONCILE_INTERVAL_SECONDS,
  MIN_CODEBASE_RECONCILE_INTERVAL_SECONDS,
  codebaseBrowsePayload,
  codebaseBranchesDeletePayload,
  parseBranchDeletionOutcomes,
  type CodebaseBranchDeletionOutcome,
  codebaseClonePayload,
  codebaseGitInspectPayload,
  codebaseGitOperationPayload,
  codebaseJobPayload,
} from "@ai-development-environment/agent-contract/codebases";
import {
  DEFAULT_WORKTREE_FETCH_INTERVAL_SECONDS,
  MAX_WORKTREE_FETCH_INTERVAL_SECONDS,
  MIN_WORKTREE_FETCH_INTERVAL_SECONDS,
  WORKTREE_INSPECT_JOB_KIND,
  WORKTREE_AUTO_SYNC_JOB_KIND,
  WORKTREE_BRANCH_JOB_KIND,
  WORKTREE_POST_MERGE_SWITCH_JOB_KIND,
  WORKTREE_DELETE_JOB_KIND,
  WORKTREE_DIFF_JOB_KIND,
  WORKTREE_DIFF_ASSET_JOB_KIND,
  WORKTREE_GIT_INSPECT_JOB_KIND,
  WORKTREE_GIT_OPERATION_JOB_KIND,
  WORKTREE_JOB_KINDS,
  WORKTREE_MOVE_CHECKOUT_JOB_KIND,
  WORKTREE_MOVE_PUSH_JOB_KIND,
  WORKTREE_OPERATION_JOB_KIND,
  WORKTREE_PREPARATION_JOB_KIND,
  WORKTREE_COMMIT_JOB_KIND,
  WORKTREE_WATCH_JOB_KIND,
  worktreeJobPayload,
  worktreeCommitJobPayload,
  worktreeAutoSyncJobPayload,
  worktreeBranchJobPayload,
  worktreePostMergeSwitchJobPayload,
  worktreeDeleteJobPayload,
  worktreeDiffPayload,
  worktreeGitInspectPayload,
  worktreeGitOperationPayload,
  worktreeMoveCheckoutJobPayload,
  worktreeMovePushJobPayload,
  worktreePreparationJobPayload,
  worktreeWatchJobPayload,
} from "@ai-development-environment/agent-contract/worktrees";
import {
  SKILL_APPLY_JOB_KIND,
  SKILL_JOB_KINDS,
  SKILL_READ_JOB_KIND,
  SKILL_SCAN_JOB_KIND,
  parseSkillApplyPayload,
  parseSkillReadPayload,
  parseSkillScanPayload,
} from "@ai-development-environment/agent-contract/skills";
import {
  RUN_SESSION_READ_JOB_KIND,
  parseRunSessionReadPayload,
} from "@ai-development-environment/agent-contract/runs";
import {
  SIGNING_ASSET_JOB_KINDS,
  SIGNING_ASSETS_SCAN_JOB_KIND,
  SIGNING_IDENTITY_DELETE_JOB_KIND,
  SIGNING_IDENTITY_IMPORT_JOB_KIND,
  SIGNING_PROFILE_DELETE_JOB_KIND,
  SIGNING_PROFILE_INSTALL_JOB_KIND,
  SIGNING_PROFILE_READ_JOB_KIND,
  signingIdentityDeletePayload,
  signingIdentityImportPayload,
  signingProfileInstallPayload,
  signingProfileKeyPayload,
  signingScanPayload,
} from "@ai-development-environment/agent-contract/signing-assets";
import {
  WORKFLOW_GIT_CHECKPOINT_JOB_KIND,
  WORKFLOW_JOB_KINDS,
  WORKFLOW_TERMINAL_JOB_KIND,
  parseWorkflowGitCheckpointPayload,
  parseWorkflowTerminalPayload,
} from "@ai-development-environment/agent-contract/workflows";
import {
  TAILSCALE_SERVE_INSPECT_JOB_KIND,
  TAILSCALE_SERVE_JOB_KINDS,
  TAILSCALE_SERVE_REMOVE_JOB_KIND,
  TAILSCALE_SERVE_UPSERT_JOB_KIND,
  tailscaleServeInspectPayload,
  tailscaleServeRemovePayload,
  tailscaleServeUpsertPayload,
} from "@ai-development-environment/agent-contract/tailscale";

import { getPrismaClient } from "@/data/prisma-client";
import type { Prisma } from "@/generated/prisma/client";
import type { AgentJob } from "@/generated/prisma/client";
import {
  CodebaseBusyError,
  isActiveCodebaseJobConflict,
} from "@/lib/codebase-busy";

import {
  AGENT_CHANGED_TOPIC,
  WORKTREE_CHANGED_TOPIC,
  agentEventBus,
  agentEventsTopic,
  agentJobChangedTopic,
  agentJobLogTopic,
  buildDataCollectionChangedTopic,
  ccusageCollectionChangedTopic,
} from "./event-bus";

const MAX_AGENT_NAME_LENGTH = 200;
const ACTIVE_JOB_STATUSES = ["QUEUED", "RUNNING", "CANCELLING"];
const FINAL_JOB_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
]);

export const AGENT_ONLINE_WINDOW_MS = 45_000;
export function agentOnlineWindowMs(agent: {
  heartbeatIntervalSeconds?: number | null;
}): number {
  return Math.max(
    AGENT_ONLINE_WINDOW_MS,
    (agent.heartbeatIntervalSeconds ??
      DEFAULT_AGENT_HEARTBEAT_INTERVAL_SECONDS) * 3_000,
  );
}
export const SUPPORTED_AGENT_JOBS = [
  CLI_HEALTH_JOB_KIND,
  COMMAND_RUN_JOB_KIND,
  CCUSAGE_REPORT_JOB_KIND,
  ...COVERAGE_JOB_KINDS,
  ...CRASH_JOB_KINDS,
  ...BUILD_DATA_JOB_KINDS,
  ...SIMULATOR_JOB_KINDS,
  ...CODEBASE_JOB_KINDS,
  ...WORKTREE_JOB_KINDS,
  ...SKILL_JOB_KINDS,
  ...IOS_BUILD_JOB_KINDS,
  ...ANDROID_BUILD_JOB_KINDS,
  ...SIGNING_ASSET_JOB_KINDS,
  ...WORKFLOW_JOB_KINDS,
  ...TAILSCALE_SERVE_JOB_KINDS,
] as const;

type CompletionHandler = (job: {
  id: string;
  agentId: string;
  codebaseId: string | null;
  worktreeId: string | null;
  ccusageCollectionId?: string | null;
  buildDataCollectionId: string | null;
  kind: string;
  payloadJson: string;
  operationResourcesJson?: string | null;
  status: string;
  resultJson: string | null;
  error: string | null;
  pendingCleanupLogs?: PendingBuildCleanupLog[];
}) => Promise<void>;
type CompletionObserver = (
  job: Parameters<CompletionHandler>[0] & {
    idempotencyKey: string;
    timeoutSeconds: number;
  },
) => Promise<void>;
type ConnectionHandler = (agentId: string) => Promise<void>;

export type RequestIdentity = {
  agentId: string | null;
  ipAddress: string | null;
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parsePayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Job payload must be an object");
  }
  return payload as Record<string, unknown>;
}

function agentCapabilities(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function cadence(
  value: number,
  label: string,
  min: number,
  max: number,
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `${label} must be an integer from ${min} to ${max} seconds`,
    );
  }
  return value;
}

export function validateJob(kind: string, payload: unknown): void {
  const value = parsePayload(payload);
  if (kind === CLI_HEALTH_JOB_KIND) {
    parseCliHealthJobPayload(value);
    return;
  }
  if (kind === COMMAND_RUN_JOB_KIND) {
    parseCommandRunPayload(value);
    return;
  }
  if (kind === COVERAGE_IMPORT_JOB_KIND) {
    parseCoverageImportPayload(value);
    return;
  }
  if (kind === CRASH_SYMBOLICATE_JOB_KIND) {
    parseCrashSymbolicationPayload(value);
    return;
  }
  if (kind === BUILD_DATA_SCAN_JOB_KIND) {
    buildDataScanPayload(value);
    return;
  }
  if (kind === BUILD_DATA_SIZE_JOB_KIND) {
    buildDataTargetsPayload(value);
    return;
  }
  if (kind === BUILD_DATA_DELETE_JOB_KIND) {
    buildDataDeletePayload(value);
    return;
  }
  if (
    kind === SIMULATOR_INVENTORY_JOB_KIND ||
    kind === SIMULATOR_RESET_JOB_KIND
  ) {
    simulatorEmptyPayload(value);
    return;
  }
  if (kind === SIMULATOR_INSPECT_JOB_KIND) {
    simulatorInspectPayload(value);
    return;
  }
  if (kind === SIMULATOR_CREATE_JOB_KIND) {
    simulatorCreatePayload(value);
    return;
  }
  if (kind === SIMULATOR_ACTION_JOB_KIND) {
    simulatorActionPayload(value);
    return;
  }
  if (kind === CODEBASE_BROWSE_JOB_KIND) {
    codebaseBrowsePayload(value);
    return;
  }
  if (
    kind === CODEBASE_CLONE_JOB_KIND ||
    kind === CODEBASE_CLONE_INSPECT_JOB_KIND
  ) {
    codebaseClonePayload(value);
    return;
  }
  if (
    kind === CODEBASE_INSPECT_JOB_KIND ||
    kind === CODEBASE_REFRESH_JOB_KIND ||
    kind === CODEBASE_FETCH_JOB_KIND
  ) {
    codebaseJobPayload(value);
    return;
  }
  if (kind === CODEBASE_GIT_INSPECT_JOB_KIND) {
    codebaseGitInspectPayload(value);
    return;
  }
  if (kind === CODEBASE_GIT_OPERATION_JOB_KIND) {
    codebaseGitOperationPayload(value);
    return;
  }
  if (kind === CODEBASE_BRANCHES_DELETE_JOB_KIND) {
    codebaseBranchesDeletePayload(value);
    return;
  }
  if (kind === JIRA_BRANCH_GENERATE_JOB_KIND) {
    jiraBranchGenerationPayload(value);
    return;
  }
  if (kind === WORKTREE_BRANCH_JOB_KIND) {
    worktreeBranchJobPayload(value);
    return;
  }
  if (kind === WORKTREE_POST_MERGE_SWITCH_JOB_KIND) {
    worktreePostMergeSwitchJobPayload(value);
    return;
  }
  if (kind === WORKTREE_COMMIT_JOB_KIND) {
    worktreeCommitJobPayload(value);
    return;
  }
  if (kind === WORKTREE_MOVE_PUSH_JOB_KIND) {
    worktreeMovePushJobPayload(value);
    return;
  }
  if (kind === WORKTREE_MOVE_CHECKOUT_JOB_KIND) {
    worktreeMoveCheckoutJobPayload(value);
    return;
  }
  if (kind === WORKTREE_DELETE_JOB_KIND) {
    worktreeDeleteJobPayload(value);
    return;
  }
  if (kind === WORKTREE_GIT_INSPECT_JOB_KIND) {
    worktreeGitInspectPayload(value);
    return;
  }
  if (kind === WORKTREE_GIT_OPERATION_JOB_KIND) {
    worktreeGitOperationPayload(value);
    return;
  }
  if (
    kind === WORKTREE_DIFF_JOB_KIND ||
    kind === WORKTREE_DIFF_ASSET_JOB_KIND
  ) {
    worktreeDiffPayload(value);
    return;
  }
  if (
    kind === WORKTREE_INSPECT_JOB_KIND ||
    kind === WORKTREE_OPERATION_JOB_KIND
  ) {
    worktreeJobPayload(value);
    return;
  }
  if (kind === WORKTREE_PREPARATION_JOB_KIND) {
    worktreePreparationJobPayload(value);
    return;
  }
  if (kind === WORKTREE_AUTO_SYNC_JOB_KIND) {
    worktreeAutoSyncJobPayload(value);
    return;
  }
  if (kind === WORKTREE_WATCH_JOB_KIND) {
    worktreeWatchJobPayload(value);
    return;
  }
  if (kind === SKILL_SCAN_JOB_KIND) {
    parseSkillScanPayload(payload);
    return;
  }
  if (kind === SKILL_READ_JOB_KIND) {
    parseSkillReadPayload(payload);
    return;
  }
  if (kind === RUN_SESSION_READ_JOB_KIND) {
    parseRunSessionReadPayload(payload);
    return;
  }
  if (kind === WORKFLOW_TERMINAL_JOB_KIND) {
    parseWorkflowTerminalPayload(payload);
    return;
  }
  if (kind === WORKFLOW_GIT_CHECKPOINT_JOB_KIND) {
    parseWorkflowGitCheckpointPayload(payload);
    return;
  }
  if (kind === SKILL_APPLY_JOB_KIND) {
    parseSkillApplyPayload(payload);
    return;
  }
  if (kind === SIGNING_ASSETS_SCAN_JOB_KIND) {
    signingScanPayload(payload);
    return;
  }
  if (
    kind === SIGNING_PROFILE_READ_JOB_KIND ||
    kind === SIGNING_PROFILE_DELETE_JOB_KIND
  ) {
    signingProfileKeyPayload(payload);
    return;
  }
  if (kind === SIGNING_PROFILE_INSTALL_JOB_KIND) {
    signingProfileInstallPayload(payload);
    return;
  }
  if (kind === SIGNING_IDENTITY_IMPORT_JOB_KIND) {
    signingIdentityImportPayload(payload);
    return;
  }
  if (kind === SIGNING_IDENTITY_DELETE_JOB_KIND) {
    signingIdentityDeletePayload(payload);
    return;
  }
  if (kind === IOS_XCODES_INSPECT_JOB_KIND) {
    parseBuildXcodesPayload(payload);
    return;
  }
  if (kind === IOS_SOURCE_DISCOVER_JOB_KIND) {
    parseBuildSourceDiscoverPayload(payload);
    return;
  }
  if (kind === IOS_SOURCE_PARSE_JOB_KIND) {
    parseBuildSourceParsePayload(payload);
    return;
  }
  if (kind === IOS_DESTINATIONS_JOB_KIND) {
    parseBuildDestinationsPayload(payload);
    return;
  }
  if (kind === IOS_RUN_DESTINATIONS_JOB_KIND) {
    parseBuildRunDestinationsPayload(payload);
    return;
  }
  if (kind === IOS_AGENT_RUN_DESTINATIONS_JOB_KIND) {
    parseBuildAgentRunDestinationsPayload(payload);
    return;
  }
  if (kind === IOS_BUILD_JOB_KIND) {
    parseBuildJobPayload(payload);
    return;
  }
  if (kind === ANDROID_BUILD_JOB_KIND) {
    parseAndroidBuildPayload(payload);
    return;
  }
  if (
    kind === ANDROID_SOURCE_DISCOVER_JOB_KIND ||
    kind === ANDROID_SOURCE_INSPECT_JOB_KIND
  ) {
    const source = parseAndroidSourcePayload(payload);
    if (kind === ANDROID_SOURCE_INSPECT_JOB_KIND && source.projectPath == null)
      throw new Error("Select a Gradle project directory");
    return;
  }
  if (kind === ANDROID_DEPLOY_JOB_KIND) {
    parseAndroidDeployPayload(payload);
    return;
  }
  if (kind === ANDROID_REMOTE_DEPLOY_JOB_KIND) {
    parseAndroidRemoteDeployPayload(payload);
    return;
  }
  if (kind === ANDROID_RUN_DESTINATIONS_JOB_KIND) return;
  if (
    kind === IOS_BUILD_DELETE_JOB_KIND ||
    kind === ANDROID_BUILD_DELETE_JOB_KIND
  ) {
    parseBuildDeletePayload(payload);
    return;
  }
  if (
    kind === IOS_ARTIFACT_DOWNLOAD_JOB_KIND ||
    kind === ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND
  ) {
    parseBuildArtifactDownloadPayload(payload);
    return;
  }
  if (
    kind === IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND ||
    kind === ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND
  ) {
    parseBuildArtifactTransferUploadPayload(payload);
    return;
  }
  if (kind === IOS_DEPLOY_JOB_KIND) {
    parseBuildDeploymentPayload(payload);
    return;
  }
  if (kind === IOS_REMOTE_DEPLOY_JOB_KIND) {
    parseBuildRemoteDeploymentPayload(payload);
    return;
  }
  if (kind === IOS_EXPORT_JOB_KIND) {
    parseBuildExportPayload(payload);
    return;
  }
  if (kind === IOS_SIGNING_INSPECT_JOB_KIND) {
    parseBuildSigningInspectPayload(payload);
    return;
  }
  if (
    kind === IOS_TEST_RESULTS_JOB_KIND ||
    kind === IOS_COVERAGE_REPORT_JOB_KIND
  ) {
    parseBuildReportPayload(payload);
    return;
  }
  if (kind === CCUSAGE_REPORT_JOB_KIND) {
    const unexpected = Object.keys(value);
    if (unexpected.length > 0) {
      throw new Error(
        `Unexpected ccusage.report payload field: ${unexpected[0]}`,
      );
    }
    return;
  }
  if (kind === TAILSCALE_SERVE_INSPECT_JOB_KIND) {
    tailscaleServeInspectPayload(value);
    return;
  }
  if (kind === TAILSCALE_SERVE_UPSERT_JOB_KIND) {
    tailscaleServeUpsertPayload(value);
    return;
  }
  if (kind === TAILSCALE_SERVE_REMOVE_JOB_KIND) {
    tailscaleServeRemovePayload(value);
    return;
  }
  throw new Error(`Unsupported agent job kind: ${kind}`);
}

function publishAgent(agent: unknown): void {
  agentEventBus.publish(AGENT_CHANGED_TOPIC, { agentChanged: agent });
}

function publishJob(job: {
  id: string;
  worktreeId?: string | null;
  codebaseId?: string | null;
  ccusageCollectionId?: string | null;
  buildDataCollectionId?: string | null;
}): void {
  agentEventBus.publish(agentJobChangedTopic(job.id), { agentJobChanged: job });
  if (job.worktreeId || job.codebaseId) {
    agentEventBus.publish(WORKTREE_CHANGED_TOPIC, {
      worktreeOverviewChanged: {
        worktreeId: job.worktreeId ?? null,
        codebaseId: job.codebaseId ?? null,
      },
    });
  }
  if (job.ccusageCollectionId) {
    agentEventBus.publish(
      ccusageCollectionChangedTopic(job.ccusageCollectionId),
      { ccusageCollectionChanged: { id: job.ccusageCollectionId } },
    );
  }
  if (job.buildDataCollectionId) {
    agentEventBus.publish(
      buildDataCollectionChangedTopic(job.buildDataCollectionId),
      { buildDataCollectionChanged: { id: job.buildDataCollectionId } },
    );
  }
}

// A later cleanup attempt can discover a different reason for deferral after the
// first terminal result was published. Only append warnings to that result.
async function mergeProtectedBuildWarnings(
  job: AgentJob,
  result: unknown,
  token?: string | null,
) {
  if (
    !isBuildRunJob(job.kind) ||
    !token ||
    !result ||
    typeof result !== "object" ||
    !("warnings" in result) ||
    !Array.isArray(result.warnings)
  )
    return job;
  const additions = result.warnings.filter(
    (warning): warning is string => typeof warning === "string",
  );
  while (job.executionToken === token && job.resultJson && additions.length) {
    const stored = JSON.parse(job.resultJson);
    if (!stored || typeof stored !== "object" || Array.isArray(stored))
      return job;
    const previous = Array.isArray(stored.warnings) ? stored.warnings : [];
    if (additions.every((warning) => previous.includes(warning))) return job;
    const resultJson = JSON.stringify({
      ...stored,
      warnings: [...new Set([...previous, ...additions])],
    });
    const prisma = await getPrismaClient();
    const update = await prisma.agentJob.updateMany({
      where: { id: job.id, executionToken: token, resultJson: job.resultJson },
      data: { resultJson },
    });
    if (update.count) return { ...job, resultJson };
    job = await prisma.agentJob.findUniqueOrThrow({ where: { id: job.id } });
  }
  return job;
}

function parsePendingCleanupLogs(value: unknown): PendingBuildCleanupLog[] {
  if (!Array.isArray(value))
    throw new Error("Pending cleanup logs must be an array");
  let previous: number | undefined;
  return value.map((entry: unknown) => {
    const { sequence, message, createdAt } = parsePayload(entry);
    if (
      typeof sequence !== "number" ||
      !Number.isInteger(sequence) ||
      sequence < 0 ||
      sequence > 2_147_483_647 ||
      (previous !== undefined && sequence !== previous + 1) ||
      typeof message !== "string" ||
      !message ||
      typeof createdAt !== "string" ||
      !Number.isFinite(Date.parse(createdAt))
    )
      throw new Error("Invalid pending cleanup log entry");
    previous = sequence;
    return { sequence, message, createdAt };
  });
}

export class AgentControlService {
  private readonly completionHandlers = new Map<string, CompletionHandler>();
  private readonly completionObservers = new Set<CompletionObserver>();
  private readonly connectionHandlers = new Set<ConnectionHandler>();
  private readonly buildAdmissionGuards = new Set<
    (worktreeId: string) => Promise<void>
  >();
  private readonly signingSecretTransfers = new Map<
    string,
    {
      agentId: string;
      p12Base64: string;
      passphrase: string;
      expiresAt: number;
    }
  >();

  createSigningSecretTransfer(
    agentId: string,
    secret: { p12Base64: string; passphrase: string },
    ttlMs = 5 * 60_000,
  ): string {
    if (!secret.p12Base64 || secret.p12Base64.length > 32 * 1024 * 1024) {
      throw new Error("Signing identity transfer is empty or too large");
    }
    const transferId = randomUUID();
    const expiresAt =
      Date.now() + Math.max(30_000, Math.min(ttlMs, 15 * 60_000));
    this.signingSecretTransfers.set(transferId, {
      agentId,
      ...secret,
      expiresAt,
    });
    const expiryTimer = setTimeout(() => {
      const current = this.signingSecretTransfers.get(transferId);
      if (current?.expiresAt === expiresAt) {
        this.signingSecretTransfers.delete(transferId);
      }
    }, expiresAt - Date.now());
    expiryTimer.unref();
    return transferId;
  }

  claimSigningSecretTransfer(agentId: string, transferId: string) {
    const transfer = this.signingSecretTransfers.get(transferId);
    this.signingSecretTransfers.delete(transferId);
    if (!transfer || transfer.expiresAt <= Date.now()) {
      throw new Error("Signing secret transfer is missing or expired");
    }
    if (transfer.agentId !== agentId) {
      throw new Error("Signing secret transfer belongs to another agent");
    }
    return {
      p12Base64: transfer.p12Base64,
      passphrase: transfer.passphrase,
    };
  }

  revokeSigningSecretTransfer(transferId: string): void {
    this.signingSecretTransfers.delete(transferId);
  }

  registerCompletionHandler(kind: string, handler: CompletionHandler): void {
    this.completionHandlers.set(kind, handler);
  }

  registerCompletionObserver(handler: CompletionObserver): void {
    this.completionObservers.add(handler);
  }

  registerConnectionHandler(handler: ConnectionHandler): void {
    this.connectionHandlers.add(handler);
  }

  registerBuildAdmissionGuard(
    guard: (worktreeId: string) => Promise<void>,
  ): void {
    this.buildAdmissionGuards.add(guard);
  }

  private async notifyConnected(agentId: string): Promise<void> {
    await Promise.allSettled(
      [...this.connectionHandlers].map((handler) => handler(agentId)),
    );
  }

  async requestCodebaseReconcile(agentIds: string[]): Promise<number> {
    const uniqueAgentIds = [...new Set(agentIds.filter(Boolean))];
    if (!uniqueAgentIds.length) return 0;
    const prisma = await getPrismaClient();
    const agents = await prisma.agent.findMany({
      where: { id: { in: uniqueAgentIds } },
      select: { id: true, capabilitiesJson: true },
    });
    const supportedAgents = agents.filter((agent) =>
      agentCapabilities(agent.capabilitiesJson).includes(
        CODEBASE_RECONCILE_EVENT_CAPABILITY,
      ),
    );
    for (const agent of supportedAgents) {
      agentEventBus.publish(agentEventsTopic(agent.id), {
        agentEvents: { type: "CODEBASE_RECONCILE_REQUESTED", job: null },
      });
    }
    return supportedAgents.length;
  }

  requestDiskSpacePoll(agentId: string): void {
    agentEventBus.publish(agentEventsTopic(agentId), {
      agentEvents: { type: "DISK_SPACE_POLL_REQUESTED", job: null },
    });
  }

  requestAgentConfigurationRefresh(agentId: string): void {
    agentEventBus.publish(agentEventsTopic(agentId), {
      agentEvents: { type: "AGENT_CONFIGURATION_CHANGED", job: null },
    });
  }

  private async projectCompletion(
    job: Parameters<CompletionObserver>[0],
    pendingCleanupLogs?: PendingBuildCleanupLog[],
  ) {
    const handler = this.completionHandlers.get(job.kind);
    if (pendingCleanupLogs?.length) {
      if (!handler) throw new Error("Build cleanup log handler is unavailable");
      await handler({ ...job, pendingCleanupLogs });
    } else {
      await handler?.(job);
    }
    await Promise.allSettled(
      [...this.completionObservers].map((observer) => observer(job)),
    );
  }

  async authenticate(credential: string | null): Promise<string | null> {
    if (!credential) return null;
    const prisma = await getPrismaClient();
    const agent = await prisma.agent.findUnique({
      where: { secretHash: digest(credential) },
      select: { id: true },
    });
    return agent?.id ?? null;
  }

  async createEnrollmentToken(expiresInMinutes = 15) {
    const minutes = Math.max(1, Math.min(expiresInMinutes, 24 * 60));
    const token = `enroll_${randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + minutes * 60_000);
    const prisma = await getPrismaClient();
    await prisma.agentEnrollmentToken.create({
      data: { id: randomUUID(), tokenHash: digest(token), expiresAt },
    });
    return { token, expiresAt };
  }

  async enroll(input: {
    enrollmentToken: string;
    name: string;
    hostname: string;
    version: string;
    osVersion: string;
    architecture: string;
    cpuModel?: string | null;
    memoryTotalBytes?: number | null;
    memoryFreeBytes?: number | null;
    diskTotalBytes?: number | null;
    diskFreeBytes?: number | null;
    capabilities: string[];
    defaultBuildsDirectory?: string | null;
    ipAddress: string | null;
  }) {
    const prisma = await getPrismaClient();
    const credential = `agent_${randomBytes(32).toString("base64url")}`;
    const now = new Date();
    const agent = await prisma.$transaction(async (transaction) => {
      const claimed = await transaction.agentEnrollmentToken.updateMany({
        where: {
          tokenHash: digest(input.enrollmentToken),
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) {
        throw new Error(
          "Enrollment token is invalid, expired, or already used",
        );
      }
      const created = await transaction.agent.create({
        data: {
          id: randomUUID(),
          name: input.name.trim() || input.hostname,
          hostname: input.hostname,
          version: input.version,
          osVersion: input.osVersion,
          architecture: input.architecture,
          cpuModel: input.cpuModel,
          memoryTotalBytes: input.memoryTotalBytes,
          memoryFreeBytes: input.memoryFreeBytes,
          diskTotalBytes: input.diskTotalBytes,
          diskFreeBytes: input.diskFreeBytes,
          capabilitiesJson: JSON.stringify(input.capabilities),
          defaultBuildsDirectory: input.defaultBuildsDirectory ?? null,
          secretHash: digest(credential),
          ipAddress: input.ipAddress,
          lastSeenAt: now,
        },
      });
      await transaction.agentAuditEvent.create({
        data: {
          id: randomUUID(),
          agentId: created.id,
          action: "agent.enrolled",
          ipAddress: input.ipAddress,
        },
      });
      return created;
    });
    publishAgent(agent);
    await this.notifyConnected(agent.id);
    return { agent, credential };
  }

  async heartbeat(
    agentId: string,
    input: {
      version: string;
      osVersion: string;
      architecture: string;
      cpuModel?: string | null;
      memoryTotalBytes?: number | null;
      memoryFreeBytes?: number | null;
      diskTotalBytes?: number | null;
      diskFreeBytes?: number | null;
      capabilities: string[];
      defaultBuildsDirectory?: string | null;
      ipAddress: string | null;
    },
  ) {
    const prisma = await getPrismaClient();
    const previous = await prisma.agent.findUnique({
      where: { id: agentId },
      select: {
        lastSeenAt: true,
        disconnectedAt: true,
        heartbeatIntervalSeconds: true,
      },
    });
    const now = new Date();
    const reconnected =
      !previous?.lastSeenAt ||
      previous.disconnectedAt !== null ||
      now.getTime() - previous.lastSeenAt.getTime() >
        agentOnlineWindowMs(previous);
    const agent = await prisma.agent.update({
      where: { id: agentId },
      data: {
        version: input.version,
        osVersion: input.osVersion,
        architecture: input.architecture,
        cpuModel: input.cpuModel ?? undefined,
        memoryTotalBytes: input.memoryTotalBytes ?? undefined,
        memoryFreeBytes: input.memoryFreeBytes ?? undefined,
        diskTotalBytes: input.diskTotalBytes ?? undefined,
        diskFreeBytes: input.diskFreeBytes ?? undefined,
        capabilitiesJson: JSON.stringify(input.capabilities),
        defaultBuildsDirectory: input.defaultBuildsDirectory ?? undefined,
        ipAddress: input.ipAddress ?? undefined,
        lastSeenAt: now,
        disconnectedAt: null,
      },
    });
    publishAgent(agent);
    if (reconnected) await this.notifyConnected(agent.id);
    return agent;
  }

  async listAgents() {
    const prisma = await getPrismaClient();
    return prisma.agent.findMany({ orderBy: { createdAt: "desc" } });
  }

  async getAgent(id: string) {
    const prisma = await getPrismaClient();
    return prisma.agent.findUnique({ where: { id } });
  }

  async cadenceSettings(agentId: string) {
    const prisma = await getPrismaClient();
    const [agent, defaults] = await Promise.all([
      prisma.agent.findUnique({
        where: { id: agentId },
        select: {
          id: true,
          codebaseScanIntervalSeconds: true,
          jobReconciliationIntervalSeconds: true,
          gitFetchIntervalSeconds: true,
          heartbeatIntervalSeconds: true,
        },
      }),
      prisma.codebaseSettings.findUnique({ where: { id: "default" } }),
    ]);
    if (!agent) throw new Error("Agent not found");
    return {
      agentId: agent.id,
      codebaseScanIntervalSeconds:
        agent.codebaseScanIntervalSeconds ??
        defaults?.refreshIntervalSeconds ??
        DEFAULT_CODEBASE_RECONCILE_INTERVAL_SECONDS,
      jobReconciliationIntervalSeconds:
        agent.jobReconciliationIntervalSeconds ??
        DEFAULT_AGENT_JOB_RECONCILIATION_INTERVAL_SECONDS,
      gitFetchIntervalSeconds:
        agent.gitFetchIntervalSeconds ??
        defaults?.fetchIntervalSeconds ??
        DEFAULT_WORKTREE_FETCH_INTERVAL_SECONDS,
      heartbeatIntervalSeconds:
        agent.heartbeatIntervalSeconds ??
        DEFAULT_AGENT_HEARTBEAT_INTERVAL_SECONDS,
    };
  }

  async updateCadenceSettings(
    agentId: string,
    input: {
      codebaseScanIntervalSeconds: number;
      jobReconciliationIntervalSeconds: number;
      gitFetchIntervalSeconds: number;
      heartbeatIntervalSeconds: number;
    },
  ) {
    const data = {
      codebaseScanIntervalSeconds: cadence(
        input.codebaseScanIntervalSeconds,
        "Codebase scan interval",
        MIN_CODEBASE_RECONCILE_INTERVAL_SECONDS,
        MAX_CODEBASE_RECONCILE_INTERVAL_SECONDS,
      ),
      jobReconciliationIntervalSeconds: cadence(
        input.jobReconciliationIntervalSeconds,
        "Durable job reconciliation interval",
        MIN_AGENT_JOB_RECONCILIATION_INTERVAL_SECONDS,
        MAX_AGENT_JOB_RECONCILIATION_INTERVAL_SECONDS,
      ),
      gitFetchIntervalSeconds: cadence(
        input.gitFetchIntervalSeconds,
        "Git fetch interval",
        MIN_WORKTREE_FETCH_INTERVAL_SECONDS,
        MAX_WORKTREE_FETCH_INTERVAL_SECONDS,
      ),
      heartbeatIntervalSeconds: cadence(
        input.heartbeatIntervalSeconds,
        "Agent heartbeat interval",
        MIN_AGENT_HEARTBEAT_INTERVAL_SECONDS,
        MAX_AGENT_HEARTBEAT_INTERVAL_SECONDS,
      ),
    };
    const prisma = await getPrismaClient();
    const agent = await prisma.agent.update({
      where: { id: agentId },
      data,
    });
    publishAgent(agent);
    agentEventBus.publish(agentEventsTopic(agentId), {
      agentEvents: { type: "AGENT_CONFIGURATION_CHANGED", job: null },
    });
    return this.cadenceSettings(agentId);
  }

  async deleteAgent(id: string) {
    const prisma = await getPrismaClient();
    return prisma.$transaction(async (transaction) => {
      const agent = await transaction.agent.findUnique({ where: { id } });
      if (!agent) return false;
      const execution = await transaction.operationHolder.findFirst({
        where: {
          state: { in: ["HELD", "RELEASING"] },
          resources: { some: { agentId: id } },
        },
      });
      if (execution)
        throw new ResourceBusyError(
          "Wait for this agent's active executions to finish cleanup before deleting it",
          execution.id,
        );
      // Queued work cannot execute after its agent is removed. Retire its
      // reservations atomically with the cascading deletion of the jobs.
      await transaction.operationHolder.updateMany({
        where: { state: "REQUESTED", resources: { some: { agentId: id } } },
        data: { state: "RELEASED" },
      });
      await transaction.agent.delete({ where: { id } });
      return true;
    });
  }

  async renameAgent(agentId: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > MAX_AGENT_NAME_LENGTH) {
      throw new Error(
        `Agent name must be between 1 and ${MAX_AGENT_NAME_LENGTH} characters`,
      );
    }
    const prisma = await getPrismaClient();
    // Checked first so a stale identifier reports itself instead of surfacing
    // a raw Prisma "record not found" through the API.
    const existing = await prisma.agent.findUnique({ where: { id: agentId } });
    if (!existing) throw new Error("Agent not found");
    const agent = await prisma.agent.update({
      where: { id: agentId },
      data: { name: trimmed },
    });
    publishAgent(agent);
    return agent;
  }

  async updateBaseRepoDirectory(
    agentId: string,
    baseRepoDirectory: string | null,
  ) {
    if (
      baseRepoDirectory !== null &&
      (!baseRepoDirectory ||
        baseRepoDirectory.length > 4_096 ||
        baseRepoDirectory.includes("\0") ||
        (!posix.isAbsolute(baseRepoDirectory) &&
          !win32.isAbsolute(baseRepoDirectory)))
    ) {
      throw new Error("Base repository directory must be an absolute path");
    }
    const prisma = await getPrismaClient();
    const agent = await prisma.agent.update({
      where: { id: agentId },
      data: { baseRepoDirectory },
    });
    publishAgent(agent);
    this.requestAgentConfigurationRefresh(agentId);
    return agent;
  }

  async updateBuildsDirectory(agentId: string, buildsDirectory: string | null) {
    if (
      buildsDirectory !== null &&
      (!buildsDirectory ||
        buildsDirectory.length > 4_096 ||
        buildsDirectory.includes("\0") ||
        (!posix.isAbsolute(buildsDirectory) &&
          !win32.isAbsolute(buildsDirectory)))
    ) {
      throw new Error("Builds directory must be an absolute path");
    }
    const prisma = await getPrismaClient();
    const agent = await prisma.agent.update({
      where: { id: agentId },
      data: { buildsDirectory },
    });
    publishAgent(agent);
    this.requestAgentConfigurationRefresh(agentId);
    return agent;
  }

  async updateDerivedDataSettings(
    agentId: string,
    modeValue: string,
    pathValue: string | null,
  ) {
    const mode = parseDerivedDataLocationMode(modeValue);
    const path = pathValue?.trim() || null;
    if (path?.includes("\0") || (path?.length ?? 0) > 4_096) {
      throw new Error("Derived Data path is invalid");
    }
    if (mode === "DEFAULT" && path !== null) {
      throw new Error("Default Derived Data mode does not accept a path");
    }
    if (
      mode === "ABSOLUTE" &&
      (!path || (!posix.isAbsolute(path) && !win32.isAbsolute(path)))
    ) {
      throw new Error("Custom Derived Data directory must be an absolute path");
    }
    if (mode === "RELATIVE") {
      const normalized = path?.replaceAll("\\", "/") ?? "";
      if (
        !normalized ||
        posix.isAbsolute(normalized) ||
        win32.isAbsolute(normalized) ||
        normalized === "." ||
        normalized
          .split("/")
          .some((part) => !part || part === "." || part === "..")
      ) {
        throw new Error(
          "Relative Derived Data path must stay within each worktree",
        );
      }
    }
    const prisma = await getPrismaClient();
    const agent = await prisma.agent.update({
      where: { id: agentId },
      data: {
        derivedDataLocationMode: mode satisfies DerivedDataLocationMode,
        derivedDataPath: path,
      },
    });
    publishAgent(agent);
    this.requestAgentConfigurationRefresh(agentId);
    return agent;
  }

  async listJobs(agentId: string, limit = 50, includeSystem = false) {
    const prisma = await getPrismaClient();
    if (includeSystem) {
      const [active, cancellations] = await Promise.all([
        prisma.agentJob.findMany({
          where: {
            agentId,
            OR: [
              { status: { in: ACTIVE_JOB_STATUSES } },
              { executionToken: { not: null } },
            ],
          },
          orderBy: { createdAt: "asc" },
        }),
        prisma.agentJob.findMany({
          where: { agentId, status: "CANCELLED" },
          orderBy: { updatedAt: "desc" },
          take: 200,
        }),
      ]);
      return [
        ...new Map(
          [...active, ...cancellations].map((job) => [job.id, job]),
        ).values(),
      ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    }
    return prisma.agentJob.findMany({
      where: { agentId, visibility: "USER" },
      orderBy: { createdAt: "desc" },
      take: Math.max(1, Math.min(limit, 200)),
    });
  }

  async getJobs(ids: string[]) {
    const unique = [...new Set(ids)];
    if (unique.length > 200)
      throw new Error("At most 200 jobs may be requested at once");
    if (!unique.length) return [];
    const prisma = await getPrismaClient();
    return prisma.agentJob.findMany({ where: { id: { in: unique } } });
  }

  async getJob(id: string) {
    const prisma = await getPrismaClient();
    return prisma.agentJob.findUnique({ where: { id } });
  }

  async getJobByIdempotencyKey(agentId: string, idempotencyKey: string) {
    const prisma = await getPrismaClient();
    return prisma.agentJob.findUnique({
      where: { agentId_idempotencyKey: { agentId, idempotencyKey } },
    });
  }

  async getJobCommandName(job: {
    id: string;
    kind: string;
  }): Promise<string | null> {
    if (job.kind !== COMMAND_RUN_JOB_KIND) return null;
    const prisma = await getPrismaClient();
    const attempt = await prisma.commandRunAttempt.findUnique({
      where: { agentJobId: job.id },
      select: { run: { select: { snapshotName: true } } },
    });
    return attempt?.run.snapshotName ?? null;
  }

  async createJob(
    input: {
      agentId: string;
      kind: string;
      payload: unknown;
      idempotencyKey: string;
      timeoutSeconds?: number | null;
      ccusageCollectionId?: string | null;
      buildDataCollectionId?: string | null;
      codebaseId?: string | null;
      worktreeId?: string | null;
      visibility?: "USER" | "SYSTEM";
      blocksGitOperations?: boolean;
      pipelineRepairAttemptId?: string;
    },
    onStored?: (transaction: Prisma.TransactionClient) => Promise<void>,
  ) {
    validateJob(input.kind, input.payload);
    if (!input.idempotencyKey.trim())
      throw new Error("idempotencyKey is required");
    const timeoutSeconds =
      input.kind === COMMAND_RUN_JOB_KIND
        ? 0
        : Math.max(10, Math.min(input.timeoutSeconds ?? 86_400, 7 * 86_400));
    const prisma = await getPrismaClient();
    if (input.kind === CODEBASE_BRANCHES_DELETE_JOB_KIND) {
      const payload = codebaseBranchesDeletePayload(input.payload);
      if (input.codebaseId !== payload.codebaseId)
        throw new Error("Local branch cleanup must use deleteCodebaseBranches");
      const codebase = await prisma.codebase.findUnique({
        where: { id: payload.codebaseId },
        include: { repository: true },
      });
      if (!codebase || codebase.agentId !== input.agentId)
        throw new Error("Codebase not found for this agent");
      if (
        payload.folder !== codebase.folder ||
        payload.expectedOrigin !== codebase.repository.canonicalOrigin ||
        payload.defaultBranch !== codebase.defaultBranch
      )
        throw new Error(
          "Cleanup target no longer matches the registered codebase; refresh before retrying",
        );
    }
    const existing = await prisma.agentJob.findUnique({
      where: {
        agentId_idempotencyKey: {
          agentId: input.agentId,
          idempotencyKey: input.idempotencyKey,
        },
      },
    });
    if (existing) {
      if (onStored) await prisma.$transaction(onStored);
      if (
        input.ccusageCollectionId &&
        existing.ccusageCollectionId !== input.ccusageCollectionId
      ) {
        const attached = await prisma.agentJob.update({
          where: { id: existing.id },
          data: { ccusageCollectionId: input.ccusageCollectionId },
        });
        publishJob(attached);
        return attached;
      }
      return existing;
    }
    let job;
    const agent = await prisma.agent.findUnique({
      where: { id: input.agentId },
      select: { capabilitiesJson: true },
    });
    const capable = agentCapabilities(agent?.capabilitiesJson ?? "[]").includes(
      OPERATION_RESOURCES_CAPABILITY,
    );
    const descriptor = await jobOperationDescriptor(input, capable);
    try {
      job = await prisma.$transaction(async (transaction) => {
        // Recovery can retire an interrupted automatic submission while this
        // caller is preparing its resources. Commit the job only while pending.
        if (isBuildRunJob(input.kind)) {
          const build = input.payload as {
            buildId: string;
            requireCleanWorktree?: boolean;
          };
          if (build.requireCleanWorktree) {
            await transaction.build.findFirstOrThrow({
              where: {
                id: build.buildId,
                agentId: input.agentId,
                worktreeId: input.worktreeId,
                status: "QUEUED",
                jobId: null,
                queuePayloadJson: { not: null },
              },
              select: { id: true },
            });
          }
        }
        const repairAttempt = input.pipelineRepairAttemptId
          ? await transaction.workflowStepAttempt.findFirst({
              where: {
                id: input.pipelineRepairAttemptId,
                status: "RUNNING",
                supersededAt: null,
                run: { status: { in: PIPELINE_REPAIR_DISPATCH_STATUSES } },
              },
              select: {
                id: true,
                runId: true,
                run: {
                  select: {
                    id: true,
                    idempotencyKey: true,
                    parentRunId: true,
                    status: true,
                  },
                },
              },
            })
          : null;
        if (input.pipelineRepairAttemptId && !repairAttempt) {
          throw new Error("The pipeline repair attempt is no longer active");
        }
        if (repairAttempt) {
          const root = await findPipelineRepairRoot(
            transaction,
            repairAttempt.run,
          );
          if (
            !root ||
            !PIPELINE_REPAIR_DISPATCH_STATUSES.includes(root.status)
          ) {
            throw new Error("The parent pipeline repair is no longer active");
          }
        }
        const created = await transaction.agentJob.create({
          data: {
            id: randomUUID(),
            agentId: input.agentId,
            kind: input.kind,
            payloadJson: JSON.stringify(input.payload),
            status: "QUEUED",
            idempotencyKey: input.idempotencyKey,
            timeoutSeconds,
            ccusageCollectionId: input.ccusageCollectionId ?? null,
            buildDataCollectionId: input.buildDataCollectionId ?? null,
            codebaseId: input.codebaseId ?? null,
            worktreeId: input.worktreeId ?? null,
            visibility: input.visibility ?? "USER",
            blocksGitOperations: input.blocksGitOperations ?? false,
            operationResourcesJson: capable ? JSON.stringify(descriptor) : null,
          },
        });
        // Store ownership as part of dispatch so cancellation can find this job
        // even if the workflow has not yet parked its wait.
        if (repairAttempt) {
          await transaction.workflowRunResourceLink.create({
            data: {
              id: randomUUID(),
              runId: repairAttempt.runId,
              attemptId: repairAttempt.id,
              kind: "AGENT_JOB",
              resourceId: created.id,
              label: "Agent job",
              url: `/dashboard/jobs/${created.id}`,
            },
          });
        }
        await requestOperation(
          transaction,
          "AGENT_JOB",
          created.id,
          descriptor,
        );
        await onStored?.(transaction);
        return created;
      });
    } catch (error) {
      const concurrent = await prisma.agentJob.findUnique({
        where: {
          agentId_idempotencyKey: {
            agentId: input.agentId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (!concurrent) {
        // The create can also trip `AgentJob_codebaseId_active_key`, the partial
        // unique index that keeps one non-iOS job active per codebase. That is a
        // busy codebase rather than an idempotency race, and callers such as the
        // workflow runtime hold the work and retry on CodebaseBusyError.
        if (isActiveCodebaseJobConflict(error)) throw new CodebaseBusyError();
        throw error;
      }
      if (onStored) await prisma.$transaction(onStored);
      if (
        input.ccusageCollectionId &&
        concurrent.ccusageCollectionId !== input.ccusageCollectionId
      ) {
        return prisma.agentJob.update({
          where: { id: concurrent.id },
          data: { ccusageCollectionId: input.ccusageCollectionId },
        });
      }
      return concurrent;
    }
    await prisma.agentAuditEvent.create({
      data: {
        id: randomUUID(),
        agentId: input.agentId,
        action: "job.created",
        details: JSON.stringify({ jobId: job.id, kind: job.kind }),
      },
    });
    publishJob(job);
    agentEventBus.publish(agentEventsTopic(input.agentId), {
      agentEvents: { type: "JOB_AVAILABLE", job },
    });
    return job;
  }

  // Return a permanent rejection to settle the queued job in the claim
  // transaction. Throw for guards that leave the job available for a retry.
  private async checkClaimPrerequisites(
    prisma: Prisma.TransactionClient,
    queued: AgentJob,
    executionToken?: string | null,
  ): Promise<string | null> {
    const { agentId } = queued;
    // An older agent may reconnect after a job was queued. It would silently
    // ignore the pin and run the job with the Mac's default Xcode.
    if (
      queued.status === "QUEUED" &&
      (queued.kind === IOS_BUILD_JOB_KIND ||
        queued.kind === IOS_SOURCE_PARSE_JOB_KIND ||
        queued.kind === IOS_DESTINATIONS_JOB_KIND ||
        queued.kind === IOS_EXPORT_JOB_KIND ||
        queued.kind === IOS_TEST_RESULTS_JOB_KIND ||
        queued.kind === IOS_COVERAGE_REPORT_JOB_KIND)
    ) {
      const payload = JSON.parse(queued.payloadJson) as {
        xcodeDeveloperDir?: string | null;
        priorXcode?: XcodeIdentity;
        advancedSettings?: { xcodeDeveloperDir?: string | null };
      };
      if (
        payload.xcodeDeveloperDir ||
        payload.advancedSettings?.xcodeDeveloperDir ||
        (queued.kind === IOS_BUILD_JOB_KIND && payload.priorXcode)
      ) {
        const agent = await prisma.agent.findUnique({
          where: { id: agentId },
          select: { capabilitiesJson: true },
        });
        if (
          !agentCapabilities(agent?.capabilitiesJson ?? "[]").includes(
            IOS_XCODES_INSPECT_JOB_KIND,
          )
        )
          return "Update the build agent to use a selected Xcode installation";
      }
    }
    if (queued.operationResourcesJson && !executionToken)
      throw new Error(
        "This job requires a resource-aware agent execution token; update the agent before claiming it",
      );
    if (
      queued.status === "QUEUED" &&
      (queued.kind === BUILD_DATA_SCAN_JOB_KIND ||
        queued.kind === BUILD_DATA_SIZE_JOB_KIND ||
        queued.kind === BUILD_DATA_DELETE_JOB_KIND)
    ) {
      const payload: unknown = JSON.parse(queued.payloadJson);
      const scan =
        queued.kind === BUILD_DATA_SCAN_JOB_KIND
          ? buildDataScanPayload(payload)
          : null;
      const targets = scan
        ? []
        : (queued.kind === BUILD_DATA_DELETE_JOB_KIND
            ? buildDataDeletePayload(payload)
            : buildDataTargetsPayload(payload)
          ).targets;
      const androidDirectories =
        scan?.androidCheckouts !== undefined ||
        targets.some(
          ({ androidDirectoryKind }) => androidDirectoryKind !== undefined,
        );
      const androidModulePaths = scan?.androidCheckouts?.some(
        ({ modulePaths }) => modulePaths !== undefined,
      );
      const cacheOnly = targets.some(isCacheOnlyGradleTarget);
      const linkedGradle = targets.some(
        (target) =>
          target.androidDirectoryKind === undefined &&
          !isCacheOnlyGradleTarget(target) &&
          (target.gitDirectory !== undefined ||
            ("kind" in target && target.kind === "GRADLE_PROJECT") ||
            posix.basename(posix.dirname(target.rootPath)) ===
              MANAGED_GRADLE_CACHE_DIRECTORY),
      );
      if (androidDirectories || cacheOnly || linkedGradle) {
        const agent = await prisma.agent.findUnique({
          where: { id: agentId },
          select: { capabilitiesJson: true },
        });
        const capabilities = agentCapabilities(agent?.capabilitiesJson ?? "[]");
        if (
          androidDirectories &&
          !capabilities.includes(ANDROID_BUILD_DATA_CAPABILITY)
        )
          throw new Error("Update the agent to manage Android directories");
        if (
          androidModulePaths &&
          !capabilities.includes(ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY)
        )
          throw new Error("Update the agent to scan registered Gradle modules");
        if (cacheOnly && !capabilities.includes(GRADLE_CACHE_ONLY_CAPABILITY))
          throw new Error(
            "Update the agent to size or delete unlinked Gradle caches",
          );
        if (
          linkedGradle &&
          !capabilities.includes(GRADLE_WORKTREE_CLEANUP_CAPABILITY)
        )
          throw new Error(
            "Update the agent to size or delete linked Gradle build data",
          );
      }
    }
    if (
      queued.status === "QUEUED" &&
      isBuildRunJob(queued.kind) &&
      queued.worktreeId
    ) {
      const buildPayload = JSON.parse(queued.payloadJson) as {
        requireCleanWorktree?: boolean;
      };
      if (buildPayload.requireCleanWorktree) {
        const agent = await prisma.agent.findUnique({
          where: { id: agentId },
          select: { capabilitiesJson: true },
        });
        if (
          !agentCapabilities(agent?.capabilitiesJson ?? "[]").includes(
            CLEAN_WORKTREE_BUILD_CAPABILITY,
          )
        )
          throw new Error("Update the build agent to run automatic builds");
      }
      for (const guard of this.buildAdmissionGuards) {
        try {
          await guard(queued.worktreeId);
        } catch (error) {
          throw new ResourceBusyError(
            `Waiting for Auto Merge safety check: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (queued.status === "QUEUED" && queued.worktreeId) {
      const lease = await prisma.derivedDataCleanupLease.findUnique({
        where: { worktreeId: queued.worktreeId },
      });
      if (lease) {
        throw new Error(
          "Build Data cleanup is in progress for this worktree; try again shortly",
        );
      }
    }
    if (queued.status === "QUEUED" && isBuildRunJob(queued.kind)) {
      const [diskState, diskSettings] = await Promise.all([
        prisma.agentDiskSpaceState.findUnique({ where: { agentId } }),
        prisma.diskSpaceSettings.findUnique({ where: { id: "default" } }),
      ]);
      if (
        diskState?.enabled &&
        diskState.lastReportedAt &&
        !diskState.lastError &&
        Date.now() - diskState.lastReportedAt.getTime() <=
          DISK_SPACE_STALE_AFTER_SECONDS * 1_000
      ) {
        let volumes: AgentDiskSpaceVolumeReport[] = [];
        try {
          const parsed: unknown = JSON.parse(diskState.volumesJson);
          if (Array.isArray(parsed)) {
            volumes = monitoredDiskSpaceVolumes(
              parsed as AgentDiskSpaceVolumeReport[],
            );
          }
        } catch {
          // Malformed telemetry fails open like unavailable telemetry.
        }
        const thresholdGiB =
          diskSettings?.pressureThresholdGiB ??
          DEFAULT_DISK_SPACE_PRESSURE_THRESHOLD_GIB;
        if (
          volumes.some((volume) => volume.freeBytes <= thresholdGiB * 1024 ** 3)
        ) {
          throw new Error(
            `New builds are paused because this agent has ${thresholdGiB} GiB or less free disk space`,
          );
        }
      }
    }
    return null;
  }

  async claimJob(
    agentId: string,
    jobId: string,
    executionToken?: string | null,
  ) {
    const prisma = await getPrismaClient();
    await prisma.derivedDataCleanupLease.deleteMany({
      where: { jobId: null, expiresAt: { lte: new Date() } },
    });
    const queued = await prisma.agentJob.findUnique({
      where: { id: jobId },
    });
    if (!queued || queued.agentId !== agentId) {
      throw new Error("Job not found for this agent");
    }
    const rejection = await this.checkClaimPrerequisites(
      prisma,
      queued,
      executionToken,
    );
    const token = executionToken ?? queued.executionToken ?? `legacy:${jobId}`;
    const targetError = await prisma.$transaction(async (transaction) => {
      const fresh = await transaction.agentJob.findUnique({
        where: { id: jobId },
      });
      if (
        !fresh ||
        fresh.agentId !== agentId ||
        !["QUEUED", "RUNNING"].includes(fresh.status) ||
        (rejection && fresh.status !== "QUEUED")
      )
        throw new Error(`Job cannot be claimed from status ${fresh?.status}`);
      const rejectClaim = async (reason: string, skipped = false) => {
        await transaction.agentJob.update({
          where: { id: jobId, status: "QUEUED" },
          data: {
            status: skipped ? "CANCELLED" : "FAILED",
            ...(skipped && {
              resultJson: JSON.stringify({
                errorCode: AUTO_BUILD_CHECKOUT_CHANGED,
                error: reason,
              }),
            }),
            error: reason,
            finishedAt: new Date(),
          },
        });
        await releaseOperation("AGENT_JOB", jobId, undefined, transaction);
        return reason;
      };
      if (rejection) return rejectClaim(rejection);
      const stored = await transaction.operationHolder.findUnique({
        where: {
          ownerKind_ownerId: { ownerKind: "AGENT_JOB", ownerId: jobId },
        },
        include: { resources: true },
      });
      const descriptor = stored
        ? storedDescriptor(stored.resources)
        : fresh.operationResourcesJson
          ? parseOperationDescriptor(JSON.parse(fresh.operationResourcesJson))
          : await jobOperationDescriptor(
              { ...fresh, payload: JSON.parse(fresh.payloadJson) },
              false,
            );
      const payload = JSON.parse(fresh.payloadJson) as {
        moveId?: string;
        requireCleanWorktree?: boolean;
      };
      let parentId: string | undefined;
      if (fresh.status === "QUEUED" && fresh.operationResourcesJson) {
        try {
          const current = await jobOperationDescriptor(
            {
              ...fresh,
              payload,
              blocksGitOperations: fresh.blocksGitOperations,
            },
            true,
            transaction,
          );
          const identity = (value: typeof current) =>
            JSON.stringify(
              value.resources
                .map((resource) => [
                  resource.kind,
                  resource.key,
                  resource.mode,
                  resource.agentId ?? null,
                  resource.codebaseId ?? null,
                  resource.path ?? null,
                ])
                .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
            );
          if (identity(current) !== identity(descriptor)) {
            const message =
              "Job worktree identity or branch changed while queued; submit it again";
            if (isBuildRunJob(fresh.kind) && payload.requireCleanWorktree)
              throw new BuildCheckoutChangedError(message);
            throw new Error(message);
          }
          if (payload.moveId) {
            const move = await transaction.worktreeMove.findUnique({
              where: { id: payload.moveId },
            });
            if (
              !move ||
              ![
                "PUSHING",
                "CHECKING_OUT",
                "AWAITING_STASH",
                "CLEANING_UP",
              ].includes(move.status)
            )
              throw new Error("The worktree move is no longer active");
            const source =
              fresh.codebaseId === move.sourceCodebaseId &&
              fresh.worktreeId === move.sourceWorktreeId;
            const target =
              fresh.codebaseId === move.targetCodebaseId &&
              fresh.worktreeId === move.targetWorktreeId;
            const stage =
              (fresh.kind === WORKTREE_MOVE_PUSH_JOB_KIND &&
                source &&
                fresh.idempotencyKey === `worktree:move:push:${move.id}` &&
                (!move.sourceJobId || move.sourceJobId === fresh.id)) ||
              (fresh.kind === WORKTREE_MOVE_CHECKOUT_JOB_KIND &&
                target &&
                [
                  `worktree:move:checkout:${move.id}:initial`,
                  `worktree:move:checkout:${move.id}:stash`,
                ].includes(fresh.idempotencyKey) &&
                (!move.targetJobId || move.targetJobId === fresh.id)) ||
              (fresh.kind === WORKTREE_DELETE_JOB_KIND &&
                source &&
                fresh.idempotencyKey === `worktree:move:cleanup:${move.id}` &&
                (!move.cleanupJobId || move.cleanupJobId === fresh.id));
            if (!stage)
              throw new Error(
                "Job is not the registered stage of this worktree move",
              );
            if (move.operationHolderId) {
              const parent = await transaction.operationHolder.findUnique({
                where: { id: move.operationHolderId },
              });
              if (parent?.state !== "HELD")
                throw new Error(
                  "The worktree move reservation is no longer held",
                );
              parentId = move.id;
            }
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const skipped =
            payload.requireCleanWorktree &&
            error instanceof BuildCheckoutChangedError;
          return rejectClaim(reason, skipped);
        }
      }
      await admitOperation(
        transaction,
        "AGENT_JOB",
        jobId,
        descriptor,
        token,
        parentId,
      );
      const claimed = await transaction.agentJob.updateMany({
        where: { id: jobId, agentId, status: "QUEUED" },
        data: {
          status: "RUNNING",
          startedAt: new Date(),
          executionToken: executionToken ? token : null,
        },
      });
      if (claimed.count !== 1 && fresh.status !== "RUNNING")
        throw new ResourceBusyError();
      return null;
    });
    const job = await prisma.agentJob.findUnique({ where: { id: jobId } });
    if (!job || job.agentId !== agentId)
      throw new Error("Job not found for this agent");
    publishJob(job);
    if (targetError) {
      await this.projectCompletion(job);
      const error = new Error(targetError);
      error.name = "JOB_TARGET_CHANGED";
      throw error;
    }
    return job;
  }

  async appendLogs(
    agentId: string,
    jobId: string,
    logs: Array<{
      sequence: number;
      stream: string;
      message: string;
      createdAt: string;
    }>,
  ) {
    const prisma = await getPrismaClient();
    const job = await prisma.agentJob.findUnique({ where: { id: jobId } });
    if (!job || job.agentId !== agentId)
      throw new Error("Job not found for this agent");
    const normalized = logs.slice(0, 200).map((log) => ({
      id: randomUUID(),
      jobId,
      sequence: log.sequence,
      stream: log.stream,
      message: log.message.slice(0, 64_000),
      createdAt: new Date(log.createdAt),
    }));
    if (normalized.some((log) => Number.isNaN(log.createdAt.valueOf()))) {
      throw new Error("Log createdAt must be an ISO date");
    }
    await Promise.all(
      normalized.map((log) =>
        prisma.agentJobLog.upsert({
          where: { jobId_sequence: { jobId, sequence: log.sequence } },
          create: log,
          update: {},
        }),
      ),
    );
    const persisted = await prisma.agentJobLog.findMany({
      where: { jobId, sequence: { in: normalized.map((log) => log.sequence) } },
      orderBy: { sequence: "asc" },
    });
    for (const log of persisted) {
      agentEventBus.publish(agentJobLogTopic(jobId), { agentJobLogAdded: log });
    }
    return persisted;
  }

  async reportBranchDeletionResult(
    agentId: string,
    jobId: string,
    value: CodebaseBranchDeletionOutcome,
  ) {
    const result = parseBranchDeletionOutcomes([value])[0]!;
    const prisma = await getPrismaClient();
    const updated = await prisma.$transaction(async (transaction) => {
      const job = await transaction.agentJob.findUnique({
        where: { id: jobId },
      });
      if (
        !job ||
        job.agentId !== agentId ||
        job.kind !== CODEBASE_BRANCHES_DELETE_JOB_KIND
      )
        throw new Error("Branch cleanup job not found for this agent");
      const payload = codebaseBranchesDeletePayload(
        JSON.parse(job.payloadJson),
      );
      if (
        !payload.targets.some(
          (target) =>
            target.codebaseId === result.codebaseId &&
            target.branch === result.branch,
        )
      )
        throw new Error("Branch is not a target of this cleanup job");
      const previous = job.resultJson
        ? (JSON.parse(job.resultJson) as { branchDeletionResults?: unknown })
        : {};
      const outcomes = previous.branchDeletionResults
        ? parseBranchDeletionOutcomes(previous.branchDeletionResults)
        : [];
      if (outcomes.some((outcome) => outcome.branch === result.branch))
        return job;
      if (job.status !== "RUNNING")
        throw new Error("Branch cleanup job is no longer running");
      return transaction.agentJob.update({
        where: { id: job.id, status: "RUNNING" },
        data: {
          resultJson: JSON.stringify({
            ...previous,
            branchDeletionResults: [...outcomes, result],
          }),
        },
      });
    });
    publishJob(updated);
    return updated;
  }

  async completeJob(
    agentId: string,
    jobId: string,
    status: string,
    result: unknown,
    error: string | null,
    executionToken?: string | null,
    cleanupVerified = true,
  ) {
    if (!FINAL_JOB_STATUSES.has(status))
      throw new Error("A final job status is required");
    const prisma = await getPrismaClient();
    const job = await prisma.agentJob.findUnique({ where: { id: jobId } });
    if (!job || job.agentId !== agentId)
      throw new Error("Job not found for this agent");
    if (job.executionToken && job.executionToken !== executionToken)
      throw new Error("Job execution token does not match its owner");
    if (!cleanupVerified && (!isBuildRunJob(job.kind) || !job.executionToken))
      throw new Error(
        "Only a protected build can defer cleanup acknowledgement",
      );
    if (
      !job.executionToken &&
      job.codebaseId &&
      ["RUNNING", "CANCELLING"].includes(job.status) &&
      (error?.startsWith("Agent service restarted") ||
        (status === "CANCELLED" && result === undefined && !error))
    ) {
      throw new ResourceBusyError(
        "Legacy execution cleanup cannot be verified after restart; let the original agent finish its work before upgrading",
      );
    }
    let pendingCleanupLogs: PendingBuildCleanupLog[] | undefined;
    if (
      isBuildRunJob(job.kind) &&
      result &&
      typeof result === "object" &&
      "pendingCleanupLogs" in result
    ) {
      const { pendingCleanupLogs: entries, ...buildResult } = result;
      result = buildResult;
      if (
        cleanupVerified &&
        job.executionToken &&
        job.executionToken === executionToken
      )
        pendingCleanupLogs = parsePendingCleanupLogs(entries);
    }
    let updated = job;
    if (!FINAL_JOB_STATUSES.has(job.status)) {
      await prisma.agentJob.updateMany({
        where: { id: jobId, agentId, status: { in: ACTIVE_JOB_STATUSES } },
        data: {
          status,
          resultJson:
            result === undefined || result === null
              ? job.kind === CODEBASE_BRANCHES_DELETE_JOB_KIND
                ? job.resultJson
                : null
              : JSON.stringify(result),
          error,
          finishedAt: new Date(),
        },
      });
      const fresh = await prisma.agentJob.findUnique({ where: { id: jobId } });
      if (!fresh || fresh.agentId !== agentId)
        throw new Error("Job not found for this agent");
      if (!FINAL_JOB_STATUSES.has(fresh.status))
        throw new Error(`Job cannot be completed from status ${fresh.status}`);
      updated = fresh;
    }
    updated = await mergeProtectedBuildWarnings(
      updated,
      result,
      executionToken,
    );
    await this.projectCompletion(
      updated,
      updated.executionToken === executionToken
        ? pendingCleanupLogs
        : undefined,
    );
    if (!cleanupVerified) {
      publishJob(updated);
      return updated;
    }
    await releaseOperation(
      "AGENT_JOB",
      jobId,
      executionToken ?? (job.executionToken ? undefined : `legacy:${jobId}`),
    );
    const acknowledged = updated.executionToken
      ? await prisma.agentJob.update({
          where: { id: jobId },
          data: { executionToken: null },
        })
      : updated;
    publishJob(acknowledged);
    return acknowledged;
  }

  async cancelJob(jobId: string) {
    const prisma = await getPrismaClient();
    while (true) {
      const job = await prisma.agentJob.findUnique({ where: { id: jobId } });
      if (!job) throw new Error("Job not found");
      if (!ACTIVE_JOB_STATUSES.includes(job.status)) return job;
      // Older servers moved even unclaimed command jobs to CANCELLING. They
      // have no process to clean up and can be finalized here as queued jobs.
      const stoppedBeforeClaim =
        job.kind === COMMAND_RUN_JOB_KIND &&
        job.status === "CANCELLING" &&
        job.startedAt === null &&
        job.executionToken === null;
      const needsAcknowledgement =
        job.status !== "QUEUED" &&
        !stoppedBeforeClaim &&
        Boolean(
          job.kind === COMMAND_RUN_JOB_KIND ||
          job.executionToken ||
          job.codebaseId ||
          job.operationResourcesJson,
        );
      const updated = await prisma.$transaction(async (transaction) => {
        const [cancelled] = await transaction.agentJob.updateManyAndReturn({
          where: { id: jobId, status: job.status },
          data: needsAcknowledgement
            ? { status: "CANCELLING" }
            : { status: "CANCELLED", finishedAt: new Date() },
        });
        if (cancelled?.status === "CANCELLED") {
          await releaseOperation(
            "AGENT_JOB",
            jobId,
            cancelled.executionToken ?? `legacy:${jobId}`,
            transaction,
          );
        }
        return cancelled;
      });
      // A claim or completion can change whether cancellation needs an agent acknowledgement.
      if (!updated) continue;
      if (updated.status === "CANCELLED") await this.projectCompletion(updated);
      publishJob(updated);
      agentEventBus.publish(agentEventsTopic(updated.agentId), {
        agentEvents: { type: "JOB_CANCEL_REQUESTED", job: updated },
      });
      return updated;
    }
  }

  async timeoutCollectionJobs(collectionId: string) {
    const prisma = await getPrismaClient();
    const jobs = await prisma.agentJob.findMany({
      where: {
        ccusageCollectionId: collectionId,
        status: { in: ACTIVE_JOB_STATUSES },
      },
    });
    const timedOut = [];
    for (const job of jobs) {
      const changed = await prisma.agentJob.updateMany({
        where: { id: job.id, status: { in: ACTIVE_JOB_STATUSES } },
        data: { status: "TIMED_OUT", finishedAt: new Date() },
      });
      if (changed.count !== 1) continue;
      const updated = await prisma.agentJob.findUnique({
        where: { id: job.id },
      });
      if (!updated) continue;
      await this.projectCompletion(updated);
      timedOut.push(updated);
      publishJob(updated);
      agentEventBus.publish(agentEventsTopic(updated.agentId), {
        agentEvents: { type: "JOB_CANCEL_REQUESTED", job: updated },
      });
    }
    return timedOut;
  }

  async timeoutBuildDataCollectionJobs(collectionId: string) {
    const prisma = await getPrismaClient();
    const jobs = await prisma.agentJob.findMany({
      where: {
        buildDataCollectionId: collectionId,
        kind: BUILD_DATA_SCAN_JOB_KIND,
        status: { in: ACTIVE_JOB_STATUSES },
      },
    });
    const timedOut = [];
    for (const job of jobs) {
      const changed = await prisma.agentJob.updateMany({
        where: { id: job.id, status: { in: ACTIVE_JOB_STATUSES } },
        data: { status: "TIMED_OUT", finishedAt: new Date() },
      });
      if (changed.count !== 1) continue;
      const updated = await prisma.agentJob.findUnique({
        where: { id: job.id },
      });
      if (!updated) continue;
      await this.projectCompletion(updated);
      timedOut.push(updated);
      publishJob(updated);
      agentEventBus.publish(agentEventsTopic(updated.agentId), {
        agentEvents: { type: "JOB_CANCEL_REQUESTED", job: updated },
      });
    }
    return timedOut;
  }

  async listLogs(
    jobId: string,
    afterSequence = -1,
    options: {
      first?: number | null;
      beforeSequence?: number | null;
      latest?: boolean | null;
      knownRanges?: Array<{
        fromSequence: number;
        throughSequence: number;
      }> | null;
    } = {},
  ) {
    const prisma = await getPrismaClient();
    const descending = Boolean(
      options.latest || options.beforeSequence != null,
    );
    const ranges = options.knownRanges ?? [];
    if (
      ranges.length > 100 ||
      ranges.some(
        (range) =>
          range.fromSequence < 0 || range.throughSequence < range.fromSequence,
      )
    )
      throw new Error("Invalid known log ranges");
    const rows = await prisma.agentJobLog.findMany({
      where: {
        jobId,
        sequence: {
          gt: afterSequence,
          ...(options.beforeSequence == null
            ? {}
            : { lt: options.beforeSequence }),
        },
        ...(ranges.length
          ? {
              NOT: ranges.map((range) => ({
                sequence: {
                  gte: range.fromSequence,
                  lte: range.throughSequence,
                },
              })),
            }
          : {}),
      },
      orderBy: { sequence: descending ? "desc" : "asc" },
      take: Math.min(5000, Math.max(1, options.first ?? 5000)),
    });
    return descending ? rows.reverse() : rows;
  }
}
