// @vitest-environment jsdom
/* On a phone nothing that arrives by itself changes the size of a terminal somebody types into. The whole page stands around it. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { MessageClient } from "@/lib/message-client";
import type { Session } from "@/types";
import { Dashboard } from "../Dashboard";

beforeAll(async () => { await Promise.all([import("@/components/map"), import("../management")]); }, 60_000);
const state = vi.hoisted(() => ({ sessions: [] as unknown[], activity: new Map<string, unknown>() }));
vi.mock("@/hooks/useSessions", () => ({ useSessions: () => ({ sessions: state.sessions, listing: "done", actionError: "", clearActionError: vi.fn(), keptWorktrees: [], forgetKeptWorktrees: vi.fn(), waitsForStop: new Set(), missingLists: new Map(), createSession: vi.fn(), handoffSession: vi.fn(), stopSession: vi.fn(), retrySession: vi.fn(), removeSession: vi.fn(), renameSession: vi.fn(), setSessionParent: vi.fn(), refreshSessions: vi.fn() }) }));
vi.mock("@/hooks/useBridgeRpc", () => { const rpc = { bridgeExec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })), sendCommand: vi.fn(async () => ({ success: false, error: "not here" })), onSubscribed: () => () => {}, onResponse: () => () => {} }; return { useBridgeRpc: () => rpc }; });
vi.mock("@/hooks/useBridges", () => { const bridges = { bridges: [{ clientId: "c", bridgeId: "bridge-a", hostname: "alpha", connectedAt: "2026-10-16T00:00:00Z" }], hasBridges: true, presenceLoaded: true, lastSeen: new Map(), prepareLocalAccess: vi.fn() }; return { useBridges: () => bridges }; });
vi.mock("@/hooks/useAllSessionEvents", () => ({ useAllSessionEvents: () => ({ sessionActivity: state.activity, lastActivity: new Map(), markSessionIdle: vi.fn(), clearSessionAttention: vi.fn(), answerSessionAttention: vi.fn(), answerAttentionItem: vi.fn(), dismissAttentionItem: vi.fn(), refreshSessionAttention: vi.fn(async () => {}) }) }));
vi.mock("../Terminal", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Terminal: forwardRef(function Terminal({ sessionId, bar }: { sessionId: string | null; bar?: (now: object) => ReactNode }, ref) {
    useImperativeHandle(ref, () => ({ sendInput: vi.fn(), focus: vi.fn(), refit: vi.fn(), getText: () => "", paste: vi.fn() }));
    return <section>{sessionId && bar?.({ connection: null, problem: null, tokens: null })}<div data-testid="terminal">{sessionId}</div></section>;
  }) };
});
vi.mock("../CloudConnectionNotice", () => ({ CloudConnectionNotice: () => null }));

const agent = (id: string, name: string, more: Partial<Session> = {}): Session => ({ id, name, bridgeId: "bridge-a", projectName: "Lantern", status: "running", shellType: "claude", createdAt: "2026-10-16T00:00:00Z", updatedAt: "2026-10-16T00:00:00Z", ...more });
const asks = (key: string) => new Map([["fig", { activity: "idle", attention: { type: "agent_needs_input", title: "Question", message: `Question ${key}`, receivedAt: 1, attentionId: key } }]]);
const preview = { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" as const }] };
let frames: Array<FrameRequestCallback | null>, phone: boolean;
const nextFrame = () => act(() => { for (const run of frames.splice(0)) run?.(0); });
beforeEach(() => {
  frames = []; phone = true; window.innerWidth = 390; localStorage.clear(); window.history.replaceState(null, "", "/dashboard");
  Object.assign(state, { activity: new Map(), sessions: [agent("fig", "Fig")] });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: !phone, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal("ResizeObserver", class { constructor(private told: ResizeObserverCallback) {} observe(target: Element) { this.told([{ target, contentRect: DOMRect.fromRect({ width: phone ? 390 : 900 }) } as ResizeObserverEntry], this as never); } unobserve() {} disconnect() {} });
  let id = 0; const at = new Map<number, number>();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { at.set(++id, frames.push(run) - 1); return id; }); vi.stubGlobal("cancelAnimationFrame", (which: number) => { const place = at.get(which); if (place !== undefined && frames[place]) frames[place] = null; });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Opens Fig from the map. `news`: something arrives. */
async function open() {
  localStorage.setItem("ftown:map2:user", "true");
  const client = { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }), snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"] }), identity: { endpoint: { id: "browser" } } } } as unknown as MessageClient;
  const at = () => <Dashboard client={client} connectionStatus="connected" connectionError={null} userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={() => {}} localMode={false} accountId={null} />;
  const view = render(at());
  fireEvent.click(await screen.findByRole("button", { name: /^Fig, / }, { timeout: 10_000 })); nextFrame();
  return { news: async (change: { activity?: Map<string, unknown>; fig?: Partial<Session>; more?: Session[] }) => {
    if (change.activity) state.activity = change.activity;
    if (change.fig || change.more) state.sessions = [{ ...(state.sessions[0] as Session), ...change.fig }, ...(change.more ?? state.sessions.slice(1) as Session[])];
    view.rerender(at()); await act(async () => {}); nextFrame();
  } };
}
const keys = () => screen.getByRole("textbox", { name: "Terminal input" });
const row = () => screen.queryByRole("tablist", { name: "Workspace navigation" }), line = () => document.querySelector<HTMLElement>(".m2-band-host"), mark = () => screen.queryByRole("button", { name: "1 open question or message of Fig" });
/** What takes height from the terminal. The tabs are in its bar, which is always there: they take none. */
const around = () => ({ row: !!row() && !row()!.closest(".m2-stage-bar"), line: !!line() });
const type = () => { act(() => keys().focus()); nextFrame(); }, stop = () => { act(() => keys().blur()); nextFrame(); };

