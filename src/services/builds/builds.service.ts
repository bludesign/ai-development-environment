import { SETTLED_AGENT_JOB_WHERE } from "@/services/agent-control/job-cleanup";
import { serverUrlSettingsService } from "@/services/server-urls/server-urls.service";
import type { ServerUrlKind } from "@/lib/server-urls";
import { BUILD_ENDPOINT_PATHS } from "@ai-development-environment/agent-contract/builds";
import {
  BUILD_SOURCE_PARSE_JOB_TIMEOUT_SECONDS,
  BUILD_SOURCE_PARSE_WAIT_MS,
} from "@/lib/build-source-parse-timeouts";
import { filterAsyncIterator } from "@/lib/filter-async-iterator";
import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import {
  BUILD_ACTIONS,
  buildCleanupLogChunk,
  type PendingBuildCleanupLog,
  BUILD_CONFIGURATION_ICON_KEYS,
  BUILD_DESTINATION_TYPES,
  BUILD_PLATFORMS,
  BUILD_SCRIPT_FAILURE_BEHAVIORS,
  BUILD_SCRIPT_LOCK_SCOPES,
  ANDROID_BUILD_DESTINATION,
  ANDROID_BUILD_JOB_KIND,
  ANDROID_SOURCE_DISCOVER_JOB_KIND,
  ANDROID_SOURCE_INSPECT_JOB_KIND,
  ANDROID_BUILD_DELETE_JOB_KIND,
  ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND,
  ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  ANDROID_RUN_DESTINATIONS_JOB_KIND,
  ANDROID_DEPLOY_JOB_KIND,
  ANDROID_REMOTE_DEPLOY_JOB_KIND,
  AUTO_BUILD_CHECKOUT_CHANGED,
  CLEAN_WORKTREE_BUILD_CAPABILITY,
  AUTO_BUILD_READINESS_CAPABILITY,
  androidAssembleTask,
  parseAndroidBuildSettings,
  parseAndroidDestination,
  DEFAULT_BUILD_ADVANCED_SETTINGS,
  GENERIC_BUILD_DESTINATION_ACTIONS,
  IOS_BUILD_JOB_KIND,
  IOS_BUILD_DELETE_JOB_KIND,
  IOS_ARTIFACT_DOWNLOAD_JOB_KIND,
  IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  IOS_AGENT_RUN_DESTINATIONS_JOB_KIND,
  IOS_DEPLOY_JOB_KIND,
  IOS_REMOTE_DEPLOY_JOB_KIND,
  IOS_DESTINATIONS_JOB_KIND,
  IOS_EXPORT_JOB_KIND,
  IOS_TEST_RESULTS_JOB_KIND,
  IOS_COVERAGE_REPORT_JOB_KIND,
  IOS_RUN_DESTINATIONS_JOB_KIND,
  IOS_SIGNING_INSPECT_JOB_KIND,
  IOS_SOURCE_DISCOVER_JOB_KIND,
  IOS_SOURCE_PARSE_JOB_KIND,
  IOS_XCODES_INSPECT_JOB_KIND,
  XCODE_MULTIPLATFORM_BUILD_CAPABILITY,
  buildDestinationPlatform,
  buildDestinationSpecifier,
  genericBuildDestinations,
  isArchiveBuildDestination,
  parseBuildAdvancedSettings,
  parseBuildArtifactSnapshots,
  parseBuildDestination,
  parseBuildExportSettings,
  parseBuildSource,
  parseXcodeDeveloperDir,
  parseXcodeIdentity,
  sameXcode,
  xcodeCommandPrefix,
  resolveCollectDsyms,
  type BuildAction,
  type BuildAdvancedSettings,
  type BuildDestination,
  type BuildPlatform,
  type BuildProgressReport,
  type BuildReportKind,
  type BuildScriptSnapshot,
  type BuildSigningRequirement,
  type BuildSourceKind,
  type XcodeIdentity,
  type XcodeInstallation,
} from "@ai-development-environment/agent-contract/builds";
import {
  COVERAGE_IMPORT_JOB_KIND,
  COVERAGE_REPORT_FORMATS,
} from "@ai-development-environment/agent-contract/coverage";

import { getPrismaClient } from "@/data/prisma-client";
import type { AgentJob, Prisma } from "@/generated/prisma/client";
import { BuildCheckoutChangedError } from "@/services/operation-locks/job-resources";
import {
  agentOnlineWindowMs,
  AgentControlService,
  BUILDS_CHANGED_TOPIC,
  BUILD_SCRIPTS_CHANGED_TOPIC,
  CODEBASE_CHANGED_TOPIC,
  ACTION_CENTER_CHANGED_TOPIC,
  SIDEBAR_STATUS_CHANGED_TOPIC,
  agentEventBus,
  agentJobChangedTopic,
  buildLogChunkTopic,
  buildTopic,
} from "@/services/agent-control";
import type { TelemetryService } from "@/services/telemetry";
import type { DiskSpaceService } from "@/services/disk-space";
import type {
  NotificationRecord,
  NotificationsService,
} from "@/services/notifications";

import {
  effectiveBuildsDirectory,
  worktreeDerivedDataDirectory,
} from "./build-directory";
import { cachedArtifact } from "./artifact-cache";
import {
  historicalBuildBranches,
  historicalBranchBuildIds,
} from "./build-history-branches";
import {
  buildArtifactFileChecksum,
  failBuildArtifactTransferForJob,
} from "./artifact-relay";
import {
  buildPlatformExportSettings,
  buildPlatformName,
  isMacBuildPlatform,
  parsePlatformConfigurations,
  requireBuildPlatform,
  resolvePlatformExportSettings,
  storedBuildPlatform,
  storedPlatformConfigurations,
  type BuildPlatformConfigurationInput,
} from "./build-platforms";

const ICON_KEYS = new Set<string>(BUILD_CONFIGURATION_ICON_KEYS);
const FINAL_JOB_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
]);
export const ACTIVE_BUILD_STATUSES = ["QUEUED", "PREPARING", "RUNNING"];
export const activeBuildDeployment = {
  status: { in: [...ACTIVE_BUILD_STATUSES, "TRANSFERRING"] },
} satisfies Prisma.BuildDeploymentWhereInput;
export const activeBuildExport = {
  status: { in: ACTIVE_BUILD_STATUSES },
} satisfies Prisma.BuildExportWhereInput;
const MAX_BUILD_LOG_BATCH = 200;

type JsonObject = Record<string, unknown>;

function buildIconKey(value?: string | null) {
  const iconKey = value?.trim() || null;
  if (iconKey && !ICON_KEYS.has(iconKey)) throw new Error("Icon is invalid");
  return iconKey;
}

function parseJson(value: string | null, fallback: unknown = null): unknown {
  if (value === null) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function objectValue(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as JsonObject;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function signingRequirements(value: unknown): BuildSigningRequirement[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): BuildSigningRequirement[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const requirement = entry as JsonObject;
    if (
      typeof requirement.bundleId !== "string" ||
      typeof requirement.name !== "string" ||
      typeof requirement.target !== "string"
    ) {
      return [];
    }
    return [
      {
        bundleId: requirement.bundleId,
        name: requirement.name,
        target: requirement.target,
        platform:
          typeof requirement.platform === "string"
            ? requirement.platform
            : null,
        teamId:
          typeof requirement.teamId === "string" ? requirement.teamId : null,
        provisioningProfileSpecifier:
          typeof requirement.provisioningProfileSpecifier === "string"
            ? requirement.provisioningProfileSpecifier
            : null,
      },
    ];
  });
}

function online(agent: {
  lastSeenAt: Date | null;
  disconnectedAt: Date | null;
  heartbeatIntervalSeconds?: number | null;
}): boolean {
  return (
    agent.lastSeenAt !== null &&
    Date.now() - agent.lastSeenAt.getTime() <= agentOnlineWindowMs(agent) &&
    agent.disconnectedAt === null
  );
}

function capabilities(agent: { capabilitiesJson: string }): string[] {
  return stringArray(parseJson(agent.capabilitiesJson, []));
}

function configuredXcode(settingsJson: string) {
  const settings = objectValue(
    parseJson(settingsJson, {}),
    "advanced settings",
  );
  return parseXcodeDeveloperDir(settings.xcodeDeveloperDir);
}

function snapshotXcode(snapshotJson: string) {
  const snapshot = objectValue(parseJson(snapshotJson, {}), "build snapshot");
  const configuration = objectValue(
    snapshot.configuration ?? {},
    "configuration",
  );
  const settings = objectValue(
    configuration.advancedSettings ?? {},
    "advanced settings",
  );
  return parseXcodeDeveloperDir(settings.xcodeDeveloperDir);
}

function requireXcodeAgent(
  agent: { capabilitiesJson: string },
  developerDir: string | null,
) {
  if (
    developerDir &&
    !capabilities(agent).includes(IOS_XCODES_INSPECT_JOB_KIND)
  ) {
    throw new Error(
      "Update the build agent to use a selected Xcode installation",
    );
  }
}

// Keep legacy observations valid for the agent default. Never share a pinned
// parse with another installation, even when their versions happen to match.
function xcodeScope(developerDir: string | null) {
  return developerDir ? `:xcode:${stableDigest(developerDir)}` : "";
}

function requirePlatformAgent(
  agent: { capabilitiesJson: string },
  platform: BuildPlatform,
) {
  if (
    platform !== "IOS" &&
    !capabilities(agent).includes(XCODE_MULTIPLATFORM_BUILD_CAPABILITY)
  ) {
    throw new Error("Update the build agent to use additional Apple platforms");
  }
}

function cleanName(value: string, field: string, max = 80): string {
  const result = value.trim();
  if (!result) throw new Error(`${field} is required`);
  if (result.length > max) throw new Error(`${field} is too long`);
  return result;
}

function destinationKey(destination: BuildDestination): string {
  const platform = buildDestinationPlatform(destination);
  const key = `${destination.type}:${destination.id}`;
  return platform === "IOS" ? key : `${platform}:${key}`;
}

function deploymentCommandSummary(destination: BuildDestination): string {
  if (destination.type === "LOCAL_MAC") return "open -n <app bundle>";
  if (destination.type === "SIMULATOR") {
    return `xcrun simctl bootstatus/install/launch ${destination.id}`;
  }
  return `xcrun devicectl device install/process launch --device ${destination.id}`;
}

function versionParts(value: string): number[] {
  return value.split(".").map((part) => Number.parseInt(part, 10) || 0);
}

function runnableDestinationCompatibility(
  destination: BuildDestination,
  metadata: JsonObject,
  buildPlatform: BuildPlatform,
): BuildDestination {
  const platform = buildDestinationPlatform(destination);
  const compatibleVariant = platform !== buildPlatform;
  const architectures = stringArray(metadata.architectures).map(
    normalizeArchitecture,
  );
  if (
    destination.architecture &&
    architectures.length > 0 &&
    !architectures.includes(normalizeArchitecture(destination.architecture))
  ) {
    return {
      ...destination,
      available: false,
      unavailableReason: "The app does not contain this architecture",
    };
  }
  const minimum =
    typeof metadata.minimumOSVersion === "string"
      ? metadata.minimumOSVersion
      : null;
  if (compatibleVariant || !minimum || !destination.osVersion) {
    return destination;
  }
  const current = versionParts(destination.osVersion);
  const required = versionParts(minimum);
  const length = Math.max(current.length, required.length);
  for (let index = 0; index < length; index += 1) {
    if ((current[index] ?? 0) > (required[index] ?? 0)) return destination;
    if ((current[index] ?? 0) < (required[index] ?? 0)) {
      return {
        ...destination,
        available: false,
        unavailableReason: `The app requires OS version ${minimum} or later`,
      };
    }
  }
  return destination;
}

function normalizeArchitecture(value: string) {
  if (value === "x64") return "x86_64";
  if (value === "arm64e") return "arm64";
  return value;
}

function artifactRunPlatforms(
  platform: BuildPlatform,
  destinationType: string,
  metadata: JsonObject,
  sameAgent: boolean,
): BuildPlatform[] {
  if (platform !== "IOS") return [platform];
  const variants = stringArray(metadata.compatiblePlatforms);
  const platforms: BuildPlatform[] = [platform];
  if (
    sameAgent &&
    destinationType === "PHYSICAL_DEVICE" &&
    variants.includes("MACOS_DESIGNED_FOR_IPAD")
  )
    platforms.push("MACOS_DESIGNED_FOR_IPAD");
  if (variants.includes("VISIONOS_DESIGNED_FOR_IPAD")) {
    platforms.push("VISIONOS_DESIGNED_FOR_IPAD");
  }
  return platforms;
}

function isArtifactRunDestination(
  destination: BuildDestination,
  artifactDestinationType: string,
  platforms: BuildPlatform[],
) {
  const platform = buildDestinationPlatform(destination);
  const type =
    platform === "MACOS_DESIGNED_FOR_IPAD"
      ? "LOCAL_MAC"
      : artifactDestinationType;
  return (
    !destination.generic &&
    destination.type === type &&
    platforms.includes(platform)
  );
}

function coordinationCodebaseId(build: {
  codebaseId: string | null;
  snapshotJson: string;
}): string {
  if (build.codebaseId) return build.codebaseId;
  const snapshot = parseJson(build.snapshotJson, {});
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const codebase = (snapshot as JsonObject).codebase;
    if (codebase && typeof codebase === "object" && !Array.isArray(codebase)) {
      const id = (codebase as JsonObject).id;
      if (typeof id === "string" && id.trim()) return id;
    }
  }
  throw new Error("Build coordination metadata is unavailable");
}

function sanitizePersistedLog(message: string): string {
  return message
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
}

function buildStatusFromJob(status: string): string {
  if (status === "SUCCEEDED") return "SUCCEEDED";
  if (status === "CANCELLED") return "CANCELLED";
  return "FAILED";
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

function commandPreview(input: {
  folder: string;
  source: { kind: string; relativePath: string };
  scheme: string;
  configuration: string;
  destination: BuildDestination;
  action: BuildAction;
  advancedSettings: BuildAdvancedSettings;
  artifactDirectory: string;
  derivedDataPath?: string;
}): string {
  const settings = input.advancedSettings;
  const usesCapturedTestProducts = input.action === "TEST_WITHOUT_BUILDING";
  const args = [
    "xcodebuild",
    ...(usesCapturedTestProducts
      ? []
      : [
          ...(input.source.kind === "PACKAGE"
            ? []
            : input.source.kind === "PROJECT"
              ? ["-project", input.source.relativePath]
              : ["-workspace", input.source.relativePath]),
          "-scheme",
          input.scheme,
          "-configuration",
          input.configuration,
        ]),
    "-destination",
    buildDestinationSpecifier(input.destination),
    "-hideShellScriptEnvironment",
    "-resultBundlePath",
    join(input.artifactDirectory, "result.xcresult"),
    ...(input.derivedDataPath
      ? ["-derivedDataPath", input.derivedDataPath]
      : []),
  ];
  if (!usesCapturedTestProducts) {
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
    if (settings.developmentTeam) {
      args.push(`DEVELOPMENT_TEAM=${settings.developmentTeam}`);
    }
    if (settings.codeSignIdentity) {
      args.push(`CODE_SIGN_IDENTITY=${settings.codeSignIdentity}`);
    }
    if (settings.provisioningProfileSpecifier) {
      args.push(
        `PROVISIONING_PROFILE_SPECIFIER=${settings.provisioningProfileSpecifier}`,
      );
    }
    if (settings.productBundleIdentifier) {
      args.push(
        `PRODUCT_BUNDLE_IDENTIFIER=${settings.productBundleIdentifier}`,
      );
    }
    if (settings.allowProvisioningUpdates) {
      args.push("-allowProvisioningUpdates");
    }
    if (settings.allowProvisioningDeviceRegistration) {
      args.push("-allowProvisioningDeviceRegistration");
    }
  }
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
  if (!usesCapturedTestProducts) {
    if (
      resolveCollectDsyms(settings, input.action) &&
      !settings.buildSettingOverrides.DEBUG_INFORMATION_FORMAT
    ) {
      args.push("DEBUG_INFORMATION_FORMAT=dwarf-with-dsym");
    }
    for (const [key, value] of Object.entries(settings.buildSettingOverrides)) {
      args.push(`${key}=${value}`);
    }
  }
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
    settings.priorTestProductsPath
  ) {
    args.push("-testProductsPath", settings.priorTestProductsPath);
  }
  if (
    input.action === "TEST_WITHOUT_BUILDING" &&
    !settings.priorTestProductsPath &&
    settings.priorXctestrunPath
  ) {
    args.push("-xctestrun", settings.priorXctestrunPath);
  }
  args.push(actionArgument(input.action));
  const display = args
    .map((value) =>
      /^[A-Za-z0-9_./:=,-]+$/.test(value) ? value : JSON.stringify(value),
    )
    .join(" ");
  return `cd ${JSON.stringify(input.folder)} && ${xcodeCommandPrefix(settings.xcodeDeveloperDir)}xcrun ${display}`;
}

export type BuildHistoryFilter = {
  appId?: string | null;
  repositoryId?: string | null;
  configurationId?: string | null;
  codebaseId?: string | null;
  worktreeId?: string | null;
  status?: string | null;
  branch?: string | null;
};

export function buildHistoryWhere(
  input: BuildHistoryFilter,
): Prisma.BuildWhereInput {
  return {
    ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
    ...(input.configurationId
      ? {
          OR: [
            { configurationId: input.configurationId },
            { androidConfigurationId: input.configurationId },
          ],
        }
      : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.codebaseId ? { codebaseId: input.codebaseId } : {}),
    ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
    ...(input.appId
      ? {
          repository: {
            apps: { some: { appId: input.appId } },
          },
        }
      : {}),
  };
}

