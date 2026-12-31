// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { NewSessionModal, type SessionDefaults } from "./NewSessionModal";
import type { Command, CommandResponse, Session } from "@/types";

vi.mock("./ClaudeSessionPicker", () => ({ ClaudeSessionPicker: ({ account }: { account: string }) => <div data-testid="claude-session-picker-account">{account}</div> }));
vi.mock("./CursorSessionPicker", () => ({ CursorSessionPicker: () => null }));
vi.mock("./EnvVarsEditor", () => ({ default: () => null, getStoredEnvVars: () => ({}) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

function setPlatform(platform: string) {
  Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
  Object.defineProperty(navigator, "userAgentData", {
    configurable: true,
    value: { platform },
  });
}

function renderModal(defaults: SessionDefaults = { projectName: "Test project", shellType: "shell" }) {
  const onSubmit = vi.fn(async () => undefined);
  render(
    <NewSessionModal
      isOpen
      onClose={vi.fn()}
      onSubmit={onSubmit}
      defaults={defaults}
      bridges={bridges}
      sendCommand={vi.fn(async () => ({ requestId: "test", success: true }))}
    />,
  );
  return onSubmit;
}

it("creates an Oh My Pi session and restores its model the next time the form opens", async () => {
  const onSubmit = renderModal();
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "omp" } });
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: " openai/gpt-5.2 " } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Create Session" })); });
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ shellType: "omp", model: "openai/gpt-5.2" }));
  cleanup();
  renderModal({ projectName: "Test project" });
  expect((screen.getByLabelText("Agent") as HTMLSelectElement).value).toBe("omp");
  expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("openai/gpt-5.2");
});

it("submits with Ctrl+Enter and shows the Ctrl hint on Linux", () => {
  setPlatform("Linux x86_64");
  const onSubmit = renderModal();

  expect(screen.getByText("Ctrl+Enter to start")).toBeTruthy();
  fireEvent.keyDown(screen.getByLabelText(/Session Name/), { key: "Enter", ctrlKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

it("submits with Cmd+Enter and shows the Cmd hint on macOS", () => {
  setPlatform("MacIntel");
  const onSubmit = renderModal();

  expect(screen.getByText("⌘ Enter to start")).toBeTruthy();
  fireEvent.keyDown(screen.getByLabelText(/Session Name/), { key: "Enter", metaKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

it("prefers userAgentData platform when selecting the shortcut", () => {
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  Object.defineProperty(navigator, "userAgentData", {
    configurable: true,
    value: { platform: "Windows" },
  });
  const onSubmit = renderModal();

  expect(screen.getByText("Ctrl+Enter to start")).toBeTruthy();
  fireEvent.keyDown(screen.getByLabelText(/Session Name/), { key: "Enter", ctrlKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

const bridges = [
  { bridgeId: "a", hostname: "first", clientId: "first", connectedAt: "2026-11-16" },
  { bridgeId: "b", hostname: "second", clientId: "second", connectedAt: "2026-11-16" },
];
const defaultAccounts = [
  { id: "default", harness: "claude", isDefault: true },
  { id: "default", harness: "codex", isDefault: true },
];
const accounts = [
  ...defaultAccounts,
  { id: "work", harness: "claude", label: "Work", isDefault: false },
  { id: "spare", harness: "claude", isDefault: false },
  { id: "coding", harness: "codex", label: "Coding", isDefault: false },
];
const parent: Session = { id: "parent", name: "Manager", bridgeId: "a", shellType: "claude", status: "running", createdAt: "2026-11-16", updatedAt: "2026-11-16", account: "work", allowedAccounts: ["work", "coding"] };

function accountsModal(overrides: { upgradedBridges?: Set<string>; sessions?: Session[]; defaults?: SessionDefaults; sendCommand?: (command: Command) => Promise<CommandResponse> } = {}) {
  const onSubmit = vi.fn(async () => undefined);
  const sendCommand = overrides.sendCommand ?? vi.fn(async () => ({ requestId: "accounts", success: true, data: { accounts } }));
  const result = render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={onSubmit} bridges={bridges} upgradedBridges={overrides.upgradedBridges ?? new Set(["a", "b"])} sessions={overrides.sessions} defaults={{ projectName: "Test project", ...overrides.defaults }} sendCommand={sendCommand} />);
  return { ...result, onSubmit, sendCommand };
}

it("lists default first, filters accounts by harness, and submits the selected account and child policy", async () => {
  const { onSubmit, sendCommand } = accountsModal();
  const picker = screen.getByLabelText("Account") as HTMLSelectElement;
  await waitFor(() => expect(picker.disabled).toBe(false));
  expect(Array.from(picker.options).map(option => option.value)).toEqual(["default", "spare", "work"]);
  expect(sendCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "get_accounts", payload: { bridgeId: "a" } }), { retryBridgeStarting: false });
  fireEvent.change(picker, { target: { value: "work" } });
  fireEvent.click(screen.getByLabelText("Restrict accounts for child sessions"));
  const childPolicy = screen.getByRole("group", { name: "Allowed accounts for children" });
  fireEvent.click(within(childPolicy).getByLabelText("Default account"));
  fireEvent.click(within(childPolicy).getByLabelText("spare (claude)"));
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ account: "work", allowedAccounts: ["coding", "work"] }));
});

it("shows Claude sessions for the selected non-default account", async () => {
  accountsModal({ defaults: { bridgeId: "a", workingDir: "/Users/example/", account: "work" } });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).value).toBe("work"));
  expect((await screen.findByTestId("claude-session-picker-account")).textContent).toBe("work");
});

it("retries the account read briefly when the bridge reports it is starting", async () => {
  vi.useFakeTimers();
  const sendCommand = vi.fn()
    .mockResolvedValueOnce({ requestId: "starting", success: false, error: "Bridge is starting", data: { code: "bridge_starting", retryable: true } })
    .mockResolvedValueOnce({ requestId: "starting", success: false, error: "Bridge is starting", data: { code: "bridge_starting", retryable: true } })
    .mockResolvedValueOnce({ requestId: "starting", success: false, error: "Bridge is starting", data: { code: "bridge_starting", retryable: true } })
    .mockResolvedValueOnce({ requestId: "starting", success: false, error: "Bridge is starting", data: { code: "bridge_starting", retryable: true } })
    .mockResolvedValueOnce({ requestId: "ready", success: true, data: { accounts } });
  accountsModal({ sendCommand });
  await act(async () => { await vi.runAllTimersAsync(); });
  expect(sendCommand).toHaveBeenCalledTimes(5);
  expect(sendCommand).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: "get_accounts", requestId: expect.any(String) }), { retryBridgeStarting: false });
  expect(new Set(sendCommand.mock.calls.map(([command]) => command.requestId)).size).toBe(5);
  expect(sendCommand.mock.calls[0][1]).toEqual({ retryBridgeStarting: false });
  expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false);
  expect(screen.getByRole("option", { name: "Work (work)" })).toBeTruthy();
});

