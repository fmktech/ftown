import { expect, type Page } from "@playwright/test";
import { UI_BASE_URL } from "./config";
import { readBridgePointer } from "./bridge-api";
import type { ReadinessProbe } from "./readiness";
import { sharedAccountId } from "./passkey";
import { loginWorkspace, type Face, type WorkspaceLoginOptions } from "./pq-workspace";

export { sharedAccountId };

/** Sign this browser installation into the shared PQ workspace. */
export async function login(page: Page, options: WorkspaceLoginOptions): Promise<void> {
  await loginWorkspace(page, options);
}

/** Reopen the dashboard using the current browser's enrolled device. */
export async function reconnectDashboard(page: Page, { reload = true }: { reload?: boolean } = {}): Promise<void> {
  if (reload) await page.reload();
  await loginWorkspace(page, {}, { reusePage: true });
}

/**
 * Fetch the relay (Centrifugo) token for whoever `page` is signed in as, from
 * POST /api/auth/token: HS256, aud "ftown:centrifugo", sub = accountId, 12 h —
 * the token the browser connects with. Uses the page context's session cookie.
 * Throws on non-2xx (e.g. 401 when the page is not signed in).
 */
export async function getCentrifugoToken(page: Page): Promise<string> {
  const res = await page.request.post(`${UI_BASE_URL}/api/auth/token`);
  if (!res.ok()) {
    throw new Error(`/api/auth/token failed: ${res.status()} ${await res.text()}`);
  }
  const json = (await res.json()) as { token?: string };
  if (!json.token) throw new Error("/api/auth/token returned no token");
  return json.token;
}

/** The map as the page: a picture on a wide window, a list on a phone. */
export const mapOf = (page: Page) => page.getByRole("region", { name: /^(Map|List) of your agents$/ });
/** On either page. The map's button has another name while no computer is there, today's is disabled. */
const createButton = (page: Page) => page.getByRole("button", { name: /^(Create a new session|New agent)$/ });

/** The window with the computers: a button of today's page, an entry in the menu of the map. */
export async function openComputers(page: Page, face: "classic" | "map"): Promise<void> {
  if (face === "classic") { await page.getByRole("button", { name: "Computers", exact: true }).click(); return; }
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("dialog", { name: "Menu" }).getByRole("button", { name: /^Computers/ }).click();
}
/** Who may open the workspace. `phone`: there today's page has it behind a button. */
export async function openSecurity(page: Page, face: "classic" | "map", phone = false): Promise<void> {
  if (face === "map") {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("dialog", { name: "Menu" }).getByRole("button", { name: /^Security and devices/ }).click();
    return;
  }
  if (phone) await page.getByRole("button", { name: "Open navigation menu" }).click();
  await page.getByRole("button", { name: "Open security", exact: true }).click();
}

/** From an open terminal of a phone to the list, or of the map to the map. */
export async function backToAgents(page: Page, face: Face): Promise<void> {
  if (face === "map") await page.getByTestId("terminal-header").getByRole("button", { name: /^Back to the map/ }).click();
  else await page.getByRole("tab", { name: "Workspace", exact: true }).click();
}

/**
 * Wait until at least one bridge is online. The "create session" button is
 * `disabled={!hasBridges}`, so its becoming enabled is the authoritative signal.
 */
export async function waitForBridgeOnline(page: Page): Promise<void> {
  await expect(createButton(page)).toBeEnabled({ timeout: 30_000 });
}

