import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  BUILD_ENDPOINT_PATHS,
  DEFAULT_BUILD_ADVANCED_SETTINGS,
  type BuildJobPayload,
  type BuildLogChunk,
  type BuildProgressReport,
} from "@ai-development-environment/agent-contract/builds";
import { normalizeGitOrigin } from "@ai-development-environment/agent-contract/codebases";
import { plistDocument } from "@ai-development-environment/agent-contract/plist";

import type { ProcessResult } from "../process-runner.js";
import * as xcodeTrust from "../xcode-trust.js";
import * as signing from "./signing.js";
import {
  activeXcode,
  installedXcodes,
  requireSelectedXcode,
} from "../xcode-installations.js";

import {
  classifyFailure,
  effectiveBuildOutputPaths,
  createRemoteBuildStagingDirectory,
  createRedactor,
  dependentSigningTargetNamesFromPbxProject,
  deleteIosBuild,
  downloadIosBuildArtifact,
  exportIosArchive,
  generateIosBuildReport,
  genericBuildDestinations,
  inspectAgentBuildRunDestinations,
  inspectBuildDestinations,
  inspectInstalledXcodes,
  parseBuildSourceMetadata,
  physicalDestinations,
  parseXcodeDestinations,
  prepareMacCompatibilityApplication,
  runnablePlatformMetadata,
  runIosBuild,
  simulatorAppArguments,
  archiveApplicationProperties,
  exportedArtifacts,
  fileCoverageLines,
  simulatorDestinations,
  signingRequirementsFromBuildSettings,
  testPlanNames,
  workspaceProjectPaths,
  captureDsyms,
  parseDwarfdumpUuids,
  xcodeBuildArguments,
  xcodeBuildSettingsArguments,
} from "./builds.js";

const execute = promisify(execFile);
const temporaryDirectories: string[] = [];