it("shows the typed starting message after the picker exhausts its bounded backoff", async () => {
  vi.useFakeTimers();
  const sendCommand = vi.fn(async () => ({ requestId: "starting", success: false, error: "Bridge is starting", data: { code: "bridge_starting", retryable: true } }));
  accountsModal({ sendCommand });
  await act(async () => { await vi.runAllTimersAsync(); });
  expect(sendCommand).toHaveBeenCalledTimes(5);
  expect(screen.getByRole("status").textContent).toMatch(/(first|second) is still starting/);
});

it("shows the typed bridge startup refusal from session creation", async () => {
  const onSubmit = vi.fn(async () => { throw new Error("Bridge is starting"); });
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={onSubmit} bridges={bridges} defaults={{ projectName: "Test project" }}
    sendCommand={vi.fn(async () => ({ requestId: "accounts", success: true, data: { accounts } }))} />);
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(await screen.findByText("Bridge is starting")).toBeTruthy();
});

it.each([
  ["missing a default", [defaultAccounts[0]]],
  ["duplicate default for one harness", [...defaultAccounts, defaultAccounts[0]]],
  ["a non-boolean default flag", [...defaultAccounts, { id: "work", harness: "claude", isDefault: "false" }]],
  ["a default flag on a registered id", [...defaultAccounts, { id: "work", harness: "claude", isDefault: true }]],
  ["duplicate registered ids across harnesses", [...defaultAccounts, { id: "work", harness: "claude", isDefault: false }, { id: "work", harness: "codex", isDefault: false }]],
])("rejects malformed account lists: %s", async (_description, rows) => {
  accountsModal({ sendCommand: vi.fn(async () => ({ requestId: "bad", success: true, data: { accounts: rows } })) });
  expect(await screen.findByText(/^Could not read the accounts returned by (first|second)\.$/)).toBeTruthy();
  expect(screen.queryByRole("option", { name: "work" })).toBeNull();
});

it("switches to Codex accounts and hides the account picker for other shells", async () => {
  const { onSubmit } = accountsModal();
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
  const picker = screen.getByLabelText("Account") as HTMLSelectElement;
  expect(Array.from(picker.options).map(option => option.value)).toEqual(["default", "coding"]);
  fireEvent.change(picker, { target: { value: "coding" } });
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "shell" } });
  expect(screen.queryByLabelText("Account")).toBeNull();
  expect(screen.getByLabelText("Restrict accounts for child sessions")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.not.objectContaining({ account: expect.anything() }));
});

