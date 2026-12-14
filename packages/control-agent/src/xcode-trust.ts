import { watch } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { captureCommand } from "./capture-command.js";

/** Check Apple's signature, including the signing identifier, without launching the app. */
async function appleSigned(
  path: string,
  identifier: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  const result = await captureCommand({
    command: "/usr/bin/codesign",
    args: ["--verify", `-R=anchor apple and identifier "${identifier}"`, path],
    timeoutMs,
    signal,
  });
  signal.throwIfAborted();
  return result.exitCode === 0 && !result.timedOut && !result.cancelled;
}

// Inventory only reads metadata. Check the small executable first so a scan
// doesn't have to hash every installed copy of Xcode.
export function signedXcodeBuild(
  executable: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  return appleSigned(
    executable,
    "com.apple.dt.xcodebuild",
    Math.min(timeoutMs, 5_000),
    signal,
  );
}

// A resource check reads many gigabytes. Reuse it briefly across the source,
// destination and build requests only if the bundle and tool identities match.
const verified = new Map<string, { stamp: string; invalidate: () => void }>();

function cacheVerification(app: string, stamp: string) {
  verified.get(app)?.invalidate();
  // Evict on other bundle changes too (e.g. a framework update). On volumes
  // without recursive file events, verify each time.
  try {
    const watcher = watch(app, { recursive: true, persistent: false });
    const invalidate = () => {
      if (verified.get(app)?.invalidate !== invalidate) return;
      verified.delete(app);
      watcher.close();
      clearTimeout(expiry);
    };
    const expiry = setTimeout(invalidate, 5 * 60_000).unref();
    watcher.once("change", invalidate);
    watcher.once("error", invalidate);
    verified.set(app, { stamp, invalidate });
  } catch {
    // Caching is optional.
  }
}

async function toolStamp(app: string) {
  const files = [
    "",
    "Info.plist",
    "version.plist",
    "_CodeSignature/CodeResources",
    "MacOS/Xcode",
    "Developer/usr/bin",
    "Developer/usr/bin/xcodebuild",
    "Developer/usr/bin/simctl",
    "Developer/usr/bin/devicectl",
    "Developer/usr/bin/xccov",
    "Developer/usr/bin/xcresulttool",
    "Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/dwarfdump",
  ];
  const stamps = await Promise.all(
    files.map(async (file) => {
      try {
        const info = await stat(join(app, "Contents", file), { bigint: true });
        return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;
      } catch (error) {
        // Older Xcodes omit some tools, such as devicectl.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "-";
        throw error;
      }
    }),
  );
  return stamps.join(",");
}

/** simctl and devicectl can be scripts sealed by the enclosing Xcode app. */
export async function signedXcodeBundle(
  app: string,
  timeoutMs: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const stamp = await toolStamp(app);
  const cached = verified.get(app);
  if (cached?.stamp === stamp) return true;
  cached?.invalidate();
  if (
    !(await appleSigned(app, "com.apple.dt.Xcode", timeoutMs, signal)) ||
    (await toolStamp(app)) !== stamp
  )
    return false;
  cacheVerification(app, stamp);
  return true;
}