function payload(overrides: Partial<BuildJobPayload> = {}): BuildJobPayload {
  return {
    codebaseId: "codebase-1",
    worktreeId: "worktree-1",
    folder: "/tmp/App",
    gitDirectory: "/tmp/App/.git",
    expectedOrigin: "github.com/example/app",
    headSha: null,
    buildId: "build-1",
    artifactDirectory: "/tmp/Builds/build-1",
    source: { kind: "WORKSPACE", relativePath: "App.xcworkspace" },
    scheme: "App",
    configuration: "Debug",
    action: "BUILD",
    destination: {
      type: "SIMULATOR",
      id: "SIM-1",
      name: "iPhone 17 Pro",
      platform: "iOS Simulator",
      osVersion: "26.0",
      state: "Booted",
    },
    advancedSettings: DEFAULT_BUILD_ADVANCED_SETTINGS,
    scripts: [],
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("iOS build command construction", () => {
  test("uses the same managed cache for preflight and compilation and isolates custom output roots", () => {
    const derivedDataPath = "/Builds/.worktree-derived-data/worktree-1";
    for (const args of [
      xcodeBuildArguments(payload({ derivedDataPath })),
      xcodeBuildSettingsArguments(payload({ derivedDataPath })),
    ]) {
      expect(args[args.indexOf("-derivedDataPath") + 1]).toBe(derivedDataPath);
    }
    expect(
      effectiveBuildOutputPaths(
        JSON.stringify([
          {
            buildSettings: {
              OBJROOT: `${derivedDataPath}/Build/Intermediates.noindex`,
              BUILD_DIR: "/Shared/Products",
              TARGET_BUILD_DIR: "/Shared/Products/Debug-iphonesimulator",
              SYMROOT: "custom-output",
            },
          },
        ]),
        "/Source",
        derivedDataPath,
      ),
    ).toEqual(["/Shared/Products", "/Source/custom-output"]);
  });
  test("canonicalizes remote build staging beneath a symlinked temporary directory", async () => {
    const realTemporaryRoot = await mkdtemp(
      join(tmpdir(), "remote-build-staging-real-"),
    );
    temporaryDirectories.push(realTemporaryRoot);
    const temporaryAlias = `${realTemporaryRoot}-alias`;
    await symlink(realTemporaryRoot, temporaryAlias, "dir");
    temporaryDirectories.push(temporaryAlias);
    const originalTemporaryDirectory = process.env.TMPDIR;
    try {
      process.env.TMPDIR = temporaryAlias;
      const staging = await createRemoteBuildStagingDirectory("build-1");
      expect(staging.startsWith(`${await realpath(realTemporaryRoot)}/`)).toBe(
        true,
      );
      expect(staging).toBe(await realpath(staging));
    } finally {
      if (originalTemporaryDirectory === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTemporaryDirectory;
    }
  });

  test("maps every supported action without overriding Derived Data", () => {
    const actions = {
      BUILD: "build",
      TEST: "test",
      ANALYZE: "analyze",
      ARCHIVE: "archive",
      BUILD_FOR_TESTING: "build-for-testing",
      TEST_WITHOUT_BUILDING: "test-without-building",
    } as const;

    for (const [action, argument] of Object.entries(actions)) {
      const args = xcodeBuildArguments(
        payload({ action: action as BuildJobPayload["action"] }),
      );
      expect(args.at(-1)).toBe(argument);
      expect(args).not.toContain("-derivedDataPath");
      expect(args.some((value) => /derived.?data/i.test(value))).toBe(false);
      if (action === "BUILD_FOR_TESTING") {
        expect(args).toEqual(
          expect.arrayContaining([
            "-testProductsPath",
            "/tmp/Builds/build-1/test-products.xctestproducts",
          ]),
        );
      }
    }
  });

  test("builds dSYMs when they are collected, unless an override says otherwise", () => {
    expect(xcodeBuildArguments(payload({ action: "ARCHIVE" }))).toContain(
      "DEBUG_INFORMATION_FORMAT=dwarf-with-dsym",
    );
    expect(xcodeBuildArguments(payload({ action: "BUILD" }))).not.toContain(
      "DEBUG_INFORMATION_FORMAT=dwarf-with-dsym",
    );
    expect(
      xcodeBuildArguments(
        payload({
          action: "BUILD",
          advancedSettings: {
            ...DEFAULT_BUILD_ADVANCED_SETTINGS,
            collectDsyms: true,
          },
        }),
      ),
    ).toContain("DEBUG_INFORMATION_FORMAT=dwarf-with-dsym");
    const overridden = xcodeBuildArguments(
      payload({
        action: "ARCHIVE",
        advancedSettings: {
          ...DEFAULT_BUILD_ADVANCED_SETTINGS,
          buildSettingOverrides: { DEBUG_INFORMATION_FORMAT: "dwarf" },
        },
      }),
    );
    expect(overridden).toContain("DEBUG_INFORMATION_FORMAT=dwarf");
    expect(overridden).not.toContain(
      "DEBUG_INFORMATION_FORMAT=dwarf-with-dsym",
    );
  });

  test("reads the UUIDs dwarfdump prints", () => {
    expect(
      parseDwarfdumpUuids(
        [
          "UUID: 776386D0-4386-3F24-9B21-5F7C02EB2873 (arm64) /b/App.app.dSYM/Contents/Resources/DWARF/App",
          "UUID: 11111111-2222-3333-4444-555555555555 (x86_64) /b/App.app.dSYM/Contents/Resources/DWARF/App",
          "warning: something else",
        ].join("\n"),
      ),
    ).toEqual([
      {
        uuid: "776386D0-4386-3F24-9B21-5F7C02EB2873",
        arch: "arm64",
        name: "App",
      },
      {
        uuid: "11111111-2222-3333-4444-555555555555",
        arch: "x86_64",
        name: "App",
      },
    ]);
  });

  test("maps typed package, signing, test, and approved override settings", () => {
    const args = xcodeBuildArguments(
      payload({
        advancedSettings: {
          ...DEFAULT_BUILD_ADVANCED_SETTINGS,
          packageResolution: "RESOLVED_ONLY",
          disablePackageRepositoryCache: true,
          signingStyle: "MANUAL",
          developmentTeam: "TEAM123",
          provisioningProfileSpecifier: "App Development",
          allowProvisioningUpdates: true,
          testPlan: "Integration",
          codeCoverage: true,
          parallelTesting: true,
          parallelTestingWorkers: 3,
          onlyTesting: ["AppTests/LoginTests"],
          skipTesting: ["AppTests/SlowTests"],
          buildSettingOverrides: { ONLY_ACTIVE_ARCH: "YES" },
        },
      }),
    );

    expect(args).toEqual(
      expect.arrayContaining([
        "-onlyUsePackageVersionsFromResolvedFile",
        "-disablePackageRepositoryCache",
        "CODE_SIGN_STYLE=Manual",
        "DEVELOPMENT_TEAM=TEAM123",
        "PROVISIONING_PROFILE_SPECIFIER=App Development",
        "-allowProvisioningUpdates",
        "-testPlan",
        "Integration",
        "-enableCodeCoverage",
        "YES",
        "-parallel-testing-worker-count",
        "3",
        "-only-testing:AppTests/LoginTests",
        "-skip-testing:AppTests/SlowTests",
        "ONLY_ACTIVE_ARCH=YES",
      ]),
    );
  });

  test("applies build overrides when inspecting runnable app metadata", () => {
    const args = xcodeBuildSettingsArguments(
      payload({
        advancedSettings: {
          ...DEFAULT_BUILD_ADVANCED_SETTINGS,
          productBundleIdentifier: "com.example.overridden",
          buildSettingOverrides: { MARKETING_VERSION: "2.0" },
        },
      }),
    );

    expect(args).toEqual(
      expect.arrayContaining([
        "PRODUCT_BUNDLE_IDENTIFIER=com.example.overridden",
        "MARKETING_VERSION=2.0",
        "-showBuildSettings",
      ]),
    );
  });

  test("uses the captured absolute xctestrun for Test Without Building", () => {
    const priorPath = "/tmp/Builds/prior/test-products/App.xctestrun";
    const args = xcodeBuildArguments(
      payload({
        action: "TEST_WITHOUT_BUILDING",
        advancedSettings: {
          ...DEFAULT_BUILD_ADVANCED_SETTINGS,
          priorBuildForTestingId: "prior",
          priorXctestrunPath: priorPath,
        },
      }),
    );
    expect(args.slice(args.indexOf("-xctestrun"), -1)).toEqual([
      "-xctestrun",
      priorPath,
    ]);
    expect(args).not.toContain("-project");
    expect(args).not.toContain("-workspace");
    expect(args).not.toContain("-scheme");
    expect(args).not.toContain("-configuration");
  });

  test("uses captured Xcode 26 test products for Test Without Building", () => {
    const priorPath = "/tmp/Builds/prior/test-products.xctestproducts";
    const args = xcodeBuildArguments(
      payload({
        action: "TEST_WITHOUT_BUILDING",
        advancedSettings: {
          ...DEFAULT_BUILD_ADVANCED_SETTINGS,
          priorBuildForTestingId: "prior",
          priorTestProductsPath: priorPath,
        },
      }),
    );
    expect(args.slice(args.indexOf("-testProductsPath"), -1)).toEqual([
      "-testProductsPath",
      priorPath,
    ]);
    expect(args).not.toContain("-xctestrun");
    expect(args).not.toContain("-project");
    expect(args).not.toContain("-workspace");
    expect(args).not.toContain("-scheme");
    expect(args).not.toContain("-configuration");
  });
});

describe.skipIf(!existsSync("/usr/bin/plutil"))("Xcode selection", () => {
  const signal = new AbortController().signal;
  const noLog = async () => undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function installation(
    root: string,
    version: string,
    id = "com.apple.dt.Xcode",
  ) {
    const bundle = join(root, "Applications", `Xcode ${version}.app`);
    const contents = join(bundle, "Contents");
    const bin = join(contents, "Developer/usr/bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "xcodebuild"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    await writeFile(
      join(contents, "Info.plist"),
      plistDocument({
        CFBundleIdentifier: id,
        CFBundleShortVersionString: version,
      }),
    );
    await writeFile(
      join(contents, "version.plist"),
      plistDocument({ ProductBuildVersion: "27C47" }),
    );
    return bundle;
  }

  async function setup() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "aide-xcodes-")));
    temporaryDirectories.push(root);
    const first = await installation(root, "27.2");
    const second = await installation(root, "27.10");
    vi.spyOn(xcodeTrust, "signedXcodeBuild").mockResolvedValue(true);
    vi.spyOn(xcodeTrust, "signedXcodeBundle").mockResolvedValue(true);
    return { root, first, second };
  }

  async function useFixtureDefault(root: string, bundle: string) {
    // The macOS git launcher also uses DEVELOPER_DIR. Keep Git on the host
    // installation while the build and inspection commands use the fixture.
    await writeFile(
      join(root, "git"),
      '#!/bin/sh\nunset DEVELOPER_DIR\nexec /usr/bin/git "$@"\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    vi.stubEnv("DEVELOPER_DIR", bundle);
  }

  test("rejects an unsigned executable even with matching Xcode metadata", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "aide-unsigned-")),
    );
    temporaryDirectories.push(root);
    const bundle = await installation(root, "27.2");
    vi.stubEnv("HOME", root);
    vi.stubEnv("DEVELOPER_DIR", bundle);
    expect(await activeXcode(10_000, signal)).toBeNull();
    await expect(requireSelectedXcode(bundle, 10_000, signal)).rejects.toThrow(
      "signature verification",
    );
    expect(await installedXcodes(10_000, signal)).not.toContainEqual(
      expect.objectContaining({
        developerDir: join(bundle, "Contents/Developer"),
      }),
    );
  });

  test("rejects a broken bundle seal before using tools from a signed Xcode", async () => {
    const { root, first } = await setup();
    vi.mocked(xcodeTrust.signedXcodeBundle).mockResolvedValue(false);
    const input = await worktree(root, "app");
    vi.stubEnv("DEVELOPER_DIR", first);
    expect(await activeXcode(10_000, signal)).toBeNull();
    vi.unstubAllEnvs();
    await expect(
      inspectBuildDestinations(
        { ...input, xcodeDeveloperDir: first },
        10_000,
        signal,
        noLog,
      ),
    ).rejects.toThrow("signature verification");
    expect(xcodeTrust.signedXcodeBundle).toHaveBeenCalledWith(
      first,
      10_000,
      signal,
    );
  });

  test("finds unindexed apps, labels the active symlink target, and skips incomplete or unrelated apps", async () => {
    const { root, first, second } = await setup();
    const alias = join(root, "Applications/Xcode.app");
    await symlink(first, alias);
    const unrelated = await installation(root, "28", "com.example.Other");
    const incomplete = await installation(root, "29");
    await rm(join(incomplete, "Contents/Developer/usr/bin/xcodebuild"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("DEVELOPER_DIR", alias);
    const xcodes = await installedXcodes(10_000, signal);
    expect(
      xcodes.filter(({ developerDir }) => developerDir.startsWith(root)),
    ).toEqual([
      {
        version: "27.10",
        buildNumber: "27C47",
        developerDir: join(second, "Contents/Developer"),
        isDefault: false,
      },
      {
        version: "27.2",
        buildNumber: "27C47",
        developerDir: join(first, "Contents/Developer"),
        isDefault: true,
      },
    ]);
    for (const path of [incomplete, unrelated, join(root, "Removed.app")]) {
      await expect(requireSelectedXcode(path, 10_000, signal)).rejects.toThrow(
        "unavailable on this agent",
      );
    }
    await expect(
      requireSelectedXcode(null, 10_000, signal),
    ).resolves.toBeNull();
  });

  async function worktree(root: string, name: string) {
    const folder = join(root, name);
    await mkdir(join(folder, "App.xcworkspace"), { recursive: true });
    await execute("git", ["init", "-b", "main", folder]);
    await execute("git", [
      "-C",
      folder,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    return payload({
      folder,
      gitDirectory: join(folder, ".git"),
      worktreeId: name,
      buildId: name,
      artifactDirectory: join(root, "builds", name),
    });
  }

  test("resolves the active Xcode and explicit selection without returning inventory flags", async () => {
    const { root, first, second } = await setup();
    await useFixtureDefault(root, first);
    const input = await worktree(root, "app");
    for (const [selection, bundle, version] of [
      [null, first, "27.2"],
      [second, second, "27.10"],
    ] as const) {
      const result = await inspectInstalledXcodes(
        { ...input, xcodeDeveloperDir: selection },
        10_000,
        signal,
        noLog,
      );
      expect(result).toHaveProperty("xcode", {
        developerDir: join(bundle, "Contents/Developer"),
        version,
        buildNumber: "27C47",
      });
    }
  });

  test("captures the default Xcode for testing and rejects a replacement before preflight", async () => {
    const { root, first } = await setup();
    await useFixtureDefault(root, first);
    await writeFile(
      join(root, "xcrun"),
      `#!/bin/sh
printf '%s\\n' "$DEVELOPER_DIR" >> selected.txt
printf '[]'
`,
      { mode: 0o755 },
    );
    const input = await worktree(root, "app");
    const result = await runIosBuild(
      { ...input, action: "BUILD_FOR_TESTING" },
      30_000,
      signal,
      noLog,
    );
    const xcode = {
      developerDir: join(first, "Contents/Developer"),
      version: "27.2",
      buildNumber: "27C47",
    };
    expect(result.exitCode).toBe(0);
    expect(result).toHaveProperty("xcode", xcode);
    const commands = join(input.folder, "selected.txt");
    const priorInvocations = await readFile(commands, "utf8");
    expect(priorInvocations).toContain(xcode.developerDir);
    const priorTestProductsPath = join(
      input.artifactDirectory,
      "test-products.xctestproducts",
    );
    await mkdir(priorTestProductsPath, { recursive: true });
    await expect(
      runIosBuild(
        {
          ...input,
          buildId: "retest",
          artifactDirectory: join(root, "builds", "retest"),
          action: "TEST_WITHOUT_BUILDING",
          priorXcode: { ...xcode, buildNumber: "27C46" },
          advancedSettings: {
            priorTestProductsPath,
            priorBuildForTestingId: input.buildId,
          },
        },
        30_000,
        signal,
        noLog,
      ),
    ).rejects.toThrow("same Xcode");
    expect(await readFile(commands, "utf8")).toBe(priorInvocations);
  });

  test("keeps preflight, compilation, both hooks and artifact inspection isolated across simultaneous builds", async () => {
    const { root, first, second } = await setup();
    const inherited = process.env.DEVELOPER_DIR;
    await writeFile(
      join(root, "xcrun"),
      `#!/bin/sh
printf '%s\\n' "$DEVELOPER_DIR" >> selected.txt
printf '[]'
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    const hook = `import { appendFile } from "node:fs/promises";
export default () => appendFile("selected.txt", process.env.DEVELOPER_DIR + "\\n");`;
    await Promise.all(
      [first, second].map(async (bundle, index) => {
        const input = await worktree(root, `app-${index}`);
        const result = await runIosBuild(
          {
            ...input,
            advancedSettings: { xcodeDeveloperDir: bundle },
            scripts: [
              {
                id: "hook",
                name: "Hook",
                position: 1,
                timeoutSeconds: 10,
                failureBehavior: "FAIL_BUILD",
                preBuildScript: hook,
                postBuildScript: hook,
              },
            ],
          },
          30_000,
          signal,
          noLog,
        );
        expect(result.exitCode).toBe(0);
        const developerDir = join(bundle, "Contents/Developer");
        expect(await readFile(join(input.folder, "selected.txt"), "utf8")).toBe(
          `${developerDir}\n`.repeat(6),
        );
        expect(
          await readFile(join(input.artifactDirectory, "build.log"), "utf8"),
        ).toContain(developerDir);
      }),
    );
    expect(process.env.DEVELOPER_DIR).toBe(inherited);
  });

  test("logs an incomplete manual signing inspection and stops before xcodebuild", async () => {
    const { root, first } = await setup();
    const input = await worktree(root, "app");
    const archive = join(input.artifactDirectory, "archive.xcarchive");
    await mkdir(archive, { recursive: true });
    await writeFile(
      join(root, "xcrun"),
      '#!/bin/sh\ntouch "$PWD/export-ran"\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    const inspect = vi
      .spyOn(signing, "inspectSigningAssets")
      .mockRejectedValue(
        new Error("Missing CFBundleIdentifier in Reporter.appex"),
      );
    await expect(
      exportIosArchive(
        {
          ...input,
          xcodeDeveloperDir: first,
          exportId: "incomplete",
          archiveRelativePath: "archive.xcarchive",
          settings: {
            method: "DEBUGGING",
            signingStyle: "MANUAL",
            provisioningProfiles: { "com.example.app": "App Development" },
            uploadSymbols: false,
            manageAppVersionAndBuildNumber: false,
            testFlightInternalTestingOnly: false,
          },
        },
        10_000,
        signal,
        noLog,
      ),
    ).rejects.toThrow(/Export signing check failed.*Reporter.appex/);
    expect(inspect).toHaveBeenCalledWith(archive, 10_000, signal, {
      forExport: true,
    });
    const directory = join(input.artifactDirectory, "exports", "incomplete");
    expect(await readFile(join(directory, "export.log"), "utf8")).toContain(
      "Missing CFBundleIdentifier in Reporter.appex",
    );
    expect(existsSync(join(directory, "ExportOptions.plist"))).toBe(false);
    expect(existsSync(join(input.folder, "export-ran"))).toBe(false);
  });

  test("uses the selected Xcode for metadata, destination inventories and subsequent export and report jobs", async () => {
    const { root, first } = await setup();
    const input = {
      ...(await worktree(root, "app")),
      xcodeDeveloperDir: first,
    };
    const invocations = join(root, "invocations");
    await writeFile(
      join(root, "xcrun"),
      `#!/bin/sh
printf '%s|%s\\n' "$1" "$DEVELOPER_DIR" >> "$(dirname "$0")/invocations"
case " $* " in
  *" -list "*) printf '{"workspace":{"schemes":["App"],"configurations":["Debug"]}}' ;;
  *" -version "*) printf 'Xcode 27.2' ;;
  *" -showTestPlans "*) printf '[]' ;;
  *" simctl "*) printf '{"devices":{}}' ;;
  *" devicectl "*) for argument do output="$argument"; done; printf '{"result":{"devices":[]}}' > "$output" ;;
  *" xcresulttool "*) printf '{"testNodes":[]}' ;;
esac
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    await expect(
      parseBuildSourceMetadata(input, 10_000, signal, noLog),
    ).resolves.toMatchObject({ xcodeVersion: "Xcode 27.2" });
    await inspectBuildDestinations(input, 10_000, signal, noLog);
    await mkdir(join(input.artifactDirectory, "result.xcresult"), {
      recursive: true,
    });
    await mkdir(join(input.artifactDirectory, "archive.xcarchive"));
    await expect(
      generateIosBuildReport(
        { ...input, reportKind: "TEST_RESULTS", source: "MANUAL" },
        10_000,
        signal,
        noLog,
      ),
    ).resolves.toMatchObject({ report: { status: "READY" } });
    await expect(
      exportIosArchive(
        {
          ...input,
          exportId: "export",
          archiveRelativePath: "archive.xcarchive",
          settings: {
            method: "DEBUGGING",
            signingStyle: "AUTOMATIC",
            uploadSymbols: false,
            manageAppVersionAndBuildNumber: false,
            testFlightInternalTestingOnly: false,
          },
        },
        10_000,
        signal,
        noLog,
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    const lines = (await readFile(invocations, "utf8")).trim().split("\n");
    expect(lines.map((line) => line.split("|")[0])).toEqual(
      expect.arrayContaining([
        "simctl",
        "devicectl",
        "xcresulttool",
        "xcodebuild",
      ]),
    );
    expect(
      lines.every((line) => line.endsWith(`|${first}/Contents/Developer`)),
    ).toBe(true);
  });
});

