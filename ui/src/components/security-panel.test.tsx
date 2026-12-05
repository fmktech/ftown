// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovedEndpoint, BridgeInvitation } from "@security/protocol";
import { SecurityPanel } from "./SecurityPanel";
import { type SecurityBridge, type SecurityCommandExecutor } from "@/lib/security-presentation";
import { SecurityDevices } from "./SecurityDevices";
import { EncryptionDiagram } from "./EncryptionDiagram";

// Vitest's Mock utility erases generic return correlation; keep that assertion
// at the test-double boundary rather than weakening production executor types.
function mockExecutor() {
  const mock = vi.fn<SecurityCommandExecutor>();
  return mock as typeof mock & SecurityCommandExecutor;
}

const bridge: SecurityBridge = { bridgeId: "bridge-one", label: "My laptop", security: { bridgeId: "bridge-one", status: "ready", endpoint: null } };
const device = (id: string, label: string): ApprovedEndpoint => ({ endpoint: { version: 1, id, ownerId: "owner", kind: "browser", publicKey: "public" }, label, permissions: ["read", "control", "admin"], approvedAt: "2026-10-24T12:00:00Z", grantId: null, expiresAt: null });

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function(this: HTMLDialogElement) { this.open = false; } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Security devices and dialog", () => {
  it("requires explicit confirmation before self-revocation and targets only the selected bridge", async () => {
    const execute = mockExecutor().mockResolvedValueOnce({ devices: [device("self", "My browser"), device("other", "Phone")] }).mockResolvedValueOnce({ endpointId: "self", revoked: true });
    render(<SecurityDevices bridge={bridge} currentEndpointId="self" execute={execute} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Browser My browser \(this browser\):/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke My browser" }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Revoking this browser disconnects/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith({ type: "security_revoke", bridgeId: "bridge-one", endpointId: "self" }));
    await waitFor(() => expect(screen.queryByText("My browser · This browser")).toBeNull());
    expect(screen.queryByRole("button", { name: /^Browser My browser/ })).toBeNull();
    expect(screen.getByText("Phone")).toBeTruthy();
  });

  it("offers offline guidance without sending privileged commands", () => {
    const execute = mockExecutor();
    render(<SecurityDevices bridge={{ ...bridge, security: { ...bridge.security, status: "offline" } }} currentEndpointId="self" execute={execute} />);
    expect(screen.getByText(/Device management needs an encrypted connection/)).toBeTruthy();
    expect(execute).not.toHaveBeenCalled();
  });

  it("restores opener focus and renders access management without an activity tab", () => {
    const onClose = vi.fn();
    const execute = mockExecutor();
    const opener = document.createElement("button"); document.body.append(opener); opener.focus();
    const view = render(<SecurityPanel open onClose={onClose} bridges={[]} currentEndpointId="self" execute={execute} />);
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText(/Choose a bridge to inspect its approved devices/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close security" }));
    expect(onClose).toHaveBeenCalledOnce();
    view.unmount(); expect(document.activeElement).toBe(opener); opener.remove();
  });

  it("documents visible routing metadata and the trust boundary", () => {
    render(<EncryptionDiagram />);
    expect(screen.queryByText(/MCP/)).toBeNull();
    expect(screen.getByText(/routing metadata remains visible/)).toBeTruthy();
    expect(screen.getByText(/does not provide anonymity/)).toBeTruthy();
  });
});


