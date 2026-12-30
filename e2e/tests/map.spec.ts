import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { controlBroker, controlDirect, terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/** The map as the page, with real terminals. The terminal must never be made anew by the map: a mark on its element shows it. */
const memberHome = process.env.E2E_SECOND_BRIDGE_HOME ?? join(E2E_DIR, ".bridge-home-2");
const rows = (page: Page) => page.locator(".xterm-rows").first();
const bar = (page: Page) => page.getByTestId("terminal-header");
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const toMap = (page: Page) => bar(page).getByRole("button", { name: /^Back to the map/ }).click();
/** The keyboard comes one frame after the terminal. */
const hasKeyboard = (page: Page) => expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
const mark = (page: Page) => page.locator(".xterm").first().evaluate(element => { element.setAttribute("data-made", "once"); });
const sameTerminal = (page: Page) => expect(page.locator(".xterm").first()).toHaveAttribute("data-made", "once");

/** The bar covers no line of the terminal. */
async function belowBar(page: Page) {
  const above = (await bar(page).boundingBox())!, below = (await rows(page).boundingBox())!;
  expect(above.height).toBeGreaterThan(40);
  expect(below.y).toBeGreaterThanOrEqual(above.y + above.height);
}
async function mapOn(page: Page) {
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("button", { name: "Map view" }).click();
  await expect(page.getByRole("region", { name: "Map of your agents" })).toBeVisible();
}
/** The installed command, as an agent calls it. */
async function ask(id: string, title: string) {
  await promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), "sessions", "attention", "--title", "Paper", "--message", title, "--option", "Yes", "--option", "No"],
    { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
}

test("map to terminal and back, text not sent, switched off and on, and a reload", async ({ page }) => {
  test.setTimeout(180_000);
  const one = `One ${randomUUID().slice(0, 6)}`, two = `Two ${randomUUID().slice(0, 6)}`;
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([one, two], async () => {
    await mapOn(page);
    await tile(page, one).click();
    await expect(bar(page).getByRole("heading", { name: one })).toBeVisible();
    // The keyboard is in the terminal without a click into it.
    await expect(rows(page)).toContainText("$", { timeout: 30_000 });
    await hasKeyboard(page);
    await page.keyboard.type("echo at-$((40+2))-once");
    await page.keyboard.press("Enter");
    await expect(rows(page)).toContainText("at-42-once");
    await terminalRoundTrip(page);
    await belowBar(page);
    await mark(page);
    await page.keyboard.type("echo not-sent-yet");
    await expect(rows(page)).toContainText("not-sent-yet");

    await toMap(page);
    await expect(tile(page, one)).toBeFocused();
    await expect(page.locator(".xterm").first()).toBeHidden();
    // A letter on the map is a key of the map and not of the terminal behind it.
    await page.keyboard.press("m");
    await expect(page.getByRole("button", { name: "Classic view" })).toBeVisible();
    await page.keyboard.press("Escape");
    // Opened with Enter: that Enter must not send the waiting line.
    await tile(page, one).focus();
    await page.keyboard.press("Enter");
    await hasKeyboard(page);
    await page.keyboard.type("-more");
    await expect(rows(page)).toContainText(/not-sent-yet-more\s*$/);
    await sameTerminal(page);

    // Off and on again in the middle.
    await toMap(page);
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("button", { name: "Classic view" }).click();
    await expect(page.getByRole("button", { name: "Create a new session", exact: true })).toBeVisible();
    await expect(rows(page)).toContainText("not-sent-yet");
    await sameTerminal(page);
    await mapOn(page);
    await tile(page, one).click();
    await expect(rows(page)).toContainText("not-sent-yet");
    await sameTerminal(page);

    // The browser's own back button is the same way.
    await page.goBack();
    await tile(page, two).click();
    await expect(bar(page).getByRole("heading", { name: two })).toBeVisible();
    await terminalRoundTrip(page);

    await page.reload();
    await loginWorkspaceOnMap(page);
    await expect(bar(page).getByRole("heading", { name: two })).toBeVisible({ timeout: 45_000 });
    await terminalRoundTrip(page);
    await belowBar(page);
    await toMap(page);
    await expect(tile(page, one)).toBeVisible();
  });
});

/** After a reload with the map on there is no "Computers" button of today's page to wait for. */
async function loginWorkspaceOnMap(page: Page) {
  const unlock = page.getByRole("button", { name: "Unlock with passkey", exact: true }), there = bar(page).or(page.getByRole("region", { name: "Map of your agents" }));
  await expect(unlock.or(there).first()).toBeVisible({ timeout: 45_000 });
  if (await unlock.isVisible()) await unlock.click();
}