describe("iOS destination and error parsing", () => {
  test("discovers paired iOS devices without Xcode scheme discovery or launch capability advertising", async () => {
    const folder = await mkdtemp(join(tmpdir(), "aide-ios-destinations-"));
    temporaryDirectories.push(folder);
    const bin = join(folder, "bin");
    await mkdir(join(folder, "App.xcworkspace"));
    await mkdir(bin);
    await execute("git", ["init", "-b", "main", folder]);
    await execute("git", [
      "-C",
      folder,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    await writeFile(
      join(bin, "xcrun"),
      `#!/bin/sh
case "$1" in
  simctl)
    printf '%s' '{"devices":{}}'
    ;;
  devicectl)
    for argument do output="$argument"; done
    printf '%s' '{"result":{"devices":[{"identifier":"CORE-DEVICE","hardwareProperties":{"udid":"HARDWARE-UDID","platform":"iOS","reality":"physical"},"connectionProperties":{"tunnelState":"disconnected","pairingState":"paired","transportType":"wired"},"capabilities":[]}]}}' > "$output"
    ;;
  *)
    exit 1
    ;;
esac
`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    try {
      const signal = new AbortController().signal;
      const expectedDevice = expect.objectContaining({
        type: "PHYSICAL_DEVICE",
        platformId: "IOS",
        id: "CORE-DEVICE",
        xcodeId: "HARDWARE-UDID",
        available: true,
      });
      await expect(
        inspectBuildDestinations(
          payload({
            folder,
            gitDirectory: await realpath(join(folder, ".git")),
          }),
          20_000,
          signal,
          async () => undefined,
        ),
      ).resolves.toMatchObject({
        destinations: expect.arrayContaining([
          expect.objectContaining({ id: "generic-ios", generic: true }),
          expectedDevice,
        ]),
      });
      await expect(
        inspectAgentBuildRunDestinations(
          { destinationType: "PHYSICAL_DEVICE", platforms: ["IOS"] },
          20_000,
          signal,
          async () => undefined,
        ),
      ).resolves.toMatchObject({ destinations: [expectedDevice] });
    } finally {
      process.env.PATH = originalPath;
    }
  });
  test("follows signable Xcode target dependencies", () => {
    expect(
      dependentSigningTargetNamesFromPbxProject(
        {
          objects: {
            APP: {
              isa: "PBXNativeTarget",
              name: "Server iOS",
              productType: "com.apple.product-type.application",
              dependencies: ["WATCH_DEP", "LIB_DEP", "CRASH_DEP"],
            },
            CRASH_DEP: { isa: "PBXTargetDependency", target: "CRASH" },
            CRASH: {
              isa: "PBXNativeTarget",
              name: "Server Crash Reporter",
              productType: "com.apple.product-type.extensionkit-extension",
              dependencies: [],
            },
            WATCH_DEP: { isa: "PBXTargetDependency", target: "WATCH" },
            LIB_DEP: { isa: "PBXTargetDependency", target: "LIB" },
            WATCH: {
              isa: "PBXNativeTarget",
              name: "Server watchOS App",
              productType: "com.apple.product-type.application",
              dependencies: ["EXTENSION_DEP"],
            },
            EXTENSION_DEP: {
              isa: "PBXTargetDependency",
              target: "EXTENSION",
            },
            EXTENSION: {
              isa: "PBXNativeTarget",
              name: "Server Widget",
              productType: "com.apple.product-type.app-extension",
              dependencies: [],
            },
            LIB: {
              isa: "PBXNativeTarget",
              name: "ServerCore",
              productType: "com.apple.product-type.framework",
              dependencies: [],
            },
          },
        },
        ["Server iOS"],
      ),
    ).toEqual(["Server Crash Reporter", "Server watchOS App", "Server Widget"]);
  });

  test("extracts signable application and extension requirements", () => {
    expect(
      signingRequirementsFromBuildSettings([
        {
          target: "App",
          buildSettings: {
            PRODUCT_BUNDLE_IDENTIFIER: "com.example.app",
            PRODUCT_NAME: "Example",
            PRODUCT_TYPE: "com.apple.product-type.application",
            PLATFORM_NAME: "iphoneos",
            DEVELOPMENT_TEAM: "TEAM123",
            PROVISIONING_PROFILE_SPECIFIER: "Example Development",
          },
        },
        {
          target: "Widget",
          buildSettings: {
            PRODUCT_BUNDLE_IDENTIFIER: "com.example.app.widget",
            PRODUCT_NAME: "Example Widget",
            PRODUCT_TYPE: "com.apple.product-type.app-extension",
            PLATFORM_NAME: "iphoneos",
          },
        },
        {
          target: "CrashReporter",
          buildSettings: {
            PRODUCT_BUNDLE_IDENTIFIER: "com.example.app.crashes",
            PRODUCT_NAME: "Example Crash Reporter",
            PRODUCT_TYPE: "com.apple.product-type.extensionkit-extension",
            PLATFORM_NAME: "iphoneos",
            DEVELOPMENT_TEAM: "TEAM123",
            PROVISIONING_PROFILE_SPECIFIER:
              "Example Crash Reporter Development",
          },
        },
        {
          target: "AppTests",
          buildSettings: {
            PRODUCT_BUNDLE_IDENTIFIER: "com.example.app.tests",
            PRODUCT_TYPE: "com.apple.product-type.bundle.unit-test",
          },
        },
        {
          target: "AppResources",
          buildSettings: {
            PRODUCT_BUNDLE_IDENTIFIER: "com.example.app.resources",
            PRODUCT_TYPE: "com.apple.product-type.bundle",
          },
        },
      ]),
    ).toEqual([
      {
        bundleId: "com.example.app",
        name: "Example",
        target: "App",
        platform: "iOS",
        teamId: "TEAM123",
        provisioningProfileSpecifier: "Example Development",
      },
      {
        bundleId: "com.example.app.crashes",
        name: "Example Crash Reporter",
        target: "CrashReporter",
        platform: "iOS",
        teamId: "TEAM123",
        provisioningProfileSpecifier: "Example Crash Reporter Development",
      },
      {
        bundleId: "com.example.app.widget",
        name: "Example Widget",
        target: "Widget",
        platform: "iOS",
        teamId: null,
        provisioningProfileSpecifier: null,
      },
    ]);
  });

  test("parses Xcode test-plan objects", () => {
    expect(
      testPlanNames([{ name: "TestPlan" }, { name: "Integration" }]),
    ).toEqual(["Integration", "TestPlan"]);
  });

  test("offers generic simulator and physical targets for build-now/run-later", () => {
    expect(genericBuildDestinations("BUILD")).toEqual([
      expect.objectContaining({ type: "SIMULATOR", generic: true }),
      expect.objectContaining({ type: "PHYSICAL_DEVICE", generic: true }),
    ]);
    expect(genericBuildDestinations("TEST")).toEqual([]);
    expect(
      xcodeBuildArguments(
        payload({
          destination: {
            type: "SIMULATOR",
            id: "generic-ios-simulator",
            name: "Any iOS Simulator",
            platform: "iOS Simulator",
            osVersion: null,
            state: null,
            generic: true,
          },
        }),
      ),
    ).toContain("generic/platform=iOS Simulator");
  });

  test("parses Xcode destination eligibility and compatibility variants", () => {
    expect(
      parseXcodeDestinations(`
      Destinations compatible with the "App" scheme:
        { platform:macOS, arch:arm64, variant:Designed for [iPad,iPhone], id:HOST, name:My Mac }
        { platform:macOS, arch:arm64, variant:Mac Catalyst, id:HOST, name:My Mac }
        { platform:tvOS, id:dvtdevice-TV-placeholder:placeholder, name:Any tvOS Device }
      Destinations incompatible with the "App" scheme:
        { platform:visionOS Simulator, arch:arm64, id:VISION, OS:27.2, name:Vision, error:Unavailable, update Xcode }
    `),
    ).toEqual([
      expect.objectContaining({
        platformId: "MACOS_DESIGNED_FOR_IPAD",
        type: "LOCAL_MAC",
        id: "HOST",
        available: true,
      }),
      expect.objectContaining({
        platformId: "MAC_CATALYST",
        type: "LOCAL_MAC",
        id: "HOST",
        available: true,
      }),
      expect.objectContaining({
        platformId: "TVOS",
        type: "PHYSICAL_DEVICE",
        generic: true,
        available: true,
      }),
      expect.objectContaining({
        platformId: "VISIONOS",
        type: "SIMULATOR",
        osVersion: "27.2",
        available: false,
        unavailableReason: "Unavailable, update Xcode",
      }),
    ]);
  });

  test("keeps SDK compatibility separate from the destination label", () => {
    const physical = {
      ...payload().destination,
      type: "PHYSICAL_DEVICE" as const,
      platform: "iOS",
      platformId: "IOS" as const,
    };
    const settings = {
      PLATFORM_NAME: "iphoneos",
      SDK_NAME: "iphoneos27.2",
      ARCHS: "arm64",
      TARGETED_DEVICE_FAMILY: "1,2",
      IPHONEOS_DEPLOYMENT_TARGET: "18.0",
      SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD: "YES",
      SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD: "YES",
    };
    expect(runnablePlatformMetadata(physical, settings)).toMatchObject({
      compatiblePlatforms: [
        "IOS",
        "MACOS_DESIGNED_FOR_IPAD",
        "VISIONOS_DESIGNED_FOR_IPAD",
      ],
      sdkName: "iphoneos27.2",
      minimumOSVersion: "18.0",
    });
    expect(
      runnablePlatformMetadata(payload().destination, settings)
        .compatiblePlatforms,
    ).toEqual(["IOS", "VISIONOS_DESIGNED_FOR_IPAD"]);
    expect(
      runnablePlatformMetadata(
        {
          ...payload().destination,
          platform: "tvOS Simulator",
          platformId: "TVOS",
        },
        { TVOS_DEPLOYMENT_TARGET: "26.0" },
      ),
    ).toMatchObject({
      compatiblePlatforms: ["TVOS"],
      minimumOSVersion: "26.0",
    });
  });

  test("wraps an existing iOS app for Mac launch with durable relative symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "aide-mac-compat-fixture-"));
    temporaryDirectories.push(root);
    const app = join(root, "source", "App.app");
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "Executable"), "original content", {
      mode: 0o755,
    });
    await symlink("Executable", join(app, "ExecutableLink"));
    const [wrapped, concurrent] = await Promise.all([
      prepareMacCompatibilityApplication(root, app),
      prepareMacCompatibilityApplication(root, app),
    ]);
    expect(wrapped).toBe(concurrent);
    expect(await readlink(join(wrapped, "WrappedBundle"))).toBe(
      "Wrapper/App.app",
    );
    expect(
      await readlink(join(wrapped, "Wrapper", "App.app", "ExecutableLink")),
    ).toBe("Executable");
    expect(
      await readFile(join(wrapped, "WrappedBundle", "Executable"), "utf8"),
    ).toBe("original content");
  });

  test("reads only contained projects referenced by a workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-workspace-fixture-"));
    temporaryDirectories.push(root);
    const workspace = join(root, "App.xcworkspace");
    const appProject = join(root, "App.xcodeproj");
    const nestedProject = join(root, "Nested App.xcodeproj");
    const unrelatedProject = join(root, "Unrelated.xcodeproj");
    const outside = await mkdtemp(join(tmpdir(), "ios-outside-project-"));
    temporaryDirectories.push(outside);
    await Promise.all([
      mkdir(workspace),
      mkdir(appProject),
      mkdir(nestedProject),
      mkdir(unrelatedProject),
    ]);
    await symlink(outside, join(root, "Outside.xcodeproj"));
    await writeFile(
      join(workspace, "contents.xcworkspacedata"),
      `<?xml version="1.0" encoding="UTF-8"?>
       <Workspace version="1.0">
         <FileRef location="group:App.xcodeproj"/>
         <FileRef location="container:Nested%20App.xcodeproj"/>
         <FileRef location="group:Outside.xcodeproj"/>
         <FileRef location="absolute:${unrelatedProject}"/>
       </Workspace>`,
    );

    expect(
      await workspaceProjectPaths(
        await realpath(workspace),
        await realpath(root),
      ),
    ).toEqual([await realpath(appProject), await realpath(nestedProject)]);
  });

  test("parses available iOS simulators and physical devices", () => {
    expect(
      simulatorDestinations({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
            {
              udid: "SIM-1",
              name: "iPhone 17 Pro",
              state: "Shutdown",
              isAvailable: true,
            },
            { udid: "OLD", name: "Unavailable", isAvailable: false },
          ],
          "com.apple.CoreSimulator.SimRuntime.watchOS-26-0": [],
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "SIMULATOR",
        id: "SIM-1",
        osVersion: "26.0",
        available: true,
      }),
    ]);
    expect(
      simulatorDestinations(
        {
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
              {
                udid: "SIM-1",
                name: "iPhone 17 Pro",
                state: "Shutdown",
                isAvailable: true,
              },
              { udid: "OLD", name: "Unavailable", isAvailable: false },
            ],
          },
        },
        true,
      ),
    ).toEqual([
      expect.objectContaining({ id: "SIM-1", available: true }),
      expect.objectContaining({
        id: "OLD",
        available: false,
        state: "Unavailable",
      }),
    ]);
    expect(
      physicalDestinations({
        result: {
          devices: [
            {
              identifier: "DEVICE-1",
              hardwareProperties: { platform: "iOS" },
              deviceProperties: {
                name: "Test iPhone",
                osVersionNumber: "26.0",
              },
              connectionProperties: { tunnelState: "connected" },
            },
            {
              identifier: "MAC-1",
              hardwareProperties: { platform: "macOS" },
            },
          ],
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "PHYSICAL_DEVICE",
        id: "DEVICE-1",
        name: "Test iPhone",
        available: true,
      }),
    ]);
    expect(
      physicalDestinations(
        {
          result: {
            devices: [
              {
                identifier: "OFFLINE-1",
                hardwareProperties: { platform: "iOS" },
                deviceProperties: {
                  name: "Offline iPhone",
                  osVersionNumber: "26.0",
                },
                connectionProperties: { tunnelState: "disconnected" },
              },
            ],
          },
        },
        true,
      ),
    ).toEqual([expect.objectContaining({ id: "OFFLINE-1", available: false })]);
  });

  describe.each(["modern", "legacy"])("%s physical device JSON", (format) => {
    test.each([
      {
        connection: "connected",
        paired: undefined,
        transport: undefined,
        available: true,
        state: "Connected",
      },
      {
        connection: "disconnected",
        paired: "paired",
        transport: "wired",
        available: true,
        state: "Available (paired)",
      },
      {
        connection: "disconnected",
        paired: "paired",
        transport: "localNetwork",
        available: true,
        state: "Available (paired)",
      },
      {
        connection: "unavailable",
        paired: "paired",
        transport: "wired",
        available: true,
        state: "Available (paired)",
      },
      {
        connection: "disconnected",
        paired: "paired",
        transport: undefined,
        available: false,
        state: "Unavailable",
      },
      {
        connection: "disconnected",
        paired: "unpaired",
        transport: "wired",
        available: false,
        state: "Unavailable",
      },
      {
        connection: "disconnected",
        paired: "paired",
        transport: "newTransport",
        available: false,
        state: "Unavailable",
      },
      {
        connection: undefined,
        paired: undefined,
        transport: undefined,
        available: false,
        state: "Unknown",
      },
      {
        connection: "newState",
        paired: undefined,
        transport: undefined,
        available: false,
        state: "Unknown",
      },
    ])(
      "reports $state for $connection / $paired / $transport",
      ({ connection, paired, transport, available, state }) => {
        const device =
          format === "modern"
            ? {
                properties: {
                  connection: {
                    state: connection,
                    pairingState: paired,
                    transportType: transport,
                  },
                  hardware: {
                    platform: "iOS",
                    reality: "physical",
                    udid: "HARDWARE-UDID",
                  },
                  state: { name: "Test iPhone" },
                  software: { osVersionNumber: { stringValue: "27.0" } },
                },
              }
            : {
                connectionProperties: {
                  tunnelState: connection,
                  pairingState: paired,
                  transportType: transport,
                },
                hardwareProperties: {
                  platform: "iOS",
                  reality: "physical",
                  udid: "HARDWARE-UDID",
                },
                deviceProperties: {
                  name: "Test iPhone",
                  osVersionNumber: "27.0",
                },
              };
        const value = {
          result: { devices: [{ identifier: "CORE-DEVICE-ID", ...device }] },
        };
        const expected = {
          type: "PHYSICAL_DEVICE",
          id: "CORE-DEVICE-ID",
          name: "Test iPhone",
          platform: "iOS",
          platformId: "IOS",
          xcodeId: "HARDWARE-UDID",
          osVersion: "27.0",
          available,
          state,
        };
        expect(physicalDestinations(value, true)).toEqual([expected]);
        expect(physicalDestinations(value)).toEqual(
          available ? [expected] : [],
        );
      },
    );
  });

  test("prefers modern properties while retaining per-field legacy fallbacks", () => {
    expect(
      physicalDestinations({
        result: {
          devices: [
            {
              identifier: "CORE-DEVICE-ID",
              properties: {
                hardware: { platform: "iPadOS", reality: "physical" },
                connection: {
                  state: "disconnected",
                  pairingState: "paired",
                  transportType: "localNetwork",
                },
                state: { name: "Current iPad" },
              },
              hardwareProperties: { platform: "macOS", udid: "LEGACY-UDID" },
              connectionProperties: { tunnelState: "unavailable" },
              deviceProperties: { name: "Old iPad", osVersionNumber: "26.0" },
            },
          ],
        },
      }),
    ).toEqual([
      expect.objectContaining({
        id: "CORE-DEVICE-ID",
        name: "Current iPad",
        osVersion: "26.0",
        available: true,
        state: "Available (paired)",
      }),
    ]);
  });

  test.each([
    { properties: { hardware: { platform: "iOS", reality: "simulated" } } },
    { hardwareProperties: { platform: "iOS", reality: "simulated" } },
    { visibilityClass: "simulators" },
    { properties: { state: { visibilityClass: "simulators" } } },
    { properties: { connection: { transportType: "sameMachine" } } },
    { connectionProperties: { transportType: "sameMachine" } },
    { properties: { hardware: { platform: "macOS" } } },
  ])("excludes simulated devices and other platforms: %j", (device) => {
    expect(
      physicalDestinations(
        {
          result: { devices: [{ identifier: "NOT-PHYSICAL-IOS", ...device }] },
        },
        true,
      ),
    ).toEqual([]);
  });

  test("matches physical device platform and separately preserves its Xcode hardware ID", () => {
    const device = {
      identifier: "CORE-TV",
      hardwareProperties: {
        platform: "tvOS",
        udid: "XCODE-TV",
        reality: "physical",
      },
      connectionProperties: { tunnelState: "connected" },
      capabilities: [
        { featureIdentifier: "com.apple.coredevice.feature.installapp" },
      ],
    };
    const inventory = { result: { devices: [device] } };
    expect(physicalDestinations(inventory, true, true)).toEqual([
      expect.objectContaining({
        platformId: "TVOS",
        id: "CORE-TV",
        xcodeId: "XCODE-TV",
        available: false,
      }),
    ]);
    expect(physicalDestinations(inventory)).toEqual([
      expect.objectContaining({ platformId: "TVOS", available: true }),
    ]);
  });

  test("opens the selected simulator UI without using a shell command", () => {
    expect(simulatorAppArguments("SIM-1")).toEqual([
      "-a",
      "Simulator",
      "--args",
      "-CurrentDeviceUDID",
      "SIM-1",
    ]);
  });

  test("classifies actionable Xcode failures", () => {
    expect(classifyFailure("scheme App is not currently configured")).toBe(
      "MISSING_SCHEME",
    );
    expect(classifyFailure("Unable to find a destination matching")).toBe(
      "DESTINATION_UNAVAILABLE",
    );
    expect(classifyFailure("No provisioning profile found")).toBe(
      "SIGNING_FAILED",
    );
    expect(classifyFailure("Could not resolve package dependencies")).toBe(
      "PACKAGE_RESOLUTION_FAILED",
    );
  });

  test("redacts known values, credentials, tokens, and private keys", () => {
    const redact = createRedactor({ API_TOKEN: "known-secret" });
    expect(
      redact(
        "known-secret Bearer abc.def https://user:pass@example.com API_KEY=value\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
      ),
    ).not.toMatch(
      /known-secret|abc\.def|user:pass|API_KEY=value|BEGIN PRIVATE KEY/,
    );
  });
});

