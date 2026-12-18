import { expect, test } from "@playwright/test";

import { screenshotSessionToken } from "../scripts/mock-data/auth";
import type { ActionCenterItem } from "../src/components/action-center/types";
import type { WorkflowTarget } from "../src/components/workflows/workflow-target-summaries";
import { SCREENSHOT_TIME, setScreenshotTime } from "./screenshot-time";

function worktree(
  branch: string,
  reasons: "dirty" | "without-request" | "both",
): ActionCenterItem {
  const id = branch.replace("feature/", "");
  const relativePath = `web-app-${id}`;
  const dirty = reasons !== "without-request";
  return {
    key: `WORKTREE:${id}`,
    resourceKind: "WORKTREE",
    resourceId: id,
    reason: dirty ? "DIRTY_WORKTREE" : "WORKTREE_WITHOUT_REQUEST",
    secondaryReason: reasons === "both" ? "WORKTREE_WITHOUT_REQUEST" : null,
    href: `/dashboard/worktrees/${id}`,
    label: "web-app",
    summary: "Studio Mac",
    status: dirty ? "DIRTY" : "NO_OPEN_REQUEST",
    createdAt: "2026-01-24T08:20:00-05:00",
    updatedAt: dirty ? SCREENSHOT_TIME : "2026-01-24T08:20:00-05:00",
    worktree: {
      id,
      codebaseRepositoryId: "web-app",
      headSha: "b128deee5b0ab43e9634ed1fc626bdeff305aaf1",
      folder: `/workspaces/${relativePath}`,
      relativePath,
      branch,
      highlightColor: dirty ? "purple" : "blue",
    },
    questionBatches: [],
    displayNumber: null,
    phase: null,
    error: null,
    buildRun: null,
    failureFingerprint: null,
    dismissalFingerprint: null,
  };
}

for (const example of ["dirty-worktrees", "worktrees-without-request"]) {
  test(`Action Center quick actions on ${example}`, async ({
    page,
    isMobile,
  }, info) => {
    await page.setExtraHTTPHeaders({
      Authorization: `Bearer ${screenshotSessionToken}`,
    });
    await setScreenshotTime(page);

    const showRunMenu = example === "dirty-worktrees";
    const items = [
      worktree("feature/search-filters", "both"),
      showRunMenu
        ? worktree("a11y", "dirty")
        : worktree("feature/saved-search", "without-request"),
    ];
    const queue = {
      items,
      totalCount: items.length,
      needsAttentionCount: items.length,
      activeCount: 0,
      nextCursor: null,
      warnings: [],
    };
    const workflow = {
      id: "review",
      name: "Review changes",
      quickActionIconKey: "sparkles",
      description: "",
      hasPlainTrigger: true,
      triggerChoices: [],
    };
    const runNumbers: Record<string, number[]> = {
      "search-filters": [41, 42],
      a11y: [43],
    };
    await page.route("**/api/graphql", async (route) => {
      const { query, variables } = route.request().postDataJSON();
      const respond = (data: object) => route.fulfill({ json: { data } });
      if (query?.includes("query ActionCenter("))
        return respond({ full: queue, sidebar: queue });
      if (query?.includes("query WorkflowQuickActions"))
        return respond({ workflowQuickActions: [workflow] });
      if (query?.includes("query WorkflowTargetSummaries"))
        return respond({
          workflowTargetSummaries: variables.targets.map(
            (target: WorkflowTarget) => ({
              ...target,
              activeRuns: (runNumbers[target.resourceId] ?? []).map(
                (displayNumber) => ({
                  id: `run-${displayNumber}`,
                  workflowId: workflow.id,
                  displayNumber,
                  status: "RUNNING",
                }),
              ),
            }),
          ),
        });
      return route.continue();
    });

    await page.goto("/en/dashboard/action-center");
    const grid = page.locator('main [data-slot="action-center-items"]');
    const cards = grid.locator('[data-slot="card"]');
    const badge = { name: /Manage running Review changes/ };
    const groupedBadge = cards.first().getByRole("button", badge);
    await expect(groupedBadge).toContainText("2");
    await expect(groupedBadge).toHaveAccessibleDescription("2 runs");
    await expect
      .poll(() =>
        grid.evaluate((element) => element.scrollWidth <= element.clientWidth),
      )
      .toBe(true);
    if (showRunMenu) {
      await cards.last().getByRole("button", badge).click();
      for (const name of ["Pause", "Cancel run", "View"]) {
        await expect(page.getByRole("menuitem", { name })).toBeVisible();
      }
    } else {
      await cards
        .last()
        .getByRole("button", { name: /Quick actions for/ })
        .click();
      await expect(
        page.getByRole("menuitem", { name: workflow.name }),
      ).toBeVisible();
    }

    if (isMobile) return;
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    // Include the open menu even when it extends past the bottom edge of the card.
    const popup = page.getByRole("menu");
    await popup.evaluate((element) => {
      for (const animation of element.getAnimations()) animation.finish();
    });
    const box = (await (showRunMenu ? cards.last() : grid).boundingBox())!;
    const menu = (await popup.boundingBox())!;
    await page.screenshot({
      path: `screenshots/${info.project.name}/action-center-${example}.png`,
      animations: "disabled",
      clip: {
        x: box.x - 4,
        y: box.y - 4,
        width: box.width + 8,
        height: Math.max(box.height, menu.y + menu.height - box.y) + 8,
      },
    });
  });
}
