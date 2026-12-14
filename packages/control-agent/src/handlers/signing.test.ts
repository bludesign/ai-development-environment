import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import type { SigningProfile } from "@ai-development-environment/agent-contract/builds";
import { plistDocument } from "@ai-development-environment/agent-contract/plist";
import { captureCommand, type CaptureResult } from "../capture-command.js";

import {
  certificateFingerprints,
  dedupeProfiles,
  inspectSigningAssets,
  scanSigningAssets,
} from "./signing.js";

// signing.ts resolves the profile directories when the module is loaded.
const home = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await vi.importActual<typeof import("node:os")>("node:os");
  const { join } = await import("node:path");
  return mkdtemp(join(tmpdir(), "ade-signing-test-"));
});
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => home,
}));
vi.mock("../capture-command.js", () => ({ captureCommand: vi.fn() }));
afterAll(() => rm(home, { recursive: true, force: true }));

const DER = Buffer.from("a pretend DER encoded certificate");
const SHA1 = createHash("sha1").update(DER).digest("hex").toUpperCase();

function profile(
  uuid: string,
  certificateSha1s: string[],
  expiresAt = "2027-01-01T00:00:00.000Z",
): SigningProfile {
  return {
    uuid,
    name: "Development",
    teamId: "TEAM123456",
    teamName: "Example Team",
    bundleId: "com.example.app",
    type: "DEVELOPMENT",
    platforms: ["iOS"],
    expiresAt,
    expired: false,
    xcodeManaged: false,
    certificateSha1s,
  };
}

describe("certificateFingerprints", () => {
  test("matches the fingerprint security find-identity reports", () => {
    expect(certificateFingerprints([DER.toString("base64")])).toEqual([SHA1]);
  });

  test("tolerates the line wrapping XML plists apply to data", () => {
    const wrapped = DER.toString("base64").replace(/(.{8})/g, "$1\n\t");
    expect(certificateFingerprints([wrapped])).toEqual([SHA1]);
  });

  test("reads every certificate in a profile", () => {
    const other = Buffer.from("second certificate");
    expect(
      certificateFingerprints([
        DER.toString("base64"),
        other.toString("base64"),
      ]),
    ).toEqual([
      SHA1,
      createHash("sha1").update(other).digest("hex").toUpperCase(),
    ]);
  });

  test("returns nothing when the profile carries no certificates", () => {
    expect(certificateFingerprints(undefined)).toEqual([]);
    expect(certificateFingerprints([])).toEqual([]);
  });

  test("skips entries that are not usable base64", () => {
    expect(certificateFingerprints([""])).toEqual([]);
  });
});

describe("dedupeProfiles", () => {
  test("keeps grants with different App Groups and ignores group order", () => {
    const profiles = dedupeProfiles([
      { ...profile("a", []), appGroups: ["group.a", "group.b"] },
      { ...profile("b", []), appGroups: ["group.b", "group.a"] },
      { ...profile("c", []), appGroups: [] },
    ]);
    expect(profiles.map(({ uuid }) => uuid)).toEqual(["a", "c"]);
  });

  test("preserves otherwise-identical profiles with different certificates", () => {
    const profiles = dedupeProfiles([
      profile("profile-a", ["A".repeat(40)]),
      profile("profile-b", ["B".repeat(40)], "2028-01-01T00:00:00.000Z"),
    ]);

    expect(profiles.map(({ uuid }) => uuid)).toEqual([
      "profile-a",
      "profile-b",
    ]);
  });

  test("treats certificate fingerprints as an unordered set", () => {
    const profiles = dedupeProfiles([
      profile("older", ["B".repeat(40), "A".repeat(40)]),
      profile(
        "newer",
        ["A".repeat(40), "B".repeat(40)],
        "2028-01-01T00:00:00.000Z",
      ),
    ]);

    expect(profiles.map(({ uuid }) => uuid)).toEqual(["newer"]);
  });
});

