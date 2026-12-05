"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Dashboard } from "./Dashboard";
import { LoopbackPeer } from "@/lib/direct-transport/loopback-peer";
import { HybridTerminalTransport } from "@/lib/direct-transport/hybrid-terminal-transport";
import { LocalBrowserClient, bootstrapLocal, forgetDevice, localOrigin, localRequest, readDevice, rememberDevice, type LocalDevice, type BrowserBootstrap } from "@/lib/local-browser-client";
import { loadBrowserIdentity, readPinnedBridges } from "@/lib/browser-identity";
import { SecureEndpointRuntime, accountManagedOwner } from "@/lib/secure-endpoint-runtime";
import { securityErrorMessage } from "@/lib/security-presentation";

import type { WorkspaceBrowserPeer } from '../../../bridge/src/workspace/browser-invitation';

import type { EndpointIdentity, ApprovedBridge } from '@security/protocol';
import type { WorkspaceDashboardTransport } from '@/lib/pq/dashboard-transport';
export type WorkspaceTunnel = { identity: EndpointIdentity; pin: ApprovedBridge; transport: WorkspaceDashboardTransport };
type Runtime = { client: LocalBrowserClient; transport: HybridTerminalTransport; createTransport: () => HybridTerminalTransport; security: SecureEndpointRuntime; device: LocalDevice };
/** The signed-in account dashboard, at the configured public URL when there is one (it reaches this computer itself, over loopback too). */
function accountDashboardUrl(): string {
  try { return new URL("/dashboard", process.env.NEXT_PUBLIC_FTOWN_PUBLIC_URL?.trim() || window.location.origin).href; } catch { return "/dashboard"; }
}
/** An account bridge refuses invitations (account_managed): its browsers come only from the passkey ledger, via the dashboard. */
function AccountManagedComputer({ onBack }: { onBack: () => void }) {
  return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] p-4"><section className="w-full max-w-md space-y-5 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
    <h1 className="text-xl font-semibold">This computer belongs to your account</h1>
    <p className="text-sm text-[var(--text-muted)]">Its bridge is managed by your FTown account, so browsers join with your passkey, not with an invitation. Open your dashboard and sign in there: it reaches this computer directly, including over loopback when you are on it.</p>
    <a href={accountDashboardUrl()} className="btn-accent inline-flex min-h-11 w-full items-center justify-center">Open your dashboard</a>
    <button className="btn-ghost min-h-11" onClick={onBack}>Use another port</button>
  </section></main>;
}
export function LocalDashboard({ workspacePeer, tunnel, workspacePath, onWorkspaceDisconnect }: { workspacePath?: string; tunnel?: WorkspaceTunnel; workspacePeer?: WorkspaceBrowserPeer; onWorkspaceDisconnect?: () => void } = {}) {
  const [port, setPort] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [accountBridge, setAccountBridge] = useState(false);
  const [connected, setConnected] = useState(true);
  const active = useRef<Runtime | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const disconnect = useCallback(() => {
    attempt.current?.abort();
    if (active.current) { active.current.transport.dispose(); active.current.client.close(); active.current.security.dispose(); }
    active.current = null; setRuntime(null); setBusy(false);
  }, []);
  const connect = useCallback(async (device: LocalDevice, signal: AbortSignal, save = true) => {
    // Workspace unlock supplies the verified endpoint for the selected gateway.
    const boot: BrowserBootstrap = workspacePeer ? {
      version: 1, protocolVersion: 1, ownerId: workspacePeer.workspaceId, relayUserId: workspacePeer.workspaceId,
      userId: workspacePeer.workspaceId, bridgeId: workspacePeer.bridgeId, hostname: workspacePeer.bridgeId,
      localPort: workspacePeer.port, endpoint: workspacePeer.endpoint,
    } : await bootstrapLocal(device, signal);
    if (signal.aborted) return;
    if (!workspacePeer && accountManagedOwner(boot.ownerId)) { setAccountBridge(true); return; }
    setAccountBridge(false);
    const [identity, pins] = tunnel ? [tunnel.identity, [tunnel.pin]] as const : await Promise.all([loadBrowserIdentity(boot.ownerId), readPinnedBridges(boot.ownerId)]);
    if (signal.aborted) return;
    const security = new SecureEndpointRuntime(identity, [...pins]);
    security.discover(boot.bridgeId, boot.endpoint);
    try {
      const channel = `local-http:${boot.bridgeId}`;
      await security.handshake(boot.bridgeId, channel, async packet => {
        const response = tunnel ? await tunnel.transport.request("/api/security/envelope", packet, signal) : await localRequest(device, "/api/security/envelope", undefined, packet, signal);
        await security.receive(response, channel);
      });
      if (signal.aborted) { security.dispose(); return; }
      const verified = { port: device.port, bridgeId: boot.bridgeId, gatewayOrigin: device.gatewayOrigin };
      if (!workspacePeer) rememberDevice(verified, save);
      const client = new LocalBrowserClient(verified, boot, (ok, message) => { setConnected(ok); setError(message ?? null); },
        () => { disconnect(); onWorkspaceDisconnect?.(); setError("Access was revoked or the bridge key changed. Open a fresh verified invitation."); }, undefined, security, tunnel?.transport.request);
      const createTransport = () => new HybridTerminalTransport({ centrifuge: client, userId: boot.userId, clientId: crypto.randomUUID(), localOnly: true,
        securityRuntime: security, publishCommand: () => {},
        ...(tunnel ? { loopbackPeerFactory: options => new LoopbackPeer({ ...options,
          sessionSocket: tunnel.transport.socket }) } : device.gatewayOrigin ? { loopbackPeerFactory: options => new LoopbackPeer({ ...options, gatewayOrigin: device.gatewayOrigin }) } : {}),
        getLocalAdvert: async id => id === boot.bridgeId ? { localPort: boot.localPort } : null,
        upgradeBackoffMs: [2000, 5000, 10000] });
      active.current?.transport.dispose(); active.current?.client.close(); active.current?.security.dispose();
      active.current = { client, createTransport, transport: createTransport(), security, device: verified };
      setConnected(true); setRuntime(active.current); setError(null); client.start();
    } catch (failure) { security.dispose(); throw failure; }
  }, [disconnect, workspacePeer, onWorkspaceDisconnect, tunnel]);
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("port");
    const stored = readDevice();
    let device = workspacePeer ?? stored;
    if (requested && !workspacePeer) try { localOrigin(requested); setPort(requested); device = stored?.port === Number(requested) ? stored : { port: Number(requested), bridgeId: "" }; }
    catch { setError("Invalid local bridge port."); }
    if (device) {
      setPort(String(device.port)); setBusy(true);
      const controller = new AbortController(); attempt.current = controller;
      void connect(device, controller.signal).catch(failure => { if (!controller.signal.aborted) setError(securityErrorMessage(failure)); })
        .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }
    return () => { attempt.current?.abort(); active.current?.transport.dispose(); active.current?.client.close(); active.current?.security.dispose(); active.current = null; };
  }, [connect, workspacePeer]);
  const previousPath = useRef(workspacePath);
  useEffect(() => {
    const recovered = previousPath.current === 'Reconnecting' && workspacePath !== 'Reconnecting';
    previousPath.current = workspacePath;
    const current = active.current;
    if (recovered && current && tunnel) {
      current.transport.dispose();
      active.current = { ...current, transport: current.createTransport() };
      setRuntime(active.current);
    }
  }, [workspacePath, tunnel]);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); attempt.current?.abort(); setBusy(true); setError(null);
    const controller = new AbortController(); attempt.current = controller;
    try { localOrigin(port); await connect({ port: Number(port), bridgeId: "" }, controller.signal, remember); }
    catch (failure) { if (!controller.signal.aborted) setError(securityErrorMessage(failure)); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  if (accountBridge && !runtime) return <AccountManagedComputer onBack={() => { attempt.current?.abort(); setAccountBridge(false); setBusy(false); setError(null); }} />;
  if (runtime) return <Dashboard client={runtime.client} connectionStatus={connected ? "connected" : "connecting"} connectionError={error}
    userId={runtime.client.boot.userId} token={""} centrifugoUrl={""} transport={runtime.transport} workspacePath={workspacePath} onDisconnect={onWorkspaceDisconnect ?? disconnect} localMode />;
  if (workspacePeer) return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] p-4">
    <section className="w-full max-w-md space-y-4 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
      <h1 className="text-xl font-semibold">Workspace gateway</h1>
      {error ? <p role="alert" className="text-sm text-[var(--status-error)]">{error}</p>
        : <p role="status" className="text-sm">Connecting to the selected workspace gateway…</p>}
      <button className="btn-ghost min-h-11" onClick={onWorkspaceDisconnect ?? disconnect}>Return to workspace unlock</button>
    </section>
  </main>;
  return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] p-4"><section className="w-full max-w-md space-y-5 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
    <h1 className="text-xl font-semibold">This computer</h1>
    <p className="text-sm text-[var(--text-muted)]">Connect directly with this browser's approved encryption identity. For first approval, run <code>ftown security invite</code> on the bridge and open its private invitation.</p>
    <form onSubmit={event => void submit(event)} className="space-y-4">
      <label className="flex flex-col gap-1 text-sm">Local bridge port<input inputMode="numeric" pattern="[0-9]{1,5}" required value={port} disabled={busy} onChange={event => setPort(event.target.value)} className="min-h-11 rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-3" /></label>
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />Remember this bridge's port</label>
      {error && <p role="alert" className="text-sm text-[var(--status-error)]">{error}</p>}
      <button className="btn-accent min-h-11 w-full" disabled={busy}>{busy ? "Connecting securely…" : "Connect locally"}</button>
    </form>
    {busy && <button className="btn-ghost min-h-11" onClick={disconnect}>Cancel</button>}
    <button className="btn-ghost min-h-11" onClick={() => { const saved = readDevice(); if (saved) forgetDevice(saved.port); setPort(""); }}>Forget saved bridge port</button>
    <p className="text-xs text-[var(--text-faint)]">Encrypted controls require HTTPS or trustworthy localhost. Clearing browser key storage requires fresh approval; there is no plaintext fallback.</p>
    <a href="/login" className="inline-flex min-h-11 items-center text-sm text-[var(--accent)]">Use Cloud instead</a>
  </section></main>;
}
