"use client";

import { clearAccount, clearShared } from "@/lib/account-storage";
import { ClearSavedDialog } from "./ClearSavedDialog";
import { preloadMap } from "@/lib/map-loader";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Dashboard } from "./Dashboard";
import { LoopbackPeer } from "@/lib/direct-transport/loopback-peer";
import { HybridTerminalTransport } from "@/lib/direct-transport/hybrid-terminal-transport";
import { LocalBrowserClient, bootstrapLocal, forgetDevice, localOrigin, localRequest, readDevice, rememberDevice, type LocalDevice, type BrowserBootstrap } from "@/lib/local-browser-client";
import { loadBrowserIdentity, readPinnedBridges } from "@/lib/browser-identity";
import { SecureEndpointRuntime, accountManagedOwner } from "@/lib/secure-endpoint-runtime";
import { securityErrorMessage } from "@/lib/security-presentation";

import type { WorkspaceBrowserPeer } from '../../../bridge/src/workspace/browser-invitation';

type Runtime = { client: LocalBrowserClient; transport: HybridTerminalTransport; security: SecureEndpointRuntime; device: LocalDevice };
/** The hosted enrollment page for a bridge moving into a workspace. */
function workspaceDashboardUrl(): string {
  try { return new URL("/workspace/connect", process.env.NEXT_PUBLIC_FTOWN_PUBLIC_URL?.trim() || window.location.origin).href; } catch { return "/workspace/connect"; }
}
/** An account bridge refuses invitations (account_managed): its browsers come only from the passkey ledger, via the dashboard. */
function AccountManagedComputer({ onBack }: { onBack: () => void }) {
  return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] p-4"><section className="w-full max-w-md space-y-5 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
    <h1 className="text-xl font-semibold">This computer uses an older account setup</h1>
    <p className="text-sm text-[var(--text-muted)]">Upgrade ftown on this computer and enroll it in your workspace. On the workspace writer, use <code>ftown invite --role browser</code> to pair this browser.</p>
    <a href={workspaceDashboardUrl()} className="btn-accent inline-flex min-h-11 w-full items-center justify-center">Open workspaces</a>
    <button className="btn-ghost min-h-11" onClick={onBack}>Use another port</button>
  </section></main>;
}
export function LocalDashboard({ workspacePeer, onWorkspaceDisconnect }: { workspacePeer?: WorkspaceBrowserPeer; onWorkspaceDisconnect?: () => void } = {}) {
  const [port, setPort] = useState("");
  useEffect(preloadMap, []);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [accountBridge, setAccountBridge] = useState(false);
  const [connected, setConnected] = useState(true);
  const [asking, setAsking] = useState(false);
  const active = useRef<Runtime | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const disconnect = useCallback(() => {
    attempt.current?.abort();
    if (active.current) { active.current.transport.dispose(); active.current.client.close(); active.current.security.dispose(); }
    active.current = null; setRuntime(null); setBusy(false); setAsking(false);
  }, []);
  /** First the dashboard leaves the page: it would save its lists again. The browser's key stays, so the computer need not approve it anew. */
  const clearAndLeave = useCallback((shared: boolean) => {
    const left = active.current;
    if (!left) return;
    flushSync(disconnect);
    try {
      clearAccount(left.client.boot.userId);
      if (shared) clearShared();
      forgetDevice(left.device.port);
    } catch (failure) { setError((failure as Error).message); return; }
    // The new page has nothing in its memory either.
    window.location.replace(window.location.pathname);
  }, [disconnect]);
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
    const [identity, pins] = await Promise.all([loadBrowserIdentity(boot.ownerId), readPinnedBridges(boot.ownerId)]);
    if (signal.aborted) return;
    const security = new SecureEndpointRuntime(identity, pins);
    security.discover(boot.bridgeId, boot.endpoint);
    try {
      const channel = `local-http:${boot.bridgeId}`;
      await security.handshake(boot.bridgeId, channel, async packet => {
        const response = await localRequest(device, "/api/security/envelope", undefined, packet, signal);
        await security.receive(response, channel);
      });
      if (signal.aborted) { security.dispose(); return; }
      const verified = { port: device.port, bridgeId: boot.bridgeId, gatewayOrigin: device.gatewayOrigin };
      if (!workspacePeer) rememberDevice(verified, save);
      const client = new LocalBrowserClient(verified, boot, (ok, message) => { setConnected(ok); setError(message ?? null); },
        () => { disconnect(); onWorkspaceDisconnect?.(); setError("Access was revoked or the computer key changed. Open a fresh verified invitation."); }, undefined, security);
      const transport = new HybridTerminalTransport({ centrifuge: client, userId: boot.userId, clientId: crypto.randomUUID(), localOnly: true,
        securityRuntime: security, publishCommand: () => {},
        ...(device.gatewayOrigin ? { loopbackPeerFactory: options => new LoopbackPeer({ ...options, gatewayOrigin: device.gatewayOrigin }) } : {}),
        getLocalAdvert: async id => id === boot.bridgeId ? { localPort: boot.localPort } : null,
        upgradeBackoffMs: [2000, 5000, 10000] });
      active.current?.transport.dispose(); active.current?.client.close(); active.current?.security.dispose();
      active.current = { client, transport, security, device: verified };
      setConnected(true); setRuntime(active.current); setError(null); client.start();
    } catch (failure) { security.dispose(); throw failure; }
  }, [disconnect, workspacePeer, onWorkspaceDisconnect]);
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("port");
    const stored = readDevice();
    let device = workspacePeer ?? stored;
    if (requested && !workspacePeer) try { localOrigin(requested); setPort(requested); device = stored?.port === Number(requested) ? stored : { port: Number(requested), bridgeId: "" }; }
    catch { setError("Invalid local port."); }
    if (device) {
      setPort(String(device.port)); setBusy(true);
      const controller = new AbortController(); attempt.current = controller;
      void connect(device, controller.signal).catch(failure => { if (!controller.signal.aborted) setError(securityErrorMessage(failure)); })
        .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }
    return () => { attempt.current?.abort(); active.current?.transport.dispose(); active.current?.client.close(); active.current?.security.dispose(); active.current = null; };
  }, [connect, workspacePeer]);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); attempt.current?.abort(); setBusy(true); setError(null);
    const controller = new AbortController(); attempt.current = controller;
    try { localOrigin(port); await connect({ port: Number(port), bridgeId: "" }, controller.signal, remember); }
    catch (failure) { if (!controller.signal.aborted) setError(securityErrorMessage(failure)); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  if (accountBridge && !runtime) return <AccountManagedComputer onBack={() => { attempt.current?.abort(); setAccountBridge(false); setBusy(false); setError(null); }} />;
  if (runtime) return <><Dashboard client={runtime.client} connectionStatus={connected ? "connected" : "connecting"} connectionError={error}
    userId={runtime.client.boot.userId} token={""} centrifugoUrl={""} transport={runtime.transport} onDisconnect={onWorkspaceDisconnect ?? (() => setAsking(true))}
    leaveLabel={onWorkspaceDisconnect ? undefined : "Disconnect and clear saved data"} localMode />
    {asking && <ClearSavedDialog title="Disconnect and clear saved data?" onConfirm={clearAndLeave} onClose={() => setAsking(false)}
      text="Boards, project lists and sessions that this browser saved for all computers opened on this page. The computer still knows this browser." />}
  </>;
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
    <p className="text-sm text-[var(--text-muted)]">Connect directly with this browser's approved encryption identity. For first approval, run <code>ftown security invite</code> on the computer and open its private invitation.</p>
    <form onSubmit={event => void submit(event)} className="space-y-4">
      <label className="flex flex-col gap-1 text-sm">Local port<input inputMode="numeric" pattern="[0-9]{1,5}" required value={port} disabled={busy} onChange={event => setPort(event.target.value)} className="min-h-11 rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-3" /></label>
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />Remember this computer's port</label>
      {error && <p role="alert" className="text-sm text-[var(--status-error)]">{error}</p>}
      <button className="btn-accent min-h-11 w-full" disabled={busy}>{busy ? "Connecting securely…" : "Connect locally"}</button>
    </form>
    {busy && <button className="btn-ghost min-h-11" onClick={disconnect}>Cancel</button>}
    <button className="btn-ghost min-h-11" onClick={() => { const saved = readDevice(); if (saved) forgetDevice(saved.port); setPort(""); }}>Forget saved port</button>
    <p className="text-xs text-[var(--text-faint)]">Encrypted controls require HTTPS or trustworthy localhost. Clearing browser key storage requires fresh approval; there is no plaintext fallback.</p>
    <a href="/workspace/connect" className="inline-flex min-h-11 items-center text-sm text-[var(--accent)]">Open workspaces</a>
  </section></main>;
}
