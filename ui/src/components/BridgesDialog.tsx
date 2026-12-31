"use client";

import { localTryText } from "@/lib/pq/local-dial";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { bridgeLetter } from "./BridgeBadge";
import type { UpdateView } from "@/hooks/useBridgeUpdates";
import { ramCapacity, type HostResources } from "@/lib/host-resources";
import { computerSessions, type ComputerSession } from "@/lib/computer-sessions";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session } from "@/types";

import type { WorkspaceComputer } from "@/lib/pq/workspace-dashboard";
import type { BridgeSecurityState } from "@security/protocol";
import { bridgeConnectionLock, SecurityLockIcon } from "./SecurityLockIcon";

interface Computer {
  id: string;
  label: string;
  number?: number;
  online: boolean | null;
  via?: string;
  lastSeen?: number;
  update?: Pick<UpdateView, "status" | "lastKnownVersion">;
  connection?: BridgeSecurityState["status"];
  ready: boolean;
  noDataConnection?: boolean;
  workspaceComputer?: WorkspaceComputer;
}

interface Props {
  computers: Computer[];
  resources: ReadonlyMap<string, HostResources>;
  sessions?: readonly Session[];
  activity?: ReadonlyMap<string, SessionActivity>;
  openSession?: (id: string) => void;
  connect?: (id: string) => void;
  create: (id: string) => void;
  instructions: (id: string) => void;
  /** Opens the skills of all computers. */
  skills?: () => void;
  updates: (id: string) => void;
  security: (id: string) => void;
  routing: (id: string) => void;
  close: () => void;
}

function computerStatus(bridge: Computer): string {
  const workspace = bridge.workspaceComputer;
  if (workspace) {
    if (workspace.privateOnly) return "Private network only";
    if (workspace.online) return "Online";
    if (workspace.needsUnlock && !workspace.connecting) return "Passkey required";
    if (workspace.path === "Reconnecting") return workspace.path;
    return workspace.connecting || workspace.path ? "Connecting" : "Not connected";
  }
  if (bridge.noDataConnection) return "Online · no data connection";
  if (bridge.via) return `Online via ${bridge.via}`;
  return bridge.online === null ? "Unreachable" : bridge.online ? "Online" : "Offline";
}

const NO_SESSIONS: readonly Session[] = [];
const NO_ACTIVITY: ReadonlyMap<string, SessionActivity> = new Map();
const HIGH_LOAD = 0.85;

/** Memory in binary units, as it is sold. */
const memory = (bytes: number) => (bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: bytes < 10 * 2 ** 30 ? 1 : 0 });
/** Disk space in decimal units, as macOS and disk makers count it. */
const disk = (bytes: number) => (bytes / 1e9).toLocaleString(undefined, { maximumFractionDigits: bytes < 1e10 ? 1 : 0 });

/** A bar drawn the same in every browser, which <meter> is not. */
function Meter({ label, percent, text }: { label: string; percent: number; text?: string }) {
  const value = Math.round(Math.min(100, Math.max(0, percent)));
  return <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-valuetext={text ?? `${value}%`} className="computer-meter"><span style={{ width: `${value}%` }} /></div>;
}

