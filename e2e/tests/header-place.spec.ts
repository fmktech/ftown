import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";

/** What the person can press in the header stays where it is when the words about the connection change. */
const header = (page: Page) => page.getByRole("banner");
const words = (page: Page) => page.getByRole("group", { name: "Connection overview" }).getByRole("status");
const session = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(name) }).first();
const board = (page: Page) => page.getByRole("button", { name: /^Open board for E2E on / });
/** The page's own way, without the mouse: that one may be held down. */
const press = (button: Locator) => button.evaluate(element => (element as HTMLElement).click());

async function places(page: Page) {
  return header(page).evaluate(element => {
    const shown = [...element.querySelectorAll<HTMLElement>("button, a")].filter(button => button.offsetParent && button.getClientRects().length);
    return { wide: element.scrollWidth <= element.clientWidth, buttons: shown.map(button => {
      const { left, right, top, bottom } = button.getBoundingClientRect();
      return `${button.getAttribute("aria-label") ?? button.innerText}: ${[left, right, top, bottom].map(Math.round).join(" ")}`;
    }) };
  });
}

test("a press on Computers counts while the words beside it change", async ({ page }) => {
  test.setTimeout(150_000);
  const name = `Place ${randomUUID().slice(0, 6)}`, computers = page.getByRole("dialog", { name: "Computers", exact: true });
  await withShells([name], async () => {
    await login(page); await waitForBridgeOnline(page);
    const button = header(page).getByRole("button", { name: "Computers", exact: true });
    await expect(words(page)).toHaveText("Workspace");
    const line = /^(Encrypted relay|Direct connection)$/;
    for (const [change, said] of [[session(page, name), line], [board(page), / · (Encrypted relay|Direct connection)$/], [page.getByRole("button", { name: "Back to workspace" }), line]] as const) {
      const before = await words(page).innerText(), box = (await button.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await press(change);
      await expect(words(page)).toHaveText(said);
      expect(await words(page).innerText()).not.toBe(before);
      await page.mouse.up();
      await expect(computers).toBeVisible();
      await computers.getByRole("button", { name: "Close computers" }).click();
      await expect(computers).toBeHidden();
    }
  });
});

test("the header's buttons have the same places with all words, also on narrow windows", async ({ page }) => {
  test.setTimeout(150_000);
  const name = `Place ${randomUUID().slice(0, 6)}`, widths = [320, 375, 430, 768, 1280];
  await withShells([name], async () => {
    await login(page); await waitForBridgeOnline(page);
    const all = async () => {
      const found: Record<number, Awaited<ReturnType<typeof places>>> = {};
      for (const width of widths) { await page.setViewportSize({ width, height: 800 }); found[width] = await places(page); }
      await page.setViewportSize({ width: 1280, height: 800 });
      return found;
    };
    await expect(words(page)).toHaveText("Workspace");
    const before = await all();
    for (const width of widths) expect(before[width], `${width}`).toMatchObject({ wide: true });
    expect(before[1280].buttons.length).toBeGreaterThan(4); expect(before[320].buttons.length).toBeGreaterThan(2);
    await press(session(page, name));
    await expect(words(page)).toHaveText(/^(Encrypted relay|Direct connection)$/);
    expect(await all()).toEqual(before);
    await press(board(page));
    await expect(words(page)).toHaveText(/ · (Encrypted relay|Direct connection)$/);
    expect(await all()).toEqual(before);
    // A very long name, put in by the test: the words are cut, no button gives way.
    await page.setViewportSize({ width: 768, height: 800 });
    const cut = await words(page).evaluate(element => { element.firstChild!.nodeValue = `${"Workshop upstairs ".repeat(12)}· Direct connection`; return element.scrollWidth > element.clientWidth; });
    expect(cut).toBe(true);
    expect(await places(page)).toEqual(before[768]);
  });
});
