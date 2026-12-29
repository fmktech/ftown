'use client';

import { connectionProblem, ConnectionProblem } from '@/lib/pq/connection-problem';
import { connectedTabs, MANY_TABS, turnedAway } from '@/lib/pq/open-tabs';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../../bridge/src/workspace/pq/ledger-core';
import { toBase64Url } from '../../../../../bridge/src/workspace/pq/bytes';
import { Dashboard } from '@/components/Dashboard';
import { confirmWorkspacePasskey } from '@/lib/passkey';
import type { StoredDevice } from '@/lib/pq/device-store';
import { openDeviceSession, type DeviceConnection, type OpenedSession } from '@/lib/pq/workspace-connection';
import { useWebSilent } from '@/hooks/useWebSilent';
import { askWeb } from '@/lib/pq/web-reach';
import { nobodyNearbyText } from '@/lib/pq/local-dial';
import { WorkspaceDashboard, type WorkspaceComputer } from '@/lib/pq/workspace-dashboard';

import { ReloadButton, useVisibleSeconds } from '@/components/StartGuard';
import { startGuard } from '@/lib/start-guard';
import { InviteDevice } from './InviteDevice';

/** Promises only what is so: a computer whose address is not known drops out with the internet, and a known address says nothing about where this device is. */
function NoInternet({ computers }: { computers: readonly WorkspaceComputer[] }) {
  const near = computers.filter(computer => computer.nearby).map(computer => computer.label);
  const text = computers.every(computer => computer.nearby) ? 'No internet. Computers on this network stay reachable.'
    : near.length ? `No internet. Only these stay reachable, if they are on this network: ${near.join(', ')}.` : 'No internet. ftown does not know yet how to reach your computers over this network.';
  return <p role="status" className="shrink-0 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2 text-sm">{text}</p>;
}

/** Mounted while no computer is connected. The dashboard stays: something may be typed in it. */
function NoComputerAnswers({ computers }: { computers: readonly WorkspaceComputer[] }) {
  const silent = useWebSilent();
  useEffect(() => { const timer = setTimeout(() => void askWeb(), 5_000); return () => clearTimeout(timer); }, []);
  if (!useVisibleSeconds(20)) return null;
  return <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2">
    <p role="status" className="text-sm">{silent ? nobodyNearbyText(computers.map(computer => computer.localTry)) : 'No computer answers. ftown keeps trying.'}</p>
    <ReloadButton />
  </div>;
}

export function ConnectedWorkspace({ workspace, onDisconnect }: {
  workspace: WorkspaceDashboard;
  onDisconnect(): void;
}) {
  const computers = useSyncExternalStore(workspace.subscribe, workspace.snapshot, workspace.snapshot);
  const roster = useSyncExternalStore(workspace.subscribe, workspace.getRoster, workspace.getRoster);
  const silent = useWebSilent();
  const [member, setMember] = useState<WorkspaceMember | null>(null);
  useEffect(() => { startGuard()?.step('dashboard'); }, []);
  const connect = useCallback((id: string) => setMember(workspace.member(id) ?? null), [workspace]);
  const close = useCallback(() => setMember(null), []);
  const connected = useCallback(() => { close(); workspace.connectAvailable(); }, [close, workspace]);
  return <>
    <Dashboard client={workspace.client} transport={workspace.terminals} userId={workspace.device.workspaceId}
      connectionStatus={computers.some(computer => computer.online) ? 'connected' : 'connecting'}
      connectionError={null}
      token=""
      centrifugoUrl=""
      localMode onDisconnect={onDisconnect} leaveLabel="Return to computers"
      notice={!computers.some(computer => computer.online || computer.needsUnlock) ? <NoComputerAnswers computers={computers} /> : silent && computers.some(computer => computer.online) && <NoInternet computers={computers} />}
      workspaceComputers={computers} onConnectWorkspaceBridge={connect} onHurryComputer={workspace.hurry}
      workspaceRoster={roster} workspaceEndpointId={workspace.device.endpoint.endpoint.id} workspaceDeviceActions={<InviteDevice workspace={workspace} />} />
    {member && <BridgeConnectionDialog device={workspace.device} member={member} workspace={workspace}
      onConnected={connected} onCancel={close} />}
  </>;
}

type Attempt = { controller: AbortController; link?: DeviceConnection; attaching?: boolean };

