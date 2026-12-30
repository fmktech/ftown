// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InboxEntry } from "@/components/SessionInbox";
import { BegunReplies } from "@/lib/begun-replies";
import type { MessageClient } from "@/lib/message-client";
import { useBegunReplies } from "./useBegunReplies";

const client = { securityRuntime: { identity: { endpoint: { id: "browser" } }, state: () => ({ status: "ready" }), bridge: () => ({ permissions: ["read"], endpoint: { id: "key" } }) } } as unknown as MessageClient;
const question = { bridgeId: "birch", sessionId: "s", eventId: "ask" }, entry = { session: { id: "s", bridgeId: "birch" }, notice: { attentionId: "ask" } } as unknown as InboxEntry;
const ready = new Set(["birch"]), nobody = new Set<string>(), stored = () => localStorage.length;
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); new BegunReplies(client, "owner", new Map()).write(question, { reply: "half", answer: null }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
function start(answer: unknown, first: { ready: ReadonlySet<string>; inbox: InboxEntry[] } = { ready, inbox: [] }) {
  const sendCommand = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
  const view = renderHook(now => useBegunReplies({ client, account: "owner", sendCommand: sendCommand as never, ...now }), { initialProps: first });
  return { ...view, sendCommand, later: () => act(() => vi.advanceTimersByTimeAsync(5_000)) };
}
const failed = (code?: string) => ({ success: false, data: { code } });

it.each([["it is closed", { success: true, data: { eventId: "ask", state: "resolved" } }], ["nobody knows it", failed("attention_not_found")], ["its session is gone", failed("session_unavailable")]])("removes a text when %s", async (_, answer) => {
  const { later, sendCommand } = start(answer); await later();
  expect(sendCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "get_session_attention_result", payload: question })); expect(stored()).toBe(0);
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
  expect(open.sendCommand).toHaveBeenCalledTimes(2); expect(stored()).toBe(0); open.unmount();
  new BegunReplies(client, "owner", new Map()).write(question, { reply: "half", answer: null });
  const older = start(failed("unknown_command")); await older.later(); older.rerender({ ready: new Set(ready), inbox: [] }); await older.later(); expect(older.sendCommand).toHaveBeenCalledOnce();
});
