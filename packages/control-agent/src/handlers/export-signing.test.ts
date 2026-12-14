import { describe, expect, test } from "vitest";
import {
  parseBuildExportSettings,
  type ArchiveBundle,
  type BuildSigningInspection,
  type SigningProfile,
} from "@ai-development-environment/agent-contract/builds";
import { resolveExportSigning } from "./export-signing.js";

const identity = {
  name: "Apple Development: Example (PERSON)",
  teamId: "PERSON",
  sha1: "A".repeat(40),
};
const app: ArchiveBundle = {
  name: "FinanceManager",
  relativePath: "Products/Applications/FinanceManager.app",
  bundleId: "com.example.finance",
  platform: "iOS",
  embeddedProfileName: null,
  embeddedProfileUuid: "host",
  appGroups: ["group.com.example.finance.crashes"],
};
const extension: ArchiveBundle = {
  ...app,
  name: "CrashReporter",
  relativePath: `${app.relativePath}/Extensions/CrashReporter.appex`,
  bundleId: `${app.bundleId}.crashes`,
  embeddedProfileUuid: "reporter",
};
const settings = parseBuildExportSettings({
  method: "DEBUGGING",
  signingStyle: "MANUAL",
  teamId: "TEAM",
  signingCertificate: identity.sha1,
  provisioningProfiles: { [app.bundleId]: "host" },
  uploadSymbols: true,
  manageAppVersionAndBuildNumber: true,
  testFlightInternalTestingOnly: false,
});
const host: SigningProfile = {
  name: "Development",
  uuid: "host",
  type: "DEVELOPMENT",
  bundleId: app.bundleId,
  platforms: ["iOS"],
  teamId: "TEAM",
  teamName: "Example",
  xcodeManaged: false,
  expired: false,
  expiresAt: "2099-01-01T00:00:00Z",
  certificateSha1s: [identity.sha1],
  appGroups: app.appGroups,
};
const reporter: SigningProfile = {
  ...host,
  uuid: "reporter",
  bundleId: extension.bundleId,
  name: "Crash Reporting",
};
const inventory: BuildSigningInspection = {
  teams: [],
  identities: [identity],
  profiles: [host, reporter],
  bundles: [app, extension],
};

