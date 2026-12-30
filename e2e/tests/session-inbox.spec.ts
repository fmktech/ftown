import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { backToAgents, login, runMarkerInTerminal, reconnectDashboard, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { createPreviewFixture, previewSimpleHtml } from "../helpers/session-preview";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";
const execute = promisify(execFile);
/** The Inbox trigger while anything waits. Other sessions of the shared account may wait too, so tests that do not own every session assert on their own entry or row, not on the count. */
const waitingTrigger = (page: Page) => page.getByRole("button", { name: /^Inbox, [1-9]\d* waiting$/ });
for (const face of ["classic", "map"] as const) for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "mobile", width: 320, height: 844 }]) {
  test(`inbox queues a durable reply and dismissal survives reload on ${viewport.name} (${face})`, async ({ page }, info) => {
    test.setTimeout(180_000); await page.setViewportSize({ width: viewport.width, height: viewport.height }); await login(page, { face }); await waitForBridgeOnline(page);
    const today = face === "classic", phone = today && viewport.name === "mobile";
    const name = `Inbox reply ${Date.now().toString(36)}`; let id = "";
    try {
      const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } }); expect(created.status, JSON.stringify(created.body)).toBe(201);
      id = (created.body as { session: { id: string } }).session.id; expect(id).toBeTruthy();
      const message = `Please review this full request.\n${"LongUnbrokenReference".repeat(25)}`;
      await execute(process.execPath, [join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js"), "sessions", "attention", "--title", "Review requested", "--message", message], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
      if (phone) await page.getByRole("tab", { name: "Workspace", exact: true }).click();
      const trigger = page.getByRole("button", { name: /^Inbox, (\d+|nothing) (waiting|messages?)$/ }); await expect(trigger).toBeVisible(); await expect(trigger).toHaveAccessibleName(/^Inbox, [1-9]\d* waiting$/);
      await trigger.click(); const inbox = page.getByRole("region", { name: "Inbox", exact: true }); if (today) await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toBeFocused(); await expect(page.getByRole("dialog", { name: "Inbox" })).toHaveCount(today ? 0 : 1); const item = inbox.locator(`[data-inbox-entry="${id}"]`);
      await expect(item.getByText("Review requested", { exact: true })).toBeVisible(); await expect(item.locator("p.whitespace-pre-wrap")).toHaveText(message);
      const openSession = item.getByRole("button", { name: "Open session" }); await openSession.focus(); await page.keyboard.press("Enter"); await expect(inbox).toBeHidden();
      await expect(page.getByRole("region", { name: `Session workspace: ${name}` })).toBeFocused();
      if (phone) { await expect(page.getByRole("tab", { name: "Waiting", exact: true })).toHaveAttribute("aria-selected", "true"); await page.getByRole("tab", { name: "Workspace", exact: true }).click(); }
      if (!today) await backToAgents(page, face);
      await trigger.click(); await expect(item).toBeVisible();
      expect(await inbox.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`session-inbox-${viewport.name}.png`), fullPage: true });
      const reply = `Queued browser reply ${Date.now().toString(36)}`; await item.getByRole("button", { name: "Reply", exact: true }).click(); await item.getByLabel(`Reply to ${name}`).fill(reply); await item.getByRole("button", { name: "Send reply" }).click();
      await expect.poll(async () => { const result = await bridgeApiFetch("GET", `/api/sessions/${id}/inbox?peek=1&all=1`); return JSON.stringify(result.body).includes(reply); }).toBe(true);
      const mail = await bridgeApiFetch("GET", `/api/sessions/${id}/inbox?peek=1&all=1`); expect(mail.status).toBe(200);
      const messages = (mail.body as { messages: Array<{ body: string; from: string; fromName?: string }> }).messages;
      expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ body: reply, from: "browser", fromName: "You" })]));
      // The successful reply re-reads the snapshot, so the item drops without Dismiss.
      await expect(item).toHaveCount(0);
      await page.getByRole("button", { name: today ? "Back to workspace" : "Close inbox", exact: true }).click(); await expect(trigger).toBeFocused();
      await reconnectDashboard(page); if (phone) await page.getByRole("tab", { name: "Workspace", exact: true }).click();
      await page.getByRole("button", { name: /^Inbox, / }).click(); await expect(page.getByRole("region", { name: "Inbox" }).locator(`[data-inbox-entry="${id}"]`)).toHaveCount(0);
    } finally { if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
  });
}

