// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BridgeUpdatesDialog } from "./BridgeUpdatesDialog";
import type { UpdateView } from "@/hooks/useBridgeUpdates";

const view: UpdateView = { loading: false, message: null, operation: null, complete: false, status: {
  schema: 1, bridgeId: "a", currentVersion: "1.0.0", latestVersion: "1.1.0", checkedAt: null, availability: "available", canUpdate: true, blockedReason: null, operation: null, manualCommand: "npx ftown@1.1.0 setup",
} };
const props = { open: true, name: "Workstation", view, onClose: vi.fn(), onCheck: vi.fn(), onUpdate: vi.fn() };
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("shows loading and availability honestly, including initial and failed checks", () => {
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, loading: true }} />);
  expect(screen.getByText("Checking for updates")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Update and restart" })).toBeNull();
  rerender(<BridgeUpdatesDialog {...props} view={view} />);
  expect(screen.getByText("Update available")).toBeTruthy();
  expect(screen.getByText("1.0.0")).toBeTruthy(); expect(screen.getByText("1.1.0")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, availability: "current", canUpdate: false } }} />);
  expect(screen.getByText("Up to date")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, availability: "unknown", canUpdate: false } }} />);
  expect(screen.getByText("Update status unavailable")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: null }} />);
  expect(screen.getByText("Not checked yet")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: null, message: "Update information unavailable." }} />);
  expect(screen.getByText("Couldn’t check for updates")).toBeTruthy();
  expect(screen.getByText("Update information unavailable.")).toBeTruthy();
});

it.each([false, true])("keeps the words about a silent computer while it is asked again (read open: %s)", loading => {
  render(<BridgeUpdatesDialog {...props} view={{ ...view, loading, silent: true, status: null, operation: { id: "op", target: "1.1.0" }, message: "No answer from the selected computer for 3 minutes." }} />);
  expect(screen.getByText("Couldn’t check for updates")).toBeTruthy(); expect(screen.getByTestId("update-warning")).toBeTruthy();
  expect(screen.getByText("No answer from Workstation for 3 minutes.")).toBeTruthy();
  expect(screen.queryByText("Checking for updates")).toBeNull(); expect(screen.queryByText("Update in progress")).toBeNull();
});

it("shows the setup by hand when the words name it, and lets it be closed", () => {
  const silent = { ...view, silent: true, status: null, operation: { id: "op", target: "1.1.0" }, message: "x" }, details = () => screen.getByText("Setup & runtime details").closest("details")!;
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={silent} />); expect(details().open).toBe(false);
  rerender(<BridgeUpdatesDialog {...props} view={{ ...silent, byHand: true }} />); expect(details().open).toBe(true); expect(within(details()).getByText("npx ftown@latest setup")).toBeTruthy();
  details().open = false; rerender(<BridgeUpdatesDialog {...props} view={{ ...silent, byHand: true, loading: true }} />); expect(details().open).toBe(false);
});

it.each([
  ["busy", /Waiting for sessions/], ["permission_denied", /does not have control permission/],
  ["not_enabled", /Updates are disabled/], ["unsupported_launch", /Automatic updates aren’t available/],
  ["in_progress", /Another update is already in progress/], ["release_unavailable", /latest release could not be checked/],
  ["node_incompatible", /Upgrade Node on (?!that|this)/], ["setup_record", /set up by a newer version/],
] as const)("shows %s guidance without an update action", (blockedReason, guidance) => {
  render(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, canUpdate: false, blockedReason } }} />);
  expect(screen.getByText(guidance)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Update and restart" })).toBeNull();
});

it("displays independently optional Node details in the compatibility notice or disclosure", () => {
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, canUpdate: false, blockedReason: "node_incompatible", currentNodeVersion: "24.12.0", requiredNodeEngine: "^24.22.1" } }} />);
  expect(screen.getByText("24.12.0")).toBeTruthy(); expect(screen.getByText("^24.22.1")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, currentNodeVersion: undefined, requiredNodeEngine: ">=24" } }} />);
  expect(screen.queryByText("24.12.0")).toBeNull();
  const details = screen.getByText("Setup & runtime details").closest("details")!;
  expect(details.open).toBe(false); expect(within(details).getByText(">=24")).toBeTruthy();
});

