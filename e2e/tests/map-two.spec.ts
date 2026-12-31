import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { controlBroker, controlDirect, holdIncoming, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { atomicHtml, clickInPreview, createPreviewFixture, previewSimpleHtml } from "../helpers/session-preview";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/** Two real terminals beside each other. The line that must not move: what is typed for one agent never reaches the other. */
test.use({ viewport: { width: 1440, height: 860 } });

const side = (page: Page, name: string) => page.getByRole("region", { name: `Session workspace: ${name}` });
const rows = (page: Page, name: string) => side(page, name).locator(".xterm-rows");
/** A click into the terminal. */
const into = (page: Page, name: string) => side(page, name).locator(".xterm-screen").click();
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const hasKeyboard = (page: Page, name: string) => expect(side(page, name).locator(".xterm-helper-textarea")).toBeFocused();
const prompt = (page: Page, name: string) => expect(rows(page, name)).toContainText("$", { timeout: 45_000 });
const toMap = (page: Page) => page.getByRole("button", { name: /^Back to the map/ }).click();
const other = (page: Page) => page.keyboard.press("Control+;");
/** All that a terminal shows, without the breaks of its narrow lines. */
const text = async (page: Page, name: string) => (await rows(page, name).evaluate(element => [...element.children].map(row => row.textContent ?? "").join(""))).replace(/\s+/g, "");
const names = (...words: string[]) => words.map(word => `${word} ${randomUUID().slice(0, 6)}`);

async function mapOn(page: Page) {
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("button", { name: "Map view" }).click();
  await expect(page.getByRole("region", { name: "Map of your agents" })).toBeVisible();
}
async function beside(page: Page, name: string) {
  await page.getByRole("button", { name: "Put something beside it" }).click();
  await page.getByRole("combobox").fill(name);
  await expect(page.getByRole("option", { name: new RegExp(name) })).toBeVisible();
  await page.keyboard.press("Enter");
}
async function pair(page: Page, left: string, right: string) {
  await mapOn(page);
  await tile(page, left).click();
  await prompt(page, left);
  await beside(page, right);
  await prompt(page, right);
  await hasKeyboard(page, right);
}

test("two terminals: letters in turn, a click in the middle of a word, back and forth over the map", async ({ page }) => {
  test.setTimeout(180_000);
  const [fig, plum, pear] = names("Fig", "Plum", "Pear");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([fig, plum, pear], async () => {
    await pair(page, fig, plum);
    for (const name of [fig, plum]) await side(page, name).locator(".xterm").evaluate(element => element.setAttribute("data-made", "once"));
    // No waiting between the letters and the key.
    for (const [right, left] of [["e", "p"], ["c", "r"], ["h", "i"], ["o", "n"], [" ", "t"], ["r", "f"], ["1", " "], ["2", "l"], ["3", "4"]]) {
      await page.keyboard.type(right); await other(page); await page.keyboard.type(left); await other(page);
    }
    await expect.poll(() => text(page, plum)).toContain("echor123");
    await expect.poll(() => text(page, fig)).toContain("printfl4");
    await page.keyboard.type("5"); await into(page, fig); await page.keyboard.type("6"); await into(page, plum); await page.keyboard.type("7");
    await expect.poll(() => text(page, plum)).toMatch(/echor12357$/);
    await expect.poll(() => text(page, fig)).toMatch(/printfl46$/);
    for (const name of [fig, plum]) await expect(side(page, name).locator(".xterm")).toHaveAttribute("data-made", "once");

    // The one with the keyboard stays behind the map, the other one closes.
    await toMap(page);
    await expect(tile(page, plum)).toBeFocused();
    await expect(side(page, fig)).toHaveCount(0);
    await tile(page, pear).click(); await prompt(page, pear); await hasKeyboard(page, pear);
    // Shift opens it beside, from the jump window.
    await page.keyboard.press("Control+Shift+K"); await page.getByRole("combobox").fill(fig); await page.keyboard.press("Shift+Enter");
    await prompt(page, fig); await hasKeyboard(page, fig);
    // The agent goes while its terminal has the keyboard: nothing reaches the one that is left.
    await page.getByRole("button", { name: `Close the terminal of ${fig}` }).click();
    await hasKeyboard(page, pear); await expect(side(page, fig)).toHaveCount(0);
  });
});

test("a reload brings both back, and what is typed while the right one opens reaches nobody else", async ({ page }) => {
  test.setTimeout(180_000);
  const [fig, plum] = names("Fig", "Plum");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([fig, plum], async () => {
    await mapOn(page);
    await tile(page, fig).click();
    // The left one has no screen yet, so the right one waits.
    await beside(page, plum);
    await page.keyboard.type("early");
    await prompt(page, fig); await prompt(page, plum); await hasKeyboard(page, plum);
    await page.keyboard.type("late");
    await expect.poll(() => text(page, plum)).toMatch(/late$/);
    expect(await text(page, fig)).not.toMatch(/[early]{2,}$/);

    await page.reload();
    const unlock = page.getByRole("button", { name: "Unlock with passkey", exact: true });
    await expect(unlock.or(side(page, fig)).first()).toBeVisible({ timeout: 45_000 });
    if (await unlock.isVisible()) await unlock.click();
    await prompt(page, fig); await prompt(page, plum); await hasKeyboard(page, plum);
    expect((await side(page, fig).boundingBox())!.x).toBeLessThan((await side(page, plum).boundingBox())!.x);
  });
});

const again = (page: Page) => page.getByRole("button", { name: /^Rerun/ }).filter({ visible: true }).first();
const rerun = (page: Page) => again(page).click({ timeout: 45_000 });
/** The program has ended, and its last words are there. */
const exit = async (page: Page, name: string) => {
  await page.keyboard.type("echo last-$((40+2)); exit\n");
  await expect(again(page)).toBeVisible({ timeout: 45_000 }); await expect.poll(() => text(page, name), { timeout: 45_000 }).toContain("last-42");
};
/** The screen of the program before is gone, and the new one has its prompt. The old one has a "$" too. */
const newPrompt = async (page: Page, name: string) => { await expect.poll(() => text(page, name), { timeout: 45_000 }).not.toContain("last-42"); await prompt(page, name); };
const waiting = (page: Page, name: string) => side(page, name).getByTestId("held-input");

test("after Rerun the keyboard is in the new terminal of that side, on the map and on today's page", async ({ page }) => {
  test.setTimeout(240_000);
  const [fig, plum] = names("Fig", "Plum");
  /** The new program has its prompt there, and the page has signed on to it. */
  const runs = async (name: string) => { await newPrompt(page, name); await expect(side(page, name).locator("[data-takes-input]")).toHaveCount(1, { timeout: 45_000 }); await hasKeyboard(page, name); };
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([fig, plum], async () => {
    await page.getByText(fig, { exact: true }).filter({ visible: true }).first().click();
    await prompt(page, fig); await into(page, fig);
    await exit(page, fig); await rerun(page); await runs(fig);
    await page.keyboard.type("echo list-$((40+2))\n");
    await expect.poll(() => text(page, fig), { timeout: 45_000 }).toContain("list-42"); await expect(waiting(page, fig)).toHaveCount(0);
    await pair(page, fig, plum);
    await exit(page, plum); await rerun(page); await runs(plum);
    await page.keyboard.type("echo map-$((40+2))\n");
    await expect.poll(() => text(page, plum), { timeout: 45_000 }).toContain("map-42"); await expect(waiting(page, plum)).toHaveCount(0);
    expect(await text(page, fig)).not.toContain("map-"); await expect(waiting(page, fig)).toHaveCount(0);
  });
});

test("typed after Rerun before the page has signed on to the new program: it waits on its side and goes once, with Send", async ({ page }) => {
  test.setTimeout(240_000);
  const [fig, plum] = names("Fig", "Plum"), line = await holdIncoming(page);
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([fig, plum], async () => {
    await pair(page, fig, plum); await exit(page, plum);
    const id = await waitForSessionId(plum), screen = async () => ((await bridgeApiFetch("GET", `/api/sessions/${id}/screen`)).body as { lines: string[] }).lines.join("").trim();
    await line.hold(); await rerun(page);
    // The new program has its prompt at the computer, and the page knows nothing of it.
    await expect.poll(screen, { timeout: 45_000 }).toMatch(/\$$/); expect(await text(page, plum)).toContain("last-42");
    await into(page, plum); await hasKeyboard(page, plum); await page.keyboard.type("echo kept-$((40+2))\n");
    await line.release();
    await expect(waiting(page, plum)).toContainText("20 characters not sent", { timeout: 45_000 }); await newPrompt(page, plum);
    expect(await text(page, plum)).not.toContain("kept"); expect(await screen()).not.toContain("kept"); await expect(waiting(page, fig)).toHaveCount(0);
    await waiting(page, plum).getByRole("button", { name: "Send", exact: true }).click({ timeout: 45_000 });
    await expect.poll(() => text(page, plum), { timeout: 45_000 }).toContain("kept-42"); await expect(waiting(page, plum)).toHaveCount(0);
    expect((await text(page, plum)).split("kept-42")).toHaveLength(2); expect(await text(page, fig)).not.toContain("kept");
  });
});

test("without a line: each letter waits for its own agent, and closing asks first", async ({ page }) => {
  test.setTimeout(240_000);
  const broker = await controlBroker(page), direct = await controlDirect(page), [fig, plum] = names("Fig", "Plum");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([fig, plum], async () => {
    await pair(page, fig, plum);
    await direct.disconnect(); await broker.disconnect();
    await expect(side(page, plum).getByText(/Not connected|is offline|Not responding|Reconnecting/).first()).toBeVisible({ timeout: 45_000 });
    for (const [right, left] of [["a", "x"], ["b", "y"], ["c", "z"]]) { await page.keyboard.type(right); await other(page); await page.keyboard.type(left); await other(page); }
    await page.getByRole("button", { name: `Close the terminal of ${plum}` }).click();
    const ask = page.getByRole("dialog", { name: `Text for ${plum} has not been sent yet` });
    await expect(ask).toBeVisible(); await ask.getByRole("button", { name: "Keep it open" }).click(); await hasKeyboard(page, plum);
    // It goes by itself only if the line is back within ten seconds, and nobody knows how fast this machine is. So the line stays away until both wait for the person.
    for (const name of [fig, plum]) await expect(waiting(page, name).getByRole("status")).toHaveText("3 characters not sent", { timeout: 45_000 });
    await broker.reconnect(); await direct.reconnect();
    for (const [name, own] of [[plum, /\$abc$/], [fig, /\$xyz$/]] as const) {
      await waiting(page, name).getByRole("button", { name: "Send", exact: true }).click({ timeout: 45_000 });
      await expect.poll(() => text(page, name), { timeout: 45_000 }).toMatch(own);
      await expect(waiting(page, name)).toHaveCount(0);
    }
  });
});

test("a page in one half: the bar stays, and a click into the page moves the sign of the keyboard", async ({ page }) => {
  test.setTimeout(180_000);
  const [fig, plum] = names("Fig", "Plum"), fixture = await createPreviewFixture();
  try {
    const id = await fixture.create(fig);
    await atomicHtml(join(fixture.directory, "paper.html"), previewSimpleHtml("Winter market", 1));
    await fixture.register(id, "paper.html");
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await withShells([plum], async () => {
      await mapOn(page);
      await tile(page, fig).click();
      await beside(page, plum);
      await prompt(page, plum); await hasKeyboard(page, plum);
      await side(page, fig).getByRole("tab", { name: "Preview" }).click();
      await expect(side(page, fig).getByRole("heading", { name: fig })).toBeVisible();
      await into(page, plum); await hasKeyboard(page, plum); await expect(side(page, plum)).toHaveAttribute("data-side", "keys");
      const paper = side(page, fig).frameLocator('iframe[title="Preview: paper.html"]').locator("body");
      await expect(paper).toBeVisible({ timeout: 30_000 });
      await clickInPreview(paper, side(page, fig), "data-side", "keys");
      await into(page, plum); await page.keyboard.type("back");
      await expect.poll(() => text(page, plum)).toMatch(/back$/);
      await toMap(page); await expect(tile(page, plum)).toBeFocused();
    });
  } finally { await fixture.cleanup(); }
});

test("as in Safari on a Mac, where a clicked button gets no focus: the bar's buttons for the whole page do not change the side", async ({ page }) => {
  test.setTimeout(180_000);
  const [fig, plum, pear] = names("Fig", "Plum", "Pear");
  // What Safari does: the nearest frame around the button gets the focus. The browsers of these tests give it to the button.
  await page.addInitScript(() => window.addEventListener("mousedown", event => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (!button || event.defaultPrevented) return;
    event.preventDefault();
    const frame = button.parentElement?.closest<HTMLElement>("[tabindex]");
    if (frame) frame.focus(); else (document.activeElement as HTMLElement | null)?.blur();
  }));
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([fig, plum, pear], async () => {
    await promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), "sessions", "attention", "--title", "Paper", "--message", "Which size?", "--option", "A4", "--option", "A5"],
      { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: await waitForSessionId(pear) }), timeout: 30_000 });
    await pair(page, fig, plum);
    await page.keyboard.type("one");
    await side(page, fig).getByRole("button", { name: /^\d+ other agents? waits? for you/ }).click();
    const inbox = page.getByRole("dialog", { name: "Inbox" }); await expect(inbox).toBeVisible();
    await page.keyboard.press("Escape"); await expect(inbox).toHaveCount(0); await hasKeyboard(page, plum);
    await page.keyboard.type("two");
    await expect.poll(() => text(page, plum)).toMatch(/onetwo$/);
    expect(await text(page, fig)).toMatch(/\$$/);
    // The browser's own back and forward: both stand as before, with their text.
    await page.goBack(); await expect(tile(page, plum)).toBeVisible(); await page.goForward();
    await expect.poll(() => text(page, plum)).toMatch(/onetwo$/); await hasKeyboard(page, plum); await expect(side(page, fig)).toBeVisible();
    await page.getByRole("button", { name: `Close the terminal of ${fig}` }).click(); await hasKeyboard(page, plum);
    await toMap(page); await expect(tile(page, plum)).toBeVisible();
  });
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true });
  test("scrolling the other terminal does not take the keyboard there, a tap does", async ({ page, browserName }) => {
    test.setTimeout(180_000);
    const [fig, plum] = names("Fig", "Plum");
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await withShells([fig, plum], async () => {
      await pair(page, fig, plum);
      await page.keyboard.type("one");
      const screen = side(page, fig).locator(".xterm-screen"), box = (await screen.boundingBox())!, x = Math.round(box.x + 80), y = Math.round(box.y + 300);
      if (browserName === "chromium") {
        const finger = await page.context().newCDPSession(page);
        await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let step = 1; step <= 6; step++) await finger.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - step * 25 }] });
        await finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else await screen.evaluate((element, at) => {
        // Playwright can only tap here, so the events of a scroll are made by hand.
        const send = (type: string, y: number) => element.dispatchEvent(new PointerEvent(type, { pointerType: "touch", pointerId: 7, isPrimary: true, bubbles: true, cancelable: true, clientX: at.x, clientY: y }));
        send("pointerdown", at.y); send("pointermove", at.y - 40); send("pointercancel", at.y - 40);
      }, { x, y });
      await hasKeyboard(page, plum);
      await page.keyboard.type("two");
      await expect.poll(() => text(page, plum)).toMatch(/onetwo$/);
      expect(await text(page, fig)).toMatch(/\$$/);
      // On a touch screen a tap puts the focus into the field of the key bar below the terminal.
      await page.touchscreen.tap(x, y); await expect(side(page, fig).locator(":focus")).toHaveCount(1);
      await page.keyboard.type("three");
      await expect.poll(() => text(page, fig)).toMatch(/three$/);
      expect(await text(page, plum)).toMatch(/onetwo$/);
    });
  });
});