it("passes a child policy for other shells without an explicit account", async () => {
  const { onSubmit } = accountsModal({ sessions: [{ ...parent, account: undefined, allowedAccounts: ["default", "work"] }] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "parent" } });
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "shell" } });
  expect(screen.queryByLabelText("Account")).toBeNull();
  fireEvent.click(screen.getByLabelText("Restrict accounts for child sessions"));
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ parentSessionId: "parent", allowedAccounts: ["default", "work"] }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.not.objectContaining({ account: expect.anything() }));
});

it.each(["default", "work"])("blocks another shell from inheriting a stored %s account", async account => {
  const { onSubmit } = accountsModal({ sessions: [{ ...parent, account, allowedAccounts: ["default", "work"] }] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "parent" } });
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "shell" } });
  expect(screen.getByRole("alert").textContent).toContain("cannot inherit the parent's account");
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
});

it("blocks another shell when the parent has no stored account but disallows default", async () => {
  const { onSubmit } = accountsModal({ sessions: [{ ...parent, account: undefined, allowedAccounts: ["work"] }] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "parent" } });
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "shell" } });
  expect(screen.getByRole("alert").textContent).toContain("does not allow the default account");
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
});

it("inherits the immediate parent's account and intersects account policies at every level on that bridge", async () => {
  const root = { ...parent, id: "root", projectName: "Nested", account: "spare", allowedAccounts: ["spare", "work"] };
  const middle = { ...parent, id: "middle", parentSessionId: root.id, allowedAccounts: ["work", "coding"] };
  const child = { ...parent, id: "child", parentSessionId: middle.id, account: "work", allowedAccounts: ["spare", "work", "coding"] };
  const { onSubmit } = accountsModal({ sessions: [root, middle, child] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "child" } });
  const picker = screen.getByLabelText("Account") as HTMLSelectElement;
  expect(Array.from(picker.options).map(option => option.value)).toEqual(["work"]);
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ parentSessionId: "child", projectName: "Nested", account: "work" }));
});

it.each([
  { sessions: [{ ...parent, id: "child", parentSessionId: "child" }], error: /invalid parent link/ },
  { sessions: [parent, { ...parent, id: "child", parentSessionId: parent.id }], error: /Update the destination computer/ },
])("keeps an unverifiable or unsupported nested parent from being silently flattened", async ({sessions, error}) => {
  const { onSubmit } = accountsModal({ sessions, upgradedBridges: new Set() });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "child" } });
  expect(screen.getByRole("alert").textContent).toMatch(error);
  fireEvent.keyDown(screen.getByLabelText(/Session Name/), { key: "Enter", ctrlKey: true });
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
});

it("lets the destination verify an ancestor that the browser cannot see", async () => {
  const child = { ...parent, id: "child", parentSessionId: "grandparent", parentBridgeId: "peer" };
  const { onSubmit } = accountsModal({ sessions: [child] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: child.id } });
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ parentSessionId: child.id, parentBridgeId: child.bridgeId }));
});

it.each([
  { requestId: "error", success: false, error: "unavailable" },
  { requestId: "old", success: false, error: "Unknown command type: get_accounts" },
  { requestId: "missing", success: true, data: { accounts: defaultAccounts } },
])("does not silently replace an unverifiable cloned account ($requestId)", async response => {
  const { onSubmit } = accountsModal({ defaults: { account: "work" }, sendCommand: vi.fn(async () => response) });
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("requested account could not be verified");
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Account"), { target: { value: "default" } });
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ account: "default" }));
});

it("resets an explicit replacement when the shell changes", async () => {
  accountsModal({ defaults: { account: "missing" } });
  await screen.findByRole("alert");
  fireEvent.change(screen.getByLabelText("Account"), { target: { value: "work" } });
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
});

it.each(["loading", "error", "unsupported", "stale"])("protects cloned child restrictions when accounts are %s", async status => {
  let resolveRequest!: (response: CommandResponse) => void;
  const sendCommand = vi.fn(() => new Promise<CommandResponse>(resolve => { resolveRequest = resolve; }));
  const { onSubmit } = accountsModal({ defaults: { shellType: "shell", allowedAccounts: ["work"] }, sendCommand });
  if (status !== "loading") {
    await act(async () => resolveRequest(status === "stale" ? { requestId: status, success: true, data: { accounts: defaultAccounts } }
      : { requestId: status, success: false, error: status === "unsupported" ? "Unknown command type: get_accounts" : "unavailable" }));
  }
  expect(screen.getByText(/child account restrictions cannot be verified/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
  if (status === "error" || status === "unsupported") expect(screen.getByRole("status").textContent).toMatch(/accounts|bridge/i);
  if (status === "loading") {
    await act(async () => resolveRequest({ requestId: status, success: true, data: { accounts } }));
    fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
    expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ allowedAccounts: ["work"] }));
  }
});

