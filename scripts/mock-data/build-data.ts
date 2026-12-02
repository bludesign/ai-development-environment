import { basename, dirname } from "node:path";
import type {
  AndroidBuildDataDirectoryKind,
  BuildDataScanEntry,
} from "@ai-development-environment/agent-contract/build-data";
import type { PrismaClient } from "../../src/generated/prisma/client";

import { ids } from "./ids";
import { daysAgo, fromNow, hoursAgo, minutesAgo, secondsAgo } from "./time";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

type ScanEntry = BuildDataScanEntry & {
  sizeBytes: number;
};

/**
 * One agent's Derived Data as its `buildData.scan` job reported it. `workspacePath` is what
 * links an entry to a worktree, so the Studio Mac paths below match the folders codebases.ts
 * checks out; the other agents own no worktrees and their entries render as unlinked.
 */
function scan(
  rootFolder: string,
  volumeId: string,
  entries: Omit<ScanEntry, "rootPath" | "volumeId">[],
): ScanEntry[] {
  const rootPath = `${rootFolder}/Library/Developer/Xcode/DerivedData`;
  return entries.map((entry) => ({
    ...entry,
    rootPath:
      entry.kind === "DEVICE_SUPPORT" || entry.kind === "GRADLE_PROJECT"
        ? dirname(entry.path)
        : rootPath,
    volumeId,
  }));
}

const STUDIO_ENTRIES = scan("/Users/acme", "disk3s5", [
  {
    path: "/Users/acme/Repositories/Builds/.android-gradle/worktree-web-main/1b3015f912fe5dd9",
    name: "web-app Android Gradle cache",
    kind: "GRADLE_PROJECT",
    workspacePath: "/Users/acme/Repositories/web-app",
    modifiedAt: hoursAgo(6).toISOString(),
    sizeBytes: 472 * MIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/DerivedData/AcmeWebApp-abcdefghijklmnop",
    name: "AcmeWebApp-abcdefghijklmnop",
    kind: "PROJECT",
    workspacePath: "/Users/acme/Repositories/web-app",
    modifiedAt: hoursAgo(4).toISOString(),
    sizeBytes: 12 * GIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/DerivedData/AcmeWebApp-qrstuvwxyz012345",
    name: "AcmeWebApp-qrstuvwxyz012345",
    kind: "PROJECT",
    workspacePath: "/Users/acme/Repositories/web-app-quick-search",
    modifiedAt: hoursAgo(1).toISOString(),
    sizeBytes: 7 * GIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/DerivedData/AcmeiOSApp-hijklmnopqrstuvw",
    name: "AcmeiOSApp-hijklmnopqrstuvw",
    kind: "PROJECT",
    workspacePath: "/Users/acme/Repositories/ios-app",
    modifiedAt: hoursAgo(9).toISOString(),
    sizeBytes: 24 * GIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/DerivedData/ModuleCache.noindex",
    name: "ModuleCache.noindex",
    kind: "SHARED_CACHE",
    workspacePath: null,
    modifiedAt: daysAgo(1).toISOString(),
    sizeBytes: 3 * GIB,
  },
]);

const BUILD_ENTRIES = scan("/Users/acme", "disk2s4", [
  {
    path: "/Users/acme/Library/Developer/Xcode/DerivedData/AcmeiOSApp-zyxwvutsrqponmlk",
    name: "AcmeiOSApp-zyxwvutsrqponmlk",
    kind: "PROJECT",
    workspacePath: "/Users/acme/Builds/ios-app",
    modifiedAt: hoursAgo(2).toISOString(),
    sizeBytes: 41 * GIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/DerivedData/ModuleCache.noindex",
    name: "ModuleCache.noindex",
    kind: "SHARED_CACHE",
    workspacePath: null,
    modifiedAt: hoursAgo(6).toISOString(),
    sizeBytes: 6 * GIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/iOS DeviceSupport/17.5 (21F79)",
    name: "17.5 (21F79)",
    kind: "DEVICE_SUPPORT",
    workspacePath: null,
    modifiedAt: daysAgo(12).toISOString(),
    sizeBytes: 780 * MIB,
  },
  {
    path: "/Users/acme/Library/Developer/Xcode/tvOS DeviceSupport/26.2 (23K50)",
    name: "26.2 (23K50)",
    kind: "DEVICE_SUPPORT",
    deviceSupportPlatform: "tvOS",
    workspacePath: null,
    modifiedAt: daysAgo(4).toISOString(),
    sizeBytes: 410 * MIB,
  },
]);

