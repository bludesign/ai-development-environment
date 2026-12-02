import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  parseBuildDataDeleteResult,
  parseBuildDataScanResult,
  parseBuildDataSizeResult,
  type BuildDataAndroidCheckout,
} from "@ai-development-environment/agent-contract/build-data";

import { captureCommand } from "../capture-command.js";
import { deleteBuildData, scanBuildData, sizeBuildData } from "./build-data.js";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: vi.fn(),
}));

const timeoutMs = 10_000;
const log = async () => undefined;
const signal = () => new AbortController().signal;
let fixture: string;
let home: string;

beforeEach(async () => {
  fixture = await mkdtemp(
    join(await realpath(tmpdir()), "android-build-data-"),
  );
  home = join(fixture, "home");
  await mkdir(home);
  vi.mocked(homedir).mockReturnValue(home);
  vi.stubEnv("GRADLE_USER_HOME", undefined);
  vi.stubEnv("ANDROID_USER_HOME", undefined);
  vi.stubEnv("ANDROID_EMULATOR_HOME", undefined);
  vi.stubEnv("ANDROID_AVD_HOME", undefined);
  vi.stubEnv("ADE_IOS_DEVICE_SUPPORT_DIRECTORY", undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]) {
  const result = await captureCommand({
    command: "git",
    args,
    cwd,
    timeoutMs,
    signal: signal(),
  });
  expect(result.exitCode, result.stderr).toBe(0);
}

async function scan(androidCheckouts?: BuildDataAndroidCheckout[]) {
  return parseBuildDataScanResult(
    await scanBuildData(
      {
        mode: "DEFAULT",
        path: null,
        worktrees: [],
        ...(androidCheckouts ? { androidCheckouts } : {}),
      },
      timeoutMs,
      signal(),
      log,
    ),
  );
}

describe("Android Build Data inventory", () => {
  test("discovers per-module and host data only when requested", async () => {
    const workspace = join(fixture, "workspace");
    const android = join(workspace, "mobile", "android");
    const nestedCheckout = join(workspace, "nested-checkout");
    const configured = join(fixture, "configured");
    const jvm = join(fixture, "jvm");
    const gradle = join(fixture, "gradle-user");
    const androidUser = join(fixture, "android-user");
    const emulator = join(fixture, "emulators");
    const avd = join(emulator, "avd");
    vi.stubEnv("GRADLE_USER_HOME", gradle);
    vi.stubEnv("ANDROID_USER_HOME", androidUser);
    vi.stubEnv("ANDROID_EMULATOR_HOME", emulator);
    const localDirectories = [
      [join(android, "app", "build"), "MODULE_BUILD_OUTPUT", workspace],
      [
        join(android, "feature", "settings", "build"),
        "MODULE_BUILD_OUTPUT",
        workspace,
      ],
      [join(android, "app", ".cxx"), "NATIVE_BUILD_OUTPUT", workspace],
      [join(android, ".cxx"), "NATIVE_BUILD_OUTPUT", workspace],
      [join(android, ".gradle"), "PROJECT_GRADLE_CACHE", workspace],
      [join(android, ".idea"), "PROJECT_IDE_SETTINGS", workspace],
      [join(workspace, ".idea"), "PROJECT_IDE_SETTINGS", workspace],
      [
        join(nestedCheckout, "app", "build"),
        "MODULE_BUILD_OUTPUT",
        nestedCheckout,
      ],
      [
        join(configured, "custom", "app", "build"),
        "MODULE_BUILD_OUTPUT",
        configured,
      ],
    ] as const;
    const hostDirectories = [
      [join(gradle, "caches"), "GRADLE_USER_CACHE", null],
      [join(gradle, "wrapper", "dists"), "GRADLE_WRAPPER_DISTRIBUTIONS", null],
      [join(androidUser, "build-cache"), "ANDROID_BUILD_CACHE", null],
      [avd, "ANDROID_AVD_DATA", null],
      [
        join(home, "Library", "Caches", "Google", "AndroidStudio2026.1"),
        "ANDROID_STUDIO_CACHE",
        null,
      ],
    ] as const;
    await Promise.all(
      [
        ...localDirectories,
        ...hostDirectories,
        [join(android, "app", "src", "main")],
        [join(jvm, "app", "build")],
      ].map(([path]) => mkdir(path, { recursive: true })),
    );
    await Promise.all([
      writeFile(join(android, "settings.gradle.kts"), ""),
      writeFile(join(android, "app", "build.gradle.kts"), ""),
      writeFile(
        join(android, "app", "src", "main", "AndroidManifest.xml"),
        "<manifest />",
      ),
      writeFile(join(android, "feature", "settings", "build.gradle"), ""),
      writeFile(join(nestedCheckout, "settings.gradle"), ""),
      writeFile(
        join(nestedCheckout, "app", "build.gradle"),
        "plugins { id 'com.android.application' }",
      ),
      writeFile(join(configured, "custom", "app", "build.gradle"), ""),
      writeFile(join(jvm, "settings.gradle"), ""),
      writeFile(
        join(jvm, "app", "build.gradle"),
        "plugins { id 'java-library' }",
      ),
      writeFile(join(androidUser, "debug.keystore"), "private"),
      mkdir(join(workspace, "unrelated", "build"), { recursive: true }),
      mkdir(join(android, "not-a-gradle-module", "build"), { recursive: true }),
      symlink(join(android, "app"), join(android, "linked-app")),
      symlink(
        join(home, "Library", "Caches", "Google", "AndroidStudio2026.1"),
        join(home, "Library", "Caches", "Google", "AndroidStudio2026.2"),
      ),
    ]);

    expect((await scan()).entries).toEqual([]);
    expect((await scan([])).entries).toHaveLength(hostDirectories.length);
    const result = await scan([
      { folder: workspace, projectPaths: [] },
      { folder: nestedCheckout, projectPaths: [] },
      { folder: configured, projectPaths: ["custom", "../workspace"] },
      { folder: jvm, projectPaths: [] },
      { folder: workspace, projectPaths: [] },
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.entries).toHaveLength(
      localDirectories.length + hostDirectories.length,
    );
    expect(result.entries).toEqual(
      expect.arrayContaining(
        [...localDirectories, ...hostDirectories].map(
          ([path, androidDirectoryKind, workspacePath]) =>
            expect.objectContaining({
              path,
              rootPath: dirname(path),
              workspacePath,
              androidDirectoryKind,
              canDelete: false,
            }),
        ),
      ),
    );
  });

  test("sizes every category and cleans only a verified, ignored and untracked checkout path", async () => {
    const workspace = join(fixture, "workspace");
    const eligible = join(workspace, "module[1]", "build");
    const tracked = join(workspace, "tracked", "build");
    const unignored = join(workspace, "unignored", "build");
    const settings = join(workspace, ".idea");
    const shared = join(home, ".gradle", "caches");
    const gitDirectory = join(workspace, ".git");
    await Promise.all(
      [eligible, tracked, unignored, settings, shared].map((path) =>
        mkdir(path, { recursive: true }),
      ),
    );
    await git(workspace, "init", "--quiet", "--template=");
    const excludes = join(fixture, "empty-excludes");
    await writeFile(excludes, "");
    await git(workspace, "config", "--local", "core.excludesFile", excludes);
    await Promise.all([
      writeFile(
        join(workspace, ".gitignore"),
        "/module*/build/\n/tracked/build/\n/.idea/\n",
      ),
      writeFile(join(workspace, "settings.gradle"), ""),
      ...[eligible, tracked, unignored].map((path) =>
        writeFile(join(dirname(path), "build.gradle"), ""),
      ),
      writeFile(join(eligible, "generated.apk"), Buffer.alloc(4_096)),
      writeFile(join(tracked, "checked-in.apk"), "tracked"),
    ]);
    await git(
      workspace,
      "add",
      "--force",
      "--",
      "tracked/build/checked-in.apk",
    );

    const { entries } = await scan([
      { folder: workspace, gitDirectory, projectPaths: ["."] },
    ]);
    expect(
      entries.filter((entry) => entry.canDelete).map((entry) => entry.path),
    ).toEqual([eligible]);
    const targets = entries.map(
      ({ path, rootPath, androidDirectoryKind, workspacePath }) => ({
        path,
        rootPath,
        androidDirectoryKind,
        ...(workspacePath ? { workspacePath } : {}),
      }),
    );
    const measured = parseBuildDataSizeResult(
      await sizeBuildData({ targets }, timeoutMs, signal(), log),
    );
    expect(measured.sizes).toHaveLength(5);
    expect(
      measured.sizes.every(
        ({ error, sizeBytes }) => error === null && sizeBytes !== null,
      ),
    ).toBe(true);
    const identity = entries.find(
      ({ path }) => path === eligible,
    )?.checkoutIdentity;
    expect(identity).toBeTruthy();
    const deletionTargets = targets.map((target) => ({
      ...target,
      kind: "ANDROID_DIRECTORY",
      worktreeId: "checkout",
      gitDirectory,
      checkoutIdentity: identity,
    }));
    const eligibleTarget = deletionTargets.find(
      ({ path }) => path === eligible,
    )!;
    const automatic = parseBuildDataDeleteResult(
      await deleteBuildData(
        { source: "AUTOMATIC", targets: [eligibleTarget] },
        timeoutMs,
        signal(),
        log,
      ),
    );
    expect(automatic.deleted).toMatchObject([
      { path: eligible, deleted: false },
    ]);

    const deleted = parseBuildDataDeleteResult(
      await deleteBuildData(
        { targets: deletionTargets },
        timeoutMs,
        signal(),
        log,
      ),
    );
    expect(deleted.deleted.filter((result) => result.deleted)).toEqual([
      { path: eligible, deleted: true, error: null },
    ]);
    await expect(lstat(eligible)).rejects.toMatchObject({ code: "ENOENT" });
    for (const path of [tracked, unignored, settings, shared])
      expect((await lstat(path)).isDirectory()).toBe(true);
  });

  test("rechecks the Git directory and refuses to follow a replacement symlink after scan", async () => {
    const workspace = join(fixture, "workspace");
    const app = join(workspace, "app");
    const output = join(app, "build");
    const gitDirectory = join(workspace, ".git");
    await mkdir(output, { recursive: true });
    await git(workspace, "init", "--quiet", "--template=");
    await Promise.all([
      writeFile(join(workspace, ".gitignore"), "/app/build/\n"),
      writeFile(join(workspace, "settings.gradle"), ""),
      writeFile(join(app, "build.gradle"), ""),
    ]);
    const { entries } = await scan([
      { folder: workspace, gitDirectory, projectPaths: ["."] },
    ]);
    const entry = entries.find(({ path }) => path === output)!;
    expect(entry.canDelete).toBe(true);
    const target = {
      path: output,
      rootPath: app,
      kind: "ANDROID_DIRECTORY",
      androidDirectoryKind: entry.androidDirectoryKind,
      workspacePath: workspace,
      gitDirectory,
      checkoutIdentity: entry.checkoutIdentity,
      worktreeId: "checkout",
    };
    const remove = async () =>
      parseBuildDataDeleteResult(
        await deleteBuildData({ targets: [target] }, timeoutMs, signal(), log),
      );

    await rename(gitDirectory, join(workspace, ".git-original"));
    await git(workspace, "init", "--quiet", "--template=");
    expect((await remove()).deleted).toMatchObject([
      { path: output, deleted: false },
    ]);

    await rm(gitDirectory, { recursive: true });
    await rename(join(workspace, ".git-original"), gitDirectory);
    const nested = join(output, "nested");
    await mkdir(nested);
    await git(nested, "init", "--quiet", "--template=");
    expect((await remove()).deleted).toMatchObject([
      {
        path: output,
        deleted: false,
        error: expect.stringContaining("nested Git checkout"),
      },
    ]);
    expect((await lstat(join(nested, ".git"))).isDirectory()).toBe(true);

    const escaped = join(fixture, "escaped");
    await rename(app, escaped);
    await symlink(escaped, app);
    expect((await remove()).deleted).toMatchObject([
      { path: output, deleted: false },
    ]);
    expect((await lstat(join(escaped, "build"))).isDirectory()).toBe(true);
  });
});
