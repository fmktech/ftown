import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Locator, type Page } from "@playwright/test";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/** The ways to an agent and back to the map that do not begin with a click on the map: a link, a reload, and an agent that is gone. */
const memberHome = process.env.E2E_SECOND_BRIDGE_HOME ?? join(E2E_DIR, ".bridge-home-2");
const rows = (page: Page) => page.locator(".xterm-rows").first();
const bar = (page: Page) => page.getByTestId("terminal-header");
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const map = (page: Page) => page.getByRole("region", { name: "Map of your agents" });
const isOpen = (page: Page, name: string) => expect(bar(page).getByRole("heading", { name })).toBeVisible({ timeout: 45_000 });
const names = (...words: string[]) => words.map(word => `${word} ${randomUUID().slice(0, 6)}`);

async function mapOn(page: Page) {
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("button", { name: "Map view" }).click();
  await expect(map(page)).toBeVisible();
}
/** The installed command, as an agent calls it. */
async function ask(id: string, question: string) {
  await promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), "sessions", "attention", "--title", "Paper", "--message", question, "--option", "Yes", "--option", "No"],
    { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
}
/** The browser's own copy of the list that has this agent. */
const forgetList = (page: Page, id: string) => page.evaluate(id => {
  const lists = Object.keys(localStorage).filter(key => { try { const list = JSON.parse(localStorage.getItem(key)!); return Array.isArray(list) && list.some(row => row?.id === id); } catch { return false; } });
  for (const key of lists) localStorage.removeItem(key);
  return lists.length;
}, id);
/** After a load with the map on there is no "Computers" button of today's page to wait for. */
async function unlock(page: Page) {
  const button = page.getByRole("button", { name: "Unlock with passkey", exact: true });
  await expect(button.or(bar(page)).or(map(page)).first()).toBeVisible({ timeout: 45_000 });
  if (await button.isVisible()) await button.click();
}
/** The map is seen and no terminal, and it stays so: nothing opens the agent again. */
async function staysAtMap(page: Page, name: string) {
  await expect(tile(page, name)).toBeVisible();
  await expect(page.locator(".xterm:visible")).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(bar(page).filter({ visible: true })).toHaveCount(0);
}
/** The map says that the open agent is gone, its terminal is gone too, and another agent opens as always. */
async function saysGone(page: Page, gone: string, other: string) {
  const words = page.getByRole("status").filter({ hasText: `${gone} is no longer in the list.` });
  await expect(words).toBeVisible({ timeout: 30_000 });
  await expect(tile(page, gone)).toHaveCount(0);
  await staysAtMap(page, other);
  await tile(page, other).click();
  await isOpen(page, other);
  await terminalRoundTrip(page);
}

test("a link opens its agent with the map on, and back leads to the map and not to the agent again", async ({ page }) => {
  test.setTimeout(240_000);
  const [linked, other] = names("Linked", "Other");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([linked, other], async () => {
    const id = await waitForSessionId(linked);
    await mapOn(page);
    await expect(tile(page, linked)).toBeVisible();
    const follow = async () => {
      await page.goto(`/workspace/connect?session=${id}`);
      await unlock(page);
      await isOpen(page, linked);
      await terminalRoundTrip(page);
      await expect.poll(() => new URL(page.url()).searchParams.has("session")).toBe(false);
    };
    await follow();
    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await staysAtMap(page, linked);
    await tile(page, other).click();
    await isOpen(page, other);

    // On a phone, with the browser's own way back.
    await page.setViewportSize({ width: 390, height: 844 });
    await follow();
    await page.goBack();
    await staysAtMap(page, linked);
  });
});

test("an open agent that is removed leads back to the map, which says so", async ({ page }) => {
  test.setTimeout(240_000);
  const [here, elsewhere, stays] = names("Here", "Elsewhere", "Stays");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([here, elsewhere, stays], async () => {
    const id = await waitForSessionId(elsewhere);
    await mapOn(page);
    // Removed in this page.
    await tile(page, here).click();
    await isOpen(page, here);
    await terminalRoundTrip(page);
    await bar(page).getByRole("button", { name: `More about ${here}` }).click();
    await page.getByRole("menu", { name: "Session actions" }).getByRole("menuitem", { name: "Remove", exact: true }).click();
    await page.getByRole("dialog", { name: `Remove “${here}”?` }).getByRole("button", { name: "Remove session" }).click();
    await saysGone(page, here, stays);

    // Removed on its computer, while a phone shows it.
    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await tile(page, elsewhere).click();
    await isOpen(page, elsewhere);
    await terminalRoundTrip(page);
    expect((await bridgeApiFetch("DELETE", `/api/sessions/${id}`)).status).toBeLessThan(300);
    await saysGone(page, elsewhere, stays);
  });
});

