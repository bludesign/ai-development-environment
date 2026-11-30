import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

import { screenshotSessionToken } from "../scripts/mock-data/auth";

test("exports only the selected enrolled devices in Apple's TSV format", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({
    Authorization: `Bearer ${screenshotSessionToken}`,
  });
  await page.goto("/system/devices");
  await expect(
    page.getByRole("combobox", { name: "Sort devices" }),
  ).toContainText("Device name");
  await page.getByRole("checkbox", { name: "Select Acme QA iPhone" }).click();
  await page.getByRole("checkbox", { name: "Select Acme Device Lab" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export selected TSV (2)" }).click();
  const path = await (await download).path();
  expect(path).toBeTruthy();
  const lines = (await readFile(path!, "utf8")).trimEnd().split("\n");
  expect(lines).toEqual([
    "Device ID\tDevice Name\tDevice Platform",
    "00008150-000C3D4E5F607182\tAcme Device Lab\tios",
    "00008130-000A1B2C3D4E5F60\tAcme QA iPhone\tios",
  ]);
});
