// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import type { InboxEntry } from "../SessionInbox";
import { AnswerBand, type AnswerBandProps } from "./AnswerBand";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const entry = (id: string, attentionId: string, question: string | null, more: Partial<InboxEntry["notice"]> = {}): InboxEntry => ({ session: { id, bridgeId: "b", name: id, status: "running" } as Session, bridgeName: "Heron",
  notice: { type: question ? "ask_user" : "agent_needs_input", title: "Question", message: question ?? "Three pages rewritten", attentionId, receivedAt: 1, ...(question && { prompt: { channel: "mail" as const, questions: [{ question, options: [{ label: "58 mm" }, { label: "80 mm" }], multiSelect: false, allowText: true }] } }), ...more } });
const paper = entry("s1", "a1", "Which paper width?"), other = entry("s1", "a2", "Which printer?");
function show(entries: InboxEntry[] = [paper]) {
  const calls = { onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async () => ({ ok: true, message: "Answer delivered to s1." })), onTerminal: vi.fn() };
  const element = (props: Partial<AnswerBandProps>) => <AttentionDraftsProvider><textarea aria-label="Terminal" /><AnswerBand sessionId="s1" entries={entries} look="light" {...calls} {...props} /></AttentionDraftsProvider>;
  const { rerender, container } = render(element({}));
  return { ...calls, container, again: (props: Partial<AnswerBandProps>) => rerender(element(props)), press: (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name })) };
}
const panel = () => document.querySelector<HTMLElement>(".m2-band-panel")!;

it("is not there without anything open", () => { const s = show([]); expect(s.container.querySelector(".m2")).toBeNull(); });

it("shows the question in one line, does not open by itself and leaves the keyboard where it is", () => {
  const s = show([]); screen.getByRole("textbox", { name: "Terminal" }).focus(); s.again({ entries: [paper] });
  expect(screen.getAllByText("Which paper width?").length).toBeGreaterThan(0); expect(panel().hidden).toBe(true); expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Terminal" }));
});

it("sends the chosen answer for this item and says what became of it", async () => {
  vi.useFakeTimers(); const s = show(); s.press("Answer"); expect(panel().hidden).toBe(false);
  fireEvent.click(screen.getByRole("radio", { name: "80 mm" })); const send = screen.getByRole("button", { name: "Send answer" }); send.focus(); await act(async () => { fireEvent.click(send); });
  expect(s.onAnswer).toHaveBeenCalledTimes(1); const [item, answers] = s.onAnswer.mock.calls[0] as unknown as [InboxEntry, Array<{ selected: number[] }>]; expect(item).toBe(paper); expect(answers[0].selected).toEqual([1]);
  s.again({ entries: [] }); expect(screen.getByRole("status").textContent).toBe("Answer delivered to s1."); act(() => { vi.advanceTimersByTime(1); }); expect(s.onTerminal).toHaveBeenCalledTimes(1);
  act(() => { vi.advanceTimersByTime(6_000); }); expect(s.container.querySelector(".m2")).toBeNull();
});

it("gives the keyboard back to the terminal after sending, also when the button loses the focus while it sends", async () => {
  let arrived!: () => void; const s = show([paper, other]), wait = { onAnswer: vi.fn(() => new Promise<{ ok: true; message: string }>(done => { arrived = () => done({ ok: true, message: "Sent." }); })) }; s.again({ entries: [paper], ...wait }); s.press("Answer");
  fireEvent.click(screen.getByRole("radio", { name: "80 mm" })); const send = screen.getByRole("button", { name: "Send answer" }); send.focus(); act(() => send.blur()); fireEvent.click(send);
  s.again({ entries: [paper], ...wait, look: "dark" }); expect(document.activeElement).toBe(s.container.querySelector("section")); expect(s.onTerminal).not.toHaveBeenCalled();
  await act(async () => arrived()); s.again({ entries: [] }); await waitFor(() => expect(s.onTerminal).toHaveBeenCalledTimes(1));
});

it("does not take the keyboard from somebody who went on elsewhere", async () => {
  const s = show(); s.press("Answer"); screen.getByRole("radio", { name: "80 mm" }).focus(); const terminal = screen.getByRole("textbox", { name: "Terminal" }); terminal.focus();
  s.again({ entries: [] }); await new Promise(done => setTimeout(done)); expect(document.activeElement).toBe(terminal); expect(s.onTerminal).not.toHaveBeenCalled();
});

it("closes with Escape, gives the keyboard back to the terminal and keeps what was typed", () => {
  const s = show(); s.press("Answer"); s.press(/own|other|write|text/i); const field = panel().querySelector("textarea")!; fireEvent.change(field, { target: { value: "110 mm" } });
  fireEvent.keyDown(field, { key: "Escape" }); expect(panel().hidden).toBe(true); expect(s.onTerminal).toHaveBeenCalledTimes(1);
  s.press("Answer"); expect(panel().querySelector("textarea")!.value).toBe("110 mm");
});

