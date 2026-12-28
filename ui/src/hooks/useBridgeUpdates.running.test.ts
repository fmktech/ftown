// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { BridgeUpdatesController, UPDATE_LOOK_MS, useBridgeUpdates } from "./useBridgeUpdates";
import type { Command, CommandResponse } from "@/types";
import type { BridgeUpdateOperation, BridgeUpdateStatus } from "../../../bridge/src/update-protocol";

const MINUTE = 60_000, MANUAL = /manual ftown upgrade/, WAITS = "Reconnecting to check update status.";
const LONG = "No answer from the selected computer for 3 minutes. The update may still be running, or it may have failed. This page keeps checking.";
const FAILED = "The update may have failed. If the selected computer does not come back, set ftown up by hand as described below.";
const status = (overrides: Partial<BridgeUpdateStatus> = {}): BridgeUpdateStatus => ({
  schema: 1, bridgeId: "a", currentVersion: "1.0.0", latestVersion: "1.1.0", checkedAt: "2026-10-28T00:00:00Z",
  availability: "available", canUpdate: true, blockedReason: null, operation: null, manualCommand: "npx ftown@1.1.0 setup", ...overrides,
});
const good = (data: unknown): CommandResponse => ({ requestId: "r", success: true, data });
/** What a computer answers between its start and the moment it is ready for commands. */
const early: CommandResponse = { requestId: "r", success: false, error: "bridge_offline" };
type Answer = CommandResponse | Error | "never";

