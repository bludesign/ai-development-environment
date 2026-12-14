import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { controlPlaneRequest } from "@/lib/control-plane-client";

import { ExportArchiveDialog } from "./export-archive-dialog";

vi.mock("@/lib/control-plane-client", () => ({ controlPlaneRequest: vi.fn() }));

Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const request = vi.mocked(controlPlaneRequest);
const app = { name: "Example", bundleId: "com.example.app", platform: "iOS" };
const extension = {
  name: "Reporter",
  bundleId: "com.example.app.reporter",
  platform: "iOS",
  appGroups: ["group.example.shared"],
};
const identity = { name: "Apple Development", sha1: "A".repeat(40) };
const appProfile = {
  name: "App development",
  uuid: "app-profile",
  type: "DEVELOPMENT",
  teamId: "TEAM",
  bundleId: app.bundleId,
  platforms: ["iOS"],
  expired: false,
  certificateSha1s: [identity.sha1],
};
const extensionProfile = {
  ...appProfile,
  uuid: "extension-profile",
  name: "Reporter development",
  bundleId: extension.bundleId,
  appGroups: extension.appGroups,
};
const options = {
  teams: [{ id: "TEAM", name: "Example team" }],
  identities: [identity],
  profiles: [appProfile, extensionProfile],
  bundles: [app, extension],
};

async function choose(label: string, option: string | RegExp) {
  const field = screen.getByText(label).parentElement!;
  fireEvent.keyDown(within(field).getByRole("combobox"), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

async function openManualExport() {
  render(
    <ExportArchiveDialog
      buildId="build"
      onOpenChange={vi.fn()}
      onSaved={vi.fn().mockResolvedValue(undefined)}
      open
    />,
  );
  await choose("Signing style", "Manual");
  return screen.getByRole<HTMLButtonElement>("button", {
    name: "Export archive",
  });
}

test.each(["failed", "empty"])(
  "blocks manual export during inspection and after an %s inspection",
  async (result) => {
    const inspection = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(inspection.promise);
    const submit = await openManualExport();
    expect(submit.disabled).toBe(true);
    if (result === "failed") {
      inspection.reject(new Error("Agent offline"));
      expect(await screen.findByText(/Agent offline/)).toBeDefined();
    } else {
      inspection.resolve({ buildSigningOptions: { ...options, bundles: [] } });
      expect(await screen.findByText(/No signable bundles/)).toBeDefined();
    }
    expect(submit.disabled).toBe(true);
    await choose("Signing style", "Automatic");
    expect(submit.disabled).toBe(false);
  },
);

test("uses a compatible embedded profile, the nested bundle's App Groups, and the chosen signing fingerprint", async () => {
  request
    .mockResolvedValueOnce({
      buildSigningOptions: {
        ...options,
        bundles: [{ ...app, embeddedProfileUuid: appProfile.uuid }, extension],
        profiles: [
          { ...appProfile, uuid: "other-app" },
          appProfile,
          { ...extensionProfile, uuid: "other-extension", appGroups: [] },
          extensionProfile,
        ],
      },
    })
    .mockResolvedValueOnce({});
  const submit = await openManualExport();
  expect(await screen.findByText(/group\.example\.shared/)).toBeDefined();
  expect(
    screen.getByText(/Reporter development · extension-profile/),
  ).toBeDefined();
  await choose("Signing certificate", /Apple Development/);
  fireEvent.click(submit);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation ExportArchive"),
      expect.objectContaining({
        input: expect.objectContaining({
          settings: expect.objectContaining({
            signingCertificate: identity.sha1,
            provisioningProfiles: {
              [app.bundleId]: appProfile.uuid,
              [extension.bundleId]: extensionProfile.uuid,
            },
          }),
        }),
      }),
    ),
  );
});

test("requires an explicit UUID when more than one compatible extension profile remains", async () => {
  request.mockResolvedValueOnce({
    buildSigningOptions: {
      ...options,
      profiles: [
        ...options.profiles,
        { ...extensionProfile, uuid: "other-extension" },
      ],
    },
  });
  const submit = await openManualExport();
  expect(await screen.findByText(/Several profiles match/)).toBeDefined();
  expect(submit.disabled).toBe(true);
  await choose(extension.bundleId, /other-extension/);
  expect(submit.disabled).toBe(false);
});

test("reopens without stale profile choices while the agent inspects the archive again", async () => {
  const inspection = Promise.withResolvers<unknown>();
  request
    .mockResolvedValueOnce({ buildSigningOptions: options })
    .mockReturnValueOnce(inspection.promise);
  const props = { buildId: "build", onOpenChange: vi.fn(), onSaved: vi.fn() };
  const { rerender } = render(<ExportArchiveDialog {...props} open />);
  await choose("Signing style", "Manual");
  expect(await screen.findByText(extension.bundleId)).toBeDefined();
  rerender(<ExportArchiveDialog {...props} open={false} />);
  rerender(<ExportArchiveDialog {...props} open />);
  await choose("Signing style", "Manual");
  expect(screen.queryByText(extension.bundleId)).toBeNull();
  const submit = screen.getByRole<HTMLButtonElement>("button", {
    name: "Export archive",
  });
  expect(submit.disabled).toBe(true);
  inspection.resolve({ buildSigningOptions: { ...options, bundles: [app] } });
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(screen.queryByText(extension.bundleId)).toBeNull();
});

