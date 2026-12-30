// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BridgeRpc } from "@/hooks/useBridgeRpc";
import { useSessions } from "@/hooks/useSessions";
import type { MessageClient } from "@/lib/message-client";
import type { Command, CommandResponse, Session, SessionCard } from "@/types";
import { demoInput, smallDemo } from "./demo";
import { buildMapModel, reviewKey } from "./model";
import { useReviews } from "./useReviews";

const at = "2026-01-01T00:00:00Z", card = (more: Partial<SessionCard> = {}): SessionCard => ({ state: "waiting_review", headline: "Three pages", updatedAt: at, reviewId: "one", ...more });
const agent = (id: string, own = card()): Session => ({ id, name: id, bridgeId: "oak", command: "claude", status: "running", createdAt: at, updatedAt: at, card: own }) as Session;

/** The page's real list and the map's reviews. The computer carries a command out when the test says so, in any order. */
function page(...agents: Session[]) {
  const kept = new Map(agents.map(session => [session.id, session])), way: { command: Command; answer: (response: CommandResponse) => void; lose: () => void }[] = [], sent: unknown[] = [];
  let hear = (_data: unknown) => {}, shown: Session[] = [], waiting: string[] = [], dismiss: ReturnType<typeof useReviews>["dismiss"] = () => {};
  const client = { getSubscription: () => null, removeSubscription: () => {}, newSubscription: () => ({ on: (event: string, listen: typeof hear) => { if (event === "publication") hear = listen; }, subscribe: () => {}, unsubscribe: () => {}, removeAllListeners: () => {} }) } as unknown as MessageClient;
  const rpc = { publishCommand: () => {}, onResponse: () => () => {}, onSubscribed: () => () => {}, sendCommand: (command: Command) => new Promise<CommandResponse>((answer, reject) => {
    const { sessionId, dismissed } = command.payload as { sessionId: string; dismissed: boolean }; sent.push([sessionId, dismissed]); way.push({ command, answer, lose: () => reject(new Error("dismiss_review timed out")) }); }) } as unknown as BridgeRpc;
  function TheMap({ list }: { list: ReturnType<typeof useSessions> }) {
    const got = useReviews(list, "me"), input = demoInput(smallDemo()); dismiss = got.dismiss;
    waiting = [...buildMapModel({ ...input, computerOf: () => input.computerOf(input.sessions[0]), projects: [{ ...input.projects[0], roots: list.sessions.map(({ id }) => id) }], sessions: list.sessions, seen: got.away }).waiting.review]; return <>{got.line}</>;
  }
  function Page({ map }: { map: boolean }) { const list = useSessions(client, "user", rpc); shown = list.sessions; return map ? <TheMap list={list} /> : null; }
  const view = render(<Page map />), say = (session: Session) => act(async () => { hear({ data: { type: "session_update", session } }); });
  /** Carries out the command that has this place among those still on the way. */
  const arrive = (place = 0, how: "answer" | "unreported" | "lost" | "refused" = "answer") => act(async () => {
    const [{ command, answer, lose }] = way.splice(place, 1), { sessionId, reviewId, dismissed } = command.payload as { sessionId: string; reviewId: string; dismissed: boolean }, before = kept.get(sessionId)!;
    if (how === "refused") return answer({ requestId: command.requestId, success: false, error: "Not allowed." });
    if (before.card!.reviewId === reviewId) { kept.set(sessionId, { ...before, card: { ...before.card!, reviewDismissed: dismissed || undefined } }); if (how !== "unreported") hear({ data: { type: "session_update", session: kept.get(sessionId) } }); }
    if (how === "lost") lose(); else answer({ requestId: command.requestId, success: true, data: { session: kept.get(sessionId) } });
  });
  return { sent, way, arrive, say, waiting: () => waiting, computer: (id: string) => !!kept.get(id)!.card!.reviewDismissed, change: (session: Session) => { kept.set(session.id, session); return say(session); },
    dismiss: (...ids: string[]) => act(async () => { dismiss(ids.map(id => ({ kind: "review", sessionId: id, key: reviewKey(shown.find(session => session.id === id)!)! }))); }),
    undo: () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); }), map: (on: boolean) => act(async () => { view.rerender(<Page map={on} />); }), ready: async () => { for (const session of agents) await say(session); } };
}
/** Everything that is on the way arrives, the newest first: as wrong as it can be. */
const settle = async ({ way, arrive }: ReturnType<typeof page>) => { while (way.length) await arrive(way.length - 1); };

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("Dismiss, Undo and Dismiss pressed quickly: the last one counts, whatever overtakes on the way", async () => {
  const p = page(agent("Fig")); await p.ready(); expect(p.waiting()).toEqual(["Fig"]);
  await p.dismiss("Fig"); await p.undo(); expect(p.waiting()).toEqual(["Fig"]); await p.dismiss("Fig");
  // The last press arrives first and "Undo" last, if they are on the way together.
  await p.arrive(p.way.length - 1); while (p.way.length) await p.arrive();
  expect(p.computer("Fig")).toBe(true); expect(p.waiting()).toEqual([]); expect(p.sent).toEqual([["Fig", true]]);
});
it("Dismiss and Undo pressed quickly: it stays there all the time, and the computer knows it", async () => {
  const p = page(agent("Fig")); await p.ready(); await p.dismiss("Fig"); await p.undo(); await settle(p); expect(p.computer("Fig")).toBe(false); expect(p.waiting()).toEqual(["Fig"]);
  await p.dismiss("Fig"); await p.undo(); expect(p.sent.slice(2)).toEqual([["Fig", true]]);
  // The answer to the first press takes nothing away again.
  await p.arrive(); expect(p.sent.slice(2)).toEqual([["Fig", true], ["Fig", false]]); expect(p.waiting()).toEqual(["Fig"]);
  await settle(p); expect(p.waiting()).toEqual(["Fig"]); expect(p.computer("Fig")).toBe(false);
});
it("the computer's answer is enough: its report to all pages may take another way and come later", async () => {
  const p = page(agent("Fig")); await p.ready();
  await p.dismiss("Fig"); await p.arrive(); expect(p.waiting()).toEqual([]);
  await p.undo(); await p.arrive(0, "unreported"); expect(p.computer("Fig")).toBe(false); expect(p.waiting()).toEqual(["Fig"]);
});
it("after an answer that got lost the last wish is sent, even if it looks the same", async () => {
  const p = page(agent("Fig")); await p.ready(); await p.dismiss("Fig"); await p.undo(); await p.dismiss("Fig");
  await p.arrive(0, "lost"); expect(p.sent).toEqual([["Fig", true], ["Fig", true]]); expect(p.waiting()).toEqual([]); expect(screen.queryByRole("alert")).toBeNull();
  await p.arrive(); expect(p.way).toEqual([]); expect(p.waiting()).toEqual([]);
});
it("a press that failed says nothing when nobody wants it any more, and the last one says so", async () => {
  const p = page(agent("Fig")); await p.ready(); await p.dismiss("Fig"); await p.undo();
  await p.arrive(0, "refused"); expect(screen.queryByRole("alert")).toBeNull(); expect(p.sent.at(-1)).toEqual(["Fig", false]);
  await p.dismiss("Fig"); await p.arrive(); await p.arrive(0, "refused");
  expect(screen.getByRole("alert").textContent).toBe("The review of Fig could not be changed. Not allowed."); expect(p.waiting()).toEqual(["Fig"]);
  // An Undo that is refused: the page shows again what the computer keeps.
  await p.dismiss("Fig"); await settle(p); expect(p.waiting()).toEqual([]); await p.undo(); expect(p.waiting()).toEqual(["Fig"]);
  await p.arrive(0, "refused"); expect(p.waiting()).toEqual([]); expect(screen.getByRole("alert")).toBeTruthy();
});
it("the map is closed in the middle: the last wish still goes out", async () => {
  const p = page(agent("Fig")); await p.ready(); await p.dismiss("Fig"); await p.undo(); await p.map(false);
  await settle(p); expect(p.computer("Fig")).toBe(false);
  // Open again while one is on its way: still one queue.
  await p.map(true); await p.dismiss("Fig"); await p.map(false); await p.map(true); expect(p.waiting()).toEqual([]); await settle(p); expect(p.computer("Fig")).toBe(true); expect(p.waiting()).toEqual([]);
});
it("each review has its own turn: a slow one holds up no other, and a new one does not wait for the old", async () => {
  const p = page(agent("Fig"), agent("Plum")); await p.ready(); await p.dismiss("Fig", "Plum"); await p.undo();
  await p.arrive(1); expect(p.sent.slice(2)).toEqual([["Plum", false]]); await p.arrive(1); expect(p.computer("Plum")).toBe(false);
  await p.change(agent("Fig", card({ reviewId: "two", headline: "Another" }))); expect(p.waiting().sort()).toEqual(["Fig", "Plum"]);
  await p.dismiss("Fig"); expect(p.way).toHaveLength(2); expect(p.way[1].command.payload).toMatchObject({ reviewId: "two", dismissed: true });
  await settle(p); expect(p.computer("Fig")).toBe(true); expect(p.waiting()).toEqual(["Plum"]);
});
