// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InboxPanel } from "./InboxPanel";
import { Menu, type MenuActions, type MenuProps } from "./Menu";

afterEach(cleanup);
const every = () => ({ openComputers: vi.fn(), openSkills: vi.fn(), openModels: vi.fn(), openSecurity: vi.fn(), connectComputer: vi.fn(), openStartDetails: vi.fn(), newProject: vi.fn(), showProject: vi.fn(), toggleWorkers: vi.fn(), toggleBoards: vi.fn(), toggleTalks: vi.fn(), openList: vi.fn(), leave: vi.fn() });
/** With the button that opens it, as on the map. */
function Page({ onOpen, ...more }: Partial<MenuProps> & { actions: MenuActions; onOpen?: () => void }) {
  const [open, setOpen] = useState(false);
  return <><button onClick={() => { setOpen(true); onOpen?.(); }}>opener</button><input aria-label="elsewhere" />
    {open && <Menu computers={3} offline={0} updates={0} hiddenProjects={[]} workers="folded" boards talks={false} leaveLabel="Disconnect" onClose={() => setOpen(false)} {...more} />}</>;
}
function openMenu(more: Partial<MenuProps> = {}) {
  const actions = every();
  render(<Page actions={actions} {...more} />);
  screen.getByText("opener").focus();
  fireEvent.click(screen.getByText("opener"));
  return actions;
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("the menu of the map", () => {
  it.each([["Computers", "openComputers"], ["Connect a computer", "connectComputer"], ["Skills", "openSkills"], ["Accounts and models", "openModels"], ["Security and devices", "openSecurity"], ["New project", "newProject"], ["Start details", "openStartDetails"], ["Back to the list view", "openList"], ["Disconnect", "leave"]] as const)("%s opens its window and closes the menu", (name, action) => {
    const actions = openMenu();
    press(new RegExp(`^${name}`));
    expect(actions[action]).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByText("opener"));
  });

  it("leaves out what this page cannot do", () => {
    openMenu({ actions: { openComputers: vi.fn(), showProject: vi.fn(), toggleWorkers: vi.fn(), toggleBoards: vi.fn(), toggleTalks: vi.fn(), openList: vi.fn() } });
    expect(screen.getAllByRole("button").map(b => b.textContent?.slice(0, 9)).filter(Boolean)).toEqual(["opener", "Computers", "Back to t"]);
  });

  it("has words for hidden agents without a project", () => {
    const actions = openMenu({ hiddenProjects: ["", "Orchard"] }); fireEvent.click(screen.getByRole("button", { name: /^No project/ })); expect(actions.showProject).toHaveBeenCalledExactlyOnceWith("");
  });
  it("says what is away and what can be updated, and shows a hidden project again as text", () => {
    const actions = openMenu({ computers: 6, offline: 2, updates: 1, hiddenProjects: ["<b>Old</b> shop"] });
    expect(screen.getByRole("button", { name: /^Computers/ }).textContent).toContain("4 of 6 in reach, 1 can be updated");
    press(/^<b>Old<\/b> shop/);
    expect(actions.showProject).toHaveBeenCalledWith("<b>Old</b> shop");
  });

  it("the switch for the workers says how it stands and keeps the menu open", () => {
    const actions = openMenu({ workers: "shown" });
    const button = screen.getByRole("switch", { name: /Show all workers/ });
    expect(button.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(button);
    expect(actions.toggleWorkers).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy();
  });

  it("takes the focus, and Esc gives it back to the button that opened it", () => {
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    openMenu();
    const panel = screen.getByRole("dialog", { name: "Menu" });
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(panel, { key: "Escape" });
    window.removeEventListener("keydown", outside);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByText("opener"));
    expect(outside).not.toHaveBeenCalled();
  });

  it("does not take the focus away from a window it opened", () => {
    const actions = every();
    actions.openComputers.mockImplementation(() => screen.getByLabelText("elsewhere").focus());
    render(<Page actions={actions} />);
    fireEvent.click(screen.getByText("opener"));
    press(/^Computers/);
    expect(document.activeElement).toBe(screen.getByLabelText("elsewhere"));
  });
});

it("the inbox of the map is today's inbox in a panel", () => {
  const onClose = vi.fn(), never = vi.fn();
  render(<InboxPanel entries={[]} onClose={onClose} onOpenSession={never} onDismiss={never} onReply={never} onAnswer={never} />);
  const panel = screen.getByRole("dialog", { name: "Inbox" });
  expect(panel.textContent).toContain("No messages.");
  expect(panel.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("turns boards and discussions on and off, and stays open", () => {
  const actions = openMenu(), named = (name: RegExp) => screen.getByRole("switch", { name });
  expect(named(/^Show boards/).getAttribute("aria-checked")).toBe("true"); expect(named(/^Show discussions/).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(named(/^Show boards/)); fireEvent.click(named(/^Show discussions/));
  expect(actions.toggleBoards).toHaveBeenCalledOnce(); expect(actions.toggleTalks).toHaveBeenCalledOnce(); expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy();
});
