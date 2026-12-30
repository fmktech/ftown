// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OwnIds } from "@/lib/own-id";
import { useOpenAgent } from "@/hooks/dashboard/useOpenAgent";
import { useSideState } from "@/hooks/dashboard/useSide";
import type { PreviewConversationView } from "@/hooks/usePreviewConversation";
import type { Session } from "@/types";
import type { InboxEntry } from "./SessionInbox";
import { PreviewConversation } from "./PreviewConversation";
import { SessionWorkspace } from "./SessionWorkspace";
import { loadBoard } from "@/lib/board-loader";
import { loadManagement } from "@/lib/management-loader";

beforeAll(async () => { await loadManagement(); await loadBoard(); }, 60_000);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const agent = (id: string, more: Partial<Session> = {}): Session => ({ id, bridgeId: "bridge", name: id, status: "running", createdAt: "", updatedAt: "", ...more });

it.each([["wide", 900, true], ["narrow", 500, true], ["phone", 390, false]])("two agents beside each other share no id (%s)", async (_, width, isDesktop) => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private tell: ResizeObserverCallback) {}
    observe(target: Element) { this.tell([{ target, contentRect: DOMRect.fromRect({ width }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this as unknown as ResizeObserver); }
    unobserve() {} disconnect() {}
  });
  const side = (name: string, before: string) => {
    const session = agent(name, { pullRequestUrl: "https://github.com/orchard/apples/pull/7", preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "plan.html", kind: "html", revision: "1" }] } as unknown as Session["preview"] });
    return <OwnIds.Provider value={before}><SessionWorkspace session={session} sessions={[session, agent(`${name}-worker`, { parentSessionId: name })]} client={null} userId="user" readable={false} sendCommand={vi.fn(async () => ({ requestId: "r", success: false }))}
      securityGeneration={0} open onClose={vi.fn()} reviewOpen isDesktop={isDesktop} mobileTab="review" onMobileTab={vi.fn()} onRefit={vi.fn()}><p>Terminal of {name}</p></SessionWorkspace></OwnIds.Provider>;
  };
  render(<>{side("Fig", "")}{side("Plum", "b-")}</>);
  await act(async () => {});
  const ids = [...document.querySelectorAll("[id]")].map(element => element.id);
  expect(ids).toContain("session-terminal-panel"); expect(ids).toContain("b-session-terminal-panel");
  expect(ids).toContain("session-review-panel"); expect(ids).toContain("b-session-review-panel");
  expect(ids.filter((id, at) => ids.indexOf(id) !== at)).toEqual([]);
  for (const tab of document.querySelectorAll("[aria-controls]")) {
    const target = document.getElementById(tab.getAttribute("aria-controls")!);
    if (target) expect(target.closest(".session-workspace")).toBe(tab.closest(".session-workspace"));
  }
});

it("the label of a message field belongs to the field of its own side", () => {
  const conversation = { turns: [], draft: "", setDraft: vi.fn(), send: vi.fn(), sending: false, error: null } as unknown as PreviewConversationView;
  const side = (name: string, before: string) => <OwnIds.Provider value={before}><PreviewConversation open onOpen={vi.fn()} onClose={vi.fn()} session={agent(name)} conversation={conversation} /></OwnIds.Provider>;
  render(<><div data-testid="a">{side("Fig", "")}</div><div data-testid="b">{side("Plum", "b-")}</div></>);
  const [a, b] = screen.getAllByLabelText<HTMLTextAreaElement>("Message the agent");
  expect(screen.getByTestId("a").contains(a)).toBe(true); expect(screen.getByTestId("b").contains(b)).toBe(true);
});

const question = (session: Session): InboxEntry => ({ session, notice: { attentionId: `ask-${session.id}`, title: "Question", message: "Which one?", receivedAt: "2026-12-28T12:00:00Z" } }) as unknown as InboxEntry;
function open(id: string | null, page: HTMLElement) {
  const fig = agent("Fig"), plum = agent("Plum"), inbox = [question(fig), question(plum)];
  const input = { sessions: [fig, plum], inbox, inboxRef: { current: inbox }, inboxOpen: false, isDesktop: true, describeClosed: () => null, previewDismissal: { isDismissed: () => false, setPreviewDismissed: vi.fn() }, offlineBridges: new Map(), bridgeIdentities: new Map(),
    workspaceById: undefined, transport: null, requestStop: vi.fn(), retrySession: vi.fn(), waitsForStop: new Set<string>(), markInterruptIdle: vi.fn() };
  const stage = page.appendChild(document.createElement("div")); stage.innerHTML = '<div class="session-terminal-pane"></div>';
  const focus = vi.fn(), refit = vi.fn();
  const { result } = renderHook(() => {
    const side = useSideState();
    side.workspaceFocusRef.current = stage; side.terminalRef.current = { focus, refit } as unknown as typeof side.terminalRef.current;
    return useOpenAgent({ ...input, side, selectedSessionId: id });
  });
  return { result, input, stage, focus, refit };
}

