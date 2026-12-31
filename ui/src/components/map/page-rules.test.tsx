// @vitest-environment jsdom
/* Rules between the map and the rest of the page, with the whole page around them. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { MessageClient } from "@/lib/message-client";
import type { Session } from "@/types";
import { loadBoard } from "@/lib/board-loader";
import { loadManagement } from "@/lib/management-loader";
import { Dashboard } from "../Dashboard";

// The page loads the map late. Without this the first test would wait for its files too, on a busy machine longer than its limit.
beforeAll(async () => { await import("@/components/map"); await loadManagement(); await loadBoard(); }, 60_000);

const state = vi.hoisted(() => ({
  sessions: [] as unknown[], activity: new Map<string, unknown>(), usage: null as string | null, focus: vi.fn(),
  /** The part of the map that has an error now. */
  kept: [] as unknown[], broken: "" as "" | "Surface" | "StageBar" | "AnswerBand",
}));
vi.mock("@/hooks/useSessions", () => ({ useSessions: (_client: unknown, _user: unknown, _rpc: unknown, usage: string | null) => {
  state.usage = usage;
  return { sessions: state.sessions, listing: "done", missingLists: new Map(), createSession: vi.fn(), handoffSession: vi.fn(), stopSession: vi.fn(), actionError: "", clearActionError: vi.fn(), keptWorktrees: state.kept, forgetKeptWorktrees: vi.fn(), waitsForStop: new Set(), retrySession: vi.fn(), removeSession: vi.fn(), renameSession: vi.fn(), setSessionParent: vi.fn(), refreshSessions: vi.fn() };
} }));
vi.mock("@/hooks/useBridgeRpc", () => {
  const rpc = { bridgeExec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })), sendCommand: vi.fn(async () => ({ success: false, error: "not here" })), onSubscribed: () => () => {}, onResponse: () => () => {} };
  return { useBridgeRpc: () => rpc };
});
vi.mock("@/hooks/useBridges", () => {
  const bridges = { bridges: [{ clientId: "c", bridgeId: "bridge-a", hostname: "alpha", connectedAt: "2026-10-16T00:00:00Z" }], hasBridges: true, presenceLoaded: true, lastSeen: new Map(), prepareLocalAccess: vi.fn() };
  return { useBridges: () => bridges };
});
vi.mock("@/hooks/useAllSessionEvents", () => ({ useAllSessionEvents: () => ({ sessionActivity: state.activity, lastActivity: new Map(), markSessionIdle: vi.fn(), clearSessionAttention: vi.fn(), answerSessionAttention: vi.fn(), answerAttentionItem: vi.fn(), dismissAttentionItem: vi.fn(), refreshSessionAttention: vi.fn(async () => {}) }) }));
vi.mock("../Terminal", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Terminal: forwardRef(function Terminal({ sessionId, bar }: { sessionId: string | null; bar?: (now: object) => ReactNode }, ref) {
    useImperativeHandle(ref, () => ({ sendInput: vi.fn(), focus: state.focus, refit: vi.fn(), getText: () => "", paste: vi.fn() }));
    return <section>{sessionId && bar?.({ connection: null, problem: null, tokens: null })}<div data-testid="terminal">{sessionId}</div></section>;
  }) };
});
vi.mock("../MobileControlBar", async () => ({ MobileControlBar: (await import("react")).forwardRef(() => null) }));
vi.mock("../CloudConnectionNotice", () => ({ CloudConnectionNotice: () => null }));
/** The real part, until it is told to have an error. */
const breakable = vi.hoisted(() => async (name: "Surface" | "StageBar" | "AnswerBand", load: () => Promise<Record<string, unknown>>) => {
  const { createElement } = await import("react"), file = await load();
  return { ...file, [name]: (props: object) => { if (state.broken === name) throw new Error(`${name} is broken`); return createElement(file[name] as React.ComponentType, props); } };
});
vi.mock("./Surface", load => breakable("Surface", load as never));
vi.mock("./StageBar", load => breakable("StageBar", load as never));
vi.mock("./AnswerBand", load => breakable("AnswerBand", load as never));

