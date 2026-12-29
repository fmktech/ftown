// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { BridgeRpc } from "@/hooks/useBridgeRpc";
import { useSessions } from "@/hooks/useSessions";
import type { MessageClient } from "@/lib/message-client";
import type { CommandResponse, Session, SessionCard } from "@/types";
import { demoInput, smallDemo } from "./demo";
import { buildMapModel, reviewKey, stuckKey } from "./model";
import type { MapNote } from "./types";
import { useReviews } from "./useReviews";

const at = "2026-01-01T00:00:00Z", card = (more: Partial<SessionCard> = {}): SessionCard => ({ state: "waiting_review", headline: "Three pages", updatedAt: at, reviewId: "one", ...more });
const agent = (id: string, own: SessionCard): Session => ({ id, name: id, bridgeId: "oak", command: "claude", status: "running", createdAt: at, updatedAt: at, card: own }) as Session;
let away: ReadonlySet<string>, dismiss: (notes: readonly Pick<MapNote, "kind" | "sessionId" | "key">[]) => void;
const send = vi.fn(async (_session: Session, _gone: boolean) => {}), unblock = vi.fn(async (_session: Session) => {});
let shown: Session[] = [];
function Page({ sessions }: { sessions: Session[] }) { shown = sessions; const got = useReviews({ sessions, dismissReview: send, dismissSessionBlock: unblock }, "me"); ({ away, dismiss } = got); return <>{got.line}</>; }
const go = (ids: string[], kind: MapNote["kind"] = "review") => act(async () => { dismiss(ids.map(sessionId => { const session = shown.find(({ id }) => id === sessionId)!; return { sessionId, kind, key: kind === "stuck" ? `block:${sessionId}@${session.block!.transitionKey}` : reviewKey(session) ?? "" }; })); }), press = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });

beforeEach(() => { localStorage.clear(); for (const way of [send, unblock]) way.mockReset().mockResolvedValue(undefined); });
afterEach(cleanup);

it("is away at once, and the computer keeps it from then on", async () => {
  const fig = agent("Fig", card()), { rerender } = render(<Page sessions={[fig]} />);
  await go(["Fig"]);
  expect([...away]).toEqual([reviewKey(fig)]); expect(send).toHaveBeenCalledExactlyOnceWith(fig, true); expect(screen.getByText("The review of Fig is dismissed.")).toBeTruthy();
  rerender(<Page sessions={[agent("Fig", card({ reviewDismissed: true }))]} />); expect([...away]).toEqual([]);
  await press("Undo"); expect(send).toHaveBeenLastCalledWith(fig, false); expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});
