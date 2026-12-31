import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { backToAgents, login, openSession, reconnectDashboard, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { holdIncoming, terminalRoundTrip, withShells } from "../helpers/pq-transport";

/** A reply that was begun and not sent, over a true reload of the page, with a real computer and the storage of a real browser. */
const inbox = (page: Page) => page.getByRole("region", { name: "Inbox", exact: true });
const item = (page: Page, id: string) => inbox(page).locator(`[data-inbox-entry="${id}"]`);
const field = (page: Page, id: string, name: string) => item(page, id).getByLabel(`Reply to ${name}`);
/** The line at an agent whose question was closed before the reply was sent. */
const strip = (page: Page) => page.getByTestId("unsent-reply");
/** What this browser has kept of begun texts. */
const kept = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("ftown:begun:")).map(key => localStorage.getItem(key)).join("\n"));
async function ask(id: string, message: string): Promise<string> {
  const made = await bridgeApiFetch("POST", `/api/sessions/${id}/attention`, { body: { title: "Review requested", message } });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const listed = await bridgeApiFetch("GET", `/api/sessions/${id}/attention`);
  return (listed.body as { events: { id: string; resolvedAt?: string }[] }).events.find(event => !event.resolvedAt)!.id;
}
async function arrived(id: string, text: string): Promise<number> {
  const mail = await bridgeApiFetch("GET", `/api/sessions/${id}/inbox?peek=1&all=1`);
  return (mail.body as { messages: { body: string }[] }).messages.filter(message => message.body === text).length;
}

for (const face of ["classic", "map"] as const) for (const [size, width, height] of [["phone", 390, 844], ["wide", 1280, 900]] as const) {
  const tabs = face === "classic" && size === "phone";
  const openInbox = async (page: Page) => {
    if (tabs) await backToAgents(page, face);
    await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click();
    await expect(inbox(page)).toBeVisible();
  };

  test(`a begun reply is there after a reload, only at its question, and arrives once (${face}, ${size})`, async ({ page }) => {
    test.setTimeout(240_000); await page.setViewportSize({ width, height });
    const mark = randomUUID().slice(0, 6), fig = `Fig ${mark}`, plum = `Plum ${mark}`, secret = `Which harbor ${mark}?`, text = `Take the north one ${mark}`;
    await withShells([fig, plum], async () => {
      const [figId, plumId] = [await waitForSessionId(fig), await waitForSessionId(plum)];
      await ask(figId, secret); await ask(plumId, "Which tree?");
      await login(page, { face }); await waitForBridgeOnline(page);
      await openInbox(page);
      await item(page, figId).getByRole("button", { name: "Reply", exact: true }).click();
      await field(page, figId, fig).fill(text);

      // At once, as a phone does it: nobody waits until something is written.
      await reconnectDashboard(page); await waitForBridgeOnline(page);
      await expect(inbox(page)).toBeHidden();
      await openInbox(page);
      await expect(field(page, figId, fig)).toHaveValue(text);
      await expect(field(page, figId, fig)).not.toBeFocused();
      await expect(item(page, plumId)).toBeVisible(); await expect(field(page, plumId, plum)).toHaveCount(0);
      expect(await arrived(figId, text)).toBe(0);
      expect(await kept(page)).toContain(text); expect(await kept(page)).not.toContain(secret);

      await item(page, figId).getByRole("button", { name: "Send reply" }).click();
      await expect(item(page, figId)).toHaveCount(0);
      await expect.poll(() => arrived(figId, text)).toBe(1); expect(await arrived(plumId, text)).toBe(0);
      expect(await kept(page)).toBe("");
      await reconnectDashboard(page); await waitForBridgeOnline(page);
      expect(await kept(page)).toBe(""); expect(await arrived(figId, text)).toBe(1);
    });
  });
}

