// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SecureEndpointRuntime } from "@/lib/secure-endpoint-runtime";

type Handler = (ctx: { data?: unknown; info?: { user?: string; client?: string; connInfo?: unknown } }) => void;
interface FakeSub { channel: string; state: string; handlers: Map<string, Handler[]>; subscribe: () => void; unsubscribe: () => void; removeAllListeners: () => void; publish: (data: unknown) => Promise<unknown> }
type ClientHandler = (ctx: unknown) => void;
interface FakeCommands { state: string; handlers: Map<string, (() => void)[]> }
const mocks = vi.hoisted(() => ({
  subs: [] as FakeSub[], removed: [] as string[], secure: [] as { userId: string; request: (command: unknown) => Promise<unknown> }[],
  getToken: [] as (() => Promise<string>)[], clientOn: [] as [string, ClientHandler][], presence: [] as string[],
  presenceResult: null as unknown, clients: [] as { state: string }[], commands: [] as FakeCommands[], transports: [] as unknown[],
}));
vi.mock("centrifuge", () => ({
  UnauthorizedError: class extends Error {},
  Centrifuge: class {
    state = "disconnected";
    constructor(_url: string, options: { getToken: () => Promise<string> }) { mocks.getToken.push(options.getToken); mocks.clients.push(this); }
    on(event: string, handler: ClientHandler) { mocks.clientOn.push([event, handler]); return this; } off() { return this; } connect() {} disconnect() {}
    presence(channel: string) { mocks.presence.push(channel); return mocks.presenceResult instanceof Error ? Promise.reject(mocks.presenceResult) : Promise.resolve(mocks.presenceResult); }
    newSubscription(channel: string) {
      const handlers = new Map<string, Handler[]>();
      const sub = { channel, handlers, state: "unsubscribed", on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); return sub; },
        presence: () => this.presence(channel), subscribe: vi.fn(), unsubscribe: vi.fn(), removeAllListeners: vi.fn(), publish: vi.fn(async () => ({})) };
      mocks.subs.push(sub); return sub;
    }
    removeSubscription(sub: FakeSub) { mocks.removed.push(sub.channel); }
    getSubscription() { return null; }
  },
}));
vi.mock("@/lib/secure-message-client", () => ({
  SecureMessageClient: class {
    request = vi.fn(async (command: unknown) => ({ requestId: (command as { requestId: string }).requestId, success: true, data: { echo: command } }));
    constructor(_raw: unknown, public userId: string) { mocks.secure.push(this); }
    hasPeerRoute() { return false; }
    dispose() {} setDirectCommands() {} publish() { return Promise.resolve(); } getSubscription() { return null; }
    newSubscription() {
      const handlers = new Map<string, (() => void)[]>();
      const commands = { state: "unsubscribed", handlers, on(event: string, handler: () => void) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); }, off() {}, subscribe() {} };
      mocks.commands.push(commands);
      return commands;
    }
  },
}));
vi.mock("@/lib/direct-transport/hybrid-terminal-transport", () => ({ HybridTerminalTransport: class {
  remembered: [string, unknown, unknown][] = [];
  constructor() { mocks.transports.push(this); }
  dispose() {} connectRemembered() {} rememberAddress(bridgeId: string, address: unknown, localPort?: unknown) { this.remembered.push([bridgeId, address, localPort]); }
} }));
import { parseLedgerMessage, useCentrifugo } from "./useCentrifugo";
import { useBridges } from "./useBridges";
import type { LedgerPeersTransport } from "@/lib/ledger-peers";

