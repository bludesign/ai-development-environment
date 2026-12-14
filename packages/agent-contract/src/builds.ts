export const IOS_SOURCE_DISCOVER_JOB_KIND = "ios.source.discover";
export const IOS_XCODES_INSPECT_JOB_KIND = "ios.xcodes.inspect";
export const IOS_SOURCE_PARSE_JOB_KIND = "ios.source.parse";
export const IOS_DESTINATIONS_JOB_KIND = "ios.destinations.inspect";
export const IOS_RUN_DESTINATIONS_JOB_KIND = "ios.runDestinations.inspect";
export const IOS_BUILD_JOB_KIND = "ios.build.run";
export const IOS_BUILD_DELETE_JOB_KIND = "ios.build.delete";
export const IOS_ARTIFACT_DOWNLOAD_JOB_KIND = "ios.artifact.download";
export const IOS_DEPLOY_JOB_KIND = "ios.build.deploy";
export const IOS_AGENT_RUN_DESTINATIONS_JOB_KIND =
  "ios.agentRunDestinations.inspect";
export const IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND =
  "ios.artifact.transfer.upload";
export const IOS_REMOTE_DEPLOY_JOB_KIND = "ios.build.remoteDeploy";
export const IOS_EXPORT_JOB_KIND = "ios.archive.export";
export const IOS_TEST_RESULTS_JOB_KIND = "ios.test-results.parse";
export const IOS_COVERAGE_REPORT_JOB_KIND = "ios.coverage.generate";
export const IOS_SIGNING_INSPECT_JOB_KIND = "ios.signing.inspect";
export const XCODE_MULTIPLATFORM_BUILD_CAPABILITY =
  "xcode.build.multiplatform.v1";
// v2 verifies initialized nested submodules and treats incomplete status as a retryable skip.
export const CLEAN_WORKTREE_BUILD_CAPABILITY = "build.clean-worktree.v2";
export const AUTO_BUILD_READINESS_CAPABILITY =
  "worktree.auto-build-readiness.v1";
export const AUTO_BUILD_CHECKOUT_CHANGED = "AUTO_BUILD_CHECKOUT_CHANGED";

export const ANDROID_BUILD_JOB_KIND = "android.build.run";
export const ANDROID_BUILD_DESTINATION = {
  type: "HOST",
  platformId: "ANDROID",
  platform: "Android",
  id: "android",
  name: "Android",
  osVersion: null,
  state: null,
} as const;
export const ANDROID_SOURCE_DISCOVER_JOB_KIND = "android.source.discover";
export const ANDROID_SOURCE_INSPECT_JOB_KIND = "android.source.inspect";
export const ANDROID_BUILD_DELETE_JOB_KIND = "android.build.delete";
export const ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND = "android.artifact.download";
export const ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND =
  "android.artifact.transfer.upload";
export const ANDROID_RUN_DESTINATIONS_JOB_KIND =
  "android.runDestinations.inspect";
export const ANDROID_DEPLOY_JOB_KIND = "android.build.deploy";
export const ANDROID_REMOTE_DEPLOY_JOB_KIND = "android.build.remoteDeploy";
export const ANDROID_BUILD_JOB_KINDS = [
  ANDROID_BUILD_JOB_KIND,
  ANDROID_SOURCE_DISCOVER_JOB_KIND,
  ANDROID_SOURCE_INSPECT_JOB_KIND,
  ANDROID_BUILD_DELETE_JOB_KIND,
  ANDROID_ARTIFACT_DOWNLOAD_JOB_KIND,
  ANDROID_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  ANDROID_RUN_DESTINATIONS_JOB_KIND,
  ANDROID_DEPLOY_JOB_KIND,
  ANDROID_REMOTE_DEPLOY_JOB_KIND,
] as const;

export function isBuildRunJob(kind: string): boolean {
  return kind === IOS_BUILD_JOB_KIND || kind === ANDROID_BUILD_JOB_KIND;
}

export type BuildLogChunk = {
  scope: string;
  scopeId: string;
  sequence: number;
  phase: string;
  stream: "STDOUT" | "STDERR" | "SYSTEM";
  dataBase64: string;
  byteLength: number;
  createdAt: string;
};

export type PendingBuildCleanupLog = {
  sequence: number;
  message: string;
  createdAt: string;
};

/** Both live uploads and verified completion retries address the same log entry. */
export function buildCleanupLogChunk(
  jobId: string,
  entry: PendingBuildCleanupLog,
): BuildLogChunk {
  const data = Buffer.from(`[Cleanup] ${entry.message}\r\n`);
  return {
    scope: "CLEANUP",
    scopeId: jobId,
    sequence: entry.sequence,
    phase: "CLEANUP",
    stream: "SYSTEM",
    dataBase64: data.toString("base64"),
    byteLength: data.length,
    createdAt: entry.createdAt,
  };
}

export type BuildScriptExecutionProgress = {
  phase: "PRE_BUILD" | "POST_BUILD";
  position: number;
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "TIMED_OUT" | "CANCELLED";
  exitCode?: number | null;
  durationMs?: number | null;
  causedBuildFailure?: boolean | null;
  outputRelativePath?: string | null;
  error?: string | null;
};

export type BuildProgressReport = {
  buildId: string;
  status: "PREPARING" | "RUNNING";
  startedAt?: string | null;
  errorCode?: string | null;
  error?: string | null;
  scriptExecutions?: BuildScriptExecutionProgress[] | null;
};

export const IOS_BUILD_JOB_KINDS = [
  IOS_SOURCE_DISCOVER_JOB_KIND,
  IOS_XCODES_INSPECT_JOB_KIND,
  IOS_SOURCE_PARSE_JOB_KIND,
  IOS_DESTINATIONS_JOB_KIND,
  IOS_RUN_DESTINATIONS_JOB_KIND,
  IOS_BUILD_JOB_KIND,
  IOS_BUILD_DELETE_JOB_KIND,
  IOS_ARTIFACT_DOWNLOAD_JOB_KIND,
  IOS_DEPLOY_JOB_KIND,
  IOS_AGENT_RUN_DESTINATIONS_JOB_KIND,
  IOS_ARTIFACT_TRANSFER_UPLOAD_JOB_KIND,
  IOS_REMOTE_DEPLOY_JOB_KIND,
  IOS_EXPORT_JOB_KIND,
  IOS_TEST_RESULTS_JOB_KIND,
  IOS_COVERAGE_REPORT_JOB_KIND,
  IOS_SIGNING_INSPECT_JOB_KIND,
] as const;

export const BUILD_ACTIONS = [
  "BUILD",
  "TEST",
  "ANALYZE",
  "ARCHIVE",
  "BUILD_FOR_TESTING",
  "TEST_WITHOUT_BUILDING",
] as const;
export type BuildAction = (typeof BUILD_ACTIONS)[number];

export const GENERIC_BUILD_DESTINATION_ACTIONS: readonly BuildAction[] = [
  "BUILD",
  "ANALYZE",
  "ARCHIVE",
  "BUILD_FOR_TESTING",
];

export const BUILD_SOURCE_KINDS = ["PROJECT", "WORKSPACE", "PACKAGE"] as const;
export type BuildSourceKind = (typeof BUILD_SOURCE_KINDS)[number];

export const BUILD_CONFIGURATION_ICON_KEYS = [
  "apple",
  "app-window",
  "archive",
  "beaker",
  "box",
  "bug",
  "code",
  "gauge",
  "hammer",
  "layers",
  "package",
  "play",
  "rocket",
  "shield",
  "smartphone",
  "sparkles",
  "terminal",
  "test-tube",
  "wrench",
] as const;
export type BuildConfigurationIconKey =
  (typeof BUILD_CONFIGURATION_ICON_KEYS)[number];

export const BUILD_DESTINATION_TYPES = [
  "SIMULATOR",
  "PHYSICAL_DEVICE",
  "LOCAL_MAC",
] as const;
export type BuildDestinationType = (typeof BUILD_DESTINATION_TYPES)[number];

export const BUILD_PLATFORMS = [
  "IOS",
  "TVOS",
  "WATCHOS",
  "VISIONOS",
  "MACOS",
  "MAC_CATALYST",
  "MACOS_DESIGNED_FOR_IPAD",
  "VISIONOS_DESIGNED_FOR_IPAD",
  "ANDROID",
] as const;
export type BuildPlatform = (typeof BUILD_PLATFORMS)[number];

export const BUILD_SCRIPT_FAILURE_BEHAVIORS = [
  "FAIL_BUILD",
  "CONTINUE",
] as const;
export type BuildScriptFailureBehavior =
  (typeof BUILD_SCRIPT_FAILURE_BEHAVIORS)[number];

