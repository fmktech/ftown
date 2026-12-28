// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import type { InboxEntry } from "../SessionInbox";
import { demoInput, smallDemo } from "./demo";
import { MapPage, type MapPageProps } from "./MapPage";
import { buildMapModel } from "./model";
import type { SurfaceHandle } from "./Surface";
import type { MapActions } from "./types";

const actions = Object.fromEntries(["openAgent", "openPreview", "openReview", "openAgentMenu", "toggleWorkers", "newAgent", "openBoard", "openProjectSettings", "openComputers", "openInbox"].map(name => [name, vi.fn()])) as unknown as MapActions;
const onAllWorkers = vi.fn(), onSearch = vi.fn(), onDismiss = vi.fn(async () => {}), onReply = vi.fn(async () => {}), onAnswer = vi.fn<MapPageProps["notes"]["onAnswer"]>(async () => ({ ok: true, message: "Answer delivered to Receipt printer." }));
const menu: MapPageProps["menu"] = { computers: 4, offline: 1, updates: 0, hiddenProjects: [], leaveLabel: "Disconnect", actions: { openComputers: vi.fn(), showProject: vi.fn(), openList: vi.fn() } };
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

type Demo = ReturnType<typeof smallDemo>;
/** The page beside a terminal, as the dashboard has them. */
function show(first: { hidden?: boolean; phone?: boolean } = {}) {
  const surface = createRef<SurfaceHandle>();
  const at = ({ hidden = false, phone = false, change }: { hidden?: boolean; phone?: boolean; change?: (demo: Demo) => void }) => {
    const demo = smallDemo(); change?.(demo);
    const input = demoInput(demo, []);
    return <AttentionDraftsProvider><textarea aria-label="Terminal input" />
      <MapPage model={buildMapModel(input)} actions={actions} look="light" hidden={hidden} phone={phone} menu={menu} onAllWorkers={onAllWorkers} inboxOpen={false} inbox={null} onSearch={onSearch} notes={{ entries: input.inbox as InboxEntry[], onDismiss, onReply, onAnswer }} surface={surface} />
    </AttentionDraftsProvider>;
  };
  const view = render(at(first));
  return { later: (next: Parameters<typeof at>[0]) => view.rerender(at({ ...first, ...next })) };
}
/** The same agent asks something else: its first question is gone and a second one stands in its place. */
const asksAgain = (demo: Demo) => {
  const at = demo.inbox.findIndex(entry => entry.session.id === "k1"), entry = demo.inbox[at], prompt = entry.notice.prompt!;
  const notice: InboxEntry["notice"] = { ...entry.notice, attentionId: "ask-k1-again", message: "Print the logo on top?", prompt: { ...prompt, questions: [{ ...prompt.questions[0], question: "Print the logo on top?", options: [{ label: "With logo" }, { label: "Plain" }] }] } };
  demo.inbox[at] = { ...entry, notice };
  demo.activity.set("k1", { ...demo.activity.get("k1")!, attention: notice });
};
const note = (text: string) => screen.getByRole("button", { name: `Receipt printer asks you: ${text}` });
const FIRST = "Which paper width should receipts use?", SECOND = "Print the logo on top?";

describe("a note belongs to its question", () => {
  it.each([["on a computer", false], ["on a phone", true]])("stays closed, with its own text, when the agent asks something else, %s", (_, phone) => {
    const { later } = show({ phone });
    fireEvent.click(note(FIRST));
    expect(within(screen.getByRole("dialog")).getByRole("radio", { name: "80 mm" })).toBeTruthy();
    later({ change: asksAgain });
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("status").textContent).toBe("This is closed now: it was answered or dismissed.");
    expect(dialog.getByText(FIRST)).toBeTruthy(); expect(dialog.queryByText(SECOND)).toBeNull();
    expect(dialog.queryByRole("radio")).toBeNull(); expect(dialog.queryByRole("button", { name: "Send answer" })).toBeNull();
  });
  it("shows the second question when that one is opened, and nothing of the first answer", async () => {
    const { later } = show();
    fireEvent.click(note(FIRST));
    fireEvent.click(screen.getByRole("radio", { name: "80 mm" })); fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByRole("status").textContent).toBe("Answer delivered to Receipt printer."));
    later({ change: asksAgain }); fireEvent.click(note(SECOND));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByText("Answer delivered to Receipt printer.")).toBeNull(); expect(dialog.getByText(SECOND)).toBeTruthy();
    fireEvent.click(dialog.getByRole("radio", { name: "Plain" })); await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Send answer" })); });
    expect(onAnswer.mock.calls.map(([entry, answers]) => [entry.notice.attentionId, answers[0].selected])).toEqual([["ask-k1", [1]], ["ask-k1-again", [1]]]);
  });
  it("never sends text typed for the first question as an answer to the second", () => {
    const { later } = show(), field = () => within(screen.getByRole("dialog")).getByRole("textbox") as HTMLInputElement;
    fireEvent.click(note(FIRST)); fireEvent.click(screen.getByRole("button", { name: /^Other/ })); fireEvent.change(field(), { target: { value: "76 mm" } });
    later({ change: asksAgain });
    expect(field().value).toBe("76 mm"); expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Send answer" })).toBeNull();
    fireEvent.click(note(SECOND)); fireEvent.click(screen.getByRole("button", { name: /^Other/ }));
    expect(field().value).toBe("");
  });
});