test("the page goes before the answer to a reply comes: it is not sent again, and its agent says that it may have arrived", async ({ page }) => {
  test.setTimeout(240_000); await page.setViewportSize({ width: 390, height: 844 });
  const name = `Oak ${randomUUID().slice(0, 6)}`, text = `Go on, ${name}`, line = await holdIncoming(page);
  await withShells([name], async () => {
    const id = await waitForSessionId(name); await ask(id, "Shall I go on?");
    await login(page, { face: "map" }); await waitForBridgeOnline(page);
    await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click();
    await item(page, id).getByRole("button", { name: "Reply", exact: true }).click(); await field(page, id, name).fill(text);
    await line.hold(); await item(page, id).getByRole("button", { name: "Send reply" }).click();
    await expect.poll(() => arrived(id, text)).toBe(1);
    await reconnectDashboard(page); expect(await kept(page)).toContain(text); await waitForBridgeOnline(page);
    await expect.poll(() => kept(page), { timeout: 60_000 }).toContain('"closed":"maybe"');
    expect(await arrived(id, text)).toBe(1); await expect(item(page, id)).toHaveCount(0);
    await openSession(page, name); await expect(strip(page)).toContainText("Your reply may have arrived. The question was closed.");
    await strip(page).getByRole("button", { name: "Remove" }).click(); await expect(strip(page)).toHaveCount(0); expect(await kept(page)).toBe("");
  });
});

for (const face of ["classic", "map"] as const) for (const [size, width, height] of [["phone", 390, 844], ["wide", 1280, 900]] as const)
test(`a question that was closed elsewhere while the page was away: its agent says that the reply was not sent, an open one keeps it (${face}, ${size})`, async ({ page }) => {
  test.setTimeout(240_000); await page.setViewportSize({ width, height });
  const mark = randomUUID().slice(0, 6), fig = `Fig ${mark}`, plum = `Plum ${mark}`, text = `half for ${fig}`;
  const openInbox = async () => { if (face === "classic" && size === "phone") await backToAgents(page, face); await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click(); };
  const screenHeight = async () => (await page.locator(".xterm:visible").boundingBox())!.height;
  await withShells([fig, plum], async () => {
    const [figId, plumId] = [await waitForSessionId(fig), await waitForSessionId(plum)];
    const closed = await ask(figId, "Which harbor?"); await ask(plumId, "Which tree?");
    await login(page, { face }); await waitForBridgeOnline(page);
    await openInbox();
    for (const [id, name] of [[figId, fig], [plumId, plum]]) { await item(page, id).getByRole("button", { name: "Reply", exact: true }).click(); await field(page, id, name).fill(`half for ${name}`); }
    const address = page.url(); await page.goto("about:blank");
    expect((await bridgeApiFetch("POST", `/api/sessions/${figId}/attention/resolve`, { body: { eventIds: [closed] } })).status).toBe(200);
    await page.goto(address); await reconnectDashboard(page, { reload: false }); await waitForBridgeOnline(page);
    await expect.poll(() => kept(page), { timeout: 60_000 }).toContain('"closed":"unsent"');
    // Nothing opens or says anything until somebody opens that agent.
    await expect(strip(page)).toHaveCount(0); await expect(page.getByRole("dialog")).toHaveCount(0);

    await openSession(page, fig); await terminalRoundTrip(page);
    await expect(strip(page)).toContainText("Your reply was not sent. The question was closed."); await expect(strip(page)).not.toContainText(text);
    const bar = (await page.getByTestId("terminal-header").boundingBox())!, box = (await strip(page).boundingBox())!, terminal = (await page.locator(".xterm:visible").boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1); expect(terminal.y).toBeGreaterThanOrEqual(box.y + box.height - 1); expect(box.x + box.width).toBeLessThanOrEqual(width);
    for (const button of await strip(page).getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: test.info().outputPath("line.png") });
    await page.locator(".xterm:visible").click(); const typing = await page.evaluateHandle(() => document.activeElement), before = await screenHeight();
    await strip(page).getByRole("button", { name: "Show" }).click(); await expect(strip(page).locator("pre")).toHaveText(text);
    await page.screenshot({ path: test.info().outputPath("shown.png") });
    expect(await screenHeight()).toBe(before); expect(await page.evaluate(at => at === document.activeElement, typing)).toBe(true);

    // The very next start asks nobody again and says the same.
    if (face === "map") {
      // It comes back with the open agent in front, not with the map.
      const unlock = page.getByRole("button", { name: "Unlock with passkey", exact: true }), front = page.getByTestId("terminal-header");
      await page.reload(); await expect(unlock.or(front).first()).toBeVisible({ timeout: 45_000 });
      if (await unlock.isVisible()) await unlock.click();
      await expect(front).toContainText(fig, { timeout: 45_000 });
    } else {
      await reconnectDashboard(page); await waitForBridgeOnline(page);
      if (!await strip(page).isVisible()) await openSession(page, fig);
    }
    await expect(strip(page)).toBeVisible({ timeout: 45_000 }); await strip(page).getByRole("button", { name: "Remove" }).click(); await expect(strip(page)).toHaveCount(0);
    expect(await kept(page)).not.toContain(text); expect(await kept(page)).toContain(`half for ${plum}`); expect(await arrived(figId, text)).toBe(0);
    if (face === "map") await backToAgents(page, face);
    await openInbox(); await expect(field(page, plumId, plum)).toHaveValue(`half for ${plum}`);
  });
});

