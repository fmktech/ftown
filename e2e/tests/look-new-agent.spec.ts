import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The window for a new agent (ui/src/app/new-agent.css): room for a finger, letters that can be read, and nothing cut. */
const form = (page: Page) => page.getByRole("dialog", { name: "New Session" });
const open = async (page: Page) => { await page.getByRole("button", { name: /^(New agent|Create a new session)$/ }).first().click(); await expect(form(page)).toBeVisible(); };
/** What is too low for a finger, what has letters under 14 px, and whether the window can be moved sideways. */
const faults = (page: Page) => form(page).evaluate(dialog => {
  const seen = [...dialog.querySelectorAll<HTMLElement>("*")].filter(element => element.offsetParent);
  const name = (element: HTMLElement) => element.id || (element.textContent ?? "").trim().slice(0, 30);
  return {
    low: seen.filter(element => element.matches("button, select, textarea, summary, [data-computer-choice], input:not([type=radio], [type=checkbox])") && element.getBoundingClientRect().height < 44).map(name),
    small: seen.filter(element => [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim()) && parseFloat(getComputedStyle(element).fontSize) < 14).map(name),
    cut: seen.filter(element => element.matches("button") && element.scrollWidth > element.clientWidth).map(name),
    sideways: dialog.scrollWidth > dialog.clientWidth,
  };
});
const none = { low: [], small: [], cut: [], sideways: false };

for (const colorScheme of ["light", "dark"] as const) test(`the window for a new agent fits a finger and every screen, ${colorScheme}`, async ({ page }) => {
  await page.emulateMedia({ colorScheme });
  await loginWorkspace(page, { face: "map", bridge: "writer" });
  await open(page);
  const task = form(page).getByLabel(/^First task/);
  await task.fill("Print the total first");
  for (const width of [390, 320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await faults(page), `${width}`).toEqual(none);
    await form(page).getByText("More options").click();
    await expect(form(page).getByLabel(/^Working Directory/)).toBeVisible();
    expect(await faults(page), `${width}, more options`).toEqual(none);
    await form(page).getByText("More options").click();
    const [cancel, create] = await Promise.all(["Cancel", "Create Session"].map(name => form(page).getByRole("button", { name, exact: true }).boundingBox()));
    // In one row, and both always in the window, however far it is scrolled.
    expect([cancel!.y, cancel!.height]).toEqual([create!.y, create!.height]);
    if (width < 768) expect(cancel!.width).toBe(create!.width);
    await expect(form(page).getByRole("button", { name: "Create Session" })).toBeInViewport({ ratio: 1 });
  }
  // The computer that is chosen can be told without its colour.
  const marks = await form(page).locator("[data-computer-choice]").evaluateAll(rows => rows.map(row => [row.querySelector("input")!.checked, getComputedStyle(row, "::before").borderTopWidth]));
  expect(marks.filter(([chosen]) => chosen)).toEqual([[true, "6px"]]);
  expect(marks.filter(([chosen]) => !chosen).every(([, edge]) => edge === "2px")).toBe(true);
  await expect(task).toHaveValue("Print the total first");
});

test("the classic view keeps its window for a new agent", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await open(page);
  const style = (name: RegExp) => form(page).getByLabel(name).evaluate(element => { const { fontSize, borderTopWidth } = getComputedStyle(element); return [fontSize, borderTopWidth, element.getBoundingClientRect().height]; });
  expect(await style(/^Project$/)).toEqual(["14px", "1px", 40]);
  expect(await form(page).locator("[data-computer-choice]").first().evaluate(row => getComputedStyle(row, "::before").content)).toBe("none");
});
