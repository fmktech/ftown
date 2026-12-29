// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { BridgeRpc } from "@/hooks/useBridgeRpc";
import { useSessions } from "@/hooks/useSessions";
import type { MessageClient } from "@/lib/message-client";
import type { CommandResponse, Session, SessionCard } from "@/types";
import { demoInput, smallDemo } from "./demo";
import { buildMapModel, reviewKey } from "./model";
import { useReviews } from "./useReviews";

const at = "2026-01-01T00:00:00Z", card = (more: Partial<SessionCard> = {}): SessionCard => ({ state: "waiting_review", headline: "Three pages", updatedAt: at, reviewId: "one", ...more });
const agent = (id: string, own: SessionCard): Session => ({ id, name: id, bridgeId: "oak", command: "claude", status: "running", createdAt: at, updatedAt: at, card: own }) as Session;
let away: ReadonlySet<string>, dismiss: (ids: readonly string[]) => void;
const send = vi.fn(async (_session: Session, _gone: boolean) => {});
function Page({ sessions }: { sessions: Session[] }) { const got = useReviews({ sessions, dismissReview: send }, "me"); ({ away, dismiss } = got); return <>{got.line}</>; }
const go = (ids: string[]) => act(async () => { dismiss(ids); }), press = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });

beforeEach(() => { localStorage.clear(); send.mockReset().mockResolvedValue(undefined); });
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
    const { sessions } = useSessions(client, "user", rpc), got = useReviews({ sessions, dismissReview: send }, "me"); list = sessions; ({ away, dismiss } = got);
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
