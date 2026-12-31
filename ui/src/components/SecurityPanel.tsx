"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { BridgeInvitation, BridgeSecurityState } from "@security/protocol";
import type { SecurityBridge, SecurityCommandExecutor } from "@/lib/security-presentation";
import { SecurityDevices } from "./SecurityDevices";
import { WorkspaceAccessMap, type WorkspaceAccessMapProps } from "./WorkspaceAccessMap";

export interface SecurityPanelProps {
  open: boolean;
  onClose: () => void;
  bridges: SecurityBridge[];
  currentEndpointId: string | null;
  currentComputerIds?: ReadonlySet<string>;
  execute: SecurityCommandExecutor;
  initialBridgeId?: string;
  onInvitation?: (invitation: BridgeInvitation) => void;
  /** PQ workspace: show the signed roster map instead of per-bridge approvals. */
  workspaceAccess?: Omit<WorkspaceAccessMapProps, "deviceActions">;
  workspaceDeviceActions?: ReactNode;
}

export function securityStateLabel(state: BridgeSecurityState["status"]): string {
  return {
    unpaired: "Approval required", connecting: "Connecting securely", ready: "Encrypted connection ready",
    offline: "Computer offline", revoked: "Access revoked", key_changed: "Computer key changed", upgrade_required: "ftown upgrade required",
  }[state];
}

export function SecurityPanel({ open, onClose, bridges, currentEndpointId, currentComputerIds, execute, initialBridgeId,
  onInvitation, workspaceAccess, workspaceDeviceActions }: SecurityPanelProps) {
  const [bridgeId, setBridgeId] = useState(initialBridgeId ?? "");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    setBridgeId(initialBridgeId ?? "");
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => { dialog?.close(); previous?.focus(); };
  }, [open, initialBridgeId]);

  if (!open) return null;
  const selected = bridges.find(bridge => bridge.bridgeId === bridgeId);
  return <dialog ref={dialogRef} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    className="fixed inset-0 m-auto max-h-[min(92dvh,920px,var(--free-height))] w-[calc(var(--free-width)_-_16px)] max-w-4xl overflow-hidden rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-0 text-[var(--text-primary)] shadow-2xl backdrop:bg-black/70">
    <div className="flex max-h-[min(92dvh,920px,var(--free-height))] flex-col" onClick={event => event.stopPropagation()}>
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border-muted)] px-3 py-1.5 sm:px-4">
        <h2 id={titleId} className="shrink-0 text-base font-semibold">Security</h2>
        <div className="min-w-0 flex-1" />
        {!workspaceAccess && <label className="order-last flex w-full min-w-0 items-center gap-2 text-xs text-[var(--text-muted)] sm:order-none sm:w-auto">Computer
          <select aria-label="Security computer" value={bridgeId} onChange={event => setBridgeId(event.target.value)}
            className="min-h-11 min-w-0 flex-1 rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] px-2 text-sm text-[var(--text-primary)] sm:min-h-8 sm:max-w-56">
            <option value="">All computers</option>
            {bridges.map(bridge => <option key={bridge.bridgeId} value={bridge.bridgeId}>{bridge.label}</option>)}
          </select>
        </label>}
        <button type="button" aria-label="Close security" className="btn-ghost window-close min-h-11 min-w-11 shrink-0 sm:min-h-8 sm:min-w-8" onClick={onClose}>✕</button>
      </header>
      <div data-security-content className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:p-4">
        {workspaceAccess ? <WorkspaceAccessMap {...workspaceAccess} deviceActions={workspaceDeviceActions} /> : <>
        {selected && <p className="mb-2 text-xs text-[var(--text-muted)]">{selected.label}: {securityStateLabel(selected.security.status)}</p>}
        <section>
          <SecurityDevices bridge={selected} bridges={bridges} currentEndpointId={currentEndpointId} currentComputerIds={currentComputerIds} execute={execute} onInvitation={onInvitation} />
        </section></>}
      </div>
    </div>
  </dialog>;
}
