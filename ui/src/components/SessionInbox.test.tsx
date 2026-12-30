// @vitest-environment jsdom
import { isFinishedNotice } from "../../../bridge/src/finished-notice";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueSessionReply } from "@/lib/session-reply";
import type { Command, Session } from "@/types";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { AttentionAnswerSubmitResult } from "./AttentionAnswerForm";
import { attentionAnswerSubmitResult, inboxEntries, inboxSections, isWithParent, waitingInboxCount, SessionInboxPage, SessionInboxTrigger, type InboxEntry } from "./SessionInbox";
const session = (id: string, extra: Partial<Session> = {}): Session => ({ id, bridgeId: "b", name: id, status: "running", createdAt: "2026-01-01", updatedAt: "2026-01-01", ...extra });
const entry = (id: string, timestamp = 1): InboxEntry => ({ session: session(id), bridgeName: "Laptop", notice: { type: "agent_needs_input", title: "Review", message: "Full message\n" + "x".repeat(300), receivedAt: timestamp } });
const base = { onOpenSession: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async (_entry: InboxEntry, _answers: AttentionAnswerEntry[]): Promise<AttentionAnswerSubmitResult> => ({ ok: true, message: "Answer sent to first." })) };
const promptEntry = (id: string, channel: "mail" | "hook", timestamp = 1): InboxEntry => { const item = entry(id, timestamp); item.notice = { ...item.notice, type: channel === "hook" ? "ask_user" : "agent_needs_input", attentionId: "att-1", prompt: { channel, questions: [{ question: "Which path?", options: [{ label: "Fast" }, { label: "Safe" }], multiSelect: false, allowText: false }] } }; return item; };
function Fixture({ entries = [entry("first")], collapsed = false, actions = base }: { entries?: InboxEntry[]; collapsed?: boolean; actions?: { onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult> } }) {
  const [open, setOpen] = useState(false); const trigger = useRef<HTMLButtonElement>(null); const restore = useRef(false);
  useEffect(() => { if (!open && restore.current) { restore.current = false; trigger.current?.focus(); } }, [open]);
  return <><SessionInboxTrigger count={entries.length} collapsed={collapsed} open={open} onOpen={() => setOpen(true)} buttonRef={trigger}/><SessionInboxPage entries={entries} open={open} onClose={() => { restore.current = true; setOpen(false); }} {...actions}/></>;
}
/** The reply box opens on tap. */
const tapReply = () => fireEvent.click(screen.getByRole("button", { name: "Reply" }));
/** Items with a parent session are behind a closed heading. */
const openWithParent = () => fireEvent.click(screen.getByRole("button", { name: /^With a parent session/ }));
beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);
it("shows full text, sorted outstanding counts, and retains ordinary hidden filters", () => {
  const rows = [session("older"), session("tie-first"), session("newest"), session("tie-second"), session("hidden"), session("hidden-bridge", { bridgeId: "other" })];
  const notices = new Map(rows.map((row, i) => [row.id, { activity: "idle" as const, attention: entry(row.id, [1, 2, 3, 2, 5, 6][i]).notice }]));
  const entries = inboxEntries(rows, notices, [], new Set(["hidden"]), new Set(["other"]), new Set(["b"]), () => true);
  expect(entries.map(item => item.session.id)).toEqual(["newest", "tie-first", "tie-second", "older"]);
  render(<Fixture entries={entries}/>); const trigger = screen.getByRole("button", { name: "Inbox, 4 waiting" }); fireEvent.click(trigger);
  const page = screen.getByRole("region", { name: "Inbox" }); const articles = within(page).getAllByRole("article");
  expect(articles.map(item => item.getAttribute("data-inbox-entry"))).toEqual(["older", "tie-first", "tie-second", "newest"]);
  expect(articles[3].querySelector(".whitespace-pre-wrap")?.textContent).toBe(entries[0].notice.message); expect(base.onDismiss).not.toHaveBeenCalled(); expect(base.onOpenSession).not.toHaveBeenCalled();
  fireEvent.click(within(articles[3]).getByRole("button", { name: "Open session" })); expect(base.onOpenSession).toHaveBeenCalledWith("newest");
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
  render(<Fixture actions={{ ...base, onReply: sent }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); tapReply();
  const input = screen.getByLabelText("Reply to first") as HTMLTextAreaElement; fireEvent.change(input, { target: { value: "reply text" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  expect((await screen.findByRole("alert")).textContent).toContain("may have been queued"); expect(input.value).toBe("reply text");
  fireEvent.click(screen.getByRole("button", { name: "Send reply" })); fireEvent.click(screen.getByRole("button", { name: "Sending…" })); expect(sent).toHaveBeenCalledTimes(2);
  await act(async () => resolve()); expect(screen.getByRole("status").textContent).toBe("Reply queued."); expect(input.value).toBe(""); expect(base.onDismiss).not.toHaveBeenCalled();
});
it("keeps newer notice separate from an old pending reply and passes captured dismissal identity", async () => {
  let finish!: () => void; const onReply = vi.fn(() => new Promise<void>(resolve => { finish = resolve; })); const onDismiss = vi.fn(async () => {});
  const old = entry("first", 1), next = entry("first", 2); next.notice.message = "New request";
  const view = render(<Fixture entries={[old]} actions={{ ...base, onReply, onDismiss }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); tapReply();
  fireEvent.change(screen.getByLabelText("Reply to first"), { target: { value: "Old draft" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  view.rerender(<Fixture entries={[next]} actions={{ ...base, onReply, onDismiss }}/>); await act(async () => finish()); tapReply();
  expect((screen.getByLabelText("Reply to first") as HTMLTextAreaElement).value).toBe(""); expect(screen.queryByText("Reply queued.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); expect(onDismiss).toHaveBeenCalledWith(next);
});
it("disables reply for offline and read-only sessions without removing notices", () => {
  const rows = [session("offline"), session("readonly", { bridgeId: "c" })]; const activity = new Map(rows.map(row => [row.id, { activity: "idle" as const, attention: entry(row.id).notice }]));
  const entries = inboxEntries(rows, activity, [], new Set(), new Set(), new Set(["c"]), () => false); render(<Fixture entries={entries}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect(screen.getByText(/^Reconnect b before replying\.$/)).toBeTruthy(); expect(screen.getByText(/does not have control permission/)).toBeTruthy(); expect(screen.getAllByRole("button", { name: "Reply" }).every(button => (button as HTMLButtonElement).disabled)).toBe(true);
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
  for (const [code, expected] of [["no_data_connection", "was not sent"], ["permission_denied", "permission"], ["unknown_command", "ftown upgrade"]]) {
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
  render(<Fixture actions={{ ...base, onReply }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); tapReply();
  fireEvent.change(screen.getByLabelText("Reply to first"), { target: { value: "Pending draft" } }); fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to workspace" })); expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  expect((screen.getByLabelText("Reply to first") as HTMLTextAreaElement).value).toBe("Pending draft");
  expect(screen.getByRole("button", { name: "Sending…" }).getAttribute("aria-disabled")).toBe("true"); expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sending…" }).disabled, "a switched-off button loses the focus").toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Sending…" })); expect(onReply).toHaveBeenCalledTimes(1);
  await act(async () => finish()); expect(screen.getByRole("status").textContent).toBe("Reply queued.");
});
it("dismisses once however often it is pressed, and keeps the focus on the button when that fails", async () => {
  let fail!: (error: Error) => void; const onDismiss = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
  render(<Fixture actions={{ ...base, onDismiss }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ }));
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Dismiss" }); button.focus(); fireEvent.click(button);
  expect(button.textContent).toBe("Dismissing…"); expect(button.getAttribute("aria-disabled")).toBe("true"); expect(button.disabled).toBe(false);
  fireEvent.click(button); expect(onDismiss).toHaveBeenCalledTimes(1);
  await act(async () => fail(new Error("Not reached")));
  expect(screen.getByRole("alert").textContent).toContain("Not reached"); expect(document.activeElement).toBe(button); expect(button.getAttribute("aria-disabled")).toBeNull();
  fireEvent.click(button); expect(onDismiss).toHaveBeenCalledTimes(2);
});
it("keeps a failed reply and draft after it settles while the inbox is closed", async () => {
  let fail!: (error: Error) => void; const onReply = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
  render(<Fixture actions={{ ...base, onReply }}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); tapReply();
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
  expect(screen.getByText(/^Reconnect b before replying\.$/)).toBeTruthy(); expect(screen.getByRole("group").matches(":disabled")).toBe(true); expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
});
it("maps answer outcomes to user messages", () => {
  const map = (result: Parameters<typeof attentionAnswerSubmitResult>[1]) => attentionAnswerSubmitResult("Bot", result);
  expect(map({ ok: true, delivery: "waiter" })).toEqual({ ok: true, message: "Answer delivered to Bot." });
  expect(map({ ok: true, delivery: "mail" })).toEqual({ ok: true, message: "Answer queued in Bot’s inbox." });
  expect(map({ ok: true, delivery: "mail_failed" })).toEqual({ ok: true, message: "Answer saved, but mail delivery failed. The agent can read it with ftown sessions attention-status." });
  expect(map({ ok: false, code: "attention_already_resolved", message: "x" })).toEqual({ ok: false, message: "This question was already answered or dismissed." });
  expect(map({ ok: false, code: "attention_not_found", message: "x" })).toEqual({ ok: false, message: "This question no longer exists." });
  expect(map({ ok: false, code: "answer_waiter_gone", message: "x" })).toEqual({ ok: false, message: "ftown on the computer that runs this session needs an update to queue your answer after the session stops waiting. You can still answer in the terminal." });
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
    .toEqual({ ok: false, message: "The computer that runs this session is not ready to answer. Try again in a moment." });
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
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); tapReply();
  expect(screen.getByLabelText("Reply to first")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send reply" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
});
it("keeps the reply box for an item the bridge does not track durably", () => {
  const item = entry("first");
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); tapReply();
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
  expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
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
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); openWithParent();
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
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); openWithParent();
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
  render(<Fixture entries={entries}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); openWithParent();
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
  render(<Fixture entries={[item]}/>); fireEvent.click(screen.getByRole("button", { name: /Inbox/ })); openWithParent();
  expect(within(screen.getByRole("article")).queryByText(/^Answered by/)).toBeNull();
});

const HOUR = 3_600_000;
const note = (id: string, title: string, message: string, at = 1, extra: Partial<InboxEntry["notice"]> = {}): InboxEntry => ({ session: session(id), bridgeName: "Laptop", notice: { type: "agent_needs_input", attentionId: `att-${id}`, title, message, receivedAt: at, ...extra } });
const openInbox = () => fireEvent.click(screen.getByRole("button", { name: /^Inbox, / }));
const card = (id: string) => within(document.querySelector(`[data-inbox-entry='${id}']`) as HTMLElement);

it.each(["Work complete", "work completed.", "Task done", "Task finished!", "  Work   complete "])("takes %j for finished work", title => {
  expect(isFinishedNotice(note("a", title, "All 36 screenshots are ready. PR #12 is merged and the checks are green.").notice)).toBe(true);
});
it.each<[string, string, string, Partial<InboxEntry["notice"]>]>([
  ["another title", "Review requested", "All done.", {}],
  ["a title that says more", "Work complete, one question", "All done.", {}],
  ["a question mark", "Work complete", "All done. Shall I merge?", {}],
  ["a full-width question mark", "Work complete", "\u5b8c\u4e86\uff1f", {}],
  ["an Arabic question mark", "Work complete", "\u062a\u0645\u061f", {}],
  ["a request", "Work complete", "Please merge PR #12.", {}],
  ["a wish to hear back", "Work complete", "Reply here when the key is uploaded.", {}],
  ["a decision", "Work complete", "Two options are ready, you decide.", {}],
  ["something the user must do", "Work complete", "The key must be uploaded; I need you for that.", {}],
  ["a question with options", "Work complete", "Done.", { prompt: { channel: "mail", questions: [{ question: "Which", options: [], multiSelect: false, allowText: true }] } }],
  ["an escalation", "Work complete", "Done.", { route: "parent", escalatedAt: "2026-01-01T00:00:00.000Z" }],
  ["a permission prompt", "Work complete", "Done.", { type: "permission_prompt" }],
  ["a blocked session", "Session blocked", "usage limit", {}],
  ["an agent that could not start", "Could not start", "All the files are there.", {}],
])("never takes %s for finished work", (_, title, message, extra) => {
  expect(isFinishedNotice(note("a", title, message, 1, extra).notice)).toBe(false);
});

it.each([
  "PR #398 is ready for your review.", "The PR is ready for review.", "All checks pass. Waiting on your go-ahead to deploy.", "The build is done. Awaiting approval for the production deploy.",
  "I need the API token before I can continue.", "Blocked: the vault password is missing.", "Should I deploy to production", "The branch is green and can be merged; merge when ready.",
  "The tests pass. Let us know which name fits.", "All done. Want me to delete the old files", "The draft is up, take a look.", "The script is written but I cannot run it without access.",
  "Both designs are in the folder. Pick one.", "The release is pending sign-off.", "The migration is ready to run.",
  "Preciso da sua aprovacao para publicar.", "Preciso da sua aprova\u00e7\u00e3o. All the checks pass.", "Alles fertig, warte auf Freigabe.", "Pret a publier, en attente de validation.", "\u51c6\u5907\u597d\u4e86\uff0c\u7b49\u5f85\u6279\u51c6\u3002", "All the tests pass. \u627f\u8a8d\u3092\u304a\u9858\u3044\u3057\u307e\u3059",
])("keeps the request %j among the questions", message => {
  expect(isFinishedNotice(note("a", "Work complete", message).notice)).toBe(false);
});

/** The requests the review of #411 found shown as finished work. */
it.each([
  "PR #398 is ready for your review.",
  "Ready to merge: merge PR #12 when you are happy with it.",
  "Waiting on your go-ahead to deploy.",
  "Awaiting approval for the production deploy.",
  "I need the API token before I can continue.",
  "Should I deploy to production",
  "Which database do you want: Postgres or SQLite",
  "Blocked: the vault password is missing.",
  "Let us know how to go on.",
  "Needs review before merge.",
  "The migration is prepared. Run it from your laptop with admin rights.",
  "Outcome: feature built. Next: say go and I deploy.",
  "Want me to delete the old branch",
  "Escolha entre Postgres e SQLite.",
  "Por favor, revise a migração.",
  "Preciso da sua aprovação para publicar.",
  "Bitte bestätigen, dass ich deployen darf.",
  "Veuillez approuver la migration.",
  "請確認後回覆。",
  "確認してください。",
  "The migration is ready and tested on a copy of the data. All 214 checks pass. Waiting on your go-ahead to deploy it to production.",
])("keeps the reviewed request %j among the questions", message => {
  expect(isFinishedNotice(note("a", "Work complete", message).notice)).toBe(false);
});
/** The second round of the review, and orders at the start of a sentence. */
it.each([
  "Postgres or SQLite: both are set up and tested with the data.", "The token has expired, so the last step is not done.", "The tests are red on macOS and I stopped.",
  "Deploy it with the attached script.", "Open the preview and leave a comment.", "The branch is pushed. Reviewer wanted.",
  "The deploy failed at the last step.", "The upload doesn't work with the new key.", "The build is stuck and the log is attached.",
  "All the files are there. Upload them to the store.", "The key is ready.\n- Rotate the old one with the script.", "Next steps are in the file: run the migration.",
])("keeps %j among the questions", message => {
  expect(isFinishedNotice(note("a", "Work complete", message).notice)).toBe(false);
});
it.each(["Deployed the site and opened the port.", "The open files are closed and the test run is green.", "Added the export. The deploy went through with all checks green."])("still takes %j for finished work", message => {
  expect(isFinishedNotice(note("a", "Work complete", message).notice)).toBe(true);
});
it.each(["Outcome: PR merged. Checks: all green. PR: https://github.com/o/r/pull/1", "Fixed the input field. Help page updated."])("still takes %j for finished work", message => {
  expect(isFinishedNotice(note("a", "Work complete", message).notice)).toBe(true);
});

it("shows the whole text of a finished note without a tap, and the start and the end of a long one", () => {
  const short = "The export is finished. The three files are in the shared folder. " + "Every step of it is described there. ".repeat(10).trim();
  const long = `The start of it. ${"All the middle parts are here. ".repeat(40)}The very last words.`;
  render(<Fixture entries={[note("short", "Work complete", short, 2), note("long", "Work complete", long, 1)]}/>); openInbox();
  expect(card("short").getByRole("button", { expanded: false }).textContent).toContain(short);
  const row = card("long").getByRole("button", { expanded: false });
  expect(row.textContent).toContain("The start of it."); expect(row.textContent).toContain(" \u2026 "); expect(row.textContent).toContain("The very last words.");
  expect(row.textContent!.length).toBeLessThan(700);
  expect(row.querySelector(".truncate")).toBeNull();
  fireEvent.click(row); fireEvent.click(card("short").getByRole("button", { expanded: false }));
  expect(card("long").getByText(long.trim())).toBeTruthy();
  expect(card("short").getAllByText(new RegExp(short))).toHaveLength(1);
});

it("sorts questions by the longest wait, finished work by the newest, and sets aside what waits with a parent", () => {
  const sections = inboxSections([note("new", "Q", "Which?", 30), note("done-old", "Work complete", "All done.", 5), note("old", "Q", "Which?", 10), note("done-new", "Work complete", "All done.", 40), note("theirs", "Work complete", "All done.", 1, { route: "parent" }), note("passed-on", "Q", "Which?", 20, { route: "parent", escalatedAt: "2026-01-01T00:00:00.000Z" })]);
  expect(Object.fromEntries(Object.entries(sections).map(([key, items]) => [key, items.map(item => item.session.id)]))).toEqual({ waiting: ["old", "passed-on", "new"], finished: ["done-new", "done-old"], withParent: ["theirs"] });
});

it("shows headings with counts in order, and only for what there is", () => {
  const view = render(<Fixture entries={[note("done", "Work complete", "All done.", 9), note("ask", "Upload the key", "Then tell me", 3)]}/>); openInbox();
  expect(screen.getAllByRole("heading", { level: 2 }).map(node => node.textContent)).toEqual(["Waiting for your answer \u00b7 1", "Finished \u00b7 1"]);
  expect(screen.getAllByRole("article").map(node => node.getAttribute("data-inbox-entry"))).toEqual(["ask", "done"]);
  view.rerender(<Fixture entries={[note("done", "Work complete", "All done.", 9)]}/>);
  expect(screen.getAllByRole("heading", { level: 2 }).map(node => node.textContent)).toEqual(["Finished \u00b7 1"]);
});

it("says how long an item waits, with the full date in the title, and keeps it current", () => {
  vi.useFakeTimers({ now: 100 * HOUR });
  try {
    render(<Fixture entries={[note("h", "Q", "a", 97 * HOUR), note("m", "Q", "b", 100 * HOUR - 26 * 60_000), note("s", "Q", "c", 100 * HOUR - 20_000), note("ahead", "Q", "d", 101 * HOUR), note("done", "Work complete", "All done.", 100 * HOUR - 8 * 60_000)]}/>); openInbox();
    expect(card("h").getByText("waiting 3h").getAttribute("title")).toBe(new Date(97 * HOUR).toLocaleString());
    expect(card("m").getByText("waiting 26m")).toBeTruthy();
    expect(card("s").getByText("just now")).toBeTruthy();
    expect(card("ahead").getByText("just now")).toBeTruthy();
    expect(card("done").getByText("8m ago")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(card("m").getByText("waiting 27m")).toBeTruthy();
  } finally { vi.useRealTimers(); }
});
it("names the day once an item waits a week", () => {
  vi.useFakeTimers({ now: Date.parse("2026-07-31T12:00:00.000Z") });
  try {
    render(<Fixture entries={[note("d", "Q", "a", Date.parse("2026-07-21T12:00:00.000Z"))]}/>); openInbox();
    expect(card("d").getByText("waiting since Jul 21")).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("opens the reply box on tap, with the focus in it, and keeps the draft when the list changes", () => {
  const a = note("a", "Upload the key", "Then tell me", 5);
  const view = render(<Fixture entries={[a]}/>); openInbox();
  expect(card("a").queryByLabelText("Reply to a")).toBeNull();
  expect(card("a").getByRole("button", { name: "Open session" })).toBeTruthy();
  expect(card("a").getByRole("button", { name: "Dismiss" })).toBeTruthy();
  fireEvent.click(card("a").getByRole("button", { name: "Reply" }));
  const box = card("a").getByLabelText("Reply to a") as HTMLTextAreaElement;
  expect(document.activeElement).toBe(box);
  expect(card("a").queryByRole("button", { name: "Reply" })).toBeNull();
  fireEvent.change(box, { target: { value: "half" } });
  // A longer wait goes above it, and the bridge repeats the same item with a new text and time.
  view.rerender(<Fixture entries={[{ ...a, notice: { ...a.notice, message: "Then tell me, still waiting", receivedAt: 6, attentionSequence: 2 } }, note("b", "Q", "Which?", 1)]}/>);
  expect((card("a").getByLabelText("Reply to a") as HTMLTextAreaElement).value).toBe("half");
});
it("offers no reply while the session cannot receive one, and says why", () => {
  render(<Fixture entries={[{ ...note("a", "Q", "Which", 1), replyDisabledReason: "Reconnect the computer that runs this session before replying." }]}/>); openInbox();
  expect((card("a").getByRole("button", { name: "Reply" }) as HTMLButtonElement).disabled).toBe(true);
  expect(card("a").getByText("Reconnect the computer that runs this session before replying.")).toBeTruthy();
});

it("shows finished work as one row that opens on tap and is dismissed without opening it", async () => {
  const message = "All 36 screenshots are in the drive";
  const item = note("done", "Work complete", message, 9);
  render(<Fixture entries={[item]}/>); openInbox();
  expect(card("done").getAllByRole("button").map(node => node.getAttribute("aria-expanded") ?? node.textContent)).toEqual(["false", "Dismiss"]);
  const row = card("done").getByRole("button", { expanded: false });
  expect(row.textContent).toContain(message);
  fireEvent.click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(card("done").getByRole("button", { name: "Open session" })).toBeTruthy();
  fireEvent.click(card("done").getByRole("button", { name: "Reply" }));
  expect(card("done").getByLabelText("Reply to done")).toBeTruthy();
  await act(async () => { fireEvent.click(card("done").getByRole("button", { name: "Dismiss" })); });
  expect(base.onDismiss).toHaveBeenCalledExactlyOnceWith(item);
});
it("shows on the closed row that dismissing it failed", async () => {
  render(<Fixture entries={[note("done", "Work complete", "All done.", 9)]} actions={{ ...base, onDismiss: vi.fn(async () => { throw new Error("Bridge refused"); }) }}/>); openInbox();
  fireEvent.click(card("done").getByRole("button", { name: "Dismiss" }));
  expect((await card("done").findByRole("alert")).textContent).toBe("Bridge refused");
});

const choice = (allowText: boolean, options = [{ label: "Per line" }, { label: "Per invoice" }]): InboxEntry => note("q", "Rounding", "Per line or per invoice?", 1, { prompt: { channel: "mail", questions: [{ question: "Per line or per invoice?", options, multiSelect: false, allowText }] } });
it("never sends on the tap of an option: it selects it and offers Send answer", async () => {
  const item = choice(true); render(<Fixture entries={[item]}/>); openInbox();
  expect(card("q").queryByRole("button", { name: "Send answer" })).toBeNull();
  expect(card("q").queryByRole("textbox")).toBeNull();
  fireEvent.click(card("q").getByLabelText("Per invoice"));
  expect(base.onAnswer).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(card("q").getByRole("button", { name: "Send answer" })); });
  expect(base.onAnswer).toHaveBeenCalledExactlyOnceWith(item, [{ selected: [1] }]);
});
it("opens the text field with Other\u2026, or with Reply when there are no options", async () => {
  const other = choice(true); const view = render(<Fixture entries={[other]}/>); openInbox();
  fireEvent.click(card("q").getByRole("button", { name: "Other\u2026" }));
  expect(document.activeElement).toBe(card("q").getByRole("textbox"));
  fireEvent.change(card("q").getByRole("textbox"), { target: { value: "per page" } });
  await act(async () => { fireEvent.click(card("q").getByRole("button", { name: "Send answer" })); });
  expect(base.onAnswer).toHaveBeenLastCalledWith(other, [{ selected: [], text: "per page" }]);
  view.unmount();
  render(<Fixture entries={[choice(true, [])]}/>); openInbox();
  fireEvent.click(card("q").getByRole("button", { name: "Reply" }));
  expect(document.activeElement).toBe(card("q").getByLabelText("Your answer"));
});

it("keeps what waits with a parent closed, and a half-filled answer when the parent passes it on", () => {
  const item = routedEntry({}, { parentName: "Boss" });
  const view = render(<Fixture entries={[item]}/>); openInbox();
  const toggle = screen.getByRole("button", { name: /^With a parent session \u00b7 1/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("article")).toBeNull();
  fireEvent.click(toggle);
  fireEvent.click(within(screen.getByRole("article")).getByRole("button", { name: "Answer now" }));
  fireEvent.click(screen.getByLabelText("Safe"));
  view.rerender(<Fixture entries={[{ ...item, notice: { ...item.notice, escalatedAt: "2026-01-01T00:00:00.000Z" } }]}/>);
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Waiting for your answer \u00b7 1");
  expect((screen.getByLabelText("Safe") as HTMLInputElement).checked).toBe(true);
});

it("keeps a half-filled answer when the parent group is closed and opened again", () => {
  render(<Fixture entries={[routedEntry({}, { parentName: "Boss" })]}/>); openInbox(); openWithParent();
  fireEvent.click(screen.getByRole("button", { name: "Answer now" }));
  fireEvent.click(screen.getByLabelText("Safe"));
  openWithParent();
  expect(screen.queryByRole("article")).toBeNull();
  openWithParent();
  expect((screen.getByLabelText("Safe") as HTMLInputElement).checked).toBe(true);
});

it("moves the focus to the heading when the item that had it goes away", async () => {
  const a = note("a", "Q", "Which", 1), b = note("b", "Q", "Which", 2);
  const view = render(<Fixture entries={[a, b]}/>); openInbox();
  card("a").getByRole("button", { name: "Dismiss" }).focus();
  view.rerender(<Fixture entries={[b]}/>);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Inbox" }));
  card("b").getByRole("button", { name: "Dismiss" }).focus();
  view.rerender(<Fixture entries={[a, b]}/>);
  expect(document.activeElement).toBe(card("b").getByRole("button", { name: "Dismiss" }));
});
it("shows only Answer in terminal for a harness question until an option is chosen", () => {
  render(<Fixture entries={[promptEntry("first", "hook")]}/>); openInbox();
  expect(card("first").getByRole("button", { name: "Answer in terminal" })).toBeTruthy();
  expect(card("first").queryByRole("button", { name: "Send answer" })).toBeNull();
  fireEvent.click(card("first").getByLabelText("Safe"));
  expect(card("first").getByRole("button", { name: "Send answer" })).toBeTruthy();
});

describe("an item that closes while text is typed for it", () => {
  const typeReply = (id: string, value: string) => { fireEvent.click(card(id).getByRole("button", { name: "Reply" })); const box = card(id).getByLabelText(`Reply to ${id}`) as HTMLTextAreaElement; box.focus(); fireEvent.change(box, { target: { value } }); return box; };
  const items = () => [note("a", "Q", "First?", 1), note("b", "Q", "Second?", 2), note("c", "Q", "Third?", 3)];
  const shown = () => screen.queryAllByRole("article").map(node => node.getAttribute("data-inbox-entry"));

  it("stays in its place with the focus and says so, while untouched items leave", () => {
    const view = render(<Fixture entries={items()}/>); openInbox();
    const box = typeReply("b", "half");
    view.rerender(<Fixture entries={[note("d", "Q", "Fourth?", 4)]}/>);
    expect(shown()).toEqual(["b", "d"]);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("half");
    expect(card("b").getByRole("status").textContent).toBe("This item is closed. You can still send your text: the session gets it as a message.");
    expect(card("b").queryByText(/^waiting/)).toBeNull();
    expect(card("d").getByText(/^waiting/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Waiting for your answer · 1" })).toBeTruthy();
    expect(card("b").queryByRole("button", { name: "Dismiss" })).toBeNull();
    view.rerender(<Fixture entries={[]}/>);
    expect(screen.getByRole("heading", { name: "Closed, with your text" })).toBeTruthy();
    expect(screen.queryByText("No messages.")).toBeNull();
  });

  it("goes away when the text is emptied, sent or the person closes it", async () => {
    const view = render(<Fixture entries={items()}/>); openInbox();
    const [a] = [typeReply("a", "for a"), typeReply("b", "for b"), typeReply("c", "for c")];
    view.rerender(<Fixture entries={[]}/>);
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.change(a, { target: { value: "" } });
    expect(shown()).toEqual(["b", "c"]);
    fireEvent.click(card("c").getByRole("button", { name: "Close" }));
    expect(shown()).toEqual(["b"]);
    await act(async () => { fireEvent.click(card("b").getByRole("button", { name: "Send reply" })); });
    expect(base.onReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ closed: "closed", session: expect.objectContaining({ id: "b" }), notice: expect.objectContaining({ attentionId: items()[1].notice.attentionId }) }), "for b");
    expect(shown()).toEqual([]);
    expect(screen.getByText("No messages.")).toBeTruthy();
    // The same item, open again, starts empty.
    view.rerender(<Fixture entries={items()}/>);
    expect(card("a").queryByLabelText("Reply to a")).toBeNull();
  });

  it("keeps the text when sending it fails after the item closed, and says nothing of closing while it is sent", async () => {
    let fail: (error: Error) => void = () => {};
    const actions = { ...base, onReply: vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; })) };
    const view = render(<Fixture entries={items()} actions={actions}/>); openInbox();
    const box = typeReply("a", "for a");
    fireEvent.click(card("a").getByRole("button", { name: "Send reply" }));
    view.rerender(<Fixture entries={[]} actions={actions}/>);
    expect(card("a").queryByRole("status")).toBeNull();
    await act(async () => { fail(new Error("Not sent")); });
    expect(card("a").getByRole("alert").textContent).toBe("Not sent");
    expect(card("a").getByRole("status").textContent).toContain("This item is closed.");
    expect(box.value).toBe("for a");
  });

  it("leaves at once when the person dismisses it with text in it", async () => {
    const view = render(<Fixture entries={items()}/>); openInbox();
    typeReply("a", "never mind");
    await act(async () => { fireEvent.click(card("a").getByRole("button", { name: "Dismiss" })); });
    view.rerender(<Fixture entries={items().slice(1)}/>);
    expect(shown()).toEqual(["b", "c"]);
  });

  it("says why the text cannot be sent, and copies it", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      const describeClosed = (item: InboxEntry): InboxEntry => ({ ...item, closed: "replaced", replyDisabledReason: "This session is not running." });
      const page = (entries: InboxEntry[]) => <SessionInboxPage entries={entries} describeClosed={describeClosed} open onClose={vi.fn()} {...base}/>;
      const view = render(page(items()));
      const box = typeReply("a", "for a");
      view.rerender(page([]));
      expect(card("a").getByRole("status").textContent).toBe("A newer message from this session came after this one. Your text cannot be sent: This session is not running. You can copy it.");
      expect(box.readOnly).toBe(true);
      expect((card("a").getByRole("button", { name: "Send reply" }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { fireEvent.click(card("a").getByRole("button", { name: "Copy text" })); });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("for a");
      expect(card("a").getByText("Text copied.")).toBeTruthy();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the typed answer of a closed question to copy, not to send, and lets one with only an option go", async () => {
    const ask = (id: string): InboxEntry => { const item = note(id, "Q", "Which?", 1); item.notice = { ...item.notice, prompt: { channel: "mail", questions: [{ question: "Which?", options: [{ label: "Fast" }], multiSelect: false, allowText: true }] } }; return item; };
    const view = render(<Fixture entries={[ask("a"), ask("b")]}/>); openInbox();
    fireEvent.click(card("a").getByRole("button", { name: "Other…" }));
    fireEvent.change(card("a").getByLabelText("Other answer or note (optional)"), { target: { value: "Neither" } });
    fireEvent.click(card("b").getByLabelText("Fast"));
    view.rerender(<Fixture entries={[]}/>);
    expect(shown()).toEqual(["a"]);
    expect(card("a").getByRole("status").textContent).toBe("This item is closed. Your answer can no longer be sent, but you can copy your text.");
    expect((card("a").getByLabelText("Other answer or note (optional)") as HTMLTextAreaElement).value).toBe("Neither");
    expect(card("a").queryByRole("button", { name: "Send answer" })).toBeNull();
    expect(card("a").getByRole("button", { name: "Copy text" })).toBeTruthy();
    fireEvent.click(card("a").getByRole("button", { name: "Close" }));
    expect(shown()).toEqual([]);
  });

  it("does not keep a question whose answer was sent", async () => {
    const item = promptEntry("a", "mail"); item.notice.prompt!.questions[0].allowText = true;
    const view = render(<Fixture entries={[item]}/>); openInbox();
    fireEvent.click(card("a").getByRole("button", { name: "Other…" }));
    fireEvent.change(card("a").getByLabelText("Other answer or note (optional)"), { target: { value: "Neither" } });
    await act(async () => { fireEvent.click(card("a").getByRole("button", { name: "Send answer" })); });
    view.rerender(<Fixture entries={[]}/>);
    expect(shown()).toEqual([]);
  });
});