it("putting the question away gives the keyboard to the terminal of the same side, also when the other one is hidden", async () => {
  const page = document.body.appendChild(document.createElement("div")), a = open("Fig", page), b = open("Plum", page);
  a.stage.firstElementChild!.setAttribute("hidden", "");
  expect(b.result.current.attentionShown).toBe(true);
  await act(async () => b.result.current.hideAttention(true));
  expect(b.focus).toHaveBeenCalledOnce(); expect(a.focus).not.toHaveBeenCalled();
  expect(b.result.current.attentionShown).toBe(false); expect(a.result.current.attentionShown).toBe(true);
  page.remove();
});

it("each side stops, starts and interrupts its own agent, and an empty one does nothing", async () => {
  const page = document.createElement("div"), a = open("Fig", page), b = open("Plum", page), none = open(null, page);
  a.result.current.sessionActionProps!.onStop(); b.result.current.sessionActionProps!.onRelaunch(); b.result.current.handleTerminalInterrupt();
  expect(a.input.requestStop).toHaveBeenCalledExactlyOnceWith("Fig"); expect(a.input.retrySession).not.toHaveBeenCalled();
  expect(b.input.retrySession).toHaveBeenCalledExactlyOnceWith("Plum"); expect(b.input.markInterruptIdle).toHaveBeenCalledExactlyOnceWith("Plum", undefined); expect(b.input.requestStop).not.toHaveBeenCalled();
  await act(() => new Promise(done => setTimeout(done, 300)));
  expect(none.result.current).toMatchObject({ selectedSession: null, sessionActionProps: null, paneEntry: null, attentionShown: false, previewOpen: false, reviewOpen: false, sidePaneOpen: false, selectedOffline: false });
  expect(none.refit).not.toHaveBeenCalled(); expect(a.refit).toHaveBeenCalled();
});

it("closing the review gives the keyboard to the button of its own side", async () => {
  const page = document.body.appendChild(document.createElement("div")), a = open("Fig", page), b = open("Plum", page);
  const button = (stage: HTMLElement, name: string) => { stage.setAttribute("data-side", ""); const made = stage.appendChild(document.createElement("button")); made.setAttribute("aria-label", name); made.getClientRects = () => [{}] as unknown as DOMRectList; return made; };
  const ofA = button(a.stage, "Review pull request"), ofB = button(b.stage, "Pull request");
  await act(async () => { b.result.current.closeReview(); await new Promise(done => setTimeout(done, 30)); }); expect(document.activeElement).toBe(ofB);
  await act(async () => { a.result.current.closeReview(); await new Promise(done => setTimeout(done, 30)); }); expect(document.activeElement).toBe(ofA);
  // On today's page it may stand outside, but never in the other side.
  ofB.remove(); ofA.blur(); await act(async () => { b.result.current.closeReview(); await new Promise(done => setTimeout(done, 30)); }); expect(document.activeElement).toBe(document.body);
  b.stage.removeAttribute("data-side"); const outside = button(page, "Review pull request"); page.removeAttribute("data-side");
  await act(async () => { b.result.current.closeReview(); await new Promise(done => setTimeout(done, 30)); }); expect(document.activeElement).toBe(outside);
  page.remove();
});

