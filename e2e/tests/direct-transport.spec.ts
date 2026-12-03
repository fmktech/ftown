import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { bridgeApiFetch, readBridgePointer, waitForSessionId } from "../helpers/bridge-api";
import { isolatedBridgeEnv, tmuxSocket } from "../helpers/ledger-bridge";
import { test } from "../helpers/fixtures";
import {
  sharedAccountId,
  login,
  waitForBridgeOnline,
  createShellSession,
  openSession,
  runMarkerInTerminal,
} from "../helpers/app";
import { terminalChannelPresent, commandsRpcClients, waitForChannels } from "../helpers/centrifugo";

/** Control loopback reachability while leaving the account's signaling socket connected. */
async function controlLoopback(context: BrowserContext, initiallyBlocked: boolean): Promise<void> {
  await context.addInitScript((blocked: boolean) => {
    const NativeWS = window.WebSocket;
    const peers = new Set<WebSocket>();
    window.addEventListener("e2e-loopback-down", () => {
      blocked = true;
      for (const peer of peers) peer.close();
    });
    window.addEventListener("e2e-loopback-up", () => { blocked = false; });
    window.WebSocket = class extends NativeWS {
      constructor(url: string | URL, protocols?: string | string[]) {
        const endpoint = new URL(url);
        const loopback = endpoint.hostname === "127.0.0.1" && endpoint.pathname === "/ws";
        super(loopback && blocked ? "ws://127.0.0.1:1/e2e-blocked" : url, protocols);
        if (loopback) {
          peers.add(this);
          this.addEventListener("close", () => peers.delete(this), { once: true });
        }
      }
    };
  }, initiallyBlocked);
}

async function blockWebRtc(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    Object.defineProperty(window, "RTCPeerConnection", { value: undefined });
  });
}

/** Login → create shell session → prove the terminal round-trips a marker. */
async function terminalFlow(page: Page, sessionName: string, marker: string): Promise<string> {
  await login(page);
  await waitForBridgeOnline(page);

  await createShellSession(page, sessionName);
  // The sidebar row can appear before create_session returns.
  // Wait for the form to close on success, or surface its rejection before clicking behind it.
  const dialog = page.getByRole("dialog", { name: "New Session" });
  await expect(dialog.filter({ hasNot: page.getByRole("alert") })).toBeHidden({ timeout: test.info().timeout });
  expect(await dialog.getByRole("alert").allTextContents(), "The bridge rejected shell creation").toEqual([]);
  const sessionId = await waitForSessionId(sessionName);
  await openSession(page, sessionName);
  await runMarkerInTerminal(page, marker);
  return sessionId;
}

async function expectBadge(page: Page, label: "P2P" | "Local" | "No terminal connection"): Promise<void> {
  await expect(page.getByTestId("terminal-header").getByText(label, { exact: true })).toBeVisible({ timeout: 15_000 });
}

