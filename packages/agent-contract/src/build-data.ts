export const BUILD_DATA_SCAN_JOB_KIND = "buildData.scan";
export const BUILD_DATA_SIZE_JOB_KIND = "buildData.size";
export const BUILD_DATA_DELETE_JOB_KIND = "buildData.delete";
export const GRADLE_CACHE_ONLY_CAPABILITY = "buildData.gradle-cache-only.v1";
export const GRADLE_WORKTREE_CLEANUP_CAPABILITY =
  "buildData.gradle-worktree-cleanup.v1";
export const ANDROID_BUILD_DATA_CAPABILITY = "buildData.android-directories.v1";
export const ANDROID_BUILD_DATA_MODULE_PATHS_CAPABILITY =
  "buildData.android-module-paths.v1";

export const BUILD_DATA_JOB_KINDS = [
  BUILD_DATA_SCAN_JOB_KIND,
  BUILD_DATA_SIZE_JOB_KIND,
  BUILD_DATA_DELETE_JOB_KIND,
] as const;

export const DERIVED_DATA_LOCATION_MODES = [
  "DEFAULT",
  "ABSOLUTE",
  "RELATIVE",
] as const;

export type DerivedDataLocationMode =
  (typeof DERIVED_DATA_LOCATION_MODES)[number];

export const BUILD_DATA_ENTRY_KINDS = [
  "PROJECT",
  "PENDING",
  "SHARED_CACHE",
  "DEVICE_SUPPORT",
  "GRADLE_PROJECT",
  "ANDROID_DIRECTORY",
] as const;

export type BuildDataScanEntryKind = (typeof BUILD_DATA_ENTRY_KINDS)[number];

export const ANDROID_BUILD_DATA_DIRECTORY_KINDS = [
  "MODULE_BUILD_OUTPUT",
  "PROJECT_GRADLE_CACHE",
  "NATIVE_BUILD_OUTPUT",
  "PROJECT_IDE_SETTINGS",
  "GRADLE_USER_CACHE",
  "GRADLE_WRAPPER_DISTRIBUTIONS",
  "ANDROID_BUILD_CACHE",
  "ANDROID_AVD_DATA",
  "ANDROID_STUDIO_CACHE",
] as const;

export type AndroidBuildDataDirectoryKind =
  (typeof ANDROID_BUILD_DATA_DIRECTORY_KINDS)[number];

export function isAndroidBuildDataDirectoryKind(
  value: unknown,
): value is AndroidBuildDataDirectoryKind {
  return ANDROID_BUILD_DATA_DIRECTORY_KINDS.some((kind) => kind === value);
}

export function isDeletableAndroidBuildDataDirectoryKind(
  kind: AndroidBuildDataDirectoryKind | null | undefined,
): boolean {
  return (
    kind === "MODULE_BUILD_OUTPUT" ||
    kind === "PROJECT_GRADLE_CACHE" ||
    kind === "NATIVE_BUILD_OUTPUT"
  );
}

export const MANAGED_GRADLE_CACHE_DIRECTORY = ".android-gradle";

export function isBuildDataEntryKind(
  value: unknown,
): value is BuildDataScanEntryKind {
  return BUILD_DATA_ENTRY_KINDS.some((kind) => kind === value);
}

export type BuildDataWorktreeRoot = {
  id: string;
  folder: string;
};

export type BuildDataAndroidCheckout = {
  folder: string;
  gitDirectory?: string;
  projectPaths: string[];
  modulePaths?: string[];
};

export type BuildDataTarget = {
  path: string;
  rootPath: string;
};

export type BuildDataScanEntry = BuildDataTarget & {
  name: string;
  kind: BuildDataScanEntryKind;
  deviceSupportPlatform?: string | null;
  workspacePath: string | null;
  modifiedAt: string | null;
  volumeId: string | null;
  androidDirectoryKind?: AndroidBuildDataDirectoryKind;
  canDelete?: boolean;
  checkoutIdentity?: string;
};

export type BuildDataDeleteSource = "USER" | "AUTOMATIC";

export type BuildDataSizeTarget = BuildDataTarget & {
  cacheOnly?: true;
  gitDirectory?: string;
  androidDirectoryKind?: AndroidBuildDataDirectoryKind;
  workspacePath?: string;
  checkoutIdentity?: string;
};

export type BuildDataDeleteTarget = BuildDataSizeTarget & {
  name?: string;
  kind?: BuildDataScanEntryKind;
  worktreeId?: string | null;
  worktreePath?: string | null;
};

