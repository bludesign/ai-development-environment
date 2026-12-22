import { expect, test } from "@playwright/test";
import { screenshotSessionToken } from "../scripts/mock-data/auth";
import { setScreenshotTime } from "./screenshot-time";

test("opening a CI counter restores the saved scope and exposes older GitHub runs", async ({
  page,
}, info) => {
  test.skip(!info.project.name.startsWith("desktop"));
  await page.setExtraHTTPHeaders({
    Authorization: `Bearer ${screenshotSessionToken}`,
  });
  await setScreenshotTime(page);
  await page.goto("/en/github/actions?scope=ALL");
  const latest = page.getByRole("checkbox", { name: "Latest only" });
  const scope = page.getByRole("combobox", { name: "Run scope" });
  await expect(latest).toBeChecked();
  await expect(scope).toHaveText("All workflow runs");

  const footer = page.locator('[data-slot="sidebar-footer"]');
  await footer
    .getByRole("link", { name: /^Actions\s*1$/ })
    .and(footer.locator('a[href*="/github/actions"]'))
    .click();
  await expect(scope).toHaveText("My pull requests");
  await expect(latest).not.toBeChecked();
  await expect(page).toHaveURL(/\/github\/actions\?latest=false$/);
  await footer.getByRole("link", { name: /^Pipelines\s*1$/ }).click();
  await expect(
    page.getByRole("combobox", { name: "Pipeline scope" }),
  ).toHaveText("My merge requests only");
  await page.goto("/en/github/actions");
  await expect(scope).toHaveText("My pull requests");
  await expect(latest).toBeChecked();
});