test("the connection changes under an open terminal, and the network goes and comes back", async ({ page }) => {
  test.setTimeout(180_000);
  const broker = await controlBroker(page), direct = await controlDirect(page), name = `Way ${randomUUID().slice(0, 6)}`;
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([name], async () => {
    await mapOn(page);
    await tile(page, name).click();
    await terminalRoundTrip(page);
    await mark(page);
    const computer = (way: string) => bar(page).getByRole("button", { name: `E2E Writer, ${way}` });
    await expect(computer("Direct connection")).toBeVisible({ timeout: 45_000 });
    await direct.disconnect();
    await expect(computer("Encrypted relay")).toBeVisible({ timeout: 45_000 });
    await terminalRoundTrip(page);
    await sameTerminal(page);

    await broker.disconnect();
    await expect(bar(page).getByText(/Not connected|is offline|Not responding/)).toBeVisible({ timeout: 45_000 });
    await toMap(page);
    await expect(tile(page, name)).toBeVisible();
    await tile(page, name).click();
    await broker.reconnect();
    await direct.reconnect();
    await terminalRoundTrip(page);
    await sameTerminal(page);
  });
});

test("a question on the map, and below its terminal: half an answer stays, and it is answered once", async ({ page }) => {
  test.setTimeout(180_000);
  const asks = `Asks ${randomUUID().slice(0, 6)}`, works = `Works ${randomUUID().slice(0, 6)}`, title = "Which paper width should receipts use?";
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([asks, works], async () => {
    await ask(await waitForSessionId(asks), title);
    await mapOn(page);
    await expect(tile(page, asks)).toHaveAccessibleName(/asks you/);
    await tile(page, works).click();
    await terminalRoundTrip(page);
    await mark(page);
    const size = await page.locator(".xterm").first().boundingBox();
    await bar(page).getByRole("button", { name: /^\d+ other agents? waits? for you$/ }).click();
    const inbox = page.getByRole("dialog", { name: "Inbox" });
    await expect(inbox.getByText(title).first()).toBeVisible();
    expect(await page.locator(".xterm").first().boundingBox()).toEqual(size);
    await page.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    await hasKeyboard(page);
    await page.keyboard.type("echo typing-goes-on");
    await expect(rows(page)).toContainText("typing-goes-on");

    await toMap(page);
    await tile(page, asks).click();
    const band = page.getByRole("region", { name: "Open question" });
    await band.getByRole("button", { name: /^Answer/ }).click();
    await band.getByRole("button", { name: "Other\u2026" }).click();
    await band.getByRole("textbox").fill("half an ans");
    await page.keyboard.press("Escape");
    await hasKeyboard(page);
    await page.keyboard.type("echo on-i-type");
    await expect(rows(page)).toContainText("on-i-type");
    await band.getByRole("button", { name: /^Answer/ }).click();
    await expect(band.getByRole("textbox")).toHaveValue("half an ans");
    await band.getByRole("radio", { name: /^Yes/ }).check();
    await band.getByRole("button", { name: "Send answer" }).click();
    await expect(page.getByRole("region", { name: "Open question" })).toBeHidden();
    await sameTerminal(page);
    await toMap(page);
    await expect(tile(page, asks)).not.toHaveAccessibleName(/asks you/);
  });
});

test("a computer that goes away is said in words on the map and over its terminal, and it comes back", async ({ page }) => {
  test.setTimeout(240_000);
  const name = `Away ${randomUUID().slice(0, 6)}`, pid = Number(readFileSync(join(E2E_DIR, ".bridge-2.pid"), "utf8"));
  await loginWorkspace(page, { face: "classic" });
  const created = await bridgeApiFetch("POST", "/api/sessions", { bridgeHome: memberHome, body: { projectName: "E2E", name, shellType: "shell", command: "exec /bin/bash --norc -i" } });
  expect(created.status).toBe(201);
  const id = (created.body as { session: { id: string } }).session.id;
  try {
    await mapOn(page);
    await tile(page, name).click();
    await terminalRoundTrip(page);
    await mark(page);
    // The process stands still: to everybody else the computer is gone.
    process.kill(pid, "SIGSTOP");
    await expect(bar(page).getByText("E2E Member is offline")).toBeVisible({ timeout: 90_000 });
    await toMap(page);
    await expect(tile(page, name)).toHaveAccessibleName(/offline/);
    process.kill(pid, "SIGCONT");
    await expect(tile(page, name)).not.toHaveAccessibleName(/offline/, { timeout: 90_000 });
    await tile(page, name).click();
    await terminalRoundTrip(page);
    await sameTerminal(page);
  } finally {
    process.kill(pid, "SIGCONT");
    await bridgeApiFetch("DELETE", `/api/sessions/${id}`, { bridgeHome: memberHome });
  }
});

