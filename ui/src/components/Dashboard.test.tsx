// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Session } from "@/types";
import type { KeptWorktree } from "@/lib/kept-worktrees";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { Dashboard, trackIdleSince } from "./Dashboard";
import { buildBridgeCommand, buildBridgeStartCommand } from "@/lib/bridge-command";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";
import type { MessageClient } from "@/lib/message-client";
import { cloneElement, type ReactNode } from "react";
import { useBridgeUpdates } from "@/hooks/useBridgeUpdates";
import { BegunReplies } from "@/lib/begun-replies";
import { loadBoard } from "@/lib/board-loader";
import { loadManagement } from "@/lib/management-loader";

const state = vi.hoisted(() => ({
  sessions: [] as Session[], keptWorktrees: [] as KeptWorktree[], forgetKeptWorktrees: vi.fn(),
  bridges: [{ clientId: "client-a", bridgeId: "bridge-a", hostname: "alpha", connectedAt: "2026-10-16T00:00:00Z" }],
  activity: new Map<string, SessionActivity>(),
  lastActivity: new Map<string, { at: number; offset?: number }>(),
  refreshSessions: vi.fn(), createSession: vi.fn().mockResolvedValue(undefined),
  handoffSession: vi.fn(),
  stopSession: vi.fn(),
  retrySession: vi.fn(),
  removeSession: vi.fn(),
  bridgeExec: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
  clearSessionAttention: vi.fn(),
  answerSessionAttention: vi.fn(),
  answerAttentionItem: vi.fn(),
  dismissAttentionItem: vi.fn(),
  refreshSessionAttention: vi.fn(),
  boardSnapshot: null as unknown,
  projects: null as unknown,
  load: 0,
  replyRefused: false,
  rpcCommands: [] as string[],
  rpcPayloads: [] as unknown[],
  terminalGetText: vi.fn(() => "terminal output"),
  terminalPaste: vi.fn(),
  terminalSendInput: vi.fn(),
  terminalFocus: vi.fn(),
  /** When somebody last typed in the terminal. */
  lastUse: (): number => 0,
  usageTarget: null as string | null,
  presenceLoaded: true,
  listing: "done" as "waiting" | "done" | "silent",
  actionError: "", clearActionError: vi.fn(), waitsForStop: new Set<string>(),
  missingLists: new Map<string, "loading" | "failed">(),
  /** The real callback stays the same between renders; most tests here get a fresh one each time. */
  keepSend: false, send: undefined as unknown,
}));

vi.mock("@/hooks/useSessions", () => ({ useSessions: (_client: unknown, _user: unknown, _rpc: unknown, usageTarget: string | null) => {
  state.usageTarget = usageTarget;
  return {
  sessions: state.sessions, listing: state.listing, missingLists: state.missingLists, createSession: state.createSession, handoffSession: state.handoffSession, stopSession: state.stopSession,
  retrySession: state.retrySession, removeSession: state.removeSession,
  actionError: state.actionError, clearActionError: state.clearActionError, keptWorktrees: state.keptWorktrees, forgetKeptWorktrees: state.forgetKeptWorktrees, waitsForStop: state.waitsForStop,
  renameSession: vi.fn(), setSessionParent: vi.fn(), refreshSessions: state.refreshSessions,
  };
} }));
vi.mock("@/hooks/useBridgeRpc", () => ({ useBridgeRpc: () => ({ bridgeExec: state.bridgeExec,
  sendCommand: state.keepSend && state.send ? state.send : state.send = vi.fn().mockImplementation(async command => {
    state.rpcCommands.push(command.type);
    if (command.type === "send_message") state.rpcPayloads.push(command.payload);
    if (command.type === "get_bridge_update") return { success: true, data: { schema: 1, bridgeId: command.payload.bridgeId,
      currentVersion: "1.2.0", latestVersion: "1.3.0", checkedAt: null, availability: "available", canUpdate: false, blockedReason: "unsupported_launch", operation: null, manualCommand: "npx ftown@1.3.0 setup" } };
    if (command.type === "list_projects" && state.projects) return { success: true, data: { projects: state.projects } };
    if (command.type === "get_host_resources" && state.load) return { success: true, data: { bridgeId: command.payload.bridgeId, hostResources: { sampledAt: 1, cpuPercent: state.load, freeRamBytes: 2 ** 34, totalRamBytes: 2 ** 35, freeDiskBytes: null } } };
    if (command.type === "get_session_board" && state.boardSnapshot) return { success: true, data: state.boardSnapshot };
    if (command.type === "send_message" && state.replyRefused) return { success: false, data: { code: "unknown_command" } };
    return command.type === "send_message" ? { success: true, data: { sessionId: command.payload.sessionId, messageId: "m1", status: "queued", replyId: command.payload.replyId } } : { success: true, data: { sessionId: "ordinary", attention: null, sequence: 0 } };
  }),
  onSubscribed: () => () => {}, onResponse: () => () => {},
}) }));
vi.mock("@/hooks/useBridges", () => ({ useBridges: () => ({ bridges: state.bridges, hasBridges: true, presenceLoaded: state.presenceLoaded, lastSeen: new Map(), prepareLocalAccess: vi.fn() }) }));
vi.mock("@/hooks/useAllSessionEvents", () => ({ useAllSessionEvents: () => ({
  sessionActivity: state.activity, lastActivity: state.lastActivity, markSessionIdle: vi.fn(), clearSessionAttention: state.clearSessionAttention, answerSessionAttention: state.answerSessionAttention, answerAttentionItem: state.answerAttentionItem, dismissAttentionItem: state.dismissAttentionItem, refreshSessionAttention: state.refreshSessionAttention,
}) }));
const soon = vi.hoisted(() => vi.fn());
vi.mock("@/lib/management-loader", async original => ({ ...await original<typeof import("@/lib/management-loader")>(), managementSoon: soon }));
vi.mock("./Terminal", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Terminal: forwardRef(function Terminal({ sessionId, headerActions, phoneBar, bar, connection, strip }: { sessionId: string | null; strip?: (lastUse: () => number, copy: (text: string) => void) => ReactNode; bar?: (now: { connection: string | null; problem: string | null; tokens: string | null }) => ReactNode; connection?: number; headerActions?: ReactNode; phoneBar?: { status: ReactNode; menu: (details: string[]) => ReactNode } }, ref) {
    useImperativeHandle(ref, () => ({ sendInput: state.terminalSendInput, focus: state.terminalFocus, refit: vi.fn(), getText: state.terminalGetText, paste: state.terminalPaste }));
    return <section aria-label="Terminal session header"><div data-testid="terminal" data-connection={connection} tabIndex={-1}>{sessionId}</div>{bar ? sessionId && bar({ connection: "Direct connection", problem: null, tokens: "3K in" }) : phoneBar ? <>{phoneBar.status}{phoneBar.menu(["linux-builder · P2P"])}</> : headerActions}{strip?.(state.lastUse, () => {})}</section>;
  }) };
});
vi.mock("./MobileControlBar", async () => {
  const { forwardRef } = await import("react");
  return { MobileControlBar: forwardRef(function MobileControlBar({ onPaste, onSelectText, onHostPaste }: { onPaste: (text: string) => void; onSelectText: () => void; onHostPaste?: () => void }, _ref) {
    return <div>Session controls<button onClick={onSelectText}>Select</button><button onClick={() => onPaste("pasted\ntext")}>Paste</button>{onHostPaste ? <button onClick={onHostPaste}>Host</button> : null}</div>;
  }) };
});
vi.mock("./NewSessionModal", () => ({ NewSessionModal: ({ isOpen, onSubmit, onClose }: {
  isOpen: boolean; onSubmit: (prompt: string, options: { shellType: "shell" }) => Promise<void>; onClose: () => void;
}) => isOpen ? <div>New Session<button onClick={() => { void onSubmit("", { shellType: "shell" }).then(onClose).catch(() => {}); }}>Submit new session</button></div> : null }));
vi.mock("./CloudConnectionNotice", () => ({ CloudConnectionNotice: ({ children }: { children: ReactNode }) => <button aria-label="Connection status and diagnostics">{children}</button> }));

function session(id: string, name: string, fields: Partial<Session> = {}): Session {
  return { id, name, bridgeId: "bridge-a", status: "running", shellType: "shell", createdAt: "2026-10-16T00:00:00Z", updatedAt: "2026-10-16T00:00:00Z", ...fields };
}
function dashboard(localMode = false, accountId: string | null = null, workspaceComputers?: import("@/lib/pq/workspace-dashboard").WorkspaceComputer[], onConnectWorkspaceBridge?: (bridgeId: string) => void) {
  const client = { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }),
    snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "approved-browser" } } } } as unknown as MessageClient;
  const shown = <Dashboard client={client} connectionStatus="connected" connectionError={null}
    userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={vi.fn()} localMode={localMode} accountId={accountId} workspaceComputers={workspaceComputers} onConnectWorkspaceBridge={onConnectWorkspaceBridge} leaveLabel={workspaceComputers && "Return to computers"} />;
  return { ...render(shown), shown, client };
}

beforeEach(() => {
  // jsdom has no layout observer. Deliver an initial measurement like a browser
  // so workspace effects exercise their normal setup and cleanup path.
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      this.callback([{ target, contentRect: target.getBoundingClientRect(), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this);
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  localStorage.clear(); for (const account of ["user", "owner", "account", "paired-account"]) localStorage.setItem(`ftown:map2:${account}`, "false"); // These are the tests of today's page.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function(this: HTMLDialogElement) { this.open = false; } });
  vi.clearAllMocks();
  state.activity = new Map();
  state.lastActivity = new Map();
  state.usageTarget = null;
  state.presenceLoaded = true;
  state.listing = "done";
  state.actionError = ""; state.keptWorktrees = [];
  state.missingLists = new Map();
  state.rpcCommands = [];
  state.rpcPayloads = [];
  state.createSession.mockResolvedValue(undefined);
  state.clearSessionAttention.mockResolvedValue(undefined);
  state.answerSessionAttention.mockResolvedValue({ ok: true, delivery: "waiter" });
  state.answerAttentionItem.mockResolvedValue({ ok: true, delivery: "waiter" });
  state.dismissAttentionItem.mockResolvedValue(undefined);
  state.refreshSessionAttention.mockResolvedValue(undefined);
  state.boardSnapshot = null;
  state.projects = null;
  state.load = 0;
  state.keepSend = false;
  state.send = undefined;
  state.replyRefused = false;
  state.sessions = [
    session("ordinary", "Regular shell"),
    session("legacy", "Preserved run", { loopId: "retired-loop", status: "error" }),
    session("worker", "project-t42-implement"),
  ];
  window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  window.requestAnimationFrame = vi.fn(() => 1);
  window.cancelAnimationFrame = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "clipboard"); Reflect.deleteProperty(document, "execCommand"); });

it.each<[string, () => void, number, number]>([
  ["no agent is open", () => { state.sessions = []; }, 0, 1],
  ["no computer is ready", () => { state.sessions = []; state.bridges = []; }, 0, 0],
  ["the list is not there yet", () => { state.sessions = []; state.listing = "waiting"; }, 0, 0],
  ["an agent is open: its terminal comes first", () => { window.history.replaceState(null, "", "/?session=ordinary"); }, 1, 0],
])("fetches the parts for later a moment after a computer is ready, when %s", async (_, given, terminals, times) => {
  const { bridges } = state; vi.useFakeTimers(); given();
  try {
    dashboard(); await act(() => vi.advanceTimersByTimeAsync(0)); expect(soon).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(10_000)); expect(screen.queryAllByTestId("terminal").filter(shown => shown.textContent)).toHaveLength(terminals); expect(soon).toHaveBeenCalledTimes(times);
  } finally { state.bridges = bridges; vi.useRealTimers(); window.history.replaceState(null, "", "/"); }
});

it("says at the top why Stop, Rerun or a new name did not work, until the person puts it away", () => {
  state.actionError = "“Regular shell” could not be stopped. Not allowed."; dashboard();
  const line = screen.getByRole("alert"); expect(line.textContent).toContain(state.actionError);
  fireEvent.click(within(line).getByRole("button", { name: "Dismiss" })); expect(state.clearActionError).toHaveBeenCalledTimes(1);
});

it("says quietly which worktree stays after Remove and why, and leaves the keyboard where it is", () => {
  const one = { id: "a", name: "alpha work", path: "/repo/.claude/worktrees/alpha", reason: "1 file that git ignores: .env" };
  const before = document.createElement("input"); document.body.append(before); before.focus(); onTestFinished(() => before.remove());
  state.keptWorktrees = [one]; const view = dashboard();
  const line = screen.getByTestId("kept-worktrees"); expect(line.getAttribute("role")).toBe("status"); expect(screen.queryByRole("alert")).toBeNull(); expect(screen.queryByRole("dialog")).toBeNull();
  expect(line.textContent).toBe("“alpha work” was removed. Its worktree stays: /repo/.claude/worktrees/alpha (1 file that git ignores: .env)To remove it all the same: “ftown worktrees remove” with this path, on its computer.Dismiss");
  expect(document.activeElement).toBe(before);
  const button = within(line).getByRole("button", { name: "Dismiss" }); expect(fireEvent.mouseDown(button)).toBe(false);
  fireEvent.click(button); expect(state.forgetKeptWorktrees).toHaveBeenCalledTimes(1);
  view.unmount(); state.keptWorktrees = [one, { ...one, id: "b", name: "beta", path: "/repo/b", reason: "uncommitted changes" }]; dashboard();
  const both = screen.getByTestId("kept-worktrees"); expect(both.textContent).toContain("2 agents were removed. Their worktrees stay:");
  expect(within(both).getAllByRole("listitem").map(item => item.textContent)).toEqual(["“alpha work”: /repo/.claude/worktrees/alpha (1 file that git ignores: .env)", "“beta”: /repo/b (uncommitted changes)"]);
});

it("does not reissue bridge update reads when Dashboard rerenders with a fresh RPC callback", async () => {
  dashboard();
  await waitFor(() => expect(state.rpcCommands.filter(type => type === "get_bridge_update")).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: "Computers" }));
  const computers = within(screen.getByRole("dialog", { name: "Computers" }));
  expect(await computers.findByText("ftown 1.2.0")).toBeTruthy();
  expect(computers.queryByText("1.3.0")).toBeNull();
  await act(async () => { await Promise.resolve(); });
  expect(state.rpcCommands.filter(type => type === "get_bridge_update")).toHaveLength(1);
});

it("shows in Computers what runs there and who needs the user, and opens a session from it", () => {
  state.activity = new Map([["ordinary", { activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: 1 } }]]);
  dashboard();
  fireEvent.click(screen.getByRole("button", { name: "Computers" }));
  const card = within(screen.getByRole("region", { name: "alpha" }));
  // The question and the session that ended with an error.
  expect(card.getByText("3 sessions · 2 need you")).toBeTruthy();
  fireEvent.click(card.getByRole("button", { name: "Show sessions on alpha" }));
  fireEvent.click(card.getByRole("button", { name: /Which port/ }));
  expect(screen.queryByRole("dialog", { name: "Computers" })).toBeNull();
  expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
});

it("returns the focus to the computer's menu button after its security log", () => {
  dashboard();
  fireEvent.click(screen.getByRole("button", { name: "Computers" }));
  const more = screen.getByRole("button", { name: "More actions for alpha" });
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "Security log" }));
  const dialogs = screen.getAllByRole("dialog");
  expect(dialogs).toHaveLength(2);
  fireEvent(dialogs.find(dialog => dialog.getAttribute("aria-label") !== "Computers")!, new Event("cancel", { cancelable: true }));
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(document.activeElement).toBe(more);
});

describe("a computer that is away keeps its name", () => {
  beforeAll(async () => { await loadManagement(); await loadBoard(); }, 60_000);
  const present = state.bridges;
  afterEach(() => { state.bridges = present; });
  const menu = () => { fireEvent.click(screen.getByRole("button", { name: "Computers" })); };
  const updates = (name: string) => { fireEvent.click(screen.getByRole("button", { name: `More actions for ${name}` })); fireEvent.click(screen.getByRole("menuitem", { name: "Updates…" })); };

  it("in the update window that is open while it goes", async () => {
    const { rerender, shown } = dashboard();
    menu(); updates("alpha");
    const text = () => screen.getByRole("dialog", { name: "ftown updates" }).textContent;
    expect(text()).toContain("alpha");
    state.bridges = [];
    await act(async () => { rerender(cloneElement(shown)); });
    expect(text()).toContain("alpha");
    expect(text()).not.toContain("bridge-a");
  });

  it("in the model routing window that is open while it goes", async () => {
    const { rerender, shown } = dashboard();
    menu(); fireEvent.click(screen.getByRole("button", { name: "Models" }));
    const text = () => screen.getByRole("dialog", { name: /routing/i }).textContent;
    expect(text()).toContain("alpha");
    state.bridges = [];
    await act(async () => { rerender(cloneElement(shown)); });
    expect(text()).toContain("alpha");
    expect(text()).not.toContain("bridge-a");
  });

  it("in the Inbox, also when the page is loaded while it is away", () => {
    localStorage.setItem("ftown:computerNumbers:user", JSON.stringify([["bridge-a", "alpha"]]));
    state.bridges = [];
    state.activity = new Map([["ordinary", { activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: 1 } }]]);
    dashboard();
    fireEvent.click(screen.getAllByRole("button", { name: /^Inbox/ })[0]);
    const inbox = document.body.textContent;
    expect(inbox).toContain("Reconnect alpha before replying.");
    expect(inbox).not.toContain("Reconnect bridge-a");
  });
});

it("drops the load of a computer that stops reporting it, and shows it again later", async () => {
  vi.useFakeTimers();
  try {
    state.load = 91;
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: "Computers" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("91% busy")).toBeTruthy();
    state.load = 0;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText("91% busy")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.queryByText("91% busy")).toBeNull();
    expect(screen.getByText("Load unavailable")).toBeTruthy();
    state.load = 12;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText("12%")).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("requests selected terminal usage only while the workspace is displayed", async () => {
  dashboard();
  expect(state.usageTarget).toBeNull();
  fireEvent.click(screen.getByText("Regular shell", { exact: true }));
  await waitFor(() => expect(state.usageTarget).toBe("ordinary"));
  fireEvent.click(screen.getByRole("button", { name: "Inbox, 0 messages" }));
  expect(state.usageTarget).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to workspace" }));
  await waitFor(() => expect(state.usageTarget).toBe("ordinary"));
});

it("shows the selected non-default account in the session header", async () => {
  state.sessions = [session("work-session", "Account worker", { shellType: "codex", account: "coding" })];
  dashboard();
  fireEvent.click(screen.getByText("Account worker", { exact: true }));
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Terminal session header" })).getByLabelText("Account: coding")).toBeTruthy());
  expect(within(document.querySelector("#dashboard-sidebar") as HTMLElement).getByLabelText("Account: coding")).toBeTruthy();
});

it("preserves the controller and forwards later calls through the latest RPC callback", async () => {
  const data = { schema: 1, bridgeId: "a", currentVersion: "1.0.0", latestVersion: "1.1.0", checkedAt: null, availability: "available", canUpdate: true, blockedReason: null, operation: null, manualCommand: "npx ftown@1.1.0 setup" };
  const first = vi.fn().mockResolvedValue({ success: true, data });
  const second = vi.fn().mockResolvedValue({ success: true, data });
  const { result, rerender } = renderHook(({ send }) => useBridgeUpdates(send, ["a"]), { initialProps: { send: first } });
  await waitFor(() => expect(result.current.get("a").status?.currentVersion).toBe("1.0.0"));
  const original = result.current; rerender({ send: second });
  expect(result.current).toBe(original); expect(first).toHaveBeenCalledTimes(1); expect(second).not.toHaveBeenCalled();
  await act(async () => { await result.current.check("a", true); });
  expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
  let resolveMutation!: (value: { success: boolean; data: { code: string } }) => void;
  second.mockImplementationOnce(() => new Promise(resolve => { resolveMutation = resolve; }));
  act(() => { void result.current.update("a"); });
  const operation = result.current.get("a").operation;
  expect(operation).not.toBeNull();
  rerender({ send: first });
  expect(result.current).toBe(original); expect(result.current.get("a").operation).toEqual(operation);
  await act(async () => { resolveMutation({ success: false, data: { code: "permission_denied" } }); await Promise.resolve(); });
});

describe("dashboard after recurring automation retirement", () => {
  it.each([null, "crons", "factory"])("shows all session history with sidebar setting %s", async (storedTab) => {
    if (storedTab) localStorage.setItem("ftown:sidebarTab", storedTab);
    localStorage.setItem("ftown:paths:alpha", '["/projects"]');
    dashboard();

    for (const name of ["Regular shell", "Preserved run", "project-t42-implement"]) {
      expect(await screen.findByRole("button", { name: new RegExp(name) })).toBeTruthy();
    }
    expect(screen.queryByRole("tablist", { name: "Sidebar sections" })).toBeNull();
    expect(screen.queryByTitle("Create a new loop")).toBeNull();
    expect(screen.queryByText("New Factory")).toBeNull();
    expect(localStorage.getItem("ftown:sidebarTab")).toBe(storedTab);
    expect(localStorage.getItem("ftown:paths:alpha")).toBe('["/projects"]');

    fireEvent.click(screen.getByRole("button", { name: /Preserved run/ }));
    await waitFor(() => expect(screen.getByTestId("terminal").textContent).toBe("legacy"));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Relaunch" })).toBeNull();
  });

  it("keeps ordinary session creation, selection and stop controls", async () => {
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: "Create a new session" }));
    expect(screen.getByText("New Session")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(state.stopSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(state.stopSession).toHaveBeenCalledWith("ordinary");
  });

  it("asks before the row menu stops or removes a session, and does nothing on no", async () => {
    dashboard();
    const choose = async (item: string) => {
      fireEvent.contextMenu(await screen.findByRole("button", { name: /Regular shell/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: item }));
    };
    await choose("Stop");
    fireEvent.click(within(screen.getByRole("dialog", { name: "Stop “Regular shell”?" })).getByRole("button", { name: "Keep running" }));
    expect(screen.queryByRole("dialog", { name: /Regular shell/ })).toBeNull();
    expect(state.stopSession).not.toHaveBeenCalled();
    await choose("Remove");
    expect(state.removeSession).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Remove “Regular shell”?" })).getByRole("button", { name: "Remove session" }));
    expect(state.removeSession).toHaveBeenCalledWith("ordinary", undefined, expect.any(Boolean));
  });

  it("removing a session here takes its begun message along, no other one's", async () => {
    const { client } = dashboard(), kept = new BegunReplies(client, "user", new Map());
    for (const sessionId of ["ordinary", "worker"]) kept.writeMessage({ bridgeId: "bridge-a", sessionId }, { text: `for ${sessionId}`, sent: null });
    fireEvent.contextMenu(await screen.findByRole("button", { name: /Regular shell/ })); fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    expect(kept.readMessage({ bridgeId: "bridge-a", sessionId: "ordinary" })).not.toBeNull();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Remove “Regular shell”?" })).getByRole("button", { name: "Remove session" }));
    expect(["ordinary", "worker"].map(sessionId => kept.readMessage({ bridgeId: "bridge-a", sessionId })?.text)).toEqual([undefined, "for worker"]);
  });

  it("closes the stop question when the session ends by itself", async () => {
    dashboard();
    fireEvent.contextMenu(await screen.findByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop" }));
    expect(screen.getByRole("dialog", { name: "Stop “Regular shell”?" })).toBeTruthy();
    state.sessions = state.sessions.map(row => row.id === "ordinary" ? { ...row, status: "completed" as const } : row);
    // Any dashboard render picks up the new list, as a session update does.
    fireEvent.click(screen.getByRole("button", { name: "Create a new session" }));
    expect(screen.queryByRole("dialog", { name: /Regular shell/ })).toBeNull();
    expect(state.stopSession).not.toHaveBeenCalled();
  });
});

