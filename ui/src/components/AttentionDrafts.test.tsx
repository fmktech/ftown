// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { AttentionDraftsProvider } from "./AttentionDrafts";
import { InboxItemBody, type InboxEntry } from "./SessionInbox";

const session = (id: string): Session => ({ id, bridgeId: "b", name: id, status: "running", createdAt: "2026-01-01", updatedAt: "2026-01-01" });
const message = (id: string): InboxEntry => ({ session: session(id), bridgeName: "Laptop", notice: { type: "agent_needs_input", title: "Review", message: "Look at this", attentionId: undefined, receivedAt: 1 } });
const question = (id: string, text = "Which?"): InboxEntry => ({ ...message(id), notice: { ...message(id).notice, attentionId: `att-${id}`,
  prompt: { channel: "mail", questions: [{ question: text, options: [{ label: "Fast" }, { label: "Safe" }], multiSelect: false, allowText: true }] } } });
const actions = { onOpenSession: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async () => ({ ok: true as const, message: "Answer delivered." })) };
/** The places a person can answer in: the pane beside the terminal and the card on the Inbox page. */
function Places({ pane, card }: { pane?: InboxEntry; card?: InboxEntry }) {
  return <AttentionDraftsProvider>
    {pane && <section aria-label="Pane"><InboxItemBody key={pane.session.id} entry={pane} {...actions} /></section>}
    {card && <section aria-label="Card"><InboxItemBody key={card.session.id} entry={card} layout="card" {...actions} /></section>}
  </AttentionDraftsProvider>;
}
const place = (name: string) => within(screen.getByRole("region", { name }));
const reply = (name: string) => place(name).getByRole("textbox") as HTMLTextAreaElement;
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

it("shows a reply typed in one place in the other, and leaves the focus where it is", () => {
  render(<Places pane={message("a")} card={message("a")} />);
  expect(place("Card").queryByRole("textbox")).toBeNull();
  reply("Pane").focus();
  type(reply("Pane"), "Half a sen");
  expect(reply("Card").value).toBe("Half a sen");
  expect(document.activeElement).toBe(reply("Pane"));
});

it("keeps the reply when the place it was typed in goes away", () => {
  const view = render(<Places pane={message("a")} />);
  type(reply("Pane"), "Half a sen");
  view.rerender(<Places />);
  view.rerender(<Places card={message("a")} />);
  expect(reply("Card").value).toBe("Half a sen");
});

it("never carries text to another item", () => {
  const view = render(<Places pane={message("a")} />);
  type(reply("Pane"), "For a");
  view.rerender(<Places pane={message("b")} />);
  expect(reply("Pane").value).toBe("");
});

it("empties every place once the reply was sent, and none when it failed", async () => {
  render(<Places pane={message("a")} card={message("a")} />);
  type(reply("Pane"), "Go on");
  actions.onReply.mockRejectedValueOnce(new Error("No connection"));
  await act(async () => { fireEvent.click(place("Pane").getByRole("button", { name: "Send reply" })); });
  expect([reply("Pane").value, reply("Card").value]).toEqual(["Go on", "Go on"]);
  await act(async () => { fireEvent.click(place("Pane").getByRole("button", { name: "Send reply" })); });
  expect(reply("Pane").value).toBe("");
  expect(place("Card").queryByRole("textbox")).toBeNull();
});

it("sends a reply once the place it was typed in is gone, and forgets it then", async () => {
  let sent = () => {};
  actions.onReply.mockImplementationOnce(() => new Promise<void>(resolve => { sent = resolve; }));
  const view = render(<Places pane={message("a")} />);
  type(reply("Pane"), "Go on");
  fireEvent.click(place("Pane").getByRole("button", { name: "Send reply" }));
  view.rerender(<Places />);
  await act(async () => { sent(); });
  view.rerender(<Places pane={message("a")} />);
  expect(reply("Pane").value).toBe("");
});