test("showing all profiles cannot bypass the extension's App Groups requirement", async () => {
  request.mockResolvedValueOnce({
    buildSigningOptions: {
      ...options,
      profiles: [appProfile, { ...extensionProfile, appGroups: [] }],
    },
  });
  const submit = await openManualExport();
  expect(await screen.findByText(/No installed profile matches/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  fireEvent.keyDown(
    screen.getByRole("combobox", {
      name: `Provisioning profile for ${extension.bundleId}`,
    }),
    { key: "ArrowDown" },
  );
  const rejected = await screen.findByRole("option", {
    name: extensionProfile.name,
  });
  expect(rejected.getAttribute("aria-disabled")).toBe("true");
  expect(submit.disabled).toBe(true);
});

test("requires a common signing identity across all profiles", async () => {
  const otherIdentity = { ...identity, sha1: "B".repeat(40) };
  request.mockResolvedValueOnce({
    buildSigningOptions: {
      ...options,
      identities: [identity, otherIdentity],
      profiles: [
        appProfile,
        { ...extensionProfile, certificateSha1s: [otherIdentity.sha1] },
      ],
    },
  });
  const submit = await openManualExport();
  expect(
    await screen.findByText(/No installed signing certificate/),
  ).toBeDefined();
  expect(submit.disabled).toBe(true);
});

test("exports a provisioned Mac app alongside a helper with only a team-prefixed group", async () => {
  const teamId = "ABCDE12345";
  const localGroup = `${teamId}.shared`;
  const storeProfile = {
    ...appProfile,
    teamId,
    type: "APP_STORE",
    platforms: ["OSX"],
    name: "Mac App Store",
    appGroups: [`${teamId}.*`, "group.registered"],
  };
  request
    .mockResolvedValueOnce({
      buildSigningOptions: {
        teams: [
          { id: teamId, name: "Example" },
          { id: "OTHER12345", name: "Other" },
        ],
        identities: [{ ...identity, name: "Apple Distribution", teamId }],
        profiles: [storeProfile],
        bundles: [
          {
            ...app,
            platform: "macOS",
            appGroups: [localGroup, "group.registered"],
            hasRestrictedEntitlements: false,
          },
          {
            ...extension,
            platform: "macOS",
            appGroups: [localGroup],
            hasRestrictedEntitlements: false,
          },
        ],
      },
    })
    .mockResolvedValueOnce({});
  render(
    <ExportArchiveDialog
      buildId="mac-build"
      onOpenChange={vi.fn()}
      onSaved={vi.fn().mockResolvedValue(undefined)}
      open
      platform="MACOS"
    />,
  );
  await choose("Distribution method", "App Store Connect");
  await choose("Signing style", "Manual");
  expect(await screen.findByText(storeProfile.name)).toBeDefined();
  expect(screen.getByText("Use Xcode’s default")).toBeDefined();
  expect(screen.getByText(/group\.registered/)).toBeDefined();
  expect(screen.queryByText(/ABCDE12345\.shared/)).toBeNull();
  const submit = screen.getByRole<HTMLButtonElement>("button", {
    name: "Export archive",
  });
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation ExportArchive"),
      expect.objectContaining({
        input: expect.objectContaining({
          settings: expect.objectContaining({
            teamId,
            provisioningProfiles: { [app.bundleId]: storeProfile.uuid },
          }),
        }),
      }),
    ),
  );
});

test("maps Developer ID profiles without requiring one for every bundle", async () => {
  request.mockImplementation(async (query) => {
    if (query.includes("query BuildSigningOptions")) {
      return {
        buildSigningOptions: {
          teams: [],
          identities: [],
          profiles: [
            {
              uuid: "developer-id-profile",
              name: "Mac distribution profile",
              type: "DEVELOPER_ID",
              bundleId: "com.example.app",
              platforms: ["OSX"],
              expired: false,
              certificateSha1s: [],
            },
          ],
          bundles: [
            { bundleId: "com.example.app", name: "Example Mac" },
            {
              bundleId: "com.example.app.extension",
              name: "Example Extension",
            },
          ],
        },
      } as never;
    }
    return {} as never;
  });

  render(
    <ExportArchiveDialog
      buildId="mac-build"
      onOpenChange={vi.fn()}
      onSaved={vi.fn().mockResolvedValue(undefined)}
      open
      platform="MACOS"
    />,
  );

  await choose("Distribution method", "Developer ID");
  await choose("Signing style", "Manual");
  expect(await screen.findByText("Mac distribution profile")).toBeDefined();
  expect(screen.getByText("Use Xcode’s default")).toBeDefined();

  fireEvent.click(screen.getByRole("button", { name: "Export archive" }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation ExportArchive"),
      expect.objectContaining({
        input: expect.objectContaining({
          settings: expect.objectContaining({
            method: "DEVELOPER_ID",
            signingStyle: "MANUAL",
            provisioningProfiles: { "com.example.app": "developer-id-profile" },
          }),
        }),
      }),
    ),
  );
});
