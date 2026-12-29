import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { login, reconnectDashboard, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, readBridgePointer, type BridgePointer } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

const FTOWN_CLI = join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js");

interface AttentionEvent {
  id: string;
  route?: string;
  resolvedAt?: string;
  resolution?: string;
  answeredBy?: { kind?: string };
  answer?: { answers: Array<{ selected: number[]; text?: string }> };
}
interface ChildResult { code: number | null; stdout: string; stderr: string }

function childEnv(sessionId: string): NodeJS.ProcessEnv {
  return isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: sessionId });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Keep a non-shell parent process alive so a child question routes to the parent. */
function runningParentCommand(): string {
  return `${shellQuote(process.execPath)} -e ${shellQuote("setInterval(() => {}, 1e9)")}`;
}

function startWaiter(sessionId: string, args: string[]): { done: Promise<ChildResult>; kill: () => void; output: () => { stdout: string; stderr: string } } {
  const child = spawn(process.execPath, [FTOWN_CLI, "sessions", "attention", ...args], { env: childEnv(sessionId), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const done = new Promise<ChildResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
  done.catch(() => undefined);
  let closed = false;
  void done.then(() => { closed = true; }, () => { closed = true; });
  const kill = () => {
    if (closed) return;
    child.kill("SIGTERM");
    setTimeout(() => { if (!closed) child.kill("SIGKILL"); }, 2000).unref();
  };
  return { done, kill, output: () => ({ stdout, stderr }) };
}

async function finish(child: { done: Promise<ChildResult>; output: () => { stdout: string; stderr: string } }): Promise<ChildResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const { stdout, stderr } = child.output();
      reject(new Error(`child did not exit within 45s\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 45_000);
    timer.unref();
  });
  try { return await Promise.race([child.done, timeout]); } finally { if (timer) clearTimeout(timer); }
}

async function createSession(name: string, body: Record<string, unknown>): Promise<string> {
  const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", name, ...body } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = (created.body as { session?: { id?: string } }).session?.id;
  expect(id).toBeTruthy();
  return id!;
}

async function sessionStatus(id: string): Promise<string> {
  const got = await bridgeApiFetch("GET", `/api/sessions/${id}`);
  return (got.body as { session?: { status?: string } }).session?.status ?? "";
}

async function openAttention(sessionId: string): Promise<AttentionEvent[]> {
  const listed = await bridgeApiFetch("GET", `/api/sessions/${sessionId}/attention`);
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  return (listed.body as { events?: AttentionEvent[] }).events ?? [];
}

async function selectSession(page: Page, name: string): Promise<void> {
  const workspace = page.getByRole("tab", { name: "Workspace", exact: true });
  if (await workspace.isVisible()) await workspace.click();
  await page.locator("#dashboard-sidebar button[draggable='true']").filter({ has: page.getByText(name, { exact: true }) }).getByText(name, { exact: true }).click();
}

/** Use the parent session's real encrypted HTTP answer endpoint. */
async function answerNotice(parentId: string, childId: string, eventId: string) {
  const { apiResponse } = await import(pathToFileURL(join(E2E_DIR, "..", "bridge", "dist", "cli-client.js")).href) as {
    apiResponse: (pointer: BridgePointer, method: string, path: string, body: unknown, headers: Record<string, string>, signal: AbortSignal) =>
      Promise<{ status: number; body: unknown }>;
  };
  return apiResponse(readBridgePointer(), "POST", `/api/sessions/${childId}/attention/${eventId}/answer`,
    { answers: [{ selected: [0] }] }, { "x-ftown-session-id": parentId }, AbortSignal.timeout(10_000));
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("parent overview opens a child question in the side pane, and the child receives the answer", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page, { face: "classic" });
  await waitForBridgeOnline(page);

  const suffix = Date.now().toString(36);
  const parentName = `Overview parent ${suffix}`;
  const childName = `Overview child ${suffix}`;
  const question = "Which database should the service use?";
  let parentId = "";
  let childId = "";
  let waiter: ReturnType<typeof startWaiter> | undefined;

  try {
    parentId = await createSession(parentName, { shellType: "codex", command: runningParentCommand() });
    await expect.poll(() => sessionStatus(parentId), { timeout: 30_000 }).toBe("running");
    childId = await createSession(childName, { shellType: "shell", parentSessionId: parentId });
    waiter = startWaiter(childId, ["--title", "Database", "--message", question, "--option", "Postgres", "--option", "SQLite", "--wait", "--timeout", "120"]);

    let eventId = "";
    const deadline = Date.now() + 20_000;
    let last = "";
    while (!eventId && Date.now() < deadline) {
      const events = await openAttention(childId);
      last = JSON.stringify(events);
      const open = events.find(event => !event.resolvedAt);
      if (open?.route === "human") {
        throw new Error(`child question routed to human; parent must be a running non-shell session\n${last}\nstderr: ${waiter.output().stderr}`);
      }
      if (open?.route === "parent" && open.id) eventId = open.id;
      else {
        if (waiter.output().stderr.includes("Error")) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    if (!eventId) throw new Error(`parent-routed question was not stored within 20s\n${last}\nstderr: ${waiter.output().stderr}`);

    await selectSession(page, parentName);
    const overview = page.getByRole("region", { name: `Overview: ${parentName}` });
    await expect(overview).toBeVisible({ timeout: 30_000 });
    // The question waits with the manager, so the child stays under "active" and its opened row names the question.
    await expect(overview.getByRole("region", { name: "Active" })).toContainText(childName);
    await expect(overview.getByRole("region", { name: "Needs attention" })).toHaveCount(0);

    await overview.getByRole("button", { name: childName, exact: true }).click();
    const questionButton = overview.locator(`[data-attention-open="${eventId}"]`);
    await expect(questionButton).toBeVisible();
    await expect(questionButton).toContainText("Database");
    await expect(questionButton).toContainText(`with ${parentName}`);
    await expect(questionButton).toContainText("Postgres / SQLite");
    await questionButton.click();

    const panel = page.getByRole("region", { name: `Request from ${childName}` });
    await expect(panel.getByRole("button", { name: "Send answer" })).toBeVisible();
    await expect(panel.getByText(question)).toBeVisible();
    await expect(panel.getByRole("button", { name: "Open session" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(questionButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("radio", { name: /^SQLite/ })).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBe(parentId);
    await expect.poll(() => new URL(page.url()).searchParams.get("attention")).toBe(eventId);
    await shot(page, testInfo, "attention-overview-desktop");

    await page.setViewportSize({ width: 320, height: 844 });
    await reconnectDashboard(page);
    const mobilePanel = page.getByRole("region", { name: `Request from ${childName}` });
    await expect(mobilePanel.getByRole("button", { name: "Send answer" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("tab", { name: "Waiting", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await mobilePanel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await shot(page, testInfo, "attention-overview-mobile");

    await mobilePanel.getByRole("radio", { name: /^SQLite/ }).check();
    await mobilePanel.getByRole("button", { name: "Send answer" }).click();
    await expect(mobilePanel).toHaveCount(0);
    await expect(overview.getByRole("status")).toHaveText(`Answer delivered to ${childName}.`);

    const result = await finish(waiter);
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain("A: SQLite");
    expect(result.stdout).not.toContain("A: Postgres");

    const stored = await bridgeApiFetch("GET", `/api/sessions/${childId}/attention/${eventId}`);
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
    const event = (stored.body as { event: AttentionEvent }).event;
    expect(event.route).toBe("parent");
    expect(event.resolution).toBe("answered");
    expect(event.answeredBy).toMatchObject({ kind: "human" });
    expect(event.answer?.answers).toEqual([{ selected: [1] }]);
  } finally {
    waiter?.kill();
    await waiter?.done.catch(() => undefined);
    if (childId) await bridgeApiFetch("DELETE", `/api/sessions/${childId}`).catch(() => undefined);
    if (parentId) await bridgeApiFetch("DELETE", `/api/sessions/${parentId}`).catch(() => undefined);
  }
});

test("a notice and a retired child's item are answered with a typed error, never a timeout", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page, { face: "classic" });
  await waitForBridgeOnline(page);

  const suffix = Date.now().toString(36);
  const parentName = `Notice parent ${suffix}`;
  const childName = `Notice child ${suffix}`;
  let parentId = "";
  let childId = "";

  try {
    parentId = await createSession(parentName, { shellType: "codex", command: runningParentCommand() });
    await expect.poll(() => sessionStatus(parentId), { timeout: 30_000 }).toBe("running");
    childId = await createSession(childName, { shellType: "shell", parentSessionId: parentId });

    // The child raises a notice: durable, but with no question to answer.
    const raised = startWaiter(childId, ["--title", "Work complete", "--message", "Review the result and checks."]);
    const raisedResult = await finish(raised);
    expect(raisedResult.code, `${raisedResult.stderr}\n${raisedResult.stdout}`).toBe(0);

    let eventId = "";
    const deadline = Date.now() + 20_000;
    let last = "";
    while (!eventId && Date.now() < deadline) {
      const events = await openAttention(childId);
      last = JSON.stringify(events);
      const open = events.find(event => !event.resolvedAt);
      if (open?.id) eventId = open.id;
      else await new Promise(resolve => setTimeout(resolve, 250));
    }
    expect(eventId, `notice was not stored within 20s\n${last}`).not.toBe("");

    // The side pane shows the notice without an answer affordance.
    await selectSession(page, parentName);
    const overview = page.getByRole("region", { name: `Overview: ${parentName}` });
    await expect(overview).toBeVisible({ timeout: 30_000 });
    await overview.getByRole("button", { name: childName, exact: true }).click();
    await overview.locator(`[data-attention-open="${eventId}"]`).click();
    const item = page.getByRole("region", { name: `Request from ${childName}` });
    await expect(item.getByRole("button", { name: "Dismiss" })).toBeVisible({ timeout: 30_000 });
    await expect(item.getByRole("button", { name: "Send answer" })).toHaveCount(0);

    // The bridge answers the notice with a typed error instead of staying silent.
    const answered = await answerNotice(parentId, childId, eventId);
    expect(answered.status).toBe(409);
    expect(answered.body).toMatchObject({ code: "attention_not_answerable" });

    const removed = await bridgeApiFetch("DELETE", `/api/sessions/${childId}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    await expect(item).toHaveCount(0);
    const retired = await answerNotice(parentId, childId, eventId);
    expect(retired.status).toBe(404);
    expect(retired.body).toMatchObject({ code: "unknown_session" });
  } finally {
    if (childId) await bridgeApiFetch("DELETE", `/api/sessions/${childId}`).catch(() => undefined);
    if (parentId) await bridgeApiFetch("DELETE", `/api/sessions/${parentId}`).catch(() => undefined);
  }
});

for (const viewport of [{ name: "desktop", width: 1440 }, { name: "compact", width: 860 }, { name: "phone", width: 390 }]) {
  test(`a child at a permission prompt needs attention, and a child item left behind never takes over the terminal on ${viewport.name}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: viewport.width, height: 900 });
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);

    const suffix = Date.now().toString(36);
    const parentName = `Stay parent ${suffix}`;
    const askingName = `Asking child ${suffix}`;
    const promptName = `Prompt child ${suffix}`;
    const ids: string[] = [];
    const hook = async (sessionId: string, event: Record<string, unknown>) => {
      const sent = await bridgeApiFetch("POST", "/hook", { body: { ftown_session_id: sessionId, ftown_session_source: "env", ...event } });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    };
    const permission = { hook_event_name: "Notification", notification_type: "permission_prompt", title: "Permission", message: "Allow this command?" };

    try {
      const parentId = await createSession(parentName, { shellType: "codex", command: runningParentCommand() });
      ids.unshift(parentId);
      await expect.poll(() => sessionStatus(parentId), { timeout: 30_000 }).toBe("running");
      const askingId = await createSession(askingName, { shellType: "shell", parentSessionId: parentId });
      ids.unshift(askingId);
      const promptId = await createSession(promptName, { shellType: "shell", parentSessionId: parentId });
      ids.unshift(promptId);
      const raised = await finish(startWaiter(askingId, ["--title", "Database", "--message", "Which one?", "--option", "Postgres", "--to", "human"]));
      expect(raised.code, `${raised.stderr}\n${raised.stdout}`).toBe(0);
      await hook(promptId, permission);
      await hook(parentId, permission);
      await expect(page).toHaveTitle(/^\(3\) /, { timeout: 30_000 });

      await selectSession(page, parentName);
      const views = viewport.name === "desktop" ? page.getByRole("tablist", { name: "Auxiliary view" }) : viewport.name === "compact" ? page.getByRole("tablist", { name: "Session view" }) : page.getByRole("tablist", { name: "Workspace navigation" });
      const view = (name: string) => views.getByRole("tab", { name, exact: true });
      await view("Overview").click();
      const overview = page.getByRole("region", { name: `Overview: ${parentName}` });
      const needs = overview.getByRole("region", { name: "Needs attention" });
      await expect(needs.getByRole("button", { name: `Open session ${promptName}` })).toBeVisible({ timeout: 30_000 });
      await needs.getByRole("button", { name: `Answer ${askingName}` }).click();
      const child = page.getByRole("region", { name: `Request from ${askingName}` });
      await child.getByRole("radio", { name: /^Postgres/ }).check();

      // Put the manager's own prompt in front, move on to another view, and answer that prompt in the terminal.
      await page.getByRole("tablist", { name: "Side pane view" }).getByRole("tab", { name: "Waiting for you" }).click();
      await expect(page.getByRole("region", { name: "Waiting for you" })).toBeVisible();
      const other = viewport.name === "desktop" ? "Overview" : "Terminal";
      await view(other).click();
      await hook(parentId, { hook_event_name: "UserPromptSubmit", prompt: "yes" });
      await expect(page).toHaveTitle(/^\(2\) /, { timeout: 30_000 });
      await expect(view(other)).toHaveAttribute("aria-selected", "true");
      await expect(child).toHaveCount(0);

      // The tab still offers the child's item, with the half-filled answer.
      await view("Waiting").click();
      await expect(child.getByRole("radio", { name: /^Postgres/ })).toBeChecked();

      await view("Overview").click();
      await needs.getByRole("button", { name: `Open session ${promptName}` }).click();
      await expect(page.getByRole("region", { name: `Session workspace: ${promptName}` })).toBeVisible();
    } finally {
      for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined);
    }
  });
}
