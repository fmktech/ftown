import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateEndpoint, open, seal } from "@security/crypto";
import type { SecureEnvelope } from "@security/protocol";
import { createRpcCore } from "@/hooks/useBridgeRpc";
import type { CommandResponse } from "@/types";
import { pass, startFalseClock, whileClockStands } from "./false-clock";
import { LocalBrowserClient, type BrowserBootstrap } from "./local-browser-client";
import { WorkspaceMessageClient } from "./pq/workspace-message-client";
import { SecureEndpointRuntime } from "./secure-endpoint-runtime";
import { PIECE_MS, uploadImage } from "./session-image-upload";

const ownerId = "00000000-0000-4000-8000-000000000001", UNIT = 8192;
beforeEach(startFalseClock);
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** All that is between the upload and the connection, with the real encryption. `late` tells how long each piece is on its way. */
async function layers(late: (piece: number) => number) {
  const browser = await generateEndpoint(ownerId, "browser"), computer = await generateEndpoint(ownerId, "bridge"), bridgeId = "b1", channel = `local-http:${bridgeId}`;
  const runtime = new SecureEndpointRuntime(browser, [{ bridgeId, endpoint: computer.endpoint, permissions: ["read", "control"] }]);
  const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId, endpoint: computer.endpoint, relayUserId: ownerId, userId: ownerId, hostname: "air", localPort: 1 };
  const pieces: { offset: number; at: number }[] = [], units = new Set<number>();
  const request = async (_path: string, packet: unknown, signal?: AbortSignal) => {
    const envelope = packet as SecureEnvelope;
    const plain = JSON.parse(new TextDecoder().decode(await open(computer, browser.endpoint, envelope, { ownerId, bridgeId, channel, recipientId: computer.endpoint.id, purpose: envelope.purpose })));
    const answer = async (value: unknown, purpose: "welcome" | "application") => { const now = Date.now(); return seal(computer, browser.endpoint, { ...envelope, messageId: crypto.randomUUID(), createdAt: now, expiresAt: now + 120_000, senderId: computer.endpoint.id, recipientId: browser.endpoint.id, purpose }, new TextEncoder().encode(JSON.stringify(value))); };
    if (envelope.purpose === "hello") return answer({ type: "welcome", challenge: plain.challenge, receiverEpoch: "boot" }, "welcome");
    const { payload, requestId } = plain.data, wait = late(pieces.length); pieces.push({ offset: payload.offset, at: Date.now() });
    return new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
      setTimeout(() => { void whileClockStands(async () => {
        if (Date.now() >= envelope.expiresAt) return; // as the computer does
        const bytes = atob(payload.dataBase64).length; for (let at = 0; at < bytes; at += UNIT) units.add((payload.offset + at) / UNIT);
        const received = Math.min(payload.totalBytes, units.size * UNIT), data = received === payload.totalBytes ? { state: "complete", path: "/data/a.png" } : { state: "partial", received };
        resolve(await answer({ type: "application", route: { kind: "response", requestId }, data: { type: "command_response", response: { requestId, success: true, data } }, mcp: null }, "application"));
      }); }, wait);
    });
  };
  const child = new LocalBrowserClient({ bridgeId, port: 1 }, boot, () => {}, () => {}, undefined, runtime, request), workspace = new WorkspaceMessageClient(runtime);
  const sub = workspace.newSubscription(`commands:rpc#${ownerId}`), rpc = createRpcCore((command, options) => sub.publish(command, options), workspace.commandTimeoutMs);
  sub.on("publication", ctx => rpc.handleResponse((ctx.data as { response: CommandResponse }).response)); sub.subscribe(); workspace.add(child);
  return { rpc, pieces, end: () => { workspace.dispose(); child.close(); runtime.dispose(); } };
}

it.each([["100 s", 100_000], ["39 s", 39_000]])("an answer that needs %s arrives, and its piece is sent once", async (_name, wait) => {
  const l = await layers(piece => piece === 1 ? wait : 100); let path = "";
  void uploadImage(l.rpc.sendCommand, { bridgeId: "b1", sessionId: "s1" }, new Uint8Array(5 * UNIT), { unitBytes: UNIT }).then(done => { path = done.path; });
  await pass(wait + 10_000); expect(path).toBe("/data/a.png"); expect(new Set(l.pieces.map(piece => piece.offset)).size).toBe(l.pieces.length); l.end();
});
it("an answer that needs 125 s counts as failed after 110 s, and the piece is sent again", async () => {
  const l = await layers(piece => piece === 1 ? 125_000 : 100); let path = "";
  void uploadImage(l.rpc.sendCommand, { bridgeId: "b1", sessionId: "s1" }, new Uint8Array(5 * UNIT), { unitBytes: UNIT }).then(done => { path = done.path; });
  await pass(130_000); expect(l.pieces.length).toBeGreaterThan(1); const twice = l.pieces.filter(piece => piece.offset === l.pieces[1].offset);
  expect(twice).toHaveLength(2); expect(twice[1].at - twice[0].at).toBeGreaterThanOrEqual(PIECE_MS); expect(path).toBe("/data/a.png"); l.end();
});
it("other commands keep their 40 s", async () => {
  const l = await layers(() => 60_000); let failed = 0; const began = Date.now();
  void l.rpc.sendCommand({ type: "upload_session_image", requestId: "x", payload: { bridgeId: "b1", offset: 0, totalBytes: UNIT, dataBase64: "" } } as never).then(({ success }) => { if (!success) failed = Date.now() - began; }, () => { failed = Date.now() - began; });
  await pass(45_000); expect(failed).toBeGreaterThan(38_000); expect(failed).toBeLessThan(42_000); l.end();
});
