// @vitest-environment jsdom
/* What is open in the answer line stays there while somebody types, whatever comes or closes. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import { SessionInboxPage, type InboxEntry } from "../SessionInbox";
import { AnswerBand } from "./AnswerBand";
afterEach(cleanup);
const entry = (attentionId: string, question: string): InboxEntry => ({ session: { id: "s1", bridgeId: "b", name: "s1", status: "running" } as Session, bridgeName: "Heron",
  notice: { type: "ask_user", title: "Question", message: question, attentionId, receivedAt: 1, prompt: { channel: "mail" as const, questions: [{ question, options: [{ label: "A" }], multiSelect: false, allowText: true }] } } });
const first = entry("a1", "Which paper width?"), second = entry("a2", "Delete the disk?");
const fns = { onDismiss: async () => {}, onReply: async () => {}, onAnswer: async () => ({ ok: true, message: "" }), onTerminal: vi.fn() };
const at = (entries: InboxEntry[]) => <AttentionDraftsProvider><AnswerBand sessionId="s1" entries={entries} look="light" {...fns} /></AttentionDraftsProvider>;
const wait = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });
const start = (entries: InboxEntry[]) => { const view = render(at(entries)); fireEvent.click(screen.getByRole("button", { name: "Answer" })); fireEvent.click(screen.getByRole("button", { name: /^Other/ })); const field = screen.getByRole("textbox"); act(() => field.focus()); fireEvent.change(field, { target: { value: "76 m" } }); return { ...view, field }; };
const check = (field: HTMLElement) => { expect.soft(field.isConnected, "the field is still there").toBe(true); expect.soft(document.activeElement?.tagName + ":" + document.activeElement?.textContent).toBe("TEXTAREA:76 m"); expect.soft(screen.queryByDisplayValue("76 m")).toBeTruthy(); };
it("a more urgent item comes while somebody types", async () => { const { rerender, field } = start([first]); rerender(at([second, first])); await wait(); check(field); });
it("a less urgent item comes while somebody types", async () => { const { rerender, field } = start([first]); rerender(at([first, second])); await wait(); check(field); });
it("the item closes while somebody types, another one is open", async () => { const { rerender, field } = start([first, second]); rerender(at([second])); await wait(); check(field); });
it("the item closes while somebody types, it is the only one", async () => { const { rerender, field } = start([first]); rerender(at([])); await wait(); check(field); });
it("chosen with next: the item before it closes", async () => { const view = render(at([first, second])); fireEvent.click(screen.getByRole("button", { name: "Answer" })); fireEvent.click(screen.getByRole("button", { name: /1 of 2/ })); fireEvent.click(screen.getByRole("button", { name: /^Other/ })); const field = screen.getByRole("textbox"); act(() => field.focus()); fireEvent.change(field, { target: { value: "76 m" } }); view.rerender(at([second])); await wait(); check(field); });
it("control, today's inbox: a more urgent item comes", async () => {
  const page = (entries: InboxEntry[]) => <AttentionDraftsProvider><SessionInboxPage entries={entries} open onClose={() => {}} onOpenSession={() => {}} {...fns} /></AttentionDraftsProvider>;
  const { rerender } = render(page([first])); fireEvent.click(screen.getByRole("button", { name: /^Other/ })); const field = screen.getByRole("textbox"); act(() => field.focus()); fireEvent.change(field, { target: { value: "76 m" } }); rerender(page([second, first])); await wait(); check(field); });
