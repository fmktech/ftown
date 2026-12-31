import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The ground of the map, light and dark (ui/src/app/look.css). */
const LIGHT = "rgb(223, 228, 234)", DARK = "rgb(20, 21, 31)";
const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const card = (page: Page) => page.getByRole("dialog").first().evaluate(element => getComputedStyle(element).backgroundColor);
const LIGHT_CARD = "rgb(255, 255, 255)", DARK_CARD = "rgb(36, 38, 56)";
const newAgent = (page: Page) => page.getByRole("button", { name: /^(New agent|Create a new session)$/ }).first();

/** Notes the look of the page as soon as it has a body, before any code of the page itself has run. */
async function noteFirstLook(page: Page) {
  await page.addInitScript(() => {
    const seen = new MutationObserver(() => {
      if (!document.body) return;
      seen.disconnect();
      (window as unknown as { firstLook?: string }).firstLook = document.documentElement.dataset.look ?? "device";
    });
    seen.observe(document, { childList: true, subtree: true });
  });
}
const firstLook = (page: Page) => page.evaluate(() => (window as unknown as { firstLook?: string }).firstLook);

test("before signing in the page looks like the device", async ({ page }) => {
  await noteFirstLook(page);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/workspace/connect");
  await expect(page.getByRole("heading", { name: "Your workspaces", exact: true })).toBeVisible();
  expect(await firstLook(page)).toBe("device");
  expect(await ground(page)).toBe(LIGHT);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => ground(page)).toBe(DARK);
});

test("with the map every window follows the device, also while somebody types", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await loginWorkspace(page, { face: "map", bridge: "writer" });
  await newAgent(page).click();
  await expect(page.getByRole("heading", { name: "New Session" })).toBeVisible();
  const task = page.getByRole("dialog").first().getByRole("textbox").first();
  await task.fill("Half a sent");
  expect([await ground(page), await card(page)]).toEqual([LIGHT, LIGHT_CARD]);
  // The edge of a field is darker than the line between two parts.
  expect(await page.getByRole("dialog").first().getByRole("combobox").first().evaluate(element => getComputedStyle(element).borderTopColor)).toBe("rgb(118, 125, 143)");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(async () => [await ground(page), await card(page)]).toEqual([DARK, DARK_CARD]);
  await expect(task).toHaveValue("Half a sent");
  await expect(task).toBeFocused();
});

test("the classic view and its windows are dark on a light device, from the first moment", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await noteFirstLook(page);
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await expect.poll(() => ground(page)).toBe(DARK);
  await newAgent(page).click();
  await expect(page.getByRole("heading", { name: "New Session" })).toBeVisible();
  expect(await card(page)).toBe(DARK_CARD);
  await page.reload();
  await expect.poll(() => firstLook(page)).toBe("dark");
  expect(await ground(page)).toBe(DARK);
});
