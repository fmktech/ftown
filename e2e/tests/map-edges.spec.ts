import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/**
 * On the home screen of an iPhone the page reaches below the clock and the camera. No test browser has them: the page keeps their size in
 * variables, and the test sets those.
 */
const EDGE = 59;
type Side = "top" | "left" | "right";

async function cover(page: Page, sides: Side[]) {
  await page.evaluate(([names, px]) => { for (const side of names) document.documentElement.style.setProperty(`--safe-${side}`, `${px}px`); }, [sides, EDGE] as const);
}

/** What is there to read or to press in the covered strips. The dark ground behind a window counts as nothing. */
const below = (page: Page, sides: Side[]) => page.evaluate(([names, px]) => {
  const found = new Set<string>(), width = innerWidth, height = innerHeight, step = 6;
  const look = (x: number, y: number) => {
    const element = document.elementFromPoint(x, y)?.closest("button, a, input, textarea, select, h1, h2, h3, p, li, header, section, dialog, .m2, .xterm, [role=dialog], [role=menu], [role=region]");
    if (!element) return;
    const box = element.getBoundingClientRect();
    // Beside an open <dialog> the browser names the dialog itself.
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return;
    found.add(`${element.tagName.toLowerCase()} ${element.getAttribute("aria-label") ?? element.className}`.slice(0, 90));
  };
  for (const side of names) for (let along = 2; along < (side === "top" ? width : height); along += step) for (let deep = 1; deep < px; deep += step) {
    if (side === "top") look(along, deep); else look(side === "left" ? deep : width - deep, along);
  }
  return [...found];
}, [sides, EDGE] as const);
const clear = (page: Page, sides: Side[], what: string) => expect.poll(() => below(page, sides), { message: what }).toEqual([]);

/** The menu with the switch has another name in the header of a phone. */
async function mapOn(page: Page, menu: string | RegExp) {
  await page.getByRole("button", { name: menu }).click();
  await page.getByRole("button", { name: "Map view" }).click();
}
const names = (...words: string[]) => words.map(word => `${word} ${randomUUID().slice(0, 6)}`);
const row = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });

/** Every place of the map that reaches to an edge, one after the other. */
async function everywhere(page: Page, name: string, sides: Side[]) {
  await clear(page, sides, "the map");
  const panel = page.locator(".m2-panel"), closed = async () => { await panel.getByRole("button", { name: /^Close/ }).first().click(); await expect(panel).toHaveCount(0); };
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(panel).toBeVisible();
  await clear(page, sides, "the menu");
  await closed();
  await page.getByRole("button", { name: /^Inbox/ }).click();
  await expect(panel).toBeVisible();
  await clear(page, sides, "the inbox");
  await closed();
  await page.getByRole("button", { name: `More about ${name}` }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await clear(page, sides, "the menu of an agent");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Find an agent", exact: true }).click();
  await expect(page.getByRole("combobox")).toBeVisible();
  await clear(page, sides, "the search");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New agent", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New Session" })).toBeVisible();
  await clear(page, sides, "a new agent");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "New Session" })).toHaveCount(0);
  await row(page, name).click();
  await expect(page.locator(".xterm-rows")).toContainText("$", { timeout: 45_000 });
  await clear(page, sides, "the terminal");
}

test.describe("upright", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("nothing of the map lies below the clock of a phone", async ({ page }) => {
    test.setTimeout(150_000);
    // Enough for a list that is longer than the screen.
    const agents = names("Fig", "Plum", "Pear", "Lime", "Kiwi", "Date", "Sloe", "Yuzu", "Quince", "Medlar", "Peach", "Mango");
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await withShells(agents, async () => {
      await cover(page, ["top"]);
      await mapOn(page, "Open navigation menu");
      const list = page.getByRole("region", { name: "List of your agents" });
      await expect(row(page, agents[11])).toBeAttached();
      await clear(page, ["top"], "the list");
      await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
      expect(await list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      await clear(page, ["top"], "the list, moved up");
      // iOS writes the clock in white, in the light map too.
      expect(await page.evaluate(() => getComputedStyle(document.elementFromPoint(20, 20)!).backgroundColor)).toBe("rgb(6, 6, 8)");
      await list.evaluate(element => { element.scrollTop = 0; });
      await everywhere(page, agents[0], ["top"]);
    });
  });
});

test.describe("lying down", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });
  test("nothing of the map lies beside the camera of a phone that lies on its side", async ({ page }) => {
    test.setTimeout(150_000);
    const [fig] = names("Fig");
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await withShells([fig], async () => {
      await cover(page, ["left", "right"]);
      await mapOn(page, /^Account: /);
      await expect(row(page, fig)).toBeVisible();
      await everywhere(page, fig, ["left", "right"]);
    });
  });
});
