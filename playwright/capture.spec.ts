import { expect, test, type Page } from "@playwright/test";

import { routes } from "./routes";
import {
  normalizeScreenshotValues,
  setScreenshotTime,
} from "./screenshot-time";
import { stubJiraCacheTicket } from "./jira-cache-stub";
import { stubWorktreeAgent } from "./worktree-stub";
import { stubBuildSigning } from "./build-signing-stub";
import { openRepositoryTransfer } from "./repository-transfer";
import { openReviewerCapture, stubReviewerCapture } from "./reviewers";
import {
  openJiraProjectSettings,
  stubJiraProjectSettings,
} from "./jira-settings";
import { screenshotSessionToken } from "../scripts/mock-data/auth";
import { displayNumbers, ids } from "../scripts/mock-data/ids";

async function stubGitLabRequestOpener(
  page: Page,
  surface: "detail" | "pipelines",
) {
  type Request = {
    projectId: string;
    iid?: number;
    number?: number;
    otherAuthorUsername: string | null;
  };
  type Worktree = { sourceControlRequest?: Request | null };
  await page.route("**/api/graphql", async (route) => {
    const { query, variables } = route.request().postDataJSON() ?? {};
    const isPipelines =
      surface === "pipelines" && query?.includes("query GitLabPipelines(");
    const isDetail =
      surface === "detail" && query?.includes("query WorktreeDetailOverview(");
    const isMergeRequestEnrichment =
      surface === "detail" &&
      query?.includes("query WorktreeEnrichment(") &&
      variables?.kind === "GITLAB_MERGE_REQUESTS";
    if (!isPipelines && !isDetail && !isMergeRequestEnrichment)
      return route.fallback();
    const response = await route.fetch();
    const json = (await response.json()) as {
      data?: {
        gitlabPipelines?: { items: { mergeRequests: Request[] }[] };
        worktreeOverview?: {
          agents: { codebases: { worktrees: Worktree[] }[] }[];
        };
        worktreeEnrichment?: { updates: { worktree: Worktree }[] };
      };
    };
    const requests = [
      ...(json.data?.gitlabPipelines?.items.flatMap(
        (pipeline) => pipeline.mergeRequests,
      ) ?? []),
      ...(json.data?.worktreeOverview?.agents.flatMap((agent) =>
        agent.codebases.flatMap((codebase) =>
          codebase.worktrees.map((worktree) => worktree.sourceControlRequest),
        ),
      ) ?? []),
      ...(json.data?.worktreeEnrichment?.updates.map(
        ({ worktree }) => worktree.sourceControlRequest,
      ) ?? []),
    ];
    for (const request of requests) {
      if (
        request?.projectId === ids.gitlab.projectId &&
        (request.iid ?? request.number) === ids.gitlab.mergeRequestIid
      )
        request.otherAuthorUsername = "alex-reviewer";
    }
    await route.fulfill({ response, json });
  });
}

async function waitForVisualSettle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
}

async function scrollToLazyTarget(
  page: Page,
  selector: string,
  block: ScrollLogicalPosition = "center",
) {
  const target = page.locator(selector);
  const scroller = page.locator("main");
  // Deferred panels expand as they enter the viewport. On a phone, the
  // Settings form can take more than 20 scrolls to reach the last integration.
  while ((await target.count()) === 0) {
    const moved = await scroller.evaluate((element) => {
      const before = element.scrollTop;
      element.scrollBy({
        behavior: "instant",
        top: Math.max(320, element.clientHeight * 0.8),
      });
      return element.scrollTop !== before;
    });
    await waitForVisualSettle(page);
    if (!moved) break;
  }
  await target.waitFor({ state: "attached", timeout: 5_000 });
  await target.evaluate((element, block) => {
    element.scrollIntoView({ behavior: "instant", block });
    if (block === "start") {
      const main = element.closest("main");
      const header = main?.parentElement?.querySelector(":scope > header");
      if (header) {
        main?.scrollBy({
          top:
            element.getBoundingClientRect().top -
            header.getBoundingClientRect().bottom -
            8,
          behavior: "instant",
        });
      }
    }
  }, block);
}

