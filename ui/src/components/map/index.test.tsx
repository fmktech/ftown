// @vitest-environment jsdom
import { NO_SIDES } from "@/hooks/dashboard/sides";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { MapFaceProps, TerminalFrame } from "@/hooks/dashboard/useMapView";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import { demoGlance, demoInput, smallDemo } from "./demo";
import { MapFace } from "./index";
import { programOf } from "./pieces";

beforeEach(() => { localStorage.clear(); vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} })); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The map with what the page hands it: an ordinary day, and an agent of Birch in the terminal. */
function page(change: object = {}, hidden = true) {
  const demo = smallDemo(), { projects } = demoInput(demo), none = () => {}, names = new Map([...["Birch", "Wren", "Heron", "Moss"].entries()].map(([index, name]) => [name.toLowerCase(), { number: index + 1, name }]));
  const byProject = new Map(projects.map(({ name, roots }) => [name, roots.map(id => ({ session: demo.sessions.find(session => session.id === id)! }))]));
  const side = () => ({ sessionActionProps: null, workspaceFocusRef: { current: null }, terminalRef: { current: null }, keyboardAt: { current: null } });
  const known = { userId: "me", sessions: demo.sessions, sessionActivity: demo.activity, lastActivity: new Map(), inbox: demo.inbox, inboxOpen: false, isDesktop: false, selectedSessionId: "l0", openBoard: null, handleSelectSession: none, terminalRef: { current: null },
    hasBridges: true, connecting: false, listing: "done", missingLists: new Map(), refreshSessions: none, bridgeIdentities: names, offlineBridges: new Map(), directlyReachableBridgeIds: new Set(), currentComputerIds: new Set(), securityBridges: [],
    readyBridges: ["birch", "wren", "heron"].map(bridgeId => ({ bridgeId, hostname: bridgeId })), projectGroups: { projects: byProject, visibleProjects: [...byProject.keys()], hiddenProjects: new Set(), canMoveToProject: () => false, locations: new Map() }, projectBridges: new Map(),
    sides: { ...NO_SIDES, ids: ["l0", null] }, both: [side(), side()], pair: false, canBeside: false, gone: null, setGone: none, replacing: null, rightStarted: false, restoreSides: none, besideLater: none, computerCount: 4, onlineComputers: 3, updateIds: [], updates: { get: () => ({}) }, sessionClipboard: { copyMode: "auto", setCopyMode: none }, localMode: true, ...change };
  let frame: TerminalFrame | undefined;
  const view = { turnOff: none, setCount: none, wanted: null, wantedPair: null, standing: none, offerIt: none, arrived: none, atMap: false, toMap: none, setFrame: (next: TerminalFrame | undefined) => { frame = next; } };
  const inbox = { entries: [], onClose: none, onOpenSession: none, onDismiss: none, onReply: none, onAnswer: none };
  render(<AttentionDraftsProvider><MapFace {...{ c: known, view, hidden, inbox } as unknown as MapFaceProps} /></AttentionDraftsProvider>);
  render(<>{frame!.bar[0]({ connection: "Local", problem: null, tokens: null })}</>);
  return frame!;
}

it("says over the terminal that other computers are away or their agents not known", () => {
  page({ offlineBridges: new Map([["moss", {}]]), missingLists: new Map([["heron", "failed"]]) });
  expect(screen.getByRole("button", { name: "The agents on Heron could not be loaded. Moss is offline. Back to the map" })).toBeTruthy();
  cleanup(); page(); expect(screen.queryByRole("button", { name: /offline|loaded/ })).toBeNull();
});
it("starts no agent without a computer, and does not call a computer missing that is on its way", () => {
  const button = () => screen.getByRole("button", { name: /^New agent in Lantern/, hidden: true });
  page({ hasBridges: false }); expect(button().title).toBe("No computer is connected. Start ftown on one first."); expect(button().getAttribute("aria-disabled")).toBe("true");
  cleanup(); page({ hasBridges: false, connecting: true }); expect(button().title).toBe("Still connecting to your computers.");
  cleanup(); page(); expect(button().getAttribute("aria-disabled")).toBeNull();
});
it.each([false, true])("the letter N does what the button does, a computer: %s", hasBridges => {
  const setShowNewSession = vi.fn(); page({ hasBridges, setShowNewSession, setSessionDefaults: () => {}, isDesktop: true });
  const press = (on: Element) => fireEvent.keyDown(on, { key: "n" }), said = () => document.querySelector(".m2-why")?.textContent;
  press(document.querySelector(".m2")!); press(document.querySelector("[data-tile=l0]")!);
  expect(setShowNewSession).toHaveBeenCalledTimes(hasBridges ? 2 : 0);
  expect(said()).toBe(hasBridges ? undefined : "No computer is connected. Start ftown on one first.");
});

