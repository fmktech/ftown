import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { expect, type CDPSession, type Locator, type Page, type TestInfo } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { login, openSession, reconnectDashboard, waitForBridgeOnline, runMarkerInTerminal } from "../helpers/app";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { UI_BASE_URL } from "../helpers/config";
import { controlBroker, expectTerminalPath } from "../helpers/pq-transport";
import { assertSanitized, atomicHtml, clickPreviewLinkAndExpectSelected, createPreviewFixture, inPreviewFrame, observePreviewTransport, previewHtml, previewMarkdown, previewSimpleHtml, sessionRecord } from "../helpers/session-preview";

/**
 * How long to wait for the next "unchanged" answer. The dashboard no longer asks every second: the bridge holds the status request
 * until the file changes or its wait (PREVIEW_WAIT_MS, twenty seconds) is over, so an unchanged answer can take that long.
 */
const UNCHANGED_ANSWER_MS = 40_000;
const iframe = (page: Page, fileName: string) => page.locator(`iframe[title="Preview: ${fileName}"]`);
const documentFrame = (page: Page, fileName: string) => page.frameLocator(`iframe[title="Preview: ${fileName}"]`);
const previewRegion = (page: Page) => page.locator('[aria-label="Session preview"]');
/** The preview document's scroll offset for a poll; NaN (never accepted by a numeric matcher) while the iframe is being swapped. */
const previewScrollY = (page: Page, fileName: string) => inPreviewFrame(page, fileName, body => body.ownerDocument.defaultView!.scrollY, Number.NaN);
const separator = (page: Page) => page.getByRole("separator", { name: "Resize terminal and preview", exact: true });

async function selectSession(page: Page, name: string): Promise<void> {
  const workspace = page.getByRole("tab", { name: "Workspace", exact: true });
  if (await workspace.isVisible()) await workspace.click();
  const row = page.locator('#dashboard-sidebar button[data-session-select]')
    .filter({ has: page.getByText(name, { exact: true }) });
  await expect(row).toBeVisible();
  await row.getByText(name, { exact: true }).click();
}

/**
 * Click a dashboard control that floats over the preview iframe (conversation launcher and panel, link
 * confirmation). The iframe is sandboxed, so Chromium renders it out of process and routes pointer input
 * from the browser with compositor hit-test data that can lag a just-inserted overlay: Playwright's DOM
 * hit-target check passes in the dashboard, yet the trusted click is delivered to the preview document.
 * Wait until the browser routes a real pointer move to the control itself, then click it for real.
 */
async function clickOverPreview(control: Locator): Promise<void> {
  await control.evaluate(element => {
    const probe = element as Element & { e2ePointerReached?: boolean };
    probe.e2ePointerReached = false;
    element.addEventListener("pointermove", event => { if (event.isTrusted) probe.e2ePointerReached = true; });
  });
  let attempt = 0;
  await expect.poll(async () => {
    const box = await control.boundingBox();
    if (!box) return false;
    // Alternate between two points so every hover is a real pointer move.
    await control.hover({ position: { x: box.width / 2 + (attempt++ % 2 ? 2 : -2), y: box.height / 2 } });
    return control.evaluate(element => (element as Element & { e2ePointerReached?: boolean }).e2ePointerReached === true);
  }, { message: "the browser routes pointer input to the control, not to the preview iframe under it" }).toBe(true);
  await control.click();
}

async function screenshot(page: Page, info: TestInfo, name: string): Promise<void> {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await info.attach(name, { path, contentType: "image/png" });
}