describe("Computer-scoped access map", () => {
  it("uses actual browser grants and keeps CLI management separate from account authority", async () => {
    const cli = { ...device("cli", "Local CLI"), endpoint: { ...device("cli", "Local CLI").endpoint, kind: "local-cli" as const }, source: "local" as const };
    const execute = mockExecutor().mockResolvedValue({ devices: [device("self", "My browser"), device("phone", "Phone"), cli] });
    const view = render(<SecurityDevices bridge={bridge} currentEndpointId="self" currentComputerIds={new Set([bridge.bridgeId])} execute={execute} />);
    await screen.findByRole("button", { name: "Create secure invitation" });
    expect(screen.getByRole("heading", { name: "Computer access" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Account access" })).toBeNull();
    expect(screen.getByText(/Approvals apply only to this computer/)).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Approved devices" })).getAllByRole("button")).toHaveLength(2);
    const otherClients = screen.getByRole("list", { name: "Other approved clients" });
    expect(within(otherClients).getByText("local-cli · read, control, admin")).toBeTruthy();
    expect(within(otherClients).getByRole("button", { name: "Revoke Local CLI" })).toBeTruthy();
    expect(view.container.querySelectorAll('[data-certainty="current"]')).toHaveLength(3);
    expect(view.container.querySelector('[data-current-device="bridge"]')).not.toBeNull();
    expect(view.container.querySelector("button button")).toBeNull();
    expect(screen.queryByRole("button", { name: "Share with my other browsers" })).toBeNull();
    expect(execute).toHaveBeenCalledExactlyOnceWith({ type: "security_devices", bridgeId: bridge.bridgeId });
  });

  it("keeps account-source grants non-revocable and does not offer prohibited browser invitations", async () => {
    const execute = mockExecutor().mockResolvedValue({ devices: [{ ...device("self", "Account browser"), source: "account" }] });
    render(<SecurityDevices bridge={bridge} currentEndpointId="self" execute={execute} />);
    await screen.findByText(/Manage account browsers from the hosted dashboard/);
    expect(screen.queryByRole("button", { name: "Create secure invitation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Browser Account browser/ }));
    expect(screen.queryByRole("button", { name: "Revoke Account browser" })).toBeNull();
    expect(screen.getByText(/manage its account-wide access from the hosted dashboard/)).toBeTruthy();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("never offers admin actions to a read-only browser", async () => {
    const execute = mockExecutor().mockResolvedValue({ devices: [{ ...device("self", "Read browser"), permissions: ["read"] }, device("phone", "Phone")] });
    render(<SecurityDevices bridge={bridge} currentEndpointId="self" execute={execute} />);
    await screen.findByText(/An approved administrator browser/);
    fireEvent.click(screen.getByRole("button", { name: /^Browser Phone:/ }));
    expect(screen.queryByRole("button", { name: "Revoke Phone" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create secure invitation" })).toBeNull();
  });

  it("creates a private computer-only invitation only after its explicit admin action", async () => {
    const invitation: BridgeInvitation = { version: 1, invitationId: "invite-one", ownerId: "owner", bridgeId: bridge.bridgeId,
      bridge: { ...device("bridge-key", "").endpoint, kind: "bridge" }, secret: "private-fixture-secret", expiresAt: "2030-01-01T00:00:00Z", relayUrl: null, localOrigin: null };
    const execute = mockExecutor().mockResolvedValueOnce({ devices: [device("self", "My browser")] }).mockResolvedValueOnce(invitation);
    render(<SecurityDevices bridge={bridge} currentEndpointId="self" execute={execute} />);
    await screen.findByRole("button", { name: "Create secure invitation" });
    expect(execute).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole("textbox", { name: "Device label" }), { target: { value: "Phone" } });
    fireEvent.click(screen.getByRole("button", { name: "Create secure invitation" }));
    const link = await screen.findByRole("textbox", { name: "Private invitation link" }) as HTMLInputElement;
    expect(execute).toHaveBeenLastCalledWith({ type: "security_invite", bridgeId: bridge.bridgeId, label: "Phone" });
    const url = new URL(link.value);
    expect(url.pathname).toBe("/connect"); expect(url.search).toBe("");
    expect(JSON.parse(decodeURIComponent(url.hash.slice("#invite=".length)))).toEqual(invitation);
  });

  it("ignores an old bridge roster and drops all trusted edges while offline", async () => {
    let finish!: (value: { devices: ApprovedEndpoint[] }) => void;
    const execute = mockExecutor().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue({ devices: [device("self", "New browser")] });
    const view = render(<SecurityDevices bridge={bridge} currentEndpointId="self" execute={execute} />);
    const next = { ...bridge, bridgeId: "next", label: "Next computer", security: { ...bridge.security, bridgeId: "next" } };
    view.rerender(<SecurityDevices bridge={next} currentEndpointId="self" execute={execute} />);
    await screen.findByRole("button", { name: /^Browser New browser/ });
    await act(async () => finish({ devices: [device("old", "Old private label")] }));
    expect(screen.queryByText("Old private label")).toBeNull();
    view.rerender(<SecurityDevices bridge={{ ...next, security: { ...next.security, status: "offline" } }} currentEndpointId="self" execute={execute} />);
    expect(view.container.querySelector('[data-certainty="current"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Create secure invitation" })).toBeNull();
    expect(screen.getByText(/while its FTown bridge is running/)).toBeTruthy();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("expires a displayed browser grant without granting it a lasting solid edge", async () => {
    vi.useFakeTimers();
    try {
      const execute = mockExecutor().mockResolvedValue({ devices: [device("self", "My browser"), { ...device("phone", "Phone"), expiresAt: new Date(Date.now() + 100).toISOString() }] });
      let view!: ReturnType<typeof render>;
      await act(async () => { view = render(<SecurityDevices bridge={bridge} currentEndpointId="self" execute={execute} />); });
      expect(view.container.querySelector('[data-access-edge="browser:phone"]')).not.toBeNull();
      await act(async () => vi.advanceTimersByTime(101));
      expect(view.container.querySelector('[data-access-edge="browser:phone"]')).toBeNull();
      expect(screen.getByRole("button", { name: /Browser Phone: Approval expired/ })).toBeTruthy();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