export const BUILD_SCRIPT_LOCK_SCOPES = [
  "WORKTREE",
  "CODEBASE",
  "AGENT",
] as const;
export type BuildScriptLockScope = (typeof BUILD_SCRIPT_LOCK_SCOPES)[number];

export const APPROVED_BUILD_SETTING_OVERRIDES = [
  "ONLY_ACTIVE_ARCH",
  "SWIFT_ACTIVE_COMPILATION_CONDITIONS",
  "SWIFT_OPTIMIZATION_LEVEL",
  "GCC_PREPROCESSOR_DEFINITIONS",
  "OTHER_SWIFT_FLAGS",
  "ENABLE_TESTABILITY",
  "DEBUG_INFORMATION_FORMAT",
  "VALIDATE_PRODUCT",
  "MARKETING_VERSION",
  "CURRENT_PROJECT_VERSION",
] as const;
export type ApprovedBuildSettingOverride =
  (typeof APPROVED_BUILD_SETTING_OVERRIDES)[number];

export type BuildSourceSnapshot = {
  kind: BuildSourceKind;
  relativePath: string;
};

export type BuildDestination = {
  deviceType?: string | null;
  type: BuildDestinationType;
  id: string;
  name: string;
  platform: string;
  platformId?: BuildPlatform;
  architecture?: string | null;
  variant?: string | null;
  xcodeId?: string | null;
  unavailableReason?: string | null;
  osVersion: string | null;
  state: string | null;
  generic?: boolean;
  available?: boolean;
};

const xcodePlatforms: Record<Exclude<BuildPlatform, "ANDROID">, string> = {
  IOS: "iOS",
  TVOS: "tvOS",
  WATCHOS: "watchOS",
  VISIONOS: "visionOS",
  MACOS: "macOS",
  MAC_CATALYST: "macOS",
  MACOS_DESIGNED_FOR_IPAD: "macOS",
  VISIONOS_DESIGNED_FOR_IPAD: "visionOS",
};

export function buildPlatformForXcode(
  platform: string,
  variant?: string | null,
): BuildPlatform | null {
  const name = platform.toLowerCase().replace(/ simulator$/, "");
  const designedForIOS = variant?.toLowerCase().startsWith("designed for ");
  switch (name) {
    case "ios":
    case "ipados":
      return "IOS";
    case "tvos":
      return "TVOS";
    case "watchos":
      return "WATCHOS";
    case "xros":
    case "visionos":
      return designedForIOS ? "VISIONOS_DESIGNED_FOR_IPAD" : "VISIONOS";
    case "macos":
      if (designedForIOS) return "MACOS_DESIGNED_FOR_IPAD";
      return variant?.toLowerCase() === "mac catalyst"
        ? "MAC_CATALYST"
        : "MACOS";
    default:
      return null;
  }
}

export function buildDestinationPlatform(
  destination: BuildDestination,
): BuildPlatform {
  return (
    destination.platformId ??
    buildPlatformForXcode(destination.platform, destination.variant) ??
    "IOS"
  );
}

export function buildXcodePlatform(
  platform: BuildPlatform,
  type: BuildDestinationType,
): string {
  if (platform === "ANDROID")
    throw new Error("Android uses Gradle destinations");
  const name = xcodePlatforms[platform];
  return type === "SIMULATOR" ? `${name} Simulator` : name;
}

export function buildDestinationSpecifier(
  destination: BuildDestination,
): string {
  const platform = buildDestinationPlatform(destination);
  const specifier = [
    `platform=${buildXcodePlatform(platform, destination.type)}`,
  ];
  if (platform === "MAC_CATALYST") specifier.push("variant=Mac Catalyst");
  if (platform.endsWith("_DESIGNED_FOR_IPAD")) {
    // Xcode's display label contains a comma, which is a destination delimiter.
    specifier.push("variant=Designed for iPad");
  }
  if (!destination.generic) {
    const id = destination.xcodeId ?? destination.id;
    if (!/^[a-zA-Z0-9._:-]+$/.test(id))
      throw new Error("Invalid Xcode destination ID");
    specifier.push(`id=${id}`);
    if (destination.architecture) {
      if (!/^[a-zA-Z0-9_]+$/.test(destination.architecture))
        throw new Error("Invalid Xcode destination architecture");
      specifier.push(`arch=${destination.architecture}`);
    }
  }
  return `${destination.generic ? "generic/" : ""}${specifier.join(",")}`;
}

export function isArchiveBuildDestination(
  destination: BuildDestination,
): boolean {
  return (
    destination.generic === true &&
    destination.type !== "SIMULATOR" &&
    !buildDestinationPlatform(destination).endsWith("_DESIGNED_FOR_IPAD")
  );
}

export function genericBuildDestinations(
  action: BuildAction,
  platforms?: readonly BuildPlatform[],
): BuildDestination[] {
  if (!GENERIC_BUILD_DESTINATION_ACTIONS.includes(action)) return [];
  return (platforms ?? ["IOS"]).flatMap((platformId): BuildDestination[] => {
    if (platformId === "ANDROID" || platformId.endsWith("_DESIGNED_FOR_IPAD"))
      return [];
    const platform = xcodePlatforms[platformId];
    const id = `generic-${platformId.toLowerCase().replaceAll("_", "-")}`;
    const mac = platformId === "MACOS" || platformId === "MAC_CATALYST";
    const variant = platformId === "MAC_CATALYST" ? "Mac Catalyst" : null;
    const physical: BuildDestination = {
      type: mac ? "LOCAL_MAC" : "PHYSICAL_DEVICE",
      id,
      name: mac
        ? variant
          ? `Any Mac (${variant})`
          : "Any Mac"
        : `Any Physical ${platform} Device`,
      platform,
      ...(platforms ? { platformId } : {}),
      ...(variant ? { variant } : {}),
      osVersion: null,
      state: null,
      generic: true,
    };
    if (action === "ARCHIVE" || mac) return [physical];
    return [
      {
        type: "SIMULATOR",
        id: `${id}-simulator`,
        name: `Any ${platform} Simulator`,
        platform: `${platform} Simulator`,
        ...(platforms ? { platformId } : {}),
        osVersion: null,
        state: null,
        generic: true,
      },
      physical,
    ];
  });
}

export type BuildAdvancedSettings = {
  /** Null inherits the build agent's active developer directory. */
  xcodeDeveloperDir: string | null;
  packageResolution:
    "DEFAULT" | "RESOLVED_ONLY" | "SKIP_UPDATES" | "DISABLE_AUTOMATIC";
  disablePackageRepositoryCache: boolean;
  signingStyle: "PROJECT_DEFAULT" | "AUTOMATIC" | "MANUAL";
  developmentTeam: string | null;
  codeSignIdentity: string | null;
  provisioningProfileSpecifier: string | null;
  productBundleIdentifier: string | null;
  allowProvisioningUpdates: boolean;
  allowProvisioningDeviceRegistration: boolean;
  testPlan: string | null;
  codeCoverage: boolean;
  parseTestResults: boolean;
  parallelTesting: boolean | null;
  parallelTestingWorkers: number | null;
  /**
   * Keep the build's dSYMs for crash symbolication. Null is automatic: on for
   * archives, whose dSYMs are the ones shipped builds crash with, and off for
   * everything else. See `resolveCollectDsyms`.
   */
  collectDsyms: boolean | null;
  onlyTesting: string[];
  skipTesting: string[];
  buildSettingOverrides: Partial<Record<ApprovedBuildSettingOverride, string>>;
  priorBuildForTestingId: string | null;
  priorTestProductsPath: string | null;
  priorXctestrunPath: string | null;
};

export const DEFAULT_BUILD_ADVANCED_SETTINGS: BuildAdvancedSettings = {
  xcodeDeveloperDir: null,
  packageResolution: "DEFAULT",
  disablePackageRepositoryCache: false,
  signingStyle: "PROJECT_DEFAULT",
  developmentTeam: null,
  codeSignIdentity: null,
  provisioningProfileSpecifier: null,
  productBundleIdentifier: null,
  allowProvisioningUpdates: false,
  allowProvisioningDeviceRegistration: false,
  testPlan: null,
  codeCoverage: false,
  parseTestResults: true,
  parallelTesting: null,
  parallelTestingWorkers: null,
  collectDsyms: null,
  onlyTesting: [],
  skipTesting: [],
  buildSettingOverrides: {},
  priorBuildForTestingId: null,
  priorTestProductsPath: null,
  priorXctestrunPath: null,
};

