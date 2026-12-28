// @vitest-environment jsdom
/* What is open in the answer line stays in front, also for the questions after the first one. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import type { InboxEntry } from "../SessionInbox";
import { AnswerBand } from "./AnswerBand";
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const entry = (attentionId: string, question: string): InboxEntry => ({ session: { id: "s1", bridgeId: "b", name: "s1", status: "running" } as Session, bridgeName: "Heron",
  notice: { type: "ask_user", title: "Question", message: question, attentionId, receivedAt: 1, prompt: { channel: "mail" as const, questions: [{ question, options: [{ label: "A" }], multiSelect: false, allowText: true }] } } });
const a = entry("a1", "Which paper width?"), b = entry("a2", "Which printer?"), c = entry("a3", "Delete the disk?");
const fns = { onDismiss: async () => {}, onReply: async () => {}, onAnswer: vi.fn(async () => ({ ok: true, message: "Sent." })), onTerminal: vi.fn() };
const at = (entries: InboxEntry[]) => <AttentionDraftsProvider><textarea aria-label="Terminal" /><AnswerBand sessionId="s1" entries={entries} look="light" {...fns} /></AttentionDraftsProvider>;
const wait = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });
const panel = () => document.querySelector<HTMLElement>(".m2-band-panel");
const openIt = () => { const button = screen.queryByRole("button", { name: "Answer" }); if (button) fireEvent.click(button); };
const type = (value: string) => { fireEvent.click(screen.getByRole("button", { name: /^Other/ })); const field = panel()!.querySelector("textarea")!; act(() => field.focus()); fireEvent.change(field, { target: { value } }); return field; };
const answer = async () => { fireEvent.click(screen.getByRole("radio", { name: "A" })); await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send answer" })); }); };
const stays = (field: HTMLElement) => { expect.soft(field.isConnected, "the field is still there").toBe(true); expect.soft(document.activeElement).toBe(field); };

it("the first is answered, a second comes later: it does not open by itself", async () => {
  const { rerender } = render(at([a])); openIt(); await answer(); rerender(at([])); await wait(); rerender(at([b])); await wait();
  expect(panel()!.hidden).toBe(true);
});
it("the first is answered, somebody types for the second, a third comes in its place", async () => {
  const { rerender } = render(at([a])); openIt(); await answer(); rerender(at([])); await wait(); rerender(at([b])); await wait(); openIt();
  const field = type("the big one"); rerender(at([c])); await wait(); stays(field);
});
it("two are open, the first is answered, somebody types for the second, a third comes", async () => {
  const { rerender } = render(at([a, b])); openIt(); await answer(); rerender(at([b])); await wait(); openIt();
  const field = type("the big one"); rerender(at([c, b])); await wait(); stays(field);
});
it("the first closes by itself without text, somebody types for the second, a third comes in its place", async () => {
  const { rerender } = render(at([a])); openIt(); rerender(at([b])); await wait(); openIt();
  const field = type("the big one"); rerender(at([c])); await wait(); stays(field);
});
it("nothing of this gives the keyboard to the terminal by itself", async () => {
  const { rerender } = render(at([a])); openIt(); const field = type("x"); fireEvent.change(field, { target: { value: "" } }); rerender(at([])); await wait();
  expect(fns.onTerminal).not.toHaveBeenCalled();
});
