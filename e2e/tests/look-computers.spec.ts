import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The window with the computers, and the one close button of all windows (ui/src/app/computers.css). */
const windowOf = (page: Page) => page.getByRole("dialog", { name: "Computers" });
const open = async (page: Page) => { await page.getByRole("button", { name: /^Computers/ }).first().click(); await expect(windowOf(page)).toBeVisible(); };
const faults = (place: Locator) => place.evaluate(dialog => {
  const seen = [...dialog.querySelectorAll<HTMLElement>("*")].filter(element => element.offsetParent && !element.matches(".sr-only"));
  const name = (element: HTMLElement) => (element.textContent ?? "").trim().slice(0, 30);
  return {
    low: seen.filter(element => element.matches("button") && Math.min(element.getBoundingClientRect().height, element.getBoundingClientRect().width) < 44).map(name),
    // The letter in the close button is not shown: a drawn cross stands there.
    small: seen.filter(element => !element.matches(".window-close") && [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim()) && parseFloat(getComputedStyle(element).fontSize) < 14).map(name),
    cut: seen.filter(element => element.matches("button, dt, dd") && element.scrollWidth > element.clientWidth).map(name),
    sideways: dialog.scrollWidth > dialog.clientWidth,
  };
});
const closing = (button: Locator) => button.evaluate(element => { const { width, height } = element.getBoundingClientRect(), { fontSize } = getComputedStyle(element); return [width, height, fontSize, getComputedStyle(element, "::before").content]; });

for (const colorScheme of ["light", "dark"] as const) test(`the window with the computers fits a finger and every screen, ${colorScheme}`, async ({ page }) => {
  await page.emulateMedia({ colorScheme });
  await loginWorkspace(page, { face: "map", bridge: "writer" });
  await open(page);
  for (const width of [390, 320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await faults(windowOf(page)), `${width}`).toEqual({ low: [], small: [], cut: [], sideways: false });
  }
  const own = windowOf(page).getByRole("button", { name: "Close computers" });
  expect(await closing(own)).toEqual([44, 44, "0px", '""']);
  await windowOf(page).getByRole("button", { name: "Instructions" }).first().click();
  const next = page.getByRole("button", { name: "Close agent instructions" });
  expect(await closing(next)).toEqual([44, 44, "0px", '""']);
  await next.click(); await expect(next).toHaveCount(0);
});

test("the classic view keeps its window with the computers and its close button", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await open(page);
  const [, , letters, cross] = await closing(windowOf(page).getByRole("button", { name: "Close computers" }));
  expect([letters === "0px", cross]).toEqual([false, "none"]);
  expect(await windowOf(page).locator(".computer-status").first().evaluate(element => getComputedStyle(element).fontSize)).toBe("12px");
});
