import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { backToAgents, login, reconnectDashboard, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { holdIncoming, withShells } from "../helpers/pq-transport";

/** A reply that was begun and not sent, over a true reload of the page, with a real computer and the storage of a real browser. */
const inbox = (page: Page) => page.getByRole("region", { name: "Inbox", exact: true });
const item = (page: Page, id: string) => inbox(page).locator(`[data-inbox-entry="${id}"]`);
const field = (page: Page, id: string, name: string) => item(page, id).getByLabel(`Reply to ${name}`);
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

test("the page goes before the answer to a reply comes: it is not sent again, and its text goes with the closed question", async ({ page }) => {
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
    await expect.poll(() => kept(page), { timeout: 60_000 }).toBe("");
    expect(await arrived(id, text)).toBe(1); await expect(item(page, id)).toHaveCount(0);
  });
});

test("a question that was closed elsewhere while the page was away takes its text along, an open one keeps it", async ({ page }) => {
  test.setTimeout(240_000); await page.setViewportSize({ width: 390, height: 844 });
  const mark = randomUUID().slice(0, 6), fig = `Fig ${mark}`, plum = `Plum ${mark}`;
  await withShells([fig, plum], async () => {
    const [figId, plumId] = [await waitForSessionId(fig), await waitForSessionId(plum)];
    const closed = await ask(figId, "Which harbor?"); await ask(plumId, "Which tree?");
    await login(page, { face: "map" }); await waitForBridgeOnline(page);
    await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click();
    for (const [id, name] of [[figId, fig], [plumId, plum]]) { await item(page, id).getByRole("button", { name: "Reply", exact: true }).click(); await field(page, id, name).fill(`half for ${name}`); }
    const address = page.url(); await page.goto("about:blank");
    expect((await bridgeApiFetch("POST", `/api/sessions/${figId}/attention/resolve`, { body: { eventIds: [closed] } })).status).toBe(200);
    await page.goto(address); await reconnectDashboard(page, { reload: false }); await waitForBridgeOnline(page);
    await expect.poll(() => kept(page), { timeout: 60_000 }).not.toContain(`half for ${fig}`);
    expect(await kept(page)).toContain(`half for ${plum}`);
    await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click(); await expect(field(page, plumId, plum)).toHaveValue(`half for ${plum}`);
  });
});
