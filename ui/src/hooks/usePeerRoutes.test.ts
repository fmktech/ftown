// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MessageClient } from "@/lib/message-client";
import { usePeerRoutes } from "./usePeerRoutes";

afterEach(() => vi.useRealTimers());

it("expires a silent gateway, switches to another fresh report and stops using a revoked destination", async () => {
  vi.useFakeTimers();
  let revoked = false, firstReported = false;
  const readPeerRoutes = vi.fn(async (gateway: string) => {
    if (gateway === "a" && firstReported) return new Promise<never>(() => {});
    if (gateway === "a") firstReported = true;
    return { bridgeId: gateway, peers: [{ bridgeId: "air", label: "Air" }] };
  });
  const setPeerRoutes = vi.fn();
  const client = { readPeerRoutes, setPeerRoutes, securityRuntime: {
    bridge: () => ({ permissions: ["read"] }), state: (id: string) => ({ status: revoked && id === "air" ? "revoked" : "offline" }),
  } } as unknown as MessageClient;
  const refresh = vi.fn(), direct = new Set(["a", "b"]);
  const hook = renderHook(({ generation }) => usePeerRoutes(client, direct, generation, refresh), { initialProps: { generation: 0 } });
  try {
    await act(async () => {});
    expect(hook.result.current.routes.get("air")?.gateway).toBe("a");
    expect(refresh.mock.calls).toEqual([["a", true], ["b", true], ["air"]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(46_000); });
    expect(hook.result.current.routes.get("air")?.gateway).toBe("b");
    expect(setPeerRoutes).toHaveBeenLastCalledWith(new Map([["air", "b"]]));
    revoked = true; hook.rerender({ generation: 1 });
    expect(hook.result.current.routes.size).toBe(0);
    expect(setPeerRoutes).toHaveBeenLastCalledWith(new Map());
  } finally { hook.unmount(); }
});

it("loads a direct owner's session snapshot when its data channel opens after enrollment and again on reconnect", async () => {
  const client = { readPeerRoutes: async (bridgeId: string) => ({ bridgeId, peers: [] }), setPeerRoutes: vi.fn(),
    securityRuntime: { bridge: () => ({ permissions: ["read"] }), state: () => ({ status: "ready" }) },
  } as unknown as MessageClient;
  const refresh = vi.fn();
  const hook = renderHook(({ ids }) => usePeerRoutes(client, new Set(ids), 0, refresh), { initialProps: { ids: [] as string[] } });
  try {
    expect(refresh).not.toHaveBeenCalled();
    hook.rerender({ ids: ["air"] });
    await act(async () => {});
    hook.rerender({ ids: ["air"] });
    expect(refresh.mock.calls).toEqual([["air", true]]);
    hook.rerender({ ids: [] });
    hook.rerender({ ids: ["air"] });
    await act(async () => {});
    expect(refresh.mock.calls).toEqual([["air", true], ["air", true]]);
  } finally { hook.unmount(); }
});