const accountId = "A".repeat(43);
const trust = { pinnedBridges: () => [], onChange: () => () => {} };
const runtime = { ...trust } as unknown as SecureEndpointRuntime;
const jwt = `a.${btoa(JSON.stringify({ exp: 4102444800 }))}.c`;
const ledgerChain = { genesis: { payload: {}, signature: {} }, transitions: [] };
function fakeLedger() { return { offer: vi.fn(async () => {}), refresh: vi.fn(async () => {}), noteHead: vi.fn(async () => {}) }; }
function ledgerSub(): FakeSub {
  const found = mocks.subs.filter(sub => sub.channel === `bridges:ledger#${accountId}`);
  expect(found).toHaveLength(1);
  return found[0];
}
const fire = (sub: FakeSub, event: string, ctx: Parameters<Handler>[0] = {}) => { for (const handler of sub.handlers.get(event) ?? []) handler(ctx); };
const fireClient = (event: string, ctx: unknown = {}) => { act(() => { for (const [name, handler] of mocks.clientOn) if (name === event) handler(ctx); }); };
beforeEach(() => {
  mocks.subs.length = 0; mocks.removed.length = 0; mocks.secure.length = 0; mocks.getToken.length = 0; mocks.clientOn.length = 0; mocks.presence.length = 0;
  mocks.presenceResult = null; mocks.clients.length = 0; mocks.commands.length = 0; mocks.transports.length = 0;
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
  const asks = () => (mocks.secure[0] as unknown as { request: ReturnType<typeof vi.fn> }).request.mock.calls.map(([command]) => command as { type: string; payload: unknown })
    .filter(command => command.type === "get_direct_address");

  it("asks a bridge once it is ready and remembers its answer", async () => {
    const trustState = readyRuntime();
    const ledger = fakeLedger();
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: trustState.runtime, ledger }));
    const secure = mocks.secure[0] as unknown as { request: ReturnType<typeof vi.fn> };
    secure.request.mockImplementation(async (command: { requestId: string }) => ({ requestId: command.requestId, success: true, data: { bridgeId: "bridge-1", address, localPort: 42420 } }));
    expect(asks()).toEqual([]);
    act(() => trustState.ready());
    await vi.waitFor(() => expect((mocks.transports[0] as { remembered: unknown[] }).remembered).toEqual([["bridge-1", address, 42420]]));
    expect(asks()).toEqual([{ type: "get_direct_address", requestId: expect.any(String), payload: { bridgeId: "bridge-1" } }]);
    // Later trust changes do not ask again.
    act(() => trustState.ready());
    expect(asks()).toHaveLength(1);
  });

  it("asks again after a failed answer, with a growing pause, and gives up after a few tries", async () => {
    vi.useFakeTimers();
    try {
      const trustState = readyRuntime();
      const ledger = fakeLedger();
      renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: trustState.runtime, ledger }));
      const secure = mocks.secure[0] as unknown as { request: ReturnType<typeof vi.fn> };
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
      expect((mocks.transports[0] as { remembered: unknown[] }).remembered).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