describe("manual archive signing", () => {
  test("repairs the host-only snapshot with the installed embedded ExtensionKit profile", () => {
    const result = resolveExportSigning(settings, "IOS", {
      ...inventory,
      profiles: [{ ...reporter, uuid: "alternative" }, host, reporter],
    });
    expect(result.provisioningProfiles).toEqual({
      [app.bundleId]: "host",
      [extension.bundleId]: "reporter",
    });
    expect(settings.provisioningProfiles).toEqual({ [app.bundleId]: "host" });
  });

  test("keeps an explicit installed UUID even when another copy signed the app", () => {
    const pinned = { ...host, uuid: "pinned" };
    const result = resolveExportSigning(
      { ...settings, provisioningProfiles: { [app.bundleId]: pinned.uuid } },
      "IOS",
      { ...inventory, bundles: [app], profiles: [host, pinned] },
    );
    expect(result.provisioningProfiles).toEqual({ [app.bundleId]: "pinned" });
  });

  test("filters duplicate same-name distribution profiles by signed App Groups", () => {
    const store = {
      ...host,
      type: "APP_STORE" as const,
      name: "Store",
      uuid: "store",
    };
    const result = resolveExportSigning(
      {
        ...settings,
        method: "APP_STORE_CONNECT",
        provisioningProfiles: { [app.bundleId]: store.name },
      },
      "IOS",
      {
        ...inventory,
        profiles: [
          host,
          { ...store, uuid: "obsolete", appGroups: [] },
          store,
          reporter,
          { ...reporter, type: "APP_STORE", uuid: "store-extension" },
        ],
      },
    );
    expect(result.provisioningProfiles).toEqual({
      [app.bundleId]: "store",
      [extension.bundleId]: "store-extension",
    });
  });

  test.each([
    [{ expired: true }, "expired"],
    [{ platforms: ["tvOS"] }, "does not support iOS"],
    [{ teamId: "OTHER" }, "requires team TEAM"],
    [{ certificateSha1s: ["OTHER"] }, "signing certificate"],
    [
      { appGroups: ["group.other"] },
      "missing App Groups group.com.example.finance.crashes",
    ],
    [{ appGroups: null }, "unknown App Groups"],
    [{ type: "AD_HOC" as const }, "DEVELOPMENT"],
    [{ bundleId: app.bundleId }, "covers com.example.finance instead of"],
  ] as const)(
    "rejects an incompatible pinned profile (%s) without falling back",
    (change, reason) => {
      const resolve = () =>
        resolveExportSigning(
          {
            ...settings,
            provisioningProfiles: {
              ...settings.provisioningProfiles,
              [extension.bundleId]: "bad",
            },
          },
          "IOS",
          {
            ...inventory,
            profiles: [
              host,
              reporter,
              { ...reporter, ...change, uuid: "bad" } as SigningProfile,
            ],
          },
        );
      expect(resolve).toThrow(extension.bundleId);
      expect(resolve).toThrow(reason);
    },
  );

  test("requires an explicit UUID when no embedded match breaks a tie", () => {
    const different = { ...reporter, uuid: "other" };
    const ambiguous = {
      ...inventory,
      profiles: [host, different, { ...different, uuid: "another" }],
    };
    expect(() => resolveExportSigning(settings, "IOS", ambiguous)).toThrow(
      /Multiple.*CrashReporter.*UUID/,
    );
    expect(() =>
      resolveExportSigning(
        {
          ...settings,
          provisioningProfiles: { [extension.bundleId]: reporter.name },
        },
        "IOS",
        { ...inventory, profiles: [host, different, reporter] },
      ),
    ).toThrow(/Multiple.*CrashReporter.*UUID/);
  });

  test("explains a missing extension profile and the required App Group", () => {
    expect(() =>
      resolveExportSigning(settings, "IOS", { ...inventory, profiles: [host] }),
    ).toThrow(
      /CrashReporter.*not installed.*group.com.example.finance.crashes/,
    );
  });

  test("uses the common private key across targets even when the certificate selector is automatic", () => {
    const second = { ...identity, sha1: "B".repeat(40) };
    const other = {
      ...reporter,
      uuid: "other",
      certificateSha1s: [second.sha1],
    };
    const options = {
      ...inventory,
      identities: [identity, second],
      profiles: [host, other],
    };
    expect(() =>
      resolveExportSigning(
        { ...settings, signingCertificate: null },
        "IOS",
        options,
      ),
    ).toThrow(/common team and signing certificate.*CrashReporter/);
    const resolved = resolveExportSigning(
      { ...settings, signingCertificate: "Apple Development" },
      "IOS",
      {
        ...options,
        profiles: [host, { ...reporter, uuid: "replacement" }, other],
      },
    );
    expect(resolved.provisioningProfiles[extension.bundleId]).toBe(
      "replacement",
    );
    expect(resolved.signingCertificate).toBe(identity.sha1);
  });

  test("rejects conflicting embedded preferences regardless of bundle order", () => {
    const other = { ...identity, sha1: "B".repeat(40) };
    const profiles = [
      host,
      { ...host, uuid: "another-host", certificateSha1s: [other.sha1] },
      { ...reporter, certificateSha1s: [other.sha1] },
      { ...reporter, uuid: "another-reporter" },
    ];
    for (const bundles of [
      [app, extension],
      [extension, app],
    ]) {
      expect(() =>
        resolveExportSigning(
          { ...settings, signingCertificate: null, provisioningProfiles: {} },
          "IOS",
          { ...inventory, identities: [identity, other], profiles, bundles },
        ),
      ).toThrow(/Conflicting embedded profiles.*CrashReporter/);
    }
  });

  test("supports nested Watch bundles, wildcard coverage and path keys", () => {
    const watch = {
      ...extension,
      platform: "watchOS",
      relativePath: `${app.relativePath}/Watch/Example.app`,
    };
    const path = "Applications/FinanceManager.app/Watch/Example.app";
    const resolved = resolveExportSigning(
      {
        ...settings,
        signingCertificate: identity.name,
        provisioningProfiles: { [path]: reporter.uuid },
      },
      "IOS",
      {
        ...inventory,
        bundles: [app, watch],
        profiles: [
          host,
          {
            ...reporter,
            platforms: ["watchOS"],
            bundleId: `${app.bundleId}.*`,
          },
        ],
      },
    );
    expect(resolved.provisioningProfiles).toEqual({
      [app.bundleId]: host.uuid,
      [path]: reporter.uuid,
    });
  });

  test("limits a focused export to the selected product", () => {
    const result = resolveExportSigning(
      {
        ...settings,
        distributionBundleIdentifier: extension.bundleId,
        provisioningProfiles: {},
      },
      "IOS",
      { ...inventory, profiles: [reporter] },
    );
    expect(result.provisioningProfiles).toEqual({
      [extension.bundleId]: reporter.uuid,
    });
  });

  test.each([
    { signingStyle: "AUTOMATIC" },
    { method: "MAC_APPLICATION" },
    { method: "DEVELOPER_ID" },
  ] as const)("does not require a mapping for %s", (change) => {
    const input = { ...settings, ...change, provisioningProfiles: {} };
    expect(
      resolveExportSigning(input, "IOS", {
        ...inventory,
        profiles: [],
        identities: [],
      }),
    ).toBe(input);
  });
});
