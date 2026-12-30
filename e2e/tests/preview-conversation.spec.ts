import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { login, reconnectDashboard, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { atomicHtml, createPreviewFixture, previewHtml } from "../helpers/session-preview";
import { makeConversationAgent } from "../helpers/preview-conversation";
import { holdIncoming, withShells } from "../helpers/pq-transport";

async function select(page: Page, name: string) {
 const workspace = page.getByRole("tab", { name: "Workspace", exact: true });
 if (await workspace.isVisible()) await workspace.click();
 await page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(name, { exact: true }) }).getByText(name, { exact: true }).click();
}
async function openChat(page: Page) {
 await page.getByRole("button", { name: "Expand preview", exact: true }).click();
 await expect(page.getByRole("button", { name: "Collapse preview", exact: true })).toBeVisible();
 await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
 await page.getByRole("button", { name: "Open conversation", exact: true }).click();
 await expect(page.getByRole("region", { name: "Preview conversation", exact: true })).toBeVisible();
}
test("real encrypted conversation reaches a supported agent inbox and retains CLI replies", async ({ page }) => {
 test.setTimeout(150_000); await page.setViewportSize({ width: 1440, height: 900 });
 const fixture = await createPreviewFixture(); const suffix = Date.now().toString(36); const name = `Conversation ${suffix}`, other = `Conversation shell ${suffix}`;
 try {
  const file = "conversation.html"; await atomicHtml(join(fixture.directory, file), previewHtml("CONVERSATION", 1));
  const agent = await makeConversationAgent(fixture.directory);
  const session = await fixture.create(name, { shellType: "codex", command: agent.command });
  const shell = await fixture.create(other); await fixture.register(session, file); await fixture.register(shell, file);
  await login(page, { face: "classic" }); await waitForBridgeOnline(page); await select(page, name);
  await openChat(page);
  const input = page.getByRole("textbox", { name: "Message the agent" });
  await input.fill("First line\nSecond line"); await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("First line\nSecond line", { exact: true })).toBeVisible();
  await expect.poll(async () => { try { return await readFile(agent.receipt, "utf8"); } catch { return ""; } }, { timeout: 30_000 }).toContain("First line\\nSecond line");
  await expect(page.getByText("Agent reply from the real CLI.\nSecond line.", { exact: true })).toBeVisible({ timeout: 30_000 });
  const id = randomUUID(), text = "idempotent retry";
  const body = { id, text };
  const first = await bridgeApiFetch("POST", `/api/sessions/${session}/preview-chat/send`, { body });
  const second = await bridgeApiFetch("POST", `/api/sessions/${session}/preview-chat/send`, { body });
  expect(first.status).toBe(200); expect(second.status).toBe(200); expect(second.body).toEqual(first.body);
  const denied = await bridgeApiFetch("POST", `/api/sessions/${shell}/preview-chat/send`, { body: { id: randomUUID(), text: "unsupported" } }); expect(denied.status).toBe(409);
  await select(page, other); await openChat(page); await expect(page.getByText("First line\nSecond line", { exact: true })).toHaveCount(0);
  await select(page, name); await openChat(page); await expect(page.getByText("Agent reply from the real CLI.\nSecond line.", { exact: true })).toBeVisible();
  await reconnectDashboard(page); await select(page, name); await openChat(page);
  await expect(page.getByText("Agent reply from the real CLI.\nSecond line.", { exact: true })).toBeVisible();
 } finally { await fixture.cleanup(); }
});