describe("bridge connection command", () => {
  const setupCommand = () => buildBridgeCommand({ apiUrl: window.location.origin });
  const startCommand = () => buildBridgeStartCommand({ apiUrl: window.location.origin });
  const openPanel = () => fireEvent.click(screen.getByRole("button", { name: "Connect a computer" }));

  it("shows the setup and start commands as separate code blocks", () => {
    dashboard();
    openPanel();
    const setup = screen.getByText(setupCommand());
    const start = screen.getByText(startCommand());
    expect(setup.tagName).toBe("CODE");
    expect(start.tagName).toBe("CODE");
    expect(setup.textContent).toBe(setupCommand());
    expect(start.textContent).toBe(startCommand());
    expect(setup).not.toBe(start);
  });
  it("labels both steps, the npx hint and the approval footer", () => {
    dashboard();
    openPanel();
    expect(screen.getByText("Connect a computer:")).toBeTruthy();
    expect(screen.getByText("1. First time on this computer — install and start")).toBeTruthy();
    expect(screen.getByText("Setup copies ftown into ~/.ftown and adds the ftown command to your PATH.")).toBeTruthy();
    expect(screen.getByText("2. Every start after that")).toBeTruthy();
    expect(screen.getByText("Use this instead of npx — the installed copy is what lets ftown install updates from this dashboard. Open a new terminal if ftown isn't found.")).toBeTruthy();
    expect(screen.getByText(/After the first start, approve the computer here:/)).toBeTruthy();
    expect(screen.queryByText(/Run this on the machine/)).toBeNull();
    expect(screen.getByRole("link", { name: "Approve a device" }).getAttribute("href")).toBe("/pair");
  });
  it("copies exactly the setup command and marks only that button copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    dashboard();
    openPanel();
    fireEvent.click(screen.getByRole("button", { name: "Copy setup command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(setupCommand()));
    expect(writeText).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy setup command" }).textContent).toBe("✓ Copied"));
    expect(screen.getByRole("button", { name: "Copy start command" }).textContent).toBe("Copy");
  });
  it("copies exactly the start command and marks only that button copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    dashboard();
    openPanel();
    fireEvent.click(screen.getByRole("button", { name: "Copy start command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(startCommand()));
    expect(writeText).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy start command" }).textContent).toBe("✓ Copied"));
    expect(screen.getByRole("button", { name: "Copy setup command" }).textContent).toBe("Copy");
  });
  it("keeps the latest copied state when an earlier reset timer is pending", async () => {
    vi.useFakeTimers();
    try {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      dashboard();
      openPanel();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy setup command" })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy start command" })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.getByRole("button", { name: "Copy start command" }).textContent).toBe("✓ Copied");
      expect(screen.getByRole("button", { name: "Copy setup command" }).textContent).toBe("Copy");
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(screen.getByRole("button", { name: "Copy start command" }).textContent).toBe("Copy");
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    { button: "Copy setup command", expected: () => buildBridgeCommand({ apiUrl: window.location.origin }) },
    { button: "Copy start command", expected: () => buildBridgeStartCommand({ apiUrl: window.location.origin }) },
  ])("preserves clipboard fallback for $button with the displayed command", async ({ button, expected }) => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("blocked")) } });
    const copy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: copy });
    let copied = "";
    copy.mockImplementation(() => { copied = document.querySelector("textarea")?.value ?? ""; return true; });
    dashboard();
    openPanel();
    const command = screen.getByText(expected()).textContent;
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith("copy"));
    expect(copied).toBe(command); expect(document.querySelector("textarea")).toBeNull();
  });
});

describe("new-session navigation", () => {
  it.each([
    { desktop: true, local: false }, { desktop: false, local: false },
    { desktop: true, local: true }, { desktop: false, local: true },
  ])("opens the exact create result (desktop=$desktop, local=$local) without a sidebar click", async ({ desktop, local }) => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const created = session("created-id", "New session");
    // Both rows are already available: delayed publication cannot explain a failure.
    state.sessions.push(created, session("unrelated-later-id", "Another new session"));
    state.createSession.mockResolvedValue(created);
    dashboard(local);
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create a new session" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit new session" }));
    await waitFor(() => expect(screen.getByTestId("terminal").textContent).toBe("created-id"));
    expect(screen.getByRole("tab", { name: "Terminal" }).classList.contains("mobile-tab-active")).toBe(true);
    expect(screen.getByRole("button", { name: /Regular shell/ })).toBeTruthy();
    expect(state.clearSessionAttention).not.toHaveBeenCalled();
  });

  it("keeps the selected session and mobile workspace when creation fails", async () => {
    state.createSession.mockRejectedValue(new Error("Create rejected"));
    dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create a new session" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit new session" }));
    await waitFor(() => expect(state.createSession).toHaveBeenCalled());
    expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
    expect(screen.getByRole("tab", { name: /^Workspace/ }).classList.contains("mobile-tab-active")).toBe(true);
    expect(screen.getByText("New Session")).toBeTruthy();
    expect(state.clearSessionAttention).not.toHaveBeenCalled();
  });
});

describe("handoff navigation", () => {
  it("opens the handed-off session on the phone terminal and shows its row again from Workspace", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const blocked = session("blocked", "Quota child", {
      block: { reason: "usage_limit", screenTail: "Usage limit reached", detectedAt: "2026-11-15T17:00:00Z", transitionKey: "usage_limit||running" },
    });
    const created = session("handed", "Quota child handoff");
    state.sessions = [blocked, created];
    state.handoffSession.mockResolvedValue(created);
    dashboard();

    const row = (await screen.findByText("Quota child", { exact: true })).closest("[data-session-row]") as HTMLElement;
    expect(row).not.toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hand off" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Hand off session" })).getByRole("button", { name: "Hand off" }));

    await waitFor(() => expect(screen.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("region", { name: "Session workspace: Quota child handoff" })).toBeTruthy();
    const sidebar = document.getElementById("dashboard-sidebar");
    expect(sidebar?.className.split(/\s+/)).toContain("hidden");
    expect(within(sidebar as HTMLElement).getByRole("button", { name: /Quota child handoff/, hidden: true })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    expect(screen.getByRole("tab", { name: "Workspace" }).getAttribute("aria-selected")).toBe("true");
    expect(sidebar?.className.split(/\s+/)).toContain("flex");
    expect(sidebar?.className.split(/\s+/)).not.toContain("hidden");
    expect(within(sidebar as HTMLElement).getByRole("button", { name: /Quota child handoff/ })).toBeTruthy();
  });
});

describe("full-page inbox navigation", () => {
  it.each([true, false])("preserves the mounted workspace and restores focus on back (desktop=%s)", async desktop => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const { container } = dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    const terminal = screen.getByTestId("terminal");
    if (!desktop) fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    const trigger = screen.getByRole("button", { name: "Inbox, 0 messages" });
    trigger.focus(); fireEvent.click(trigger);
    expect(screen.getByRole("heading", { name: "Inbox" })).toBe(document.activeElement);
    expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull();
    expect(container.querySelector('[data-testid="terminal"]')).toBe(terminal);
    expect(terminal.closest('[aria-hidden="true"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to workspace" }));
    expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(container.querySelector('[data-testid="terminal"]')).toBe(terminal);
    if (!desktop) expect(screen.getByRole("tab", { name: /^Workspace/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("attention navigation preserves the request", () => {
  it.each([true, false])("keeps notices when selecting sessions and only dismisses explicitly (desktop=%s)", async desktop => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const { container } = dashboard();
    const original = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-session-select]')).find(row => row.textContent?.includes("Regular shell"))!;
    fireEvent.click(original);
    const notice = { type: "agent_needs_input" as const, title: "Review requested", message: "Inspect the result before continuing", receivedAt: 10 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    for (let i = 0; i < 2; i++) {
      fireEvent.click(original); expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
      fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
      fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
      expect(within(screen.getByRole("region", { name: "Inbox" })).getByText("Inspect the result before continuing")).toBeTruthy();
      expect(state.clearSessionAttention).not.toHaveBeenCalled();
      const openSession = within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Open session" }); openSession.focus(); expect(document.activeElement).toBe(openSession);
      fireEvent.click(openSession);
      expect(screen.getByRole("region", { name: "Session workspace: Regular shell" })).toBe(document.activeElement);
      expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
      fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(state.clearSessionAttention).toHaveBeenCalledExactlyOnceWith("ordinary", notice));
  });
});


describe("inbox document title", () => {
  it("prefixes the title with the waiting count and restores it at zero", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    document.title = "ftown base";
    dashboard();
    expect(document.title).toBe("ftown base");
    const notice = { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    await waitFor(() => expect(document.title).toBe("(1) ftown base"));
    state.activity = new Map();
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(document.title).toBe("ftown base"));
  });
  it("derives the base by stripping the prefix so a later title change is kept", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    document.title = "ftown base";
    dashboard();
    expect(document.title).toBe("ftown base");
    const notice1 = { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice1 }]]);
    fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    await waitFor(() => expect(document.title).toBe("(1) ftown base"));
    document.title = "ftown new";
    const notice2 = { ...notice1, title: "Review 2", receivedAt: 11 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice2 }], ["worker", { activity: "idle", attention: notice2 }]]);
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    await waitFor(() => expect(document.title).toBe("(2) ftown new"));
  });
  it("does not count parent-routed non-escalated items toward the waiting prefix", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    document.title = "ftown base";
    state.sessions = [session("ordinary", "Regular shell"), session("boss", "Boss"), session("child", "Worker", { parentSessionId: "boss" })];
    dashboard();
    expect(document.title).toBe("ftown base");
    const ordinary = { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10 };
    const withParent = { type: "agent_needs_input" as const, title: "Question", message: "Ask", receivedAt: 11, route: "parent" as const, routedTo: "boss" };
    state.activity = new Map([["ordinary", { activity: "idle", attention: ordinary }], ["child", { activity: "idle", attention: withParent }]]);
    fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    await waitFor(() => expect(document.title).toBe("(1) ftown base"));
    // Once the parent escalates, the item counts again.
    state.activity = new Map([["child", { activity: "idle", attention: { ...withParent, escalatedAt: "2026-11-13T00:00:00.000Z", escalationNote: "Parent is gone" } }]]);
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    await waitFor(() => expect(document.title).toBe("(1) ftown base"));
  });
});

const childPrompt = { channel: "mail" as const, questions: [{ question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }], multiSelect: false, allowText: false }] };