/** Artifact kind for the zipped dSYM bundles a build kept. */
export const DSYMS_ARTIFACT_KIND = "DSYMS";
/** File name of that zip inside the build folder. */
export const DSYMS_ARTIFACT_FILENAME = "dSYMs.zip";

/**
 * Whether a build keeps its dSYMs. Automatic (null) collects them for archives
 * only: those are the builds that reach devices and later crash, while debug
 * builds for the simulator would fill the dSYM table with symbols nobody needs.
 */
export function resolveCollectDsyms(
  settings: Pick<BuildAdvancedSettings, "collectDsyms">,
  action: BuildAction,
): boolean {
  return settings.collectDsyms ?? action === "ARCHIVE";
}

export type BuildScriptSnapshot = {
  id: string;
  name: string;
  preBuildScript: string | null;
  postBuildScript: string | null;
  timeoutSeconds: number;
  failureBehavior: BuildScriptFailureBehavior;
  lockScope?: BuildScriptLockScope;
  position: number;
};

export const BUILD_ENDPOINT_PATHS = {
  consoleLogs: "/api/telemetry/console-logs",
  analyticsEvents: "/api/telemetry/analytics-events",
  apnsRegistration: "/api/ios/apns-devices",
  crashReports: "/api/public/crashes",
  dsyms: "/api/dsyms",
  dsymUploads: "/api/dsyms/uploads",
  dsymUpload: "/api/dsyms/uploads/{uploadId}",
  dsymUploadComplete: "/api/dsyms/uploads/{uploadId}/complete",
} as const;
export type BuildEndpointPaths = {
  [K in keyof typeof BUILD_ENDPOINT_PATHS]: string;
};
export type BuildServerSettings = {
  localBaseUrl: string;
  remoteBaseUrl: string;
  proxyBaseUrl: string | null;
  selectedUrlKind: "LOCAL" | "REMOTE" | "PROXY";
  selectedBaseUrl: string;
};
export type BuildTelemetrySettings = {
  consoleCollectionEnabled: boolean;
  analyticsCollectionEnabled: boolean;
};

export type BuildWorktreeIdentity = {
  codebaseId: string;
  worktreeId: string;
  branch?: string | null;
  folder: string;
  gitDirectory: string;
  expectedOrigin: string;
  headSha: string | null;
  baseBranch?: string | null;
};

export type BuildSourceDiscoverPayload = BuildWorktreeIdentity;
export type XcodeIdentity = {
  version: string;
  buildNumber: string;
  developerDir: string;
};
export type XcodeInstallation = XcodeIdentity & {
  isDefault: boolean;
};
export type BuildSourceParsePayload = BuildWorktreeIdentity & {
  xcodeDeveloperDir?: string | null;
  source: BuildSourceSnapshot;
  scheme: string | null;
  configuration: string | null;
  platform?: BuildPlatform;
};
export type BuildDestinationsPayload = BuildWorktreeIdentity & {
  xcodeDeveloperDir?: string | null;
  source: BuildSourceSnapshot;
  scheme: string;
  configuration: string;
  action: BuildAction;
  platform?: BuildPlatform;
};
export type BuildRunDestinationsPayload = BuildWorktreeIdentity & {
  destinationType: BuildDestinationType;
  platform?: BuildPlatform;
  platforms?: BuildPlatform[];
};

export type BuildAgentRunDestinationsPayload = {
  destinationType: BuildDestinationType;
  platform?: BuildPlatform;
  platforms?: BuildPlatform[];
};

export type BuildJobPayload = BuildWorktreeIdentity & {
  buildId: string;
  artifactDirectory: string;
  /** Actual toolchain that produced the captured test products, when recorded. */
  priorXcode?: XcodeIdentity;
  requireCleanWorktree?: boolean;
  /** Stable, worktree-owned Xcode cache directory. Absent on legacy jobs. */
  derivedDataPath?: string;
  source: BuildSourceSnapshot;
  scheme: string;
  configuration: string;
  action: BuildAction;
  destination: BuildDestination;
  advancedSettings: BuildAdvancedSettings;
  scripts: BuildScriptSnapshot[];
  /** Optional only for jobs queued by a server version that predates telemetry. */
  telemetry?: BuildTelemetrySettings;
  server?: BuildServerSettings;
  endpointPaths?: BuildEndpointPaths;
  worktreeCoverage?: boolean;
};

export const BUILD_REPORT_KINDS = ["TEST_RESULTS", "CODE_COVERAGE"] as const;
export type BuildReportKind = (typeof BUILD_REPORT_KINDS)[number];

export type BuildReportPayload = BuildDeletePayload & {
  xcodeDeveloperDir?: string | null;
  reportKind: BuildReportKind;
  source: "MANUAL" | "WORKTREE";
};

export type BuildDeploymentPayload = BuildWorktreeIdentity & {
  buildId: string;
  artifactDirectory: string;
  artifactRelativePath: string;
  bundleIdentifier: string;
  deployments: Array<{ id: string; destination: BuildDestination }>;
};

export type BuildDeletePayload = {
  buildId: string;
  artifactDirectory: string;
  codebaseId: string;
};

export type BuildArtifactDownloadPayload = BuildDeletePayload & {
  artifactRelativePath: string;
  uploadId: string;
};

export type BuildArtifactTransferUploadPayload = {
  transferId: string;
  buildId: string;
  artifactDirectory: string;
  artifactRelativePath: string;
};

export type BuildRemoteDeploymentPayload = {
  transferId: string;
  buildId: string;
  bundleIdentifier: string;
  deployments: Array<{ id: string; destination: BuildDestination }>;
};

export type BuildExportSettings = {
  method: BuildExportMethod;
  signingStyle: "AUTOMATIC" | "MANUAL";
  teamId: string | null;
  signingCertificate: string | null;
  provisioningProfiles: Record<string, string>;
  uploadSymbols: boolean;
  manageAppVersionAndBuildNumber: boolean;
  testFlightInternalTestingOnly: boolean;
  stripSwiftSymbols: boolean;
  thinning: string | null;
  iCloudContainerEnvironment: "Development" | "Production" | null;
  distributionBundleIdentifier: string | null;
};

export type BuildArtifactSnapshot = {
  kind: string;
  relativePath: string;
  sizeBytes: number | null;
  checksum: string | null;
  metadata: Record<string, unknown>;
};

export type BuildExportPayload = BuildWorktreeIdentity & {
  xcodeDeveloperDir?: string | null;
  buildId: string;
  exportId: string;
  artifactDirectory: string;
  archiveRelativePath: string;
  settings: BuildExportSettings;
  platform?: BuildPlatform;
};

type JsonObject = Record<string, unknown>;

function objectValue(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as JsonObject;
}