it("shows operation state instead of a misleading current status", () => {
  const operation = { id: "op", targetVersion: "1.1.0", phase: "failed" as const, startedAt: "2026-01-01", updatedAt: "2026-01-01", error: null };
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, availability: "current", operation } }} />);
  expect(screen.getByText("Update failed")).toBeTruthy(); expect(screen.queryByText("Up to date")).toBeNull();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, complete: true, status: { ...view.status!, operation: { ...operation, phase: "succeeded" } } }} />);
  expect(screen.getByText("Update completed")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, operation: { ...operation, phase: "succeeded" } } }} />);
  // Later there is a newer one: what succeeded before says nothing about it.
  expect(screen.getByText("Update available")).toBeTruthy(); expect(screen.getByRole("button", { name: "Update and restart" })).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, currentVersion: "1.1.0", availability: "current", canUpdate: false, operation: { ...operation, phase: "succeeded" } } }} />);
  expect(screen.getByText("Up to date")).toBeTruthy();
  // The new version has said that it is ready, and this page has not seen it yet.
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, operation: { id: "op", target: "1.1.0" }, status: { ...view.status!, operation: { ...operation, phase: "succeeded" } } }} />);
  expect(screen.getByText("Update in progress")).toBeTruthy();
});

it("does not show a previous operation while a different update is pending", () => {
  const previous = { id: "old", targetVersion: "1.0.1", phase: "failed" as const, startedAt: "2026-01-01", updatedAt: "2026-01-01", error: null };
  const pending = { ...view, operation: { id: "new", target: "1.1.0" }, status: { ...view.status!, operation: previous } };
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={pending} />);
  expect(screen.getByText("Update in progress")).toBeTruthy(); expect(screen.queryByText("Update failed")).toBeNull();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...pending, status: { ...pending.status, operation: { ...previous, phase: "succeeded" } } }} />);
  expect(screen.getByText("Update in progress")).toBeTruthy(); expect(screen.queryByText("Update available")).toBeNull();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...pending, status: { ...pending.status, operation: { ...previous, id: "new", targetVersion: "1.1.0", phase: "restarting" } } }} />);
  expect(screen.getByText("Update restarting")).toBeTruthy();
});

it("tells what became of a failed update, until that version or a newer one is installed", () => {
  const operation = { id: "op", targetVersion: "1.1.0", phase: "failed" as const, startedAt: "2026-01-01", updatedAt: "2026-01-01", error: "1.1.0 did not get ready. 1.0.0 is running again. The log is on the selected computer: ~/.ftown/logs/bridge.log" };
  const status = { ...view.status!, operation };
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, status }} />);
  expect(screen.getByText("Update failed")).toBeTruthy(); expect(screen.getByText("1.1.0 did not get ready. 1.0.0 is running again. The log is on Workstation: ~/.ftown/logs/bridge.log")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...status, latestVersion: "1.3.0" } }} />);
  expect(screen.getByRole("button", { name: "Update and restart" })).toBeTruthy();
  for (const currentVersion of ["1.1.0", "1.2.0"]) {
    rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...status, currentVersion, latestVersion: currentVersion, availability: "current", canUpdate: false } }} />);
    expect(screen.getByText("Up to date")).toBeTruthy(); expect(screen.queryByText(/did not get ready/)).toBeNull();
  }
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...status, currentVersion: "dev" } }} />);
  expect(screen.getByText("Update failed")).toBeTruthy();
});

it("names the way by hand when an older ftown could not start its update, and only then", () => {
  const operation = { id: "op", targetVersion: "1.1.0", phase: "failed" as const, startedAt: "2026-01-01", updatedAt: "2026-01-01", error: "Update could not be started" };
  const shown = (error: string, more = {}) => { cleanup(); render(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, ...more, operation: { ...operation, error } } }} />); return screen.queryByRole("list", { name: "Update by hand" }); };
  for (const error of ["Update could not be started", "Automatic update could not be started"]) {
    const list = shown(error)!;
    expect(within(list).getByText("npx ftown@1.1.0 setup")).toBeTruthy(); expect(within(list).getByText("ftown restart")).toBeTruthy();
    expect(screen.getAllByText("npx ftown@1.1.0 setup")).toHaveLength(1);
  }
  // A restart would end the sessions that the computer waits for.
  expect(shown(operation.error, { blockedReason: "busy", canUpdate: false })).toBeNull();
  expect(shown("1.1.0 did not get ready. 1.0.0 is running again.")).toBeNull();
});

it("says that others can change the folder of ftown, with the one command that corrects it", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const status = { ...view.status!, canUpdate: false, blockedReason: "setup_record" as const, openFolder: true as const, manualCommand: "chmod 700 ~/.ftown" };
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, status }} />);
  expect(screen.getByText("Update available")).toBeTruthy();
  expect(screen.getByText("Other users of Workstation can change ~/.ftown, so ftown does not update itself there. Run this on Workstation, then check again:")).toBeTruthy();
  expect(screen.getAllByText("chmod 700 ~/.ftown")).toHaveLength(1); expect(screen.queryByText(/npx ftown/)).toBeNull(); expect(screen.queryByText(/set up by a newer version/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Update and restart" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("chmod 700 ~/.ftown"));
  // Only this one command is ever shown.
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...status, manualCommand: "chmod 777 ~/.ftown" } }} />);
  expect(screen.queryByText(/chmod 777/)).toBeNull(); expect(screen.getByText("chmod 700 ~/.ftown")).toBeTruthy();
});

