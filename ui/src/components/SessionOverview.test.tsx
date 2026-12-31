// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Command, CommandResponse, Session, SessionCard } from "@/types";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { PullRequestStatusProvider } from "./PullRequestStatusProvider";
import { SessionOverview, childSessionsOf, orderPlan, partitionChildren, type AttentionOwner, type OpenAttentionCount, type OverviewEntry, type OverviewSnapshot, type PlanItem, type PlanView, type SessionOverviewProps, type SnapshotCard } from "./SessionOverview";
import { SessionWorkspace } from "./SessionWorkspace";
import { loadManagement } from "@/lib/management-loader";

beforeAll(async () => { await loadManagement(); }, 60_000);

afterEach(cleanup);

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function session(id: string, extra: Partial<Session> = {}): Session {
  return { id, bridgeId: "bridge", name: id, status: "running", createdAt: "2025-12-01T00:00:00.000Z", updatedAt: minutesAgo(1), ...extra };
}

function card(state: SessionCard["state"], extra: Partial<SessionCard> = {}): SessionCard {
  return { state, headline: "", updatedAt: minutesAgo(4), ...extra };
}


function snapCard(id: string, name: string, declared: SessionCard | undefined, extra: Partial<SnapshotCard> = {}): SnapshotCard {
  return { sessionId: id, name, declared: declared ?? null, derived: { status: "running", activity: "unknown", openAttention: 0, unreadMail: 0, previews: [] }, stale: false, ...extra };
}

function send(): Promise<CommandResponse> {
  return Promise.resolve({ requestId: "r", success: true });
}

