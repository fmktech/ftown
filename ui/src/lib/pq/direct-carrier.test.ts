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

it("knows how much has left the queue of the browser", async () => {
  const carrier = await open(), { channel } = Peer.last;
  expect(carrier.passed).toBe(0);
  channel.send.mockImplementation((part: Uint8Array) => { channel.bufferedAmount += part.length; });
  await carrier.write(new Uint8Array(40_000)); expect(carrier.passed).toBe(0);
  channel.bufferedAmount = 10_000; expect(carrier.passed).toBe(30_000);
  await carrier.write(new Uint8Array(5_000)); expect(carrier.passed).toBe(30_000);
  channel.bufferedAmount = 0; expect(carrier.passed).toBe(45_000);
});
