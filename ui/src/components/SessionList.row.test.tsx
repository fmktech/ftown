// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session } from "@/types";
import { SessionList } from "./SessionList";

const stamp = "2026-12-24T09:00:00.000Z";
const longName = "Order confirmation e-mail templates in six languages";

function row(fields: Partial<Session> = {}, activity?: SessionActivity, offline?: { lastSeen?: number }) {
  const session: Session = { id: "s", name: longName, bridgeId: "studio", shellType: "claude", status: "running", createdAt: stamp, updatedAt: stamp, ...fields };
  const { container } = render(<SessionList sessions={[session]} selectedSessionId={null} onSelectSession={vi.fn()}
    bridgeIdentities={new Map([["studio", { number: 3, name: "mac-studio" }]])}
    sessionActivity={activity ? new Map([["s", activity]]) : undefined}
    offlineBridges={offline ? new Map([["studio", offline]]) : undefined} />);
  const element = container.querySelector<HTMLElement>("[data-session-row]")!;
  return { element, name: element.querySelector<HTMLElement>("[data-row-name]")!, details: element.querySelector<HTMLElement>("[data-row-details]")! };
}

beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-24T12:00:00Z")); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("gives the name a line of its own and puts status, account and computer on the line below", () => {
  const { name, details } = row({ account: "work", pullRequestUrl: "https://github.com/Org/repo/pull/7" });
  expect(name.textContent).toBe(longName);
  expect(within(details).getByLabelText("Account: work")).toBeTruthy();
  expect(within(details).getByLabelText("Computer C: mac-studio")).toBeTruthy();
  expect(within(name).queryByLabelText(/Computer|Account/)).toBeNull();
});

it.each<[string, Partial<Session>, SessionActivity | undefined, string, string]>([
  ["a question", {}, { activity: "idle", attention: { type: "ask_user", title: "VAT per line or invoice", message: "Full text", receivedAt: 1, prompt: { questions: [] } as never } }, "VAT per line or invoice", "var(--status-pending)"],
  ["a notice", {}, { activity: "idle", attention: { type: "agent_needs_input", title: "Work complete", message: "Full text", receivedAt: 1 } }, "Work complete", "var(--status-pending)"],
  ["a usage limit", { block: { reason: "usage_limit", screenTail: "", detectedAt: stamp, transitionKey: "k" } }, undefined, "Usage limit", "var(--status-pending)"],
  ["a failed card", { card: { state: "failed", headline: "Restore ran out of disk", updatedAt: stamp } }, { activity: "idle" }, "Restore ran out of disk", "var(--status-error)"],
  ["a review", { card: { state: "waiting_review", headline: "Ready for review", updatedAt: stamp } }, { activity: "idle" }, "Ready for review", "var(--shell-generic)"],
  ["work", { card: { state: "working", headline: "Fixing two tests", updatedAt: stamp } }, { activity: "thinking" }, "Fixing two tests", "var(--text-secondary)"],
  ["idle", {}, { activity: "idle" }, "Idle", "var(--text-muted)"],
  ["an ended session", { status: "completed" }, undefined, "Completed", "var(--text-muted)"],
  ["an error", { status: "error" }, undefined, "Error", "var(--status-error)"],
])("says what the session is doing: %s", (_case, fields, activity, text, color) => {
  const { details } = row(fields, activity);
  const status = details.querySelector<HTMLElement>("[data-row-status]")!;
  expect(status.textContent).toContain(text);
  expect(status.style.color).toBe(color);
});

it("marks only rows that wait for the user at the left edge", () => {
  const edge = (element: HTMLElement) => element.querySelector<HTMLElement>("[data-session-select]")!.style.borderLeftColor || element.querySelector<HTMLElement>("[data-session-select]")!.style.borderLeft;
  const waiting = row({}, { activity: "idle", attention: { type: "agent_needs_input", title: "Approve", message: "m", receivedAt: 1 } });
  expect(edge(waiting.element)).toContain("--status-pending");
  cleanup();
  const parent = row({}, { activity: "idle", attention: { type: "agent_needs_input", title: "Approve", message: "m", receivedAt: 1, route: "parent" } });
  expect(edge(parent.element)).not.toContain("--status-pending");
  expect(parent.details.textContent).toContain("With parent");
});

it("shows idle as a grey dot, never in the amber used for problems", () => {
  row({}, { activity: "idle" });
  const dot = screen.getByRole("img", { name: "Idle" });
  expect(dot.className).toContain("status-dot-done");
  expect(dot.className).not.toContain("status-dot-pending");
});

it("keeps the usage-limit reset time and its accessible name", () => {
  const resetAt = new Date(2026, 11, 24, 13, 52).toISOString();
  const { details } = row({ block: { reason: "usage_limit", resetAt, screenTail: "", detectedAt: stamp, transitionKey: "k" } });
  expect(details.textContent).toContain("Limit until 13:52");
  expect(within(details).getByLabelText("Blocked: usage limit")).toBeTruthy();
});

it("shortens the offline text and keeps the full sentence for screen readers", () => {
  const { details } = row({}, { activity: "thinking" }, { lastSeen: Date.now() - 47 * 60_000 });
  expect(details.textContent).toContain("Offline 47m");
  expect(within(details).getByLabelText("Offline · last seen 47m ago")).toBeTruthy();
  expect(within(details).queryByLabelText("Thinking")).toBeNull();
});

it("shows the time since the last activity, keeps it current, and hides it while the agent works or when it is not known", () => {
  const session: Session = { id: "s", name: longName, bridgeId: "studio", shellType: "claude", status: "running", createdAt: stamp, updatedAt: stamp };
  const list = (activity: SessionActivity["activity"], known: Map<string, { at: number; offset?: number }>, offline = false) => <SessionList sessions={[session]} selectedSessionId={null} onSelectSession={vi.fn()}
    sessionActivity={new Map([["s", { activity }]])} lastActivity={known} offlineBridges={offline ? new Map([["studio", {}]]) : undefined} />;
  const known = new Map([["s", { at: Date.now() - 12 * 60_000, offset: 0 }]]);
  const { rerender } = render(list("idle", known));
  expect(screen.getByLabelText("Last active 12m ago").textContent).toBe("12m");
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(screen.getByLabelText("Last active 13m ago")).toBeTruthy();
  for (const hidden of [list("thinking", known), list("idle", known, true), list("idle", new Map()), list("idle", new Map([["s", { at: Date.now() }]]))]) {
    rerender(hidden);
    expect(screen.queryByLabelText(/Last active/)).toBeNull();
  }
});