it("inherits the parent account and only offers accounts allowed by the parent", async () => {
  const { onSubmit } = accountsModal({ sessions: [parent] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "parent" } });
  const picker = screen.getByLabelText("Account") as HTMLSelectElement;
  expect(Array.from(picker.options).map(option => option.value)).toEqual(["work"]);
  expect(picker.value).toBe("work");
  fireEvent.click(screen.getByLabelText("Restrict accounts for child sessions"));
  const childPolicy = screen.getByRole("group", { name: "Allowed accounts for children" });
  expect(within(childPolicy).queryByLabelText("Default account")).toBeNull();
  expect(within(childPolicy).getAllByRole("checkbox")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ parentSessionId: "parent", account: "work", allowedAccounts: ["coding", "work"] }));
});

it("blocks creation when the parent allows no matching account", async () => {
  accountsModal({ sessions: [{ ...parent, allowedAccounts: ["coding"] }] });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "parent" } });
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("No allowed accounts")).toBeTruthy();
});

it("keeps the chosen destination when another computer comes online during session creation", async () => {
  const sendCommand = vi.fn(async () => ({ requestId: "accounts", success: true, data: { accounts } }));
  const props = { isOpen: true, onSubmit: vi.fn(), onClose: vi.fn(), sendCommand };
  const view = render(<NewSessionModal {...props} bridges={[]} />);
  view.rerender(<NewSessionModal {...props} bridges={[bridges[1]]} />);
  await screen.findByRole("option", { name: "Work (work)" });
  view.rerender(<NewSessionModal {...props} bridges={bridges} />);
  expect((screen.getByRole("radio", { name: /second/ }) as HTMLInputElement).checked).toBe(true);
  expect(sendCommand).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("radio", { name: /first/ }));
  await waitFor(() => expect(sendCommand).toHaveBeenCalledTimes(2));
  expect(sendCommand).toHaveBeenLastCalledWith(expect.objectContaining({ payload: { bridgeId: "a" } }), expect.anything());
});

it("discards late replies from the previous computer", async () => {
  let resolveFirst!: (response: CommandResponse) => void;
  const sendCommand = vi.fn((command: Command) => command.payload && "bridgeId" in command.payload && command.payload.bridgeId === "a"
    ? new Promise<CommandResponse>(resolve => { resolveFirst = resolve; })
    : Promise.resolve({ requestId: "b", success: true, data: { accounts: [...defaultAccounts, { id: "second", harness: "claude", isDefault: false }] } }));
  accountsModal({ sendCommand });
  fireEvent.click(screen.getByRole("radio", { name: /second/ }));
  await waitFor(() => expect(screen.getByRole("option", { name: "second" })).toBeTruthy());
  await act(async () => resolveFirst({ requestId: "a", success: true, data: { accounts } }));
  expect(screen.queryByRole("option", { name: "Work (work)" })).toBeNull();
  expect(screen.getByRole("option", { name: "second" })).toBeTruthy();
});

it("keeps default creation available and explains unsupported bridge versions", async () => {
  const { onSubmit } = accountsModal({ sendCommand: vi.fn(async () => ({ requestId: "old", success: false, error: "Unknown command type: get_accounts" })) });
  await screen.findByText(/^Update ftown on (first|second) to choose registered accounts\.$/);
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(onSubmit).toHaveBeenCalledWith("", expect.objectContaining({ account: "default" }));
});

it("starts a fresh modal opening with the default account after a canceled selection", async () => {
  const sendCommand = vi.fn(async () => ({ requestId: "accounts", success: true, data: { accounts } }));
  const props = { onClose: vi.fn(), onSubmit: vi.fn(), bridges, sendCommand };
  const { rerender } = render(<NewSessionModal {...props} isOpen />);
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText("Account"), { target: { value: "work" } });
  rerender(<NewSessionModal {...props} isOpen={false} />);
  rerender(<NewSessionModal {...props} isOpen />);
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  expect((screen.getByLabelText("Account") as HTMLSelectElement).value).toBe("default");
});