/** Everything that was asked of the page before is done after it. */
const frame = () => act(() => new Promise<void>(done => requestAnimationFrame(() => done())));
const KEYS: Array<[string, { key: string; shiftKey?: boolean }]> = [["m", { key: "m" }], ["n", { key: "n" }], ["q", { key: "q" }], ["/", { key: "/" }], ["Shift+W", { key: "W", shiftKey: true }], ["an arrow", { key: "ArrowRight" }]];
const map = () => screen.queryByRole("region", { name: "Map of your agents", hidden: true });
const calls = () => [...Object.values(actions), onAllWorkers, onSearch].reduce((sum, call) => sum + vi.mocked(call).mock.calls.length, 0);
const didSomething = () => calls() > 0 || !!screen.queryByRole("dialog", { name: "Menu", hidden: true }) || !!document.activeElement?.closest("[data-tile]");

describe("the keys of the map", () => {
  it.each(KEYS)("%s works from the start, also after the focus is lost", async (_, key) => {
    show(); await frame(); expect(document.activeElement).toBe(map());
    act(() => (document.activeElement as HTMLElement).blur()); expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, key); expect(didSomething()).toBe(true);
  });
  it.each(KEYS)("%s does nothing while a terminal covers the map", async (_, key) => {
    const { later } = show(); await frame(); act(() => (document.activeElement as HTMLElement).blur());
    later({ hidden: true }); await frame(); expect(document.activeElement).toBe(document.body);
    // `true`: nobody took the key.
    expect(fireEvent.keyDown(document.body, key)).toBe(true); expect(didSomething()).toBe(false); expect(document.activeElement).toBe(document.body);
    const terminal = screen.getByRole("textbox", { name: "Terminal input" }); terminal.focus();
    expect(fireEvent.keyDown(terminal, key)).toBe(true); expect(didSomething()).toBe(false); expect(document.activeElement).toBe(terminal);
  });
  it("does not take the focus when it opens behind a terminal, and has it again afterwards", async () => {
    const { later } = show({ hidden: true }); await frame(); expect(document.activeElement).toBe(document.body);
    later({ hidden: false }); await frame(); expect(document.activeElement).toBe(map());
  });
  it("leaves letters alone that are typed into an answer", () => {
    show(); fireEvent.click(note(FIRST)); fireEvent.click(screen.getByRole("button", { name: /^Other/ }));
    const field = within(screen.getByRole("dialog")).getByRole("textbox");
    for (const [, key] of KEYS) { expect(fireEvent.keyDown(field, key)).toBe(true); expect(fireEvent.keyDown(screen.getByRole("dialog", { name: /asks you/ }), key)).toBe(true); }
    expect(didSomething()).toBe(false);
  });
});

it("closes an open note and the menu when a terminal covers the map", () => {
  const { later } = show(); fireEvent.click(note(FIRST)); later({ hidden: true }); later({ hidden: false }); expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Menu/ })); expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy();
  later({ hidden: true }); later({ hidden: false }); expect(screen.queryByRole("dialog")).toBeNull();
});

it("goes one agent further with each press on a count, and then round again", () => {
  const { later } = show(); later({ change: demo => { demo.sessions.find(session => session.id === "k0")!.card = { state: "waiting_review", headline: "Payment screens are ready", updatedAt: "2026-12-28T13:00:00Z" }; demo.activity.delete("k0"); } });
  const count = screen.getByRole("button", { name: /^2 .*review.*Go to the next one$/ }), at = () => { fireEvent.click(count); return (document.activeElement as HTMLElement).closest<HTMLElement>("[data-tile]")?.dataset.tile; };
  const [first, second, third] = [at(), at(), at()];
  expect([first, second].sort()).toEqual(["k0", "t2"]); expect(third).toBe(first);
});