test.describe("transport ladder", () => {
  test("A: WebRTC rung — loopback blocked ⇒ badge P2P, no terminal:<sid> subscriber", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await controlLoopback(context, true);
    await context.addInitScript(() => {
      const NativePeer = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends NativePeer {
        override createDataChannel(...args: Parameters<RTCPeerConnection["createDataChannel"]>) {
          const channel = super.createDataChannel(...args);
          // Model a suspended phone's old channel: it still reports open, but stops delivering inbound data.
          window.addEventListener("test-suspend-channel", () => { channel.onmessage = null; }, { once: true });
          return channel;
        }
      };
    });
    const page = await context.newPage();
    const accountId = sharedAccountId();

    try {
      const sessionId = await terminalFlow(page, `webrtc-${Date.now()}`, `E2EDIRECT${Date.now()}`);
      await expectBadge(page, "P2P");

      const present = await waitForChannels(
        () => terminalChannelPresent(sessionId, accountId),
        (p) => p === false,
        { timeoutMs: 3000 },
      );
      expect(present, `P2P rung must leave terminal:${sessionId} unsubscribed (R3)`).toBe(false);
      expect(await commandsRpcClients(accountId)).toBeGreaterThanOrEqual(1);

      await test.step("recover the terminal after a stale channel on wake", async () => {
        const rows = page.locator(".xterm-rows").first();
        const suffix = randomUUID().slice(0, 8);
        await page.evaluate(() => window.dispatchEvent(new Event("test-suspend-channel")));
        await page.locator(".xterm").first().click();
        // Only the shell output contains the joined marker. The command still reaches the bridge.
        await page.keyboard.type(`printf 'RESUMED%s\\n' '${suffix}'`);
        await page.keyboard.press("Enter");
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
        await expect(rows).toContainText(`RESUMED${suffix}`, { timeout: 15_000 });
      });
    } finally {
      await context.close();
    }
  });

  test("B': loopback rung — WebRTC disabled ⇒ badge Local, no terminal:<sid> subscriber", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await blockWebRtc(context);
    const page = await context.newPage();
    const accountId = sharedAccountId();

    try {
      const sessionId = await terminalFlow(page, `local-${Date.now()}`, `E2ELOCAL${Date.now()}`);
      await expectBadge(page, "Local");

      const present = await waitForChannels(
        () => terminalChannelPresent(sessionId, accountId),
        (p) => p === false,
        { timeoutMs: 3000 },
      );
      expect(present, `Local rung must leave terminal:${sessionId} unsubscribed (R3/L5)`).toBe(false);
      expect(await commandsRpcClients(accountId)).toBeGreaterThanOrEqual(1);
    } finally {
      await context.close();
    }
  });

  test("switching to a surviving tmux session over a direct connection restores the same shell", async ({ page }) => {
    const id = randomUUID();
    const name = `surviving-${id}`;
    const directory = join(BRIDGE_HOME, ".ftown", "data", "sessions", id);
    const first = `first-${id}`;
    const created = await bridgeApiFetch("POST", "/api/sessions", {
      body: { name: first, projectName: "E2E", shellType: "shell" },
    });
    expect(created.status).toBe(201);
    const firstId = (created.body as { session: { id: string } }).session.id;
    try {
      const tmuxDir = (await readFile(join(E2E_DIR, ".bridge.tmux"), "utf8")).trim();
      // The session survived with its shell running but no bridge PTY client attached.
      const panePid = execFileSync("tmux", [
        "-S", tmuxSocket(tmuxDir), "new-session", "-d", "-P", "-F", "#{pane_pid}", "-s", `ftown-${id}`,
        'printf "SURVIVED%s\\n" "$$"; exec /bin/sh -i',
      ], { encoding: "utf8", env: isolatedBridgeEnv(BRIDGE_HOME, tmuxDir) }).trim();
      const stamp = new Date().toISOString();
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "session.json"), JSON.stringify({
        id, name, bridgeId: readBridgePointer().bridgeId, shellType: "shell", command: "/bin/sh",
        projectName: "E2E", workingDir: BRIDGE_HOME, status: "running", createdAt: stamp, updatedAt: stamp,
      }));

      await login(page);
      await waitForBridgeOnline(page);
      await openSession(page, first);
      await runMarkerInTerminal(page, "FIRSTALIVE");
      await expectBadge(page, "Local");
      await openSession(page, name);
      await expectBadge(page, "Local");
      const rows = page.locator(".xterm-rows").first();
      await expect(rows).toContainText(`SURVIVED${panePid}`);
      await openSession(page, first);
      await openSession(page, name);
      await expect(rows).toContainText(`SURVIVED${panePid}`);
      await page.locator(".xterm").first().click();
      await page.keyboard.type('printf "RESTORED%s\\n" "$$"');
      await page.keyboard.press("Enter");
      await expect(rows).toContainText(`RESTORED${panePid}`);
    } finally {
      await bridgeApiFetch("DELETE", `/api/sessions/${id}`);
      await bridgeApiFetch("DELETE", `/api/sessions/${firstId}`);
    }
  });

  test("an account terminal pauses when its direct link closes and reconnects without replaying input", async ({ browser }) => {
    const context = await browser.newContext();
    await blockWebRtc(context);
    await controlLoopback(context, false);
    const page = await context.newPage();
    let sessionId: string | undefined;
    try {
      sessionId = await terminalFlow(page, `direct-reconnect-${Date.now()}`, `CONNECTED${Date.now()}`);
      await expectBadge(page, "Local");
      await page.evaluate(() => window.dispatchEvent(new Event("e2e-loopback-down")));
      await expectBadge(page, "No terminal connection");
      await page.locator(".xterm").first().click();
      await page.keyboard.type("export E2E_PAUSED=replayed");
      await page.keyboard.press("Enter");
      expect(await terminalChannelPresent(sessionId, sharedAccountId())).toBe(false);
      expect(await commandsRpcClients(sharedAccountId())).toBeGreaterThanOrEqual(1);

      await page.evaluate(() => {
        window.dispatchEvent(new Event("e2e-loopback-up"));
        window.dispatchEvent(new Event("online"));
      });
      await expectBadge(page, "Local");
      await page.locator(".xterm").first().click();
      await page.keyboard.type("printf 'AFTER%s\\n' \"${E2E_PAUSED:-paused}\"");
      await page.keyboard.press("Enter");
      await expect(page.locator(".xterm-rows").first()).toContainText("AFTERpaused");
    } finally {
      await context.close();
      if (sessionId) await bridgeApiFetch("DELETE", `/api/sessions/${sessionId}`);
    }
  });
});