describe("iOS build hooks and logs", () => {
  test("uses the hardware UDID for Xcode when a legacy physical destination stores the CoreDevice ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "aide-legacy-device-"));
    temporaryDirectories.push(root);
    const folder = join(root, "repository");
    const bin = join(root, "bin");
    const invocations = join(root, "xcode-invocations");
    await mkdir(join(folder, "App.xcworkspace"), { recursive: true });
    await mkdir(bin);
    await execute("git", ["init", "-b", "main", folder]);
    await execute("git", [
      "-C",
      folder,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    const xcrun = join(bin, "xcrun");
    await writeFile(
      xcrun,
      `#!/bin/sh
if [ "$1" = devicectl ]; then
  for argument do output="$argument"; done
  printf '%s' '{"result":{"devices":[{"identifier":"CORE-DEVICE","hardwareProperties":{"udid":"HARDWARE-UDID","platform":"iOS","reality":"physical"}}]}}' > "$output"
elif [ "$1" = xcodebuild ]; then
  printf '%s\\n' "$@" >> '${invocations}'
  printf '%s' '[{"buildSettings":{"PLATFORM_NAME":"iphoneos"}}]'
fi
`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    try {
      const destination = {
        ...payload().destination,
        type: "PHYSICAL_DEVICE" as const,
        platform: "iOS",
        id: "CORE-DEVICE",
      };
      const result = await runIosBuild(
        payload({
          folder,
          gitDirectory: await realpath(join(folder, ".git")),
          artifactDirectory: join(root, "build-1"),
          destination,
        }),
        20_000,
        new AbortController().signal,
        async () => undefined,
      );
      expect(result.exitCode).toBe(0);
      const argumentsPassed = await readFile(invocations, "utf8");
      expect(argumentsPassed).toContain("platform=iOS,id=HARDWARE-UDID");
      expect(argumentsPassed).not.toContain("platform=iOS,id=CORE-DEVICE");
      expect(destination.id).toBe("CORE-DEVICE");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test("rejects a queued build after its branch or commit changes, before hooks or Xcode run", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-stale-source-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "App.xcworkspace"));
    await execute("git", ["init", "-b", "main", root]);
    await execute("git", [
      "-C",
      root,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    const commit = () =>
      execute("git", [
        "-C",
        root,
        "-c",
        "user.name=Build Test",
        "-c",
        "user.email=build@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "test",
      ]);
    await commit();
    const headSha = (
      await execute("git", ["-C", root, "rev-parse", "HEAD"])
    ).stdout.trim();
    const input = payload({
      folder: root,
      gitDirectory: await realpath(join(root, ".git")),
      branch: "main",
      headSha,
      artifactDirectory: join(root, "builds", "build-1"),
    });
    await execute("git", ["-C", root, "checkout", "-b", "changed"]);
    await expect(
      runIosBuild(
        input,
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow("branch or commit changed");
    await execute("git", ["-C", root, "checkout", "main"]);
    await expect(
      runIosBuild(
        { ...input, branch: null },
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow("branch or commit changed");
    await commit();
    await expect(
      runIosBuild(
        input,
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow("branch or commit changed");
    expect(existsSync(input.artifactDirectory)).toBe(false);
  });
  test("runs post-hook cleanup when cancelled while waiting for shared outputs", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-output-wait-"));
    temporaryDirectories.push(root);
    const folder = join(root, "source");
    const bin = join(root, "bin");
    await mkdir(join(folder, "App.xcworkspace"), { recursive: true });
    await mkdir(bin);
    await execute("git", ["init", "-b", "main", folder]);
    await execute("git", [
      "-C",
      folder,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    const output = join(root, "shared-products");
    const xcrun = join(bin, "xcrun");
    await writeFile(
      xcrun,
      `#!/bin/sh\nprintf '%s' '${JSON.stringify([{ buildSettings: { BUILD_DIR: output } }])}'\n`,
    );
    await chmod(xcrun, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    const controller = new AbortController();
    let acquisitions = 0;
    try {
      const result = await runIosBuild(
        payload({
          folder,
          gitDirectory: await realpath(join(folder, ".git")),
          buildId: "cancelled-output-wait",
          artifactDirectory: join(root, "builds", "cancelled-output-wait"),
          scripts: [
            {
              id: "cleanup",
              name: "Cleanup",
              position: 0,
              timeoutSeconds: 10,
              failureBehavior: "FAIL_BUILD",
              preBuildScript:
                'import { writeFile } from "node:fs/promises"; export default async () => writeFile("pre-hook", "started");',
              postBuildScript:
                'import { writeFile } from "node:fs/promises"; export default async (build) => writeFile("post-hook", String(build.cancelled));',
            },
          ],
        }),
        30_000,
        controller.signal,
        async () => undefined,
        {
          agentId: "agent-1",
          reportWorktreeActivity: async () => undefined,
          withOperationResources: async (resources, run) => {
            if (++acquisitions === 2) {
              expect(
                resources.some((resource) => resource.path === output),
              ).toBe(true);
              controller.abort();
              throw new Error(
                "Cancelled while waiting for shared build outputs",
              );
            }
            return run();
          },
        },
      );
      expect(result).toMatchObject({ cancelled: true });
      expect(await readFile(join(folder, "pre-hook"), "utf8")).toBe("started");
      expect(await readFile(join(folder, "post-hook"), "utf8")).toBe("true");
    } finally {
      process.env.PATH = originalPath;
    }
  });
  test("atomically persists normalized test and coverage reports", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-report-"));
    temporaryDirectories.push(root);
    const artifactDirectory = join(root, "build-1");
    const bin = join(root, "bin");
    await mkdir(join(artifactDirectory, "result.xcresult"), {
      recursive: true,
    });
    await mkdir(bin);
    const xcrun = join(bin, "xcrun");
    await writeFile(
      xcrun,
      `#!/bin/sh
case " $* " in
  *" xcresulttool "*)
    printf '%s' '{"padding":"'
    head -c 2097153 /dev/zero | tr '\\000' x
    printf '%s' '","devices":[],"testPlanConfigurations":[],"testNodes":[{"nodeType":"Test Plan","name":"Plan","children":[{"nodeType":"Unit test bundle","name":"AppTests","children":[{"nodeType":"Test Suite","name":"LoginTests","children":[{"nodeType":"Test Case","name":"testLogin()","nodeIdentifier":"LoginTests/testLogin()","result":"Passed","durationInSeconds":0.25}]}]}]}]}' ;;
  *) printf '%s' '{"coveredLines":8,"executableLines":10,"lineCoverage":0.8,"targets":[{"name":"App","files":[{"name":"App.swift","path":"/tmp/App.swift","coveredLines":8,"executableLines":10,"lineCoverage":0.8,"functions":[]}]}]}' ;;
esac
`,
    );
    await chmod(xcrun, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    try {
      const testResult = (await generateIosBuildReport(
        {
          buildId: "build-1",
          artifactDirectory,
          codebaseId: "codebase-1",
          reportKind: "TEST_RESULTS",
          source: "MANUAL",
        },
        30_000,
        new AbortController().signal,
        async () => undefined,
      )) as ProcessResult & {
        report: {
          status: string;
          summary: Record<string, unknown>;
          data: Record<string, unknown>;
        };
      };
      expect(testResult.report).toMatchObject({
        status: "READY",
        summary: { total: 1, passed: 1, failed: 0 },
        data: {
          tests: [
            expect.objectContaining({
              bundle: "AppTests",
              suite: "LoginTests",
              file: "LoginTests",
            }),
          ],
        },
      });
      expect(
        JSON.parse(
          await readFile(join(artifactDirectory, "test-results.json"), "utf8"),
        ),
      ).toHaveProperty("testNodes");
      expect(
        (await stat(join(artifactDirectory, "test-results.json"))).size,
      ).toBeGreaterThan(2 * 1024 * 1024);

      const coverageResult = (await generateIosBuildReport(
        {
          buildId: "build-1",
          artifactDirectory,
          codebaseId: "codebase-1",
          reportKind: "CODE_COVERAGE",
          source: "MANUAL",
        },
        30_000,
        new AbortController().signal,
        async () => undefined,
      )) as ProcessResult & {
        report: { status: string; summary: Record<string, unknown> };
      };
      expect(coverageResult.report).toMatchObject({
        status: "READY",
        summary: { coveredLines: 8, executableLines: 10 },
      });
      expect(
        JSON.parse(
          await readFile(join(artifactDirectory, "code-coverage.json"), "utf8"),
        ),
      ).toHaveProperty("targets");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test("deletes a completed build folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-delete-"));
    temporaryDirectories.push(root);
    const artifactDirectory = join(root, "build-1");
    await mkdir(artifactDirectory);

    await expect(
      deleteIosBuild(
        { buildId: "build-1", artifactDirectory, codebaseId: "codebase-1" },
        30_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(stat(artifactDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("cancels a test build without starting report generation", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-cancel-report-"));
    temporaryDirectories.push(root);
    const repository = join(root, "repository");
    const bin = join(root, "bin");
    const artifactDirectory = join(root, "build-cancelled");
    const buildStarted = join(root, "build-started");
    const invocations = join(root, "xcrun-invocations");
    await mkdir(join(repository, "App.xcworkspace"), { recursive: true });
    await mkdir(join(artifactDirectory, "result.xcresult"), {
      recursive: true,
    });
    await mkdir(bin);
    await execute("git", ["init", "-b", "main", repository]);
    await execute("git", [
      "-C",
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    const gitDirectory = await realpath(join(repository, ".git"));
    const xcrun = join(bin, "xcrun");
    await writeFile(
      xcrun,
      `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(invocations)}
case " $* " in
  *" xcodebuild "*) printf started > ${JSON.stringify(buildStarted)}; exec sleep 30 ;;
  *) printf '{}' ;;
esac
`,
    );
    await chmod(xcrun, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    const controller = new AbortController();
    const poll = setInterval(() => {
      void stat(buildStarted)
        .then(() => controller.abort())
        .catch(() => undefined);
    }, 10);
    try {
      const result = (await runIosBuild(
        payload({
          folder: repository,
          gitDirectory,
          expectedOrigin: normalizeGitOrigin(
            "https://github.com/example/app.git",
          ).canonicalOrigin,
          buildId: "build-cancelled",
          artifactDirectory,
          action: "TEST",
          advancedSettings: {
            ...DEFAULT_BUILD_ADVANCED_SETTINGS,
            parseTestResults: true,
          },
        }),
        30_000,
        controller.signal,
        async () => undefined,
      )) as unknown as {
        cancelled: boolean;
        reports: unknown[];
      };

      expect(result).toMatchObject({ cancelled: true, reports: [] });
      expect(await readFile(invocations, "utf8")).not.toContain(
        "xcresulttool get test-results",
      );
    } finally {
      clearInterval(poll);
      process.env.PATH = originalPath;
    }
  });

  test("uploads a build artifact through the control plane", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-download-"));
    temporaryDirectories.push(root);
    const artifactDirectory = join(root, "build-1");
    await mkdir(artifactDirectory);
    await writeFile(join(artifactDirectory, "build.log"), "build output");
    let uploaded = "";

    await expect(
      downloadIosBuildArtifact(
        {
          buildId: "build-1",
          artifactDirectory,
          artifactRelativePath: "build.log",
          uploadId: "upload-1",
          codebaseId: "codebase-1",
        },
        30_000,
        new AbortController().signal,
        async () => undefined,
        {
          agentId: "agent-1",
          withOperationResources: async (_resources, run) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return run();
          },
          reportWorktreeActivity: async () => undefined,
          uploadBuildArtifact: async (input) => {
            expect(input).toMatchObject({
              uploadId: "upload-1",
              filename: "build.log",
              contentType: "application/octet-stream",
            });
            uploaded = await readFile(input.path, "utf8");
          },
        },
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(uploaded).toBe("build output");
  });

  test("fails queue-time preflight before running pre-build hooks", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-preflight-"));
    temporaryDirectories.push(root);
    const repository = join(root, "repository");
    const bin = join(root, "bin");
    const artifactDirectory = join(root, "build-preflight");
    await mkdir(join(repository, "App.xcworkspace"), { recursive: true });
    await mkdir(bin);
    await execute("git", ["init", "-b", "main", repository]);
    await execute("git", [
      "-C",
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    const gitDirectory = await realpath(join(repository, ".git"));
    const xcrun = join(bin, "xcrun");
    await writeFile(
      xcrun,
      '#!/bin/sh\nprintf "scheme App is not currently configured" >&2\nexit 1\n',
    );
    await chmod(xcrun, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    const hookMarker = join(repository, "pre-build-ran");
    try {
      const result = (await runIosBuild(
        payload({
          folder: repository,
          gitDirectory,
          expectedOrigin: normalizeGitOrigin(
            "https://github.com/example/app.git",
          ).canonicalOrigin,
          buildId: "build-preflight",
          artifactDirectory,
          scripts: [
            {
              id: "pre-build",
              name: "Pre-build",
              preBuildScript: `import { writeFile } from "node:fs/promises";
export default async function hook() { await writeFile(${JSON.stringify(hookMarker)}, "ran"); }`,
              postBuildScript: null,
              timeoutSeconds: 10,
              failureBehavior: "FAIL_BUILD",
              position: 0,
            },
          ],
        }),
        30_000,
        new AbortController().signal,
        async () => undefined,
      )) as unknown as {
        exitCode: number | null;
        errorCode: string | null;
        reports: unknown[];
        scriptExecutions: unknown[];
      };

      expect(result).toMatchObject({
        exitCode: 1,
        errorCode: "MISSING_SCHEME",
        reports: [],
        scriptExecutions: [],
      });
      expect(existsSync(hookMarker)).toBe(false);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test.each([
    { scenario: "no settings", settings: [], errorCode: null },
    {
      scenario: "settings without a platform name",
      settings: [{ buildSettings: { PRODUCT_NAME: "App" } }],
      errorCode: null,
    },
    {
      scenario: "a different SDK",
      settings: [{ buildSettings: { PLATFORM_NAME: "macosx" } }],
      errorCode: "DESTINATION_UNAVAILABLE",
    },
  ])(
    "handles Swift package preflight with $scenario",
    async ({ settings, errorCode }) => {
      const root = await mkdtemp(join(tmpdir(), "aide-package-preflight-"));
      temporaryDirectories.push(root);
      const folder = join(root, "repository");
      const bin = join(root, "bin");
      await mkdir(bin);
      await execute("git", ["init", "-b", "main", folder]);
      await execute("git", [
        "-C",
        folder,
        "remote",
        "add",
        "origin",
        "https://github.com/example/app.git",
      ]);
      await writeFile(join(folder, "Package.swift"), "// Test package\n");
      await writeFile(
        join(bin, "xcrun"),
        `#!/bin/sh
case " $* " in
  *" -showBuildSettings "*) printf '%s' '${JSON.stringify(settings)}' ;;
  *) touch build-started ;;
esac
`,
        { mode: 0o755 },
      );
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}:${originalPath ?? ""}`;
      try {
        const result = await runIosBuild(
          payload({
            folder,
            gitDirectory: await realpath(join(folder, ".git")),
            artifactDirectory: join(root, "builds", "build-1"),
            source: { kind: "PACKAGE", relativePath: "Package.swift" },
            destination: { ...payload().destination, platformId: "IOS" },
          }),
          30_000,
          new AbortController().signal,
          async () => undefined,
        );
        expect(result).toMatchObject({
          exitCode: errorCode ? 1 : 0,
          errorCode,
        });
        expect(existsSync(join(folder, "build-started"))).toBe(!errorCode);
      } finally {
        process.env.PATH = originalPath;
      }
    },
  );

  test.each([
    {
      scenario: "continued failure",
      failureBehavior: "CONTINUE",
      expectedStatus: "FAILED",
      compilationStarted: true,
    },
    {
      scenario: "blocking failure",
      failureBehavior: "FAIL_BUILD",
      expectedStatus: "FAILED",
      compilationStarted: false,
    },
    {
      scenario: "timeout",
      failureBehavior: "FAIL_BUILD",
      expectedStatus: "TIMED_OUT",
      compilationStarted: false,
    },
    {
      scenario: "cancellation",
      failureBehavior: "FAIL_BUILD",
      expectedStatus: "CANCELLED",
      compilationStarted: false,
    },
    {
      scenario: "progress report failure",
      failureBehavior: "FAIL_BUILD",
      expectedStatus: "SUCCEEDED",
      compilationStarted: true,
    },
  ] as const)(
    "reports live hook status after $scenario and preserves build behavior",
    async ({
      scenario,
      failureBehavior,
      expectedStatus,
      compilationStarted,
    }) => {
      const root = await mkdtemp(join(tmpdir(), "ios-build-live-hooks-"));
      temporaryDirectories.push(root);
      const folder = join(root, "source");
      const bin = join(root, "bin");
      await mkdir(join(folder, "App.xcworkspace"), { recursive: true });
      await mkdir(bin);
      await execute("git", ["init", "-b", "main", folder]);
      await execute("git", [
        "-C",
        folder,
        "remote",
        "add",
        "origin",
        "https://github.com/example/app.git",
      ]);
      const xcrun = join(bin, "xcrun");
      await writeFile(
        xcrun,
        '#!/bin/sh\ncase " $* " in *" -showBuildSettings "*) printf "[]" ;; *) touch build-started ;; esac\n',
      );
      await chmod(xcrun, 0o755);
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}:${originalPath ?? ""}`;
      const controller = new AbortController();
      const reports: BuildProgressReport[] = [];
      try {
        const result = await runIosBuild(
          payload({
            folder,
            gitDirectory: await realpath(join(folder, ".git")),
            artifactDirectory: join(root, "builds", "build-1"),
            scripts: [
              {
                id: "first",
                name: "First",
                position: 0,
                timeoutSeconds: 1,
                failureBehavior,
                preBuildScript:
                  scenario === "timeout"
                    ? "export default async () => new Promise((resolve) => setTimeout(resolve, 30_000));"
                    : scenario === "progress report failure"
                      ? "export default async () => {};"
                      : 'export default async () => { throw new Error("Hook failed"); };',
                postBuildScript:
                  'import { writeFile } from "node:fs/promises"; export default async () => writeFile("cleanup-finished", "true");',
              },
              {
                id: "second",
                name: "Second",
                position: 1,
                timeoutSeconds: 10,
                failureBehavior: "FAIL_BUILD",
                preBuildScript:
                  'import { writeFile } from "node:fs/promises"; export default async () => writeFile("second-finished", "true");',
                postBuildScript: null,
              },
            ],
          }),
          30_000,
          controller.signal,
          async () => undefined,
          {
            agentId: "agent-1",
            reportWorktreeActivity: async () => undefined,
            reportBuildProgress: async (report) => {
              reports.push(report);
              if (
                scenario === "cancellation" &&
                report.scriptExecutions?.some(
                  (execution) =>
                    execution.phase === "PRE_BUILD" &&
                    execution.status === "RUNNING",
                )
              ) {
                controller.abort();
              }
              if (scenario === "progress report failure") {
                throw new Error("Progress unavailable");
              }
            },
          },
        );
        const firstResult = reports
          .flatMap((report) => report.scriptExecutions ?? [])
          .find(
            (execution) =>
              execution.phase === "PRE_BUILD" &&
              execution.position === 0 &&
              execution.status !== "RUNNING",
          );
        expect(firstResult).toMatchObject({ status: expectedStatus });
        if (expectedStatus === "FAILED") {
          expect(firstResult).toMatchObject({
            causedBuildFailure: failureBehavior === "FAIL_BUILD",
            error: expect.stringContaining("Hook failed"),
          });
        }
        expect(existsSync(join(folder, "build-started"))).toBe(
          compilationStarted,
        );
        expect(existsSync(join(folder, "second-finished"))).toBe(
          compilationStarted,
        );
        expect(await readFile(join(folder, "cleanup-finished"), "utf8")).toBe(
          "true",
        );
        const cleanupReports = reports.filter((report) =>
          report.scriptExecutions?.some(
            (execution) => execution.phase === "POST_BUILD",
          ),
        );
        expect(cleanupReports.map(({ status }) => status)).toEqual([
          compilationStarted ? "RUNNING" : "PREPARING",
          compilationStarted ? "RUNNING" : "PREPARING",
        ]);
        if (compilationStarted) {
          const compilationReport = reports.find(
            (report) => report.status === "RUNNING",
          );
          expect(compilationReport?.scriptExecutions).toEqual([
            firstResult,
            expect.objectContaining({ position: 1, status: "SUCCEEDED" }),
          ]);
          expect(result.exitCode).toBe(0);
        } else {
          expect(reports.some((report) => report.status === "RUNNING")).toBe(
            false,
          );
        }
        expect(result.cancelled).toBe(scenario === "cancellation");
      } finally {
        process.env.PATH = originalPath;
      }
    },
  );

  test("runs hooks in deterministic order, redacts output, and finalizes the raw log artifact", async () => {
    const root = await mkdtemp(join(tmpdir(), "ios-build-agent-"));
    temporaryDirectories.push(root);
    const repository = join(root, "repository");
    const bin = join(root, "bin");
    const builds = join(root, "builds");
    await mkdir(join(repository, "App.xcworkspace"), { recursive: true });
    await mkdir(bin);
    await mkdir(builds);
    await execute("git", ["init", "-b", "main", repository]);
    await execute("git", [
      "-C",
      repository,
      "symbolic-ref",
      "HEAD",
      "refs/heads/feature/hooks",
    ]);
    await execute("git", [
      "-C",
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/example/app.git",
    ]);
    const gitDirectory = await realpath(join(repository, ".git"));
    const xcrun = join(bin, "xcrun");
    await writeFile(
      xcrun,
      "#!/bin/sh\ncase \" $* \" in *\" -showBuildSettings \"*) printf '[]' ;; *) touch build-started; printf '\\033[31mprogress 10%%\\rprogress 100%%\\033[0m\\n' ;; esac\n",
    );
    await chmod(xcrun, 0o755);
    const originalPath = process.env.PATH;
    const originalSecret = process.env.TEST_API_TOKEN;
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    process.env.TEST_API_TOKEN = "integration-secret";
    const artifactDirectory = join(builds, "build-ordered");
    const events: BuildLogChunk[] = [];
    const progress: Array<{
      report: BuildProgressReport;
      hookOrder: string;
      compilationStarted: boolean;
    }> = [];
    const hookSource = (value: string, includeSecret = false) =>
      `import { appendFile } from "node:fs/promises";
export default async function hook(build) {
  await appendFile("hook-order.txt", ${JSON.stringify(`${value}\n`)});
  await appendFile("hook-contexts.jsonl", JSON.stringify({ ...build, hookEnvironment: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("SERVER_") || key.endsWith("_PATH") || key.endsWith("_URL"))) }) + "\\n");
  ${
    includeSecret
      ? `process.stdout.write(Buffer.from([0xf0, 0x9f]));
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.stdout.write(Buffer.from([0x99, 0x82]));
  console.log("integration-secret");`
      : ""
  }
}`;
    try {
      const result = (await runIosBuild(
        payload({
          folder: repository,
          gitDirectory,
          expectedOrigin: normalizeGitOrigin(
            "https://github.com/example/app.git",
          ).canonicalOrigin,
          branch: "feature/hooks",
          buildId: "build-ordered",
          server: {
            localBaseUrl: "http://127.0.0.1:3000",
            remoteBaseUrl: "https://builds.example.com",
            proxyBaseUrl: null,
            selectedUrlKind: "LOCAL",
            selectedBaseUrl: "http://127.0.0.1:3000",
          },
          endpointPaths: BUILD_ENDPOINT_PATHS,
          telemetry: {
            consoleCollectionEnabled: true,
            analyticsCollectionEnabled: false,
          },
          artifactDirectory,
          scripts: [
            {
              id: "first",
              name: "First",
              preBuildScript: hookSource("pre-first", true),
              postBuildScript: hookSource("post-first"),
              timeoutSeconds: 10,
              failureBehavior: "FAIL_BUILD",
              position: 1,
            },
            {
              id: "second",
              name: "Second",
              preBuildScript: hookSource("pre-second"),
              postBuildScript: hookSource("post-second"),
              timeoutSeconds: 10,
              failureBehavior: "FAIL_BUILD",
              position: 2,
            },
          ],
        }),
        30_000,
        new AbortController().signal,
        async () => undefined,
        {
          agentId: "agent-1",
          reportWorktreeActivity: async () => undefined,
          reportBuildProgress: async (report) => {
            const orderPath = join(repository, "hook-order.txt");
            progress.push({
              report,
              hookOrder: existsSync(orderPath)
                ? await readFile(orderPath, "utf8")
                : "",
              compilationStarted: existsSync(join(repository, "build-started")),
            });
          },
          withOperationResources: async (_resources, run) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return run();
          },
          appendBuildLogChunks: async (_buildId, batch) => {
            events.push(...batch);
          },
        },
      )) as unknown as {
        exitCode: number | null;
        artifacts: Array<{ kind: string; sizeBytes: number }>;
        scriptExecutions: Array<{ phase: string; position: number }>;
      };

      expect(result.exitCode).toBe(0);
      expect(
        progress.map(({ report, compilationStarted }) => [
          report.status,
          report.scriptExecutions?.map(({ phase, position, status }) => [
            phase,
            position,
            status,
          ]),
          compilationStarted,
        ]),
      ).toEqual([
        ["PREPARING", undefined, false],
        ["PREPARING", [["PRE_BUILD", 1, "RUNNING"]], false],
        ["PREPARING", [["PRE_BUILD", 1, "SUCCEEDED"]], false],
        ["PREPARING", [["PRE_BUILD", 2, "RUNNING"]], false],
        ["PREPARING", [["PRE_BUILD", 2, "SUCCEEDED"]], false],
        [
          "RUNNING",
          [
            ["PRE_BUILD", 1, "SUCCEEDED"],
            ["PRE_BUILD", 2, "SUCCEEDED"],
          ],
          false,
        ],
        ["RUNNING", [["POST_BUILD", 2, "RUNNING"]], true],
        ["RUNNING", [["POST_BUILD", 2, "SUCCEEDED"]], true],
        ["RUNNING", [["POST_BUILD", 1, "RUNNING"]], true],
        ["RUNNING", [["POST_BUILD", 1, "SUCCEEDED"]], true],
      ]);
      expect(progress[1]?.hookOrder).toBe("");
      expect(progress[2]?.hookOrder).toBe("pre-first\n");
      expect(progress[4]?.hookOrder).toBe("pre-first\npre-second\n");
      expect(await readFile(join(repository, "hook-order.txt"), "utf8")).toBe(
        "pre-first\npre-second\npost-second\npost-first\n",
      );
      const contexts = (
        await readFile(join(repository, "hook-contexts.jsonl"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(contexts[0]).toMatchObject({
        buildId: "build-ordered",
        branch: "feature/hooks",
        action: "BUILD",
        destination: { id: "SIM-1" },
      });
      for (const context of contexts) {
        expect(context.server).toEqual({
          localBaseUrl: "http://127.0.0.1:3000",
          remoteBaseUrl: "https://builds.example.com",
          proxyBaseUrl: null,
          selectedUrlKind: "LOCAL",
          selectedBaseUrl: "http://127.0.0.1:3000",
        });
        expect(context.endpointPaths).toEqual(BUILD_ENDPOINT_PATHS);
        expect(context.telemetry).toEqual({
          consoleCollectionEnabled: true,
          analyticsCollectionEnabled: false,
        });
        expect(context.hookEnvironment).toMatchObject({
          SERVER_LOCAL_BASE_URL: "http://127.0.0.1:3000",
          SERVER_REMOTE_BASE_URL: "https://builds.example.com",
          SERVER_PROXY_BASE_URL: "",
          SERVER_BASE_URL: "http://127.0.0.1:3000",
          SERVER_URL_KIND: "LOCAL",
          CONSOLE_LOGS_PATH: "/api/telemetry/console-logs",
          DSYM_UPLOAD_PATH: "/api/dsyms/uploads/{uploadId}",
          DSYM_UPLOAD_COMPLETE_PATH: "/api/dsyms/uploads/{uploadId}/complete",
        });
        expect(Object.keys(context.hookEnvironment as object)).not.toContain(
          "CONSOLE_LOGS_URL",
        );
        expect(Object.keys(context.hookEnvironment as object)).not.toContain(
          "TELEMETRY_SELECTED_BASE_URL",
        );
        expect(JSON.stringify(context.endpointPaths)).not.toMatch(
          /sse|mcp|enrollment|webhook/i,
        );
      }
      expect(contexts[2]).toMatchObject({
        buildFolder: artifactDirectory,
        failed: false,
        cancelled: false,
        errorCode: null,
        error: null,
      });
      expect(
        result.scriptExecutions.map(({ phase, position }) => [phase, position]),
      ).toEqual([
        ["PRE_BUILD", 1],
        ["PRE_BUILD", 2],
        ["POST_BUILD", 2],
        ["POST_BUILD", 1],
      ]);
      const rawLog = join(artifactDirectory, "build.log");
      const cache = join(builds, ".worktree-derived-data", "worktree-1");
      expect(
        JSON.parse(await readFile(join(cache, ".aide-worktree.json"), "utf8")),
      ).toMatchObject({
        worktreeId: "worktree-1",
        folder: await realpath(repository),
      });
      expect(await readFile(rawLog, "utf8")).toContain(JSON.stringify(cache));
      const rawArtifact = result.artifacts.find(
        ({ kind }) => kind === "RAW_LOG",
      );
      expect(rawArtifact?.sizeBytes).toBe((await stat(rawLog)).size);
      expect(await readFile(rawLog, "utf8")).not.toContain(
        "integration-secret",
      );
      expect(
        events.some(({ dataBase64 }) =>
          Buffer.from(dataBase64, "base64")
            .toString("utf8")
            .includes("[REDACTED]"),
        ),
      ).toBe(true);
      const terminalOutput = events
        .map(({ dataBase64 }) =>
          Buffer.from(dataBase64, "base64").toString("utf8"),
        )
        .join("");
      expect(terminalOutput).toContain("🙂");
      expect(terminalOutput).toContain(
        "\u001b[31mprogress 10%\rprogress 100%\u001b[0m\n",
      );
    } finally {
      process.env.PATH = originalPath;
      if (originalSecret === undefined) delete process.env.TEST_API_TOKEN;
      else process.env.TEST_API_TOKEN = originalSecret;
    }
  });
});

describe("iOS archive export artifacts", () => {
  const roots: string[] = [];
  // Bundle metadata is read with plutil, which only exists on macOS. The agent
  // only ever runs there, but the suite itself should stay portable.
  const withPlutil = existsSync("/usr/bin/plutil") ? test : test.skip;

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  async function workspace(): Promise<{
    artifactDirectory: string;
    archivePath: string;
    exportDirectory: string;
  }> {
    const root = await mkdtemp(join(tmpdir(), "ade-export-test-"));
    roots.push(root);
    const artifactDirectory = join(root, "artifacts");
    const archivePath = join(artifactDirectory, "archive.xcarchive");
    const exportDirectory = join(artifactDirectory, "exports", "export-1");
    await mkdir(archivePath, { recursive: true });
    await mkdir(exportDirectory, { recursive: true });
    return { artifactDirectory, archivePath, exportDirectory };
  }

  async function writeArchivePlist(
    archivePath: string,
    properties: Record<string, string>,
  ): Promise<void> {
    const entries = Object.entries(properties)
      .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
      .join("");
    await writeFile(
      join(archivePath, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>ApplicationProperties</key><dict>${entries}</dict></dict></plist>\n`,
    );
  }

  function payload(artifactDirectory: string) {
    return {
      buildId: "build-1",
      exportId: "export-1",
      artifactDirectory,
      archiveRelativePath: "archive.xcarchive",
      settings: { method: "RELEASE_TESTING" },
    } as unknown as Parameters<typeof exportedArtifacts>[0];
  }

  withPlutil(
    "reads application identity from the archive Info.plist",
    async () => {
      const { archivePath } = await workspace();
      await writeArchivePlist(archivePath, {
        CFBundleIdentifier: "com.example.App",
        CFBundleShortVersionString: "2.1.0",
        CFBundleVersion: "417",
        ApplicationPath: "Applications/Example.app",
      });

      await expect(
        archiveApplicationProperties(
          archivePath,
          5_000,
          AbortSignal.timeout(10_000),
        ),
      ).resolves.toEqual({
        bundleIdentifier: "com.example.App",
        bundleShortVersion: "2.1.0",
        bundleVersion: "417",
        applicationName: "Example",
      });
    },
  );

  withPlutil("returns nulls when the archive has no Info.plist", async () => {
    const { archivePath } = await workspace();

    await expect(
      archiveApplicationProperties(
        archivePath,
        5_000,
        AbortSignal.timeout(10_000),
      ),
    ).resolves.toEqual({
      bundleIdentifier: null,
      bundleShortVersion: null,
      bundleVersion: null,
      applicationName: null,
    });
  });

  withPlutil(
    "registers the exported IPA with its bundle metadata",
    async () => {
      const { artifactDirectory, archivePath, exportDirectory } =
        await workspace();
      await writeArchivePlist(archivePath, {
        CFBundleIdentifier: "com.example.App",
        CFBundleShortVersionString: "2.1.0",
        CFBundleVersion: "417",
        ApplicationPath: "Applications/Example.app",
      });
      await writeFile(join(exportDirectory, "Example.ipa"), "package-bytes");
      await writeFile(join(exportDirectory, "ExportOptions.plist"), "<plist/>");

      const artifacts = await exportedArtifacts(
        payload(artifactDirectory),
        exportDirectory,
        archivePath,
        AbortSignal.timeout(10_000),
      );

      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]).toMatchObject({
        kind: "IPA",
        relativePath: "exports/export-1/Example.ipa",
        sizeBytes: "package-bytes".length,
      });
      expect(artifacts[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(artifacts[0]?.metadata).toMatchObject({
        exportId: "export-1",
        exportMethod: "RELEASE_TESTING",
        bundleIdentifier: "com.example.App",
        bundleShortVersion: "2.1.0",
        applicationName: "Example",
      });
    },
  );

  test("reports no artifacts when the export produced no IPA", async () => {
    const { artifactDirectory, archivePath, exportDirectory } =
      await workspace();
    await writeFile(join(exportDirectory, "ExportOptions.plist"), "<plist/>");

    await expect(
      exportedArtifacts(
        payload(artifactDirectory),
        exportDirectory,
        archivePath,
        AbortSignal.timeout(10_000),
      ),
    ).resolves.toEqual([]);
  });
});

describe("per-file coverage lines", () => {
  const line = (
    number: number,
    executable: boolean,
    executionCount?: number,
  ) => ({
    line: number,
    isExecutable: executable,
    ...(executionCount === undefined ? {} : { executionCount }),
  });

  test("splits executable lines into covered and uncovered", () => {
    expect(
      fileCoverageLines(
        [line(1, true, 3), line(2, true, 0), line(3, true, 1)],
        [],
      ),
    ).toEqual({
      coveredLineNumbers: [1, 3],
      uncoveredLineNumbers: [2],
      changedCovered: 0,
      changedExecutable: 0,
    });
  });

  test("records the whole file while counting only the changed lines", () => {
    const result = fileCoverageLines(
      [line(10, true, 1), line(11, true, 0), line(12, true, 5)],
      [11, 12],
    );
    // Line 10 is outside the change but still needs a colour in the gutter.
    expect(result.coveredLineNumbers).toEqual([10, 12]);
    expect(result.uncoveredLineNumbers).toEqual([11]);
    expect(result.changedExecutable).toBe(2);
    expect(result.changedCovered).toBe(1);
  });

  test("ignores non-executable lines and returns sorted numbers", () => {
    expect(
      fileCoverageLines(
        [line(9, true, 1), line(4, false), line(2, true, 0), line(7, true, 0)],
        [],
      ),
    ).toMatchObject({
      coveredLineNumbers: [9],
      uncoveredLineNumbers: [2, 7],
    });
  });

  test("treats a missing or malformed line array as no coverage", () => {
    for (const value of [undefined, null, {}, "nope"]) {
      expect(fileCoverageLines(value, [1, 2])).toEqual({
        coveredLineNumbers: [],
        uncoveredLineNumbers: [],
        changedCovered: 0,
        changedExecutable: 0,
      });
    }
  });
});

describe.skipIf(process.platform !== "darwin")("dSYM collection", () => {
  test("zips an archive's dSYMs with their UUIDs", async () => {
    const folder = await mkdtemp(join(tmpdir(), "aide-dsyms-"));
    temporaryDirectories.push(folder);
    const archiveDsyms = join(folder, "archive.xcarchive", "dSYMs");
    await mkdir(archiveDsyms, { recursive: true });
    await execute("/usr/bin/ditto", [
      "-x",
      "-k",
      join(
        __dirname,
        "../../../../src/services/crashes/__fixtures__/CrashDemo.dSYM.zip",
      ),
      archiveDsyms,
    ]);
    const artifact = await captureDsyms(
      payload({ action: "ARCHIVE", artifactDirectory: folder }),
      [],
      new AbortController().signal,
    );
    expect(artifact).toMatchObject({
      kind: "DSYMS",
      relativePath: "dSYMs.zip",
      metadata: {
        count: 1,
        uuids: [
          {
            uuid: "776386D0-4386-3F24-9B21-5F7C02EB2873",
            arch: "arm64",
            name: "CrashDemo",
          },
        ],
      },
    });
    const { stdout } = await execute("/usr/bin/unzip", [
      "-l",
      join(folder, "dSYMs.zip"),
    ]);
    expect(stdout).toContain(
      "dSYMs/CrashDemo.dSYM/Contents/Resources/DWARF/CrashDemo",
    );
    expect(stdout).not.toContain("._");
    expect(existsSync(join(folder, "dSYMs"))).toBe(false);
  });

  test("keeps nothing when an archive has no dSYMs", async () => {
    const folder = await mkdtemp(join(tmpdir(), "aide-dsyms-"));
    temporaryDirectories.push(folder);
    await expect(
      captureDsyms(
        payload({ action: "ARCHIVE", artifactDirectory: folder }),
        [],
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
  });
});

test("simulator destinations retain renamed devices and resolve their model separately", () => {
  const devices = {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
      {
        udid: "sim-qa",
        name: "QA Phone",
        deviceTypeIdentifier:
          "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
        state: "Booted",
        isAvailable: true,
      },
    ],
  };
  expect(
    simulatorDestinations({
      devices,
      devicetypes: [
        {
          identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
          name: "iPhone 17 Pro",
        },
      ],
    })[0],
  ).toMatchObject({
    name: "QA Phone",
    deviceType: "iPhone 17 Pro",
    osVersion: "26.0",
    state: "Booted",
  });
  expect(simulatorDestinations({ devices })[0]).not.toHaveProperty(
    "deviceType",
  );
});

test("uses the runtime metadata for Vision Pro and device-specific iOS runtimes", () => {
  const vision = "com.apple.CoreSimulator.SimRuntime.xrOS-27-2";
  const phone = "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4";
  expect(
    simulatorDestinations({
      devices: {
        [vision]: [{ udid: "VISION", isAvailable: true }],
        [phone]: [{ udid: "PHONE", isAvailable: true }],
      },
      runtimes: [
        { identifier: vision, platform: "xrOS", version: "27.2" },
        { identifier: phone, platform: "iOS", version: "27.2" },
      ],
    }),
  ).toEqual([
    expect.objectContaining({
      platformId: "VISIONOS",
      platform: "visionOS Simulator",
      osVersion: "27.2",
    }),
    expect.objectContaining({ platformId: "IOS", osVersion: "27.2" }),
  ]);
});