export function isCacheOnlyGradleTarget(
  target: Pick<BuildDataDeleteTarget, "cacheOnly" | "kind" | "worktreeId">,
): boolean {
  return (
    target.cacheOnly === true ||
    (target.kind === "GRADLE_PROJECT" && target.worktreeId === null)
  );
}

export type BuildDataScanResult = {
  entries: BuildDataScanEntry[];
  warnings: string[];
};

export type BuildDataSizeResult = {
  sizes: Array<{
    path: string;
    sizeBytes: number | null;
    error: string | null;
  }>;
};

export type BuildDataDeleteResult = {
  deleted: Array<{
    path: string;
    deleted: boolean;
    error: string | null;
  }>;
};

type JsonObject = Record<string, unknown>;

function objectValue(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as JsonObject;
}

function stringValue(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function nullableString(value: unknown, name: string): string | null {
  if (value === null) return null;
  return stringValue(value, name);
}

function optionalNullableString(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  return stringValue(value, name);
}

function exactKeys(
  value: JsonObject,
  allowed: readonly string[],
  name: string,
) {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected) throw new Error(`Unexpected ${name} field: ${unexpected}`);
}

export function parseDerivedDataLocationMode(
  value: unknown,
): DerivedDataLocationMode {
  if (
    typeof value !== "string" ||
    !DERIVED_DATA_LOCATION_MODES.includes(value as DerivedDataLocationMode)
  ) {
    throw new Error("Derived Data location mode is invalid");
  }
  return value as DerivedDataLocationMode;
}

function worktreeRoot(value: unknown, index: number): BuildDataWorktreeRoot {
  const root = objectValue(value, `build data worktrees[${index}]`);
  exactKeys(root, ["id", "folder"], "build data worktree");
  return {
    id: stringValue(root.id, `build data worktrees[${index}].id`),
    folder: stringValue(root.folder, `build data worktrees[${index}].folder`),
  };
}

function androidCheckout(
  value: unknown,
  index: number,
): BuildDataAndroidCheckout {
  const label = `build data Android checkouts[${index}]`;
  const checkout = objectValue(value, label);
  exactKeys(
    checkout,
    ["folder", "gitDirectory", "projectPaths", "modulePaths"],
    label,
  );
  if (!Array.isArray(checkout.projectPaths))
    throw new Error(`${label}.projectPaths must be an array`);
  if (
    checkout.modulePaths !== undefined &&
    !Array.isArray(checkout.modulePaths)
  )
    throw new Error(`${label}.modulePaths must be an array`);
  return {
    folder: stringValue(checkout.folder, `${label}.folder`),
    ...(checkout.gitDirectory === undefined
      ? {}
      : {
          gitDirectory: stringValue(
            checkout.gitDirectory,
            `${label}.gitDirectory`,
          ),
        }),
    projectPaths: checkout.projectPaths.map((path, pathIndex) =>
      stringValue(path, `${label}.projectPaths[${pathIndex}]`),
    ),
    ...(checkout.modulePaths === undefined
      ? {}
      : {
          modulePaths: checkout.modulePaths.map((path, pathIndex) =>
            stringValue(path, `${label}.modulePaths[${pathIndex}]`),
          ),
        }),
  };
}

function androidDirectoryKind(value: unknown): AndroidBuildDataDirectoryKind {
  if (!isAndroidBuildDataDirectoryKind(value))
    throw new Error("Build Data Android directory kind is invalid");
  return value;
}

function targetScope(
  item: JsonObject,
): Omit<BuildDataSizeTarget, keyof BuildDataTarget> {
  if (item.cacheOnly !== undefined && item.cacheOnly !== true)
    throw new Error("build data target.cacheOnly must be true");
  if (
    item.androidDirectoryKind === undefined &&
    (item.workspacePath !== undefined || item.checkoutIdentity !== undefined)
  )
    throw new Error(
      "Build Data checkout metadata requires an Android directory kind",
    );
  return {
    ...(item.cacheOnly === true ? { cacheOnly: true } : {}),
    ...(item.gitDirectory === undefined
      ? {}
      : {
          gitDirectory: stringValue(
            item.gitDirectory,
            "build data target.gitDirectory",
          ),
        }),
    ...(item.androidDirectoryKind === undefined
      ? {}
      : {
          androidDirectoryKind: androidDirectoryKind(item.androidDirectoryKind),
        }),
    ...(item.workspacePath === undefined
      ? {}
      : {
          workspacePath: stringValue(
            item.workspacePath,
            "build data target.workspacePath",
          ),
        }),
    ...(item.checkoutIdentity === undefined
      ? {}
      : {
          checkoutIdentity: stringValue(
            item.checkoutIdentity,
            "build data target.checkoutIdentity",
          ),
        }),
  };
}

