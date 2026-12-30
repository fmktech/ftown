'use client';

import { lastLocalTry, localTryText, nobodyNearbyText, onLocalTry } from '@/lib/pq/local-dial';
import { useWebSilent } from '@/hooks/useWebSilent';
import { askWeb, onWebBack, onWebReach, webSilent, webTrouble } from '@/lib/pq/web-reach';
import { seenLately } from '@/lib/pq/seen-computers';
import { connectedTabs, holdTab, MANY_TABS, onTabClosed } from '@/lib/pq/open-tabs';
import { connectionProblem } from '@/lib/pq/connection-problem';
import { useEffect, useRef, useState, useCallback } from 'react';
import { CopyStartDetails, Opening, ReloadButton } from '@/components/StartGuard';
import { ClearSavedDialog } from '@/components/ClearSavedDialog';
import { startGuard } from '@/lib/start-guard';
import { StorageSilentError } from '@/lib/storage-wait';
import { loadQrReaderLater } from './invitation-qr';
import { PasteInvitation } from './PasteInvitation';
import { BridgeConnectionDialog, ConnectedWorkspace } from './ConnectedWorkspace';
import type { WorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../../bridge/src/workspace/pq/ledger-core';
import { appContext } from '@/lib/pq/capabilities';
import { deleteDevice, listDevices, loadDevice, updateDevice, type StoredDevice } from '@/lib/pq/device-store';
import { beginPair, prepareDevice, provePair, selectAccount, waitForApproval, type PendingPair } from '@/lib/pq/pair-device';
import { loadPageWasm } from '@/lib/pq/wasm';
import { untilPartArrives } from '@/lib/pq/part-again';
import { AUTHORITATIVE_ROSTER_ERRORS, refreshDeviceRoster, rosterAwaited, type OpenedSession } from '@/lib/pq/workspace-connection';
import { loadRoster } from '@/lib/pq/ledger-store';
import { FRONT_AGAIN_MS, LOCAL_LOOK_LATER_MS, LOCAL_LOOK_MS, LOCAL_LOOKS, WorkspaceDashboard, workspaceBridges } from '@/lib/pq/workspace-dashboard';
import { preloadMap } from '@/lib/map-loader';
import { enableWorkspaceShell, offlineShellEnabled, removeWorkspaceShell } from '@/lib/workspace-offline';

const button = 'btn-accent min-h-11 px-4';
const REFRESH_TIMEOUT_MS = 45_000;
const REFRESH_RETRY_DELAYS_MS = [2_000, 5_000, 15_000];
/** After those, while a newer roster is known and still missing. */
const AWAITED_ROSTER_RETRY_MS = 30_000;
// While a bridge session is open the roster is fetched over it, with no hosted request.
export const ROSTER_SESSION_REFRESH_MS = 5 * 60_000;
/** The computers left the question unanswered which list they have. */
export const ROSTER_SESSION_AGAIN_MS = 60_000;
// Without one, each refresh dials the relay broker (one hosted request per bridge tried), so it is spaced widely; a
// return to the page, a restore or connectivity coming back refreshes once that spacing has passed.
export const ROSTER_BROKER_REFRESH_MS = 20 * 60_000;
/** So much may be missing to a spacing. The interval keeps its beat, but each callback runs some ms late: after a late one the next
 * comes less than a spacing later, and would be left out. */
const TIMER_EARLY_MS = 1_000;
export const pairStorageKey = () => 'ftown.workspace.pair.v1.' + appContext();

const TooManyTabs = () => <p role="status">ftown is open in too many tabs of this browser. Close one, and this one opens by itself.</p>;

/** Says for each computer how far the way over the own network came: the only help when the page cannot get in. */
function NoComputerAnswered({ computers, tooManyTabs }: { computers: { id: string; label: string }[]; tooManyTabs: boolean }) {
  const silent = useWebSilent();
  const [, again] = useState(0);
  useEffect(() => { void askWeb(); return onLocalTry(() => again(n => n + 1)); }, []);
  const tries = computers.flatMap(({ id, label }) => { const last = lastLocalTry(id); return last ? [{ id, label, last }] : []; });
  if (tooManyTabs && !silent) return <TooManyTabs />;
  return <>
    <p role="status">{silent ? nobodyNearbyText(tries.map(({ last }) => last)) : 'No computer answered. Check the connection and that ftown is running there.'}</p>
    {tries.length > 0 && <details><summary>Connection details</summary>{tries.map(({ id, label, last }) => <p key={id} className="text-sm">{label}. {localTryText(last)}</p>)}</details>}
  </>;
}

export function PqWorkspace({ invitation, onInvitation, savedGateway }: { invitation: WorkspacePairingLink | null; onInvitation(fragment: string): void; savedGateway: boolean }) {
  const [leaving, setLeaving] = useState(false);
  const [invite, setInvite] = useState(invitation);
  useEffect(preloadMap, []);
  const [devices, setDevices] = useState<StoredDevice[] | null>(null);
  const [device, setDevice] = useState<StoredDevice | null>(null);
  const [pending, setPending] = useState<PendingPair>();
  const [label, setLabel] = useState(appContext() === 'standalone' ? 'This installed app' : 'This browser');
  const [roster, setRoster] = useState<WorkspaceSnapshot | null>(null);
  const known = useRef<string[]>([]);
  known.current = roster ? workspaceBridges(roster).flatMap(({ bridgeId }) => bridgeId ?? []) : [];
  const [selection, setSelection] = useState<WorkspaceMember | null>(null);
  const [dashboard, setDashboard] = useState<WorkspaceDashboard | null>(null);
  useEffect(() => {
    if (!dashboard) return;
    const left = new AbortController();
    void loadQrReaderLater(signal => dashboard.terminals.quiet(signal), left.signal);
    return () => left.abort();
  }, [dashboard]);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  /** The server does not know the invitation yet. */
  const [unknown, setUnknown] = useState(false);
  /** For so long that the invitation itself may be the reason. */
  const [doubtful, setDoubtful] = useState(false);
  useEffect(() => {
    if (!unknown) return;
    const timer = setTimeout(() => setDoubtful(true), 10_000);
    return () => { clearTimeout(timer); setDoubtful(false); };
  }, [unknown]);
  const [receiptAttempt, setReceiptAttempt] = useState(0);
  const [shellSaved, setShellSaved] = useState(false);
  useEffect(() => {
    if (device?.state !== 'enrolled' || !offlineShellEnabled()) return;
    setShellSaved(true);
    void enableWorkspaceShell().catch(() => {});
  }, [device?.state]);
  const [error, setError] = useState('');
  /** What this device knows is read, or could not be. */
  const [opened, setOpened] = useState(false);
  const [warning, setWarning] = useState('');
  /** Whether a computer answers, while no dashboard is open. */
  const [reach, setReach] = useState<'' | 'trying' | 'listing' | 'silent' | 'offline'>('');
  const current = useRef<AbortController | null>(null);
  const entryAttempt = useRef<string | null>(null);
  const active = useRef<WorkspaceDashboard | null>(null);
  /** The session the refresh has opened, until the dialog of the same computer takes it. */
  const handedOver = useRef<OpenedSession | undefined>(undefined);
  const reset = useCallback(() => {
    current.current?.abort(); current.current = null;
    active.current?.dispose(); active.current = null;
    entryAttempt.current = null;
    handedOver.current?.controller.abort(); handedOver.current = undefined;
    setSelection(null); setDashboard(null); setBusy(false);
  }, []);
  /** How many connected tabs there were when the computers refused this one for that reason. */
  const [tooManyTabs, setTooManyTabs] = useState(0);
  const tryAgain = useRef(() => {});
  const connectedTo = dashboard && device?.workspaceId;
  useEffect(() => connectedTo ? holdTab(connectedTo) : undefined, [connectedTo]);
  const workspaceId = device?.workspaceId, waitsForTab = (reach === 'trying' || reach === 'silent') && tooManyTabs > 0;
  useEffect(() => waitsForTab && workspaceId ? onTabClosed(workspaceId, () => tryAgain.current(), tooManyTabs) : undefined, [waitsForTab, tooManyTabs, workspaceId]);
  const leave = useCallback(() => { reset(); setError(''); setReach(''); }, [reset]);
  useEffect(() => () => { current.current?.abort(); active.current?.dispose(); handedOver.current?.controller.abort(); }, []);
  useEffect(() => {
    let live = true;
    const left = new AbortController();
    setOpened(false);
    // Something may be typed: the name of the device, or an invitation pasted next to the list.
    let typing = !!invite;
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
        startGuard()?.step('storage');
        setDevices(enrolled); typing = true;
        if (enrolled.length === 1) {
          const state = await loadRoster(enrolled[0].workspaceId, await loadPageWasm());
          if (live) { startGuard()?.step('computers'); setDevice(enrolled[0]); setRoster(state); }
        }
      }
    };
    void untilPartArrives(load, left.signal).then(() => { if (live) setOpened(true); }, err => {
      if (!live) return;
      setError(err instanceof StorageSilentError ? err.message : connectionProblem(err, 'Could not open the workspace on this browser. Try again.')); setOpened(true);
      if (!(err instanceof StorageSilentError)) return;
      startGuard()?.note('storage', err);
      if (typing) startGuard()?.show('storage'); else startGuard()?.recover('storage');
    });
    return () => { live = false; left.abort(); };
  }, [invite]);
  const acceptRoster = useCallback((next: WorkspaceSnapshot) => {
    setRoster(previous => previous && previous.workspaceId === next.workspaceId &&
      (previous.generation > next.generation || (previous.generation === next.generation && previous.revision > next.revision))
      ? previous : next);
    active.current?.updateRoster(next);
    active.current?.connectAvailable();
  }, []);

  useEffect(() => {
    if (invite || device?.state !== 'enrolled') return;
    const controller = new AbortController();
    let refreshing = false, lastRefresh = -Infinity, lastSessionRefresh = -Infinity, failures = 0;
    let retryTimer: number | undefined;
    /** The tries are over and no computer answered. `wanted`: a reason to begin anew came during a try. */
    let gaveUp = false, wanted = false, frontAt = Date.now(), localLooks = 0, localTimer: number | undefined;
    /** Without internet it goes on in the own network. */
    const lookNearby = () => {
      clearTimeout(localTimer);
      if (!gaveUp || !webSilent() || controller.signal.aborted) return;
      localTimer = window.setTimeout(() => { localLooks++; void refresh(true, 'local'); }, localLooks < LOCAL_LOOKS ? LOCAL_LOOK_MS : LOCAL_LOOK_LATER_MS);
    };
    /** `full`: the whole series, else two tries. */
    const beginAnew = (full: boolean) => {
      if (active.current) return;
      failures = full ? 0 : REFRESH_RETRY_DELAYS_MS.length - 1;
      if (refreshing) wanted = true; else void refresh(true);
    };
    /** Without a dashboard: a newer roster was named, and nothing is opened before it is here. */
    const listing = () => !active.current && rosterAwaited(device.workspaceId);
    const refresh = async (retry = listing(), way: 'any' | 'local' = 'any') => {
      // Phones fire visibilitychange and pageshow on every app switch; a broker refresh is a hosted request per bridge.
      if (navigator.onLine === false && !document.hidden && !active.current && !refreshing) setReach('offline');
      if (refreshing || document.hidden || navigator.onLine === false) return;
      setReach(previous => previous === 'offline' ? '' : previous);
      const open = active.current?.hasOpenSession() ? active.current : null;
      // One time for the whole round: how long the open computers are waited for differs from round to round.
      const now = Date.now(), brokerDue = now - lastRefresh >= ROSTER_BROKER_REFRESH_MS - TIMER_EARLY_MS;
      if (!retry && !(open ? now - lastSessionRefresh >= ROSTER_SESSION_REFRESH_MS - TIMER_EARLY_MS : brokerDue)) return;
      clearTimeout(retryTimer); retryTimer = undefined; clearTimeout(localTimer);
      refreshing = true;
      if (way === 'any') gaveUp = false;
      // A refresh suspended with the page must not hold `refreshing` forever.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
      try {
        if (open) {
          lastSessionRefresh = now;
          const next = await open.rosterFromOpenSession(signal);
          if (next === 'later') {
            // Not over the broker: new connections would cost more than the list.
            lastSessionRefresh = now - ROSTER_SESSION_REFRESH_MS + ROSTER_SESSION_AGAIN_MS;
            retryTimer = window.setTimeout(() => void refresh(), ROSTER_SESSION_AGAIN_MS);
            return;
          }
          if (next && !signal.aborted) { acceptRoster(next); failures = 0; setWarning(''); return; }
          if (!retry && !brokerDue) return;
        }
        if (way === 'any') lastRefresh = now;
        if (!active.current && way === 'any') setReach(listing() ? 'listing' : 'trying');
        let latest: WorkspaceSnapshot | undefined;
        const enters = () => !signal.aborted && !active.current && entryAttempt.current !== device.key;
        const answered = await refreshDeviceRoster(device, signal, next => {
          if (signal.aborted) return;
          setReach('');
          latest = next;
          acceptRoster(next);
        }, enters() ? (respondingBridgeId, session) => {
          const member = enters() && latest && workspaceBridges(latest).find(m => m.id === respondingBridgeId && m.rendezvousGrantDigest);
          if (!member) return false;
          entryAttempt.current = device.key;
          handedOver.current = session;
          setSelection(member);
          return true;
        } : undefined, () => { if (!signal.aborted && !active.current) setReach('listing'); }, way);
        if (way === 'any') { const tabs = answered === 'refused' ? await connectedTabs(device.workspaceId) : 0; if (!signal.aborted) setTooManyTabs(tabs >= MANY_TABS ? tabs : 0); }
        if ((answered === false || answered === 'refused') && !active.current) throw new Error('No computer answered');
        failures = 0; gaveUp = false;
        setWarning(''); setReach('');
      } catch (cause) {
        if (controller.signal.aborted) return;
        const message = cause instanceof Error ? cause.message : 'Workspace roster unavailable';
        if (cause instanceof Error && AUTHORITATIVE_ROSTER_ERRORS.has(cause.name)) {
          reset();
          setRoster(null);
          setReach('');
          setWarning('');
          setError(message);
          return;
        }
        if (way === 'local') { setReach(active.current ? '' : 'silent'); return; }
        // Transient (typically right after resume): keep the roster and any open dashboard.
        setWarning('Could not refresh the workspace roster; retrying.');
        if (failures < REFRESH_RETRY_DELAYS_MS.length || listing()) {
          retryTimer = window.setTimeout(() => void refresh(true), REFRESH_RETRY_DELAYS_MS[failures++] ?? AWAITED_ROSTER_RETRY_MS);
        } else { setReach(active.current ? '' : 'silent'); gaveUp = !active.current; }
      } finally {
        refreshing = false;
        if (wanted && !controller.signal.aborted && !active.current) { wanted = false; void refresh(true); } else lookNearby();
      }
    };
    const onEvent = () => void refresh();
    const onFront = () => {
      if (!gaveUp || document.hidden || Date.now() - frontAt < FRONT_AGAIN_MS) { localLooks = 0; onEvent(); if (!refreshing) lookNearby(); return; }
      frontAt = Date.now(); localLooks = 0;
      beginAnew(webTrouble() || (known.current.some(seenLately)));
    };
    tryAgain.current = () => beginAnew(true);
    const stops = [onWebBack(() => beginAnew(true)), onWebReach(() => { if (!refreshing) lookNearby(); })];
    void refresh();
    const timer = window.setInterval(onEvent, ROSTER_SESSION_REFRESH_MS);
    window.addEventListener('online', onEvent);
    window.addEventListener('pageshow', onFront);
    document.addEventListener('visibilitychange', onFront);
    return () => {
      for (const stop of stops) stop();
      clearTimeout(localTimer);
      controller.abort();
      clearInterval(timer);
      clearTimeout(retryTimer);
      window.removeEventListener('online', onEvent);
      window.removeEventListener('pageshow', onFront);
      document.removeEventListener('visibilitychange', onFront);
    };
  }, [device, invite, acceptRoster, reset]);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (busy) return;
    reset();
    const controller = new AbortController();
    current.current = controller;
    setBusy(true); setError(''); setUnknown(false);
    try { await work(controller.signal); }
    catch (err) { if (!controller.signal.aborted) setError(connectionProblem(err, 'Could not connect to the workspace. Try again.')); }
    finally { if (!controller.signal.aborted) { setBusy(false); setUnknown(false); } }
  }
  async function persist(next: PendingPair) {
    await updateDevice(invite!.workspaceId, { state: 'pending', pending: next });
    setPending(next);
    return next;
  }
  // Restoring a verified request needs only a receipt read. Passkey proof stays tied to its original request.
  useEffect(() => {
    if (!invite || !device || !pending?.verified || pending.inviteId !== invite.inviteId) return;
    let attempt: AbortController | undefined;
    const resume = () => {
      if (document.hidden || !navigator.onLine) {
        attempt?.abort();
        attempt = undefined;
        setWaiting(false);
        return;
      }
      if (attempt) return;
      const controller = new AbortController();
      attempt = controller;
      setWaiting(true);
      setError('');
      void waitForApproval(invite, device, pending, controller.signal).then(enrolled => {
        if (controller.signal.aborted) return;
        sessionStorage.removeItem(pairStorageKey());
        setDevice(enrolled);
        setPending(undefined);
        setInvite(null);
      }).catch(cause => {
        if (!controller.signal.aborted) setError(connectionProblem(cause, 'Could not collect the approval from the computer that manages this workspace.'));
      }).finally(() => {
        if (attempt === controller) { attempt = undefined; setWaiting(false); }
      });
    };
    resume();
    window.addEventListener('online', resume);
    window.addEventListener('offline', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      attempt?.abort();
      attempt = undefined;
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [invite, device, pending, receiptAttempt]);
  const openDashboard = useCallback((workspace: WorkspaceDashboard) => {
    active.current = workspace;
    setSelection(null);
    setDashboard(workspace);
    workspace.connectAvailable();
  }, []);
  const cancelSelection = useCallback(() => setSelection(null), []);
  if (dashboard) return <>
    {warning && <p role="status" className="fixed inset-x-0 top-0 z-50 bg-[var(--bg-surface)] px-4 py-1 text-center text-sm" style={{ paddingTop: "calc(4px + var(--safe-top))" }}>{warning}</p>}
    <ConnectedWorkspace workspace={dashboard} onDisconnect={leave} />
  </>;
  return <main className="flex min-h-dvh items-center justify-center px-4 py-8">
    <section className="w-full max-w-md space-y-4 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
      <h1 className="text-xl font-semibold">{invite ? 'Pair this installation' : 'Your workspaces'}</h1>
      {error && <p role="alert">{error}</p>}
      {!opened && !error && <Opening>Opening…</Opening>}
      {!error && warning && !reach && <p role="status">{warning}</p>}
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
                await persist(await beginPair(invite, device, account, signal, setUnknown));
              })}>{pending ? 'Resume enrollment' : newAccount ? 'Create workspace passkey' : 'Use existing workspace passkey'}</button>)}
          </> : <>
            {pending.verified ? <>
              <p>Compare this code on the device that created the invitation. Approve it there.</p>
              <output aria-label="Confirmation code" className="block font-mono text-2xl">{pending.comparison}</output>
              {waiting ? <p role="status">Waiting for writer approval…</p> :
                <button className={button} onClick={() => setReceiptAttempt(n => n + 1)}>Check approval</button>}
            </> : <button className={button} disabled={busy} onClick={() => void run(async signal => {
              await persist(await provePair(invite, device, pending, signal, setUnknown));
            })}>Confirm with passkey</button>}
          </>}
        </>}
        {pending && !pending.requestId && <button className="btn-ghost min-h-11" disabled={busy} onClick={() => void run(async () => {
          await updateDevice(invite.workspaceId, { pending: undefined }); setPending(undefined);
        })}>Choose another passkey</button>}
        <button className="btn-ghost min-h-11" onClick={() => { reset(); sessionStorage.removeItem(pairStorageKey()); location.replace(location.pathname); }}>Close invitation</button>
        <p className="text-sm">FTown’s dashboard origin can use the key and read an open session. On iPhone, open the invitation inside the Home Screen app to pair that installation.</p>
      </> : <>
        {devices?.length ? <details><summary>Pair another workspace</summary><PasteInvitation open={onInvitation} /></details>
          : devices && <>
            <p>Scan an invitation from <strong>Security → Add device</strong> on your enrolled computer, or paste the private link below. For the first device, run <code>ftown invite --role browser</code> on the workspace writer.</p>
            <PasteInvitation open={onInvitation} />
          </>}
        {savedGateway && <a className="btn-ghost inline-flex min-h-11 items-center" href="?gateway=1">Open saved private gateway</a>}
        {devices?.map(d => <button className="btn-ghost min-h-11" key={d.key} onClick={() => void run(async signal => {
          entryAttempt.current = null;
          const state = await loadRoster(d.workspaceId, await loadPageWasm()); if (!signal.aborted) { setDevice(d); setRoster(state); }
        })}>{d.label} · {d.workspaceId.slice(0, 8)}</button>)}
        {reach === 'trying' && !selection && !error && (tooManyTabs > 0 ? <TooManyTabs /> : <Opening>Connecting to your computers…</Opening>)}
        {reach === 'listing' && !selection && !error && <Opening>Loading the list of your computers…</Opening>}
        {reach === 'silent' && !selection && !error && <>
          <NoComputerAnswered computers={roster ? workspaceBridges(roster) : []} tooManyTabs={tooManyTabs > 0} />
          <ReloadButton />
        </>}
        {reach === 'offline' && !selection && !error && <p role="status">This device is offline. ftown connects when the network is back.</p>}
        {roster && <><h2 className="font-semibold">Computers</h2>{workspaceBridges(roster).map(m =>
          !m.rendezvousGrantDigest ? <p key={m.id} className="px-4 py-2">{m.label} · Private network only</p> :
          <button key={m.id} disabled={busy || reach === 'listing'} className="btn-ghost block min-h-11" onClick={() => { entryAttempt.current = device?.key ?? null; setError(''); setSelection(m); }}>{m.label}</button>)}</>}
        {device?.state === 'enrolled' && <details><summary>Manage this installation</summary>
          <button disabled={busy} className="btn-ghost min-h-11" onClick={() => void run(async () => {
            if (shellSaved) await removeWorkspaceShell(); else await enableWorkspaceShell();
            setShellSaved(!shellSaved);
          })}>{shellSaved ? 'Remove saved workspace page' : 'Save workspace page on this device'}</button>
          <p>Opening a new device session requires a reachable broker and computer.</p>
          <p>Removing this local device key requires a new invitation and writer approval to reconnect.</p>
          <button disabled={busy} className="btn-ghost min-h-11" onClick={() => setLeaving(true)}>Remove local enrollment</button>
          {leaving && <ClearSavedDialog title="Remove this installation’s key for the selected workspace?" onClose={() => setLeaving(false)}
            text="Also clears the boards, project lists, sessions and replies not sent yet that this browser saved for the workspace."
            onConfirm={shared => { setLeaving(false); void run(async () => { await deleteDevice(device.workspaceId, shared); location.replace(location.pathname); }); }} />}
          <CopyStartDetails />
        </details>}
        {selection && device && <BridgeConnectionDialog device={device} member={selection} opened={handedOver} onRoster={acceptRoster}
          onConnected={openDashboard} onCancel={cancelSelection} />}
      </>}
      {busy && !waiting && <p role="status">{!unknown ? 'Connecting…' : <>
        Waiting until the server knows this invitation. After a restart of the computer that created it, this can take a minute…
        {doubtful && ' It may also have been used, cancelled or expired. In that case, create a new invitation.'}
      </>}</p>}
    </section>
  </main>;
}
