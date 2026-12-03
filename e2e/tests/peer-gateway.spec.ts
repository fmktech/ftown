import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, readBridgePointer } from "../helpers/bridge-api";
import { E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";

test("read a project board through the only directly reachable computer", async ({ context, page }) => {
  const gateway = readBridgePointer();
  const home = join(E2E_DIR, ".bridge-home-2");
  const owner = readBridgePointer(home);
  const projectId = randomUUID();
  const project = "Gateway " + projectId;
  const ticket = "Owner-only ticket " + randomUUID();
  const mutate = (action: string, fields: Record<string, unknown> = {}) =>
    bridgeApiFetch("POST", "/api/project-board/mutate_project_board", { bridgeHome: home, body: { action, projectId, ...fields } });
  // Keep this browser's signaling socket and gateway loopback, and block every other direct connection.
  // The two bridge processes can still negotiate and use their own WebRTC link.
  await context.addInitScript(({ gatewayPort, ownerPort }) => {
    let ownerReachable = false;
    window.addEventListener("e2e-owner-local", () => { ownerReachable = true; });
    Object.defineProperty(window, "RTCPeerConnection", { value: undefined });
    const NativeSocket = window.WebSocket;
    const gateways = new Set<WebSocket>();
    let gatewayDown = false;
    window.addEventListener("e2e-disconnect-gateway", () => {
      gatewayDown = true;
      for (const socket of gateways) socket.close();
    });
    const brokers = new Set<WebSocket>();
    let relayDown = false;
    window.addEventListener("e2e-disconnect-relay", () => {
      relayDown = true;
      for (const socket of brokers) socket.close();
    });
    window.addEventListener("e2e-restore-relay", () => { relayDown = false; });
    window.WebSocket = class extends NativeSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const endpoint = new URL(url);
        const gateway = endpoint.pathname === "/ws" && Number(endpoint.port) === gatewayPort;
        const owner = endpoint.pathname === "/ws" && Number(endpoint.port) === ownerPort;
        if (endpoint.pathname === "/ws" && !((gateway && !gatewayDown) || (owner && ownerReachable))) throw new Error("Loopback unreachable");
        const broker = endpoint.pathname.endsWith("/connection/websocket");
        // The SDK retries a network close. Preserve the browser's asynchronous error/close sequence.
        super(broker && relayDown ? "ws://127.0.0.1:1/e2e-blocked" : url, protocols);
        const sockets = broker ? brokers : gateway ? gateways : undefined;
        if (sockets) {
          sockets.add(this);
          this.addEventListener("close", () => sockets.delete(this), { once: true });
        }
      }
    };
  }, { gatewayPort: gateway.port, ownerPort: owner.port });

  expect((await mutate("create_project", { name: project })).status).toBe(200);
  try {
    await expect.poll(async () => {
      const { body } = await bridgeApiFetch("GET", "/api/peers?probe=1");
      return (body as { peers: { bridgeId: string; direct: boolean }[] }).peers.find(peer => peer.bridgeId === owner.bridgeId)?.direct;
    }, { timeout: 45_000 }).toBe(true);
    await login(page);
    await waitForBridgeOnline(page);
    await page.getByRole("button", { name: "Computers", exact: true }).click();
    const computers = page.getByRole("dialog", { name: "Bridges" });
    const directlyConnected = computers.locator(`[data-bridge-row="${gateway.bridgeId}"]`);
    const viaGateway = computers.locator(`[data-bridge-row="${owner.bridgeId}"]`);
    await expect(directlyConnected.getByText("Online", { exact: true })).toBeVisible();
    const gatewayLabel = await directlyConnected.getAttribute("aria-label");
    await expect(viaGateway.getByText("Online via " + gatewayLabel, { exact: true })).toBeVisible({ timeout: 45_000 });
    // Even the old implementation showed the peer route while quietly loading the board over the account relay.
    // Create the unique ticket only after that path has been cut, so a cached read cannot satisfy the assertion.
    await page.evaluate(() => window.dispatchEvent(new Event("e2e-disconnect-relay")));
    await expect(page.locator('[aria-label^="Cloud "]').first()).not.toHaveAttribute("aria-label", /^Cloud connected/);
    expect((await mutate("create_ticket", { title: ticket, ticketId: randomUUID() })).status).toBe(200);
    await computers.getByRole("button", { name: "Close bridges" }).click();
    const openBoard = page.getByRole("region", { name: project, exact: true }).getByRole("button", { name: /^Open board for / });
    await openBoard.click();
    const board = page.getByRole("main").getByRole("region", { name: project + " board" });
    await expect(board.getByRole("button", { name: ticket, exact: true })).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(new Event("e2e-owner-local"));
      window.dispatchEvent(new Event("online"));
    });
    await page.getByRole("button", { name: "Computers", exact: true }).click();
    await expect(viaGateway.getByText("Online", { exact: true })).toBeVisible({ timeout: 45_000 });
    await page.evaluate(() => window.dispatchEvent(new Event("e2e-disconnect-gateway")));
    const localTicket = "After loopback recovery " + randomUUID();
    expect((await mutate("create_ticket", { title: localTicket, ticketId: randomUUID() })).status).toBe(200);
    await computers.getByRole("button", { name: "Close bridges" }).click();
    await board.getByRole("button", { name: "Back to workspace" }).click();
    await openBoard.click();
    await expect(board.getByRole("button", { name: localTicket, exact: true })).toBeVisible();

    // Only watch newly opened relay sockets. The detached gateway needs a fresh handshake on reconnect.
    const relayHellos = new Set<string>();
    page.on("websocket", socket => {
      if (!new URL(socket.url()).pathname.endsWith("/connection/websocket")) return;
      socket.on("framesent", ({ payload }) => {
        for (const line of payload.toString().split("\n").filter(Boolean)) {
          const envelope = JSON.parse(line).publish?.data;
          if (envelope?.type === "ftown_encrypted" && envelope.purpose === "hello") relayHellos.add(envelope.bridgeId);
        }
      });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("e2e-restore-relay")));
    await expect(page.getByRole("group", { name: "Cloud connected", exact: true })).toBeVisible({ timeout: 45_000 });
    await expect.poll(() => relayHellos.has(gateway.bridgeId)).toBe(true);
    const reconnectedTicket = "After relay recovery " + randomUUID();
    expect((await mutate("create_ticket", { title: reconnectedTicket, ticketId: randomUUID() })).status).toBe(200);
    await board.getByRole("button", { name: "Back to workspace" }).click();
    await openBoard.click();
    await expect(board.getByRole("button", { name: reconnectedTicket, exact: true })).toBeVisible();
    expect(relayHellos.has(owner.bridgeId), "the owner stayed attached over loopback").toBe(false);
  } finally {
    await mutate("delete_project");
  }
});