describe("account ledger channel", () => {
  it("subscribes once to bridges:ledger#<accountId> and feeds only this account's own publications to the ledger client", () => {
    const ledger = fakeLedger();
    const { unmount } = renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: runtime, ledger }));
    const sub = ledgerSub(); expect(sub.subscribe).toHaveBeenCalledOnce();
    fire(sub, "publication", { data: { type: "ledger", ledger: ledgerChain }, info: { user: accountId } });
    expect(ledger.offer).toHaveBeenCalledExactlyOnceWith(ledgerChain);
    // A head is a throttled hint for the client, never a direct refresh (flooding must not exhaust the read limit).
    fire(sub, "publication", { data: { type: "ledger_head", head: "h".repeat(43), revision: 3 }, info: { user: accountId } });
    expect(ledger.noteHead).toHaveBeenCalledExactlyOnceWith("h".repeat(43), 3); expect(ledger.refresh).not.toHaveBeenCalled();
    // Another account's publication, a server-API publish without client info, and malformed shapes are dropped.
    fire(sub, "publication", { data: { type: "ledger", ledger: ledgerChain }, info: { user: "B".repeat(43) } });
    fire(sub, "publication", { data: { type: "ledger", ledger: ledgerChain } });
    fire(sub, "publication", { data: { type: "ledger", ledger: ledgerChain, extra: true }, info: { user: accountId } });
    fire(sub, "publication", { data: { type: "ledger_head", head: "h", revision: -1 }, info: { user: accountId } });
    fire(sub, "publication", { data: ledgerChain, info: { user: accountId } });
    expect(ledger.offer).toHaveBeenCalledOnce(); expect(ledger.noteHead).toHaveBeenCalledOnce(); expect(ledger.refresh).not.toHaveBeenCalled();
    unmount(); expect(mocks.removed).toContain(`bridges:ledger#${accountId}`);
  });

  it("every (re)subscribe refreshes the ledger, since pushes may have been missed", () => {
    const ledger = fakeLedger();
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: runtime, ledger }));
    const sub = ledgerSub(); fire(sub, "subscribed"); fire(sub, "subscribed");
    expect(ledger.refresh).toHaveBeenCalledTimes(2); expect(ledger.offer).not.toHaveBeenCalled();
  });

  it("every relay token renewal re-reads the ledger after the token is minted; Solo renewals do not", async () => {
    const ledger = fakeLedger(); const refresher = vi.fn(async () => "fresh-token");
    const nearExpiry = `a.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 }))}.c`;
    renderHook(() => useCentrifugo(nearExpiry, "wss://relay.test", accountId, { securityRuntime: runtime, ledger, tokenRefresher: refresher }));
    expect(ledger.refresh).not.toHaveBeenCalled();
    await expect(mocks.getToken[0]()).resolves.toBe("fresh-token");
    expect(refresher).toHaveBeenCalledOnce(); expect(ledger.refresh).toHaveBeenCalledOnce();
    refresher.mockRejectedValueOnce(new Error("unauthorized"));
    await expect(mocks.getToken[0]()).rejects.toThrow("unauthorized"); expect(ledger.refresh).toHaveBeenCalledOnce();
    const soloRefresher = vi.fn(async () => "solo-token");
    renderHook(() => useCentrifugo(nearExpiry, "ws://lan.test", "solo", { securityRuntime: runtime, tokenRefresher: soloRefresher }));
    await expect(mocks.getToken[1]()).resolves.toBe("solo-token");
    expect(soloRefresher).toHaveBeenCalledOnce(); expect(ledger.refresh).toHaveBeenCalledOnce();
  });

  it("a failing ledger client never breaks the connection", async () => {
    const ledger = { offer: vi.fn(async () => { throw new Error("invalid_ledger"); }), refresh: vi.fn(async () => { throw new Error("network_unavailable"); }),
      noteHead: vi.fn(() => { throw new Error("ledger_head_invalid"); }) };
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: runtime, ledger }));
    const sub = ledgerSub();
    expect(() => fire(sub, "publication", { data: { type: "ledger", ledger: ledgerChain }, info: { user: accountId } })).not.toThrow();
    expect(() => fire(sub, "publication", { data: { type: "ledger_head", head: "h", revision: 1 }, info: { user: accountId } })).not.toThrow();
    expect(() => fire(sub, "subscribed")).not.toThrow();
    await Promise.resolve();
  });

  it("Solo/local (no ledger) never subscribe to a ledger channel; the commands channel uses the shared helper", () => {
    renderHook(() => useCentrifugo(jwt, "ws://lan.test", "solo", { securityRuntime: runtime }));
    expect(mocks.subs.some(sub => sub.channel.startsWith("bridges:ledger"))).toBe(false);
    expect(mocks.secure[0]?.userId).toBe("solo");
  });
});