describe("coordinator attention", () => {
  beforeAll(async () => { await import("@/components/map"); }, 60_000);
  const childNotice = { type: "agent_needs_input" as const, title: "Database", message: "Which database?", receivedAt: 10, attentionId: "att-child", attentionSequence: 1, route: "parent" as const, routedTo: "boss", prompt: childPrompt };

  function bossSessions() {
    state.sessions = [session("boss", "Boss"), session("child", "Worker", { parentSessionId: "boss" })];
    state.activity = new Map([["child", { activity: "idle", attention: childNotice }]]);
    state.boardSnapshot = {
      board: {
        rootId: "boss",
        cards: [{
          sessionId: "child", name: "Worker", stale: false, declared: null,
          derived: { status: "running", activity: "idle", openAttention: 1, unreadMail: 0, previews: [] },
        }],
      },
      events: [],
      attention: [{ sessionId: "child", event: { id: "att-child", title: "Database", message: "Which database?", type: "agent_needs_input", route: "parent", routedTo: "boss", createdAt: "2026-11-15T00:00:00.000Z", prompt: childPrompt } }],
    };
  }

  afterEach(() => { window.history.replaceState(null, "", "/dashboard"); });

  const childPane = () => screen.queryByRole("region", { name: "Request from Worker" });
  const overview = () => screen.queryByRole("region", { name: "Overview: Boss" });
  const openOverview = (layout: Layout) => {
    enter(/Boss/);
    if (layout === "mobile") fireEvent.click(phoneTab("Overview"));
  };
  /** The question as the bridge stores it after the manager passed it on; `live` makes it the child's inbox item too. */
  function escalated(live = true) {
    bossSessions();
    const notice = { ...childNotice, escalatedAt: "2026-11-15T00:01:00.000Z", receivedAt: Date.parse("2026-11-15T00:00:00.000Z") };
    state.activity = live ? new Map([["child", { activity: "idle" as const, attention: notice }]]) : new Map();
    (state.boardSnapshot as { attention: Array<{ event: object }> }).attention[0]!.event = { ...(state.boardSnapshot as { attention: Array<{ event: object }> }).attention[0]!.event, escalatedAt: notice.escalatedAt };
    return notice;
  }

  it("the map's bar on a phone says that a worker's question waits, and not that it is a preview", async () => {
    useLayout("mobile"); bossSessions(); localStorage.setItem("ftown:map2:user", "true");
    mountDashboard(); fireEvent.click(await screen.findByRole("button", { name: /^Boss, / }, { timeout: 10_000 }));
    const views = () => within(screen.getByTestId("terminal-header")).getAllByRole("tab").map(tab => `${tab.getAttribute("aria-label")}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`), press = (name: string) => fireEvent.click(within(screen.getByTestId("terminal-header")).getByRole("tab", { name }));
    expect(views()).toEqual(["Overview", "Terminal*"]); press("Overview");
    await waitFor(() => expect(overview()).toBeTruthy());
    fireEvent.click(within(overview()!).getByRole("button", { name: /Worker/ })); fireEvent.click(within(overview()!).getByRole("button", { name: /Database · with Boss/ }));
    expect(views()).toEqual(["Waiting*", "Overview", "Terminal"]); expect(childPane()).toBeTruthy();
    press("Terminal"); expect(views()).toEqual(["Waiting, 1", "Overview", "Terminal*"]); press("Waiting, 1"); expect(views()).toEqual(["Waiting*", "Overview", "Terminal"]); expect(childPane()).toBeTruthy();
  });
  it.each(layouts)("opens a question waiting with the manager from the child row and answers it in the side pane (%s)", async layout => {
    useLayout(layout);
    bossSessions();
    const { refresh } = mountDashboard();
    openOverview(layout);
    await waitFor(() => expect(overview()).toBeTruthy());
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    fireEvent.click(within(overview()!).getByRole("button", { name: /Worker/ }));
    fireEvent.click(within(overview()!).getByRole("button", { name: /Database · with Boss/ }));
    expect(new URLSearchParams(window.location.search).get("attention")).toBe("att-child");
    expect(new URLSearchParams(window.location.search).get("session")).toBe("boss");
    if (layout === "mobile") expect(selectedPhoneTab()).toEqual(["Waiting"]);
    if (layout === "compact") expect(selectedCompactTab()).toEqual(["Waiting"]);
    fireEvent.click(within(childPane()!).getByLabelText("SQLite"));
    fireEvent.click(within(childPane()!).getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(state.answerSessionAttention).toHaveBeenCalledExactlyOnceWith("child", childNotice, [{ selected: [1] }]));
    expect(state.answerAttentionItem).not.toHaveBeenCalled();
    await waitFor(() => expect(childPane()).toBeNull());
    state.activity = new Map();
    await refresh();
    expect(within(overview()!).getByRole("status").textContent).toBe("Answer delivered to Worker.");
    if (layout === "mobile") expect(selectedPhoneTab()).toEqual(["Overview"]);
    expect(window.location.search).toBe("");
  });

  it.each(layouts)("answers and dismisses an item that is not the child's live one by its id (%s)", async layout => {
    useLayout(layout);
    escalated(false);
    mountDashboard();
    openOverview(layout);
    fireEvent.click(await screen.findByRole("button", { name: "Answer Worker" }));
    state.dismissAttentionItem.mockRejectedValueOnce(new Error("Bridge refused the dismiss"));
    fireEvent.click(within(childPane()!).getByRole("button", { name: "Dismiss" }));
    expect((await within(childPane()!).findByRole("alert")).textContent).toBe("Bridge refused the dismiss");
    expect(state.dismissAttentionItem).toHaveBeenCalledExactlyOnceWith("child", "att-child");
    expect(state.clearSessionAttention).not.toHaveBeenCalled();
    state.answerAttentionItem.mockResolvedValueOnce({ ok: true, delivery: "failed" });
    fireEvent.click(within(childPane()!).getByLabelText("SQLite"));
    fireEvent.click(within(childPane()!).getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(state.answerAttentionItem).toHaveBeenCalledExactlyOnceWith("child", expect.objectContaining({ attentionId: "att-child" }), [{ selected: [1] }]));
    expect(state.answerSessionAttention).not.toHaveBeenCalled();
    expect((await within(await screen.findByRole("region", { name: "Overview: Boss" })).findByRole("status")).textContent).toMatch(/^Answer saved, but/);
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it.each(layouts)("Close and Escape return to the Overview button that opened the item (%s)", async layout => {
    useLayout(layout);
    escalated();
    mountDashboard();
    openOverview(layout);
    const answer = () => screen.getByRole("button", { name: "Answer Worker" });
    fireEvent.click(answer());
    expect(document.activeElement).toBe(childPane());
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    expect(document.activeElement).toBe(answer());
    fireEvent.click(answer());
    fireEvent.keyDown(within(childPane()!).getByLabelText("SQLite"), { key: "Escape" });
    expect(document.activeElement).toBe(answer());
    expect(state.terminalFocus).not.toHaveBeenCalled();
    if (layout === "mobile") { expect(selectedPhoneTab()).toEqual(["Overview"]); expect(phoneTabNames()).toEqual(["Workspace", "Overview", "Terminal"]); }
  });

  it.each(layouts.flatMap(layout => [true, false].map(live => ({ layout, live }))))("a deep link selects the manager and opens the child item in the side pane ($layout, live=$live)", async ({ layout, live }) => {
    useLayout(layout);
    window.history.replaceState(null, "", "/dashboard?session=child&attention=att-child");
    escalated(live);
    mountDashboard();
    await waitFor(() => expect(childPane()).toBeTruthy());
    expect(within(childPane()!).getByRole("button", { name: "Send answer" })).toBeTruthy();
    expect(screen.getByTestId("terminal").textContent).toBe("boss");
    if (layout === "mobile") expect(selectedPhoneTab()).toEqual(["Waiting"]);
    expect(window.location.search).toBe("?session=boss&attention=att-child");
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    expect(document.activeElement?.getAttribute("data-overview-row")).toBe("child");
    expect(window.location.search).toBe("");
  });

  it.each(layouts)("a notification click opens the child item, also when it is already open behind the manager's own item (%s)", async layout => {
    useLayout(layout);
    const listeners = new Set<(event: MessageEvent) => void>();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener), removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener) } });
    try {
      const notice = escalated();
      state.activity = new Map([["child", { activity: "idle", attention: notice }], ["boss", { activity: "idle", attention: question("own") }]]);
      mountDashboard();
      const notify = () => act(async () => { for (const listener of [...listeners]) listener({ data: { type: "ftown-open-session", sessionId: "child", attentionId: "att-child" } } as MessageEvent); });
      await notify();
      expect(childPane()).toBeTruthy();
      fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "Waiting for you" }));
      expect(childPane()).toBeNull();
      expect(within(pane()!).getByText("Question own")).toBeTruthy();
      await notify();
      expect(childPane()).toBeTruthy();
      if (layout !== "wide") {
        if (layout === "mobile") fireEvent.click(phoneTab("Terminal"));
        else fireEvent.click(within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Terminal" }));
        expect(childPane()).toBeNull();
        await notify();
        expect(childPane()).toBeTruthy();
      }
    } finally { Reflect.deleteProperty(navigator, "serviceWorker"); }
  });

  describe("a link whose item loads late", () => {
    const link = (session: string) => window.history.replaceState(null, "", `/dashboard?session=${session}&attention=att-child`);
    /** The board and the live notices without the item; `arrive` adds it. */
    function withoutItem() {
      const notice = escalated();
      const board = state.boardSnapshot;
      state.activity = new Map();
      state.boardSnapshot = { ...(board as object), attention: [] } as typeof board;
      return () => { state.boardSnapshot = board; state.activity = new Map([["child", { activity: "idle", attention: notice }]]); };
    }

    it("phone: opens it although the app itself fell back to the Terminal when the child left the list for a moment", async () => {
      useLayout("mobile");
      link("child");
      const arrive = withoutItem();
      const { refresh } = mountDashboard();
      await waitFor(() => expect(selectedPhoneTab()).toEqual(["Overview"]));
      const sessions = state.sessions;
      state.sessions = sessions.filter(item => item.id !== "child");
      await refresh();
      expect(selectedPhoneTab()).toEqual(["Terminal"]);
      state.sessions = sessions;
      arrive();
      await refresh();
      expect(childPane()).toBeTruthy();
      expect(selectedPhoneTab()).toEqual(["Waiting"]);
    });

    it("phone: only offers it after the owner tapped Terminal, and opens it once they are back on the Overview", async () => {
      useLayout("mobile");
      link("child");
      const arrive = withoutItem();
      const { refresh } = mountDashboard();
      await waitFor(() => expect(selectedPhoneTab()).toEqual(["Overview"]));
      fireEvent.click(phoneTab("Terminal"));
      arrive();
      await refresh();
      expect(selectedPhoneTab()).toEqual(["Terminal"]);
      expect(childPane()).toBeNull();
      fireEvent.click(phoneTab("Waiting"));
      expect(childPane()).toBeTruthy();
    });

    it("phone: going back to the Overview before it loads takes the choice of the Terminal back", async () => {
      useLayout("mobile");
      link("child");
      const arrive = withoutItem();
      const { refresh } = mountDashboard();
      await waitFor(() => expect(selectedPhoneTab()).toEqual(["Overview"]));
      fireEvent.click(phoneTab("Terminal"));
      fireEvent.click(phoneTab("Overview"));
      arrive();
      await refresh();
      expect(childPane()).toBeTruthy();
    });

    it.each(layouts)("opens it when the link named the manager before any child was listed (%s)", async layout => {
      useLayout(layout);
      link("boss");
      const arrive = withoutItem();
      const sessions = state.sessions;
      state.sessions = sessions.filter(item => item.id !== "child");
      const { refresh } = mountDashboard();
      await waitFor(() => expect(screen.getByTestId("terminal").textContent).toBe("boss"));
      state.sessions = sessions;
      await refresh();
      arrive();
      await refresh();
      expect(childPane()).toBeTruthy();
      expect(window.location.search).toBe("?session=boss&attention=att-child");
    });

    it("phone: a notification without a loaded item stays on the preview of a session without children", async () => {
      useLayout("mobile");
      withoutItem();
      state.sessions = state.sessions.filter(item => item.id === "boss").map(item => ({ ...item, preview: demoPreview }));
      const listeners = new Set<(event: MessageEvent) => void>();
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener), removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener) } });
      try {
        mountDashboard();
        enter(/Boss/);
        fireEvent.click(phoneTab("Preview"));
        await act(async () => { for (const listener of [...listeners]) listener({ data: { type: "ftown-open-session", sessionId: "boss", attentionId: "att-child" } } as MessageEvent); });
        expect(selectedPhoneTab()).toEqual(["Preview"]);
        // The item may be answered long ago: a reload must not jump back to this session.
        expect(window.location.search).toBe("");
      } finally { Reflect.deleteProperty(navigator, "serviceWorker"); }
    });

    it("only offers it after the owner opened the PR review from the header", async () => {
      useLayout("wide");
      link("child");
      const arrive = withoutItem();
      state.sessions = state.sessions.map(item => item.id === "boss" ? { ...item, pullRequestUrl: "https://github.com/fmktech/ftown/pull/1" } : item);
      const { refresh } = mountDashboard();
      await waitFor(() => expect(screen.getByTestId("terminal").textContent).toBe("boss"));
      fireEvent.click(within(screen.getByRole("region", { name: "Terminal session header" })).getByRole("button", { name: "Review pull request" }));
      arrive();
      await refresh();
      expect(childPane()).toBeNull();
      expect(within(screen.getByRole("tablist", { name: "Auxiliary view" })).getByRole("tab", { name: "PR review" }).getAttribute("aria-selected")).toBe("true");
      expect(within(screen.getByRole("tablist", { name: "Auxiliary view" })).getByRole("tab", { name: "Waiting" })).toBeTruthy();
    });

    it("forgets the link when the item turns out to be the session's own", async () => {
      useLayout("wide");
      window.history.replaceState(null, "", "/dashboard?session=boss&attention=att-own");
      withoutItem();
      const { refresh } = mountDashboard();
      await waitFor(() => expect(screen.getByTestId("terminal").textContent).toBe("boss"));
      state.activity = new Map([["boss", { activity: "idle", attention: { ...question("own"), attentionId: "att-own" } }]]);
      await refresh();
      expect(within(pane()!).getByText("Question own")).toBeTruthy();
      expect(window.location.search).toBe("");
    });
  });

  describe("the Overview beside the terminal can be closed", () => {
    const column = () => document.querySelector(".session-aux-pane:not([hidden])"), offer = () => screen.queryByRole("button", { name: /^Overview(,|$)/ });
    const close = () => fireEvent.click(screen.getByRole("button", { name: "Close Overview" })), full = () => { expect(column()).toBeNull(); expect(screen.queryByRole("separator", { name: "Resize terminal and preview" })).toBeNull(); expect(terminalPane().style.flex).toBe(""); };
    const boards = () => state.rpcCommands.filter(type => type === "get_session_board").length;
    const boss = (more: Partial<Session> = {}) => { state.sessions = state.sessions.map(item => item.id === "boss" ? { ...item, ...more } : item); };
    beforeAll(async () => { await loadManagement(); await loadBoard(); }, 60_000);
    beforeEach(() => { useLayout("wide"); escalated(); });

    it("gives the terminal its room and the keyboard, and the button in the header brings the Overview back with the keyboard", async () => {
      mountDashboard(); enter(/Boss/);
      expect(overview()).toBeTruthy(); expect(offer()).toBeNull();
      close(); full(); expect(overview()).toBeNull(); expect(state.terminalFocus).toHaveBeenCalledOnce();
      expect(offer()!.getAttribute("aria-label")).toBe("Overview, 1 open request");
      fireEvent.click(offer()!);
      expect(overview()).toBeTruthy(); expect(offer()).toBeNull(); expect(state.terminalFocus).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(screen.getByRole("tabpanel", { name: "Overview" }));
    });

    it("stays closed for every manager and after a reload, and is open when the storage holds something else", async () => {
      const two = () => { state.sessions = [...state.sessions, session("chief", "Chief"), session("helper", "Helper", { parentSessionId: "chief" })]; };
      two(); mountDashboard(); enter(/Boss/); close(); enter(/Chief/); full(); expect(offer()).toBeTruthy();
      cleanup(); mountDashboard(); enter(/Chief/); full();
      for (const stored of ["", "{", "1", "[]"]) { cleanup(); localStorage.setItem("ftown:overviewClosed", stored); mountDashboard(); enter(/Chief/); expect(screen.getByRole("region", { name: "Overview: Chief" })).toBeTruthy(); }
    });

    it("works without a storage", () => {
      const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); }), get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(key => { if (key === "ftown:map2:user") return "false"; throw new Error("blocked"); });
      try { mountDashboard(); enter(/Boss/); expect(overview()).toBeTruthy(); close(); full(); fireEvent.click(offer()!); expect(overview()).toBeTruthy(); } finally { set.mockRestore(); get.mockRestore(); }
    });

    it("takes only its own tab away; when the last of the others is closed the terminal has all the room", () => {
      boss({ preview: demoPreview, pullRequestUrl: "https://github.com/fmktech/ftown/pull/1" });
      mountDashboard(); enter(/Boss/);
      fireEvent.click(headerAction("Review pull request")!);
      const tabs = () => within(screen.getByRole("tablist", { name: "Auxiliary view" })), names = () => tabs().getAllByRole("tab").map(tab => tab.textContent);
      expect(names()).toEqual(["Overview", "Preview", "PR review"]); expect(screen.queryByRole("button", { name: "Close Overview" })).toBeNull();
      fireEvent.click(tabs().getByRole("tab", { name: "Overview" })); close();
      expect(names()).toEqual(["Preview", "PR review"]); expect(screen.getByRole("tabpanel", { name: "Session preview" })).toBeTruthy();
      fireEvent.click(tabs().getByRole("tab", { name: "PR review" })); fireEvent.click(screen.getByRole("button", { name: "Close PR review" }));
      expect(screen.getByRole("region", { name: "Session preview" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Close preview" })); full(); expect(offer()).toBeTruthy();
    });

    it("nothing that arrives from the agents below opens it: the number changes, and a mark says that one is blocked", async () => {
      state.activity = new Map(); const { refresh } = mountDashboard(); enter(/Boss/); close();
      expect(offer()!.getAttribute("aria-label")).toBe("Overview"); const terminal = screen.getByTestId("terminal"); terminal.focus();
      escalated(); await refresh(); full(); expect(offer()!.getAttribute("aria-label")).toBe("Overview, 1 open request"); expect(offer()!.querySelector("b")!.textContent).toBe("1");
      state.sessions = state.sessions.map(item => item.id === "child" ? { ...item, card: { state: "blocked", headline: "Stuck", updatedAt: "2026-11-15T00:00:00Z" } as Session["card"] } : item); await refresh();
      expect(offer()!.getAttribute("aria-label")).toBe("Overview, 1 open request, an agent is blocked"); expect(offer()!.querySelector("i")).toBeTruthy();
      expect(document.activeElement).toBe(terminal); full();
      // With its manager it is no matter for the person.
      bossSessions(); await refresh(); expect(offer()!.getAttribute("aria-label")).toBe("Overview");
    });

    it.each(["preview", "question"] as const)("a %s of the manager itself opens beside the terminal: only its own tab, without the keyboard, and closing it gives the full terminal", async what => {
      state.activity = new Map(); const { refresh } = mountDashboard(); enter(/Boss/); close();
      const terminal = screen.getByTestId("terminal"); terminal.focus(); state.terminalFocus.mockClear();
      if (what === "preview") boss({ preview: demoPreview }); else waiting({ boss: question("own") });
      await refresh();
      expect(what === "preview" ? screen.getByRole("region", { name: "Session preview" }) : pane()).toBeTruthy(); expect(column()).toBeTruthy();
      expect(screen.queryByRole("tablist", { name: "Auxiliary view" })).toBeNull(); expect(overview()).toBeNull(); expect(screen.queryByRole("button", { name: "Close Overview" })).toBeNull();
      expect(document.activeElement).toBe(terminal); expect(state.terminalFocus).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: what === "preview" ? "Close preview" : "Close waiting" }));
      full(); expect(overview()).toBeNull(); expect(offer()).toBeTruthy(); expect(localStorage.getItem("ftown:overviewClosed")).toBe("true");
    });

    it.each([true, false])("a link still opens its item, and the closed state is back when it is answered (known at once: %s)", async live => {
      localStorage.setItem("ftown:overviewClosed", "true"); window.history.replaceState(null, "", "/dashboard?session=child&attention=att-child");
      escalated(live); const { refresh } = mountDashboard();
      await waitFor(() => expect(childPane()).toBeTruthy()); expect(screen.queryByRole("tablist", { name: "Auxiliary view" })).toBeNull(); state.terminalFocus.mockClear();
      fireEvent.click(within(childPane()!).getByLabelText("SQLite")); const send = within(childPane()!).getByRole("button", { name: "Send answer" }); send.focus(); fireEvent.click(send);
      await waitFor(() => expect(childPane()).toBeNull());
      state.activity = new Map(); await refresh(); full();
      const said = () => document.querySelector(".overview-said")!; expect(said().textContent).toBe("Answer delivered to Worker."); expect(said().getAttribute("role")).toBe("status");
      expect(state.terminalFocus).toHaveBeenCalled(); expect(window.location.search).toBe("");
    });

    const linked = async () => { localStorage.setItem("ftown:overviewClosed", "true"); window.history.replaceState(null, "", "/dashboard?session=child&attention=att-child"); const page = mountDashboard(); await waitFor(() => expect(childPane()).toBeTruthy()); state.terminalFocus.mockClear(); return page; };
    const answer = () => act(async () => { const send = within(childPane()!).getByRole("button", { name: "Send answer" }); fireEvent.click(within(childPane()!).getByLabelText("SQLite")); send.focus(); fireEvent.click(send); });

    it.each([["waiter", "Answer delivered to Worker.", false], ["failed", "Answer saved, but mail delivery failed. The agent can read it with ftown sessions attention-status.", true]] as const)("an answer that was only saved is said as a warning (%s)", async (delivery, words, warn) => {
      state.answerSessionAttention.mockResolvedValue({ ok: true, delivery }); await linked(); await answer(); await waitFor(() => expect(childPane()).toBeNull());
      const said = document.querySelector(".overview-said")!; expect(said.textContent).toBe(words); expect(said.hasAttribute("data-warn")).toBe(warn);
    });

    it("what became of an answer is not said beside another manager", async () => {
      state.sessions = [...state.sessions, session("chief", "Chief"), session("helper", "Helper", { parentSessionId: "chief" })];
      await linked(); await answer(); const said = () => document.querySelector(".overview-said")!.textContent; await waitFor(() => expect(said()).toBe("Answer delivered to Worker."));
      enter(/Chief/); expect(offer()).toBeTruthy(); expect(said()).toBe(""); enter(/Boss/); expect(said()).toBe("Answer delivered to Worker.");
    });

    it.each(["dismissed", "replied to"])("the keyboard goes to the terminal when an item is %s, and not when that fails", async how => {
      if (how === "replied to") { const { prompt: _prompt, ...plain } = escalated(); state.activity = new Map([["child", { activity: "idle", attention: plain }]]); state.boardSnapshot = { ...(state.boardSnapshot as object), attention: [] } as typeof state.boardSnapshot; }
      const { refresh } = await linked(), pane = () => within(childPane()!);
      const go = () => act(async () => { if (how === "replied to") fireEvent.change(pane().getByLabelText("Reply to Worker"), { target: { value: "Take SQLite" } }); const button = pane().getByRole("button", { name: how === "dismissed" ? "Dismiss" : "Send reply" }); button.focus(); fireEvent.click(button); });
      if (how === "dismissed") state.clearSessionAttention.mockRejectedValueOnce(new Error("Refused")); else state.replyRefused = true;
      await go(); expect(childPane()).toBeTruthy(); expect(state.terminalFocus).not.toHaveBeenCalled(); state.replyRefused = false;
      await go(); state.activity = new Map(); await refresh(); await waitFor(() => expect(childPane()).toBeNull()); full(); expect(state.terminalFocus).toHaveBeenCalled();
    });

    it.each([true, false])("after an own answer the keyboard stays where the person has put it meanwhile (put elsewhere: %s)", async elsewhere => {
      let arrive!: (result: { ok: true; delivery: "waiter" }) => void; state.answerSessionAttention.mockReturnValueOnce(new Promise(resolve => { arrive = resolve; }));
      await linked(); await answer(); expect(childPane()).toBeTruthy(); expect(state.answerSessionAttention).toHaveBeenCalledTimes(1);
      const other = document.querySelector<HTMLElement>("#dashboard-sidebar button[data-session-select]")!; if (elsewhere) { act(() => other.focus()); expect(document.activeElement).toBe(other); }
      await act(async () => arrive({ ok: true, delivery: "waiter" })); await waitFor(() => expect(childPane()).toBeNull()); full();
      if (elsewhere) { expect(state.terminalFocus).not.toHaveBeenCalled(); expect(document.activeElement).toBe(other); } else expect(state.terminalFocus).toHaveBeenCalled();
    });

    it("the button brings the Overview in front of the other tabs", () => {
      localStorage.setItem("ftown:overviewClosed", "true"); boss({ preview: demoPreview, pullRequestUrl: "https://github.com/fmktech/ftown/pull/1" }); mountDashboard(); enter(/Boss/); fireEvent.click(headerAction("Review pull request")!);
      expect(overview()).toBeNull(); fireEvent.click(offer()!); expect(overview()).toBeTruthy();
      const tabs = within(screen.getByRole("tablist", { name: "Auxiliary view" })); expect(tabs.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Overview", "Preview", "PR review"]); expect(tabs.getByRole("tab", { selected: true }).textContent).toBe("Overview");
    });

    it("what became of an answer is said for six seconds", async () => {
      localStorage.setItem("ftown:overviewClosed", "true"); mountDashboard(); enter(/Boss/); fireEvent.click(offer()!);
      fireEvent.click(await screen.findByRole("button", { name: "Answer Worker" })); localStorage.setItem("ftown:overviewClosed", "true");
      fireEvent.click(within(childPane()!).getByLabelText("SQLite")); vi.useFakeTimers();
      try {
        await act(async () => { fireEvent.click(within(childPane()!).getByRole("button", { name: "Send answer" })); await vi.advanceTimersByTimeAsync(0); });
        close(); const said = () => document.querySelector(".overview-said")!.textContent; expect(said()).toBe("Answer delivered to Worker.");
        await act(() => vi.advanceTimersByTimeAsync(5_900)); expect(said()).toBe("Answer delivered to Worker."); await act(() => vi.advanceTimersByTimeAsync(200)); expect(said()).toBe("");
      } finally { vi.useRealTimers(); }
    });

    it("an answer that arrives when another item is in front does not send the keyboard from there into the terminal", async () => {
      localStorage.setItem("ftown:overviewClosed", "true"); const first = escalated();
      state.sessions = [...state.sessions, session("child2", "Second", { parentSessionId: "boss" })]; state.boardSnapshot = { ...(state.boardSnapshot as object), attention: [] } as typeof state.boardSnapshot;
      state.activity = new Map([["child", { activity: "idle", attention: first }], ["child2", { activity: "idle", attention: { ...first, attentionId: "att-two" } }]]);
      const listeners = new Set<(event: MessageEvent) => void>();
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener), removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener) } });
      const notify = (sessionId: string, attentionId: string) => act(async () => { for (const listener of [...listeners]) listener({ data: { type: "ftown-open-session", sessionId, attentionId } } as MessageEvent); });
      const item = (name: string) => screen.queryByRole("region", { name: `Request from ${name}` });
      try {
        const { refresh } = mountDashboard(); await notify("child", "att-child");
        let arrive!: (result: { ok: true; delivery: "waiter" }) => void; state.answerSessionAttention.mockReturnValueOnce(new Promise(resolve => { arrive = resolve; }));
        fireEvent.click(within(item("Worker")!).getByLabelText("SQLite")); fireEvent.click(within(item("Worker")!).getByRole("button", { name: "Send answer" }));
        await notify("child2", "att-two"); expect(document.querySelector(".overview-said")!.textContent).toBe(""); await act(async () => arrive({ ok: true, delivery: "waiter" })); expect(document.querySelector(".overview-said")!.textContent).toBe("Answer delivered to Worker."); state.terminalFocus.mockClear();
        within(item("Second")!).getByLabelText("SQLite").focus(); state.activity = new Map(); await refresh();
        expect(item("Second")).toBeNull(); expect(state.terminalFocus).not.toHaveBeenCalled(); full();
      } finally { Reflect.deleteProperty(navigator, "serviceWorker"); }
    });

    it.each([["the cross", false], ["the cross after a tab was chosen", true], ["the button and the cross again", false], ["an item that was closed elsewhere", true]] as const)("a window that gets narrow by itself shows the terminal after %s", async (how, chosen) => {
      let tell: ResizeObserverCallback = () => {}; const width = (width: number) => act(() => tell([{ contentRect: DOMRect.fromRect({ width }) } as ResizeObserverEntry], null as unknown as ResizeObserver));
      vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { if (callback.toString().includes("setWidth")) tell = callback; } observe() {} unobserve() {} disconnect() {} });
      boss({ preview: demoPreview }); state.boardSnapshot = { ...(state.boardSnapshot as object), attention: [] } as typeof state.boardSnapshot; const { refresh } = mountDashboard(); width(900); enter(/Boss/);
      const tab = (name: string) => fireEvent.click(within(screen.getByRole("tablist", { name: "Auxiliary view" })).getByRole("tab", { name }));
      if (chosen) tab("Preview"); tab("Overview");
      if (how.startsWith("an item")) { fireEvent.click(await screen.findByRole("button", { name: "Answer Worker" })); tab("Overview"); }
      close(); if (how.startsWith("the button")) { fireEvent.click(offer()!); close(); }
      if (how.startsWith("an item")) { state.activity = new Map(); await refresh(); }
      expect(screen.getByRole("region", { name: "Session preview" })).toBeTruthy(); const terminal = screen.getByTestId("terminal"); terminal.focus();
      width(500); expect(selectedCompactTab()).toEqual(["Terminal"]); expect(overview()).toBeNull(); expect(document.activeElement).toBe(terminal);
    });

    it.each([["terminal", "Terminal"], ["preview", "Preview"]])("after a tab was chosen once, an item closed elsewhere and the keyboard in the %s, a narrow window shows just that", async (where, tab) => {
      let tell: ResizeObserverCallback = () => {}; const width = (width: number) => act(() => tell([{ contentRect: DOMRect.fromRect({ width }) } as ResizeObserverEntry], null as unknown as ResizeObserver));
      vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { if (callback.toString().includes("setWidth")) tell = callback; } observe() {} unobserve() {} disconnect() {} });
      localStorage.setItem("ftown:overviewClosed", "true"); window.history.replaceState(null, "", "/dashboard?session=child&attention=att-child");
      boss({ preview: demoPreview, pullRequestUrl: "https://github.com/fmktech/ftown/pull/1" }); state.boardSnapshot = { ...(state.boardSnapshot as object), attention: [] } as typeof state.boardSnapshot;
      const { refresh } = mountDashboard(); width(900); await waitFor(() => expect(childPane()).toBeTruthy());
      fireEvent.click(headerAction("Review pull request")!); fireEvent.click(screen.getByRole("button", { name: "Close PR review" })); expect(childPane()).toBeTruthy();
      state.activity = new Map(); await refresh(); expect(childPane()).toBeNull();
      const field = where === "terminal" ? screen.getByTestId("terminal") : screen.getByRole("button", { name: "Close preview" }); field.focus();
      width(500); expect(selectedCompactTab()).toEqual([tab]); expect(overview()).toBeNull(); if (where === "terminal") expect(document.activeElement).toBe(field);
    });

    it.each([["preview", "Preview"], ["PR review", "PR review"]])("closed while the %s is beside it and in use, a narrow window shows that and not the Overview", (what, tab) => {
      let tell: ResizeObserverCallback = () => {}; const width = (width: number) => act(() => tell([{ contentRect: DOMRect.fromRect({ width }) } as ResizeObserverEntry], null as unknown as ResizeObserver));
      vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { if (callback.toString().includes("setWidth")) tell = callback; } observe() {} unobserve() {} disconnect() {} });
      boss(what === "preview" ? { preview: demoPreview } : { pullRequestUrl: "https://github.com/fmktech/ftown/pull/1" }); mountDashboard(); width(900); enter(/Boss/);
      if (what !== "preview") fireEvent.click(headerAction("Review pull request")!);
      fireEvent.click(within(screen.getByRole("tablist", { name: "Auxiliary view" })).getByRole("tab", { name: "Overview" })); close();
      screen.getByRole("button", { name: `Close ${what}` }).focus(); width(500); expect(selectedCompactTab()).toEqual([tab]); expect(overview()).toBeNull();
    });

    it("opened by hand it stays in front in a window that gets narrow", () => {
      let tell: ResizeObserverCallback = () => {}; const width = (width: number) => act(() => tell([{ contentRect: DOMRect.fromRect({ width }) } as ResizeObserverEntry], null as unknown as ResizeObserver));
      vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { if (callback.toString().includes("setWidth")) tell = callback; } observe() {} unobserve() {} disconnect() {} });
      mountDashboard(); width(900); enter(/Boss/); close(); fireEvent.click(offer()!); (document.activeElement as HTMLElement).blur(); width(500); expect(selectedCompactTab()).toEqual(["Overview"]);
    });

    it("closing an opened item leads back to the terminal", async () => {
      localStorage.setItem("ftown:overviewClosed", "true"); window.history.replaceState(null, "", "/dashboard?session=child&attention=att-child"); mountDashboard();
      await waitFor(() => expect(childPane()).toBeTruthy()); state.terminalFocus.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Close waiting" })); full(); expect(state.terminalFocus).toHaveBeenCalledOnce();
    });

    it("asks no computer for the board while it is closed", async () => {
      localStorage.setItem("ftown:overviewClosed", "true"); const { refresh } = mountDashboard(); enter(/Boss/); await refresh(); boss({ updatedAt: "2026-11-16T00:00:00Z" }); await refresh();
      expect(boards()).toBe(0); fireEvent.click(offer()!); await waitFor(() => expect(boards()).toBeGreaterThan(0));
    });

    it.each(["compact", "mobile"] as const)("in a narrow window its tab stays, and there is nothing to close (%s)", layout => {
      useLayout(layout); if (layout !== "mobile") vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
      localStorage.setItem("ftown:overviewClosed", "true"); mountDashboard(); openOverview(layout);
      expect(overview()).toBeTruthy(); expect(offer()).toBeNull(); expect(screen.queryByRole("button", { name: "Close Overview" })).toBeNull();
    });
  });

  describe("the header and an opened child item", () => {
    function openWithBoth(withPreview = false) {
      useLayout("wide");
      const notice = escalated();
      if (withPreview) state.sessions = state.sessions.map(item => item.id === "boss" ? { ...item, preview: demoPreview } : item);
      state.activity = new Map([["child", { activity: "idle", attention: notice }], ["boss", { activity: "idle", attention: question("own") }]]);
      mountDashboard();
      enter(/Boss/);
    }
    const openChild = async () => { if (!overview()) fireEvent.click(within(screen.getByRole("tablist", { name: "Auxiliary view" })).getByRole("tab", { name: "Overview" })); fireEvent.click(await screen.findByRole("button", { name: "Answer Worker" })); expect(childPane()).toBeTruthy(); };

    it("Waiting for you brings the manager's own item in front of it", async () => {
      openWithBoth();
      fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
      await openChild();
      fireEvent.click(within(screen.getByRole("region", { name: "Terminal session header" })).getByRole("button", { name: "Waiting for you" }));
      expect(childPane()).toBeNull();
      expect(within(pane()!).getByText("Question own")).toBeTruthy();
    });

    it("Open preview brings the file in front of it", async () => {
      openWithBoth(true);
      fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "demo.html" }));
      fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
      await openChild();
      fireEvent.click(screen.getByRole("button", { name: "Open preview" }));
      expect(childPane()).toBeNull();
      expect(screen.getByRole("tab", { name: "demo.html" }).getAttribute("aria-selected")).toBe("true");
    });

    it("selecting the manager again closes it", async () => {
      openWithBoth();
      await openChild();
      enter(/^(?!.*Answer).*Boss/);
      expect(childPane()).toBeNull();
      expect(window.location.search).toBe("");
      expect(within(pane()!).getByText("Question own")).toBeTruthy();
    });
  });

  it("phone: a child item left behind the manager's own item stays behind when that is resolved, and its tab brings it back", async () => {
    useLayout("mobile");
    const notice = escalated();
    state.activity = new Map([["child", { activity: "idle", attention: notice }], ["boss", { activity: "idle", attention: question("own") }]]);
    const { refresh } = mountDashboard();
    enter(/Boss/);
    fireEvent.click(phoneTab("Overview"));
    fireEvent.click(await screen.findByRole("button", { name: "Answer Worker" }));
    fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "Waiting for you" }));
    fireEvent.click(phoneTab("Terminal"));
    state.activity = new Map([["child", { activity: "idle", attention: notice }]]);
    await refresh();
    expect(selectedPhoneTab()).toEqual(["Terminal"]);
    expect(childPane()).toBeNull();
    fireEvent.click(phoneTab("Waiting"));
    expect(childPane()).toBeTruthy();
    expect(selectedPhoneTab()).toEqual(["Waiting"]);
  });

  it("phone: a child item that closed with typed text and whose pane was left comes back with its tab, text included", async () => {
    useLayout("mobile");
    bossSessions();
    state.boardSnapshot = null;
    state.activity = new Map([["child", { activity: "idle", attention: question("a") }]]);
    const { refresh } = mountDashboard();
    enter(/Boss/);
    fireEvent.click(phoneTab("Overview"));
    fireEvent.click(await screen.findByRole("button", { name: "View Worker" }));
    const reply = () => within(childPane()!).getByLabelText("Reply to Worker") as HTMLTextAreaElement;
    fireEvent.change(reply(), { target: { value: "half" } });
    state.activity = new Map();
    await refresh();
    expect(within(childPane()!).getByRole("status").textContent).toContain("This item is closed.");
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    expect(childPane()).toBeNull();
    fireEvent.click(phoneTab("Waiting"));
    expect(reply().value).toBe("half");
    fireEvent.click(within(childPane()!).getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(childPane()).toBeNull());
    expect(state.rpcPayloads).toEqual([expect.objectContaining({ sessionId: "child", eventId: "att-a", message: "half" })]);
  });
});

describe("manager Overview tab", () => {
  it("appears on the phone for a session with children, shows the overview panel, and disappears for a plain session", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    state.sessions = [session("boss", "Boss"), session("child", "Worker", { parentSessionId: "boss" }), session("plain", "Regular shell")];
    dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /Boss/ }));
    expect(phoneTabNames()).toEqual(["Workspace", "Overview", "Terminal"]);
    fireEvent.click(phoneTab("Overview"));
    expect(phoneTab("Overview").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Overview" })).toBeTruthy();
    fireEvent.click(phoneTab("Terminal"));
    expect(screen.queryByRole("tabpanel", { name: "Overview" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    expect(phoneTabNames()).toEqual(["Workspace", "Terminal"]);
  });
});

