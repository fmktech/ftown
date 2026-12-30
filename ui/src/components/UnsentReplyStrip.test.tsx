// @vitest-environment jsdom
/** A reply that was begun and whose question was closed elsewhere: one quiet line at its agent. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BegunReplies, type Question } from "@/lib/begun-replies";
import type { MessageClient } from "@/lib/message-client";
import type { Session } from "@/types";
import { AttentionDraftsProvider, useAttentionDraft } from "./AttentionDrafts";
import type { InboxEntry } from "./SessionInbox";
import { useBegunReplies } from "@/hooks/dashboard/useBegunReplies";
import { UnsentReplyStrip } from "./UnsentReplyStrip";

const client = { securityRuntime: { identity: { endpoint: { id: "browser" } }, state: () => ({ status: "ready" }), bridge: (id: string) => ({ permissions: ["read"], endpoint: { id: `key-of-${id}` } }) } } as unknown as MessageClient;
const ask = (eventId = "ask", sessionId = "s", bridgeId = "birch"): Question => ({ bridgeId, sessionId, eventId });
const entry = (closed?: "closed"): InboxEntry => ({ session: { id: "s", bridgeId: "birch", name: "Fig", status: "running", createdAt: "", updatedAt: "" } as Session, bridgeName: "Laptop", notice: { type: "agent_needs_input", title: "Review", message: "", attentionId: "ask", receivedAt: 1 }, ...(closed && { closed }) });
const text = (reply: string) => ({ reply, answer: null });
let store: BegunReplies, used = 0; const onCopy = vi.fn(), all = new Set(["birch", "moss"]);
const line = () => screen.queryByTestId("unsent-reply"), words = () => line()?.querySelector("[role=status]")?.textContent ?? null;
const press = (name: string, options?: MouseEventInit) => act(() => { fireEvent.click(screen.getByRole("button", { name }), options); });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)), mark = (question: Question, reply: string, how: "unsent" | "maybe" = "unsent") => act(() => { store.write(question, text(reply)); store.close(question, how); });
function Field({ item }: { item: InboxEntry }) { const { draft, change } = useAttentionDraft(item); return <textarea aria-label="Reply" value={draft.reply} onChange={event => { const reply = event.target.value; change(now => ({ ...now, reply })); }} />; }
function page(sessionId = "s", { ready = all, item, bridgeId = "birch", halves = 1 }: { ready?: ReadonlySet<string>; item?: InboxEntry; bridgeId?: string; halves?: number } = {}) {
  return <AttentionDraftsProvider keep={{ replies: store, ready }}><input aria-label="Terminal" />{item && <Field item={item} />}
    {Array.from({ length: halves }, (_, half) => <UnsentReplyStrip key={`${half}:${bridgeId}:${sessionId}`} replies={store} answered={ready.has(bridgeId)} session={{ bridgeId, sessionId }} lastUse={() => used} onCopy={onCopy} />)}</AttentionDraftsProvider>;
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-30T10:00:00Z")); localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); used = 0; store = new BegunReplies(client, "owner", new Map()); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it("is there when its agent is opened, only there, with words that say no more than is known, and without the text or the keyboard", async () => {
  mark(ask(), "the north one"); mark(ask("ask", "t"), "of another agent", "maybe"); mark(ask("ask", "s", "moss"), "of another computer");
  const view = render(page("none")); screen.getByLabelText("Terminal").focus(); expect(line()).toBeNull();
  view.rerender(page()); expect(words()).toBe("Your reply was not sent. The question was closed."); expect(line()!.textContent).not.toContain("north");
  expect(document.activeElement).toBe(screen.getByLabelText("Terminal")); expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(page("t")); expect(words()).toBe("Your reply may have arrived. The question was closed.");
  view.rerender(page("s", { ready: new Set(["moss"]) })); expect(line()).toBeNull();
});

it("shows, copies and removes the text, each without taking the keyboard", async () => {
  mark(ask(), "the north one\nand slowly"); render(page());
  for (const button of screen.getAllByRole("button")) expect(fireEvent.mouseDown(button)).toBe(false);
  press("Copy"); expect(onCopy).toHaveBeenCalledExactlyOnceWith("the north one\nand slowly");
  press("Show"); expect(line()!.querySelector("pre")!.textContent).toBe("the north one\nand slowly"); press("Hide"); expect(line()!.querySelector("pre")).toBeNull();
  press("Remove"); expect(line()).toBeNull(); expect(localStorage).toHaveLength(0);
});

it("copies every text of an answer with several questions on a line of its own", () => {
  act(() => { store.write(ask(), { reply: "", answer: { question: "digest", entries: [{ selected: [1], text: "by noon" }, { selected: [0] }, { selected: [], text: "in two parts" }] } }); store.close(ask(), "unsent"); });
  render(page()); press("Copy"); expect(onCopy).toHaveBeenCalledExactlyOnceWith("by noon\nin two parts");
});

it("several texts stand in one line, the newest first; the second click of a double click removes no second one", () => {
  mark(ask("a"), "older"); vi.advanceTimersByTime(1000); mark(ask("b"), "newer"); render(page());
  expect(words()).toBe("Your reply was not sent. The question was closed. And 1 more."); press("Show"); expect(line()!.querySelector("pre")!.textContent).toBe("newer");
  press("Remove", { detail: 1 }); press("Remove", { detail: 2 }); expect(words()).toBe("Your reply was not sent. The question was closed."); expect(line()!.querySelector("pre")).toBeNull();
  press("Show"); expect(line()!.querySelector("pre")!.textContent).toBe("older");
});

it("a text that another tab removes takes its open view along: the next one is not shown unasked", () => {
  mark(ask("a"), "older"); vi.advanceTimersByTime(1000); mark(ask("b"), "newer"); render(page()); press("Show"); act(() => store.drop(ask("b")));
  expect(line()).not.toBeNull(); expect(line()!.querySelector("pre")).toBeNull(); press("Show"); expect(line()!.querySelector("pre")!.textContent).toBe("older");
});

it("does not come while somebody types in that terminal, only once they pause for 3 seconds", async () => {
  render(page()); used = Date.now(); mark(ask(), "half");
  for (let second = 0; second < 10; second++) { await wait(1000); used = Date.now(); expect(line()).toBeNull(); }
  await wait(2999); expect(line()).toBeNull(); await wait(1); expect(line()).not.toBeNull();
});

it("is there at once when the agent is opened, also right after typing in another terminal", () => {
  mark(ask(), "half"); used = Date.now(); render(page()); expect(line()).not.toBeNull();
});

it("goes at once by a press here, and elsewhere only when nobody types", async () => {
  mark(ask(), "half"); render(page()); used = Date.now(); act(() => store.drop(ask()));
  await wait(2999); expect(line()).not.toBeNull(); await wait(1); expect(line()).toBeNull();
  mark(ask(), "again"); expect(line()).not.toBeNull(); used = Date.now(); press("Remove"); expect(line()).toBeNull();
});

it("the same agent in both halves: one text, and Remove takes it from both", () => {
  mark(ask(), "half"); render(page("s", { halves: 2 })); expect(screen.getAllByTestId("unsent-reply")).toHaveLength(2);
  act(() => { fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]); }); expect(screen.queryAllByTestId("unsent-reply")).toHaveLength(0);
});

it("goes when another tab removes it, and after a day", async () => {
  mark(ask(), "half"); const view = render(page()); expect(line()).not.toBeNull();
  localStorage.clear(); act(() => { window.dispatchEvent(new StorageEvent("storage", { key: null })); }); expect(line()).toBeNull();
  mark(ask(), "half"); view.unmount(); vi.advanceTimersByTime(24 * 60 * 60_000); render(page()); expect(line()).toBeNull();
});

it("stays away while the closed item itself still shows the text, and comes after a reload with what was typed last", async () => {
  const view = render(page("s", { item: entry() })), type = (value: string) => fireEvent.change(screen.getByLabelText("Reply"), { target: { value } });
  type("half"); await wait(500); view.rerender(page("s", { item: entry("closed") })); act(() => store.close(ask(), "unsent")); await wait(5000); expect(line()).toBeNull();
  type("half and more"); await wait(500); view.unmount(); render(page()); press("Copy"); expect(onCopy).toHaveBeenCalledExactlyOnceWith("half and more");
});

it("stays the very same line while the connection goes and comes back", async () => {
  mark(ask(), "half"); const send = vi.fn(async () => ({ success: false })), none = new Set<string>();
  function Page({ ready }: { ready: ReadonlySet<string> }) {
    const { replies, answered } = useBegunReplies({ client, account: "owner", ready, inbox: [], sendCommand: send as never });
    return <UnsentReplyStrip replies={replies} answered={answered.has("birch")} session={{ bridgeId: "birch", sessionId: "s" }} lastUse={() => used} onCopy={onCopy} />;
  }
  const view = render(<Page ready={none} />); expect(line()).toBeNull(); view.rerender(<Page ready={all} />); const first = line(); expect(first).not.toBeNull();
  for (let time = 0; time < 3; time++) { view.rerender(<Page ready={none} />); await wait(10_000); expect(line()).toBe(first); view.rerender(<Page ready={all} />); await wait(10_000); expect(line()).toBe(first); }
});

it("stays while an old list shows its question as open again, and goes when the computer says that it is", async () => {
  mark(ask(), "half"); const view = render(page()); expect(line()).not.toBeNull();
  view.rerender(page("s", { item: entry() })); expect((screen.getByLabelText("Reply") as HTMLTextAreaElement).value).toBe("half"); await wait(5000); expect(line()).not.toBeNull();
  view.rerender(page()); await wait(5000); expect(line()).not.toBeNull();
  view.rerender(page("s", { item: entry() })); act(() => store.open(ask())); expect(line()).toBeNull(); expect((screen.getByLabelText("Reply") as HTMLTextAreaElement).value).toBe("half");
});

it.each([["the field of the closed item is emptied", () => fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "" } })], ["it was put away or confirmed late", () => store.write(ask(), null)]])("does not come after a reload when %s", async (_, away) => {
  const view = render(page("s", { item: entry() })); fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "half" } }); await wait(500);
  view.rerender(page("s", { item: entry("closed") })); act(() => store.close(ask(), "maybe")); act(() => { away(); }); expect(localStorage).toHaveLength(0);
  view.unmount(); render(page()); expect(line()).toBeNull();
});