const CI_ENTRIES = scan("/Users/ci", "disk4s2", [
  {
    path: "/Users/ci/Library/Developer/Xcode/DerivedData/AcmeiOSApp-0123456789abcdef",
    name: "AcmeiOSApp-0123456789abcdef",
    kind: "PROJECT",
    workspacePath: "/Users/ci/checkouts/ios-app",
    modifiedAt: hoursAgo(3).toISOString(),
    sizeBytes: 18 * GIB,
  },
  {
    path: "/Users/ci/Library/Developer/Xcode/DerivedData/ModuleCache.noindex",
    name: "ModuleCache.noindex",
    kind: "SHARED_CACHE",
    workspacePath: null,
    modifiedAt: hoursAgo(5).toISOString(),
    sizeBytes: 2 * GIB,
  },
]);

const WEB_CHECKOUT = "/Users/acme/Repositories/web-app";
const API_CHECKOUT = "/Users/acme/Repositories/api";
const ANDROID_CHECKOUTS = [
  {
    folder: WEB_CHECKOUT,
    gitDirectory: `${WEB_CHECKOUT}/.git`,
    projectPaths: ["android"],
  },
  { folder: API_CHECKOUT, projectPaths: [] },
];

type AndroidScanEntry = readonly [
  path: string,
  directoryKind: AndroidBuildDataDirectoryKind,
  sizeMiB: number,
  canDelete?: boolean,
];

function androidEntries(
  workspacePath: string | null,
  entries: AndroidScanEntry[],
): ScanEntry[] {
  return entries.map(
    ([directory, androidDirectoryKind, sizeMiB, canDelete = false]) => {
      const path = workspacePath ? `${workspacePath}/${directory}` : directory;
      return {
        path,
        rootPath: workspacePath ?? dirname(path),
        name: basename(path),
        kind: "ANDROID_DIRECTORY",
        androidDirectoryKind,
        canDelete,
        ...(canDelete ? { checkoutIdentity: "123:678" } : {}),
        workspacePath,
        modifiedAt: hoursAgo(6).toISOString(),
        volumeId: "disk3s5",
        sizeBytes: sizeMiB * MIB,
      };
    },
  );
}

const ANDROID_ENTRIES = [
  ...androidEntries(WEB_CHECKOUT, [
    ["android/app/build", "MODULE_BUILD_OUTPUT", 834, true],
    ["android/feature-search/build", "MODULE_BUILD_OUTPUT", 163, true],
    ["android/.gradle", "PROJECT_GRADLE_CACHE", 74, true],
    ["android/app/.cxx", "NATIVE_BUILD_OUTPUT", 122, true],
    ["android/.idea", "PROJECT_IDE_SETTINGS", 2],
  ]),
  ...androidEntries(API_CHECKOUT, [
    ["android/sdk/build", "MODULE_BUILD_OUTPUT", 104],
  ]),
  ...androidEntries(null, [
    ["/Users/acme/.gradle/caches", "GRADLE_USER_CACHE", 3941],
    ["/Users/acme/.gradle/wrapper/dists", "GRADLE_WRAPPER_DISTRIBUTIONS", 911],
    ["/Users/acme/.android/build-cache", "ANDROID_BUILD_CACHE", 235],
    ["/Users/acme/.android/avd", "ANDROID_AVD_DATA", 6227],
    [
      "/Users/acme/Library/Caches/Google/AndroidStudio2026.1",
      "ANDROID_STUDIO_CACHE",
      615,
    ],
  ]),
];

const AGENT_SCANS = [
  {
    agentId: ids.agents.studio,
    entries: [...STUDIO_ENTRIES, ...ANDROID_ENTRIES],
    warnings: [],
    androidCheckouts: ANDROID_CHECKOUTS,
  },
  { agentId: ids.agents.build, entries: BUILD_ENTRIES, warnings: [] },
  {
    agentId: ids.agents.ci,
    entries: CI_ENTRIES,
    warnings: ["Skipped /Volumes/Scratch: the volume was not mounted."],
  },
];