type Layout = "wide" | "compact" | "mobile";
const layouts: Layout[] = ["wide", "compact", "mobile"];
function useLayout(layout: Layout) {
  window.matchMedia = vi.fn().mockReturnValue({ matches: layout !== "mobile", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  if (layout !== "wide") return;
  class WideResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", WideResizeObserver);
}
const demoPreview = { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" as const }] };
const question = (key: string) => ({ type: "agent_needs_input" as const, title: "Review", message: `Question ${key}`, receivedAt: 10, attentionId: `att-${key}`, attentionSequence: 1 });
function waiting(items: Record<string, ReturnType<typeof question>>) {
  state.activity = new Map(Object.entries(items).map(([id, attention]) => [id, { activity: "idle", attention }]));
}
function fixtures(withPreview: boolean, fields: Partial<Session> = {}) {
  state.sessions = [session("ordinary", "Regular shell", { ...(withPreview ? { preview: demoPreview } : {}), ...fields }), session("worker", "project-t42-implement", withPreview ? { preview: { ...demoPreview, id: "aaaaaaaa-1234-4234-8234-123456789abc" } } : {})];
}
/** Mounts the dashboard; `refresh` re-renders it after the mocked sessions or activity changed, like a bridge event would. */
function mountDashboard() {
  const client = { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }),
    snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "approved-browser" } } } } as unknown as MessageClient;
  const element = () => <Dashboard client={client} connectionStatus="connected" connectionError={null} userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={vi.fn()} />;
  const view = render(element());
  return { refresh: async () => { view.rerender(element()); await act(async () => {}); } };
}
const enter = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
/** An action of the selected session: an icon button in its header, or an entry of the menu that a phone has instead. */
function headerAction(name: string): HTMLElement | null {
  const menu = document.querySelector<HTMLElement>('button[aria-label="Session details and actions"]');
  if (!menu) return document.querySelector<HTMLElement>(`[role="group"][aria-label="Selected session actions"] button[aria-label="${name}"]`);
  if (menu.getAttribute("aria-expanded") !== "true") fireEvent.click(menu);
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === name) ?? null;
}
/** Whether that action is offered. Leaves the menu closed and the focus where it was. */
function hasHeaderAction(name: string): boolean {
  const focused = document.activeElement as HTMLElement | null;
  const found = headerAction(name) !== null;
  const menu = document.querySelector<HTMLElement>('button[aria-label="Session details and actions"][aria-expanded="true"]');
  if (menu) { fireEvent.click(menu); focused?.focus(); }
  return found;
}
const pane = () => screen.queryByRole("region", { name: "Waiting for you" });
const paneInDom = () => document.querySelector('[role="region"][aria-label="Waiting for you"]');
const phoneTabs = () => within(screen.getByRole("tablist", { name: "Workspace navigation" })).getAllByRole("tab");
const phoneTab = (name: string | RegExp) => within(screen.getByRole("tablist", { name: "Workspace navigation" })).getByRole("tab", { name });
/** Tab labels without the Inbox badge count the Workspace tab carries. */
const phoneTabNames = () => phoneTabs().map(tab => tab.textContent?.replace(/\d+$/, ""));
const selectedPhoneTab = () => phoneTabs().filter(tab => tab.getAttribute("aria-selected") === "true").map(tab => tab.textContent);
const selectedCompactTab = () => within(screen.getByRole("tablist", { name: "Session view" })).getAllByRole("tab").filter(tab => tab.getAttribute("aria-selected") === "true").map(tab => tab.textContent);
const terminalPane = () => screen.getByTestId("terminal").closest<HTMLElement>("#session-terminal-panel")!;
function expectShown(layout: Layout, key: string) {
  expect(within(pane()!).getByText(`Question ${key}`)).toBeTruthy();
  expect(document.querySelectorAll('[aria-label="Waiting for you"][role="region"]')).toHaveLength(1);
  if (layout === "mobile") expect(selectedPhoneTab()).toEqual(["Waiting"]);
  if (layout === "compact") expect(selectedCompactTab()).toEqual(["Waiting"]);
  if (layout === "wide") expect(terminalPane().hidden).toBe(false);
}
/** An item came by itself while the terminal was in front. Beside it the pane shows the item; where it would cover the terminal, only its tab says so, and a tap opens it. */
function expectArrived(layout: Layout, key: string) {
  if (layout !== "wide") {
    expect(layout === "mobile" ? selectedPhoneTab() : selectedCompactTab()).toEqual(["Terminal"]);
    expect(terminalPane().hidden).toBe(false); expect(pane()).toBeNull();
    const tab = layout === "mobile" ? phoneTab("Waiting") : within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Waiting" });
    expect(tab.textContent).toBe("Waiting1"); expect(document.getElementById(tab.getAttribute("aria-describedby")!)?.textContent).toBe("1 waiting");
    fireEvent.click(tab);
    expect(tab.textContent).toBe("Waiting"); expect(tab.getAttribute("aria-describedby")).toBeNull();
  }
  expectShown(layout, key);
}
/** The pane left the item for the session's open preview (`true`) or closed onto the terminal (`false`). */
function expectFallback(layout: Layout, withPreview: boolean) {
  expect(paneInDom()).toBeNull();
  if (layout === "mobile") {
    expect(selectedPhoneTab()).toEqual([withPreview ? "Preview" : "Terminal"]);
    expect(phoneTabNames()).toEqual(withPreview ? ["Workspace", "Terminal", "Preview"] : ["Workspace", "Terminal"]);
  }
  if (layout === "compact" && withPreview) expect(selectedCompactTab()).toEqual(["Preview"]);
  if (layout !== "mobile" && !withPreview) expect(screen.queryByRole("tablist", { name: "Session view" })).toBeNull();
  if (withPreview) expect(screen.getByRole(layout === "wide" ? "region" : "tabpanel", { name: "Session preview" })).toBeTruthy();
  else expect(document.querySelector(".session-aux-pane:not([hidden])")).toBeNull();
  expect(terminalPane().hidden).toBe(withPreview && layout !== "wide");
}
/** The owner looks away from a shown item without resolving it: a file on a wide pane, the terminal tab elsewhere. */
function lookAway(layout: Layout, withPreview: boolean) {
  if (layout === "mobile") fireEvent.click(phoneTab("Terminal"));
  else if (layout === "compact") fireEvent.click(within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Terminal" }));
  else if (withPreview) fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "demo.html" }));
  else fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
  expect(pane()).toBeNull();
}
/** Shows a closed item again: from the terminal header, or from the selector when a narrow layout has the preview in front. */
function showAgain(layout: Layout, withPreview: boolean) {
  if (withPreview && layout !== "wide") fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "Waiting for you" }));
  else fireEvent.click(headerAction("Waiting for you")!);
}
const cases = layouts.flatMap(layout => [false, true].map(withPreview => ({ layout, withPreview, label: `${layout}, ${withPreview ? "with" : "without"} preview` })));

describe.each(cases)("waiting item in the side pane ($label)", ({ layout, withPreview }) => {
  beforeEach(() => { useLayout(layout); fixtures(withPreview); });

  it("shows the item of the first session entered after load", () => {
    waiting({ ordinary: question("a") });
    mountDashboard();
    expect(paneInDom()).toBeNull();
    enter(/Regular shell/);
    expectShown(layout, "a");
    expect(screen.queryByText(/Waiting \(/)).toBeNull();
    expect(hasHeaderAction("Waiting for you")).toBe(false);
  });

  it("shows each session's own item when switching between two sessions that both wait", () => {
    waiting({ ordinary: question("a"), worker: question("b") });
    mountDashboard();
    enter(/Regular shell/);
    expectShown(layout, "a");
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/project-t42-implement/);
    expectShown(layout, "b");
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/Regular shell/);
    expectShown(layout, "a");
  });

  it("leaves the pane of a session alone when another session starts waiting", async () => {
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    waiting({ worker: question("b") });
    await refresh();
    expectFallback(layout, withPreview);
  });

  it("offers an item that arrives while the owner is in the session, without taking focus from the terminal", async () => {
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    const terminal = screen.getByTestId("terminal");
    terminal.focus();
    waiting({ ordinary: question("a") });
    await refresh();
    expect(document.activeElement).toBe(terminal);
    if (withPreview) expectShown(layout, "a"); else expectArrived(layout, "a");
  });

  it("keeps showing the item when the preview set changes underneath it", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fixtures(!withPreview);
    await refresh();
    expectShown(layout, "a");
    fixtures(withPreview);
    await refresh();
    expectShown(layout, "a");
  });

  it("falls back to the preview or the terminal once the item is resolved", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    expectShown(layout, "a");
    waiting({});
    await refresh();
    expectFallback(layout, withPreview);
  });

  it("shows a new item after the owner looked away from the previous one", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    lookAway(layout, withPreview);
    waiting({ ordinary: question("b") });
    await refresh();
    expectArrived(layout, "b");
  });

  it("keeps a closed item closed, then shows the next item after the closed one was resolved", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    expectFallback(layout, withPreview);
    waiting({ ordinary: question("a") });
    await refresh();
    expectFallback(layout, withPreview);
    waiting({});
    await refresh();
    expectFallback(layout, withPreview);
    waiting({ ordinary: question("b") });
    await refresh();
    if (withPreview) expectShown(layout, "b"); else expectArrived(layout, "b");
  });

  it("shows a closed item again from the header button and when the session is entered again", () => {
    waiting({ ordinary: question("a"), worker: question("b") });
    mountDashboard();
    enter(/Regular shell/);
    expect(hasHeaderAction("Waiting for you")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    expectFallback(layout, withPreview);
    expect(hasHeaderAction("Waiting for you")).toBe(true);
    showAgain(layout, withPreview);
    expectShown(layout, "a");
    expect(hasHeaderAction("Waiting for you")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/project-t42-implement/);
    expectShown(layout, "b");
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/Regular shell/);
    expectShown(layout, "a");
  });

  it("moves focus on Close and Escape to the terminal beside a desktop pane, else to the tab left selected", () => {
    waiting({ ordinary: question("a") });
    mountDashboard();
    enter(/Regular shell/);
    const toTerminal = layout === "wide" || (layout === "compact" && !withPreview);
    const selectedTab = () => layout === "mobile" ? phoneTab(withPreview ? "Preview" : "Terminal")
      : within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Preview" });
    const expectFocusMoved = (times: number) => {
      expect(state.terminalFocus).toHaveBeenCalledTimes(toTerminal ? times : 0);
      if (!toTerminal) { expect(selectedTab().getAttribute("aria-selected")).toBe("true"); expect(document.activeElement).toBe(selectedTab()); }
    };
    const close = screen.getByRole("button", { name: "Close waiting" });
    close.focus();
    fireEvent.click(close);
    expectFallback(layout, withPreview);
    expectFocusMoved(1);
    showAgain(layout, withPreview);
    const reply = within(pane()!).getByLabelText("Reply to Regular shell");
    reply.focus();
    fireEvent.keyDown(reply, { key: "Escape" });
    expectFallback(layout, withPreview);
    expectFocusMoved(2);
  });

  it("keeps a typed reply while the owner looks at something else, and never carries it to another item", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    const reply = () => within(pane()!).getByLabelText("Reply to Regular shell") as HTMLTextAreaElement;
    fireEvent.change(reply(), { target: { value: "half a thought" } });
    if (withPreview) {
      fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "demo.html" }));
      expectFallback(layout, true);
      fireEvent.click(within(screen.getByRole("tablist", { name: "Side pane view" })).getByRole("tab", { name: "Waiting for you" }));
      expect(reply().value).toBe("half a thought");
    }
    fireEvent.keyDown(reply(), { key: "Escape" });
    expectFallback(layout, withPreview);
    showAgain(layout, withPreview);
    expect(reply().value).toBe("half a thought");
    // The next item waits until the text is sent, emptied or closed.
    waiting({ ordinary: { ...question("b"), attentionSequence: 2 } });
    await refresh();
    expectShown(layout, "a");
    expect(reply().value).toBe("half a thought");
    expect(within(pane()!).getByRole("status").textContent).toContain("A newer message from this session came after this one. It shows here once");
    fireEvent.click(within(pane()!).getByRole("button", { name: "Close" }));
    expectShown(layout, "b");
    expect(reply().value).toBe("");
    fireEvent.change(reply(), { target: { value: "for b" } });
    waiting({});
    await refresh();
    expect(within(pane()!).getByRole("status").textContent).toBe("This item is closed. You can still send your text: the session gets it as a message.");
    // It is open again, as after a read that came too early.
    waiting({ ordinary: { ...question("b"), attentionSequence: 2 } });
    await refresh();
    expect(within(pane()!).queryByRole("status")).toBeNull();
    expect(reply().value).toBe("for b");
    waiting({});
    await refresh();
    fireEvent.change(reply(), { target: { value: " " } });
    expect(pane()).toBeNull();
  });

  it("sends the text of a closed item to its own session under its own id, and then shows the next one", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.change(within(pane()!).getByLabelText("Reply to Regular shell"), { target: { value: "for a" } });
    waiting({ ordinary: { ...question("b"), attentionSequence: 2 } });
    await refresh();
    fireEvent.click(within(pane()!).getByRole("button", { name: "Send reply" }));
    await waitFor(() => expectShown(layout, "b"));
    expect(state.rpcPayloads).toEqual([expect.objectContaining({ sessionId: "ordinary", eventId: "att-a", message: "for a" })]);
    expect((within(pane()!).getByLabelText("Reply to Regular shell") as HTMLTextAreaElement).value).toBe("");
  });

  it("a closed item stays with its own session, and keeps its text on the Inbox page once another session was selected", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.change(within(pane()!).getByLabelText("Reply to Regular shell"), { target: { value: "for a" } });
    waiting({});
    await refresh();
    expectShown(layout, "a");
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/project-t42-implement/);
    expect(paneInDom()).toBeNull();
    const kept = () => document.querySelector<HTMLElement>('section[aria-label="Inbox"] [data-inbox-entry="ordinary"]')!;
    expect(within(kept()).getByText("Question a")).toBeTruthy();
    expect(kept().querySelector("textarea")!.value).toBe("for a");
    waiting({ ordinary: { ...question("b"), attentionSequence: 2 } });
    await refresh();
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/Regular shell/);
    expectShown(layout, "b");
    expect(within(pane()!).queryByText("Question a")).toBeNull();
    expect(within(pane()!).getByLabelText<HTMLTextAreaElement>("Reply to Regular shell").value).toBe("");
  });

  it("says why the text of a closed item cannot be sent, with the name of the computer", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.change(within(pane()!).getByLabelText("Reply to Regular shell"), { target: { value: "for a" } });
    waiting({});
    await refresh();
    const line = () => within(pane()!).getByRole("status").textContent;
    expect(line()).toBe("This item is closed. You can still send your text: the session gets it as a message.");
    const { bridges, sessions } = state;
    try {
      state.bridges = [];
      await refresh();
      expect(line()).toBe("This item is closed. Your text cannot be sent: Reconnect alpha before replying. You can copy it.");
      expect((within(pane()!).getByRole("button", { name: "Send reply" }) as HTMLButtonElement).disabled).toBe(true);
      state.bridges = bridges;
      state.sessions = sessions.map(item => item.id === "ordinary" ? { ...item, status: "completed" } : item);
      await refresh();
      expect(line()).toBe("This item is closed. Your text cannot be sent: This session is not running. You can copy it.");
    } finally { state.bridges = bridges; state.sessions = sessions; }
  });

  it("does not call an item closed that went to the parent session with text in it", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.change(within(pane()!).getByLabelText("Reply to Regular shell"), { target: { value: "for a" } });
    waiting({ ordinary: { ...question("a"), route: "parent", routedTo: "worker" } as ReturnType<typeof question> });
    await refresh();
    expect(paneInDom()).toBeNull();
    expect(screen.queryByText(/This item is closed/)).toBeNull();
  });

  it("a newer item brings a hidden pane back, also when a closed one with typed text is before it", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    const reply = within(pane()!).getByLabelText("Reply to Regular shell");
    fireEvent.change(reply, { target: { value: "for a" } });
    fireEvent.keyDown(reply, { key: "Escape" });
    waiting({});
    await refresh();
    expect(pane()).toBeNull();
    waiting({ ordinary: { ...question("b"), attentionSequence: 2 } });
    await refresh();
    if (withPreview) expectShown(layout, "a"); else expectArrived(layout, "a");
    expect((within(pane()!).getByLabelText("Reply to Regular shell") as HTMLTextAreaElement).value).toBe("for a");
  });

  it("hides the pane while the Inbox page is open and never closes that page", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    expect(paneInDom()).toBeNull();
    expect(hasHeaderAction("Waiting for you")).toBe(false);
    waiting({ ordinary: question("b") });
    await refresh();
    expect(paneInDom()).toBeNull();
    expect(within(screen.getByRole("region", { name: "Inbox" })).getByText("Question b")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to workspace" }));
    if (layout === "mobile") { expect(selectedPhoneTab()).toEqual(["Workspace"]); expect(phoneTab("Waiting")).toBeTruthy(); }
    else expectShown(layout, "b");
  });

  it("dismisses, replies and answers from the pane", async () => {
    const plain = question("a");
    waiting({ ordinary: plain });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.change(within(pane()!).getByLabelText("Reply to Regular shell"), { target: { value: "go ahead" } });
    fireEvent.click(within(pane()!).getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(state.refreshSessionAttention).toHaveBeenCalledExactlyOnceWith("ordinary"));
    expect(state.rpcCommands.filter(type => type === "send_message")).toHaveLength(1);
    state.clearSessionAttention.mockRejectedValueOnce(new Error("Bridge refused the dismiss"));
    fireEvent.click(within(pane()!).getByRole("button", { name: "Dismiss" }));
    expect((await within(pane()!).findByRole("alert")).textContent).toBe("Bridge refused the dismiss");
    fireEvent.click(within(pane()!).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(state.clearSessionAttention).toHaveBeenCalledTimes(2));
    expect(state.clearSessionAttention).toHaveBeenLastCalledWith("ordinary", plain);
    const prompted = { ...question("q"), prompt: { channel: "mail" as const, questions: [{ question: "Which path?", options: [{ label: "Fast" }, { label: "Safe" }], multiSelect: false, allowText: false }] } };
    state.answerSessionAttention.mockResolvedValue({ ok: true, delivery: "waiter" });
    waiting({ ordinary: prompted });
    await refresh();
    fireEvent.click(within(pane()!).getByLabelText("Safe"));
    fireEvent.click(within(pane()!).getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(state.answerSessionAttention).toHaveBeenCalledExactlyOnceWith("ordinary", prompted, [{ selected: [1] }]));
    waiting({});
    await refresh();
    expectFallback(layout, withPreview);
  });
});

describe.each(layouts)("a reply that was begun, after a reload (%s)", layout => {
  beforeEach(() => { useLayout(layout); fixtures(false); });
  /** The page is taken away and built anew. The browser keeps its storage. */
  const reload = () => { cleanup(); mountDashboard(); };
  const written = (root: ParentNode | null) => root!.querySelector("textarea")!;

  it("is in the side pane again, only at its own session, and gone after sending", async () => {
    waiting({ ordinary: question("a"), worker: question("b") }); mountDashboard(); enter(/Regular shell/);
    fireEvent.change(written(pane()), { target: { value: "for a" } });
    reload(); enter(/project-t42-implement/); expect(written(pane()).value).toBe("");
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/Regular shell/); expect(written(pane()).value).toBe("for a"); expect(document.activeElement).not.toBe(written(pane())); expect(state.rpcCommands).not.toContain("send_message");
    await act(async () => { fireEvent.click(within(pane()!).getByRole("button", { name: "Send reply" })); });
    expect(state.rpcPayloads).toEqual([expect.objectContaining({ sessionId: "ordinary", eventId: "att-a", message: "for a" })]);
    reload(); enter(/Regular shell/); expect(written(pane()).value).toBe("");
  });

  it("is on the Inbox page again, which does not open by itself", () => {
    const item = () => document.querySelector<HTMLElement>('section[aria-label="Inbox"] [data-inbox-entry="ordinary"]')!, inbox = () => fireEvent.click(screen.getAllByRole("button", { name: /^Inbox/ })[0]);
    waiting({ ordinary: question("a") }); mountDashboard(); inbox(); fireEvent.click(within(item()).getByRole("button", { name: "Reply" })); fireEvent.change(written(item()), { target: { value: "half" } });
    reload(); expect(item().closest<HTMLElement>("section")!.hidden).toBe(true); inbox(); expect(written(item()).value).toBe("half");
  });
});

describe.each(layouts)("a begun reply whose question was closed elsewhere (%s)", layout => {
  beforeEach(() => { useLayout(layout); fixtures(false); });
  afterEach(() => { state.lastUse = () => 0; });
  const line = () => screen.queryByTestId("unsent-reply");
  function begun() {
    const page = dashboard(), replies = new BegunReplies(page.client, "user", new Map());
    const question = { bridgeId: "bridge-a", sessionId: "ordinary", eventId: "att-a" }; replies.write(question, { reply: "half", answer: null }); replies.close(question, "unsent");
    return page;
  }

  it("stays the very same line at its agent through every break of the connection", async () => {
    const { rerender, shown } = begun(); enter(/Regular shell/); const first = line(); expect(first).not.toBeNull();
    for (const connectionStatus of ["disconnected", "connected", "disconnected", "connected"] as const) { await act(async () => { rerender(cloneElement(shown, { connectionStatus })); }); expect(line()).toBe(first); }
  });

  it("is not at the next agent for a moment, also while somebody types", () => {
    state.lastUse = () => Date.now(); begun(); enter(/Regular shell/); expect(line()).not.toBeNull();
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/project-t42-implement/); expect(line()).toBeNull();
  });
});

