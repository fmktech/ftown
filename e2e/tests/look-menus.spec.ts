import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The menu of an agent and the question before it is stopped (ui/src/app/menus.css). */
const PHONE = { width: 390, height: 844 }, SMALL = { width: 320, height: 568 }, FLAT = { width: 667, height: 280 }, WIDE = { width: 1280, height: 800 };
const menu = (page: Page) => page.getByRole("menu", { name: "Session actions" });
const entry = (page: Page, name: string) => menu(page).getByRole("menuitem", { name, exact: true });
const question = (page: Page, name: string) => page.getByRole("dialog", { name: `Stop “${name}”?` });
const openMenu = (page: Page, name: string) => page.getByRole("button", { name: `More about ${name}`, exact: true }).click();
/** Of each button: left, top, width, height, and whether its words are cut. */
const boxes = (page: Page, within: string) => page.locator(`${within} button`).evaluateAll(buttons => buttons.map(button => {
  const { left, top, width, height } = button.getBoundingClientRect();
  return { name: button.textContent, left, top, width, height, cut: button.scrollWidth > button.clientWidth || button.scrollHeight > button.clientHeight };
}));
const inside = (page: Page, selector: string) => page.locator(selector).evaluate(element => {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
});

for (const colorScheme of ["light", "dark"] as const) test(`the menu and the question fit a finger and every screen, ${colorScheme}`, async ({ page }) => {
  test.setTimeout(120_000);
  const name = `Fig ${randomUUID().slice(0, 6)}`;
  await page.emulateMedia({ colorScheme });
  await page.setViewportSize(PHONE);
  await loginWorkspace(page, { face: "map", bridge: "writer" });
  await withShells([name], async () => {
    for (const size of [PHONE, SMALL, WIDE]) {
      await page.setViewportSize(size);
      await openMenu(page, name);
      const lines = await boxes(page, ".action-menu");
      expect(lines.map(line => line.name)).toEqual(expect.arrayContaining(["Rename", "Clone", "Stop", "Remove"]));
      for (const line of lines) { expect(line.height, line.name!).toBeGreaterThanOrEqual(size === WIDE ? 40 : 44); expect(line.cut, line.name!).toBe(false); }
      expect(await inside(page, ".action-menu")).toBe(true);
      await expect(menu(page).locator(".menu-icon")).toHaveCount(lines.length);
      await entry(page, "Stop").click();
      await expect(question(page, name).getByRole("button", { name: "Keep running" })).toBeFocused();
      const [keep, stop] = await boxes(page, ".question");
      expect([keep.width, keep.height, keep.cut, stop.cut]).toEqual([stop.width, stop.height, false, false]);
      expect(keep.height).toBeGreaterThanOrEqual(44);
      // On a phone below each other, the safe one on top.
      if (size === WIDE) expect(stop.top).toBe(keep.top); else expect(stop.top).toBeGreaterThan(keep.top + keep.height);
      expect(await inside(page, ".question")).toBe(true);
      // Both words for "no" of the keyboard and the pointer: the agent goes on.
      if (size === SMALL) await page.mouse.click(4, 4); else await page.keyboard.press("Escape");
      await expect(question(page, name)).toHaveCount(0);
    }
    // A small phone held sideways, with the browser's own bars: the menu is higher than the screen, and its own scrolling does not close it.
    await page.setViewportSize(FLAT);
    await openMenu(page, name);
    expect(await inside(page, ".action-menu")).toBe(true);
    expect(await menu(page).evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await expect(entry(page, "Remove")).not.toBeInViewport({ ratio: 1 });
    await menu(page).evaluate(element => new Promise<void>(done => {
      element.addEventListener("scroll", () => requestAnimationFrame(() => done()), { once: true });
      element.scrollTop = element.scrollHeight;
    }));
    await expect(entry(page, "Remove")).toBeInViewport({ ratio: 1 });
    // Nothing above has stopped it: the entry is still there, and now it does.
    await entry(page, "Stop").click();
    await question(page, name).getByRole("button", { name: "Stop session" }).click();
    await expect(question(page, name)).toHaveCount(0);
    await expect(async () => {
      await openMenu(page, name);
      await expect(entry(page, "Remove")).toBeVisible();
      const running = await entry(page, "Stop").count();
      await page.keyboard.press("Escape");
      expect(running).toBe(0);
    }).toPass({ timeout: 30_000 });
  });
});

test("the classic view keeps its small menu and question, without icons", async ({ page }) => {
  const name = `Fig ${randomUUID().slice(0, 6)}`;
  await page.setViewportSize(WIDE);
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([name], async () => {
    const row = page.locator("[data-session-row]").filter({ hasText: name });
    await row.hover();
    await row.getByRole("button", { name: "Session actions", exact: true }).click();
    for (const line of await boxes(page, ".action-menu")) expect(line.height, line.name!).toBeCloseTo(28, 0);
    expect(await entry(page, "Rename").evaluate(element => getComputedStyle(element).fontSize)).toBe("12px");
    for (const icon of await menu(page).locator(".menu-icon").all()) await expect(icon).toBeHidden();
    await entry(page, "Stop").click();
    const [keep, stop] = await boxes(page, ".question");
    expect([keep.height, stop.height, stop.top]).toEqual([36, 36, keep.top]);
    expect(await question(page, name).getByRole("button", { name: "Stop session" }).evaluate(element => getComputedStyle(element).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    await page.keyboard.press("Escape");
    await expect(question(page, name)).toHaveCount(0);
  });
});
