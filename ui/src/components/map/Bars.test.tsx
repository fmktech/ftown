// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bars } from "./Bars";
import type { BarsProps, MapActions } from "./types";

afterEach(cleanup);
const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
function show(more: Partial<BarsProps> = {}) {
  const actions = { openComputers: vi.fn(), openInbox: vi.fn(), newAgent: vi.fn() } as unknown as MapActions;
  const props: BarsProps = { waiting: { question: [], review: [], stuck: [] }, news: false, hidden: { projects: [], sessions: [] }, onShowHidden: vi.fn(), online: 2, computers: 2, actions, onNext: vi.fn(), onFit: vi.fn(), onZoom: vi.fn(), onSearch: vi.fn(), onMenu: vi.fn(), ...more };
  render(<Bars {...props} />);
  return props;
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("the bars of the map", () => {
  it("counts each kind on its own and goes to the next of it", () => {
    const { onNext } = show({ waiting: { question: ids(3), review: ids(1), stuck: ids(120) } });
    press("3 agents ask you. Go to the next one");
    press("1 agent is ready for your review. Go to the next one");
    const stuck = screen.getByRole("button", { name: "120 agents cannot go on. Go to the next one" });
    expect(stuck.textContent).toBe("99+");
    fireEvent.click(stuck);
    expect(vi.mocked(onNext).mock.calls).toEqual([["question"], ["review"], ["stuck"]]);
  });

  it("shows no count for nothing, and news only as a dot with its words in the name", () => {
    show({ news: true });
    expect(screen.queryByRole("button", { name: /Go to the next one/ })).toBeNull();
    const inbox = screen.getByRole("button", { name: "Inbox, nothing waiting, finished work is new" });
    expect(inbox.textContent).toBe("");
    expect(inbox.querySelector(".m2-news")).not.toBeNull();
  });

  it("says how many computers are away", () => {
    const { actions } = show({ online: 4, computers: 6 });
    const button = screen.getByRole("button", { name: "Computers, 2 of 6 offline" });
    expect(button.textContent).toBe("4/6");
    fireEvent.click(button);
    expect(actions.openComputers).toHaveBeenCalledOnce();
  });

  it("does what each tool says, and every button has a name and a tooltip", () => {
    const p = show();
    press("Menu"); press(/^Inbox/); press("See everything"); press("Smaller"); press("Larger"); press("Find an agent"); press("New agent");
    for (const f of [p.onMenu, p.actions.openInbox, p.onFit, p.onSearch]) expect(f).toHaveBeenCalledOnce();
    const [[smaller], [larger]] = vi.mocked(p.onZoom).mock.calls;
    expect(smaller).toBeLessThan(1);
    expect(larger).toBeGreaterThan(1);
    expect(p.actions.newAgent).toHaveBeenCalledWith("");
    for (const b of screen.getAllByRole("button")) { expect(b.getAttribute("aria-label")).toBeTruthy(); expect(b.title).toContain(b.getAttribute("aria-label")!); }
  });

  it("shows or folds all workers, and only where somebody has workers", () => {
    const onWorkers = vi.fn();
    show({ workers: "folded", onWorkers });
    expect(screen.getByRole("button", { name: "Show all workers" }).getAttribute("aria-keyshortcuts")).toBe("Shift+W");
    press("Show all workers");
    expect(onWorkers).toHaveBeenCalledTimes(1);
    cleanup();
    show({ workers: "shown", onWorkers });
    press("Fold all workers");
    expect(onWorkers).toHaveBeenCalledTimes(2);
    cleanup();
    show({ onWorkers });
    expect(screen.queryByRole("button", { name: /all workers/ })).toBeNull();
  });

  it("says how many wait in hidden projects, and shows them", () => {
    const { onShowHidden } = show({ waiting: { question: ids(3), review: [], stuck: [] }, hidden: { projects: ["Kiosk"], sessions: ids(2) } });
    expect(screen.getByRole("button", { name: /hidden project/ }).textContent).toBe("2 waiting, hidden");
    press("2 waiting agents are in a hidden project. Show them"); expect(onShowHidden).toHaveBeenCalledOnce();
    cleanup(); show(); expect(screen.queryByRole("button", { name: /hidden/ })).toBeNull();
  });
});
