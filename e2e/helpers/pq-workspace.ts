import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { BRIDGE_HOME, E2E_DIR, UI_BASE_URL } from "./config";
import { isolatedBridgeEnv } from "./ledger-bridge";
import { isolateClientSource, virtualAuthenticator, type VirtualCredential } from "./passkey";

const execute = promisify(execFile);
const cli = join(E2E_DIR, "../bridge/dist/ftown-cli.js");
const passkeyFile = join(BRIDGE_HOME, "workspace-passkey.json");
const labels = { writer: "E2E Writer", member: "E2E Member" };
const enrolled = new WeakSet<BrowserContext>();
/** Only a test from ./fixtures removes its browser again. One that is left behind slows down the tests after it. */
const devicesByTest = new Map<string, Set<string>>();
export const removesItsBrowser = (testId: string): void => { devicesByTest.set(testId, new Set()); };

export async function ownerCommand<T>(...args: string[]): Promise<T> {
  const tmuxDir = readFileSync(join(E2E_DIR, ".bridge.tmux"), "utf8").trim();
  try {
    const { stdout } = await execute(process.execPath, [cli, ...args], {
      cwd: BRIDGE_HOME,
      env: isolatedBridgeEnv(BRIDGE_HOME, tmuxDir),
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return (stdout.trim() ? JSON.parse(stdout) : undefined) as T;
  } catch (error) {
    // An invite's stdout includes its secret. Report only the CLI operation and status.
    throw new Error(`Workspace writer command ${args[0]} failed (${(error as NodeJS.ErrnoException).code ?? "invalid response"})`);
  }
}

function button(page: Page | Locator, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function enroll(page: Page, browserLabel: string, credential?: VirtualCredential) {
  const devices = devicesByTest.get(test.info().testId);
  if (!devices) throw new Error("Take `test` from ../helpers/fixtures: it removes this browser from the workspace after the test");
  const { inviteId, url } = await ownerCommand<{ inviteId: string; url: string }>("invite", "--role", "pq-browser", "--json");
  if (new URL(url).origin !== UI_BASE_URL) throw new Error("Unexpected workspace invitation origin");

  let approved = false;
  try {
    const expand = page.getByText("Pair another workspace", { exact: true });
    if (await expand.isVisible()) await expand.click();
    await page.getByLabel("Private invitation link").fill(url);
    await button(page, "Open invitation").click();
    await page.getByLabel("Device name").fill(browserLabel);
    await button(page, "Prepare device").click();
    await button(page, credential ? "Use existing workspace passkey" : "Create workspace passkey").click({ timeout: 45_000 });
    await button(page, "Confirm with passkey").click({ timeout: 45_000 });
    const code = page.getByLabel("Confirmation code");
    await expect(code).toHaveText(/^[A-F0-9]{10}$/, { timeout: 45_000 });
    const browserComparison = (await code.innerText()).trim();
    let endpointId: string | undefined;
    await expect.poll(async () => {
      const pending = await ownerCommand<{ inviteId: string; endpointId?: string; comparison?: string }[]>("workspace", "pending");
      const request = pending.find(row => row.inviteId === inviteId);
      endpointId = request?.endpointId;
      return request?.comparison;
    }, { timeout: 15_000 }).toBe(browserComparison);
    if (!endpointId) throw new Error("Verified workspace enrollment has no device ID");
    await ownerCommand("approve", inviteId, browserComparison);
    approved = true;
    devices.add(endpointId);
    await expect(code).toBeHidden({ timeout: 45_000 });
    enrolled.add(page.context());
  } finally {
    if (!approved) await ownerCommand("workspace", "cancel", inviteId);
  }
}

/** Which page the test is about: today's page, or the map. "never chosen": a browser that has decided nothing, as a new person has it. */
export type Face = "classic" | "map" | "never chosen";
export type WorkspaceLoginOptions = { face: Face; browserLabel?: string; bridge?: keyof typeof labels };

/** As if the person of this browser had chosen that page before. For a test that enrolls its browser itself: before it unlocks. */
export const chooseFace = (page: Page, workspaceId: string, face: "classic" | "map") =>
  page.evaluate(([key, word]) => localStorage.setItem(key, word), [`ftown:map2:${workspaceId}`, face === "map" ? "true" : "false"]);

/** Enroll a fresh browser through the product UI, then open its real PQ bridge connections. */
export async function loginWorkspace(
  page: Page,
  options: Omit<WorkspaceLoginOptions, "face"> & { /** Left out by a page that is opened again: it keeps its own. */ face?: Face },
  { reusePage = false } = {},
): Promise<void> {
  await isolateClientSource(page.context());
  const authenticator = await virtualAuthenticator(page);
  const fixtureCredential: VirtualCredential | undefined = existsSync(passkeyFile)
    ? JSON.parse(readFileSync(passkeyFile, "utf8")) : undefined;
  if (fixtureCredential && !(await authenticator.credentials()).some(item => item.credentialId === fixtureCredential.credentialId)) {
    await authenticator.addCredential(fixtureCredential);
  }

  const entry = `${UI_BASE_URL}/workspace/connect`;
  if (!reusePage || page.url().split("?")[0] !== entry) await page.goto(entry);
  if (options.face === "classic" || options.face === "map") {
    const { workspaceId } = await ownerCommand<{ workspaceId: string }>("workspace", "status");
    await chooseFace(page, workspaceId, options.face);
  }
  if (!enrolled.has(page.context())) {
    await expect(page.getByRole("heading", { name: "Your workspaces", exact: true })).toBeVisible();
    await enroll(page, options.browserLabel ?? "E2E browser", fixtureCredential);
    if (!fixtureCredential) {
      const credentials = await authenticator.credentials();
      expect(credentials).toHaveLength(1);
      expect(credentials[0].isResidentCredential).toBe(true);
      writeFileSync(passkeyFile, JSON.stringify(credentials[0]), { mode: 0o600 });
    }
  }

  const first = options.bridge ?? "writer";
  const map = page.getByRole("region", { name: /^(Map|List) of your agents$/ });
  await unlockBridge(page, labels[first], button(page, "Computers").or(map));
  if (options.bridge) return;

  // The map's menu says beside the name how many of them are connected.
  if (await map.isVisible()) { await button(page, "Menu").click(); await page.getByRole("dialog", { name: "Menu" }).getByRole("button", { name: /^Computers/ }).click(); }
  else await button(page, "Computers").click();
  const member = page.getByRole("region", { name: labels.member, exact: true });
  await expect(member.getByText("Online", { exact: true })).toBeVisible({ timeout: 30_000 });
  await button(page, "Close computers").click();
}

async function unlockBridge(page: Page, name: string, ready: Locator) {
  const dialog = page.getByRole("dialog", { name: `Connect to ${name}`, exact: true });
  const unlock = dialog.getByRole("button", { name: "Unlock with passkey", exact: true });
  // The page opens the computer that answers first, and that need not be this one.
  const other = page.getByRole("dialog", { name: `Connect to ${name === labels.writer ? labels.member : labels.writer}`, exact: true });
  const otherUnlock = other.getByRole("button", { name: "Unlock with passkey", exact: true });
  // The bridge may still remember its lease for this installation on a reconnect.
  await expect(unlock.or(ready).or(otherUnlock).first()).toBeVisible({ timeout: 45_000 });
  if (await otherUnlock.isVisible()) {
    await button(other, "Cancel").click();
    await button(page, name).click();
    await expect(unlock.or(ready).first()).toBeVisible({ timeout: 45_000 });
  }
  if (await unlock.isVisible()) await unlock.click();
  await expect(ready).toBeVisible({ timeout: 30_000 });
  await expect(dialog).toBeHidden();
}

export async function revokeTestBrowserDevices(testId: string): Promise<void> {
  const devices = devicesByTest.get(testId);
  if (!devices) return;
  for (const endpointId of devices) {
    const current = await ownerCommand<{ head: string; members: { id: string }[] }>("workspace", "status");
    if (current.members.some(member => member.id === endpointId)) {
      await ownerCommand("workspace", "revoke", endpointId, "--head", current.head);
    }
  }
  devicesByTest.delete(testId);
}
