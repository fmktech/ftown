'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { parseWorkspaceBrowserBookmark, parseWorkspaceBrowserLink, type WorkspaceBrowserInvitation } from '../../../../../bridge/src/workspace/browser-invitation';
import { enableWorkspaceShell, offlineShellEnabled, removeWorkspaceShell } from '@/lib/workspace-offline';
import { useRouter } from 'next/navigation';
import { Opening } from '@/components/StartGuard';
import { startGuard } from '@/lib/start-guard';
import { StorageSilentError } from '@/lib/storage-wait';
import { LocalDashboard } from '@/components/LocalDashboard';
import { beginBrowserEnrollment, checkBrowserPolicy, checkWorkspaceApproval, createWorkspaceCredential, enrollmentKey, getWorkspaceUnlockChallenge,
  importWorkspaceGateway, rememberedWorkspace, submitWorkspaceEnrollment, unlockWorkspace,
  type WorkspaceBrowserDevice, type WorkspaceBrowserUnlock, type WorkspaceEnrollment } from '@/lib/workspace-browser';

const inviteKey = 'ftown.workspace.invitation.v1';
const button = 'btn-accent inline-flex min-h-11 items-center justify-center px-4';
function feedback(error: unknown, gateway?: string): string {
  if (gateway && error instanceof TypeError) return 'Cannot reach the workspace computer. Connect to its Wi-Fi or VPN, allow local network access, and check that the gateway certificate is trusted.';
  if (error instanceof TypeError) return 'Cannot reach ftown on the computer this browser runs on. Start ftown there and allow local network access in your browser.';
  if (error instanceof Error && error.message === 'passkey_cancelled') return 'The passkey prompt was cancelled. You can try again.';
  return error instanceof Error ? error.message : 'Could not connect to the workspace.';
}

import { PasteInvitation } from './PasteInvitation';
import { PqWorkspace, pairStorageKey } from './PqWorkspace';
import { parseWorkspacePairingLink, type WorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import { loadDevice } from '@/lib/pq/device-store';
import { untilPartArrives } from '@/lib/pq/part-again';

export function WorkspaceConnect() {
  const [view, setView] = useState<'loading' | 'gateway' | 'device'>('loading');
  const [savedGateway, setSavedGateway] = useState(false);
  const incoming = useRef<string | null>(null);
  const [pair, setPair] = useState<WorkspacePairingLink | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    const left = new AbortController();
    const route = async () => {
      const fragment = incoming.current ??= window.location.hash;
      const key = pairStorageKey();
      // A standard workspace gateway is only opened through its own invitation or an explicit selection.
      if (/^#invite=[A-Za-z0-9_-]{1,4096}$/.test(fragment) || fragment.startsWith('#gateway=') || fragment === '#installed' ||
          (!fragment && location.search === '?gateway=1')) {
        sessionStorage.removeItem(key);
        history.replaceState(history.state, '', location.pathname + '?gateway=1' + fragment);
        setView('gateway');
        return;
      }
      if (fragment && !fragment.startsWith('#pair=')) {
        history.replaceState(history.state, '', location.pathname);
        throw new Error('This link cannot open a workspace. Request a new browser invitation from the computer that runs ftown.');
      }
      const raw = fragment || sessionStorage.getItem(key);
      if (raw) {
        if (fragment) history.replaceState(history.state, '', location.pathname + location.search);
        // An approved installation may still fetch its receipt after the invitation closes.
        const now = Date.now();
        const resuming = !fragment && sessionStorage.getItem(key) === raw;
        const link = parseWorkspacePairingLink(raw, location.origin, resuming ? now - 15 * 60_000 : now);
        if (link.expiresAt <= now) {
          const pending = (await untilPartArrives(() => loadDevice(link.workspaceId), left.signal))?.pending as import('@/lib/pq/pair-device').PendingPair | undefined;
          if (pending?.inviteId !== link.inviteId || !pending.verified) throw new Error('The workspace invitation has expired');
        }
        if (!live) return;
        sessionStorage.setItem(key, raw); setPair(link); setView('device'); return;
      }
      setSavedGateway(!!rememberedWorkspace() || !!sessionStorage.getItem(enrollmentKey) || !!sessionStorage.getItem(inviteKey));
      setView('device');
    };
    void route().catch(e => {
      if (left.signal.aborted) return;
      // The invitation is still good: it continues after a reload.
      if (e instanceof StorageSilentError) { if (live) { startGuard()?.note('storage', e); startGuard()?.recover('storage'); } return; }
      sessionStorage.removeItem(pairStorageKey());
      if (live) setError(e.message);
    });
    return () => { live = false; left.abort(); };
  }, []);
  if (error) return <main className="space-y-4 p-6"><p role="alert">{error}</p>
    <button className={button} onClick={() => location.replace(location.pathname)}>Return to workspaces</button></main>;
  if (view === 'loading') return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] px-4 py-8"><Opening>Opening workspace…</Opening></main>;
  const openPair = (fragment: string) => {
    const link = parseWorkspacePairingLink(fragment, location.origin);
    history.replaceState(history.state, '', location.pathname);
    sessionStorage.setItem(pairStorageKey(), fragment); setPair(link); setView('device');
  };
  return view === 'device' ? <PqWorkspace key={pair?.inviteId} invitation={pair} onInvitation={openPair} savedGateway={savedGateway} /> : <PrivateWorkspaceConnect onInvitation={openPair} />;
}

