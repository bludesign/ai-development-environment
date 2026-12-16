import { expect, test } from "@playwright/test";

import { screenshotSessionToken } from "../scripts/mock-data/auth";

test("Pure Black follows the system and account links work in the sidebar", async ({
  page,
  isMobile,
}) => {
  await page.setExtraHTTPHeaders({
    Authorization: `Bearer ${screenshotSessionToken}`,
  });
  // Other screenshot workers share this account. Keep this switch local to the test.
  let pureBlack = false;
  await page.route("**/api/preferences/appearance", async (route) => {
    if (route.request().method() === "PATCH") {
      pureBlack = route.request().postDataJSON().pureBlack;
    }
    await route.fulfill({ json: { pureBlack } });
  });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/en/system/settings");
  const toggle = page.getByRole("switch", { name: "Pure Black" });
  const canvas = page.locator('[data-slot="sidebar-inset"]');
  const account = page.getByRole("button", { name: /Avery Morgan/ });
  async function openAccount() {
    if (isMobile)
      await page
        .getByRole("button", { name: "Show navigation", exact: true })
        .click();
    await account.click();
  }

  const light = await canvas.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await page.emulateMedia({ colorScheme: "dark" });
  const dark = await canvas.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  expect(light).not.toBe(dark);
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(canvas).toHaveCSS("background-color", "rgb(0, 0, 0)");
  await expect(page.locator('[data-slot="app-header"]')).toHaveCSS(
    "background-color",
    "rgb(0, 0, 0)",
  );
  await page.emulateMedia({ colorScheme: "light" });
  await expect(canvas).toHaveCSS("background-color", light);
  await expect(toggle).toBeChecked();
  await page.emulateMedia({ colorScheme: "dark" });
  await openAccount();
  const menu = page.getByRole("menu");
  await expect(menu).toHaveCSS("background-color", "rgb(20, 20, 20)");
  await expect(menu.getByRole("menuitem", { name: "Log out" })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Profile" }).click();
  await expect(page).toHaveURL(/\/en\/profile$/);
  await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
  await expect(
    page.getByRole("main").getByText("avery@acme.example"),
  ).toBeVisible();
  await expect(page.getByText("Member since")).toBeVisible();
  await expect(canvas).toHaveCSS("background-color", "rgb(0, 0, 0)");
  if (isMobile) await expect(account).toBeHidden();
  await openAccount();
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(canvas).toHaveCSS("background-color", dark);
});