test("mail nudge survives agent mail, highlights the trigger and shows the item in the side pane on open", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const stamp = Date.now().toString(36);
  const nameA = `A ${stamp}`, nameB = `B ${stamp}`;
  let idA = ""; let idB = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  const HARNESS_CLI = join(E2E_DIR, "..", "bridge", "dist", "harness-cli.js");
  const row = (name: string) => page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(name, { exact: true }) });
  try {
    const createdA = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name: nameA } });
    expect(createdA.status, JSON.stringify(createdA.body)).toBe(201);
    idA = (createdA.body as { session: { id: string } }).session.id;
    const createdB = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name: nameB } });
    expect(createdB.status, JSON.stringify(createdB.body)).toBe(201);
    idB = (createdB.body as { session: { id: string } }).session.id;
    // A raises an attention request via the real CLI.
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Review A", "--message", `Please review A ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: idA }), timeout: 30_000 });
    // Nothing is selected: the highlighted trigger and the title prefix show up, and no side pane yet.
    const trigger = waitingTrigger(page);
    await expect(trigger).toBeVisible();
    await expect(row(nameA).getByRole("img", { name: "Input needed" })).toBeVisible({ timeout: 30_000 });
    await expect(row(nameB).getByRole("img", { name: "Input needed" })).toHaveCount(0);
    await expect.poll(() => page.title()).toMatch(/^\(\d+\) /);
    // Wait for A's shell prompt on the screen API before sending mail so the PTY is ready to receive and echo the nudge.
    await expect.poll(async () => {
      const screen = await bridgeApiFetch("GET", `/api/sessions/${idA}/screen?limit=200`);
      if (screen.status !== 200) return false;
      const lines = (screen.body as { lines?: string[] }).lines ?? [];
      return /[$%#>]/.test(lines.join("\n"));
    }, { timeout: 30_000 }).toBe(true);
    // B sends ftown mail to A via the real CLI; the bridge nudges A's terminal.
    await execute(process.execPath, [HARNESS_CLI, "mail", "send", idA, "--type", "message", `Agent mail for A ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: idB }), timeout: 30_000 });
    await expect.poll(async () => {
      const screen = await bridgeApiFetch("GET", `/api/sessions/${idA}/screen?limit=200`);
      return JSON.stringify(screen.body).includes("[ftown] 1 new mail (1 message)");
    }, { timeout: 30_000 }).toBe(true);
    // A harness that echoes the injected line fires UserPromptSubmit with the nudge text: it must not resolve the item.
    const hook = await bridgeApiFetch("POST", "/hook", { body: { ftown_session_id: idA, ftown_session_source: "env", hook_event_name: "UserPromptSubmit", prompt: "[ftown] 1 new mail (1 message) — run: ftown harness mail read" } });
    expect(hook.status).toBe(200);
    // The bridge still holds the item unresolved.
    const listed = await bridgeApiFetch("GET", `/api/sessions/${idA}/attention`);
    const events = (listed.body as { events: Array<{ resolvedAt?: string }> }).events;
    const open = events.filter((event) => !event.resolvedAt);
    expect(open).toHaveLength(1);
    const itemId = (open[0] as { id: string }).id;
    // The UI still lists it after the nudge, with the trigger highlighted.
    await expect(trigger).toBeVisible();
    await expect(page.getByRole("region", { name: "Waiting for you" })).toHaveCount(0);
    await trigger.click();
    await expect(page.getByRole("region", { name: "Inbox", exact: true }).locator(`[data-inbox-entry="${idA}"]`)).toBeVisible();
    await page.getByRole("region", { name: "Inbox", exact: true }).getByRole("button", { name: "Back to workspace" }).click();
    // Opening A (no preview registered) from the session list shows the item in the side pane.
    await expect(row(nameA)).toBeVisible({ timeout: 30_000 });
    await row(nameA).click();
    const pane = page.getByRole("region", { name: "Waiting for you" });
    await expect(pane).toBeVisible();
    await expect(pane.getByText(`Please review A ${stamp}`)).toBeVisible();
    // Replying from the pane resolves exactly that item ('replied') and the pane goes away.
    await pane.getByLabel(`Reply to ${nameA}`).fill(`Pane reply ${stamp}`);
    await pane.getByRole("button", { name: "Send reply" }).click();
    await expect.poll(async () => {
      const after = await bridgeApiFetch("GET", `/api/sessions/${idA}/attention/${itemId}`);
      const event = (after.body as { event?: { resolvedAt?: string; resolution?: string } }).event;
      return event?.resolvedAt ? event.resolution : "open";
    }, { timeout: 30_000 }).toBe("replied");
    await expect(pane).toHaveCount(0);
    await expect(row(nameA).getByRole("img", { name: "Input needed" })).toHaveCount(0);
    await page.getByRole("button", { name: /^Inbox, / }).click();
    await expect(page.getByRole("region", { name: "Inbox", exact: true }).locator(`[data-inbox-entry="${idA}"]`)).toHaveCount(0);
  } finally {
    if (idA) await bridgeApiFetch("DELETE", `/api/sessions/${idA}`).catch(() => undefined);
    if (idB) await bridgeApiFetch("DELETE", `/api/sessions/${idB}`).catch(() => undefined);
  }
});

test("replying to one of two open items clears exactly that one", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const stamp = Date.now().toString(36);
  const name = `Two items ${stamp}`; let id = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  try {
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = (created.body as { session: { id: string } }).session.id;
    const msg1 = `First ${stamp}`, msg2 = `Second ${stamp}`;
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "First", "--message", msg1], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Second", "--message", msg2], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    const listed = await bridgeApiFetch("GET", `/api/sessions/${id}/attention`);
    const events = (listed.body as { events: Array<{ id: string; title: string; resolvedAt?: string }> }).events;
    expect(events.filter((event) => !event.resolvedAt)).toHaveLength(2);
    const first = events.find((event) => event.title === "First")!;
    const second = events.find((event) => event.title === "Second")!;
    // The dashboard holds ONE entry per session (latest explicit), so the
    // trigger counts sessions, not bridge events: 2 events still say 1 waiting,
    // and the entry shows the newest (Second). This test creates the only session
    // and the suite runs serially, so the exact count is the assertion here.
    const trigger = page.getByRole("button", { name: "Inbox, 1 waiting" });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const inbox = page.getByRole("region", { name: "Inbox", exact: true });
    const article = inbox.locator(`[data-inbox-entry="${id}"]`);
    await expect(article).toHaveCount(1);
    await expect(article.getByText(msg2, { exact: true })).toBeVisible();
    await expect(article.getByText(msg1, { exact: true })).toHaveCount(0);
    await article.getByRole("button", { name: "Reply", exact: true }).click();
    await article.getByLabel(`Reply to ${name}`).fill(`Answer to newest ${stamp}`);
    await article.getByRole("button", { name: "Send reply" }).click();
    await expect.poll(async () => {
      const after = await bridgeApiFetch("GET", `/api/sessions/${id}/attention/${second.id}`);
      const event = (after.body as { event?: { resolvedAt?: string; resolution?: string } }).event;
      return event?.resolvedAt ? event.resolution : "open";
    }, { timeout: 30_000 }).toBe("replied");
    const stillOpen = await bridgeApiFetch("GET", `/api/sessions/${id}/attention/${first.id}`);
    const firstEvent = (stillOpen.body as { event?: { resolvedAt?: string } }).event!;
    expect(firstEvent.resolvedAt).toBeFalsy();
    // The entry stays, now showing the remaining (older) item; trigger stays 1.
    await expect(article).toHaveCount(1);
    await expect(article.getByText(msg1, { exact: true })).toBeVisible();
    await expect(article.getByText(msg2, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Inbox, 1 waiting" })).toBeVisible();
  } finally { if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
});

test("a second page sees reply and dismiss without reload", async ({ page, browser }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await page2.setViewportSize({ width: 1280, height: 900 });
  let id = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  try {
    await login(page, { face: "classic" }); await waitForBridgeOnline(page);
    await login(page2, { face: "classic" }); await waitForBridgeOnline(page2);
    const stamp = Date.now().toString(36);
    const name = `Cross tab ${stamp}`;
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = (created.body as { session: { id: string } }).session.id;
    const msg1 = `First ${stamp}`;
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "First", "--message", msg1], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    const trigger2 = waitingTrigger(page2);
    await expect(trigger2).toBeVisible();
    await trigger2.click();
    const inbox2 = page2.getByRole("region", { name: "Inbox", exact: true });
    const item2 = inbox2.locator(`[data-inbox-entry="${id}"]`);
    await expect(item2).toBeVisible();
    // Reply from page 1; page 2 drops the item without page2.reload().
    await waitingTrigger(page).click();
    const inbox1 = page.getByRole("region", { name: "Inbox", exact: true });
    const item1 = inbox1.locator(`[data-inbox-entry="${id}"]`);
    await expect(item1).toBeVisible();
    await item1.getByRole("button", { name: "Reply", exact: true }).click();
    await item1.getByLabel(`Reply to ${name}`).fill(`Cross tab reply ${stamp}`);
    await item1.getByRole("button", { name: "Send reply" }).click();
    await expect.poll(() => pollAttentionOpen(id), { timeout: 30_000 }).toBe(false);
    await expect(item2).toHaveCount(0, { timeout: 30_000 });
    // Dismiss from page 1; page 2 drops the new item without reload.
    await page1DismissSecond(page, id, `Second ${stamp}`, FTOWN_CLI);
    const item2Again = inbox2.locator(`[data-inbox-entry="${id}"]`);
    await expect(item2Again).toBeVisible({ timeout: 30_000 });
    await page1DismissCurrent(page, id);
    await expect(item2Again).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await ctx2.close().catch(() => undefined);
    if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined);
  }
});

async function pollAttentionOpen(sessionId: string): Promise<boolean> {
  const listed = await bridgeApiFetch("GET", `/api/sessions/${sessionId}/attention`);
  const events = (listed.body as { events: Array<{ resolvedAt?: string }> }).events ?? [];
  return events.some((event) => !event.resolvedAt);
}
async function page1DismissSecond(page: Page, id: string, message: string, FTOWN_CLI: string): Promise<void> {
  await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Second", "--message", message], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
  await expect(page.getByRole("region", { name: "Inbox", exact: true }).locator(`[data-inbox-entry="${id}"]`)).toBeVisible({ timeout: 30_000 });
}
async function page1DismissCurrent(page: Page, id: string): Promise<void> {
  const inbox = page.getByRole("region", { name: "Inbox", exact: true });
  const item = inbox.locator(`[data-inbox-entry="${id}"]`);
  await item.getByRole("button", { name: "Dismiss" }).click();
}

test("an item raised while the terminal is focused shows in the side pane and leaves focus in the terminal", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const stamp = Date.now().toString(36);
  const name = `Focus ${stamp}`;
  let id = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  const row = (n: string) => page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(n, { exact: true }) });
  const focusedClass = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.className ?? "");
  try {
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = (created.body as { session: { id: string } }).session.id;
    await expect(row(name)).toBeVisible({ timeout: 30_000 });
    await row(name).click();
    // The terminal has focus before anything is waiting: running a command through it proves it.
    await runMarkerInTerminal(page, `BEFORE${stamp}`);
    await expect.poll(focusedClass).toContain("xterm-helper-textarea");
    const pane = page.getByRole("region", { name: "Waiting for you" });
    await expect(pane).toHaveCount(0);
    // The pane appears only after the real CLI raises the item; focus must still be in the terminal.
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Focus", "--message", `Please review ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    await expect(pane).toBeVisible({ timeout: 30_000 });
    await expect(pane.getByText(`Please review ${stamp}`)).toBeVisible();
    expect(await focusedClass()).toContain("xterm-helper-textarea");
    // Keystrokes typed without clicking anything still reach the terminal.
    await page.keyboard.type(`echo AFTER${stamp}`);
    await page.keyboard.press("Enter");
    await expect(page.locator(".xterm-rows").first()).toContainText(`AFTER${stamp}`, { timeout: 20_000 });
    await expect(pane).toBeVisible();
  } finally { if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
});

test("a human prompt typed in the terminal leaves the agent_needs_input item in the Inbox", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const stamp = Date.now().toString(36);
  const name = `Typed prompt ${stamp}`;
  let id = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  const row = page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(name, { exact: true }) });
  const openItems = async () => {
    const listed = await bridgeApiFetch("GET", `/api/sessions/${id}/attention`);
    return (listed.body as { events: Array<{ type: string; resolvedAt?: string }> }).events.filter(event => !event.resolvedAt).map(event => event.type).sort();
  };
  try {
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = (created.body as { session: { id: string } }).session.id;
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Typed prompt", "--message", `Please review ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    expect(await openItems()).toEqual(["agent_needs_input"]);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();
    const pane = page.getByRole("region", { name: "Waiting for you" });
    await expect(pane.getByText(`Please review ${stamp}`)).toBeVisible({ timeout: 30_000 });
    // Positive control: a permission notice raised through the hook path is open beside the explicit item.
    const permission = await bridgeApiFetch("POST", "/hook", { body: { ftown_session_id: id, ftown_session_source: "env", hook_event_name: "Notification", notification_type: "permission_prompt", title: "Permission", message: `Allow ${stamp}?` } });
    expect(permission.status).toBe(200);
    await expect.poll(openItems, { timeout: 30_000 }).toEqual(["agent_needs_input", "permission_prompt"]);
    // The owner types a prompt in the terminal; a harness reports it as a human UserPromptSubmit.
    const marker = `TYPED${stamp}`;
    await runMarkerInTerminal(page, marker);
    const hook = await bridgeApiFetch("POST", "/hook", { body: { ftown_session_id: id, ftown_session_source: "env", hook_event_name: "UserPromptSubmit", prompt: `echo ${marker}` } });
    expect(hook.status).toBe(200);
    // The same prompt clears the permission notice and leaves the explicit item: after a reload the Inbox and the pane still show it.
    await expect.poll(openItems, { timeout: 30_000 }).toEqual(["agent_needs_input"]);
    await reconnectDashboard(page);
    await waitingTrigger(page).click();
    const inbox = page.getByRole("region", { name: "Inbox", exact: true });
    await expect(inbox.locator(`[data-inbox-entry="${id}"]`).getByText(`Please review ${stamp}`)).toBeVisible({ timeout: 30_000 });
    await inbox.getByRole("button", { name: "Back to workspace" }).click();
    await row.click();
    await expect(pane.getByText(`Please review ${stamp}`)).toBeVisible({ timeout: 30_000 });
  } finally { if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
});

