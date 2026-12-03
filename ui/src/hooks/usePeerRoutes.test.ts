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
    expect(refresh.mock.calls).toEqual([["air"]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(46_000); });
    expect(hook.result.current.routes.get("air")?.gateway).toBe("b");
    expect(setPeerRoutes).toHaveBeenLastCalledWith(new Map([["air", "b"]]));
    revoked = true; hook.rerender({ generation: 1 });
    expect(hook.result.current.routes.size).toBe(0);
    expect(setPeerRoutes).toHaveBeenLastCalledWith(new Map());
  } finally { hook.unmount(); }
});
