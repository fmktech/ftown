// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SecureEndpointRuntime } from "@/lib/secure-endpoint-runtime";

const mocks = vi.hoisted(() => ({
  secure: [] as { request: ReturnType<typeof vi.fn> }[],
  transports: [] as { remembered: unknown[] }[],
}));
vi.mock("centrifuge", () => ({
  Centrifuge: class { on() {} connect() {} disconnect() {} },
}));
vi.mock("@/lib/secure-message-client", () => ({
  SecureMessageClient: class {
    request = vi.fn(async (command: unknown) => ({ requestId: (command as { requestId: string }).requestId, success: true, data: { echo: command } }));
    constructor(_raw: unknown, public userId: string) { mocks.secure.push(this); }
    hasPeerRoute() { return false; }
    dispose() {} setDirectCommands() {} publish() { return Promise.resolve(); } getSubscription() { return null; }
    newSubscription() { return { on() {}, off() {}, subscribe() {} }; }
  },
}));
vi.mock("@/lib/direct-transport/hybrid-terminal-transport", () => ({ HybridTerminalTransport: class {
  remembered: [string, unknown, unknown][] = [];
  constructor() { mocks.transports.push(this); }
  dispose() {} connectRemembered() {} rememberAddress(bridgeId: string, address: unknown, localPort?: unknown) { this.remembered.push([bridgeId, address, localPort]); }
} }));
import { useCentrifugo } from "./useCentrifugo";

const soloCallbacks = { tokenRefresher: vi.fn(), onUnauthorized: vi.fn() };
const jwt = `a.${btoa(JSON.stringify({ exp: 4102444800 }))}.c`;
beforeEach(() => {
  mocks.secure.length = 0;
  mocks.transports.length = 0;
});

describe("direct address", () => {
  type Answer = { success: boolean; data?: unknown };
  function readyRuntime() {
    const listeners = new Set<() => void>();
    const states = new Map([["bridge-1", "offline"]]);
    const fake = { pinnedBridges: () => [{ bridgeId: "bridge-1" }], state: (id: string) => ({ status: states.get(id) ?? "unpaired" }),
      onChange: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } };
    return { runtime: fake as unknown as SecureEndpointRuntime, ready: () => { states.set("bridge-1", "ready"); for (const listener of [...listeners]) listener(); } };
  }
  const address = { port: 47001, fingerprint: "AA", addresses: ["192.168.1.20"] };
  const asks = () => mocks.secure[0].request.mock.calls.map(([command]) => command as { type: string; payload: unknown })
    .filter(command => command.type === "get_direct_address");

  it("asks a bridge once it is ready and remembers its answer", async () => {
    const trustState = readyRuntime();
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", "solo", { securityRuntime: trustState.runtime, ...soloCallbacks }));
    const secure = mocks.secure[0];
    secure.request.mockImplementation(async (command: { requestId: string }) => ({ requestId: command.requestId, success: true, data: { bridgeId: "bridge-1", address, localPort: 42420 } }));
    expect(asks()).toEqual([]);
    act(() => trustState.ready());
    await vi.waitFor(() => expect(mocks.transports[0].remembered).toEqual([["bridge-1", address, 42420]]));
    expect(asks()).toEqual([{ type: "get_direct_address", requestId: expect.any(String), payload: { bridgeId: "bridge-1" } }]);
    // Later trust changes do not ask again.
    act(() => trustState.ready());
    expect(asks()).toHaveLength(1);
  });

  it("asks again after a failed answer, with a growing pause, and gives up after a few tries", async () => {
    vi.useFakeTimers();
    try {
      const trustState = readyRuntime();
      renderHook(() => useCentrifugo(jwt, "wss://relay.test", "solo", { securityRuntime: trustState.runtime, ...soloCallbacks }));
      const secure = mocks.secure[0];
      const answers: Answer[] = [{ success: false, data: { code: "bridge_starting" } }, { success: true, data: { bridgeId: "other" } }];
      secure.request.mockImplementation(async (command: { requestId: string }) => {
        const next = answers.shift() ?? { success: false };
        return { requestId: command.requestId, ...next };
      });
      act(() => trustState.ready());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(asks()).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_999); });
      expect(asks()).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(asks()).toHaveLength(2);
      // An answer for another bridge counts as a failure too; the pause doubles.
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(asks()).toHaveLength(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(asks()).toHaveLength(5);
      expect(mocks.transports[0].remembered).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