const agent = (id: string, name: string, more: Partial<Session> = {}): Session => ({ id, name, bridgeId: "bridge-a", projectName: "Lantern", status: "running", shellType: "claude", createdAt: "2026-10-16T00:00:00Z", updatedAt: "2026-10-16T00:00:00Z", ...more });
const asks = (attentionId: string, more: object = {}): SessionActivity => ({ activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: 1, attentionId, ...more } });
let frames: FrameRequestCallback[];
const nextFrame = () => act(() => frames.splice(0).forEach(run => run(0)));
beforeEach(() => {
  frames = []; localStorage.clear(); vi.clearAllMocks(); window.history.replaceState(null, "", "/dashboard");
  Object.assign(state, { kept: [], broken: "", usage: null, activity: new Map(), sessions: [agent("boss", "Boss", { pullRequestUrl: "https://github.com/example/lantern/pull/7" }), agent("child", "Worker", { parentSessionId: "boss" })] });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal("ResizeObserver", class { constructor(private told: ResizeObserverCallback) {} observe(target: Element) { this.told([{ target, contentRect: DOMRect.fromRect({ width: 900 }) } as ResizeObserverEntry], this as never); } unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run)); vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, "serviceWorker"); });

function page(account: string | null = null, computers?: never[], word: string | null = "true") {
  if (word === null) localStorage.removeItem(`ftown:map2:${account ?? "user"}`); else localStorage.setItem(`ftown:map2:${account ?? "user"}`, word);
  const client = { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }), snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "browser" } } } } as unknown as MessageClient;
  const at = () => <Dashboard client={client} connectionStatus="connected" connectionError={null} userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={() => {}} localMode={false} accountId={account} workspaceComputers={computers} />;
  const view = render(at());
  return { again: () => view.rerender(at()) };
}
const onMap = (name: RegExp) => screen.findByRole("button", { name }, { timeout: 10_000 });
const BOSS = /^Boss, /, WORKER = /^Worker, /;
it("says on the map too which worktree stays after Remove, and what is in front stays in front", async () => {
  state.kept = [{ id: "gone", name: "Gone", path: "/repo/w", reason: "uncommitted changes" }]; page(); await onMap(BOSS);
  expect(screen.getByTestId("kept-worktrees").textContent).toContain("“Gone” was removed. Its worktree stays: /repo/w (uncommitted changes)"); expect(covered()).toBe(true);
});
const terminal = () => screen.getByTestId("terminal"), covered = () => /(^| )hidden( |$)/.test(terminal().closest("main")!.className);

it("keeps its place when the page writes a question into the address, so that back still leads to the map", async () => {
  const listeners = new Set<(event: MessageEvent) => void>();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener), removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener) } });
  state.activity = new Map([["child", asks("ask-1", { route: "parent", routedTo: "boss" })]]);
  page(); await onMap(BOSS);
  await act(async () => { for (const listener of [...listeners]) listener({ data: { type: "ftown-open-session", sessionId: "child", attentionId: "ask-1" } } as MessageEvent); });
  expect(terminal().textContent).toBe("boss"); expect(covered()).toBe(false);
  expect(window.location.search).toBe("?session=boss&attention=ask-1");
  expect(window.history.state).toEqual({ ftownMap: { at: "boss", above: true } });
  act(() => window.history.back());
  await waitFor(() => expect(covered()).toBe(true));
  expect(window.location.search).toBe("");
});

const inboxes = () => [...document.querySelectorAll('section[aria-label="Inbox"]:not([role]):not([hidden])')];
it("has one inbox, in its own panel, and none of today's page behind it", async () => {
  state.activity = new Map([["child", asks("ask-1")]]);
  page(); await onMap(BOSS); expect(inboxes()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^Inbox, / }));
  expect(inboxes()).toHaveLength(1); expect(inboxes()[0].closest(".m2")).not.toBeNull();
  fireEvent.keyDown(screen.getByRole("dialog", { name: "Inbox" }), { key: "Escape" }); expect(inboxes()).toHaveLength(0);
});
it("has one inbox over a terminal too, and the notification settings once", async () => {
  vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default" }));
  state.activity = new Map([["child", asks("ask-1")]]);
  page(null, []); fireEvent.click(await onMap(BOSS));
  // They also send the notifications and set the badge.
  const settings = () => screen.getAllByRole("button", { name: "Enable desktop notifications", hidden: true });
  expect(settings()).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "1 other agent waits for you" }));
  expect.soft(inboxes()).toHaveLength(1); expect.soft(settings()).toHaveLength(1);
});

