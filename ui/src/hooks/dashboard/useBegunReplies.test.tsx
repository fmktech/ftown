// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InboxEntry } from "@/components/SessionInbox";
import { BegunReplies } from "@/lib/begun-replies";
import type { MessageClient } from "@/lib/message-client";
import { queueSessionReply } from "@/lib/session-reply";
import { useBegunReplies } from "./useBegunReplies";

const client = { securityRuntime: { identity: { endpoint: { id: "browser" } }, state: () => ({ status: "ready" }), bridge: () => ({ permissions: ["read"], endpoint: { id: "key" } }) } } as unknown as MessageClient;
const question = { bridgeId: "birch", sessionId: "s", eventId: "ask" }, entry = { session: { id: "s", bridgeId: "birch" }, notice: { attentionId: "ask" } } as unknown as InboxEntry;
const ready = new Set(["birch"]), nobody = new Set<string>(), stored = () => localStorage.length;
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); sessionStorage.clear(); new BegunReplies(client, "owner", new Map()).write(question, { reply: "half", answer: null }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
function start(answer: unknown, first: { ready: ReadonlySet<string>; inbox: InboxEntry[] } = { ready, inbox: [] }) {
  const sendCommand = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
  const view = renderHook(now => useBegunReplies({ client, account: "owner", sendCommand: sendCommand as never, ...now }), { initialProps: first });
  return { ...view, sendCommand, later: () => act(() => vi.advanceTimersByTimeAsync(5_000)) };
}
const failed = (code?: string) => ({ success: false, data: { code } });

const closed = () => new BegunReplies(client, "owner", new Map()).closed(question).map(({ how, text }) => [how, text]);
it.each([["it is closed", { success: true, data: { eventId: "ask", state: "resolved" } }], ["nobody knows it", failed("attention_not_found")]])("marks a text when %s", async (_, answer) => {
  const { later, sendCommand } = start(answer); await later();
  expect(sendCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "get_session_attention_result", payload: question })); expect(closed()).toEqual([["unsent", "half"]]);
  await later(); expect(sendCommand).toHaveBeenCalledOnce();
});

it("removes a text when its session is gone: there is no place to say it", async () => {
  const { later } = start(failed("session_unavailable")); await later(); expect(stored()).toBe(0);
});

it("says maybe when the reply went out and nobody confirmed it", async () => {
  await queueSessionReply(async () => { throw new Error("offline"); }, "owner", entry, "went out").catch(() => {}); new BegunReplies(client, "owner", new Map()).write(question, { reply: "went out", answer: null });
  const { later } = start({ success: true, data: { eventId: "ask", state: "resolved" } }); await later(); expect(closed()).toEqual([["maybe", "went out"]]);
});

it("the answer that closed the question is the one filled in here: it arrived, nothing to say", async () => {
  const entries = [{ selected: [0], text: "slowly" }], other = [{ selected: [1], text: "slowly" }];
  for (const [theirs, left] of [[entries, []], [other, [["unsent", "slowly"]]]] as const) {
    localStorage.clear(); new BegunReplies(client, "owner", new Map()).write(question, { reply: "", answer: { question: "q", entries } });
    const { later, unmount } = start({ success: true, data: { eventId: "ask", state: "resolved", answer: { answers: theirs } } }); await later(); expect(closed()).toEqual(left); unmount();
  }
});

it("a computer that has forgotten the question cannot say if the answer filled in here arrived", async () => {
  localStorage.clear(); new BegunReplies(client, "owner", new Map()).write(question, { reply: "", answer: { question: "q", entries: [{ selected: [0], text: "slowly" }] } });
  const { later } = start(failed("attention_not_found")); await later(); expect(closed()).toEqual([["maybe", "slowly"]]);
});

it("asking about a text of another tab does not make it this page's own to remove", async () => {
  const { later, result } = start({ success: true, data: { eventId: "ask", state: "resolved" } }); await later();
  result.current.replies.write(question, null); expect(closed()).toEqual([["unsent", "half"]]);
});

it("a list that shows the question open again proves nothing: its computer is asked at once, and only its answer takes the mark away", async () => {
  const { later, rerender, sendCommand, result } = start({ success: true, data: { eventId: "ask", state: "resolved" } }); await later(); expect(closed()).toHaveLength(1);
  // An old list, as after a short break of the connection: marked all the time.
  rerender({ ready, inbox: [entry] }); expect(closed()).toHaveLength(1); await act(() => vi.advanceTimersByTimeAsync(0)); expect(sendCommand).toHaveBeenCalledTimes(2); expect(closed()).toHaveLength(1);
  rerender({ ready, inbox: [] }); await later(); expect(closed()).toHaveLength(1);
  // No answer: as it was.
  sendCommand.mockRejectedValueOnce(new Error("offline")); rerender({ ready, inbox: [entry] }); await later(); expect(closed()).toHaveLength(1); rerender({ ready, inbox: [] });
  const before = result.current; sendCommand.mockResolvedValue({ success: true, data: { eventId: "ask", state: "open" } }); rerender({ ready: new Set(ready), inbox: [entry] }); await act(() => vi.advanceTimersByTimeAsync(0));
  expect(closed()).toEqual([]); expect(stored()).toBe(1); expect(before.replies).toBe(result.current.replies);
});

it("a computer that has answered once counts as known through every break of its connection", () => {
  const { rerender, result } = start(failed(), { ready: nobody, inbox: [] }); expect([...result.current.answered]).toEqual([]);
  rerender({ ready, inbox: [] }); expect([...result.current.answered]).toEqual(["birch"]); const first = result.current.answered;
  rerender({ ready: nobody, inbox: [] }); expect(result.current.answered).toBe(first); expect([...result.current.ready]).toEqual([]);
  // One breaks away while another one comes.
  rerender({ ready: new Set(["moss"]), inbox: [] }); expect([...result.current.answered]).toEqual(["birch", "moss"]);
});

it.each([["it is open", { success: true, data: { eventId: "ask", state: "open" } }], ["the answer is for another question", { success: true, data: { eventId: "other", state: "resolved" } }], ["it may not be read", failed("permission_denied")],
  ["the computer is older", failed("unknown_command")], ["there is no net", new Error("offline")], ["there is no reason", failed()]])("keeps a text when %s", async (_, answer) => {
  const { later } = start(answer); await later(); expect(stored()).toBe(1);
});

it("asks nothing while the question is open here or its computer has not answered", async () => {
  const { rerender, later, sendCommand } = start({ success: true, data: { eventId: "ask", state: "open" } }, { ready: nobody, inbox: [] });
  await later(); rerender({ ready, inbox: [entry] }); await later(); expect(sendCommand).not.toHaveBeenCalled();
});

it("a question that is open elsewhere is asked for again only when something changes, and an older computer never again", async () => {
  const open = start({ success: true, data: { eventId: "ask", state: "open" } });
  await open.later(); await open.later(); expect(open.sendCommand).toHaveBeenCalledOnce();
  open.sendCommand.mockResolvedValue({ success: true, data: { eventId: "ask", state: "resolved" } }); open.rerender({ ready: new Set(ready), inbox: [] }); await open.later();
  expect(open.sendCommand).toHaveBeenCalledTimes(2); expect(closed()).toHaveLength(1); open.unmount(); localStorage.clear();
  new BegunReplies(client, "owner", new Map()).write(question, { reply: "half", answer: null });
  const older = start(failed("unknown_command")); await older.later(); older.rerender({ ready: new Set(ready), inbox: [] }); await older.later(); expect(older.sendCommand).toHaveBeenCalledOnce();
});