test("on a phone the map is a list, and the bar leads back to it", async ({ page }) => {
  test.setTimeout(180_000);
  const asks = `Asks ${randomUUID().slice(0, 6)}`, works = `Works ${randomUUID().slice(0, 6)}`;
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([asks, works], async () => {
    await ask(await waitForSessionId(asks), "Which paper width should receipts use?");
    await mapOn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("region", { name: "Map of your agents" })).toHaveCount(0);
    await tile(page, works).click();
    await terminalRoundTrip(page);
    await belowBar(page);
    await mark(page);
    await bar(page).getByRole("button", { name: "Back to the map. 1 other agent waits for you" }).click();
    await tile(page, asks).click();
    await expect(page.getByRole("region", { name: "Open question" })).toBeVisible();
    await expect(rows(page)).toBeVisible();
    await sameTerminal(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

for (const face of ["map", "classic"] as const) test(`the map is saved with the page, and is there without internet, also for who starts with the other page: ${face}`, async ({ page, context }) => {
  test.setTimeout(120_000);
  await loginWorkspace(page, { face, bridge: "writer" });
  // As after "Save workspace page on this device".
  await page.evaluate(() => localStorage.setItem("ftown.workspace.shell.enabled", "1"));
  await page.reload();
  const saved = () => page.evaluate(async () => {
    const files: string[] = [];
    for (const name of await caches.keys()) if (name.startsWith("ftown-workspace-shell-")) for (const { url } of await (await caches.open(name)).keys())
      if (/\.(js|css)$/.test(new URL(url).pathname) && (await (await caches.match(url))!.text()).includes("m2-tile")) files.push(url);
    return files;
  });
  await expect.poll(async () => (await saved()).map(url => new URL(url).pathname.split(".").at(-1)).sort(), { timeout: 45_000 }).toEqual(["css", "js"]);
  const files = await saved();
  await context.setOffline(true);
  await page.goto("/workspace/connect");
  await expect(page.locator("main").first()).toBeVisible();
  expect(await page.evaluate(urls => Promise.all(urls.map(async url => (await fetch(url)).ok)), files)).toEqual(files.map(() => true));
  await context.setOffline(false);
});

test("a newer question takes nothing from somebody who types: no letter goes to the terminal or to the map", async ({ page }) => {
  test.setTimeout(180_000);
  const asks = `Asks ${randomUUID().slice(0, 6)}`;
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([asks], async () => {
    const id = await waitForSessionId(asks);
    await ask(id, "Which paper width should receipts use?");
    await mapOn(page);
    // Below the terminal.
    await tile(page, asks).click();
    const band = page.getByRole("region", { name: "Open question" });
    await band.getByRole("button", { name: /^Answer/ }).click();
    await band.getByRole("button", { name: "Other\u2026" }).click();
    await band.getByRole("textbox").fill("half an ans");
    await ask(id, "Print the logo on top?");
    await expect(band.getByText(/A newer message from this session came after this one/)).toBeVisible();
    await expect(band).toBeFocused();
    await page.keyboard.type("wer n m q");
    await page.keyboard.press("Enter");
    await expect(band.getByRole("textbox")).toHaveValue("half an ans");
    await expect(rows(page)).toContainText(/\$\s*$/);
    await expect(rows(page)).not.toContainText("wer");
    await page.keyboard.press("Escape");
    await expect(band.getByText("Print the logo on top?").last()).toBeVisible();

    // In a note on the map.
    await toMap(page);
    await page.getByRole("button", { name: "Asks you: Print the logo on top?" }).click();
    const note = page.getByRole("dialog", { name: new RegExp(asks) });
    await note.getByRole("button", { name: "Other\u2026" }).click();
    await note.getByRole("textbox").fill("only on the fir");
    await ask(id, "Cut the paper after each receipt?");
    await expect(note.getByText(/A newer message from this session came after this one/)).toBeVisible();
    await page.keyboard.type("st n m q");
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(note.getByRole("textbox")).toHaveValue("only on the fir");
  });
});
