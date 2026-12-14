import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  parseXcodeDeveloperDir,
  type XcodeInstallation,
} from "@ai-development-environment/agent-contract/builds";

import { captureCommand } from "./capture-command.js";

async function readOutput(
  command: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
) {
  try {
    const result = await captureCommand({
      command,
      args,
      timeoutMs: Math.min(timeoutMs, 5_000),
      signal,
    });
    if (result.exitCode === 0) return result.stdout;
  } catch {
    // Spotlight may be unavailable or the bundle may have moved.
  }
  signal.throwIfAborted();
  return "";
}

/** Inspect metadata without running a candidate app or resolving its packages. */
async function inspectInstallation(
  path: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  try {
    const requested = parseXcodeDeveloperDir(path);
    if (!requested) return null;
    const developerDir = await realpath(requested);
    if (parseXcodeDeveloperDir(developerDir) !== developerDir) return null;
    const executable = join(developerDir, "usr/bin/xcodebuild");
    if (!(await stat(executable)).isFile()) return null;
    await access(executable, constants.X_OK);
    const read = async (file: string, key: string) =>
      (
        await readOutput(
          "/usr/bin/plutil",
          [
            "-extract",
            key,
            "raw",
            "-o",
            "-",
            join(dirname(developerDir), file),
          ],
          timeoutMs,
          signal,
        )
      ).trim();
    const [id, version, buildNumber] = await Promise.all([
      read("Info.plist", "CFBundleIdentifier"),
      read("Info.plist", "CFBundleShortVersionString"),
      read("version.plist", "ProductBuildVersion"),
    ]);
    if (id === "com.apple.dt.Xcode" && version && buildNumber) {
      return { developerDir, version, buildNumber };
    }
  } catch {
    // Ignore invalid or inaccessible apps when enumerating installations.
  }
  signal.throwIfAborted();
  return null;
}

/** A pinned build must never silently fall back to the agent's other Xcode. */
export async function requireSelectedXcode(
  developerDir: string | null | undefined,
  timeoutMs: number,
  signal: AbortSignal,
) {
  if (!developerDir) return null;
  const installation = await inspectInstallation(
    developerDir,
    timeoutMs,
    signal,
  );
  if (!installation)
    throw new Error(
      `The selected Xcode installation is unavailable on this agent (${developerDir}). Choose an installed Xcode or the agent default.`,
    );
  return installation;
}

async function applicationPaths(folder: string) {
  const entries = await readdir(folder).catch(() => []);
  return entries
    .filter((name) => name.endsWith(".app"))
    .map((name) => join(folder, name));
}

export async function installedXcodes(
  timeoutMs: number,
  signal: AbortSignal,
): Promise<XcodeInstallation[]> {
  const [active, indexed, systemApps, userApps] = await Promise.all([
    process.env.DEVELOPER_DIR ||
      readOutput("/usr/bin/xcode-select", ["-p"], timeoutMs, signal),
    readOutput(
      "/usr/bin/mdfind",
      ["-0", "kMDItemCFBundleIdentifier == 'com.apple.dt.Xcode'"],
      timeoutMs,
      signal,
    ),
    applicationPaths("/Applications"),
    applicationPaths(join(homedir(), "Applications")),
  ]);
  const candidates = new Set([
    active.trim(),
    ...indexed.split("\0"),
    ...systemApps,
    ...userApps,
  ]);
  const installations = new Map<string, XcodeInstallation>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    signal.throwIfAborted();
    const installation = await inspectInstallation(
      candidate,
      timeoutMs,
      signal,
    );
    if (!installation || installations.has(installation.developerDir)) continue;
    installations.set(installation.developerDir, {
      ...installation,
      isDefault: candidate === active.trim(),
    });
  }
  return [...installations.values()].sort(
    (a, b) =>
      b.version.localeCompare(a.version, "en", { numeric: true }) ||
      b.buildNumber.localeCompare(a.buildNumber, "en", { numeric: true }) ||
      a.developerDir.localeCompare(b.developerDir),
  );
}