const buildInclude = {
  agent: true,
  codebase: { include: { repository: true } },
  worktree: {
    include: {
      _count: {
        select: {
          builds: { where: { status: { in: ACTIVE_BUILD_STATUSES } } },
        },
      },
    },
  },
  configuration: { include: { source: true, project: true } },
  androidConfiguration: {
    include: { project: { include: { repository: true } } },
  },
  artifacts: { orderBy: { createdAt: "asc" as const } },
  scriptExecutions: {
    orderBy: [{ phase: "asc" as const }, { position: "asc" as const }],
  },
  deployments: {
    orderBy: { createdAt: "desc" as const },
    include: {
      targetAgent: true,
      transfer: { include: { sourceAgent: true, targetAgent: true } },
    },
  },
  exports: { orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.BuildInclude;

type BuildSubmission = Prisma.BuildGetPayload<{
  include: typeof buildInclude;
}> & {
  alreadySubmitted?: true;
};

export type SaveBuildConfigurationInput = {
  id?: string | null;
  codebaseId: string;
  name: string;
  iconKey?: string | null;
  sourceKind: BuildSourceKind;
  sourcePath: string;
  scheme: string;
  buildConfiguration: string;
  defaultAction: BuildAction;
  advancedSettings?: unknown;
  autoExport?: boolean;
  exportSettings?: unknown;
  platformConfigurations?: BuildPlatformConfigurationInput[] | null;
};

export type SaveAndroidBuildConfigurationInput = ReturnType<
  typeof parseAndroidBuildSettings
> & {
  id?: string | null;
  codebaseId: string;
  name: string;
  iconKey?: string | null;
};

export type StartAndroidBuildInput = {
  worktreeId: string;
  configurationId: string;
  requestId: string;
  scriptIds?: string[] | null;
  serverUrlKind?: ServerUrlKind | null;
  telemetryRequestOrigin?: string | null;
};

function androidScriptExecutions(scripts: BuildScriptSnapshot[]) {
  return scripts.flatMap((script) =>
    (
      [
        ["PRE_BUILD", script.preBuildScript],
        ["POST_BUILD", script.postBuildScript],
      ] as const
    ).flatMap(([phase, source]) =>
      source
        ? [
            {
              id: randomUUID(),
              scriptId: script.id,
              phase,
              position: script.position,
              nameSnapshot: script.name,
              sourceSnapshot: source,
              timeoutSeconds: script.timeoutSeconds,
              failureBehavior: script.failureBehavior,
            },
          ]
        : [],
    ),
  );
}

export type SaveBuildScriptInput = {
  id?: string | null;
  name: string;
  iconKey?: string | null;
  repositoryIds?: string[] | null;
  preBuildScript?: string | null;
  postBuildScript?: string | null;
  enabledByDefault: boolean;
  timeoutSeconds?: number | null;
  failureBehavior: "FAIL_BUILD" | "CONTINUE";
  lockScope?: "WORKTREE" | "CODEBASE" | "AGENT" | null;
};

export type CustomBuildConfigurationInput = {
  sourceKind: BuildSourceKind;
  sourcePath: string;
  scheme: string;
  buildConfiguration: string;
  exportSettings?: unknown;
  platformConfigurations?: BuildPlatformConfigurationInput[] | null;
};

type BuildConfigurationSelection = {
  configurationId?: string | null;
  customConfiguration?: CustomBuildConfigurationInput | null;
};

type StartBuildOptions = {
  destination: unknown;
  action?: BuildAction | null;
  advancedSettings?: unknown;
  exportWhenComplete?: boolean | null;
  exportSettings?: unknown;
  serverUrlKind?: ServerUrlKind | null;
};

type StartBuildContext = BuildConfigurationSelection & {
  worktreeId: string;
  scriptIds?: string[] | null;
  requestId: string;
  telemetryRequestOrigin?: string | null;
};

type StartBuildsInput = StartBuildContext & {
  selections: (StartBuildOptions & { platform: BuildPlatform })[];
};

export type AutomaticBuildSettings = {
  worktreeId: string;
  configurationId: string;
  platform: BuildPlatform;
  destinationType: BuildDestination["type"] | "HOST";
};

export const activeAutomaticBuild = {
  requestId: { startsWith: "auto-build:" },
  status: { in: ACTIVE_BUILD_STATUSES },
} satisfies Prisma.BuildWhereInput;

type ReviewedCheckout = { headSha: string; branch: string | null };

type AutomaticBuildRevision = {
  generation: string;
  headSha: string;
  branch: string | null;
  queuedBuildCount: number;
};

function buildJobKey(kind: string, requestId: string, worktreeId: string) {
  const platform = kind === ANDROID_BUILD_JOB_KIND ? "android" : "ios";
  return `${platform}:build:${requestId}:${worktreeId}`;
}

function automaticBuildDestination(settings: AutomaticBuildSettings) {
  if (settings.platform === "ANDROID" && settings.destinationType === "HOST")
    return ANDROID_BUILD_DESTINATION;
  const destination = genericBuildDestinations("BUILD", [
    requireBuildPlatform(settings.platform),
  ]).find(({ type }) => type === settings.destinationType);
  if (!destination)
    throw new Error(
      "Select a generic destination for the automatic build platform",
    );
  return destination;
}

function requireAutomaticBuildAgent(
  agent: { capabilitiesJson: string },
  mode: "schedule" | "resume" = "schedule",
) {
  const supported = capabilities(agent);
  if (
    !supported.includes(CLEAN_WORKTREE_BUILD_CAPABILITY) ||
    (mode === "schedule" &&
      !supported.includes(AUTO_BUILD_READINESS_CAPABILITY))
  ) {
    throw new Error("Update the build agent to enable automatic builds");
  }
}

function verifyReviewedCheckout(
  worktree: {
    headSha: string | null;
    branch: string | null;
    cleanForAutoBuild: boolean;
    codebase: { agent: { capabilitiesJson: string } };
  },
  reviewed: ReviewedCheckout,
) {
  requireAutomaticBuildAgent(worktree.codebase.agent, "resume");
  if (
    !worktree.cleanForAutoBuild ||
    worktree.headSha !== reviewed.headSha ||
    worktree.branch !== reviewed.branch
  )
    throw new Error(
      "The reviewed checkout changed. Open the build and review it again.",
    );
}

function verifyAutomaticBuildRevision(
  worktree: {
    headSha: string | null;
    branch: string | null;
    codebase: { agent: { capabilitiesJson: string } };
  },
  revision: AutomaticBuildRevision,
) {
  requireAutomaticBuildAgent(worktree.codebase.agent);
  if (
    worktree.headSha !== revision.headSha ||
    worktree.branch !== revision.branch
  )
    throw new Error(
      "The worktree revision changed before the automatic build was queued",
    );
}

function stableDigest(value: unknown): string {
  const json = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
  return createHash("sha256").update(json).digest("hex");
}

function platformConfiguration<
  T extends {
    source: { kind: string; relativePath: string };
    sourceId: string | null;
    scheme: string;
    buildConfiguration: string;
    defaultAction: string;
    advancedSettingsJson: string;
    autoExport: boolean;
    exportSettingsJson: string | null;
  },
>(
  configuration: T,
  profiles: BuildPlatformConfigurationInput[],
  platform: BuildPlatform,
) {
  const profile = profiles.find((entry) => entry.platform === platform);
  if (!profile)
    throw new Error(`The configuration does not include ${platform}`);
  const source =
    profile.sourceKind && profile.sourcePath
      ? { kind: profile.sourceKind, relativePath: profile.sourcePath }
      : configuration.source;
  return {
    ...configuration,
    source,
    sourceId:
      source.relativePath === configuration.source.relativePath
        ? configuration.sourceId
        : null,
    scheme: profile.scheme ?? configuration.scheme,
    buildConfiguration:
      profile.buildConfiguration ?? configuration.buildConfiguration,
    defaultAction: profile.defaultAction ?? configuration.defaultAction,
    advancedSettingsJson:
      profile.advancedSettings == null
        ? configuration.advancedSettingsJson
        : JSON.stringify({
            ...objectValue(
              parseJson(configuration.advancedSettingsJson, {}),
              "shared advanced settings",
            ),
            ...objectValue(
              profile.advancedSettings,
              "platform advanced settings",
            ),
          }),
    autoExport: profile.autoExport ?? configuration.autoExport,
    exportSettingsJson:
      profile.exportSettings == null
        ? configuration.exportSettingsJson
        : JSON.stringify(
            resolvePlatformExportSettings(
              platform,
              configuration.exportSettingsJson
                ? parseBuildExportSettings(
                    parseJson(configuration.exportSettingsJson, null),
                  )
                : null,
              profile.exportSettings,
            ),
          ),
  };
}

export class BuildsService {
  constructor(
    private readonly agentControl: AgentControlService,
    private readonly telemetry?: TelemetryService,
    private readonly notifications?: NotificationsService,
    private readonly diskSpace?: DiskSpaceService,
  ) {
    this.agentControl.registerCompletionHandler(IOS_BUILD_JOB_KIND, (job) =>
      this.projectBuildCompletion(job),
    );
    this.agentControl.registerCompletionHandler(ANDROID_BUILD_JOB_KIND, (job) =>
      this.projectBuildCompletion(job),
    );
    for (const kind of [
      ANDROID_DEPLOY_JOB_KIND,
      ANDROID_REMOTE_DEPLOY_JOB_KIND,
    ]) {
      this.agentControl.registerCompletionHandler(kind, (job) =>
        this.projectDeploymentCompletion(job),
      );
    }
    this.agentControl.registerCompletionHandler(
      ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
      async (job) => {
        if (job.status !== "SUCCEEDED")
          await failBuildArtifactTransferForJob(
            job.id,
            job.error || "The build agent could not upload the APK",
          );
      },
    );
    this.agentControl.registerCompletionHandler(IOS_DEPLOY_JOB_KIND, (job) =>
      this.projectDeploymentCompletion(job),
    );
    this.agentControl.registerCompletionHandler(
      IOS_REMOTE_DEPLOY_JOB_KIND,
      (job) => this.projectDeploymentCompletion(job),
    );
    this.agentControl.registerCompletionHandler(
      IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
      async (job) => {
        if (job.status !== "SUCCEEDED") {
          await failBuildArtifactTransferForJob(
            job.id,
            job.error || "The build agent could not upload the runnable app",
          );
        }
      },
    );
    this.agentControl.registerCompletionHandler(IOS_EXPORT_JOB_KIND, (job) =>
      this.projectExportCompletion(job),
    );
    this.agentControl.registerCompletionHandler(
      IOS_TEST_RESULTS_JOB_KIND,
      (job) => this.projectGeneratedReportCompletion(job),
    );
    this.agentControl.registerCompletionHandler(
      IOS_COVERAGE_REPORT_JOB_KIND,
      (job) => this.projectGeneratedReportCompletion(job),
    );
    this.agentControl.registerCompletionHandler(
      COVERAGE_IMPORT_JOB_KIND,
      (job) => this.importedCoverageCompletion(job),
    );
  }

  subscribeBuildChanges(appId?: string | null, worktreeId?: string | null) {
    const source = agentEventBus.iterate<{ buildsChanged: { id: string } }>(
      BUILDS_CHANGED_TOPIC,
    );
    if (!appId && !worktreeId) return source;
    return filterAsyncIterator(source, async ({ buildsChanged: { id } }) => {
      const prisma = await getPrismaClient();
      const build = await prisma.build.findUnique({
        where: { id },
        select: {
          worktreeId: true,
          repository: {
            select: {
              apps: {
                where: { appId: appId ?? undefined },
                select: { appId: true },
                take: 1,
              },
            },
          },
        },
      });
      return (
        !build ||
        ((!worktreeId || build.worktreeId === worktreeId) &&
          (!appId || Boolean(build.repository?.apps.length)))
      );
    });
  }

  async repositoryIdForBuild(id: string) {
    const prisma = await getPrismaClient();
    return (
      (
        await prisma.build.findUnique({
          where: { id },
          select: { repositoryId: true },
        })
      )?.repositoryId ?? null
    );
  }

  /**
   * A build moved along without changing state: its own page and the build
   * lists change. Progress arrives throughout a build, so it stays off the
   * topics every open tab rereads for.
   */
  private publishProgress(buildId: string): void {
    agentEventBus.publish(buildTopic(buildId), {
      buildChanged: { id: buildId },
    });
    agentEventBus.publish(BUILDS_CHANGED_TOPIC, {
      buildsChanged: { id: buildId },
    });
  }

  /** A build changed state, which the sidebar totals and Action Center count. */
  private publish(buildId: string): void {
    this.publishProgress(buildId);
    agentEventBus.publish(SIDEBAR_STATUS_CHANGED_TOPIC, {
      sidebarStatusChanged: true,
    });
    agentEventBus.publish(ACTION_CENTER_CHANGED_TOPIC, {
      actionCenterChanged: true,
    });
  }

  private publishRepository(repositoryId: string) {
    agentEventBus.publish(CODEBASE_CHANGED_TOPIC, {
      codebaseOverviewChanged: {
        repositoryId,
        codebaseId: null,
        agentId: null,
      },
    });
  }

  async repositoryProject(repositoryId: string) {
    const prisma = await getPrismaClient();
    const project = await prisma.codebaseProject.findUnique({
      where: { repositoryId_type: { repositoryId, type: "IOS_APP" } },
      include: {
        repository: true,
        configurations: { orderBy: { name: "asc" }, include: { source: true } },
      },
    });
    if (!project) return null;
    const allowedScripts = await prisma.codebaseRepositoryBuildScript.findMany({
      where: { repositoryId, script: { deletedAt: null } },
      include: { script: true },
      orderBy: [{ position: "asc" }, { scriptId: "asc" }],
    });
    return { ...project, allowedScripts };
  }

  async configurations(
    input: { repositoryId?: string | null; appId?: string | null } = {},
  ) {
    const prisma = await getPrismaClient();
    return prisma.buildConfiguration.findMany({
      where: {
        project: {
          ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
          ...(input.appId
            ? { repository: { apps: { some: { appId: input.appId } } } }
            : {}),
        },
      },
      include: { source: true, project: { include: { repository: true } } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
  }

  async configuration(id: string) {
    const prisma = await getPrismaClient();
    return prisma.buildConfiguration.findUnique({
      where: { id },
      include: { source: true, project: { include: { repository: true } } },
    });
  }

  async configurationRepository(id: string) {
    return (await this.configuration(id))?.project.repository ?? null;
  }

  async scriptRepositories(id: string) {
    const prisma = await getPrismaClient();
    return prisma.codebaseRepository.findMany({
      where: { buildScripts: { some: { scriptId: id } } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
  }

  async deleteProject(id: string) {
    const prisma = await getPrismaClient();
    const repositoryId = await prisma.$transaction(async (tx) => {
      const project = await tx.codebaseProject.findUnique({
        where: { id, type: "IOS_APP" },
      });
      if (!project) return null;
      const active = await tx.build.findFirst({
        where: {
          repositoryId: project.repositoryId,
          androidConfigurationId: null,
          status: { in: ACTIVE_BUILD_STATUSES },
        },
      });
      if (active) throw new Error("The iOS App project has an active build");
      // Delete configurations first because their source relation is restrictive.
      await tx.buildConfiguration.deleteMany({ where: { projectId: id } });
      await tx.codebaseProject.delete({ where: { id } });
      return project.repositoryId;
    });
    if (repositoryId) this.publishRepository(repositoryId);
    return repositoryId !== null;
  }

  async repositoryAndroidProject(repositoryId: string) {
    const prisma = await getPrismaClient();
    const project = await prisma.codebaseProject.findUnique({
      where: { repositoryId_type: { repositoryId, type: "ANDROID_APP" } },
      include: {
        repository: true,
        androidConfigurations: {
          include: { project: { include: { repository: true } } },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!project) return null;
    return {
      ...project,
      allowedScripts: await this.androidAllowedScripts(repositoryId),
    };
  }

  private async androidAllowedScripts(repositoryId: string) {
    const prisma = await getPrismaClient();
    return prisma.codebaseRepositoryBuildScript.findMany({
      where: { repositoryId, script: { deletedAt: null } },
      include: { script: true },
      orderBy: [{ position: "asc" }, { scriptId: "asc" }],
    });
  }

  async androidProject(codebaseId: string) {
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id: codebaseId },
      select: { repositoryId: true },
    });
    return codebase
      ? this.repositoryAndroidProject(codebase.repositoryId)
      : null;
  }

  async createAndroidProject(codebaseId: string) {
    const prisma = await getPrismaClient();
    const { repositoryId } = await prisma.codebase.findUniqueOrThrow({
      where: { id: codebaseId },
      select: { repositoryId: true },
    });
    await prisma.codebaseProject.upsert({
      where: { repositoryId_type: { repositoryId, type: "ANDROID_APP" } },
      create: {
        id: randomUUID(),
        repositoryId,
        type: "ANDROID_APP",
        defaultDestinationType: "HOST",
      },
      update: {},
    });
    this.publishRepository(repositoryId);
    return this.repositoryAndroidProject(repositoryId);
  }

  async deleteAndroidProject(id: string) {
    const prisma = await getPrismaClient();
    const repositoryId = await prisma.$transaction(async (tx) => {
      const project = await tx.codebaseProject.findUnique({
        where: { id, type: "ANDROID_APP" },
      });
      if (!project) return null;
      const active = await tx.build.findFirst({
        where: {
          androidConfiguration: { projectId: id },
          status: { in: ACTIVE_BUILD_STATUSES },
        },
      });
      if (active)
        throw new Error("The Android app project has an active build");
      await tx.codebaseProject.delete({ where: { id } });
      return project.repositoryId;
    });
    if (repositoryId) this.publishRepository(repositoryId);
    return repositoryId !== null;
  }

  async androidConfigurations(input: {
    repositoryId?: string | null;
    appId?: string | null;
  }) {
    const prisma = await getPrismaClient();
    return prisma.androidBuildConfiguration.findMany({
      where: {
        project: {
          ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
          ...(input.appId
            ? { repository: { apps: { some: { appId: input.appId } } } }
            : {}),
        },
      },
      include: { project: { include: { repository: true } } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
  }

  async androidConfiguration(id: string) {
    const prisma = await getPrismaClient();
    return prisma.androidBuildConfiguration.findUnique({
      where: { id },
      include: { project: { include: { repository: true } } },
    });
  }

  async saveAndroidConfiguration(input: SaveAndroidBuildConfigurationInput) {
    const name = cleanName(input.name, "Configuration name", 120);
    const iconKey = buildIconKey(input.iconKey);
    const settings = parseAndroidBuildSettings(input);
    const project = await this.androidProject(input.codebaseId);
    if (!project)
      throw new Error("Enable Android builds for this repository first");
    const prisma = await getPrismaClient();
    const include = { project: { include: { repository: true } } } as const;
    const configuration = input.id
      ? await prisma.androidBuildConfiguration.update({
          where: { id: input.id, projectId: project.id },
          data: {
            name,
            ...settings,
            ...(input.iconKey !== undefined ? { iconKey } : {}),
          },
          include,
        })
      : await prisma.androidBuildConfiguration.create({
          data: {
            id: randomUUID(),
            projectId: project.id,
            name,
            iconKey,
            ...settings,
          },
          include,
        });
    this.publishRepository(project.repositoryId);
    return configuration;
  }

  async deleteAndroidConfiguration(id: string) {
    const prisma = await getPrismaClient();
    const repositoryId = await prisma.$transaction(async (tx) => {
      const config = await tx.androidBuildConfiguration.findUnique({
        where: { id },
        include: { project: true },
      });
      if (!config) return null;
      const active = await tx.build.findFirst({
        where: {
          androidConfigurationId: id,
          status: { in: ACTIVE_BUILD_STATUSES },
        },
      });
      if (active)
        throw new Error("This Android configuration has an active build");
      await tx.androidBuildConfiguration.delete({ where: { id } });
      return config.project.repositoryId;
    });
    if (repositoryId) this.publishRepository(repositoryId);
    return repositoryId !== null;
  }

  private async resolveConfiguration(
    input: BuildConfigurationSelection,
    repositoryId: string,
    platform: BuildPlatform = "IOS",
    useCaptured = false,
  ) {
    if (Boolean(input.configurationId) === Boolean(input.customConfiguration)) {
      throw new Error(
        "Provide exactly one saved or custom build configuration",
      );
    }
    const prisma = await getPrismaClient();
    if (input.customConfiguration) {
      const project = await prisma.codebaseProject.findUnique({
        where: { repositoryId_type: { repositoryId, type: "IOS_APP" } },
      });
      if (!project)
        throw new Error(
          "Enable the iOS App project before starting a custom build",
        );
      const custom = input.customConfiguration;
      const source = parseBuildSource({
        kind: custom.sourceKind,
        relativePath: custom.sourcePath,
      });
      const exportSettings =
        custom.exportSettings == null
          ? null
          : parseBuildExportSettings(custom.exportSettings);
      const configuration = {
        id: null,
        sourceId: null,
        name: "Custom",
        iconKey: null,
        source,
        scheme: cleanName(custom.scheme, "Scheme", 256),
        buildConfiguration: cleanName(
          custom.buildConfiguration,
          "Xcode configuration",
          256,
        ),
        defaultAction: "BUILD",
        advancedSettingsJson: "{}",
        autoExport: false,
        exportSettingsJson: exportSettings
          ? JSON.stringify(exportSettings)
          : null,
      };
      if (useCaptured) return configuration;
      return platformConfiguration(
        configuration,
        custom.platformConfigurations
          ? parsePlatformConfigurations(
              custom.platformConfigurations,
              exportSettings,
            )
          : storedPlatformConfigurations(),
        platform,
      );
    }
    const configuration = await prisma.buildConfiguration.findUnique({
      where: { id: input.configurationId! },
      include: { source: { include: { project: true } } },
    });
    if (
      !configuration ||
      configuration.source.project.repositoryId !== repositoryId
    ) {
      throw new Error("Build configuration is not available for this worktree");
    }
    return useCaptured
      ? configuration
      : platformConfiguration(
          configuration,
          storedPlatformConfigurations(
            configuration.platformConfigurationsJson,
          ),
          platform,
        );
  }

  private async requireWorktree(
    worktreeId: string,
    capability: string,
    capabilityError = "Agent must be updated to use Xcode builds",
  ) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id: worktreeId },
      include: {
        codebase: { include: { agent: true, repository: true } },
      },
    });
    if (
      !worktree ||
      worktree.missingAt ||
      worktree.availability !== "AVAILABLE"
    ) {
      throw new Error("Worktree is unavailable");
    }
    if (!online(worktree.codebase.agent)) throw new Error("Agent is offline");
    if (!capabilities(worktree.codebase.agent).includes(capability)) {
      throw new Error(capabilityError);
    }
    return worktree;
  }

  private identity(
    worktree: Awaited<ReturnType<BuildsService["requireWorktree"]>>,
  ) {
    return {
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      branch: worktree.branch,
      folder: worktree.folder,
      gitDirectory: worktree.gitDirectory,
      expectedOrigin: worktree.codebase.repository.canonicalOrigin,
      headSha: worktree.headSha,
      baseBranch:
        worktree.baseBranchOverride ?? worktree.codebase.defaultBranch ?? null,
    };
  }

  async validateAutomaticBuildSettings(settings: AutomaticBuildSettings) {
    automaticBuildDestination(settings);
    const android = settings.platform === "ANDROID";
    const worktree = await this.requireWorktree(
      settings.worktreeId,
      android ? ANDROID_BUILD_JOB_KIND : IOS_BUILD_JOB_KIND,
      "The selected automatic build platform is unavailable on this agent",
    );
    requireAutomaticBuildAgent(worktree.codebase.agent);
    if (android) {
      const prisma = await getPrismaClient();
      const configuration = await prisma.androidBuildConfiguration.findFirst({
        where: {
          id: settings.configurationId,
          project: {
            repositoryId: worktree.codebase.repositoryId,
            type: "ANDROID_APP",
          },
        },
        select: { id: true },
      });
      if (!configuration)
        throw new Error(
          "Android build configuration is unavailable for this repository",
        );
    } else {
      requirePlatformAgent(worktree.codebase.agent, settings.platform);
      const configuration = await this.resolveConfiguration(
        settings,
        worktree.codebase.repositoryId,
        settings.platform,
      );
      requireXcodeAgent(
        worktree.codebase.agent,
        configuredXcode(configuration.advancedSettingsJson),
      );
    }
    return worktree;
  }

  async startAutomaticBuild(
    settings: AutomaticBuildSettings,
    revision: AutomaticBuildRevision,
  ) {
    const destination = automaticBuildDestination(settings);
    const input = {
      worktreeId: settings.worktreeId,
      configurationId: settings.configurationId,
      requestId: `auto-build:${stableDigest([revision.generation, revision.headSha, revision.queuedBuildCount])}`,
    };
    if (settings.platform === "ANDROID") {
      return this.startAndroidBuild(input, undefined, revision);
    }
    return this.startBuild({
      ...input,
      destination,
      action: "BUILD",
      automaticBuild: revision,
    });
  }

  async resumeAutomaticBuild({ id }: { id: string }) {
    const prisma = await getPrismaClient();
    const submission = await prisma.$transaction(async (transaction) => {
      const build = await transaction.build.findFirst({
        where: {
          id,
          ...activeAutomaticBuild,
          jobId: null,
          queuePayloadJson: { not: null },
        },
        include: {
          worktree: { include: { codebase: { include: { agent: true } } } },
        },
      });
      if (!build?.queuePayloadJson) return;
      const payload = objectValue(
        JSON.parse(build.queuePayloadJson),
        "automatic build payload",
      );
      const kind =
        build.destinationType === "HOST"
          ? ANDROID_BUILD_JOB_KIND
          : IOS_BUILD_JOB_KIND;
      // The captured ID survives deletion of the worktree and its foreign key.
      if (build.agentId && typeof payload.worktreeId === "string") {
        const job = await transaction.agentJob.findUnique({
          where: {
            agentId_idempotencyKey: {
              agentId: build.agentId,
              idempotencyKey: buildJobKey(
                kind,
                build.requestId,
                payload.worktreeId,
              ),
            },
          },
        });
        if (job) return { state: "existing" as const, job };
      }

      const { worktree } = build;
      if (
        !worktree ||
        !build.agentId ||
        !build.codebaseId ||
        worktree.missingAt ||
        worktree.availability !== "AVAILABLE" ||
        worktree.branch !== payload.branch ||
        worktree.headSha !== payload.headSha ||
        worktree.hasStagedChanges ||
        worktree.hasUnstagedChanges ||
        worktree.rebaseInProgress ||
        worktree.hasConflicts ||
        (capabilities(worktree.codebase.agent).includes(
          AUTO_BUILD_READINESS_CAPABILITY,
        ) &&
          !worktree.cleanForAutoBuild)
      ) {
        await transaction.build.update({
          where: { id },
          data: {
            status: "CANCELLED",
            errorCode: AUTO_BUILD_CHECKOUT_CHANGED,
            error:
              "The checkout changed before the automatic build was submitted",
            queuePayloadJson: null,
            finishedAt: new Date(),
          },
        });
        return { state: "skipped" as const };
      }
      const { agent } = worktree.codebase;
      if (!online(agent)) throw new Error("Agent is offline");
      if (!capabilities(agent).includes(kind))
        throw new Error(
          "The selected automatic build platform is unavailable on this agent",
        );
      requireAutomaticBuildAgent(agent, "resume");
      return {
        state: "ready" as const,
        input: {
          id,
          requestId: build.requestId,
          worktreeId: worktree.id,
          codebaseId: build.codebaseId,
          agentId: build.agentId,
          kind,
          payload,
        } as const,
      };
    });
    if (!submission) return;
    if (submission.state === "ready") return this.queueBuild(submission.input);
    if (submission.state === "existing")
      return this.attachBuildJob(id, submission.job);
    this.publish(id);
    return { id };
  }

  private async persistBuild(
    data: Prisma.BuildUncheckedCreateInput,
    revision?: AutomaticBuildRevision,
  ) {
    const prisma = await getPrismaClient();
    if (!revision) return prisma.build.create({ data });
    return prisma.$transaction(async (transaction) => {
      const rule = await transaction.worktreeAutoBuild.findFirst({
        where: {
          worktreeId: data.worktreeId!,
          generation: revision.generation,
          queuedBuildCount: revision.queuedBuildCount,
          worktree: {
            branch: revision.branch,
            headSha: revision.headSha,
            missingAt: null,
            availability: "AVAILABLE",
            cleanForAutoBuild: true,
            hasStagedChanges: false,
            hasUnstagedChanges: false,
            rebaseInProgress: false,
            hasConflicts: false,
            builds: { none: activeAutomaticBuild },
          },
        },
        select: {
          worktreeId: true,
          worktree: { select: { lastCheckedAt: true } },
        },
      });
      if (!rule?.worktree.lastCheckedAt)
        throw new Error("The worktree or its automatic build settings changed");

      const build = await transaction.build.create({ data });
      await transaction.worktreeAutoBuild.update({
        where: { worktreeId: rule.worktreeId },
        data: {
          queuedBuildCount: { increment: 1 },
          lastHandledHeadSha: revision.headSha,
          lastQueuedHeadSha: revision.headSha,
          lastQueuedObservationAt: rule.worktree.lastCheckedAt,
          lastQueuedBuildId: build.id,
          lastError: null,
        },
      });
      return build;
    });
  }

  private async ensureProject(codebaseId: string) {
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id: codebaseId },
      select: { repositoryId: true },
    });
    if (!codebase) throw new Error("Codebase not found");
    return prisma.codebaseProject.upsert({
      where: {
        repositoryId_type: {
          repositoryId: codebase.repositoryId,
          type: "IOS_APP",
        },
      },
      create: {
        id: randomUUID(),
        repositoryId: codebase.repositoryId,
        type: "IOS_APP",
      },
      update: {},
    });
  }

  async project(codebaseId: string) {
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id: codebaseId },
      include: { repository: true },
    });
    if (!codebase) return null;
    const project = await prisma.codebaseProject.findUnique({
      where: {
        repositoryId_type: {
          repositoryId: codebase.repositoryId,
          type: "IOS_APP",
        },
      },
      include: {
        configurations: {
          orderBy: { name: "asc" },
          include: {
            source: {
              include: {
                observations: {
                  where: { codebaseId },
                  orderBy: { lastParseAttemptAt: "desc" },
                },
              },
            },
          },
        },
      },
    });
    const allowed = await prisma.codebaseRepositoryBuildScript.findMany({
      where: {
        repositoryId: codebase.repositoryId,
        script: { deletedAt: null },
      },
      orderBy: [{ position: "asc" }, { script: { name: "asc" } }],
      include: { script: true },
    });
    if (!project) return null;
    const configurations = project.configurations.map((configuration) => {
      const suffix = xcodeScope(
        configuredXcode(configuration.advancedSettingsJson),
      );
      const source = configuration.source;
      const latest = source.observations.find(({ scopeKey }) =>
        suffix ? scopeKey.endsWith(suffix) : !scopeKey.includes(":xcode:"),
      );
      return {
        ...configuration,
        source: { ...source, observations: latest ? [latest] : [] },
      };
    });
    return {
      ...project,
      configurations,
      repository: codebase.repository,
      allowedScripts: allowed,
    };
  }

  async createProject(codebaseId: string) {
    const project = await this.ensureProject(codebaseId);
    this.publishRepository(project.repositoryId);
    return this.project(codebaseId);
  }

  async updateProject(id: string, defaultDestinationType: string) {
    if (
      defaultDestinationType !== "SIMULATOR" &&
      defaultDestinationType !== "PHYSICAL_DEVICE"
    ) {
      throw new Error(
        "Default destination type must be SIMULATOR or PHYSICAL_DEVICE",
      );
    }
    const prisma = await getPrismaClient();
    const project = await prisma.codebaseProject.update({
      where: { id, type: "IOS_APP" },
      data: { defaultDestinationType },
    });
    this.publishRepository(project.repositoryId);
    return this.repositoryProject(project.repositoryId);
  }

  async projectForWorktree(worktreeId: string) {
    const prisma = await getPrismaClient();
    const worktree = await prisma.worktree.findUnique({
      where: { id: worktreeId },
      select: { codebaseId: true },
    });
    return worktree ? this.project(worktree.codebaseId) : null;
  }

  async saveConfiguration(input: SaveBuildConfigurationInput) {
    const project = await this.ensureProject(input.codebaseId);
    const source = parseBuildSource({
      kind: input.sourceKind,
      relativePath: input.sourcePath,
    });
    const name = cleanName(input.name, "Configuration name");
    const scheme = cleanName(input.scheme, "Scheme", 256);
    const buildConfiguration = cleanName(
      input.buildConfiguration,
      "Xcode configuration",
      256,
    );
    if (!BUILD_ACTIONS.includes(input.defaultAction)) {
      throw new Error("Build action is invalid");
    }
    const iconKey = buildIconKey(input.iconKey);
    const advanced = parseBuildAdvancedSettings(
      input.advancedSettings ?? DEFAULT_BUILD_ADVANCED_SETTINGS,
    );
    const autoExport = input.autoExport === true;
    if (autoExport && input.defaultAction !== "ARCHIVE") {
      throw new Error(
        "Auto Export is available only for Archive configurations",
      );
    }
    const exportSettings = input.exportSettings
      ? parseBuildExportSettings(input.exportSettings)
      : null;
    if (autoExport && !exportSettings) {
      throw new Error("Auto Export settings are required");
    }
    const prisma = await getPrismaClient();
    const existing = input.id
      ? await prisma.buildConfiguration.findUnique({ where: { id: input.id } })
      : null;
    if (input.id && (!existing || existing.projectId !== project.id)) {
      throw new Error("Build configuration not found");
    }
    const platformConfigurations =
      input.platformConfigurations == null
        ? null
        : parsePlatformConfigurations(
            input.platformConfigurations,
            exportSettings,
          );
    const sharedSettings = {
      source,
      sourceId: existing?.sourceId ?? null,
      scheme,
      buildConfiguration,
      defaultAction: input.defaultAction,
      advancedSettingsJson: JSON.stringify(advanced),
      autoExport,
      exportSettingsJson: exportSettings
        ? JSON.stringify(exportSettings)
        : null,
    };
    const effectiveProfiles =
      platformConfigurations ??
      storedPlatformConfigurations(existing?.platformConfigurationsJson);
    for (const { platform } of effectiveProfiles) {
      const effective = platformConfiguration(
        sharedSettings,
        effectiveProfiles,
        platform,
      );
      if (!effective.autoExport) continue;
      if (effective.defaultAction !== "ARCHIVE") {
        throw new Error(
          `Auto Export requires the Archive action for ${platform}`,
        );
      }
      buildPlatformExportSettings(
        platform,
        parseJson(effective.exportSettingsJson),
      );
    }
    const savedSource = await prisma.buildSource.upsert({
      where: {
        projectId_relativePath: {
          projectId: project.id,
          relativePath: source.relativePath,
        },
      },
      create: {
        id: randomUUID(),
        projectId: project.id,
        kind: source.kind,
        relativePath: source.relativePath,
      },
      update: { kind: source.kind },
    });
    const id = existing?.id ?? randomUUID();
    const saved = await prisma.buildConfiguration.upsert({
      where: { id },
      create: {
        id,
        projectId: project.id,
        sourceId: savedSource.id,
        name,
        iconKey,
        scheme,
        buildConfiguration,
        defaultAction: input.defaultAction,
        advancedSettingsJson: JSON.stringify(advanced),
        autoExport,
        exportSettingsJson: exportSettings
          ? JSON.stringify(exportSettings)
          : null,
        ...(platformConfigurations && {
          platformConfigurationsJson: JSON.stringify(platformConfigurations),
        }),
      },
      update: {
        sourceId: savedSource.id,
        name,
        iconKey,
        scheme,
        buildConfiguration,
        defaultAction: input.defaultAction,
        advancedSettingsJson: JSON.stringify(advanced),
        autoExport,
        exportSettingsJson: exportSettings
          ? JSON.stringify(exportSettings)
          : null,
        ...(platformConfigurations && {
          platformConfigurationsJson: JSON.stringify(platformConfigurations),
        }),
      },
      include: { source: true },
    });
    this.publishRepository(project.repositoryId);
    return saved;
  }

  async deleteConfiguration(id: string): Promise<boolean> {
    const prisma = await getPrismaClient();
    const configuration = await this.configuration(id);
    const active = await prisma.build.findFirst({
      where: { configurationId: id, status: { in: ACTIVE_BUILD_STATUSES } },
    });
    if (active) throw new Error("Configuration has an active build");
    const removed = await prisma.buildConfiguration.deleteMany({
      where: { id },
    });
    if (configuration)
      this.publishRepository(configuration.project.repositoryId);
    return removed.count === 1;
  }

  async scripts() {
    const prisma = await getPrismaClient();
    return prisma.buildScript.findMany({
      where: { deletedAt: null },
      orderBy: { name: "asc" },
    });
  }

  async saveScript(input: SaveBuildScriptInput) {
    const name = cleanName(input.name, "Script name");
    const preBuildScript = input.preBuildScript?.trim() || null;
    const postBuildScript = input.postBuildScript?.trim() || null;
    if (!preBuildScript && !postBuildScript) {
      throw new Error("A pre-build or post-build script is required");
    }
    const timeoutSeconds = input.timeoutSeconds ?? 300;
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > 3_600
    ) {
      throw new Error("Script timeout must be between 1 and 3600 seconds");
    }
    if (!BUILD_SCRIPT_FAILURE_BEHAVIORS.includes(input.failureBehavior)) {
      throw new Error("Script failure behavior is invalid");
    }
    if (
      input.lockScope != null &&
      !BUILD_SCRIPT_LOCK_SCOPES.includes(input.lockScope)
    ) {
      throw new Error("Script lock scope is invalid");
    }
    const prisma = await getPrismaClient();
    const id = input.id ?? randomUUID();
    const iconKey = buildIconKey(input.iconKey);
    const repositoryIds =
      input.repositoryIds == null ? null : [...new Set(input.repositoryIds)];
    const { script, changedRepositories } = await prisma.$transaction(
      async (tx) => {
        const previous = repositoryIds
          ? await tx.codebaseRepositoryBuildScript.findMany({
              where: { scriptId: id },
              select: { repositoryId: true },
            })
          : [];
        if (repositoryIds) {
          const count = await tx.codebaseRepository.count({
            where: { id: { in: repositoryIds } },
          });
          if (count !== repositoryIds.length)
            throw new Error("Repository not found");
        }
        const values = {
          name,
          preBuildScript,
          postBuildScript,
          enabledByDefault: input.enabledByDefault,
          timeoutSeconds,
          failureBehavior: input.failureBehavior,
          ...(input.lockScope == null ? {} : { lockScope: input.lockScope }),
          ...(input.iconKey !== undefined ? { iconKey } : {}),
        };
        const saved = await tx.buildScript.upsert({
          where: { id },
          create: { id, ...values },
          update: { ...values, deletedAt: null },
        });
        if (repositoryIds) {
          await tx.codebaseRepositoryBuildScript.deleteMany({
            where: { scriptId: id, repositoryId: { notIn: repositoryIds } },
          });
          for (const repositoryId of repositoryIds) {
            const existing = await tx.codebaseRepositoryBuildScript.findUnique({
              where: { repositoryId_scriptId: { repositoryId, scriptId: id } },
            });
            if (existing) continue;
            const last = await tx.codebaseRepositoryBuildScript.aggregate({
              where: { repositoryId },
              _max: { position: true },
            });
            await tx.codebaseRepositoryBuildScript.create({
              data: {
                repositoryId,
                scriptId: id,
                position: (last._max.position ?? -1) + 1,
              },
            });
          }
        }
        return {
          script: saved,
          changedRepositories: new Set([
            ...previous.map((row) => row.repositoryId),
            ...(repositoryIds ?? []),
          ]),
        };
      },
    );
    agentEventBus.publish(BUILD_SCRIPTS_CHANGED_TOPIC, {
      buildScriptsChanged: true,
    });
    for (const repositoryId of changedRepositories)
      this.publishRepository(repositoryId);
    return script;
  }

  async deleteScript(id: string): Promise<boolean> {
    const prisma = await getPrismaClient();
    const removed = await prisma.buildScript.updateMany({
      where: { id, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    await prisma.codebaseRepositoryBuildScript.deleteMany({
      where: { scriptId: id },
    });
    if (removed.count)
      agentEventBus.publish(BUILD_SCRIPTS_CHANGED_TOPIC, {
        buildScriptsChanged: true,
      });
    return removed.count === 1;
  }

  async setAllowedScripts(codebaseId: string, scriptIds: string[]) {
    const prisma = await getPrismaClient();
    const codebase = await prisma.codebase.findUnique({
      where: { id: codebaseId },
    });
    if (!codebase) throw new Error("Codebase not found");
    const unique = [...new Set(scriptIds)];
    const scripts = await prisma.buildScript.findMany({
      where: { id: { in: unique }, deletedAt: null },
    });
    if (scripts.length !== unique.length)
      throw new Error("Build script not found");
    await prisma.$transaction(async (transaction) => {
      await transaction.codebaseRepositoryBuildScript.deleteMany({
        where: { repositoryId: codebase.repositoryId },
      });
      if (unique.length) {
        await transaction.codebaseRepositoryBuildScript.createMany({
          data: unique.map((scriptId, position) => ({
            repositoryId: codebase.repositoryId,
            scriptId,
            position,
          })),
        });
      }
    });
    this.publishRepository(codebase.repositoryId);
    agentEventBus.publish(BUILD_SCRIPTS_CHANGED_TOPIC, {
      buildScriptsChanged: true,
    });
    return this.project(codebaseId);
  }

  private async waitForJob(jobId: string, timeoutMs = 120_000) {
    const events = agentEventBus.iterate(agentJobChangedTopic(jobId));
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        const job = await this.agentControl.getJob(jobId);
        if (!job) throw new Error("Agent job disappeared");
        if (FINAL_JOB_STATUSES.has(job.status)) return job;
        await Promise.race([
          events.next(),
          new Promise((resolve) =>
            setTimeout(resolve, Math.max(1, deadline - Date.now())),
          ),
        ]);
      }
      await this.agentControl.cancelJob(jobId);
      throw new Error("Agent did not respond in time");
    } finally {
      await events.return?.();
    }
  }

  private result(job: {
    status: string;
    resultJson: string | null;
    error: string | null;
  }) {
    if (job.status !== "SUCCEEDED") {
      throw new Error(job.error || "Agent operation failed");
    }
    return objectValue(parseJson(job.resultJson, {}), "agent result");
  }

  private async androidSourceOperation(
    worktreeId: string,
    requestId: string,
    projectPath?: string,
  ) {
    const kind =
      projectPath == null
        ? ANDROID_SOURCE_DISCOVER_JOB_KIND
        : ANDROID_SOURCE_INSPECT_JOB_KIND;
    const worktree = await this.requireWorktree(
      worktreeId,
      kind,
      "Android Gradle discovery is unavailable on this agent",
    );
    const prisma = await getPrismaClient();
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId,
      kind,
      payload: {
        ...this.identity(worktree),
        ...(projectPath == null ? {} : { projectPath }),
      },
      idempotencyKey: `${kind}:${worktreeId}:${cleanName(requestId, "Request ID", 200)}`,
      timeoutSeconds: 120,
      visibility: "SYSTEM",
    });
    try {
      return this.result(await this.waitForJob(job.id));
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async discoverAndroidSources(worktreeId: string, requestId: string) {
    const result = await this.androidSourceOperation(worktreeId, requestId);
    return stringArray(result.sources);
  }

  async inspectAndroidSource(
    worktreeId: string,
    projectPath: string,
    requestId: string,
  ) {
    const { projectPath: normalized } = parseAndroidBuildSettings({
      projectPath,
      module: ":",
      variant: "debug",
    });
    const result = await this.androidSourceOperation(
      worktreeId,
      requestId,
      normalized,
    );
    if (!Array.isArray(result.modules)) return [];
    return result.modules.map((entry) => {
      const gradleModule = objectValue(entry, "Gradle module");
      const variants = stringArray(gradleModule.variants).map(
        (variant) =>
          parseAndroidBuildSettings({
            projectPath: normalized,
            module: gradleModule.module,
            variant,
          }).variant,
      );
      const validated = parseAndroidBuildSettings({
        projectPath: normalized,
        module: gradleModule.module,
        variant: "debug",
      });
      return { module: validated.module, variants };
    });
  }

  async discoverXcodes(
    worktreeId: string,
    requestId: string,
  ): Promise<XcodeInstallation[]> {
    const result = await this.discoverOnMac(
      worktreeId,
      requestId,
      IOS_XCODES_INSPECT_JOB_KIND,
    );
    if (!Array.isArray(result.xcodes))
      throw new Error("Invalid Xcode discovery result");
    return result.xcodes.map((item: unknown) => {
      const { isDefault } = objectValue(item, "Xcode installation");
      if (typeof isDefault !== "boolean") {
        throw new Error("Invalid Xcode installation reported by the agent");
      }
      return { ...parseXcodeIdentity(item), isDefault };
    });
  }

  async resolveXcode(worktreeId: string, developerDir: string | null) {
    const result = await this.discoverOnMac(
      worktreeId,
      randomUUID(),
      IOS_XCODES_INSPECT_JOB_KIND,
      parseXcodeDeveloperDir(developerDir),
    );
    return parseXcodeIdentity(result.xcode);
  }

  async discoverSources(worktreeId: string, requestId: string) {
    const result = await this.discoverOnMac(
      worktreeId,
      requestId,
      IOS_SOURCE_DISCOVER_JOB_KIND,
    );
    return Array.isArray(result.sources) ? result.sources : [];
  }

  private async discoverOnMac(
    worktreeId: string,
    requestId: string,
    kind:
      typeof IOS_SOURCE_DISCOVER_JOB_KIND | typeof IOS_XCODES_INSPECT_JOB_KIND,
    xcodeDeveloperDir?: string | null,
  ) {
    const worktree = await this.requireWorktree(
      worktreeId,
      kind,
      kind === IOS_XCODES_INSPECT_JOB_KIND
        ? "Update the build agent to discover Xcode installations"
        : undefined,
    );
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind,
      payload: {
        ...this.identity(worktree),
        ...(xcodeDeveloperDir !== undefined && { xcodeDeveloperDir }),
      },
      idempotencyKey: `${kind.replaceAll(".", ":")}:${cleanName(requestId, "Request ID", 200)}:${worktree.id}`,
      timeoutSeconds: 60,
      visibility: "SYSTEM",
    });
    try {
      return this.result(await this.waitForJob(job.id));
    } finally {
      const prisma = await getPrismaClient();
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async reparse(
    configurationId: string,
    worktreeId: string,
    requestId: string,
  ) {
    const worktree = await this.requireWorktree(
      worktreeId,
      IOS_SOURCE_PARSE_JOB_KIND,
    );
    const prisma = await getPrismaClient();
    const configuration = await prisma.buildConfiguration.findUnique({
      where: { id: configurationId },
      include: { source: { include: { project: true } } },
    });
    if (
      !configuration ||
      configuration.source.project.repositoryId !==
        worktree.codebase.repositoryId
    ) {
      throw new Error("Build configuration is not available for this worktree");
    }
    const xcodeDeveloperDir = configuredXcode(
      configuration.advancedSettingsJson,
    );
    requireXcodeAgent(worktree.codebase.agent, xcodeDeveloperDir);
    const scopeKey = `worktree:${worktree.id}${xcodeScope(xcodeDeveloperDir)}`;
    const existing = await prisma.buildSourceObservation.findUnique({
      where: {
        sourceId_scopeKey: { sourceId: configuration.sourceId, scopeKey },
      },
    });
    const attempt = new Date();
    await prisma.buildSourceObservation.upsert({
      where: {
        sourceId_scopeKey: { sourceId: configuration.sourceId, scopeKey },
      },
      create: {
        id: randomUUID(),
        sourceId: configuration.sourceId,
        scopeKey,
        codebaseId: worktree.codebaseId,
        worktreeId: worktree.id,
        status: "PARSING",
        lastParseAttemptAt: attempt,
      },
      update: { status: "PARSING", error: null, lastParseAttemptAt: attempt },
    });
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: IOS_SOURCE_PARSE_JOB_KIND,
      payload: {
        ...this.identity(worktree),
        source: {
          kind: configuration.source.kind,
          relativePath: configuration.source.relativePath,
        },
        scheme: configuration.scheme,
        ...(xcodeDeveloperDir && { xcodeDeveloperDir }),
      },
      idempotencyKey: `ios:source:parse:${requestId}:${configuration.id}:${worktree.id}${xcodeScope(xcodeDeveloperDir)}`,
      timeoutSeconds: BUILD_SOURCE_PARSE_JOB_TIMEOUT_SECONDS,
      visibility: "SYSTEM",
    });
    try {
      const result = this.result(
        await this.waitForJob(job.id, BUILD_SOURCE_PARSE_WAIT_MS),
      );
      const schemes = stringArray(result.schemes);
      const configurations = stringArray(result.configurations);
      const valid =
        schemes.includes(configuration.scheme) &&
        configurations.includes(configuration.buildConfiguration);
      return prisma.buildSourceObservation.update({
        where: {
          sourceId_scopeKey: { sourceId: configuration.sourceId, scopeKey },
        },
        data: {
          status: valid ? "VALID" : "INVALID",
          schemesJson: JSON.stringify(schemes),
          configurationsJson: JSON.stringify(configurations),
          testPlansJson: JSON.stringify(stringArray(result.testPlans)),
          error: valid
            ? null
            : "The saved scheme or configuration is no longer available",
          stale: false,
          headSha:
            typeof result.headSha === "string"
              ? result.headSha
              : worktree.headSha,
          xcodeVersion:
            typeof result.xcodeVersion === "string"
              ? result.xcodeVersion
              : null,
          lastParsedAt: new Date(),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return prisma.buildSourceObservation.update({
        where: {
          sourceId_scopeKey: { sourceId: configuration.sourceId, scopeKey },
        },
        data: {
          status: "ERROR",
          error: message,
          stale: Boolean(existing?.lastParsedAt),
        },
      });
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async inspectSource(input: {
    worktreeId: string;
    xcodeDeveloperDir?: string | null;
    sourceKind: BuildSourceKind;
    sourcePath: string;
    scheme?: string | null;
    configuration?: string | null;
    platform?: BuildPlatform | null;
    requestId: string;
  }) {
    const worktree = await this.requireWorktree(
      input.worktreeId,
      IOS_SOURCE_PARSE_JOB_KIND,
    );
    const source = parseBuildSource({
      kind: input.sourceKind,
      relativePath: input.sourcePath,
    });
    const xcodeDeveloperDir = parseXcodeDeveloperDir(input.xcodeDeveloperDir);
    requireXcodeAgent(worktree.codebase.agent, xcodeDeveloperDir);
    if (input.platform) {
      requirePlatformAgent(
        worktree.codebase.agent,
        requireBuildPlatform(input.platform),
      );
    }
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: IOS_SOURCE_PARSE_JOB_KIND,
      payload: {
        ...this.identity(worktree),
        source,
        scheme: input.scheme?.trim() || null,
        configuration: input.configuration?.trim() || null,
        ...(xcodeDeveloperDir && { xcodeDeveloperDir }),
        ...(input.platform ? { platform: input.platform } : {}),
      },
      idempotencyKey: `ios:source:inspect:${input.requestId}:${worktree.id}:${source.relativePath}:${input.scheme ?? ""}:${input.configuration ?? ""}:${input.platform ?? ""}${xcodeScope(xcodeDeveloperDir)}`,
      timeoutSeconds: BUILD_SOURCE_PARSE_JOB_TIMEOUT_SECONDS,
      visibility: "SYSTEM",
    });
    try {
      const result = this.result(
        await this.waitForJob(job.id, BUILD_SOURCE_PARSE_WAIT_MS),
      );
      return {
        source,
        schemes: stringArray(result.schemes),
        configurations: stringArray(result.configurations),
        testPlans: stringArray(result.testPlans),
        signingRequirements: signingRequirements(result.signingRequirements),
        platforms: Array.isArray(result.platforms)
          ? BUILD_PLATFORMS.filter((platform) =>
              (result.platforms as unknown[]).includes(platform),
            )
          : null,
        headSha:
          typeof result.headSha === "string"
            ? result.headSha
            : worktree.headSha,
        xcodeVersion:
          typeof result.xcodeVersion === "string" ? result.xcodeVersion : null,
      };
    } finally {
      const prisma = await getPrismaClient();
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async destinations(input: {
    worktreeId: string;
    xcodeDeveloperDir?: string | null;
    configurationId?: string | null;
    customConfiguration?: CustomBuildConfigurationInput | null;
    action?: BuildAction | null;
    platform?: BuildPlatform | null;
    requestId: string;
  }) {
    const worktree = await this.requireWorktree(
      input.worktreeId,
      IOS_DESTINATIONS_JOB_KIND,
    );
    const prisma = await getPrismaClient();
    const platform = requireBuildPlatform(input.platform ?? "IOS");
    requirePlatformAgent(worktree.codebase.agent, platform);
    const supportsPlatforms = capabilities(worktree.codebase.agent).includes(
      XCODE_MULTIPLATFORM_BUILD_CAPABILITY,
    );
    const configuration = await this.resolveConfiguration(
      input,
      worktree.codebase.repositoryId,
      platform,
    );
    const xcodeDeveloperDir =
      input.xcodeDeveloperDir === undefined
        ? configuredXcode(configuration.advancedSettingsJson)
        : parseXcodeDeveloperDir(input.xcodeDeveloperDir);
    requireXcodeAgent(worktree.codebase.agent, xcodeDeveloperDir);
    const action = input.action ?? (configuration.defaultAction as BuildAction);
    if (!BUILD_ACTIONS.includes(action))
      throw new Error("Build action is invalid");
    if (!supportsPlatforms && action === "ARCHIVE") {
      return genericBuildDestinations(action);
    }
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: IOS_DESTINATIONS_JOB_KIND,
      payload: {
        ...this.identity(worktree),
        source: {
          kind: configuration.source.kind,
          relativePath: configuration.source.relativePath,
        },
        scheme: configuration.scheme,
        configuration: configuration.buildConfiguration,
        action,
        ...(xcodeDeveloperDir && { xcodeDeveloperDir }),
        ...(supportsPlatforms ? { platform } : {}),
      },
      idempotencyKey: `ios:destinations:${input.requestId}:${configuration.id}:${worktree.id}:${action}:${platform}${xcodeScope(xcodeDeveloperDir)}`,
      timeoutSeconds: 120,
      visibility: "SYSTEM",
    });
    try {
      const result = this.result(await this.waitForJob(job.id));
      return (Array.isArray(result.destinations) ? result.destinations : [])
        .map(parseBuildDestination)
        .filter(
          (destination) => buildDestinationPlatform(destination) === platform,
        );
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  /**
   * Lists the teams, certificates, and profiles installed on the build's agent,
   * along with the bundles inside the archive that manual signing must map.
   */
  async signingOptionsForBuild(buildId: string) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { id: buildId },
      include: { artifacts: true },
    });
    const archive = build?.artifacts.find(
      (artifact) => artifact.kind === "ARCHIVE",
    );
    if (!build || build.status !== "SUCCEEDED" || !build.worktreeId) {
      throw new Error("A successful archive build is required");
    }
    if (!archive) throw new Error("Build does not contain an archive");
    const worktree = await this.requireWorktree(
      build.worktreeId,
      IOS_SIGNING_INSPECT_JOB_KIND,
    );
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: IOS_SIGNING_INSPECT_JOB_KIND,
      payload: {
        buildId: build.id,
        codebaseId: worktree.codebaseId,
        artifactDirectory: build.artifactDirectory,
        archiveRelativePath: archive.relativePath,
      },
      idempotencyKey: `ios:signing:${build.id}:${archive.id}`,
      timeoutSeconds: 120,
      visibility: "SYSTEM",
    });
    try {
      const result = this.result(await this.waitForJob(job.id));
      return {
        teams: Array.isArray(result.teams) ? result.teams : [],
        identities: Array.isArray(result.identities) ? result.identities : [],
        profiles: Array.isArray(result.profiles) ? result.profiles : [],
        bundles: Array.isArray(result.bundles) ? result.bundles : [],
      };
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async runAgentsForBuild(buildId: string) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { id: buildId },
      include: { artifacts: true, agent: true, worktree: true },
    });
    const android = build && storedBuildPlatform(build) === "ANDROID";
    const artifact = build?.artifacts.find(
      (entry) => entry.kind === (android ? "APK" : "RUNNABLE_APP"),
    );
    if (!build || build.status !== "SUCCEEDED" || !artifact || !build.agentId) {
      throw new Error("A successful runnable build is required");
    }
    const metadata = objectValue(
      parseJson(artifact.metadataJson, {}),
      "runnable metadata",
    );
    const platform = storedBuildPlatform(build);
    if (!platform)
      throw new Error("The runnable build platform is unavailable");
    const artifactArchitectures = new Set(
      stringArray(metadata.architectures).map(normalizeArchitecture),
    );
    const cached = await cachedArtifact(build.id, artifact.id);
    const sourceCapabilities = build.agent ? capabilities(build.agent) : [];
    const agents = await prisma.agent.findMany({ orderBy: { name: "asc" } });
    return agents
      .map((agent) => {
        const isBuildAgent = agent.id === build.agentId;
        let unavailableReason: string | null = null;
        if (android) {
          const agentCapabilities = capabilities(agent);
          if (!online(agent)) unavailableReason = "OFFLINE";
          else if (
            !agentCapabilities.includes(ANDROID_RUN_DESTINATIONS_JOB_KIND) ||
            !agentCapabilities.includes(
              isBuildAgent
                ? ANDROID_DEPLOY_JOB_KIND
                : ANDROID_REMOTE_DEPLOY_JOB_KIND,
            )
          ) {
            unavailableReason = "ANDROID_TOOLS_UNAVAILABLE";
          } else if (
            !isBuildAgent &&
            !cached &&
            (!build.agent ||
              !online(build.agent) ||
              !sourceCapabilities.includes(
                ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
              ))
          ) {
            unavailableReason = "BUILD_AGENT_UNAVAILABLE";
          }
        } else if (!agent.osVersion.toLocaleLowerCase().startsWith("macos")) {
          unavailableReason = "NOT_MACOS";
        } else if (!online(agent)) {
          unavailableReason = "OFFLINE";
        } else if (build.destinationType === "LOCAL_MAC" && !isBuildAgent) {
          unavailableReason = "LOCAL_MAC_ONLY";
        } else if (
          platform !== "IOS" &&
          !capabilities(agent).includes(XCODE_MULTIPLATFORM_BUILD_CAPABILITY)
        ) {
          unavailableReason = "AGENT_UPDATE_REQUIRED";
        } else if (isBuildAgent) {
          if (
            !capabilities(agent).includes(IOS_RUN_DESTINATIONS_JOB_KIND) ||
            !capabilities(agent).includes(IOS_DEPLOY_JOB_KIND)
          ) {
            unavailableReason = "AGENT_UPDATE_REQUIRED";
          }
        } else if (
          !capabilities(agent).includes(IOS_AGENT_RUN_DESTINATIONS_JOB_KIND) ||
          !capabilities(agent).includes(IOS_REMOTE_DEPLOY_JOB_KIND)
        ) {
          unavailableReason = "AGENT_UPDATE_REQUIRED";
        } else if (
          !cached &&
          (!build.agent ||
            !online(build.agent) ||
            !sourceCapabilities.includes(IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND))
        ) {
          unavailableReason = "BUILD_AGENT_UNAVAILABLE";
        } else if (
          build.destinationType === "SIMULATOR" &&
          artifactArchitectures.size > 0 &&
          !artifactArchitectures.has(normalizeArchitecture(agent.architecture))
        ) {
          unavailableReason = "INCOMPATIBLE_ARCHITECTURE";
        }
        return {
          agent,
          isBuildAgent,
          available: unavailableReason === null,
          unavailableReason,
        };
      })
      .sort(
        (left, right) =>
          Number(right.isBuildAgent) - Number(left.isBuildAgent) ||
          left.agent.name.localeCompare(right.agent.name),
      );
  }

  async destinationsForBuild(
    buildId: string,
    requestId: string,
    targetAgentId?: string | null,
  ) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { id: buildId },
      include: { artifacts: true },
    });
    if (build && storedBuildPlatform(build) === "ANDROID") {
      const agentId = targetAgentId ?? build.agentId;
      if (!agentId) throw new Error("Build agent is unavailable");
      const option = (await this.runAgentsForBuild(buildId)).find(
        (entry) => entry.agent.id === agentId,
      );
      if (!option?.available)
        throw new Error("The selected Android run agent is unavailable");
      const job = await this.agentControl.createJob({
        agentId,
        kind: ANDROID_RUN_DESTINATIONS_JOB_KIND,
        payload: {},
        idempotencyKey: `android:destinations:${cleanName(requestId, "Request ID", 200)}:${buildId}:${agentId}`,
        timeoutSeconds: 120,
        visibility: "SYSTEM",
      });
      try {
        const result = this.result(await this.waitForJob(job.id));
        if (!Array.isArray(result.destinations)) return [];
        return result.destinations.flatMap((destination) => {
          try {
            return [parseAndroidDestination(destination)];
          } catch {
            return [];
          }
        });
      } finally {
        await prisma.agentJob.deleteMany({
          where: {
            AND: [SETTLED_AGENT_JOB_WHERE],
            id: job.id,
            visibility: "SYSTEM",
          },
        });
      }
    }
    if (
      !build ||
      build.status !== "SUCCEEDED" ||
      !build.artifacts.some((artifact) => artifact.kind === "RUNNABLE_APP")
    ) {
      throw new Error("A successful runnable build is required");
    }
    const runnableArtifact = build.artifacts.find(
      (artifact) => artifact.kind === "RUNNABLE_APP",
    )!;
    const runnableMetadata = objectValue(
      parseJson(runnableArtifact.metadataJson, {}),
      "runnable metadata",
    );
    const selectedAgentId = targetAgentId ?? build.agentId;
    if (!selectedAgentId) throw new Error("Build agent is unavailable");
    const platform = storedBuildPlatform(build);
    if (!platform)
      throw new Error("The runnable build platform is unavailable");
    const platforms = artifactRunPlatforms(
      platform,
      build.destinationType,
      runnableMetadata,
      selectedAgentId === build.agentId,
    );
    const compatibleDestinations = (value: unknown) =>
      (Array.isArray(value) ? value : [])
        .map(parseBuildDestination)
        .filter((destination) =>
          isArtifactRunDestination(
            destination,
            build.destinationType,
            platforms,
          ),
        )
        .map((destination) =>
          runnableDestinationCompatibility(
            destination,
            runnableMetadata,
            platform,
          ),
        );
    if (selectedAgentId !== build.agentId) {
      const option = (await this.runAgentsForBuild(build.id)).find(
        (entry) => entry.agent.id === selectedAgentId,
      );
      if (!option?.available) {
        throw new Error("The selected run agent is unavailable");
      }
      const job = await this.agentControl.createJob({
        agentId: selectedAgentId,
        kind: IOS_AGENT_RUN_DESTINATIONS_JOB_KIND,
        payload: {
          destinationType: build.destinationType,
          ...(capabilities(option.agent).includes(
            XCODE_MULTIPLATFORM_BUILD_CAPABILITY,
          )
            ? { platforms }
            : {}),
        },
        idempotencyKey: `ios:agent-build-destinations:${cleanName(requestId, "Request ID", 200)}:${build.id}:${selectedAgentId}`,
        timeoutSeconds: 120,
        visibility: "SYSTEM",
      });
      try {
        const result = this.result(await this.waitForJob(job.id));
        return compatibleDestinations(result.destinations);
      } finally {
        await prisma.agentJob.deleteMany({
          where: {
            AND: [SETTLED_AGENT_JOB_WHERE],
            id: job.id,
            visibility: "SYSTEM",
          },
        });
      }
    }
    if (!build.worktreeId) throw new Error("The build worktree is unavailable");
    const worktree = await this.requireWorktree(
      build.worktreeId,
      IOS_RUN_DESTINATIONS_JOB_KIND,
    );
    requirePlatformAgent(worktree.codebase.agent, platform);
    if (
      build.agentId !== worktree.codebase.agentId ||
      build.codebaseId !== worktree.codebaseId
    ) {
      throw new Error("The build no longer belongs to this worktree checkout");
    }
    const job = await this.agentControl.createJob({
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      kind: IOS_RUN_DESTINATIONS_JOB_KIND,
      payload: {
        ...this.identity(worktree),
        destinationType: build.destinationType,
        ...(capabilities(worktree.codebase.agent).includes(
          XCODE_MULTIPLATFORM_BUILD_CAPABILITY,
        )
          ? { platforms }
          : {}),
      },
      idempotencyKey: `ios:build-destinations:${cleanName(requestId, "Request ID", 200)}:${build.id}`,
      timeoutSeconds: 120,
      visibility: "SYSTEM",
    });
    try {
      const result = this.result(await this.waitForJob(job.id));
      return compatibleDestinations(result.destinations);
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async startBuilds(input: StartBuildsInput) {
    const {
      selections,
      requestId: rawRequestId,
      telemetryRequestOrigin,
      ...context
    } = input;
    if (
      !selections.length ||
      selections.length > 6 ||
      new Set(selections.map(({ platform }) => platform)).size !==
        selections.length
    ) {
      throw new Error(
        "Select at least one build platform and list each platform once",
      );
    }
    if (
      Boolean(context.configurationId) === Boolean(context.customConfiguration)
    ) {
      throw new Error(
        "Provide exactly one saved or custom build configuration",
      );
    }
    for (const { platform } of selections) requireBuildPlatform(platform);
    const requestId = cleanName(rawRequestId, "Request ID", 200);
    const prisma = await getPrismaClient();
    const requestKey = `${context.worktreeId}:${requestId}`;
    const payloadDigest = stableDigest({ ...context, selections });
    const receipt = await prisma.buildBatchRequestReceipt.upsert({
      where: { requestKey },
      create: { requestKey, payloadDigest },
      update: { requestKey },
    });
    if (receipt.payloadDigest !== payloadDigest) {
      throw new Error(
        "This batch request ID was already used with different settings",
      );
    }
    const results = [];
    let unconfirmed: Error | undefined;
    for (const { platform, ...selection } of selections) {
      const childRequestId = `platform:${stableDigest([requestId, platform])}`;
      try {
        const destination = parseBuildDestination(selection.destination);
        if (buildDestinationPlatform(destination) !== platform) {
          throw new Error(
            "The destination does not match the selected build platform",
          );
        }
        const build = await this.startBuild({
          ...context,
          ...selection,
          destination,
          requestId: childRequestId,
          telemetryRequestOrigin,
        });
        results.push({
          platform,
          build,
          error:
            build.errorCode === "QUEUE_FAILED"
              ? (build.error ?? "The build could not be queued")
              : null,
        });
      } catch (error) {
        const build = await prisma.build.findUnique({
          where: { requestKey: `${context.worktreeId}:${childRequestId}` },
          include: buildInclude,
        });
        if (build && build.errorCode !== "QUEUE_FAILED") {
          // A job can already be running even if saving its ID failed. Let the
          // client replay the original batch so it can recover the same job.
          unconfirmed ??=
            error instanceof Error ? error : new Error(String(error));
          continue;
        }
        results.push({
          platform,
          build,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (unconfirmed) throw unconfirmed;
    return results;
  }

  async wasBuildSubmissionRejected({
    worktreeId,
    requestId,
  }: Pick<StartBuildContext, "worktreeId" | "requestId">) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { requestKey: `${worktreeId}:${requestId.trim()}` },
      select: { errorCode: true, jobId: true },
    });
    return !build || (!build.jobId && build.errorCode === "QUEUE_FAILED");
  }

  async startBuild(
    input: StartBuildContext &
      StartBuildOptions & {
        worktreeCoverage?: boolean;
        automaticBuild?: AutomaticBuildRevision;
        reviewedCheckout?: ReviewedCheckout;
        capturedPlatformConfiguration?: {
          source: { kind: BuildSourceKind; relativePath: string };
          scheme: string;
          buildConfiguration: string;
        };
      },
  ): Promise<BuildSubmission> {
    const requestId = cleanName(input.requestId, "Request ID", 200);
    const requestKey = `${input.worktreeId}:${requestId}`;
    const prisma = await getPrismaClient();
    const existing = await prisma.build.findUnique({
      where: { requestKey },
      include: buildInclude,
    });
    if (existing) {
      // Another confirmation may have claimed the one retry for this build.
      // Never resume its queued payload under a different reviewed checkout.
      if (input.reviewedCheckout)
        return { ...existing, alreadySubmitted: true };
      if (
        ACTIVE_BUILD_STATUSES.includes(existing.status) &&
        !existing.jobId &&
        existing.queuePayloadJson &&
        existing.agentId &&
        existing.codebaseId &&
        existing.worktreeId
      ) {
        return this.queueBuild({
          id: existing.id,
          requestId,
          worktreeId: existing.worktreeId,
          codebaseId: existing.codebaseId,
          agentId: existing.agentId,
          payload: JSON.parse(existing.queuePayloadJson),
        });
      }
      return existing;
    }
    const destination = parseBuildDestination(input.destination);
    const platform = requireBuildPlatform(
      buildDestinationPlatform(destination),
    );
    const worktree = await this.requireWorktree(
      input.worktreeId,
      IOS_BUILD_JOB_KIND,
    );
    if (input.automaticBuild)
      verifyAutomaticBuildRevision(worktree, input.automaticBuild);
    if (input.reviewedCheckout)
      verifyReviewedCheckout(worktree, input.reviewedCheckout);
    requirePlatformAgent(worktree.codebase.agent, platform);
    await this.diskSpace?.assertWorktreeCanStart(worktree.id);
    if (input.worktreeCoverage) {
      if (!(worktree.baseBranchOverride ?? worktree.codebase.defaultBranch)) {
        throw new Error("A base branch is required for worktree coverage");
      }
      if (
        !capabilities(worktree.codebase.agent).includes(
          IOS_COVERAGE_REPORT_JOB_KIND,
        )
      ) {
        throw new Error("Build agent must be updated for worktree coverage");
      }
    }
    const resolvedConfiguration = await this.resolveConfiguration(
      input,
      worktree.codebase.repositoryId,
      input.capturedPlatformConfiguration ? undefined : platform,
      input.capturedPlatformConfiguration != null,
    );
    const configuration = input.capturedPlatformConfiguration
      ? {
          ...resolvedConfiguration,
          ...input.capturedPlatformConfiguration,
          sourceId:
            input.capturedPlatformConfiguration.source.relativePath ===
            resolvedConfiguration.source.relativePath
              ? resolvedConfiguration.sourceId
              : null,
        }
      : resolvedConfiguration;
    const action = input.action ?? (configuration.defaultAction as BuildAction);
    if (!BUILD_ACTIONS.includes(action))
      throw new Error("Build action is invalid");
    if (input.exportWhenComplete && action !== "ARCHIVE") {
      throw new Error(
        "Export when complete is available only for Archive builds",
      );
    }
    const exportWhenComplete =
      action === "ARCHIVE" &&
      (input.exportWhenComplete ?? configuration.autoExport);
    const rawExportSettings = input.capturedPlatformConfiguration
      ? input.exportSettings
      : (input.exportSettings ??
        parseJson(configuration.exportSettingsJson, null));
    const exportSettings = exportWhenComplete
      ? buildPlatformExportSettings(platform, rawExportSettings)
      : rawExportSettings
        ? parseBuildExportSettings(rawExportSettings)
        : null;
    if (exportWhenComplete && !exportSettings) {
      throw new Error(
        "Export settings are required when automatic export is enabled",
      );
    }
    if (!BUILD_DESTINATION_TYPES.includes(destination.type)) {
      throw new Error("Destination is invalid");
    }
    if (isMacBuildPlatform(platform) !== (destination.type === "LOCAL_MAC")) {
      throw new Error(
        "The destination type does not match the selected build platform",
      );
    }
    if (destination.available === false) {
      throw new Error("The selected build destination is unavailable");
    }
    if (action === "ARCHIVE" && !isArchiveBuildDestination(destination)) {
      throw new Error(
        "Archive builds require a generic device or Mac destination for the selected platform",
      );
    }
    if (
      destination.generic &&
      !GENERIC_BUILD_DESTINATION_ACTIONS.includes(action)
    ) {
      throw new Error("This build action requires a concrete destination");
    }
    const baseAdvanced = objectValue(
      input.capturedPlatformConfiguration
        ? {}
        : parseJson(configuration.advancedSettingsJson, {}),
      "saved advanced settings",
    );
    const overrideAdvanced = input.advancedSettings
      ? objectValue(input.advancedSettings, "advanced settings override")
      : {};
    let advancedSettings = parseBuildAdvancedSettings({
      ...baseAdvanced,
      ...overrideAdvanced,
      buildSettingOverrides: {
        ...objectValue(
          baseAdvanced.buildSettingOverrides ?? {},
          "saved overrides",
        ),
        ...objectValue(
          overrideAdvanced.buildSettingOverrides ?? {},
          "run overrides",
        ),
      },
    });
    const { xcodeDeveloperDir } = advancedSettings;
    requireXcodeAgent(worktree.codebase.agent, xcodeDeveloperDir);
    const observation = configuration.sourceId
      ? await prisma.buildSourceObservation.findUnique({
          where: {
            sourceId_scopeKey: {
              sourceId: configuration.sourceId,
              scopeKey: `worktree:${worktree.id}${xcodeScope(xcodeDeveloperDir)}`,
            },
          },
        })
      : null;
    let priorXcode: XcodeIdentity | undefined;
    if (action === "TEST_WITHOUT_BUILDING") {
      if (!advancedSettings.priorBuildForTestingId) {
        throw new Error(
          "Test Without Building requires a prior Build for Testing result",
        );
      }
      const priorBuild = await prisma.build.findUnique({
        where: { id: advancedSettings.priorBuildForTestingId },
        include: {
          artifacts: {
            where: { kind: { in: ["TEST_PRODUCTS", "XCTESTRUN"] } },
            orderBy: { createdAt: "asc" },
          },
        },
      });
      if (
        !priorBuild ||
        priorBuild.status !== "SUCCEEDED" ||
        priorBuild.action !== "BUILD_FOR_TESTING"
      ) {
        throw new Error(
          "Test Without Building requires a successful Build for Testing result",
        );
      }
      if (
        priorBuild.agentId !== worktree.codebase.agentId ||
        priorBuild.worktreeId !== worktree.id ||
        priorBuild.configurationId !== configuration.id
      ) {
        throw new Error(
          "The prior Build for Testing result is not compatible with this agent, worktree, and configuration",
        );
      }
      if (
        priorBuild.destinationType !== destination.type ||
        storedBuildPlatform(priorBuild) !== platform
      ) {
        throw new Error(
          "The prior Build for Testing result uses a different destination type or platform",
        );
      }
      const priorSnapshot = objectValue(
        parseJson(priorBuild.snapshotJson, {}),
        "prior Build for Testing snapshot",
      );
      const priorConfiguration = objectValue(
        priorSnapshot.configuration ?? {},
        "prior Build for Testing configuration snapshot",
      );
      if (!configuration.id || priorSnapshot.platform) {
        const priorSource = objectValue(
          priorConfiguration.source ?? {},
          "prior source",
        );
        if (
          (!configuration.id && priorConfiguration.kind !== "CUSTOM") ||
          priorSource.kind !== configuration.source.kind ||
          priorSource.relativePath !== configuration.source.relativePath ||
          priorConfiguration.scheme !== configuration.scheme ||
          priorConfiguration.buildConfiguration !==
            configuration.buildConfiguration
        ) {
          throw new Error(
            configuration.id
              ? "The prior Build for Testing result uses different platform source settings"
              : "The prior Build for Testing result uses different custom source settings",
          );
        }
      }
      const priorAdvancedSettings = parseBuildAdvancedSettings(
        priorConfiguration.advancedSettings ?? {},
      );
      // Old agents recorded only the requested path. For newer results compare
      // the actual toolchains, including aliases and changes to the Mac default.
      if (priorSnapshot.xcode != null) {
        priorXcode = parseXcodeIdentity(priorSnapshot.xcode);
      }
      const matchesXcode = priorXcode
        ? sameXcode(
            priorXcode,
            await this.resolveXcode(worktree.id, xcodeDeveloperDir),
          )
        : priorAdvancedSettings.xcodeDeveloperDir === xcodeDeveloperDir;
      if (!matchesXcode) {
        throw new Error(
          "Select the same Xcode as the prior Build for Testing result",
        );
      }
      if (
        advancedSettings.testPlan &&
        priorAdvancedSettings.testPlan &&
        advancedSettings.testPlan !== priorAdvancedSettings.testPlan
      ) {
        throw new Error(
          "The selected test plan does not match the prior Build for Testing result",
        );
      }
      const testPlan =
        advancedSettings.testPlan ?? priorAdvancedSettings.testPlan ?? null;
      const testProducts = priorBuild.artifacts.filter(
        (artifact) =>
          artifact.kind === "TEST_PRODUCTS" &&
          artifact.relativePath.endsWith(".xctestproducts"),
      );
      const xctestruns = priorBuild.artifacts.filter(
        (artifact) =>
          artifact.kind === "XCTESTRUN" &&
          artifact.relativePath.endsWith(".xctestrun"),
      );
      if (testProducts.length > 1) {
        throw new Error(
          "The prior Build for Testing result contains multiple test-products artifacts",
        );
      }
      let artifact: (typeof priorBuild.artifacts)[number] | undefined =
        testProducts[0];
      if (!artifact && xctestruns.length === 1) artifact = xctestruns[0];
      if (!artifact && xctestruns.length > 1 && testPlan) {
        artifact = xctestruns.find((candidate) => {
          const metadata = objectValue(
            parseJson(candidate.metadataJson, {}),
            "test-run artifact metadata",
          );
          return (
            metadata.testPlan === testPlan ||
            candidate.relativePath.endsWith(`/${testPlan}.xctestrun`) ||
            candidate.relativePath === `${testPlan}.xctestrun`
          );
        });
      }
      if (!artifact && xctestruns.length > 1) {
        throw new Error(
          "Select a test plan to choose among the captured .xctestrun artifacts",
        );
      }
      const artifactRelativePath =
        artifact?.relativePath ?? "test-products.xctestproducts";
      const artifactRoot = resolve(priorBuild.artifactDirectory);
      const artifactPath = resolve(artifactRoot, artifactRelativePath);
      const containedRelativePath = relative(artifactRoot, artifactPath);
      if (
        !containedRelativePath ||
        containedRelativePath.startsWith("..") ||
        isAbsolute(containedRelativePath)
      ) {
        throw new Error("The prior Build for Testing artifact path is invalid");
      }
      advancedSettings = {
        ...advancedSettings,
        testPlan,
        priorTestProductsPath: artifactRelativePath.endsWith(".xctestproducts")
          ? artifactPath
          : null,
        priorXctestrunPath: artifactRelativePath.endsWith(".xctestrun")
          ? artifactPath
          : null,
      };
    }
    const allowed = await prisma.codebaseRepositoryBuildScript.findMany({
      where: {
        repositoryId: worktree.codebase.repositoryId,
        script: { deletedAt: null },
      },
      orderBy: [{ position: "asc" }, { script: { name: "asc" } }],
      include: { script: true },
    });
    const selectedIds = new Set(input.scriptIds ?? []);
    if (
      [...selectedIds].some(
        (id) => !allowed.some((entry) => entry.scriptId === id),
      )
    ) {
      throw new Error(
        "A selected build script is not allowed for this codebase",
      );
    }
    const selected = allowed.filter(({ script, scriptId }) =>
      input.automaticBuild
        ? script.enabledByDefault
        : selectedIds.has(scriptId),
    );
    const buildId = randomUUID();
    const buildRoot = effectiveBuildsDirectory(worktree.codebase.agent);
    if (!buildRoot)
      throw new Error("The agent builds directory is unavailable");
    const artifactDirectory = join(buildRoot, buildId);
    const derivedDataPath = worktreeDerivedDataDirectory(
      buildRoot,
      worktree.id,
    );
    const source = {
      kind: configuration.source.kind as BuildSourceKind,
      relativePath: configuration.source.relativePath,
    };
    const commandSummary = commandPreview({
      folder: worktree.folder,
      source,
      scheme: configuration.scheme,
      configuration: configuration.buildConfiguration,
      destination,
      action,
      advancedSettings,
      artifactDirectory,
      derivedDataPath,
    });
    const scripts = selected.map(({ script, position }) => ({
      id: script.id,
      name: script.name,
      preBuildScript: script.preBuildScript,
      postBuildScript: script.postBuildScript,
      timeoutSeconds: script.timeoutSeconds,
      failureBehavior: script.failureBehavior as "FAIL_BUILD" | "CONTINUE",
      lockScope: (script.lockScope ?? "WORKTREE") as
        "WORKTREE" | "CODEBASE" | "AGENT",
      position,
    }));
    const server = await serverUrlSettingsService.buildSettings(
      { type: destination.type, platform },
      input.serverUrlKind,
      { requestOrigin: input.telemetryRequestOrigin },
    );
    const endpointPaths = BUILD_ENDPOINT_PATHS;
    const telemetry = await this.telemetry?.buildSettings();
    const snapshot = {
      platform,
      repository: {
        id: worktree.codebase.repository.id,
        name: worktree.codebase.repository.name,
        canonicalOrigin: worktree.codebase.repository.canonicalOrigin,
      },
      codebase: { id: worktree.codebase.id, folder: worktree.codebase.folder },
      worktree: {
        id: worktree.id,
        folder: worktree.folder,
        branch: worktree.branch,
        headSha: worktree.headSha,
        codeStateHash: worktree.codeStateHash,
        hasStagedChanges: worktree.hasStagedChanges,
        hasUnstagedChanges: worktree.hasUnstagedChanges,
      },
      agent: {
        id: worktree.codebase.agent.id,
        name: worktree.codebase.agent.name,
        hostname: worktree.codebase.agent.hostname,
      },
      configuration: {
        kind: configuration.id ? "SAVED" : "CUSTOM",
        id: configuration.id,
        name: configuration.name,
        iconKey: configuration.iconKey,
        source,
        scheme: configuration.scheme,
        buildConfiguration: configuration.buildConfiguration,
        action,
        advancedSettings,
        autoExport: exportWhenComplete,
        exportSettings,
        parse: observation
          ? {
              status: observation.status,
              schemes: parseJson(observation.schemesJson, []),
              configurations: parseJson(observation.configurationsJson, []),
              testPlans: parseJson(observation.testPlansJson, []),
              headSha: observation.headSha,
              xcodeVersion: observation.xcodeVersion,
              parsedAt: observation.lastParsedAt?.toISOString() ?? null,
            }
          : {
              status: "UNPARSED",
              schemes: [],
              configurations: [],
              testPlans: [],
              headSha: null,
              xcodeVersion: null,
              parsedAt: null,
            },
      },
      destination,
      scripts,
      server,
      endpointPaths,
      ...(telemetry ? { telemetry } : {}),
      worktreeCoverage: input.worktreeCoverage === true,
    };
    const payload = {
      ...this.identity(worktree),
      buildId,
      ...(priorXcode && { priorXcode }),
      ...((input.automaticBuild || input.reviewedCheckout) && {
        requireCleanWorktree: true,
      }),
      artifactDirectory,
      derivedDataPath,
      source,
      scheme: configuration.scheme,
      configuration: configuration.buildConfiguration,
      action,
      destination,
      advancedSettings,
      scripts,
      server,
      endpointPaths,
      ...(telemetry
        ? {
            // Older agents still require telemetry URLs on the job wire payload.
            telemetry: {
              ...telemetry,
              localBaseUrl: server.localBaseUrl,
              remoteBaseUrl: server.remoteBaseUrl,
              selectedBaseUrl: server.selectedBaseUrl,
              consoleLogsUrl:
                server.selectedBaseUrl + endpointPaths.consoleLogs,
              analyticsEventsUrl:
                server.selectedBaseUrl + endpointPaths.analyticsEvents,
            },
          }
        : {}),
      worktreeCoverage: input.worktreeCoverage === true,
    };
    const buildCreatedAt = new Date();
    try {
      await this.persistBuild(
        {
          id: buildId,
          requestKey,
          requestId,
          agentId: worktree.codebase.agentId,
          codebaseId: worktree.codebaseId,
          worktreeId: worktree.id,
          repositoryId: worktree.codebase.repository.id,
          configurationId: configuration.id,
          status: "QUEUED",
          action,
          destinationType: destination.type,
          destinationJson: JSON.stringify(destination),
          snapshotJson: JSON.stringify(snapshot),
          queuePayloadJson: JSON.stringify(payload),
          commandSummary,
          artifactDirectory,
          createdAt: buildCreatedAt,
          scriptExecutions: {
            create: scripts.flatMap((script) => [
              ...(script.preBuildScript
                ? [
                    {
                      id: randomUUID(),
                      scriptId: script.id,
                      phase: "PRE_BUILD",
                      position: script.position,
                      nameSnapshot: script.name,
                      sourceSnapshot: script.preBuildScript,
                      timeoutSeconds: script.timeoutSeconds,
                      failureBehavior: script.failureBehavior,
                    },
                  ]
                : []),
              ...(script.postBuildScript
                ? [
                    {
                      id: randomUUID(),
                      scriptId: script.id,
                      phase: "POST_BUILD",
                      position: script.position,
                      nameSnapshot: script.name,
                      sourceSnapshot: script.postBuildScript,
                      timeoutSeconds: script.timeoutSeconds,
                      failureBehavior: script.failureBehavior,
                    },
                  ]
                : []),
            ]),
          },
        },
        input.automaticBuild,
      );
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002"
      )) {
        throw error;
      }
      const concurrent = await prisma.build.findUnique({
        where: { requestKey },
        select: { id: true },
      });
      if (!concurrent) throw error;
      return this.startBuild(input);
    }
    return this.queueBuild({
      id: buildId,
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      requestId,
      payload,
    });
  }

  async startAndroidBuild(
    input: StartAndroidBuildInput,
    capturedSettings?: ReturnType<typeof parseAndroidBuildSettings>,
    automaticBuild?: AutomaticBuildRevision,
    reviewedCheckout?: ReviewedCheckout,
  ): Promise<BuildSubmission> {
    const prisma = await getPrismaClient();
    const requestId = cleanName(input.requestId, "Request ID", 200);
    const requestKey = `android:${input.worktreeId}:${requestId}`;
    const existing = await prisma.build.findUnique({
      where: { requestKey },
      include: buildInclude,
    });
    if (existing) {
      if (reviewedCheckout) return { ...existing, alreadySubmitted: true };
      if (
        existing.status === "QUEUED" &&
        !existing.jobId &&
        existing.queuePayloadJson &&
        existing.agentId &&
        existing.codebaseId &&
        existing.worktreeId
      ) {
        return this.queueBuild({
          id: existing.id,
          agentId: existing.agentId,
          codebaseId: existing.codebaseId,
          worktreeId: existing.worktreeId,
          requestId,
          payload: JSON.parse(existing.queuePayloadJson),
          kind: ANDROID_BUILD_JOB_KIND,
        });
      }
      return existing;
    }
    const worktree = await this.requireWorktree(
      input.worktreeId,
      ANDROID_BUILD_JOB_KIND,
      "Android build tooling is unavailable on this agent. Install the Android SDK command-line tools, Build Tools, and a compatible JDK.",
    );
    if (automaticBuild) verifyAutomaticBuildRevision(worktree, automaticBuild);
    if (reviewedCheckout) verifyReviewedCheckout(worktree, reviewedCheckout);
    await this.diskSpace?.assertWorktreeCanStart(worktree.id);
    const configuration = await prisma.androidBuildConfiguration.findFirst({
      where: {
        id: input.configurationId,
        project: {
          repositoryId: worktree.codebase.repositoryId,
          type: "ANDROID_APP",
        },
      },
    });
    if (!configuration)
      throw new Error(
        "Android build configuration is unavailable for this repository",
      );
    const settings =
      capturedSettings ?? parseAndroidBuildSettings(configuration);
    const allowedScripts = await this.androidAllowedScripts(
      worktree.codebase.repositoryId,
    );
    const scriptIds = input.scriptIds == null ? null : new Set(input.scriptIds);
    if (
      scriptIds &&
      [...scriptIds].some(
        (id) => !allowedScripts.some(({ scriptId }) => scriptId === id),
      )
    ) {
      throw new Error(
        "A selected build script is not allowed for this repository",
      );
    }
    const scripts: BuildScriptSnapshot[] = allowedScripts
      .filter(({ script }) =>
        scriptIds ? scriptIds.has(script.id) : script.enabledByDefault,
      )
      .map(({ position, script }) => ({
        id: script.id,
        name: script.name,
        position,
        preBuildScript: script.preBuildScript,
        postBuildScript: script.postBuildScript,
        timeoutSeconds: script.timeoutSeconds,
        failureBehavior:
          script.failureBehavior as BuildScriptSnapshot["failureBehavior"],
        lockScope: script.lockScope as BuildScriptSnapshot["lockScope"],
      }));
    const buildId = randomUUID();
    const buildRoot = effectiveBuildsDirectory(worktree.codebase.agent);
    if (!buildRoot)
      throw new Error("The agent builds directory is unavailable");
    if (!/^[A-Za-z0-9_-]+$/.test(worktree.id))
      throw new Error("Invalid worktree ID for Android build cache");
    const artifactDirectory = join(buildRoot, buildId);
    const projectKey = createHash("sha256")
      .update(settings.projectPath)
      .digest("hex")
      .slice(0, 16);
    const gradleCachePath = join(
      buildRoot,
      ".android-gradle",
      worktree.id,
      projectKey,
    );
    const destination = ANDROID_BUILD_DESTINATION;
    const server = await serverUrlSettingsService.buildSettings(
      { type: destination.type, platform: destination.platformId },
      input.serverUrlKind,
      { requestOrigin: input.telemetryRequestOrigin },
    );
    const telemetry = await this.telemetry?.buildSettings();
    const hookSettings = {
      server,
      endpointPaths: BUILD_ENDPOINT_PATHS,
      ...(telemetry ? { telemetry } : {}),
    };
    const snapshot = {
      platform: "ANDROID",
      repository: {
        id: worktree.codebase.repository.id,
        name: worktree.codebase.repository.name,
        canonicalOrigin: worktree.codebase.repository.canonicalOrigin,
      },
      codebase: { id: worktree.codebaseId, folder: worktree.codebase.folder },
      worktree: {
        id: worktree.id,
        folder: worktree.folder,
        branch: worktree.branch,
        headSha: worktree.headSha,
        codeStateHash: worktree.codeStateHash,
        hasStagedChanges: worktree.hasStagedChanges,
        hasUnstagedChanges: worktree.hasUnstagedChanges,
      },
      agent: {
        id: worktree.codebase.agent.id,
        name: worktree.codebase.agent.name,
        hostname: worktree.codebase.agent.hostname,
      },
      configuration: {
        id: configuration.id,
        name: configuration.name,
        ...settings,
      },
      destination,
      scripts,
      ...hookSettings,
    };
    const payload = {
      ...this.identity(worktree),
      buildId,
      ...((automaticBuild || reviewedCheckout) && {
        requireCleanWorktree: true,
      }),
      artifactDirectory,
      gradleCachePath,
      settings,
      scripts,
      ...hookSettings,
    };
    try {
      await this.persistBuild(
        {
          id: buildId,
          requestKey,
          requestId,
          agentId: worktree.codebase.agentId,
          repositoryId: worktree.codebase.repositoryId,
          codebaseId: worktree.codebaseId,
          worktreeId: worktree.id,
          androidConfigurationId: configuration.id,
          status: "QUEUED",
          action: "BUILD",
          destinationType: "HOST",
          destinationJson: JSON.stringify(destination),
          snapshotJson: JSON.stringify(snapshot),
          commandSummary: `./gradlew ${androidAssembleTask(settings)}`,
          artifactDirectory,
          queuePayloadJson: JSON.stringify(payload),
          scriptExecutions: { create: androidScriptExecutions(scripts) },
        },
        automaticBuild,
      );
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002"
      ))
        throw error;
      if (
        !(await prisma.build.findUnique({
          where: { requestKey },
          select: { id: true },
        }))
      )
        throw error;
      return this.startAndroidBuild(
        input,
        capturedSettings,
        automaticBuild,
        reviewedCheckout,
      );
    }
    return this.queueBuild({
      id: buildId,
      agentId: worktree.codebase.agentId,
      codebaseId: worktree.codebaseId,
      worktreeId: worktree.id,
      requestId,
      payload,
      kind: ANDROID_BUILD_JOB_KIND,
    });
  }

  private async queueBuild(input: {
    id: string;
    agentId: string;
    codebaseId: string;
    worktreeId: string;
    requestId: string;
    payload: unknown;
    kind?: typeof IOS_BUILD_JOB_KIND | typeof ANDROID_BUILD_JOB_KIND;
  }) {
    const {
      id,
      agentId,
      codebaseId,
      worktreeId,
      requestId,
      payload,
      kind = IOS_BUILD_JOB_KIND,
    } = input;
    const prisma = await getPrismaClient();
    const idempotencyKey = buildJobKey(kind, requestId, worktreeId);
    let job;
    try {
      job = await this.agentControl.createJob({
        agentId,
        codebaseId,
        worktreeId,
        kind,
        payload,
        idempotencyKey,
        timeoutSeconds: 7 * 24 * 60 * 60,
      });
    } catch (error) {
      job = await this.agentControl.getJobByIdempotencyKey(
        agentId,
        idempotencyKey,
      );
      if (!job) {
        const checkoutChanged =
          error instanceof BuildCheckoutChangedError &&
          (payload as { requireCleanWorktree?: boolean }).requireCleanWorktree;
        await prisma.build.updateMany({
          where: { id, jobId: null, status: "QUEUED" },
          data: {
            status: checkoutChanged ? "CANCELLED" : "FAILED",
            errorCode: checkoutChanged
              ? AUTO_BUILD_CHECKOUT_CHANGED
              : "QUEUE_FAILED",
            error: error instanceof Error ? error.message : String(error),
            queuePayloadJson: null,
            finishedAt: new Date(),
          },
        });
        this.publish(id);
        if (checkoutChanged)
          return prisma.build.findUniqueOrThrow({
            where: { id },
            include: buildInclude,
          });
        throw error;
      }
    }
    return this.attachBuildJob(id, job);
  }

  private async attachBuildJob(id: string, job: AgentJob) {
    const prisma = await getPrismaClient();
    const attached = await prisma.build.update({
      where: { id },
      data: { jobId: job.id, queuePayloadJson: null },
      select: { status: true },
    });
    if (attached?.status === "CANCELLED") {
      await this.agentControl.cancelJob(job.id);
    } else if (
      attached &&
      ACTIVE_BUILD_STATUSES.includes(attached.status) &&
      FINAL_JOB_STATUSES.has(job.status)
    ) {
      await this.projectBuildCompletion(job);
    }
    this.publish(id);
    return prisma.build.findUniqueOrThrow({
      where: { id },
      include: buildInclude,
    });
  }

  async rebuildBuild(
    id: string,
    requestId: string,
    telemetryRequestOrigin?: string | null,
    reviewedCheckout?: ReviewedCheckout,
  ) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { id },
      select: {
        worktreeId: true,
        configurationId: true,
        androidConfigurationId: true,
        destinationType: true,
        destinationJson: true,
        action: true,
        snapshotJson: true,
      },
    });
    if (!build) throw new Error("Build not found");

    const snapshot = objectValue(
      parseJson(build.snapshotJson, {}),
      "build snapshot",
    );
    const snapshotWorktree = objectValue(
      snapshot.worktree ?? {},
      "build worktree snapshot",
    );
    const snapshotConfiguration = objectValue(
      snapshot.configuration ?? {},
      "build configuration snapshot",
    );
    const serverUrlKind = (
      snapshot.server as { selectedUrlKind?: ServerUrlKind } | undefined
    )?.selectedUrlKind;
    if (storedBuildPlatform(build) === "ANDROID") {
      if (!build.worktreeId || !build.androidConfigurationId)
        throw new Error("The original Android build settings are unavailable");
      const scriptIds = Array.isArray(snapshot.scripts)
        ? snapshot.scripts.flatMap((script) =>
            script && typeof script.id === "string" ? [script.id] : [],
          )
        : [];
      return this.startAndroidBuild(
        {
          worktreeId: build.worktreeId,
          configurationId: build.androidConfigurationId,
          requestId,
          scriptIds,
          serverUrlKind,
          telemetryRequestOrigin,
        },
        parseAndroidBuildSettings(snapshotConfiguration),
        undefined,
        reviewedCheckout,
      );
    }
    const { source, scheme, buildConfiguration } = snapshotConfiguration;
    const capturedSource =
      snapshot.platform ||
      (source != null &&
        typeof scheme === "string" &&
        typeof buildConfiguration === "string")
        ? parseBuildSource(source)
        : null;
    const snapshotScripts = Array.isArray(snapshot.scripts)
      ? snapshot.scripts
      : [];
    const worktreeId =
      build.worktreeId ??
      (typeof snapshotWorktree.id === "string" ? snapshotWorktree.id : null);
    const configurationId =
      build.configurationId ??
      (typeof snapshotConfiguration.id === "string"
        ? snapshotConfiguration.id
        : null);
    if (
      !worktreeId ||
      (!configurationId && snapshotConfiguration.kind !== "CUSTOM")
    ) {
      throw new Error("The original build settings are unavailable");
    }

    return this.startBuild({
      worktreeId,
      ...(snapshotConfiguration.kind === "CUSTOM"
        ? {
            customConfiguration: {
              sourceKind: objectValue(
                snapshotConfiguration.source,
                "build source",
              ).kind as BuildSourceKind,
              sourcePath: String(
                objectValue(snapshotConfiguration.source, "build source")
                  .relativePath,
              ),
              scheme: String(snapshotConfiguration.scheme),
              buildConfiguration: String(
                snapshotConfiguration.buildConfiguration,
              ),
            },
          }
        : { configurationId }),
      ...(capturedSource && {
        capturedPlatformConfiguration: {
          source: capturedSource,
          scheme: cleanName(String(scheme ?? ""), "Scheme", 256),
          buildConfiguration: cleanName(
            String(buildConfiguration ?? ""),
            "Xcode configuration",
            256,
          ),
        },
      }),
      serverUrlKind,
      destination: parseJson(build.destinationJson, {}),
      scriptIds: snapshotScripts.flatMap((script) => {
        if (!script || typeof script !== "object" || Array.isArray(script)) {
          return [];
        }
        const scriptId = (script as JsonObject).id;
        return typeof scriptId === "string" ? [scriptId] : [];
      }),
      action: build.action as BuildAction,
      ...(reviewedCheckout && { reviewedCheckout }),
      advancedSettings: snapshotConfiguration.advancedSettings,
      exportWhenComplete: snapshotConfiguration.autoExport === true,
      ...(Object.hasOwn(snapshotConfiguration, "exportSettings")
        ? { exportSettings: snapshotConfiguration.exportSettings }
        : {}),
      requestId,
      ...(telemetryRequestOrigin ? { telemetryRequestOrigin } : {}),
    });
  }

  async startWorktreeCoverage(input: {
    worktreeId: string;
    configurationId?: string | null;
    customConfiguration?: CustomBuildConfigurationInput | null;
    destination: unknown;
    scriptIds?: string[] | null;
    advancedSettings?: unknown;
    requestId: string;
    serverUrlKind?: ServerUrlKind | null;
    telemetryRequestOrigin?: string | null;
  }) {
    const advanced = objectValue(
      input.advancedSettings ?? {},
      "coverage advanced settings",
    );
    return this.startBuild({
      ...input,
      action: "TEST",
      advancedSettings: {
        ...advanced,
        codeCoverage: true,
        parseTestResults: true,
      },
      worktreeCoverage: true,
    });
  }

  /**
   * Records a coverage file a test runner already wrote as a coverage report.
   *
   * The coverage pages are build-scoped, so the import gets a build of its own:
   * a `HOST` record that ran no device build, carrying the same worktree
   * snapshot a real build carries so the picker can show which revision was
   * measured. The agent job does the reading and parsing — the file lives on
   * the machine the worktree does.
   */
  async importCoverageReport(input: {
    worktreeId: string;
    buildName?: string | null;
    reportPath: string;
    format?: string | null;
    requestId: string;
  }) {
    const prisma = await getPrismaClient();
    const worktree = await this.requireWorktree(
      input.worktreeId,
      COVERAGE_IMPORT_JOB_KIND,
      "Agent must be updated to import coverage reports",
    );
    // Null is meaningful downstream: the agent skips the changed-line half of
    // the report rather than failing when there is no base branch to diff.
    const baseBranch =
      worktree.baseBranchOverride ?? worktree.codebase.defaultBranch ?? null;
    const format = (input.format || "AUTO").toUpperCase();
    if (!(COVERAGE_REPORT_FORMATS as readonly string[]).includes(format)) {
      throw new Error("Coverage format must be AUTO, LCOV, or ISTANBUL");
    }
    const buildName = cleanName(
      input.buildName ?? "Coverage report",
      "Build name",
      200,
    );
    const reportPath = cleanName(input.reportPath, "Coverage file", 4_000);
    const requestId = cleanName(input.requestId, "Request ID", 200);
    const requestKey = `coverage:${input.worktreeId}:${requestId}`;
    const existing = await prisma.build.findUnique({ where: { requestKey } });
    if (existing) return existing;
    const buildId = randomUUID();
    const buildRoot = effectiveBuildsDirectory(worktree.codebase.agent);
    if (!buildRoot) {
      throw new Error("The agent builds directory is unavailable");
    }
    const snapshot = {
      repository: {
        id: worktree.codebase.repository.id,
        name: worktree.codebase.repository.name,
        canonicalOrigin: worktree.codebase.repository.canonicalOrigin,
      },
      codebase: { id: worktree.codebase.id, folder: worktree.codebase.folder },
      worktree: {
        id: worktree.id,
        folder: worktree.folder,
        branch: worktree.branch,
        headSha: worktree.headSha,
        codeStateHash: worktree.codeStateHash,
        hasStagedChanges: worktree.hasStagedChanges,
        hasUnstagedChanges: worktree.hasUnstagedChanges,
      },
      agent: {
        id: worktree.codebase.agent.id,
        name: worktree.codebase.agent.name,
        hostname: worktree.codebase.agent.hostname,
      },
      configuration: { name: buildName },
      coverageImport: { reportPath, format, baseBranch },
      worktreeCoverage: true,
    };
    const hostDestination = {
      type: "HOST",
      id: worktree.codebase.agent.id,
      name: worktree.codebase.agent.name,
      platform: worktree.codebase.agent.architecture,
      osVersion: worktree.codebase.agent.osVersion || null,
      state: "Connected",
    };
    const build = await prisma.build.create({
      data: {
        id: buildId,
        requestKey,
        requestId,
        agentId: worktree.codebase.agentId,
        codebaseId: worktree.codebaseId,
        worktreeId: worktree.id,
        repositoryId: worktree.codebase.repository.id,
        status: "RUNNING",
        action: "TEST",
        destinationType: "HOST",
        destinationJson: JSON.stringify(hostDestination),
        snapshotJson: JSON.stringify(snapshot),
        commandSummary: `Import coverage from ${reportPath}`,
        artifactDirectory: join(buildRoot, buildId),
        startedAt: new Date(),
      },
    });
    let queuedJobId: string | null = null;
    try {
      await prisma.buildReport.create({
        data: {
          id: randomUUID(),
          buildId,
          kind: "CODE_COVERAGE",
          source: "WORKTREE",
          status: "PENDING",
        },
      });
      this.publish(buildId);
      const job = await this.agentControl.createJob({
        agentId: worktree.codebase.agentId,
        codebaseId: worktree.codebaseId,
        worktreeId: worktree.id,
        kind: COVERAGE_IMPORT_JOB_KIND,
        payload: {
          buildId,
          codebaseId: worktree.codebaseId,
          worktreeId: worktree.id,
          folder: worktree.folder,
          reportPath,
          format,
          baseBranch,
        },
        idempotencyKey: `coverage:import:${requestId}:${buildId}`,
        timeoutSeconds: 300,
        visibility: "SYSTEM",
      });
      queuedJobId = job.id;
      await prisma.build.update({
        where: { id: buildId },
        data: { jobId: job.id },
      });
      return { ...build, jobId: job.id };
    } catch (error) {
      if (queuedJobId) {
        await this.agentControl.cancelJob(queuedJobId).catch(() => undefined);
      }
      const message = error instanceof Error ? error.message : String(error);
      const finishedAt = new Date();
      await prisma.$transaction(async (transaction) => {
        await transaction.buildReport.upsert({
          where: { buildId_kind: { buildId, kind: "CODE_COVERAGE" } },
          create: {
            id: randomUUID(),
            buildId,
            kind: "CODE_COVERAGE",
            source: "WORKTREE",
            status: "FAILED",
            error: message,
            finishedAt,
          },
          update: { status: "FAILED", error: message, finishedAt },
        });
        await transaction.build.update({
          where: { id: buildId },
          data: {
            status: "FAILED",
            errorCode: "QUEUE_FAILED",
            error: message,
            finishedAt,
          },
        });
      });
      this.publish(buildId);
      throw error;
    }
  }

  /**
   * Lands an imported coverage report, or marks the build failed when the agent
   * could not read the file. Unlike a generated report there is no build to
   * fall back on — the build record exists only to carry this report.
   */
  private async importedCoverageCompletion(job: {
    id: string;
    status: string;
    payloadJson: string;
    resultJson: string | null;
    error: string | null;
  }) {
    const payload = objectValue(
      parseJson(job.payloadJson, {}),
      "coverage import payload",
    );
    if (typeof payload.buildId !== "string") return;
    const buildId = payload.buildId;
    const result = objectValue(
      parseJson(job.resultJson, {}),
      "coverage import result",
    );
    const succeeded =
      job.status === "SUCCEEDED" &&
      Boolean(result.report) &&
      typeof result.report === "object";
    const prisma = await getPrismaClient();
    await prisma.$transaction(async (transaction) => {
      if (succeeded) {
        await this.upsertReportProjection(
          transaction,
          buildId,
          result.report,
          "WORKTREE",
        );
      } else {
        await transaction.buildReport.upsert({
          where: { buildId_kind: { buildId, kind: "CODE_COVERAGE" } },
          create: {
            id: randomUUID(),
            buildId,
            kind: "CODE_COVERAGE",
            source: "WORKTREE",
            status: "FAILED",
            error: job.error || "Coverage import failed",
            finishedAt: new Date(),
          },
          update: {
            status: "FAILED",
            error: job.error || "Coverage import failed",
            finishedAt: new Date(),
          },
        });
      }
      await transaction.build.update({
        where: { id: buildId },
        data: {
          status: succeeded ? "SUCCEEDED" : "FAILED",
          error: succeeded ? null : job.error || "Coverage import failed",
          finishedAt: new Date(),
        },
      });
    });
    this.publish(buildId);
  }

  async generateReport(
    buildId: string,
    kind: BuildReportKind,
    requestId: string,
  ) {
    const prisma = await getPrismaClient();
    const existing = await prisma.buildReport.findUnique({
      where: { buildId_kind: { buildId, kind } },
      include: { artifact: true },
    });
    if (existing?.status === "READY") return existing;
    const build = await prisma.build.findUnique({
      where: { id: buildId },
      include: { agent: true, artifacts: true },
    });
    if (!build) throw new Error("Build not found");
    if (ACTIVE_BUILD_STATUSES.includes(build.status)) {
      throw new Error("Wait for the build to finish before generating reports");
    }
    if (!build.agentId || !build.agent || !online(build.agent)) {
      throw new Error("Build agent is offline");
    }
    const capability =
      kind === "TEST_RESULTS"
        ? IOS_TEST_RESULTS_JOB_KIND
        : IOS_COVERAGE_REPORT_JOB_KIND;
    if (!capabilities(build.agent).includes(capability)) {
      throw new Error("Build agent must be updated to generate reports");
    }
    const xcodeDeveloperDir = snapshotXcode(build.snapshotJson);
    requireXcodeAgent(build.agent, xcodeDeveloperDir);
    if (
      !build.artifacts.some((artifact) => artifact.kind === "RESULT_BUNDLE")
    ) {
      throw new Error("The build result bundle is unavailable");
    }
    if (
      kind === "TEST_RESULTS" &&
      !["TEST", "TEST_WITHOUT_BUILDING"].includes(build.action)
    ) {
      throw new Error("This build did not run tests");
    }
    const report = await prisma.buildReport.upsert({
      where: { buildId_kind: { buildId, kind } },
      create: {
        id: randomUUID(),
        buildId,
        kind,
        source: "MANUAL",
        status: "PENDING",
      },
      update: {
        source: "MANUAL",
        status: "PENDING",
        error: null,
        finishedAt: null,
      },
    });
    this.publish(buildId);
    const codebaseId = coordinationCodebaseId(build);
    const job = await this.agentControl.createJob({
      agentId: build.agentId,
      codebaseId,
      worktreeId: build.worktreeId,
      kind: capability,
      payload: {
        buildId,
        artifactDirectory: build.artifactDirectory,
        codebaseId,
        reportKind: kind,
        source: "MANUAL",
        ...(xcodeDeveloperDir && { xcodeDeveloperDir }),
      },
      idempotencyKey: `ios:report:${kind}:${cleanName(requestId, "Request ID", 200)}:${buildId}`,
      timeoutSeconds: 180,
      visibility: "SYSTEM",
    });
    try {
      await this.waitForJob(job.id, 170_000);
      return prisma.buildReport.findUniqueOrThrow({
        where: { id: report.id },
        include: { artifact: true },
      });
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async coverageHistory(worktreeId: string) {
    const prisma = await getPrismaClient();
    return prisma.buildReport.findMany({
      where: {
        kind: "CODE_COVERAGE",
        source: "WORKTREE",
        build: { worktreeId },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        buildId: true,
        artifactId: true,
        kind: true,
        source: true,
        status: true,
        summaryJson: true,
        error: true,
        createdAt: true,
        updatedAt: true,
        finishedAt: true,
        artifact: true,
        build: {
          select: {
            id: true,
            status: true,
            action: true,
            destinationType: true,
            destinationJson: true,
            snapshotJson: true,
            createdAt: true,
            startedAt: true,
            finishedAt: true,
            updatedAt: true,
            worktree: {
              select: {
                headSha: true,
                codeStateHash: true,
                hasStagedChanges: true,
                hasUnstagedChanges: true,
                lastCheckedAt: true,
                _count: {
                  select: {
                    builds: {
                      where: { status: { in: ACTIVE_BUILD_STATUSES } },
                    },
                  },
                },
              },
            },
            artifacts: { orderBy: { createdAt: "asc" } },
          },
        },
      },
    });
  }

  reportsForBuild(
    buildId: string,
    kind?: BuildReportKind,
  ): Promise<
    Array<Prisma.BuildReportGetPayload<{ include: { artifact: true } }>>
  >;
  reportsForBuild(
    buildId: string,
    kind: BuildReportKind | undefined,
    includeData: false,
  ): Promise<
    Array<
      Omit<
        Prisma.BuildReportGetPayload<{ include: { artifact: true } }>,
        "dataJson"
      >
    >
  >;
  async reportsForBuild(
    buildId: string,
    kind?: BuildReportKind,
    includeData = true,
  ) {
    const prisma = await getPrismaClient();
    return prisma.buildReport.findMany({
      where: { buildId, ...(kind ? { kind } : {}) },
      orderBy: { createdAt: "asc" },
      ...(includeData ? {} : { omit: { dataJson: true } }),
      include: { artifact: true },
    });
  }

  async reportData(id: string): Promise<string> {
    const prisma = await getPrismaClient();
    const report = await prisma.buildReport.findUnique({
      where: { id },
      select: { dataJson: true },
    });
    return report?.dataJson ?? "{}";
  }

  async builds(
    input: BuildHistoryFilter & {
      first?: number | null;
      after?: string | null;
    } = {},
  ) {
    const prisma = await getPrismaClient();
    const take = Math.max(1, Math.min(input.first ?? 50, 200));
    if (input.branch) {
      const ids = await historicalBranchBuildIds(prisma, {
        ...input,
        branch: input.branch,
        first: take,
      });
      const items = ids.length
        ? await prisma.build.findMany({
            where: { id: { in: ids.slice(0, take) } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            include: buildInclude,
          })
        : [];
      return { items, nextCursor: ids.length > take ? ids[take - 1]! : null };
    }
    const rows = await prisma.build.findMany({
      where: buildHistoryWhere(input),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(input.after ? { cursor: { id: input.after }, skip: 1 } : {}),
      take: take + 1,
      include: buildInclude,
    });
    return {
      items: rows.slice(0, take),
      nextCursor: rows.length > take ? rows[take - 1]!.id : null,
    };
  }

  async getBuild(id: string) {
    const prisma = await getPrismaClient();
    return prisma.build.findUnique({ where: { id }, include: buildInclude });
  }

  async buildBranches(
    input: {
      appId?: string | null;
      repositoryId?: string | null;
      configurationId?: string | null;
    } = {},
  ) {
    return historicalBuildBranches(await getPrismaClient(), input);
  }

  async deleteBuilds(ids: string[], reviewed = false): Promise<number> {
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return 0;
    if (uniqueIds.length > 200)
      throw new Error("At most 200 builds can be deleted at once");
    const prisma = await getPrismaClient();
    const builds = await prisma.build.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        status: true,
        artifactDirectory: true,
        snapshotJson: true,
        agentId: true,
        destinationType: true,
        destinationJson: true,
        agent: { select: { capabilitiesJson: true } },
        codebaseId: true,
        worktreeId: true,
        deployments: {
          where: activeBuildDeployment,
          select: { id: true },
        },
        exports: {
          where: activeBuildExport,
          select: { id: true },
        },
      },
    });
    if (builds.some((build) => ACTIVE_BUILD_STATUSES.includes(build.status))) {
      throw new Error("Running builds cannot be deleted");
    }
    if (
      builds.some(
        (build) => build.deployments.length > 0 || build.exports.length > 0,
      )
    ) {
      throw new Error(
        "Builds with running deployments or exports cannot be deleted",
      );
    }
    for (const build of builds) {
      if (
        !isAbsolute(build.artifactDirectory) ||
        basename(build.artifactDirectory) !== build.id
      ) {
        throw new Error(`Build folder is invalid for ${build.id}`);
      }
      // Age-based cleanup may span many records. Make the eligibility check,
      // database delete and artifact job one commit so an intervening deploy
      // or export can never lose its build files.
      const removeReviewed = async (transaction: Prisma.TransactionClient) => {
        const result = await transaction.build.deleteMany({
          where: {
            id: build.id,
            status: { notIn: ACTIVE_BUILD_STATUSES },
            deployments: { none: activeBuildDeployment },
            exports: { none: activeBuildExport },
          },
        });
        if (result.count !== 1)
          throw new Error("The build is no longer eligible for deletion");
      };
      if (build.agentId) {
        const codebaseId = coordinationCodebaseId(build);
        const android = storedBuildPlatform(build) === "ANDROID";
        const deleteKind = android
          ? ANDROID_BUILD_DELETE_JOB_KIND
          : IOS_BUILD_DELETE_JOB_KIND;
        if (!build.agent || !capabilities(build.agent).includes(deleteKind)) {
          throw new Error("Build agent must be updated to delete builds");
        }
        const job = {
          agentId: build.agentId,
          codebaseId,
          worktreeId: build.worktreeId,
          kind: deleteKind,
          payload: {
            buildId: build.id,
            artifactDirectory: build.artifactDirectory,
            codebaseId,
          },
          idempotencyKey: `${android ? "android" : "ios"}:build:delete:${build.id}`,
          timeoutSeconds: 300,
          visibility: "SYSTEM" as const,
        };
        if (reviewed) await this.agentControl.createJob(job, removeReviewed);
        else await this.agentControl.createJob(job);
      } else if (reviewed) {
        await removeReviewed(prisma);
      }
    }
    if (reviewed) {
      for (const build of builds) this.publish(build.id);
      return builds.length;
    }
    const removed = await prisma.build.deleteMany({
      where: { id: { in: builds.map((build) => build.id) } },
    });
    for (const build of builds) this.publish(build.id);
    return removed.count;
  }

  /**
   * Artifact metadata for the over-the-air install manifest. Deliberately does
   * not contact the agent: iOS fetches the manifest before anything else and
   * gives up quickly, so this must answer from the database alone.
   */
  async artifactForInstall(buildId: string, artifactId: string) {
    const prisma = await getPrismaClient();
    const artifact = await prisma.buildArtifact.findFirst({
      where: { id: artifactId, buildId },
    });
    if (!artifact) return null;
    return {
      id: artifact.id,
      kind: artifact.kind,
      relativePath: artifact.relativePath,
      sizeBytes: artifact.sizeBytes,
      checksum: artifact.checksum,
      createdAt: artifact.createdAt.toISOString(),
      metadata: objectValue(
        parseJson(artifact.metadataJson, {}),
        "build artifact metadata",
      ),
    };
  }

  async prepareArtifactDownload(
    buildId: string,
    artifactId: string,
    uploadId: string,
    timeoutMs = 170_000,
  ): Promise<void> {
    const prisma = await getPrismaClient();
    const artifact = await prisma.buildArtifact.findFirst({
      where: { id: artifactId, buildId },
      include: {
        build: {
          include: { agent: true },
        },
      },
    });
    if (!artifact) throw new Error("Build artifact not found");
    const { build } = artifact;
    if (!build.agentId || !build.agent) {
      throw new Error("The build agent is no longer available");
    }
    if (!online(build.agent)) throw new Error("Build agent is offline");
    const android = storedBuildPlatform(build) === "ANDROID";
    const downloadKind = android
      ? ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND
      : IOS_ARTIFACT_DOWNLOAD_JOB_KIND;
    if (!capabilities(build.agent).includes(downloadKind)) {
      throw new Error("Build agent must be updated to download artifacts");
    }
    const codebaseId = coordinationCodebaseId(build);
    const job = await this.agentControl.createJob({
      agentId: build.agentId,
      codebaseId,
      worktreeId: build.worktreeId,
      kind: downloadKind,
      payload: {
        buildId: build.id,
        artifactDirectory: build.artifactDirectory,
        artifactRelativePath: artifact.relativePath,
        uploadId,
        codebaseId,
      },
      idempotencyKey: `${android ? "android" : "ios"}:artifact:download:${uploadId}`,
      timeoutSeconds: Math.ceil(timeoutMs / 1_000) + 10,
      visibility: "SYSTEM",
    });
    try {
      this.result(await this.waitForJob(job.id, timeoutMs));
    } finally {
      await prisma.agentJob.deleteMany({
        where: {
          AND: [SETTLED_AGENT_JOB_WHERE],
          id: job.id,
          visibility: "SYSTEM",
        },
      });
    }
  }

  async logChunks(
    buildId: string,
    after: string | null = null,
    first = 1_000,
    knownRanges: Array<{
      scope: string;
      scopeId: string;
      fromSequence: number;
      throughSequence: number;
    }> = [],
    options: {
      latest?: boolean | null;
      before?: string | null;
      from?: string | null;
    } = {},
  ) {
    if (
      knownRanges.some(
        (range) =>
          !Number.isInteger(range.fromSequence) ||
          range.fromSequence < 0 ||
          !Number.isInteger(range.throughSequence) ||
          range.throughSequence < range.fromSequence,
      )
    ) {
      throw new Error(
        "Build log ranges must contain ordered non-negative sequence numbers",
      );
    }
    const prisma = await getPrismaClient();
    const cursor = after
      ? await prisma.buildLogChunk.findFirst({
          where: { id: after, buildId },
          select: { id: true, createdAt: true, sequence: true },
        })
      : null;
    if (after && !cursor) throw new Error("Build log cursor not found");
    const loadCursor = async (id: string | null | undefined) => {
      if (!id) return null;
      const value = await prisma.buildLogChunk.findFirst({
        where: { id, buildId },
        select: { id: true, createdAt: true, sequence: true },
      });
      if (!value) throw new Error("Build log cursor not found");
      return value;
    };
    const [before, from] = await Promise.all([
      loadCursor(options.before),
      loadCursor(options.from),
    ]);
    const descending = Boolean(options.latest || before);
    const chunks = await prisma.buildLogChunk.findMany({
      where: {
        buildId,
        ...(before || from
          ? {
              AND: [
                ...(before
                  ? [
                      {
                        OR: [
                          { createdAt: { lt: before.createdAt } },
                          {
                            createdAt: before.createdAt,
                            sequence: { lt: before.sequence },
                          },
                          {
                            createdAt: before.createdAt,
                            sequence: before.sequence,
                            id: { lt: before.id },
                          },
                        ],
                      },
                    ]
                  : []),
                ...(from
                  ? [
                      {
                        OR: [
                          { createdAt: { gt: from.createdAt } },
                          {
                            createdAt: from.createdAt,
                            sequence: { gt: from.sequence },
                          },
                          {
                            createdAt: from.createdAt,
                            sequence: from.sequence,
                            id: { gte: from.id },
                          },
                        ],
                      },
                    ]
                  : []),
              ],
            }
          : {}),
        ...(knownRanges.length
          ? {
              NOT: knownRanges.map((range) => ({
                scope: range.scope,
                scopeId: range.scopeId,
                sequence: {
                  gte: range.fromSequence,
                  lte: range.throughSequence,
                },
              })),
            }
          : {}),
        ...(cursor
          ? {
              OR: [
                { createdAt: { gt: cursor.createdAt } },
                {
                  createdAt: cursor.createdAt,
                  sequence: { gt: cursor.sequence },
                },
                {
                  createdAt: cursor.createdAt,
                  sequence: cursor.sequence,
                  id: { gt: cursor.id },
                },
              ],
            }
          : {}),
      },
      orderBy: [
        { createdAt: descending ? "desc" : "asc" },
        { sequence: descending ? "desc" : "asc" },
        { id: descending ? "desc" : "asc" },
      ],
      take: Math.max(1, Math.min(first, 5_000)),
    });
    return descending ? chunks.reverse() : chunks;
  }

  async cancelBuild(id: string, reviewedAt?: Date) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({ where: { id } });
    if (!build) throw new Error("Build not found");
    if (
      !ACTIVE_BUILD_STATUSES.includes(build.status) ||
      (reviewedAt && build.updatedAt.getTime() !== reviewedAt.getTime())
    )
      return this.getBuild(id);
    if (build.jobId) {
      const job = await this.agentControl.cancelJob(build.jobId);
      if (!["CANCELLING", "CANCELLED"].includes(job.status))
        return this.getBuild(id);
    }
    // Completion can race the cancellation acknowledgement. Never replace a
    // terminal outcome with a cancellation after its build has finished.
    const [cancelled] = await prisma.build.updateManyAndReturn({
      where: { id, status: { in: ACTIVE_BUILD_STATUSES } },
      data: {
        status: "CANCELLED",
        queuePayloadJson: null,
        finishedAt: new Date(),
        errorCode: "CANCELLED",
      },
    });
    if (!cancelled) return this.getBuild(id);
    if (!build.jobId && cancelled.jobId) {
      await this.agentControl.cancelJob(cancelled.jobId);
    }
    this.publish(id);
    return this.getBuild(id);
  }

  async reportProgress(agentId: string, input: BuildProgressReport) {
    if (!["PREPARING", "RUNNING"].includes(input.status)) {
      throw new Error("Build progress status is invalid");
    }
    const executions = input.scriptExecutions ?? [];
    if (
      !Array.isArray(executions) ||
      executions.some(
        (execution) =>
          !execution ||
          !["PRE_BUILD", "POST_BUILD"].includes(execution.phase) ||
          !Number.isInteger(execution.position) ||
          execution.position < 0 ||
          ![
            "RUNNING",
            "SUCCEEDED",
            "FAILED",
            "TIMED_OUT",
            "CANCELLED",
          ].includes(execution.status),
      )
    ) {
      throw new Error("Build script execution progress is invalid");
    }
    const prisma = await getPrismaClient();
    const { build, changed, statusChanged } = await prisma.$transaction(
      async (transaction) => {
        const build = await transaction.build.findUnique({
          where: { id: input.buildId },
        });
        if (!build || build.agentId !== agentId)
          throw new Error("Build not found for agent");
        if (!ACTIVE_BUILD_STATUSES.includes(build.status)) {
          return { build, changed: false, statusChanged: false };
        }
        for (const execution of executions) {
          const existing = await transaction.buildScriptExecution.findUnique({
            where: {
              buildId_phase_position: {
                buildId: input.buildId,
                phase: execution.phase,
                position: execution.position,
              },
            },
            select: { id: true },
          });
          if (!existing) throw new Error("Build script execution not found");
        }
        for (const execution of executions) {
          await transaction.buildScriptExecution.updateMany({
            where: {
              buildId: input.buildId,
              phase: execution.phase,
              position: execution.position,
              // Replayed progress must not overwrite an already completed hook.
              status: { in: ["PENDING", "RUNNING"] },
            },
            data: {
              status: execution.status,
              exitCode: execution.exitCode,
              durationMs: execution.durationMs,
              causedBuildFailure: execution.causedBuildFailure ?? undefined,
              outputRelativePath: execution.outputRelativePath,
              error: execution.error,
            },
          });
        }
        const updated = await transaction.build.update({
          where: { id: input.buildId },
          data: {
            // A delayed pre-build report can still carry useful script results.
            status: build.status === "RUNNING" ? "RUNNING" : input.status,
            startedAt:
              build.startedAt ??
              (input.startedAt ? new Date(input.startedAt) : new Date()),
            errorCode: input.errorCode ?? undefined,
            error: input.error ?? undefined,
          },
        });
        return {
          build: updated,
          changed: true,
          statusChanged: updated.status !== build.status,
        };
      },
    );
    if (statusChanged) this.publish(input.buildId);
    else if (changed) this.publishProgress(input.buildId);
    return build;
  }

  async appendLogChunks(
    agentId: string,
    buildId: string,
    chunks: Array<{
      scope: string;
      scopeId: string;
      sequence: number;
      phase: string;
      stream: string;
      dataBase64: string;
      byteLength: number;
      createdAt: string;
    }>,
  ) {
    if (!chunks.length || chunks.length > MAX_BUILD_LOG_BATCH) {
      throw new Error("Build log batches must contain 1 to 200 chunks");
    }
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({ where: { id: buildId } });
    if (!build || build.agentId !== agentId)
      throw new Error("Build not found for agent");
    const normalized = chunks.map((chunk) => {
      if (!Number.isInteger(chunk.sequence) || chunk.sequence < 0) {
        throw new Error("Log sequence must be a non-negative integer");
      }
      if (!["STDOUT", "STDERR", "SYSTEM"].includes(chunk.stream)) {
        throw new Error("Log stream is invalid");
      }
      const bytes = Buffer.from(chunk.dataBase64, "base64");
      if (bytes.length !== chunk.byteLength || bytes.length > 256 * 1024) {
        throw new Error("Log byte length is invalid");
      }
      const sanitized = Buffer.from(
        sanitizePersistedLog(bytes.toString("utf8")),
        "utf8",
      );
      const createdAt = new Date(chunk.createdAt);
      if (Number.isNaN(createdAt.valueOf()))
        throw new Error("Log date is invalid");
      return {
        id: randomUUID(),
        buildId,
        scope: cleanName(chunk.scope, "Log scope", 40),
        scopeId: cleanName(chunk.scopeId, "Log scope ID", 200),
        sequence: chunk.sequence,
        phase: cleanName(chunk.phase, "Log phase", 80),
        stream: chunk.stream,
        dataBase64: sanitized.toString("base64"),
        byteLength: sanitized.byteLength,
        createdAt,
      };
    });
    const persisted = [];
    for (const chunk of normalized) {
      const stored = await prisma.buildLogChunk.upsert({
        where: {
          scope_scopeId_sequence: {
            scope: chunk.scope,
            scopeId: chunk.scopeId,
            sequence: chunk.sequence,
          },
        },
        create: chunk,
        update: {},
      });
      persisted.push(stored);
      agentEventBus.publish(buildLogChunkTopic(buildId), {
        buildLogChunkAdded: stored,
      });
    }
    return persisted;
  }

  async runBuild(input: {
    buildId: string;
    targetAgentId?: string | null;
    destinations: unknown[];
    requestId: string;
  }) {
    const prisma = await getPrismaClient();
    const build = await prisma.build.findUnique({
      where: { id: input.buildId },
      include: {
        artifacts: true,
        worktree: {
          include: { codebase: { include: { agent: true, repository: true } } },
        },
      },
    });
    if (!build || build.status !== "SUCCEEDED") {
      throw new Error("A successful build is required");
    }
    const platform = storedBuildPlatform(build);
    if (!platform)
      throw new Error("The runnable build platform is unavailable");
    const android = platform === "ANDROID";
    const artifact = build.artifacts.find(
      (entry) => entry.kind === (android ? "APK" : "RUNNABLE_APP"),
    );
    if (!artifact) throw new Error("Build does not contain a runnable app");
    const metadata = objectValue(
      parseJson(artifact.metadataJson, {}),
      "runnable metadata",
    );
    const bundleIdentifier = cleanName(
      String(
        (android ? metadata.applicationId : metadata.bundleIdentifier) ?? "",
      ),
      android ? "APK application ID" : "Runnable bundle identifier",
      512,
    );
    if (android && (metadata.signed !== true || !artifact.checksum))
      throw new Error("A verified APK is required to run this build");
    const androidApk = {
      applicationId: bundleIdentifier,
      checksum: artifact.checksum,
      minSdk: typeof metadata.minSdk === "number" ? metadata.minSdk : null,
      abis: stringArray(metadata.abis),
    };
    let destinations = input.destinations.map(
      android ? parseAndroidDestination : parseBuildDestination,
    );
    if (!destinations.length)
      throw new Error("Select at least one destination");
    if (
      new Set(destinations.map(destinationKey)).size !== destinations.length
    ) {
      throw new Error("Run destinations must be unique");
    }
    const buildAgentId = build.agentId ?? build.worktree?.codebase.agentId;
    const targetAgentId = input.targetAgentId ?? buildAgentId;
    if (!targetAgentId) throw new Error("Build agent is unavailable");
    const sameAgent = targetAgentId === buildAgentId;
    const compatiblePlatforms = artifactRunPlatforms(
      platform,
      build.destinationType,
      metadata,
      sameAgent,
    );
    if (
      !android &&
      destinations.some(
        (destination) =>
          !isArtifactRunDestination(
            destination,
            build.destinationType,
            compatiblePlatforms,
          ),
      )
    ) {
      throw new Error(
        "Run destinations must match the build destination type and platform",
      );
    }
    if (!sameAgent || android) {
      const runAgent = (await this.runAgentsForBuild(build.id)).find(
        (entry) => entry.agent.id === targetAgentId,
      );
      if (!runAgent?.available) {
        throw new Error("The selected run agent is unavailable");
      }
    }
    const availableDestinations = await this.destinationsForBuild(
      build.id,
      `${cleanName(input.requestId, "Request ID", 200)}:preflight`,
      targetAgentId,
    );
    const resolvedDestinations = destinations.map((destination) =>
      availableDestinations.find(
        (available) =>
          destinationKey(available) === destinationKey(destination),
      ),
    );
    if (resolvedDestinations.some((destination) => !destination)) {
      throw new Error("A selected run destination is no longer available");
    }
    destinations = resolvedDestinations as BuildDestination[];
    if (destinations.some((destination) => destination.available === false)) {
      throw new Error("A selected run destination is no longer available");
    }
    if (sameAgent && !android && !build.worktree) {
      throw new Error("The build worktree is unavailable");
    }
    const worktree =
      sameAgent && !android
        ? await this.requireWorktree(build.worktree!.id, IOS_DEPLOY_JOB_KIND)
        : null;
    const existingDeployments = await Promise.all(
      destinations.map((destination) =>
        prisma.buildDeployment.findUnique({
          where: {
            buildId_requestId_targetAgentId_destinationKey: {
              buildId: build.id,
              requestId: input.requestId,
              targetAgentId,
              destinationKey: destinationKey(destination),
            },
          },
        }),
      ),
    );
    const batchId =
      existingDeployments.find((row) => row)?.batchId ?? randomUUID();
    const rows = [];
    for (const [index, destination] of destinations.entries()) {
      const key = destinationKey(destination);
      const existing = existingDeployments[index];
      rows.push(
        existing ??
          (await prisma.buildDeployment.create({
            data: {
              id: randomUUID(),
              buildId: build.id,
              batchId,
              requestId: input.requestId,
              destinationJson: JSON.stringify(destination),
              destinationKey: key,
              targetAgentId,
              status: sameAgent ? "QUEUED" : "TRANSFERRING",
              commandSummary: android
                ? "adb install and launch"
                : deploymentCommandSummary(destination),
            },
          })),
      );
    }
    const deployments = rows.map((row, index) => ({
      id: row.id,
      destination: destinations[index]!,
    }));
    if (sameAgent && (worktree || android)) {
      const job = await this.agentControl.createJob({
        agentId: targetAgentId,
        codebaseId: worktree?.codebaseId ?? null,
        worktreeId: worktree?.id ?? null,
        kind: android ? ANDROID_DEPLOY_JOB_KIND : IOS_DEPLOY_JOB_KIND,
        payload: {
          ...(worktree
            ? this.identity(worktree)
            : { codebaseId: coordinationCodebaseId(build) }),
          buildId: build.id,
          artifactDirectory: build.artifactDirectory,
          artifactRelativePath: artifact.relativePath,
          ...(android ? androidApk : { bundleIdentifier }),
          deployments,
        },
        idempotencyKey: `${android ? "android" : "ios"}:deploy:${build.id}:${input.requestId}`,
        timeoutSeconds: 3_600,
      });
      await prisma.buildDeployment.updateMany({
        where: { id: { in: rows.map((row) => row.id) } },
        data: { jobId: job.id },
      });
    } else {
      const existingTransferId = rows.find((row) => row.transferId)?.transferId;
      if (!existingTransferId) {
        const transferId = randomUUID();
        const cached = await cachedArtifact(build.id, artifact.id);
        const checksum = cached
          ? await buildArtifactFileChecksum(cached.path)
          : null;
        await prisma.buildArtifactTransfer.create({
          data: {
            id: transferId,
            artifactId: artifact.id,
            sourceAgentId: build.agentId,
            targetAgentId,
            status: cached ? "READY" : "QUEUED",
            uploadOffset: cached?.size ?? 0,
            uploadLength: cached?.size ?? null,
            checksum,
            filename: cached?.filename ?? null,
            contentType: cached?.contentType ?? null,
            stagingPath: cached?.path ?? null,
            expiresAt: new Date(Date.now() + 6 * 60 * 60_000),
          },
        });
        try {
          let sourceJobId: string | null = null;
          if (!cached) {
            const sourceJob = await this.agentControl.createJob({
              agentId: build.agentId!,
              kind: android
                ? ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND
                : IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
              payload: {
                transferId,
                buildId: build.id,
                artifactDirectory: build.artifactDirectory,
                artifactRelativePath: artifact.relativePath,
              },
              idempotencyKey: `${android ? "android" : "ios"}:artifact-transfer:${transferId}`,
              timeoutSeconds: 3_600,
              visibility: "SYSTEM",
            });
            sourceJobId = sourceJob.id;
            await prisma.buildArtifactTransfer.update({
              where: { id: transferId },
              data: { sourceJobId },
            });
          }
          const targetJob = await this.agentControl.createJob({
            agentId: targetAgentId,
            kind: android
              ? ANDROID_REMOTE_DEPLOY_JOB_KIND
              : IOS_REMOTE_DEPLOY_JOB_KIND,
            payload: {
              transferId,
              buildId: build.id,
              ...(android ? androidApk : { bundleIdentifier }),
              deployments,
            },
            idempotencyKey: `${android ? "android" : "ios"}:remote-deploy:${build.id}:${input.requestId}:${targetAgentId}`,
            timeoutSeconds: 7_200,
          });
          await prisma.$transaction([
            prisma.buildArtifactTransfer.update({
              where: { id: transferId },
              data: { sourceJobId, targetJobId: targetJob.id },
            }),
            prisma.buildDeployment.updateMany({
              where: { id: { in: rows.map((row) => row.id) } },
              data: {
                jobId: targetJob.id,
                transferId,
                targetAgentId,
              },
            }),
          ]);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const finishedAt = new Date();
          await prisma
            .$transaction([
              prisma.buildArtifactTransfer.update({
                where: { id: transferId },
                data: { status: "FAILED", error: message, finishedAt },
              }),
              prisma.buildDeployment.updateMany({
                where: { id: { in: rows.map((row) => row.id) } },
                data: { status: "FAILED", error: message, finishedAt },
              }),
            ])
            .catch(() => {});
          this.publish(build.id);
          throw error;
        }
      }
    }
    this.publish(build.id);
    return prisma.buildDeployment.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
      orderBy: { createdAt: "asc" },
    });
  }

  async exportArchive(input: {
    buildId: string;
    requestId: string;
    settings: unknown;
  }) {
    const prisma = await getPrismaClient();
    const existing = await prisma.buildExport.findUnique({
      where: {
        buildId_requestId: {
          buildId: input.buildId,
          requestId: input.requestId,
        },
      },
    });
    if (existing) return existing;
    const build = await prisma.build.findUnique({
      where: { id: input.buildId },
      include: { artifacts: true, worktree: true },
    });
    if (!build || build.status !== "SUCCEEDED" || !build.worktree) {
      throw new Error("A successful archive build is required");
    }
    const archive = build.artifacts.find((entry) => entry.kind === "ARCHIVE");
    if (!archive) throw new Error("Build does not contain an archive");
    const platform = storedBuildPlatform(build);
    if (!platform) throw new Error("The archive platform is unavailable");
    const settings = buildPlatformExportSettings(platform, input.settings);
    const worktree = await this.requireWorktree(
      build.worktree.id,
      IOS_EXPORT_JOB_KIND,
    );
    requirePlatformAgent(worktree.codebase.agent, platform);
    const xcodeDeveloperDir = snapshotXcode(build.snapshotJson);
    requireXcodeAgent(worktree.codebase.agent, xcodeDeveloperDir);
    const exportId = randomUUID();
    const row = await prisma.buildExport.create({
      data: {
        id: exportId,
        buildId: build.id,
        requestId: input.requestId,
        settingsSnapshotJson: JSON.stringify(settings),
        commandSummary: `${xcodeCommandPrefix(xcodeDeveloperDir)}xcrun xcodebuild -exportArchive -archivePath ${JSON.stringify(archive.relativePath)} -exportPath exports/${exportId}`,
      },
    });
    try {
      const job = await this.agentControl.createJob({
        agentId: worktree.codebase.agentId,
        codebaseId: worktree.codebaseId,
        worktreeId: worktree.id,
        kind: IOS_EXPORT_JOB_KIND,
        payload: {
          ...this.identity(worktree),
          buildId: build.id,
          exportId,
          artifactDirectory: build.artifactDirectory,
          archiveRelativePath: archive.relativePath,
          settings,
          ...(xcodeDeveloperDir && { xcodeDeveloperDir }),
          ...(platform !== "IOS" ? { platform } : {}),
        },
        idempotencyKey: `ios:export:${build.id}:${input.requestId}`,
        timeoutSeconds: 3_600,
      });
      const updated = await prisma.buildExport.update({
        where: { id: row.id },
        data: { jobId: job.id },
      });
      this.publish(build.id);
      return updated;
    } catch (error) {
      const failed = await prisma.buildExport.update({
        where: { id: row.id },
        data: {
          status: "FAILED",
          error: error instanceof Error ? error.message : String(error),
          finishedAt: new Date(),
        },
      });
      this.publish(build.id);
      return failed;
    }
  }

  /**
   * Records artifacts an agent reported in a job result. Size, checksum, and
   * metadata are refreshed on conflict so that re-running a job against the same
   * relative path does not leave a stale checksum behind — downstream callers
   * key their download cache on it.
   */
  private async upsertArtifacts(
    transaction: Prisma.TransactionClient,
    buildId: string,
    raw: unknown,
  ) {
    for (const artifact of parseBuildArtifactSnapshots(raw)) {
      const values = {
        kind: artifact.kind,
        sizeBytes: artifact.sizeBytes,
        checksum: artifact.checksum,
        metadataJson: JSON.stringify(artifact.metadata),
      };
      await transaction.buildArtifact.upsert({
        where: {
          buildId_relativePath: {
            buildId,
            relativePath: artifact.relativePath,
          },
        },
        create: {
          id: randomUUID(),
          buildId,
          relativePath: artifact.relativePath,
          ...values,
        },
        update: values,
      });
    }
  }

  private async upsertReportProjection(
    transaction: Prisma.TransactionClient,
    buildId: string,
    raw: unknown,
    source: "AUTOMATIC" | "MANUAL" | "WORKTREE",
  ) {
    const report = objectValue(raw, "build report");
    if (report.kind !== "TEST_RESULTS" && report.kind !== "CODE_COVERAGE") {
      return;
    }
    const kind = report.kind;
    const artifactValue =
      report.artifact && typeof report.artifact === "object"
        ? objectValue(report.artifact, "build report artifact")
        : null;
    const artifact =
      artifactValue && typeof artifactValue.relativePath === "string"
        ? await transaction.buildArtifact.findUnique({
            where: {
              buildId_relativePath: {
                buildId,
                relativePath: artifactValue.relativePath,
              },
            },
          })
        : null;
    const status = report.status === "READY" ? "READY" : "FAILED";
    await transaction.buildReport.upsert({
      where: { buildId_kind: { buildId, kind } },
      create: {
        id: randomUUID(),
        buildId,
        artifactId: artifact?.id ?? null,
        kind,
        source,
        status,
        summaryJson: JSON.stringify(
          report.summary && typeof report.summary === "object"
            ? report.summary
            : {},
        ),
        dataJson: JSON.stringify(
          report.data && typeof report.data === "object" ? report.data : {},
        ),
        error: typeof report.error === "string" ? report.error : null,
        finishedAt: new Date(),
      },
      update: {
        artifactId: artifact?.id ?? null,
        source,
        status,
        summaryJson: JSON.stringify(
          report.summary && typeof report.summary === "object"
            ? report.summary
            : {},
        ),
        dataJson: JSON.stringify(
          report.data && typeof report.data === "object" ? report.data : {},
        ),
        error: typeof report.error === "string" ? report.error : null,
        finishedAt: new Date(),
      },
    });
  }

  private async projectBuildCompletion(job: {
    id: string;
    agentId?: string;
    payloadJson?: string;
    status: string;
    resultJson: string | null;
    error: string | null;
    pendingCleanupLogs?: PendingBuildCleanupLog[];
  }) {
    const prisma = await getPrismaClient();
    const payload = parseJson(job.payloadJson ?? null, {}) as JsonObject | null;
    const pending =
      typeof payload?.buildId === "string" && job.agentId && job.payloadJson
        ? {
            id: payload.buildId,
            agentId: job.agentId,
            jobId: null,
            queuePayloadJson: job.payloadJson,
          }
        : null;
    const build = await prisma.build.findFirst({
      where: pending ? { OR: [{ jobId: job.id }, pending] } : { jobId: job.id },
      include: { worktree: { select: { highlightColor: true } } },
    });
    if (!build) return;
    if (job.pendingCleanupLogs?.length) {
      if (!job.agentId)
        throw new Error(
          "Agent identity is unavailable for pending cleanup logs",
        );
      // A verified completion may carry the suffix the standalone log endpoint
      // did not acknowledge. Retrying uses the same keys as the original upload.
      const entries = job.pendingCleanupLogs;
      for (let i = 0; i < entries.length; i += MAX_BUILD_LOG_BATCH) {
        const chunks = entries
          .slice(i, i + MAX_BUILD_LOG_BATCH)
          .map((entry) => buildCleanupLogChunk(job.id, entry));
        await this.appendLogChunks(job.agentId, build.id, chunks);
      }
    }
    const android = storedBuildPlatform(build) === "ANDROID";
    const result = objectValue(parseJson(job.resultJson, {}), "build result");
    const status =
      build.status === "CANCELLED"
        ? "CANCELLED"
        : buildStatusFromJob(job.status);
    const sourceStateHash =
      typeof result.sourceStateHash === "string"
        ? result.sourceStateHash
        : null;
    const finalStateHash =
      typeof result.finalStateHash === "string" ? result.finalStateHash : null;
    const observedAt =
      typeof result.codeStateObservedAt === "string" &&
      Number.isFinite(Date.parse(result.codeStateObservedAt))
        ? new Date(result.codeStateObservedAt)
        : new Date();
    const completedAt = finalStateHash ? observedAt : new Date();
    const warnings = stringArray(result.warnings);
    const xcode =
      !android && result.xcode != null
        ? parseXcodeIdentity(result.xcode)
        : null;
    let snapshotJson = build.snapshotJson;
    let notification: NotificationRecord | null = null;
    await prisma.$transaction(async (transaction) => {
      let snapshotChanged = false;
      if (sourceStateHash || warnings.length || xcode) {
        // Concurrent completion callbacks may already have projected newer warnings.
        const current = await transaction.build.findUniqueOrThrow({
          where: { id: build.id },
          select: { snapshotJson: true },
        });
        snapshotJson = current.snapshotJson;
        const snapshot = objectValue(
          parseJson(snapshotJson, {}),
          "build snapshot",
        );
        const existing = stringArray(snapshot.warnings);
        if (xcode && !snapshot.xcode) {
          snapshot.xcode = xcode;
          snapshotChanged = true;
        }
        if (warnings.some((warning) => !existing.includes(warning))) {
          snapshot.warnings = [...new Set([...existing, ...warnings])];
          snapshotChanged = true;
        }
        if (sourceStateHash) {
          const worktree = objectValue(
            snapshot.worktree ?? {},
            "build worktree snapshot",
          );
          if (worktree.codeStateHash !== sourceStateHash) {
            snapshot.worktree = { ...worktree, codeStateHash: sourceStateHash };
            snapshotChanged = true;
          }
        }
        if (snapshotChanged) snapshotJson = JSON.stringify(snapshot);
      }
      await transaction.build.update({
        where: { id: build.id },
        data: {
          ...(!build.jobId &&
            build.queuePayloadJson && {
              jobId: job.id,
              queuePayloadJson: null,
            }),
          status,
          errorCode:
            build.status === "CANCELLED" && build.errorCode === "CANCELLED"
              ? build.errorCode
              : typeof result.errorCode === "string"
                ? result.errorCode
                : job.status === "TIMED_OUT"
                  ? "TIMEOUT"
                  : status === "FAILED"
                    ? android
                      ? "GRADLE_BUILD_FAILED"
                      : "XCODEBUILD_FAILED"
                    : build.errorCode,
          error:
            (result.errorCode === AUTO_BUILD_CHECKOUT_CHANGED &&
            typeof result.error === "string"
              ? result.error
              : job.error) ??
            (typeof result.error === "string" ? result.error : build.error),
          startedAt: build.startedAt ?? new Date(),
          finishedAt: completedAt,
          ...(snapshotChanged && { snapshotJson }),
        },
      });
      if (build.worktreeId && finalStateHash) {
        await transaction.worktree.updateMany({
          where: {
            id: build.worktreeId,
            OR: [
              { lastCheckedAt: null },
              { lastCheckedAt: { lt: observedAt } },
            ],
          },
          data: {
            codeStateHash: finalStateHash,
            lastCheckedAt: observedAt,
            cleanForAutoBuild: false,
          },
        });
      }
      if (Array.isArray(result.artifacts)) {
        for (const raw of result.artifacts) {
          const artifact = objectValue(raw, "build artifact");
          if (
            typeof artifact.relativePath !== "string" ||
            typeof artifact.kind !== "string"
          )
            continue;
          await transaction.buildArtifact.upsert({
            where: {
              buildId_relativePath: {
                buildId: build.id,
                relativePath: artifact.relativePath,
              },
            },
            create: {
              id: randomUUID(),
              buildId: build.id,
              kind: artifact.kind,
              relativePath: artifact.relativePath,
              sizeBytes:
                typeof artifact.sizeBytes === "number"
                  ? artifact.sizeBytes
                  : null,
              checksum:
                typeof artifact.checksum === "string"
                  ? artifact.checksum
                  : null,
              metadataJson: JSON.stringify(
                artifact.metadata && typeof artifact.metadata === "object"
                  ? artifact.metadata
                  : {},
              ),
            },
            update: {},
          });
        }
      }
      if (Array.isArray(result.scriptExecutions)) {
        for (const raw of result.scriptExecutions) {
          const execution = objectValue(raw, "script execution");
          if (
            typeof execution.phase !== "string" ||
            typeof execution.position !== "number"
          )
            continue;
          await transaction.buildScriptExecution.updateMany({
            where: {
              buildId: build.id,
              phase: execution.phase,
              position: execution.position,
            },
            data: {
              status:
                typeof execution.status === "string"
                  ? execution.status
                  : "FAILED",
              exitCode:
                typeof execution.exitCode === "number"
                  ? execution.exitCode
                  : null,
              durationMs:
                typeof execution.durationMs === "number"
                  ? execution.durationMs
                  : null,
              causedBuildFailure: execution.causedBuildFailure === true,
              outputRelativePath:
                typeof execution.outputRelativePath === "string"
                  ? execution.outputRelativePath
                  : null,
              error:
                typeof execution.error === "string" ? execution.error : null,
            },
          });
        }
      }
      if (Array.isArray(result.reports)) {
        for (const raw of result.reports) {
          const candidate =
            raw && typeof raw === "object" && !Array.isArray(raw)
              ? (raw as JsonObject)
              : {};
          await this.upsertReportProjection(
            transaction,
            build.id,
            raw,
            candidate.kind === "CODE_COVERAGE" ? "WORKTREE" : "AUTOMATIC",
          );
        }
      }
      if (
        this.notifications &&
        (status === "SUCCEEDED" || status === "FAILED")
      ) {
        const notificationSnapshot = objectValue(
          parseJson(snapshotJson, {}),
          "build notification snapshot",
        );
        const repository = objectValue(
          notificationSnapshot.repository ?? {},
          "build repository snapshot",
        );
        const configuration = objectValue(
          notificationSnapshot.configuration ?? {},
          "build configuration snapshot",
        );
        const worktree = objectValue(
          notificationSnapshot.worktree ?? {},
          "build worktree snapshot",
        );
        const context = [
          typeof repository.name === "string" ? repository.name : null,
          typeof configuration.name === "string" ? configuration.name : null,
          typeof worktree.branch === "string"
            ? worktree.branch
            : typeof worktree.folder === "string"
              ? worktree.folder
              : null,
        ].filter((value): value is string => Boolean(value));
        notification = await this.notifications.recordInTransaction(
          transaction,
          {
            dedupeKey: `${android ? "android" : "ios"}-build:${build.id}:${status}`,
            typeKey: android
              ? status === "SUCCEEDED"
                ? "ANDROID_BUILD_SUCCEEDED"
                : "ANDROID_BUILD_FAILED"
              : status === "SUCCEEDED"
                ? "IOS_BUILD_SUCCEEDED"
                : "IOS_BUILD_FAILED",
            title: `${buildPlatformName(storedBuildPlatform(build))} build ${status === "SUCCEEDED" ? "succeeded" : "failed"}`,
            body: context.join(" · ") || `Build ${build.id}`,
            href: `/dashboard/builds/${build.id}`,
            resourceKind: "BUILD",
            resourceId: build.id,
            worktreeId: build.worktreeId,
            highlightColor: build.worktree?.highlightColor ?? null,
          },
        );
      }
    });
    this.publish(build.id);
    this.notifications?.created(notification);
    if (status === "SUCCEEDED" && !android) {
      await this.queueAutomaticExport(build.id, snapshotJson);
    }
  }

  private async queueAutomaticExport(buildId: string, snapshotJson: string) {
    const snapshot = objectValue(parseJson(snapshotJson, {}), "build snapshot");
    const configuration = objectValue(
      snapshot.configuration ?? {},
      "build configuration snapshot",
    );
    if (configuration.autoExport !== true) return;
    const settings = configuration.exportSettings;
    try {
      await this.exportArchive({
        buildId,
        requestId: "automatic",
        settings,
      });
    } catch (error) {
      const prisma = await getPrismaClient();
      const message = error instanceof Error ? error.message : String(error);
      await prisma.buildExport.upsert({
        where: {
          buildId_requestId: { buildId, requestId: "automatic" },
        },
        create: {
          id: randomUUID(),
          buildId,
          requestId: "automatic",
          status: "FAILED",
          settingsSnapshotJson: JSON.stringify(settings ?? {}),
          commandSummary: "Automatic archive export",
          error: message,
          finishedAt: new Date(),
        },
        update: {
          status: "FAILED",
          error: message,
          finishedAt: new Date(),
        },
      });
      this.publish(buildId);
    }
  }

  private async projectGeneratedReportCompletion(job: {
    id: string;
    status: string;
    payloadJson: string;
    resultJson: string | null;
    error: string | null;
  }) {
    const payload = objectValue(
      parseJson(job.payloadJson, {}),
      "build report payload",
    );
    if (typeof payload.buildId !== "string") return;
    const buildId = payload.buildId;
    const result = objectValue(
      parseJson(job.resultJson, {}),
      "build report result",
    );
    const prisma = await getPrismaClient();
    await prisma.$transaction(async (transaction) => {
      await this.upsertArtifacts(transaction, buildId, result.artifacts);
      if (result.report && typeof result.report === "object") {
        await this.upsertReportProjection(
          transaction,
          buildId,
          result.report,
          payload.source === "WORKTREE" ? "WORKTREE" : "MANUAL",
        );
      } else {
        const kind =
          payload.reportKind === "CODE_COVERAGE"
            ? "CODE_COVERAGE"
            : "TEST_RESULTS";
        await transaction.buildReport.upsert({
          where: { buildId_kind: { buildId, kind } },
          create: {
            id: randomUUID(),
            buildId,
            kind,
            source: payload.source === "WORKTREE" ? "WORKTREE" : "MANUAL",
            status: "FAILED",
            error: job.error || "Report generation failed",
            finishedAt: new Date(),
          },
          update: {
            status: "FAILED",
            error: job.error || "Report generation failed",
            finishedAt: new Date(),
          },
        });
      }
    });
    this.publish(buildId);
  }

  async reportDeploymentLaunched(
    agentId: string,
    input: {
      jobId: string;
      deploymentId: string;
      launchedAt: string;
    },
  ): Promise<boolean> {
    const launchedAt = new Date(input.launchedAt);
    if (
      !/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(input.launchedAt) ||
      !Number.isFinite(launchedAt.getTime())
    ) {
      throw new Error(
        "Launch time must be an ISO 8601 timestamp with a UTC offset",
      );
    }
    const prisma = await getPrismaClient();
    const separatorId = await prisma.$transaction(async (transaction) => {
      const deployment = await transaction.buildDeployment.findUnique({
        where: { id: input.deploymentId },
        include: { job: { select: { agentId: true, kind: true } } },
      });
      if (
        !deployment ||
        deployment.jobId !== input.jobId ||
        deployment.job?.agentId !== agentId ||
        ![
          IOS_DEPLOY_JOB_KIND,
          IOS_REMOTE_DEPLOY_JOB_KIND,
          ANDROID_DEPLOY_JOB_KIND,
          ANDROID_REMOTE_DEPLOY_JOB_KIND,
        ].includes(deployment.job.kind)
      ) {
        throw new Error("Deployment not found for this agent job");
      }
      return this.persistDeploymentLaunch(transaction, deployment, launchedAt);
    });
    if (separatorId)
      this.telemetry?.notifyChange([separatorId], "BUILD_RUN_SEPARATOR_ADDED");
    return true;
  }

  private async persistDeploymentLaunch(
    transaction: Prisma.TransactionClient,
    deployment: { id: string; buildId: string; batchId: string },
    launchedAt: Date,
  ): Promise<string | null> {
    await transaction.buildDeployment.updateMany({
      where: {
        id: deployment.id,
        OR: [{ launchedAt: null }, { launchedAt: { gt: launchedAt } }],
      },
      data: { launchedAt },
    });
    if (!this.telemetry) return null;
    const separatorKey = `build-run:${deployment.batchId}`;
    const separator = await transaction.telemetryEntry.upsert({
      where: { separatorKey },
      create: {
        id: randomUUID(),
        entryType: "SEPARATOR",
        separatorKind: "BUILD_RUN",
        separatorKey,
        separatorName: "Build run",
        buildId: deployment.buildId,
        clientTime: launchedAt,
      },
      update: {},
    });
    await transaction.telemetryEntry.updateMany({
      where: { separatorKey, clientTime: { gt: launchedAt } },
      data: { clientTime: launchedAt },
    });
    return separator.id;
  }

  private async projectDeploymentCompletion(job: {
    id: string;
    status: string;
    resultJson: string | null;
    error: string | null;
    finishedAt?: Date | null;
  }) {
    const prisma = await getPrismaClient();
    const rows = await prisma.buildDeployment.findMany({
      where: { jobId: job.id },
    });
    if (!rows.length) return;
    const result = objectValue(
      parseJson(job.resultJson, {}),
      "deployment result",
    );
    const outcomes = Array.isArray(result.deployments)
      ? result.deployments
      : [];
    for (const row of rows) {
      const outcome = outcomes
        .map((value) => objectValue(value, "deployment outcome"))
        .find((value) => value.id === row.id);
      const status =
        typeof outcome?.status === "string"
          ? outcome.status
          : buildStatusFromJob(job.status);
      await prisma.buildDeployment.update({
        where: { id: row.id },
        data: {
          status,
          error: typeof outcome?.error === "string" ? outcome.error : job.error,
          outputRelativePath:
            typeof outcome?.outputRelativePath === "string"
              ? outcome.outputRelativePath
              : null,
          startedAt: row.startedAt ?? new Date(),
          finishedAt: job.finishedAt ?? new Date(),
        },
      });
      if (status === "SUCCEEDED") {
        const reportedTime =
          typeof outcome?.launchedAt === "string"
            ? new Date(outcome.launchedAt)
            : null;
        const launchedAt =
          row.launchedAt ??
          (reportedTime && Number.isFinite(reportedTime.getTime())
            ? reportedTime
            : (job.finishedAt ?? new Date()));
        const separatorId = await prisma.$transaction((transaction) =>
          this.persistDeploymentLaunch(transaction, row, launchedAt),
        );
        if (separatorId)
          this.telemetry?.notifyChange(
            [separatorId],
            "BUILD_RUN_SEPARATOR_ADDED",
          );
      }
    }
    const transferIds = [
      ...new Set(
        rows
          .map((row) => row.transferId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    for (const transferId of transferIds) {
      const failed = rows.some((row) => {
        const outcome = outcomes
          .map((value) => objectValue(value, "deployment outcome"))
          .find((value) => value.id === row.id);
        return outcome?.status !== "SUCCEEDED";
      });
      await prisma.buildArtifactTransfer.update({
        where: { id: transferId },
        data: {
          status: failed || job.status !== "SUCCEEDED" ? "FAILED" : "SUCCEEDED",
          error:
            failed || job.status !== "SUCCEEDED"
              ? job.error || "One or more remote deployments failed"
              : null,
          finishedAt: new Date(),
        },
      });
    }
    this.publish(rows[0]!.buildId);
  }

  private async projectExportCompletion(job: {
    id: string;
    status: string;
    resultJson: string | null;
    error: string | null;
  }) {
    const prisma = await getPrismaClient();
    const row = await prisma.buildExport.findFirst({
      where: { jobId: job.id },
    });
    if (!row) return;
    const result = objectValue(parseJson(job.resultJson, {}), "export result");
    const detail = typeof result.error === "string" ? result.error.trim() : "";
    await prisma.buildExport.update({
      where: { id: row.id },
      data: {
        status: buildStatusFromJob(job.status),
        error:
          job.status === "FAILED" &&
          detail &&
          (!job.error || /^Process exited with code /.test(job.error))
            ? detail
            : (job.error ?? (detail || null)),
        outputRelativePath:
          typeof result.outputRelativePath === "string"
            ? result.outputRelativePath
            : null,
        startedAt: row.startedAt ?? new Date(),
        finishedAt: new Date(),
      },
    });
    if (
      job.status === "SUCCEEDED" &&
      typeof result.outputRelativePath === "string"
    ) {
      const outputRelativePath = result.outputRelativePath;
      // One transaction so a subscriber woken by publish() never observes the
      // export directory without the IPA that was exported into it.
      await prisma.$transaction(async (transaction) => {
        await transaction.buildArtifact.upsert({
          where: {
            buildId_relativePath: {
              buildId: row.buildId,
              relativePath: outputRelativePath,
            },
          },
          create: {
            id: randomUUID(),
            buildId: row.buildId,
            kind: "EXPORT",
            relativePath: outputRelativePath,
            sizeBytes:
              typeof result.sizeBytes === "number" ? result.sizeBytes : null,
            metadataJson: JSON.stringify({ exportId: row.id }),
          },
          update: {},
        });
        await this.upsertArtifacts(transaction, row.buildId, result.artifacts);
      });
    }
    this.publish(row.buildId);
  }
}

export { buildInclude, parseJson };