/**
 * A *finished* Derived Data scan under a fixed id. The Build Data page starts a collection
 * under a client-generated request id on mount and then waits for every online agent to scan;
 * with no agent connected, each capture used to photograph the "queued" progress card and left
 * three QUEUED jobs behind — jobs the Polling page then counted as pending reconciliation work,
 * which is why that count drifted between runs. The `build-data` route in playwright/routes.ts
 * pins `crypto.randomUUID` to this id, so the page finds this collection already complete and
 * dispatches nothing.
 */
export async function seedBuildData(prisma: PrismaClient): Promise<void> {
  await prisma.buildDataCollection.create({
    data: {
      id: ids.buildDataCollections.captured,
      createdAt: minutesAgo(2),
      // Never reached: the collection finished first. A deadline in the future also keeps the
      // expiry pass from touching it if the fixture is ever loaded without `finishedAt`.
      deadlineAt: fromNow(30_000),
      finishedAt: secondsAgo(115),
      agents: {
        // QUEUING is the "a job was dispatched for this agent" state; the scan jobs below
        // carry the reports that turn each member SUCCEEDED.
        create: AGENT_SCANS.map(({ agentId }) => ({
          agentId,
          initialStatus: "QUEUING",
        })),
      },
    },
  });

  await prisma.agentJob.createMany({
    data: AGENT_SCANS.map(
      ({ agentId, entries, warnings, androidCheckouts }) => ({
        id: `job-build-data-scan-${agentId}`,
        agentId,
        kind: "buildData.scan",
        payloadJson: JSON.stringify({
          mode: "DEFAULT",
          path: null,
          worktrees: [],
          androidCheckouts,
        }),
        status: "SUCCEEDED",
        idempotencyKey: `build-data:scan:${ids.buildDataCollections.captured}`,
        buildDataCollectionId: ids.buildDataCollections.captured,
        resultJson: JSON.stringify({
          entries: entries.map(({ sizeBytes: _sizeBytes, ...entry }) => entry),
          warnings,
        }),
        timeoutSeconds: 600,
        visibility: "SYSTEM",
        createdAt: minutesAgo(2),
        startedAt: minutesAgo(2),
        finishedAt: secondsAgo(115),
      }),
    ),
  });

  // Sizes are a second, opt-in pass behind the page's "Calculate sizes" button. Seeding one
  // finished pass shows the entry table with real numbers instead of empty size cells.
  await prisma.agentJob.createMany({
    data: AGENT_SCANS.map(({ agentId, entries }) => ({
      id: `job-build-data-size-${agentId}`,
      agentId,
      kind: "buildData.size",
      payloadJson: JSON.stringify({
        targets: entries.map(({ path, rootPath, kind }) => ({
          path,
          rootPath,
          ...(kind === "GRADLE_PROJECT" ? { cacheOnly: true } : {}),
        })),
      }),
      status: "SUCCEEDED",
      idempotencyKey: `build-data:size:${ids.buildDataCollections.captured}`,
      buildDataCollectionId: ids.buildDataCollections.captured,
      resultJson: JSON.stringify({
        sizes: entries.map(({ path, sizeBytes }) => ({
          path,
          sizeBytes,
          error: null,
        })),
      }),
      timeoutSeconds: 600,
      visibility: "SYSTEM",
      createdAt: secondsAgo(110),
      startedAt: secondsAgo(110),
      finishedAt: secondsAgo(105),
    })),
  });

  await prisma.buildDataDeletionHistory.createMany({
    data: [
      {
        id: "build-data-deletion-gradle",
        agentId: ids.agents.studio,
        agentName: "Studio Mac",
        folderName: "android",
        worktreeId: ids.worktrees.webMain,
        worktreePath: "web-app",
        source: "AUTOMATIC",
        entryKind: "GRADLE_PROJECT",
        jobId: "job-build-data-delete-gradle",
        targetKey: "build-data-gradle-android",
        deletedAt: hoursAgo(22),
      },
      {
        id: "build-data-deletion-android-directory",
        agentId: ids.agents.studio,
        agentName: "Studio Mac",
        folderName: "android/core/build",
        worktreeId: ids.worktrees.webMain,
        worktreePath: "web-app",
        source: "USER",
        entryKind: "ANDROID_DIRECTORY",
        jobId: "job-build-data-delete-android-directory",
        targetKey: "build-data-android-directory-core",
        deletedAt: hoursAgo(2),
      },
    ],
  });
}