test("entering a waiting session from the Workspace list on a phone lands on the Waiting tab", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const stamp = Date.now().toString(36);
  const name = `Phone item ${stamp}`;
  let id = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  try {
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = (created.body as { session: { id: string } }).session.id;
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Phone", "--message", `Please review ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    const navigation = page.getByRole("tablist", { name: "Workspace navigation" });
    await navigation.getByRole("tab", { name: "Workspace", exact: true }).click();
    await expect(waitingTrigger(page)).toBeVisible({ timeout: 30_000 });
    const row = page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(name, { exact: true }) });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();
    await expect(navigation.getByRole("tab", { name: "Waiting", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(navigation.getByRole("tab", { name: "Preview", exact: true })).toHaveCount(0);
    const pane = page.getByRole("region", { name: "Waiting for you" });
    await expect(pane.getByText(`Please review ${stamp}`)).toBeVisible();
    // The terminal tab is one tap away and the item stays reachable from its tab.
    await navigation.getByRole("tab", { name: "Terminal", exact: true }).click();
    await expect(pane).toBeHidden();
    await navigation.getByRole("tab", { name: "Waiting", exact: true }).click();
    await expect(pane).toBeVisible();
    // Closing it selects the terminal tab and removes the side-pane tab.
    await page.getByRole("button", { name: "Close waiting" }).click();
    await expect(navigation.getByRole("tab", { name: "Terminal", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(navigation.getByRole("tab", { name: "Waiting", exact: true })).toHaveCount(0);
  } finally { if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
});

test("mobile Workspace tab keeps its name with a waiting description", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 320, height: 844 });
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const stamp = Date.now().toString(36);
  const name = `Mobile tab ${stamp}`;
  let id = "";
  const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  try {
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = (created.body as { session: { id: string } }).session.id;
    await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", "--title", "Mobile", "--message", `Please review ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    const workspaceTab = page.getByRole("tab", { name: "Workspace", exact: true });
    await expect(workspaceTab).toBeVisible();
    await expect(workspaceTab).toHaveAttribute("aria-describedby", "mobile-tab-inbox-waiting");
    await expect(page.locator("#mobile-tab-inbox-waiting")).toHaveText("1 waiting");
    expect(await workspaceTab.locator(".mobile-tab-inbox-badge").textContent()).toBe("1");
  } finally { if (id) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
});

test("preview showing switches to the waiting item, file back, reply returns to file", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Record why the dashboard keeps or clears the item, so a stuck pane names its cause in the report.
  const attentionLog: string[] = [];
  await page.addInitScript(() => { window.localStorage.setItem("ftown:debug-attention", "1"); });
  page.on("console", message => { if (message.text().startsWith("[attention]")) attentionLog.push(`${new Date().toISOString()} ${message.text()}`); });
  const fixture = await createPreviewFixture();
  try {
    await login(page, { face: "classic" }); await waitForBridgeOnline(page);
    const stamp = Date.now().toString(36);
    const name = `Pane ${stamp}`;
    await writeFile(join(fixture.directory, "a.html"), previewSimpleHtml(`Pane ${stamp}`, 1), "utf8");
    const id = await fixture.create(name);
    await fixture.register(id, "a.html");
    const row = page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(name, { exact: true }) });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();
    const iframe = page.frameLocator('iframe[title="Preview: a.html"]');
    await expect(iframe.getByRole("heading", { name: `Pane ${stamp} version 1` })).toBeVisible({ timeout: 30_000 });
    // Item arrives while the file is showing: the pane switches to the item.
    await execute(process.execPath, [join(E2E_DIR, "..", "bridge/dist/ftown-cli.js"), "sessions", "attention", "--title", "Pane ask", "--message", `Please review ${stamp}`], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    const pane = page.getByRole("region", { name: "Waiting for you" });
    await expect(pane).toBeVisible({ timeout: 30_000 });
    await expect(pane.getByText(`Please review ${stamp}`)).toBeVisible();
    // Choosing the file tab brings the file back with the item still in the Inbox.
    const list = page.getByRole("tablist", { name: "Side pane view" });
    await expect(list.getByRole("tab", { name: "Waiting for you", exact: true })).toHaveAttribute("aria-selected", "true");
    await list.getByRole("tab", { name: "a.html", exact: true }).click();
    await expect(pane).toHaveCount(0);
    await expect(iframe.getByRole("heading", { name: `Pane ${stamp} version 1` })).toBeVisible({ timeout: 30_000 });
    await waitingTrigger(page).click();
    await expect(page.getByRole("region", { name: "Inbox", exact: true }).locator(`[data-inbox-entry="${id}"]`)).toBeVisible({ timeout: 30_000 });
    await page.getByRole("region", { name: "Inbox", exact: true }).getByRole("button", { name: "Back to workspace" }).click();
    // The file is still in front; the selector's first entry shows the item again, and a reply returns the pane to the file.
    await expect(iframe.getByRole("heading", { name: `Pane ${stamp} version 1` })).toBeVisible({ timeout: 30_000 });
    await expect(pane).toHaveCount(0);
    await list.getByRole("tab", { name: "Waiting for you", exact: true }).click();
    await expect(pane).toBeVisible();
    await expect(page.locator('iframe[title="Preview: a.html"]')).toHaveCount(0);
    await pane.getByLabel(`Reply to ${name}`).fill(`Pane reply ${stamp}`);
    await pane.getByRole("button", { name: "Send reply" }).click();
    await expect.poll(async () => {
      const listed = await bridgeApiFetch("GET", `/api/sessions/${id}/attention?includeResolved=true`);
      const events = (listed.body as { events: Array<{ resolvedAt?: string; resolution?: string }> }).events;
      return events.some((event) => event.resolvedAt && event.resolution === "replied");
    }, { timeout: 30_000 }).toBe(true);
    await expect(pane).toHaveCount(0);
    await expect(iframe.getByRole("heading", { name: `Pane ${stamp} version 1` })).toBeVisible({ timeout: 30_000 });
  } finally {
    await test.info().attach("attention-log.txt", { body: attentionLog.join("\n"), contentType: "text/plain" });
    await fixture.cleanup().catch(() => undefined);
  }
});