it("shows CPU, RAM and disk space beside the reporting computer", () => {
  const sample = { sampledAt: 1, cpuPercent: 62, freeRamBytes: 4 * 2 ** 30, totalRamBytes: 16 * 2 ** 30, freeDiskBytes: 21 * 2 ** 30 };
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={vi.fn()} bridges={bridges}
    resourcesByBridge={new Map<string, import("@/lib/host-resources").HostResources>([["a", { ...sample, availableRamBytes: 12 * 2 ** 30, memoryPressure: "normal" as const }], ["b", sample]])}
    sendCommand={vi.fn(async () => ({ requestId: "accounts", success: true, data: { accounts } }))} />);
  expect(screen.getByRole("radio", { name: /first.*62% CPU · 12 GB available/ }).closest("label")!.title).toMatch(/RAM 12.0\/16.0 GiB available.*memory pressure normal/);
  expect(screen.getByRole("radio", { name: /second.*62% CPU · 4 GB free/ }).closest("label")!.title).toMatch(/disk 21.0 GiB free/);
});

it("restricts typed project names to eligible bridges and blocks an empty allowlist", () => {
  const submit = vi.fn();
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={submit} bridges={bridges}
    defaults={{ shellType: "shell", bridgeId: "a" }} sendCommand={vi.fn(async () => ({ success: true, requestId: "accounts" }))}
    projectBridges={new Map([["Build", ["b"]], ["Closed", []]])} />);
  const project = screen.getByLabelText("Project");
  fireEvent.change(project, { target: { value: "Closed" } });
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(project, { target: { value: "Build" } });
  expect((screen.getAllByRole("radio") as HTMLInputElement[]).map(option => [option.value, option.checked])).toEqual([["b", false]]);
  expect(screen.getByRole("alert").textContent).toContain("first is not allowed for this project");
  expect((screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: /second/ }));
  fireEvent.click(screen.getByRole("button", { name: "Create Session" }));
  expect(submit).toHaveBeenCalledWith("", expect.objectContaining({ projectName: "Build", bridgeId: "b", workingDir: undefined }));
});

const task = () => screen.getByLabelText(/First (task|command)/) as HTMLTextAreaElement;
const more = () => screen.getByText("More options").closest("details")!;
const create = () => screen.getByRole("button", { name: "Create Session" }) as HTMLButtonElement;

it("starts the session with its first task; Enter alone stays a line break", async () => {
  setPlatform("MacIntel");
  const onSubmit = renderModal({ projectName: "Test project", shellType: "cursor" });
  await waitFor(() => expect(document.activeElement).toBe(task()));
  fireEvent.change(task(), { target: { value: "  Fix the search test.\nOpen a PR.  " } });
  fireEvent.keyDown(task(), { key: "Enter" });
  expect(onSubmit).not.toHaveBeenCalled();
  await act(async () => { fireEvent.keyDown(task(), { key: "Enter", metaKey: true }); });
  expect(onSubmit).toHaveBeenCalledWith("Fix the search test.\nOpen a PR.", expect.objectContaining({ shellType: "cursor" }));
});

it("asks for a command instead of a task when the session is a plain shell, and sends it unchanged", async () => {
  const onSubmit = renderModal();
  expect(screen.getByLabelText(/First command/)).toBe(task());
  fireEvent.change(task(), { target: { value: "-v" } });
  await act(async () => { fireEvent.click(create()); });
  expect(onSubmit).toHaveBeenCalledWith("-v", expect.anything());
});

it("keeps a bulleted task from being read as a command-line option", async () => {
  const onSubmit = renderModal({ projectName: "Test project", shellType: "cursor" });
  fireEvent.change(task(), { target: { value: "- fix the login\n- open a PR" } });
  await act(async () => { fireEvent.click(create()); });
  expect(onSubmit).toHaveBeenCalledWith("Task:\n- fix the login\n- open a PR", expect.anything());
});

it.each([["long text", "a".repeat(13_001)], ["many quotes", "'".repeat(1_100)]])("explains that a task is too long to start with: %s", async (_name, text) => {
  const onSubmit = renderModal({ projectName: "Test project", shellType: "cursor" });
  fireEvent.change(task(), { target: { value: text } });
  await act(async () => { fireEvent.click(create()); });
  expect(onSubmit).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("too long");
  expect(task().value).toBe(text);
});