function stringValue(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function nullableString(value: unknown, name: string): string | null {
  return value === null || value === undefined
    ? null
    : stringValue(value, name);
}

function booleanValue(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function enumValue<T extends readonly string[]>(
  value: unknown,
  values: T,
  name: string,
): T[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new Error(`${name} is invalid`);
  }
  return value as T[number];
}

function safeRelativePath(value: unknown, name: string): string {
  const path = stringValue(value, name);
  if (
    path.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.split(/[\\/]/).includes("..") ||
    path.includes("\0")
  ) {
    throw new Error(`${name} must stay within the worktree`);
  }
  return path.replaceAll("\\", "/");
}

function safeAbsolutePath(value: unknown, name: string): string {
  const path = stringValue(value, name);
  if (
    !path.startsWith("/") ||
    path.split("/").includes("..") ||
    path.includes("\0")
  ) {
    throw new Error(`${name} must be an absolute normalized path`);
  }
  return path;
}

/** Shell-quoted prefix for the displayed Xcode command. */
export function xcodeCommandPrefix(developerDir: string | null) {
  return developerDir
    ? `DEVELOPER_DIR='${developerDir.replaceAll("'", "'\\''")}' `
    : "";
}

/** Normalize a full Xcode bundle or its developer directory on any client. */
export function parseXcodeDeveloperDir(value: unknown): string | null {
  if (value == null) return null;
  const raw = stringValue(value, "Xcode path");
  const path = safeAbsolutePath(raw.trim().replace(/\/+$/, ""), "Xcode path");
  if (
    /\p{Cc}/u.test(raw) ||
    path.includes("//") ||
    path.split("/").includes(".") ||
    !/\/[^/]+\.app(?:\/Contents\/Developer)?$/.test(path)
  ) {
    throw new Error(
      "Select a full Xcode installation using its absolute .app or .app/Contents/Developer path",
    );
  }
  return path.endsWith(".app") ? `${path}/Contents/Developer` : path;
}

export function parseXcodeIdentity(value: unknown): XcodeIdentity {
  const input = objectValue(value, "Xcode installation");
  const developerDir = parseXcodeDeveloperDir(input.developerDir);
  if (!developerDir) throw new Error("Missing Xcode developer directory");
  return {
    developerDir,
    version: stringValue(input.version, "Xcode version"),
    buildNumber: stringValue(input.buildNumber, "Xcode build number"),
  };
}

export function sameXcode(a: XcodeIdentity, b: XcodeIdentity) {
  return a.developerDir === b.developerDir && a.buildNumber === b.buildNumber;
}

function worktreeIdentity(value: JsonObject): BuildWorktreeIdentity {
  return {
    codebaseId: stringValue(value.codebaseId, "build payload.codebaseId"),
    worktreeId: stringValue(value.worktreeId, "build payload.worktreeId"),
    branch: nullableString(value.branch, "build payload.branch"),
    folder: stringValue(value.folder, "build payload.folder"),
    gitDirectory: stringValue(value.gitDirectory, "build payload.gitDirectory"),
    expectedOrigin: stringValue(
      value.expectedOrigin,
      "build payload.expectedOrigin",
    ),
    headSha: nullableString(value.headSha, "build payload.headSha"),
    baseBranch: nullableString(value.baseBranch, "build payload.baseBranch"),
  };
}

export function parseBuildSource(value: unknown): BuildSourceSnapshot {
  const source = objectValue(value, "build source");
  const kind = enumValue(source.kind, BUILD_SOURCE_KINDS, "build source.kind");
  const relativePath = safeRelativePath(
    source.relativePath,
    "build source.relativePath",
  );
  if (kind === "PROJECT" && !relativePath.endsWith(".xcodeproj")) {
    throw new Error("Project sources must end in .xcodeproj");
  }
  if (kind === "WORKSPACE" && !relativePath.endsWith(".xcworkspace")) {
    throw new Error("Workspace sources must end in .xcworkspace");
  }
  if (kind === "PACKAGE" && relativePath !== "Package.swift") {
    throw new Error("Package.swift must be at the worktree root");
  }
  return { kind, relativePath };
}

export function parseBuildDestination(value: unknown): BuildDestination {
  const destination = objectValue(value, "build destination");
  const type = enumValue(
    destination.type,
    BUILD_DESTINATION_TYPES,
    "build destination.type",
  );
  const platform = optionalPlatform(
    destination.platformId,
    "build destination.platformId",
    "platformId",
  );
  if (
    platform.platformId &&
    platform.platformId !== "ANDROID" &&
    (type === "LOCAL_MAC") !== (xcodePlatforms[platform.platformId] === "macOS")
  ) {
    throw new Error("Destination type does not match its platform");
  }
  return {
    type,
    ...(destination.deviceType === undefined
      ? {}
      : {
          deviceType: nullableString(
            destination.deviceType,
            "build destination.deviceType",
          ),
        }),
    id: stringValue(destination.id, "build destination.id"),
    name: stringValue(destination.name, "build destination.name"),
    platform: stringValue(destination.platform, "build destination.platform"),
    ...platform,
    ...Object.fromEntries(
      (["architecture", "variant", "xcodeId", "unavailableReason"] as const)
        .filter((key) => destination[key] !== undefined)
        .map((key) => [
          key,
          nullableString(destination[key], `build destination.${key}`),
        ]),
    ),
    osVersion: nullableString(
      destination.osVersion,
      "build destination.osVersion",
    ),
    state: nullableString(destination.state, "build destination.state"),
    ...(destination.generic === undefined
      ? {}
      : {
          generic: booleanValue(
            destination.generic,
            "build destination.generic",
          ),
        }),
    ...(destination.available === undefined
      ? {}
      : {
          available: booleanValue(
            destination.available,
            "build destination.available",
          ),
        }),
  };
}

function androidProjectPath(value: unknown) {
  const projectPath =
    safeRelativePath(value, "Gradle project directory")
      .split("/")
      .filter((part) => part && part !== ".")
      .join("/") || ".";
  if (projectPath.length > 1024)
    throw new Error("Gradle project path is too long");
  return projectPath;
}

export function parseAndroidSourcePayload(value: unknown) {
  const input = objectValue(value, "Android Gradle source payload");
  return {
    ...worktreeIdentity(input),
    projectPath:
      input.projectPath == null ? null : androidProjectPath(input.projectPath),
  };
}

export function parseAndroidBuildSettings(value: unknown) {
  const settings = objectValue(value, "Android build settings");
  const projectPath = androidProjectPath(settings.projectPath);
  const gradleModule = stringValue(
    settings.module,
    "Gradle application module",
  ).trim();
  const variant = stringValue(settings.variant, "Android build variant").trim();
  const apkPath =
    settings.apkPath == null
      ? null
      : safeRelativePath(settings.apkPath, "APK output path");
  if ((apkPath?.length ?? 0) > 1024)
    throw new Error("Android build path is too long");
  if (
    !/^:(?:[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)*)?$/.test(
      gradleModule,
    ) ||
    gradleModule.length > 256
  )
    throw new Error("Enter a Gradle application module such as :app");
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(variant) || variant.length > 128)
    throw new Error(
      "Enter a Gradle build variant such as debug or demoRelease",
    );
  if (apkPath && !apkPath.endsWith(".apk"))
    throw new Error("APK output path must end in .apk");
  return { projectPath, module: gradleModule, variant, apkPath };
}

export function androidAssembleTask(settings: {
  module: string;
  variant: string;
}) {
  return `${settings.module === ":" ? "" : settings.module}:assemble${settings.variant.charAt(0).toUpperCase()}${settings.variant.slice(1)}`;
}

export function parseAndroidBuildPayload(value: unknown) {
  const input = objectValue(value, "Android build payload");
  return {
    ...worktreeIdentity(input),
    ...parseBuildDeletePayload(input),
    ...parseCleanWorktreeBuild(input),
    settings: parseAndroidBuildSettings(input.settings),
    gradleCachePath: safeAbsolutePath(
      input.gradleCachePath,
      "Gradle project cache",
    ),
    scripts: Array.isArray(input.scripts) ? input.scripts.map(parseScript) : [],
    telemetry: parseBuildTelemetrySettings(input.telemetry),
    server: parseBuildServer(input.server),
    endpointPaths: parseBuildEndpointPaths(input.endpointPaths),
  };
}

function parseCleanWorktreeBuild(input: JsonObject) {
  return input.requireCleanWorktree === undefined
    ? {}
    : {
        requireCleanWorktree: booleanValue(
          input.requireCleanWorktree,
          "build job payload.requireCleanWorktree",
        ),
      };
}

export function parseAndroidDestination(value: unknown): BuildDestination {
  const destination = parseBuildDestination(value);
  const validId =
    /^[A-Za-z0-9][A-Za-z0-9_.:%[\]-]{0,254}$/.test(destination.id) ||
    (destination.type === "PHYSICAL_DEVICE" &&
      destination.id.length <= 255 &&
      /^\[[0-9A-Fa-f:.]+(?:%[A-Za-z0-9_.-]+)?\]:\d+$/.test(destination.id));
  if (
    destination.platformId !== "ANDROID" ||
    destination.generic ||
    !["SIMULATOR", "PHYSICAL_DEVICE"].includes(destination.type) ||
    !validId ||
    (destination.type === "SIMULATOR" && !destination.id.startsWith("android:"))
  ) {
    throw new Error("Select a concrete Android emulator or connected device");
  }
  return destination;
}

export function parseAndroidDeployPayload(value: unknown) {
  const input = objectValue(value, "Android deployment payload");
  const local = parseBuildDeletePayload(input);
  return {
    ...local,
    ...androidDeployment(input),
    artifactRelativePath: safeRelativePath(
      input.artifactRelativePath,
      "Android APK artifact",
    ),
  };
}

export function parseAndroidRemoteDeployPayload(value: unknown) {
  const input = objectValue(value, "Remote Android deployment payload");
  return {
    buildId: stringValue(input.buildId, "Android build ID"),
    transferId: stringValue(input.transferId, "Android APK transfer ID"),
    ...androidDeployment(input),
  };
}

