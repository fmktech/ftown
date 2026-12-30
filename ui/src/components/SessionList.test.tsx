// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { SessionAccountBadge, SessionList } from "./SessionList";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(cleanup);

it("only labels non-default accounts", () => {
  const { rerender } = render(<SessionAccountBadge />);
  expect(screen.queryByLabelText(/Account:/)).toBeNull();
  rerender(<SessionAccountBadge account="default" />);
  expect(screen.queryByLabelText(/Account:/)).toBeNull();
  rerender(<SessionAccountBadge account="work" />);
  expect(screen.getByLabelText("Account: work").textContent).toBe("work");
});

it("renders the account badge on the owning session row only", () => {
  const sessions: Session[] = ["default", "work"].map((account, index) => ({ id: `s${index}`, name: `Session ${index}`, account,
    bridgeId: "a", shellType: "claude", status: "running", createdAt: "2026-11-16", updatedAt: "2026-11-16" }));
  render(<SessionList sessions={sessions}
    selectedSessionId={null} onSelectSession={() => {}} />);
  const workRow = screen.getByText("Session 1", { exact: true }).closest('[role="button"]') ?? screen.getByText("Session 1", { exact: true }).closest("button");
  expect(workRow).toBeTruthy();
  expect(within(workRow as HTMLElement).getByLabelText("Account: work")).toBeTruthy();
  expect(screen.queryByLabelText("Account: default")).toBeNull();
});


