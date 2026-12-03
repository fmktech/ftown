// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queueSessionReply } from "@/lib/session-reply";
import type { Command, Session } from "@/types";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { AttentionAnswerSubmitResult } from "./AttentionAnswerForm";
import { attentionAnswerSubmitResult, inboxEntries, isWithParent, waitingInboxCount, SessionInboxPage, SessionInboxTrigger, type InboxEntry } from "./SessionInbox";
const session = (id: string, extra: Partial<Session> = {}): Session => ({ id, bridgeId: "b", name: id, status: "running", createdAt: "2026-01-01", updatedAt: "2026-01-01", ...extra });
const entry = (id: string, timestamp = 1): InboxEntry => ({ session: session(id), bridgeName: "Laptop", notice: { type: "agent_needs_input", title: "Review", message: "Full message\n" + "x".repeat(300), receivedAt: timestamp } });
const base = { onOpenSession: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async (_entry: InboxEntry, _answers: AttentionAnswerEntry[]): Promise<AttentionAnswerSubmitResult> => ({ ok: true, message: "Answer sent to first." })) };
const promptEntry = (id: string, channel: "mail" | "hook", timestamp = 1): InboxEntry => { const item = entry(id, timestamp); item.notice = { ...item.notice, type: channel === "hook" ? "ask_user" : "agent_needs_input", attentionId: "att-1", prompt: { channel, questions: [{ question: "Which path?", options: [{ label: "Fast" }, { label: "Safe" }], multiSelect: false, allowText: false }] } }; return item; };
function Fixture({ entries = [entry("first")], collapsed = false, actions = base }: { entries?: InboxEntry[]; collapsed?: boolean; actions?: { onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult> } }) {
  const [open, setOpen] = useState(false); const trigger = useRef<HTMLButtonElement>(null); const restore = useRef(false);
  useEffect(() => { if (!open && restore.current) { restore.current = false; trigger.current?.focus(); } }, [open]);
  return <><SessionInboxTrigger count={entries.length} collapsed={collapsed} open={open} onOpen={() => setOpen(true)} buttonRef={trigger}/><SessionInboxPage entries={entries} open={open} onClose={() => { restore.current = true; setOpen(false); }} {...actions}/></>;
}
beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);
it("shows full text, sorted outstanding counts, and retains ordinary hidden filters", () => {
  const rows = [session("older"), session("tie-first"), session("newest"), session("tie-second"), session("hidden"), session("hidden-bridge", { bridgeId: "other" })];
  const notices = new Map(rows.map((row, i) => [row.id, { activity: "idle" as const, attention: entry(row.id, [1, 2, 3, 2, 5, 6][i]).notice }]));
  const entries = inboxEntries(rows, notices, [], new Set(["hidden"]), new Set(["other"]), new Set(["b"]), () => true);
  expect(entries.map(item => item.session.id)).toEqual(["newest", "tie-first", "tie-second", "older"]);
  render(<Fixture entries={entries}/>); const trigger = screen.getByRole("button", { name: "Inbox, 4 waiting" }); fireEvent.click(trigger);
  const page = screen.getByRole("region", { name: "Inbox" }); const articles = within(page).getAllByRole("article");
  expect(articles.map(item => item.getAttribute("data-inbox-entry"))).toEqual(["newest", "tie-first", "tie-second", "older"]);
  expect(articles[0].querySelector(".whitespace-pre-wrap")?.textContent).toBe(entries[0].notice.message); expect(base.onDismiss).not.toHaveBeenCalled(); expect(base.onOpenSession).not.toHaveBeenCalled();
  fireEvent.click(within(articles[0]).getByRole("button", { name: "Open session" })); expect(base.onOpenSession).toHaveBeenCalledWith("newest");
});
it("trigger flash is cleared when the count drops and replays on the next increase", () => {
  const view = render(<Fixture entries={[]}/>);
  expect(screen.getByRole("button", { name: "Inbox, 0 messages" }).className).not.toContain("session-inbox-trigger-flash");
  view.rerender(<Fixture entries={[entry("first")]} />);
  expect(screen.getByRole("button", { name: "Inbox, 1 waiting" }).className).toContain("session-inbox-trigger-flash");
  view.rerender(<Fixture entries={[]} />);
  expect(screen.getByRole("button", { name: "Inbox, 0 messages" }).className).not.toContain("session-inbox-trigger-flash");
  view.rerender(<Fixture entries={[entry("first", 2)]} />);
  expect(screen.getByRole("button", { name: "Inbox, 1 waiting" }).className).toContain("session-inbox-trigger-flash");
});
it("renders the trigger muted at 0, highlighted with a pill at 1 and 9+", () => {
  const empty = render(<Fixture entries={[]}/>);
  const zero = screen.getByRole("button", { name: "Inbox, 0 messages" });
  expect(zero.className).not.toContain("session-inbox-trigger-active");
  expect(zero.querySelector(".session-inbox-trigger-pill")).toBeNull();
  cleanup();
  render(<Fixture entries={[entry("first")]} />);
  const one = screen.getByRole("button", { name: "Inbox, 1 waiting" });
  expect(one.className).toContain("session-inbox-trigger-active");
  expect(one.querySelector(".session-inbox-trigger-pill")?.textContent).toBe("1");
  expect(one.querySelector(".session-inbox-trigger-label")?.textContent).toBe("Inbox");
  cleanup();
  const many = Array.from({ length: 10 }, (_, i) => entry(`s${i}`, i + 1));
  render(<Fixture entries={many} />);
  const ten = screen.getByRole("button", { name: "Inbox, 10 waiting" });
  expect(ten.querySelector(".session-inbox-trigger-pill")?.textContent).toBe("10");
  void empty;
});
it("works collapsed and empty, focuses the heading and restores focus on back", () => {
  render(<Fixture entries={[]} collapsed/>); const trigger = screen.getByRole("button", { name: "Inbox, 0 messages" }); trigger.focus(); fireEvent.click(trigger);
  expect(screen.getByText("No messages.")).toBeTruthy(); expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Inbox" })); expect(screen.queryByRole("dialog")).toBeNull();
  const back = screen.getByRole("button", { name: "Back to workspace" }); expect(back.textContent).toBe(""); expect(back.getAttribute("title")).toBe("Back to workspace");
  fireEvent.click(back); expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull(); expect(document.activeElement).toBe(trigger);
});
it("keeps the failed draft and sends once, then reports durable enqueue only", async () => {
  let resolve!: () => void; const sent = vi.fn().mockRejectedValueOnce(new Error("Reply may have been queued. Check the session before sending again.")).mockImplementationOnce(() => new Promise<void>(r => { resolve = r; }));
  render(<Fixture actions={{ ...base, onReply: sent }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  const input = screen.getByLabelText("Reply to first") as HTMLTextAreaElement; fireEvent.change(input, { target: { value: "reply text" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  expect((await screen.findByRole("alert")).textContent).toContain("may have been queued"); expect(input.value).toBe("reply text");
  fireEvent.click(screen.getByRole("button", { name: "Send reply" })); fireEvent.click(screen.getByRole("button", { name: "Sending…" })); expect(sent).toHaveBeenCalledTimes(2);
  await act(async () => resolve()); expect(screen.getByRole("status").textContent).toBe("Reply queued."); expect(input.value).toBe(""); expect(base.onDismiss).not.toHaveBeenCalled();
});
it("keeps newer notice separate from an old pending reply and passes captured dismissal identity", async () => {
  let finish!: () => void; const onReply = vi.fn(() => new Promise<void>(resolve => { finish = resolve; })); const onDismiss = vi.fn(async () => {});
  const old = entry("first", 1), next = entry("first", 2); next.notice.message = "New request";
  const view = render(<Fixture entries={[old]} actions={{ ...base, onReply, onDismiss }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  fireEvent.change(screen.getByLabelText("Reply to first"), { target: { value: "Old draft" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  view.rerender(<Fixture entries={[next]} actions={{ ...base, onReply, onDismiss }}/>); await act(async () => finish());
  expect((screen.getByLabelText("Reply to first") as HTMLTextAreaElement).value).toBe(""); expect(screen.queryByText("Reply queued.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); expect(onDismiss).toHaveBeenCalledWith(next);
});
it("disables reply for offline and read-only sessions without removing notices", () => {
  const rows = [session("offline"), session("readonly", { bridgeId: "c" })]; const activity = new Map(rows.map(row => [row.id, { activity: "idle" as const, attention: entry(row.id).notice }]));
  const entries = inboxEntries(rows, activity, [], new Set(), new Set(), new Set(["c"]), () => false); render(<Fixture entries={entries}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.getByText(/Reconnect this computer/)).toBeTruthy(); expect(screen.getByText(/does not have control permission/)).toBeTruthy(); expect(screen.getAllByRole("button", { name: "Send reply" }).every(button => (button as HTMLButtonElement).disabled)).toBe(true);
});
it("confirms a lost acknowledgement using the same reply ID across the inbox and session views", async () => {
  const item = promptEntry("first", "mail");
  const send = vi.fn(async (command: Command) => {
    const payload = command.payload as { replyId?: string };
    return { requestId: command.requestId, success: true, data: { sessionId: "first", replyId: payload.replyId, messageId: "m", status: "queued" } };
  });
  send.mockRejectedValueOnce(Object.assign(new Error("Lost acknowledgement"), { code: "outcome_unknown" }))
    .mockRejectedValueOnce(Object.assign(new Error("Disconnected"), { code: "no_data_connection" }));
  await expect(queueSessionReply(send, "account", item, "Hi")).rejects.toThrow("same reply");
  await queueSessionReply(send, "account", { ...item }, "Hi");
  const commands = send.mock.calls.map(([command]) => command);
  expect(commands).toHaveLength(3);
  const id = (commands[0].payload as { replyId: string }).replyId;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  for (const command of commands) expect(command.payload).toEqual({ bridgeId: "b", sessionId: "first", eventId: "att-1", message: "Hi", replyId: id });
  expect(new Set(commands.map(command => command.requestId)).size).toBe(3);
});

it("sends a legacy reply once after definite rejection of the new payload and guards an ambiguous legacy enqueue", async () => {
  const item = entry("legacy");
  const send = vi.fn(async (_command: Command) => ({ requestId: "r", success: false, data: { code: "invalid_request" } }));
  send.mockImplementationOnce(async () => ({ requestId: "r", success: false, data: { code: "invalid_request" } }))
    .mockRejectedValueOnce(new Error("connection lost"));
  await expect(queueSessionReply(send, "account", item, "Legacy reply")).rejects.toThrow("Open the session");
  expect(send.mock.calls[1][0].payload).toEqual({ bridgeId: "b", sessionId: "legacy", message: "Legacy reply" });
  await expect(queueSessionReply(send, "account", item, "Legacy reply")).rejects.toThrow("Open the session");
  expect(send).toHaveBeenCalledTimes(2);
});

it("never converts an unconfirmed keyed send into a legacy send after an owner downgrade", async () => {
  const item = entry("downgrade");
  const send = vi.fn(async (_command: Command) => ({ requestId: "r", success: false, data: { code: "invalid_request" } }));
  send.mockRejectedValueOnce(Object.assign(new Error("lost acknowledgement"), { code: "outcome_unknown" }));
  await expect(queueSessionReply(send, "account", item, "f")).rejects.toThrow("same reply");
  await expect(queueSessionReply(send, "account", item, "f")).rejects.toThrow("same reply");
  expect(send.mock.calls).toHaveLength(3);
  expect(send.mock.calls.every(([c]) => "replyId" in c.payload)).toBe(true);
});

it("distinguishes a missing route, permission denial, an old bridge and an invalid receipt", async () => {
  const call = (code: string) => vi.fn(async () => ({ requestId: "r", success: false, data: { code } }));
  const item = entry("errors");
  for (const [code, expected] of [["no_data_connection", "was not sent"], ["permission_denied", "permission"], ["unknown_command", "bridge upgrade"]]) {
    const send = call(code);
    await expect(queueSessionReply(send, "account", item, code)).rejects.toThrow(expected);
    expect(send).toHaveBeenCalledTimes(1);
  }
  const wrongReceipt = async () => ({ requestId: "r", success: true, data: { sessionId: "errors", replyId: "someone-elses", messageId: "m", status: "queued" } });
  await expect(queueSessionReply(wrongReceipt, "account", item, "x")).rejects.toThrow("same reply");
  await expect(queueSessionReply(call("reply_conflict"), "account", item, "x")).rejects.toThrow("different content");
});

it("keeps one pending reply and its draft across close and reopen", async () => {
  let finish!: () => void; const onReply = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  render(<Fixture actions={{ ...base, onReply }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  fireEvent.change(screen.getByLabelText("Reply to first"), { target: { value: "Pending draft" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to workspace" })); expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect((screen.getByLabelText("Reply to first") as HTMLTextAreaElement).value).toBe("Pending draft");
  expect((screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement).disabled).toBe(true); fireEvent.click(screen.getByRole("button", { name: "Sending…" })); expect(onReply).toHaveBeenCalledTimes(1);
  await act(async () => finish()); expect(screen.getByRole("status").textContent).toBe("Reply queued.");
});
it("keeps a failed reply and draft after it settles while the inbox is closed", async () => {
  let fail!: (error: Error) => void; const onReply = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
  render(<Fixture actions={{ ...base, onReply }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  fireEvent.change(screen.getByLabelText("Reply to first"), { target: { value: "Uncertain draft" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to workspace" })); await act(async () => fail(new Error("Reply may have been queued.")));
  fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); expect((screen.getByLabelText("Reply to first") as HTMLTextAreaElement).value).toBe("Uncertain draft");
  expect(screen.getByRole("alert").textContent).toContain("may have been queued"); expect(onReply).toHaveBeenCalledTimes(1);
});

it("renders the answer form instead of the reply box for a mail prompt and submits the answers", async () => {
  const item = promptEntry("first", "mail"); render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.queryByLabelText("Reply to first")).toBeNull(); expect(screen.queryByRole("button", { name: "Send reply" })).toBeNull();
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy(); expect(screen.queryByRole("button", { name: "Answer in terminal" })).toBeNull();
  fireEvent.click(screen.getByLabelText("Safe")); fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
  expect((await screen.findAllByRole("status")).map(node => node.textContent)).toEqual(["Answer sent to first.", "Answer sent to first."]);
  expect(base.onAnswer).toHaveBeenCalledWith(item, [{ selected: [1] }]);
});
it("hook prompt hides Dismiss; Answer in terminal dismisses with the captured entry then opens the session", async () => {
  const item = promptEntry("first", "hook"); render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Answer in terminal" }));
  await vi.waitFor(() => expect(base.onOpenSession).toHaveBeenCalledWith("first"));
  expect(base.onDismiss).toHaveBeenCalledWith(item); expect(base.onDismiss.mock.invocationCallOrder[0]).toBeLessThan(base.onOpenSession.mock.invocationCallOrder[0]);
});
it("does not open the session when the terminal dismissal fails", async () => {
  const onDismiss = vi.fn(async () => { throw new Error("nope"); });
  render(<Fixture entries={[promptEntry("first", "hook")]} actions={{ ...base, onDismiss }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  fireEvent.click(screen.getByRole("button", { name: "Answer in terminal" }));
  expect((await screen.findByRole("alert")).textContent).toBe("nope"); expect(base.onOpenSession).not.toHaveBeenCalled();
});
it("disables the answer form with the entry's reply reason", () => {
  const rows = [session("offline")]; const item = promptEntry("offline", "mail");
  const entries = inboxEntries(rows, new Map([["offline", { activity: "idle" as const, attention: item.notice }]]), [], new Set(), new Set(), new Set(), () => true);
  render(<Fixture entries={entries}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.getByText(/Reconnect this computer/)).toBeTruthy(); expect((screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled).toBe(true);
});
it("maps answer outcomes to user messages", () => {
  const map = (result: Parameters<typeof attentionAnswerSubmitResult>[1]) => attentionAnswerSubmitResult("Bot", result);
  expect(map({ ok: true, delivery: "waiter" })).toEqual({ ok: true, message: "Answer delivered to Bot." });
  expect(map({ ok: true, delivery: "mail" })).toEqual({ ok: true, message: "Answer queued in Bot’s inbox." });
  expect(map({ ok: true, delivery: "mail_failed" })).toEqual({ ok: true, message: "Answer saved, but mail delivery failed. The agent can read it with ftown sessions attention-status." });
  expect(map({ ok: false, code: "attention_already_resolved", message: "x" })).toEqual({ ok: false, message: "This question was already answered or dismissed." });
  expect(map({ ok: false, code: "attention_not_found", message: "x" })).toEqual({ ok: false, message: "This question no longer exists." });
  expect(map({ ok: false, code: "answer_waiter_gone", message: "x" })).toEqual({ ok: false, message: "This bridge needs an update to queue your answer after the session stops waiting. You can still answer in the terminal." });
  expect(map({ ok: false, code: "invalid_answer", message: "too long" })).toEqual({ ok: false, message: "The answer was rejected: too long" });
  expect(map({ ok: false, code: "permission_denied", message: "x" }).message).toContain("permission");
  expect(map({ ok: false, code: "weird", message: "Bridge said no" })).toEqual({ ok: false, message: "Bridge said no" });
});
it("shows the bridge's typed answer failures instead of a raw transport error", () => {
  const map = (result: Parameters<typeof attentionAnswerSubmitResult>[1]) => attentionAnswerSubmitResult("Bot", result);
  expect(map({ ok: false, code: "attention_not_answerable", message: "This attention request has no question to answer" }))
    .toEqual({ ok: false, message: "This message has no question to answer. Dismiss it or open the session." });
  expect(map({ ok: false, code: "session_unavailable", message: "This session is no longer available" }))
    .toEqual({ ok: false, message: "This session is no longer running. Open it to check." });
  expect(map({ ok: false, code: "wrong_bridge", message: "This attention item belongs to another computer." }))
    .toEqual({ ok: false, message: "This message belongs to another computer. Open it there." });
  expect(map({ ok: false, code: "invalid_attention_request", message: "Invalid attention answer" }))
    .toEqual({ ok: false, message: "The answer request was malformed. Try again." });
  expect(map({ ok: false, code: "attention_not_ready", message: "Attention store is not ready" }))
    .toEqual({ ok: false, message: "This computer is not ready to answer. Try again in a moment." });
});
it("offers only Dismiss and Open for a tracked item that carries no question and has no session left to reply to", () => {
  const item = entry("first"); item.notice = { ...item.notice, attentionId: "att-1" }; item.session = session("first", { status: "completed" });
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.getByRole("button", { name: "Open session" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  expect(screen.queryByLabelText("Reply to first")).toBeNull();
  expect(screen.queryByRole("button", { name: "Send reply" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
  expect(screen.getByText("This message has no question to answer. Open the session or dismiss it.")).toBeTruthy();
});
it("keeps the reply box for a question-less item whose session is still waiting for input", () => {
  const item = entry("first"); item.notice = { ...item.notice, attentionId: "att-1" };
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.getByLabelText("Reply to first")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send reply" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
});
it("keeps the reply box for an item the bridge does not track durably", () => {
  const item = entry("first");
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.getByLabelText("Reply to first")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send reply" })).toBeTruthy();
});
it("a new question in the same session shows the new prompt with fresh form state", () => {
  const old = promptEntry("first", "mail", 1); const next = promptEntry("first", "mail", 2);
  next.notice = { ...next.notice, attentionId: "att-2", prompt: { channel: "mail", questions: [{ question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }], multiSelect: false, allowText: false }] } };
  const view = render(<Fixture entries={[old]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  fireEvent.click(screen.getByLabelText("Safe")); expect((screen.getByLabelText("Safe") as HTMLInputElement).checked).toBe(true);
  view.rerender(<Fixture entries={[next]}/>);
  expect(screen.queryByText("Which path?")).toBeNull(); expect(screen.getByText("Which color?")).toBeTruthy();
  expect((screen.getByLabelText("Red") as HTMLInputElement).checked).toBe(false); expect((screen.getByLabelText("Blue") as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled).toBe(true);
});
it.each([["Answer delivered to first."], ["Answer saved, but mail delivery failed. The agent can read it with ftown sessions attention-status."]])("keeps the page-level answer message after the notice is removed: %s", async message => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const item = promptEntry("first", "mail");
    const onAnswer = vi.fn(async () => ({ ok: true as const, message }));
    const Harness = () => { const [entries, setEntries] = useState([item]); return <Fixture entries={entries} actions={{ ...base, onAnswer: async (e, a) => { const r = await onAnswer(); setEntries([]); void e; void a; return r; } }}/>; };
    render(<Harness/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
    fireEvent.click(screen.getByLabelText("Safe")); fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect((await screen.findByText(message)).getAttribute("role")).toBe("status"); expect(screen.queryByRole("article")).toBeNull();
    await act(async () => {}); // flush the passive effect that arms the 6 s timer before advancing the clock
    await act(async () => { vi.advanceTimersByTime(6100); }); expect(screen.queryByText(message)).toBeNull();
  } finally { vi.useRealTimers(); }
});

const withMessage = (message: string, question: string): InboxEntry => { const item = promptEntry("first", "mail"); item.notice = { ...item.notice, message, prompt: { channel: "mail", questions: [{ question, options: [{ label: "A" }, { label: "B" }], multiSelect: false, allowText: false }] } }; return item; };
const routedEntry = (notice: Partial<InboxEntry["notice"]> = {}, entry: Partial<InboxEntry> = {}): InboxEntry => {
  const item = promptEntry("child", "mail");
  return { ...item, notice: { ...item.notice, route: "parent", routedTo: "boss", ...notice }, ...entry };
};
it("shows a prompted question once when the message equals its only question", () => {
  render(<Fixture entries={[withMessage("Which deploy target should I use?", "Which deploy target should I use?")]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(within(document.querySelector("[data-inbox-entry='first']") as HTMLElement).getAllByText("Which deploy target should I use?")).toHaveLength(1);
});
it("shows both the message and the question when they differ", () => {
  render(<Fixture entries={[withMessage("Deploy is blocked", "Which deploy target should I use?")]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  const item = within(document.querySelector("[data-inbox-entry='first']") as HTMLElement);
  expect(item.getByText("Deploy is blocked")).toBeTruthy(); expect(item.getByText("Which deploy target should I use?")).toBeTruthy();
});
it("treats whitespace and trim differences as equal when deduplicating", () => {
  render(<Fixture entries={[withMessage("  Which deploy\n  target should   I use?\n", "Which deploy target should I use?")]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(within(document.querySelector("[data-inbox-entry='first']") as HTMLElement).getAllByText("Which deploy target should I use?")).toHaveLength(1);
});

it("resolves the parent name for a parent-routed item from the session list", () => {
  const rows = [session("boss", { name: "Boss" }), session("child", { parentSessionId: "boss" })];
  const activity = new Map([["child", { activity: "idle" as const, attention: routedEntry().notice }]]);
  const entries = inboxEntries(rows, activity, [], new Set(), new Set(), new Set(["b"]), () => true);
  expect(entries).toHaveLength(1); expect(entries[0].parentName).toBe("Boss");
  expect(isWithParent(entries[0].notice)).toBe(true);
});

it("greys a parent-routed item behind an Answer now expander until expanded", () => {
  const item = routedEntry({}, { parentName: "Boss" });
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  const article = screen.getByRole("article"); expect(article.className).toContain("opacity-60");
  expect(within(article).getByText("With parent Boss")).toBeTruthy();
  expect(within(article).queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(within(article).queryByLabelText("Safe")).toBeNull();
  fireEvent.click(within(article).getByRole("button", { name: "Answer now" }));
  expect(within(article).queryByRole("button", { name: "Answer now" })).toBeNull();
  fireEvent.click(within(article).getByLabelText("Safe"));
  fireEvent.click(within(article).getByRole("button", { name: "Send answer" }));
  expect(base.onAnswer).toHaveBeenCalledWith(item, [{ selected: [1] }]);
});

it("keeps an escalated item fully expanded and notes who escalated it", () => {
  const item = routedEntry({ escalatedAt: "2026-01-01T00:00:00.000Z", escalationNote: "I am only the messenger" });
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  const article = screen.getByRole("article"); expect(article.className).not.toContain("opacity-60");
  expect(within(article).getByText("Escalated by parent: I am only the messenger")).toBeTruthy();
  expect(within(article).queryByRole("button", { name: "Answer now" })).toBeNull();
  expect(within(article).getByRole("button", { name: "Dismiss" })).toBeTruthy();
  expect(within(article).getByLabelText("Safe")).toBeTruthy();
});

it("shows parent-session provenance where an answered item displays its answers", () => {
  const item = routedEntry({ answeredBy: { kind: "session", sessionId: "boss", name: "Boss" } });
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(within(screen.getByRole("article")).getByText("Answered by Boss")).toBeTruthy();
});

it("counts parent-routed non-escalated items outside the waiting count and keeps escalated ones inside", () => {
  const waiting = routedEntry(); const escalated = routedEntry({ escalatedAt: "2026-01-01T00:00:00.000Z", escalationNote: "n" }, { session: session("second") });
  const ordinary = entry("third", 3);
  expect(waitingInboxCount([waiting, escalated, ordinary])).toBe(2);
  expect(waitingInboxCount([waiting])).toBe(0);
});

it("falls back to the routedTo id when the parent session is not in the list", () => {
  const rows = [session("child")];
  const activity = new Map([["child", { activity: "idle" as const, attention: routedEntry({ routedTo: "ghost-parent" }).notice }]]);
  const entries = inboxEntries(rows, activity, [], new Set(), new Set(), new Set(["b"]), () => true);
  expect(entries[0].parentName).toBe("ghost-parent");
  render(<Fixture entries={entries}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(within(screen.getByRole("article")).getByText("With parent ghost-parent")).toBeTruthy();
});

it("labels an escalated item without a note without a colon", () => {
  const item = routedEntry({ escalatedAt: "2026-11-13T00:00:00.000Z" });
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(within(screen.getByRole("article")).getByText("Escalated by parent")).toBeTruthy();
  expect(within(screen.getByRole("article")).queryByText(/^Escalated by parent:/)).toBeNull();
});

it("shows no provenance when a human answered the item", () => {
  const item = routedEntry({ answeredBy: { kind: "human" } });
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(within(screen.getByRole("article")).queryByText(/^Answered by/)).toBeNull();
});
