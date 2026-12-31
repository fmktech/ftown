// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { InstructionsDialog } from "./InstructionsDialog";
import { SessionList } from "./SessionList";
import { SessionOverview } from "./SessionOverview";
import { PullRequestStatusProvider } from "./PullRequestStatusProvider";

afterEach(() => { cleanup(); localStorage.clear(); });
const stamp = "2026-12-28T09:00:00.000Z";
const session = (id: string, fields: Partial<Session> = {}): Session => ({ id, name: id, bridgeId: "studio", shellType: "claude", status: "running", createdAt: stamp, updatedAt: stamp, ...fields });
const big = (name: string | RegExp) => expect(screen.getByRole("button", { name }).classList.contains("touch-size"), String(name)).toBe(true);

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
  const label = getComputedStyle(screen.getByText(name));
  expect(label.minWidth).toBe("0px"); expect(label.overflow).toBe("hidden"); expect(label.flexShrink).not.toBe("0");
  expect(screen.getByRole("button", { name: "Hand off " + name }).classList).toContain("ov-action");
  const sheet = [...container.querySelectorAll("style"), ...document.querySelectorAll("style")].map(node => node.textContent).join("");
  expect(sheet).toMatch(/@media \(max-width: ?767px\), ?\(pointer: ?coarse\)\{\.ov-line\{flex-wrap:wrap\}\.ov-action\{min-height:44px;min-width:44px\}/);
});

it("on the board everything that can be tapped is 44 px high on phones and touch screens, also next to a parent ticket", () => {
  const sheet = readFileSync("src/components/project-tickets.css", "utf8"), touch = sheet.slice(sheet.indexOf("@media (max-width: 767px), (pointer: coarse) {"));
  expect(touch).toMatch(/\.ticket-select, \.ticket-start, \.ticket-parent, [^{]*\.ticket-sessions \.btn-ghost \{ min-height: 44px; \}/);
  for (const rule of [".ticket-board-compose .ticket-primary::after {", ".ticket-card-title {", ".ticket-parent + div .ticket-card-title {", ".ticket-sessions summary {"]) expect(touch, rule).toContain(rule);
});

it.each([1, 2])("with %i boards of one project the buttons + and … keep their place, only the names of boards get shorter", count => {
  const projects = ["studio", "build"].slice(0, count).map(bridgeId => ({ id: bridgeId, bridgeId, name: "Webshop" }));
  render(<SessionList sessions={[]} selectedSessionId={null} onSelectSession={vi.fn()} onAddSession={vi.fn()} bridgeIdentities={new Map([["studio", { number: 1, name: "mac-studio" }], ["build", { number: 2, name: "linux-build-server-frankfurt-02" }]])}
    boards={{ projects, homes: [], open: vi.fn(), create: vi.fn(), change: vi.fn() }} />);
  const more = screen.getByRole("button", { name: "More actions for Webshop" }), add = screen.getByRole("button", { name: "Add session to Webshop" }), boards = screen.getAllByRole("button", { name: /^Open board for Webshop/ });
  expect(boards).toHaveLength(count);
  for (const fixed of [more, add]) expect(fixed.classList.contains("shrink-0")).toBe(true);
  for (const board of boards) expect(board.classList.contains("truncate")).toBe(count > 1);
  expect(more.parentElement!.classList.contains("shrink-0")).toBe(count === 1);
  expect(more.closest(".project-head")!.getAttribute("data-boards")).toBe(String(count));
});
it("the arrow before children takes no tap of the row above", () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  expect(css).toContain(".session-children-toggle::after { content: \"\"; position: absolute; inset: -9px -12px -26px; }");
});
