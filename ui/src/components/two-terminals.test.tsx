// @vitest-environment jsdom
/* What arrives while two terminals are open, and where the keyboard is then. The rule: text typed for one side never reaches the other. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { cloneElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";
import type { MessageClient } from "@/lib/message-client";
import { Dashboard } from "./Dashboard";

// The page loads the map late. Without this the first test would wait for its files too, on a busy machine longer than its limit.
beforeAll(async () => { await import("@/components/map"); }, 60_000);

const state = vi.hoisted(() => ({
  sessions: [] as Session[], activity: new Map<string, SessionActivity>(), missingLists: new Map<string, "loading" | "failed">(),
  createSession: vi.fn(), stopSession: vi.fn(), retrySession: vi.fn(), removeSession: vi.fn(), send: vi.fn(),
  /** What each terminal got, and how often one was made for each agent. */
  typed: {} as Record<string, string>, made: 0, letGo: [] as string[],
  waits: new Set<string>(), waitsForStop: new Set<string>(), mode: "direct", room: true, look: new Set<() => void>(),
}));
vi.mock("@/hooks/useSessions", () => ({ useSessions: () => ({ sessions: state.sessions, listing: "done", missingLists: state.missingLists, createSession: state.createSession, handoffSession: vi.fn(), stopSession: state.stopSession,
  actionError: "", clearActionError: vi.fn(), keptWorktrees: [], forgetKeptWorktrees: vi.fn(), waitsForStop: state.waitsForStop, retrySession: state.retrySession, removeSession: state.removeSession, renameSession: vi.fn(), setSessionParent: vi.fn(), refreshSessions: vi.fn() }) }));
vi.mock("@/hooks/useBridgeRpc", () => ({ useBridgeRpc: () => ({ bridgeExec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })), sendCommand: state.send, onSubscribed: () => () => {}, onResponse: () => () => {} }) }));
vi.mock("@/hooks/useBridges", () => ({ useBridges: () => ({ bridges: [{ clientId: "c", bridgeId: "bridge-a", hostname: "alpha", connectedAt: "2026-12-01T00:00:00Z" }], hasBridges: true, presenceLoaded: true, lastSeen: new Map(), prepareLocalAccess: vi.fn() }) }));
vi.mock("@/hooks/useAllSessionEvents", () => ({ useAllSessionEvents: () => ({ sessionActivity: state.activity, lastActivity: new Map(), markSessionIdle: vi.fn(), clearSessionAttention: vi.fn(async () => {}),
  answerSessionAttention: vi.fn(async () => ({ ok: true, delivery: "waiter" })), answerAttentionItem: vi.fn(async () => ({ ok: true, delivery: "waiter" })), dismissAttentionItem: vi.fn(), refreshSessionAttention: vi.fn() }) }));
vi.mock("./Terminal", async () => {
  const { forwardRef, useEffect, useImperativeHandle, useRef } = await import("react");
  return { Terminal: forwardRef(function Terminal({ sessionId, bar }: { sessionId: string | null; bar?: (now: { connection: string | null; problem: string | null; tokens: string | null }) => ReactNode }, ref) {
    const field = useRef<HTMLDivElement>(null);
    useEffect(() => { state.made++; }, []);
    // Then the transport gives up what waits for it.
    useEffect(() => () => { if (sessionId) state.letGo.push(sessionId); }, [sessionId]);
    useImperativeHandle(ref, () => ({ sendInput: vi.fn(), focus: () => { if (!field.current?.closest('[aria-hidden="true"]')) field.current?.focus(); }, refit: vi.fn(), getText: () => "", paste: vi.fn() }));
    return <section>{sessionId && bar?.({ connection: "Direct", problem: null, tokens: null })}<div ref={field} tabIndex={0} contentEditable="true" suppressContentEditableWarning data-testid={`terminal-${sessionId}`}
      onKeyDown={event => { if (sessionId && event.key.length === 1 && !event.ctrlKey) state.typed[sessionId] = (state.typed[sessionId] ?? "") + event.key; }}>{sessionId}</div></section>;
  }) };
});
vi.mock("./MobileControlBar", async () => { const { forwardRef } = await import("react"); return { MobileControlBar: forwardRef(function MobileControlBar() { return null; }) }; });
vi.mock("./NewSessionModal", () => ({ NewSessionModal: ({ isOpen, onSubmit, onClose }: { isOpen: boolean; onSubmit: (prompt: string, options: object) => Promise<void>; onClose: () => void }) =>
  isOpen ? <div role="dialog" aria-label="New agent"><input aria-label="Name" /><button onClick={() => { void onSubmit("", { shellType: "shell" }).catch(() => {}); onClose(); }}>Make it</button></div> : null }));