describe.each(layouts)("preview behind the waiting item (%s)", layout => {
  beforeEach(() => { useLayout(layout); fixtures(true); waiting({ ordinary: question("a") }); });

  it("can expand the preview after the item was closed", () => {
    mountDashboard();
    enter(/Regular shell/);
    expect(screen.queryByRole("button", { name: "Expand preview" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close waiting" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand preview" }));
    expect(screen.getByRole("button", { name: "Collapse preview" })).toBeTruthy();
    expect(terminalPane().hidden).toBe(true);
  });

  it("offers one selector with the item first, and moving through it with the arrow keys keeps focus in it", () => {
    mountDashboard();
    enter(/Regular shell/);
    expect(screen.queryByRole("tablist", { name: "Auxiliary view" })).toBeNull();
    const selector = screen.getByRole("tablist", { name: "Side pane view" });
    const entries = within(selector).getAllByRole("tab");
    expect(entries.map(entry => entry.textContent)).toEqual(["Waiting for you", "demo.html"]);
    entries[0].focus();
    fireEvent.keyDown(selector, { key: "ArrowRight" });
    expect(document.activeElement).toBe(within(selector).getByRole("tab", { name: "demo.html" }));
    expectFallback(layout, true);
    fireEvent.keyDown(selector, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(within(selector).getByRole("tab", { name: "Waiting for you" }));
    expectShown(layout, "a");
  });
});

it("compact: entering another session starts on its side pane even after the Terminal tab was chosen in the previous one", () => {
  useLayout("compact");
  fixtures(true);
  mountDashboard();
  enter(/Regular shell/);
  fireEvent.click(within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Terminal" }));
  expect(selectedCompactTab()).toEqual(["Terminal"]);
  enter(/project-t42-implement/);
  expect(selectedCompactTab()).toEqual(["Preview"]);
});

describe.each(["wide", "mobile"] as const)("header Open preview over a shown item (%s)", layout => {
  it("shows the preview file instead of the item, without asking for the terminal", async () => {
    useLayout(layout);
    fixtures(true);
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    waiting({ ordinary: question("a") });
    await refresh();
    expectArrived(layout, "a");
    if (layout === "mobile") fireEvent.click(phoneTab("Terminal"));
    fireEvent.click(headerAction("Open preview")!);
    expectFallback(layout, true);
    expect(state.terminalFocus).not.toHaveBeenCalled();
    expect(hasHeaderAction("Waiting for you")).toBe(true);
    expect(hasHeaderAction("Open preview")).toBe(false);
  });
});

it("compact: selecting the session it is already in brings a shown item forward from the Terminal tab", () => {
  useLayout("compact");
  fixtures(false);
  waiting({ ordinary: question("a") });
  mountDashboard();
  enter(/Regular shell/);
  fireEvent.click(within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Terminal" }));
  expect(selectedCompactTab()).toEqual(["Terminal"]);
  enter(/Regular shell/);
  expectShown("compact", "a");
});

it("keeps the Inbox page open when the window narrows to a phone and the side-pane tab has nothing behind it", () => {
  const listeners: ((event: { matches: boolean }) => void)[] = [];
  window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { listeners.push(listener); }, removeEventListener: vi.fn() });
  fixtures(false);
  waiting({ ordinary: question("a") });
  mountDashboard();
  enter(/Regular shell/);
  fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
  expect(screen.getByRole("region", { name: "Inbox" })).toBeTruthy();
  expect(listeners.length).toBeGreaterThan(0);
  act(() => { for (const listener of listeners) listener({ matches: false }); });
  expect(selectedPhoneTab()).toEqual(["Terminal"]);
  expect(screen.getByRole("region", { name: "Inbox" })).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Inbox" })).getByText("Question a")).toBeTruthy();
});

describe("waiting item on a phone", () => {
  beforeEach(() => { useLayout("mobile"); });

  it.each([false, true])("names the side-pane tab after what it shows (preview=%s)", async withPreview => {
    fixtures(withPreview);
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    expect(phoneTabNames()).toEqual(["Workspace", "Terminal", "Waiting"]);
    expect(phoneTab("Waiting").getAttribute("aria-controls")).toBe("session-preview-panel");
    expect(document.getElementById("session-preview-panel")?.getAttribute("role")).toBe("tabpanel");
    fireEvent.click(phoneTab("Terminal"));
    expect(phoneTabNames()).toEqual(["Workspace", "Terminal", "Waiting"]);
    expectArrived("mobile", "a");
    waiting({});
    await refresh();
    expect(phoneTabNames()).toEqual(withPreview ? ["Workspace", "Terminal", "Preview"] : ["Workspace", "Terminal"]);
  });

  it("does not leave the Workspace list or the PR review for a new item, and offers the tab instead", async () => {
    fixtures(false, { pullRequestUrl: "https://github.com/Org/repo/pull/123", pullRequestReviewGeneration: "generation" });
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(headerAction("Review pull request")!);
    expect(selectedPhoneTab()).toEqual(["PR review"]);
    waiting({ ordinary: question("a") });
    await refresh();
    expect(selectedPhoneTab()).toEqual(["PR review"]);
    expect(phoneTab("Waiting")).toBeTruthy();
    fireEvent.click(phoneTab(/^Workspace/));
    waiting({ ordinary: question("b") });
    await refresh();
    expect(selectedPhoneTab()).toEqual(["Workspace"]);
    fireEvent.click(phoneTab("Terminal"));
    expect(selectedPhoneTab()).toEqual(["Terminal"]);
    waiting({ ordinary: question("c") });
    await refresh();
    expectArrived("mobile", "c");
  });

  it.each([false, true])("returns from a closed PR review to the item, else to the preview or the terminal (item=%s)", item => {
    fixtures(false, { pullRequestUrl: "https://github.com/Org/repo/pull/123", pullRequestReviewGeneration: "generation" });
    if (item) waiting({ ordinary: question("a") });
    mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(phoneTab("Terminal"));
    fireEvent.click(headerAction("Review pull request")!);
    expect(selectedPhoneTab()).toEqual(["PR review"]);
    fireEvent.click(screen.getByRole("button", { name: "Close PR review" }));
    if (item) expectShown("mobile", "a");
    else expectFallback("mobile", false);
  });

  it("lands on the item when the session it is already in is entered again from the Workspace list", () => {
    fixtures(false);
    waiting({ ordinary: question("a") });
    mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(phoneTab("Terminal"));
    fireEvent.click(phoneTab(/^Workspace/));
    enter(/Regular shell/);
    expectShown("mobile", "a");
  });

  it("lands on the item when the session is opened from the Inbox page", () => {
    fixtures(true);
    waiting({ ordinary: question("a") });
    mountDashboard();
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Open session" }));
    expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
    expectShown("mobile", "a");
  });
});

describe("mobile inbox badge", () => {
  it("shows the workspace badge with an accessible waiting description off the sessions tab", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    dashboard();
    const notice = { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    const workspaceTab = screen.getByRole("tab", { name: "Workspace" });
    expect(workspaceTab.getAttribute("aria-describedby")).toBe("mobile-tab-inbox-waiting");
    expect(document.getElementById("mobile-tab-inbox-waiting")?.textContent).toBe("1 waiting");
    const badge = workspaceTab.querySelector(".mobile-tab-inbox-badge");
    expect(badge?.textContent).toBe("1");
  });
});

describe("inbox answers", () => {
  it("shows relay presence without enabling data actions until an account bridge has a route", () => {
    dashboard(false, "paired-account");
    fireEvent.click(screen.getByRole("button", { name: "Computers" }));
    const computer = within(screen.getByRole("region", { name: "alpha" }));
    expect(computer.getByText("Online · no data connection")).toBeTruthy();
    expect((computer.getByRole("button", { name: "New session" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("opens the skills of all computers from Computers and returns there", () => {
    dashboard(false, "paired-account");
    fireEvent.click(screen.getByRole("button", { name: "Computers" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Computers" })).getByRole("button", { name: "Skills" }));
    const skills = within(screen.getByRole("dialog", { name: "Skills" }));
    expect(skills.getByRole("option", { name: "alpha" })).toBeTruthy();
    expect(skills.getAllByText("Offline or not connected. Its skills are not known.").length).toBeGreaterThan(0);
    fireEvent.click(skills.getByRole("button", { name: "Close skills" }));
    expect(screen.queryByRole("dialog", { name: "Skills" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Computers" })).toBeTruthy();
  });
  it("shows a directly reachable computer online and enables its pending answer when direct commands become available", async () => {
    const notice = { type: "agent_needs_input" as const, title: "Codex quota", message: "Choose a budget", receivedAt: 10, attentionId: "quota-1",
      prompt: { channel: "mail" as const, questions: [{ question: "When should I pause?", options: [{ label: "At 40%" }], multiSelect: false, allowText: false }] } };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    let reportCommands: (ids: readonly string[]) => void = () => {};
    const transport = { getDirectlyReachableBridgeIds: () => ["bridge-a"], getMode: () => "direct",
      onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {},
      onDirectCommandBridgesChange: (listener: typeof reportCommands) => { reportCommands = listener; listener([]); return () => {}; },
    } as unknown as TerminalTransportApi;
    const client = { securityRuntime: { state: () => ({ status: "offline" }), snapshot: () => [], onChange: () => () => {},
      bridge: () => ({ permissions: ["control"] }), identity: { endpoint: { id: "approved-browser" } } } } as unknown as MessageClient;
    render(<Dashboard client={client} connectionStatus="disconnected" connectionError={null} userId="user" token="test"
      centrifugoUrl="ws://localhost" transport={transport} onDisconnect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Computers" }));
    expect(within(screen.getByRole("dialog", { name: "Computers" })).getByText("Online")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close computers" }));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    const inbox = within(screen.getByRole("region", { name: "Inbox" }));
    expect(inbox.getByText("Reconnect alpha before replying.")).toBeTruthy();
    act(() => reportCommands(["bridge-a"]));
    state.answerSessionAttention.mockResolvedValueOnce({ ok: false, code: "unsupported_command", message: "Update ftown on the computer that runs this session to answer questions." });
    fireEvent.click(inbox.getByLabelText("At 40%"));
    fireEvent.click(inbox.getByRole("button", { name: "Send answer" }));
    expect(await inbox.findByText("Update ftown on alpha to answer questions.")).toBeTruthy();
    fireEvent.click(inbox.getByRole("button", { name: "Send answer" }));
    expect((await inbox.findAllByText("Answer delivered to Regular shell.")).length).toBeGreaterThan(0);
    expect(state.answerSessionAttention).toHaveBeenLastCalledWith("ordinary", notice, [{ selected: [0] }]);
  });
  it("answers a question on a computer reached through a gateway and removes that route when the gateway drops", async () => {
    state.sessions = [session("fps", "fps_1", { bridgeId: "air" })];
    const notice = { type: "agent_needs_input" as const, title: "Quota", message: "Choose a budget", receivedAt: 10, attentionId: "q",
      prompt: { channel: "mail" as const, questions: [{ question: "Pause at?", options: [{ label: "40%" }], multiSelect: false, allowText: false }] } };
    state.activity = new Map([["fps", { activity: "idle", attention: notice }]]);
    let changeGateways: (ids: readonly string[]) => void = () => {};
    const transport = { getDirectlyReachableBridgeIds: () => ["bridge-a"], getMode: () => "direct", onModeChange: () => () => {},
      onBridgeReachabilityChange: () => () => {}, onDirectCommandBridgesChange: (listener: typeof changeGateways) => {
        changeGateways = listener; listener(["bridge-a"]); return () => {};
      },
    } as unknown as TerminalTransportApi;
    const setPeerRoutes = vi.fn();
    const client = { readPeerRoutes: async () => ({ bridgeId: "bridge-a", peers: [{ bridgeId: "air", label: "MacBook Air" }, { bridgeId: "stranger", label: "Other account" }] }),
      setPeerRoutes, securityRuntime: { state: () => ({ status: "offline" }), snapshot: () => [{ bridgeId: "air", status: "offline" }], onChange: () => () => {},
        bridge: (id: string) => id === "stranger" ? null : { permissions: ["read", "control"] }, identity: { endpoint: { id: "approved-browser" } } },
    } as unknown as MessageClient;
    render(<Dashboard client={client} connectionStatus="disconnected" connectionError={null} userId="owner" token="test"
      centrifugoUrl="ws://localhost" transport={transport} onDisconnect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Computers" }));
    const card = within(await screen.findByRole("region", { name: "MacBook Air" }));
    expect(card.getByText("Online via alpha")).toBeTruthy();
    expect((card.getByRole("button", { name: "New session" }) as HTMLButtonElement).disabled).toBe(false);
    expect(setPeerRoutes).toHaveBeenLastCalledWith(new Map([["air", "bridge-a"]]));
    fireEvent.click(screen.getByRole("button", { name: "Close computers" }));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    const inbox = within(screen.getByRole("region", { name: "Inbox" }));
    fireEvent.click(inbox.getByLabelText("40%")); fireEvent.click(inbox.getByRole("button", { name: "Send answer" }));
    expect((await inbox.findAllByText("Answer delivered to fps_1.")).length).toBeGreaterThan(0);
    expect(state.answerSessionAttention).toHaveBeenCalledExactlyOnceWith("fps", notice, [{ selected: [0] }]);
    act(() => changeGateways([]));
    expect(setPeerRoutes).toHaveBeenLastCalledWith(new Map());
    fireEvent.click(screen.getByRole("button", { name: "Computers" }));
    expect(screen.getByText("Unreachable")).toBeTruthy();
    expect(screen.getByText(/Last seen/)).toBeTruthy();
  });
  it("submits a prompted answer through answerSessionAttention and maps the delivery", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    state.answerSessionAttention.mockResolvedValue({ ok: true, delivery: "waiter" });
    dashboard();
    const notice = { type: "agent_needs_input" as const, title: "Question", message: "Pick one", receivedAt: 10, attentionId: "att-1",
      prompt: { channel: "mail" as const, questions: [{ question: "Which path?", options: [{ label: "Fast" }, { label: "Safe" }], multiSelect: false, allowText: false }] } };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    expect(within(screen.getByRole("region", { name: "Inbox" })).queryByRole("button", { name: "Send reply" })).toBeNull();
    fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByLabelText("Safe")); fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(state.answerSessionAttention).toHaveBeenCalledExactlyOnceWith("ordinary", notice, [{ selected: [1] }]));
    expect((await screen.findAllByText("Answer delivered to Regular shell.")).length).toBeGreaterThan(0);
  });
  it("re-reads the snapshot after a stamped reply so the item drops", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    dashboard();
    const notice = { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10, attentionId: "att-1", attentionSequence: 1 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Reply" }));
    fireEvent.change(within(screen.getByRole("region", { name: "Inbox" })).getByLabelText("Reply to Regular shell"), { target: { value: "hello" } });
    fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(state.refreshSessionAttention).toHaveBeenCalledWith("ordinary"));
  });
  it("names the computer when a reply fails", async () => {
    state.replyRefused = true;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    state.activity = new Map([["ordinary", { activity: "idle", attention: { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10, attentionId: "att-2", attentionSequence: 1 } }]]);
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    const inbox = within(screen.getByRole("region", { name: "Inbox" }));
    fireEvent.click(inbox.getByRole("button", { name: "Reply" }));
    fireEvent.change(inbox.getByLabelText("Reply to Regular shell"), { target: { value: "hello there" } });
    fireEvent.click(inbox.getByRole("button", { name: "Send reply" }));
    expect(await inbox.findByText("alpha needs an ftown upgrade before replies can be sent.")).toBeTruthy();
  });
  it("does not re-read after an unstamped reply", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    dashboard();
    const notice = { type: "agent_needs_input" as const, title: "Review", message: "Inspect", receivedAt: 10 };
    state.activity = new Map([["ordinary", { activity: "idle", attention: notice }]]);
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 1 waiting" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Reply" }));
    fireEvent.change(within(screen.getByRole("region", { name: "Inbox" })).getByLabelText("Reply to Regular shell"), { target: { value: "hello" } });
    fireEvent.click(within(screen.getByRole("region", { name: "Inbox" })).getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(state.rpcCommands).toContain("send_message"));
    expect(state.refreshSessionAttention).not.toHaveBeenCalled();
  });
});

describe("reconnect and refresh", () => {
  it.each([
    { desktop: true, local: false }, { desktop: false, local: false },
    { desktop: true, local: true }, { desktop: false, local: true },
  ])("reloads the current page on explicit action (desktop=$desktop, local=$local)", ({ desktop, local }) => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    // jsdom does not navigate documents, but emits this event when Location.reload
    // attempts a real reload. That checks the production handler without replacing it.
    const virtualConsole = (window as unknown as { _virtualConsole: {
      on(event: "jsdomError", handler: (error: Error) => void): void;
      off(event: "jsdomError", handler: (error: Error) => void): void;
    } })._virtualConsole;
    const errors: Error[] = [];
    const record = (error: Error) => errors.push(error);
    virtualConsole.on("jsdomError", record);
    try {
      localStorage.setItem("ftown:test-trust", "keep");
      sessionStorage.setItem("ftown:test-local-port", "keep");
      const { container } = dashboard(local);
      const desktopButton = container.querySelector<HTMLButtonElement>('.hidden button[aria-label="Reconnect and refresh"]')!;
      let action: HTMLButtonElement;
      if (desktop) {
        action = desktopButton;
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
        action = within(screen.getByRole("navigation", { name: "Dashboard actions" })).getByRole("button", { name: "Reconnect and refresh" });
      }
      if (desktop) {
        fireEvent.mouseEnter(action);
        expect(screen.getByRole("tooltip").textContent).toBe("Reconnect and refresh this page");
        fireEvent.mouseLeave(action);
      } else expect(action.title).toContain("reload this page");
      fireEvent.click(action);
      expect(errors.filter(error => error.message.includes("Not implemented: navigation"))).toHaveLength(1);
      expect(localStorage.getItem("ftown:test-trust")).toBe("keep");
      expect(sessionStorage.getItem("ftown:test-local-port")).toBe("keep");
      expect(state.stopSession).not.toHaveBeenCalled();
      expect(state.retrySession).not.toHaveBeenCalled();
    } finally {
      virtualConsole.off("jsdomError", record);
      sessionStorage.removeItem("ftown:test-local-port");
    }
  });
});

it("links the local dashboard back to workspaces and omits that switch inside a workspace", () => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  dashboard(true);
  const actions = () => within(screen.getByRole("navigation", { name: "Dashboard actions" }));
  expect(actions().getByRole("link", { name: "Open workspaces" }).getAttribute("href")).toBe("/workspace/connect");
  cleanup();
  dashboard(true, null, []);
  expect(actions().queryByRole("link", { name: "Open workspaces" })).toBeNull();
  expect(actions().queryByRole("link", { name: "Use Cloud" })).toBeNull();
});

describe("navigation and selected-session actions", () => {
  it("dismisses the mobile navigation disclosure and restores focus", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    dashboard();
    const trigger = screen.getByRole("button", { name: "Open navigation menu" });
    expect(screen.queryByRole("navigation", { name: "Dashboard actions" })).toBeNull();
    fireEvent.click(trigger);
    const nav = screen.getByRole("navigation", { name: "Dashboard actions" });
    const security = within(nav).getByRole("button", { name: "Open security" });
    fireEvent.mouseEnter(security);
    expect(screen.getByRole("tooltip").textContent).toBe("Security: computer and browser access");
    fireEvent.mouseLeave(security);
    expect(nav.getAttribute("role")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByRole("button", { name: "Connection status and diagnostics" }).querySelector("button")).toBeNull();
  });

  it("closes navigation before opening Security and preserves its return focus", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    dashboard();
    const trigger = screen.getByRole("button", { name: "Open navigation menu" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Open security" }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(await screen.findByRole("dialog", { name: "Security" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close security" }));
    expect(document.activeElement).toBe(trigger);
  });

  it.each([true, false])("targets the selected session in its header, with exclusive status actions (desktop=%s)", async desktop => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    state.sessions = [session("ordinary", "Regular shell"), session("completed", "Completed session", { status: "completed" }), session("failed", "Failed session", { status: "error" }), session("legacy", "Preserved run", { status: "error", loopId: "retired" })];
    dashboard();
    for (const [name, id, action] of [["Regular shell", "ordinary", "Stop"], ["Completed session", "completed", "Rerun"], ["Failed session", "failed", "Retry"]]) {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
      if (desktop) {
        const header = screen.getByRole("group", { name: "Selected session actions" });
        expect(within(header).getAllByRole("button")).toHaveLength(1);
        fireEvent.click(within(header).getByRole("button", { name: action }));
      } else {
        const item = headerAction(action === "Stop" ? "Stop session…" : `${action} session`)!;
        expect(screen.getAllByRole("menuitem")).toEqual([item]);
        fireEvent.click(item);
      }
      if (action === "Stop") fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
      expect(action === "Stop" ? state.stopSession : state.retrySession).toHaveBeenLastCalledWith(id);
      if (!desktop) {
        fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
        const workspaceHeader = screen.getByRole("region", { name: "Selected session header" });
        expect(screen.getAllByRole("group", { name: "Selected session actions" })).toHaveLength(1);
        fireEvent.click(within(workspaceHeader).getByRole("button", { name: action }));
        if (action === "Stop") fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
        expect(action === "Stop" ? state.stopSession : state.retrySession).toHaveBeenLastCalledWith(id);
      }
    }
    fireEvent.click(screen.getByRole("button", { name: /Preserved run/ }));
    expect(screen.queryByRole("button", { name: /^(Stop|Rerun|Retry)$/ })).toBeNull();
    const nav = document.getElementById("dashboard-navigation")!;
    expect(within(nav).queryByRole("button", { name: /^(Stop|Rerun|Retry)$/ })).toBeNull();
  });
});

describe("sidebar PR review navigation", () => {
  it.each([true, false])("opens the target session review from badge and menu, including from inbox (desktop=%s)", async desktop => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    state.sessions = [session("ordinary", "Regular shell"), session("target", "Target review", {
      pullRequestUrl: "https://github.com/Org/repo/pull/123", pullRequestReviewGeneration: "target-generation",
      preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" }] },
    })];
    const { container } = dashboard();
    fireEvent.click(screen.getByRole("button", { name: /Regular shell/ }));
    expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
    if (!desktop) fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 0 messages" }));
    expect(screen.getByRole("region", { name: "Inbox" })).toBeTruthy();
    if (!desktop) {
      fireEvent.click(screen.getByRole("button", { name: "Back to workspace" }));
      fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    }
    const target = container.querySelector<HTMLElement>('[data-session-row="target"]')!;
    fireEvent.click(within(target).getByRole("button", { name: /Review pull request: PR #123/ }));
    expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
    expect(screen.getByTestId("terminal").textContent).toBe("target");
    await waitFor(() => expect(screen.getByRole("tabpanel", { name: "PR review" })).toBeTruthy());
    if (!desktop) expect(screen.getByRole("tab", { name: "PR review" }).getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByRole("tabpanel", { name: "PR review" })).getByRole("link", { name: "Open on GitHub" }).getAttribute("href")).toBe("https://github.com/Org/repo/pull/123");
    if (desktop) fireEvent.click(within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Preview" }));
    else {
      fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
      fireEvent.click(screen.getByRole("tab", { name: /^Workspace/ }));
    }
    fireEvent.click(within(target).getByRole("button", { name: "Session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Review pull request" }));
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(screen.getByRole("tabpanel", { name: "PR review" })).toBeTruthy());
    if (!desktop) expect(screen.getByRole("tab", { name: "PR review" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("terminal").textContent).toBe("target");
  });
});

it("keeps terminal controls mounted when a compact desktop switches from preview to Terminal", async () => {
  state.sessions = [session("ordinary", "Regular shell", { preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" }] } })];
  dashboard();
  fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
  const tabs = screen.getByRole("tablist", { name: "Session view" });
  expect(within(tabs).getByRole("tab", { name: "Preview" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(within(tabs).getByRole("tab", { name: "Terminal" }));
  expect(within(screen.getByRole("tabpanel", { name: "Terminal" })).getByText("Session controls")).toBeTruthy();
});

describe("mobile copy and paste wiring", () => {
  function openOrdinary() {
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: /Regular shell/ }));
  }

  it("opens the copy sheet with a terminal snapshot and closes it", async () => {
    openOrdinary();
    expect(screen.queryByRole("dialog", { name: "Copy terminal text" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const dialog = await screen.findByRole("dialog", { name: "Copy terminal text" });
    expect(state.terminalGetText).toHaveBeenCalledWith({ maxLines: 2000 });
    expect(dialog.textContent).toContain("terminal output");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Copy terminal text" })).toBeNull());
  });

  it("routes the key-bar paste to the terminal handle", () => {
    openOrdinary();
    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    expect(state.terminalPaste).toHaveBeenCalledWith("pasted\ntext");
  });

  function openSession(id: string, name: string, fields: Partial<Session> = {}) {
    state.sessions.push(session(id, name, fields));
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(name) }));
  }

  it("sends Ctrl+V to the terminal once for a claude session's Host key", () => {
    openSession("claude-agent", "Claude agent", { shellType: "claude" });
    fireEvent.click(screen.getByRole("button", { name: "Host" }));
    expect(state.terminalSendInput).toHaveBeenCalledTimes(1);
    expect(state.terminalSendInput).toHaveBeenCalledWith("\x16");
    expect(state.terminalPaste).not.toHaveBeenCalled();
  });

  it("shows the Host key for a zai session", () => {
    openSession("zai-agent", "Zai agent", { shellType: "zai" });
    expect(screen.getByRole("button", { name: "Host" })).toBeTruthy();
  });

  it("hides the Host key for a shell session", () => {
    openOrdinary();
    expect(screen.queryByRole("button", { name: "Host" })).toBeNull();
  });

  it("hides the Host key for a session without shellType", () => {
    openSession("untyped", "Untyped session", { shellType: undefined });
    expect(screen.queryByRole("button", { name: "Host" })).toBeNull();
  });
});

describe.each(["compact", "mobile"] as const)("what arrives by itself covers no terminal (%s)", layout => {
  beforeEach(() => { useLayout(layout); fixtures(false); });
  const front = () => layout === "mobile" ? selectedPhoneTab() : selectedCompactTab();
  const tab = (name: string) => layout === "mobile" ? phoneTab(name) : within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name });
  const spoken = () => document.querySelector('[aria-live="polite"].inbox-visually-hidden')!.textContent;

  it("an item that loads after the agent was opened stays behind, and a tap on the agent brings it", async () => {
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    waiting({ ordinary: question("a") }); await refresh();
    expect(front()).toEqual(["Terminal"]);
    if (layout === "mobile") fireEvent.click(phoneTab(/^Workspace/));
    enter(/Regular shell/);
    expectShown(layout, "a");
  });

  it("the next item of the same agent stays behind too, but one that is there already takes the place of the answered one", async () => {
    waiting({ ordinary: question("a") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/); expectShown(layout, "a");
    waiting({ ordinary: question("b") }); await refresh(); expectShown(layout, "b");
    waiting({}); await refresh(); expectFallback(layout, false);
    waiting({ ordinary: question("c") }); await refresh(); expectArrived(layout, "c");
  });

  it("the Overview of a manager stays in front too", async () => {
    state.sessions = [session("boss", "Boss"), session("child", "Worker", { parentSessionId: "boss" })];
    const { refresh } = mountDashboard();
    enter(/Boss/);
    if (layout === "mobile") fireEvent.click(phoneTab("Overview"));
    expect(front()).toEqual(["Overview"]);
    waiting({ boss: question("a") }); await refresh();
    expect(front()).toEqual(["Overview"]); expect(tab("Waiting").textContent).toBe("Waiting1");
    state.sessions = state.sessions.map(item => item.id === "boss" ? { ...item, preview: demoPreview } : item); await refresh();
    expect(front()).toEqual(["Overview"]);
  });

  it("an item that came while the Inbox page was open does not cover the terminal when that page closes", async () => {
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox/ }));
    waiting({ ordinary: question("a") }); await refresh();
    fireEvent.click(screen.getByRole("button", { name: "Back to workspace" }));
    expectArrived(layout, "a");
  });

  it("says once that the open agent waits: not what was there before, not again, and the next one", async () => {
    waiting({ ordinary: question("old") });
    const { refresh } = mountDashboard();
    enter(/Regular shell/); await refresh();
    expect(spoken()).toBe("");
    waiting({}); state.activity = new Map([["ordinary", { activity: "idle" as const }]]); await refresh();
    waiting({ ordinary: question("a") }); await refresh();
    expect(spoken()).toBe("Regular shell is waiting for you");
    const words = document.querySelector('[aria-live="polite"].inbox-visually-hidden')!.firstElementChild;
    waiting({ ordinary: question("a") }); await refresh();
    expect(document.querySelector('[aria-live="polite"].inbox-visually-hidden')!.firstElementChild).toBe(words);
    waiting({ ordinary: question("b") }); await refresh();
    expect(document.querySelector('[aria-live="polite"].inbox-visually-hidden')!.firstElementChild).not.toBe(words);
    expect(spoken()).toBe("Regular shell is waiting for you");
  });

  it("does not say what a page that is loaded again hears first", async () => {
    state.activity = new Map();
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    waiting({ ordinary: question("a") }); await refresh();
    expect(spoken()).toBe(""); expect(tab("Waiting").textContent).toBe("Waiting1");
  });

  it("Open preview brings a preview from behind the terminal", async () => {
    fixtures(true); mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    if (layout === "compact") expect(screen.queryByRole("tablist", { name: "Session view" })).toBeNull(); else expect(front()).toEqual(["Terminal"]);
    fireEvent.click(headerAction("Open preview")!);
    expect(front()).toEqual(["Preview"]);
  });

  describe("an item that a notification names and that loads late", () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    beforeEach(() => { listeners.clear(); Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener), removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener) } }); });
    afterEach(() => { Reflect.deleteProperty(navigator, "serviceWorker"); });
    const tapped = async () => { const view = mountDashboard(); await act(async () => { for (const listener of [...listeners]) listener({ data: { type: "ftown-open-session", sessionId: "ordinary", attentionId: "att-a" } } as MessageEvent); }); return view; };

    it("comes to the front, once", async () => {
      const { refresh } = await tapped();
      expect(screen.getByTestId("terminal").textContent).toBe("ordinary");
      waiting({ ordinary: question("a") }); await refresh(); expectShown(layout, "a");
      waiting({}); await refresh(); waiting({ ordinary: question("b") }); await refresh(); expectArrived(layout, "b");
    });
    it("stays behind when another item comes first or the person did something since", async () => {
      const { refresh } = await tapped();
      waiting({ ordinary: question("b") }); await refresh(); expect(front()).toEqual(["Terminal"]);
      fireEvent.keyDown(screen.getByTestId("terminal"), { key: "l" });
      waiting({ ordinary: question("a") }); await refresh(); expect(front()).toEqual(["Terminal"]);
    });
  });
});