it("names both steps for a bridge that does not update itself, and is calm when there is nothing to do", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const status = { ...view.status!, canUpdate: false, blockedReason: "unsupported_launch" as const, serviceManager: true as const, restartCommand: "sudo systemctl restart ftown-bridge" };
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, status }} />);
  expect(screen.getByText(/ftown on Workstation does not update itself.*service manager.*no terminal/)).toBeTruthy();
  const steps = within(screen.getByRole("list", { name: "Update by hand" })).getAllByRole("listitem");
  expect(steps.map(step => step.textContent)).toEqual([expect.stringContaining("npx ftown@1.1.0 setup"), expect.stringContaining("sudo systemctl restart ftown-bridge")]);
  expect(screen.getAllByText("npx ftown@1.1.0 setup")).toHaveLength(1);
  for (const [index, command] of ["npx ftown@1.1.0 setup", "sudo systemctl restart ftown-bridge"].entries()) {
    fireEvent.click(within(steps[index]).getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(within(steps[index]).getByText("Copied.")).toBeTruthy()); expect(writeText).toHaveBeenLastCalledWith(command);
  }
  // Without a command, or with one that is not of this kind, only the sentence.
  for (const restartCommand of [undefined, "sudo systemctl restart x; reboot", "sudo systemctl restart -x", "rm -r x"]) {
    rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...status, restartCommand } }} />);
    expect(within(screen.getByRole("list", { name: "Update by hand" })).getAllByRole("listitem")[1].textContent).toBe("Restart the service that runs ftown, or stop ftown and start it as before.");
  }
  rerender(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...status, availability: "current", currentVersion: "1.1.0" } }} />);
  expect(screen.getByText("Up to date")).toBeTruthy(); expect(screen.queryByRole("list", { name: "Update by hand" })).toBeNull();
  expect(screen.getByText(/does not update itself/)).toBeTruthy(); expect(screen.queryByTestId("update-warning")).toBeNull();
  vi.unstubAllGlobals();
});

it("requires confirmation, cancels, and guards a change to ineligible before update", () => {
  const update = vi.fn(); const { rerender } = render(<BridgeUpdatesDialog {...props} onUpdate={update} />);
  fireEvent.click(screen.getByRole("button", { name: "Update and restart" }));
  expect(screen.getByText(/Running tmux sessions stay active/)).toBeTruthy(); expect(update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" })); expect(screen.queryByRole("group", { name: "Confirm ftown update" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Update and restart" }));
  rerender(<BridgeUpdatesDialog {...props} onUpdate={update} view={{ ...view, status: { ...view.status!, canUpdate: false, blockedReason: "busy" } }} />);
  expect((screen.getByRole("button", { name: "Confirm update and restart" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Confirm update and restart" })); expect(update).not.toHaveBeenCalled();
  rerender(<BridgeUpdatesDialog {...props} onUpdate={update} />);
  fireEvent.click(screen.getByRole("button", { name: "Confirm update and restart" })); expect(update).toHaveBeenCalledOnce();
});

it("validates and copies the manual command with failure feedback", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { rerender } = render(<BridgeUpdatesDialog {...props} view={{ ...view, status: { ...view.status!, manualCommand: "npx ftown@latest setup; echo unsafe" } }} />);
  fireEvent.click(screen.getByText("Setup & runtime details"));
  expect(screen.getByText("npx ftown@latest setup")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
  await waitFor(() => expect(screen.getByText("Copy unavailable; select the command above.")).toBeTruthy());
  expect(writeText).toHaveBeenCalledWith("npx ftown@latest setup");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
  expect(screen.getByText("Copy unavailable; select the command above.")).toBeTruthy();
  rerender(<BridgeUpdatesDialog {...props} open={false} />);
  rerender(<BridgeUpdatesDialog {...props} />);
  expect(screen.getByText("Setup & runtime details").closest("details")!.open).toBe(false);
  expect(screen.queryByText("Copy unavailable; select the command above.")).toBeNull();
});

it("resets confirmation on reopen and forwards close and check", () => {
  const close = vi.fn(), check = vi.fn(); const { rerender } = render(<BridgeUpdatesDialog {...props} onClose={close} onCheck={check} />);
  fireEvent.click(screen.getByRole("button", { name: "Check again" })); expect(check).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Update and restart" }));
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { bubbles: false, cancelable: true })); expect(close).toHaveBeenCalledOnce();
  rerender(<BridgeUpdatesDialog {...props} open={false} onClose={close} />);
  rerender(<BridgeUpdatesDialog {...props} onClose={close} />);
  expect(screen.queryByRole("group", { name: "Confirm ftown update" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close ftown updates" })); expect(close).toHaveBeenCalledTimes(2);
});