it("forgets the text of a dismissed item", async () => {
  const view = render(<Places pane={message("a")} />);
  type(reply("Pane"), "Never mind");
  await act(async () => { fireEvent.click(place("Pane").getByRole("button", { name: "Dismiss" })); });
  view.rerender(<Places card={message("a")} />);
  expect(place("Card").queryByRole("textbox")).toBeNull();
});

it("shares the choice and the text of an answer, also with a card whose text field was closed", async () => {
  render(<Places pane={question("a")} card={question("a")} />);
  expect(place("Card").queryByRole("textbox")).toBeNull();
  const field = place("Pane").getByLabelText("Other answer or note (optional)"); field.focus();
  fireEvent.click(place("Pane").getByLabelText("Safe"));
  type(field, "But slowly");
  expect((place("Card").getByLabelText("Safe") as HTMLInputElement).checked).toBe(true);
  expect((place("Card").getByLabelText("Other answer or note (optional)") as HTMLTextAreaElement).value).toBe("But slowly");
  expect(document.activeElement).toBe(field);
  await act(async () => { fireEvent.click(place("Card").getByRole("button", { name: "Send answer" })); });
  expect(actions.onAnswer).toHaveBeenCalledExactlyOnceWith(expect.anything(), [{ selected: [1], text: "But slowly" }]);
  expect(place("Card").getByText("Answer delivered.")).toBeTruthy();
  expect((place("Card").getByLabelText("Safe") as HTMLInputElement).checked).toBe(true);
  expect((place("Pane").getByLabelText("Safe") as HTMLInputElement).checked).toBe(false);
});

it("starts empty when the item asks something else", () => {
  const view = render(<Places pane={question("a")} />);
  fireEvent.click(place("Pane").getByLabelText("Fast"));
  view.rerender(<Places pane={question("a", "And now?")} />);
  expect((place("Pane").getByLabelText("Fast") as HTMLInputElement).checked).toBe(false);
});

it("keeps what was typed on while the reply was on its way", async () => {
  let sent = () => {};
  actions.onReply.mockImplementationOnce(() => new Promise<void>(resolve => { sent = resolve; }));
  const view = render(<Places pane={message("a")} />);
  type(reply("Pane"), "Go on");
  fireEvent.click(place("Pane").getByRole("button", { name: "Send reply" }));
  view.rerender(<Places card={message("a")} />);
  expect(reply("Card").disabled).toBe(false);
  type(reply("Card"), "Go on, but first the tests");
  await act(async () => { sent(); });
  expect((place("Card").queryByRole("textbox") as HTMLTextAreaElement | null)?.value).toBe("Go on, but first the tests");
});

it("the reply field of a card stays when all its text is deleted", () => {
  const view = render(<Places pane={message("a")} />);
  type(reply("Pane"), "Wrong"); view.rerender(<Places card={message("a")} />);
  reply("Card").focus(); type(reply("Card"), "");
  expect(place("Card").queryByRole("textbox")).toBeTruthy();
});

it("the answer field of a card stays when all its text is deleted", () => {
  const view = render(<Places pane={question("a")} />);
  type(place("Pane").getByLabelText("Other answer or note (optional)"), "Wrong"); view.rerender(<Places card={question("a")} />);
  const field = place("Card").getByRole("textbox"); field.focus(); type(field, "");
  expect(place("Card").queryByRole("textbox")).toBeTruthy();
});

it("keeps an answer changed while the first one was on its way", async () => {
  let sent = () => {};
  actions.onAnswer.mockImplementationOnce(() => new Promise(resolve => { sent = () => resolve({ ok: true as const, message: "Answer delivered." }); }));
  const view = render(<Places pane={question("a")} />);
  type(place("Pane").getByLabelText("Other answer or note (optional)"), "One");
  fireEvent.click(place("Pane").getByRole("button", { name: "Send answer" }));
  view.rerender(<Places card={question("a")} />);
  type(place("Card").getByRole("textbox"), "One and two");
  await act(async () => { sent(); });
  expect((place("Card").queryByRole("textbox") as HTMLTextAreaElement | null)?.value).toBe("One and two");
});
