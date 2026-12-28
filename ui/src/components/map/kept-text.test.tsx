// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import { SessionInboxPage, type InboxEntry } from "../SessionInbox";
import { demoInput, smallDemo } from "./demo";
import { InboxPanel } from "./InboxPanel";
import { buildMapModel } from "./model";
import { NotePanel } from "./NotePanel";
import type { MapActions } from "./types";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
let opener: HTMLButtonElement;
afterEach(() => { cleanup(); opener?.remove(); vi.unstubAllGlobals(); });
const fn = async () => {}, input = demoInput(smallDemo(), []), all = [...input.inbox], gone = all.filter(e => e.session.id !== "k1");
const inbox = (entries: InboxEntry[]) => ({ entries, onClose: vi.fn(), onOpenSession: vi.fn(), onDismiss: fn, onReply: fn, onAnswer: async () => ({ ok: true as const, message: "" }) });

const TEXT = "76 mm, like the old one";
const type = () => { fireEvent.click(screen.getAllByRole("button", { name: /^Other/ })[0]); fireEvent.change(screen.getByRole("textbox"), { target: { value: TEXT } }); };
const shown = () => screen.queryAllByDisplayValue(TEXT).length;
it("control, today's page: text of a question that closes while the inbox is closed is still in the inbox", () => {
  const at = (open: boolean, entries: InboxEntry[]) => <AttentionDraftsProvider><SessionInboxPage {...inbox(entries)} open={open} /></AttentionDraftsProvider>;
  const { rerender } = render(at(true, all)); type(); expect(shown()).toBe(1);
  rerender(at(false, all)); rerender(at(false, gone)); rerender(at(true, gone)); expect(shown()).toBe(1);
});
it("map: the same with the inbox panel, which is only there while it is open", () => {
  const at = (open: boolean, entries: InboxEntry[]) => <AttentionDraftsProvider>{open && <InboxPanel {...inbox(entries)} />}</AttentionDraftsProvider>;
  const { rerender } = render(at(true, all)); type(); expect(shown()).toBe(1);
  rerender(at(false, all)); rerender(at(false, gone)); rerender(at(true, gone)); expect(shown()).toBe(1);
});
it("map: typed in a note, note closed, question closes, inbox opened", () => {
  const model = buildMapModel(input), note = [...model.tiles.values()].flatMap(t => t.notes).find(n => n.sessionId === "k1")!;
  opener = document.body.appendChild(document.createElement("button"));
  const at = (what: "note" | "inbox" | null, entries: InboxEntry[]) => <AttentionDraftsProvider>{what === "note" && <NotePanel note={note} opener={opener} model={model} actions={{} as MapActions} inbox={inbox(entries)} phone={false} onClose={() => {}} />}{what === "inbox" && <InboxPanel {...inbox(entries)} />}</AttentionDraftsProvider>;
  const { rerender } = render(at("note", all)); type(); expect(shown()).toBe(1);
  rerender(at(null, all)); rerender(at(null, gone)); rerender(at("inbox", gone)); expect(shown()).toBe(1);
});
it("text that is sent, dismissed or cleared does not come back", async () => {
  const at = (open: boolean, entries: InboxEntry[]) => <AttentionDraftsProvider>{open && <InboxPanel {...inbox(entries)} />}</AttentionDraftsProvider>;
  const { rerender } = render(at(true, all)); type();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "  " } });
  rerender(at(false, all)); rerender(at(true, gone)); expect(screen.queryByText("Closed, with your text")).toBeNull();
  rerender(at(false, gone)); rerender(at(true, all)); fireEvent.change(screen.getByRole("textbox"), { target: { value: TEXT } });
  rerender(at(false, all)); rerender(at(true, gone));
  expect(shown()).toBe(1); fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!); expect(shown()).toBe(0);
  rerender(at(false, gone)); rerender(at(true, all)); type();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send answer" })); });
  rerender(at(false, all)); rerender(at(true, gone)); expect(shown()).toBe(0); expect(screen.queryByText("Closed, with your text")).toBeNull();
});
it("a question that is open again shows its text once", () => {
  const describe = vi.fn((entry: InboxEntry): InboxEntry => ({ ...entry, closed: "closed" }));
  const at = (open: boolean, entries: InboxEntry[]) => <AttentionDraftsProvider>{open && <InboxPanel {...inbox(entries)} describeClosed={describe} />}</AttentionDraftsProvider>;
  const { rerender } = render(at(true, all)); type();
  rerender(at(false, all)); rerender(at(true, gone)); expect(shown()).toBe(1);
  rerender(at(false, gone)); rerender(at(true, gone)); expect(shown()).toBe(1); expect(describe.mock.calls.length).toBeGreaterThan(1);
  for (const [entry] of describe.mock.calls) expect(entry.closed, "it is asked about the item as it was when it was open").toBeUndefined();
  rerender(at(true, all)); expect(shown()).toBe(1);
});