test("a reload with an agent open comes back to it, and a reload of the map stays on the map", async ({ page }) => {
  test.setTimeout(240_000);
  const [open, other] = names("Open", "Other");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([open, other], async () => {
    await mapOn(page);
    await tile(page, open).click();
    await isOpen(page, open);
    const before = await terminalRoundTrip(page);
    await page.reload();
    await unlock(page);
    await isOpen(page, open);
    // The same program: what it wrote before is there again.
    await expect(page.locator(".xterm-rows").first()).toContainText(before, { timeout: 30_000 });
    await terminalRoundTrip(page);

    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await staysAtMap(page, open);
    await page.reload();
    await unlock(page);
    await staysAtMap(page, other);
    await tile(page, other).click();
    await isOpen(page, other);
    await terminalRoundTrip(page);
  });
});

test("an agent that comes late after a reload takes nothing from somebody who types on the map", async ({ page }) => {
  test.setTimeout(240_000);
  const [late, asks] = names("Late", "Asks"), pid = Number(readFileSync(join(E2E_DIR, ".bridge-2.pid"), "utf8")), question = "Which paper width should receipts use?";
  await loginWorkspace(page, { face: "classic" });
  const created = await bridgeApiFetch("POST", "/api/sessions", { bridgeHome: memberHome, body: { projectName: "E2E", name: late, shellType: "shell", command: "exec /bin/bash --norc -i" } });
  expect(created.status).toBe(201);
  const id = (created.body as { session: { id: string } }).session.id;
  try {
    await withShells([asks], async () => {
      await ask(await waitForSessionId(asks), question);
      await mapOn(page);
      await tile(page, late).click();
      await isOpen(page, late);
      await terminalRoundTrip(page);
      // Its computer stands still while the page is loaded again. With the browser's own copy of the list the agent would be there at once,
      // as offline: here the browser has kept none.
      process.kill(pid, "SIGSTOP");
      expect(await forgetList(page, id)).toBe(1);
      await page.reload();
      await unlock(page);
      await page.getByRole("button", { name: `Asks you: ${question}` }).click({ timeout: 45_000 });
      const note = page.getByRole("dialog", { name: new RegExp(asks) }), field = note.getByRole("textbox");
      await note.getByRole("button", { name: "Other\u2026" }).click();
      await page.keyboard.type("76 mm, ");
      await expect(tile(page, late)).toHaveCount(0);
      process.kill(pid, "SIGCONT");
      // Letters all the time, also in the moment in which it arrives.
      const offered = page.getByRole("status").filter({ hasText: `${late} is there now.` });
      let text = "76 mm, ";
      await expect.poll(async () => { await page.keyboard.type("wnmq "); text += "wnmq "; return offered.isVisible(); }, { timeout: 90_000, intervals: [100] }).toBe(true);
      await page.keyboard.type("end");
      await expect(field).toBeFocused();
      await expect(field).toHaveValue(`${text}end`);
      await expect(page.locator(".xterm:visible")).toHaveCount(0);

      await page.getByRole("button", { name: "Open it", exact: true }).click();
      await isOpen(page, late);
      await terminalRoundTrip(page);
      await expect(rows(page)).not.toContainText("wnmq");
    });
  } finally {
    process.kill(pid, "SIGCONT");
    await bridgeApiFetch("DELETE", `/api/sessions/${id}`, { bridgeHome: memberHome });
  }
});