it("says in the menu what leaving does", () => {
  page({ leaveLabel: "Disconnect and clear saved data" });
  fireEvent.click(screen.getByRole("button", { name: /^Menu/, hidden: true }));
  expect(screen.getByRole("button", { name: "Disconnect and clear saved data", hidden: true })).toBeTruthy();
});
describe.each([["wide", true], ["a phone", false]])("boards and discussions, %s", (_, isDesktop) => {
  const projects = [{ id: "1", name: "Lantern", bridgeId: "birch" }, { id: "2", name: "Tidepool", bridgeId: "birch" }], digests = demoGlance().digests;
  const start = async (hidden = false, known = projects) => {
    vi.useFakeTimers({ now: demoGlance().now }); onTestFinished(() => { vi.useRealTimers(); });
    vi.stubGlobal("IntersectionObserver", class { constructor(private call: (rows: object[]) => void) {} observe(target: Element) { this.call([{ target, isIntersecting: true }]); } unobserve() {} disconnect() {} });
    const setOpenBoard = vi.fn(), sendCommand = vi.fn(async ({ payload }: { payload: { projects: Array<{ projectId: string }> } }) => ({ success: true, data: { projects: payload.projects.map(({ projectId }) => ({ projectId, mark: "1", digest: digests.get(projectId === "1" ? "Lantern" : "Tidepool") })), left: [] } }));
    page({ isDesktop, boards: { projects: known, homes: [] }, updateIds: ["birch"], connections: new Map([["birch", 1]]), setOpenBoard, postsRead: new Map(), rpc: { sendCommand }, transport: { quiet: async () => "quiet" } }, hidden);
    await act(() => vi.advanceTimersByTimeAsync(3_000)); await act(() => vi.advanceTimersByTimeAsync(1_000));
    return { setOpenBoard, sendCommand, press: (name: RegExp) => fireEvent.click(screen.getAllByRole("button", { name })[0]) };
  };
  it("asks once for what is in view, and opens the ticket and the thread", async () => {
    const { setOpenBoard, sendCommand, press } = await start();
    expect(sendCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "get_project_digests", payload: { bridgeId: "birch", projects: [{ projectId: "1" }, { projectId: "2" }] } }));
    press(/Albums without a date/); expect(setOpenBoard).toHaveBeenLastCalledWith({ ...projects[0], start: { ticket: "t-1" } });
    press(/Tone of the website/); expect(setOpenBoard).toHaveBeenLastCalledWith({ ...projects[1], start: { thread: "th-2" } });
  });
  it("opens the board that is shown, not the one of another computer with a project of the same name", async () => {
    const other = { id: "9", name: "Lantern", bridgeId: "moss" }, { setOpenBoard, press } = await start(false, [other, ...projects]);
    press(/Albums without a date/); expect(setOpenBoard).toHaveBeenLastCalledWith({ ...projects[0], start: { ticket: "t-1" } });
    if (isDesktop) { press(/^Board$/); expect(setOpenBoard).toHaveBeenLastCalledWith(expect.objectContaining(projects[0])); press(/^Who changes the search index/); expect(setOpenBoard).toHaveBeenLastCalledWith({ ...projects[0], start: { thread: "th-1" } }); }
  });
  it("asks nothing behind a terminal", async () => { expect((await start(true)).sendCommand).not.toHaveBeenCalled(); });
  it("has a switch for each in the menu", async () => {
    const { press } = await start(), there = () => [/Albums without a date/, /Tone of the website/].map(name => screen.queryAllByRole("button", { name }).length > 0), turn = async (name: RegExp) => { fireEvent.click(screen.getByRole("switch", { name })); await act(() => vi.advanceTimersByTimeAsync(500)); };
    expect(there()).toEqual([true, true]); press(/^Menu$/); await turn(/^Show boards/); expect(there()).toEqual([false, true]); await turn(/^Show discussions/); expect(there()).toEqual([false, false]); await turn(/^Show boards/); expect(there()).toEqual([true, false]);
  });
});
describe("a review on the map", () => {
  const start = (reviewId?: string) => {
    const dismissReview = vi.fn(async () => {}), sessions = smallDemo().sessions.map(session => session.id === "t2" ? { ...session, card: { ...session.card!, reviewId } } : session);
    page({ sessions, dismissReview }, false); return dismissReview;
  };
  it("is put away from the open note, told to its computer, and taken back", async () => {
    const dismissReview = start("one"), note = () => screen.queryByRole("button", { name: /^Website texts for review: / });
    fireEvent.click(note()!); await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); });
    expect(dismissReview).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t2" }), true);
    await waitFor(() => expect(note()).toBeNull()); expect(screen.getByRole("button", { name: /^Website texts, to review, dismissed/ })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); }); expect(dismissReview).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t2" }), false);
  });
});
it("shows a question from the card below its terminal, and puts it away there", async () => {
  const dismissReview = vi.fn(async () => {}), sessions = smallDemo().sessions.map(session => session.id === "l0" ? { ...session, card: { state: "blocked" as const, headline: "Waits", blockedOn: { kind: "human" as const, text: "Which colour?" }, updatedAt: "2026-01-01T00:00:00Z", reviewId: "one" } } : session);
  render(<>{page({ sessions, dismissReview }).band[0]}</>); expect(screen.getByRole("region", { name: "Open question" }).textContent).toContain("Which colour?");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Dismiss the question" })); });
  expect(dismissReview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "l0" }), true); await waitFor(() => expect(screen.queryByRole("region", { name: "Open question" })).toBeNull());
});