for (const viewport of [{ name: "desktop", width: 1440 }, { name: "compact", width: 860 }, { name: "phone", width: 390 }]) {
  test(`the inbox puts the longest-waiting question first and finished work in one row on ${viewport.name}`, async ({ page }, info) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: viewport.width, height: 844 });
    await login(page, { face: "classic" }); await waitForBridgeOnline(page);
    const stamp = Date.now().toString(36);
    const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
    const ids: string[] = [];
    const raise = async (name: string, ...args: string[]) => {
      const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name: `${name} ${stamp}` } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const id = (created.body as { session: { id: string } }).session.id;
      ids.push(id);
      await execute(process.execPath, [FTOWN_CLI, "sessions", "attention", ...args], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
      return id;
    };
    try {
      const key = await raise("Android signing key rotation", "--title", "Upload the key", "--message", "Upload the new Android key to the shared vault, then reply here.");
      const tax = await raise("Tax rules for EU countries, including reverse charge", "--title", "Rounding", "--message", "Should VAT be rounded per line or per invoice?", "--option", "Per line", "--option", "Per invoice");
      const done = await raise("App store screenshots in six languages", "--title", "Work complete", "--message", "All 36 screenshots are ready and stored in the shared drive, one folder per language.");
      if (viewport.name === "phone") await page.getByRole("tab", { name: "Workspace", exact: true }).click();
      await waitingTrigger(page).click();
      const inbox = page.getByRole("region", { name: "Inbox", exact: true });
      const item = (id: string) => inbox.locator(`[data-inbox-entry="${id}"]`);
      for (const id of ids) await expect(item(id)).toBeVisible({ timeout: 30_000 });
      const order = await inbox.locator("[data-inbox-entry]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-inbox-entry")));
      expect(order.filter(id => ids.includes(id!))).toEqual([key, tax, done]);
      await expect(inbox.getByRole("heading", { name: /^Waiting for your answer/ })).toBeVisible();
      // The row says all of it without a tap, not cut off.
      const rowText = item(done).getByText(/one folder per language\.$/);
      await expect(rowText).toBeVisible();
      expect(await rowText.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`inbox-questions-first-${viewport.name}.png`) });

      await item(key).getByRole("button", { name: "Reply", exact: true }).click();
      await expect(item(key).getByRole("textbox")).toBeFocused();
      await item(tax).getByText("Per invoice", { exact: true }).click();
      await item(tax).getByRole("button", { name: "Other\u2026" }).click();
      await item(done).getByRole("button", { expanded: false }).focus();
      await page.keyboard.press("Enter");
      await expect(item(done).getByRole("button", { name: "Open session" })).toBeVisible();
      expect(await inbox.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`inbox-opened-${viewport.name}.png`), fullPage: true });

      await item(tax).getByRole("button", { name: "Send answer" }).click();
      await expect(item(tax)).toHaveCount(0);
      await expect(inbox.getByRole("status").first()).toHaveText(/^Answer /);
      await item(done).getByRole("button", { name: "Dismiss" }).click();
      await expect(item(done)).toHaveCount(0);
      await expect(inbox.getByRole("heading", { name: "Inbox", exact: true })).toBeFocused();
    } finally { for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
  });
}

