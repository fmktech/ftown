// @vitest-environment jsdom
/** What was typed for a question and not sent, after the page was loaded again. */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BegunReplies } from "@/lib/begun-replies";
import { clearAccount } from "@/lib/account-storage";
import type { MessageClient } from "@/lib/message-client";
import { queueSessionReply } from "@/lib/session-reply";
import type { Session } from "@/types";
import { AttentionDraftsProvider } from "./AttentionDrafts";
import { InboxItemBody, type InboxEntry } from "./SessionInbox";

const client = { securityRuntime: { identity: { endpoint: { id: "browser" } }, state: () => ({ status: "ready" }), bridge: (id: string) => ({ permissions: ["read"], endpoint: { id: `key-of-${id}` } }) } } as unknown as MessageClient;
const message = (bridgeId = "birch", eventId = "ask"): InboxEntry => ({ session: { id: "s", bridgeId, name: "Fig", status: "running", createdAt: "", updatedAt: "" } as Session, bridgeName: "Laptop",
  notice: { type: "agent_needs_input", title: "Review", message: "Secretplan of the agent", attentionId: eventId, receivedAt: 1 } });
const question = (text = "Which harbor?"): InboxEntry => { const entry = message(); return { ...entry, notice: { ...entry.notice, prompt: { channel: "mail", questions: [{ question: text, options: [{ label: "Fast" }, { label: "Safe" }], multiSelect: false, allowText: true }] } } }; };
const actions = { onOpenSession: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async (_entry: InboxEntry, _text: string) => {}), onAnswer: vi.fn(async () => ({ ok: true as const, message: "Answer delivered." })) };
const birch = new Set(["birch", "moss"]);
/** A page as it is after a load: it knows nothing but what the browser has kept. */
function load(entries: InboxEntry[], first: ReadonlySet<string> = birch) {
  cleanup(); const replies = new BegunReplies(client, "owner", new Map());
  const at = (entries: InboxEntry[], ready: ReadonlySet<string>) => <AttentionDraftsProvider keep={{ replies, ready }}><input aria-label="Filter" />{entries.map(entry => <section key={entry.session.bridgeId} aria-label={entry.session.bridgeId}><InboxItemBody entry={entry} {...actions} /></section>)}</AttentionDraftsProvider>;
  const view = render(at(entries, first)); return { show: (entries: InboxEntry[], ready = birch) => view.rerender(at(entries, ready)), leave: view.unmount };
}
const place = (name = "birch") => within(screen.getByRole("region", { name })), field = (name?: string) => place(name).getByRole("textbox") as HTMLTextAreaElement;
const type = (value: string, name?: string) => fireEvent.change(field(name), { target: { value } });
const soon = () => act(() => vi.advanceTimersByTimeAsync(500)), press = (name: string) => act(async () => { fireEvent.click(place().getByRole("button", { name })); });
const kept = () => Object.entries(localStorage).filter(([key]) => key.startsWith("ftown:begun:")).map(([, value]) => value).join("\n");
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it("is in its field again, without taking the keyboard and without being sent", async () => {
  load([message()]); type("Half a sen"); await soon();
  const page = load([], birch); screen.getByLabelText("Filter").focus(); page.show([message()]);
  expect(field().value).toBe("Half a sen"); expect(document.activeElement).toBe(screen.getByLabelText("Filter"));
  await act(() => vi.advanceTimersByTimeAsync(60_000)); expect(actions.onReply).not.toHaveBeenCalled(); expect(place().queryByText(/may have arrived/)).toBeNull();
});

it("two computers with the same session and question id: each text only in its own field", async () => {
  load([message("birch"), message("moss")]); type("for birch", "birch"); type("for moss", "moss"); await soon();
  load([message("birch"), message("moss")]); expect([field("birch").value, field("moss").value]).toEqual(["for birch", "for moss"]);
  load([message("moss")]); expect(field("moss").value).toBe("for moss"); type("", "moss");
  load([message("birch"), message("moss")]); expect([field("birch").value, field("moss").value]).toEqual(["for birch", ""]);
});

