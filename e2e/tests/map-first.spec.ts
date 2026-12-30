import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { controlBroker, controlDirect, terminalPath, terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The map is the first page: a new person, the change from the page before, and what is typed while the map is on its way. */
const rows = (page: Page) => page.locator(".xterm:visible .xterm-rows");
const bar = (page: Page) => page.getByTestId("terminal-header");
const map = (page: Page) => page.getByRole("region", { name: "Map of your agents" });
const list = (page: Page) => page.getByRole("button", { name: "Create a new session", exact: true });
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const line = (page: Page) => page.getByRole("status").filter({ hasText: "This is your map of all agents." });
/** What the page says at an agent about letters of the page before. Only their number and the time are known. */
const lost = (page: Page) => page.getByText(/^15 characters from .+ did not arrive\.$/);
const names = (...words: string[]) => words.map(word => `${word} ${randomUUID().slice(0, 6)}`);
const unlocked = async (page: Page, there: ReturnType<Page["locator"]>) => {
  const button = page.getByRole("button", { name: "Unlock with passkey", exact: true });
  await expect(button.or(there).first()).toBeVisible({ timeout: 45_000 });
  if (await button.isVisible()) await button.click();
  await expect(there).toBeVisible({ timeout: 45_000 });
};
/** The files of the map, as the page itself names them. */
const mapFiles = async (page: Page) => (await page.locator('meta[name="ftown-workspace-map"]').getAttribute("content"))!.split(" ");
/** What the page has stored as the choice of its account. */
const choice = (page: Page) => page.evaluate(() => Object.entries(localStorage).filter(([key]) => /^ftown:map2:[^:]+$/.test(key)).map(([, word]) => word));

test("a new person gets the map, reads the line once, and finds the other page and the way back", async ({ page }) => {
  test.setTimeout(180_000);
  const [one] = names("First");
  await withShells([one], async () => {
    await loginWorkspace(page, { face: "never chosen", bridge: "writer" });
    await expect(tile(page, one)).toBeVisible({ timeout: 30_000 });
    await expect(line(page)).toBeVisible();
    expect(await choice(page)).toEqual(["default"]);

    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("button", { name: "Classic view" }).click();
    await expect(list(page)).toBeVisible();
    // Today's page stays today's page, and asks for nothing of the map.
    const files = await mapFiles(page), asked: string[] = [];
    expect(files.length).toBeGreaterThan(1);
    page.on("request", request => { if (files.some(file => request.url().includes(file))) asked.push(request.url()); });
    await page.reload();
    await unlocked(page, list(page));
    await expect(map(page)).toHaveCount(0);
    expect(asked).toEqual([]);

    await page.getByRole("button", { name: /^Account: / }).click();
    await page.getByRole("button", { name: "Map view" }).click();
    await expect(tile(page, one)).toBeVisible();
    await page.reload();
    await unlocked(page, map(page));
    await expect(tile(page, one)).toBeVisible();
    await expect(line(page)).toHaveCount(0);
  });
});

test("the change from the page before: the map comes without an open agent, each agent keeps its own line, and nothing is sent", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const broker = await controlBroker(page), [typed, quiet] = names("Typed", "Quiet");
  await withShells([typed, quiet], async () => {
    const ids = await Promise.all([typed, quiet].map(name => waitForSessionId(name)));
    const screen = async (at: number) => JSON.stringify((await bridgeApiFetch("GET", `/api/sessions/${ids[at]}/screen`)).body);
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await page.getByRole("button", { name: new RegExp(typed) }).first().click();
    await terminalRoundTrip(page);
    await page.keyboard.type("echo begun-line");
    await expect.poll(() => screen(0)).toContain("begun-line");
    await broker.disconnect();
    await expect(terminalPath(page, "Encrypted relay")).toBeHidden();
    await page.keyboard.type("-without-a-line");
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("ftown:typed-note:"))), { timeout: 30_000 }).toBe(true);
    // As a release leaves it that knew no word for today's page.
    await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith("ftown:map2:")) localStorage.removeItem(key); });
    await page.goto("about:blank");
    await broker.reconnect();
    await page.goto("/workspace/connect");
    await unlocked(page, map(page));
    await expect(line(page)).toBeVisible();
    await expect(page.locator(".xterm:visible")).toHaveCount(0);

    await tile(page, typed).click();
    await expect(rows(page)).toContainText("begun-line", { timeout: 45_000 });
    await expect(lost(page)).toBeVisible({ timeout: 45_000 });
    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await tile(page, quiet).click();
    await terminalRoundTrip(page);
    await expect(rows(page)).not.toContainText("begun");
    await expect(lost(page).filter({ visible: true })).toHaveCount(0);
    expect(await screen(0)).not.toContain("without-a-line");
    expect(await screen(1)).not.toContain("begun");
  });
});

