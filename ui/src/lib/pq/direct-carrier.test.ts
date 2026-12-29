import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserSession } from "../../../../bridge/src/workspace/pq/session-client";
import { openDirectCarrier } from "./direct-carrier";

class Channel extends EventTarget { readyState = "open"; bufferedAmount = 0; onclose?: () => void; close = vi.fn(); send = vi.fn(); }
class Peer extends EventTarget {
  static last: Peer;
  channel = new Channel(); connectionState = "connected"; iceGatheringState = "complete"; localDescription = { sdp: "offer" };
  onconnectionstatechange?: () => void; close = vi.fn();
  constructor() { super(); Peer.last = this; }
  createDataChannel() { return this.channel; }
  async createOffer() { return {}; }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  stats: object[] = [];
  async getStats() { return new Map(this.stats.map((stat, i) => [String(i), stat])); }
  become(state: string) { this.connectionState = state; this.onconnectionstatechange?.(); }
}
beforeEach(() => { vi.stubGlobal("RTCPeerConnection", Peer); });
afterEach(() => { vi.unstubAllGlobals(); });
const open = () => openDirectCarrier({ offerDirect: async () => "answer" } as unknown as BrowserSession, new AbortController().signal, true);

it("reports an interruption and stays open", async () => {
  const carrier = await open(), silent = vi.fn();
  carrier.onInterrupted(silent);
  Peer.last.become("disconnected"); Peer.last.become("connected");
  expect(silent).toHaveBeenCalledOnce();
  expect(Peer.last.close).not.toHaveBeenCalled();
});

it("reports an interruption that began before anyone listened for it", async () => {
  const carrier = await open(), silent = vi.fn();
  Peer.last.connectionState = "disconnected";
  carrier.onInterrupted(silent);
  expect(silent).toHaveBeenCalledOnce();
});

it("closes at once when the connection failed", async () => {
  const carrier = await open(), silent = vi.fn(), closed = vi.fn();
  carrier.onInterrupted(silent); carrier.onClose(closed);
  Peer.last.become("failed");
  expect(closed).toHaveBeenCalledOnce(); expect(silent).not.toHaveBeenCalled();
});

it("closes on an interruption nobody listens for, as while it is set up", async () => {
  await open(); Peer.last.become("disconnected");
  expect(Peer.last.close).toHaveBeenCalledOnce();
});

it("knows when something last arrived", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_000); const carrier = await open(); carrier.onData(() => {}); expect(carrier.heardAt).toBe(1_000);
    vi.setSystemTime(5_000); (Peer.last.channel as unknown as { onmessage(event: { data: ArrayBuffer }): void }).onmessage({ data: new ArrayBuffer(4) });
    vi.setSystemTime(9_000); expect(carrier.heardAt).toBe(5_000);
  } finally { vi.useRealTimers(); }
});

it("tells what the browser counts on the connection", async () => {
  const carrier = await open();
  Peer.last.stats = [{ type: "transport", bytesReceived: 9 }, { type: "candidate-pair", nominated: true, bytesReceived: 700, currentRoundTripTime: 0.25 },
    { type: "candidate-pair", nominated: false, bytesReceived: 20, currentRoundTripTime: 3 }];
  expect(await carrier.traffic()).toEqual({ received: 720, roundTripMs: 250 });
  Peer.last.stats = [{ type: "candidate-pair", nominated: true }]; expect(await carrier.traffic()).toEqual({});
});
