// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import type { InboxEntry } from "../SessionInbox";
import { demoInput, smallDemo } from "./demo";
import { buildMapModel } from "./model";
import { NotePanel, placeBeside } from "./NotePanel";
import type { MapActions, MapNote } from "./types";

const actions = Object.fromEntries(["openAgent", "openPreview", "openReview", "openAgentMenu", "toggleWorkers", "newAgent", "openBoard", "openProjectMenu", "showProjects", "openComputers", "openInbox"].map(name => [name, vi.fn()])) as unknown as MapActions;
const onClose = vi.fn(), onDismiss = vi.fn(async () => {}), onReply = vi.fn(async () => {}), onAnswer = vi.fn(async () => ({ ok: true, message: "Answer delivered to Receipt printer." }));
type Demo = ReturnType<typeof smallDemo>;
let opener: HTMLButtonElement;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); opener = document.body.appendChild(document.createElement("button")); });
afterEach(() => { cleanup(); opener.remove(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

function open(kind: MapNote["kind"], change?: (demo: Demo) => void) {
  const read = (edit?: (demo: Demo) => void) => { const demo = smallDemo(); change?.(demo); edit?.(demo); return demoInput(demo, []); };
  const first = read(), note = [...buildMapModel(first).tiles.values()].flatMap(tile => tile.notes).find(item => item.kind === kind)!;
  const at = (input: typeof first) => <AttentionDraftsProvider><div className="m2"><div data-tile="k0"><button data-open="">Kiosk lead</button></div>
    <NotePanel note={note} opener={opener} model={buildMapModel(input)} actions={actions} inbox={{ entries: input.inbox as InboxEntry[], onDismiss, onReply, onAnswer }} phone={false} onClose={onClose} /></div></AttentionDraftsProvider>;
  const view = render(at(first));
  return { note, view, later: (edit: (demo: Demo) => void) => view.rerender(at(read(edit))), dialog: () => screen.getByRole("dialog") };
}
const without = (id: string) => (demo: Demo) => { demo.inbox.splice(demo.inbox.findIndex(entry => entry.session.id === id), 1); demo.activity.set(id, { activity: "thinking" }); };

describe("an opened note", () => {
  it("has the focus, says whose it is, and gives the focus back", () => {
    const { dialog, view } = open("question");
    expect(dialog().getAttribute("aria-label")).toBe("Receipt printer asks you"); expect(document.activeElement).toBe(dialog());
    expect(within(dialog()).getByText("Which paper width should receipts use?")).toBeTruthy(); expect(within(dialog()).getByText(/Wren/)).toBeTruthy();
    fireEvent.keyDown(dialog(), { key: "Escape" }); expect(onClose).toHaveBeenCalledOnce();
    view.unmount(); expect(document.activeElement).toBe(opener);
  });
  it("goes to the agent when the note it was opened from is gone", () => {
    const { view } = open("question"), agent = screen.getByRole("button", { name: "Kiosk lead" }), focused = vi.spyOn(agent, "focus");
    opener.remove(); view.rerender(<></>);
    expect(focused).toHaveBeenCalledOnce();
  });
  it("answers, and says what became of the answer after the question is gone", async () => {
    const { dialog, later } = open("question");
    fireEvent.click(screen.getByRole("radio", { name: /80 mm/ })); fireEvent.click(screen.getByRole("button", { name: /^(Send|Submit)/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Answer delivered to Receipt printer."));
    later(without("k1"));
    expect(screen.getByRole("status").textContent).toBe("Answer delivered to Receipt printer."); expect(screen.queryByText(/answered or dismissed/)).toBeNull();
    expect(dialog().className).not.toContain("m2-open-question"); expect(screen.getByRole("heading", { name: "Answered" })).toBeTruthy();
    expect(dialog().contains(document.activeElement)).toBe(true); expect(onClose).not.toHaveBeenCalled();
  });
  it("keeps the focus on Send while it sends and when that fails", async () => {
    const { dialog } = open("question");
    let fail!: (result: { ok: boolean; message: string }) => void;
    onAnswer.mockReturnValueOnce(new Promise(resolve => { fail = resolve; }));
    fireEvent.click(screen.getByRole("radio", { name: /80 mm/ }));
    const send = screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement;
    send.focus(); fireEvent.click(send); fireEvent.click(send);
    // A browser takes the focus from a button that is switched off.
    expect(send.disabled).toBe(false); expect(send.getAttribute("aria-disabled")).toBe("true"); expect(onAnswer).toHaveBeenCalledOnce();
    await act(async () => fail({ ok: false, message: "Not ready." }));
    expect(within(dialog()).getByRole("alert").textContent).toBe("Not ready."); expect(document.activeElement).toBe(send); expect(send.getAttribute("aria-disabled")).toBeNull();
  });
  it("shows the field of a question without choices at once when there are several", () => {
    open("question", demo => { demo.inbox.find(entry => entry.session.id === "k1")!.notice.prompt!.questions.push({ question: "What is printed at the end?", options: [], multiSelect: false, allowText: true }); });
    expect(screen.getByRole("textbox", { name: "Your answer" })).toBeTruthy(); expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });
  it("stays with its text when somebody else answers", () => {
    const { later, note } = open("question");
    later(without("k1"));
    expect(screen.getByRole("status").textContent).toBe("This is closed now: it was answered or dismissed.");
    expect(screen.getByText(note.text)).toBeTruthy(); expect(screen.queryByRole("radio")).toBeNull();
  });
  it("does not take the agent's next question for the one that was opened", () => {
    const { later, note } = open("question");
    later(demo => { const { notice } = demo.inbox.find(entry => entry.session.id === "k1")!; Object.assign(notice, { attentionId: "next", message: "Delete the old receipts?", receivedAt: notice.receivedAt + 1, prompt: { channel: "mail", questions: [{ question: "Delete the old receipts?", options: [{ label: "Delete" }], multiSelect: false, allowText: false }] } }); });
    expect(screen.getByRole("status").textContent).toBe("This is closed now: it was answered or dismissed.");
    expect(screen.getByText(note.text)).toBeTruthy(); expect(screen.queryByText("Delete the old receipts?")).toBeNull(); expect(screen.queryByRole("radio")).toBeNull();
  });
  it("keeps text that is typed when the question closes", () => {
    const { later } = open("question"), field = () => screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: /^Other/ }));
    fireEvent.change(field(), { target: { value: "76 mm, like the old one" } });
    later(without("k1"));
    expect(field().value).toBe("76 mm, like the old one"); expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
  });
  it("closes when finished news is dismissed, and stays when that fails", async () => {
    open("finished");
    onDismiss.mockRejectedValueOnce(new Error("Not connected."));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Not connected."); expect(onClose).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Dismiss" })));
    expect(onClose).toHaveBeenCalledOnce();
  });
  it("shows a review with the ways to look at it, follows its text, and says when it is over", () => {
    const { later } = open("review", demo => { Object.assign(demo.sessions.find(item => item.id === "t2")!, { pullRequestUrl: "https://github.com/example/tidepool/pull/9", preview: { id: "p", files: [] } }); });
    const card = (state: "waiting_review" | "working", headline: string) => (demo: Demo) => { Object.assign(demo.sessions.find(item => item.id === "t2")!.card!, { state, headline, updatedAt: "2026-12-28T13:00:00Z" }); };
    later(card("waiting_review", "Four pages rewritten")); expect(screen.getByText("Four pages rewritten")).toBeTruthy(); expect(screen.queryByRole("status")).toBeNull();
    later(card("working", "Next page")); expect(screen.getByRole("status").textContent).toBe("This is over: Website texts no longer waits for it."); expect(screen.getByText("Four pages rewritten")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Look at the changes" })); expect(actions.openReview).toHaveBeenCalledWith("t2");
    fireEvent.click(screen.getByRole("button", { name: "Open the page" })); expect(actions.openPreview).toHaveBeenCalledWith("t2");
    fireEvent.click(screen.getByRole("button", { name: "Open the terminal" })); expect(actions.openAgent).toHaveBeenCalledWith("t2"); expect(onClose).toHaveBeenCalledTimes(3);
  });
  it("stays with its agent when another one, further up, waits for a review too", () => {
    const { later, note } = open("review");
    later(demo => { Object.assign(demo.sessions.find(item => item.id === "k0")!.card!, { state: "waiting_review", headline: "The kiosk is ready" }); demo.activity.delete("k0");
      const reviews = [...buildMapModel(demoInput(demo, [])).tiles.values()].flatMap(tile => tile.notes).filter(item => item.kind === "review");
      expect(reviews.map(item => item.sessionId)).toEqual(["k0", "t2"]); });
    expect(screen.getByText(note.text)).toBeTruthy(); expect(screen.queryByText("The kiosk is ready")).toBeNull(); expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open the terminal" })); expect(actions.openAgent).toHaveBeenCalledWith("t2");
  });
  it("says who answers first, and when finished news came, in the words of the map", () => {
    const { view } = open("parent");
    expect(screen.getByText("Lantern lead answers first. You can answer too.")).toBeTruthy(); expect(screen.getByRole("radio", { name: /Keep it/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open the terminal" })); expect(actions.openAgent).toHaveBeenCalledWith("l2"); expect(onClose).toHaveBeenCalledOnce();
    view.unmount(); open("finished");
    expect(document.querySelector("time")!.textContent).not.toContain("waiting"); expect(screen.queryByText(/no question to answer/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Open the terminal" })).toHaveLength(1);
  });
  it("shows text of agents as text", () => {
    open("review", demo => { demo.sessions.find(item => item.id === "t2")!.card!.headline = "<img src=x onerror=alert(1)>"; });
    expect(document.querySelector("img")).toBeNull(); expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
  });
});

it("lies beside what was pressed, inside the window", () => {
  const panel = { w: 400, h: 300 }, page = { w: 1440, h: 900 };
  expect(placeBeside({ left: 100, right: 300, top: 200 }, panel, page)).toEqual({ left: 312, top: 200 });
  expect(placeBeside({ left: 1100, right: 1300, top: 850 }, panel, page)).toEqual({ left: 688, top: 586 });
  expect(placeBeside({ left: 60, right: 700, top: -40 }, panel, { w: 760, h: 280 })).toEqual({ left: 60, top: 14 });
});