/** A small phone whose keyboard takes the lower half of the screen. */
test("the line that comes while somebody types at 320 px waits for a pause, and then hides neither the first line nor what was begun", async ({ page }) => {
  test.setTimeout(240_000); await page.setViewportSize({ width: 320, height: 568 });
  const name = `Elm ${randomUUID().slice(0, 6)}`, begun = "echo half a command";
  await withShells([name], async () => {
    const id = await waitForSessionId(name), closed = await ask(id, "Which harbor?");
    await login(page, { face: "map" }); await waitForBridgeOnline(page);
    await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click();
    await item(page, id).getByRole("button", { name: "Reply", exact: true }).click(); await field(page, id, name).fill("half a reply");
    const address = page.url(); await page.goto("about:blank");
    expect((await bridgeApiFetch("POST", `/api/sessions/${id}/attention/resolve`, { body: { eventIds: [closed] } })).status).toBe(200);
    await page.goto(address); await reconnectDashboard(page, { reload: false }); await waitForBridgeOnline(page);
    if (!await page.locator(".xterm:visible").isVisible()) await openSession(page, name);
    await page.setViewportSize({ width: 320, height: 320 });
    await terminalRoundTrip(page); await page.keyboard.type(begun);
    const rows = page.locator(".xterm:visible .xterm-rows"), screen = async () => (await page.locator(".xterm:visible").boundingBox())!;
    await expect(rows).toContainText(begun);

    await expect(strip(page)).toBeVisible({ timeout: 60_000 }); await expect(rows).toContainText(begun);
    // The terminal has taken its new size: whole rows, all between the line and the end of the page.
    await expect.poll(async () => {
      const box = (await strip(page).boundingBox())!, now = await screen(), all = await rows.locator("> div").evaluateAll(list => list.map(row => row.getBoundingClientRect()).map(({ top, bottom }) => ({ top, bottom })));
      return { below: all[0].top >= box.y + box.height - 1, inside: all.at(-1)!.bottom <= now.y + now.height + 1, page: now.y + now.height <= 321, some: all.length >= 2 };
    }).toEqual({ below: true, inside: true, page: true, some: true });
    await page.screenshot({ path: test.info().outputPath("small.png") });
    // The line has not taken the keyboard, and the command goes on where it was.
    await page.keyboard.type(" goes on"); await page.keyboard.press("Enter"); await expect(rows).toContainText("half a command goes on");
    await strip(page).getByRole("button", { name: "Remove" }).click(); await expect(strip(page)).toHaveCount(0);
  });
});