it("says Close and does not repeat the question while it is open", () => {
  const s = show(); s.press("Answer"); expect(screen.getByRole("button", { name: "Close" }).getAttribute("aria-expanded")).toBe("true"); expect(document.querySelector(".m2-band-text")!.textContent).toBe(""); s.press("Close"); expect(panel().hidden).toBe(true);
});

it("keeps the button that sends in view while somebody writes", async () => {
  const seen: Element[] = [], before = Element.prototype.scrollIntoView; Element.prototype.scrollIntoView = function () { seen.push(this); };
  try {
    const s = show(); s.press("Answer"); s.press(/^Other/); const field = panel().querySelector("textarea")!; field.focus(); fireEvent.input(field, { target: { value: "1" } });
    await waitFor(() => expect(seen).toContain(screen.getByRole("button", { name: "Send answer" })));
  } finally { Element.prototype.scrollIntoView = before; }
});

it("keeps the room for writing when the finger goes from the text to the button, until the form closes", () => {
  const s = show(), writing = () => s.container.querySelector("section")!.hasAttribute("data-writing"); s.press("Answer"); expect(writing()).toBe(false);
  s.press(/^Other/); const field = panel().querySelector("textarea")!; act(() => field.focus()); expect(writing()).toBe(true); act(() => field.blur()); expect(writing()).toBe(true);
  s.press("Close"); expect(writing()).toBe(false); s.press("Answer"); expect(writing()).toBe(false);
});

it("goes to the next open item, each with its own text", () => {
  const s = show([paper, other]); s.press(/1 of 2/); expect(panel().textContent).toContain("Which printer?"); s.press(/2 of 2/); expect(panel().textContent).toContain("Which paper width?");
});

it("is one line again for another agent, and shows nothing of the one before", () => {
  const s = show(); s.press("Answer"); s.press(/own|other|write|text/i); fireEvent.change(panel().querySelector("textarea")!, { target: { value: "110 mm" } });
  s.again({ sessionId: "s2", entries: [entry("s2", "b1", "Ship it?")] }); expect(panel().hidden).toBe(true); expect(s.container.querySelector("section")!.textContent).not.toContain("paper"); expect(s.container.innerHTML).not.toContain("110 mm");
  s.again({ sessionId: "s2", entries: [] }); expect(s.container.querySelector(".m2")).toBeNull();
});

it("keeps an item with typed text when it closes elsewhere", () => {
  const s = show(); s.press("Answer"); s.press(/own|other|write|text/i); fireEvent.change(panel().querySelector("textarea")!, { target: { value: "110 mm" } });
  s.again({ entries: [] }); expect(panel().textContent).toContain("This item is closed."); expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
});

it("says quietly that a question is first with the manager, and shows untrusted text as text", () => {
  const s = show([entry("s1", "a3", "<img src=x> ok?", { route: "parent" } as Partial<InboxEntry["notice"]>)]);
  expect(s.container.querySelector("[data-kind]")!.getAttribute("data-kind")).toBe("parent"); expect(screen.getByText("With its manager:")).toBeTruthy(); expect(s.container.querySelector(".m2-band .m2-mark")).toBeNull(); expect(s.container.querySelector("img")).toBeNull();
});

it("closes with Escape right after opening, from its own button", () => {
  const s = show(); s.press("Answer"); const close = screen.getByRole("button", { name: "Close" }); close.focus();
  fireEvent.keyDown(close, { key: "Escape" }); expect(panel().hidden).toBe(true); expect(s.onTerminal).toHaveBeenCalled();
});

it("goes by itself to no button and not to the terminal when the item closes before the first letter", async () => {
  const s = show([paper]); s.press("Answer"); s.press(/^Other/); act(() => panel().querySelector("textarea")!.focus());
  s.again({ entries: [other] }); await act(async () => { await new Promise(done => setTimeout(done)); }); expect(document.activeElement).toBe(s.container.querySelector("section")); expect(panel().hidden).toBe(true);
  s.press("Answer"); s.press(/^Other/); act(() => panel().querySelector("textarea")!.focus()); s.again({ entries: [] }); await new Promise(done => setTimeout(done)); expect(document.activeElement).toBe(document.body); expect(s.onTerminal).not.toHaveBeenCalled();
});

it("keeps the keys when its field is switched off, and Escape still closes it", () => {
  const s = show(); s.press("Answer"); s.press(/^Other/); const field = panel().querySelector("textarea")!; act(() => field.focus()); fireEvent.change(field, { target: { value: "76 m" } });
  act(() => field.blur()); s.again({ entries: [{ ...paper, replyDisabledReason: "Heron is offline." }] }); const band = s.container.querySelector("section")!; expect(document.activeElement).toBe(band); expect(panel().querySelector("textarea")!.value).toBe("76 m");
  fireEvent.keyDown(band, { key: " " }); expect(panel().hidden).toBe(false); expect(s.onTerminal).not.toHaveBeenCalled(); fireEvent.keyDown(band, { key: "Escape" }); expect(panel().hidden).toBe(true);
});

