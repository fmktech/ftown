// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HiddenNow, HiddenWaits } from "./HiddenLines";

const undo = vi.fn(), close = vi.fn(), show = vi.fn();
const button = (name: string) => screen.getByRole("button", { name });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("a project was hidden just now", () => {
  it("says where it is gone, and brings it back", () => {
    render(<HiddenNow name="Orchard" onUndo={undo} onClose={close} />);
    expect(screen.getByRole("status").textContent).toBe("Orchard is hidden on the map and in the list.");
    fireEvent.click(button("Undo")); expect(undo).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
    fireEvent.click(button("Close")); expect(close).toHaveBeenCalledOnce();
  });
  it("has words for agents without a project", () => {
    render(<HiddenNow name="" onUndo={undo} onClose={close} />);
    expect(screen.getByRole("status").textContent).toBe("The agents without a project are hidden on the map and in the list.");
  });
  it("takes the keyboard, whose button is gone, also for the next project", () => {
    const { rerender } = render(<HiddenNow name="Orchard" onUndo={undo} onClose={close} />);
    expect(document.activeElement).toBe(button("Undo"));
    button("Close").focus(); rerender(<HiddenNow name="Orchard" onUndo={undo} onClose={close} />);
    expect(document.activeElement).toBe(button("Close"));
    rerender(<HiddenNow name="Harbour" onUndo={undo} onClose={close} />);
    expect(document.activeElement).toBe(button("Undo"));
  });
  it("closes with Escape, and the page does not hear of it", () => {
    const page = vi.fn();
    render(<div onKeyDown={page}><HiddenNow name="Orchard" onUndo={undo} onClose={close} /></div>);
    fireEvent.keyDown(button("Undo"), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce(); expect(page).not.toHaveBeenCalled();
  });
});

describe("somebody waits in a hidden project", () => {
  it("says how many, and shows them", () => {
    render(<HiddenWaits found={{ projects: ["Orchard"], sessions: ["a", "b"] }} onShow={show} />);
    fireEvent.click(button("2 waiting agents are in a hidden project. Show them")); expect(show).toHaveBeenCalledOnce();
  });
  it("is not there when nobody waits", () => {
    const { container } = render(<HiddenWaits found={{ projects: [], sessions: [] }} onShow={show} />);
    expect(container.innerHTML).toBe("");
  });
});