test("an open question or request stands before a newer finished note, which follows once it is closed", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => localStorage.setItem("ftown:debug-attention", "1"));
  await login(page, { face: "classic" }); await waitForBridgeOnline(page);
  const cli = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");
  const ids: string[] = [];
  const start = async (name: string, ...question: string[]) => {
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name: `${name} ${Date.now().toString(36)}` } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = (created.body as { session: { id: string } }).session.id;
    ids.push(id);
    for (const args of [question, ["--title", "Work complete", "--message", "All the files are stored in the shared folder."]]) {
      await execute(process.execPath, [cli, "sessions", "attention", ...args], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
    }
    return id;
  };
  try {
    const asked = await start("Older question", "--title", "Database", "--message", "Which database should the app use?", "--option", "Postgres", "--option", "SQLite");
    const plain = await start("Older request", "--title", "Upload the key", "--message", "Upload the key, then reply here.");
    await waitingTrigger(page).click();
    const item = (id: string) => page.getByRole("region", { name: "Inbox", exact: true }).locator(`[data-inbox-entry="${id}"]`);
    const question = item(asked).getByText("Which database should the app use?");
    await expect(question).toBeVisible({ timeout: 30_000 });
    await expect(item(plain).getByText("Upload the key, then reply here.")).toBeVisible({ timeout: 30_000 });
    // A prompt in the session makes the dashboard read its open items again. The question must survive the answer to that read.
    let prompted = false;
    const read = page.waitForEvent("console", { timeout: 30_000, predicate: message => {
      const text = message.text();
      if (text.startsWith(`[attention] event ${asked} UserPromptSubmit`)) prompted = true;
      return prompted && text.startsWith(`[attention] read ok ${asked}`);
    } });
    const hook = await bridgeApiFetch("POST", "/hook", { body: { ftown_session_id: asked, ftown_session_source: "env", hook_event_name: "UserPromptSubmit", prompt: "go on" } });
    expect(hook.status).toBeLessThan(300);
    await read;
    await expect(question).toBeVisible();
    await item(asked).getByText("SQLite", { exact: true }).click();
    await item(asked).getByRole("button", { name: "Send answer" }).click();
    await item(plain).getByRole("button", { name: "Dismiss" }).click();
    for (const id of ids) await expect(item(id).getByText(/stored in the shared folder/)).toBeVisible();
    for (const id of ids) { await item(id).getByRole("button", { name: "Dismiss" }).click(); await expect(item(id)).toHaveCount(0); }
  } finally { for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
});