function androidDeployment(input: JsonObject) {
  const deployments = parseDeployments(input);
  for (const { destination } of deployments)
    parseAndroidDestination(destination);
  const applicationId = stringValue(
    input.applicationId,
    "Android application ID",
  );
  if (
    !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(applicationId)
  )
    throw new Error("Android application ID is invalid");
  const checksum = stringValue(input.checksum, "APK checksum");
  if (!/^[a-f0-9]{64}$/.test(checksum))
    throw new Error("APK checksum is invalid");
  const minSdk = input.minSdk == null ? null : input.minSdk;
  if (
    minSdk !== null &&
    (typeof minSdk !== "number" || !Number.isInteger(minSdk) || minSdk < 1)
  )
    throw new Error("APK minimum SDK is invalid");
  const abis = input.abis == null ? [] : input.abis;
  if (
    !Array.isArray(abis) ||
    abis.length > 32 ||
    abis.some(
      (abi) => typeof abi !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(abi),
    )
  )
    throw new Error("APK ABIs are invalid");
  return {
    deployments,
    applicationId,
    checksum,
    minSdk,
    abis: abis as string[],
  };
}

function optionalPlatform<Key extends string>(
  value: unknown,
  name: string,
  key: Key,
): Partial<Record<Key, BuildPlatform>> {
  return value == null
    ? {}
    : ({ [key]: enumValue(value, BUILD_PLATFORMS, name) } as Record<
        Key,
        BuildPlatform
      >);
}

function runDestinationPlatforms(input: JsonObject) {
  const platform = optionalPlatform(
    input.platform,
    "run destinations payload.platform",
    "platform",
  );
  if (input.platforms == null) return platform;
  if (!Array.isArray(input.platforms) || !input.platforms.length) {
    throw new Error(
      "run destinations payload.platforms must be a non-empty array",
    );
  }
  return {
    ...platform,
    platforms: [
      ...new Set(
        input.platforms.map((value) =>
          enumValue(
            value,
            BUILD_PLATFORMS,
            "run destinations payload.platforms",
          ),
        ),
      ),
    ],
  };
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  return value.map((item, index) => stringValue(item, `${name}[${index}]`));
}

export function parseBuildAdvancedSettings(
  value: unknown,
): BuildAdvancedSettings {
  const input = {
    ...DEFAULT_BUILD_ADVANCED_SETTINGS,
    ...objectValue(value ?? {}, "advanced settings"),
  } as JsonObject;
  const overrides = objectValue(
    input.buildSettingOverrides ?? {},
    "advanced settings.buildSettingOverrides",
  );
  const buildSettingOverrides: Partial<
    Record<ApprovedBuildSettingOverride, string>
  > = {};
  for (const [key, rawValue] of Object.entries(overrides)) {
    if (
      !(APPROVED_BUILD_SETTING_OVERRIDES as readonly string[]).includes(key)
    ) {
      throw new Error(`Build setting override ${key} is not approved`);
    }
    buildSettingOverrides[key as ApprovedBuildSettingOverride] = stringValue(
      rawValue,
      `advanced settings.buildSettingOverrides.${key}`,
    );
  }
  const workers = input.parallelTestingWorkers;
  if (
    workers !== null &&
    workers !== undefined &&
    (typeof workers !== "number" ||
      !Number.isInteger(workers) ||
      workers < 1 ||
      workers > 128)
  ) {
    throw new Error("parallelTestingWorkers must be between 1 and 128");
  }
  const parallel = input.parallelTesting;
  if (parallel !== null && typeof parallel !== "boolean") {
    throw new Error("parallelTesting must be a boolean or null");
  }
  const collectDsyms = input.collectDsyms ?? null;
  if (collectDsyms !== null && typeof collectDsyms !== "boolean") {
    throw new Error("collectDsyms must be a boolean or null");
  }
  return {
    xcodeDeveloperDir: parseXcodeDeveloperDir(input.xcodeDeveloperDir),
    packageResolution: enumValue(
      input.packageResolution,
      [
        "DEFAULT",
        "RESOLVED_ONLY",
        "SKIP_UPDATES",
        "DISABLE_AUTOMATIC",
      ] as const,
      "advanced settings.packageResolution",
    ),
    disablePackageRepositoryCache: booleanValue(
      input.disablePackageRepositoryCache,
      "advanced settings.disablePackageRepositoryCache",
    ),
    signingStyle: enumValue(
      input.signingStyle,
      ["PROJECT_DEFAULT", "AUTOMATIC", "MANUAL"] as const,
      "advanced settings.signingStyle",
    ),
    developmentTeam: nullableString(
      input.developmentTeam,
      "advanced settings.developmentTeam",
    ),
    codeSignIdentity: nullableString(
      input.codeSignIdentity,
      "advanced settings.codeSignIdentity",
    ),
    provisioningProfileSpecifier: nullableString(
      input.provisioningProfileSpecifier,
      "advanced settings.provisioningProfileSpecifier",
    ),
    productBundleIdentifier: nullableString(
      input.productBundleIdentifier,
      "advanced settings.productBundleIdentifier",
    ),
    allowProvisioningUpdates: booleanValue(
      input.allowProvisioningUpdates,
      "advanced settings.allowProvisioningUpdates",
    ),
    allowProvisioningDeviceRegistration: booleanValue(
      input.allowProvisioningDeviceRegistration,
      "advanced settings.allowProvisioningDeviceRegistration",
    ),
    testPlan: nullableString(input.testPlan, "advanced settings.testPlan"),
    codeCoverage: booleanValue(
      input.codeCoverage,
      "advanced settings.codeCoverage",
    ),
    parseTestResults: booleanValue(
      input.parseTestResults,
      "advanced settings.parseTestResults",
    ),
    parallelTesting: parallel as boolean | null,
    parallelTestingWorkers: (workers ?? null) as number | null,
    collectDsyms: collectDsyms as boolean | null,
    onlyTesting: stringArray(
      input.onlyTesting,
      "advanced settings.onlyTesting",
    ),
    skipTesting: stringArray(
      input.skipTesting,
      "advanced settings.skipTesting",
    ),
    buildSettingOverrides,
    priorBuildForTestingId: nullableString(
      input.priorBuildForTestingId,
      "advanced settings.priorBuildForTestingId",
    ),
    priorTestProductsPath:
      input.priorTestProductsPath === null ||
      input.priorTestProductsPath === undefined
        ? null
        : safeAbsolutePath(
            input.priorTestProductsPath,
            "advanced settings.priorTestProductsPath",
          ),
    priorXctestrunPath:
      input.priorXctestrunPath === null ||
      input.priorXctestrunPath === undefined
        ? null
        : safeAbsolutePath(
            input.priorXctestrunPath,
            "advanced settings.priorXctestrunPath",
          ),
  };
}

function parseScript(value: unknown, index: number): BuildScriptSnapshot {
  const script = objectValue(value, `build scripts[${index}]`);
  const timeout = script.timeoutSeconds;
  const position = script.position;
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 3_600
  ) {
    throw new Error(`build scripts[${index}].timeoutSeconds is invalid`);
  }
  if (
    typeof position !== "number" ||
    !Number.isInteger(position) ||
    position < 0
  ) {
    throw new Error(`build scripts[${index}].position is invalid`);
  }
  return {
    id: stringValue(script.id, `build scripts[${index}].id`),
    name: stringValue(script.name, `build scripts[${index}].name`),
    preBuildScript: nullableString(
      script.preBuildScript,
      `build scripts[${index}].preBuildScript`,
    ),
    postBuildScript: nullableString(
      script.postBuildScript,
      `build scripts[${index}].postBuildScript`,
    ),
    timeoutSeconds: timeout,
    failureBehavior: enumValue(
      script.failureBehavior,
      BUILD_SCRIPT_FAILURE_BEHAVIORS,
      `build scripts[${index}].failureBehavior`,
    ),
    lockScope: enumValue(
      script.lockScope ?? "WORKTREE",
      BUILD_SCRIPT_LOCK_SCOPES,
      `build scripts[${index}].lockScope`,
    ),
    position,
  };
}

function httpUrl(value: unknown, name: string): string {
  const text = stringValue(value, name);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  return url.toString().replace(/\/$/, "");
}

function parseBuildTelemetrySettings(
  value: unknown,
): BuildTelemetrySettings | undefined {
  if (value === undefined || value === null) return undefined;
  const input = objectValue(value, "build job payload.telemetry");
  return {
    consoleCollectionEnabled: booleanValue(
      input.consoleCollectionEnabled,
      "build job payload.telemetry.consoleCollectionEnabled",
    ),
    analyticsCollectionEnabled: booleanValue(
      input.analyticsCollectionEnabled,
      "build job payload.telemetry.analyticsCollectionEnabled",
    ),
  };
}

