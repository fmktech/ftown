// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { bridgeLetter } from "./BridgeBadge";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session } from "@/types";
import { BridgesDialog } from "./BridgesDialog";

afterEach(cleanup);
it("opens updates for the chosen computer and shows its load", () => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  const updates = vi.fn();
  const close = vi.fn();
  const GiB = 2 ** 30;
  render(<BridgesDialog computers={[{ id: "bridge-a", label: "Workstation", number: 2, ready: true, online: true },
    { id: "bridge-b", label: "Laptop", ready: false, online: false, update: { status: null, lastKnownVersion: "1.2.3" } }]}
    resources={new Map([["bridge-a", { sampledAt: 1, cpuPercent: 42, freeRamBytes: 2 * GiB, availableRamBytes: 10 * GiB, totalRamBytes: 16 * GiB, freeDiskBytes: 3 * GiB, memoryPressure: "normal" }]])}
    instructions={vi.fn()} create={vi.fn()} updates={updates} security={vi.fn()} routing={vi.fn()} close={close} />);
  expect(screen.getByText("B")).toBeTruthy();
  const card = within(screen.getByRole("region", { name: "Workstation" }));
  expect(card.getByRole("toolbar", { name: "Actions for Workstation" }).textContent).toBe("New sessionInstructionsModels⋯");
  expect(card.getByText("42%")).toBeTruthy();
  expect(card.getByText("10 of 16 GB free")).toBeTruthy();
  expect(card.getByText("3.2 GB")).toBeTruthy();
  expect(card.queryByText(/pressure/)).toBeNull();
  expect(card.getByRole("meter", { name: "Memory usage" }).getAttribute("aria-valuenow")).toBe("38");
  expect(card.getByText("ftown version unknown")).toBeTruthy();
  expect(screen.getByText("ftown 1.2.3").parentElement?.textContent).toContain("last reported");
  expect(card.queryByRole("menu")).toBeNull();
  const more = card.getByRole("button", { name: "More actions for Workstation" });
  fireEvent.click(more);
  const updatesItem = card.getByRole("menuitem", { name: "Updates…" });
  expect(document.activeElement).toBe(updatesItem);
  fireEvent.keyDown(updatesItem, { key: "ArrowDown" });
  expect(document.activeElement).toBe(card.getByRole("menuitem", { name: "Security log" }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(card.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  // A back gesture closes the menu first, then the window.
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(card.queryByRole("menu")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(more);
  fireEvent.pointerDown(document.body);
  expect(card.queryByRole("menu")).toBeNull();
  fireEvent.click(more);
  fireEvent.click(card.getByRole("menuitem", { name: "Updates…" }));
  expect(updates).toHaveBeenCalledWith("bridge-a");
});

it("marks high load with a word and a colour, and trusts macOS pressure over free memory", () => {
  const GiB = 2 ** 30;
  const load = (cpuPercent: number, free: number, memoryPressure?: "normal" | "warning" | "critical") => ({ sampledAt: 1, cpuPercent, freeRamBytes: free * GiB, totalRamBytes: 32 * GiB, freeDiskBytes: null, ...(memoryPressure && { memoryPressure }) });
  const computers = ["busy", "calm", "limit", "warned", "mac", "full", "away"].map(id => ({ id, label: id, ready: true, online: id !== "away" }));
  render(<BridgesDialog computers={computers} resources={new Map([["busy", load(91, 2)], ["calm", load(84, 20)], ["limit", load(85, 20)], ["warned", load(5, 20, "warning")], ["mac", load(5, 1, "normal")], ["full", load(5, 20, "critical")], ["away", load(91, 2)]])}
    instructions={vi.fn()} create={vi.fn()} updates={vi.fn()} security={vi.fn()} routing={vi.fn()} close={vi.fn()} />);
  const high = (name: string) => [...screen.getByRole("region", { name }).querySelectorAll('[data-high="true"] dt')].map(node => node.textContent);
  expect(["busy", "calm", "limit", "warned", "mac", "full", "away"].map(high)).toEqual([["CPU", "Memory"], [], ["CPU"], ["Memory"], [], ["Memory"], []]);
  expect(screen.getByText("91% busy")).toBeTruthy();
  expect(screen.getByText("critical pressure")).toBeTruthy();
});

it("shows how many sessions each computer has, who needs the user, and opens one", () => {
  const session = (id: string, bridgeId: string) => ({ id, name: id, bridgeId, status: "running" }) as Session;
  const asks = { activity: "idle", attention: { type: "agent_needs_input", title: "Which key?", message: "", receivedAt: 1 } } as unknown as SessionActivity;
  const openSession = vi.fn();
  render(<BridgesDialog computers={[{ id: "a", label: "Desk", ready: true, online: true }, { id: "b", label: "Lab", ready: false, online: false }, { id: "c", label: "New", ready: true, online: true }]} resources={new Map()}
    sessions={[session("build", "a"), session("signing", "a"), session("away", "b")]} activity={new Map([["signing", asks], ["away", asks]])} openSession={openSession}
    instructions={vi.fn()} create={vi.fn()} updates={vi.fn()} security={vi.fn()} routing={vi.fn()} close={vi.fn()} />);
  const desk = within(screen.getByRole("region", { name: "Desk" }));
  expect(desk.getByText("2 sessions · 1 needs you")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Lab" })).getByText("1 session")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "New" })).getByText("No sessions")).toBeTruthy();
  const show = desk.getByRole("button", { name: "Show sessions on Desk" });
  expect(show.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(show);
  const rows = within(desk.getByRole("list", { name: "Sessions on Desk" })).getAllByRole("button");
  expect(rows.map(row => row.textContent)).toEqual(["signingNeeds you:Which key?", "build"]);
  fireEvent.click(rows[0]);
  expect(openSession).toHaveBeenCalledWith("signing");
  fireEvent.click(desk.getByRole("button", { name: "Hide sessions on Desk" }));
  expect(desk.queryByRole("list")).toBeNull();
});

it("acts on the computer whose card is used, and tells two with one name apart", () => {
  const action = { create: vi.fn(), instructions: vi.fn(), routing: vi.fn(), updates: vi.fn(), security: vi.fn() };
  render(<BridgesDialog computers={[{ id: "a", label: "Desk", number: 1, ready: true, online: true }, { id: "b", label: "Desk", number: 2, ready: true, online: true }]}
    resources={new Map()} {...action} close={vi.fn()} />);
  expect(screen.getByRole("region", { name: "Desk, A" })).toBeTruthy();
  const second = within(screen.getByRole("region", { name: "Desk, B" }));
  const more = second.getByRole("button", { name: "More actions for Desk, B" });
  for (const name of ["New session", "Instructions", "Models"]) fireEvent.click(second.getByRole("button", { name }));
  for (const name of ["Updates…", "Security log"]) { fireEvent.click(more); fireEvent.click(second.getByRole("menuitem", { name })); }
  for (const call of Object.values(action)) expect(call).toHaveBeenCalledExactlyOnceWith("b");
  fireEvent.click(more);
  fireEvent.keyDown(document.activeElement!, { key: "Tab" });
  expect(second.queryByRole("menu")).toBeNull();
});

it("continues bridge letters after Z without changing earlier assignments", () => {
  expect([1, 4, 26, 27, 52, 53].map(bridgeLetter)).toEqual(["A", "D", "Z", "AA", "AZ", "BA"]);
});
