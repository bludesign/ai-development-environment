import { expect, test } from "@playwright/test";

import { screenshotSessionToken } from "../scripts/mock-data/auth";

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({
    Authorization: `Bearer ${screenshotSessionToken}`,
  });
});

test("Pure Black follows the system and account links work in the sidebar", async ({
  page,
  isMobile,
}) => {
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
  const header = page.locator('[data-slot="app-header"]');
  const darkTheme = page.locator(
    'head meta[name="theme-color"][media="(prefers-color-scheme: dark)"]',
  );
  const account = page.getByRole("button", { name: /Avery Morgan/ });
  async function expectMatchingHeaders() {
    const color = await header.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    // The transparent sidebar headers show the background of their containers.
    const sidebars = page.locator('[data-sidebar="sidebar"]');
    if (!isMobile) {
      await expect(sidebars).toHaveCount(2);
      for (const sidebar of await sidebars.all()) {
        await expect(sidebar).toHaveCSS("background-color", color);
      }
      return;
    }
    for (const panel of ["navigation", "notifications"]) {
      await page
        .getByRole("button", { name: `Show ${panel}`, exact: true })
        .click();
      await expect(sidebars).toHaveCSS("background-color", color);
      await sidebars.getByRole("button", { name: `Close ${panel}` }).click();
      await expect(sidebars).toHaveCount(0);
    }
  }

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
  await expectMatchingHeaders();
  await page.emulateMedia({ colorScheme: "dark" });
  const dark = await canvas.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  expect(light).not.toBe(dark);
  await expectMatchingHeaders();
  await expect(darkTheme).toHaveAttribute("content", "#252525");
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(darkTheme).toHaveAttribute("content", "#000000");
  await expect(canvas).toHaveCSS("background-color", "rgb(0, 0, 0)");
  await expect(header).toHaveCSS("background-color", "rgb(10, 10, 10)");
  await expectMatchingHeaders();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(canvas).toHaveCSS("background-color", light);
  await expect(toggle).toBeChecked();
  await expectMatchingHeaders();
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
  await expect(darkTheme).toHaveAttribute("content", "#000000");
  if (isMobile) await expect(account).toBeHidden();
  await openAccount();
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(toggle).toBeChecked();
  await expect(darkTheme).toHaveAttribute("content", "#000000");
  await toggle.click();
  await expect(canvas).toHaveCSS("background-color", dark);
  await expect(darkTheme).toHaveAttribute("content", "#252525");
});

test("profile details stack between both open sidebars on a tablet", async ({
  page,
}) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/en/profile");
  await expect(page.locator('[data-slot="sidebar-container"]')).toHaveCount(2);
  const main = page.getByRole("main");
  const email = main.getByText("avery@acme.example");
  await expect(email).toBeVisible();
  const emailBottom = await email.evaluate(
    (element) => element.getBoundingClientRect().bottom,
  );
  const dateTop = await main
    .getByText("Member since")
    .evaluate((element) => element.getBoundingClientRect().top);
  expect(dateTop).toBeGreaterThan(emailBottom);
});

test("a tab reloads its account when a preference write conflicts", async ({
  page,
}) => {
  await page.goto("/en/system/settings");
  await page.route("**/api/preferences/appearance", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    await route.fulfill({ status: 409, json: { error: { code: "CONFLICT" } } });
  });
  const toggle = page.getByRole("switch", { name: "Pure Black" });
  await expect(toggle).not.toBeChecked();
  const reload = page.waitForRequest(
    (request) => request.isNavigationRequest() && request.url() === page.url(),
  );
  await toggle.click();
  await reload;
  await expect(toggle).not.toBeChecked();
});
