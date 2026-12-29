import { test } from "../helpers/fixtures";
import { expect } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, permissions: ["clipboard-read", "clipboard-write"] });

test("the note about the last starts can be copied from the menu on a phone", async ({ page }) => {
  await login(page, { face: "classic" });
  await waitForBridgeOnline(page);
  await page.reload();
  await waitForBridgeOnline(page);
  await page.getByRole("button", { name: "Open navigation menu" }).tap();
  await page.getByRole("button", { name: "Copy start details" }).tap();
  await expect(page.getByText("Copied.", { exact: true })).toBeVisible();
  const starts = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  expect(starts.length).toBeGreaterThan(1);
  expect(starts[0]).toMatchObject({ step: "dashboard", drawn: true });
});