/** One computer that answers with `answer`, a clock that only the test moves, and everything the window said. */
function lab() {
  let now = 1_000_000, n = 0; const said: string[] = [];
  const world = { answer: good(status()) as Answer, reads: 0, start: undefined as CommandResponse | undefined };
  const send = (command: Command): Promise<CommandResponse> => {
    if (command.type === "update_bridge") return Promise.resolve(world.start ?? good({ bridgeId: "a", operation: { ...running("staging"), id: (command.payload as { operationId: string }).operationId } }));
    world.reads++;
    return world.answer === "never" ? new Promise(() => {}) : world.answer instanceof Error ? Promise.reject(world.answer) : Promise.resolve(world.answer);
  };
  const c = new BridgeUpdatesController(send, () => { const { message } = c.get("a"); if (message && said.at(-1) !== message) said.push(message); }, () => `id-${++n}`, () => now);
  const operation = (phase: BridgeUpdateOperation["phase"], error: string | null = null) => ({ ...running(phase), id: c.get("a").operation!.id, error });
  /** The timer: as many looks as fit into this time. */
  const pass = async (ms: number, every = UPDATE_LOOK_MS) => { for (let gone = 0; gone < ms; gone += every) { now += every; c.look(); await settled(); } };
  return { c, said, world, operation, pass, jump: (ms: number) => { now += ms; },
    away: () => { c.setActive([]); }, back: async () => { for (const id of c.setActive(["a"])) void c.check(id); await settled(); },
    asked: async () => { c.setActive(["a"]); await c.check("a"); world.answer = good(status()); await c.update("a"); await settled(); said.length = 0; } };
}
const running = (phase: BridgeUpdateOperation["phase"]): BridgeUpdateOperation => ({ id: "op", targetVersion: "1.1.0", phase, startedAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:01Z", error: null });
const settled = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const done = (operation: BridgeUpdateOperation) => good(status({ currentVersion: "1.1.0", availability: "current", canUpdate: false, operation }));

describe("an update that was asked for", () => {
  it.each<[string, Answer]>([["a computer that is not ready yet", early], ["a thrown error", new Error("INTERRUPTED")], ["an answer nobody can read", good({ schema: 9 })]])(
    "takes %s after the restart for no verdict", async (_name, answer) => {
      const t = lab(); await t.asked(); t.away(); t.world.answer = answer; await t.back();
      expect(t.c.get("a")).toMatchObject({ message: WAITS, loading: false }); expect(t.c.get("a").operation).not.toBeNull();
      t.world.answer = done(t.operation("succeeded")); await t.pass(UPDATE_LOOK_MS);
      expect(t.c.get("a")).toMatchObject({ complete: true, operation: null, message: "Update completed and the computer reconnected." });
      expect(t.said.filter(m => MANUAL.test(m))).toEqual([]);
      // It is over: nobody asks or counts any more.
      const { reads } = t.world; await t.pass(11 * MINUTE); expect(t.world.reads).toBe(reads); expect(t.c.get("a")).toMatchObject({ complete: true, message: "Update completed and the computer reconnected." });
    });
  it("does not speak of a reconnection while the computer is still there", async () => {
    const t = lab(); await t.asked(); t.world.answer = good(status({ operation: t.operation("staging") })); await t.pass(UPDATE_LOOK_MS);
    t.world.answer = early; await t.pass(UPDATE_LOOK_MS);
    expect(t.c.get("a").message).toBe("Checking the update and reconnection."); expect(t.c.get("a").status?.operation?.phase).toBe("staging");
  });
  it("says that this device may not ask", async () => {
    const t = lab(); await t.asked(); t.world.answer = { requestId: "r", success: false, error: "x", data: { code: "permission_denied" } };
    await t.pass(4 * MINUTE); expect(t.c.get("a").message).toMatch(/cannot read update information/);
    // That was an answer: only the silence after it counts.
    t.away(); await t.pass(3 * MINUTE - UPDATE_LOOK_MS); expect(t.said).not.toContain(LONG); await t.pass(UPDATE_LOOK_MS); expect(t.said.at(-1)).toBe(LONG);
  });
  it("counts from an answer that this device may not ask", async () => {
    const t = lab(); await t.asked(); t.world.answer = early; await t.pass(2 * MINUTE);
    t.world.answer = { requestId: "r", success: false, error: "x", data: { code: "permission_denied" } }; await t.pass(UPDATE_LOOK_MS);
    t.world.answer = early; await t.pass(2 * MINUTE); expect(t.said).not.toContain(LONG);
  });
  it("counts from the click when no answer comes at all", async () => {
    const t = lab(); t.c.setActive(["a"]); await t.c.check("a"); t.world.answer = "never"; await t.c.update("a"); await t.pass(3 * MINUTE); expect(t.c.get("a").message).toBe(LONG);
  });
  it("counts nothing when the computer refused to start it", async () => {
    const t = lab(); t.c.setActive(["a"]); await t.c.check("a"); t.world.start = { requestId: "r", success: false, error: "x", data: { code: "bridge_busy" } }; await t.c.update("a");
    const { reads } = t.world; await t.pass(4 * MINUTE); expect(t.world.reads).toBe(reads); expect(t.c.get("a")).toMatchObject({ operation: null, message: "Update could not be started. Check the status and manual instructions." });
  });
  it("tells at once that it failed", async () => {
    const t = lab(); await t.asked(); t.away(); t.world.answer = good(status({ operation: t.operation("failed", "No space left") })); await t.back();
    expect(t.c.get("a")).toMatchObject({ operation: null, complete: false, message: null }); expect(t.c.get("a").status?.operation?.error).toBe("No space left");
  });
  it.each<[string, Answer | "away"]>([["fails to answer", early], ["stays away", "away"], ["leaves a read open", "never"]])("says after 3 and after 10 minutes that the computer %s", async (_name, answer) => {
    const t = lab(); await t.asked(); t.away(); if (answer !== "away") { t.world.answer = answer; await t.back(); }
    await t.pass(3 * MINUTE - UPDATE_LOOK_MS); expect(t.c.get("a")).toMatchObject({ message: WAITS }); expect(t.c.get("a").silent).toBeFalsy();
    await t.pass(UPDATE_LOOK_MS); expect(t.c.get("a")).toMatchObject({ message: LONG, silent: true, byHand: false, status: null });
    await t.pass(7 * MINUTE - UPDATE_LOOK_MS); expect(t.c.get("a").message).toBe(LONG);
    await t.pass(UPDATE_LOOK_MS); expect(t.c.get("a")).toMatchObject({ message: FAILED, silent: true, byHand: true });
    await t.pass(MINUTE); expect(t.said).toEqual([WAITS, LONG, FAILED]);
    t.away(); t.world.answer = done(t.operation("succeeded")); await t.back();
    expect(t.c.get("a")).toMatchObject({ complete: true, operation: null, message: "Update completed and the computer reconnected." }); expect(t.c.get("a").silent).toBeFalsy(); expect(t.c.get("a").byHand).toBeFalsy();
  });
  it("keeps the words when the computer comes and goes without a useful answer", async () => {
    const t = lab(); await t.asked(); t.away(); await t.pass(3 * MINUTE); t.world.answer = early; await t.back(); expect(t.c.get("a").message).toBe(LONG); t.away(); expect(t.c.get("a").message).toBe(LONG);
  });
  it("counts anew after a useful answer, and an update of 5 minutes ends well", async () => {
    const t = lab(); await t.asked(); t.world.answer = early; await t.pass(2 * MINUTE);
    t.world.answer = good(status({ operation: t.operation("staging") })); await t.pass(UPDATE_LOOK_MS);
    t.world.answer = early; await t.pass(2 * MINUTE + 50_000); t.world.answer = done(t.operation("succeeded")); await t.pass(UPDATE_LOOK_MS);
    expect(t.c.get("a").complete).toBe(true); expect(t.said).not.toContain(LONG);
  });
  it("does not count the time in which the page slept", async () => {
    const t = lab(); await t.asked(); t.away(); t.jump(20 * MINUTE); await t.pass(UPDATE_LOOK_MS); expect(t.c.get("a").message).toBe(WAITS);
    // A hidden page looks once a minute: it tells later, not sooner.
    await t.pass(10 * MINUTE, MINUTE); expect(t.c.get("a").message).toBe(WAITS);
  });
  it("starts its count with the update", async () => {
    const t = lab(); await t.asked(); t.away(); await t.pass(4 * MINUTE); t.world.answer = good(status({ operation: t.operation("failed") })); await t.back();
    t.world.answer = good(status()); await t.c.check("a"); await t.c.update("a"); t.away(); expect(t.c.get("a").message).toBe(WAITS);
  });
});

describe("without an update that was asked for here", () => {
  it("asks a computer that is not ready yet again soon, for at most a minute", async () => {
    const t = lab(); t.world.answer = early; await t.back();
    expect(t.c.get("a")).toMatchObject({ loading: true, message: "The selected computer does not answer yet. ftown asks again." }); expect(t.world.reads).toBe(1);
    await t.pass(MINUTE - UPDATE_LOOK_MS); expect(t.said.filter(m => MANUAL.test(m))).toEqual([]); expect(t.world.reads).toBe(20);
    await t.pass(UPDATE_LOOK_MS); expect(t.c.get("a")).toMatchObject({ loading: false }); expect(t.c.get("a").message).toMatch(MANUAL);
    const reads = t.world.reads; await t.pass(MINUTE); expect(t.world.reads).toBe(reads);
    await t.c.checkIfStale("a"); expect(t.c.get("a").message).toMatch(MANUAL); // not a new minute
    t.away(); await t.back(); expect(t.c.get("a").message).toMatch(/does not answer yet/); // a new connection is
  });
  it("shows what the computer says as soon as it is ready", async () => {
    const t = lab(); t.world.answer = early; await t.back(); t.world.answer = good(status()); await t.pass(UPDATE_LOOK_MS);
    expect(t.c.get("a")).toMatchObject({ loading: false, message: null }); expect(t.c.get("a").status?.latestVersion).toBe("1.1.0");
    const { reads } = t.world; await t.pass(MINUTE); expect(t.world.reads).toBe(reads);
  });
  it.each<[string, Answer]>([["refuses", { requestId: "r", success: false, error: "Unknown command" }], ["does not answer in time", { requestId: "r", success: false, error: "No answer", data: { code: "bridge_offline" } }], ["throws", new Error("x")]])(
    "still names the upgrade by hand when an older computer %s", async (_name, answer) => {
      const t = lab(); t.world.answer = answer; await t.back(); expect(t.c.get("a").message).toMatch(MANUAL); const { reads } = t.world; await t.pass(MINUTE); expect(t.world.reads).toBe(reads);
    });
});

describe("the timer of the page", () => {
  beforeEach(() => { vi.useFakeTimers(); }); afterEach(() => { cleanup(); vi.useRealTimers(); });
  it("also counts for a computer that stays away", async () => {
    const send = vi.fn(async (command: Command) => command.type === "update_bridge" ? good({}) : good(status()));
    const hook = renderHook(({ ids }) => useBridgeUpdates(send, ids), { initialProps: { ids: ["a", "b"] } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); await act(async () => { await hook.result.current.update("a"); });
    hook.rerender({ ids: ["b"] }); expect(hook.result.current.get("a").message).toBe(WAITS);
    // Another computer comes and goes meanwhile.
    for (let i = 0; i < 90; i++) { await act(async () => { await vi.advanceTimersByTimeAsync(2_000); }); hook.rerender({ ids: i % 2 ? ["b"] : [] }); }
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * UPDATE_LOOK_MS); });
    expect(hook.result.current.get("a").message).toBe(LONG);
  });
});
