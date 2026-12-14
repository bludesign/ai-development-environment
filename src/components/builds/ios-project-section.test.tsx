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

import { controlPlaneRequest } from "@/lib/control-plane-client";

import { IosProjectSection } from "./ios-project-section";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
}));

const request = vi.mocked(controlPlaneRequest);
const now = new Date().toISOString();

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  request.mockImplementation(async (query) => {
    const operation = String(query);
    if (operation.includes("query IosProjectSection")) {
      return {
        iosAppProject: {
          id: "project-1",
          type: "IOS_APP",
          defaultDestinationType: "SIMULATOR",
          configurations: [
            {
              id: "configuration-1",
              name: "Legacy Development",
              iconKey: "hammer",
              source: {
                id: "source-1",
                kind: "WORKSPACE",
                relativePath: "App.xcworkspace",
              },
              scheme: "RemovedScheme",
              buildConfiguration: "LegacyDebug",
              defaultAction: "BUILD_FOR_TESTING",
              advancedSettings: { testPlan: "TestPlan" },
              observation: {
                id: "observation-1",
                scopeKey: "worktree:worktree-1",
                status: "ERROR",
                schemes: ["CurrentScheme", "NextScheme", "LatestScheme"],
                configurations: ["Debug", "Release"],
                testPlans: ["TestPlan"],
                error: "Scheme was removed",
                stale: true,
                headSha: "abc123",
                xcodeVersion: "Xcode 26.0",
                lastParseAttemptAt: now,
                lastParsedAt: now,
              },
              createdAt: now,
              updatedAt: now,
            },
          ],
          allowedScripts: [],
        },
        buildScripts: [],
        worktreeOverview: {
          agents: [
            {
              codebases: [
                {
                  codebase: { id: "codebase-1" },
                  worktrees: [{ id: "worktree-1", primary: true }],
                },
              ],
            },
          ],
        },
      } as never;
    }
    if (operation.includes("mutation DiscoverBuildSources")) {
      return {
        discoverBuildSources: [
          { kind: "WORKSPACE", relativePath: "App.xcworkspace" },
        ],
      } as never;
    }
    if (operation.includes("mutation InspectBuildSource")) {
      throw new Error("Xcode metadata is unavailable");
    }
    throw new Error(`Unexpected request: ${operation}`);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("iOS project source card", () => {
  test("saves the repository default destination type and retains it on failure", async () => {
    const original = request.getMockImplementation()!;
    let saves = 0;
    request.mockImplementation(async (query, variables) => {
      if (String(query).includes("mutation UpdateIosAppProject")) {
        saves += 1;
        if (saves > 1) throw new Error("Could not save destination");
        return {
          updateIosAppProject: { defaultDestinationType: "PHYSICAL_DEVICE" },
        } as never;
      }
      return original(query, variables);
    });
    render(<IosProjectSection codebaseId="codebase-1" />);
    const selector = await screen.findByRole("combobox", {
      name: "Default destination type",
    });
    expect(selector.textContent).toContain("Simulator");
    fireEvent.click(selector);
    fireEvent.click(
      await screen.findByRole("option", { name: "Physical Device" }),
    );
    await waitFor(() =>
      expect(selector.textContent).toContain("Physical Device"),
    );
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation UpdateIosAppProject"),
      {
        id: "project-1",
        defaultDestinationType: "PHYSICAL_DEVICE",
      },
    );
    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: "Simulator" }));
    expect(await screen.findByText("Could not save destination")).toBeDefined();
    expect(selector.textContent).toContain("Physical Device");
  });

  test("uses a wide configuration dialog with labeled icon previews", async () => {
    render(<IosProjectSection codebaseId="codebase-1" />);

    expect(await screen.findByText("Legacy Development")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("sm:max-w-5xl");

    const iconSelect = within(dialog).getByRole("button", {
      name: "Icon: Build",
    });
    fireEvent.pointerDown(iconSelect, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const terminalOption = await screen.findByRole("menuitemradio", {
      name: "Command line",
    });
    expect(terminalOption.querySelector("svg")).not.toBeNull();
    expect(
      screen.getByRole("menuitemradio", { name: "Security" }),
    ).toBeDefined();
    expect(
      screen.getByRole("menuitemradio", { name: "Feature" }),
    ).toBeDefined();
    fireEvent.click(terminalOption);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("retains unavailable saved selections and stale metadata after reparse failure", async () => {
    render(<IosProjectSection codebaseId="codebase-1" />);

    expect(await screen.findByText("Legacy Development")).toBeDefined();
    expect(screen.getByText("RemovedScheme · LegacyDebug")).toBeDefined();
    expect(screen.getByText(/stale metadata/)).toBeDefined();
    expect(screen.getByText("Scheme was removed")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("TestPlan")).toBeDefined();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation DiscoverBuildSources"),
        expect.anything(),
      ),
    );
    const scheme = within(dialog).getByRole("combobox", { name: "Scheme" });
    fireEvent.click(scheme);
    const search = await screen.findByRole("combobox", {
      name: /search schemes/i,
    });
    fireEvent.change(search, { target: { value: "Removed" } });
    expect(
      await screen.findByRole("option", {
        name: "RemovedScheme · saved value unavailable",
      }),
    ).toBeDefined();
    expect(screen.queryByRole("option", { name: "CurrentScheme" })).toBeNull();
    fireEvent.keyDown(search, { key: "Escape" });

    fireEvent.click(within(dialog).getByRole("button", { name: "Reparse" }));
    expect(
      await within(dialog).findByText("Xcode metadata is unavailable"),
    ).toBeDefined();
    expect(within(dialog).getByText("stale metadata")).toBeDefined();
    expect(within(dialog).getByText("Error")).toBeDefined();
    expect(scheme.textContent).toContain("RemovedScheme");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("waits for a slow Xcode parse in the edit dialog", async () => {
    const { controlPlaneRequest: actualRequest } = await vi.importActual<
      typeof import("@/lib/control-plane-client")
    >("@/lib/control-plane-client");
    const original = request.getMockImplementation()!;
    request.mockImplementation((query, variables, options) =>
      query.includes("mutation InspectBuildSource")
        ? actualRequest(query, variables, options)
        : original(query, variables, options),
    );
    vi.stubGlobal("fetch", async (_url: string, { signal }: RequestInit) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 320_000));
      signal?.throwIfAborted();
      return Response.json({
        data: {
          inspectBuildSource: {
            source: { kind: "WORKSPACE", relativePath: "App.xcworkspace" },
            schemes: ["RemovedScheme"],
            configurations: ["LegacyDebug"],
            testPlans: ["TestPlan"],
          },
        },
      });
    });

    render(<IosProjectSection codebaseId="codebase-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = within(await screen.findByRole("dialog"));
    const reparse = dialog.getByRole<HTMLButtonElement>("button", {
      name: "Reparse",
    });

    vi.useFakeTimers();
    fireEvent.click(reparse);
    expect(reparse.disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(320_000));

    expect(dialog.getByText("Valid")).toBeDefined();
    expect(reparse.disabled).toBe(false);
  });

  test.each([
    {
      name: "inspects only the latest pending scheme after an in-flight parse",
      close: false,
    },
    {
      name: "discards pending scheme inspections when the editor closes",
      close: true,
    },
  ])("$name", async ({ close }) => {
    const original = request.getMockImplementation()!;
    const first = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const inspect = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(latest.promise);
    request.mockImplementation((query, variables, options) =>
      query.includes("mutation InspectBuildSource")
        ? (inspect(variables?.input) as never)
        : original(query, variables, options),
    );

    render(<IosProjectSection codebaseId="codebase-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = within(await screen.findByRole("dialog"));
    const scheme = dialog.getByRole("combobox", { name: "Scheme" });
    const reparse = dialog.getByRole<HTMLButtonElement>("button", {
      name: "Reparse",
    });
    for (const name of ["CurrentScheme", "NextScheme", "LatestScheme"]) {
      fireEvent.click(scheme);
      fireEvent.click(await screen.findByRole("option", { name }));
    }

    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ scheme: "CurrentScheme" }),
    );
    expect(reparse.disabled).toBe(true);

    const metadata = {
      source: { kind: "WORKSPACE", relativePath: "App.xcworkspace" },
      configurations: ["LegacyDebug"],
      testPlans: ["TestPlan"],
    };
    if (close) {
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    await act(async () => {
      first.resolve({
        inspectBuildSource: { ...metadata, schemes: ["CurrentScheme"] },
      });
    });
    if (close) {
      expect(inspect).toHaveBeenCalledTimes(1);
      return;
    }
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ scheme: "LatestScheme" }),
    );
    expect(scheme.textContent).toBe("LatestScheme");
    expect(dialog.getByText("Error")).toBeDefined();
    expect(reparse.disabled).toBe(true);

    await act(async () => {
      latest.resolve({
        inspectBuildSource: { ...metadata, schemes: ["LatestScheme"] },
      });
    });
    expect(dialog.getByText("Valid")).toBeDefined();
    expect(reparse.disabled).toBe(false);
  });

  test("saves a shared Xcode and independent tvOS override, keeping the picker authoritative over raw JSON", async () => {
    const current = "/Applications/Xcode.app/Contents/Developer";
    const beta = "/Applications/Xcode Beta.app/Contents/Developer";
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables) => {
      if (query.includes("query IosProjectSection")) {
        const data = (await fallback(query, variables)) as {
          iosAppProject: {
            configurations: Array<{
              advancedSettings: Record<string, unknown>;
            }>;
          };
          worktreeOverview: {
            agents: Array<{ agent: { capabilities: string[] } }>;
          };
        };
        data.worktreeOverview.agents[0]!.agent = {
          capabilities: ["ios.xcodes.inspect"],
        };
        data.iosAppProject.configurations[0]!.advancedSettings.xcodeDeveloperDir =
          current;
        return data as never;
      }
      if (query.includes("mutation DiscoverBuildXcodes")) {
        return {
          discoverBuildXcodes: [
            {
              version: "26.3",
              buildNumber: "26C1",
              developerDir: current,
              isDefault: true,
            },
            {
              version: "27.1",
              buildNumber: "27B1",
              developerDir: beta,
              isDefault: false,
            },
          ],
        } as never;
      }
      if (query.includes("mutation InspectBuildSource")) {
        return {
          inspectBuildSource: {
            source: { kind: "WORKSPACE", relativePath: "App.xcworkspace" },
            schemes: ["RemovedScheme"],
            configurations: ["LegacyDebug"],
            platforms: ["IOS", "TVOS"],
            testPlans: [],
          },
        } as never;
      }
      if (query.includes("mutation SaveBuildConfiguration"))
        return { saveBuildConfiguration: { id: "configuration-1" } } as never;
      if (query.includes("mutation ReparseSavedBuildConfiguration"))
        return {
          reparseBuildConfiguration: { id: "observation-1", status: "VALID" },
        } as never;
      return fallback(query, variables);
    });
    render(<IosProjectSection codebaseId="codebase-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const editor = within(await screen.findByRole("dialog"));
    const json = editor.getByLabelText<HTMLTextAreaElement>(
      "Normalized advanced settings (JSON)",
    );
    expect(json.value).not.toContain("xcodeDeveloperDir");
    fireEvent.change(json, {
      target: {
        value: JSON.stringify({
          xcodeDeveloperDir: "/tmp/Hidden.app",
          codeCoverage: true,
        }),
      },
    });
    const shared = editor.getByRole("combobox", { name: "Xcode" });
    await waitFor(() => expect(shared.textContent).toContain("Xcode 26.3"));
    fireEvent.click(shared);
    fireEvent.click(
      await screen.findByRole("option", { name: /^Xcode 27\.1/ }),
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation InspectBuildSource"),
        {
          input: expect.objectContaining({ xcodeDeveloperDir: beta }),
        },
        expect.anything(),
      ),
    );
    fireEvent.click(editor.getByRole("checkbox", { name: "tvOS" }));
    fireEvent.click(editor.getByRole("button", { name: "Edit tvOS settings" }));
    const platform = within(
      await screen.findByRole("dialog", { name: "Edit tvOS settings" }),
    );
    const picker = platform.getByRole("combobox", { name: "Xcode" });
    expect(picker.textContent).toContain("Use shared");
    expect(picker.textContent).toContain(beta);
    fireEvent.click(picker);
    fireEvent.click(
      await screen.findByRole("option", { name: /^Agent default/ }),
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation InspectBuildSource"),
        {
          input: expect.objectContaining({
            xcodeDeveloperDir: null,
            platform: "TVOS",
          }),
        },
        expect.anything(),
      ),
    );
    const use = platform.getByRole<HTMLButtonElement>("button", {
      name: "Use settings",
    });
    await waitFor(() => expect(use.disabled).toBe(false));
    fireEvent.click(use);
    fireEvent.click(await editor.findByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation SaveBuildConfiguration"),
        {
          input: expect.objectContaining({
            advancedSettings: expect.objectContaining({
              xcodeDeveloperDir: beta,
              codeCoverage: true,
            }),
            platformConfigurations: [
              { platform: "IOS" },
              {
                platform: "TVOS",
                advancedSettings: { xcodeDeveloperDir: null },
              },
            ],
          }),
        },
      ),
    );
    expect(
      request.mock.calls.filter(([query]) =>
        query.includes("mutation DiscoverBuildXcodes"),
      ),
    ).toHaveLength(1);
  });

  test("saves a tvOS scheme override independently of the shared scheme", async () => {
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables) => {
      if (query.includes("mutation InspectBuildSource")) {
        return {
          inspectBuildSource: {
            source: { kind: "WORKSPACE", relativePath: "App.xcworkspace" },
            schemes: ["RemovedScheme", "TVApp"],
            configurations: ["LegacyDebug"],
            platforms: ["TVOS"],
            testPlans: ["TestPlan"],
          },
        } as never;
      }
      if (query.includes("mutation SaveBuildConfiguration")) {
        return { saveBuildConfiguration: { id: "configuration-1" } } as never;
      }
      if (query.includes("mutation ReparseSavedBuildConfiguration")) {
        return {
          reparseBuildConfiguration: { id: "observation-1", status: "VALID" },
        } as never;
      }
      return original(query, variables);
    });
    render(<IosProjectSection codebaseId="codebase-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "tvOS" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit tvOS settings" }));
    const editor = within(
      await screen.findByRole("dialog", { name: "Edit tvOS settings" }),
    );
    fireEvent.click(await editor.findByRole("combobox", { name: "Scheme" }));
    fireEvent.click(await screen.findByRole("option", { name: "TVApp" }));
    const useSettings = editor.getByRole("button", { name: "Use settings" });
    await waitFor(() =>
      expect(useSettings.hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(useSettings);
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation SaveBuildConfiguration"),
        {
          input: expect.objectContaining({
            scheme: "RemovedScheme",
            platformConfigurations: [
              { platform: "IOS" },
              { platform: "TVOS", scheme: "TVApp" },
            ],
          }),
        },
      ),
    );
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation ReparseSavedBuildConfiguration"),
      {
        configurationId: "configuration-1",
        worktreeId: "worktree-1",
        requestId: expect.any(String),
      },
      { timeoutMs: 350_000 },
    );
  });
});