it("a question waits with its line until the keyboard is gone, and marks the bar meanwhile", async () => {
  const { news } = await open(); type();
  await news({ activity: asks("a") });
  expect(around()).toEqual({ row: false, line: false }); expect(mark()).toBeTruthy(); expect(document.activeElement).toBe(keys());
  stop();
  expect(around()).toEqual({ row: false, line: true }); expect(line()!.textContent).toContain("Question a"); expect(mark()).toBeNull();
});
it("a tap on the mark opens the question at once", async () => {
  const { news } = await open(); type(); await news({ activity: asks("a") });
  fireEvent.click(mark()!);
  expect(line()!.querySelector<HTMLElement>(".m2-band-panel")!.hidden).toBe(false); expect(document.activeElement).not.toBe(keys());
});
it("a line that is there keeps its place while somebody types, whatever becomes of its question", async () => {
  const { news } = await open(); await news({ activity: asks("a") }); expect(around().line).toBe(true); type();
  await news({ activity: new Map() });
  expect(line()!.textContent).toBe("This is closed."); expect(line()!.querySelector("button")).toBeNull();
  await news({ activity: asks("b") }); expect(line()!.textContent).toContain("Question b");
  await news({ activity: new Map() }); stop(); expect(line()).toBeNull();
});
it.each([["preview", { fig: { preview } }], ["worker", { more: [agent("plum", "Plum", { parentSessionId: "fig" })] }]] as const)("the button for a first %s waits too, and the terminal keeps its place when it goes again", async (what, change) => {
  const { news } = await open(); type();
  await news(change as Parameters<typeof news>[0]); expect(row()).toBeNull();
  if (what === "preview") expect(screen.getByRole("button", { name: "More about Fig. New preview" })).toBeTruthy();
  stop(); expect(row()).toBeTruthy(); expect(screen.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected")).toBe("true");
  const slot = () => screen.getByRole("tab", { name: "Terminal" }).style.gridColumn, before = slot(); expect(screen.getAllByRole("tab")).toHaveLength(2);
  type(); await news({ fig: { preview: undefined }, more: [] }); stop(); expect(screen.getAllByRole("tab")).toHaveLength(1); expect(slot()).toBe(before); expect(around().row).toBe(false);
});
it("a tap back to an open review shows it as it was, and does not open it from the beginning", async () => {
  const { news } = await open(); await news({ fig: { pullRequestUrl: "https://github.com/acme/shop/pull/8" } });
  const tab = (name: string) => screen.getByRole("tab", { name }), press = (name: string) => { act(() => tab(name).focus()); fireEvent.click(tab(name)); nextFrame(); };
  press("PR review"); expect(tab("PR review").getAttribute("aria-selected")).toBe("true"); press("Terminal"); expect(tab("Terminal").getAttribute("aria-selected")).toBe("true");
  // Opened anew it would take the focus away from the button.
  press("PR review"); expect(tab("PR review").getAttribute("aria-selected")).toBe("true"); expect(document.activeElement).toBe(tab("PR review"));
});
it("text somebody began stays with its line when the question is closed elsewhere and they go back into the terminal", async () => {
  const { news } = await open(), withText = (key: string) => { const map = asks(key); Object.assign(map.get("fig")!.attention, { prompt: { questions: [{ question: `Question ${key}`, multiSelect: false, allowText: true, options: [{ label: "SQLite" }, { label: "Postgres" }] }] } }); return map; };
  await news({ activity: withText("a") }); fireEvent.click(line()!.querySelector(".m2-band-open")!); fireEvent.click(screen.getByRole("button", { name: "Other…" }));
  const box = () => document.querySelector<HTMLTextAreaElement>(".m2-band-host textarea"); act(() => box()!.focus()); fireEvent.change(box()!, { target: { value: "half an answer" } }); nextFrame();
  const stands = () => { expect(box()?.value).toBe("half an answer"); expect(line()!.textContent).toContain("you can copy your text"); };
  await news({ activity: new Map() }); stands(); const same = box(); type(); stands(); await news({}); stands(); stop(); stands();
  type(); await news({ activity: withText("b") }); expect(line()).toBeTruthy(); await news({ activity: new Map() }); stop(); stands(); expect(box()).toBe(same);
});
it("nothing moves while the finger that took the keyboard is still down", async () => {
  const { news } = await open(); type(); await news({ activity: asks("a") });
  fireEvent.pointerDown(document.body); act(() => keys().blur()); nextFrame(); expect(line()).toBeNull();
  fireEvent.pointerUp(document.body); expect(line()).toBeNull(); nextFrame(); expect(line()).toBeTruthy();
});
it("another app in front is no end of the typing", async () => {
  const { news } = await open(); type(); await news({ activity: asks("a") });
  fireEvent.focusOut(keys()); fireEvent.blur(window); nextFrame(); expect(document.activeElement).toBe(keys()); expect(line()).toBeNull();
});
it("without the keyboard, and on a computer, the line comes at once", async () => {
  const { news } = await open(); await news({ activity: asks("a") }); expect(around().line).toBe(true); cleanup();
  phone = false; state.activity = new Map(); window.history.replaceState(null, "", "/dashboard");
  const desk = await open(); act(() => keys().focus()); await desk.news({ activity: asks("a") }); expect(around().line).toBe(true); expect(mark()).toBeNull(); expect(document.activeElement).toBe(keys());
});
it("the line stands directly above the keys of the terminal, which make room while an answer is written", async () => {
  const { news } = await open(); await news({ activity: asks("a") });
  expect(line()!.parentElement!.querySelector(".m2-band-host ~ .touch-control-bar")).toBeTruthy();
});