it.each([["wide", true], ["phone", false]])("a reply that was begun is there again after a reload, and nothing unfolds for it (%s)", async (_, desktop) => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: desktop, addEventListener() {}, removeEventListener() {} })));
  state.sessions = [agent("boss", "Boss"), agent("oak", "Oak")]; state.activity = new Map([["boss", asks("ask-1", { message: "Which port?" })], ["oak", asks("ask-2", { message: "Which tree?" })]]);
  const field = () => document.querySelector<HTMLTextAreaElement>(".m2 .m2-band-panel textarea"), show = async () => fireEvent.click(await screen.findByRole("button", { name: "Show" }));
  page(); fireEvent.click(await onMap(BOSS)); await show(); if (!field()) fireEvent.click(screen.getByRole("button", { name: "Reply" })); fireEvent.change(field()!, { target: { value: "half" } });
  cleanup(); window.history.replaceState(null, "", "/dashboard"); page(); await onMap(BOSS);
  expect(covered()).toBe(true); expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(await onMap(/^Oak, /)); await show(); expect(field()?.value ?? "").toBe(""); fireEvent.click(screen.getByRole("button", { name: "Close" }));
  act(() => window.history.back()); await waitFor(() => expect(covered()).toBe(true)); fireEvent.click(await onMap(BOSS));
  expect((await screen.findByRole("button", { name: "Show" })).getAttribute("aria-expanded")).toBe("false"); await show(); expect(field()!.value).toBe("half"); expect(document.activeElement).not.toBe(field());
});

it("asks for the usage of an agent only while its terminal is seen", async () => {
  page(); fireEvent.click(await onMap(BOSS));
  await waitFor(() => expect(state.usage).toBe("boss"));
  act(() => window.history.back());
  await waitFor(() => expect(covered()).toBe(true));
  expect(terminal().textContent).toBe("boss"); expect(state.usage).toBeNull();
});

describe("the keyboard of an opened agent", () => {
  it("goes to its terminal", async () => {
    page(); const boss = await onMap(BOSS); nextFrame(); state.focus.mockClear();
    boss.focus(); fireEvent.click(boss); expect(state.focus).not.toHaveBeenCalled(); nextFrame(); expect(state.focus).toHaveBeenCalledOnce();
  });
  it("stays with a review that was opened together with it", async () => {
    page(); await onMap(BOSS); nextFrame(); state.focus.mockClear();
    const review = screen.getByRole("button", { name: /^Pull request 7/ }); review.focus(); fireEvent.click(review); nextFrame();
    expect(terminal().textContent).toBe("boss"); expect(covered()).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Session workspace: Boss" })); expect(state.focus).not.toHaveBeenCalled();
  });
  it("stays with a dialog that has it", async () => {
    page(); const boss = await onMap(BOSS); nextFrame(); state.focus.mockClear();
    const dialog = document.body.appendChild(document.createElement("dialog")), button = dialog.appendChild(document.createElement("button"));
    try { dialog.open = true; fireEvent.click(boss); button.focus(); nextFrame(); expect(document.activeElement).toBe(button); expect(state.focus).not.toHaveBeenCalled(); }
    finally { dialog.remove(); }
  });
});

it("keeps what is unfolded for each account by itself", async () => {
  page("one"); fireEvent.keyDown(await onMap(BOSS), { key: "w" }); expect(await onMap(WORKER)).toBeTruthy();
  cleanup(); window.history.replaceState(null, "");
  page("two"); await onMap(BOSS); expect(screen.queryByRole("button", { name: WORKER })).toBeNull();
  cleanup(); window.history.replaceState(null, "");
  page("one"); expect(await onMap(WORKER)).toBeTruthy();
  expect(Object.keys(localStorage).filter(key => key.startsWith("ftown:map2") && !/^ftown:map2:(one|two)(:|$)/.test(key))).toEqual([]);
});