const targetKeys = [
  "path",
  "rootPath",
  "cacheOnly",
  "gitDirectory",
  "androidDirectoryKind",
  "workspacePath",
  "checkoutIdentity",
];

function target(value: unknown, index: number): BuildDataSizeTarget {
  const item = objectValue(value, `build data targets[${index}]`);
  exactKeys(item, targetKeys, "build data target");
  return {
    ...targetScope(item),
    path: stringValue(item.path, `build data targets[${index}].path`),
    rootPath: stringValue(
      item.rootPath,
      `build data targets[${index}].rootPath`,
    ),
  };
}

function deleteTarget(value: unknown, index: number): BuildDataDeleteTarget {
  const item = objectValue(value, `build data delete targets[${index}]`);
  exactKeys(
    item,
    [...targetKeys, "name", "kind", "worktreeId", "worktreePath"],
    "build data delete target",
  );
  const kind = item.kind;
  if (kind !== undefined && !isBuildDataEntryKind(kind)) {
    throw new Error(`build data delete targets[${index}].kind is invalid`);
  }
  if (kind === "ANDROID_DIRECTORY" && item.androidDirectoryKind === undefined)
    throw new Error("Deleting Android Build Data requires a directory kind");
  return {
    ...targetScope(item),
    path: stringValue(item.path, `build data delete targets[${index}].path`),
    rootPath: stringValue(
      item.rootPath,
      `build data delete targets[${index}].rootPath`,
    ),
    ...(item.name === undefined
      ? {}
      : {
          name: stringValue(
            item.name,
            `build data delete targets[${index}].name`,
          ),
        }),
    ...(kind === undefined ? {} : { kind }),
    ...(item.worktreeId === undefined
      ? {}
      : {
          worktreeId: optionalNullableString(
            item.worktreeId,
            `build data delete targets[${index}].worktreeId`,
          ),
        }),
    ...(item.worktreePath === undefined
      ? {}
      : {
          worktreePath: optionalNullableString(
            item.worktreePath,
            `build data delete targets[${index}].worktreePath`,
          ),
        }),
  };
}

export function buildDataScanPayload(value: unknown): {
  mode: DerivedDataLocationMode;
  path: string | null;
  managedRoot?: string | null;
  worktrees: BuildDataWorktreeRoot[];
  androidCheckouts?: BuildDataAndroidCheckout[];
} {
  const payload = objectValue(value, "build data scan payload");
  exactKeys(
    payload,
    ["mode", "path", "managedRoot", "worktrees", "androidCheckouts"],
    "build data scan payload",
  );
  if (!Array.isArray(payload.worktrees)) {
    throw new Error("build data scan payload.worktrees must be an array");
  }
  if (
    payload.androidCheckouts !== undefined &&
    !Array.isArray(payload.androidCheckouts)
  )
    throw new Error(
      "build data scan payload.androidCheckouts must be an array",
    );
  const mode = parseDerivedDataLocationMode(payload.mode);
  const path = nullableString(payload.path, "build data scan payload.path");
  if (mode !== "DEFAULT" && !path) {
    throw new Error("Configured Derived Data modes require a path");
  }
  if (mode === "DEFAULT" && path !== null) {
    throw new Error("Default Derived Data mode does not accept a path");
  }
  return {
    mode,
    path,
    ...(payload.managedRoot === undefined
      ? {}
      : {
          managedRoot: optionalNullableString(
            payload.managedRoot,
            "build data scan payload.managedRoot",
          ),
        }),
    worktrees: payload.worktrees.map(worktreeRoot),
    ...(payload.androidCheckouts === undefined
      ? {}
      : { androidCheckouts: payload.androidCheckouts.map(androidCheckout) }),
  };
}

export function buildDataTargetsPayload(value: unknown): {
  targets: BuildDataSizeTarget[];
} {
  const payload = objectValue(value, "build data targets payload");
  exactKeys(payload, ["targets"], "build data targets payload");
  if (!Array.isArray(payload.targets) || payload.targets.length > 10_000) {
    throw new Error(
      "build data targets must be an array of at most 10,000 items",
    );
  }
  return { targets: payload.targets.map(target) };
}

