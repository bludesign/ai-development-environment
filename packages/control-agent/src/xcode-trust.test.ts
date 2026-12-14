import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { captureCommand } from "./capture-command.js";
import { signedXcodeBuild, signedXcodeBundle } from "./xcode-trust.js";

vi.mock("./capture-command.js", () => ({ captureCommand: vi.fn() }));
const capture = vi.mocked(captureCommand);
const success = {
  exitCode: 0,
  cancelled: false,
  timedOut: false,
  signal: null,
  stdout: "",
  stderr: "",
  outputTruncated: false,
};
const signal = new AbortController().signal;

afterEach(() => vi.resetAllMocks());

test("requires Apple to sign xcodebuild and fails closed on a cancelled check", async () => {
  const tool = "/Custom/Xcode.app/Contents/Developer/usr/bin/xcodebuild";
  capture.mockResolvedValueOnce({ ...success, cancelled: true });
  expect(await signedXcodeBuild(tool, 60_000, signal)).toBe(false);
  expect(capture).toHaveBeenCalledWith({
    command: "/usr/bin/codesign",
    args: [
      "--verify",
      '-R=anchor apple and identifier "com.apple.dt.xcodebuild"',
      tool,
    ],
    timeoutMs: 5_000,
    signal,
  });
});

test("checks the resource seal again if an Xcode script changes in place", async () => {
  const root = await mkdtemp(join(tmpdir(), "aide-seal-"));
  try {
    const app = join(root, "Xcode.app");
    const bin = join(app, "Contents/Developer/usr/bin");
    await mkdir(bin, { recursive: true });
    const script = join(bin, "simctl");
    await writeFile(script, "original");
    capture
      .mockResolvedValueOnce(success)
      .mockResolvedValue({ ...success, exitCode: 1 });
    expect(await signedXcodeBundle(app, 60_000, signal)).toBe(true);
    expect(capture).toHaveBeenCalledWith({
      command: "/usr/bin/codesign",
      args: [
        "--verify",
        '-R=anchor apple and identifier "com.apple.dt.Xcode"',
        app,
      ],
      timeoutMs: 60_000,
      signal,
    });
    expect(await signedXcodeBundle(app, 60_000, signal)).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
    await writeFile(script, "replacement");
    expect(await signedXcodeBundle(app, 60_000, signal)).toBe(false);
    expect(capture).toHaveBeenCalledTimes(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