/** Once, in WebKit, the name typed here was gone and nobody knows why. If it happens again, the failure says which events came and where the keyboard was. */
async function typeProject(page: Page, name: string): Promise<void> {
  const field = page.getByLabel("Project", { exact: true });
  await field.evaluate(input => {
    const seen: string[] = [], began = performance.now(); (window as unknown as { seenTyping: string[] }).seenTyping = seen;
    const note = (what: string, at: EventTarget | null) => seen.push(`${Math.round(performance.now() - began)} ms ${what} ${at instanceof HTMLElement ? at.tagName + "#" + at.id : "-"} project=${JSON.stringify((input as HTMLInputElement).value)}${input.isConnected ? "" : " (taken off the page)"}`);
    for (const type of ["focusin", "focusout", "beforeinput", "input"]) document.addEventListener(type, event => note(type, event.target), true);
    new MutationObserver(() => note("drawn", document.activeElement)).observe(input.closest('[role="dialog"]')!, { subtree: true, childList: true, characterData: true });
  });
  await field.fill(name);
  const now = await field.inputValue();
  if (now !== name) throw new Error(`Typed ${JSON.stringify(name)}, but the field has ${JSON.stringify(now)}:\n${(await page.evaluate(() => (window as unknown as { seenTyping: string[] }).seenTyping)).join("\n")}`);
}

/**
 * Open the New Session modal, choose a plain zsh shell (so no claude binary / API
 * key is needed) on `bridgeId` (default: the shared bridge e2e/.bridge-home), name it, and submit.
 */
export async function createShellSession(page: Page, name: string, bridgeId: string = readBridgePointer().bridgeId): Promise<void> {
  await createButton(page).click();
  await expect(page.getByText("New Session", { exact: true })).toBeVisible();
  await typeProject(page, "E2E");
  await page.locator("#ns-shell-type").selectOption("shell");
  await page.locator(`input[name="ns-computer"][value="${bridgeId}"]`).check();
  await page.getByText("More options").click();
  await page.locator('input[placeholder="Optional name for this session"]').fill(name);
  await page.getByRole("button", { name: "Create Session" }).click();
}

/** Wait for the new session to appear after the bridge accepts the request. */
export async function createShellSessionWhenAccepted(
  page: Page, name: string, bridgeId: string = readBridgePointer().bridgeId, diagnostics?: { probe: ReadinessProbe; origin: string },
): Promise<void> {
  await createShellSession(page, name, bridgeId);
  await expect(page.getByRole("button", { name: new RegExp(name) })).toBeVisible({ timeout: 30_000 });
  diagnostics?.probe.mark(`accepted (${diagnostics.probe.since(diagnostics.origin)} ms after ${diagnostics.origin})`);
}

/** Open a session from the list of today's page or from the map. */
export async function openSession(page: Page, name: string): Promise<void> {
  // On the map other buttons have the agent's name too: "More about …".
  const row = page.getByRole("button", { name: new RegExp(await mapOf(page).isVisible() ? `^${name}, ` : name) });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
}

/**
 * Focus the xterm terminal, type `echo <marker>`, and assert the marker shows up
 * in the rendered terminal output. xterm has NO local echo — the characters only
 * appear once the PTY echoes them back over the active transport, so any
 * appearance proves a working bidirectional data plane.
 */
/**
 * After Rerun: `old` is a mark that only the program before has printed. While its screen stands there is a prompt too, but what is typed
 * there was typed for that program and waits for the person.
 */
export async function runMarkerAfterRerun(page: Page, old: string, marker: string): Promise<void> {
  await expect(page.locator(".xterm-rows").first()).not.toContainText(old, { timeout: 30_000 });
  await expect(page.locator("[data-takes-input]")).toHaveCount(1, { timeout: 30_000 }); // signed on to the new program
  await runMarkerInTerminal(page, marker);
}

export async function runMarkerInTerminal(page: Page, marker: string): Promise<void> {
  const term = page.locator(".xterm").first();
  await expect(term).toBeVisible({ timeout: 30_000 });
  // Wait for the shell prompt to render before typing. The prompt only appears
  // once the terminal data link is up and the PTY has spawned, so
  // this also guards against typing into a not-yet-attached terminal.
  const rows = page.locator(".xterm-rows").first();
  await expect(rows).toContainText(/[$%#>]/, { timeout: 30_000 });
  await term.click();
  await page.keyboard.type(`echo ${marker}`);
  await page.keyboard.press("Enter");
  await expect(rows).toContainText(marker, { timeout: 20_000 });
}