function Load({ sample }: { sample: HostResources }) {
  const ram = ramCapacity(sample);
  const { cpuPercent, memoryPressure } = sample;
  const cpuHigh = cpuPercent !== null && cpuPercent >= HIGH_LOAD * 100;
  // macOS keeps little memory free by design and reports pressure instead.
  const ramHigh = memoryPressure ? memoryPressure !== "normal" : sample.totalRamBytes > 0 && ram.bytes <= sample.totalRamBytes * (1 - HIGH_LOAD);
  return <dl className="computer-load" title={`Sampled at ${new Date(sample.sampledAt).toLocaleTimeString()}`}>
    <div data-high={cpuHigh}><dt>CPU</dt><dd>{cpuPercent === null ? "—" : `${cpuPercent}%`}{cpuHigh && " busy"}</dd>
      {cpuPercent !== null && <Meter label="CPU usage" percent={cpuPercent} />}</div>
    <div data-high={ramHigh}><dt>Memory</dt>
      <dd title={ram.label === "available" ? "Estimated, including memory that can be reused" : undefined}>{memory(ram.bytes)} of {memory(sample.totalRamBytes)} GB free</dd>
      {sample.totalRamBytes > 0 && <Meter label="Memory usage" percent={100 * (1 - ram.bytes / sample.totalRamBytes)} text={`${memory(ram.bytes)} GB free of ${memory(sample.totalRamBytes)} GB`} />}
      {memoryPressure && memoryPressure !== "normal" && <span className="computer-pressure" data-pressure={memoryPressure} title="macOS memory pressure">{memoryPressure} pressure</span>}</div>
    <div><dt>Disk free</dt><dd>{sample.freeDiskBytes === null ? "—" : `${disk(sample.freeDiskBytes)} GB`}</dd></div>
  </dl>;
}

function Sessions({ computer, spokenName, list, open }: { computer: Computer; spokenName: string; list: readonly ComputerSession[]; open?: (id: string) => void }) {
  const [shown, setShown] = useState(false);
  // Nobody can answer a session while its computer is away.
  const needing = computer.online ? list.filter(item => item.needsYou).length : 0;
  if (!list.length) return computer.ready ? <p className="computer-sessions">No sessions</p> : null;
  return <>
    <div className="computer-sessions" data-needs={needing > 0}><span>{list.length} {list.length === 1 ? "session" : "sessions"}{needing > 0 && ` · ${needing} ${needing === 1 ? "needs" : "need"} you`}</span>
      {open && <button type="button" aria-expanded={shown} aria-label={`${shown ? "Hide" : "Show"} sessions on ${spokenName}`} onClick={() => setShown(value => !value)}>{shown ? "Hide" : "Show"} <span aria-hidden="true" data-open={shown}>›</span></button>}</div>
    {shown && open && <ul className="computer-session-list" aria-label={`Sessions on ${spokenName}`}>{list.map(({ session, needsYou, note }) => <li key={session.id}>
      <button type="button" data-needs={needsYou && needing > 0} onClick={() => open(session.id)}><strong>{session.name || session.prompt?.slice(0, 48) || "Session"}</strong>
        {needsYou && needing > 0 && <span className="sr-only">Needs you:</span>}{note && <span>{note}</span>}</button></li>)}</ul>}
  </>;
}