function parseBuildServer(value: unknown): BuildServerSettings | undefined {
  if (value == null) return undefined;
  const input = objectValue(value, "build job payload.server");
  const selectedUrlKind = input.selectedUrlKind;
  if (
    selectedUrlKind !== "LOCAL" &&
    selectedUrlKind !== "REMOTE" &&
    selectedUrlKind !== "PROXY"
  )
    throw new Error("Invalid build server URL kind");
  const origin = (value: unknown, name: string) => {
    const result = httpUrl(value, name);
    const parsed = new URL(result);
    if (
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    )
      throw new Error(`${name} must be an HTTP(S) origin`);
    return parsed.origin;
  };
  const server: BuildServerSettings = {
    localBaseUrl: origin(input.localBaseUrl, "server.localBaseUrl"),
    remoteBaseUrl: origin(input.remoteBaseUrl, "server.remoteBaseUrl"),
    proxyBaseUrl:
      input.proxyBaseUrl == null
        ? null
        : origin(input.proxyBaseUrl, "server.proxyBaseUrl"),
    selectedUrlKind,
    selectedBaseUrl: origin(input.selectedBaseUrl, "server.selectedBaseUrl"),
  };
  const selected =
    selectedUrlKind === "LOCAL"
      ? server.localBaseUrl
      : selectedUrlKind === "REMOTE"
        ? server.remoteBaseUrl
        : server.proxyBaseUrl;
  if (selected !== server.selectedBaseUrl)
    throw new Error("Selected server URL must match its configured base URL");
  return server;
}
function parseBuildEndpointPaths(
  value: unknown,
): BuildEndpointPaths | undefined {
  if (value == null) return undefined;
  const input = objectValue(value, "build job payload.endpointPaths");
  for (const [key, expected] of Object.entries(BUILD_ENDPOINT_PATHS)) {
    if (input[key] !== expected)
      throw new Error(`Invalid build endpoint path: ${key}`);
  }
  return { ...BUILD_ENDPOINT_PATHS };
}

export function parseBuildSourceDiscoverPayload(
  value: unknown,
): BuildSourceDiscoverPayload {
  return worktreeIdentity(objectValue(value, "source discovery payload"));
}

export function parseBuildXcodesPayload(value: unknown) {
  const input = objectValue(value, "Xcode inspection payload");
  return {
    ...worktreeIdentity(input),
    // Omit the selection for inventory. Explicit null resolves the active Xcode.
    xcodeDeveloperDir:
      input.xcodeDeveloperDir === undefined
        ? undefined
        : parseXcodeDeveloperDir(input.xcodeDeveloperDir),
  };
}

export function parseBuildSourceParsePayload(
  value: unknown,
): BuildSourceParsePayload {
  const input = objectValue(value, "source parse payload");
  return {
    ...worktreeIdentity(input),
    xcodeDeveloperDir: parseXcodeDeveloperDir(input.xcodeDeveloperDir),
    source: parseBuildSource(input.source),
    scheme: nullableString(input.scheme, "source parse payload.scheme"),
    configuration: nullableString(
      input.configuration,
      "source parse payload.configuration",
    ),
    ...optionalPlatform(
      input.platform,
      "source parse payload.platform",
      "platform",
    ),
  };
}

export function parseBuildDestinationsPayload(
  value: unknown,
): BuildDestinationsPayload {
  const input = objectValue(value, "destinations payload");
  return {
    ...worktreeIdentity(input),
    xcodeDeveloperDir: parseXcodeDeveloperDir(input.xcodeDeveloperDir),
    source: parseBuildSource(input.source),
    scheme: stringValue(input.scheme, "destinations payload.scheme"),
    configuration: stringValue(
      input.configuration,
      "destinations payload.configuration",
    ),
    action: enumValue(
      input.action,
      BUILD_ACTIONS,
      "destinations payload.action",
    ),
    ...optionalPlatform(
      input.platform,
      "destinations payload.platform",
      "platform",
    ),
  };
}

export function parseBuildRunDestinationsPayload(
  value: unknown,
): BuildRunDestinationsPayload {
  const input = objectValue(value, "run destinations payload");
  return {
    ...worktreeIdentity(input),
    destinationType: enumValue(
      input.destinationType,
      BUILD_DESTINATION_TYPES,
      "run destinations payload.destinationType",
    ),
    ...runDestinationPlatforms(input),
  };
}

export function parseBuildJobPayload(value: unknown): BuildJobPayload {
  const input = objectValue(value, "build job payload");
  if (!Array.isArray(input.scripts)) {
    throw new Error("build job payload.scripts must be an array");
  }
  const scripts = input.scripts.map(parseScript);
  if (new Set(scripts.map((script) => script.id)).size !== scripts.length) {
    throw new Error("build job payload scripts must be unique");
  }
  const action = enumValue(
    input.action,
    BUILD_ACTIONS,
    "build job payload.action",
  );
  const destination = parseBuildDestination(input.destination);
  const advancedSettings = parseBuildAdvancedSettings(input.advancedSettings);
  if (action === "ARCHIVE" && !isArchiveBuildDestination(destination)) {
    throw new Error(
      "Archive builds require a generic physical destination or Mac",
    );
  }
  if (
    destination.generic &&
    !GENERIC_BUILD_DESTINATION_ACTIONS.includes(action)
  ) {
    throw new Error("This build action requires a concrete destination");
  }
  if (
    action === "TEST_WITHOUT_BUILDING" &&
    (!advancedSettings.priorBuildForTestingId ||
      (!advancedSettings.priorTestProductsPath &&
        !advancedSettings.priorXctestrunPath))
  ) {
    throw new Error(
      "Test Without Building requires a captured Build for Testing result",
    );
  }
  return {
    ...worktreeIdentity(input),
    ...parseCleanWorktreeBuild(input),
    buildId: stringValue(input.buildId, "build job payload.buildId"),
    ...(input.priorXcode != null && {
      priorXcode: parseXcodeIdentity(input.priorXcode),
    }),
    artifactDirectory: stringValue(
      input.artifactDirectory,
      "build job payload.artifactDirectory",
    ),
    ...(input.derivedDataPath == null
      ? {}
      : {
          derivedDataPath: stringValue(
            input.derivedDataPath,
            "build job payload.derivedDataPath",
          ),
        }),
    source: parseBuildSource(input.source),
    scheme: stringValue(input.scheme, "build job payload.scheme"),
    configuration: stringValue(
      input.configuration,
      "build job payload.configuration",
    ),
    action,
    destination,
    advancedSettings,
    scripts,
    telemetry: parseBuildTelemetrySettings(input.telemetry),
    server: parseBuildServer(input.server),
    endpointPaths: parseBuildEndpointPaths(input.endpointPaths),
    worktreeCoverage:
      input.worktreeCoverage === undefined
        ? false
        : booleanValue(
            input.worktreeCoverage,
            "build job payload.worktreeCoverage",
          ),
  };
}

export function parseBuildReportPayload(value: unknown): BuildReportPayload {
  const input = objectValue(value, "build report payload");
  return {
    ...parseBuildDeletePayload(input),
    xcodeDeveloperDir: parseXcodeDeveloperDir(input.xcodeDeveloperDir),
    reportKind: enumValue(
      input.reportKind,
      BUILD_REPORT_KINDS,
      "build report payload.reportKind",
    ),
    source: enumValue(
      input.source,
      ["MANUAL", "WORKTREE"] as const,
      "build report payload.source",
    ),
  };
}

export function parseBuildDeletePayload(value: unknown): BuildDeletePayload {
  const input = objectValue(value, "build delete payload");
  const buildId = stringValue(input.buildId, "build delete payload.buildId");
  const artifactDirectory = safeAbsolutePath(
    input.artifactDirectory,
    "build delete payload.artifactDirectory",
  );
  if (artifactDirectory.split("/").at(-1) !== buildId) {
    throw new Error("Build delete folder must end with the build ID");
  }
  return {
    buildId,
    artifactDirectory,
    codebaseId: stringValue(
      input.codebaseId,
      "build delete payload.codebaseId",
    ),
  };
}

export function parseBuildArtifactDownloadPayload(
  value: unknown,
): BuildArtifactDownloadPayload {
  const input = objectValue(value, "build artifact download payload");
  const identity = parseBuildDeletePayload(input);
  return {
    ...identity,
    artifactRelativePath: safeRelativePath(
      input.artifactRelativePath,
      "build artifact download payload.artifactRelativePath",
    ),
    uploadId: stringValue(
      input.uploadId,
      "build artifact download payload.uploadId",
    ),
  };
}