async function noHorizontalOverflow(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("real CLI preview is encrypted, interactive, revision-consistent and isolated across sessions", async ({ page, context }, info) => {
  test.setTimeout(330_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  let cpuSession: CDPSession | undefined;
  const cpuRate = process.env.FTOWN_PREVIEW_CPU_RATE;
  if (cpuRate !== undefined) {
    const rate = Number(cpuRate);
    if (!/^(?:[2-9]|10)$/.test(cpuRate) || !Number.isInteger(rate)) throw new Error("FTOWN_PREVIEW_CPU_RATE must be an integer from 2 to 10");
    cpuSession = await context.newCDPSession(page);
    await cpuSession.send("Emulation.setCPUThrottlingRate", { rate });
  }
  // Passive, bounded handshake timeline; attach before fixture cleanup.
  const scrollTrace: Array<Record<string, unknown>> = [];
  const recordScroll = (entry: Record<string, unknown>) => { if (scrollTrace.length < 1000) scrollTrace.push(entry); };
  await page.exposeBinding("__previewScrollTrace", ({ frame }, entry: Record<string, unknown>) => {
    recordScroll({ ...entry, surface: frame === page.mainFrame() ? "parent" : "child" });
  });
  await page.addInitScript(() => {
    type TraceWindow = Window & { __previewScrollTrace?: (entry: Record<string, unknown>) => Promise<void> };
    const report = (entry: Record<string, unknown>) => { void (window as TraceWindow).__previewScrollTrace?.({ time: Date.now(), ...entry }); };
    const topFrame = window === window.parent;
    window.addEventListener("message", event => {
      const value = event.data;
      if (!value || typeof value !== "object" || value.channel !== "ftown-preview-scroll-v1") return;
      const sourceValid = topFrame ? [...document.querySelectorAll("iframe")].some(element => element.contentWindow === event.source) : event.source === window.parent;
      report({ kind: typeof value.kind === "string" ? value.kind : "invalid", sourceValid, origin: event.origin,
        documentId: typeof value.documentId === "string" ? value.documentId.slice(0, 64) : null,
        requestId: typeof value.requestId === "string" ? value.requestId.slice(0, 64) : null,
        x: typeof value.x === "number" && Number.isFinite(value.x) ? value.x : null,
        y: typeof value.y === "number" && Number.isFinite(value.y) ? value.y : null,
        ...(topFrame ? {} : { readyState: document.readyState, height: document.documentElement?.scrollHeight ?? 0, viewport: window.innerHeight, currentY: window.scrollY }) });
    });
    if (!topFrame) {
      window.addEventListener("scroll", () => report({ kind: "child-scroll", x: window.scrollX, y: window.scrollY }), { passive: true });
      for (const kind of ["focus", "blur"] as const) window.addEventListener(kind, event => report({ kind: `child-${kind}`, y: window.scrollY, trusted: event.isTrusted }), { capture: true, passive: true });
      document.addEventListener("DOMContentLoaded", () => report({ kind: "child-dom-content-loaded", height: document.documentElement?.scrollHeight ?? 0, viewport: window.innerHeight, currentY: window.scrollY }));
      window.addEventListener("load", () => report({ kind: "child-load", height: document.documentElement?.scrollHeight ?? 0, viewport: window.innerHeight, currentY: window.scrollY }));
    }
  });
  const fixture = await createPreviewFixture();
  const suffix = `${info.workerIndex}-${Date.now().toString(36)}`;
  const marker = `PREVIEW_PRIVATE_${suffix}`;
  let targetName = `Preview target ${suffix}`;
  const otherName = `Preview other ${suffix}`;
  const fileName = "preview.html";
  const otherFileName = "other.html";
  const path = join(fixture.directory, fileName);
  const otherPath = join(fixture.directory, otherFileName);
  const tall = (html: string) => html.replace("</body>", '<div style="height:2400px">Scroll fixture</div></body>');
  // Browsers without gzip support still receive raw chunks, including UTF-8 spanning two replies.
  await page.addInitScript(() => Object.defineProperty(globalThis, "DecompressionStream", { value: undefined }));
  const first = tall(previewHtml(marker, 1, true));
  const second = tall(previewHtml(marker, 2, true));
  expect(Buffer.byteLength(first)).toBeGreaterThan(98_304);
  expect(Buffer.byteLength(first)).toBe(Buffer.byteLength(second));
  let prohibitedRequests = 0;
  const externalHeaders: Record<string, string>[] = [];
  await context.route("https://preview.example.test/**", async route => {
    externalHeaders.push(route.request().headers());
    await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><h1>External preview destination</h1>" });
  });
  await context.route(`${UI_BASE_URL}/__e2e-preview-probe/**`, async (route) => {
    prohibitedRequests++;
    await route.fulfill({ status: 200, contentType: "text/plain", body: "intercepted forbidden preview request" });
  });
  const transport = await observePreviewTransport(page);
  const broker = await controlBroker(page);
  transport.markers.add(marker); transport.markers.add(path); transport.markers.add('"previewSource"');
  try {
    await atomicHtml(path, first);
    await atomicHtml(otherPath, previewHtml(`OTHER_${suffix}`, 1));
    const target = await fixture.create(targetName);
    const other = await fixture.create(otherName);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, targetName);
    await expect(separator(page)).toHaveCount(0);
    await runMarkerInTerminal(page, `TERMINAL_BEFORE_${suffix}`);
    await page.locator(".xterm").evaluate((element, value) => element.setAttribute("data-preview-fixture-terminal", value), suffix);

    const registration = await fixture.register(target, fileName);
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 1`, exact: true })).toBeVisible();
    await expect(iframe(page, fileName)).toHaveAttribute("sandbox", "allow-scripts");
    await expect(iframe(page, fileName)).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(await documentFrame(page, fileName).locator("#unicode").evaluate((element) => element.textContent?.endsWith("😀 boundary ✓"))).toBe(true);
    expect(await documentFrame(page, fileName).locator("#data-image").evaluate((element) => element instanceof HTMLImageElement && element.complete && element.naturalWidth === 2)).toBe(true);
    await expect(documentFrame(page, fileName).locator("#security")).toHaveAttribute("data-parent", "blocked");
    await expect(documentFrame(page, fileName).locator("#security")).toHaveAttribute("data-storage", "blocked");
    await expect(documentFrame(page, fileName).locator("#security")).toHaveAttribute("data-fetch", "blocked");
    expect(await page.locator("body").getAttribute("data-preview-escaped")).toBeNull();
    expect(prohibitedRequests).toBe(0);
    await expect.poll(() => transport.reads.filter((entry) => entry.previewId === registration && entry.state === "chunk" && entry.transport === "workspace").length).toBeGreaterThan(1);
    expect(transport.leaked).toBe(false);

    const count = documentFrame(page, fileName).getByRole("button", { name: /^Count:/ });
    await count.click(); await expect(count).toHaveText("Count: 1");
    await iframe(page, fileName).evaluate((element, value) => element.setAttribute("data-preview-node", value), suffix);
    const originalUrl = page.url();
    for (const linkId of ["external-link", "dynamic-link"]) {
      await documentFrame(page, fileName).locator(`#${linkId}`).click();
      // The sandbox cannot open windows; the parent asks the user to confirm.
      const prompt = page.getByRole("dialog", { name: "Open external link" });
      await expect(prompt).toBeVisible();
      await expect(prompt).toContainText("preview.example.test");
      const paneBox = await previewRegion(page).boundingBox();
      const dialogBox = await prompt.boundingBox();
      expect(paneBox).not.toBeNull(); expect(dialogBox).not.toBeNull();
      // The confirmation must stay inside the preview pane so the destination
      // and the Open/Cancel actions are both visible.
      expect(dialogBox!.y).toBeGreaterThanOrEqual(paneBox!.y - 1);
      expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(paneBox!.y + paneBox!.height + 1);
      await expect(prompt.getByRole("button", { name: "Open", exact: true })).toBeVisible();
      const popupPromise = context.waitForEvent("page");
      await clickOverPreview(prompt.getByRole("button", { name: "Open", exact: true }));
      const popup = await popupPromise;
      await expect(popup.getByRole("heading", { name: "External preview destination" })).toBeVisible();
      expect(new URL(popup.url()).hostname).toBe("preview.example.test");
      expect(await popup.evaluate(() => window.opener)).toBeNull();
      await popup.close();
      await expect(prompt).toHaveCount(0);
      expect(page.url()).toBe(originalUrl);
      await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
      await expect(count).toHaveText("Count: 1");
    }
    {
      // A very long but allowed URL must not push the scheme/host out of the
      // pane: the destination scrolls inside the bounded dialog and Open stays
      // reachable. Cancel here so no external request is made.
      await documentFrame(page, fileName).locator("#long-link").click();
      const longPrompt = page.getByRole("dialog", { name: "Open external link" });
      await expect(longPrompt).toBeVisible();
      await expect(longPrompt).toContainText("preview.example.test");
      const paneBox = await previewRegion(page).boundingBox();
      const dialogBox = await longPrompt.boundingBox();
      expect(paneBox).not.toBeNull(); expect(dialogBox).not.toBeNull();
      expect(dialogBox!.y).toBeGreaterThanOrEqual(paneBox!.y - 1);
      expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(paneBox!.y + paneBox!.height + 1);
      const openButton = longPrompt.getByRole("button", { name: "Open", exact: true });
      await expect(openButton).toBeVisible();
      const openBox = await openButton.boundingBox();
      expect(openBox!.y + openBox!.height).toBeLessThanOrEqual(paneBox!.y + paneBox!.height + 1);
      await clickOverPreview(longPrompt.getByRole("button", { name: "Cancel" }));
      await expect(longPrompt).toHaveCount(0);
    }
    expect(externalHeaders).toHaveLength(2);
    // The other page is not told where the person came from. WebKit names an empty address then, Chromium none.
    for (const headers of externalHeaders) expect(headers.referer ?? "").toBe("");
    for (const linkId of ["relative-link", "javascript-link", "data-link", "file-link"]) {
      await documentFrame(page, fileName).locator(`#${linkId}`).click();
      expect(page.url()).toBe(originalUrl);
      await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
      await expect(count).toHaveText("Count: 1");
    }
    expect(await documentFrame(page, fileName).locator("body").getAttribute("data-preview-javascript")).toBeNull();
    await documentFrame(page, fileName).locator("#hash-link").click();
    await expect.poll(() => inPreviewFrame(page, fileName, body => body.ownerDocument.location.hash, null)).toBe("#inside");
    await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
    await expect(count).toHaveText("Count: 1");
    await iframe(page, fileName).evaluate((element, value) => {
      element.setAttribute("data-preview-node", value);
      // Test-local observation catches a transient hide/removal even if it
      // resolves before Playwright's next assertion.
      const observer = new MutationObserver(records => {
        const removed = records.some(record => Array.from(record.removedNodes).some(node => node === element || node.contains(element)));
        const blocked = records.some(record => Array.from(record.addedNodes).some(node => /Checking preview access|Reconnect to load preview/.test(node.textContent ?? "")));
        if (removed || blocked || getComputedStyle(element).visibility === "hidden") element.setAttribute("data-preview-interrupted", "true");
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "hidden", "class"] });
    }, suffix);
    await expectTerminalPath(page, "Direct connection");
    const unchangedCount = () => transport.reads.filter(entry => entry.previewId === registration && entry.state === "unchanged").length;
    try {
      await broker.disconnect();
      const before = unchangedCount();
      await expect.poll(unchangedCount, { timeout: UNCHANGED_ANSWER_MS }).toBeGreaterThan(before);
      await expectTerminalPath(page, "Direct connection");
      await expect(iframe(page, fileName)).toBeVisible();
      await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
      await expect(count).toHaveText("Count: 1");
    } finally {
      await broker.reconnect();
    }
    const afterOutage = unchangedCount();
    await expect.poll(unchangedCount, { timeout: UNCHANGED_ANSWER_MS }).toBeGreaterThan(afterOutage);
    await expect(iframe(page, fileName)).not.toHaveAttribute("data-preview-interrupted", "true");
    await expect(previewRegion(page)).not.toContainText(/Checking preview access|Reconnect to load preview/);
    await expect(count).toHaveText("Count: 1");

    await expect(separator(page)).toBeVisible();
    const mainBox = await page.locator("main").boundingBox();
    const previewBox = await previewRegion(page).boundingBox();
    const splitBox = await separator(page).boundingBox();
    expect(mainBox && previewBox && splitBox).toBeTruthy();
    if (!mainBox || !previewBox || !splitBox) throw new Error("Preview split geometry unavailable");
    expect(splitBox.x).toBeLessThan(previewBox.x + 1);
    expect(splitBox.x - mainBox.x).toBeGreaterThanOrEqual(239);
    expect(previewBox.width).toBeGreaterThanOrEqual(239);
    expect(Math.abs((splitBox.x - mainBox.x) / (splitBox.x - mainBox.x + previewBox.width) - 0.5)).toBeLessThan(0.03);
    await separator(page).focus();
    const initialRatio = Number(await separator(page).getAttribute("aria-valuenow"));
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => Number(await separator(page).getAttribute("aria-valuenow"))).toBeGreaterThan(initialRatio);
    await page.keyboard.press("Home");
    expect(Number(await separator(page).getAttribute("aria-valuenow"))).toBeCloseTo(Number(await separator(page).getAttribute("aria-valuemin")), 1);
    const drag = await separator(page).boundingBox();
    if (!drag) throw new Error("Preview drag target unavailable");
    const beforeDrag = Number(await separator(page).getAttribute("aria-valuenow"));
    await page.mouse.move(drag.x + drag.width / 2, drag.y + 60);
    await page.mouse.down();
    try { await page.mouse.move(drag.x + 100, drag.y + 60, { steps: 5 }); }
    finally { await page.mouse.up(); }
    await expect.poll(async () => Number(await separator(page).getAttribute("aria-valuenow"))).toBeGreaterThan(beforeDrag);
    const savedRatio = await separator(page).getAttribute("aria-valuenow");
    if (savedRatio === null) throw new Error("Preview split ratio unavailable");
    const expand = page.getByRole("button", { name: "Expand preview", exact: true });
    await expand.click();
    await expect(page.getByRole("button", { name: "Collapse preview", exact: true })).toBeFocused();
    await expect(separator(page)).toHaveCount(0);
    await expect(page.locator("#dashboard-sidebar")).toBeVisible();
    const expandedMain = await page.locator("main").boundingBox();
    const expandedPreview = await previewRegion(page).boundingBox();
    if (!expandedMain || !expandedPreview) throw new Error("Expanded preview geometry unavailable");
    expect(Math.abs(expandedPreview.x - expandedMain.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(expandedPreview.width - expandedMain.width)).toBeLessThanOrEqual(2);
    await clickOverPreview(page.getByRole("button", { name: "Open conversation", exact: true }));
    // The preview is expanded (the Collapse button was asserted focused just
    // above) and the conversation is open. The link confirmation must paint
    // above the chat: Open/Cancel visible and clickable, and Escape must dismiss
    // only the confirmation without collapsing the preview.
    await expect(page.locator("#preview-conversation")).toBeVisible();
    await documentFrame(page, fileName).locator("#external-link").click();
    const chatPrompt = page.getByRole("dialog", { name: "Open external link" });
    await expect(chatPrompt).toBeVisible();
    await expect(chatPrompt.getByRole("button", { name: "Open", exact: true })).toBeVisible();
    const chatCancel = chatPrompt.getByRole("button", { name: "Cancel", exact: true });
    await expect(chatCancel).toBeVisible();
    // A plain pointer click fails if the conversation overlay intercepts it.
    await clickOverPreview(chatCancel);
    await expect(chatPrompt).toHaveCount(0);
    await documentFrame(page, fileName).locator("#external-link").click();
    await expect(chatPrompt).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(chatPrompt).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Collapse preview", exact: true })).toBeVisible();
    await expect(page.locator("#preview-conversation")).toBeVisible();
    // An unsolicited iframe message must not arm the affirmative action: with
    // the chat focused, an injected link request must not open a popup on Enter.
    await page.getByRole("textbox", { name: "Message the agent" }).focus();
    await documentFrame(page, fileName).locator("body").evaluate(() => {
      window.parent.postMessage({ channel: "ftown-preview-link-v1", kind: "open-link", url: "https://preview.example.test/unsolicited" }, "*");
    });
    const injectedPrompt = page.getByRole("dialog", { name: "Open external link" });
    await expect(injectedPrompt).toBeVisible();
    await expect(injectedPrompt.getByRole("button", { name: "Open", exact: true })).not.toBeFocused();
    const noPopup = context.waitForEvent("page", { timeout: 500 }).catch(() => null);
    await page.keyboard.press("Enter");
    expect(await noPopup).toBeNull();
    await clickOverPreview(injectedPrompt.getByRole("button", { name: "Cancel", exact: true }));
    await expect(injectedPrompt).toHaveCount(0);
    await page.getByRole("textbox", { name: "Message the agent" }).fill("Draft survives preview refresh");
    await screenshot(page, info, "preview-expanded-conversation");
    await clickOverPreview(page.getByRole("button", { name: "Collapse conversation", exact: true }));
    await screenshot(page, info, "preview-expanded");
    await expect(page.locator(`.xterm[data-preview-fixture-terminal="${suffix}"]`)).toHaveCount(1);
    await expect(page.locator(".xterm")).not.toBeVisible();
    await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
    await expect(count).toHaveText("Count: 1");
    await page.getByRole("button", { name: "Collapse preview", exact: true }).click();
    await expect(separator(page)).toHaveAttribute("aria-valuenow", savedRatio);
    await expect(page.locator(".xterm")).toBeVisible();
    await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
    await expect(count).toHaveText("Count: 1");
    recordScroll({ kind: "test-scroll-request", time: Date.now() });
    await documentFrame(page, fileName).locator("body").evaluate(element => element.ownerDocument.defaultView!.scrollTo(0, 600));
    await expect.poll(() => previewScrollY(page, fileName)).toBeGreaterThan(500);
    await separator(page).focus();
    recordScroll({ kind: "test-after-focus", time: Date.now() });
    recordScroll({ kind: "test-update-request", time: Date.now() });
    await atomicHtml(path, second);
    recordScroll({ kind: "test-update-complete", time: Date.now() });
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 2`, exact: true })).toHaveCount(1);
    await expect.poll(() => previewScrollY(page, fileName)).toBeGreaterThan(500);
    await expect(documentFrame(page, fileName).getByRole("button", { name: "Count: 0", exact: true })).toHaveCount(1);
    await expect(separator(page)).toBeFocused();
    await noHorizontalOverflow(page);
    await screenshot(page, info, "preview-desktop");
    await page.getByRole("button", { name: "Expand preview", exact: true }).click();
    await clickOverPreview(page.getByRole("button", { name: "Open conversation", exact: true }));
    await expect(page.getByRole("textbox", { name: "Message the agent" })).toHaveValue("Draft survives preview refresh");
    await clickOverPreview(page.getByRole("button", { name: "Collapse conversation", exact: true }));
    await page.getByRole("button", { name: "Collapse preview", exact: true }).click();

    await documentFrame(page, fileName).getByRole("button", { name: "Count: 0", exact: true }).click();
    await documentFrame(page, fileName).locator("body").evaluate(element => element.ownerDocument.defaultView!.scrollTo(0, 600));
    await expect.poll(() => previewScrollY(page, fileName)).toBeGreaterThan(500);
    await page.getByRole("button", { name: "Refresh preview", exact: true }).click();
    await expect(documentFrame(page, fileName).getByRole("button", { name: "Count: 0", exact: true })).toHaveCount(1);
    await expect.poll(() => previewScrollY(page, fileName)).toBeGreaterThan(500);
    await atomicHtml(path, previewHtml(marker, 2, true));
    await expect.poll(() => previewScrollY(page, fileName)).toBeLessThan(600);
    await page.getByRole("button", { name: "Close preview", exact: true }).click();
    await expect(iframe(page, fileName)).not.toBeVisible();
    await atomicHtml(path, previewHtml(marker, 3, true));
    targetName += " closed";
    expect((await bridgeApiFetch("PATCH", `/api/sessions/${target}`, { body: { name: targetName } })).status).toBe(200);
    await expect(page.getByText(targetName, { exact: true }).first()).toBeVisible();
    await expect(iframe(page, fileName)).not.toBeVisible();
    const registered = await bridgeApiFetch("GET", `/api/sessions/${target}`);
    {
      const preview = sessionRecord(registered.body).preview as { id: string; files: Array<{ id: string; fileName: string; kind: string }> };
      expect(preview.id).toBe(registration);
      expect(preview.files).toHaveLength(1);
      expect(preview.files[0].fileName).toBe(fileName);
      expect(preview.files[0].kind).toBe("html");
    }
    assertSanitized(registered.body, path);
    await page.getByRole("button", { name: "Open preview", exact: true }).click();
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 3`, exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close preview", exact: true }).click();
    await expect(iframe(page, fileName)).not.toBeVisible();
    const replacement = await fixture.register(target, fileName);
    expect(replacement).not.toBe(registration);
    // A new registration id changes the preview revision key, so a previously closed preview shows again.
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 3`, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Close preview", exact: true })).toBeVisible();

    await fixture.register(other, otherFileName);
    await selectSession(page, otherName);
    await expect(documentFrame(page, otherFileName).getByRole("heading", { name: `OTHER_${suffix} version 1`, exact: true })).toBeVisible();
    expect(await documentFrame(page, otherFileName).locator("body").evaluate(element => element.ownerDocument.defaultView!.scrollY)).toBe(0);
    await page.getByRole("button", { name: "Close preview", exact: true }).click();
    await selectSession(page, targetName);
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 3`, exact: true })).toBeVisible();
    await selectSession(page, otherName);
    await expect(iframe(page, otherFileName)).not.toBeVisible();
    await selectSession(page, targetName);
    await unlink(path);
    await expect(previewRegion(page)).toContainText(`${fileName} is missing`);
    await expect(iframe(page, fileName)).not.toBeVisible();
    await atomicHtml(path, previewHtml(marker, 4, true));
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 4`, exact: true })).toBeVisible();
    await expect(page.locator(`.xterm[data-preview-fixture-terminal="${suffix}"]`)).toHaveCount(1);
    await runMarkerInTerminal(page, `TERMINAL_AFTER_${suffix}`);

    const outside = join(fixture.outside, "outside.html");
    await writeFile(outside, "<!doctype html><p>outside fixture</p>");
    await symlink(outside, join(fixture.directory, "linked.html"));
    await writeFile(join(fixture.directory, "oversized.html"), "x".repeat(8 * 1024 * 1024 + 1));
    for (const invalid of ["../outside/outside.html", "linked.html", "oversized.html"]) {
      const rejected = await fixture.cli(target, ["preview", invalid]);
      expect(rejected.code).not.toBe(0);
      expect(rejected.stdout.includes(outside) || rejected.stderr.includes(outside)).toBe(false);
    }
    {
      const preview = sessionRecord((await bridgeApiFetch("GET", `/api/sessions/${target}`)).body).preview as { id: string; files: Array<{ id: string; fileName: string; kind: string }> };
      expect(preview.id).toBe(replacement);
      expect(preview.files).toHaveLength(1);
      expect(preview.files[0].fileName).toBe(fileName);
      expect(preview.files[0].kind).toBe("html");
    }

    // Reopen through the workspace picker. The bridge serves the current
    // revision after the previous dashboard document and its iframe are gone.
    const readsBefore = transport.reads.filter(entry => entry.previewId === replacement).length;
    await reconnectDashboard(page);
    await selectSession(page, targetName);
    await expect(documentFrame(page, fileName).getByRole("heading", { name: `${marker} version 4`, exact: true })).toBeVisible();
    await expect.poll(() => transport.reads.filter((entry) => entry.previewId === replacement).length).toBeGreaterThan(readsBefore);
    expect(transport.leaked).toBe(false);
    await selectSession(page, otherName);
    const clear = await fixture.cli(other, ["preview", "--clear"]);
    expect(clear.code).toBe(0);
    assertSanitized(JSON.parse(clear.stdout), otherPath);
    await expect(iframe(page, otherFileName)).not.toBeVisible();
    expect(sessionRecord((await bridgeApiFetch("GET", `/api/sessions/${other}`)).body).preview).toBeUndefined();
    await selectSession(page, targetName);
    expect((await bridgeApiFetch("DELETE", `/api/sessions/${target}`)).status).toBe(200);
    await expect(iframe(page, fileName)).not.toBeVisible();
    const archive = await bridgeApiFetch("GET", "/api/archive");
    expect(archive.status).toBe(200);
    expect(JSON.stringify(archive.body).includes(target)).toBe(true);
    assertSanitized(archive.body, path);
    expect(prohibitedRequests).toBe(0);
    await info.attach("preview-scroll-timeline", { body: Buffer.from(JSON.stringify(scrollTrace, null, 2)), contentType: "application/json" });
  } catch (error) {
    try { await info.attach("preview-scroll-timeline", { body: Buffer.from(JSON.stringify(scrollTrace, null, 2)), contentType: "application/json" }); } catch { /* Preserve the original test failure. */ }
    throw error;
  } finally {
    try { if (cpuSession) { await cpuSession.send("Emulation.setCPUThrottlingRate", { rate: 1 }); await cpuSession.detach(); } }
    finally { await fixture.cleanup(); }
  }
});

test("multi-file preview with markdown selector and cross-file links", async ({ page, context }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await createPreviewFixture();
  const suffix = `${info.workerIndex}-${Date.now().toString(36)}`;
  const marker = `MULTI_${suffix}`;
  const name = `Multi preview ${suffix}`;
  const aName = "a.html";
  const mdName = "notes.md";
  const cName = "c.html";
  const aPath = join(fixture.directory, aName);
  const mdPath = join(fixture.directory, mdName);
  const cPath = join(fixture.directory, cName);

  let prohibitedRequests = 0;
  await context.route(`${UI_BASE_URL}/__e2e-preview-probe/**`, async route => {
    prohibitedRequests++;
    await route.fulfill({ status: 200, contentType: "text/plain", body: "forbidden" });
  });

  const transport = await observePreviewTransport(page);
  transport.markers.add(marker);
  transport.markers.add(aPath);
  transport.markers.add(mdPath);
  transport.markers.add(cPath);
  transport.markers.add('"previewSource"');

  try {
    // An inline results table and its base64 attachment take multiple chunks even after gzip.
    const payload = "model,task,score\n".repeat(65_536) + randomBytes(128 * 1024).toString("base64");
    const report = (version: number) => previewSimpleHtml(marker, version).replace("</body>", `<script type="text/plain">${payload}</script></body>`);
    await atomicHtml(aPath, report(1));
    await atomicHtml(mdPath, previewMarkdown(marker));
    await atomicHtml(cPath, previewSimpleHtml(`${marker} C`, 1));

    const sessionId = await fixture.create(name);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, name);

    // Register a.html + notes.md with REAL CLI (two paths, replace)
    const initial = await fixture.cli(sessionId, ["preview", aName, mdName]);
    expect(initial.code).toBe(0);
    const initialBody: unknown = JSON.parse(initial.stdout);
    assertSanitized(initialBody, aPath);
    assertSanitized(initialBody, mdPath);
    const preview = sessionRecord(initialBody).preview as { id: string; files: Array<{ fileName: string; kind: string }> };
    expect(preview.files).toHaveLength(2);
    expect(preview.files[0].fileName).toBe(aName);
    expect(preview.files[1].fileName).toBe(mdName);
    expect(preview.files[0].kind).toBe("html");
    expect(preview.files[1].kind).toBe("markdown");

    const tablist = page.getByRole("tablist", { name: "Preview file" });
    await expect(tablist).toBeVisible({ timeout: 15_000 });
    await expect(tablist.getByRole("tab")).toHaveCount(2);
    await expect(page.getByRole("tab", { name: aName })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toHaveAttribute("sandbox", "allow-scripts");
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect.poll(() => inPreviewFrame(page, aName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, marker)).toBe("ok");

    await expect.poll(() => transport.reads.some(entry => entry.previewId === preview.id && entry.encoding === "gzip" && (entry.offset ?? 0) > 0)).toBe(true);
    await atomicHtml(aPath, report(2));
    await expect(documentFrame(page, aName).getByRole("heading", { name: marker + " version 2", exact: true })).toBeVisible();

    // Switch to markdown file via selector
    await page.getByRole("tab", { name: mdName }).click();
    await expect(page.getByRole("tab", { name: mdName })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: aName })).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(`iframe[title="Preview: ${mdName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`iframe[title="Preview: ${mdName}"]`)).toHaveAttribute("sandbox", "allow-scripts");
    await expect(page.locator(`iframe[title="Preview: ${mdName}"]`)).toHaveAttribute("referrerpolicy", "no-referrer");

    // Assert heading + table cell INSIDE sandboxed frame via inPreviewFrame
    await expect.poll(() => inPreviewFrame(page, mdName, (body, expected) => {
      const h1 = body.querySelector("h1")?.textContent ?? "";
      return h1.includes("Notes") && h1.includes(expected) ? "heading" : null;
    }, null, marker)).toBe("heading");
    await expect.poll(() => inPreviewFrame(page, mdName, (body, expected) => {
      const cells = Array.from(body.querySelectorAll("table td")).map(td => td.textContent ?? "");
      return cells.some(c => c.includes(expected)) ? "cell" : null;
    }, null, `${marker}-cell`)).toBe("cell");

    // Click relative link from markdown to a.html and see selection switch
    await clickPreviewLinkAndExpectSelected(page, mdName, "a.html", aName);
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, aName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, marker)).toBe("ok");

    // --add third file and see it selected
    const addRes = await fixture.cli(sessionId, ["preview", "--add", cName]);
    expect(addRes.code).toBe(0);
    assertSanitized(JSON.parse(addRes.stdout), cPath);
    await expect(page.getByRole("tab", { name: cName })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await expect(page.locator(`iframe[title="Preview: ${cName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect(tablist.getByRole("tab")).toHaveCount(3);

    // --remove back to one file and selector disappears
    const removeRes = await fixture.cli(sessionId, ["preview", "--remove", mdName, cName]);
    expect(removeRes.code).toBe(0);
    await expect(page.getByRole("tablist", { name: "Preview file" })).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator(".session-preview-filename")).toHaveText(aName);
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toBeVisible();

    expect(prohibitedRequests).toBe(0);
    expect(transport.leaked).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

test("a site directory renders local assets, refreshes edited scripts and links its pages", async ({ page }, info) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await createPreviewFixture();
  const name = `Site preview ${info.workerIndex}-${Date.now().toString(36)}`;
  const site = join(fixture.directory, "dist");
  const assets = join(site, "assets");
  try {
    await mkdir(assets, { recursive: true });
    await mkdir(join(site, "guide"));
    await Promise.all([
      writeFile(join(site, "index.html"), '<link rel="stylesheet" href="./assets/theme.css"><h1>Loading</h1><img alt="Site icon" src="./assets/icon.png"><a href="guide/index.html">Guide</a><script type="module" src="./assets/app.js"></script>'),
      writeFile(join(site, "guide", "index.html"), '<h1>Guide</h1><a href="../index.html">Home</a>'),
      writeFile(join(assets, "theme.css"), "h1 { color: rgb(12, 34, 56) }"),
      writeFile(join(assets, "app.js"), "import { title } from './title.js'; document.querySelector('h1').textContent = title"),
      writeFile(join(assets, "title.js"), "export const title = 'Site ready'"),
      writeFile(join(assets, "icon.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgLpEDAAETAJZBI38+AAAAAElFTkSuQmCC", "base64")),
    ]);
    const sessionId = await fixture.create(name);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, name);
    const registration = await fixture.cli(sessionId, ["preview", "./dist"]);
    expect(registration.code, registration.stderr).toBe(0);

    const tabs = page.getByRole("tablist", { name: "Preview file" });
    await expect(tabs.getByRole("tab")).toHaveCount(2);
    await tabs.getByRole("tab", { name: "index.html", exact: true }).click();
    const heading = documentFrame(page, "index.html").getByRole("heading");
    await expect(heading).toHaveText("Site ready");
    await expect(heading).toHaveCSS("color", "rgb(12, 34, 56)");
    await expect.poll(() => inPreviewFrame(page, "index.html", body => body.querySelector("img")?.naturalWidth, null)).toBe(1);

    await atomicHtml(join(assets, "title.js"), "export const title = 'Script updated'");
    await expect(heading).toHaveText("Script updated");
    await clickPreviewLinkAndExpectSelected(page, "index.html", "guide/index.html", "guide/index.html");
    await expect(documentFrame(page, "guide/index.html").getByRole("heading")).toHaveText("Guide");
    await clickPreviewLinkAndExpectSelected(page, "guide/index.html", "../index.html", "index.html");
    await expect(heading).toHaveText("Script updated");
  } finally {
    await fixture.cleanup();
  }
});

test("a small page comes by itself, a large one asks and is loaded on a press", async ({ page }, info) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await createPreviewFixture();
  const name = `Large preview ${info.workerIndex}-${Date.now().toString(36)}`;
  // Random text, so that it stays large when it is compressed.
  const large = (title: string) => `<h1>${title}</h1><!--${randomBytes(1.5 * 1024 * 1024).toString("base64")}-->`;
  const small = join(fixture.directory, "small.html");
  try {
    await writeFile(small, "<h1>Small</h1>");
    await writeFile(join(fixture.directory, "large.html"), large("Large"));
    const sessionId = await fixture.create(name);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, name);
    const registration = await fixture.cli(sessionId, ["preview", "./small.html", "./large.html"]);
    expect(registration.code, registration.stderr).toBe(0);

    const heading = documentFrame(page, "small.html").getByRole("heading");
    const load = previewRegion(page).getByRole("button", { name: "Load", exact: true });
    await expect(heading).toHaveText("Small");
    await atomicHtml(small, large("Grown"));
    await expect(previewRegion(page).getByText(/^New version, 1\.\d MB\./)).toBeVisible();
    await expect(heading).toHaveText("Small");
    await load.click();
    await expect(heading).toHaveText("Grown");
    await expect(load).toHaveCount(0);

    await page.getByRole("tablist", { name: "Preview file" }).getByRole("tab", { name: "large.html", exact: true }).click();
    await expect(previewRegion(page).getByText(/^This page is 1\.\d MB\.$/)).toBeVisible();
    await expect(iframe(page, "large.html")).toHaveCount(0);
    await screenshot(page, info, "large-page-asks");
    await load.click();
    await expect(documentFrame(page, "large.html").getByRole("heading")).toHaveText("Large");

    // Refused as a whole: what was registered stays in view.
    await writeFile(join(fixture.directory, "film.html"), `<img src="data:image/webp;base64,${randomBytes(1.2 * 1024 * 1024).toString("base64")}">`);
    const refused = await fixture.cli(sessionId, ["preview", "./film.html"]);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain("film.html, line 1: embedded picture 1.2 MB, at most 1 MB.");
    await expect(documentFrame(page, "large.html").getByRole("heading")).toHaveText("Large");
  } finally {
    await fixture.cleanup();
  }
});

test("six or more files use a native select to switch the preview", async ({ page, context }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await createPreviewFixture();
  const suffix = `${info.workerIndex}-${Date.now().toString(36)}`;
  const marker = `SELECT_${suffix}`;
  const name = `Select preview ${suffix}`;
  const htmlFiles = ["one.html", "two.html", "three.html", "four.html", "five.html"];
  const mdName = "notes.md";
  const files = [...htmlFiles, mdName];

  let prohibitedRequests = 0;
  await context.route(`${UI_BASE_URL}/__e2e-preview-probe/**`, async route => {
    prohibitedRequests++;
    await route.fulfill({ status: 200, contentType: "text/plain", body: "forbidden" });
  });
  const transport = await observePreviewTransport(page);
  transport.markers.add(marker);
  transport.markers.add('"previewSource"');
  for (const file of files) transport.markers.add(join(fixture.directory, file));

  try {
    for (const [index, file] of htmlFiles.entries()) {
      await atomicHtml(join(fixture.directory, file), previewSimpleHtml(marker, index + 1));
    }
    await atomicHtml(join(fixture.directory, mdName), previewMarkdown(marker));
    const sessionId = await fixture.create(name);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, name);

    await fixture.registerMultiple(sessionId, files);

    const select = page.getByRole("combobox", { name: "Preview file" });
    await expect(select).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("tablist", { name: "Preview file" })).toHaveCount(0);
    await expect(select).toHaveValue("one.html");
    await expect(page.locator('iframe[title="Preview: one.html"]')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, "one.html", (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} version 1`)).toBe("ok");

    await select.selectOption("three.html");
    await expect(select).toHaveValue("three.html");
    await expect(page.locator('iframe[title="Preview: three.html"]')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, "three.html", (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} version 3`)).toBe("ok");

    await select.selectOption(mdName);
    await expect(select).toHaveValue(mdName);
    await expect(page.locator(`iframe[title="Preview: ${mdName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, mdName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} Notes`)).toBe("ok");

    expect(prohibitedRequests).toBe(0);
    expect(transport.leaked).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

test("a deleted sibling shows a named error while the other file still renders", async ({ page, context }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await createPreviewFixture();
  const suffix = `${info.workerIndex}-${Date.now().toString(36)}`;
  const marker = `MISSING_${suffix}`;
  const name = `Missing preview ${suffix}`;
  const aName = "a.html";
  const mdName = "notes.md";
  const aPath = join(fixture.directory, aName);
  const mdPath = join(fixture.directory, mdName);

  let prohibitedRequests = 0;
  await context.route(`${UI_BASE_URL}/__e2e-preview-probe/**`, async route => {
    prohibitedRequests++;
    await route.fulfill({ status: 200, contentType: "text/plain", body: "forbidden" });
  });
  const transport = await observePreviewTransport(page);
  transport.markers.add(marker);
  transport.markers.add(aPath);
  transport.markers.add(mdPath);
  transport.markers.add('"previewSource"');

  try {
    await atomicHtml(aPath, previewSimpleHtml(marker, 1));
    await atomicHtml(mdPath, previewMarkdown(marker));
    const sessionId = await fixture.create(name);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, name);

    const registered = await fixture.cli(sessionId, ["preview", aName, mdName]);
    expect(registered.code).toBe(0);
    assertSanitized(JSON.parse(registered.stdout), aPath);
    assertSanitized(JSON.parse(registered.stdout), mdPath);

    await page.getByRole("tab", { name: mdName }).click();
    await expect(page.getByRole("tab", { name: mdName })).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => inPreviewFrame(page, mdName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} Notes`)).toBe("ok");

    await unlink(mdPath);
    await expect(previewRegion(page)).toContainText(`${mdName} is missing`, { timeout: 15_000 });
    await expect(iframe(page, mdName)).not.toBeVisible();

    await page.getByRole("tab", { name: aName }).click();
    await expect(page.getByRole("tab", { name: aName })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, aName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} version 1`)).toBe("ok");
    await expect(previewRegion(page)).not.toContainText(`${mdName} is missing`);

    expect(prohibitedRequests).toBe(0);
    expect(transport.leaked).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

test("a file name containing '<' registers and cross-file links still switch", async ({ page, context }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await createPreviewFixture();
  const suffix = `${info.workerIndex}-${Date.now().toString(36)}`;
  const marker = `WEIRD_${suffix}`;
  const name = `Weird preview ${suffix}`;
  const aName = "a.html";
  const weirdName = "weird<script>.md";
  const aPath = join(fixture.directory, aName);
  const weirdPath = join(fixture.directory, weirdName);

  let prohibitedRequests = 0;
  await context.route(`${UI_BASE_URL}/__e2e-preview-probe/**`, async route => {
    prohibitedRequests++;
    await route.fulfill({ status: 200, contentType: "text/plain", body: "forbidden" });
  });
  const transport = await observePreviewTransport(page);
  transport.markers.add(marker);
  transport.markers.add(aPath);
  transport.markers.add(weirdPath);
  transport.markers.add('"previewSource"');

  try {
    await atomicHtml(aPath, previewSimpleHtml(marker, 1));
    await atomicHtml(weirdPath, previewMarkdown(marker));
    const sessionId = await fixture.create(name);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    await selectSession(page, name);

    const registered = await fixture.cli(sessionId, ["preview", aName, weirdName]);
    expect(registered.code).toBe(0);
    const body: unknown = JSON.parse(registered.stdout);
    assertSanitized(body, aPath);
    assertSanitized(body, weirdPath);
    const preview = sessionRecord(body).preview as { files: Array<{ fileName: string; kind: string }> };
    expect(preview.files.map(file => file.fileName)).toEqual([aName, weirdName]);
    expect(preview.files[1].kind).toBe("markdown");

    const tablist = page.getByRole("tablist", { name: "Preview file" });
    await expect(tablist).toBeVisible({ timeout: 15_000 });
    await expect(tablist.getByRole("tab")).toHaveCount(2);
    // The angle brackets render as literal tab text, not as markup.
    await expect(page.getByRole("tab", { name: weirdName })).toHaveText(weirdName);
    await page.getByRole("tab", { name: weirdName }).click();
    await expect(page.getByRole("tab", { name: weirdName })).toHaveAttribute("aria-selected", "true");
    await expect(iframe(page, weirdName)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, weirdName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} Notes`)).toBe("ok");

    await clickPreviewLinkAndExpectSelected(page, weirdName, "a.html", aName);
    await expect(page.locator(`iframe[title="Preview: ${aName}"]`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => inPreviewFrame(page, aName, (body, expected) => body.querySelector("h1")?.textContent?.includes(expected) ? "ok" : null, null, `${marker} version 1`)).toBe("ok");

    expect(prohibitedRequests).toBe(0);
    expect(transport.leaked).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

test.describe("mobile preview", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("keeps Workspace navigation, terminal identity and compact pane controls usable", async ({ page }, info) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const fixture = await createPreviewFixture();
    const suffix = `${info.workerIndex}-${Date.now().toString(36)}`;
    const name = `Mobile preview ${suffix}`;
    const fileName = "mobile-preview-with-a-long-file-name-for-truncation.html";
    try {
      await atomicHtml(join(fixture.directory, fileName), previewHtml(`MOBILE_${suffix}`, 1));
      const session = await fixture.create(name);
      await login(page, { face: "classic" });
      await waitForBridgeOnline(page);
      await selectSession(page, name);
      await page.locator(".xterm").evaluate((element, value) => element.setAttribute("data-preview-fixture-terminal", value), suffix);
      await fixture.register(session, fileName);
      const terminalTab = page.getByRole("tab", { name: "Terminal", exact: true });
      const previewTab = page.getByRole("tab", { name: "Preview", exact: true });
      // A page that arrives does not cover the terminal: its tab says that it is new.
      await expect(previewTab).toHaveAccessibleDescription("New preview");
      await expect(terminalTab).toHaveAttribute("aria-selected", "true");
      await previewTab.tap();
      await expect(previewTab).toHaveAttribute("aria-selected", "true");
      await expect(documentFrame(page, fileName).getByRole("heading", { name: `MOBILE_${suffix} version 1`, exact: true })).toBeVisible();
      await expect(separator(page)).not.toBeVisible();
      for (const control of [previewTab, page.getByRole("button", { name: "Refresh preview", exact: true }), page.getByRole("button", { name: "Close preview", exact: true })]) {
        const box = await control.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.width).toBeGreaterThanOrEqual(44);
      }
      await noHorizontalOverflow(page);
      await page.getByRole("button", { name: "Expand preview", exact: true }).click();
      await clickOverPreview(page.getByRole("button", { name: "Open conversation", exact: true }));
      await expect(page.locator("#preview-conversation")).toBeVisible();
      await screenshot(page, info, "preview-mobile-conversation");
      await clickOverPreview(page.getByRole("button", { name: "Collapse conversation", exact: true }));
      await expect(page.locator("#preview-conversation")).toHaveCount(0);
      await page.getByRole("button", { name: "Collapse preview", exact: true }).click();
      await screenshot(page, info, "preview-mobile");
      await iframe(page, fileName).evaluate((element, value) => element.setAttribute("data-preview-node", value), suffix);
      const count = documentFrame(page, fileName).getByRole("button", { name: "Count: 0", exact: true });
      await count.click();
      await terminalTab.click();
      await expect(page.locator(".xterm")).toBeVisible();
      await expect(page.locator(".touch-control-bar")).toBeVisible();
      await previewTab.click();
      await expect(page.locator(".touch-control-bar")).not.toBeVisible();
      await expect(iframe(page, fileName)).toHaveAttribute("data-preview-node", suffix);
      await expect(documentFrame(page, fileName).getByRole("button", { name: "Count: 1", exact: true })).toBeVisible();
      await expect(page.locator(`.xterm[data-preview-fixture-terminal="${suffix}"]`)).toHaveCount(1);
      await page.getByRole("tab", { name: "Workspace", exact: true }).click();
      await expect(page.locator("#dashboard-sidebar")).toBeVisible();
      await selectSession(page, name);
      await previewTab.click();
      await page.setViewportSize({ width: 1024, height: 844 });
      await expect(separator(page)).toBeVisible();
      const sidebar = page.getByRole("separator", { name: "Resize sidebar", exact: true });
      await sidebar.focus(); await page.keyboard.press("End");
      await expect(separator(page)).not.toBeVisible();
      await expect(previewTab).toBeVisible();
      await noHorizontalOverflow(page);
      await screenshot(page, info, "preview-compact-desktop");
    } finally {
      await fixture.cleanup();
    }
  });
  test("on the map: a new page is offered in the bar, opens, and the terminal behind it is the same one", async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const fixture = await createPreviewFixture(), mark = randomBytes(4).toString("hex"), name = `Map preview ${mark}`, fileName = "paper.html";
    try {
      await atomicHtml(join(fixture.directory, fileName), previewSimpleHtml(`Paper ${mark}`, 1));
      const session = await fixture.create(name);
      await login(page, { face: "map" });
      await waitForBridgeOnline(page);
      await openSession(page, name);
      await page.locator(".xterm").evaluate((element, value) => element.setAttribute("data-made", value), mark);
      await fixture.register(session, fileName);
      const bar = page.getByTestId("terminal-header"), document = documentFrame(page, fileName).getByRole("heading", { name: `Paper ${mark}` }).first();
      const offered = bar.getByRole("tab", { name: "Preview, new", exact: true });
      await expect(offered).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".xterm")).toBeVisible();
      await offered.tap();
      await expect(document).toBeVisible({ timeout: 30_000 });
      await noHorizontalOverflow(page);
      await page.getByRole("tab", { name: "Terminal", exact: true }).tap();
      await expect(page.locator(`.xterm[data-made="${mark}"]`)).toBeVisible();
      // The frame itself is asked: WebKit calls the text in a hidden frame visible.
      const frame = page.locator(`iframe[title="Preview: ${fileName}"]`);
      await expect(frame).toBeHidden();
      await expect(frame).toHaveCount(1); // put aside, not thrown away
    } finally {
      await fixture.cleanup();
    }
  });
  test("pinching magnifies only the preview", async ({ page, browserName }, info) => {
    test.skip(browserName !== "chromium", "Two fingers can be played only through Chromium's own protocol (CDP).");
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const fixture = await createPreviewFixture(), suffix = `${info.workerIndex}-${Date.now().toString(36)}`, name = `Pinched preview ${suffix}`, fileName = "pinched-preview.html";
    try {
      await atomicHtml(join(fixture.directory, fileName), previewHtml(`PINCH_${suffix}`, 1));
      const session = await fixture.create(name);
      await login(page, { face: "classic" });
      await waitForBridgeOnline(page);
      await selectSession(page, name);
      await fixture.register(session, fileName);
      await page.getByRole("tab", { name: "Preview", exact: true }).tap();
      const count = documentFrame(page, fileName).getByRole("button", { name: "Count: 0", exact: true });
      await expect(count).toBeVisible();
      const width = () => count.evaluate(element => element.getBoundingClientRect().width);
      const dashboardScale = () => page.evaluate(() => window.visualViewport!.scale);
      const originalWidth = await width();
      const originalScale = await dashboardScale();
      const frame = await iframe(page, fileName).boundingBox();
      if (!frame) throw new Error("The preview iframe must be visible before pinching");
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Input.synthesizePinchGesture", {
          x: frame.x + frame.width / 2,
          y: frame.y + frame.height / 2,
          scaleFactor: 2,
          gestureSourceType: "touch",
        });
      } finally {
        await cdp.detach();
      }
      await expect.poll(width).toBeGreaterThan(originalWidth * 1.5);
      expect(await dashboardScale()).toBe(originalScale);
    } finally {
      await fixture.cleanup();
    }
  });
});
