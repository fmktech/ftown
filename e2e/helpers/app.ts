import { expect, type Page } from "@playwright/test";
import { UI_BASE_URL } from "./config";
import { readBridgePointer } from "./bridge-api";
import type { ReadinessProbe } from "./readiness";
import { sharedAccountId } from "./passkey";
import { loginWorkspace, type WorkspaceLoginOptions } from "./pq-workspace";

export { sharedAccountId };

/** Sign this browser installation into the shared PQ workspace. */
export async function login(page: Page, options: WorkspaceLoginOptions = {}): Promise<void> {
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

/**
 * Wait until at least one bridge is online. The "create session" button is
 * `disabled={!hasBridges}`, so its becoming enabled is the authoritative signal.
 */
export async function waitForBridgeOnline(page: Page): Promise<void> {
  const createBtn = page.getByRole("button", { name: "Create a new session", exact: true });
  await expect(createBtn).toBeEnabled({ timeout: 30_000 });
}

/**
 * Open the New Session modal, choose a plain zsh shell (so no claude binary / API
 * key is needed) on `bridgeId` (default: the shared bridge e2e/.bridge-home), name it, and submit.
 */
export async function createShellSession(page: Page, name: string, bridgeId: string = readBridgePointer().bridgeId): Promise<void> {
  await page.getByRole("button", { name: "Create a new session", exact: true }).click();
  await expect(page.getByText("New Session", { exact: true })).toBeVisible();
  await page.getByLabel("Project", { exact: true }).fill("E2E");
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

/** Select the session row by its displayed name in the sidebar. */
export async function openSession(page: Page, name: string): Promise<void> {
  const row = page.getByRole("button", { name: new RegExp(name) });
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