it("a window that gets narrow by itself keeps the terminal in front, unless the person chose something else", () => {
  let tell: ResizeObserverCallback = () => {};
  const width = (width: number) => act(() => tell([{ contentRect: DOMRect.fromRect({ width }) } as ResizeObserverEntry], null as unknown as ResizeObserver));
  for (const chooses of [false, true]) {
    useLayout("compact"); fixtures(true); waiting({ ordinary: question("a") });
    vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { if (callback.toString().includes("setWidth")) tell = callback; } observe() {} unobserve() {} disconnect() {} });
    mountDashboard(); width(900); enter(/Regular shell/); expectShown("wide", "a");
    if (chooses) { fireEvent.click(screen.getByRole("button", { name: "Close waiting" })); fireEvent.click(headerAction("Waiting for you")!); }
    width(500);
    expect(selectedCompactTab()).toEqual([chooses ? "Waiting" : "Terminal"]);
    cleanup();
  }
});

describe("preview auto-open rule", () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  it("keeps the selected mobile Terminal tab when the agent republishes a preview", async () => {
    useLayout("mobile");
    fixtures(false);
    const { refresh } = mountDashboard();
    enter(/Regular shell/);

    fixtures(false, { preview: demoPreview });
    await refresh();
    expect(selectedPhoneTab()).toEqual(["Terminal"]);
    const said = () => document.getElementById(phoneTab("Preview").getAttribute("aria-describedby") ?? "")?.textContent;
    expect(said()).toBe("New preview");
    fireEvent.click(phoneTab("Preview")); expect(said()).toBeUndefined();
    fireEvent.click(phoneTab("Terminal")); expect(said()).toBeUndefined();

    const updated = { id: uuid(2), files: [{ id: uuid(12), fileName: "updated.html", kind: "html" as const }] };
    fixtures(false, { preview: updated });
    await refresh();
    expect(selectedPhoneTab()).toEqual(["Terminal"]);

    fixtures(false);
    await refresh();
    fixtures(false, { preview: { ...updated, id: uuid(3) } });
    await refresh();
    expect(selectedPhoneTab()).toEqual(["Terminal"]);
    fireEvent.click(phoneTab("Preview"));
    expect(within(screen.getByRole("tabpanel", { name: "Session preview" })).getByText("updated.html")).toBeTruthy();
  });

  it("keeps an explicitly chosen Terminal tab when the first preview arrives on mobile", async () => {
    useLayout("mobile");
    fixtures(false);
    const { refresh } = mountDashboard();
    enter(/Regular shell/);
    fireEvent.click(phoneTab("Terminal"));

    fixtures(false, { preview: demoPreview });
    await refresh();
    expect(phoneTab("Preview").getAttribute("aria-selected")).toBe("false");
    expect(selectedPhoneTab()).toEqual(["Terminal"]);
  });

  it("auto-opens only on no-preview-before; a closed preview stays closed until its revision changes", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const initialPreview = { id: uuid(1), files: [{ id: uuid(11), fileName: "a.html", kind: "html" as const }] };
    state.sessions = [session("ordinary", "Regular shell", { preview: initialPreview })];
    const { rerender } = dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    // initially auto-opened: Open preview button not present, Preview tab selected
    expect(screen.queryByRole("button", { name: "Open preview" })).toBeNull();
    const tabs = screen.getByRole("tablist", { name: "Session view" });
    expect(within(tabs).getByRole("tab", { name: "Preview" }).getAttribute("aria-selected")).toBe("true");
    // close preview
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open preview" })).toBeTruthy());
    // file added: new set id, extra file
    const extended = { id: uuid(2), files: [{ id: uuid(11), fileName: "a.html", kind: "html" as const }, { id: uuid(12), fileName: "c.html", kind: "html" as const }] };
    state.sessions = [session("ordinary", "Regular shell", { preview: extended })];
    rerender(<Dashboard client={ { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }), snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "approved-browser" } } } } as unknown as MessageClient } connectionStatus="connected" connectionError={null} userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={vi.fn()} localMode={false} />);
    await act(async () => {});
    // a changed revision is new content: it shows again instead of staying hidden
    expect(screen.queryByRole("button", { name: "Open preview" })).toBeNull();
    // It covers no terminal by itself in this narrow window: its tab says that there is something new.
    expect(selectedCompactTab()).toEqual(["Terminal"]);
    const tab = within(screen.getByRole("tablist", { name: "Session view" })).getByRole("tab", { name: "Preview" }); expect(document.getElementById(tab.getAttribute("aria-describedby")!)?.textContent).toBe("New preview");
    fireEvent.click(tab); expect(tab.getAttribute("aria-describedby")).toBeNull();
    expect(screen.getByRole("button", { name: "Close preview" })).toBeTruthy();
  });

  it("re-opens after clear then re-add", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const p1 = { id: uuid(1), files: [{ id: uuid(11), fileName: "a.html", kind: "html" as const }] };
    state.sessions = [session("ordinary", "Regular shell", { preview: p1 })];
    const { rerender } = dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /Regular shell/ }));
    expect(screen.queryByRole("button", { name: "Open preview" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open preview" })).toBeTruthy());
    // clear
    state.sessions = [session("ordinary", "Regular shell", {})];
    rerender(<Dashboard client={ { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }), snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "approved-browser" } } } } as unknown as MessageClient } connectionStatus="connected" connectionError={null} userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={vi.fn()} localMode={false} />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Open preview" })).toBeNull();
    // re-add
    const p2 = { id: uuid(3), files: [{ id: uuid(21), fileName: "x.md", kind: "markdown" as const }] };
    state.sessions = [session("ordinary", "Regular shell", { preview: p2 })];
    rerender(<Dashboard client={ { securityRuntime: { ownerId: "00000000-0000-4000-8000-000000000001", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }), snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "approved-browser" } } } } as unknown as MessageClient } connectionStatus="connected" connectionError={null} userId="user" token="test" centrifugoUrl="ws://localhost" transport={null} onDisconnect={vi.fn()} localMode={false} />);
    await act(async () => {});
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open preview" })).toBeNull());
    expect(screen.getByRole("tablist", { name: "Session view" })).toBeTruthy();
  });
});

describe("trackIdleSince", () => {
  const activity = (entries: Array<[string, Pick<SessionActivity, "activity">]>): Map<string, Pick<SessionActivity, "activity">> => new Map(entries);

  it("stamps the moment a session becomes idle and keeps it while it stays idle", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-11-13T10:00:00.000Z"));
    try {
      const first = trackIdleSince({}, activity([["a", { activity: "thinking" }]]));
      expect(first).toEqual({});
      const stamped = trackIdleSince(first, activity([["a", { activity: "idle" }]]));
      expect(stamped.a).toBe("2026-11-13T10:00:00.000Z");
      // Still idle, possibly via a new activity map: the stamp survives.
      expect(trackIdleSince(stamped, activity([["a", { activity: "idle" }]]))).toBe(stamped);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the stamp when the session stops being idle or leaves the map", () => {
    const stamped = { a: "2026-11-13T10:00:00.000Z", b: "2026-11-13T09:00:00.000Z" };
    expect(trackIdleSince(stamped, activity([["a", { activity: "tool_use" }], ["b", { activity: "idle" }]]))).toEqual({ b: "2026-11-13T09:00:00.000Z" });
    expect(trackIdleSince(stamped, activity([["b", { activity: "idle" }]]))).toEqual({ b: "2026-11-13T09:00:00.000Z" });
    expect(trackIdleSince(stamped, activity([]))).toEqual({});
  });

  it("returns the previous object untouched when nothing changed", () => {
    const stamped = { a: "2026-11-13T10:00:00.000Z" };
    expect(trackIdleSince(stamped, activity([["a", { activity: "idle" }]]))).toBe(stamped);
    expect(trackIdleSince({}, activity([["a", { activity: "thinking" }]]))).toEqual({});
  });
});

it("offers to unlock the bridge that requires a fresh passkey", () => {
  const connect = vi.fn();
  dashboard(true, null, [
    { bridgeId: "offline", label: "Offline Mac", privateOnly: false, online: false, terminalGeneration: 0 },
    { bridgeId: "locked", label: "Mac Studio", privateOnly: false, online: false, terminalGeneration: 0, needsUnlock: true },
  ], connect);
  expect(screen.getByText("Mac Studio requires a fresh passkey confirmation.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Unlock with passkey" }));
  expect(connect).toHaveBeenCalledExactlyOnceWith("locked");
});

it("shows the time since a session's last activity in the list", () => {
  state.lastActivity = new Map([["ordinary", { at: Date.now() - 12 * 60_000, offset: 0 }]]);
  dashboard();
  expect(screen.getByLabelText("Last active 12m ago")).toBeTruthy();
});