export function buildDataDeletePayload(value: unknown): {
  targets: BuildDataDeleteTarget[];
  source: BuildDataDeleteSource;
} {
  const payload = objectValue(value, "build data delete payload");
  exactKeys(payload, ["targets", "source"], "build data delete payload");
  if (!Array.isArray(payload.targets) || payload.targets.length > 10_000) {
    throw new Error(
      "build data delete targets must be an array of at most 10,000 items",
    );
  }
  const source = payload.source ?? "USER";
  if (source !== "USER" && source !== "AUTOMATIC") {
    throw new Error("build data delete source is invalid");
  }
  return {
    targets: payload.targets.map(deleteTarget),
    source,
  };
}

export function parseBuildDataScanResult(value: unknown): BuildDataScanResult {
  const result = objectValue(value, "build data scan result");
  if (!Array.isArray(result.entries) || !Array.isArray(result.warnings)) {
    throw new Error("build data scan result arrays are invalid");
  }
  return {
    entries: result.entries.map((raw, index) => {
      const entry = objectValue(raw, `build data entries[${index}]`);
      const kind = entry.kind;
      if (!isBuildDataEntryKind(kind)) {
        throw new Error(`build data entries[${index}].kind is invalid`);
      }
      const canDelete = entry.canDelete;
      if (canDelete !== undefined && typeof canDelete !== "boolean")
        throw new Error(
          `build data entries[${index}].canDelete must be a boolean`,
        );
      return {
        path: stringValue(entry.path, `build data entries[${index}].path`),
        rootPath: stringValue(
          entry.rootPath,
          `build data entries[${index}].rootPath`,
        ),
        name: stringValue(entry.name, `build data entries[${index}].name`),
        kind,
        deviceSupportPlatform: optionalNullableString(
          entry.deviceSupportPlatform,
          `build data entries[${index}].deviceSupportPlatform`,
        ),
        workspacePath: nullableString(
          entry.workspacePath,
          `build data entries[${index}].workspacePath`,
        ),
        modifiedAt: optionalNullableString(
          entry.modifiedAt,
          `build data entries[${index}].modifiedAt`,
        ),
        volumeId: optionalNullableString(
          entry.volumeId,
          `build data entries[${index}].volumeId`,
        ),
        ...(kind === "ANDROID_DIRECTORY"
          ? {
              androidDirectoryKind: androidDirectoryKind(
                entry.androidDirectoryKind,
              ),
            }
          : {}),
        ...(canDelete === undefined ? {} : { canDelete }),
        ...(entry.checkoutIdentity === undefined
          ? {}
          : {
              checkoutIdentity: stringValue(
                entry.checkoutIdentity,
                `build data entries[${index}].checkoutIdentity`,
              ),
            }),
      };
    }),
    warnings: result.warnings.map((warning, index) =>
      stringValue(warning, `build data warnings[${index}]`),
    ),
  };
}

export function parseBuildDataSizeResult(value: unknown): BuildDataSizeResult {
  const result = objectValue(value, "build data size result");
  if (!Array.isArray(result.sizes)) {
    throw new Error("build data size result.sizes must be an array");
  }
  return {
    sizes: result.sizes.map((raw, index) => {
      const size = objectValue(raw, `build data sizes[${index}]`);
      if (
        size.sizeBytes !== null &&
        (typeof size.sizeBytes !== "number" ||
          !Number.isFinite(size.sizeBytes) ||
          size.sizeBytes < 0)
      ) {
        throw new Error(`build data sizes[${index}].sizeBytes is invalid`);
      }
      return {
        path: stringValue(size.path, `build data sizes[${index}].path`),
        sizeBytes: size.sizeBytes as number | null,
        error: nullableString(size.error, `build data sizes[${index}].error`),
      };
    }),
  };
}

export function parseBuildDataDeleteResult(
  value: unknown,
): BuildDataDeleteResult {
  const result = objectValue(value, "build data delete result");
  if (!Array.isArray(result.deleted)) {
    throw new Error("build data delete result.deleted must be an array");
  }
  return {
    deleted: result.deleted.map((raw, index) => {
      const deleted = objectValue(raw, `build data deleted[${index}]`);
      if (typeof deleted.deleted !== "boolean") {
        throw new Error(`build data deleted[${index}].deleted is invalid`);
      }
      return {
        path: stringValue(deleted.path, `build data deleted[${index}].path`),
        deleted: deleted.deleted,
        error: nullableString(
          deleted.error,
          `build data deleted[${index}].error`,
        ),
      };
    }),
  };
}
