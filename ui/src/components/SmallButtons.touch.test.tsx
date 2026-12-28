// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import EnvVarsEditor from "./EnvVarsEditor";
import { InstructionsDialog } from "./InstructionsDialog";
import { SessionList } from "./SessionList";
import { SessionOverview } from "./SessionOverview";
import { PullRequestStatusProvider } from "./PullRequestStatusProvider";

afterEach(() => { cleanup(); localStorage.clear(); });
const css = readFileSync("src/app/globals.css", "utf8");
const stamp = "2026-12-28T09:00:00.000Z";
const session = (id: string, fields: Partial<Session> = {}): Session => ({ id, name: id, bridgeId: "studio", shellType: "claude", status: "running", createdAt: stamp, updatedAt: stamp, ...fields });
const big = (name: string | RegExp) => expect(screen.getByRole("button", { name }).classList.contains("touch-size"), String(name)).toBe(true);

it("a button for a finger is at least 44 px in both directions, on phones and touch screens only", () => {
  const block = css.split("@media (max-width: 767px), (pointer: coarse) {").find(part => part.includes(".touch-size"));
  expect(block).toMatch(/\.touch-size \{ min-width: 44px; min-height: 44px; \}/);
  expect(css.match(/\.touch-size \{/g)).toHaveLength(1);
});

describe("environment variables", () => {
  it("Remove is hidden until the pointer is on its row only where there is a pointer, and removes the variable", () => {
    const change = vi.fn();
    render(<EnvVarsEditor value={{ FIRST_API_KEY: "one", SECOND: "two" }} onChange={change} />);
    if (!screen.queryByRole("button", { name: "Remove FIRST_API_KEY" })) fireEvent.click(screen.getByRole("button", { name: /Environment Variables/ }));
    const remove = screen.getByRole("button", { name: "Remove FIRST_API_KEY" });
    expect(remove.className).not.toMatch(/opacity-\d/);
    expect(css).toMatch(/@media \(min-width: 768px\) and \(hover: hover\) and \(pointer: fine\) \{\s*\.env-row:not\(:hover, :focus-within\) \.env-remove \{ opacity: 0; \}/);
    big("Remove FIRST_API_KEY"); expect(screen.getAllByRole("button", { name: "Reveal value" }).every(eye => eye.classList.contains("touch-size"))).toBe(true); big("Add");
    fireEvent.click(remove); expect(change).toHaveBeenCalledWith({ SECOND: "two" });
  });
});

it("the buttons of a project and of the instructions are large enough for a finger", () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; }; HTMLDialogElement.prototype.close = function () { this.open = false; };
  const view = render(<SessionList sessions={[session("a")]} selectedSessionId={null} onSelectSession={vi.fn()} onAddSession={vi.fn()} />);
  big(/^More actions for /); big("+ Create project"); view.unmount();
  render(<InstructionsDialog bridgeId="studio" name="mac-studio" send={vi.fn(async () => ({ requestId: "r", success: true, data: { content: "" } }))} close={vi.fn()} />);
  big("Close agent instructions");
});

it("in the Overview a long name is shortened and never runs under the buttons beside it", () => {
  const manager = session("manager"), name = "Order confirmation e-mail templates in six languages";
  const child = session("child", { name, parentSessionId: "manager", block: { reason: "usage_limit", screenTail: "", detectedAt: stamp, transitionKey: "k" }, card: { state: "blocked", headline: "Limit", updatedAt: stamp } });
  const { container } = render(<PullRequestStatusProvider send={async () => ({ requestId: "r", success: true })} sessions={[manager, child]} readyBridgeIds={["studio"]} connected={false}>
    <SessionOverview session={manager} sessions={[manager, child]} onHandoff={async () => {}} /></PullRequestStatusProvider>);
  const label = screen.getByText(name);
  expect(label.style.minWidth).toBe("0px"); expect(label.style.overflow).toBe("hidden"); expect(label.style.flexShrink).not.toBe("0");
  expect(screen.getByRole("button", { name: "Hand off " + name }).className).toBe("ov-action");
  const sheet = [...container.querySelectorAll("style"), ...document.querySelectorAll("style")].map(node => node.textContent).join("");
  expect(sheet).toMatch(/@media \(max-width: ?767px\), ?\(pointer: ?coarse\)\{\.ov-line\{flex-wrap:wrap\}\.ov-action\{min-height:44px;min-width:44px\}/);
});