describe("account ledger agreement step (LedgerPeers)", () => {
  const endpoint = { version: 1, id: "E".repeat(43), ownerId: accountId, kind: "browser", publicKey: "P".repeat(87) };
  const accountRuntime = { ...trust, identity: { endpoint } } as unknown as SecureEndpointRuntime;
  /** A signed head announcement's exact shape (parseHeadAnnouncement accepts it; its signature is never checked here). */
  const announcement = { type: "ledger_head", version: 1, accountId, kind: "bridge", keyId: "studio", head: `${"h".repeat(42)}A`, revision: 3, at: 1, signature: `${"s".repeat(85)}A` };
  function fakePeers() {
    const detach = vi.fn();
    return { detach, attach: vi.fn((_transport: LedgerPeersTransport) => detach), setOnline: vi.fn(), receive: vi.fn(), channelSubscribed: vi.fn() };
  }

  it("attaches this connection (its endpoint, encrypted RPC, ledger channel), feeds it announcements, subscribes and presence; detaches on unmount", async () => {
    const ledger = fakeLedger(); const peers = fakePeers();
    const { unmount } = renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger, ledgerPeers: peers }));
    expect(peers.attach).toHaveBeenCalledOnce();
    const transport = peers.attach.mock.calls[0][0];
    expect(transport.self).toBe(endpoint);
    // One encrypted request/response command to one computer, through this connection's SecureMessageClient.
    const answer = await transport.request("studio", "ledger_head", { bridgeId: "studio" }) as { data: { echo: { requestId: string } } };
    expect(mocks.secure[0].request).toHaveBeenCalledExactlyOnceWith({ type: "ledger_head", requestId: expect.any(String), payload: { bridgeId: "studio" } });
    expect(answer.data.echo.requestId).toMatch(/^[0-9a-f-]{36}$/);
    // This browser's own announcement goes out on the ledger subscription.
    const sub = ledgerSub();
    await transport.publish(announcement as never);
    expect(sub.publish).toHaveBeenCalledExactlyOnceWith(announcement);
    // Every (re)subscribe: the client refreshes and the agreement step announces/compares.
    fire(sub, "subscribed");
    expect(ledger.refresh).toHaveBeenCalledOnce(); expect(peers.channelSubscribed).toHaveBeenCalledOnce();
    // Announcements of this account go to the agreement step only; others' and server-API ones are dropped like any publication.
    fire(sub, "publication", { data: announcement, info: { user: accountId } });
    fire(sub, "publication", { data: announcement, info: { user: "B".repeat(43) } });
    fire(sub, "publication", { data: announcement });
    fire(sub, "publication", { data: { ...announcement, extra: 1 }, info: { user: accountId } });
    expect(peers.receive).toHaveBeenCalledExactlyOnceWith(announcement);
    expect(ledger.noteHead).not.toHaveBeenCalled(); expect(ledger.offer).not.toHaveBeenCalled();
    // The bare head hint is still the client's.
    fire(sub, "publication", { data: { type: "ledger_head", head: "h".repeat(43), revision: 3 }, info: { user: accountId } });
    expect(ledger.noteHead).toHaveBeenCalledOnce(); expect(peers.receive).toHaveBeenCalledOnce();
    // The presence subscription supplies the connected set and invalidates it immediately when reconnecting.
    mocks.presenceResult = { clients: { c1: { connInfo: { bridgeId: "studio" } }, c2: { connInfo: { user: "x" } } } };
    const presence = mocks.subs.find(s => s.channel === `bridges:presence#${accountId}`)!;
    presence.state = "subscribed";
    fire(presence, "subscribed");
    await act(async () => { await Promise.resolve(); });
    expect(mocks.presence).toEqual([`bridges:presence#${accountId}`]);
    expect(peers.setOnline).toHaveBeenLastCalledWith(["studio"]);
    presence.state = "subscribing";
    fire(presence, "subscribing");
    expect(peers.setOnline).toHaveBeenLastCalledWith([]);
    unmount();
    expect(peers.detach).toHaveBeenCalledOnce();
  });

  it("transport.ready resolves once connected with the commands and ledger channels subscribed; presence is a fresh read of bridges:presence", async () => {
    const peers = fakePeers(); const ledger = fakeLedger();
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger, ledgerPeers: peers }));
    const transport = peers.attach.mock.calls[0][0];
    const raw = mocks.clients[0]; const sub = ledgerSub(); const commands = mocks.commands[0];
    let ready = 0;
    const wait = () => { void transport.ready().then(() => { ready += 1; }); };
    const flush = () => act(async () => { await Promise.resolve(); });
    wait(); wait();
    raw.state = "connected"; fireClient("connected"); await flush();
    expect(ready).toBe(0);
    sub.state = "subscribed"; fire(sub, "subscribed"); await flush();
    expect(ready).toBe(0);
    commands.state = "subscribed"; for (const handler of commands.handlers.get("subscribed") ?? []) handler(); await flush();
    expect(ready).toBe(2);
    await expect(transport.ready()).resolves.toBeUndefined();
    const presence = mocks.subs.find(s => s.channel === `bridges:presence#${accountId}`)!;
    await expect(transport.presence()).rejects.toThrow();
    presence.state = "subscribed";
    mocks.presence.length = 0;
    mocks.presenceResult = { clients: { c1: { connInfo: { bridgeId: "studio" } }, c2: { connInfo: { bridgeId: "studio" } }, c3: { connInfo: { user: "x" } } } };
    await expect(transport.presence()).resolves.toEqual(["studio"]);
    expect(mocks.presence).toEqual([`bridges:presence#${accountId}`]);
  });

  it("shares event-driven bridge discovery with the dashboard and repairs a missed leave within a minute", async () => {
    vi.useFakeTimers();
    try {
      const peers = fakePeers(); const ledger = fakeLedger();
      mocks.presenceResult = { clients: { a: { connInfo: { bridgeId: "studio" } } } };
      const hook = renderHook(() => {
        const connection = useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger, ledgerPeers: peers });
        return useBridges(connection.client, accountId);
      });
      const presence = mocks.subs.find(s => s.channel === `bridges:presence#${accountId}`)!;
      presence.state = "subscribed";
      await act(async () => { fire(presence, "subscribed"); });
      const ids = () => hook.result.current.bridges.map(bridge => bridge.bridgeId);
      expect(ids()).toEqual(["studio"]);
      await act(async () => { fire(presence, "join", { info: { client: "b", connInfo: { bridgeId: "air" } } }); });
      expect(ids()).toEqual(["air", "studio"]);
      expect(peers.setOnline).toHaveBeenLastCalledWith(["studio", "air"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
      expect(mocks.presence).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(ids()).toEqual(["studio"]);
      expect(peers.setOnline).toHaveBeenLastCalledWith(["studio"]);
      expect(mocks.presence).toHaveLength(2);
      hook.unmount();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(mocks.presence).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("preserves joins and leaves during discovery and ignores a pre-disconnect reply after reconnect", async () => {
    const peers = fakePeers(); const ledger = fakeLedger();
    const hook = renderHook(() => {
      const connection = useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger, ledgerPeers: peers });
      return useBridges(connection.client, accountId);
    });
    const presence = mocks.subs.find(sub => sub.channel === `bridges:presence#${accountId}`)!;
    const ids = () => hook.result.current.bridges.map(bridge => bridge.bridgeId);
    const initial = Promise.withResolvers<unknown>();
    mocks.presenceResult = initial.promise;
    presence.state = "subscribed";
    await act(async () => {
      fire(presence, "subscribed");
      fire(presence, "join", { info: { client: "air", connInfo: { bridgeId: "air" } } });
      fire(presence, "leave", { info: { client: "gone" } });
      initial.resolve({ clients: { gone: { connInfo: { bridgeId: "gone" } }, studio: { connInfo: { bridgeId: "studio" } } } });
    });
    expect(ids()).toEqual(["air", "studio"]);

    const stale = Promise.withResolvers<unknown>();
    mocks.presenceResult = stale.promise;
    const agreement = peers.attach.mock.calls[0][0].presence();
    presence.state = "subscribing";
    act(() => fire(presence, "subscribing"));
    expect(ids()).toEqual([]);
    presence.state = "subscribed";
    mocks.presenceResult = { clients: { other: { connInfo: { bridgeId: "other" } } } };
    await act(async () => { fire(presence, "subscribed"); });
    await act(async () => {
      stale.resolve({ clients: { air: { connInfo: { bridgeId: "air" } } } });
      await expect(agreement).rejects.toThrow();
    });
    expect(ids()).toEqual(["other"]);
    expect(peers.setOnline).toHaveBeenLastCalledWith(["other"]);
    hook.unmount();
  });

  it("skips background polling, refreshes on return and expires relay-only evidence after repeated failures", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get");
    try {
      const peers = fakePeers(); const ledger = fakeLedger();
      const hook = renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger, ledgerPeers: peers }));
      const presence = mocks.subs.find(sub => sub.channel === `bridges:presence#${accountId}`)!;
      mocks.presenceResult = { clients: { a: { connInfo: { bridgeId: "studio" } } } };
      presence.state = "subscribed";
      await act(async () => { fire(presence, "subscribed"); });
      hidden.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(mocks.presence).toHaveLength(1);
      mocks.presenceResult = { clients: { b: { connInfo: { bridgeId: "air" } } } };
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(peers.setOnline).toHaveBeenLastCalledWith(["air"]);
      mocks.presenceResult = Error("presence failed");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peers.setOnline).toHaveBeenLastCalledWith(["air"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peers.setOnline).toHaveBeenLastCalledWith([]);
      hook.unmount();
    } finally { hidden.mockRestore(); vi.useRealTimers(); }
  });

  it("a ledger client without an agreement step (not the page's) attaches nothing; announcements are still never given to the client", () => {
    const ledger = fakeLedger();
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger }));
    const sub = ledgerSub();
    fire(sub, "publication", { data: announcement, info: { user: accountId } });
    expect(ledger.noteHead).not.toHaveBeenCalled(); expect(ledger.offer).not.toHaveBeenCalled();
    fireClient("connected");
    expect(mocks.presence).toEqual([]);
  });

  it("a failing agreement step never breaks the connection", () => {
    const ledger = fakeLedger();
    const peers = { attach: vi.fn(() => () => {}), setOnline: vi.fn(), receive: vi.fn(() => { throw new Error("boom"); }), channelSubscribed: vi.fn(() => { throw new Error("boom"); }) };
    renderHook(() => useCentrifugo(jwt, "wss://relay.test", accountId, { securityRuntime: accountRuntime, ledger, ledgerPeers: peers }));
    const sub = ledgerSub();
    expect(() => fire(sub, "publication", { data: announcement, info: { user: accountId } })).not.toThrow();
    expect(() => fire(sub, "subscribed")).not.toThrow();
    expect(ledger.refresh).toHaveBeenCalledOnce();
  });

  it("Solo/local (no ledger) never attach one, even when given", () => {
    const peers = fakePeers();
    renderHook(() => useCentrifugo(jwt, "ws://lan.test", "solo", { securityRuntime: runtime, ledgerPeers: peers }));
    expect(peers.attach).not.toHaveBeenCalled();
  });
});

describe("parseLedgerMessage", () => {
  it("accepts exactly the two publication shapes", () => {
    expect(parseLedgerMessage({ type: "ledger", ledger: ledgerChain })).toEqual({ type: "ledger", ledger: ledgerChain });
    expect(parseLedgerMessage({ type: "ledger_head", head: "abc", revision: 0 })).toEqual({ type: "ledger_head", head: "abc", revision: 0 });
    for (const value of [null, [], "ledger", { type: "ledger" }, { type: "ledger", ledger: null }, { type: "ledger", ledger: {}, x: 1 },
      { type: "ledger_head", head: "", revision: 1 }, { type: "ledger_head", head: "a", revision: 1.5 }, { type: "ledger_head", head: "a" },
      { type: "ledger_head", head: "a", revision: 1, extra: 1 }, { type: "security_nudge", scope: "account" }]) {
      expect(parseLedgerMessage(value)).toBeNull();
    }
  });
});