const agent = (id: string, name: string, more: Partial<Session> = {}): Session => ({ id, name, bridgeId: "bridge-a", status: "running", shellType: "shell", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", projectName: "Lantern", ...more });
const question = (attentionId: string, message: string): SessionActivity => ({ activity: "idle", attention: { type: "agent_needs_input", title: "Question", message, receivedAt: 1, attentionId } }) as SessionActivity;
const listeners = new Set<(event: MessageEvent) => void>();
const transport = { getMode: () => state.mode, inputWaits: (id: string) => state.waits.has(id), isOpening: () => false, onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {},
  getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { constructor(private tell: ResizeObserverCallback) {} observe(target: Element) { this.tell([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this as unknown as ResizeObserver); } unobserve() {} disconnect() {} });
  window.matchMedia = ((query: string) => ({ get matches() { return query.includes("1280") ? state.room : !/dark|reduced|coarse/.test(query); }, addEventListener: (_: string, tell: () => void) => { if (query.includes("1280")) state.look.add(tell); }, removeEventListener: (_: string, tell: () => void) => state.look.delete(tell) })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { queueMicrotask(() => run(0)); return 1; }); vi.stubGlobal("cancelAnimationFrame", () => {});
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, run: (event: MessageEvent) => void) => listeners.add(run), removeEventListener: (_: string, run: (event: MessageEvent) => void) => listeners.delete(run), ready: new Promise(() => {}), getRegistration: async () => undefined } });
  Element.prototype.scrollIntoView = () => {};
  localStorage.clear(); localStorage.setItem("ftown:map2:user", "true"); window.history.replaceState(null, "", "/dashboard");
  Object.assign(state, { sessions: [agent("fig", "Fig"), agent("plum", "Plum"), agent("pear", "Pear")], activity: new Map(), missingLists: new Map(), typed: {}, made: 0, letGo: [], waits: new Set(), waitsForStop: new Set(), mode: "direct", room: true, look: new Set() });
  listeners.clear(); state.send.mockResolvedValue({ requestId: "r", success: false });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); window.history.replaceState(null, "", "/"); });

const settle = (ms = 30) => act(async () => { await new Promise(done => setTimeout(done, ms)); });
async function start() {
  const client = { securityRuntime: { ownerId: "o", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }), snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"] }), identity: { endpoint: { id: "e" } } } } as unknown as MessageClient;
  const shown = <Dashboard client={client} connectionStatus="connected" connectionError={null} userId="user" token="t" centrifugoUrl="ws://localhost" transport={transport} onDisconnect={vi.fn()} localMode={false} accountId={null} />;
  const page = render(shown); await screen.findByRole("button", { name: /^Menu$/, hidden: true }, { timeout: 10_000 });
  return { draw: async (props = {}) => { await act(async () => { page.rerender(cloneElement(shown, props)); }); await settle(); } };
}
const term = (id: string) => screen.getByTestId(`terminal-${id}`);
const stage = (id: string) => term(id).closest<HTMLElement>('[role="region"][aria-label^="Session workspace"]')!;
const seen = (id: string) => { const at = screen.queryByTestId(`terminal-${id}`); return !!at && !at.closest('[aria-hidden="true"], [hidden]') && !/(^| )hidden( |$)/.test(at.closest("main")!.className); };
const keys = () => document.querySelector<HTMLElement>('[data-side="keys"] [data-testid^="terminal-"][tabindex]')?.dataset.testid?.slice(9) ?? null;
const press = (text: string) => { for (const key of text) fireEvent.keyDown(document.activeElement ?? document.body, { key }); };
const sideKey = (more = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key: ";", code: "Semicolon", ctrlKey: true, ...more });
const pick = async (name: string) => { const field = await screen.findByRole("combobox"); fireEvent.change(field, { target: { value: name } }); fireEvent.keyDown(field, { key: "Enter" }); await settle(); };
const beside = async (name: string) => { fireEvent.click(screen.getByRole("button", { name: "Put something beside it" })); await pick(name); };
const jump = async (name: string) => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "K", ctrlKey: true, shiftKey: true }); await pick(name); };
const openTile = async (name: RegExp) => { fireEvent.click(screen.getByRole("button", { name })); await settle(); };
/** Fig left, Plum right; the keyboard is with `at`. */
async function pair(at: "fig" | "plum" = "plum") {
  const page = await start(); await openTile(/^Fig, /); await beside("Plum");
  if (at === "fig") { act(() => term("fig").focus()); }
  expect(document.activeElement).toBe(term(at)); expect(keys()).toBe(at); return page;
}
const notify = (sessionId: string) => act(async () => { for (const run of [...listeners]) run({ data: { type: "ftown-open-session", sessionId } } as MessageEvent); });
/** As in a browser, where a click also takes the focus. */
const click = (button: HTMLElement) => { act(() => button.focus()); fireEvent.click(button); };
/** Safari on a Mac gives a clicked button no focus, but the nearest frame around it. */
const safariClick = (button: HTMLElement) => { fireEvent.pointerDown(button, { pointerType: "mouse" }); if (fireEvent.mouseDown(button)) act(() => button.parentElement!.closest<HTMLElement>("[tabindex]")!.focus()); fireEvent.click(button); };
const back = async () => { await act(async () => { window.history.back(); await new Promise(done => window.addEventListener("popstate", done, { once: true })); }); await settle(); };
const forward = async () => { await act(async () => { window.history.forward(); await new Promise(done => window.addEventListener("popstate", done, { once: true })); }); await settle(); };
const close = (name: string) => click(screen.getByRole("button", { name: `Close the terminal of ${name}` }));

