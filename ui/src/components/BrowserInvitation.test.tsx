// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { generateEndpoint } from "@security/crypto";
import { BrowserInvitation } from "./BrowserInvitation";

async function openInvitation(ownerId: string) {
  vi.stubGlobal("crypto", webcrypto);
  const bridge = await generateEndpoint(ownerId, "bridge");
  const invitation = { version: 1, invitationId: crypto.randomUUID(), ownerId, bridgeId: "bridge-one", bridge: bridge.endpoint,
    secret: "A".repeat(43), expiresAt: new Date(Date.now() + 300000).toISOString(), relayUrl: "wss://relay.example.test/connection/websocket", localOrigin: null };
  window.history.replaceState(null, "", `/connect#invite=${encodeURIComponent(JSON.stringify(invitation))}`);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

it("rejects a retired hosted account invitation on the Solo panel", async () => {
  await openInvitation("00000000-0000-4000-8000-000000000001");
  render(<BrowserInvitation />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/invalid or expired/);
  expect(screen.queryByRole("button", { name: "Approve browser and connect" })).toBeNull();
  expect(window.location.hash).toBe("");
});

it("checks the Solo panel identity before submitting an enrollment", async () => {
  await openInvitation("solo:bridge-one");
  const fetcher = vi.fn().mockResolvedValue(Response.json({ bridgeId: "other", ownerId: "solo:other", endpoint: { id: "other" } }));
  vi.stubGlobal("fetch", fetcher);
  render(<BrowserInvitation />);
  fireEvent.click(await screen.findByRole("button", { name: "Approve browser and connect" }));
  await screen.findByRole("alert");
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/security/info"]);
  expect(window.location.hash).toBe("");
});