test("keys that are pressed while the page waits for the map go nowhere", async ({ page }) => {
  test.setTimeout(180_000);
  // The page waits three seconds for the map. How long the machine takes must not decide here: while the map is held, this limit stands still.
  await page.addInitScript(() => {
    const start = window.setTimeout.bind(window), stop = window.clearTimeout.bind(window), held = new Map<number, () => void>();
    let holds = true, last = -1;
    window.addEventListener("e2e-go-on", () => { holds = false; for (const run of held.values()) run(); held.clear(); });
    window.setTimeout = ((run: () => void, after?: number, ...more: unknown[]) => {
      if (!holds || after !== 3_000) return start(run, after, ...more);
      held.set(--last, () => start(run, 0)); return last;
    }) as typeof window.setTimeout;
    window.clearTimeout = id => { if (!held.delete(id as number)) stop(id); };
  });
  const [open] = names("Open");
  await withShells([open], async () => {
    const id = await waitForSessionId(open);
    await loginWorkspace(page, { face: "map", bridge: "writer" });
    await tile(page, open).click();
    await terminalRoundTrip(page);

    const files = await mapFiles(page), held: string[] = [];
    let release = () => {};
    const gate = new Promise<void>(done => { release = done; });
    await page.route(url => files.some(file => url.pathname.endsWith(file)), async route => { held.push(route.request().url()); await gate; await route.continue(); });
    await page.reload();
    const waits = page.getByText("Loading the map…", { exact: true });
    await unlocked(page, waits);
    await page.keyboard.type("echo ghost wnmq/");
    await page.keyboard.press("Enter");
    await expect(waits).toBeVisible();
    expect(held.length).toBeGreaterThan(0);
    release();
    await expect(bar(page).getByRole("button", { name: /^Back to the map/ })).toBeVisible({ timeout: 45_000 });
    await page.evaluate(() => { window.dispatchEvent(new Event("e2e-go-on")); });
    await terminalRoundTrip(page);
    await expect(rows(page)).not.toContainText("ghost");
    expect(JSON.stringify((await bridgeApiFetch("GET", `/api/sessions/${id}/screen`)).body)).not.toContain("ghost");
    await expect(page.locator('dialog[open], [role="dialog"]:visible, [role="menu"]:visible')).toHaveCount(0);
  });
});

test("a map whose files hang holds up nothing: the list comes, a terminal works, and a new person hears no complaint", async ({ page }) => {
  test.setTimeout(180_000);
  const [one] = names("Works");
  await withShells([one], async () => {
    await loginWorkspace(page, { face: "never chosen", bridge: "writer" });
    await expect(tile(page, one)).toBeVisible({ timeout: 30_000 });
    // The next start is again the one of somebody who has never seen the map.
    await page.addInitScript(() => { for (const key of Object.keys(localStorage)) if (key.startsWith("ftown:map2:")) localStorage.removeItem(key); });
    const files = await mapFiles(page), held: string[] = [];
    await page.route(url => files.some(file => url.pathname.endsWith(file)), route => { held.push(route.request().url()); });
    await page.reload();
    await unlocked(page, list(page));
    expect(held).toHaveLength(files.length);
    await expect(map(page)).toHaveCount(0);
    await expect(page.getByText(/The map/)).toHaveCount(0);
    await page.getByRole("button", { name: new RegExp(one) }).first().click();
    await terminalRoundTrip(page);
    expect(await choice(page)).toEqual([]);
  });
});

test("the map's style file alone hangs or fails, at the start and when asked for: it is said, the page works, and the next press brings the map", async ({ page }) => {
  test.setTimeout(240_000);
  await loginWorkspace(page, { face: "map", bridge: "writer" });
  const [styles, ...more] = (await mapFiles(page)).filter(file => file.endsWith(".css"));
  expect(more).toEqual([]);
  const asked = new Set<string>(); page.on("request", request => { const { pathname, search } = new URL(request.url()); if (pathname.endsWith(styles)) asked.add(search); });
  const ending = await page.locator("script[src*='/_next/static/']").first().evaluate(script => new URL((script as HTMLScriptElement).src).search);
  let now: "comes" | "hangs" | "is missing" | "breaks off" = "comes";
  await page.route(url => url.pathname.endsWith(styles), async route => {
    if (now === "comes") await route.continue();
    else if (now === "is missing") await route.fulfill({ status: 404, contentType: "text/plain", body: "" });
    else if (now === "breaks off") await route.abort("connectionreset");
  });
  const failed = page.getByText(/^The map could not be loaded\./), slow = page.getByText("The map takes long to load.", { exact: true }), again = page.getByRole("button", { name: "Try again", exact: true });
  const toList = async () => { await page.getByRole("button", { name: "Menu", exact: true }).click(); await page.getByRole("button", { name: "Classic view" }).click(); await expect(list(page)).toBeVisible(); };
  const ask = async () => { await page.getByRole("button", { name: /^Account: / }).click(); await page.getByRole("button", { name: "Map view" }).click(); };
  for (const fault of ["is missing", "breaks off"] as const) {
    now = fault;
    await page.reload();
    await unlocked(page, list(page));
    await expect(failed).toBeVisible();
    now = "comes";
    await again.click();
    await expect(map(page)).toBeVisible();
    await expect(page.locator(".m2 .m2-top")).toHaveCSS("position", "absolute");

    await toList();
    now = fault;
    await page.reload();
    await unlocked(page, list(page));
    await ask();
    await expect(failed).toBeVisible();
    await expect(list(page)).toBeVisible();
    now = "comes";
    await again.click();
    await expect(map(page)).toBeVisible();
  }
  now = "hangs";
  await page.reload();
  await unlocked(page, list(page));
  await expect(slow).toBeVisible();
  now = "comes";
  await page.reload();
  await unlocked(page, map(page));
  await toList();
  now = "hangs";
  await page.reload();
  await unlocked(page, list(page));
  await ask();
  await expect(slow).toBeVisible();
  await expect(list(page)).toBeEnabled();
  // The hosted page has an ending on each of its files, and the saved page finds them only with it.
  expect([...asked]).toEqual([ending]);
});
