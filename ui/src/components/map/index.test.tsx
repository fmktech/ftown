// @vitest-environment jsdom
import { NO_SIDES } from "@/hooks/dashboard/sides";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MapFaceProps, TerminalFrame } from "@/hooks/dashboard/useMapView";
import { AttentionDraftsProvider } from "../AttentionDrafts";
import { demoInput, smallDemo } from "./demo";
import { MapFace } from "./index";

beforeEach(() => { localStorage.clear(); vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} })); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The map with what the page hands it: an ordinary day, and an agent of Birch in the terminal. */
function page(change: object = {}) {
  const demo = smallDemo(), { projects } = demoInput(demo), none = () => {}, names = new Map([...["Birch", "Wren", "Heron", "Moss"].entries()].map(([index, name]) => [name.toLowerCase(), { number: index + 1, name }]));
  const byProject = new Map(projects.map(({ name, roots }) => [name, roots.map(id => ({ session: demo.sessions.find(session => session.id === id)! }))]));
  const side = () => ({ sessionActionProps: null, workspaceFocusRef: { current: null }, terminalRef: { current: null }, keyboardAt: { current: null } });
  const known = { userId: "me", sessions: demo.sessions, sessionActivity: demo.activity, lastActivity: new Map(), inbox: demo.inbox, inboxOpen: false, isDesktop: false, selectedSessionId: "l0", openBoard: null, handleSelectSession: none, terminalRef: { current: null },
    hasBridges: true, connecting: false, listing: "done", missingLists: new Map(), refreshSessions: none, bridgeIdentities: names, offlineBridges: new Map(), directlyReachableBridgeIds: new Set(), currentComputerIds: new Set(), securityBridges: [],
    readyBridges: ["birch", "wren", "heron"].map(bridgeId => ({ bridgeId, hostname: bridgeId })), projectGroups: { projects: byProject, visibleProjects: [...byProject.keys()], hiddenProjects: new Set(), locations: new Map() }, projectBridges: new Map(),
    sides: { ...NO_SIDES, ids: ["l0", null] }, both: [side(), side()], pair: false, canBeside: false, gone: null, setGone: none, replacing: null, rightStarted: false, restoreSides: none, besideLater: none, computerCount: 4, onlineComputers: 3, updateIds: [], updates: { get: () => ({}) }, sessionClipboard: { copyMode: "auto", setCopyMode: none }, localMode: true, ...change };
  let frame: TerminalFrame | undefined;
  const view = { turnOff: none, setCount: none, wanted: null, wantedPair: null, standing: none, offerIt: none, arrived: none, atMap: false, toMap: none, setFrame: (next: TerminalFrame | undefined) => { frame = next; } };
  const inbox = { entries: [], onClose: none, onOpenSession: none, onDismiss: none, onReply: none, onAnswer: none };
  render(<AttentionDraftsProvider><MapFace {...{ c: known, view, hidden: true, inbox } as unknown as MapFaceProps} /></AttentionDraftsProvider>);
  render(<>{frame!.bar[0]({ connection: "Local", problem: null, tokens: null })}</>);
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