it("creates one session when the shortcut is pressed twice", async () => {
  let finish!: () => void;
  const onSubmit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={onSubmit} defaults={{ projectName: "P", shellType: "shell" }} bridges={bridges} sendCommand={vi.fn(async () => ({ requestId: "r", success: true }))} />);
  setPlatform("Linux x86_64");
  fireEvent.keyDown(task(), { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(task(), { key: "Enter", ctrlKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(create().disabled).toBe(true);
  await act(async () => finish());
});

it("keeps the typed task after a failure, Escape or a click outside, and drops it on Cancel", async () => {
  const props = { onClose: vi.fn(), onSubmit: vi.fn(async () => { throw new Error("The computer did not answer in time."); }), bridges, defaults: { projectName: "P", shellType: "shell" as const }, sendCommand: vi.fn(async () => ({ requestId: "r", success: true })) };
  const { rerender } = render(<NewSessionModal {...props} isOpen />);
  const reopen = () => { rerender(<NewSessionModal {...props} isOpen={false} />); rerender(<NewSessionModal {...props} isOpen />); };
  fireEvent.change(task(), { target: { value: "npm test" } });
  await act(async () => { fireEvent.click(create()); });
  expect(task().value).toBe("npm test");
  fireEvent.keyDown(task(), { key: "Escape", isComposing: true });
  expect(props.onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(task(), { key: "Escape" });
  expect(props.onClose).toHaveBeenCalledTimes(1);
  reopen();
  expect(task().value).toBe("npm test");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  reopen();
  expect(task().value).toBe("");
});

it("fills in the last project only while it still exists", async () => {
  const props = { onClose: vi.fn(), onSubmit: vi.fn(async () => undefined), bridges, sendCommand: vi.fn(async () => ({ requestId: "r", success: true })) };
  const project = () => (screen.getByLabelText("Project") as HTMLInputElement).value;
  render(<NewSessionModal {...props} isOpen defaults={{ projectName: "storefront", shellType: "shell" }} />);
  await act(async () => { fireEvent.click(create()); });
  cleanup();
  render(<NewSessionModal {...props} isOpen hostedProjects={["storefront"]} />);
  expect(project()).toBe("storefront");
  cleanup();
  render(<NewSessionModal {...props} isOpen hostedProjects={["other"]} />);
  expect(project()).toBe("");
  cleanup();
  render(<NewSessionModal {...props} isOpen hostedProjects={["storefront"]} defaults={{ projectName: "mobile" }} />);
  expect(project()).toBe("mobile");
});

it("folds the rest away, but opens it for a clone, a provider and a problem that blocks creation", async () => {
  renderModal();
  expect(more().open).toBe(false);
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "zai" } });
  expect(more().open).toBe(true);
  cleanup();
  renderModal({ projectName: "P", shellType: "shell", workingDir: "/srv/app" });
  expect(more().open).toBe(true);
  cleanup();
  accountsModal({ sendCommand: vi.fn(async () => ({ requestId: "error", success: false, error: "unavailable" })) });
  expect(more().open).toBe(false);
  await waitFor(() => expect(more().open).toBe(true));
});

it("names each computer, counts its live sessions and marks a busy one", () => {
  const row = (id: string, status: Session["status"]): Session => ({ ...parent, id, status });
  const load = { sampledAt: 1, cpuPercent: 91, freeRamBytes: 2 * 2 ** 30, totalRamBytes: 16 * 2 ** 30, freeDiskBytes: null };
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={vi.fn()} defaults={{ projectName: "P", shellType: "shell" }} sendCommand={vi.fn(async () => ({ requestId: "r", success: true }))}
    bridges={[...bridges, { ...bridges[1], bridgeId: "c0ffee00-1111" }]} sessions={[row("1", "running"), row("2", "pending"), row("3", "completed")]} resourcesByBridge={new Map<string, import("@/lib/host-resources").HostResources>([["a", load], ["b", { ...load, cpuPercent: 12, memoryPressure: "warning" }]])} />);
  expect((screen.getAllByRole("radio") as HTMLInputElement[]).map(option => option.closest("label")!.textContent)).toEqual([
    "first91% CPU · 2 GB free2 sessions, busy", "second (b)12% CPU · 2 GB free0 sessions, low memory", "second (c0ffee00)0 sessions"]);
});

function reopenable(first: SessionDefaults | undefined, onSubmit = vi.fn(async () => undefined as void)) {
  const props = { onClose: vi.fn(), onSubmit, bridges, sessions: [{ ...parent, allowedAccounts: undefined }], hostedProjects: ["storefront", "infra"], sendCommand: vi.fn(async () => ({ requestId: "accounts", success: true, data: { accounts } })) };
  const view = render(<NewSessionModal {...props} isOpen defaults={first} />);
  return { ...props, open: (defaults?: SessionDefaults, online = bridges) => view.rerender(<NewSessionModal {...props} bridges={online} isOpen defaults={defaults} />),
    close: () => view.rerender(<NewSessionModal {...props} isOpen={false} defaults={undefined} />) };
}

it.each<[string, SessionDefaults | undefined]>([
  ["another project", { projectName: "infra" }],
  ["a subsession", { projectName: "storefront", parentSessionId: "parent" }],
  ["a ticket of the same project", { projectName: "storefront", source: "ticket:7" }],
  ["a clone", { projectName: "storefront", source: "clone:parent" }],
  ["no project", undefined],
])("never shows a kept task in a window opened for %s", (_name, other) => {
  const h = reopenable({ projectName: "storefront" });
  fireEvent.change(task(), { target: { value: "Deploy the storefront" } });
  fireEvent.keyDown(task(), { key: "Escape" });
  h.close();
  h.open(other);
  expect(task().value).toBe("");
});