describe("inspectSigningAssets", () => {
  const archive = join(home, "Sample.xcarchive");
  const products = join(archive, "Products");
  const app = join(products, "Applications", "Sample.app");
  const extension = join(app, "Extensions", "Reporter.appex");
  const profiles = join(
    home,
    "Library",
    "MobileDevice",
    "Provisioning Profiles",
  );
  const groupKey = "com.apple.security.application-groups";
  const signatures = new Map<string, Partial<CaptureResult>>();
  const inspect = (forExport = false) =>
    inspectSigningAssets(archive, 5_000, new AbortController().signal, {
      forExport,
    });

  beforeEach(() => {
    vi.mocked(captureCommand).mockImplementation(async ({ command, args }) => {
      const result: CaptureResult = {
        exitCode: 0,
        signal: null,
        cancelled: false,
        timedOut: false,
        outputTruncated: false,
        stdout: "",
        stderr: "",
      };
      const path = args.at(-1)!;
      if (command === "/usr/bin/codesign") {
        expect(args.slice(0, -1)).toEqual([
          "-d",
          "--entitlements",
          "-",
          "--xml",
        ]);
        return { ...result, ...signatures.get(path) };
      }
      if (args[0] === "find-identity") return result;
      // The fixtures already contain the XML plutil and security would return.
      return { ...result, stdout: await readFile(path, "utf8") };
    });
  });

  afterEach(async () => {
    signatures.clear();
    vi.resetAllMocks();
    await rm(archive, { recursive: true, force: true });
    await rm(profiles, { recursive: true, force: true });
  });

  async function bundle(path: string, info: Record<string, unknown>) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "Info.plist"), plistDocument(info));
  }

  test("reads signed groups separately from grants, including ExtensionKit and watch bundles", async () => {
    await bundle(app, {
      CFBundleIdentifier: "example.app",
      CFBundleSupportedPlatforms: ["iPhoneOS"],
    });
    await bundle(extension, {
      CFBundleIdentifier: "example.app.reporter",
      DTPlatformName: "iphoneos",
    });
    await bundle(join(app, "Watch", "Watch.app"), {
      CFBundleIdentifier: "example.app.watch",
      DTPlatformName: "watchos",
    });
    await bundle(join(app, "PlugIns", "Widget.appex"), {
      CFBundleIdentifier: "example.app.widget",
      DTPlatformName: "iphoneos",
    });
    await mkdir(join(app, "Assets.bundle", "Ignored.app"), { recursive: true });
    await mkdir(join(app, "Frameworks", "Other.framework", "Ignored.app"), {
      recursive: true,
    });
    signatures.set(extension, {
      stdout: plistDocument({ [groupKey]: ["group.crashes"] }),
    });
    const profilePlist = (uuid: string) =>
      plistDocument({
        UUID: uuid,
        Name: "Reporter",
        Entitlements: {
          "application-identifier": "TEAM.example.app.reporter",
          [groupKey]: ["group.extra", "group.crashes"],
        },
      });
    await writeFile(
      join(extension, "embedded.mobileprovision"),
      profilePlist("embedded"),
    );
    await mkdir(profiles, { recursive: true });
    await writeFile(
      join(profiles, "missing-id.mobileprovision"),
      plistDocument({
        UUID: "missing-id",
        Name: "Missing ID",
        Entitlements: {},
      }),
    );
    for (const uuid of ["a", "b", "embedded"]) {
      await writeFile(
        join(profiles, `${uuid}.mobileprovision`),
        profilePlist(uuid),
      );
    }

    const live = await inspect();
    expect(live.bundles).toMatchObject([
      { bundleId: "example.app", platform: "iOS", appGroups: [] },
      {
        bundleId: "example.app.reporter",
        platform: "iOS",
        appGroups: ["group.crashes"],
        embeddedProfileUuid: "embedded",
      },
      { bundleId: "example.app.widget", platform: "iOS", appGroups: [] },
      { bundleId: "example.app.watch", platform: "watchOS", appGroups: [] },
    ]);
    expect(live.profiles.map((p) => p.uuid).sort()).toEqual(["a", "embedded"]);
    expect(live.profiles[0]!.appGroups).toEqual([
      "group.crashes",
      "group.extra",
    ]);
    const preflight = await inspect(true);
    expect(preflight.profiles.map((p) => p.uuid).sort()).toEqual([
      "a",
      "b",
      "embedded",
    ]);
  });

  test("does not silently omit missing Products, empty archives or unidentifiable extensions", async () => {
    await expect(inspect()).rejects.toThrow(/archive directory Products/);
    await mkdir(products, { recursive: true });
    await expect(inspect(true)).rejects.toThrow(/no app or extension bundles/);
    await bundle(app, { CFBundleIdentifier: "example.app" });
    await bundle(extension, {});
    await expect(inspect(true)).rejects.toThrow(
      /CFBundleIdentifier.*Reporter.appex/,
    );
  });

  test("distinguishes empty App Groups from unreadable grants and retains the latter for export diagnostics", async () => {
    await bundle(app, { CFBundleIdentifier: "example.app" });
    signatures.set(app, { stdout: plistDocument({}) });
    await mkdir(profiles, { recursive: true });
    for (const [uuid, groups] of [
      ["valid", []],
      ["malformed", "invalid"],
    ] as const) {
      await writeFile(
        join(profiles, `${uuid}.mobileprovision`),
        plistDocument({
          UUID: uuid,
          Name: "Sample",
          Entitlements: {
            "application-identifier": "TEAM.example.app",
            [groupKey]: groups,
          },
        }),
      );
    }
    const live = await inspect();
    expect(live.bundles[0]!.appGroups).toEqual([]);
    expect(live.profiles).toMatchObject([{ uuid: "valid", appGroups: [] }]);
    expect((await inspect(true)).profiles).toContainEqual(
      expect.objectContaining({ uuid: "malformed", appGroups: null }),
    );
  });

  test("distinguishes failed, partial and malformed signed entitlements from a valid empty signature", async () => {
    await bundle(app, { CFBundleIdentifier: "example.app" });
    signatures.set(app, { exitCode: 1, stderr: "invalid signature" });
    await expect(inspect()).rejects.toThrow(/Sample.app.*invalid signature/);
    signatures.set(app, { outputTruncated: true });
    await expect(inspect(true)).rejects.toThrow(/Sample.app.*incomplete/);
    signatures.set(app, { stdout: "unreadable" });
    await expect(inspect(true)).rejects.toThrow(
      /parse signed entitlements.*Sample.app/,
    );
    signatures.set(app, {
      stdout: plistDocument({ [groupKey]: "group.invalid" }),
    });
    await expect(inspect(true)).rejects.toThrow(
      /Invalid App Groups.*Sample.app/,
    );
  });

  test("reports provisioning needs independently for a Mac app and its sandboxed helper", async () => {
    const helper = join(app, "Contents", "Library", "LoginItems", "Helper.app");
    await bundle(join(app, "Contents"), { CFBundleIdentifier: "example.mac" });
    await bundle(join(helper, "Contents"), {
      CFBundleIdentifier: "example.mac.helper",
    });
    signatures.set(app, {
      stdout: plistDocument({
        "com.apple.security.app-sandbox": true,
        "keychain-access-groups": ["ABCDE12345.example.mac"],
      }),
    });
    signatures.set(helper, {
      stdout: plistDocument({
        "com.apple.security.app-sandbox": true,
        "com.apple.security.get-task-allow": true,
        "com.apple.security.cs.allow-jit": true,
        "com.apple.security.network.client": true,
        [groupKey]: ["ABCDE12345.shared"],
      }),
    });
    for (const forExport of [false, true]) {
      expect((await inspect(forExport)).bundles).toMatchObject([
        { bundleId: "example.mac", hasRestrictedEntitlements: true },
        {
          bundleId: "example.mac.helper",
          hasRestrictedEntitlements: false,
          appGroups: ["ABCDE12345.shared"],
        },
      ]);
    }
  });

  test("lets the picker inspect unsigned macOS apps without assuming they requested no groups", async () => {
    await bundle(join(app, "Contents"), { CFBundleIdentifier: "example.mac" });
    signatures.set(app, {
      exitCode: 1,
      stderr: "code object is not signed at all",
    });
    expect((await inspect()).bundles).toMatchObject([
      { platform: "macOS", appGroups: null },
    ]);
    await expect(inspect(true)).rejects.toThrow(/Sample.app.*not signed/);
  });
});

describe("scanSigningAssets", () => {
  test("fails a cancelled scan instead of returning an empty inventory", async () => {
    await expect(
      scanSigningAssets({}, 10_000, AbortSignal.abort(), async () => undefined),
    ).rejects.toThrow();
  });
});