test("an agent that is removed while somebody types into its terminal: the letters open nothing", async ({ page }) => {
  test.setTimeout(180_000);
  const [gone, stays] = names("Gone", "Stays");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([gone, stays], async () => {
    const id = await waitForSessionId(gone);
    await mapOn(page);
    await tile(page, gone).click();
    await isOpen(page, gone);
    await terminalRoundTrip(page);
    const words = page.getByRole("status").filter({ hasText: `${gone} is no longer in the list.` });
    // Every letter that is a command of the map, before, in and after the moment in which it goes.
    await page.keyboard.type("wnmq");
    await expect(rows(page)).toContainText("wnmq");
    const removed = bridgeApiFetch("DELETE", `/api/sessions/${id}`);
    await expect.poll(async () => { await page.keyboard.type("wnmq/"); return words.isVisible(); }, { timeout: 30_000, intervals: [20] }).toBe(true);
    expect((await removed).status).toBeLessThan(300);
    await page.keyboard.type("wnmq/WNMQ ");
    await page.keyboard.press("Enter");
    await expect(words).toBeVisible();
    await expect(page.locator('dialog[open], [role="dialog"]:visible, [role="menu"]:visible')).toHaveCount(0);
    await staysAtMap(page, stays);
    await page.keyboard.press("Escape");
    await expect(words).toHaveCount(0);
  });
});

test("below a terminal: one question is answered, and a third one comes while the answer to the second is typed", async ({ page }) => {
  test.setTimeout(180_000);
  const [asks] = names("Asks"), questions = ["Which paper width should receipts use?", "Print the logo on top?", "Cut the paper after each receipt?"];
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([asks], async () => {
    const id = await waitForSessionId(asks), band = page.getByRole("region", { name: "Open question" }), field = band.getByRole("textbox");
    await ask(id, questions[0]);
    await mapOn(page);
    await tile(page, asks).click();
    await isOpen(page, asks);
    await terminalRoundTrip(page);
    await band.getByRole("button", { name: /^Answer/ }).click();
    await band.getByRole("radio", { name: /^Yes/ }).check();
    await band.getByRole("button", { name: "Send answer" }).click();
    await expect(band).toHaveCount(0);
    await ask(id, questions[1]);
    await expect(band.getByText(questions[1]).last()).toBeVisible();
    await band.getByRole("button", { name: /^Answer/ }).click();
    await band.getByRole("button", { name: "Other\u2026" }).click();
    await page.keyboard.type("only on the fir");
    await expect(field).toHaveValue("only on the fir");
    await ask(id, questions[2]);
    await expect(band.getByText(/A newer message from this session came after this one/)).toBeVisible();
    await page.keyboard.type("wnmq");
    await page.keyboard.press("Enter");
    // The text stays, and what is typed now goes neither to the terminal nor to the map.
    await expect(field).toHaveValue("only on the fir");
    await expect(band.getByText(questions[1]).last()).toBeVisible();
    await expect(rows(page)).not.toContainText("wnmq");
    await isOpen(page, asks);
    await expect(page.locator('dialog[open], [role="dialog"]:visible, [role="menu"]:visible')).toHaveCount(0);
  });
});

// The first thing somebody does ends the wait for the agent of the reload, which is a step back in the history. That step arrives a moment
// later and must not undo what the same key or click has opened.
for (const [how, open] of [
  ["Enter", async (tile: Locator) => { await tile.focus(); await tile.press("Enter"); }],
  ["a click without a pause", (tile: Locator) => tile.evaluate((element: HTMLElement) => element.click())],
] as const) test(`${how} opens an agent and it stays open, while the page still waits for the one that was open before`, async ({ page }) => {
  test.setTimeout(180_000);
  const [gone, other] = names("Gone", "Other");
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([gone, other], async () => {
    const id = await waitForSessionId(gone);
    await mapOn(page);
    await tile(page, gone).click();
    await isOpen(page, gone);
    await terminalRoundTrip(page);
    await forgetList(page, id);
    await page.goto("about:blank");
    expect((await bridgeApiFetch("DELETE", `/api/sessions/${id}`)).status).toBeLessThan(300);
    await page.goBack();
    await unlock(page);
    await expect(tile(page, other)).toBeVisible({ timeout: 45_000 });
    await expect(page.getByText("Opening the agent that was open\u2026")).toBeVisible();
    await open(tile(page, other));
    await isOpen(page, other);
    await terminalRoundTrip(page);
    await isOpen(page, other);
    await page.goBack();
    await staysAtMap(page, other);
  });
});