it("is there again with the reason when the computer refuses", async () => {
  send.mockRejectedValue(new Error("Not allowed.")); render(<Page sessions={[agent("Fig", card())]} />);
  await go(["Fig"]); expect(away.size).toBe(0); expect(screen.getByRole("alert").textContent).toBe("The review of Fig could not be changed. Not allowed.");
});
it("stays on this device with an older computer, until its card changes", async () => {
  const old = agent("Fig", card({ reviewId: undefined })), { rerender, unmount } = render(<Page sessions={[old]} />);
  await go(["Fig"]); expect(send).not.toHaveBeenCalled(); unmount();
  const again = render(<Page sessions={[old]} />); expect([...away]).toEqual([reviewKey(old)]);
  again.rerender(<Page sessions={[]} />); expect(away.size).toBe(1);
  again.rerender(<Page sessions={[agent("Fig", card({ reviewId: undefined, updatedAt: "2026-01-02T00:00:00Z" }))]} />); expect(away.size).toBe(0); void rerender;
});
it("is not decided by the list this device has kept, but by the first word of the computer", async () => {
  const old = agent("Fig", card({ reviewId: undefined })), kept = { ...old, card: undefined, lastKnownOnly: true } as Session, { rerender } = render(<Page sessions={[old]} />);
  for (const over of [undefined, card({ state: "working", reviewId: undefined }), card({ reviewId: undefined, updatedAt: "2026-01-02T00:00:00Z" })]) {
    rerender(<Page sessions={[old]} />); await go(["Fig"]);
    // A computer that is off: the kept list again and again.
    for (let i = 0; i < 3; i++) { rerender(<Page sessions={[{ ...kept }]} />); expect([...away]).toEqual([reviewKey(old)]); }
    rerender(<Page sessions={[old]} />); expect([...away]).toEqual([reviewKey(old)]);
    rerender(<Page sessions={[{ ...old, card: over }]} />); expect(away.size).toBe(0);
  }
});
it("holds for a question and a warning too", async () => {
  const asks = agent("Fig", card({ state: "blocked", reviewId: undefined, blockedOn: { kind: "human", text: "Which one?" } })), stuck = { ...agent("Plum", card({ state: "working", reviewId: undefined })), block: { transitionKey: "k", detectedAt: at } } as Session;
  const { rerender } = render(<Page sessions={[asks, stuck]} />); await go(["Fig"], "question"); await go(["Plum"], "stuck"); const both = [reviewKey(asks), stuckKey(stuck)]; expect([...away]).toEqual(both);
  rerender(<Page sessions={[asks, stuck].map(session => ({ ...session, card: undefined, block: undefined, lastKnownOnly: true }) as Session)} />); expect([...away]).toEqual(both);
  rerender(<Page sessions={[asks, stuck]} />); expect([...away]).toEqual(both);
  rerender(<Page sessions={[asks, stuck].map(session => ({ ...session, card: undefined, block: undefined }) as Session)} />); expect(away.size).toBe(0);
});
it("keeps no more than the newest 200, for agents that never come again", async () => {
  const many = Array.from({ length: 201 }, (_, i) => agent(`a${i}`, card({ reviewId: undefined }))); render(<Page sessions={many} />);
  await go(many.map(({ id }) => id)); expect(away.size).toBe(200); expect(away.has(reviewKey(many[0])!)).toBe(false); expect(away.has(reviewKey(many[200])!)).toBe(true);
});
/** The page's real list of sessions, from this device's store and from one computer. */
function loadPage() {
  const pin = { bridgeId: "oak", endpoint: { id: "key" }, permissions: ["read"] }, asked: string[] = [], hear = new Set<(answer: CommandResponse) => void>(), on = new Map<string, (data: unknown) => void>(), counted: number[] = [];
  const client = { getSubscription: () => null, removeSubscription: () => {}, newSubscription: () => ({ on: (event: string, listen: (data: unknown) => void) => { on.set(event, listen); }, subscribe: () => {}, unsubscribe: () => {}, removeAllListeners: () => {} }),
    securityRuntime: { identity: { endpoint: { id: "browser" } }, snapshot: () => [], pinnedBridges: () => [pin], bridge: () => pin, state: () => ({ status: "offline" }), onChange: () => () => {} } } as unknown as MessageClient;
  const rpc = { publishCommand: (command: { requestId: string }) => { asked.push(command.requestId); }, onResponse: (listen: (answer: CommandResponse) => void) => { hear.add(listen); return () => { hear.delete(listen); }; }, onSubscribed: (ready: () => void) => { ready(); return () => {}; } } as unknown as BridgeRpc;
  let list: Session[] = [];
  function Loaded() {
    const { sessions } = useSessions(client, "user", rpc), got = useReviews({ sessions, dismissReview: send, dismissSessionBlock: unblock }, "me"); list = shown = sessions; ({ away, dismiss } = got);
    const input = demoInput(smallDemo()); counted.push(buildMapModel({ ...input, computerOf: () => input.computerOf(input.sessions[0]), projects: [{ ...input.projects[0], roots: sessions.map(({ id }) => id) }], sessions, seen: got.away }).waiting.review.length); return null;
  }
  const { unmount } = render(<Loaded />);
  return { unmount, counted, list: () => list, answer: (...sessions: Session[]) => act(() => { for (const listen of hear) listen({ requestId: asked.at(-1)!, success: true, data: { bridgeId: "oak", sessions } } as CommandResponse); }), say: (session: Session) => act(() => { on.get("publication")!({ data: { type: "session_update", session } }); }) };
}
it("stays away after a reload with an older computer, is not counted for a moment, and is forgotten when it is over", async () => {
  const old = agent("Fig", card({ reviewId: undefined })), first = loadPage();
  first.answer(old); expect(first.counted.at(-1)).toBe(1); await go(["Fig"]); expect(first.counted.at(-1)).toBe(0); first.unmount();
  // The computer is off this time.
  const off = loadPage(); expect(off.list()).toMatchObject([{ id: "Fig", lastKnownOnly: true }]); expect(off.list()[0].card).toBeUndefined(); expect([...away]).toEqual([reviewKey(old)]); off.unmount();
  const page = loadPage(); page.answer({ ...old }); expect(page.list()).toEqual([old]);
  expect([...away]).toEqual([reviewKey(old)]); expect(new Set(page.counted)).toEqual(new Set([0]));
  page.say({ ...old, card: card({ state: "working", reviewId: undefined }) }); expect(away.size).toBe(0); page.unmount();
  const next = loadPage(); next.answer(old); expect(next.counted.at(-1)).toBe(1);
});
it("puts all away and back together, and only those that wait", async () => {
  const all = [agent("Fig", card()), agent("Plum", card({ reviewId: "two" })), agent("Pear", card({ state: "working", reviewId: undefined }))]; render(<Page sessions={all} />);
  await go(["Fig", "Plum", "Pear"]); expect(send.mock.calls.map(([session]) => session.id)).toEqual(["Fig", "Plum"]); expect(screen.getByText("2 reviews are dismissed.")).toBeTruthy();
  await press("Undo"); expect(send.mock.calls.slice(2).map(([session, gone]) => [session.id, gone])).toEqual([["Fig", false], ["Plum", false]]); expect(away.size).toBe(0);
});
it("goes by itself after ten seconds, but not when it failed", async () => {
  vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); }); render(<Page sessions={[agent("Fig", card())]} />); await go(["Fig"]);
  act(() => { vi.advanceTimersByTime(9_999); }); expect(screen.getByRole("status")).toBeTruthy(); act(() => { vi.advanceTimersByTime(1); }); expect(screen.queryByRole("status")).toBeNull(); expect(away.size).toBe(1);
  send.mockRejectedValue(new Error("Not allowed.")); await go(["Fig"]); act(() => { vi.advanceTimersByTime(60_000); }); expect(screen.getByRole("alert")).toBeTruthy();
});