describe("the menu of an agent", () => {
  const { showModal, close } = HTMLDialogElement.prototype;
  beforeEach(() => { HTMLDialogElement.prototype.showModal = function () { this.open = true; }; HTMLDialogElement.prototype.close = function () { this.open = false; }; });
  afterEach(() => { cleanup(); Object.assign(HTMLDialogElement.prototype, { showModal, close }); });
  const open = (name: string, change: object = {}) => {
    page({ requestStop: () => {}, requestRemove: () => {}, ...change }, false);
    fireEvent.click(screen.getByRole("button", { name: `More about ${name}` }));
  };

  it("says when it was made and its first text, as text and not too long", () => {
    const sessions = smallDemo().sessions.map(session => session.id === "k0" ? { ...session, createdAt: "2026-12-01T10:00:00Z", prompt: `Read <b>all</b>\n\n${"and more ".repeat(40)}` } : session);
    open("Kiosk lead", { sessions });
    expect(screen.getByText(/^Made .*2026/)).toBeTruthy();
    const first = screen.getByText(/^First text: Read <b>all<\/b> and more /).textContent!;
    expect(first.endsWith("…")).toBe(true); expect(first.length).toBeLessThan(180);
  });
  it("moves an agent under another one, or away from its manager", async () => {
    const setSessionParent = vi.fn(async () => {}), sessions = smallDemo().sessions.map(session => session.id === "t3" ? { ...session, parentSessionId: "gone" } : session);
    const ask = async (choose: string) => {
      open(sessions.find(({ id }) => id === "t3")!.name!, { sessions, setSessionParent });
      fireEvent.click(screen.getByText("Move under…"));
      const choice = screen.getByRole("combobox", { name: "Its manager" }); fireEvent.change(choice, { target: { value: choose } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move" })); });
      expect(screen.queryByRole("combobox")).toBeNull(); cleanup();
    };
    await ask("k0"); expect(setSessionParent).toHaveBeenLastCalledWith("t3", "k0");
    await ask("no manager"); expect(setSessionParent).toHaveBeenLastCalledWith("t3", null);
  });
  it("says why a move failed, and keeps the choice", async () => {
    open(smallDemo().sessions.find(({ id }) => id === "t3")!.name!, { setSessionParent: async () => { throw new Error("Session unavailable."); } });
    fireEvent.click(screen.getByText("Move under…"));
    expect(screen.queryByRole("option", { name: "No manager" })).toBeNull();
    const choice = screen.getByRole<HTMLSelectElement>("combobox", { name: "Its manager" }); fireEvent.change(choice, { target: { value: "k0" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move" })); });
    expect(screen.getByRole("alert").textContent).toBe("Session unavailable."); expect(choice.value).toBe("k0");
  });
  it("does not offer it to a manager with workers", () => { open("Kiosk lead"); expect(screen.queryByText("Move under…")).toBeNull(); expect(screen.getByText("Rename")).toBeTruthy(); });
});

it("gives the Overview the state, the words and the program of an agent as its tile has them", () => {
  const frame = page(), id = "l0", state = document.querySelector(`[data-tile="${id}"] .m2-state, .m2-row .m2-state`)!;
  render(<div data-testid="line">{(["mark", "words", "pr", "sign"] as const).map(part => <span key={part}>{frame.agent(id, part)}</span>)}{frame.agent("nobody", "words")}</div>);
  const line = screen.getByTestId("line"), session = smallDemo().sessions.find(one => one.id === id)!;
  expect(line.querySelector(".m2-mark")!.getAttribute("class")).toBe(state.querySelector(".m2-mark")!.getAttribute("class"));
  expect(line.querySelector("b")!.textContent).toBe(state.getAttribute("title"));
  expect(line.querySelector(".m2-sign")!.getAttribute("aria-label")).toBe(programOf(session));
  // They stand in a button.
  expect(line.querySelector("button")).toBeNull(); expect(line.querySelectorAll("b")).toHaveLength(1);
});
