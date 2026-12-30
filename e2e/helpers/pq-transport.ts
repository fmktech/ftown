import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch } from "./bridge-api";

export const relaySocket = /\/connection\/websocket(?:\?|$)/;

/** Cut broker traffic for one browser page while leaving its WebRTC channels untouched. */
export async function controlBroker(page: Page) {
  let offline = false;
  const active = new Set<() => Promise<void>>();
  await page.routeWebSocket(relaySocket, client => {
    if (offline) {
      void client.close();
      return;
    }
    const server = client.connectToServer();
    const close = async () => {
      if (!active.delete(close)) return;
      await Promise.allSettled([client.close(), server.close()]);
    };
    active.add(close);
    client.onClose(() => { void close(); });
    server.onClose(() => { void close(); });
  });
  await page.route("**/api/workspace/rendezvous", route => offline ? route.abort("internetdisconnected") : route.fallback());
  return {
    async disconnect() {
      expect(active.size, "open broker connections before the outage").toBeGreaterThan(0);
      offline = true;
      await Promise.all([...active].map(close => close()));
    },
    async reconnect() {
      offline = false;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
    },
  };
}

export async function controlDirect(page: Page, initiallyBlocked = false) {
  await page.addInitScript(blocked => {
    const NativePeer = window.RTCPeerConnection;
    const active = new Set<RTCDataChannel>();
    window.addEventListener("e2e-direct-down", () => {
      blocked = true;
      for (const channel of active) channel.close();
      active.clear();
    });
    window.addEventListener("e2e-direct-up", () => { blocked = false; });
    window.RTCPeerConnection = class extends NativePeer {
      constructor(...args: ConstructorParameters<typeof NativePeer>) {
        if (blocked) throw new Error("Direct network unavailable");
        super(...args);
      }
      override createDataChannel(...args: Parameters<RTCPeerConnection["createDataChannel"]>) {
        const channel = super.createDataChannel(...args);
        active.add(channel);
        channel.addEventListener("close", () => active.delete(channel), { once: true });
        return channel;
      }
    };
  }, initiallyBlocked);
  return {
    disconnect: () => page.evaluate(() => window.dispatchEvent(new Event("e2e-direct-down"))),
    reconnect: () => page.evaluate(() => {
      window.dispatchEvent(new Event("e2e-direct-up"));
      window.dispatchEvent(new Event("online"));
    }),
  };
}

/** Call before the page is opened. While held, nothing from a computer or the broker reaches the page; it goes on sending. `release` lets all of it in, in order. */
export async function holdIncoming(page: Page) {
  await page.addInitScript(() => {
    let held: (() => void)[] | null = null;
    const passed = new WeakSet<Event>();
    // The first listener of each line, so it decides for all others.
    const watch = (line: EventTarget) => line.addEventListener("message", event => {
      if (!held || passed.has(event)) return;
      event.stopImmediatePropagation();
      const again = new MessageEvent("message", { data: (event as MessageEvent).data });
      passed.add(again); held.push(() => line.dispatchEvent(again));
    });
    window.addEventListener("e2e-hold", () => { held ??= []; });
    window.addEventListener("e2e-release", () => { const waiting = held ?? []; held = null; for (const run of waiting) run(); });
    const Peer = window.RTCPeerConnection, Socket = window.WebSocket;
    if (Peer) window.RTCPeerConnection = class extends Peer {
      override createDataChannel(...args: Parameters<RTCPeerConnection["createDataChannel"]>) { const channel = super.createDataChannel(...args); watch(channel); return channel; }
    };
    window.WebSocket = class extends Socket { constructor(...args: ConstructorParameters<typeof Socket>) { super(...args); watch(this); } };
  });
  return {
    hold: () => page.evaluate(() => { window.dispatchEvent(new Event("e2e-hold")); }),
    release: () => page.evaluate(() => { window.dispatchEvent(new Event("e2e-release")); }),
  };
}

type Way = "Direct connection" | "Encrypted relay";
/** Today's bar says it in words, the bar of the map in the name of the computer's button. */
export function terminalPath(page: Page, name: Way) {
  const header = page.getByTestId("terminal-header");
  return header.getByText(name, { exact: true }).or(header.getByRole("button", { name: new RegExp(`, ${name}$`) })).filter({ visible: true }).first();
}
export async function expectTerminalPath(page: Page, name: Way) {
  await expect(terminalPath(page, name)).toBeVisible({ timeout: 45_000 });
}

/** Split the marker so the shell's echo of the command cannot pass the check. */
export async function terminalRoundTrip(page: Page) {
  const token = randomUUID().slice(0, 8);
  const terminal = page.locator(".xterm:visible");
  const rows = terminal.locator(".xterm-rows");
  await expect(rows).toContainText(/[$%#>]/, { timeout: 30_000 });
  await terminal.click();
  await page.keyboard.type(`printf 'FTOWN%s\\n' '${token}'`);
  await page.keyboard.press("Enter");
  const marker = "FTOWN" + token;
  await expect(rows).toContainText(marker);
  return marker;
}

export async function withShells<T>(names: string[], run: () => Promise<T>, projectName = "E2E") {
  const ids: string[] = [];
  try {
    for (const name of names) {
      const created = await bridgeApiFetch("POST", "/api/sessions", {
        body: { projectName, name, shellType: "shell", command: "exec /bin/bash --norc -i" },
      });
      expect(created.status).toBe(201);
      ids.push((created.body as { session: { id: string } }).session.id);
    }
    return await run();
  } finally {
    for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`);
  }
}