const mapWith = (own: SessionCard, seen: string[] = []) => {
  const input = demoInput(smallDemo()); return buildMapModel({ ...input, seen: new Set(seen), sessions: input.sessions.map(session => session.id === "t2" ? { ...session, card: own } : session) });
};
it("takes the note and the counts from the map, and the agent stays", () => {
  const before = mapWith(card()), after = mapWith(card({ reviewDismissed: true })), here = mapWith(card(), ["review:t2@one"]);
  expect(before.waiting.review).toContain("t2"); expect(before.tiles.get("t2")!.notes.map(note => note.kind)).toContain("review");
  for (const map of [after, here]) {
    expect(map.waiting.review).not.toContain("t2"); expect(map.tiles.get("t2")!.notes.map(note => note.kind)).not.toContain("review");
    expect(map.tiles.get("t2")!.stateText).toBe("to review, dismissed"); expect(map.projects.find(({ name }) => name === "Tidepool")!.counts.map(({ state }) => state)).not.toContain("review");
  }
});
it("comes back for another review, not for another headline", () => {
  const away = ["review:t2@one"];
  expect(mapWith(card({ headline: "Four pages", updatedAt: "2026-01-03T00:00:00Z" }), away).waiting.review).not.toContain("t2");
  expect(mapWith(card({ reviewId: "two" }), away).waiting.review).toContain("t2");
});

it("does nothing when the agent has come to something else than the person saw", async () => {
  render(<Page sessions={[agent("Fig", card({ reviewId: "two" })), { ...agent("Plum", card({ state: "working" })), block: block() }]} />);
  await act(async () => { dismiss([{ kind: "review", sessionId: "Fig", key: "review:Fig@one" }, { kind: "stuck", sessionId: "Plum", key: "block:Plum@auth@other" }]); });
  expect(send).not.toHaveBeenCalled(); expect(unblock).not.toHaveBeenCalled(); expect(away.size).toBe(0); expect(screen.queryByRole("status")).toBeNull();
});
const human = (more: Partial<SessionCard> = {}) => card({ state: "blocked", headline: "Waits", blockedOn: { kind: "human", text: "Which colour?" }, ...more });
const block = (detectedAt = at): Session["block"] => ({ reason: "auth", source: "terminal", transitionKey: "auth@one", detectedAt }) as unknown as Session["block"];
it("puts a question from the card away, on the map too, until there is another", async () => {
  const fig = agent("Fig", human()); render(<Page sessions={[fig]} />);
  await go(["Fig"], "question"); expect(send).toHaveBeenCalledExactlyOnceWith(fig, true); expect(screen.getByText("The question of Fig is dismissed.")).toBeTruthy(); expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  expect(mapWith(human()).waiting.question).toContain("t2");
  for (const map of [mapWith(human({ reviewDismissed: true })), mapWith(human(), ["card:t2@one"])]) { expect(map.waiting.question).not.toContain("t2"); expect(map.tiles.get("t2")).toMatchObject({ state: "blocked", stateText: "asks you, dismissed", notes: [] }); }
  expect(mapWith(human({ reviewId: "two" }), ["card:t2@one"]).waiting.question).toContain("t2");
});
it("puts a warning away without a way back, and a new one shows", async () => {
  const stuck = (since?: string) => ({ ...agent("Fig", card({ state: "working" })), block: block(since) }), { rerender } = render(<Page sessions={[stuck()]} />);
  await go(["Fig"], "stuck"); expect(unblock).toHaveBeenCalledOnce(); expect(send).not.toHaveBeenCalled(); expect([...away]).toEqual([stuckKey(stuck())]);
  expect(screen.getByText("The warning of Fig is dismissed.")).toBeTruthy(); expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  const input = demoInput(smallDemo()), map = (seen: string[]) => buildMapModel({ ...input, seen: new Set(seen), sessions: input.sessions.map(session => session.id === "t2" ? { ...session, card: undefined, block: block() } : session) });
  expect(map([]).waiting.stuck).toContain("t2"); const without = map([`block:t2@auth@one@${at}`]); expect(without.waiting.stuck).not.toContain("t2"); expect(without.tiles.get("t2")!.state).not.toBe("stuck");
  rerender(<Page sessions={[stuck("2026-01-02T00:00:00Z")]} />); expect(away.size).toBe(0);
  unblock.mockRejectedValue(new Error("Not reached.")); await go(["Fig"], "stuck"); expect(away.size).toBe(0); expect(screen.getByRole("alert").textContent).toBe("The warning of Fig could not be changed. Not reached.");
});