it("has the most urgent item in its line again once it is closed", () => {
  const s = show([paper]); s.press("Answer"); s.again({ entries: [other, paper] }); expect(panel().textContent).toContain("Which paper width?"); s.press("Close"); expect(document.querySelector(".m2-band-text")!.textContent).toBe("Which printer?");
});

it("does not give the keyboard to the terminal when a failed sending is followed by a closed item", async () => {
  const s = show(); const fails = { onAnswer: vi.fn(async () => ({ ok: false, message: "Not connected." })) }; s.again({ entries: [paper], ...fails }); s.press("Answer"); const choice = screen.getByRole("radio", { name: "80 mm" }); act(() => choice.focus()); fireEvent.click(choice);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send answer" })); }); s.again({ entries: [], ...fails }); await new Promise(done => setTimeout(done)); expect(s.onTerminal).not.toHaveBeenCalled();
});

it("leaves Escape to an input method that is composing", () => {
  const s = show(); s.press("Answer"); s.press(/^Other/); fireEvent.keyDown(panel().querySelector("textarea")!, { key: "Escape", isComposing: true }); expect(panel().hidden).toBe(false);
});

it("shows nothing of what was typed for another agent and closed since", () => {
  const s = show(); s.press("Answer"); s.press(/^Other/); fireEvent.change(panel().querySelector("textarea")!, { target: { value: "110 mm" } }); s.again({ entries: [] }); expect(s.container.innerHTML).toContain("110 mm");
  s.again({ sessionId: "s2", entries: [entry("s2", "b1", "Ship it?")] }); expect(screen.queryByRole("button", { name: /1 of 2/ })).toBeNull();
});

it("after the person's own answer the keyboard goes to the terminal, also when another question is left", async () => {
  const s = show([paper, other]); s.press("Answer"); const choice = screen.getByRole("radio", { name: "80 mm" }); act(() => choice.focus()); fireEvent.click(choice);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send answer" })); }); s.again({ entries: [other] }); expect(panel().hidden).toBe(true); await waitFor(() => expect(s.onTerminal).toHaveBeenCalledTimes(1));
});

it("takes the next one along when the panel is open", () => {
  const s = show([paper, other]); s.press("Answer"); s.press(/1 of 2/); expect(panel().hidden).toBe(false); expect(panel().textContent).toContain("Which printer?");
});

it("does not count something sent long ago as the reason why the item closes", async () => {
  const s = show(), now = vi.spyOn(Date, "now"); try {
    s.press("Answer"); const choice = screen.getByRole("radio", { name: "80 mm" }); act(() => choice.focus()); fireEvent.click(choice);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send answer" })); }); now.mockReturnValue(Date.now() + 60_000);
    s.again({ entries: [] }); await new Promise(done => setTimeout(done)); expect(s.onTerminal).not.toHaveBeenCalled();
  } finally { now.mockRestore(); }
});

it("shows a review from the card while nothing is open, and puts it away with one press", () => {
  const review = { kind: "review" as const, text: "Three pages, please read them", onDismiss: vi.fn() }, s = show([]); s.again({ entries: [], waits: review });
  expect(screen.getByRole("region", { name: "Open review" }).textContent).toContain(review.text); s.press("Dismiss the review");
  expect(review.onDismiss).toHaveBeenCalledOnce(); expect(s.onTerminal).toHaveBeenCalledOnce();
  s.again({ entries: [], waits: { ...review, kind: "question" } }); expect(screen.getByRole("region", { name: "Open question" })).toBeTruthy(); s.press("Dismiss the question"); expect(review.onDismiss).toHaveBeenCalledTimes(2);
  s.again({ entries: [paper], waits: review }); expect(screen.queryByRole("region", { name: "Open review" })).toBeNull(); expect(screen.getByRole("region", { name: "Open question" })).toBeTruthy();
});

it("the word that an answer arrived stays while somebody types: its going would change the size of the terminal", async () => {
  vi.useFakeTimers(); const s = show(); s.press("Answer"); fireEvent.click(screen.getByRole("radio", { name: "80 mm" })); await act(async () => { s.press("Send answer"); });
  const said = () => s.container.querySelector(".m2-band-result")?.textContent;
  s.again({ entries: [], hold: "none" }); expect(said()).toBe("Answer delivered to s1.");
  act(() => vi.advanceTimersByTime(60_000)); expect(said()).toBe("Answer delivered to s1.");
  s.again({ entries: [] }); expect(said()).toBeUndefined();
});
