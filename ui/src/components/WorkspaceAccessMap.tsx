"use client";

import { useState, type ReactNode } from "react";
import type { WorkspaceMember, WorkspaceSnapshot } from "../../../bridge/src/workspace/pq/ledger-core";
import type { WorkspaceComputer } from "@/lib/pq/workspace-dashboard";
import { SecurityAccessMap, type SecurityAccessBridgeNode, type SecurityAccessBrowserNode, type SecurityAccessSelection } from "./SecurityAccessMap";

export interface WorkspaceAccessMapProps {
  /** Signed roster already verified by WorkspaceDashboard. */
  roster: WorkspaceSnapshot;
  computers: readonly WorkspaceComputer[];
  /** This installation's endpoint id, used to mark the current client. */
  currentEndpointId: string;
  deviceActions?: ReactNode;
}

function clientKind(member: WorkspaceMember) {
  if (member.role === "client") return "Native app";
  return member.appContext === "standalone" ? "Installed web app" : "Browser";
}

/** Builds map nodes. A solid edge is drawn only for a route this installation has verified as online right now. */
export function workspaceAccessNodes(roster: WorkspaceSnapshot, computers: readonly WorkspaceComputer[], currentEndpointId: string,
  labelFor = (_id: string, signedLabel: string) => signedLabel) {
  const status = new Map(computers.map(computer => [computer.bridgeId, computer]));
  const revoked = new Set(roster.revoked);
  const members = roster.members.filter(member => !revoked.has(member.id));
  const bridges: SecurityAccessBridgeNode[] = members.filter(member => member.role === "bridge" && member.bridgeId).map(member => {
    const computer = status.get(member.bridgeId!);
    const online = !!computer?.online && !!computer.path && computer.path !== "Reconnecting";
    const writer = member.id === roster.writerId;
    const route = online ? computer!.path! : computer?.connecting ? "Connecting…" : computer?.path === "Reconnecting" ? "Reconnecting…" : "Not connected from this client";
    return { id: member.bridgeId!, label: labelFor(member.endpoint.id, member.label),
      accessText: `${writer ? "Roster writer · " : ""}Signed workspace member${member.rendezvousGrantDigest ? "" : " · private network only"}`,
      connectionText: online ? `Online · ${route}` : route, lockState: online ? "secured" : "unknown", edge: online ? "current" : "historical" };
  });
  const anyOnline = bridges.some(bridge => bridge.edge === "current");
  const browsers: SecurityAccessBrowserNode[] = members.filter(member => member.role !== "bridge").map(member => {
    const current = member.endpoint.id === currentEndpointId;
    const kind = clientKind(member);
    return { id: member.endpoint.id, label: labelFor(member.endpoint.id, member.label), customLabel: true, current,
      accessText: current ? `${kind} · ${anyOnline ? "connected now" : "no live bridge route"}` : `${kind} · enrolled; live status unknown`,
      lockState: current && anyOnline ? "secured" : "unknown", edge: current && anyOnline ? "current" : "historical" };
  });
  return { bridges, browsers, members };
}

function displayNameKey(workspaceId: string, endpointId: string) {
  return `ftown.workspace.display-name.v1.${workspaceId}.${endpointId}`;
}

function storedDisplayName(workspaceId: string, endpointId: string): string | null {
  try { return localStorage.getItem(displayNameKey(workspaceId, endpointId)); }
  catch { return null; }
}

function DisplayNameForm({ label, onSave }: { label: string; onSave(name: string): void }) {
  const [draft, setDraft] = useState(label);
  const [error, setError] = useState(false);
  return <form className="space-y-1.5" onSubmit={event => {
    event.preventDefault();
    const name = draft.trim();
    if (!name || name.length > 120) return;
    try { onSave(name); setDraft(name); setError(false); }
    catch { setError(true); }
  }}>
    <label className="flex flex-col gap-1">Display name on this device
      <input className="min-h-11 rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] px-2 text-sm"
        value={draft} onChange={event => { setDraft(event.target.value); setError(false); }} required maxLength={120} />
    </label>
    <button type="submit" className="btn-ghost min-h-11 px-2" disabled={!draft.trim() || draft.trim() === label}>Save name</button>
    {error && <p role="alert">Could not save this display name.</p>}
  </form>;
}

export function WorkspaceAccessMap({ roster, computers, currentEndpointId, deviceActions }: WorkspaceAccessMapProps) {
  const [names, setNames] = useState<Record<string, string>>({});
  const labelFor = (id: string, signedLabel: string) =>
    names[displayNameKey(roster.workspaceId, id)] ?? storedDisplayName(roster.workspaceId, id) ?? signedLabel;
  const { bridges, browsers, members } = workspaceAccessNodes(roster, computers, currentEndpointId, labelFor);
  const [selection, setSelection] = useState<SecurityAccessSelection | null>(null);
  const fallback: SecurityAccessSelection | null = browsers.find(node => node.current) ? { kind: "browser", id: currentEndpointId } : bridges[0] ? { kind: "bridge", id: bridges[0].id } : null;
  const valid = selection && (selection.kind === "browser" ? browsers : bridges).some(node => node.id === selection.id);
  const selected = valid ? selection : fallback;
  const member = selected && members.find(m => selected.kind === "bridge" ? m.role === "bridge" && m.bridgeId === selected.id : m.role !== "bridge" && m.endpoint.id === selected.id);
  const online = bridges.filter(bridge => bridge.edge === "current").length;
  const details = member && <div className="space-y-2 text-xs"><dl aria-label="Selected member details" className="space-y-1 text-xs text-[var(--text-muted)]">
    <div><dt className="inline font-semibold">Role: </dt><dd className="inline">{member.role === "bridge" ? "Computer (bridge)" : clientKind(member)}{member.id === roster.writerId ? " · current roster writer" : ""}</dd></div>
    {member.approvedAt && <div><dt className="inline font-semibold">Approved: </dt><dd className="inline">{new Date(member.approvedAt).toLocaleString()}</dd></div>}
    <div><dt className="inline font-semibold">Fingerprint: </dt><dd className="inline break-all font-mono text-[11px] text-[var(--text-faint)]">{member.endpoint.id}</dd></div>
  </dl>
    <DisplayNameForm key={displayNameKey(roster.workspaceId, member.endpoint.id)}
      label={labelFor(member.endpoint.id, member.label)} onSave={name => {
        const key = displayNameKey(roster.workspaceId, member.endpoint.id);
        if (name === member.label) localStorage.removeItem(key);
        else localStorage.setItem(key, name);
        setNames(previous => ({ ...previous, [key]: name }));
      }} />
  </div>;
  return <SecurityAccessMap scope="workspace" browsers={browsers} bridges={bridges}
    account={{ statusText: `Signed roster · generation ${roster.generation}, revision ${roster.revision} · ${online} of ${bridges.length} online`, lockState: online ? "secured" : "unknown" }}
    selected={selected} onSelect={setSelection} selectedDetails={details}
    toolbar={deviceActions ? <div className="flex flex-wrap items-center gap-2">{deviceActions}</div> : undefined} />;
}