/** Actions a computer needs less often. It opens inside the dialog, because a modal dialog covers menus placed on the page. */
function MoreMenu({ computer, spokenName, updates, security, open, setOpen }: { computer: Computer; spokenName: string; updates: () => void; security: () => void; open: boolean; setOpen: (open: boolean) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const lock = bridgeConnectionLock(computer.connection);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) return;
    // The arrow keys belong to the menu now, not to the row of buttons around it.
    event.stopPropagation();
    if (event.key === "Tab") { setOpen(false); return; }
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    const items = Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: (at + 1) % items.length, ArrowUp: (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next].focus();
  };
  const choose = (action: () => void) => () => { close(); action(); };
  return <div ref={root} className="computer-more" onKeyDown={onKeyDown}>
    <button ref={trigger} type="button" className="btn-ghost" aria-label={`More actions for ${spokenName}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>⋯</button>
    {open && <div role="menu" aria-label={`More actions for ${spokenName}`}>
      <button type="button" role="menuitem" tabIndex={-1} onClick={choose(updates)}>Updates…</button>
      <button type="button" role="menuitem" tabIndex={-1} title={lock.title} onClick={choose(security)}>Security log <SecurityLockIcon state={lock.state} /></button>
    </div>}
  </div>;
}

export function BridgesDialog({ computers, resources, sessions = NO_SESSIONS, activity = NO_ACTIVITY, openSession, connect, create, updates, security, routing, instructions, skills, close }: Props) {
  const [menu, setMenu] = useState<string | null>(null);
  const byComputer = useMemo(() => computerSessions(sessions, activity), [sessions, activity]);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} aria-label="Computers" onCancel={event => { event.preventDefault(); if (menu) setMenu(null); else close(); }} className="computers-dialog">
    <header className="computers-heading"><div><h2>Computers</h2><p>{computers.filter(b => b.online).length} online · {computers.length} total</p></div>
      {skills && computers.length > 0 && <button type="button" className="btn-ghost ml-auto min-h-11" onClick={skills}>Skills</button>}
      <button className="btn-ghost window-close min-h-11 min-w-11" aria-label="Close computers" onClick={close}>×</button></header>
    {!computers.length && <p className="p-5">No known computers.</p>}
    <div className="computers-list">{computers.map(bridge => {
      // Two computers can have one name: the letter on the card tells them apart.
      const spokenName = bridge.number && computers.some(other => other !== bridge && other.label === bridge.label) ? `${bridge.label}, ${bridgeLetter(bridge.number)}` : bridge.label;
      const sample = bridge.online ? resources.get(bridge.id) : undefined;
      const runningVersion = bridge.online ? bridge.update?.status?.currentVersion : undefined;
      const version = runningVersion ?? bridge.update?.lastKnownVersion;
      const workspace = bridge.workspaceComputer;
      return <section key={bridge.id} data-bridge-row={bridge.id} aria-label={spokenName} className="computer-card">
        <header><span className="bridge-index">{bridge.number ? bridgeLetter(bridge.number) : "—"}</span><strong title={bridge.label}>{bridge.label}</strong>
          <span className="computer-status" data-online={bridge.online ?? false} title={bridge.online === null ? `This browser has no live connection to ${bridge.label}.` : undefined}>{computerStatus(bridge)}</span></header>
        <Sessions computer={bridge} spokenName={spokenName} list={byComputer.get(bridge.id) ?? []} open={openSession} />
        {!bridge.online && bridge.lastSeen !== undefined && <p className="computer-version">Last seen <time dateTime={new Date(bridge.lastSeen).toISOString()}>{new Date(bridge.lastSeen).toLocaleString()}</time></p>}
        {workspace?.localTry && workspace.localTry.step !== "slower" && !(workspace.online && workspace.localTry.step === "no-address") && <p className="computer-version">{localTryText(workspace.localTry, version)}</p>}
        {workspace && !workspace.privateOnly && !workspace.connecting && !workspace.path && connect && <button type="button" className="btn-accent mt-3 min-h-11 px-4" onClick={() => connect(bridge.id)}>{workspace.needsUnlock ? "Unlock with passkey" : "Connect"}</button>}
        {(!workspace || workspace.online) && <>
          {sample?.notice && <p className="computer-notice" role="note">{sample.notice}</p>}
          {sample ? <Load sample={sample} /> : <p className="computer-load-empty">Load unavailable</p>}
          <p className="computer-version">{workspace?.online && workspace.path && <><span>{workspace.path}</span> · </>}<span>{version ? `ftown ${version}` : "ftown version unknown"}</span>{version && !runningVersion && " (last reported)"}</p>
          <div role="toolbar" aria-label={`Actions for ${spokenName}`} className="computer-toolbar"
            onKeyDown={event => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
              const current = buttons.indexOf(event.target as HTMLButtonElement);
              if (current < 0) return;
              event.preventDefault();
              buttons[(current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length].focus();
            }}>
            <button type="button" className="btn-accent" disabled={!bridge.ready} onClick={() => create(bridge.id)}>New session</button>
            <button type="button" className="btn-ghost" disabled={!bridge.ready} title="Edit agent instructions" onClick={() => instructions(bridge.id)}>Instructions</button>
            <button type="button" className="btn-ghost" title="Model routing" onClick={() => routing(bridge.id)}>Models</button>
            <MoreMenu computer={bridge} spokenName={spokenName} updates={() => updates(bridge.id)} security={() => security(bridge.id)} open={menu === bridge.id} setOpen={open => setMenu(open ? bridge.id : null)} />
          </div>
        </>}
      </section>;
    })}</div>

  </dialog>;
}