for (const [size, width, height] of [["phone", 390, 844], ["wide", 1440, 900]] as const) test(`a message that was begun is there after a reload, and one whose answer was lost arrives once (${size})`, async ({ page }) => {
 test.setTimeout(240_000); await page.setViewportSize({ width, height });
 const line = await holdIncoming(page), fixture = await createPreviewFixture(), suffix = Date.now().toString(36), name = `Begun ${suffix}`, other = `Beside ${suffix}`, text = `Make the footer smaller ${suffix}`;
 const open = async (name: string) => {
  await select(page, name);
  const tab = page.getByRole("tab", { name: "Preview", exact: true }); if (size === "phone") await tab.click();
  await openChat(page);
 };
 const input = page.getByRole("textbox", { name: "Message the agent" });
 const again = async () => { await reconnectDashboard(page); await waitForBridgeOnline(page); };
 try {
  const file = "begun.html"; await atomicHtml(join(fixture.directory, file), previewHtml("BEGUN", 1));
  const agent = await makeConversationAgent(fixture.directory);
  const session = await fixture.create(name, { shellType: "codex", command: agent.command }), beside = await fixture.create(other);
  await fixture.register(session, file); await fixture.register(beside, file);
  const arrived = async () => { const mail = await bridgeApiFetch("GET", `/api/sessions/${session}/inbox?peek=1&all=1`); return (mail.body as { messages: { body: string }[] }).messages.filter(message => message.body.includes(text)).length; };
  await login(page, { face: "classic" }); await waitForBridgeOnline(page); await open(name);
  await input.fill(text);

  await again(); await open(other); await expect(input).toHaveValue("");
  await again(); await open(name); await expect(input).toHaveValue(text); await expect(input).not.toBeFocused(); expect(await arrived()).toBe(0);

  // The computer takes the message, the page goes before it hears of it.
  await line.hold(); await page.locator(".preview-chat-send").click(); await expect.poll(arrived).toBe(1);
  await again(); await open(name); await expect(input).toHaveValue(text); await expect(page.getByText("Delivery uncertain. Retry to check this message.")).toBeVisible();
  await page.locator(".preview-chat-send").click(); await expect(input).toHaveValue("");
  await expect(page.getByRole("region", { name: "Preview conversation" }).locator(".preview-chat-user").getByText(text, { exact: true })).toHaveCount(1); expect(await arrived()).toBe(1);
  await again(); await open(name); await expect(input).toHaveValue("");
 } finally { await fixture.cleanup(); }
});

test("two agents beside each other: a message begun on the left and sent on the right does not stand on the left again", async ({ page }) => {
 test.setTimeout(240_000); await page.setViewportSize({ width: 1440, height: 900 });
 const fixture = await createPreviewFixture(), suffix = Date.now().toString(36), fig = `Fig ${suffix}`, plum = `Plum ${suffix}`, pear = `Pear ${suffix}`, text = `Go on ${suffix}`;
 const side = (name: string) => page.getByRole("region", { name: `Session workspace: ${name}` });
 /** Into the half that has the keyboard; `beside`: into the other one. */
 const jump = async (name: string, beside = false) => {
  await page.keyboard.press("Control+Shift+K"); await page.getByRole("combobox").fill(name); await expect(page.getByRole("option", { name: new RegExp(name) })).toBeVisible();
  await page.keyboard.press(beside ? "Shift+Enter" : "Enter"); await expect(side(name)).toBeVisible();
 };
 const input = side(fig).getByRole("textbox", { name: "Message the agent" });
 /** `half`: another agent has the other half. Only then terminal and preview take turns, with tabs; with the whole window they stand beside each other. */
 const openMessage = async (half: boolean) => {
  if (half) await side(fig).getByRole("tab", { name: "Preview", exact: true }).click();
  // How far the half was open when it was last used stays with it.
  await expect(async () => {
   for (const name of ["Expand preview", "Open conversation"]) { const button = side(fig).getByRole("button", { name, exact: true }); if (await button.isVisible()) await button.click(); }
   await expect(input).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
 };
 try {
  await atomicHtml(join(fixture.directory, "halves.html"), previewHtml("HALVES", 1));
  const agent = await makeConversationAgent(fixture.directory), session = await fixture.create(fig, { shellType: "codex", command: agent.command }); await fixture.register(session, "halves.html");
  const arrived = async () => { const mail = await bridgeApiFetch("GET", `/api/sessions/${session}/inbox?peek=1&all=1`); return (mail.body as { messages: { body: string }[] }).messages.filter(message => message.body.includes(text)).length; };
  await withShells([plum, pear], async () => {
   await login(page, { face: "map" }); await waitForBridgeOnline(page);
   await jump(fig); await openMessage(false); await input.fill(text);
   await jump(plum); await expect(side(fig)).toHaveCount(0);
   await jump(fig, true); await openMessage(true); await expect(input).toHaveValue(text);
   await side(fig).locator(".preview-chat-send").click(); await expect(input).toHaveValue(""); await expect.poll(arrived).toBe(1);
   await jump(pear); await expect(side(fig)).toHaveCount(0);
   await side(plum).locator(".xterm-screen").click(); await expect(side(plum)).toHaveAttribute("data-side", "keys");
   await jump(fig); await expect(side(plum)).toHaveCount(0); await openMessage(true);
   await expect(side(fig).locator(".preview-chat-user").getByText(text, { exact: true })).toHaveCount(1); await expect(input).toHaveValue(""); expect(await arrived()).toBe(1);
  });
 } finally { await fixture.cleanup(); }
});