describe("two terminals", () => {
  it("stand beside each other, one has the keyboard and says so, and none is made anew", async () => {
    await pair("plum"); expect(state.made).toBe(2);
    expect(seen("fig") && seen("plum")).toBe(true); expect(screen.getAllByRole("img", { name: "Has the keyboard" })).toHaveLength(1);
    press("ab"); sideKey(); expect(keys()).toBe("fig"); press("cd"); sideKey(); press("e"); sideKey({ repeat: true }); press("f");
    expect(state.typed).toEqual({ plum: "abef", fig: "cd" }); expect(state.made).toBe(2);
    close("Plum"); await settle(); expect(screen.queryByTestId("terminal-plum")).toBeNull(); expect(document.activeElement).toBe(term("fig")); expect(document.querySelector("[data-side]")).toBeNull();
  });
  it("a Rerun that waits for the answer to Stop says so in the bar of its own agent", async () => {
    state.sessions = state.sessions.map(row => ({ ...row, status: "completed" })); state.waitsForStop = new Set(["plum"]); await pair("plum");
    const bar = (id: string) => within(stage(id)).getAllByRole("button", { name: /^(Rerun|Retry)/ }).map(button => button.getAttribute("aria-label") ?? button.textContent);
    expect(bar("plum")).toEqual([expect.stringMatching(/^(Rerun|Retry)\. Waiting for the answer to Stop$/)]); expect(bar("fig")).toEqual([expect.stringMatching(/^(Rerun|Retry)$/)]);
  });
  it.each(["alone", "two"])("back from the map the keyboard is in the terminal and not on the button that led there (%s)", async how => {
    if (how === "two") await pair("plum"); else { await start(); await openTile(/^Plum, /); }
    click(screen.getByRole("button", { name: "Back to the map" })); await settle(); await openTile(/^Plum, /); expect(document.activeElement).toBe(term("plum"));
  });
  it("the buttons of the whole page in the left bar do not make the left side the active one", async () => {
    state.activity = new Map([["pear", question("c-1", "Which day?")]]); await pair("plum"); const right = term("plum");
    click(screen.getByRole("button", { name: /^1 other agent waits for you/ })); await settle(); expect(keys()).toBe("plum");
    click(screen.getByRole("button", { name: /^Back to the map/ })); await settle(1_100); expect(term("plum")).toBe(right); expect(screen.queryByTestId("terminal-fig")).toBeNull();
  });
  it("with a page in front a half keeps its bar, and a click into the page makes that side the active one", async () => {
    const paged = state.sessions.map(row => row.id === "fig" ? { ...row, preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" }] } as unknown as Session["preview"] } : row); state.sessions = paged;
    await pair("plum"); const left = stage("fig"), button = (name: RegExp) => within(left).getByRole("button", { name }); click(within(left).getByRole("tab", { name: "Preview" })); await settle();
    expect(seen("fig")).toBe(false); expect(button(/^Back to the map/)).toBeTruthy(); expect(button(/^Close the terminal of Fig/)).toBeTruthy(); expect(within(left).getByRole("heading", { name: "Fig" })).toBeTruthy(); expect(state.made).toBe(2);
    act(() => term("plum").focus()); expect(keys()).toBe("plum");
    const paper = left.appendChild(document.createElement("iframe")); paper.tabIndex = 0; Object.defineProperty(document, "activeElement", { configurable: true, get: () => paper });
    try { act(() => { window.dispatchEvent(new Event("blur")); }); await settle(); expect(left.dataset.side).toBe("keys"); } finally { delete (document as { activeElement?: unknown }).activeElement; paper.remove(); }
  });
  it("a click in Safari on a button of the whole page does not change the side: the next letters go on to the same agent", async () => {
    state.activity = new Map([["pear", question("c-1", "Which day?")]]); await pair("plum"); press("a");
    safariClick(screen.getByRole("button", { name: /^1 other agent waits for you/ })); await settle(); expect(keys()).toBe("plum");
    fireEvent.click(within(screen.getByRole("dialog", { name: "Inbox" })).getAllByRole("button", { name: /^Close/ })[0]); await settle(); press("b"); expect(state.typed).toEqual({ plum: "ab" });
    safariClick(screen.getByRole("button", { name: /^Back to the map/ })); await settle(1_100); expect(screen.queryByTestId("terminal-fig")).toBeNull(); expect(term("plum")).toBeTruthy();
  });
  it.each(["touch", "pen"])("a %s that only scrolls the other terminal changes nothing, a tap goes there", async pointerType => {
    await pair("plum"); press("a"); fireEvent.pointerDown(term("fig"), { pointerType }); fireEvent.pointerMove(term("fig"), { pointerType }); fireEvent.pointerCancel(term("fig"), { pointerType }); await settle();
    expect(keys()).toBe("plum"); press("b"); expect(state.typed).toEqual({ plum: "ab" });
    fireEvent.pointerDown(term("fig"), { pointerType }); fireEvent.pointerUp(term("fig"), { pointerType }); fireEvent.click(term("fig")); await settle(); expect(keys()).toBe("fig"); press("c"); expect(state.typed).toEqual({ plum: "ab", fig: "c" });
  });
  it("in Safari a press in the other side makes it the active one, and the focus of the frame alone does not", async () => {
    await pair("plum"); act(() => stage("fig").focus()); expect(keys()).toBe("plum");
    safariClick(within(stage("fig")).getByRole("button", { name: /^More about Fig/ })); expect(keys()).toBe("fig"); expect(document.activeElement?.closest('[data-side="other"]')).toBeNull(); press("x"); expect(state.typed).toEqual({});
  });
  it.each([["Fig", "plum"], ["Plum", "fig"]] as const)("in Safari the cross of %s gives the keyboard to the one that is left", async (name, left) => {
    await pair("plum"); safariClick(screen.getByRole("button", { name: `Close the terminal of ${name}` })); await settle(); expect(document.activeElement).toBe(term(left)); press("x"); expect(state.typed).toEqual({ [left]: "x" });
  });
  it("in Safari an agent put beside the open one gets the keyboard", async () => {
    await start(); safariClick(screen.getByRole("button", { name: /^Fig, / })); await settle(); expect(document.activeElement).toBe(term("fig"));
    safariClick(screen.getByRole("button", { name: "Put something beside it" })); await pick("Plum"); expect(document.activeElement).toBe(term("plum")); press("a"); expect(state.typed).toEqual({ plum: "a" });
  });
  it("a second terminal opened later waits for the first one again", async () => {
    await pair("plum"); close("Plum"); await settle(); state.mode = "connecting"; await beside("Pear"); expect(document.querySelector("[data-wait]")).toBeTruthy(); expect(screen.queryByTestId("terminal-pear")).toBeNull();
  });
  it("an agent that is asked for by name gets the keyboard in its terminal, also when a field below was in use", async () => {
    state.activity = new Map([["fig", question("a-1", "Which port?")]]); await pair("plum"); const region = within(stage("fig")).getByRole("region", { name: "Open message" });
    fireEvent.click(within(region).getByRole("button", { name: "Show" })); fireEvent.click(within(region).getByRole("button", { name: "Reply" })); act(() => within(region).getByRole("textbox").focus()); sideKey(); expect(keys()).toBe("plum");
    await jump("Fig"); expect(document.activeElement).toBe(term("fig"));
  });
  it("Preview on a tile shows the page also when it was closed before", async () => {
    state.sessions = state.sessions.map(row => row.id === "fig" ? { ...row, preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" }] } as unknown as Session["preview"] } : row);
    await start(); await openTile(/^Fig, /); const page = () => stage("fig").querySelector('[id$="session-preview-panel"]:not([hidden])'); expect(page()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Close preview/ })); await settle(); expect(page()).toBeNull();
    click(screen.getByRole("button", { name: "Back to the map" })); await settle(); fireEvent.click(screen.getByRole("button", { name: "Look at the pages of Fig" })); await settle(); expect(page()).toBeTruthy();
  });
  it("the side key comes back to a field below the terminal, and past a button to the last field", async () => {
    state.activity = new Map([["fig", question("a-1", "Which port?")]]); await pair("plum"); const region = within(stage("fig")).getByRole("region", { name: "Open message" });
    click(within(region).getByRole("button", { name: "Show" })); fireEvent.click(within(region).getByRole("button", { name: "Reply" })); const field = within(region).getByRole("textbox"); act(() => field.focus());
    act(() => within(stage("fig")).getByRole("button", { name: /^More about Fig/ }).focus()); sideKey(); expect(document.activeElement).toBe(term("plum")); sideKey(); expect(document.activeElement).toBe(field);
  });
  it("the left one closes: the right one takes the width and is the same terminal", async () => {
    await pair("fig"); const right = term("plum"); close("Fig"); await settle();
    expect(term("plum")).toBe(right); expect(seen("plum")).toBe(true); expect(document.activeElement).toBe(right); expect(state.made).toBe(2);
    expect(screen.getByRole("button", { name: "Back to the map" })).toBeTruthy();
  });
  it.each([["; on a German keyboard", { key: ";", code: "Comma", shiftKey: true }], ["Cyrillic", { key: "ж", code: "Semicolon" }]])("the side key: %s", async (_, key) => {
    await pair("plum"); sideKey(key); expect(keys()).toBe("fig");
  });
  it("the side key is no key for a dialog, a composed letter or Ctrl and another letter", async () => {
    await pair("plum"); sideKey({ isComposing: true }); sideKey({ key: "k", code: "KeyK" }); sideKey({ altKey: true }); expect(keys()).toBe("plum");
    fireEvent.click(screen.getAllByRole("button", { name: /^Put something|^Close the terminal of Plum/ }).at(-1)!); 
  });
  it("an agent that is open already is gone to, in the jump window and with Shift", async () => {
    await pair("plum"); await jump("Fig"); expect(keys()).toBe("fig"); expect(document.activeElement).toBe(term("fig"));
    await jump("Pear"); expect(seen("pear") && seen("plum")).toBe(true); expect(screen.queryByTestId("terminal-fig")).toBeNull(); expect(keys()).toBe("pear");
  });
  it("without room there is no second terminal to open; two that are open come back with the room, the same ones", async () => {
    await pair("plum"); const left = term("fig"), room = async (there: boolean) => { state.room = there; await act(async () => state.look.forEach(tell => tell())); await settle(); };
    await room(false); expect(seen("plum")).toBe(true); expect(seen("fig")).toBe(false); expect(document.activeElement).toBe(term("plum"));
    expect(screen.queryByRole("button", { name: "Put something beside it" })).toBeNull(); sideKey(); expect(document.activeElement).toBe(term("plum"));
    await room(true); expect(seen("fig")).toBe(true); expect(term("fig")).toBe(left); expect(document.activeElement).toBe(term("plum")); expect(state.made).toBe(2);
  });
  it("the place that waits for its terminal has the keyboard at once, and counts what goes nowhere", async () => {
    state.mode = "connecting"; await start(); await openTile(/^Fig, /); expect(document.activeElement).toBe(term("fig")); await beside("Plum");
    const place = document.querySelector<HTMLElement>("[data-wait]")!; expect(document.activeElement).toBe(place); press("abc");
    expect(state.typed).toEqual({}); expect(place.textContent).toContain("Opening Plum"); expect(place.textContent).toContain("3 letters were not sent");
    state.mode = "direct"; await settle(250); expect(document.activeElement).toBe(term("plum")); press("d"); expect(state.typed).toEqual({ plum: "d" });
  });
  it("the right terminal does not take the keyboard from somebody who went back to the left one", async () => {
    state.mode = "connecting"; await start(); await openTile(/^Fig, /); await beside("Plum"); sideKey(); expect(document.activeElement).toBe(term("fig"));
    state.mode = "direct"; await settle(250); expect(term("plum")).toBeTruthy(); expect(document.activeElement).toBe(term("fig")); expect(keys()).toBe("fig");
  });
  it("a left terminal that never gets its screen holds the right one up for 3 seconds only", async () => {
    state.mode = "connecting"; await start(); await openTile(/^Fig, /); await beside("Plum"); await settle(2_000); expect(screen.queryByTestId("terminal-plum")).toBeNull();
    await settle(1_300); expect(document.activeElement).toBe(term("plum"));
  });
});

describe("text that waits for the line", () => {
  it("is asked about before its terminal closes: keep, close, or sent meanwhile", async () => {
    await pair("fig"); state.waits.add("plum"); const ask = () => screen.queryByRole("dialog", { name: "Text for Plum has not been sent yet" });
    close("Plum"); await settle(); fireEvent.click(within(ask()!).getByRole("button", { name: "Keep it open" })); await settle(); expect(ask()).toBeNull(); expect(seen("plum")).toBe(true); expect(document.activeElement).toBe(term("plum"));
    close("Plum"); await settle(); state.waits.clear(); await settle(400); expect(ask()).toBeNull(); expect(seen("plum")).toBe(true);
    state.waits.add("plum"); close("Plum"); await settle(); fireEvent.click(within(ask()!).getByRole("button", { name: "Close it" })); await settle(); expect(screen.queryByTestId("terminal-plum")).toBeNull(); expect(document.activeElement).toBe(term("fig"));
  });
  it("is asked about before another agent takes the place, which goes on once it is sent", async () => {
    await pair("plum"); state.waits.add("plum"); await jump("Pear"); expect(screen.getByRole("dialog", { name: "Text for Plum has not been sent yet" })).toBeTruthy(); expect(seen("plum")).toBe(true);
    state.waits.clear(); await settle(400); expect(seen("pear")).toBe(true); expect(screen.queryByRole("dialog")).toBeNull(); expect(document.activeElement).toBe(term("pear"));
  });
  it("an arrival never takes the place of such an agent, also with one terminal", async () => {
    window.history.replaceState(null, "", "/dashboard?session=late"); const page = await start(); await openTile(/^Fig, /); state.waits.add("fig");
    state.sessions = [...state.sessions, agent("late", "Late")]; await page.draw(); expect(seen("fig")).toBe(true); expect(screen.getByText("Late is there now.")).toBeTruthy();
  });
  it.each([true, false])("nobody did anything, but the agent in front has text that waits: an agent just made is offered (%s) or opens", async waits => {
    const page = await start(); await openTile(/^Fig, /);
    let made = (_: Session) => {}; state.createSession.mockImplementationOnce(() => new Promise(done => { made = done; }));
    await jump("New session"); fireEvent.click(await screen.findByRole("button", { name: "Make it" })); await settle(); if (waits) state.waits.add("fig");
    const fresh = agent("fresh", "Fresh"); state.sessions = [...state.sessions, fresh]; await act(async () => { made(fresh); }); await page.draw();
    expect(seen("fig")).toBe(waits); expect(!!screen.queryByText("Fresh is there now.")).toBe(waits); expect(!!screen.queryByTestId("terminal-fresh")).toBe(!waits);
  });
  it("keeps the hidden side alive behind the map until it is sent; another agent opens in the other place", async () => {
    await pair("plum"); state.waits.add("fig"); const left = term("fig");
    click(screen.getByRole("button", { name: "Back to the map" })); await settle(1_100); expect(term("fig")).toBe(left);
    await openTile(/^Pear, /); expect(seen("pear")).toBe(true); expect(seen("fig")).toBe(false); expect(term("fig")).toBe(left); expect(screen.queryByTestId("terminal-plum")).toBeNull();
    click(screen.getByRole("button", { name: "Back to the map" })); await settle(); await openTile(/^Fig, /); expect(term("fig")).toBe(left); expect(document.activeElement).toBe(left);
  });
  it.each([["fig", "plum"], ["plum", "fig"]] as const)("the browser's back and forward give up no text of %s, and both stand where they stood", async (hidden, front) => {
    await pair(front); state.waits.add(hidden); const terminals = [term("fig"), term("plum")];
    await back(); expect(seen(front)).toBe(false); await settle(1_100); expect(state.letGo).toEqual([]);
    await forward(); expect(seen("fig") && seen("plum")).toBe(true); expect([term("fig"), term("plum")]).toEqual(terminals); expect(keys()).toBe(front); expect(state.letGo).toEqual([]);
    await back(); state.waits.clear(); await settle(1_100); expect(state.letGo).toEqual([hidden]);
    await forward(); await settle(200); expect(seen("fig") && seen("plum")).toBe(true); expect(keys()).toBe(front); expect(state.letGo).toEqual([hidden]);
  });
  const step = (at: string, pair: string[]) => act(async () => { window.history.pushState({ ftownMap: { at, above: true, pair } }, ""); window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state })); await new Promise(done => setTimeout(done, 200)); });
  it("a step to two agents of whom only the second is open puts the first beside it", async () => {
    await start(); await openTile(/^Plum, /); state.waits.add("plum"); click(screen.getByRole("button", { name: "Back to the map" })); await settle();
    await step("fig", ["fig", "plum"]); expect(state.letGo).toEqual([]); expect(seen("fig") && seen("plum")).toBe(true); expect(keys()).toBe("fig");
  });
  it("one that comes late does not push out a hidden one whose text waits, it is offered", async () => {
    const page = await pair("plum"); state.waits.add("fig"); click(screen.getByRole("button", { name: "Back to the map" })); await settle();
    await step("plum", ["late", "plum"]); state.sessions = [...state.sessions, agent("late", "Late")]; await page.draw(); await settle(100);
    expect(state.letGo).toEqual([]); expect(screen.getByText("Late is there now.")).toBeTruthy();
  });
  it("a step forward takes no place from another agent whose text waits", async () => {
    await pair("plum"); await back(); await settle(1_100); await jump("Pear"); await beside("Fig"); state.waits.add("pear"); state.letGo = []; click(screen.getByRole("button", { name: "Back to the map" })); await settle(1_100);
    window.history.pushState({ ftownMap: { at: "plum", above: true, pair: ["fig", "plum"] } }, ""); await act(async () => { window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state })); }); await settle(200);
    expect(state.letGo).not.toContain("pear"); expect(seen("plum")).toBe(true);
  });
  it("is gone behind the map as soon as nothing waits", async () => {
    await pair("plum"); click(screen.getByRole("button", { name: "Back to the map" })); await settle(1_100); expect(screen.queryByTestId("terminal-fig")).toBeNull();
  });
});