it("brings back the choice and the text of an answer, and keeps no word of the agent", async () => {
  load([question()]); fireEvent.click(place().getByLabelText("Safe")); type("But slowly"); await soon();
  for (const word of ["harbor", "Fast", "Safe", "Secretplan", "Review", "Fig", "Laptop"]) expect(JSON.stringify(Object.entries(localStorage))).not.toContain(word);
  load([question()]); expect(field().value).toBe("But slowly"); expect((place().getByLabelText("Safe") as HTMLInputElement).checked).toBe(true);
  load([question("Which tree?")]); expect(field().value).toBe(""); expect((place().getByLabelText("Safe") as HTMLInputElement).checked).toBe(false);
});

it("shows nothing until the computer has answered, and then does not replace what was typed meanwhile", async () => {
  load([message()]); type("old"); await soon();
  const page = load([message()], new Set()); expect(field().value).toBe(""); page.show([message()]); expect(field().value).toBe("old");
  const other = load([message()], new Set()); type("new"); other.show([message()]); expect(field().value).toBe("new"); await soon(); expect(kept()).toContain('"new"');
});

it("is written half a second after the last letters, at once when the page is hidden or left, and removed at once when the field is emptied", async () => {
  load([message()]); type("a"); expect(kept()).toBe(""); await soon(); expect(kept()).toContain('"a"');
  type("ab"); window.dispatchEvent(new Event("pagehide")); expect(kept()).toContain('"ab"');
  type("abc"); vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); expect(kept()).toContain('"abc"');
  type(""); expect(kept()).toBe("");
  const wrote = vi.spyOn(Storage.prototype, "setItem"); window.dispatchEvent(new Event("pagehide")); await soon(); expect(wrote).not.toHaveBeenCalled();
});

it("is gone once it was sent, answered or put away, and stays when that failed", async () => {
  load([message()]); type("Go on"); await soon(); actions.onReply.mockRejectedValueOnce(new Error("No connection")); await press("Send reply"); expect(kept()).toContain("Go on");
  await press("Send reply"); expect(kept()).toBe(""); type("Never mind"); await soon(); await press("Dismiss"); expect(kept()).toBe("");
  load([question()]); type("Slowly"); await soon(); expect(kept()).toContain("Slowly"); await press("Send answer"); expect(kept()).toBe("");
});

it("is gone at once also when the question closes before the answer to the reply comes", async () => {
  let done = () => {}; actions.onReply.mockImplementationOnce(() => new Promise<void>(yes => { done = yes; }));
  const page = load([message()]); type("Go on"); await soon(); await press("Send reply"); page.show([{ ...message(), closed: "closed" }]); expect(kept()).toContain("Go on");
  await act(async () => { done(); }); expect(kept()).toBe("");
});

it("says that it may have arrived when the page went before the answer, for exactly this text", async () => {
  actions.onReply.mockImplementation((entry, text) => queueSessionReply(() => new Promise(() => {}), "owner", entry, text));
  load([message()]); type("Go on"); await soon(); await press("Send reply");
  load([message()]); expect(field().value).toBe("Go on"); expect(field().disabled).toBe(false); expect(place().getByText("This was sent, and may have arrived. Sent again unchanged, it arrives only once.")).toBeTruthy();
  type("Go on!"); expect(place().queryByText(/may have arrived/)).toBeNull(); type("Go on"); expect(place().getByText(/may have arrived/)).toBeTruthy();
});

it("a closed question keeps its text on the page as before, and nothing more of it comes into the browser", async () => {
  const page = load([message()]); type("half"); await soon(); localStorage.clear(); page.show([{ ...message(), closed: "closed" }]);
  expect(field().value).toBe("half"); type("half more"); await soon(); window.dispatchEvent(new Event("pagehide")); expect(kept()).toBe("");
});

it("a page that was left writes nothing any more after the saved data was cleared", async () => {
  let failed = (_: Error) => {}; actions.onReply.mockImplementationOnce(() => new Promise((_, no) => { failed = no; }));
  const page = load([message()]); type("half"); await press("Send reply"); type("half more"); page.leave(); expect(kept()).toContain("half more");
  clearAccount("owner"); await act(async () => { failed(new Error("offline")); }); window.dispatchEvent(new Event("pagehide")); document.dispatchEvent(new Event("visibilitychange")); await soon(); expect(localStorage).toHaveLength(0);
});
