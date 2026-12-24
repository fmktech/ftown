"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovedEndpoint, BridgeInvitation } from "@security/protocol";
import { securityErrorMessage, type SecurityBridge, type SecurityCommandExecutor } from "@/lib/security-presentation";
import { SecurityAccessMap, accessBrowserLabel, type SecurityAccessBrowserNode, type SecurityAccessBridgeNode, type SecurityAccessSelection } from "./SecurityAccessMap";
import type { SecurityLockState } from "./SecurityLockIcon";

interface Props {
  bridge?: SecurityBridge;
  currentEndpointId: string | null;
  currentComputerIds?: ReadonlySet<string>;
  execute: SecurityCommandExecutor;
  onInvitation?: (invitation: BridgeInvitation) => void;
  bridges?: SecurityBridge[];
}

function ComputerApprovalRecovery() {
  return <p className="text-xs leading-relaxed text-[var(--text-muted)]">On that computer, while FTown is running, run <code>ftown security invite</code>. Open the printed private link in this browser and verify the computer and account before approving. This grants access to that computer only; it does not restore account signing keys or share the computer with other browsers.</p>;
}

export function SecurityDevices(props: Props) {
  const bridge = props.bridge ?? props.bridges?.find(item => props.currentComputerIds?.has(item.bridgeId));
  return <BridgeDevices {...props} bridge={bridge} initialBridgeSelected={!!props.bridge} />;
}