it("brings a kept task back together with everything it was meant for", async () => {
  const h = reopenable(undefined);
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(task(), { target: { value: "Deploy" } });
  fireEvent.change(screen.getByLabelText("Project"), { target: { value: "infra" } });
  fireEvent.click(screen.getByRole("radio", { name: /second/ }));
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(/Parent Session/), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Account"), { target: { value: "spare" } });
  fireEvent.change(screen.getByLabelText(/Working Directory/), { target: { value: "/srv/infra" } });
  fireEvent.keyDown(task(), { key: "Escape" });
  h.close();
  h.open(undefined);
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(create()); });
  expect(h.onSubmit).toHaveBeenCalledWith("Task:\nDeploy", expect.objectContaining({ projectName: "infra", bridgeId: "b", account: "spare", workingDir: "/srv/infra" }));
});

it("cannot be closed while a start is running, so a late answer never clears a later window", async () => {
  let finish!: () => void;
  const h = reopenable({ projectName: "storefront", shellType: "shell" }, vi.fn(() => new Promise<void>(resolve => { finish = resolve; })));
  fireEvent.change(task(), { target: { value: "npm test" } });
  fireEvent.click(create());
  fireEvent.keyDown(task(), { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("dialog").parentElement!);
  expect(h.onClose).not.toHaveBeenCalled();
  expect(task().readOnly).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("Starting…");
  await act(async () => finish());
  expect(h.onClose).toHaveBeenCalledTimes(1);
});

it.each<[string, SessionDefaults, () => void, typeof bridges]>([
  ["the user chose", { projectName: "storefront", shellType: "shell" }, () => fireEvent.click(screen.getByRole("radio", { name: /second/ })), [bridges[0]]],
  ["the window was opened for", { projectName: "storefront", shellType: "shell", bridgeId: "b" }, () => {}, [bridges[0]]],
  ["was shown when the task was typed", { projectName: "storefront", shellType: "shell" }, () => fireEvent.change(task(), { target: { value: "make" } }), [bridges[1]]],
])("never sends a task to another computer when the one %s goes offline", async (_name, defaults, choose, left) => {
  const h = reopenable(defaults);
  choose();
  const name = left[0].bridgeId === "a" ? "second" : "first";
  h.open(defaults, left);
  expect(screen.getByRole("alert").textContent).toContain(`${name} is offline`);
  expect(create().disabled).toBe(true);
  fireEvent.keyDown(task(), { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(task(), { key: "Enter", metaKey: true });
  expect(h.onSubmit).not.toHaveBeenCalled();
  h.open(defaults, bridges);
  expect((screen.getByRole("radio", { name: new RegExp(name) }) as HTMLInputElement).checked).toBe(true);
  h.open(defaults, left);
  fireEvent.click(screen.getByRole("radio"));
  await act(async () => { fireEvent.click(create()); });
  expect(h.onSubmit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ bridgeId: left[0].bridgeId }));
});

it.each([["update", "Task:\nupdate"], ["/review", "/review"], ["Fix it", "Fix it"]])("keeps a one-word task from running a subcommand: %s", async (typed, sent) => {
  const onSubmit = renderModal({ projectName: "P", shellType: "cursor" });
  fireEvent.change(task(), { target: { value: typed } });
  await act(async () => { fireEvent.click(create()); });
  expect(onSubmit).toHaveBeenCalledWith(sent, expect.anything());
});

it("opens More options for a remembered provider, and says that a timed-out start may have worked", async () => {
  localStorage.setItem("ftown:lastSessionDefaults", JSON.stringify({ shellType: "zai" }));
  reopenable({ projectName: "storefront" }, vi.fn(async () => { throw new Error("The computer did not answer in time."); }));
  expect(more().open).toBe(true);
  await act(async () => { fireEvent.click(create()); });
  expect(screen.getByText(/may have started anyway/).textContent).toContain("Check the session list");
});

it("says that the start may have worked when the connection ended during it", async () => {
  reopenable({ projectName: "storefront" }, vi.fn(async () => { throw Object.assign(new Error("The connection to the computer was interrupted."), { code: "outcome_unknown" }); }));
  fireEvent.change(task(), { target: { value: "npm test" } });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(create()); });
  expect(screen.getByText(/may have started anyway/).textContent).toContain("Check the session list");
});