export function BridgeConnectionDialog({ device, member, workspace, opened, onRoster, onConnected, onCancel }: {
  device: StoredDevice;
  member: WorkspaceMember;
  workspace?: WorkspaceDashboard;
  /** A session with this computer that is open already. It is used once; another try connects anew. */
  opened?: RefObject<OpenedSession | undefined>;
  onRoster?(roster: WorkspaceSnapshot): void;
  onConnected(workspace: WorkspaceDashboard): void;
  onCancel(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<Attempt | null>(null);
  const [link, setLink] = useState<DeviceConnection>();
  const [credential, setCredential] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [attemptNumber, setAttemptNumber] = useState(0);
  const credentials = link?.snapshot.accounts.find(account => account.id === device.account?.id)?.credentials ?? [];

  const attach = useCallback(async (attempt: Attempt, connection: DeviceConnection) => {
    attempt.attaching = true;
    const target = workspace ?? new WorkspaceDashboard(device, connection.snapshot);
    try {
      await target.attach(member, connection, attempt.controller);
      if (pending.current !== attempt) {
        if (!workspace) target.dispose();
        return;
      }
      pending.current = null; // The dashboard now owns the link and its controller.
      onConnected(target);
    } catch (cause) {
      if (!workspace) target.dispose();
      throw cause;
    }
  }, [device, member, workspace, onConnected]);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const held = opened?.current, ready = held?.bridgeId === member.id ? held : undefined;
    if (opened) opened.current = undefined;
    if (held && !ready) held.controller.abort(); // somebody has picked another computer meanwhile
    const attempt: Attempt = { controller: ready?.controller ?? new AbortController() };
    pending.current = attempt;
    setBusy(true); setError(''); setLink(undefined);
    const fail = (cause: unknown) => {
      if (pending.current !== attempt) return;
      pending.current = null;
      attempt.controller.abort();
      attempt.link?.close();
      const show = (text: string) => { setError(text); setLink(undefined); setBusy(false); };
      const otherwise = connectionProblem(cause, 'Could not connect to this computer. Try again.');
      if (!turnedAway(cause)) { show(otherwise); return; }
      // With a dashboard this tab counts among the connected ones itself.
      void connectedTabs(device.workspaceId).then(tabs => {
        if (!pending.current) show(tabs - (workspace ? 1 : 0) >= MANY_TABS ? 'ftown is open in too many tabs of this browser. Close one, then try again.' : otherwise);
      });
    };
    if (workspace && !workspace.reserveConnection(member, attempt.controller)) {
      onCancel();
      return;
    }
    void (ready ? Promise.resolve(ready.connection) : openDeviceSession(device, member, attempt.controller.signal)).then(async connection => {
      if (pending.current !== attempt) { connection.close(); return; }
      attempt.link = connection;
      workspace?.updateRoster(connection.snapshot);
      onRoster?.(connection.snapshot);
      const ended = () => {
        if (!attempt.attaching) fail(new ConnectionProblem('The connection to the selected computer ended.'));
      };
      connection.session.onClose(ended);
      connection.session.onLocked(ended);
      if (connection.session.unlockState.unlocked) { await attach(attempt, connection); return; }
      const options = connection.snapshot.accounts.find(account => account.id === device.account?.id)?.credentials ?? [];
      setCredential(options.find(option => device.account?.credentialIds.includes(option.credentialId))?.credentialId ?? options[0]?.credentialId ?? '');
      setLink(connection); setBusy(false);
    }).catch(fail);
    return () => {
      if (pending.current !== attempt) return;
      pending.current = null;
      attempt.controller.abort();
      attempt.link?.close();
    };
  }, [device, member, workspace, opened, onRoster, attach, attemptNumber, onCancel]);

  const unlock = async () => {
    const attempt = pending.current;
    if (!attempt || !link || busy) return;
    setBusy(true); setError('');
    try {
      await link.unlock(async challenge => ({ credentialId: credential, assertion: await confirmWorkspacePasskey({
        rpId: link.snapshot.browserDevices!.rpId, credentialId: credential, challenge: toBase64Url(challenge),
      }) }));
      if (pending.current === attempt) await attach(attempt, link);
    } catch (cause) {
      if (pending.current !== attempt) return;
      if (attempt.attaching) {
        pending.current = null;
        attempt.controller.abort();
        link.close(); setLink(undefined);
      }
      setError(connectionProblem(cause, 'Could not unlock this computer. Try again.'));
      setBusy(false);
    }
  };
  return <dialog ref={dialog} data-beside="" aria-labelledby="workspace-bridge-name" className="computers-dialog max-w-md p-5"
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h2 id="workspace-bridge-name" className="text-lg font-semibold">Connect to {member.label}</h2>
    {error && <p role="alert" className="my-3 text-sm text-[var(--status-error)]">{error}</p>}
    {busy && <p role="status" className="my-3 text-sm">Connecting…</p>}
    {link && credentials.length > 1 && <label className="my-3 flex flex-col gap-1">Passkey
      <select value={credential} disabled={busy} onChange={e => setCredential(e.target.value)}>
        {credentials.map(option => <option key={option.credentialId} value={option.credentialId}>{option.credentialId.slice(0, 12)}</option>)}
      </select>
    </label>}
    <div className="mt-4 flex justify-end gap-2">
      <button className="btn-ghost min-h-11" onClick={onCancel}>Cancel</button>
      {link && <button className="btn-accent min-h-11" disabled={busy} onClick={() => void unlock()}>
        Unlock with passkey
      </button>}
      {!link && !busy && <button className="btn-accent min-h-11" onClick={() => setAttemptNumber(n => n + 1)}>Retry</button>}
    </div>
  </dialog>;
}