it("offers dismissal for the displayed incident", () => {
  const onDismissBlock = vi.fn().mockResolvedValue(undefined);
  const session: Session = { id: "s1", name: "Blocked", bridgeId: "a", shellType: "claude", status: "running", createdAt: "2026-11-16", updatedAt: "2026-11-16", block: { reason: "auth", screenTail: "", detectedAt: "2026-11-16", transitionKey: "auth||running" } };
  render(<SessionList sessions={[session]} selectedSessionId={null} onSelectSession={() => {}} onStopSession={() => {}} onRemoveSession={() => {}} onDismissBlock={onDismissBlock} />);
  fireEvent.contextMenu(screen.getByText("Blocked", { exact: true }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Dismiss badge" }));
  expect(onDismissBlock).toHaveBeenCalledWith(session);
});

it("keeps a just-opened context menu through the scroll that was already under way, then closes on a later scroll", async () => {
  // Frames are driven by the test: the scroll listener is armed on the first frame after the menu opens.
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  try {
    const session: Session = { id: "s1", name: "Scrolled", bridgeId: "a", shellType: "claude", status: "running", createdAt: "2026-11-16", updatedAt: "2026-11-16" };
    const { container } = render(<SessionList sessions={[session]}
      selectedSessionId={null} onSelectSession={() => {}} onStopSession={() => {}} onRemoveSession={() => {}} />);
    fireEvent.contextMenu(screen.getByText("Scrolled", { exact: true }));
    expect(screen.getByRole("menu", { name: "Session actions" })).toBeTruthy();
    // The list reports a scroll that began before the menu opened (same frame): the menu stays.
    fireEvent.scroll(container.firstElementChild ?? container);
    expect(screen.getByRole("menu", { name: "Session actions" })).toBeTruthy();
    // From the next frame on, scrolling away dismisses it.
    for (const frame of frames.splice(0)) frame(0);
    fireEvent.scroll(container.firstElementChild ?? container);
    expect(screen.queryByRole("menu", { name: "Session actions" })).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it("remembers a collapsed project while keeping its header available", () => {
  localStorage.clear();
  const props = { sessions: [{ id: "s1", name: "Worker", projectName: "Build", bridgeId: "bridge", shellType: "shell", status: "running", createdAt: "", updatedAt: "" } as Session],
    selectedSessionId: null, onSelectSession: vi.fn() };
  const view = render(<SessionList {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Build", expanded: true }));
  expect(screen.queryByText("Worker")).toBeNull();
  view.unmount();
  render(<SessionList {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Build", expanded: false }));
  expect(screen.getByText("Worker")).toBeTruthy();
  localStorage.clear();
});

it("keeps an empty project across reloads and offers placement and session creation", () => {
  localStorage.clear();
  const add = vi.fn();
  const change = vi.fn();
  const props = { sessions: [], selectedSessionId: null, onSelectSession: vi.fn(), onAddSession: add,
    projectComputers: [{ id: "desk", label: "Desk" }, { id: "studio", label: "Studio" }], onProjectBridgesChange: change };
  const first = render(<SessionList {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Create project/ }));
  const create = within(screen.getByRole("dialog", { name: "Create project" }));
  fireEvent.change(create.getByLabelText("Project name"), { target: { value: "Launch" } });
  fireEvent.click(create.getByRole("button", { name: "Create" }));
  first.unmount();
  render(<SessionList {...props} />);
  fireEvent.click(screen.getByLabelText("Add session to Launch"));
  expect(add).toHaveBeenCalledWith("Launch");
  fireEvent.click(screen.getByLabelText("More actions for Launch"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Project settings" }));
  expect(screen.getByRole("dialog", { name: "Project settings" })).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Studio"));
  expect(change).toHaveBeenCalledWith("Launch", ["desk"]);
  localStorage.clear();
});

it("offers an empty project in session actions when the project allows the owning bridge", () => {
  localStorage.setItem("ftown:projects", JSON.stringify(["Launch", "Restricted", "Occupied"]));
  const session: Session = { id: "root", name: "Unassigned session", bridgeId: "desk", shellType: "shell",
    status: "completed", createdAt: "", updatedAt: "" };
  const onMoveSessionToProject = vi.fn().mockResolvedValue(undefined);
  render(<SessionList sessions={[session, { ...session, id: "occupied", projectName: "Occupied" }]}
    selectedSessionId={null} onSelectSession={vi.fn()} onStopSession={vi.fn()} onRemoveSession={vi.fn()}
    projectBridges={new Map([["Restricted", ["studio"]]])} onMoveSessionToProject={onMoveSessionToProject} />);

  const section = within(screen.getByRole("region", { name: "No project" }));
  fireEvent.keyDown(section.getByLabelText("Session actions"), { key: "Enter" });
  const menu = within(screen.getByRole("menu", { name: "Session actions" }));
  fireEvent.click(menu.getByRole("menuitem", { name: "Move to project…" }));
  const dialog = within(screen.getByRole("dialog", { name: "Move session to project" }));
  const picker = dialog.getByLabelText("Destination project");
  expect(within(picker).queryByRole("option", { name: "Restricted" })).toBeNull();
  expect(within(picker).getByRole("option", { name: "Occupied" })).toBeTruthy();
  fireEvent.change(picker, { target: { value: "Launch" } });
  fireEvent.click(dialog.getByRole("button", { name: "Move" }));
  expect(onMoveSessionToProject).toHaveBeenCalledWith(session, "Launch");
  localStorage.clear();
});

it("moves an assigned child into an occupied project as a new root", () => {
  const parent: Session = { id: "parent", bridgeId: "desk", name: "Manager", projectName: "Source", status: "running", createdAt: "", updatedAt: "" };
  const child = { ...parent, id: "child", name: "Child", parentSessionId: parent.id };
  const move = vi.fn().mockResolvedValue(undefined);
  render(<SessionList sessions={[parent, child, { ...parent, id: "other", projectName: "Target" }]}
    selectedSessionId={null} onSelectSession={vi.fn()} onStopSession={vi.fn()} onRemoveSession={vi.fn()} onMoveSessionToProject={move} />);
  const source = within(screen.getByRole("region", { name: "Source" }));
  const expand = source.queryByLabelText("Expand children");
  if (expand) fireEvent.click(expand);
  const row = source.getByText("Child", { exact: true }).closest("button")!;
  fireEvent.keyDown(within(row).getByLabelText("Session actions"), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to project…" }));
  const dialog = within(screen.getByRole("dialog", { name: "Move session to project" }));
  fireEvent.change(dialog.getByLabelText("Destination project"), { target: { value: "Target" } });
  fireEvent.click(dialog.getByRole("button", { name: "Move" }));
  expect(move).toHaveBeenCalledWith(child, "Target", true);
});

it("offers upgraded online home bridges in project settings and preserves the destination after a failed move", async () => {
  const home = { id: "platform", name: "Platform", bridgeId: "desk" };
  const homes = [{id: "desk", label: "Desk"}, {id: "studio", label: "Studio"}, {id: "old", label: "Older bridge"}];
  const move = vi.fn().mockRejectedValueOnce(Error("Target disconnected")).mockResolvedValueOnce(undefined);
  render(<SessionList sessions={[]} selectedSessionId={null} onSelectSession={vi.fn()}
    onProjectBridgesChange={vi.fn()} upgradedBridges={new Set(["desk", "studio"])} projectBridges={new Map([["Platform", ["desk"]]])}
    boards={{ projects: [home], homes, create: vi.fn(), change: vi.fn(), open: vi.fn(), move }} />);
  fireEvent.click(screen.getByLabelText("More actions for Platform"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Project settings" }));
  const dialog = within(screen.getByRole("dialog", { name: "Project settings" }));
  const picker = dialog.getByLabelText("New home computer");
  expect(within(picker).queryByRole("option", { name: "Older bridge" })).toBeNull();
  fireEvent.change(picker, { target: { value: "studio" } });
  const button = dialog.getByRole("button", { name: "Move project storage" });
  fireEvent.click(button);
  expect((await dialog.findByRole("alert")).textContent).toBe("Target disconnected");
  expect((picker as HTMLSelectElement).value).toBe("studio");
  fireEvent.click(button);
  expect(move).toHaveBeenCalledTimes(2);
  expect(move).toHaveBeenLastCalledWith(home, "studio");
});

it("groups sessions by project ID under the board name so renames and name variants do not split a project", () => {
  const base = { bridgeId: "desk", shellType: "shell", status: "running", createdAt: "", updatedAt: "" } as const;
  const sessions: Session[] = [
    { ...base, id: "a", name: "Old name", projectName: "App", projectId: "proj-app" },
    { ...base, id: "b", name: "Variant", projectName: "app-v2", projectId: "proj-app" },
    { ...base, id: "c", name: "Legacy", projectName: "Renamed App" },
    { ...base, id: "d", name: "Elsewhere", projectName: "Other" },
  ];
  const boards = { projects: [{ id: "proj-app", name: "Renamed App", bridgeId: "desk" }], homes: [{ id: "desk", label: "Desk" }],
    open: vi.fn(), create: vi.fn(), change: vi.fn() };
  render(<SessionList sessions={sessions} boards={boards} selectedSessionId={null} onSelectSession={vi.fn()} />);
  const project = within(screen.getByRole("region", { name: "Renamed App" }));
  for (const name of ["Old name", "Variant", "Legacy"]) expect(project.getByText(name, { exact: true })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "App" })).toBeNull();
  expect(screen.queryByRole("region", { name: "app-v2" })).toBeNull();
  expect(within(screen.getByRole("region", { name: "Other" })).getByText("Elsewhere", { exact: true })).toBeTruthy();
});

it("moving into a board project sends its project ID with the name", () => {
  const session: Session = { id: "root", name: "Loose", bridgeId: "desk", shellType: "shell", projectName: "Other", status: "completed", createdAt: "", updatedAt: "" };
  const move = vi.fn().mockResolvedValue(undefined);
  const boards = { projects: [{ id: "proj-app", name: "App", bridgeId: "desk" }], homes: [{ id: "desk", label: "Desk" }],
    open: vi.fn(), create: vi.fn(), change: vi.fn() };
  render(<SessionList sessions={[session]} boards={boards} selectedSessionId={null} onSelectSession={vi.fn()} onStopSession={vi.fn()}
    onRemoveSession={vi.fn()} onMoveSessionToProject={move} />);
  fireEvent.keyDown(within(screen.getByRole("region", { name: "Other" })).getByLabelText("Session actions"), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to project…" }));
  const dialog = within(screen.getByRole("dialog", { name: "Move session to project" }));
  fireEvent.change(dialog.getByLabelText("Destination project"), { target: { value: "App" } });
  fireEvent.click(dialog.getByRole("button", { name: "Move" }));
  expect(move).toHaveBeenCalledWith(session, "App", false, "proj-app");
});

it("offers Stop only for an agent that runs, and Remove for every one", () => {
  const base: Session = { id: "a", bridgeId: "desk", name: "Agent", status: "running", createdAt: "", updatedAt: "" };
  for (const [status, entries] of [["running", ["Stop", "Remove"]], ["completed", ["Remove"]]] as const) {
    const view = render(<SessionList sessions={[{ ...base, status }]} selectedSessionId={null} onSelectSession={vi.fn()} onStopSession={vi.fn()} onRemoveSession={vi.fn()} />);
    fireEvent.keyDown(screen.getByLabelText("Session actions"), { key: "Enter" });
    expect(screen.getAllByRole("menuitem").map(item => item.textContent).filter(name => name === "Stop" || name === "Remove")).toEqual(entries);
    view.unmount();
  }
});