function BridgeDevices({ bridge, currentEndpointId, currentComputerIds, execute, onInvitation, initialBridgeSelected }: Props & { initialBridgeSelected: boolean }) {
  const [devices, setDevices] = useState<ApprovedEndpoint[] | null>(null);
  const [loadedContext, setLoadedContext] = useState("");
  const [selection, setSelection] = useState<{ context: string; node: SecurityAccessSelection } | null>(null);
  const [approvalClock, setApprovalClock] = useState(Date.now);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [invitation, setInvitation] = useState<BridgeInvitation | null>(null);
  const [copied, setCopied] = useState(false);
  const generation = useRef(0);
  const bridgeId = bridge?.bridgeId ?? "";
  const ready = bridge?.security.status === "ready";
  const context = `${bridgeId}:${bridge?.security.endpoint?.id ?? ""}:${currentEndpointId ?? ""}`;
  const currentContext = useRef(context); currentContext.current = context;
  const currentDevices = loadedContext === context ? devices : null;

  const load = useCallback(async () => {
    if (!bridgeId) return;
    const request = generation.current;
    setLoading(true); setError(null);
    try {
      const result = await execute({ type: "security_devices", bridgeId });
      if (request === generation.current && currentContext.current === context) { setDevices(result.devices); setLoadedContext(context); }
    } catch (failure) { if (request === generation.current && currentContext.current === context) setError(securityErrorMessage(failure)); }
    finally { if (request === generation.current && currentContext.current === context) setLoading(false); }
  }, [bridgeId, context, execute]);

  useEffect(() => {
    generation.current++; setDevices(null); setError(null); setBusy(null); setInvitation(null); setCopied(false); setConfirmRevoke(null); setLoading(false);
    if (ready) void load();
    return () => { generation.current++; };
  }, [load, ready]);
  useEffect(() => {
    const nextExpiry = Math.min(...(currentDevices ?? []).map(device => device.expiresAt ? Date.parse(device.expiresAt) : Infinity).filter(expiry => Number.isFinite(expiry) && expiry > approvalClock));
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setApprovalClock(Date.now()), Math.min(2147483647, Math.max(1, nextExpiry - Date.now())));
    return () => clearTimeout(timer);
  }, [currentDevices, approvalClock]);

  async function invite() {
    const request = generation.current;
    setBusy("invite"); setError(null); setInvitation(null); setCopied(false);
    try {
      const result = await execute({ type: "security_invite", bridgeId, label: label.trim() || "Another browser" });
      if (request !== generation.current || currentContext.current !== context) return;
      setInvitation(result); onInvitation?.(result);
    } catch (failure) { if (request === generation.current && currentContext.current === context) setError(securityErrorMessage(failure)); }
    finally { if (request === generation.current && currentContext.current === context) setBusy(null); }
  }

  async function revoke(endpointId: string) {
    const request = generation.current;
    setBusy(endpointId); setError(null);
    try {
      await execute({ type: "security_revoke", bridgeId, endpointId });
      if (request !== generation.current || currentContext.current !== context) return;
      setDevices(previous => previous?.filter(device => device.endpoint.id !== endpointId) ?? null);
      setConfirmRevoke(null);
    } catch (failure) { if (request === generation.current && currentContext.current === context) setError(securityErrorMessage(failure)); }
    finally { if (request === generation.current && currentContext.current === context) setBusy(null); }
  }

  if (!bridge) return <p className="rounded-md border border-[var(--border-muted)] p-4 text-sm text-[var(--text-muted)]">Choose a computer to inspect its approved devices or invite another browser.</p>;
  const activeApproval = (device: ApprovedEndpoint) => !device.expiresAt || Date.parse(device.expiresAt) > Math.max(approvalClock, Date.now());
  const self = currentDevices?.find(device => device.endpoint.id === currentEndpointId);
  const verified = ready && !loading && !error && !!self && activeApproval(self);
  const canAdmin = verified && self.permissions.includes("admin");
  const accountManaged = !!currentDevices?.some(device => device.source === "account");
  const browserNodes: SecurityAccessBrowserNode[] = (currentDevices ?? []).filter(device => device.endpoint.kind === "browser").map(device => ({
    id: device.endpoint.id, label: device.label || "Browser", current: device.endpoint.id === currentEndpointId,
    accessText: !activeApproval(device) ? "Approval expired" : verified ? `${device.source === "account" ? "Account-managed" : "Selected computer only"} · ${device.permissions.join(", ")}` : "Access not verified",
    lockState: verified && activeApproval(device) ? "secured" : "unknown", edge: verified && activeApproval(device) ? "current" : "none",
  }));
  if (currentEndpointId && !browserNodes.some(node => node.id === currentEndpointId)) browserNodes.unshift({ id: currentEndpointId, label: "This browser", current: true,
    accessText: loading ? "Checking approvals…" : "Access not verified", lockState: "unknown", edge: "none" });
  const fallback: SecurityAccessSelection = initialBridgeSelected || !browserNodes.length ? { kind: "bridge", id: bridgeId }
    : { kind: "browser", id: browserNodes.find(node => node.current)?.id ?? browserNodes[0].id };
  const selected = selection?.context === context && (selection.node.kind === "bridge" ? selection.node.id === bridgeId : browserNodes.some(node => node.id === selection.node.id)) ? selection.node : fallback;
  const selectedDevices = (currentDevices ?? []).filter(device => selected.kind === "browser" ? device.endpoint.id === selected.id : device.endpoint.kind !== "browser");
  const invitationUrl = invitation && typeof window !== "undefined"
    ? `${window.location.origin}/connect#invite=${encodeURIComponent(JSON.stringify(invitation))}` : null;

  const details = <section aria-label="Selected access details" className="space-y-3">
    {selected.kind === "bridge" && <p className="text-xs leading-relaxed text-[var(--text-muted)]">Each browser has its own key. Approval belongs to {bridge.label}; public directory entries alone never grant access.</p>}
    {selectedDevices.length > 0 && <ul aria-label={selected.kind === "bridge" ? "Other approved clients" : "Selected approved browser"} className="space-y-3">
      {selectedDevices.map(device => <li key={device.endpoint.id} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">{selected.kind === "bridge" && <h3 className="break-words text-sm font-semibold">{device.label || device.endpoint.kind}</h3>}
            <p className="mt-1 text-xs text-[var(--text-muted)]">{device.endpoint.kind} · {device.permissions.join(", ")}</p></div>
          {canAdmin && device.source !== "account" && <button type="button" className="btn-ghost min-h-11 sm:min-h-8 text-[var(--status-error)]" disabled={!!busy}
            aria-label={`Revoke ${device.label || device.endpoint.kind}`} onClick={() => setConfirmRevoke(device.endpoint.id)}>Revoke</button>}
        </div>
        <details className="mt-2 text-xs"><summary className="min-h-11 sm:min-h-8 cursor-pointer py-3 sm:py-2">Device details</summary><p className="break-all font-mono text-[11px] text-[var(--text-faint)]">Fingerprint: {device.endpoint.id}</p></details>
        {device.source === "account" && <p className="mt-2 text-xs text-[var(--text-muted)]">Account device — manage its account-wide access from the hosted dashboard.</p>}
        {device.expiresAt && <p className="mt-2 text-xs text-[var(--text-muted)]">Approval expires {new Date(device.expiresAt).toLocaleString()}.</p>}
        {confirmRevoke === device.endpoint.id && <div role="group" aria-label="Confirm device revocation" className="mt-3 space-y-3 border-t border-[var(--border-subtle)] pt-3">
          <p className="text-sm text-[var(--text-secondary)]">{device.endpoint.id === currentEndpointId ? `Revoking this browser disconnects it from ${bridge.label}. A new invitation will be required.` : `Revoke this device's access on ${bridge.label}? Its open connections will close.`}</p>
          <div className="flex flex-wrap gap-2"><button type="button" className="btn-danger min-h-11 sm:min-h-8" disabled={!!busy || !canAdmin || device.source === "account"} onClick={() => void revoke(device.endpoint.id)}>{busy === device.endpoint.id ? "Revoking…" : "Confirm revoke"}</button>
            <button type="button" className="btn-ghost min-h-11 sm:min-h-8" disabled={!!busy} onClick={() => setConfirmRevoke(null)}>Cancel</button></div>
        </div>}
      </li>)}
    </ul>}
    {canAdmin && !accountManaged && selected.kind === "bridge" && <section aria-labelledby="security-invite-title" className="space-y-3 border-t border-[var(--border-subtle)] pt-2">
      <h3 id="security-invite-title" className="text-sm font-semibold">Invite another browser</h3>
      <p className="text-xs leading-relaxed text-[var(--text-muted)]">Creates a single-use link lasting five minutes. Opening it requires account sign-in and explicit approval. Share it only with the intended device; it grants administrator access on {bridge.label}.</p>
      <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">Device label
        <input value={label} onChange={event => setLabel(event.target.value)} maxLength={80} placeholder="e.g. My phone"
          className="min-h-11 sm:min-h-8 rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] px-3 text-sm text-[var(--text-primary)]" />
      </label>
      <button type="button" className="btn-accent min-h-11 sm:min-h-8" disabled={!!busy} onClick={() => void invite()}>{busy === "invite" ? "Creating invitation…" : "Create secure invitation"}</button>
      {invitationUrl && invitation && <div role="status" className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
        <p className="text-xs text-[var(--text-muted)]">Invitation expires {new Date(invitation.expiresAt).toLocaleTimeString()}. The secret stays in the URL fragment; it is never an ordinary page query.</p>
        <label className="flex flex-col gap-1 text-xs text-[var(--text-muted)]">Private invitation link
          <input readOnly type="text" autoComplete="off" value={invitationUrl} onFocus={event => event.target.select()}
            className="min-h-11 sm:min-h-8 w-full min-w-0 rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] px-3 text-xs" />
        </label>
        <div className="flex flex-wrap gap-2"><button type="button" className="btn-ghost min-h-11 sm:min-h-8" onClick={() => {
          if (!navigator.clipboard?.writeText) { setError("Copy was unavailable. Select and copy the private link above."); return; }
          void navigator.clipboard.writeText(invitationUrl).then(() => setCopied(true)).catch(() => setError("Copy was unavailable. Select and copy the private link above."));
        }}>{copied ? "Copied invitation" : "Copy invitation"}</button>
          <button type="button" className="btn-ghost min-h-11 sm:min-h-8" onClick={() => { setInvitation(null); setCopied(false); }}>Hide invitation</button></div>
      </div>}
    </section>}
    {selected.kind === "bridge" && accountManaged && <p className="text-xs text-[var(--text-muted)]">Manage account browsers from the hosted dashboard. Local recovery grants access only to {bridge.label}.</p>}
    {selected.kind === "bridge" && ready && <details className="text-xs"><summary className="min-h-11 sm:min-h-8 cursor-pointer py-3 sm:py-2">Approve a browser on {bridge.label}</summary><ComputerApprovalRecovery /></details>}
    {selected.kind === "bridge" && bridge.security.endpoint && <details className="text-xs"><summary className="min-h-11 sm:min-h-8 cursor-pointer py-3 sm:py-2">Computer details</summary><p className="break-all font-mono">Known computer fingerprint: {bridge.security.endpoint.id}</p></details>}
    {selected.kind === "browser" && !selectedDevices.length && <p className="text-xs text-[var(--text-muted)]">Refresh {bridge.label}'s approvals to verify this browser's access.</p>}
  </section>;
  const lockState: SecurityLockState = verified ? "secured" : ["unpaired", "revoked", "key_changed", "upgrade_required"].includes(bridge.security.status) ? "approval_needed" : "unknown";
  return <div className="space-y-3">
    <SecurityAccessMap scope="computer" browsers={browserNodes} bridges={[{ id: bridgeId, label: bridge.label, current: ready && !!currentComputerIds?.has(bridgeId),
      accessText: verified ? "Computer approvals verified" : loading ? "Checking approvals…" : "Access not verified", connectionText: ready ? "Connected" : bridge.security.status === "offline" ? "Offline" : "Not connected", lockState, edge: verified ? "current" : "none" }]}
      account={{ statusText: verified ? "Verified here" : "Not verified", lockState }} selected={selected}
      onSelect={node => { setSelection({ context, node }); setConfirmRevoke(null); }} selectedDetails={details}
      toolbar={<div className="flex flex-wrap items-center gap-2"><button type="button" className="btn-ghost min-h-11 sm:min-h-8" disabled={!ready || loading || !!busy} onClick={() => void load()}>Refresh devices</button>
        {error && <p role="alert" className="w-full text-sm text-[var(--status-error)]">{error}</p>}
        {loading && <p role="status" className="text-xs text-[var(--text-muted)]">Loading approved devices…</p>}
        {currentDevices && !loading && !currentDevices.length && <p className="text-xs text-[var(--text-muted)]">No approved devices were returned by {bridge.label}.</p>}
      </div>} />
    {!ready && <div role="status" className="space-y-2 text-xs text-[var(--text-muted)]"><p>Device management needs an encrypted connection to {bridge.label}.</p>{bridge.security.status === "upgrade_required" ? <p>Upgrade FTown there before opening a fresh invitation.</p> : <ComputerApprovalRecovery />}</div>}
    {currentDevices && !canAdmin && !loading && <p className="text-xs text-[var(--text-muted)]">An approved administrator browser or the computer's local CLI can manage device access.</p>}
    <details className="text-xs text-[var(--text-muted)]"><summary className="min-h-11 sm:min-h-8 cursor-pointer py-3 sm:py-2">Recovery and security details</summary><p>Removing browser storage loses its private key. Account password resets cannot recover it. Keep access to the computer's local CLI for recovery. Revocation on another offline computer remains pending until that computer is contacted.</p></details>
  </div>;
}
