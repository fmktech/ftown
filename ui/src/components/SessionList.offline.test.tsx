// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { SessionList } from "./SessionList";
import { SessionStateIndicator } from "./SessionStateIndicator";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const session = (id: string, bridgeId: string): Session => ({ id, name: `Session ${id}`, bridgeId, shellType: "claude", status: "running",
  createdAt: "2026-11-16", updatedAt: "2026-11-16" });

it("shows an offline badge instead of the live state", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  render(<SessionStateIndicator status="running" activity="thinking" offline={{ lastSeen: 1_000_000 - 5 * 60_000 }} />);
  expect(screen.getByRole("status", { name: "Offline · last seen 5m ago" }).textContent).toContain("Offline · last seen 5m ago");
  expect(screen.queryByLabelText("Thinking")).toBeNull();
});

it("greys offline rows, keeps their status, and disables actions that need the computer", () => {
  const onStop = vi.fn();
  const onRemove = vi.fn();
  const { container } = render(<SessionList sessions={[session("on", "a"), session("off", "b")]} selectedSessionId={null} onSelectSession={() => {}}
    onStopSession={onStop} onRemoveSession={onRemove} onRenameSession={() => {}} onAddSession={() => {}}
    sessionActivity={new Map([["off", { activity: "thinking" } as never]])}
    offlineBridges={new Map([["b", {}]])} />);
  const offlineRow = container.querySelector('[data-session-row="off"]') as HTMLElement;
  const liveRow = container.querySelector('[data-session-row="on"]') as HTMLElement;
  expect(offlineRow.hasAttribute("data-offline")).toBe(true);
  expect(liveRow.hasAttribute("data-offline")).toBe(false);
  expect((offlineRow.querySelector("[data-session-select]") as HTMLElement).style.opacity).toBe("0.5");
  expect((liveRow.querySelector("[data-session-select]") as HTMLElement).style.opacity).toBe("1");
  expect(offlineRow.querySelector("[data-offline-badge]")?.textContent).toContain("Offline");
  expect(liveRow.querySelector("[data-offline-badge]")).toBeNull();

  fireEvent.contextMenu(screen.getByText("Session off", { exact: true }));
  for (const name of ["Stop", "Remove", "Rename", "Create subsession"]) {
    expect((screen.getByRole("menuitem", { name }) as HTMLButtonElement).disabled).toBe(true);
  }
  fireEvent.click(screen.getByRole("menuitem", { name: "Stop" }));
  expect(onStop).not.toHaveBeenCalled();
});

it("leaves live rows' actions enabled", () => {
  render(<SessionList sessions={[session("on", "a")]} selectedSessionId={null} onSelectSession={() => {}}
    onStopSession={() => {}} onRemoveSession={() => {}} offlineBridges={new Map([["b", {}]])} />);
  fireEvent.contextMenu(screen.getByText("Session on", { exact: true }));
  expect((screen.getByRole("menuitem", { name: "Stop" }) as HTMLButtonElement).disabled).toBe(false);
});
