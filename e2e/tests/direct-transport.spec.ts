import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { bridgeApiFetch, readBridgePointer } from "../helpers/bridge-api";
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
import {
  terminalChannelPresent,
  commandsRpcClients,
  sessionIdsFor,
  waitForNewSessionId,
  waitForChannels,
} from "../helpers/centrifugo";

/**
 * Transport-ladder e2e: loopback WS → WebRTC → Centrifugo.
 * See docs/plans/direct-transport-contract.md + docs/plans/loopback-transport-addendum.md.
 *
 * On a same-machine stack the loopback rung always wins, so each test pins the
 * ladder to one rung via two browser-side knobs (no product code involved):
 *
 *  - BLOCK LOOPBACK: LoopbackPeer connects with the browser-global
 *    `new WebSocket("ws://127.0.0.1:{port}/ws?pairId=…")` (loopback-peer.ts),
 *    where pairId is discovery metadata and the endpoint handshake authenticates the peer,
 *    while the Centrifuge client targets `ws://localhost:8000/...` — the
 *    hostnames differ, so we wrap window.WebSocket and redirect ONLY
 *    `ws://127.0.0.1` URLs to a dead port (127.0.0.1:1). The socket fails with
 *    natural WebSocket error/close semantics (connection refused), which the
 *    ladder treats as a rung failure (addendum L4) and falls through.
 *    Centrifugo traffic is untouched.
 *  - BLOCK WEBRTC: RTCPeerConnection undefined ⇒ pairing throws ⇒ next rung.
 *
 * | Test | loopback | WebRTC | expected badge | terminal:<sid> subscriber |
 * |------|----------|--------|----------------|---------------------------|
 * | A    | blocked  | on     | P2P            | absent                    |
 * | B'   | on       | off    | Local          | absent                    |
 * | C    | blocked  | off    | Cloud          | PRESENT                   |
 *
 * B' is the WARP-immunity headline: the loopback rung is pure TCP on 127.0.0.1
 * and must work even where VPN endpoint filters kill WebRTC's UDP.
 *
 * Assertions are scoped to the session id (derived from the transport-
 * independent terminal-input:<sid> channel the bridge creates on every
 * session), so stale channels from earlier sessions never confound the result.
 */

async function blockLoopbackWs(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const NativeWS = window.WebSocket;
    const Wrapped = function (this: unknown, url: string | URL, protocols?: string | string[]) {
      let target = String(url);
      if (target.startsWith("ws://127.0.0.1")) {
        // Dead port ⇒ immediate connection refused ⇒ rung falls through (L4).
        target = "ws://127.0.0.1:1/e2e-blocked";
      }
      return new NativeWS(target, protocols);
    } as unknown as typeof WebSocket;
    Wrapped.prototype = NativeWS.prototype;
    Object.defineProperties(Wrapped, {
      CONNECTING: { value: NativeWS.CONNECTING },
      OPEN: { value: NativeWS.OPEN },
      CLOSING: { value: NativeWS.CLOSING },
      CLOSED: { value: NativeWS.CLOSED },
    });
    window.WebSocket = Wrapped;
  });
}

async function blockWebRtc(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    Object.defineProperty(window, "RTCPeerConnection", { value: undefined });
  });
}

/** Login → create shell session → prove the terminal round-trips a marker. */
async function terminalFlow(page: Page, sessionName: string, marker: string): Promise<string> {
  const accountId = sharedAccountId();
  await login(page);
  await waitForBridgeOnline(page);

  const before = await sessionIdsFor(accountId);
  await createShellSession(page, sessionName);
  // The sidebar row and input channel can appear before create_session returns.
  // Wait for the form to close on success, or surface its rejection before clicking behind it.
  const dialog = page.getByRole("dialog", { name: "New Session" });
  await expect(dialog.filter({ hasNot: page.getByRole("alert") })).toBeHidden({ timeout: test.info().timeout });
  expect(await dialog.getByRole("alert").allTextContents(), "The bridge rejected shell creation").toEqual([]);
  const sessionId = await waitForNewSessionId(accountId, before);
  await openSession(page, sessionName);
  await runMarkerInTerminal(page, marker);
  return sessionId;
}

/** The transport badge pill renders exactly one of P2P / Local / Cloud ("…" while connecting). */
async function expectBadge(page: Page, label: "P2P" | "Local" | "Cloud"): Promise<void> {
  await expect(page.locator("text=/^(P2P|Local|Cloud)$/").first()).toHaveText(label, {
    timeout: 15_000,
  });
}

test.describe("transport ladder", () => {
  test("A: WebRTC rung — loopback blocked ⇒ badge P2P, no terminal:<sid> subscriber", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await blockLoopbackWs(context);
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

  test("C: cloud fallback — WebRTC disabled AND loopback blocked ⇒ badge Cloud, subscriber present", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await blockWebRtc(context);
    await blockLoopbackWs(context);
    const page = await context.newPage();
    const accountId = sharedAccountId();

    try {
      // Long fast-typed marker (30+ chars, keyboard.type at full speed): live
      // regression check on the cloud input path's keystroke-ordering fix — the
      // exact string must round-trip; any transposition fails the assert.
      const longMarker = `E2ECLOUD${Date.now()}${String(Math.random()).slice(2, 14)}`;
      const sessionId = await terminalFlow(page, `cloud-${Date.now()}`, longMarker);
      await expectBadge(page, "Cloud");

      const present = await waitForChannels(
        () => terminalChannelPresent(sessionId, accountId),
        (p) => p === true,
        { timeoutMs: 8000 },
      );
      expect(present, `Cloud fallback must subscribe terminal:${sessionId} (R2)`).toBe(true);
      expect(await commandsRpcClients(accountId)).toBeGreaterThanOrEqual(1);
    } finally {
      await context.close();
    }
  });
});
