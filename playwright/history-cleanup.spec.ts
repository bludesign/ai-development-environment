import { expect, test } from "@playwright/test";

import { screenshotSessionToken } from "../scripts/mock-data/auth";

const historyPages = [
  ["/dashboard/builds", "BUILDS"],
  ["/debugging/analytics-events", "ANALYTICS_EVENTS"],
  ["/debugging/console-logs", "CONSOLE_LOGS"],
  ["/debugging/crashes", "CRASHES"],
  ["/debugging/crashes/dsyms", "DSYMS"],
  ["/debugging/unified-events", "UNIFIED"],
  ["/ai/sessions", "SESSIONS"],
  ["/ai/plans", "PLANS"],
] as const;

for (const [path, resource] of historyPages) {
  test(`previews ${resource} across the current history`, async ({ page }) => {
    await page.setExtraHTTPHeaders({
      Authorization: `Bearer ${screenshotSessionToken}`,
    });
    await page.goto(path);
    await page.getByRole("button", { name: "Delete older than…" }).click();
    const sheet = page.getByRole("dialog");
    const days = sheet.getByRole("spinbutton", { name: "Number of days" });
    await expect(days).toHaveValue("30");
    const response = page.waitForResponse((response) => {
      if (!response.url().endsWith("/api/graphql")) return false;
      const operation = response.request().postDataJSON();
      return (
        operation?.query?.includes("query PreviewDeleteOlderThan") &&
        operation.variables?.input.days === 1
      );
    });
    await days.fill("1");
    const result = await response;
    expect(result.request().postDataJSON().variables.input.resource).toBe(
      resource,
    );
    const body = await result.json();
    expect(body.errors).toBeUndefined();
    const preview = body.data.previewDeleteOlderThan;
    const button = sheet.getByRole("button", { name: /^Delete \d+ records?$/ });
    if (preview.totalCount) {
      await expect(button).toBeEnabled();
      await expect(sheet.getByRole("listitem")).toHaveCount(
        preview.items.length,
      );
    } else {
      await expect(sheet.getByText("No matching records")).toBeVisible();
      await expect(button).toBeDisabled();
    }
    if (resource === "UNIFIED") {
      await expect(
        sheet.getByText(
          `Console logs: ${preview.consoleCount} · Analytics events: ${preview.analyticsCount}`,
        ),
      ).toBeVisible();
    }
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(sheet).toHaveCount(0);
  });
}