describe("what arrives", () => {
  type Page = Awaited<ReturnType<typeof start>>;
  const typeIn = (field: HTMLElement) => { act(() => field.focus()); fireEvent.change(field, { target: { value: "half a sen" } }); return field; };
  const band = (id: string) => { const region = within(stage(id)).getByRole("region", { name: "Open message" }); fireEvent.click(within(region).getByRole("button", { name: "Show" })); const reply = within(region).queryAllByRole("button", { name: "Reply" })[0]; if (reply) fireEvent.click(reply); return typeIn(within(region).getAllByRole("textbox")[0]); };
  const places: Record<string, () => Promise<HTMLElement> | HTMLElement> = {
    "terminal A": () => { act(() => term("fig").focus()); return term("fig"); },
    "terminal B": () => { act(() => term("plum").focus()); return term("plum"); },
    "band of A": () => band("fig"), "band of B": () => band("plum"),
    "the inbox": async () => { fireEvent.click(screen.getByRole("button", { name: /^\d+ other agents? waits? for you/ })); const panel = await screen.findByRole("dialog", { name: "Inbox" }), reply = within(panel).queryAllByRole("button", { name: "Reply" })[0]; if (reply) fireEvent.click(reply); return typeIn(within(panel).getAllByRole("textbox")[0]); },
    "the jump window": async () => { fireEvent.keyDown(document.activeElement!, { key: "K", ctrlKey: true, shiftKey: true }); return typeIn(await screen.findByRole("combobox")); },
    "nowhere": () => { act(() => (document.activeElement as HTMLElement).blur()); return document.body; },
  };
  const arrivals: Record<string, (page: Page) => Promise<void>> = {
    "the agent of a link": async page => { state.sessions = [...state.sessions, agent("late", "Late")]; await page.draw(); },
    "a question of A": async page => { state.activity = new Map([...state.activity, ["fig", question("new-a", "And now?")]]); await page.draw(); },
    "a question of B": async page => { state.activity = new Map([...state.activity, ["plum", question("new-b", "And now?")]]); await page.draw(); },
    "a question of a third": async page => { state.activity = new Map([...state.activity, ["pear", question("new-c", "And now?")]]); await page.draw(); },
    "the end of all questions": async page => { state.activity = new Map(); await page.draw(); },
    "a lost line that comes back": async page => { await page.draw({ connectionStatus: "disconnected", connectionError: "Gone" }); await page.draw(); },
    "a page of B": async page => { state.sessions = state.sessions.map(row => row.id === "plum" ? { ...row, preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" }] } as unknown as Session["preview"] } : row); await page.draw(); },
    "the end of a third agent": async page => { state.sessions = state.sessions.filter(row => row.id !== "pear"); await page.draw(); },
  };
  it.each(Object.keys(places).flatMap(place => Object.keys(arrivals).map(arrival => [place, arrival] as const)))("somebody is in %s: %s changes nothing for them", async (place, arrival) => {
    state.activity = new Map([["fig", question("a-1", "Which port?")], ["plum", question("b-1", "Which name?")], ["pear", question("c-1", "Which day?")]]);
    if (arrival === "the agent of a link") window.history.replaceState(null, "", "/dashboard?session=late");
    const page = await pair("fig"), at = await places[place](), side = keys(), made = state.made; await settle(); expect(document.activeElement).toBe(at);
    await arrivals[arrival](page);
    expect(at.isConnected).toBe(true); expect(document.activeElement).toBe(at); if ("value" in at) expect(at.value).toBe("half a sen");
    expect(seen("fig") && seen("plum")).toBe(true); expect(keys()).toBe(side); expect(state.made).toBe(made);
    if (place.startsWith("terminal")) { press("x"); expect(state.typed).toEqual({ [place === "terminal A" ? "fig" : "plum"]: "x" }); }
    if (arrival === "the agent of a link") expect(screen.getByText("Late is there now.")).toBeTruthy();
  });

  const leave = async (page: Page, ...ids: string[]) => { state.sessions = state.sessions.filter(row => !ids.includes(row.id)); await page.draw(); };
  it.each([["plum", "fig", "Plum"], ["fig", "plum", "Fig"]] as const)("the agent %s goes while its terminal has the keyboard: letters go nowhere, until a click or the side key", async (gone, left, name) => {
    const page = await pair(gone), other = term(left); await leave(page, gone);
    const line = screen.getByText(`${name} is no longer in the list.`).parentElement!; expect(document.activeElement).toBe(line); press("rm -rf"); expect(state.typed).toEqual({});
    expect(term(left)).toBe(other); expect(seen(left)).toBe(true); expect(state.made).toBe(2);
    sideKey(); await settle(); expect(document.activeElement).toBe(other); press("x"); expect(state.typed).toEqual({ [left]: "x" });
  });
  it.each([["plum", "fig"], ["fig", "plum"]] as const)("the agent %s goes while the keyboard is elsewhere: it stays there", async (gone, left) => {
    const page = await pair(left); await leave(page, gone); expect(document.activeElement).toBe(term(left)); expect(screen.getByText(/is no longer in the list/)).toBeTruthy(); press("x"); expect(state.typed).toEqual({ [left]: "x" });
  });
  it("both go: the map, and the line has the keyboard", async () => {
    const page = await pair("plum"); await leave(page, "fig", "plum"); await waitFor(() => expect(document.activeElement).toBe(screen.getByText("Fig and Plum are no longer in the list.").parentElement));
    press("nmq"); expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("both go and one comes back: only the other is told as gone", async () => {
    const page = await pair("plum"), before = state.sessions; await leave(page, "fig", "plum"); await screen.findByText("Fig and Plum are no longer in the list.");
    state.sessions = before.filter(row => row.id !== "plum"); await page.draw(); expect(screen.getByText("Plum is no longer in the list.")).toBeTruthy();
    state.sessions = before; await page.draw(); expect(screen.queryByText(/no longer in the list/)).toBeNull();
  });
  it("an answer sent in a band gives the keyboard to the terminal of its own side, or leaves it where the person went meanwhile", async () => {
    for (const went of [false, true]) {
      state.activity = new Map([["fig", question("a-1", "Which port?")]]); const page = await pair("plum"); let done = () => {}; state.send.mockImplementation((command: { type: string; payload: { replyId: string } }) => command.type === "send_message" ? new Promise(ok => { done = () => ok({ requestId: "r", success: true, data: { sessionId: "fig", messageId: "m", status: "queued", replyId: command.payload.replyId } }); }) : Promise.resolve({ requestId: "r", success: false }));
      const field = band("fig"), region = field.closest<HTMLElement>('[role="region"]')!; fireEvent.click(within(region).getByRole("button", { name: /^Send/ })); await settle();
      if (went) { act(() => term("plum").focus()); press("x"); }
      await act(async () => { done(); }); state.activity = new Map(); await page.draw(); await settle(100);
      expect(document.activeElement).toBe(term(went ? "plum" : "fig")); press("y"); expect(state.typed).toEqual(went ? { plum: "xy" } : { fig: "y" }); cleanup(); state.typed = {}; window.history.replaceState(null, "");
    }
  });
  it("a question \"Stop?\" for one side stays with it, whoever becomes active meanwhile", async () => {
    await pair("fig"); fireEvent.click(within(stage("fig")).getByRole("button", { name: /^More about Fig/ })); fireEvent.click(await screen.findByRole("menuitem", { name: /^Stop/ }));
    const ask = await screen.findByRole("dialog"); await notify("plum"); await settle(); expect(keys()).toBe("plum");
    fireEvent.click(within(ask).getByRole("button", { name: /^Stop/ })); await settle(); expect(state.stopSession.mock.calls.map(call => call[0])).toEqual(["fig"]);
  });
  it("with the map in front nothing is said about an agent that goes, and the focus stays on its tile, unless text for it waited", async () => {
    for (const waited of [false, true]) {
      state.sessions = [agent("fig", "Fig"), agent("plum", "Plum")]; const page = await start(); await openTile(/^Fig, /); if (waited) state.waits.add("fig"); click(screen.getByRole("button", { name: "Back to the map" })); await settle();
      const tile = screen.getByRole("button", { name: /^Plum, / }); act(() => tile.focus()); await leave(page, "fig"); expect(document.activeElement).toBe(tile); expect(!!screen.queryByText("Fig is no longer in the list.")).toBe(waited);
      cleanup(); state.waits.clear(); window.history.replaceState(null, "");
    }
  });
  it("a notification takes the active place, or goes to its agent", async () => {
    await pair("plum"); await notify("fig"); await settle(); expect(keys()).toBe("fig"); expect(document.activeElement).toBe(term("fig"));
    await notify("pear"); await settle(); expect(keys()).toBe("pear"); expect(seen("plum")).toBe(true); expect(screen.queryByTestId("terminal-fig")).toBeNull();
  });
  it("an agent just made comes to the active place for somebody who waited, and is offered to somebody who went on", async () => {
    const page = await pair("plum");
    for (const waited of [false, true]) {
      let made = (_: Session) => {}; state.createSession.mockImplementationOnce(() => new Promise(done => { made = done; }));
      await jump("New session"); fireEvent.click(await screen.findByRole("button", { name: "Make it" })); await settle(); if (!waited) press("x");
      const fresh = agent(`fresh-${waited}`, "Fresh"); state.sessions = [...state.sessions, fresh]; await act(async () => { made(fresh); }); await page.draw();
      expect(!!screen.queryByTestId(`terminal-fresh-${waited}`)).toBe(waited); expect(seen("fig")).toBe(true); expect(!!screen.queryByText("Fresh is there now.")).toBe(!waited);
    }
  });
});

describe("a reload with two terminals", () => {
  const reload = (at: "fig" | "plum") => window.history.replaceState({ ftownMap: { at, above: true, pair: ["fig", "plum"] } }, "");
  it.each(["fig", "plum"] as const)("both stand where they stood, and %s has the keyboard", async at => {
    reload(at); await start(); await settle(200); expect(seen("fig") && seen("plum")).toBe(true); expect(keys()).toBe(at); expect(document.activeElement).toBe(term(at));
    expect(term("fig").compareDocumentPosition(term("plum")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it("the mark follows what is open", async () => {
    await pair("plum"); expect(window.history.state.ftownMap).toMatchObject({ at: "plum", pair: ["fig", "plum"] }); sideKey(); await settle(); expect(window.history.state.ftownMap).toMatchObject({ at: "fig", pair: ["fig", "plum"] });
    close("Plum"); await settle(); expect(window.history.state.ftownMap.at).toBe("fig"); expect(window.history.state.ftownMap.pair).toBeUndefined();
  });
  it("one that comes late takes its place without the keyboard, or is offered to somebody who went on", async () => {
    for (const went of [false, true]) {
      state.sessions = [agent("fig", "Fig"), agent("pear", "Pear")]; reload("fig"); const page = await start(); await settle(100); expect(document.activeElement).toBe(term("fig")); if (went) press("x");
      state.sessions = [...state.sessions, agent("plum", "Plum")]; await page.draw(); await settle(200); expect(!!screen.queryByTestId("terminal-plum")).toBe(!went); expect(!!screen.queryByText("Plum is there now.")).toBe(went); expect(document.activeElement).toBe(term("fig"));
      cleanup();
    }
  });
  it.each([[["fig", "fig"]], [["fig"]], [["fig", 7]], [["pear", "plum"]], ["figplum"], [["fig", "<b>"]]])("a mark that is no pair (%j) opens the one agent", async pair => {
    window.history.replaceState({ ftownMap: { at: "fig", above: true, pair } }, ""); await start(); await settle(100); expect(seen("fig")).toBe(true); expect(document.querySelector("[data-side]")).toBeNull();
  });
});

describe("a hidden project with two terminals", () => {
  /** Fig and Plum are in Lantern, Pear is in Harbour. */
  const sessions = () => [{ ...agent("fig", "Fig"), projectName: "Lantern" }, { ...agent("plum", "Plum"), projectName: "Lantern" }, { ...agent("pear", "Pear"), projectName: "Harbour" }];
  const hide = async () => { fireEvent.click(screen.getByRole("button", { name: "More about Lantern" })); fireEvent.click(await screen.findByRole("menuitem", { name: "Hide project" })); await settle(400); };
  const toMap = async () => { click(screen.getByRole("button", { name: "Back to the map" })); await settle(); };
  beforeEach(() => { state.sessions = sessions(); });

  it("keeps the side whose text waits, and says of nobody that they are gone", async () => {
    await pair("plum"); state.waits.add("fig"); const left = term("fig"); await toMap(); await hide(); await settle(1_100);
    expect(screen.queryByRole("button", { name: /^Fig, / })).toBeNull(); expect(term("fig")).toBe(left); expect(screen.queryByText(/no longer in the list/)).toBeNull();
    await openTile(/^Pear, /); expect(seen("pear")).toBe(true); expect(term("fig")).toBe(left); await toMap();
    fireEvent.click(screen.getByRole("button", { name: "Undo" })); await settle(400); await openTile(/^Fig, /); expect(term("fig")).toBe(left); expect(seen("fig")).toBe(true);
  });
  it("both stand again after a reload, each with its bar and one way back, and are not among the others who wait", async () => {
    state.activity = new Map([["fig", question("q1", "Which name?")], ["plum", question("q2", "Which port?")]]);
    localStorage.setItem("ftown:hiddenProjects", JSON.stringify(["Lantern"])); window.history.replaceState({ ftownMap: { at: "plum", above: true, pair: ["fig", "plum"] } }, ""); const page = await start(); await settle(200); await page.draw();
    expect(seen("fig") && seen("plum")).toBe(true); expect(keys()).toBe("plum"); for (const name of ["Fig", "Plum"]) expect(screen.getAllByRole("button", { name: `More about ${name}` })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /other agents? waits? for you$/ })).toBeNull(); await toMap(); expect(screen.getByRole("button", { name: /^Pear, / })).toBeTruthy(); expect(screen.queryByRole("button", { name: /^Fig, / })).toBeNull();
  });
  it("a notification puts its agent into the active place, and the number over the terminals counts only the others", async () => {
    localStorage.setItem("ftown:hiddenProjects", JSON.stringify(["Lantern"])); state.activity = new Map([["fig", question("q1", "Which name?")], ["plum", question("q2", "Which port?")]]);
    await start(); await openTile(/^Pear, /); expect(screen.getByRole("button", { name: "2 other agents wait for you" })).toBeTruthy();
    await notify("fig"); await settle(400); expect(seen("fig")).toBe(true); expect(screen.getByRole("button", { name: "1 other agent waits for you" })).toBeTruthy();
    await beside("Pear"); await settle(400); expect(seen("fig") && seen("pear")).toBe(true); expect(screen.getByRole("button", { name: "1 other agent waits for you" })).toBeTruthy();
  });
});