it("does not carry the computer of a dropped task into a window for something else", async () => {
  const h = reopenable({ projectName: "storefront" });
  fireEvent.click(screen.getByRole("radio", { name: /second/ }));
  fireEvent.change(task(), { target: { value: "Deploy the storefront" } });
  fireEvent.keyDown(task(), { key: "Escape" });
  h.close();
  h.open({ projectName: "infra" });
  expect(task().value).toBe("");
  expect((screen.getByRole("radio", { name: /first/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.change(task(), { target: { value: "Plan the work" } });
  await waitFor(() => expect((screen.getByLabelText("Account") as HTMLSelectElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(create()); });
  expect(h.onSubmit).toHaveBeenCalledWith("Plan the work", expect.objectContaining({ projectName: "infra", bridgeId: "a" }));
});

it("leaves the keyboard in a field somebody is in already, however late the window is ready", () => {
  vi.useFakeTimers();
  renderModal();
  screen.getByLabelText("Project").focus();
  vi.runAllTimers();
  expect(document.activeElement).toBe(screen.getByLabelText("Project"));
});

it("takes the keyboard back once from a menu that closes for it", () => {
  vi.useFakeTimers();
  const menu = document.body.appendChild(document.createElement("button"));
  try {
    renderModal();
    menu.focus();
    vi.runAllTimers();
    expect(document.activeElement).toBe(screen.getByLabelText(/^First command/));
  } finally { menu.remove(); }
});

it("goes to no field on a touch screen, where the device's keyboard would cover the window", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
  vi.useFakeTimers();
  const menu = document.body.appendChild(document.createElement("button")), window = () => screen.getByRole("dialog");
  try {
    renderModal();
    expect(document.activeElement).toBe(window());
    menu.focus();
    vi.runAllTimers();
    expect(document.activeElement).toBe(window());
    cleanup();
    renderModal();
    screen.getByLabelText("Project").focus();
    vi.runAllTimers();
    expect(document.activeElement).toBe(screen.getByLabelText("Project"));
  } finally { menu.remove(); vi.unstubAllGlobals(); }
});

it("has empty fields and the keyboard from the first moment it stands there", async () => {
  // Without act(), which would run everything that comes after the drawing.
  const world = vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false), place = document.body.appendChild(document.createElement("div")), root = createRoot(place);
  const show = (isOpen: boolean) => root.render(<NewSessionModal isOpen={isOpen} onClose={vi.fn()} onSubmit={vi.fn()} bridges={bridges} sendCommand={vi.fn(async () => ({ requestId: "r", success: true }))} />);
  const project = () => place.querySelector<HTMLInputElement>("#ns-project");
  const next = (there: boolean) => new Promise<unknown[]>(resolve => {
    const watch = new MutationObserver(() => { if (!!project() === there) { watch.disconnect(); resolve([project()?.value, document.activeElement?.id]); } });
    watch.observe(place, { childList: true, subtree: true });
  });
  try {
    let drawn = next(true); show(true); expect(await drawn).toEqual(["", "ns-task"]);
    fireEvent.change(project()!, { target: { value: "E2E" } }); // typed at once: the opening must not clear it any more
    await vi.waitFor(() => expect(project()!.value).toBe("E2E"));
    drawn = next(false); show(false); await drawn;
    drawn = next(true); show(true); expect(await drawn).toEqual(["", "ns-task"]);
  } finally { root.unmount(); place.remove(); world.unstubAllGlobals(); }
});

it("gives the focus back to the task after a failed start", async () => {
  // A browser takes the keyboard from a button that is switched off; jsdom leaves it there.
  const onSubmit = vi.fn(async () => { (document.activeElement as HTMLElement).blur(); throw new Error("The computer did not answer in time."); });
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={onSubmit} defaults={{ projectName: "P", shellType: "shell" }} bridges={bridges} sendCommand={vi.fn(async () => ({ requestId: "r", success: true }))} />);
  fireEvent.change(task(), { target: { value: "npm test" } });
  create().focus();
  await act(async () => { fireEvent.click(create()); });
  expect(document.activeElement).toBe(task());
});

it("gives the focus back to the window, not to a field, after a failed start on a touch screen", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
  try {
  // A browser takes the keyboard from a button that is switched off; jsdom leaves it there.
  const onSubmit = vi.fn(async () => { (document.activeElement as HTMLElement).blur(); throw new Error("The computer did not answer in time."); });
  render(<NewSessionModal isOpen onClose={vi.fn()} onSubmit={onSubmit} defaults={{ projectName: "P", shellType: "shell" }} bridges={bridges} sendCommand={vi.fn(async () => ({ requestId: "r", success: true }))} />);
  fireEvent.change(task(), { target: { value: "npm test" } });
  create().focus();
  await act(async () => { fireEvent.click(create()); });
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  } finally { vi.unstubAllGlobals(); }
});
