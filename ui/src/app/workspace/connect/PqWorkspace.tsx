'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { PasteInvitation } from './PasteInvitation';
import { LocalDashboard, type WorkspaceTunnel } from '@/components/LocalDashboard';
import type { WorkspaceBrowserPeer } from '../../../../../bridge/src/workspace/browser-invitation';
import type { WorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../../bridge/src/workspace/pq/ledger-core';
import { toBase64Url } from '../../../../../bridge/src/workspace/pq/bytes';
import { appContext } from '@/lib/pq/capabilities';
import { deleteDevice, listDevices, loadDevice, updateDevice, type StoredDevice } from '@/lib/pq/device-store';
import { beginPair, prepareDevice, provePair, selectAccount, waitForApproval, type PendingPair } from '@/lib/pq/pair-device';
import { loadPageWasm } from '@/lib/pq/wasm';
import { loadRoster } from '@/lib/pq/ledger-store';
import { openDeviceSession, type DeviceConnection } from '@/lib/pq/workspace-connection';
import { workspaceDashboardTransport } from '@/lib/pq/dashboard-transport';
import { enableWorkspaceShell, offlineShellEnabled, removeWorkspaceShell } from '@/lib/workspace-offline';
import { confirmWorkspacePasskey } from '@/lib/passkey';

const button = 'btn-accent min-h-11 px-4';
export const pairStorageKey = () => 'ftown.workspace.pair.v1.' + appContext();
type Selection = { device: StoredDevice; bridge: WorkspaceMember; link: DeviceConnection };
type Dashboard = { peer: WorkspaceBrowserPeer; tunnel: WorkspaceTunnel };

export function PqWorkspace({ invitation, onInvitation }: { invitation: WorkspacePairingLink | null; onInvitation(fragment: string): void }) {
  const [invite, setInvite] = useState(invitation);
  const [devices, setDevices] = useState<StoredDevice[]>([]);
  const [device, setDevice] = useState<StoredDevice | null>(null);
  const [pending, setPending] = useState<PendingPair>();
  const [label, setLabel] = useState(appContext() === 'standalone' ? 'This installed app' : 'This browser');
  const [roster, setRoster] = useState<WorkspaceSnapshot | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [credential, setCredential] = useState('');
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [shellSaved, setShellSaved] = useState(false);
  useEffect(() => {
    if (device?.state !== 'enrolled' || !offlineShellEnabled()) return;
    setShellSaved(true);
    void enableWorkspaceShell().catch(() => {});
  }, [device?.state]);
  const [path, setPath] = useState('Encrypted relay');
  const routed = useRef(false);
  const [error, setError] = useState('');
  const current = useRef<AbortController | null>(null);
  const active = useRef<DeviceConnection | null>(null);
  const reset = useCallback(() => {
    routed.current = false; current.current?.abort(); current.current = null;
    const link = active.current; active.current = null; link?.close();
    setSelection(null); setDashboard(null); setBusy(false); setWaiting(false); setPath('Encrypted relay');
  }, []);
  const leave = useCallback(() => { reset(); setError(''); }, [reset]);
  useEffect(() => () => { current.current?.abort(); active.current?.close(); }, []);
  useEffect(() => {
    let live = true;
    const load = async () => {
      if (invite) {
        const stored = await loadDevice(invite.workspaceId);
        if (!live) return;
        if (stored?.state === 'enrolled') { sessionStorage.removeItem(pairStorageKey()); setInvite(null); return; }
        setDevice(stored);
        const saved = stored?.pending as PendingPair | undefined;
        if (saved?.inviteId === invite.inviteId) setPending(saved);
      } else {
        const enrolled = (await listDevices()).flatMap(row => row.ok && row.device.state === 'enrolled' ? [row.device] : []);
        if (!live) return;
        setDevices(enrolled);
        if (enrolled.length === 1) {
          const state = await loadRoster(enrolled[0].workspaceId, await loadPageWasm());
          if (live) { setDevice(enrolled[0]); setRoster(state); }
        }
      }
    };
    void load().catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [invite]);
  async function run(work: (signal: AbortSignal) => Promise<void>, reuse = false) {
    if (busy) return;
    if (!reuse) reset();
    const controller = reuse && current.current ? current.current : new AbortController();
    current.current = controller;
    setBusy(true); setError('');
    try { await work(controller.signal); }
    catch (err) { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Workspace unavailable'); }
    finally { if (!controller.signal.aborted) { setBusy(false); setWaiting(false); } }
  }
  async function persist(next: PendingPair) {
    await updateDevice(invite!.workspaceId, { state: 'pending', pending: next });
    setPending(next);
    return next;
  }
  const check = async (p: PendingPair, signal: AbortSignal) => {
    setWaiting(true);
    const enrolled = await waitForApproval(invite!, device!, p, signal);
    if (signal.aborted) return;
    sessionStorage.removeItem(pairStorageKey()); setDevice(enrolled); setPending(undefined); setInvite(null);
  };
  const choose = (bridge: WorkspaceMember) => void run(async signal => {
    const link = await openDeviceSession(device!, bridge, signal);
    if (signal.aborted) { link.close(); return; }
    active.current = link;
    const ended = () => { if (!routed.current && active.current === link && !signal.aborted) { reset(); setError('Workspace session ended. Select a bridge to reconnect.'); } };
    link.session.onClose(ended); link.session.onLocked(ended);
    const credentials = link.snapshot.accounts.find(a => a.id === device!.account?.id)?.credentials ?? [];
    setCredential(credentials.find(c => device!.account?.credentialIds.includes(c.credentialId))?.credentialId ?? credentials[0]?.credentialId ?? '');
    setRoster(link.snapshot); setSelection({ bridge, device: device!, link });
  });
  const unlock = () => void run(async signal => {
    const { link, bridge, device: selected } = selection!;
    await link.session.unlock(async challenge => ({ credentialId: credential, assertion: await confirmWorkspacePasskey({
      rpId: link.snapshot.browserDevices!.rpId, credentialId: credential, challenge: toBase64Url(challenge) }) }));
    if (signal.aborted) return;
    routed.current = true;
    const transport = workspaceDashboardTransport(link, signal, { reconnect: () => openDeviceSession(selected, bridge, signal),
      changed: setPath, locked: () => { if (!signal.aborted) { reset(); setError('Unlock this workspace to continue.'); } } });
    const peer = { workspaceId: selected.workspaceId, bridgeId: bridge.bridgeId!, endpoint: bridge.endpoint, port: bridge.lan?.port ?? 1 };
    setDashboard({ peer, tunnel: { identity: selected.endpoint, pin: { bridgeId: peer.bridgeId, endpoint: peer.endpoint, permissions: ['read', 'control'] }, transport } });
  }, true);
  if (dashboard) return <LocalDashboard workspacePath={path} workspacePeer={dashboard.peer} tunnel={dashboard.tunnel} onWorkspaceDisconnect={leave} />;
  return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] px-4 py-8">
    <section className="w-full max-w-md space-y-4 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
      <h1 className="text-xl font-semibold">{invite ? 'Pair this installation' : 'Your workspaces'}</h1>
      {error && <p role="alert">{error}</p>}
      {invite ? <>
        <p>Pair each browser profile and installed app separately. The workspace owner reviews this installation before it can open a terminal.</p>
        {!device ? <>
          <label className="block">Device name<input className="block min-h-11 w-full" maxLength={100} value={label} onChange={e => setLabel(e.target.value)} /></label>
          <button className={button} disabled={busy || !label.trim()} onClick={() => void run(async signal => {
            const stored = await prepareDevice(invite, label.trim()); if (!signal.aborted) setDevice(stored);
          })}>Prepare device</button>
        </> : <>
          <p>{device.label} · {device.appContext === 'standalone' ? 'Installed app' : 'Browser profile'} · {device.signing.backend === 'native' ? 'Browser-managed signing key' : 'Software signing key, wrapped at rest'}.</p>
          {!pending?.requestId ? <>
            {(pending ? [!!pending.credential] : [false, true]).map(newAccount => <button key={String(newAccount)} disabled={busy} className={button}
              onClick={() => void run(async signal => {
                const account = pending ?? await persist(await selectAccount(invite, device.label, !newAccount));
                await persist(await beginPair(invite, device, account, signal));
              })}>{pending ? 'Resume enrollment' : newAccount ? 'Create workspace passkey' : 'Use existing workspace passkey'}</button>)}
          </> : <>
            {pending.verified && <><p>Compare this code with the request on the enrollment bridge.</p><output aria-label="Confirmation code" className="block font-mono text-2xl">{pending.comparison}</output></>}
            {waiting ? <p role="status">Waiting for writer approval…</p> : <button className={button} disabled={busy} onClick={() => void run(async signal => {
              const proven = pending.verified ? pending : await persist(await provePair(invite, device, pending, signal));
              await check(proven, signal);
            })}>{pending.verified ? 'Check approval' : 'Confirm with passkey'}</button>}
          </>}
        </>}
        {pending && !pending.requestId && <button className="btn-ghost min-h-11" disabled={busy} onClick={() => void run(async () => {
          await updateDevice(invite.workspaceId, { pending: undefined }); setPending(undefined);
        })}>Choose another passkey</button>}
        <button className="btn-ghost min-h-11" onClick={() => { reset(); sessionStorage.removeItem(pairStorageKey()); location.replace(location.pathname); }}>Close invitation</button>
        <p className="text-sm">FTown’s dashboard origin can use the key and read an open session. On iPhone, open the invitation inside the Home Screen app to pair that installation.</p>
      </> : <>
        <details><summary>Pair another workspace</summary><PasteInvitation open={onInvitation} /></details>
        {devices.map(d => <button className="btn-ghost min-h-11" key={d.key} onClick={() => void run(async signal => {
          const state = await loadRoster(d.workspaceId, await loadPageWasm()); if (!signal.aborted) { setDevice(d); setRoster(state); }
        })}>{d.label} · {d.workspaceId.slice(0, 8)}</button>)}
        {roster && <><h2 className="font-semibold">Bridges</h2>{roster.members.filter(m => m.role === 'bridge' && m.rendezvousGrantDigest).map(m =>
          <button key={m.id} disabled={busy} className="btn-ghost block min-h-11" onClick={() => choose(m)}>{m.label}</button>)}</>}
        {device?.state === 'enrolled' && <details><summary>Manage this installation</summary>
          <button disabled={busy} className="btn-ghost min-h-11" onClick={() => void run(async () => {
            if (shellSaved) await removeWorkspaceShell(); else await enableWorkspaceShell();
            setShellSaved(!shellSaved);
          })}>{shellSaved ? 'Remove saved workspace page' : 'Save workspace page on this device'}</button>
          <p>Opening a new device session requires a reachable broker and bridge.</p>
          <p>Removing this local device key requires a new invitation and writer approval to reconnect.</p>
          <button className="btn-ghost min-h-11" onClick={() => {
            if (window.confirm('Remove this installation’s key for the selected workspace?')) void run(async () => {
              await deleteDevice(device.workspaceId); location.replace(location.pathname);
            });
          }}>Remove local enrollment</button>
        </details>}
        {selection && <>
          {(selection.link.snapshot.accounts.find(a => a.id === device?.account?.id)?.credentials.length ?? 0) > 1 &&
            <label>Passkey<select value={credential} onChange={e => setCredential(e.target.value)}>
              {selection.link.snapshot.accounts.find(a => a.id === device?.account?.id)?.credentials.map(c =>
                <option key={c.credentialId} value={c.credentialId}>{c.credentialId.slice(0, 12)}</option>)}</select></label>}
          <button className={button} disabled={busy} onClick={unlock}>{selection.link.session.unlockState.unlocked ? 'Open dashboard' : 'Unlock with passkey'}</button>
        </>}
      </>}
      {busy && !waiting && <p role="status">Connecting…</p>}
    </section>
  </main>;
}
