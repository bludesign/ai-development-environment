import { serverUrlFixture } from "../../test/fixtures/server-urls";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { controlPlaneRequest } from "@/lib/control-plane-client";

import { githubAppSettingsUrl, SettingsPage } from "./settings-page";

vi.mock("@/lib/control-plane-client", () => ({
  controlPlaneRequest: vi.fn(),
  controlPlaneSubscriptions: vi.fn(() => ({ subscribe: vi.fn(() => vi.fn()) })),
  onControlPlaneConnected: vi.fn(() => vi.fn()),
}));

const requestMock = vi.mocked(controlPlaneRequest);

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  requestMock.mockReset();
  vi.unstubAllGlobals();
});

describe("SettingsPage", () => {
  test.each([
    [
      "personal",
      {
        appSlug: "workflow-rerunner",
        appOwnerLogin: "octocat",
        appOwnerType: "User",
      },
      "https://github.com/settings/apps/workflow-rerunner",
    ],
    [
      "organization",
      {
        appSlug: "workflow-rerunner",
        appOwnerLogin: "bludesign",
        appOwnerType: "Organization",
      },
      "https://github.com/organizations/bludesign/settings/apps/workflow-rerunner",
    ],
  ])(
    "builds the %s-owned GitHub App settings URL",
    (_owner, settings, expected) => {
      expect(githubAppSettingsUrl(settings)).toBe(expected);
    },
  );

  test("keeps the stored GitHub token write-only and submits a replacement", async () => {
    requestMock.mockImplementation(async (query) => {
      if (query.includes("jiraSettings")) {
        return {
          jiraSettings: {
            siteUrl: "https://example.atlassian.net",
            email: "user@example.com",
            tokenConfigured: true,
            cacheTtlSeconds: 300,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("githubSettings")) {
        return {
          githubSettings: {
            tokenConfigured: true,
            actionsNotificationPollIntervalSeconds: 60,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("SaveGitHubSettings")) {
        return {
          saveGitHubSettings: {
            tokenConfigured: true,
            actionsNotificationPollIntervalSeconds: 120,
            updatedAt: new Date().toISOString(),
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(
      <AppearanceProvider userId="test-user" initialPureBlack={false}>
        <SettingsPage />
      </AppearanceProvider>,
    );

    const tokenInput = (await screen.findByLabelText(
      "GitHub personal access token",
    )) as HTMLInputElement;
    expect(screen.getByRole("region", { name: "Development" })).toBeDefined();
    expect(
      screen.getByRole("region", { name: "Apple services" }),
    ).toBeDefined();
    expect(screen.getByRole("region", { name: "Integrations" })).toBeDefined();
    expect(tokenInput.type).toBe("password");
    expect(tokenInput.value).toBe("");
    const actionsInterval = screen.getByLabelText(
      "Actions notification and Auto Retry interval (seconds)",
    );
    expect(
      screen.getByText(
        /Controls Auto Retry polling and, when a signed GitHub App webhook is unavailable, notification polling/,
      ),
    ).toBeDefined();
    const createTokenLink = screen.getByRole("link", {
      name: /Create fine-grained token/,
    });
    expect(createTokenLink.getAttribute("href")).toBe(
      "https://github.com/settings/personal-access-tokens/new",
    );
    expect(createTokenLink.getAttribute("target")).toBe("_blank");
    expect(createTokenLink.getAttribute("rel")).toBe("noreferrer");
    expect(
      await screen.findByRole("link", { name: /Download Visual Studio Code/ }),
    ).toHaveProperty("href", "https://code.visualstudio.com/download");
    expect(
      screen.getByRole("link", { name: /Download VS Code Insiders/ }),
    ).toHaveProperty("href", "https://code.visualstudio.com/insiders/");

    fireEvent.change(tokenInput, { target: { value: "replacement-token" } });
    fireEvent.change(actionsInterval, { target: { value: "120" } });
    const form = tokenInput.closest("form");
    expect(form).not.toBeNull();
    fireEvent.click(
      within(form as HTMLFormElement).getByRole("button", {
        name: "Save settings",
      }),
    );

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("SaveGitHubSettings"),
        {
          input: {
            apiToken: "replacement-token",
            actionsNotificationPollIntervalSeconds: 120,
          },
        },
      ),
    );
    expect(screen.queryByDisplayValue("replacement-token")).toBeNull();
  });

  test("guides setup and keeps the GitHub App private key write-only", async () => {
    requestMock.mockImplementation(async (query) => {
      if (query.includes("jiraSettings")) {
        return {
          jiraSettings: {
            siteUrl: null,
            email: null,
            tokenConfigured: false,
            cacheTtlSeconds: 300,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("query GitHubSettings")) {
        return {
          githubSettings: {
            tokenConfigured: true,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("query GitHubAppSettings")) {
        return {
          githubAppSettings: {
            configured: false,
            appId: null,
            installationId: null,
            privateKeyConfigured: false,
            keyFingerprint: null,
            appSlug: null,
            appOwnerLogin: null,
            appOwnerType: null,
            accountLogin: null,
            repositorySelection: null,
            actionsPermission: null,
            checksPermission: null,
            commitStatusesPermission: null,
            webhookEvents: [],
            enhancedPipelineWebhooksEnabled: false,
            enhancedPipelineWebhooksReady: false,
            enhancedPipelineWebhooksMissing: [
              "Configure and verify the GitHub App",
            ],
            verifiedAt: null,
            updatedAt: null,
          },
        } as never;
      }
      if (query.includes("SaveGitHubAppSettings")) {
        return {
          saveGitHubAppSettings: {
            configured: true,
            appId: "123",
            installationId: "456",
            privateKeyConfigured: true,
            keyFingerprint: "SHA256:fingerprint",
            appSlug: "workflow-rerunner",
            appOwnerLogin: "bludesign",
            appOwnerType: "Organization",
            accountLogin: "acme",
            repositorySelection: "selected",
            actionsPermission: "write",
            checksPermission: "read",
            commitStatusesPermission: "read",
            webhookEvents: [
              "workflow_run",
              "workflow_job",
              "check_run",
              "check_suite",
              "status",
            ],
            enhancedPipelineWebhooksEnabled: false,
            enhancedPipelineWebhooksReady: true,
            enhancedPipelineWebhooksMissing: [],
            verifiedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(
      <AppearanceProvider userId="test-user" initialPureBlack={false}>
        <SettingsPage />
      </AppearanceProvider>,
    );

    const appId = await screen.findByLabelText("GitHub App ID");
    const installationId = screen.getByLabelText("Installation ID");
    const enhancedWebhooks = screen.getByRole("checkbox", {
      name: "Enhanced pipeline webhooks",
    });
    expect(enhancedWebhooks.hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByText("Configure and verify the GitHub App"),
    ).toBeDefined();
    const webhookUrl = screen.getByLabelText("Webhook URL") as HTMLInputElement;
    const privateKey = screen.getByLabelText(
      "PEM private key",
    ) as HTMLTextAreaElement;
    const appLink = screen.getByRole("link", { name: /New GitHub App/ });
    expect(appLink.getAttribute("href")).toBe(
      "https://github.com/settings/apps/new",
    );
    expect(appLink.getAttribute("target")).toBe("_blank");
    expect(appLink.getAttribute("rel")).toBe("noreferrer");
    expect(screen.getByText(/Actions to Read and write/)).toBeDefined();
    expect(
      screen.getByText(
        "https://github.com/organizations/<Organization-name>/settings/installations/<ID>",
      ),
    ).toBeDefined();

    fireEvent.change(appId, { target: { value: "123" } });
    fireEvent.change(installationId, { target: { value: "456" } });
    expect(webhookUrl.value).toContain("/api/public/github/webhook");
    expect(webhookUrl.readOnly).toBe(true);
    const dropZone = screen.getByRole("group", {
      name: "PEM private key drop zone",
    });
    const invalidFile = new File(["not a key"], "notes.txt", {
      type: "text/plain",
    });
    Object.defineProperty(invalidFile, "text", {
      value: async () => "not a key",
    });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        files: { item: () => invalidFile, length: 1, 0: invalidFile },
      },
    });
    expect(
      await screen.findByText(
        "Drop a valid .pem file containing an RSA private key.",
      ),
    ).toBeDefined();

    const pem =
      "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----";
    const pemFile = new File([pem], "workflow-rerunner.pem", {
      type: "application/x-pem-file",
    });
    Object.defineProperty(pemFile, "text", { value: async () => pem });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        files: { item: () => pemFile, length: 1, 0: pemFile },
      },
    });
    await waitFor(() => expect(privateKey.value).toBe(pem));
    expect(
      screen.getByText(
        "Loaded workflow-rerunner.pem. Save and verify to use this key.",
      ),
    ).toBeDefined();
    const form = appId.closest("form");
    fireEvent.click(
      within(form as HTMLFormElement).getByRole("button", {
        name: "Save and verify",
      }),
    );

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.stringContaining("SaveGitHubAppSettings"),
        {
          input: {
            appId: "123",
            installationId: "456",
            privateKey: pem,
            webhookUrl: "https://builds.example.com/api/public/github/webhook",
            enhancedPipelineWebhooksEnabled: false,
          },
        },
      ),
    );
    expect(privateKey.value).toBe("");
    expect(screen.queryByDisplayValue(/BEGIN PRIVATE KEY/)).toBeNull();
    expect(
      screen.getByText("Connected to workflow-rerunner on acme"),
    ).toBeDefined();
    expect(enhancedWebhooks.hasAttribute("disabled")).toBe(false);
    expect(
      screen
        .getByRole("link", { name: "Open GitHub App settings" })
        .getAttribute("href"),
    ).toBe(
      "https://github.com/organizations/bludesign/settings/apps/workflow-rerunner",
    );
  });

  test.each([
    ["links to the delivery log once the webhook is configured", true],
    ["hides the delivery log link until the webhook is configured", false],
  ])("%s", async (_name, webhookConfigured) => {
    requestMock.mockImplementation(async (query) => {
      if (query.includes("jiraSettings")) {
        return {
          jiraSettings: {
            siteUrl: null,
            email: null,
            tokenConfigured: false,
            cacheTtlSeconds: 300,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("query GitHubSettings")) {
        return {
          githubSettings: {
            tokenConfigured: true,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      if (query.includes("query GitHubAppSettings")) {
        return {
          githubAppSettings: {
            configured: true,
            appId: "123",
            installationId: "456",
            privateKeyConfigured: true,
            keyFingerprint: "SHA256:fingerprint",
            appSlug: "workflow-rerunner",
            appOwnerLogin: "bludesign",
            appOwnerType: "Organization",
            accountLogin: "acme",
            repositorySelection: "selected",
            actionsPermission: "write",
            checksPermission: "read",
            commitStatusesPermission: "read",
            webhookEvents: ["workflow_run"],
            enhancedPipelineWebhooksEnabled: false,
            enhancedPipelineWebhooksReady: true,
            enhancedPipelineWebhooksMissing: [],
            verifiedAt: new Date(0).toISOString(),
            webhookConfigured,
            webhookUrl: "https://hooks.example/api/public/github/webhook",
            webhookConfiguredAt: webhookConfigured
              ? new Date(0).toISOString()
              : null,
            webhookLastReceivedAt: null,
            webhookLastOutcome: null,
            webhookLastError: null,
            updatedAt: new Date(0).toISOString(),
          },
        } as never;
      }
      throw new Error(`Unexpected operation: ${query}`);
    });

    render(
      <AppearanceProvider userId="test-user" initialPureBlack={false}>
        <SettingsPage />
      </AppearanceProvider>,
    );

    await screen.findByLabelText("GitHub App ID");
    if (webhookConfigured) {
      expect(
        screen.getByRole("link", { name: "View deliveries" }),
      ).toHaveProperty("href", "http://localhost:3000/github/webhooks");
    } else {
      expect(
        screen.queryByRole("link", { name: "View deliveries" }),
      ).toBeNull();
    }
  });
});

vi.mock("@/hooks/use-server-url-settings", () => ({
  useServerUrlSettings: () => ({
    settings: { ...serverUrlFixture, defaultServerUrlKind: "REMOTE" },
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