describe("an error inside the map", () => {
  const SAID = "The map had an error and was switched off.";
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
  /** Today's page, with the reason, and the same again after a reload: no map. */
  const isToday = () => {
    expect(screen.getByText(SAID)).toBeTruthy(); expect(screen.getByRole("button", { name: "Create a new session" })).toBeTruthy();
    expect(document.querySelector(".m2")).toBeNull(); expect(localStorage.getItem("ftown:map2:user")).toMatch(/^failed:/); expect(window.history.state).toBeNull();
  };
  it("switches it off at the start", async () => {
    state.broken = "Surface"; page();
    await screen.findByText(SAID, undefined, { timeout: 10_000 }); isToday();
  });
  it("switches it off later, and \"Try again\" brings it back", async () => {
    const { again } = page(); await onMap(BOSS);
    state.broken = "Surface"; again(); act(() => { state.sessions = [...state.sessions, agent("new", "New one")]; again(); });
    await screen.findByText(SAID); isToday();
    state.broken = ""; fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await onMap(BOSS)).toBeTruthy(); expect(screen.queryByText(SAID)).toBeNull(); expect(localStorage.getItem("ftown:map2:user")).toBe("true");
  });
  it.each(["StageBar", "AnswerBand"] as const)("in what stands around the terminal (%s) leaves the terminal as it is", async part => {
    state.activity = new Map([["boss", asks("ask-1")]]);
    page(); const boss = await onMap(BOSS), before = terminal();
    state.broken = part; fireEvent.click(boss);
    await screen.findByText(SAID); isToday();
    expect(terminal()).toBe(before); expect(before.textContent).toBe("boss"); expect(covered()).toBe(false);
  });
});

describe("the line about the first page", () => {
  const FIRST = /^This is your map of all agents\./, LEFT = "ftown now opens with the map.", told = () => localStorage.getItem("ftown:mapTold");
  const start = (word: string | null) => page(null, undefined, word);
  it("stands on the map once for who never chose, takes no keyboard, and can be closed", async () => {
    start(null); await onMap(BOSS); expect(screen.getByText(FIRST).getAttribute("role")).toBe("status"); expect(document.activeElement).toBe(document.body); expect(told()).toBe("1");
    fireEvent.click(within(screen.getByText(FIRST).parentElement!).getByRole("button", { name: "Close" })); expect(screen.queryByText(FIRST)).toBeNull();
    cleanup(); start("default"); await onMap(BOSS); expect(screen.queryByText(FIRST)).toBeNull();
  });
  it("waits while an agent is open, and counts only on the map", async () => {
    window.history.replaceState({ ftownMap: { at: "boss" } }, "", "/dashboard"); start(null);
    await waitFor(() => { expect(document.querySelector(".m2")).not.toBeNull(); expect(covered()).toBe(false); }, { timeout: 10_000 });
    expect(screen.queryByText(FIRST)).toBeNull(); expect(told()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to the map" })); expect(await screen.findByText(FIRST)).toBeTruthy(); expect(told()).toBe("1");
  });
  it("counts only when the page can be seen", async () => {
    let hidden = true; vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden); start(null); await onMap(BOSS); expect(told()).toBeNull();
    hidden = false; act(() => { document.dispatchEvent(new Event("visibilitychange")); }); expect(told()).toBe("1");
  });
  it("is not there for who chose the map", async () => { start("true"); await onMap(BOSS); expect(screen.queryByText(FIRST)).toBeNull(); expect(told()).toBeNull(); });
  it("on today's page tells who left the map before, once, and not beside a terminal", async () => {
    localStorage.setItem("ftown:map2:user:digests", "{}"); start(null);
    expect(screen.getByText(LEFT)).toBeTruthy(); expect(told()).toBe("1"); expect(document.querySelector(".m2")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: /Boss/ })[0]); expect(terminal().textContent).toBe("boss"); expect(screen.queryByText(LEFT)).toBeNull();
    cleanup(); start(null); expect(screen.queryByText(LEFT)).toBeNull();
    cleanup(); localStorage.removeItem("ftown:mapTold"); start(null); fireEvent.click(within(screen.getByText(LEFT).parentElement!).getByRole("button", { name: "Map view" })); await onMap(BOSS); expect(localStorage.getItem("ftown:map2:user")).toBe("true");
  });
  it("on today's page says nothing to who chose it", () => { localStorage.setItem("ftown:map2:user:digests", "{}"); start("false"); expect(screen.queryByText(LEFT)).toBeNull(); expect(told()).toBeNull(); });
});
