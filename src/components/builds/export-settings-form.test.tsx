import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
} from "@/lib/control-plane-client";

import {
  DEFAULT_EXPORT_SETTINGS,
  ExportSettingsForm,
} from "./export-settings-form";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
  controlPlaneSubscriptions: vi.fn(),
}));

const request = vi.mocked(controlPlaneRequest);
const subscriptions = vi.mocked(controlPlaneSubscriptions);
const subscribe = vi.fn(() => vi.fn());

let refreshJobs: Array<{
  id: string;
  agentId: string;
  status: string;
  error: string | null;
}>;

beforeEach(() => {
  refreshJobs = [
    {
      id: "refresh-job-1",
      agentId: "agent-1",
      status: "SUCCEEDED",
      error: null,
    },
  ];
  subscribe.mockClear();
  subscriptions.mockReturnValue({ subscribe } as never);
  request.mockImplementation(async (query) => {
    const operation = String(query);
    if (operation.includes("query ExportSigningInventoryJobs")) {
      return {
        agentJobsByIds: refreshJobs.map((job) => ({
          ...job,
          status: "SUCCEEDED",
        })),
      } as never;
    }
    if (operation.includes("query ExportSigningInventory {")) {
      return {
        signingAgents: [{ supported: true }],
        signingCertificates: [],
        signingProfiles: [],
      } as never;
    }
    if (operation.includes("mutation RefreshExportSigningInventory")) {
      return { refreshSigningAssets: refreshJobs } as never;
    }
    throw new Error(`Unexpected request: ${operation}`);
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ExportSettingsForm", () => {
  test("defers unconfigured Mac App Store profiles to archive inspection", async () => {
    const profile = {
      uuid: "mac-store",
      name: "Mac Store",
      bundleId: "com.example.mac",
      profileType: "APP_STORE",
      teamId: "ABCDE12345",
      platforms: ["macOS"],
      expired: false,
      certificateSha1s: [],
      installedAgents: [],
    };
    request.mockResolvedValueOnce({
      signingAgents: [],
      signingCertificates: [],
      signingProfiles: [profile],
    });
    const onChange = vi.fn();
    const value = {
      ...DEFAULT_EXPORT_SETTINGS,
      method: "APP_STORE_CONNECT" as const,
      signingStyle: "MANUAL" as const,
      teamId: profile.teamId,
    };
    render(
      <ExportSettingsForm
        platform="MACOS"
        onChange={onChange}
        onParseSigningRequirements={async () => [
          {
            name: "Mac",
            target: "Mac",
            bundleId: profile.bundleId,
            teamId: profile.teamId,
            platform: "macOS",
            provisioningProfileSpecifier: null,
          },
        ]}
        value={value}
      />,
    );
    const parse = screen.getByRole<HTMLButtonElement>("button", {
      name: "Parse project",
    });
    await waitFor(() => expect(parse.disabled).toBe(false));
    fireEvent.click(parse);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(value));
    expect(
      screen.queryByText(/No profile selected for this bundle/),
    ).toBeNull();
  });

  test("preserves choices and leaves ambiguous or missing extension profiles unresolved", async () => {
    const app = {
      name: "Example",
      bundleId: "com.example.app",
      target: "Example",
      teamId: "TEAM",
      platform: "iOS",
      provisioningProfileSpecifier: null,
    };
    const extension = {
      ...app,
      name: "Reporter",
      target: "Reporter",
      bundleId: "com.example.app.reporter",
      provisioningProfileSpecifier: "Reporter development",
    };
    const missing = {
      ...app,
      name: "Widget",
      target: "Widget",
      bundleId: "com.example.app.widget",
    };
    const profile = {
      name: "Reporter development",
      uuid: "reporter-one",
      bundleId: extension.bundleId,
      profileType: "DEVELOPMENT",
      teamId: "TEAM",
      platforms: ["iOS"],
      expired: false,
      certificateSha1s: [],
      installedAgents: [],
    };
    request.mockResolvedValueOnce({
      signingAgents: [],
      signingCertificates: [],
      signingProfiles: [
        profile,
        { ...profile, uuid: "reporter-two" },
        {
          ...profile,
          uuid: "other-app",
          name: "App development",
          bundleId: app.bundleId,
        },
      ],
    });
    const value = {
      ...DEFAULT_EXPORT_SETTINGS,
      signingStyle: "MANUAL" as const,
      provisioningProfiles: { [app.bundleId]: "saved-app" },
    };
    const onChange = vi.fn();
    const parse = vi
      .fn()
      .mockResolvedValueOnce([app, extension, missing])
      .mockResolvedValueOnce([extension]);
    render(
      <ExportSettingsForm
        onChange={onChange}
        onParseSigningRequirements={parse}
        value={value}
      />,
    );
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Parse project",
    });
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect(await screen.findByText(/Several profiles match/)).toBeDefined();
    expect(screen.getByText(/No installed profile matches/)).toBeDefined();
    expect(onChange).toHaveBeenCalledWith({ ...value, teamId: app.teamId });
    fireEvent.click(screen.getByRole("button", { name: "Parse again" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    expect(onChange).toHaveBeenLastCalledWith({ ...value, teamId: app.teamId });
    expect(
      screen.getByRole("button", { name: `Remove ${app.bundleId}` }),
    ).toBeDefined();
  });

  test("does not apply signing results from an editor replaced after switching Xcode", async () => {
    const pending = Promise.withResolvers<[]>();
    const onChange = vi.fn();
    const props = {
      onChange,
      onParseSigningRequirements: () => pending.promise,
      value: { ...DEFAULT_EXPORT_SETTINGS, signingStyle: "MANUAL" as const },
    };
    const { rerender } = render(
      <ExportSettingsForm key="original" {...props} />,
    );
    const parse = screen.getByRole<HTMLButtonElement>("button", {
      name: "Parse project",
    });
    await waitFor(() => expect(parse.disabled).toBe(false));
    fireEvent.click(parse);
    expect(
      screen.getByRole<HTMLInputElement>("textbox", {
        name: "Bundle identifier to add",
      }).disabled,
    ).toBe(true);
    rerender(<ExportSettingsForm key="new" {...props} />);
    await act(async () => pending.resolve([]));
    expect(onChange).not.toHaveBeenCalled();
  });
  test("searches profiles in a dialog and saves the selected profile UUID", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = vi.fn();

    const bundleId = "com.example.app";
    const savedProfile = "unavailable-profile";
    const alternateProfile = {
      uuid: "116ee318-8396-4a8d-90cf-d959692b5d50",
      name: "Staging Development",
      bundleId: "org.example.staging",
      profileType: "DEVELOPMENT",
      teamId: "TEAM1",
      platforms: ["iOS"],
      expiresAt: "2030-06-08T12:00:00Z",
      expired: false,
      certificateSha1s: [],
      installedAgents: [{ id: "agent-1" }],
    };
    request.mockResolvedValueOnce({
      signingAgents: [{ supported: true }],
      signingCertificates: [],
      signingProfiles: [
        {
          ...alternateProfile,
          uuid: "5bbc29d4-b8ce-4894-98af-d54f13de2868",
          name: "App Development",
          bundleId,
        },
        alternateProfile,
      ],
    });
    const value = {
      ...DEFAULT_EXPORT_SETTINGS,
      signingStyle: "MANUAL" as const,
      provisioningProfiles: { [bundleId]: savedProfile },
    };
    const onChange = vi.fn();
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Edit build configuration</DialogTitle>
          <DialogDescription>Configure build signing.</DialogDescription>
          <ExportSettingsForm onChange={onChange} value={value} />
        </DialogContent>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog", {
      name: "Edit build configuration",
    });
    const trigger = within(dialog).getByRole<HTMLButtonElement>("combobox", {
      name: `Provisioning profile for ${bundleId}`,
    });
    await waitFor(() => expect(trigger.disabled).toBe(false));
    expect(trigger.textContent).toContain(savedProfile);
    expect(trigger.textContent).toContain("saved value unavailable");
    fireEvent.click(trigger);

    const search = await screen.findByRole("combobox", {
      name: "Search profiles…",
    });
    expect(
      screen.getByRole("option", { name: /App Development/ }),
    ).toBeDefined();
    expect(
      screen.getByRole("option", { name: /unavailable-profile/ }),
    ).toBeDefined();

    for (const query of [alternateProfile.bundleId, alternateProfile.uuid]) {
      fireEvent.change(search, { target: { value: query } });
      expect(
        await screen.findByRole("option", { name: /Staging Development/ }),
      ).toBeDefined();
      expect(
        screen.queryByRole("option", { name: /App Development/ }),
      ).toBeNull();
    }

    fireEvent.click(
      screen.getByRole("option", { name: /Staging Development/ }),
    );
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...value,
      provisioningProfiles: { [bundleId]: alternateProfile.uuid },
    });
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("option", { name: "Clear profile selection" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      ...value,
      provisioningProfiles: {},
    });
  });

  test("follows every agent's refresh with one status read", async () => {
    refreshJobs = ["agent-1", "agent-2", "agent-3"].map((agentId, index) => ({
      id: `refresh-job-${index + 1}`,
      agentId,
      status: "RUNNING",
      error: null,
    }));
    render(
      <ExportSettingsForm
        onChange={vi.fn()}
        value={{ ...DEFAULT_EXPORT_SETTINGS, signingStyle: "MANUAL" }}
      />,
    );
    const refresh = await screen.findByRole("button", {
      name: "Refresh inventory",
    });
    await waitFor(() =>
      expect((refresh as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(refresh);

    const statusReads = () =>
      request.mock.calls.filter(([query]) =>
        String(query).includes("query ExportSigningInventoryJobs"),
      );
    await waitFor(() => expect(statusReads()).toHaveLength(1));
    expect(statusReads()[0]![1]).toEqual({
      ids: ["refresh-job-1", "refresh-job-2", "refresh-job-3"],
    });
    // Each finished job reloads the inventory once all of them are done.
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([query]) =>
          String(query).includes("query ExportSigningInventory {"),
        ),
      ).toHaveLength(2),
    );
  });

  test("refreshes signing inventory from agents and reloads the available profiles", async () => {
    render(
      <ExportSettingsForm
        onChange={vi.fn()}
        value={{
          ...DEFAULT_EXPORT_SETTINGS,
          signingStyle: "MANUAL",
        }}
      />,
    );

    const refresh = await screen.findByRole("button", {
      name: "Refresh inventory",
    });
    await waitFor(() =>
      expect((refresh as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(refresh);

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation RefreshExportSigningInventory"),
      ),
    );
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([query]) =>
          String(query).includes("query ExportSigningInventory {"),
        ),
      ).toHaveLength(2),
    );
  });
});