function renderOverview(manager: Session, sessions: Session[], options: { agentPart?: SessionOverviewProps["agentPart"]; activityBySession?: Map<string, SessionActivity>; openAttentionBySession?: Map<string, OpenAttentionCount>; snapshot?: OverviewSnapshot; childAttention?: SessionOverviewProps["childAttention"]; onHandoff?: (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => Promise<void> } = {}) {
  return render(
    <PullRequestStatusProvider send={send} sessions={sessions} readyBridgeIds={["bridge"]} connected={false}>
      <SessionOverview agentPart={options.agentPart} session={manager} sessions={sessions} now={NOW} activityBySession={options.activityBySession} openAttentionBySession={options.openAttentionBySession} snapshot={options.snapshot} childAttention={options.childAttention} onHandoff={options.onHandoff} />
    </PullRequestStatusProvider>,
  );
}

function managerSession(extra: Partial<Session> = {}): Session {
  return session("manager", {
    name: "Manager",
    brief: {
      text: "# Plan\n\nShip the thing",
      notes: Array.from({ length: 11 }, (_, i) => ({ ts: `2026-01-01T0${Math.floor(i / 10)}:${String(i % 60).padStart(2, "0")}:00`, text: `note ${i}` })),
      updatedAt: minutesAgo(2),
    },
    ...extra,
  });
}

describe("SessionOverview", () => {
  const worktree = { repoRoot: "/repo", path: "/repo/.claude/worktrees/child-one", branch: "ftown/child-one", base: "main", createdByBridge: true as const };

  it("renders the manager line and one line per child grouped by active", () => {
    const manager = managerSession({ card: card("waiting_review", { headline: "reviewing" }) });
    const children = [
      session("child-1", { name: "Child one", parentSessionId: "manager", card: card("working", { headline: "Fixing the login loop" }) }),
      session("child-2", { name: "Child two", parentSessionId: "manager" }),
    ];
    renderOverview(manager, [manager, ...children, session("unrelated", { name: "Unrelated" })]);
    expect(screen.getByTestId("manager-line").textContent).toContain("Manager");
    expect(screen.getByRole("img", { name: "waiting review: reviewing" })).toBeTruthy();
    const active = screen.getByRole("region", { name: "Active" });
    expect(active.textContent).toContain("active · 2");
    expect(active.textContent).toContain("Fixing the login loop");
    expect(screen.queryByText("Unrelated")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText("Notes")).toBeNull();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("has the marks and words of the map where the map gives them, and today's signs without it", () => {
    const manager = managerSession({ brief: undefined, card: card("working", { headline: "Leads" }) });
    const sessions = [manager, session("one", { name: "One", parentSessionId: "manager", card: card("working", { headline: "Paints" }), requireGreenPr: true })];
    const agentPart = vi.fn((id: string, part: string) => <i>{`${part} of ${id}`}</i>), draw = (map: boolean) => render(
      <PullRequestStatusProvider send={send} sessions={sessions} readyBridgeIds={["bridge"]} connected={false}><SessionOverview session={manager} sessions={sessions} now={NOW} agentPart={map ? agentPart : undefined} /></PullRequestStatusProvider>);
    const words = () => screen.getByRole("region", { name: "Overview: Manager" }).textContent!;
    draw(true);
    for (const part of ["mark", "words", "pr", "sign"]) expect(words()).toContain(`${part} of one`);
    expect(words()).toContain("words of manager Leads"); expect(words()).toContain("Paints"); expect(words()).toContain("4m ago");
    expect(words()).not.toMatch(/[▸⚠◷○✓✗]/);
    cleanup(); draw(false); expect(words()).toMatch(/▸.*PR ◷/); expect(words()).not.toContain(" of one");
  });

  it("with the map, a stopped agent has its reason in the closed line, whatever the map says of it", () => {
    const manager = managerSession({ brief: undefined }), block: Session["block"] = { reason: "usage_limit", screenTail: "", detectedAt: minutesAgo(3), transitionKey: "k" };
    const stopped = session("one", { name: "One", parentSessionId: "manager", block, card: card("working", { headline: "Paints" }) });
    // It asks at the same time, its mark was dismissed on the map, the map does not know it.
    for (const word of ["asks you", "running", null]) {
      render(<PullRequestStatusProvider send={send} sessions={[manager, stopped]} readyBridgeIds={["bridge"]} connected={false}><SessionOverview session={manager} sessions={[manager, stopped]} now={NOW} agentPart={(_, part) => part === "words" ? word : null} onHandoff={async () => {}} /></PullRequestStatusProvider>);
      const line = document.querySelector('[data-overview-row="one"]')!;
      expect(line.getAttribute("aria-expanded")).toBe("false"); expect(within(line as HTMLElement).getAllByLabelText("Blocked: usage limit")).toHaveLength(1); cleanup();
    }
  });

  it("with the map, a stopped manager has its reason in its own line too", () => {
    const manager = managerSession({ brief: undefined, block: { reason: "auth", screenTail: "", detectedAt: minutesAgo(3), transitionKey: "k" } });
    renderOverview(manager, [manager, session("one", { parentSessionId: "manager" })], { agentPart: () => null });
    expect(within(screen.getByTestId("manager-line")).getByLabelText("Blocked: auth expired")).toBeTruthy();
  });

  it("with the map, an agent that waits for the person by its card alone can be opened from its line", () => {
    const manager = managerSession({ brief: undefined }), waits = session("one", { name: "One", parentSessionId: "manager", card: card("blocked", { blockedOn: { kind: "human", text: "the key" } }) });
    const onOpenSession = vi.fn(), draw = (map: boolean) => render(<PullRequestStatusProvider send={send} sessions={[manager, waits]} readyBridgeIds={["bridge"]} connected={false}>
      <SessionOverview session={manager} sessions={[manager, waits]} now={NOW} agentPart={map ? () => null : undefined} childAttention={{ items: [], sessionPrompts: [], onOpen: vi.fn(), onOpenSession }} /></PullRequestStatusProvider>);
    draw(true); fireEvent.click(screen.getByRole("button", { name: "Open session One" })); expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("one");
    cleanup(); draw(false); expect(screen.queryByRole("button", { name: "Open session One" })).toBeNull();
  });

  it("orders active rows waiting review, then working newest first, then no card", () => {
    const manager = managerSession({ brief: undefined });
    const children = [
      session("none", { name: "None", parentSessionId: "manager" }),
      session("old", { name: "Old", parentSessionId: "manager", card: card("working", { updatedAt: minutesAgo(30) }) }),
      session("new", { name: "New", parentSessionId: "manager", card: card("working", { updatedAt: minutesAgo(1) }) }),
      session("rev", { name: "Rev", parentSessionId: "manager", card: card("waiting_review") }),
    ];
    renderOverview(manager, [manager, ...children]);
    const names = screen.getAllByRole("button", { expanded: false }).map(button => button.textContent ?? "");
    const order = ["Rev", "New", "Old", "None"].map(name => names.findIndex(text => text.includes(name)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every(index => index >= 0)).toBe(true);
  });

  it("lists only what the user must act on under needs attention; failed children and children waiting with the manager stay active", () => {
    const manager = managerSession({ brief: undefined });
    const children = [
      session("failed", { name: "Failed", parentSessionId: "manager", card: card("failed", { headline: "tests red" }) }),
      session("stuck", { name: "Stuck", parentSessionId: "manager", card: card("blocked", { headline: "need contract", blockedOn: { kind: "parent", text: "the contract" } }) }),
      session("human", { name: "Human", parentSessionId: "manager", card: card("blocked", { headline: "need call", blockedOn: { kind: "human", text: "pick one" } }) }),
      session("asker", { name: "Asker", parentSessionId: "manager", card: card("working") }),
      session("quiet", { name: "Quiet", parentSessionId: "manager", card: card("working") }),
    ];
    const openAttentionBySession = new Map<string, OpenAttentionCount>([["asker", { open: 1, withParent: 0 }], ["quiet", { open: 1, withParent: 1 }]]);
    renderOverview(manager, [manager, ...children], { openAttentionBySession });
    const group = screen.getByRole("region", { name: "Needs attention" });
    expect(group.textContent).toContain("needs attention · 2");
    const rows = within(group).getAllByRole("button").map(button => button.textContent ?? "");
    expect(rows).toHaveLength(2);
    expect(rows.every(text => text.endsWith("you"))).toBe(true);
    const active = screen.getByRole("region", { name: "Active" }).textContent;
    expect(active).toContain("active · 3");
    for (const name of ["Failed", "Stuck", "Quiet"]) { expect(active).toContain(name); expect(group.textContent).not.toContain(name); }
  });

  it.each([
    { label: "with the manager", event: { route: "parent" }, needsYou: false },
    { label: "escalated by the manager", event: { route: "parent", escalatedAt: minutesAgo(1) }, needsYou: true },
    { label: "asked to the user", event: { route: "human" }, needsYou: true },
  ])("puts a child whose question is $label in the right group", ({ event, needsYou }) => {
    const manager = managerSession({ brief: undefined });
    const child = session("child-1", { name: "Child one", parentSessionId: "manager", card: card("working") });
    const snapshot: OverviewSnapshot = {
      board: { rootId: "manager", cards: [snapCard("child-1", "Child one", child.card)] }, events: [],
      attention: [{ sessionId: "child-1", event: { id: "e1", title: "Which DB?", ...event } }],
    };
    renderOverview(manager, [manager, child], { snapshot });
    expect(!!screen.queryByRole("region", { name: "Needs attention" })).toBe(needsYou);
    expect(!!screen.queryByRole("region", { name: "Active" })).toBe(!needsYou);
  });

  it("drops done, exited and retired children, and keeps the status line, the plan and the brief", () => {
    const manager = managerSession({ card: card("working", { headline: "wrapping up" }) });
    const children = [
      session("a", { name: "Alpha", parentSessionId: "manager", card: card("done", { headline: "shipped" }) }),
      session("b", { name: "Beta", parentSessionId: "manager", status: "completed" }),
    ];
    const plan: PlanView = { items: [{ id: "p1", title: "release", after: [], priority: 2, state: "todo", createdAt: minutesAgo(5), updatedAt: minutesAgo(5) }], ready: ["p1"] };
    const snapshot: OverviewSnapshot = {
      board: { rootId: "manager", cards: [snapCard("a", "Alpha", children[0]!.card), snapCard("b", "Beta", undefined, { derived: { status: "completed", activity: "unknown", openAttention: 0, unreadMail: 0, previews: [] } }), snapCard("old", "Retired", card("working"), { archived: true })], plan },
      events: [], attention: [],
    };
    renderOverview(manager, [manager, ...children], { snapshot });
    const overview = screen.getByRole("region", { name: "Overview: Manager" });
    for (const name of ["Alpha", "Beta", "Retired", "shipped"]) expect(overview.textContent).not.toContain(name);
    expect(within(overview).getAllByRole("region").map(region => region.getAttribute("aria-label"))).toEqual(["planned", "brief"]);
    expect(screen.getByRole("img", { name: "working: wrapping up" })).toBeTruthy();
  });

  it("keeps a done child the bridge reports as blocked, and never lists an archived child with an open question", () => {
    const manager = managerSession({ brief: undefined });
    const block = { reason: "usage_limit" as const, screenTail: "", detectedAt: minutesAgo(1), transitionKey: "k" };
    const child = session("a", { name: "Alpha", parentSessionId: "manager", card: card("done"), block });
    const snapshot: OverviewSnapshot = { board: { rootId: "manager", cards: [snapCard("a", "Alpha", child.card), snapCard("old", "Retired", card("working"), { archived: true })] }, events: [],
      attention: [{ sessionId: "old", event: { id: "e1", title: "Still open", route: "human" } }] };
    const retired = session("old", { name: "Retired", parentSessionId: "manager", block });
    renderOverview(manager, [manager, child, retired], { snapshot });
    expect(within(screen.getByRole("region", { name: "Active" })).getByLabelText("Blocked: usage limit")).toBeTruthy();
    expect(screen.queryByText("Retired")).toBeNull();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("shows the status line alone, with no empty block under it, when every child is done and there is no plan or brief", () => {
    const manager = managerSession({ brief: undefined });
    renderOverview(manager, [manager, session("a", { name: "Alpha", parentSessionId: "manager", card: card("done") })]);
    expect(screen.getByTestId("manager-line").textContent).toContain("Manager");
    expect(screen.getByTestId("manager-line").parentElement!.children).toHaveLength(1);
  });

  it("expands a row to details: state, blocked, next, activity with idle duration, pr, worktree, agent", () => {
    const manager = managerSession({ brief: undefined });
    const child = session("child-1", {
      name: "Child one", parentSessionId: "manager", shellType: "claude", model: "opus", pullRequestUrl: "https://github.com/acme/repo/pull/7", worktree,
      card: card("blocked", { headline: "stuck", progress: { done: 1, total: 4 }, blockedOn: { kind: "session", text: "waiting on peer" }, next: "retry build" }),
    });
    const activityBySession = new Map<string, SessionActivity>([["child-1", { activity: "idle" }]]);
    render(
      <PullRequestStatusProvider send={send} sessions={[manager, child]} readyBridgeIds={["bridge"]} connected={false}>
        <SessionOverview session={manager} sessions={[manager, child]} now={NOW} activityBySession={activityBySession} idleSince={{ "child-1": minutesAgo(9) }} />
      </PullRequestStatusProvider>,
    );
    const row = screen.getByRole("button", { name: /Child one/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("retry build")).toBeNull();
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("retry build")).toBeTruthy();
    expect(screen.getByText("waiting on peer")).toBeTruthy();
    expect(screen.getByText("◦ idle 9m")).toBeTruthy();
    expect(screen.getByText(/blocked on session 1\/4 · updated 4m ago/)).toBeTruthy();
    expect(screen.getByText("#7").closest("a")?.getAttribute("href")).toBe("https://github.com/acme/repo/pull/7");
    expect(screen.getByText("ftown/child-one").getAttribute("title")).toContain("/repo/.claude/worktrees/child-one");
    expect(screen.getByText("claude · opus")).toBeTruthy();
    fireEvent.click(row);
    expect(screen.queryByText("retry build")).toBeNull();
  });

  it("falls back to the open question count without a snapshot and shows question details with one", () => {
    const manager = managerSession({ brief: undefined });
    const child = session("child-1", { name: "Child one", parentSessionId: "manager", card: card("working") });
    const withoutSnapshot = renderOverview(manager, [manager, child], { openAttentionBySession: new Map([["child-1", { open: 2, withParent: 0 }]]) });
    fireEvent.click(screen.getByRole("button", { name: /Child one/ }));
    expect(screen.getByText("2 open")).toBeTruthy();
    withoutSnapshot.unmount();

    const snapshot: OverviewSnapshot = {
      board: { rootId: "manager", cards: [snapCard("child-1", "Child one", card("working"))] },
      events: [],
      attention: [{ sessionId: "child-1", event: { id: "e1", title: "Which DB?", route: "human", escalationNote: "manager unsure", prompt: { channel: "mail", questions: [{ question: "Which DB?", multiSelect: false, allowText: false, options: [{ label: "pg" }, { label: "sqlite" }] }] } } }],
    };
    renderOverview(manager, [manager, child], { snapshot });
    expect(within(screen.getByRole("region", { name: "Needs attention" })).getByText("you")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Child one/ }));
    expect(screen.getByText(/Which DB\? · you · manager unsure · pg \/ sqlite/)).toBeTruthy();
  });

  it("shows planned as one closed line and lists the items once opened", () => {
    const manager = managerSession({ brief: undefined });
    const live = session("live", { name: "Live", parentSessionId: "manager", card: card("working", { headline: "going" }) });
    const planItem = (id: string, title: string, state: PlanItem["state"], after: string[] = []): PlanItem => ({ id, title, after, priority: 2, state, createdAt: minutesAgo(50), updatedAt: minutesAgo(40) });
    const plan: PlanView = { items: [planItem("p2", "write tests", "todo"), planItem("p3", "ship", "todo", ["p2"]), planItem("p1", "scaffold", "done")], ready: ["p2"] };
    renderOverview(manager, [manager, live], { snapshot: { board: { rootId: "manager", cards: [snapCard("live", "Live", live.card)], plan }, events: [], attention: [] } });
    const planned = screen.getByRole("button", { name: /planned · 2/ });
    expect(planned.getAttribute("aria-expanded")).toBe("false");
    expect(planned.textContent).toBe("▸planned · 2next: write tests");
    expect(screen.getByRole("region", { name: "planned" }).textContent).not.toContain("ship");
    fireEvent.click(planned);
    const items = within(screen.getByRole("region", { name: "planned" })).getAllByRole("listitem");
    expect(items.map(item => item.textContent ?? "")).toEqual([
      expect.stringContaining("→p2write tests"),
      expect.stringContaining("·p3ship"),
      expect.stringContaining("✓p1scaffold"),
    ]);
    fireEvent.click(within(items[1]!).getByRole("button"));
    expect(screen.getByText("after write tests")).toBeTruthy();
    fireEvent.click(within(items[0]!).getByRole("button"));
    expect(screen.getByText("ready to start")).toBeTruthy();
  });

  it("says nothing after the planned count when no item is ready", () => {
    const manager = managerSession({ brief: undefined });
    const plan: PlanView = { items: [{ id: "p1", title: "running", after: [], priority: 2, state: "started", createdAt: minutesAgo(5), updatedAt: minutesAgo(5) }], ready: [] };
    renderOverview(manager, [manager, session("live", { parentSessionId: "manager" })], { snapshot: { board: { rootId: "manager", cards: [], plan }, events: [], attention: [] } });
    expect(screen.getByRole("button", { name: /planned/ }).textContent).toBe("▸planned · 1");
  });

  it("has no events section and keeps a child's recent events in its opened row", () => {
    const manager = managerSession({ brief: undefined });
    const live = session("live", { name: "Live", parentSessionId: "manager", card: card("working") });
    renderOverview(manager, [manager, live], { snapshot: { board: { rootId: "manager", cards: [snapCard("live", "Live", live.card)] }, attention: [], events: [
      { seq: 1, ts: minutesAgo(20), sessionId: "live", sessionName: "Live", kind: "status", summary: "working | extra" },
      { seq: 2, ts: minutesAgo(10), sessionId: "live", sessionName: "Live", kind: "pr", summary: "PR opened" },
    ] } });
    const overview = screen.getByRole("region", { name: "Overview: Manager" });
    expect(overview.textContent).not.toContain("events");
    fireEvent.keyDown(overview, { key: "e" });
    expect(overview.textContent).not.toContain("PR opened");
    fireEvent.click(screen.getByRole("button", { name: /Live/ }));
    expect(screen.getByText(/PR opened/)).toBeTruthy();
    expect(screen.getByText(/ working$/)).toBeTruthy();
  });

  it("keeps the brief in a closed fold holding the sandboxed iframe", () => {
    const manager = managerSession();
    renderOverview(manager, [manager, session("child-1", { parentSessionId: "manager" })]);
    expect(screen.queryByTitle("Brief: Manager")).toBeNull();
    const fold = screen.getByRole("button", { name: /brief/ });
    expect(fold.textContent).toContain("updated 2m ago");
    fireEvent.click(fold);
    const frame = screen.getByTitle("Brief: Manager") as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain("connect-src 'none'");
    expect(srcDoc).toContain("Ship the thing");
  });

  it("omits the brief fold when there is no brief and renders a remote-image brief under the blocking CSP", () => {
    const none = managerSession({ brief: undefined });
    const { unmount } = renderOverview(none, [none, session("child-1", { parentSessionId: "manager" })]);
    expect(screen.queryByRole("button", { name: /brief/ })).toBeNull();
    unmount();
    const manager = managerSession({ brief: { text: 'Remote image:\n\n<img src="https://example.com/x.png">', notes: [], updatedAt: minutesAgo(2) } });
    renderOverview(manager, [manager, session("child-1", { parentSessionId: "manager" })]);
    fireEvent.click(screen.getByRole("button", { name: /brief/ }));
    const srcDoc = (screen.getByTitle("Brief: Manager") as HTMLIFrameElement).getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("https://example.com/x.png");
    expect(srcDoc).toContain("img-src data:");
  });

  it("supports j/k/enter/d/esc from the keyboard", () => {
    const manager = managerSession({ brief: undefined });
    const children = [
      session("a", { name: "Alpha", parentSessionId: "manager", card: card("working", { headline: "first", next: "n-a", updatedAt: minutesAgo(1) }) }),
      session("b", { name: "Beta", parentSessionId: "manager", card: card("working", { headline: "second", next: "n-b", updatedAt: minutesAgo(9) }) }),
    ];
    renderOverview(manager, [manager, ...children]);
    const section = screen.getByRole("region", { name: "Overview: Manager" });
    const [alpha, beta] = screen.getAllByRole("button").filter(button => button.hasAttribute("data-overview-row"));
    alpha!.focus();
    fireEvent.keyDown(alpha!, { key: "j" });
    expect(document.activeElement).toBe(beta);
    fireEvent.keyDown(beta!, { key: "k" });
    expect(document.activeElement).toBe(alpha);
    fireEvent.keyDown(alpha!, { key: "Enter" });
    expect(alpha!.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("n-a")).toBeTruthy();
    fireEvent.keyDown(section, { key: "d" });
    expect(screen.getByText("n-b")).toBeTruthy();
    fireEvent.keyDown(section, { key: "Escape" });
    expect(alpha!.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("n-b")).toBeNull();
  });

  it("focuses rows with j/k before any row has focus, one row at a time, without taking keys from inputs or the terminal", () => {
    const manager = managerSession({ brief: undefined });
    const children = [
      session("a", { name: "Alpha", parentSessionId: "manager" }),
      session("b", { name: "Beta", parentSessionId: "manager" }),
      session("c", { name: "Gamma", parentSessionId: "manager" }),
    ];
    renderOverview(manager, [manager, ...children]);
    const rows = screen.getAllByRole("button").filter(button => button.hasAttribute("data-overview-row"));
    const [alpha, beta, gamma] = rows;
    const input = document.createElement("input");
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    textbox.tabIndex = 0;
    const termArea = document.createElement("textarea");
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    terminal.appendChild(termArea);
    document.body.append(input, textbox, terminal);
    try {
      // Nothing in the Overview has focus yet: j still lands on the first row…
      fireEvent.keyDown(document.body, { key: "j" });
      expect(document.activeElement).toBe(alpha);
      // …and each press moves exactly one row, even though both the section and document
      // listeners could see the event.
      fireEvent.keyDown(alpha!, { key: "j" });
      expect(document.activeElement).toBe(beta);
      fireEvent.keyDown(beta!, { key: "j" });
      expect(document.activeElement).toBe(gamma);
      fireEvent.keyDown(gamma!, { key: "j" });
      expect(document.activeElement).toBe(gamma);
      fireEvent.keyDown(gamma!, { key: "k" });
      expect(document.activeElement).toBe(beta);
      // Arrows from the document keep their native scrolling behaviour; they only walk rows
      // once focus is inside the Overview.
      const outside = document.activeElement;
      fireEvent.keyDown(document.body, { key: "ArrowDown" });
      expect(document.activeElement).toBe(outside);
      fireEvent.keyDown(document.body, { key: "ArrowUp" });
      expect(document.activeElement).toBe(outside);
      // Text entry keeps its keys…
      input.focus();
      fireEvent.keyDown(input, { key: "j" });
      expect(document.activeElement).toBe(input);
      // …as do ARIA interactive roles…
      textbox.focus();
      fireEvent.keyDown(textbox, { key: "j" });
      expect(document.activeElement).toBe(textbox);
      // …and the terminal, even for a bare keydown in its region.
      termArea.focus();
      fireEvent.keyDown(termArea, { key: "j" });
      fireEvent.keyDown(terminal, { key: "j" });
      expect(document.activeElement).toBe(termArea);
    } finally {
      input.remove();
      textbox.remove();
      terminal.remove();
    }
  });

  it("ignores j/k while a dialog or menu is open, and stops listening once unmounted", () => {
    const manager = managerSession({ brief: undefined });
    const children = [session("a", { name: "Alpha", parentSessionId: "manager" })];
    const view = renderOverview(manager, [manager, ...children]);
    const [alpha] = screen.getAllByRole("button").filter(button => button.hasAttribute("data-overview-row"));
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    try {
      fireEvent.keyDown(document.body, { key: "j" });
      expect(document.activeElement).toBe(document.body);
      dialog.remove();
      fireEvent.keyDown(document.body, { key: "j" });
      expect(document.activeElement).toBe(alpha);
      view.unmount();
      fireEvent.keyDown(document.body, { key: "j" });
      expect(document.activeElement).toBe(document.body);
    } finally {
      dialog.remove();
    }
  });

  it("does not move focus while the Overview is mounted but hidden", () => {
    const manager = managerSession({ brief: undefined });
    const children = [session("a", { name: "Alpha", parentSessionId: "manager" })];
    const view = renderOverview(manager, [manager, ...children]);
    const section = screen.getByRole("region", { name: "Overview: Manager" });
    section.style.display = "none";
    fireEvent.keyDown(document.body, { key: "j" });
    expect(document.activeElement).toBe(document.body);
    section.style.display = "";
    fireEvent.keyDown(document.body, { key: "j" });
    expect(document.activeElement).toBe(screen.getAllByRole("button").find(button => button.hasAttribute("data-overview-row")));
    view.unmount();
  });

  it("derives a grey stale glyph for a working card not updated for over 10 minutes", () => {
    const manager = managerSession({ brief: undefined });
    renderOverview(manager, [manager, session("a", { name: "Alpha", parentSessionId: "manager", card: card("working", { updatedAt: minutesAgo(20) }) })]);
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
    expect(screen.getByText(/· stale/)).toBeTruthy();
  });

  it("renders nothing for a session without children", () => {
    const manager = managerSession();
    const { container } = renderOverview(manager, [manager]);
    expect(container.textContent).toBe("");
  });

  it("orders children oldest first by createdAt", () => {
    const manager = managerSession({ brief: undefined });
    const late = session("late", { name: "Late", parentSessionId: "manager", createdAt: "2026-01-01T00:00:00.000Z" });
    const early = session("early", { name: "Early", parentSessionId: "manager", createdAt: "2025-06-01T00:00:00.000Z" });
    expect(childSessionsOf(manager, [manager, late, early]).map(child => child.id)).toEqual(["early", "late"]);
    const grandchild = session("grandchild", { parentSessionId: early.id, parentBridgeId: early.bridgeId });
    const elsewhere = { ...late, id: "elsewhere", parentBridgeId: "different-owner" };
    const tree = [manager, early, grandchild, elsewhere];
    expect(childSessionsOf(manager, tree)).toEqual([early]);
    expect(childSessionsOf(early, tree)).toEqual([grandchild]);
  });
});

describe("partitionChildren and orderPlan", () => {
  const entry = (id: string, state?: SessionCard["state"], extra: Partial<OverviewEntry> = {}): OverviewEntry => ({
    id, name: id, archived: false, createdAt: "", card: state ? card(state) : undefined, stale: false, humanQuestions: 0, openAttention: 0, unreadMail: 0, previews: [], agent: "", ...extra,
  });

  it("puts the user's rows in attention, open work in active, and drops done and archived rows", () => {
    const result = partitionChildren(
      [entry("w", "working"), entry("f", "failed"), entry("d", "done"), entry("r", "archived" as never, { archived: true }), entry("h", "working"), entry("late", "done")],
      new Map<string, AttentionOwner>([["f", "manager"], ["h", "you"], ["late", "you"]]),
    );
    expect(result.attention.map(item => item.id)).toEqual(["h", "late"]);
    expect(result.active.map(item => item.id)).toEqual(["w", "f"]);
  });

  it("orders plan items ready, waiting, started, done, dropped", () => {
    const item = (id: string, state: PlanItem["state"], extra: Partial<PlanItem> = {}): PlanItem => ({ id, title: id, after: [], priority: 2, state, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...extra });
    const view = orderPlan([
      item("dropped", "dropped"), item("done", "done"), item("started", "started"),
      item("waiting", "todo", { after: ["started"] }), item("low", "todo", { priority: 3 }), item("high", "todo", { priority: 1 }),
      item("afterdone", "todo", { after: ["done"], priority: 3, createdAt: "2026-01-02T00:00:00Z" }),
    ]);
    expect(view.items.map(i => i.id)).toEqual(["high", "low", "afterdone", "waiting", "started", "done", "dropped"]);
    expect(view.ready).toEqual(["high", "low", "afterdone"]);
  });
});

describe("SessionWorkspace overview toggle", () => {
  let observedWidth = 500;
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: observedWidth }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {}
    disconnect() {}
  }

  it("on a compact workspace the Overview is the default tab and covers the still-mounted terminal without refitting it", () => {
    observedWidth = 500;
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const manager = managerSession({ brief: undefined });
    const child = session("child-1", { name: "Child one", parentSessionId: "manager" });
    const onRefit = vi.fn();
    render(
      <SessionWorkspace session={manager} sessions={[manager, child]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={onRefit}>
        <div data-testid="terminal-node">Terminal content</div>
      </SessionWorkspace>,
    );
    const tablist = screen.getByRole("tablist", { name: "Session view" });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-controls")).toBe("session-overview-panel");
    expect(screen.getByRole("tabpanel", { name: "Overview" })).toBeTruthy();
    const terminal = screen.getByTestId("terminal-node");
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(screen.queryByRole("tabpanel", { name: "Overview" })).toBeNull();
    expect(screen.getByTestId("terminal-node")).toBe(terminal);
    expect(onRefit).toHaveBeenCalled();
    onRefit.mockClear();
    const terminalTab = screen.getByRole("tab", { name: "Terminal" });
    terminalTab.focus();
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Overview" })).toBeTruthy();
    expect(screen.getByTestId("terminal-node")).toBe(terminal);
    expect(onRefit).not.toHaveBeenCalled();
  });

  it("on a desktop workspace the Overview gets its own column beside the fitted terminal", () => {
    observedWidth = 900;
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const manager = managerSession({ brief: undefined });
    const child = session("child-1", { name: "Child one", parentSessionId: "manager" });
    const onRefit = vi.fn();
    render(
      <SessionWorkspace session={manager} sessions={[manager, child]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={onRefit}>
        <div data-testid="terminal-node">Terminal content</div>
      </SessionWorkspace>,
    );
    const panel = screen.getByRole("tabpanel", { name: "Overview" });
    expect(panel.closest(".session-aux-pane")).toBeTruthy();
    // The terminal is already the centre pane: the aux column has no tab strip and no Terminal tab.
    expect(screen.queryByRole("tablist", { name: "Auxiliary view" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Terminal" })).toBeNull();
    expect(panel.closest(".session-aux-pane")?.textContent).toContain("Overview");
    const terminal = screen.getByTestId("terminal-node");
    expect((terminal.closest("[aria-label='Terminal']") as HTMLElement).hidden).toBe(false);
    expect(onRefit).toHaveBeenCalled();
    // The Overview stays up beside the terminal; the terminal node is the same one.
    expect(screen.getByTestId("terminal-node")).toBe(terminal);
  });

  it("shows no Overview tab for a session without children", () => {
    observedWidth = 900;
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const plain = session("plain", { name: "Plain" });
    render(
      <SessionWorkspace session={plain} sessions={[plain]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}>
        <div data-testid="terminal-node">Terminal content</div>
      </SessionWorkspace>,
    );
    expect(screen.queryByRole("tab", { name: "Overview" })).toBeNull();
    expect(screen.queryByRole("tabpanel", { name: "Overview" })).toBeNull();
  });

  it("shows PR ◷ / PR ✓ / PR ✗ suffix on the one-line row only when requireGreenPr is true", () => {
    const manager = managerSession();
    const pending = session("c-pend", { name: "PendingPR", parentSessionId: "manager", requireGreenPr: true, card: card("working", { headline: "waiting" }) });
    const passed = session("c-pass", { name: "PassedPR", parentSessionId: "manager", requireGreenPr: true, card: card("working", { headline: "ready" }) });
    const failed = session("c-fail", { name: "FailedPR", parentSessionId: "manager", requireGreenPr: true, card: card("working", { headline: "broken" }) });
    const plain = session("c-plain", { name: "PlainPR", parentSessionId: "manager", card: card("working", { headline: "normal" }) });
    const baseDerived = { status: "running" as const, activity: "unknown" as const, openAttention: 0, unreadMail: 0, previews: [] };
    const snapshot: OverviewSnapshot = {
      board: {
        rootId: "manager",
        cards: [
          snapCard("c-pend", "PendingPR", pending.card, { derived: { ...baseDerived, pr: { url: "https://github.com/o/r/pull/1", state: "in_progress", stale: false, checkedAt: null } } }),
          snapCard("c-pass", "PassedPR", passed.card, { derived: { ...baseDerived, pr: { url: "https://github.com/o/r/pull/2", state: "passed", stale: false, checkedAt: null } } }),
          snapCard("c-fail", "FailedPR", failed.card, { derived: { ...baseDerived, pr: { url: "https://github.com/o/r/pull/3", state: "failed", stale: false, checkedAt: null } } }),
          snapCard("c-plain", "PlainPR", plain.card, { derived: { ...baseDerived, pr: { url: "https://github.com/o/r/pull/4", state: "in_progress", stale: false, checkedAt: null } } }),
        ],
      },
      events: [],
      attention: [],
    };
    renderOverview(manager, [manager, pending, passed, failed, plain], { snapshot });
    expect(screen.getByRole("button", { name: /PendingPR/ }).textContent).toContain("PR ◷");
    expect(screen.getByRole("button", { name: /PassedPR/ }).textContent).toContain("PR ✓");
    expect(screen.getByRole("button", { name: /FailedPR/ }).textContent).toContain("PR ✗");
    expect(screen.getByRole("button", { name: /PlainPR/ }).textContent).not.toContain("PR ");
  });

  it("shows a blocked badge in active and hands the session off", async () => {
    const manager = managerSession();
    const child = session("child", {
      name: "Limited",
      parentSessionId: "manager",
      block: {
        reason: "usage_limit",
        resetAt: "2026-01-01T21:00:00.000Z",
        screenTail: "Usage limit reached",
        detectedAt: "2026-01-01T00:00:00.000Z",
        transitionKey: "usage_limit|2026-01-01T21:00:00.000Z|running",
      },
    });
    const onHandoff = vi.fn(async () => {});
    renderOverview(manager, [manager, child], { onHandoff });
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    const active = screen.getByRole("region", { name: "Active" });
    expect(within(active).getByLabelText("Blocked: usage limit")).toBeTruthy();
    fireEvent.click(within(active).getByRole("button", { name: "Hand off Limited" }));
    const dialog = screen.getByRole("dialog", { name: "Hand off session" });
    fireEvent.change(within(dialog).getByLabelText("Harness"), { target: { value: "shell" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Hand off$/ }));
    await waitFor(() => expect(onHandoff).toHaveBeenCalledWith("child", { shellType: "shell" }));
  });

  it("opens a question from its row or from the opened row, and never answers inside the Overview", () => {
    const manager = managerSession({ brief: undefined });
    const child = session("asker", { name: "Asker", parentSessionId: "manager", card: card("working") });
    const helper = session("helper", { name: "Helper", parentSessionId: "manager", card: card("working") });
    const prompt = { channel: "mail" as const, questions: [{ question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }], multiSelect: false, allowText: false }] };
    const item = (owner: Session, id: string, route: "human" | "parent") => ({ eventId: id, entry: { session: owner, bridgeName: "bridge",
      notice: { type: "agent_needs_input" as const, title: `Database ${id}`, message: "Which database?", receivedAt: NOW - 60_000, attentionId: id, attentionSequence: 1, route, prompt } } });
    const onOpen = vi.fn();
    renderOverview(manager, [manager, child, helper], { childAttention: { items: [item(child, "evt-1", "human"), item(helper, "evt-2", "parent")], sessionPrompts: [], onOpen, onOpenSession: vi.fn() } });
    const needs = screen.getByRole("region", { name: "Needs attention" });
    expect(needs.textContent).toContain("needs attention · 1");
    const answer = within(needs).getByRole("button", { name: "Answer Asker" });
    fireEvent.click(answer);
    expect(onOpen).toHaveBeenLastCalledWith("evt-1", answer);
    const active = screen.getByRole("region", { name: "Active" });
    expect(within(active).queryByRole("button", { name: /^Answer/ })).toBeNull();
    fireEvent.click(within(active).getByRole("button", { name: /Helper/ }));
    const question = within(active).getByRole("button", { name: /Database evt-2 · with Manager · Postgres \/ SQLite/ });
    fireEvent.click(question);
    expect(onOpen).toHaveBeenLastCalledWith("evt-2", question);
    expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Child attention requests" })).toBeNull();
  });
});