it.each([["other", false], ["own", true]])("an item that opens by itself takes the keyboard from nobody in the overview of the %s side", async (_, own) => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const side = (name: string, before: string, openId: string | null = null) => {
    const session = agent(name), worker = agent(`${name}-worker`, { parentSessionId: name });
    return <OwnIds.Provider value={before}><div data-testid={name}><SessionWorkspace session={session} sessions={[session, worker]} client={null} userId="user" readable={false} sendCommand={vi.fn(async () => ({ requestId: "r", success: false }))} attentionEntries={[question(worker)]} openAttentionId={openId} onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}
      securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}><p>Terminal</p></SessionWorkspace></div></OwnIds.Provider>;
  };
  const { rerender } = render(<>{side("Fig", "")}{side("Plum", "b-")}</>);
  const place = screen.getByTestId(own ? "Plum" : "Fig").querySelector<HTMLElement>('[id$="session-overview-panel"]')!; act(() => place.focus()); expect(document.activeElement).toBe(place);
  await act(async () => { rerender(<>{side("Fig", "")}{side("Plum", "b-", "ask-Plum-worker")}</>); });
  const item = screen.getByTestId("Plum").querySelector("[data-child-item]"); expect(item?.hasAttribute("hidden")).toBe(false);
  expect(document.activeElement === place).toBe(!own); if (own) expect(document.activeElement).toBe(item);
});

describe("after Rerun", () => {
  /** One side with a finished agent; `goes` tells the page what the computer says about it. */
  function finished(id: string, isDesktop = true) {
    const focus = vi.fn(), retrySession = vi.fn(), rows = (status: Session["status"]) => [agent("Fig", { status }), agent("Plum", { status })];
    const input = { inbox: [], inboxRef: { current: [] }, inboxOpen: false, isDesktop, describeClosed: () => null, previewDismissal: { isDismissed: () => false, setPreviewDismissed: vi.fn() }, offlineBridges: new Map(), bridgeIdentities: new Map(),
      workspaceById: undefined, transport: null, requestStop: vi.fn(), retrySession, waitsForStop: new Set<string>(), markInterruptIdle: vi.fn() };
    const { result, rerender } = renderHook(({ status, open }: { status: Session["status"]; open: string }) => {
      const side = useSideState();
      side.terminalRef.current = { focus, refit: vi.fn() } as unknown as typeof side.terminalRef.current;
      return useOpenAgent({ ...input, sessions: rows(status), side, selectedSessionId: open });
    }, { initialProps: { status: "completed" as Session["status"], open: id } });
    return { focus, retrySession, goes: (status: Session["status"], open = id) => rerender({ status, open }), rerun: () => act(() => { fireEvent.click(document.body); result.current.sessionActionProps!.onRelaunch(); }) };
  }

  it("the terminal of that side gets the keyboard once, when the agent runs, and the other side never", () => {
    const a = finished("Fig"), b = finished("Plum");
    b.rerun(); expect(b.retrySession).toHaveBeenCalledExactlyOnceWith("Plum");
    b.goes("completed"); b.goes("pending"); expect(b.focus).not.toHaveBeenCalled();
    a.goes("running"); b.goes("running"); expect(b.focus).toHaveBeenCalledOnce();
    b.goes("completed"); b.goes("running"); expect(b.focus).toHaveBeenCalledOnce(); expect(a.focus).not.toHaveBeenCalled();
  });
  it("also when the first try fails and it runs later", () => {
    const a = finished("Fig"); a.rerun(); a.goes("error"); expect(a.focus).not.toHaveBeenCalled(); a.goes("running"); expect(a.focus).toHaveBeenCalledOnce();
  });
  it.each([["typed", () => fireEvent.keyDown(document.body, { key: "a" })], ["clicked", () => fireEvent.click(document.body)], ["touched", () => fireEvent.pointerDown(document.body)]])("not when the person has %s since", (_, does) => {
    const a = finished("Fig"); a.rerun(); does(); a.goes("running"); expect(a.focus).not.toHaveBeenCalled();
  });
  it("not when another agent stands there by then, nor when the first one comes back", () => {
    const a = finished("Fig"); a.rerun(); a.goes("completed", "Plum"); a.goes("running", "Plum"); a.goes("running"); expect(a.focus).not.toHaveBeenCalled();
  });
  it.each(["iframe", "dialog", "div"])("not when the focus is in an open %s", kind => {
    const a = finished("Fig"), other = document.body.appendChild(document.createElement(kind)); a.rerun();
    if (kind !== "iframe") { other.setAttribute(...(kind === "dialog" ? ["open", ""] : ["role", "dialog"]) as [string, string]); other.append(document.createElement("button")); (other.firstElementChild as HTMLElement).focus(); } else { other.tabIndex = 0; other.focus(); }
    expect(document.activeElement).not.toBe(document.body); a.goes("running"); expect(a.focus).not.toHaveBeenCalled(); other.remove();
  });
  it("not on a phone: no keys come up", () => { const a = finished("Fig", false); a.rerun(); a.goes("running"); expect(a.focus).not.toHaveBeenCalled(); });
});
