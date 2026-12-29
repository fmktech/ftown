import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Locator, type Page } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/** What the person can press in the header stays where it is when the words about the connection change. */
const header = (page: Page) => page.getByRole("banner");
const words = (page: Page) => page.getByRole("group", { name: "Connection overview" }).getByRole("status");
const session = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(name) }).first();
const board = (page: Page, project: string) => page.getByRole("button", { name: new RegExp(`^Open board for ${project} on `) });
const command = async (args: string[], sessionId?: string) => (await promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), ...args], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: sessionId }), timeout: 30_000 })).stdout;
/** A project of the test's own, with a board, and a terminal in it. */
async function withProject(run: (project: string, name: string) => Promise<void>) {
  const mark = randomUUID().slice(0, 6), project = `Place ${mark}`, name = `Birch ${mark}`;
  const created = JSON.parse(await command(["projects", "create", project, "--json"])) as { project: { id: string } };
  try { await withShells([name], () => run(project, name), project); } finally { await command(["projects", "delete", created.project.id]); }
}
/** The page draws for the new width a moment after the window has it. */
async function resize(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await expect(header(page).getByRole("button", { name: /^Account: / })).toBeVisible({ visible: width >= 768 });
  await expect(header(page).getByRole("button", { name: "Open navigation menu" })).toBeVisible({ visible: width < 768 });
}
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
  const computers = page.getByRole("dialog", { name: "Computers", exact: true });
  await withProject(async (project, name) => {
    await login(page, { face: "classic" }); await waitForBridgeOnline(page);
    const button = header(page).getByRole("button", { name: "Computers", exact: true });
    await expect(words(page)).toHaveText("Workspace");
    const line = /^(Encrypted relay|Direct connection)$/;
    for (const [change, said] of [[session(page, name), line], [board(page, project), / · (Encrypted relay|Direct connection)$/], [page.getByRole("button", { name: "Back to workspace" }), line]] as const) {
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
  const widths = [320, 375, 430, 768, 1280];
  await withProject(async (project, name) => {
    await login(page, { face: "classic" }); await waitForBridgeOnline(page);
    const all = async () => {
      const found: Record<number, Awaited<ReturnType<typeof places>>> = {};
      for (const width of widths) { await resize(page, width); found[width] = await places(page); }
      return found;
    };
    await expect(words(page)).toHaveText("Workspace");
    const before = await all();
    for (const width of widths) expect(before[width], `${width}`).toMatchObject({ wide: true });
    expect(before[1280].buttons.length).toBeGreaterThan(4); expect(before[320].buttons.length).toBeGreaterThan(2);
    await press(session(page, name));
    await expect(words(page)).toHaveText(/^(Encrypted relay|Direct connection)$/);
    expect(await all()).toEqual(before);
    await press(board(page, project));
    await expect(words(page)).toHaveText(/ · (Encrypted relay|Direct connection)$/);
    expect(await all()).toEqual(before);
    // A very long name, put in by the test: the words are cut, no button gives way.
    await resize(page, 768);
    const cut = await words(page).evaluate(element => { element.firstChild!.nodeValue = `${"Workshop upstairs ".repeat(12)}· Direct connection`; return element.scrollWidth > element.clientWidth; });
    expect(cut).toBe(true);
    expect(await places(page)).toEqual(before[768]);
  });
});

/** As an agent calls it. */
async function ask(id: string) {
  await command(["sessions", "attention", "--title", "Paper", "--message", "Which paper?", "--option", "Red", "--option", "Blue"], id);
}

test.describe("over two terminals on the map", () => {
  test.use({ viewport: { width: 1440, height: 860 } });
  test("a press on the computer counts while another agent begins to wait, and the keyboard stays in its terminal", async ({ page }) => {
    test.setTimeout(180_000);
    const mark = randomUUID().slice(0, 6), [left, right, asks] = ["Oak", "Elm", "Ash"].map(word => `${word} ${mark}`);
    await withShells([left, right, asks], async () => {
      await login(page, { face: "classic" }); await waitForBridgeOnline(page);
      await page.getByRole("button", { name: /^Account: / }).click();
      await page.getByRole("button", { name: "Map view" }).click();
      const side = (name: string) => page.getByRole("region", { name: `Session workspace: ${name}` });
      const prompt = (name: string) => expect(side(name).locator(".xterm-rows")).toContainText("$", { timeout: 45_000 });
      await page.getByRole("button", { name: new RegExp(`^${left}, `) }).click(); await prompt(left);
      await page.getByRole("button", { name: "Put something beside it" }).click();
      await page.getByRole("combobox").fill(right);
      await expect(page.getByRole("option", { name: new RegExp(right) })).toBeVisible();
      await page.keyboard.press("Enter"); await prompt(right);
      const bar = side(left).getByTestId("terminal-header"), inbox = bar.getByRole("button", { name: /^1 other agent waits/ }), keyboard = side(left).locator(".xterm-helper-textarea");
      await side(left).locator(".xterm-screen").click(); await expect(keyboard).toBeFocused();
      const computer = bar.getByRole("button", { name: /, (Encrypted relay|Direct connection)$/ }), box = (await computer.boundingBox())!;
      const buttons = () => bar.getByRole("button").evaluateAll(all => all.map(one => { const { left, right } = one.getBoundingClientRect(); return `${one.className}: ${Math.round(left)} ${Math.round(right)}`; }));
      const before = await buttons();

      await expect(inbox).toHaveCount(0);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await ask(await waitForSessionId(asks));
      await expect(inbox).toBeVisible({ timeout: 30_000 });
      await page.mouse.up();
      const computers = page.getByRole("dialog", { name: "Computers", exact: true });
      await expect(computers).toBeVisible();
      await computers.getByRole("button", { name: "Close computers" }).click();
      expect(await buttons()).toEqual([...before.slice(0, 1), expect.stringContaining("m2-stage-others"), ...before.slice(1)]);

      // It goes again while the person types: the letters stay with their terminal.
      await side(left).locator(".xterm-screen").click(); await expect(keyboard).toBeFocused();
      await bridgeApiFetch("DELETE", `/api/sessions/${await waitForSessionId(asks)}`);
      await expect(inbox).toHaveCount(0, { timeout: 30_000 });
      await expect(keyboard).toBeFocused();
      expect(await buttons()).toEqual(before);
    });
  });
});