describe("jump keys", () => {
  const search = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
  const next = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "J", code: "KeyJ", ctrlKey: true, shiftKey: true });
  const field = () => screen.getByRole("combobox", { name: "Search sessions and actions" });
  const optionElements = () => within(screen.getByRole("dialog", { name: "Jump to a session" })).getAllByRole("option");
  const options = () => optionElements().map(option => option.textContent);
  const question = (title: string, receivedAt: number, extra = {}) => ({ activity: "idle", attention: { type: "ask_user", title, message: "", receivedAt, ...extra } }) as SessionActivity;
  const selected = () => screen.getByTestId("terminal").textContent;

  it("finds a session by its name, project or computer and opens it with Enter", () => {
    state.sessions = [session("one", "Invoice export", { projectName: "billing" }), session("two", "Login page", { projectName: "web" })];
    dashboard();
    search();
    expect(document.activeElement).toBe(field());
    fireEvent.change(field(), { target: { value: "web alpha" } });
    expect(options()[0]).toContain("Login page");
    expect(options().join()).not.toContain("Invoice export");
    expect(field().getAttribute("aria-activedescendant")).toBe(optionElements()[0].id);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.queryByRole("combobox", { name: "Search sessions and actions" })).toBeNull();
    expect(selected()).toBe("two");
    expect(state.terminalFocus).toHaveBeenCalled();
  });

  it("works while the terminal has the focus, and the terminal does not get the key", () => {
    dashboard();
    fireEvent.click(screen.getByText("Regular shell", { exact: true }));
    const terminal = screen.getByTestId("terminal");
    const typed = vi.fn();
    terminal.addEventListener("keydown", typed);
    terminal.focus();
    search();
    expect(field()).toBeTruthy();
    expect(typed).not.toHaveBeenCalled();
    search();
    expect(screen.queryByRole("dialog", { name: "Jump to a session" })).toBeNull();
    for (const key of ["k", "j"]) {
      const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
      terminal.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(typed).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog", { name: "Jump to a session" })).toBeNull();
  });

  const finished = (receivedAt: number) => question("Work complete", receivedAt, { type: "agent_needs_input", message: "All done." });
  it("goes round the questions in the order of the inbox, and skips finished work and what waits with a parent", () => {
    state.sessions = [...state.sessions, session("done", "Finished one")];
    state.activity = new Map([
      ["ordinary", question("Older", 1)],
      ["worker", question("Newer", 2)],
      ["legacy", question("With parent", 3, { route: "parent", routedTo: "ordinary" })],
      ["done", finished(4)],
    ]);
    dashboard();
    for (const id of ["ordinary", "worker", "ordinary", "worker"]) {
      next();
      expect(selected()).toBe(id);
    }
  });

  it("goes to finished work, the newest first, once no question is left", () => {
    state.activity = new Map([
      ["ordinary", finished(1)],
      ["worker", finished(2)],
      ["legacy", question("With parent", 3, { route: "parent", routedTo: "ordinary" })],
    ]);
    dashboard();
    for (const id of ["worker", "ordinary", "worker"]) {
      next();
      expect(selected()).toBe(id);
    }
  });

  it("says so when no session needs the user", () => {
    dashboard();
    next();
    expect(screen.getByText("No session needs you")).toBeTruthy();
  });

  it("does nothing while another window is open", () => {
    state.activity = new Map([["worker", question("Newer", 2)]]);
    dashboard();
    fireEvent.contextMenu(screen.getByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    search();
    next();
    expect(screen.queryByRole("combobox", { name: "Search sessions and actions" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Remove “Regular shell”?" })).toBeTruthy();
    expect(selected()).not.toBe("worker");
  });

  it("offers the common actions", () => {
    dashboard();
    search();
    expect(options().slice(-3).map(text => text?.replace("Ctrl+Shift+J", ""))).toEqual(["New session", "Next session that needs me", "Open inbox"]);
    fireEvent.click(screen.getByRole("option", { name: "New session" }));
    expect(screen.getByText("New Session")).toBeTruthy();
  });

  it("opens the inbox by typing its name", () => {
    dashboard();
    search();
    fireEvent.change(field(), { target: { value: "inbox" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.getByRole("button", { name: "Back to workspace" })).toBeTruthy();
  });
});

describe("jump keys, further cases", () => {
  const press = (key: "J" | "K", extra = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ctrlKey: true, shiftKey: true, ...extra });
  const field = () => screen.queryByRole("combobox", { name: "Search sessions and actions" });

  const chosen = () => within(screen.getByRole("dialog", { name: "Jump to a session" })).queryByRole("option", { selected: true });

  it("does not take the Enter that ends a word of an input method", () => {
    dashboard();
    press("K");
    fireEvent.keyDown(field()!, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(field()!, { key: "Enter", isComposing: true });
    expect(field()).toBeTruthy();
    fireEvent.keyDown(field()!, { key: "Enter", keyCode: 13 });
    expect(field()).toBeNull();
  });

  it("chooses nothing when nothing matches, until an arrow key picks an action", () => {
    dashboard();
    press("K");
    fireEvent.change(field()!, { target: { value: "zzz" } });
    expect(chosen()).toBeNull();
    expect(field()!.hasAttribute("aria-activedescendant")).toBe(false);
    fireEvent.keyDown(field()!, { key: "Enter" });
    expect(field()).toBeTruthy();
    fireEvent.keyDown(field()!, { key: "ArrowDown" });
    expect(chosen()?.textContent).toBe("New session");
    fireEvent.change(field()!, { target: { value: "zzzz" } });
    fireEvent.keyDown(field()!, { key: "ArrowUp" });
    expect(chosen()).toBe(within(screen.getByRole("dialog", { name: "Jump to a session" })).getAllByRole("option").at(-1));
  });

  it("acts once while the key is held", () => {
    dashboard();
    press("K");
    press("K", { repeat: true });
    expect(field()).toBeTruthy();
  });

  it("does nothing while a row menu is open", () => {
    dashboard();
    fireEvent.contextMenu(screen.getByRole("button", { name: /Regular shell/ }));
    press("K");
    expect(field()).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Remove" })).toBeTruthy();
  });

  it("does nothing while the Hand off window is open", () => {
    state.activity = new Map([["worker", { activity: "idle", attention: { type: "ask_user", title: "Which?", message: "", receivedAt: 1 } } as SessionActivity]]);
    state.sessions = [session("ordinary", "Regular shell", { block: { reason: "usage_limit", detectedAt: "2026-10-16T00:00:00Z" } as Session["block"] }), session("worker", "Worker")];
    dashboard();
    fireEvent.contextMenu(screen.getByRole("button", { name: /Regular shell/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hand off" }));
    press("J");
    press("K");
    expect(field()).toBeNull();
    expect(screen.getByRole("dialog", { name: "Hand off session" })).toBeTruthy();
    expect(screen.getByTestId("terminal").textContent).not.toBe("worker");
  });

  it("shows the board or the inbox, never both", async () => {
    state.projects = [{ id: "00000000-0000-4000-8000-0000000000aa", name: "Web", bridgeId: "bridge-a", homeRevision: 1 }];
    dashboard();
    const go = async (text: string, option: string) => {
      press("K");
      fireEvent.change(field()!, { target: { value: text } });
      await screen.findByRole("option", { name: option });
      fireEvent.keyDown(field()!, { key: "Enter" });
    };
    const inboxOpen = () => screen.queryByRole("region", { name: "Inbox" }) !== null;
    const boardOpen = () => screen.queryByRole("heading", { name: /^Web\s*board$/ }) !== null;
    await go("open inbox", "Open inbox");
    expect([inboxOpen(), boardOpen()]).toEqual([true, false]);
    await go("board web", "Board: Web");
    expect([inboxOpen(), boardOpen()]).toEqual([false, true]);
    await go("open inbox", "Open inbox");
    expect([inboxOpen(), boardOpen()]).toEqual([true, false]);
  });

  it("does not offer a new session without a computer", () => {
    const bridges = state.bridges;
    state.bridges = [];
    try {
      dashboard();
      press("K");
      expect(screen.queryByRole("option", { name: "New session" })).toBeNull();
    } finally { state.bridges = bridges; }
  });
});

describe("while the dashboard is connecting", () => {
  it("says Connecting until the computers and their sessions are known", () => {
    state.sessions = []; state.presenceLoaded = false; state.listing = "waiting";
    const view = dashboard();
    expect(screen.getByText("Connecting…")).toBeTruthy();
    expect(screen.queryByText("No sessions yet")).toBeNull();
    view.unmount();
    state.presenceLoaded = true;
    const second = dashboard();
    expect(screen.getByText("Connecting…")).toBeTruthy();
    second.unmount();
    state.listing = "silent";
    const third = dashboard();
    expect(screen.getByText("The computers did not answer. Reconnect to try again.")).toBeTruthy();
    third.unmount();
    state.listing = "done";
    dashboard();
    expect(screen.getByText("No sessions yet")).toBeTruthy();
  });

  it("names a connected computer whose sessions could not be loaded, and no other", () => {
    state.listing = "done"; state.missingLists = new Map([["bridge-a", "failed"], ["not-connected", "failed"]]);
    dashboard();
    expect(screen.getAllByText(/could not be loaded/).map(note => note.textContent)).toEqual([expect.stringMatching(/^The sessions on \S+ could not be loaded/)]);
    expect(screen.queryByText(/not-connected/)).toBeNull();
  });

  it("does not say Connecting for ever when no computer is on", () => {
    state.sessions = []; state.listing = "waiting";
    const bridges = state.bridges;
    state.bridges = [];
    try {
      dashboard();
      expect(screen.getByText("No sessions yet")).toBeTruthy();
      cleanup();
      const computer = { bridgeId: "bridge-a", label: "alpha", privateOnly: false, online: false, terminalGeneration: 0 };
      const view = dashboard(true, null, [computer]);
      expect(screen.getByText("No sessions yet")).toBeTruthy();
      view.unmount();
      dashboard(true, null, [{ ...computer, connecting: true }]);
      expect(screen.getByText("Connecting…")).toBeTruthy();
    } finally { state.bridges = bridges; }
  });
});

it("has Return to computers in the menu of a phone", () => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  dashboard(true, null, [{ bridgeId: "bridge-a", label: "alpha", privateOnly: false, online: true, terminalGeneration: 0 }]);
  fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
  expect(within(screen.getByRole("navigation", { name: "Dashboard actions" })).getByRole("button", { name: "Return to computers" })).toBeTruthy();
});

it("says in the menu what leaving does", () => {
  const { rerender, shown } = dashboard(true);
  fireEvent.click(screen.getByRole("button", { name: "Account: user" })); expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  rerender(cloneElement(shown, { leaveLabel: "Disconnect and clear saved data" })); expect(screen.getByRole("button", { name: "Disconnect and clear saved data" })).toBeTruthy();
});

it("keeps the terminal on the page when its computer is connected anew", () => {
  const computer = { bridgeId: "bridge-a", label: "alpha", privateOnly: false, online: true, path: "Encrypted relay" as const, terminalGeneration: 1 };
  const view = dashboard(true, null, [computer]); fireEvent.click(screen.getByRole("button", { name: /Regular shell/ }));
  const before = screen.getByTestId("terminal"); expect(before.textContent).toBe("ordinary"); expect(before.dataset.connection).toBe("1");
  view.rerender(cloneElement(view.shown, { workspaceComputers: [{ ...computer, terminalGeneration: 2 }] }));
  expect(screen.getByTestId("terminal")).toBe(before); expect(before.dataset.connection).toBe("2");
});

describe("the Stop and Remove question", () => {
  const ask = (item: "Stop" | "Remove", name = /Regular shell/) => {
    fireEvent.contextMenu(screen.getByRole("button", { name }));
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
  };

  it.each(["Stop", "Remove"] as const)("%s sends nothing once the computer is offline, and says so", item => {
    const bridges = state.bridges;
    const client = { securityRuntime: { ownerId: "o", state: (bridgeId: string) => ({ bridgeId, status: "ready", endpoint: null }),
      snapshot: () => [], onChange: () => () => {}, bridge: () => ({ permissions: ["read", "control"], endpoint: { id: "bridge-key" } }), identity: { endpoint: { id: "e" } } } } as unknown as MessageClient;
    const view = () => <Dashboard client={client} connectionStatus="connected" connectionError={null} userId="user" token="t" centrifugoUrl="ws://localhost" transport={null} onDisconnect={vi.fn()} localMode={false} accountId={null} />;
    try {
      const page = render(view());
      ask(item);
      state.bridges = [];
      page.rerender(view());
      const dialog = within(screen.getByRole("dialog", { name: `${item} “Regular shell”?` }));
      expect(dialog.getByText(/is offline/)).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name: `${item} session` }));
      expect(state.stopSession).not.toHaveBeenCalled();
      expect(state.removeSession).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: `${item} “Regular shell”?` })).toBeTruthy();
      state.bridges = bridges;
      page.rerender(view());
      fireEvent.click(dialog.getByRole("button", { name: `${item} session` }));
      expect(item === "Stop" ? state.stopSession : state.removeSession).toHaveBeenCalledTimes(1);
    } finally { state.bridges = bridges; }
  });

  it("also asks for a session that is still starting", () => {
    state.sessions = [session("starting", "Starting up", { status: "pending" })];
    dashboard();
    ask("Stop", /Starting up/);
    expect(state.stopSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(state.stopSession).toHaveBeenCalledWith("starting");
  });

  it("takes a click outside as no", () => {
    dashboard();
    ask("Remove");
    fireEvent.click(screen.getByRole("dialog", { name: "Remove “Regular shell”?" }));
    expect(screen.queryByRole("dialog", { name: "Remove “Regular shell”?" })).toBeNull();
    expect(state.removeSession).not.toHaveBeenCalled();
  });

  it("moves the focus to the next row after a removal, or to the one before at the end", () => {
    dashboard();
    const focused = () => document.activeElement?.closest<HTMLElement>("[data-session-row]")?.dataset.sessionRow;
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-session-row]")).map(row => row.dataset.sessionRow!);
    const names: Record<string, RegExp> = { ordinary: /Regular shell/, legacy: /Preserved run/, worker: /project-t42-implement/ };
    ask("Remove", names[rows[0]]);
    fireEvent.click(screen.getByRole("button", { name: "Remove session" }));
    expect(focused()).toBe(rows[1]);
    ask("Remove", names[rows[2]]);
    fireEvent.click(screen.getByRole("button", { name: "Remove session" }));
    expect(focused()).toBe(rows[1]);
  });
});

describe("room for the terminal on a phone", () => {
  const computers = [
    { bridgeId: "bridge-a", label: "Linux builder", privateOnly: false, online: true, path: "Encrypted relay" as const, terminalGeneration: 0 },
    { bridgeId: "bridge-b", label: "Old laptop", privateOnly: false, online: false, terminalGeneration: 0 },
  ];
  const layout = (desktop: boolean) => { window.matchMedia = vi.fn().mockReturnValue({ matches: desktop, addEventListener: vi.fn(), removeEventListener: vi.fn() }); };

  it("moves the session's details and actions into the menu, with its live state in the bar", () => {
    layout(false);
    state.sessions = [session("one", "Flaky test", { account: "work" })];
    state.activity = new Map([["one", { activity: "thinking" } as SessionActivity]]);
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: /Flaky test/ }));
    const bar = within(screen.getByRole("region", { name: "Terminal session header" }));
    expect(bar.getByRole("status", { name: "Thinking" })).toBeTruthy();
    expect(bar.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.click(bar.getByRole("button", { name: "Session details and actions" }));
    expect(bar.getByText("linux-builder · P2P")).toBeTruthy(); expect(bar.getByText("Account: work")).toBeTruthy();
    fireEvent.click(bar.getByRole("menuitem", { name: "Stop session…" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(state.stopSession).toHaveBeenLastCalledWith("one");
  });

  it("shows in the bar that the session's computer is offline", () => {
    layout(false);
    const bridges = state.bridges;
    try {
      state.bridges = [];
      state.sessions = [session("one", "Flaky test")];
      dashboard();
      fireEvent.click(screen.getByRole("button", { name: /Flaky test/ }));
      const bar = within(screen.getByRole("region", { name: "Terminal session header" }));
      // Only the dot stands before the name, so that the name can be read.
      const dot = bar.getByRole("img", { name: /offline/i });
      expect(dot.textContent).toBe(""); expect(dot.closest("section")!.querySelector("[data-offline-badge]")).toBeNull();
      expect(document.querySelectorAll("[data-offline-badge]").length).toBeGreaterThan(0); // the list keeps its words
      fireEvent.click(bar.getByRole("button", { name: "Session details and actions" }));
      expect((bar.getByRole("menuitem", { name: "Stop session…" }) as HTMLButtonElement).disabled).toBe(true);
    } finally { state.bridges = bridges; }
  });

  it("closes the menu when another session is selected", () => {
    layout(false);
    state.sessions = [session("one", "Flaky test"), session("two", "Login page")];
    dashboard();
    fireEvent.click(screen.getByRole("button", { name: /Flaky test/ }));
    fireEvent.click(screen.getByRole("button", { name: "Session details and actions" }));
    expect(screen.getByRole("menuitem", { name: "Stop session…" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Login page/, hidden: true }));
    expect(screen.getByTestId("terminal").textContent).toBe("two");
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  it("says in the top bar how many computers are online instead of the connection type", () => {
    layout(false); dashboard(true, null, computers);
    const button = screen.getByRole("button", { name: "Computers" });
    expect(button.textContent).toContain("1 of 2 computers");
    expect(within(screen.getByRole("group", { name: "Connection overview" })).getByRole("status").className).toContain("max-md:sr-only");
  });

  it("shows the connection type on a larger screen in the size of the text around it", () => {
    layout(true); dashboard(true, null, computers);
    const overview = within(screen.getByRole("group", { name: "Connection overview" }));
    expect(overview.getByRole("status").textContent).toBe("Encrypted relay");
    expect(overview.getByRole("status").className).toContain("text-[11px]");
  });

  it("has what changes with the connection left of everything that can be pressed", () => {
    const before = (first: Element, second: Element) => !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    const parts = () => { const overview = within(screen.getByRole("group", { name: "Connection overview" })); return { overview, button: overview.getByRole("button", { name: "Computers" }) }; };
    layout(true); dashboard(true, null, computers);
    const status = parts().overview.getByRole("status");
    expect(before(status, parts().button)).toBe(true);
    // The words give way when there is little room, not the button; then the title has them.
    expect(status.className).toContain("truncate"); expect(status.title).toBe("Encrypted relay");
    expect(parts().button.parentElement!.className).toContain("md:shrink-0");
    cleanup(); dashboard();
    const { overview, button } = parts();
    for (const sign of ["No selected Local terminal", "No selected P2P terminal"]) expect(before(overview.getByRole("img", { name: sign }), button)).toBe(true);
    // The button has a number in it and changes its own width.
    expect(before(button, overview.getByRole("group", { name: /^Cloud/ }))).toBe(true);
  });
});

const computer = (bridgeId: string, label: string, path: "Direct connection" | "Encrypted relay", terminalGeneration = 1) => ({ bridgeId, label, path, privateOnly: false, online: true, terminalGeneration });
it("names on a board the way to the computer of the board, not to the one of the selected session", async () => {
  state.keepSend = true;
  state.projects = [{ id: "p", name: "Tooling", bridgeId: "bridge-b" }] as typeof state.projects;
  const bridges = state.bridges;
  state.bridges = [...bridges, { ...bridges[0], clientId: "client-b", bridgeId: "bridge-b", hostname: "attic" }];
  onTestFinished(() => { state.bridges = bridges; });
  const view = dashboard(false, null, [computer("bridge-a", "desk", "Direct connection"), computer("bridge-b", "attic", "Encrypted relay")]);
  const overview = () => within(screen.getByRole("group", { name: "Connection overview" })).getByRole("status").textContent;
  fireEvent.click((await screen.findAllByText("Regular shell"))[0]);
  expect(overview()).toBe("Direct connection");
  const board = await waitFor(() => { const found = document.querySelector<HTMLButtonElement>("button[data-project-board]"); expect(found).toBeTruthy(); return found!; });
  await act(async () => { fireEvent.click(board); });
  expect(overview()).toBe("attic · Encrypted relay");
  // A new connection to that computer: its board and its projects are read again, those of the other one are not.
  const reads = () => ["get_project_board", "list_projects"].map(type => state.rpcCommands.filter(sent => sent === type).length);
  const [boards, lists] = reads();
  await act(async () => { view.rerender(cloneElement(view.shown, { workspaceComputers: [computer("bridge-a", "desk", "Direct connection"), computer("bridge-b", "attic", "Direct connection", 2)] })); });
  expect(reads()).toEqual([boards + 1, lists + 1]);
  expect(overview()).toBe("attic · Direct connection");
});

it("asks a computer for its load at once over a new connection, and keeps the last one until then", async () => {
  state.load = 91;
  const one = [computer("bridge-a", "desk", "Encrypted relay", 1)];
  const view = dashboard(false, null, one);
  fireEvent.click(screen.getByRole("button", { name: "Computers" }));
  expect(await screen.findByText("91% busy")).toBeTruthy();
  const asked = () => state.rpcCommands.filter(type => type === "get_host_resources").length;
  const before = asked();
  state.load = 12;
  await act(async () => { view.rerender(cloneElement(view.shown, { workspaceComputers: [computer("bridge-a", "desk", "Direct connection", 2)] })); });
  expect(asked()).toBe(before + 1);
  expect(screen.getByText("12%")).toBeTruthy();
});

describe("the map as the page", () => {
  // The page loads the map late. Without this the first test would wait for its files too, on a busy machine longer than its limit.
  beforeAll(async () => { await import("@/components/map"); }, 60_000);

  const start = async () => {
    localStorage.setItem("ftown:map2:user", "true");
    state.sessions = [session("boss", "Boss", { projectName: "Lantern" }), session("child", "Worker", { parentSessionId: "boss", projectName: "Lantern" })];
    dashboard();
    const open = await screen.findByRole("button", { name: /^Boss, / }, { timeout: 10_000 });
    return { open, face: open.closest<HTMLElement>(".m2")! };
  };
  afterEach(() => { localStorage.clear(); window.history.replaceState(null, ""); });

  it("keeps the place in an open board when its project moves to another computer", async () => {
    const project = { id: "00000000-0000-4000-8000-0000000000aa", name: "Lantern", bridgeId: "bridge-a", homeRevision: 1 }; state.projects = [project];
    vi.useFakeTimers({ shouldAdvanceTime: true }); onTestFinished(() => { vi.useRealTimers(); state.projects = null; });
    useLayout("wide"); await start(); const tab = () => screen.getByRole("button", { name: "Discussion" }).getAttribute("aria-pressed");
    fireEvent.click(await screen.findByRole("button", { name: "Discussion of Lantern" })); expect(tab()).toBe("true"); const before = document.querySelector(".project-workspace");
    state.projects = [{ ...project, bridgeId: "bridge-b", homeRevision: 2 }]; await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(document.querySelector(".project-workspace")).not.toBe(before); expect(tab()).toBe("true");
  });

  it.each(["wide", "mobile"] as const)("%s: opens an agent and comes back, and the terminal is never made anew", async layout => {
    useLayout(layout);
    const { open } = await start(), terminal = screen.getByTestId("terminal");
    expect(screen.queryByRole("region", { name: "Map of your agents" }) === null).toBe(layout === "mobile");
    expect(screen.queryByRole("button", { name: "Create a new session" })).toBeNull();
    expect(terminal.closest("main")!.className).toMatch(/(^| )hidden( |$)/);
    fireEvent.click(open);
    expect(terminal.textContent).toBe("boss");
    expect(terminal.closest("main")!.className).not.toMatch(/hidden/);
    window.history.back();
    await waitFor(() => expect(terminal.closest("main")!.className).toMatch(/(^| )hidden( |$)/));
    expect(screen.getByTestId("terminal")).toBe(terminal);
    expect(terminal.textContent).toBe("boss");
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    fireEvent.click(await screen.findByRole("button", { name: "Classic view" }));
    expect(screen.getByRole("button", { name: "Create a new session" })).toBeTruthy();
    expect(screen.getByTestId("terminal")).toBe(terminal);
    expect(terminal.textContent).toBe("boss");
  });
  it.each(["wide", "mobile"] as const)("%s: is never empty while the map's code is on its way", async layout => {
    useLayout(layout);
    localStorage.setItem("ftown:map2:user", "true");
    state.sessions = [session("one", "One")];
    dashboard();
    expect(screen.getByText("Loading the map…").getAttribute("role")).toBe("status");
    await screen.findByRole("button", { name: /^One, / }, { timeout: 10_000 });
    expect(screen.queryByText("Loading the map…")).toBeNull();
  });
  it("follows the device from the first moment, also while the map's code is on its way, and is dark with today's page", async () => {
    const look = () => document.documentElement.dataset.look; onTestFinished(() => { delete document.documentElement.dataset.look; });
    useLayout("wide"); localStorage.setItem("ftown:map2:user", "true"); state.sessions = [session("one", "One")];
    dashboard();
    expect(screen.getByText("Loading the map…")).toBeTruthy(); expect(look()).toBeUndefined();
    await screen.findByRole("button", { name: /^One, / }, { timeout: 10_000 }); expect(look()).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Menu" })); fireEvent.click(await screen.findByRole("button", { name: "Classic view" }));
    expect(screen.getByRole("button", { name: "Create a new session" })).toBeTruthy(); expect(look()).toBe("dark");
  });
  it("says nothing of the map on today's page", () => { dashboard(); expect(screen.queryByText("Loading the map…")).toBeNull(); });
  it("shows the map's own number in the title, and today's again after switching it off", async () => {
    useLayout("wide");
    document.title = "ftown";
    state.sessions = [session("one", "One", { card: { state: "waiting_review", headline: "Please look", updatedAt: "2026-12-28T13:00:00Z" } })];
    localStorage.setItem("ftown:map2:user", "true");
    dashboard();
    await screen.findByRole("button", { name: /^One, / }, { timeout: 10_000 });
    await waitFor(() => expect(document.title).toBe("(1) ftown"));
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    fireEvent.click(await screen.findByRole("button", { name: "Classic view" }));
    await waitFor(() => expect(document.title).toBe("ftown"));
  });
  it("has the notification settings once, also while the inbox is open on the map", async () => {
    useLayout("wide");
    vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default" }));
    localStorage.setItem("ftown:map2:user", "true");
    state.sessions = [session("one", "One")];
    dashboard(false, null, []);
    await screen.findByRole("button", { name: /^One, / }, { timeout: 10_000 });
    const settings = () => screen.getAllByRole("button", { name: "Enable desktop notifications", hidden: true });
    expect(settings()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox, / }));
    expect(settings()).toHaveLength(1);
    expect(settings()[0].closest(".m2")).not.toBeNull();
  });
  it("shows and folds all workers with Shift+W from any agent, and those of one manager with W", async () => {
    useLayout("wide");
    const { open } = await start();
    const worker = () => screen.queryByRole("button", { name: /^Worker, / });
    const plain = open.closest<HTMLElement>("[data-tile]")!;
    open.focus();
    fireEvent.keyDown(open, { key: "W", shiftKey: true });
    expect(worker()).not.toBeNull();
    fireEvent.keyDown(worker()!, { key: "W", shiftKey: true });
    expect(worker()).toBeNull();
    fireEvent.keyDown(within(plain).getByRole("button", { name: /^Boss, / }), { key: "w" });
    expect(worker()).not.toBeNull();
  });
  it.each(["wide", "mobile"] as const)("%s: the bar over the terminal leads back, follows the agent and its news, and today's bar returns with today's page", async layout => {
    useLayout(layout);
    const { open } = await start(), terminal = screen.getByTestId("terminal");
    const header = () => screen.getByTestId("terminal-header");
    fireEvent.click(open);
    expect(within(header()).getByRole("heading").textContent).toBe("Boss");
    fireEvent.click(within(header()).getByRole("button", { name: "More about Boss" }));
    const menu = screen.getByRole("menu", { name: "Session actions" });
    expect(menu.textContent).toContain("Direct connection");
    expect(menu.textContent).toContain("3K in");
    expect(within(menu).getByRole("menuitem", { name: "Rename" })).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.click(within(header()).getByRole("button", { name: "Back to the map" }));
    await waitFor(() => expect(terminal.closest("main")!.className).toMatch(/(^| )hidden( |$)/));
    expect(screen.getByTestId("terminal")).toBe(terminal);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    fireEvent.click(await screen.findByRole("button", { name: "Classic view" }));
    expect(screen.queryByTestId("terminal-header")).toBeNull();
  });
  it.each(["wide", "mobile"] as const)("%s: a question stands once, in one line below the terminal, and today's pane returns with today's page", async layout => {
    useLayout(layout);
    state.activity = new Map([["boss", { activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: 1 } }]]);
    const { open } = await start();
    fireEvent.click(open);
    const band = screen.getByRole("region", { name: "Open message" });
    expect(band.textContent).toContain("Which port?");
    expect(pane()).toBeNull();
    expect(document.getElementById("session-terminal-panel")!.hidden).toBe(false);
    fireEvent.click(within(screen.getByTestId("terminal-header")).getByRole("button", { name: "Back to the map" }));
    fireEvent.click(await screen.findByRole("button", { name: "Menu" }));
    fireEvent.click(await screen.findByRole("button", { name: "Classic view" }));
    expect(screen.queryByRole("region", { name: "Open message" })).toBeNull();
    if (layout === "wide") expect(pane()).not.toBeNull();
  });
  it.each(["wide", "mobile"] as const)("%s: over a terminal the bar says how many others wait, and opens the inbox", async layout => {
    useLayout(layout);
    const { open } = await start();
    fireEvent.click(open);
    const header = () => screen.getByTestId("terminal-header");
    expect(within(header()).queryByRole("button", { name: /waits? for you$/ })).toBeNull();
    cleanup(); window.history.replaceState(null, "");
    state.activity = new Map([["boss", { activity: "idle", attention: { type: "agent_needs_input", title: "Mine", message: "", receivedAt: 1 } }], ["child", { activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: 1 } }]]);
    fireEvent.click((await start()).open);
    fireEvent.click(within(header()).getByRole("button", { name: "1 other agent waits for you" }));
    const panel = screen.getByRole("dialog", { name: "Inbox" });
    expect(panel.textContent).toContain("Which port?");
    // The terminal keeps its place and its size.
    expect(screen.getByRole("region", { name: /^Session workspace/ }).style.display).toBe("flex");
    state.terminalFocus.mockClear();
    vi.mocked(window.requestAnimationFrame).mockImplementation(run => { run(0); return 1; });
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull();
    if (layout === "wide") expect(state.terminalFocus).toHaveBeenCalled(); else expect(state.terminalFocus).not.toHaveBeenCalled();
    expect(within(header()).getByRole("heading").textContent).toBe("Boss");
  });
  it("on a phone one bar has the way back and the views, and no row stands above it", async () => {
    useLayout("mobile"); const header = () => screen.getByTestId("terminal-header");
    const { open } = await start();
    fireEvent.click(open); // It has a worker, so there is the overview.
    const row = screen.getByRole("tablist", { name: "Workspace navigation" }); expect(header().contains(row)).toBe(true);
    expect(within(row).getAllByRole("tab").map(tab => tab.getAttribute("aria-label"))).toEqual(["Overview", "Terminal"]);
    // The same bar stands above the Overview, with the terminal behind it.
    const bar = header(); fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(header()).toBe(bar); expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true"); expect(bar.closest(".session-terminal-pane")).toBeNull();
    fireEvent.click(within(header()).getByRole("button", { name: /^Back to the map/ }));
    cleanup(); window.history.replaceState(null, "");
    localStorage.setItem("ftown:map2:user", "true");
    state.sessions = [session("one", "One")];
    dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /^One, / }, { timeout: 10_000 }));
    expect(screen.queryByRole("tablist", { name: "Workspace navigation" })).toBeNull();
    expect(within(screen.getByTestId("terminal-header")).getByRole("button", { name: "Back to the map" })).toBeTruthy();
  });
  it("finished news is no question below the terminal", async () => {
    useLayout("wide");
    state.activity = new Map([["boss", { activity: "idle", attention: { type: "agent_needs_input", title: "Work complete", message: "All the changes are in the main branch.", receivedAt: 1, attentionId: "done-1" } }]]);
    const { open } = await start();
    fireEvent.click(open);
    expect(screen.queryByRole("region", { name: "Open message" })).toBeNull();
  });
  it.each(["wide", "mobile"] as const)("%s: an opened agent has the keyboard at once, but on a phone no keys come up", async layout => {
    useLayout(layout);
    const later: FrameRequestCallback[] = [], frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(run => later.push(run));
    try {
      const { open } = await start();
      state.terminalFocus.mockClear();
      open.focus(); fireEvent.click(open);
      // Not within the key press that opened it.
      expect(state.terminalFocus).not.toHaveBeenCalled();
      act(() => later.splice(0).forEach(run => run(0)));
      expect(state.terminalFocus).toHaveBeenCalledTimes(layout === "wide" ? 1 : 0);
    } finally { frame.mockRestore(); }
  });
  it("has the agent chosen that was open, after coming back", async () => {
    useLayout("wide");
    const { open } = await start();
    fireEvent.click(open);
    window.history.back();
    await waitFor(() => expect(document.activeElement?.closest<HTMLElement>("[data-tile]")?.dataset.tile).toBe("boss"));
  });
  it("on a phone, the count at the top goes to what waits in the list", async () => {
    useLayout("mobile");
    state.activity = new Map([["child", { activity: "idle", attention: { type: "agent_needs_input", title: "Question", message: "Which name?", receivedAt: 1, attentionId: "a1" } }]]);
    await start();
    fireEvent.click(screen.getByRole("button", { name: /^1 agent asks you/ }));
    expect(document.activeElement?.textContent).toContain("Which name?");
  });
  it("opens the Inbox in a panel of the map, and today's page has none beside it", async () => {
    useLayout("wide");
    const { face } = await start();
    fireEvent.click(screen.getByRole("button", { name: /^Inbox, / }));
    expect((await screen.findByRole("dialog", { name: "Inbox" })).closest(".m2")).not.toBeNull(); expect(face.style.display).toBe("block");
    expect(screen.getAllByRole("heading", { name: /^Inbox/ }).length).toBeGreaterThan(0);
    expect(screen.getByTestId("terminal").closest("main")!.className).toMatch(/(^| )hidden( |$)/);
  });
  it("can be switched on in the menu, with the open agent still open", async () => {
    useLayout("wide");
    state.sessions = [session("boss", "Boss")];
    dashboard();
    fireEvent.click(await screen.findByRole("button", { name: /Boss/ }));
    const terminal = screen.getByTestId("terminal");
    fireEvent.click(screen.getByRole("button", { name: "Account: user" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Map view" }).at(-1)!);
    await screen.findByRole("region", { name: "Map of your agents" });
    expect(screen.getByTestId("terminal")).toBe(terminal);
    expect(terminal.textContent).toBe("boss");
  });
});

describe("the map as the page: nobody loses the way", () => {
  beforeAll(async () => { await import("./map"); }, 60_000);
  const ON = "ftown:map2:user";
  const listeners = new Set<(event: MessageEvent) => void>();
  beforeEach(() => {
    localStorage.setItem(ON, "true"); listeners.clear();
    state.sessions = [session("boss", "Boss", { projectName: "Lantern" }), session("child", "Worker", { parentSessionId: "boss", projectName: "Lantern" })];
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, run: (event: MessageEvent) => void) => listeners.add(run), removeEventListener: (_: string, run: (event: MessageEvent) => void) => listeners.delete(run), getRegistration: async () => undefined, ready: new Promise(() => {}) } });
  });
  afterEach(() => { localStorage.clear(); window.history.replaceState(null, "", "/"); Reflect.deleteProperty(navigator, "serviceWorker"); });
  /** The browser goes back a moment after it was asked. A step that a test began must not arrive in the next one. Each test has an entry below its own, or no step would come. */
  const steps = { asked: 0, arrived: 0 }, count = () => { steps.arrived++; };
  beforeEach(() => { window.history.pushState(null, "", "/"); steps.asked = steps.arrived = 0; const back = window.history.back; vi.spyOn(window.history, "back").mockImplementation(() => { steps.asked++; back.call(window.history); }); window.addEventListener("popstate", count); });
  afterEach(async () => { await waitFor(() => expect(steps.arrived).toBeGreaterThanOrEqual(steps.asked), { timeout: 10_000 }); window.removeEventListener("popstate", count); vi.mocked(window.history.back).mockRestore(); });
  const start = async () => { const view = dashboard(); await screen.findByRole("button", { name: /^Boss, / }, { timeout: 10_000 }); return view; };
  const covered = () => /(^| )hidden( |$)/.test(screen.getByTestId("terminal").closest("main")!.className);
  const ask = () => { state.activity = new Map([["boss", { activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: 1, attentionId: "att-1" } }]]); };
  /** The agent is in front, with the bar that leads back. */
  const opened = async () => {
    await waitFor(() => { expect(screen.getByTestId("terminal").textContent).toBe("boss"); expect(within(screen.getByTestId("terminal-header")).getByRole("button", { name: "Back to the map" })).toBeTruthy(); }, { timeout: 10_000 });
    expect(covered()).toBe(false);
  };

  it.each([["wide", {}], ["mobile", {}], ["wide", { attentionId: "att-1" }], ["mobile", { attentionId: "att-1" }]] as const)("%s: a notification brings its agent to the front, %o", async (layout, item) => {
    useLayout(layout); ask(); await start(); fireEvent.keyDown(document.body, { key: "Shift" }); // What was done before the notification does not count.
    await act(async () => { for (const run of [...listeners]) run({ data: { type: "ftown-open-session", sessionId: "boss", ...item } } as MessageEvent); });
    await opened();
  });
  it.each([["wide", ""], ["mobile", ""], ["wide", "&attention=att-1"], ["mobile", "&attention=att-1"]] as const)("%s: a link brings its agent to the front, also when the list is quicker than the map: ?session=boss%s", async (layout, item) => {
    useLayout(layout); ask(); window.history.replaceState(null, "", `/dashboard?session=boss${item}`);
    dashboard(); await opened();
    fireEvent.click(within(screen.getByTestId("terminal-header")).getByRole("button", { name: "Back to the map" }));
    await waitFor(() => expect(covered()).toBe(true));
    expect(window.location.search).toBe("");
  });
  it.each(["wide", "mobile"] as const)("%s: when the open agent is gone the map is there again and says who", async layout => {
    useLayout(layout); const view = await start(); fireEvent.click(screen.getByRole("button", { name: /^Boss, / }));
    state.sessions = [session("other", "Other")];
    await act(async () => { view.rerender(cloneElement(view.shown)); });
    await waitFor(() => expect(covered()).toBe(true));
    expect(screen.getByText("Boss is no longer in the list.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /^Other, / }));
    expect(covered()).toBe(false); expect(screen.queryByText("Boss is no longer in the list.")).toBeNull();
  });
  it.each(["wide", "mobile"] as const)("%s: a list that is missing is said, and can be asked for again", async layout => {
    useLayout(layout); state.missingLists = new Map([["bridge-a", "failed"]]); await start();
    const said = screen.getByText(/could not be loaded/); expect(said.closest(".m2")).not.toBeNull();
    fireEvent.click(within(said.parentElement!).getByRole("button", { name: "Try again" })); expect(state.refreshSessions).toHaveBeenCalledWith("bridge-a");
  });
  it.each(["wide", "mobile"] as const)("%s: an empty map says why it is empty", async layout => {
    useLayout(layout); state.sessions = []; state.listing = "silent"; const view = dashboard();
    expect(await screen.findByText("The computers did not answer. Reconnect to try again.", {}, { timeout: 10_000 })).toBeTruthy();
    state.listing = "done"; await act(async () => { view.rerender(cloneElement(view.shown)); });
    expect(screen.getByText("No agents yet")).toBeTruthy();
  });
  it.each(["wide", "mobile"] as const)("%s: a reload with an agent that is not in the list yet shows the map, and then the agent", async layout => {
    useLayout(layout); window.history.replaceState({ ftownMap: { at: "late", above: true } }, ""); const view = await start();
    expect(screen.getByText("Opening the agent that was open…")).toBeTruthy(); expect(covered()).toBe(true);
    state.sessions = [...state.sessions, session("late", "Late")]; await act(async () => { view.rerender(cloneElement(view.shown)); });
    await waitFor(() => expect(covered()).toBe(false)); expect(screen.getByTestId("terminal").textContent).toBe("late");
    expect(screen.queryByText("Opening the agent that was open…")).toBeNull();
  });
  it("can load the page again: in the menu, and where the map says it", async () => {
    useLayout("wide"); state.sessions = []; state.listing = "silent"; dashboard();
    expect(await screen.findByRole("button", { name: "Reconnect" }, { timeout: 10_000 })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Menu" })); expect(screen.getByRole("button", { name: /^Reconnect and refresh/ })).toBeTruthy();
  });
  it.each(["wide", "mobile"] as const)("%s: a lost line to the hub is said with its reason, and the computers are not called connected", async layout => {
    useLayout(layout); const { shown, rerender } = await start();
    expect(screen.getByRole("button", { name: /^Computers, all 1 connected/ })).toBeTruthy(); expect(screen.queryByText(/Solo hub/)).toBeNull();
    await act(async () => { rerender(cloneElement(shown, { connectionStatus: "error", connectionError: "Solo access key expired." })); });
    expect(await screen.findByText("No connection to your Solo hub. Solo access key expired.", {}, { timeout: 4_000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Computers, 1 of 1 offline/ })).toBeTruthy();
    await act(async () => { rerender(cloneElement(shown)); });
    expect(screen.queryByText(/Solo hub/)).toBeNull(); expect(screen.getByRole("button", { name: /^Computers, all 1 connected/ })).toBeTruthy();
  });
  it("closes how to connect a computer again", async () => {
    useLayout("wide"); await start(); fireEvent.click(screen.getByRole("button", { name: "Menu" })); fireEvent.click(screen.getByRole("button", { name: "Connect a computer" }));
    fireEvent.click(within(screen.getByText(/^Connect a computer:/)).getByRole("button", { name: "Close" })); expect(screen.queryByText(/^Connect a computer:/)).toBeNull();
  });
  it.each(["wide", "mobile"] as const)("%s: with all projects hidden the map says so and shows them again", async layout => {
    useLayout(layout); state.sessions = [session("boss", "Boss", { projectName: "Lantern" })]; localStorage.setItem("ftown:hiddenProjects", JSON.stringify(["Lantern"]));
    dashboard(); expect(await screen.findByText("All projects are hidden.", {}, { timeout: 10_000 })).toBeTruthy(); expect(screen.queryByText("No agents yet")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show them" })); expect(await screen.findByRole("button", { name: /^Boss, / })).toBeTruthy();
  });
  describe("a hidden project", () => {
    const hide = () => { localStorage.setItem("ftown:hiddenProjects", JSON.stringify(["Lantern"])); state.sessions = [...state.sessions, session("other", "Other", { projectName: "Harbour" })]; };
    const mapThere = () => screen.findByRole("button", { name: /^Other, / }, { timeout: 10_000 });
    const notify = (item = {}) => act(async () => { for (const run of [...listeners]) run({ data: { type: "ftown-open-session", sessionId: "boss", ...item } } as MessageEvent); });
    const redraw = (view: ReturnType<typeof dashboard>) => act(async () => { view.rerender(cloneElement(view.shown)); });

    it.each([["wide", {}], ["mobile", {}], ["wide", { attentionId: "att-1" }], ["mobile", { attentionId: "att-1" }]] as const)("%s: its agent opened from a notification stays open, %o", async (layout, item) => {
      useLayout(layout); ask(); hide(); const view = dashboard(); await mapThere(); fireEvent.keyDown(document.body, { key: "Shift" });
      await notify(item); await opened(); await redraw(view); await opened();
      expect(screen.queryByText("Boss is no longer in the list.")).toBeNull();
    });
    it.each(["wide", "mobile"] as const)("%s: its agent is still open after a reload, and goes when it is really gone", async layout => {
      useLayout(layout); hide(); window.history.replaceState({ ftownMap: { at: "boss", above: true } }, ""); const view = dashboard(); await opened();
      state.sessions = state.sessions.filter(row => row.id === "other"); await redraw(view);
      await waitFor(() => expect(covered()).toBe(true)); expect(screen.getByTestId("terminal").textContent).toBe("");
    });
    it.each(["wide", "mobile"] as const)("%s: its agent opened by a link before the map's code is there stays open", async layout => {
      useLayout(layout); hide(); window.history.replaceState(null, "", "/dashboard?session=boss"); dashboard(); await opened();
    });
    it("its question is in the inbox of the map", async () => {
      useLayout("wide"); ask(); hide(); dashboard(); await mapThere();
      fireEvent.click(screen.getByRole("button", { name: /^Inbox, / }));
      expect(within(await screen.findByRole("dialog", { name: "Inbox" })).getByText("Which port?")).toBeTruthy();
    });
    it.each([true, false])("the jump key goes only to agents of shown projects, map on: %s", async on => {
      useLayout("wide"); ask(); hide(); if (!on) localStorage.removeItem(ON); dashboard(); if (on) await mapThere();
      const jump = () => fireEvent.keyDown(window, { key: "J", code: "KeyJ", ctrlKey: true, shiftKey: true });
      jump(); expect(screen.getByTestId("terminal").textContent).toBe("");
      state.activity = new Map([...state.activity, ["other", { activity: "idle", attention: { type: "agent_needs_input", title: "And here?", message: "", receivedAt: 2, attentionId: "att-2" } }]]);
      cleanup(); dashboard(); if (on) await mapThere(); jump(); expect(screen.getByTestId("terminal").textContent).toBe("other");
    });
    it.each([[true, "Lantern", 0], [false, "Lantern", 0], [true, "Moon", 1], [false, "Moon", 1]] as const)("sends no notification, map on: %s, hidden: %s", async (on, hidden, times) => {
      useLayout("wide"); hide(); localStorage.setItem("ftown:hiddenProjects", JSON.stringify([hidden])); if (!on) localStorage.removeItem(ON);
      const sent = vi.fn(); vi.stubGlobal("Notification", Object.assign(function Notification(...all: unknown[]) { sent(...all); }, { permission: "granted" }));
      localStorage.setItem("ftown.workspace.notifications.v1.user", "1");
      Object.assign(navigator.serviceWorker, { getRegistration: async () => undefined });
      const away = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      try {
        const view = dashboard(false, null, []); if (on) await mapThere();
        state.activity = new Map([["boss", { activity: "idle", attention: { type: "agent_needs_input", title: "Which port?", message: "", receivedAt: Date.now() + 60_000, attentionId: "att-1" } }]]);
        await redraw(view); await act(async () => {}); expect(sent).toHaveBeenCalledTimes(times);
      } finally { away.mockRestore(); }
    });
    const pickHide = async (project: string) => { fireEvent.click(screen.getByRole("button", { name: `More about ${project}` })); fireEvent.click(await screen.findByRole("menuitem", { name: "Hide project" })); };
    const shownRow = (name: string) => screen.queryByRole("button", { name: new RegExp(`^${name}, `) });
    const stored = () => JSON.parse(localStorage.getItem("ftown:hiddenProjects") ?? "[]");
    it.each(["wide", "mobile"] as const)("%s: is hidden from its menu, with its open agent still open, and comes back with Undo", async layout => {
      useLayout(layout); ask(); hide(); localStorage.removeItem("ftown:hiddenProjects"); await start();
      fireEvent.click(shownRow("Boss")!); await opened(); fireEvent.click(within(screen.getByTestId("terminal-header")).getByRole("button", { name: "Back to the map" })); await waitFor(() => expect(covered()).toBe(true));
      await pickHide("Lantern"); await waitFor(() => expect(shownRow("Boss")).toBeNull()); expect(stored()).toEqual(["Lantern"]);
      expect(screen.getByTestId("terminal").textContent).toBe("boss"); expect(screen.queryByText("Boss is no longer in the list.")).toBeNull();
      const line = screen.getByText("Lantern is hidden on the map and in the list.").parentElement!; expect(line.contains(document.activeElement)).toBe(false);
      expect(screen.getAllByRole("button", { name: "1 waiting agent is in a hidden project. Show it" }).length).toBeGreaterThan(0);
      fireEvent.click(within(line).getByRole("button", { name: "Undo" })); await waitFor(() => expect(shownRow("Boss")).toBeTruthy());
      expect(stored()).toEqual([]); expect(screen.queryByText(/is hidden on the map/)).toBeNull(); expect(screen.getByTestId("terminal").textContent).toBe("boss");
    });
    it("has one line for the project hidden last, which goes when it is shown by another way", async () => {
      useLayout("wide"); hide(); localStorage.removeItem("ftown:hiddenProjects"); await start();
      await pickHide("Lantern"); await waitFor(() => expect(shownRow("Boss")).toBeNull()); await pickHide("Harbour");
      expect(await screen.findByText("Harbour is hidden on the map and in the list.")).toBeTruthy(); expect(screen.queryByText(/^Lantern is hidden/)).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Show them" })); await waitFor(() => expect(shownRow("Boss")).toBeTruthy());
      expect(screen.queryByText(/is hidden on the map/)).toBeNull(); expect(stored()).toEqual([]);
    });
    it("moves up and down from its menu, in the same order as in the list", async () => {
      useLayout("mobile"); hide(); localStorage.removeItem("ftown:hiddenProjects"); await start();
      const order = () => screen.getAllByRole("heading", { level: 2 }).map(item => item.textContent).filter(text => text === "Lantern" || text === "Harbour");
      const choose = async (project: string, name: string) => { fireEvent.click(screen.getByRole("button", { name: `More about ${project}` })); return screen.findByRole<HTMLButtonElement>("menuitem", { name }); };
      expect(order()).toEqual(["Lantern", "Harbour"]); expect((await choose("Lantern", "Move up")).disabled).toBe(true); fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
      await waitFor(() => expect(order()).toEqual(["Harbour", "Lantern"])); fireEvent.click(await choose("Lantern", "Move up")); await waitFor(() => expect(order()).toEqual(["Lantern", "Harbour"]));
    });
    it("counts in the title of the page, and \"Show it\" brings the project and goes there", async () => {
      useLayout("wide"); document.title = "ftown"; ask(); hide(); dashboard(); await mapThere(); await waitFor(() => expect(document.title).toBe("(1) ftown"));
      fireEvent.click(screen.getByRole("button", { name: "1 waiting agent is in a hidden project. Show it" })); await waitFor(() => expect(shownRow("Boss")).toBeTruthy());
      await waitFor(() => expect(document.activeElement?.closest<HTMLElement>("[data-tile]")?.dataset.tile).toBe("boss")); expect(document.title).toBe("(1) ftown"); expect(stored()).toEqual([]);
    });
    it("keeps a half answer to its question while the map is off and on again", async () => {
      useLayout("wide"); ask(); hide(); dashboard(); await mapThere();
      const field = async () => { fireEvent.click(screen.getByRole("button", { name: /^Inbox, / })); const panel = await screen.findByRole("dialog", { name: "Inbox" }), reply = within(panel).queryByRole("button", { name: "Reply" }); if (reply) fireEvent.click(reply); return within(panel).getByRole<HTMLTextAreaElement>("textbox"); };
      fireEvent.change(await field(), { target: { value: "half a sen" } }); fireEvent.click(within(screen.getByRole("dialog", { name: "Inbox" })).getByRole("button", { name: /^Close/ }));
      fireEvent.click(screen.getByRole("button", { name: "Menu" })); fireEvent.click(await screen.findByRole("button", { name: "Classic view" }));
      expect(screen.queryByText("Which port?")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Account: user" })); fireEvent.click(screen.getAllByRole("button", { name: "Map view" }).at(-1)!); await mapThere();
      expect((await field()).value).toBe("half a sen");
    });
    it("today's page is as before: hiding closes the open agent, and its question is not counted", async () => {
      useLayout("wide"); localStorage.setItem(ON, "false"); document.title = "ftown"; ask(); hide(); localStorage.removeItem("ftown:hiddenProjects"); dashboard();
      fireEvent.click((await screen.findAllByRole("button", { name: /Boss/ }))[0]);
      expect(screen.getByTestId("terminal").textContent).toBe("boss"); await waitFor(() => expect(document.title).toBe("(1) ftown"));
      fireEvent.click(screen.getByRole("button", { name: "More actions for Lantern" })); fireEvent.click(await screen.findByRole("menuitem", { name: "Hide project" }));
      await waitFor(() => expect(screen.getByTestId("terminal").textContent).toBe("")); expect(document.title).toBe("ftown");
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/ })); expect(screen.queryByText("Which port?")).toBeNull();
    });
  });
  const late = async (layout: "wide" | "mobile", props = {}) => {
    useLayout(layout); vi.mocked(window.requestAnimationFrame).mockImplementation(run => { queueMicrotask(() => run(0)); return 1; });
    window.history.replaceState({ ftownMap: { at: "late", above: true } }, ""); ask(); const view = await start(); await act(async () => { view.rerender(cloneElement(view.shown, props)); });
    return async () => { state.terminalFocus.mockClear(); state.sessions = [...state.sessions, session("late", "Late", { projectName: "Lantern" })]; await act(async () => { view.rerender(cloneElement(view.shown, props)); }); await act(async () => { await new Promise(done => setTimeout(done, 50)); }); };
  };
  it.each([["wide", "note"], ["mobile", "note"], ["wide", "inbox"], ["mobile", "inbox"]] as const)("%s: an agent of a reload that comes late takes nothing from somebody who types in the %s, and is offered", async (layout, place) => {
    const arrive = await late(layout);
    fireEvent.click(place === "note" ? document.querySelector<HTMLElement>(".m2-note")! : screen.getByRole("button", { name: /^Inbox, / }));
    const panel = await screen.findByRole("dialog"), reply = within(panel).queryByRole("button", { name: "Reply" }); if (reply) fireEvent.click(reply);
    const field = within(panel).getByRole("textbox"); act(() => field.focus()); fireEvent.change(field, { target: { value: "half a sen" } });
    expect(screen.getByText("The agent that was asked for is not in the list yet.")).toBeTruthy();
    await arrive();
    expect(state.terminalFocus).not.toHaveBeenCalled(); expect(field.isConnected).toBe(true); expect(document.activeElement).toBe(field); expect(covered()).toBe(true);
    fireEvent.click(within(screen.getByText("Late is there now.").parentElement!).getByRole("button", { name: "Open it" }));
    expect(covered()).toBe(false); expect(screen.getByTestId("terminal").textContent).toBe("late"); expect(screen.queryByText("Late is there now.")).toBeNull();
  });
  it("unlocking a computer beside the map does not stop the agent of a reload", async () => {
    const connect = vi.fn(), arrive = await late("wide", { onConnectWorkspaceBridge: connect, workspaceComputers: [
      { bridgeId: "bridge-a", label: "Mac Studio", privateOnly: false, online: true, terminalGeneration: 0 }, { bridgeId: "locked", label: "Laptop", privateOnly: false, online: false, terminalGeneration: 0, needsUnlock: true }] });
    const unlock = screen.getByRole("button", { name: "Unlock with passkey" }); fireEvent.pointerDown(unlock); fireEvent.click(unlock); expect(connect).toHaveBeenCalledOnce();
    await arrive(); expect(covered()).toBe(false); expect(screen.getByTestId("terminal").textContent).toBe("late");
  });
  const GONE = "Boss is no longer in the list.";
  it.each([["wide", "refused"], ["mobile", "refused"], ["wide", "away"], ["mobile", "away"]] as const)("%s: an agent that Remove did not take away is not told as gone: %s", async (layout, how) => {
    useLayout(layout); const view = await start(), before = state.sessions; fireEvent.click(screen.getByRole("button", { name: /^Boss, / })); await opened();
    // The page takes the agent out at once when its computer is there. Else it stays.
    state.removeSession.mockImplementationOnce(() => { if (how === "refused") state.sessions = before.filter(row => row.id !== "boss"); });
    fireEvent.click(within(screen.getByTestId("terminal-header")).getByRole("button", { name: /More|actions/i })); fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove session" })); expect(state.removeSession).toHaveBeenCalledOnce();
    await waitFor(() => expect(covered()).toBe(true));
    const again = async () => { await act(async () => { view.rerender(cloneElement(view.shown)); }); };
    if (how === "refused") { expect(screen.getByText(GONE)).toBeTruthy(); state.sessions = before; await again(); }
    expect(screen.queryByText(GONE)).toBeNull(); expect(await screen.findByRole("button", { name: /^Boss, / }, { timeout: 10_000 })).toBeTruthy();
    // Later, on the map, it is taken away by somebody else: nothing old comes up again.
    state.sessions = before.filter(row => row.id !== "boss"); await again(); expect(screen.queryByText(GONE)).toBeNull();
  });
  it("letters typed on when the open agent goes are no commands of the map, until the line is closed", async () => {
    useLayout("wide"); vi.mocked(window.requestAnimationFrame).mockImplementation(run => { queueMicrotask(() => run(0)); return 1; });
    const view = await start(); fireEvent.click(screen.getByRole("button", { name: /^Boss, / })); state.sessions = [session("other", "Other")];
    await act(async () => { view.rerender(cloneElement(view.shown)); }); await waitFor(() => expect(covered()).toBe(true));
    const line = screen.getByText("Boss is no longer in the list.").parentElement!; expect(document.activeElement).toBe(line);
    for (const key of ["m", "n", "q", "/", " ", "Enter"]) fireEvent.keyDown(document.activeElement!, { key });
    expect(screen.queryByRole("dialog")).toBeNull(); expect(covered()).toBe(true);
    fireEvent.keyDown(line, { key: "Escape" }); expect(screen.queryByText("Boss is no longer in the list.")).toBeNull();
    fireEvent.keyDown(document.body, { key: "m" }); expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy();
  });

  describe("nothing that arrives by itself takes the keyboard or the front from somebody who types", () => {
    type Page = Awaited<ReturnType<typeof start>>;
    const question = (id: string, attentionId: string, message: string): SessionActivity => ({ activity: "idle", attention: { type: "agent_needs_input", title: "Question", message, receivedAt: 1, attentionId } });
    const draw = async (page: Page, props = {}) => { await act(async () => { page.rerender(cloneElement(page.shown, props)); }); await act(async () => { await new Promise(done => setTimeout(done, 30)); }); };
    const typeIn = (field: HTMLElement) => { act(() => field.focus()); fireEvent.change(field, { target: { value: "half a sen" } }); fireEvent.keyDown(field, { key: "t" }); return field; };
    const replyIn = (panel: HTMLElement) => { const reply = within(panel).queryAllByRole("button", { name: "Reply" })[0]; if (reply) fireEvent.click(reply); return within(panel).getAllByRole("textbox")[0]; };
    const openInbox = async () => { fireEvent.click(screen.getByRole("button", { name: /^Inbox, / })); return replyIn(await screen.findByRole("dialog", { name: "Inbox" })); };
    const places: Record<string, () => Promise<HTMLElement> | HTMLElement> = {
      "a note": () => { fireEvent.click(document.querySelector<HTMLElement>(".m2-note")!); return replyIn(screen.getByRole("dialog")); },
      "the inbox": openInbox,
      "the search": async () => { fireEvent.click(screen.getByRole("button", { name: "Find an agent" })); return screen.findByRole("combobox"); },
      "a dialog": async () => { fireEvent.click(screen.getByRole("button", { name: "Menu" })); fireEvent.click(screen.getByRole("button", { name: "New project" })); return within(await screen.findByRole("dialog")).getAllByRole("textbox")[0]; },
      "the answer line": () => { fireEvent.click(screen.getByRole("button", { name: /^Boss, / })); fireEvent.click(within(screen.getByRole("region", { name: "Open message" })).getByRole("button", { name: "Show" })); return replyIn(screen.getByRole("region", { name: "Open message" })); },
    };
    const arrivals: Record<string, (page: Page) => Promise<void>> = {
      "the agent of a reload": async page => { state.sessions = [...state.sessions, session("late", "Late")]; await draw(page); },
      "a newer question": async page => { state.activity = new Map([["boss", question("boss", "att-2", "And which name?")], ["child", question("child", "att-3", "May I?")]]); await draw(page); },
      "the end of the question": async page => { state.activity = new Map(); await draw(page); },
      "a missing list": async page => { state.missingLists = new Map([["bridge-a", "failed"]]); await draw(page); },
      "a lost line that comes back": async page => { await draw(page, { connectionStatus: "disconnected", connectionError: "Gone" }); await draw(page); },
      "the end of another agent": async page => { state.sessions = state.sessions.filter(row => row.id !== "child"); await draw(page); },
    };
    it.each((["wide", "mobile"] as const).flatMap(layout => Object.keys(places).flatMap(place => Object.keys(arrivals).map(arrival => [layout, place, arrival] as const))))("%s: %s, %s", async (layout, place, arrival) => {
      if (arrival === "the agent of a reload" && place !== "the answer line") window.history.replaceState({ ftownMap: { at: "late", above: true } }, "");
      useLayout(layout); vi.mocked(window.requestAnimationFrame).mockImplementation(run => { queueMicrotask(() => run(0)); return 1; });
      state.activity = new Map([["boss", question("boss", "att-1", "Which port?")]]);
      const page = await start(), field = typeIn(await places[place]()), front = covered(), agent = screen.getByTestId("terminal").textContent;
      await act(async () => { await new Promise(done => setTimeout(done, 30)); }); expect(document.activeElement).toBe(field);
      state.terminalFocus.mockClear();
      await arrivals[arrival](page);
      expect(field.isConnected).toBe(true); expect((field as HTMLInputElement).value).toBe("half a sen"); expect(document.activeElement).toBe(field);
      expect(covered()).toBe(front); expect(screen.getByTestId("terminal").textContent).toBe(agent); expect(state.terminalFocus).not.toHaveBeenCalled();
    });
    it.each(["wide", "mobile"] as const)("%s: the open agent goes while somebody types in the inbox over its terminal", async layout => {
      useLayout(layout); state.activity = new Map([["child", question("child", "att-1", "Which port?")]]);
      const page = await start(); fireEvent.click(screen.getByRole("button", { name: /^Boss, / }));
      fireEvent.click(within(screen.getByTestId("terminal-header")).getByRole("button", { name: "1 other agent waits for you" }));
      const field = typeIn(replyIn(screen.getByRole("dialog", { name: "Inbox" })));
      state.sessions = [session("child", "Worker", { projectName: "Lantern" })]; await draw(page);
      expect(covered()).toBe(true); expect(field.isConnected).toBe(true); expect(document.activeElement).toBe(field); expect(screen.getByText("Boss is no longer in the list.")).toBeTruthy();
    });
    it("letters after the field in the inbox was switched off open nothing", async () => {
      useLayout("wide"); state.activity = new Map([["boss", question("boss", "att-1", "Which port?")]]);
      const page = await start(), field = typeIn(await openInbox()), panel = screen.getByRole("dialog", { name: "Inbox" });
      state.activity = new Map([["boss", question("boss", "att-2", "And which name?")]]); await draw(page);
      // A real browser takes the focus from a field that is switched off; jsdom does not.
      const other = document.body.appendChild(document.createElement("button")); act(() => { other.focus(); other.remove(); });
      for (const key of ["n", "m", "q", "/"]) fireEvent.keyDown(document.activeElement!, { key });
      expect(screen.getAllByRole("dialog")).toEqual([panel]); expect(document.activeElement).toBe(panel); expect((field as HTMLInputElement).value).toBe("half a sen");
    });
    it("an agent made meanwhile is offered, also over another terminal", async () => {
      useLayout("wide"); let made = (_: Session) => {}; state.handoffSession.mockImplementationOnce(() => new Promise<Session>(done => { made = done; }));
      state.sessions = [session("boss", "Boss", { block: { reason: "usage_limit", transitionKey: "one", detectedAt: "2026-12-28T13:00:00Z", screenTail: "" } } as unknown as Partial<Session>), session("next", "Next")];
      const page = await start(); fireEvent.click(screen.getByRole("button", { name: "More about Boss" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Hand off" })); fireEvent.click(within(screen.getByRole("dialog", { name: "Hand off session" })).getByRole("button", { name: "Hand off" }));
      fireEvent.click(screen.getByRole("button", { name: /^Next, / })); expect(screen.getByTestId("terminal").textContent).toBe("next");
      const fresh = session("fresh", "Fresh"); state.sessions = [...state.sessions, fresh]; await act(async () => { made(fresh); }); await draw(page);
      expect(screen.getByTestId("terminal").textContent).toBe("next");
      fireEvent.click(within(screen.getByText("Fresh is there now.").parentElement!).getByRole("button", { name: "Open it" })); expect(screen.getByTestId("terminal").textContent).toBe("fresh");
    });
    it("an agent just created is offered to somebody who went on, and opens for somebody who waited", async () => {
      useLayout("wide"); const page = await start();
      for (const wait of [false, true]) {
        let made = (_: Session) => {}; state.createSession.mockImplementationOnce(() => new Promise(done => { made = done; }));
        fireEvent.click(screen.getByRole("button", { name: "New agent" })); fireEvent.click(await screen.findByRole("button", { name: "Submit new session" }));
        if (!wait) fireEvent.keyDown(document.body, { key: "Shift" });
        const fresh = session(`fresh-${wait}`, "Fresh"); state.sessions = [...state.sessions, fresh]; await act(async () => { made(fresh); }); await draw(page);
        expect(covered()).toBe(!wait); expect(screen.queryByText("Fresh is there now.") === null).toBe(wait);
      }
      expect(screen.getByTestId("terminal").textContent).toBe("fresh-true");
    });
    it("a notification opens its agent behind an open dialog, and the keyboard stays in the field", async () => {
      useLayout("wide"); vi.mocked(window.requestAnimationFrame).mockImplementation(run => { queueMicrotask(() => run(0)); return 1; });
      const page = await start(), field = typeIn(await places["a dialog"]()); state.terminalFocus.mockClear();
      await act(async () => { for (const run of [...listeners]) run({ data: { type: "ftown-open-session", sessionId: "boss" } } as MessageEvent); }); await draw(page);
      expect(screen.getByTestId("terminal").textContent).toBe("boss"); expect(document.activeElement).toBe(field); expect(state.terminalFocus).not.toHaveBeenCalled();
    });
    it("a new version is a line beside the map", async () => {
      useLayout("wide"); vi.stubEnv("FTOWN_UI_BUILD_ID", "old-build"); vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ buildId: "new-build" }) })));
      try { await start(); expect(await screen.findByText("App update available")).toBeTruthy(); expect(screen.queryByRole("dialog")).toBeNull(); }
      finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
    });
    it("a link whose agent comes late", async () => {
      useLayout("wide"); window.history.replaceState(null, "", "/dashboard?session=late"); const page = await start(); fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      state.sessions = [...state.sessions, session("late", "Late")]; await draw(page);
      expect(covered()).toBe(true); expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy(); expect(screen.getByText("Late is there now.")).toBeTruthy(); expect(window.location.search).toBe("");
    });
  });
});
