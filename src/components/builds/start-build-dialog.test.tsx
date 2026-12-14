import { serverUrlFixture } from "../../../test/fixtures/server-urls";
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

import { StartBuildButton, WorktreeCoverageButton } from "./start-build-dialog";
import type { BuildDestination, IosAppProject } from "./types";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
}));

const navigation = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({
    children,
    href,
    ...props
  }: React.ComponentProps<"a"> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: navigation.push }),
}));

const request = vi.mocked(controlPlaneRequest);
type DestinationResponse = { inspectBuildDestinations: BuildDestination[] };

const otherXcode = {
  version: "27.1",
  buildNumber: "27B1",
  developerDir: "/Applications/Xcode Beta.app/Contents/Developer",
  isDefault: false,
};
const defaultXcode = {
  version: "26.3",
  buildNumber: "26C1",
  developerDir: "/Applications/Xcode.app/Contents/Developer",
  isDefault: true,
};

async function chooseXcode(name: RegExp) {
  fireEvent.click(await screen.findByRole("combobox", { name: "Xcode" }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

const liveDestination: BuildDestination = {
  type: "SIMULATOR",
  id: "SIM-1",
  name: "iPhone 17 Pro",
  platform: "iOS Simulator",
  osVersion: "26.0",
  state: "Booted",
};

let urlSettings = serverUrlFixture;
let agentCapabilities: string[];
const now = new Date().toISOString();
const observation = {
  id: "observation-1",
  scopeKey: "worktree:worktree-1",
  status: "VALID" as const,
  schemes: ["App"],
  configurations: ["Debug", "Release"],
  testPlans: [],
  error: null,
  stale: false,
  headSha: "abc123",
  xcodeVersion: "Xcode 26.0",
  lastParseAttemptAt: now,
  lastParsedAt: now,
};

beforeEach(() => {
  urlSettings = serverUrlFixture;
  agentCapabilities = [];
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  navigation.push.mockReset();
  request.mockImplementation(async (query) => {
    const operation = String(query);
    if (operation.includes("query StartBuildProject")) {
      return {
        builds: { items: [] },
        codebase: {
          agent: {
            id: "agent-1",
            name: "Build Mac",
            hostname: "build-mac.local",
            capabilities: agentCapabilities,
          },
        },
        iosAppProject: {
          id: "project-1",
          type: "IOS_APP",
          defaultDestinationType: "SIMULATOR",
          configurations: [
            {
              id: "configuration-1",
              name: "Development",
              iconKey: "hammer",
              source: {
                id: "source-1",
                kind: "WORKSPACE",
                relativePath: "App.xcworkspace",
              },
              scheme: "App",
              buildConfiguration: "Debug",
              defaultAction: "BUILD",
              advancedSettings: {},
              observation,
              createdAt: now,
              updatedAt: now,
            },
          ],
          allowedScripts: [
            {
              position: 0,
              script: {
                id: "script-1",
                name: "Generate Sources",
                preBuildScript: "console.log('generate')",
                postBuildScript: null,
                enabledByDefault: true,
                timeoutSeconds: 60,
                failureBehavior: "FAIL_BUILD",
              },
            },
          ],
        },
      } as never;
    }
    if (operation.includes("query StartBuildPriorBuilds")) {
      return { builds: { items: [] } } as never;
    }
    if (operation.includes("mutation DiscoverBuildXcodes")) {
      return { discoverBuildXcodes: [defaultXcode, otherXcode] } as never;
    }
    if (operation.includes("mutation InspectStartBuildPlatformSource")) {
      return {
        inspectBuildSource: { ...observation, schemes: ["App", "TVApp"] },
      } as never;
    }
    if (operation.includes("mutation ReparseStartBuild")) {
      return { reparseBuildConfiguration: observation } as never;
    }
    if (operation.includes("mutation InspectStartBuildDestinations")) {
      return {
        inspectBuildDestinations: [
          {
            type: "SIMULATOR",
            id: "generic-ios-simulator",
            name: "Any iOS Simulator",
            platform: "iOS Simulator",
            osVersion: null,
            state: null,
            generic: true,
          },
          {
            type: "PHYSICAL_DEVICE",
            id: "generic-ios",
            name: "Any Physical iOS Device",
            platform: "iOS",
            osVersion: null,
            state: null,
            generic: true,
          },
          {
            type: "SIMULATOR",
            id: "SIM-1",
            name: "iPhone 17 Pro",
            platform: "iOS Simulator",
            osVersion: "26.0",
            state: "Booted",
          },
          {
            type: "PHYSICAL_DEVICE",
            id: "DEVICE-1",
            name: "iPhone",
            platform: "iOS",
            osVersion: "26.0",
            state: "connected",
          },
        ],
      } as never;
    }
    if (operation.includes("query ExportSigningInventory")) {
      return {
        signingAgents: [{ supported: true }],
        signingCertificates: [
          {
            sha1: "API-CERT",
            name: "Apple Development: Created via API (API123)",
            teamId: "API123",
            hasPrivateKey: true,
            installedAgents: [{ id: "agent-1" }],
          },
          {
            sha1: "OTHER-CERT",
            name: "Apple Distribution: Other Team (OTHER123)",
            teamId: "OTHER123",
            hasPrivateKey: true,
            installedAgents: [{ id: "agent-1" }],
          },
        ],
        signingProfiles: [
          {
            uuid: "PROFILE-APP",
            name: "Example Development",
            profileType: "DEVELOPMENT",
            bundleId: "com.example.app",
            teamId: "TEAM123",
            platforms: ["iOS"],
            expiresAt: "2030-01-01T00:00:00.000Z",
            expired: false,
            certificateSha1s: ["API-CERT"],
            installedAgents: [{ id: "agent-1" }],
          },
          {
            uuid: "PROFILE-WATCH",
            name: "Example Watch Development",
            profileType: "DEVELOPMENT",
            bundleId: "com.example.app.WatchKitApp",
            teamId: "TEAM123",
            platforms: ["iOS"],
            expiresAt: "2030-01-01T00:00:00.000Z",
            expired: false,
            certificateSha1s: ["API-CERT"],
            installedAgents: [{ id: "agent-1" }],
          },
          {
            uuid: "PROFILE-OTHER",
            name: "Other Enterprise Profile",
            profileType: "ENTERPRISE",
            bundleId: "com.example.other",
            teamId: "OTHER123",
            platforms: ["iOS"],
            expiresAt: "2030-01-01T00:00:00.000Z",
            expired: false,
            certificateSha1s: ["OTHER-CERT"],
            installedAgents: [{ id: "agent-1" }],
          },
        ],
      } as never;
    }
    if (operation.includes("mutation InspectStartBuildSigningRequirements")) {
      return {
        inspectBuildSource: {
          signingRequirements: [
            {
              bundleId: "com.example.app",
              name: "Example",
              target: "App",
              platform: "iOS",
              teamId: "TEAM123",
              provisioningProfileSpecifier: "Example Development",
            },
            {
              bundleId: "com.example.app.WatchKitApp",
              name: "Example Watch",
              target: "Example watchOS App",
              platform: "watchOS",
              teamId: "TEAM123",
              provisioningProfileSpecifier: "Example Watch Development",
            },
          ],
        },
      } as never;
    }
    if (operation.includes("mutation StartIosBuild")) {
      return { startBuild: { id: "build-1" } } as never;
    }
    throw new Error(`Unexpected request: ${operation}`);
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("StartBuildDialog", () => {
  test("matches previous test products by resolved installation and Apple build, including manual aliases", async () => {
    const fallback = request.getMockImplementation()!;
    agentCapabilities = ["ios.xcodes.inspect"];
    request.mockImplementation(async (query, variables) => {
      if (query.includes("query StartBuildProject")) {
        const result = (await fallback(query, variables)) as {
          iosAppProject: IosAppProject;
        };
        result.iosAppProject.configurations[0]!.defaultAction =
          "TEST_WITHOUT_BUILDING";
        return result as never;
      }
      if (query.includes("query StartBuildPriorBuilds")) {
        return {
          builds: {
            items: [
              { ...defaultXcode, buildNumber: "26C0" },
              otherXcode,
              defaultXcode,
            ].map((xcode, index) => ({
              id: `prior-${index}`,
              action: "BUILD_FOR_TESTING",
              createdAt: now,
              destinationType: "SIMULATOR",
              snapshot: {
                xcode,
                configuration: {
                  id: "configuration-1",
                  advancedSettings: {
                    xcodeDeveloperDir:
                      index === 2 ? defaultXcode.developerDir : null,
                  },
                },
              },
            })),
          },
        } as never;
      }
      if (query.includes("mutation InspectStartBuildDestinations")) {
        return { inspectBuildDestinations: [liveDestination] } as never;
      }
      if (query.includes("mutation ResolveBuildXcode")) {
        return { resolveBuildXcode: otherXcode } as never;
      }
      return fallback(query, variables);
    });
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    expect(
      await screen.findByText(/uses Build for Testing prior-2/),
    ).toBeDefined();
    await chooseXcode(/^Xcode 27\.1/);
    expect(
      await screen.findByText(/uses Build for Testing prior-1/),
    ).toBeDefined();
    await chooseXcode(/^Enter a path/);
    fireEvent.change(
      screen.getByRole("textbox", { name: "Xcode path on the build agent" }),
      {
        target: { value: "/Applications/Alias.app" },
      },
    );
    expect(
      await screen.findByText(/uses Build for Testing prior-1/),
    ).toBeDefined();
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation ResolveBuildXcode"),
      {
        worktreeId: "worktree-1",
        xcodeDeveloperDir: "/Applications/Alias.app/Contents/Developer",
      },
    );
  });

  test("uses the selected Xcode for inspection, test products and submission, rejecting stale destination and source responses", async () => {
    const fallback = request.getMockImplementation()!;
    agentCapabilities = ["ios.xcodes.inspect"];
    const slowDestinations = Promise.withResolvers<DestinationResponse>();
    const slowInspection = Promise.withResolvers();
    const savedPin = "/Applications/Saved.app/Contents/Developer";
    request.mockImplementation(async (query, variables) => {
      if (query.includes("query StartBuildProject")) {
        const result = (await fallback(query, variables)) as {
          iosAppProject: IosAppProject;
        };
        Object.assign(result.iosAppProject.configurations[0]!, {
          advancedSettings: { xcodeDeveloperDir: savedPin },
          defaultAction: "TEST_WITHOUT_BUILDING",
        });
        return result as never;
      }
      if (query.includes("query StartBuildPriorBuilds")) {
        return {
          builds: {
            items: [
              savedPin,
              defaultXcode.developerDir,
              otherXcode.developerDir,
            ].map((xcodeDeveloperDir, index) => ({
              id: `prior-${index}`,
              action: "BUILD_FOR_TESTING",
              createdAt: now,
              destinationType: "SIMULATOR",
              snapshot: {
                configuration: {
                  id: "configuration-1",
                  advancedSettings: { xcodeDeveloperDir },
                },
              },
            })),
          },
        } as never;
      }
      const input = variables?.input as { xcodeDeveloperDir?: string };
      if (query.includes("mutation InspectStartBuildDestinations")) {
        if (input.xcodeDeveloperDir === defaultXcode.developerDir)
          return (await slowDestinations.promise) as never;
        return {
          inspectBuildDestinations: [
            {
              ...liveDestination,
              name: input.xcodeDeveloperDir ? "Fresh device" : "Saved device",
            },
          ],
        } as never;
      }
      if (
        query.includes("mutation InspectStartBuildPlatformSource") &&
        input.xcodeDeveloperDir === defaultXcode.developerDir
      )
        return (await slowInspection.promise) as never;
      return fallback(query, variables);
    });
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    expect(
      await screen.findByText(/wasn’t found during discovery/),
    ).toBeDefined();
    expect(
      screen.getByRole("combobox", { name: "Xcode" }).textContent,
    ).toContain(savedPin);
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation DiscoverBuildXcodes"),
      { worktreeId: "worktree-1", requestId: expect.any(String) },
    );
    expect(
      await screen.findByText(/uses Build for Testing prior-0/),
    ).toBeDefined();
    await chooseXcode(/^Xcode 26\.3 \(26C1\)/);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation InspectStartBuildPlatformSource"),
        {
          input: expect.objectContaining({
            xcodeDeveloperDir: defaultXcode.developerDir,
          }),
        },
        expect.anything(),
      ),
    );
    expect(
      screen
        .getByRole("button", { name: "Start Build" })
        .hasAttribute("disabled"),
    ).toBe(true);
    await chooseXcode(/^Xcode 27\.1 \(27B1\)/);
    const device = screen.getByRole("combobox", { name: "Device" });
    await waitFor(() => expect(device.textContent).toContain("Fresh device"));
    await act(async () => {
      slowDestinations.resolve({
        inspectBuildDestinations: [
          { ...liveDestination, name: "Stale device" },
        ],
      });
      slowInspection.reject(new Error("Stale inspection"));
    });
    expect(device.textContent).toContain("Fresh device");
    expect(screen.queryByText("Stale inspection")).toBeNull();
    expect(
      screen.getByText(/uses Build for Testing prior-2/).textContent,
    ).toContain(`DEVELOPER_DIR='${otherXcode.developerDir}' xcrun xcodebuild`);
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation InspectStartBuildDestinations"),
      {
        input: expect.objectContaining({
          xcodeDeveloperDir: otherXcode.developerDir,
        }),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        {
          input: expect.objectContaining({
            advancedSettings: expect.objectContaining({
              xcodeDeveloperDir: otherXcode.developerDir,
              priorBuildForTestingId: "prior-2",
            }),
          }),
        },
      ),
    );
    expect(
      request.mock.calls.some(([query]) =>
        query.includes("mutation ReparseStartBuild"),
      ),
    ).toBe(false);
  });

  test("requires an explicit agent default override to build a pinned configuration on a legacy agent", async () => {
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables) => {
      if (query.includes("query StartBuildProject")) {
        const result = (await fallback(query, variables)) as {
          iosAppProject: IosAppProject;
        };
        result.iosAppProject.configurations[0]!.advancedSettings = {
          xcodeDeveloperDir: otherXcode.developerDir,
        };
        return result as never;
      }
      return fallback(query, variables);
    });
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    expect(
      await screen.findByText(/Update the build agent to select/),
    ).toBeDefined();
    const start = screen.getByRole("button", { name: "Start Build" });
    expect(start.hasAttribute("disabled")).toBe(true);
    expect(
      request.mock.calls.some(([query]) =>
        query.includes("mutation DiscoverBuildXcodes"),
      ),
    ).toBe(false);
    await chooseXcode(/^Agent default/);
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("mutation InspectStartBuildDestinations"),
      {
        input: expect.objectContaining({ xcodeDeveloperDir: null }),
      },
    );
    fireEvent.click(start);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        {
          input: expect.objectContaining({
            advancedSettings: expect.objectContaining({
              xcodeDeveloperDir: null,
            }),
          }),
        },
      ),
    );
  });
  test.each([
    {
      preferred: "PHYSICAL_DEVICE",
      action: "BUILD",
      selected: "Physical Device",
    },
    { preferred: "SIMULATOR", action: "BUILD", selected: "Simulator" },
    { preferred: "SIMULATOR", action: "ARCHIVE", selected: "Physical Device" },
    { preferred: "PHYSICAL_DEVICE", action: "TEST", selected: "Simulator" },
  ] as const)(
    "selects $selected for $action with $preferred preferred",
    async ({ preferred, action, selected }) => {
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (query, variables) => {
        if (String(query).includes("query StartBuildProject")) {
          const data = (await original(query, variables)) as {
            iosAppProject: IosAppProject;
          };
          data.iosAppProject.defaultDestinationType = preferred;
          data.iosAppProject.configurations[0]!.defaultAction = action;
          return data as never;
        }
        if (
          action === "TEST" &&
          String(query).includes("mutation InspectStartBuildDestinations")
        ) {
          return { inspectBuildDestinations: [liveDestination] } as never;
        }
        return original(query, variables);
      });
      render(
        <StartBuildButton
          codebaseId="codebase-1"
          worktreeId={`default-${preferred}-${action}`}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Build" }));
      const device = await screen.findByRole("combobox", { name: "Device" });
      await waitFor(() =>
        expect(device.getAttribute("aria-busy")).toBe("false"),
      );
      expect(
        screen
          .getByRole("tab", { name: selected })
          .getAttribute("aria-selected"),
      ).toBe("true");
    },
  );

  test("suggests destination defaults until a server URL is explicitly selected", async () => {
    urlSettings = {
      ...serverUrlFixture,
      simulatorDefaultServerUrlKind: "REMOTE",
      physicalDefaultServerUrlKind: "PROXY",
    };
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await screen.findByRole("button", { name: /Development/ });
    const selector = screen.getByRole("combobox", { name: "Server URL" });
    await waitFor(() => expect(selector.textContent).toContain("Remote"));
    fireEvent.click(screen.getByRole("tab", { name: "Physical Device" }));
    expect(selector.textContent).toContain("Proxy");
    fireEvent.click(screen.getByRole("tab", { name: "Simulator" }));
    expect(selector.textContent).toContain("Remote");
    selector.focus();
    fireEvent.keyDown(selector, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: /Local/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Physical Device" }));
    expect(selector.textContent).toContain("Local");
    const start = screen.getByRole("button", { name: "Start Build" });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    fireEvent.click(start);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        { input: expect.objectContaining({ serverUrlKind: "LOCAL" }) },
      ),
    );
  });

  test.each(["Cancel", "Use settings"])(
    "handles %s after reopening Custom without mixing saved settings",
    async (editorAction) => {
      agentCapabilities = ["ios.xcodes.inspect"];
      const defaultImplementation = request.getMockImplementation()!;
      request.mockImplementation(async (query, variables) => {
        const operation = String(query);
        if (operation.includes("query StartBuildProject")) {
          const data = (await defaultImplementation(query, variables)) as {
            iosAppProject: IosAppProject;
          };
          Object.assign(data.iosAppProject.configurations[0]!, {
            defaultAction: "ARCHIVE",
            autoExport: true,
            advancedSettings: {
              developmentTeam: "SAVEDTEAM",
              buildSettingOverrides: { ONLY_ACTIVE_ARCH: "NO" },
            },
            exportSettings: {
              method: "APP_STORE_CONNECT",
              teamId: "SAVEDTEAM",
            },
          });
          return data as never;
        }
        if (operation.includes("mutation DiscoverBuildXcodes")) {
          throw new Error("No inventory");
        }
        if (operation.includes("mutation DiscoverBuildSources")) {
          return {
            discoverBuildSources: [
              { kind: "WORKSPACE", relativePath: "Custom.xcworkspace" },
            ],
          } as never;
        }
        if (operation.includes("mutation InspectBuildSource")) {
          return {
            inspectBuildSource: {
              source: {
                kind: "WORKSPACE",
                relativePath: "Custom.xcworkspace",
              },
              schemes: ["CustomApp"],
              configurations: ["Debug"],
              testPlans: [],
              signingRequirements: [],
              headSha: "abc123",
              xcodeVersion: "Xcode 26.0",
            },
          } as never;
        }
        return defaultImplementation(query, variables);
      });

      render(
        <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Build" }));
      const saved = await screen.findByRole("button", { name: /Development/ });
      const custom = screen.getByRole("button", { name: /^Custom / });
      fireEvent.click(custom);
      let editor = screen.getByRole("region", { name: "Custom build" });
      expect(
        await within(editor).findByText(/Couldn’t list Xcode installations/),
      ).toBeDefined();
      await chooseXcode(/^Enter a path/);
      const path = within(editor).getByRole("textbox", {
        name: "Xcode path on the build agent",
      });
      const source = within(editor).getByRole("combobox", {
        name: "Xcode source",
      });
      fireEvent.change(path, {
        target: { value: "/Library/Developer/CommandLineTools" },
      });
      expect(source.hasAttribute("disabled")).toBe(true);
      fireEvent.change(path, {
        target: { value: "/Applications/Xcode Beta.app" },
      });
      await waitFor(() => expect(source.hasAttribute("disabled")).toBe(false));
      fireEvent.click(source);
      fireEvent.click(
        await screen.findByRole("option", { name: "Custom.xcworkspace" }),
      );
      const useSettings = within(editor).getByRole("button", {
        name: "Use settings",
      });
      await waitFor(() =>
        expect(useSettings.hasAttribute("disabled")).toBe(false),
      );
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation InspectBuildSource"),
        {
          input: expect.objectContaining({
            xcodeDeveloperDir: otherXcode.developerDir,
          }),
        },
        expect.anything(),
      );
      fireEvent.click(useSettings);

      fireEvent.click(saved);
      fireEvent.click(custom);
      expect(custom.getAttribute("aria-pressed")).toBe("true");
      expect(saved.getAttribute("aria-pressed")).toBe("false");
      editor = screen.getByRole("region", { name: "Custom build" });
      fireEvent.click(
        within(editor).getByRole("button", { name: editorAction }),
      );

      const cancelled = editorAction === "Cancel";
      expect(saved.getAttribute("aria-pressed")).toBe(String(cancelled));
      expect(custom.getAttribute("aria-pressed")).toBe(String(!cancelled));
      const start = screen.getByRole("button", { name: "Start Build" });
      await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
      fireEvent.click(start);
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("mutation StartIosBuild"),
          {
            input: expect.objectContaining(
              cancelled
                ? {
                    configurationId: "configuration-1",
                    action: "ARCHIVE",
                    exportWhenComplete: true,
                    advancedSettings: expect.objectContaining({
                      developmentTeam: "SAVEDTEAM",
                      buildSettingOverrides: { ONLY_ACTIVE_ARCH: "NO" },
                    }),
                    exportSettings: expect.objectContaining({
                      method: "APP_STORE_CONNECT",
                      teamId: "SAVEDTEAM",
                    }),
                  }
                : {
                    customConfiguration: {
                      sourceKind: "WORKSPACE",
                      sourcePath: "Custom.xcworkspace",
                      scheme: "CustomApp",
                      buildConfiguration: "Debug",
                    },
                    action: "BUILD",
                    exportWhenComplete: false,
                    advancedSettings: expect.objectContaining({
                      xcodeDeveloperDir: otherXcode.developerDir,
                      buildSettingOverrides: {},
                    }),
                    exportSettings: null,
                  },
            ),
          },
        ),
      );
    },
  );

  test("allows a generic build to start while live destinations refresh", async () => {
    const defaultImplementation = request.getMockImplementation()!;
    let finishDestinationRefresh: (() => void) | undefined;
    request.mockImplementation(async (query, variables) => {
      if (String(query).includes("mutation InspectStartBuildDestinations")) {
        await new Promise<void>((resolve) => {
          finishDestinationRefresh = resolve;
        });
        return {
          inspectBuildDestinations: [],
        } as never;
      }
      return defaultImplementation(query, variables);
    });

    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));

    const start = await screen.findByRole("button", { name: "Start Build" });
    await waitFor(() =>
      expect((start as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.getAllByText(/Any iOS Simulator/).length).toBeGreaterThan(0);
    expect(
      screen.getByRole("status", { name: "Loading devices…" }),
    ).toBeDefined();
    expect(
      screen
        .getByRole("combobox", { name: "Device" })
        .getAttribute("aria-busy"),
    ).toBe("true");
    fireEvent.click(start);

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        expect.objectContaining({
          input: expect.objectContaining({
            destination: expect.objectContaining({
              id: "generic-ios-simulator",
              generic: true,
            }),
          }),
        }),
      ),
    );
    finishDestinationRefresh?.();
  });

  test.each([
    { name: "live devices", destinations: [liveDestination] },
    { name: "no live devices", destinations: [] },
  ])(
    "finishes the device loading indicator with $name",
    async ({ destinations }) => {
      const defaultImplementation = request.getMockImplementation()!;
      const refresh = Promise.withResolvers<DestinationResponse>();
      request.mockImplementation(async (query, variables) => {
        if (String(query).includes("mutation InspectStartBuildDestinations")) {
          return (await refresh.promise) as never;
        }
        return defaultImplementation(query, variables);
      });

      render(
        <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Build" }));
      await screen.findByRole("status", { name: "Loading devices…" });
      const device = screen.getByRole("combobox", { name: "Device" });
      expect(device.hasAttribute("disabled")).toBe(false);

      await act(async () => {
        refresh.resolve({ inspectBuildDestinations: destinations });
      });

      expect(
        screen.queryByRole("status", { name: "Loading devices…" }),
      ).toBeNull();
      expect(device.getAttribute("aria-busy")).toBe("false");
      if (!destinations.length) {
        expect(device.hasAttribute("disabled")).toBe(true);
        expect(
          screen
            .getByRole("button", { name: "Start Build" })
            .hasAttribute("disabled"),
        ).toBe(true);
        return;
      }
      expect(device.textContent).toContain("Any iOS Simulator");
      fireEvent.pointerDown(device, {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      });
      expect(
        screen.getByRole("option", { name: "Any iOS Simulator" }),
      ).toBeDefined();
      expect(
        screen.queryByRole("option", { name: /iPhone 17 Pro/ }) !== null,
      ).toBe(destinations.length > 0);
    },
  );

  test("stops indicating loading after a failed device refresh and keeps generic builds available", async () => {
    const defaultImplementation = request.getMockImplementation()!;
    const refresh = Promise.withResolvers<DestinationResponse>();
    request.mockImplementation(async (query, variables) => {
      if (String(query).includes("mutation InspectStartBuildDestinations")) {
        return (await refresh.promise) as never;
      }
      return defaultImplementation(query, variables);
    });

    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await screen.findByRole("status", { name: "Loading devices…" });
    await act(async () => {
      refresh.reject(new Error("Agent unavailable"));
    });

    expect(
      screen.queryByRole("status", { name: "Loading devices…" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("combobox", { name: "Device" })
        .getAttribute("aria-busy"),
    ).toBe("false");
    expect(
      screen.getByText(/The live device list could not be refreshed/)
        .textContent,
    ).toContain("Agent unavailable");
    expect(
      screen
        .getByRole("button", { name: "Start Build" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  test("keeps indicating loading when an older destination request finishes", async () => {
    const defaultImplementation = request.getMockImplementation()!;
    const refreshes = [
      Promise.withResolvers<DestinationResponse>(),
      Promise.withResolvers<DestinationResponse>(),
    ];
    let refreshCount = 0;
    request.mockImplementation(async (query, variables) => {
      if (String(query).includes("mutation InspectStartBuildDestinations")) {
        return (await refreshes[refreshCount++]!.promise) as never;
      }
      return defaultImplementation(query, variables);
    });

    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await screen.findByRole("status", { name: "Loading devices…" });
    fireEvent.click(screen.getByText("Details"));
    const action = within(screen.getByText("Action").parentElement!).getByRole(
      "combobox",
    );
    fireEvent.pointerDown(action, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Test" }));
    await waitFor(() => expect(refreshCount).toBe(2));

    await act(async () => {
      refreshes[0]!.resolve({
        inspectBuildDestinations: [
          { ...liveDestination, name: "Old simulator" },
        ],
      });
    });
    expect(
      screen.getByRole("status", { name: "Loading devices…" }),
    ).toBeDefined();
    const device = screen.getByRole("combobox", { name: "Device" });
    expect(device.getAttribute("aria-busy")).toBe("true");
    expect(device.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      refreshes[1]!.resolve({ inspectBuildDestinations: [liveDestination] });
    });
    expect(
      screen.queryByRole("status", { name: "Loading devices…" }),
    ).toBeNull();
    expect(device.getAttribute("aria-busy")).toBe("false");
    expect(device.textContent).toContain("iPhone 17 Pro");
    expect(screen.queryByText(/Old simulator/)).toBeNull();
  });

  test("indicates refresh while cached devices remain selectable and preserves selection", async () => {
    const defaultImplementation = request.getMockImplementation()!;
    const refresh = Promise.withResolvers<DestinationResponse>();
    let refreshCount = 0;
    request.mockImplementation(async (query, variables) => {
      if (String(query).includes("mutation InspectStartBuildDestinations")) {
        refreshCount += 1;
        if (refreshCount > 1) return (await refresh.promise) as never;
      }
      return defaultImplementation(query, variables);
    });

    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await waitFor(() => {
      expect(refreshCount).toBe(1);
      expect(
        screen
          .getByRole("combobox", { name: "Device" })
          .getAttribute("aria-busy"),
      ).toBe("false");
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await screen.findByRole("status", { name: "Loading devices…" });
    const device = screen.getByRole("combobox", { name: "Device" });
    expect(device.hasAttribute("disabled")).toBe(false);
    fireEvent.pointerDown(device, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(
      await screen.findByRole("option", { name: /iPhone 17 Pro/ }),
    );
    expect(device.textContent).toContain("iPhone 17 Pro");
    expect(
      screen
        .getByRole("button", { name: "Start Build" })
        .hasAttribute("disabled"),
    ).toBe(false);

    await act(async () => {
      refresh.resolve({ inspectBuildDestinations: [liveDestination] });
    });
    expect(
      screen.queryByRole("status", { name: "Loading devices…" }),
    ).toBeNull();
    expect(device.textContent).toContain("iPhone 17 Pro");
  });

  test("shows idle paired physical devices as selectable and unavailable devices as disabled", async () => {
    const idle: BuildDestination = {
      type: "PHYSICAL_DEVICE",
      id: "IDLE-DEVICE",
      name: "Idle iPhone",
      platform: "iOS",
      osVersion: "27.0",
      state: "Available (paired)",
      available: true,
    };
    const offline = {
      ...idle,
      id: "OFFLINE-DEVICE",
      name: "Offline iPhone",
      state: "Unavailable",
      available: false,
    };
    const unknown = {
      ...offline,
      id: "UNKNOWN-DEVICE",
      name: "Unknown iPhone",
      state: "Unknown",
    };
    const defaultImplementation = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables) => {
      if (String(query).includes("mutation InspectStartBuildDestinations")) {
        return { inspectBuildDestinations: [offline, unknown, idle] } as never;
      }
      return defaultImplementation(query, variables);
    });
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    const device = await screen.findByRole("combobox", { name: "Device" });
    await waitFor(() => expect(device.getAttribute("aria-busy")).toBe("false"));
    fireEvent.click(screen.getByRole("tab", { name: "Physical Device" }));
    fireEvent.pointerDown(device, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(
      (
        await screen.findByRole("option", {
          name: /Offline iPhone.*Unavailable/,
        })
      ).getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByRole("option", { name: /Unknown iPhone.*Unknown/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    const option = screen.getByRole("option", {
      name: /Idle iPhone.*Available \(paired\)/,
    });
    expect(option.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        { input: expect.objectContaining({ destination: idle }) },
      ),
    );
  });

  test("skips unavailable defaults and clears a device that becomes unavailable during refresh", async () => {
    const idle: BuildDestination = {
      type: "PHYSICAL_DEVICE",
      id: "IDLE-DEVICE",
      name: "Idle iPhone",
      platform: "iOS",
      osVersion: "27.0",
      state: "Available (paired)",
      available: true,
    };
    const refresh = Promise.withResolvers<DestinationResponse>();
    const defaultImplementation = request.getMockImplementation()!;
    let refreshCount = 0;
    request.mockImplementation(async (query, variables) => {
      const operation = String(query);
      if (operation.includes("query StartBuildProject")) {
        const data = (await defaultImplementation(query, variables)) as {
          iosAppProject: IosAppProject;
        };
        data.iosAppProject.configurations[0]!.defaultAction = "TEST";
        return data as never;
      }
      if (operation.includes("mutation InspectStartBuildDestinations")) {
        refreshCount += 1;
        if (refreshCount > 1) return (await refresh.promise) as never;
        return {
          inspectBuildDestinations: [
            {
              ...idle,
              id: "OFFLINE-DEVICE",
              name: "Offline iPhone",
              state: "Unavailable",
              available: false,
            },
            idle,
          ],
        } as never;
      }
      return defaultImplementation(query, variables);
    });
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Device" }).textContent,
      ).toContain("Idle iPhone"),
    );
    expect(
      screen
        .getByRole("button", { name: "Start Build" })
        .hasAttribute("disabled"),
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await screen.findByRole("status", { name: "Loading devices…" });
    const device = screen.getByRole("combobox", { name: "Device" });
    expect(device.textContent).toContain("Idle iPhone");
    await act(async () => {
      refresh.resolve({
        inspectBuildDestinations: [
          { ...idle, state: "Unavailable", available: false },
        ],
      });
    });
    expect(device.textContent).not.toContain("Idle iPhone");
    expect(
      screen
        .getByRole("button", { name: "Start Build" })
        .hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
    expect(
      request.mock.calls.some(([query]) =>
        String(query).includes("mutation StartIosBuild"),
      ),
    ).toBe(false);
    fireEvent.pointerDown(device, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(
      (
        await screen.findByRole("option", { name: /Idle iPhone.*Unavailable/ })
      ).getAttribute("aria-disabled"),
    ).toBe("true");
  });

  test("loads prior builds only when Test Without Building is selected", async () => {
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      request.mock.calls.some(([query]) =>
        String(query).includes("query StartBuildPriorBuilds"),
      ),
    ).toBe(false);

    fireEvent.click(await screen.findByText("Details"));
    const action = within(dialog).getByRole("combobox", { name: "Action" });
    fireEvent.pointerDown(action, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(
      await screen.findByRole("option", { name: "Test without building" }),
    );

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("query StartBuildPriorBuilds"),
        { worktreeId: "worktree-1" },
      ),
    );
  });

  test("parses signing requirements while keeping manual signing overrides available", async () => {
    agentCapabilities = ["ios.xcodes.inspect"];
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("sm:max-w-5xl");
    expect(await screen.findByText("Development")).toBeDefined();
    const sourcePath = screen.getByText("App.xcworkspace");
    expect(sourcePath.className).toContain("truncate");
    expect(sourcePath.parentElement?.className).toContain("min-w-0");
    expect(sourcePath.getAttribute("title")).toBe("App.xcworkspace");
    expect(screen.getByText("Agent: Build Mac")).toBeDefined();
    await chooseXcode(/^Xcode 27\.1 \(27B1\)/);

    const actionField = within(dialog).getByText("Action").parentElement!;
    const actionSelect = within(actionField).getByRole("combobox");
    fireEvent.pointerDown(actionSelect, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Archive" }));
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Export when complete" }),
    );

    const signingStyleField =
      within(dialog).getByText("Signing style").parentElement!;
    const signingStyleSelect = within(signingStyleField).getByRole("combobox");
    fireEvent.pointerDown(signingStyleSelect, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Manual" }));

    const parse = await screen.findByRole("button", {
      name: "Parse project",
    });
    await waitFor(() =>
      expect((parse as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(parse);

    expect(await screen.findByText("com.example.app")).toBeDefined();
    expect(screen.getByText("com.example.app.WatchKitApp")).toBeDefined();
    expect(screen.getByText(/Example Development/)).toBeDefined();
    expect(screen.getByText(/Example Watch Development/)).toBeDefined();

    fireEvent.click(
      within(dialog).getByRole("combobox", { name: "Signing certificate" }),
    );
    const apiCertificate = await screen.findByRole("option", {
      name: /Apple Development: Created via API/,
    });
    expect(apiCertificate).toBeDefined();
    const otherCertificate = screen.getByRole("option", {
      name: /Apple Distribution: Other Team.*May not match selected profiles/,
    });
    expect(otherCertificate.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(otherCertificate);

    fireEvent.change(screen.getByLabelText("Bundle identifier to add"), {
      target: { value: "com.example.app.MissingExtension" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Add bundle identifier" }),
    );
    const [manualBundleId] = await screen.findAllByText(
      "com.example.app.MissingExtension",
    );
    expect(manualBundleId.className).toContain("[overflow-wrap:anywhere]");
    expect(manualBundleId.parentElement?.className).toContain("min-w-0");
    fireEvent.click(
      within(dialog).getByRole("combobox", {
        name: "Provisioning profile for com.example.app.MissingExtension",
      }),
    );
    const otherProfile = await screen.findByRole("option", {
      name: /Other Enterprise Profile.*May not match this bundle/,
    });
    expect(otherProfile.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(otherProfile);

    fireEvent.click(screen.getByRole("button", { name: "Parse again" }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([query]) =>
          String(query).includes(
            "mutation InspectStartBuildSigningRequirements",
          ),
        ),
      ).toHaveLength(2),
    );
    expect(
      await screen.findAllByText("com.example.app.MissingExtension"),
    ).not.toHaveLength(0);
    expect(
      screen.getByRole("button", {
        name: "Remove com.example.app.MissingExtension",
      }),
    ).toBeDefined();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("InspectStartBuildSigningRequirements"),
        expect.objectContaining({
          input: expect.objectContaining({
            scheme: "App",
            configuration: "Debug",
            xcodeDeveloperDir: otherXcode.developerDir,
          }),
        }),
        { timeoutMs: 350_000 },
      ),
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Start Build" }),
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        expect.objectContaining({
          input: expect.objectContaining({
            action: "ARCHIVE",
            exportWhenComplete: true,
            exportSettings: expect.objectContaining({
              provisioningProfiles: {
                "com.example.app": "PROFILE-APP",
                "com.example.app.WatchKitApp": "PROFILE-WATCH",
                "com.example.app.MissingExtension": "PROFILE-OTHER",
              },
              signingCertificate: "OTHER-CERT",
            }),
          }),
        }),
      ),
    );
  });

  test("links to repository settings when builds are not configured", async () => {
    render(
      <StartBuildButton
        buildSettingsHref="/dashboard/codebases/repositories/repository-1"
        codebaseId="codebase-1"
        disabled
        disabledReason="Build settings are missing"
        worktreeId="worktree-1"
      />,
    );

    const buildButton = screen.getByRole("button", { name: "Build" });
    expect(buildButton.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.queryByRole("button", {
        name: "Go to repository settings to configure builds",
      }),
    ).toBeNull();

    fireEvent.click(buildButton);
    let settingsLink = await screen.findByRole("link", {
      name: "Go to repository settings to configure builds",
    });
    expect(settingsLink.getAttribute("href")).toBe(
      "/dashboard/codebases/repositories/repository-1",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("link", {
          name: "Go to repository settings to configure builds",
        }),
      ).toBeNull(),
    );
    fireEvent.mouseEnter(buildButton);
    settingsLink = await screen.findByRole("link", {
      name: "Go to repository settings to configure builds",
    });
    expect(settingsLink).toBeDefined();
  });

  test("shows the test plan with primary settings for test actions", async () => {
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    expect(await screen.findByText("Development")).toBeDefined();
    expect(screen.getByText("Valid")).toBeDefined();
    expect(screen.queryByText("VALID")).toBeNull();

    const dialog = screen.getByRole("dialog");
    fireEvent.click(await screen.findByText("Details"));
    const action = within(dialog).getByRole("combobox", { name: "Action" });
    fireEvent.pointerDown(action, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Test" }));
    const testPlanLabel = await screen.findByText("Test plan");
    expect(testPlanLabel.closest("details")).not.toBeNull();
  });

  test("replays the original batch after a transport failure and retries only rejected platforms after a response", async () => {
    const fallback = request.getMockImplementation()!;
    agentCapabilities = ["ios.xcodes.inspect"];
    let submissions = 0;
    request.mockImplementation(async (query, variables) => {
      const operation = String(query);
      if (operation.includes("query StartBuildProject")) {
        const data = (await fallback(query, variables)) as {
          iosAppProject: IosAppProject;
        };
        data.iosAppProject.configurations[0]!.platformConfigurations = [
          { platform: "IOS" },
          { platform: "TVOS", scheme: "TVApp", defaultAction: "ARCHIVE" },
        ];
        return data as never;
      }
      if (operation.includes("mutation StartPlatformBuilds")) {
        if (++submissions === 1) throw new TypeError("Network disconnected");
        const input = variables?.input as { selections: unknown[] };
        return {
          startBuilds:
            input.selections.length === 2
              ? [
                  { platform: "IOS", build: { id: "ios-build" }, error: null },
                  {
                    platform: "TVOS",
                    build: { id: "rejected-tv-build" },
                    error: "Build agent is busy",
                  },
                ]
              : [{ platform: "TVOS", build: { id: "tv-build" }, error: null }],
        } as never;
      }
      if (
        operation.includes("mutation InspectStartBuildDestinations") &&
        (variables?.input as { platform?: string })?.platform === "TVOS"
      ) {
        return {
          inspectBuildDestinations: [
            {
              platformId: "TVOS",
              platform: "tvOS",
              type: "PHYSICAL_DEVICE",
              id: "generic-tvos",
              name: "Any Physical tvOS Device",
              osVersion: null,
              state: null,
              generic: true,
            },
          ],
        } as never;
      }
      return fallback(query, variables);
    });
    const started = vi.fn();
    render(
      <StartBuildButton
        codebaseId="codebase-1"
        worktreeId="worktree-1"
        onStarted={started}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    await screen.findByRole("combobox", { name: "Device" });
    await chooseXcode(/^Xcode 27\.1/);
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Start Build" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "tvOS" }));
    await chooseXcode(/^Agent default/);
    const startBoth = await screen.findByRole("button", {
      name: "Start 2 Builds",
    });
    await waitFor(() => expect(startBoth.hasAttribute("disabled")).toBe(false));
    fireEvent.click(startBoth);
    const retry = await screen.findByRole("button", {
      name: "Retry submission",
    });
    expect(started).not.toHaveBeenCalled();
    expect(
      screen.getByRole("checkbox", { name: "tvOS" }).closest("[inert]"),
    ).not.toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText("tvOS: Build agent is busy")).toBeDefined();
    expect(started).toHaveBeenCalledTimes(1);
    expect(started).toHaveBeenCalledWith("ios-build");
    expect(
      screen.getByRole("checkbox", { name: "iOS" }).hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
    await waitFor(() => expect(started).toHaveBeenLastCalledWith("tv-build"));
    const inputs = request.mock.calls.flatMap(([query, variables]) =>
      String(query).includes("mutation StartPlatformBuilds")
        ? [variables?.input]
        : [],
    ) as Array<{ requestId: string; selections: unknown[] }>;
    expect(inputs[0]?.selections).toEqual([
      expect.objectContaining({
        platform: "IOS",
        action: "BUILD",
        advancedSettings: expect.objectContaining({
          xcodeDeveloperDir: otherXcode.developerDir,
        }),
        destination: expect.objectContaining({ type: "SIMULATOR" }),
      }),
      expect.objectContaining({
        platform: "TVOS",
        action: "ARCHIVE",
        advancedSettings: expect.objectContaining({ xcodeDeveloperDir: null }),
        destination: expect.objectContaining({
          platformId: "TVOS",
          type: "PHYSICAL_DEVICE",
          generic: true,
        }),
      }),
    ]);
    expect(inputs[1]).toEqual(inputs[0]);
    expect(inputs[2]?.selections).toEqual([inputs[0]?.selections[1]]);
    expect(inputs[2]?.requestId).not.toBe(inputs[0]?.requestId);
  });

  test.each([
    { button: StartBuildButton, label: "Build", field: "startBuild" },
    {
      button: WorktreeCoverageButton,
      label: "Generate code coverage",
      field: "startWorktreeCoverage",
    },
  ])(
    "replays an unconfirmed $field submission with its original input",
    async ({ button: OpenDialog, label, field }) => {
      const fallback = request.getMockImplementation()!;
      const inputs: unknown[] = [];
      request.mockImplementation(async (query, variables) => {
        if (!String(query).includes("mutation StartIosBuild"))
          return fallback(query, variables);
        expect(String(query)).toContain(`${field}(input: $input)`);
        inputs.push(variables?.input);
        if (inputs.length === 1) throw new TypeError("Network disconnected");
        return { [field]: { id: "build-1" } } as never;
      });
      const started = vi.fn();
      render(
        <OpenDialog
          codebaseId="codebase-1"
          onStarted={started}
          worktreeId="worktree-1"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: label }));
      const device = await screen.findByRole("combobox", { name: "Device" });
      const start = screen.getByRole("button", { name: "Start Build" });
      await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
      fireEvent.click(start);
      const retry = await screen.findByRole("button", {
        name: "Retry submission",
      });
      expect(device.closest("[inert]")).not.toBeNull();
      expect(started).not.toHaveBeenCalled();
      fireEvent.click(retry);
      await waitFor(() => expect(started).toHaveBeenCalledWith("build-1"));
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toEqual(inputs[0]);
    },
  );

  test.each(["GraphQL error", "queue failure"] as const)(
    "allows an edited submission after a confirmed %s",
    async (failure) => {
      const fallback = request.getMockImplementation()!;
      const inputs: Array<{
        requestId: string;
        destination: BuildDestination;
      }> = [];
      request.mockImplementation(async (query, variables) => {
        if (!String(query).includes("mutation StartIosBuild"))
          return fallback(query, variables);
        inputs.push(variables?.input as (typeof inputs)[number]);
        if (inputs.length === 1) {
          if (failure === "GraphQL error") {
            throw Object.assign(new Error("Build agent is unavailable"), {
              code: "BUILD_SUBMISSION_REJECTED",
            });
          }
          return {
            startBuild: {
              id: "failed-build",
              errorCode: "QUEUE_FAILED",
              error: "Build agent is unavailable",
            },
          } as never;
        }
        return fallback(query, variables);
      });
      const started = vi.fn();
      render(
        <StartBuildButton
          codebaseId="codebase-1"
          onStarted={started}
          worktreeId="worktree-1"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Build" }));
      const device = await screen.findByRole("combobox", { name: "Device" });
      const start = screen.getByRole("button", { name: "Start Build" });
      await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
      fireEvent.click(start);
      expect(
        await screen.findByText("Build agent is unavailable"),
      ).toBeDefined();
      expect(device.closest("[inert]")).toBeNull();
      expect(started).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("tab", { name: "Physical Device" }));
      fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
      await waitFor(() => expect(started).toHaveBeenCalledWith("build-1"));
      expect(inputs[1]?.requestId).not.toBe(inputs[0]?.requestId);
      expect(inputs[1]?.destination.type).toBe("PHYSICAL_DEVICE");
    },
  );

  test("reparses the overridden source and scheme of the default platform", async () => {
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (query, variables) => {
      const operation = String(query);
      if (operation.includes("query StartBuildProject")) {
        const data = (await fallback(query, variables)) as {
          iosAppProject: IosAppProject;
        };
        data.iosAppProject.configurations[0]!.platformConfigurations = [
          {
            platform: "MACOS",
            sourceKind: "PROJECT",
            sourcePath: "Mac.xcodeproj",
            scheme: "MacApp",
            buildConfiguration: "Release",
          },
          { platform: "IOS" },
        ];
        return data as never;
      }
      if (operation.includes("mutation InspectStartBuildPlatformSource")) {
        return {
          inspectBuildSource: {
            ...observation,
            schemes: ["MacApp"],
            configurations: ["Release"],
            platforms: ["MACOS"],
          },
        } as never;
      }
      return fallback(query, variables);
    });
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    fireEvent.click(await screen.findByText("Details"));
    fireEvent.click(screen.getByRole("button", { name: "Reparse" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation InspectStartBuildPlatformSource"),
        {
          input: expect.objectContaining({
            platform: "MACOS",
            sourceKind: "PROJECT",
            sourcePath: "Mac.xcodeproj",
            scheme: "MacApp",
            configuration: "Release",
          }),
        },
        { timeoutMs: 350_000 },
      ),
    );
    expect(
      request.mock.calls.some(([query]) =>
        String(query).includes("mutation ReparseStartBuild"),
      ),
    ).toBe(false);
  });

  test("persists the reparse of a shared iOS source", async () => {
    render(
      <StartBuildButton codebaseId="codebase-1" worktreeId="worktree-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    fireEvent.click(await screen.findByText("Details"));
    fireEvent.click(screen.getByRole("button", { name: "Reparse" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation ReparseStartBuild"),
        {
          configurationId: "configuration-1",
          worktreeId: "worktree-1",
          requestId: expect.any(String),
        },
        { timeoutMs: 350_000 },
      ),
    );
  });

  test("preflights a configuration, previews a safe command, validates overrides, and snapshots default scripts", async () => {
    const started = vi.fn();
    render(
      <StartBuildButton
        codebaseId="codebase-1"
        onStarted={started}
        worktreeId="worktree-1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Build" }));

    expect(await screen.findByText("Development")).toBeDefined();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation InspectStartBuildDestinations"),
        expect.objectContaining({
          input: expect.objectContaining({
            worktreeId: "worktree-1",
            configurationId: "configuration-1",
          }),
        }),
      ),
    );
    expect(
      screen.getByText(/xcrun xcodebuild -workspace App\.xcworkspace/),
    ).toBeDefined();
    expect(
      request.mock.calls.some(([query]) =>
        String(query).includes("mutation ReparseStartBuild"),
      ),
    ).toBe(false);
    expect(
      screen.getByText(/-hideShellScriptEnvironment/).textContent,
    ).not.toContain("derivedDataPath");
    expect(
      screen
        .getByRole("checkbox", { name: /Generate Sources/ })
        .getAttribute("data-state"),
    ).toBe("checked");

    const device = screen.getByRole("combobox", { name: "Device" });
    fireEvent.pointerDown(device, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(
      await screen.findByRole("option", { name: "Any iOS Simulator" }),
    ).toBeDefined();
    expect(screen.getByRole("option", { name: /iPhone 17 Pro/ })).toBeDefined();
    fireEvent.click(
      await screen.findByRole("option", { name: /iPhone 17 Pro/ }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Physical Device" }));
    fireEvent.pointerDown(device, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(
      await screen.findByRole("option", { name: "Any Physical iOS Device" }),
    ).toBeDefined();
    expect(screen.getByRole("option", { name: /iPhone/ })).toBeDefined();
    fireEvent.click(screen.getByRole("option", { name: /iPhone/ }));

    fireEvent.click(screen.getByRole("tab", { name: "Simulator" }));
    fireEvent.pointerDown(device, {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(
      await screen.findByRole("option", { name: /iPhone 17 Pro/ }),
    );

    fireEvent.change(
      screen.getByLabelText(/Approved build-setting overrides/),
      {
        target: { value: "[" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
    expect(
      await screen.findByText("Build-setting overrides must be a JSON object."),
    ).toBeDefined();

    fireEvent.change(
      screen.getByLabelText(/Approved build-setting overrides/),
      {
        target: { value: '{"ONLY_ACTIVE_ARCH":"YES"}' },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Build" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("mutation StartIosBuild"),
        {
          input: expect.objectContaining({
            worktreeId: "worktree-1",
            configurationId: "configuration-1",
            destination: expect.objectContaining({
              id: "SIM-1",
            }),
            scriptIds: ["script-1"],
            action: "BUILD",
            advancedSettings: {
              buildSettingOverrides: { ONLY_ACTIVE_ARCH: "YES" },
            },
            requestId: expect.any(String),
          }),
        },
      ),
    );
    expect(started).toHaveBeenCalledWith("build-1");
    expect(navigation.push).not.toHaveBeenCalled();
  });
});

vi.mock("@/hooks/use-server-url-settings", () => ({
  useServerUrlSettings: () => ({
    settings: urlSettings,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