function PrivateWorkspaceConnect({ onInvitation }: { onInvitation: (fragment: string) => void }) {
  const [invite, setInvite] = useState<WorkspaceBrowserInvitation | null>(null);
  const [device, setDevice] = useState<WorkspaceBrowserDevice | null>(null);
  const [label, setLabel] = useState('This browser');
  const [attempt, setAttempt] = useState<WorkspaceEnrollment | null>(null);
  const [checking, setChecking] = useState(false);
  const [until, setUntil] = useState(0);
  const [prepared, setPrepared] = useState(false);
  const [selection, setSelection] = useState<WorkspaceBrowserUnlock | null>(null);
  const [retry, setRetry] = useState(0);
  const [offline, setOffline] = useState<'off' | 'saving' | 'on'>('off');
  const [strict, setStrict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const loaded = useRef(false);
  const router = useRouter();
  const lock = useCallback(() => { setSelection(null); setUntil(0); }, []);
  const openBookmark = useCallback((fragment: string) => {
    router.replace(window.location.pathname + '?gateway=1', { scroll: false });
    const enrolled = rememberedWorkspace();
    if (!enrolled) throw new Error('Enroll this browser before importing a workspace gateway.');
    setDevice(importWorkspaceGateway(enrolled, parseWorkspaceBrowserBookmark(fragment)));
    setError('');
  }, [router]);

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    try {
      const incoming = window.location.hash;
      if (incoming.startsWith('#gateway=')) {
        openBookmark(incoming);
        return;
      }
      const old = JSON.parse(sessionStorage.getItem(enrollmentKey) ?? 'null') as WorkspaceEnrollment | null;
      if (!incoming && old && old.invite.origin === window.location.origin && (old.invite.expiresAt > Date.now() || old.proof)) {
        setInvite(old.invite); setAttempt(old); setLabel(old.label); setChecking(!!old.proof); return;
      }
      const fragment = incoming || sessionStorage.getItem(inviteKey);
      if (fragment) {
        if (incoming) router.replace(window.location.pathname + '?gateway=1', { scroll: false });
        if (fragment === '#installed') { sessionStorage.removeItem(inviteKey); setStrict(true); return; }
        const value = parseWorkspaceBrowserLink(fragment, window.location.origin);
        sessionStorage.setItem(inviteKey, fragment);
        if (old?.invite.inviteId === value.inviteId && old.invite.secret === value.secret) {
          setAttempt(old); setLabel(old.label); setChecking(!!old.proof);
        } else { sessionStorage.removeItem(enrollmentKey); }
        setInvite(value); return;
      }
      setDevice(rememberedWorkspace());
    } catch (failure) {
      try { sessionStorage.removeItem(inviteKey); } catch { /* Storage can be disabled on this device. */ }
      setDevice(rememberedWorkspace()); setError(feedback(failure));
    }
  }, [openBookmark, router]);

  useEffect(() => {
    const onHashChange = () => {
      if (!device || busy || until || !window.location.hash.startsWith('#gateway=')) return;
      try { openBookmark(window.location.hash); } catch (failure) { setError(feedback(failure)); }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [busy, device, openBookmark, until]);

  useEffect(() => {
    if (!checking || !attempt) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const accepted = await checkWorkspaceApproval(attempt, controller.signal);
        if (controller.signal.aborted) return;
        if (accepted) { sessionStorage.removeItem(inviteKey); setDevice(accepted); setInvite(null); setAttempt(null); setChecking(false); }
        else timer = setTimeout(() => { void poll(); }, 2500);
      } catch (failure) {
        if (!controller.signal.aborted) { setError(feedback(failure, attempt.invite.gatewayOrigin)); setChecking(false); }
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [attempt, checking]);

  // Keep WebAuthn ceremonies on button gestures, including after a phone wakes up.
  useEffect(() => {
    if ((!invite && !device) || until) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setPrepared(false); setSelection(null);
    const prepare = async () => {
      try {
        if (invite) await checkBrowserPolicy(invite, controller.signal);
        else if (device) {
          const next = await getWorkspaceUnlockChallenge(device, controller.signal);
          if (controller.signal.aborted) return;
          setSelection(next);
          timer = setTimeout(() => { setSelection(null); setPrepared(false); }, 110_000);
        }
        if (!controller.signal.aborted) setPrepared(true);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof Error && failure.message === 'strict') setStrict(true);
        else setError(feedback(failure, (invite ?? device)?.gatewayOrigin));
      }
    };
    void prepare();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [invite, device, until, retry]);

  useEffect(() => {
    if (!device || !offlineShellEnabled()) return;
    setOffline('on');
    // When the host is reachable, also prepare the current build for the next offline visit.
    void enableWorkspaceShell().catch(() => {});
  }, [device]);

  async function saveOffline() {
    setError(''); setOffline('saving');
    try { await enableWorkspaceShell(); setOffline('on'); }
    catch (failure) { setOffline('off'); setError(feedback(failure)); }
  }

  function persist(next: WorkspaceEnrollment) {
    sessionStorage.setItem(enrollmentKey, JSON.stringify(next));
    setAttempt(next);
  }

  async function join() {
    if (!invite || busy) return;
    setBusy(true); setError('');
    try {
      if (attempt?.pending) {
        await submitWorkspaceEnrollment(attempt, persist);
        setChecking(true);
      } else {
        const candidate = attempt ?? await createWorkspaceCredential(invite, label.trim());
        persist(candidate);
        persist(await beginBrowserEnrollment(candidate));
      }
    } catch (failure) {
      if (failure instanceof Error && failure.message === 'strict') setStrict(true);
      else setError(feedback(failure, invite.gatewayOrigin));
    } finally { setBusy(false); }
  }
  async function unlock() {
    if (!device || !selection || busy) return;
    setBusy(true); setError('');
    try {
      const unlocked = await unlockWorkspace(device, selection);
      setDevice(unlocked.device); setUntil(unlocked.until); setExpired(false);
    }
    catch (failure) {
      if (failure instanceof Error && failure.message === 'strict') setStrict(true);
      else { setError(feedback(failure, selection.peer.gatewayOrigin)); setRetry(value => value + 1); }
    } finally { setBusy(false); }
  }
  useEffect(() => {
    if (!until) return;
    let timer: ReturnType<typeof setTimeout>;
    const relock = () => {
      clearTimeout(timer);
      if (Date.now() >= until) { lock(); setExpired(true); }
      // The clock may have been set back since the timer was set.
      else timer = setTimeout(relock, until - Date.now());
    };
    timer = setTimeout(relock, Math.max(0, until - Date.now()));
    document.addEventListener('visibilitychange', relock);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', relock); };
  }, [until, lock]);
  if (until > Date.now() && selection) return <LocalDashboard workspacePeer={selection.peer} onWorkspaceDisconnect={lock} />;
  return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] px-4 py-8">
    <section className="w-full max-w-md space-y-5 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
      <h1 className="text-xl font-semibold">{strict ? 'Open the installed FTown client' : device ? 'Unlock your workspace' : 'Connect to a workspace'}</h1>
      {error && <p role="alert" className="text-sm text-[var(--status-error)]">{error}</p>}
      {strict ? <>
        <p>On the enrollment computer, run <code>ftown dashboard</code> and open the private browser link it prints.</p>
        <p>On another computer, enroll the installed client first, then launch its dashboard.</p>
        <code className="block rounded border border-[var(--border-muted)] bg-[var(--bg-base)] p-3">ftown client dashboard</code>
      </> : device ? <>
        {expired && <p role="status">Your workspace unlock expired. Confirm your passkey to resume.</p>}
        <p>Use the passkey for <strong>{device.label}</strong>{selection ? ` to connect to ${selection.peer.gatewayOrigin ? new URL(selection.peer.gatewayOrigin).host : 'ftown on this computer'}` : ' to connect to your workspace'}.</p>
        <button className={button} disabled={busy || !selection} onClick={() => void unlock()}>{busy ? 'Unlocking…' : 'Unlock with passkey'}</button>
        {error && !busy && !selection && <button className="btn-ghost min-h-11" onClick={() => { setError(''); setRetry(value => value + 1); }}>Check gateways again</button>}
        <div className="border-t border-[var(--border-muted)] pt-4">
          {offline === 'on' ? <>
            <p className="text-sm text-[var(--text-muted)]" role="status">Saved for offline use. Bookmark this page to reopen it while the computer is reachable.</p>
            <button className="btn-ghost mt-2 min-h-11" onClick={() => { void removeWorkspaceShell().then(() => setOffline('off')).catch(failure => setError(feedback(failure))); }}>Remove offline copy</button>
          </>
            : <button className="btn-ghost min-h-11" disabled={offline === 'saving'} onClick={() => void saveOffline()}>{offline === 'saving' ? 'Saving workspace…' : 'Save for offline use'}</button>}
        </div>
      </> : invite ? <>
        {checking && attempt?.pending ? <>
          <p>Compare this code with the request on the enrollment computer. Approve it there if the device and code match.</p>
          <output aria-label="Confirmation code" className="block font-mono text-2xl tracking-widest">{attempt.pending.comparison}</output>
          <p role="status" className="text-sm text-[var(--text-muted)]">Waiting for approval on the computer…</p>
        </> : <form className="space-y-4" onSubmit={event => { event.preventDefault(); void join(); }}>
          <p className="text-sm">Create a passkey to connect this browser to {invite.gatewayOrigin ? new URL(invite.gatewayOrigin).host : 'ftown on this computer'}.</p>
          <label className="block text-sm">Browser name<input value={label} onChange={event => setLabel(event.target.value)}
            disabled={busy || !!attempt} required maxLength={100} autoComplete="off"
            className="mt-1 min-h-11 w-full rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-3" /></label>
          <button className={button} disabled={busy || !label.trim() || !prepared}>{busy ? 'Connecting…' : attempt?.pending ? 'Confirm with passkey' : attempt ? 'Resume enrollment' : 'Create passkey'}</button>
        </form>}
        <button className="btn-ghost inline-flex min-h-11 items-center" disabled={busy} onClick={() => {
          sessionStorage.removeItem(enrollmentKey); sessionStorage.removeItem(inviteKey); setChecking(false); setInvite(null); setAttempt(null); setDevice(rememberedWorkspace()); setError('');
        }}>Close invitation</button>
      </> : <>
        <p className="text-sm">Open the private invitation from your enrollment computer. To pair an installed app, paste the device invitation here.</p>
        <PasteInvitation open={onInvitation} />
        <button className="btn-ghost min-h-11" onClick={() => setStrict(true)}>Use the installed client</button>
      </>}
      {!strict && (device || invite) && !prepared && !checking && <button className="btn-ghost min-h-11" onClick={() => { setError(''); setRetry(value => value + 1); }}>Reconnect to the computer</button>}
    </section>
  </main>;
}