export function parseBuildArtifactTransferUploadPayload(
  value: unknown,
): BuildArtifactTransferUploadPayload {
  const input = objectValue(value, "build artifact transfer upload payload");
  const buildId = stringValue(
    input.buildId,
    "build artifact transfer upload payload.buildId",
  );
  const artifactDirectory = safeAbsolutePath(
    input.artifactDirectory,
    "build artifact transfer upload payload.artifactDirectory",
  );
  if (artifactDirectory.split("/").at(-1) !== buildId) {
    throw new Error(
      "Build artifact transfer folder must end with the build ID",
    );
  }
  return {
    transferId: stringValue(
      input.transferId,
      "build artifact transfer upload payload.transferId",
    ),
    buildId,
    artifactDirectory,
    artifactRelativePath: safeRelativePath(
      input.artifactRelativePath,
      "build artifact transfer upload payload.artifactRelativePath",
    ),
  };
}

export function parseBuildAgentRunDestinationsPayload(
  value: unknown,
): BuildAgentRunDestinationsPayload {
  const input = objectValue(value, "agent run destinations payload");
  return {
    destinationType: enumValue(
      input.destinationType,
      BUILD_DESTINATION_TYPES,
      "agent run destinations payload.destinationType",
    ),
    ...runDestinationPlatforms(input),
  };
}

function parseDeployments(
  input: JsonObject,
): Array<{ id: string; destination: BuildDestination }> {
  if (!Array.isArray(input.deployments) || !input.deployments.length) {
    throw new Error("build deployment payload.deployments must not be empty");
  }
  const deployments = input.deployments.map((value, index) => {
    const deployment = objectValue(value, `deployments[${index}]`);
    const destination = parseBuildDestination(deployment.destination);
    if (destination.generic)
      throw new Error("Run requires a concrete destination");
    return {
      id: stringValue(deployment.id, `deployments[${index}].id`),
      destination,
    };
  });
  if (new Set(deployments.map(({ id }) => id)).size !== deployments.length) {
    throw new Error("deployment payload IDs must be unique");
  }
  if (
    new Set(
      deployments.map(
        ({ destination }) =>
          `${buildDestinationPlatform(destination)}:${destination.type}:${destination.id}`,
      ),
    ).size !== deployments.length
  ) {
    throw new Error("deployment destinations must be unique");
  }
  return deployments;
}

export function parseBuildDeploymentPayload(
  value: unknown,
): BuildDeploymentPayload {
  const input = objectValue(value, "build deployment payload");
  const deployments = parseDeployments(input);
  return {
    ...worktreeIdentity(input),
    buildId: stringValue(input.buildId, "build deployment payload.buildId"),
    artifactDirectory: stringValue(
      input.artifactDirectory,
      "build deployment payload.artifactDirectory",
    ),
    artifactRelativePath: safeRelativePath(
      input.artifactRelativePath,
      "build deployment payload.artifactRelativePath",
    ),
    bundleIdentifier: stringValue(
      input.bundleIdentifier,
      "build deployment payload.bundleIdentifier",
    ),
    deployments,
  };
}

export function parseBuildRemoteDeploymentPayload(
  value: unknown,
): BuildRemoteDeploymentPayload {
  const input = objectValue(value, "remote build deployment payload");
  const deployments = parseDeployments(input);
  if (deployments.some(({ destination }) => destination.type === "LOCAL_MAC"))
    throw new Error("Mac apps can only run on the build agent");
  return {
    transferId: stringValue(
      input.transferId,
      "remote build deployment payload.transferId",
    ),
    buildId: stringValue(
      input.buildId,
      "remote build deployment payload.buildId",
    ),
    bundleIdentifier: stringValue(
      input.bundleIdentifier,
      "remote build deployment payload.bundleIdentifier",
    ),
    deployments,
  };
}

export function parseBuildExportSettings(value: unknown): BuildExportSettings {
  const input = objectValue(value, "export settings");
  const profiles = objectValue(
    input.provisioningProfiles ?? {},
    "export settings.provisioningProfiles",
  );
  return {
    method: enumValue(
      input.method,
      BUILD_EXPORT_METHODS,
      "export settings.method",
    ),
    signingStyle: enumValue(
      input.signingStyle,
      ["AUTOMATIC", "MANUAL"] as const,
      "export settings.signingStyle",
    ),
    teamId: nullableString(input.teamId, "export settings.teamId"),
    signingCertificate: nullableString(
      input.signingCertificate,
      "export settings.signingCertificate",
    ),
    provisioningProfiles: Object.fromEntries(
      Object.entries(profiles).map(([key, profile]) => [
        stringValue(key, "export settings provisioning profile bundle id"),
        stringValue(profile, `export settings.provisioningProfiles.${key}`),
      ]),
    ),
    uploadSymbols: booleanValue(
      input.uploadSymbols,
      "export settings.uploadSymbols",
    ),
    manageAppVersionAndBuildNumber: booleanValue(
      input.manageAppVersionAndBuildNumber,
      "export settings.manageAppVersionAndBuildNumber",
    ),
    testFlightInternalTestingOnly: booleanValue(
      input.testFlightInternalTestingOnly,
      "export settings.testFlightInternalTestingOnly",
    ),
    stripSwiftSymbols:
      input.stripSwiftSymbols === undefined
        ? true
        : booleanValue(
            input.stripSwiftSymbols,
            "export settings.stripSwiftSymbols",
          ),
    thinning: nullableString(
      input.thinning ?? null,
      "export settings.thinning",
    ),
    iCloudContainerEnvironment:
      input.iCloudContainerEnvironment === null ||
      input.iCloudContainerEnvironment === undefined
        ? null
        : enumValue(
            input.iCloudContainerEnvironment,
            ["Development", "Production"] as const,
            "export settings.iCloudContainerEnvironment",
          ),
    distributionBundleIdentifier: nullableString(
      input.distributionBundleIdentifier ?? null,
      "export settings.distributionBundleIdentifier",
    ),
  };
}

export function parseBuildExportPayload(value: unknown): BuildExportPayload {
  const input = objectValue(value, "build export payload");
  return {
    ...worktreeIdentity(input),
    xcodeDeveloperDir: parseXcodeDeveloperDir(input.xcodeDeveloperDir),
    ...optionalPlatform(
      input.platform,
      "build export payload.platform",
      "platform",
    ),
    buildId: stringValue(input.buildId, "build export payload.buildId"),
    exportId: stringValue(input.exportId, "build export payload.exportId"),
    artifactDirectory: stringValue(
      input.artifactDirectory,
      "build export payload.artifactDirectory",
    ),
    archiveRelativePath: safeRelativePath(
      input.archiveRelativePath,
      "build export payload.archiveRelativePath",
    ),
    settings: parseBuildExportSettings(input.settings),
  };
}

/**
 * An artifact reported back by an agent in a job result. Job results are not
 * schema-validated on receipt, so the control plane parses them defensively:
 * invalid entries are skipped rather than failing the whole projection, and an
 * older agent that reports no artifacts at all yields an empty list.
 */
export function parseBuildArtifactSnapshots(
  value: unknown,
): BuildArtifactSnapshot[] {
  if (!Array.isArray(value)) return [];
  const snapshots: BuildArtifactSnapshot[] = [];
  for (const entry of value) {
    try {
      const input = objectValue(entry, "build artifact");
      snapshots.push({
        kind: stringValue(input.kind, "build artifact.kind"),
        relativePath: safeRelativePath(
          input.relativePath,
          "build artifact.relativePath",
        ),
        sizeBytes:
          typeof input.sizeBytes === "number" &&
          Number.isFinite(input.sizeBytes)
            ? input.sizeBytes
            : null,
        checksum: nullableString(input.checksum, "build artifact.checksum"),
        metadata:
          input.metadata &&
          typeof input.metadata === "object" &&
          !Array.isArray(input.metadata)
            ? (input.metadata as Record<string, unknown>)
            : {},
      });
    } catch {
      continue;
    }
  }
  return snapshots;
}

export const BUILD_EXPORT_METHODS = [
  "DEBUGGING",
  "RELEASE_TESTING",
  "ENTERPRISE",
  "APP_STORE_CONNECT",
  "MAC_APPLICATION",
  "DEVELOPER_ID",
] as const;
export type BuildExportMethod = (typeof BUILD_EXPORT_METHODS)[number];

export const PROVISIONING_PROFILE_TYPES = [
  "DEVELOPMENT",
  "AD_HOC",
  "ENTERPRISE",
  "APP_STORE",
  "DEVELOPER_ID",
] as const;
export type ProvisioningProfileType =
  (typeof PROVISIONING_PROFILE_TYPES)[number];