/**
 * Captures one screenshot per route for the active Playwright project (viewport + color
 * scheme), and fails the route if the page did not actually render.
 *
 * The screenshot is always written before the assertions run, so a failing route still leaves
 * a PNG to diagnose from. Waiting stays lenient — a slow integration page that never reaches
 * network idle is captured anyway — but a page that 500s or throws is a real failure rather
 * than a green test over a screenshot of an error state.
 */
test.describe("app screenshots", () => {
  for (const route of routes) {
    test(route.name, async ({ page }, testInfo) => {
      test.skip(
        (route.desktopOnly === true &&
          !testInfo.project.name.startsWith("desktop")) ||
          (route.mobileOnly === true &&
            !testInfo.project.name.startsWith("mobile")),
      );
      if (!route.anonymous) {
        await page.setExtraHTTPHeaders({
          Authorization: `Bearer ${screenshotSessionToken}`,
        });
      }
      // Uncaught exceptions and unhandled rejections. Collected rather than thrown from the
      // listener so they surface as an assertion after the screenshot is safely on disk.
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));

      await setScreenshotTime(page);
      if (route.initScript) await page.addInitScript(route.initScript);
      if (route.stubWorktree) await stubWorktreeAgent(page);
      const exportArchive = route.buildWorkflow === "export";
      const configureSigning = route.buildWorkflow === "configuration-signing";
      if (exportArchive || configureSigning) await stubBuildSigning(page);
      // Demonstrate another opener while keeping the shared My Requests and Comments fixtures.
      if (route.name === "gitlab-worktree-detail") {
        await stubGitLabRequestOpener(page, "detail");
      } else if (route.name === "gitlab-pipelines") {
        await stubGitLabRequestOpener(page, "pipelines");
      }
      if (route.reviewerCapture)
        await stubReviewerCapture(page, route.reviewerCapture);
      if (route.jiraProjectSettings) await stubJiraProjectSettings(page);
      if (route.stubJiraCacheTicket) await stubJiraCacheTicket(page);
      if (route.commandPortCapture === "conflict") {
        const conflictingRun = {
          id: ids.commandRuns.devServer,
          displayNumber: displayNumbers.commandRuns.devServer,
          name: "Start Dev Server",
          status: "RUNNING",
        };
        await page.route("**/api/graphql", async (request) => {
          const query = request.request().postDataJSON()?.query as
            string | undefined;
          if (query?.includes("query CommandTargetSummaries(")) {
            const response = await request.fetch();
            const json = (await response.json()) as {
              data?: {
                commandTargetSummaries: Array<{
                  resourceId: string;
                  activeRuns: unknown[];
                }>;
              };
            };
            const target = json.data?.commandTargetSummaries.find(
              ({ resourceId }) => resourceId === ids.worktrees.webFeature,
            );
            if (target) {
              target.activeRuns.push({
                id: conflictingRun.id,
                displayNumber: conflictingRun.displayNumber,
                status: conflictingRun.status,
                commandId: ids.commands.devServer,
                snapshotPort: 3000,
                tailscaleAddresses: [],
              });
            }
            return request.fulfill({ response, json });
          }
          if (!query?.includes("startCommandRun(")) return request.fallback();
          return request.fulfill({
            json: {
              data: null,
              errors: [
                {
                  message: "Port 3000 is in use on Studio Mac.",
                  extensions: {
                    code: "COMMAND_PORT_CONFLICT",
                    portConflict: {
                      agentId: ids.agents.studio,
                      agentName: "Studio Mac",
                      port: 3000,
                      runs: [conflictingRun],
                    },
                  },
                },
              ],
            },
          });
        });
      }
      const readyResponse = route.readyGraphqlOperation
        ? page.waitForResponse(
            (candidate) =>
              candidate.url().endsWith("/api/graphql") &&
              (candidate.request().postData() ?? "").includes(
                route.readyGraphqlOperation!,
              ),
            { timeout: 45_000 },
          )
        : null;
      const response = await page.goto(`/en${route.path}`, {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      // Give client-side GraphQL queries time to resolve, tolerating open subscriptions.
      await page
        .waitForLoadState("networkidle", { timeout: 15_000 })
        .catch(() => {});
      if (readyResponse) {
        const completedResponse = await readyResponse;
        await completedResponse.finished();
      }
      if (route.readyTexts?.length) {
        const terminalState = route.readyTexts
          .slice(1)
          .reduce(
            (locator, text) =>
              locator.or(page.getByText(text, { exact: true })),
            page.getByText(route.readyTexts[0]!, { exact: true }),
          );
        await terminalState.first().waitFor({
          state: "visible",
          timeout: 30_000,
        });
      }
      if (route.readyRequestBadge) {
        const badge = page
          .getByText(route.readyRequestBadge, { exact: true })
          .first();
        await expect(badge).toBeVisible({ timeout: 30_000 });
        await badge.scrollIntoViewIfNeeded();
      }
      if (route.readyEnabledButton) {
        await expect(
          page.getByRole("button", {
            name: route.readyEnabledButton,
            exact: true,
          }),
        ).toBeEnabled({ timeout: 30_000 });
      }
      if (route.name === "build-detail") {
        await expect(page.getByTestId("build-summary")).toContainText(
          "Succeeded",
        );
        await expect(
          page.getByRole("alert").filter({
            hasText:
              "The agent could not verify process ownership during cleanup. See the Cleanup entry in the build log for process details.",
          }),
        ).toBeVisible();
        await expect(page.locator(".xterm-rows").first()).toContainText(
          "swiftlint",
        );
      }
      if (route.scrollTo) {
        await scrollToLazyTarget(
          page,
          route.scrollTo,
          route.name === "worktree-failing-pipeline" &&
            testInfo.project.name.startsWith("mobile")
            ? "start"
            : "center",
        );
      }
      if (route.name === "worktree-failing-pipeline") {
        const card = page.locator(route.scrollTo!);
        const sessionBadge = card.getByTitle("1 session in progress", {
          exact: true,
        });
        const planBadge = card.getByTitle("1 plan in progress", {
          exact: true,
        });
        await expect(sessionBadge).toBeVisible();
        await expect(planBadge).toBeVisible();
        const pipelineWarning = card.getByText("Pipeline failing", {
          exact: true,
        });
        await expect(pipelineWarning).toBeVisible();
        const spacing = await pipelineWarning.evaluate((title) => {
          const banner = title.parentElement!;
          const bounds = banner.getBoundingClientRect();
          const metadata = banner.previousElementSibling!;
          const footer = banner.closest(
            '[data-slot="card-content"]',
          )!.nextElementSibling!;
          return {
            above: bounds.top - metadata.getBoundingClientRect().bottom,
            below: footer.getBoundingClientRect().top - bounds.bottom,
          };
        });
        expect(spacing.above).toBeCloseTo(spacing.below);
        await expect(
          card.getByRole("button", {
            name: "Diagnose CI failure",
            exact: true,
          }),
        ).toBeVisible();
        const badges = await sessionBadge.evaluate((badge) => {
          const group = badge.parentElement!;
          const row = group.parentElement!;
          const title = row.querySelector("button")!.getBoundingClientRect();
          const badgeRect = badge.getBoundingClientRect();
          const planBadge = group.lastElementChild!;
          const card = badge.closest('[data-slot="card"]')!;
          const heightWithBadges = card.getBoundingClientRect().height;
          group.style.display = "none";
          const heightWithoutBadges = card.getBoundingClientRect().height;
          group.style.removeProperty("display");
          return {
            onTitleRow:
              badgeRect.top >= title.top && badgeRect.bottom <= title.bottom,
            equalHeight: heightWithBadges === heightWithoutBadges,
            distinctColors:
              getComputedStyle(badge).backgroundColor !==
              getComputedStyle(planBadge).backgroundColor,
          };
        });
        expect(badges).toEqual({
          onTitleRow: true,
          equalHeight: true,
          distinctColors: true,
        });
      }
      if (route.sessionAgents) {
        const agents = page.getByTestId("run-agents-card");
        for (const label of [
          "Build the command palette",
          "Add keyboard navigation",
        ]) {
          const trigger = agents.getByRole("button", {
            name: new RegExp(`^${label}`),
          });
          await trigger.click();
          await expect(trigger).toHaveAttribute("aria-expanded", "true");
        }
        await expect(agents.getByRole("table")).toHaveCount(2);
        await expect(
          agents.getByRole("status", { name: "Loading agent session" }),
        ).toHaveCount(0);
        await expect(
          agents.locator('[data-slot="card-title"] svg'),
        ).toHaveCount(0);
        await agents.evaluate((element) => {
          for (const animation of element.getAnimations({ subtree: true })) {
            if (animation.effect?.getTiming().iterations !== Infinity)
              animation.finish();
          }
        });
        await waitForVisualSettle(page);
        // Keep the normal width while fitting both expanded sessions and the
        // remaining compact rows inside the shell's scrolling viewport.
        const bounds = await agents.boundingBox();
        const viewport = page.viewportSize()!;
        if (bounds && bounds.height > viewport.height - 120) {
          await page.setViewportSize({
            width: viewport.width,
            height: Math.ceil(bounds.height) + 120,
          });
        }
        await agents.evaluate((element) =>
          element.scrollIntoView({ behavior: "instant", block: "start" }),
        );
        const finalRow = await agents
          .getByRole("button", { name: /^Verify search tests/ })
          .boundingBox();
        expect(finalRow!.y + finalRow!.height).toBeLessThan(
          page.viewportSize()!.height,
        );
      }
      if (route.reviewerCapture)
        await openReviewerCapture(page, route.reviewerCapture);
      if (route.jiraProjectSettings) await openJiraProjectSettings(page);
      if (route.clickButton) {
        await page.getByRole("button", { name: route.clickButton }).click();
        await page.getByRole("dialog").waitFor({ state: "visible" });
      }
      if (route.commandPortCapture === "addresses") {
        await page
          .getByRole("button", { name: /addresses.*Start Dev Server/i })
          .first()
          .click();
        await expect(
          page.getByRole("menuitem", { name: /studio\.acme-tailnet\.ts\.net/ }),
        ).toBeVisible();
      }
      if (route.commandPortCapture === "conflict") {
        const runningMenu = page.getByRole("button", {
          name: "Manage running Start Dev Server",
        });
        const quickAction = runningMenu.locator("..").getByRole("button", {
          name: "Start Dev Server",
          exact: true,
        });
        await quickAction.click();
        const warning = page.getByRole("dialog", {
          name: "Port 3000 is in use",
        });
        await expect(warning).toHaveAttribute("data-slot", "popover-content");
        await expect(
          warning.getByRole("button", { name: "Run anyway" }),
        ).toBeVisible();
        await expect(
          warning.getByRole("button", { name: "Terminate and run" }),
        ).toBeVisible();
        await expect(
          warning.getByRole("link", {
            name: `#${displayNumbers.commandRuns.devServer} Start Dev Server`,
          }),
        ).toBeVisible();
      }
      if (route.simulatorAutomation === "tools") {
        await page
          .getByRole("searchbox", { name: /search tools/i })
          .fill("Simulators");
        const group = page.getByRole("heading", {
          name: "Simulators",
          exact: true,
        });
        await expect(group).toBeVisible();
        await group.evaluate((heading) =>
          heading.closest('[data-slot="card"]')?.scrollIntoView({
            behavior: "instant",
            block: "start",
          }),
        );
        await expect(
          page.getByText("refresh_simulator_inventory", { exact: true }),
        ).toBeVisible();
      }
      if (route.simulatorAutomation === "workflows") {
        await page
          .getByRole("textbox", { name: "Search steps" })
          .fill("Simulators");
        const category = page.locator("section").filter({
          has: page.getByText("Simulators", { exact: true }),
        });
        await expect(category.first()).toBeVisible();
        await expect(category.getByRole("button").first()).toBeVisible();
        await expect(
          page.getByText("Simulator operation result", { exact: true }),
        ).toBeVisible();
      }
      if (route.deviceSelection) {
        for (const name of ["Acme Device Lab", "Acme QA iPhone"]) {
          await page
            .getByRole("checkbox", { name: `Select ${name}`, exact: true })
            .click();
        }
        await expect(
          page.getByRole("button", { name: "Export selected TSV (2)" }),
        ).toBeEnabled();
      }
      if (route.cleanupDays) {
        await page.getByRole("button", { name: "Delete older than…" }).click();
        const sheet = page.getByRole("dialog");
        await sheet
          .getByRole("spinbutton", { name: "Number of days" })
          .fill(String(route.cleanupDays));
        await expect(
          sheet.getByRole("button", { name: /^Delete [1-9][0-9]* records?$/ }),
        ).toBeEnabled();
      }
      if (route.simulatorSelection) {
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        const group = page.getByRole("checkbox", {
          name: "Select all simulators on Studio Mac",
          exact: true,
        });
        await group.check();
        await expect(
          page.getByRole("checkbox", { name: "Select Living Room Apple TV" }),
        ).toBeChecked();
        await expect(
          page.getByRole("checkbox", { name: "Select Watch QA" }),
        ).toBeChecked();
        await expect(
          page.getByRole("checkbox", { name: "Select QA iPhone 18 Pro" }),
        ).toBeChecked();
        await expect(
          page.getByRole("button", { name: "Shut down selected" }),
        ).toBeEnabled();
        await page.getByRole("button", { name: "Shut down selected" }).click();
        const confirmation = page.getByRole("alertdialog");
        await expect(
          confirmation.getByText("Shut down the selected running simulator?"),
        ).toBeVisible();
        await confirmation.getByRole("button", { name: "Cancel" }).click();
        await expect(
          page.getByRole("button", { name: "Delete selected" }),
        ).toBeEnabled();
      }
      if (route.mcpAuthorizationReview) {
        await page
          .getByRole("table", { name: "Current authorizations for ChatGPT" })
          .getByRole("button", { name: /^Revoke authorization/ })
          .first()
          .click();
        await page.getByRole("alertdialog").waitFor({ state: "visible" });
      }
      if (route.mcpAiPrompt) {
        await page
          .getByRole("button", {
            name: "Prompt for an AI to create presets",
            exact: true,
          })
          .click();
        await page
          .getByLabel("AI preset generation prompt", { exact: true })
          .waitFor({ state: "visible" });
      }
      if (route.mcpImportReview) {
        await page
          .getByRole("button", { name: "Import presets", exact: true })
          .click();
        await page.getByLabel("Preset JSON", { exact: true }).fill(
          JSON.stringify(
            {
              format: "aide.mcp-presets.export",
              schemaVersion: 1,
              externalServers: [{ key: "issues", name: "Linear" }],
              presets: [
                {
                  name: "Investigation",
                  description: "Inspect codebases and related issues.",
                  iconKey: "wrench",
                  enabledForPlans: true,
                  enabledForSessions: true,
                  tools: [
                    { source: "BUILTIN", name: "get_codebases" },
                    {
                      source: "EXTERNAL",
                      serverKey: "issues",
                      name: "search_issues",
                    },
                  ],
                },
              ],
            },
            null,
            2,
          ),
        );
        await page
          .getByRole("button", { name: "Review import", exact: true })
          .click();
        await page.getByLabel("Map Linear to a configured server").waitFor();
      }
      if (route.activeAgentMenu) {
        await page
          .getByRole("combobox", { name: "Active agent: None", exact: true })
          .click();
        await page
          .getByRole("option")
          .filter({ hasText: "studio" })
          .first()
          .waitFor();
      }
      if (route.clickTab) {
        const tab = page.getByRole("tab", { name: route.clickTab });
        await tab.click();
        await expect(tab).toHaveAttribute("aria-selected", "true");
        if (route.name === "notification-settings") {
          await expect(
            page.getByRole("switch", {
              name: "GitHub Actions runs",
              exact: true,
            }),
          ).toBeEnabled();
        }
      }
      if (
        route.buildWorkflow === "start" ||
        route.buildWorkflow === "start-xcode" ||
        route.buildWorkflow === "custom"
      ) {
        await page
          .getByRole("button", { name: "Build", exact: true })
          .first()
          .click();
        const dialog = page.getByRole("dialog", {
          name: "Start Build",
          exact: true,
        });
        const xcode = dialog.getByRole("combobox", {
          name: "Xcode",
          exact: true,
        });
        await expect(xcode).toContainText("Xcode 27.2 (27B52)");
        await expect(
          dialog.getByRole("button", { name: "Start Build", exact: true }),
        ).toBeEnabled();
        if (route.buildWorkflow === "start-xcode") {
          await xcode.click();
          await expect(
            page.getByRole("option", { name: /Xcode 27\.3 \(27C47\)/ }),
          ).toBeVisible();
        }
        if (route.buildWorkflow === "custom") {
          await page.getByRole("button", { name: /Custom/ }).click();
          await page
            .getByRole("heading", { name: "Custom build", exact: true })
            .waitFor();
          const editor = page.getByRole("region", { name: "Custom build" });
          await editor.getByRole("combobox").first().click();
          await page
            .getByRole("option", { name: /AcmeApp.xcworkspace/ })
            .click();
          await editor.getByText("Valid", { exact: true }).waitFor();
        }
      }
      if (route.usagePopover) {
        if (testInfo.project.name.startsWith("mobile")) {
          await page
            .getByRole("button", { name: "Show navigation", exact: true })
            .click();
        }
        await page.getByRole("button", { name: /^Usage today/ }).click();
        await expect(
          page.getByText("Usage over the last 7 days", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: "View full usage" }),
        ).toBeVisible();
        await expect(
          page.locator(".recharts-bar-rectangle").first(),
        ).toBeVisible();
        const popup = page.locator('[data-slot="popover-content"]');
        await expect(async () => {
          const bounds = await popup.boundingBox();
          const viewport = page.viewportSize()!;
          expect(bounds).not.toBeNull();
          expect(bounds!.x).toBeGreaterThanOrEqual(7);
          expect(bounds!.y).toBeGreaterThanOrEqual(7);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(
            viewport.width - 7,
          );
          expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(
            viewport.height - 7,
          );
        }).toPass();
      }
      if (route.destinationPicker === "start") {
        const dialog = page.getByRole("dialog");
        await dialog.locator("summary").filter({ hasText: "Details" }).click();
        await dialog
          .getByText("Action", { exact: true })
          .locator("..")
          .getByRole("combobox")
          .click();
        await page.getByRole("option", { name: "Build", exact: true }).click();
        await dialog
          .getByRole("tab", { name: "Simulator", exact: true })
          .click();
        await dialog.locator("summary").filter({ hasText: "Details" }).click();
        await page
          .getByRole("combobox", { name: "Device", exact: true })
          .click();
        await expect(
          page.getByRole("option", { name: /QA Phone.*iPhone 17 Pro/ }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: /^Run on / }),
        ).toHaveCount(0);
      }
      if (route.destinationPicker === "run") {
        await page
          .getByRole("button", { name: "Run", exact: true })
          .first()
          .click();
        await expect(
          page.getByRole("menuitemcheckbox", { name: /QA Phone/ }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Run on QA Phone", exact: true }),
        ).toBeVisible();
        const unavailable = page.getByRole("menuitemcheckbox", {
          name: /Older QA iPhone/,
        });
        await expect(unavailable).toBeDisabled();
        const reason = unavailable.getByText(
          "This device does not currently support app installation and launch",
        );
        await expect(reason).toBeVisible();
        expect(
          await reason.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const box = element.getBoundingClientRect();
            const lines = Array.from(range.getClientRects());
            return (
              lines.length > 1 &&
              lines.every(
                (line) => line.right <= box.right && line.bottom <= box.bottom,
              )
            );
          }),
        ).toBe(true);
      }
      if (route.destinationPicker === "start-platforms") {
        const dialog = page.getByRole("dialog");
        await dialog
          .getByRole("checkbox", { name: "tvOS", exact: true })
          .check();
        await dialog
          .getByRole("combobox", { name: "Device", exact: true })
          .click();
        await page
          .getByRole("option", { name: /QA Apple TV.*Apple TV 4K/ })
          .click();
        await expect(
          dialog.getByRole("button", { name: "Start 2 Builds" }),
        ).toBeEnabled();
      }
      if (route.destinationPicker === "run-platform") {
        await page
          .getByRole("button", { name: "Run", exact: true })
          .first()
          .click();
        await page
          .getByRole("button", { name: "Apple Vision (Designed for iPad)" })
          .click();
        await expect(
          page.getByRole("button", {
            name: "Run on QA Apple Vision Pro",
            exact: true,
          }),
        ).toBeVisible();
      }
      if (exportArchive || configureSigning) {
        const action = {
          name: exportArchive ? "Export archive" : "Edit build configuration",
          exact: true,
        };
        await page.getByRole("button", action).click();
        const dialog = page.getByRole("dialog", action);
        await dialog
          .getByText("Signing style", { exact: true })
          .locator("..")
          .getByRole("combobox")
          .click();
        await page.getByRole("option", { name: "Manual", exact: true }).click();
        if (exportArchive) {
          await expect(
            dialog.getByRole("combobox", {
              name: "Provisioning profile for com.acme.mobile.crashes",
            }),
          ).toContainText("AcmeCrashReporter Development");
          await expect(dialog.getByRole("button", action)).toBeEnabled();
        } else {
          await dialog
            .getByRole("button", { name: "Parse project", exact: true })
            .click();
          await expect(
            dialog.getByText(/AcmeApp App Store/).first(),
          ).toBeVisible();
          await expect(
            dialog.getByText("Several profiles match. Select one by UUID."),
          ).toBeVisible();
        }
        await page.mouse.move(0, 0);
      }
      if (route.buildWorkflow === "configuration-platforms") {
        await page
          .getByRole("button", {
            name: "Edit build configuration",
            exact: true,
          })
          .click();
        await expect(
          page.getByRole("checkbox", { name: "tvOS", exact: true }),
        ).toBeChecked();
        await expect(
          page.getByRole("combobox", { name: "Default platform", exact: true }),
        ).toContainText("iOS");
        await page
          .getByRole("button", { name: "Edit tvOS settings", exact: true })
          .click();
        const platformEditor = page.getByRole("dialog", {
          name: "Edit tvOS settings",
          exact: true,
        });
        await expect(
          platformEditor.getByRole("combobox", { name: "Scheme", exact: true }),
        ).toContainText("AcmeTV");
      }
      if (route.buildWorkflow === "script") {
        await page.getByRole("tab", { name: "Build Scripts" }).click();
        await page
          .getByRole("button", { name: "Edit", exact: true })
          .first()
          .click();
        await page.getByRole("dialog").waitFor();
      }
      if (route.buildWorkflow === "project") {
        await page.getByRole("tab", { name: "iOS App" }).click();
        await page
          .getByRole("button", { name: "Remove iOS App project" })
          .waitFor();
        await expect(
          page.getByRole("combobox", { name: "Default destination type" }),
        ).toContainText("Simulator");
      }
      if (route.buildWorkflow === "android-configuration") {
        await expect(
          page.getByRole("tab", { name: "Android App", exact: true }),
        ).toHaveAttribute("aria-selected", "true");
        await page
          .getByRole("button", {
            name: "Edit Android configuration",
            exact: true,
          })
          .click();
        await expect(
          page.getByRole("combobox", { name: "Gradle project path" }),
        ).toHaveText("android");
        await expect(page.getByLabel("Application module")).toHaveValue(":app");
        await expect(page.getByLabel("Build variant")).toHaveValue("qaDebug");
        await expect(
          page.getByRole("button", { name: "Icon: Release", exact: true }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "Inspect build variants" })
          .click();
        await expect(
          page.getByRole("combobox", { name: "Application module" }),
        ).toContainText(":app");
        await expect(
          page.getByRole("combobox", { name: "Build variant" }),
        ).toContainText("qaDebug");
        await expect(
          page
            .getByRole("dialog")
            .getByRole("button", { name: "Save", exact: true }),
        ).toBeEnabled();
      }
      if (route.buildWorkflow === "android-start") {
        await page.getByRole("button", { name: "Build", exact: true }).click();
        const dialog = page.getByRole("dialog");
        await expect(
          dialog.getByText("Android QA Debug", { exact: true }),
        ).toBeVisible();
        await expect(
          dialog.getByRole("button", {
            name: "Start Android build",
            exact: true,
          }),
        ).toBeEnabled();
      }
      if (route.buildWorkflow === "android-run") {
        await page.getByRole("button", { name: "Run", exact: true }).click();
        await expect(
          page.getByRole("menuitemcheckbox", { name: /Pixel_9_QA.*Emulator/ }),
        ).toBeVisible();
        await expect(
          page.getByRole("menuitemcheckbox", {
            name: /Connected Pixel.*Physical Device/,
          }),
        ).toBeVisible();
      }
      if (route.buildWorkflow === "android-install") {
        await page
          .getByRole("button", { name: "Install on Android", exact: true })
          .click();
        await expect(
          page.getByText(/open it from your downloads/),
        ).toBeVisible();
      }
      if (route.transferWorkflow) {
        await openRepositoryTransfer(page, route.transferWorkflow);
      }
      if (!route.anonymous && testInfo.project.name.startsWith("desktop")) {
        const footer = page.locator('[data-slot="sidebar-footer"]');
        // Wait for the real background summary scan and request discovery, so
        // screenshots never capture a transient dash or a false zero total.
        for (const [path, label, count] of [
          ["/github/pull-requests", "Pull Reqs", 11],
          ["/github/actions?latest=false", "Actions", 1],
          ["/gitlab/merge-requests", "Merge Reqs", 2],
          ["/gitlab/pipelines", "Pipelines", 1],
        ] as const) {
          await expect(footer.locator(`a[href$="${path}"]`)).toHaveText(
            new RegExp(`^${label}\\s*${count}$`),
            { timeout: 30_000 },
          );
        }
      }
      await waitForVisualSettle(page);
      await normalizeScreenshotValues(page);

      const screenshot = {
        path: `screenshots/${testInfo.project.name}/${route.name}.png`,
        animations: "disabled" as const,
      };
      if (route.screenshotTarget) {
        await page.locator(route.screenshotTarget).screenshot(screenshot);
      } else {
        await page.screenshot({
          ...screenshot,
          fullPage: route.fullPage ?? true,
        });
      }

      expect(
        response,
        `${route.path} produced no navigation response`,
      ).not.toBeNull();
      expect(
        response!.status(),
        `${route.path} returned HTTP ${response!.status()}`,
      ).toBeLessThan(400);
      const capturedUrl = new URL(page.url());
      const expectedPath = route.path === "/" ? "/en" : `/en${route.path}`;
      expect(
        capturedUrl.pathname,
        `${route.path} redirected before capture`,
      ).toBe(new URL(expectedPath, capturedUrl.origin).pathname);
      expect(pageErrors, `${route.path} raised uncaught page errors`).toEqual(
        [],
      );
    });
  }
});