/** The profile type each distribution method supports, when applicable. */
export const EXPORT_METHOD_PROFILE_TYPES: Record<
  BuildExportMethod,
  ProvisioningProfileType | null
> = {
  DEBUGGING: "DEVELOPMENT",
  RELEASE_TESTING: "AD_HOC",
  ENTERPRISE: "ENTERPRISE",
  APP_STORE_CONNECT: "APP_STORE",
  MAC_APPLICATION: null,
  DEVELOPER_ID: "DEVELOPER_ID",
};

/**
 * Classifies a profile the way Xcode does.
 *
 * `get-task-allow` is what separates a development profile from a distribution
 * one, and the device list separates ad hoc from store distribution. Enterprise
 * and Developer ID profiles claim every device instead. The signing
 * certificate identifies the Developer ID profile.
 */
export function provisioningProfileType(profile: {
  getTaskAllow: boolean;
  hasProvisionedDevices: boolean;
  provisionsAllDevices: boolean;
  hasDeveloperIdCertificate?: boolean;
}): ProvisioningProfileType {
  if (profile.getTaskAllow) return "DEVELOPMENT";
  if (profile.hasDeveloperIdCertificate) return "DEVELOPER_ID";
  if (profile.provisionsAllDevices) return "ENTERPRISE";
  return profile.hasProvisionedDevices ? "AD_HOC" : "APP_STORE";
}

/**
 * Whether a profile covers a bundle identifier, honouring the trailing wildcard
 * that team-wide profiles use.
 */
export function profileCoversBundle(
  profileBundleId: string,
  bundleId: string,
): boolean {
  if (profileBundleId === "*") return true;
  if (profileBundleId.endsWith(".*")) {
    return bundleId.startsWith(profileBundleId.slice(0, -1));
  }
  return profileBundleId === bundleId;
}

export type SigningTeam = { id: string; name: string };

export type SigningIdentity = {
  sha1: string;
  name: string;
  teamId: string | null;
};

export type SigningProfile = {
  uuid: string;
  name: string;
  teamId: string | null;
  teamName: string | null;
  bundleId: string;
  type: ProvisioningProfileType;
  platforms: string[];
  expiresAt: string | null;
  expired: boolean;
  xcodeManaged: boolean;
  /** Allowed App Groups. Older agents did not report entitlement information. */
  appGroups?: string[] | null;
  /**
   * SHA-1 fingerprints of the certificates embedded in the profile, matching the
   * identifiers `security find-identity` reports. Export fails outright when the
   * chosen certificate is absent from the profile, so this is what decides which
   * certificates are actually offered.
   */
  certificateSha1s: string[];
};

export type ArchiveBundle = {
  bundleId: string;
  name: string;
  relativePath: string;
  embeddedProfileUuid: string | null;
  embeddedProfileName: string | null;
  /** App Groups claimed by the signed executable, independent of its profile. */
  appGroups?: string[] | null;
  /** Nested products can target a different platform from the host app. */
  platform?: string | null;
  /** macOS entitlements requiring a profile, apart from team-dependent App Groups. */
  hasRestrictedEntitlements?: boolean | null;
};

function macAppGroupTeamId(group: string): string | undefined {
  return /^([A-Z0-9]{10})\..+/.exec(group)?.[1];
}

/**
 * macOS authorizes groups prefixed with the signing team's ID. New Mac
 * profiles include a `TeamID.*` grant, while older profiles may omit it.
 * Registered identifiers starting with `group.` require an explicit grant.
 */
export function appGroupsRequiringProfile(
  appGroups: readonly string[],
  platform: string | null | undefined,
  teamId: string | null | undefined,
): string[] {
  if (platform !== "macOS" || !teamId) return [...appGroups];
  return appGroups.filter((group) => macAppGroupTeamId(group) !== teamId);
}

/** A manual Mac export may omit the team. Use a unique local group prefix
 * only when the agent also has a profile or identity for that team. */
export function inferMacAppGroupTeam(
  bundles: readonly ArchiveBundle[],
  inventory: Pick<BuildSigningInspection, "identities" | "profiles">,
): string | null {
  let team: string | undefined;
  for (const bundle of bundles) {
    if (bundle.platform && bundle.platform !== "macOS") continue;
    for (const group of bundle.appGroups ?? []) {
      const prefix = macAppGroupTeamId(group);
      if (!prefix) continue;
      if (team && team !== prefix) return null;
      team = prefix;
    }
  }
  if (
    team &&
    (inventory.identities.some(({ teamId }) => teamId === team) ||
      inventory.profiles.some(({ teamId }) => teamId === team))
  )
    return team;
  return null;
}

/** Native Mac App Store products can ship unprovisioned unless their
 * entitlements or a TestFlight export require provisioning (Apple TN3125). */
export function archiveProfileRequired(
  bundle: ArchiveBundle,
  platform: BuildPlatform,
  settings: Pick<
    BuildExportSettings,
    "method" | "teamId" | "testFlightInternalTestingOnly"
  >,
): boolean {
  if (
    settings.method === "DEVELOPER_ID" ||
    EXPORT_METHOD_PROFILE_TYPES[settings.method] === null
  )
    return false;
  if (
    settings.method !== "APP_STORE_CONNECT" ||
    platform !== "MACOS" ||
    (bundle.platform && bundle.platform !== "macOS") ||
    settings.testFlightInternalTestingOnly
  )
    return true;

  // Older agents only reported whether the bundle had an embedded profile.
  if (bundle.hasRestrictedEntitlements ?? Boolean(bundle.embeddedProfileUuid))
    return true;
  return (
    appGroupsRequiringProfile(bundle.appGroups ?? [], "macOS", settings.teamId)
      .length > 0
  );
}

/** Shared by the archive picker and the exporting agent. An older agent may
 * omit entitlement metadata. Only the exporting agent can verify identities. */
export function signingProfileIssues(
  profile: SigningProfile,
  bundle: ArchiveBundle,
  method: BuildExportMethod,
  teamId: string | null,
  platform: BuildPlatform,
): string[] {
  const issues: string[] = [];
  if (!profileCoversBundle(profile.bundleId, bundle.bundleId))
    issues.push(`covers ${profile.bundleId} instead of ${bundle.bundleId}`);
  if (profile.expired) issues.push("expired");
  const type = EXPORT_METHOD_PROFILE_TYPES[method];
  if (type && profile.type !== type) issues.push(`requires a ${type} profile`);
  if (teamId && profile.teamId !== teamId)
    issues.push(`requires team ${teamId}`);
  const target =
    bundle.platform ?? buildXcodePlatform(platform, "PHYSICAL_DEVICE");
  const aliases =
    target === "macOS"
      ? platform === "MAC_CATALYST"
        ? ["macOS", "OSX", "Mac Catalyst"]
        : ["macOS", "OSX"]
      : target === "visionOS"
        ? ["visionOS", "xrOS"]
        : target === "watchOS"
          ? ["watchOS", "iOS"]
          : [target];
  if (
    profile.platforms.length &&
    !aliases.some((name) => profile.platforms.includes(name))
  )
    issues.push(`does not support ${target}`);
  const grants = profile.appGroups;
  if (grants != null && bundle.appGroups?.length) {
    const missing = appGroupsRequiringProfile(
      bundle.appGroups,
      target,
      profile.teamId,
    ).filter((group) => !grants.includes(group));
    if (missing.length) issues.push(`missing App Groups ${missing.join(", ")}`);
  }
  return issues;
}

export type BuildSigningRequirement = {
  bundleId: string;
  name: string;
  target: string;
  platform: string | null;
  teamId: string | null;
  provisioningProfileSpecifier: string | null;
};

export type BuildSigningInspection = {
  teams: SigningTeam[];
  identities: SigningIdentity[];
  profiles: SigningProfile[];
  bundles: ArchiveBundle[];
};

export type BuildSigningInspectPayload = {
  buildId: string;
  codebaseId: string;
  artifactDirectory: string;
  archiveRelativePath: string;
};

export function parseBuildSigningInspectPayload(
  value: unknown,
): BuildSigningInspectPayload {
  const input = objectValue(value, "build signing payload");
  return {
    buildId: stringValue(input.buildId, "build signing payload.buildId"),
    codebaseId: stringValue(
      input.codebaseId,
      "build signing payload.codebaseId",
    ),
    artifactDirectory: stringValue(
      input.artifactDirectory,
      "build signing payload.artifactDirectory",
    ),
    archiveRelativePath: safeRelativePath(
      input.archiveRelativePath,
      "build signing payload.archiveRelativePath",
    ),
  };
}
