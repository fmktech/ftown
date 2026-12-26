'use client';

import { connectionProblem, ConnectionProblem } from '@/lib/pq/connection-problem';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { parseWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import { confirmWorkspacePasskey } from '@/lib/passkey';
import type { EnrollmentRequest } from '../../../../../bridge/src/workspace/pq/enrollment-rpc';
import type { WorkspaceDashboard } from '@/lib/pq/workspace-dashboard';

const invitation = z.object({ inviteId: z.uuid(), url: z.string(), expiresAt: z.number() });
const pending = z.object({ status: z.literal('ready'), requestId: z.string(), comparison: z.string().regex(/^[A-F0-9]{10}$/),
  head: z.string(), member: z.object({ id: z.string(), label: z.string(), account: z.string(), role: z.literal('pq-browser') }) });
const review = z.discriminatedUnion('status', [z.object({ status: z.literal('waiting') }), pending,
  z.object({ status: z.literal('approved'), memberId: z.string() })]);
const challenge = z.object({ challengeId: z.string(), challenge: z.string(), expiresAt: z.number(), credentialIds: z.array(z.string()).min(1) });
const message = (cause: unknown) => connectionProblem(cause, 'Could not reach the computer that manages this workspace. Try again.');

export function InviteDevice({ workspace }: { workspace: WorkspaceDashboard }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="btn-accent min-h-11 px-4" onClick={() => setOpen(true)}>Add device</button>
    {open && <DeviceInvitation workspace={workspace} close={() => setOpen(false)} />}
  </>;
}

function DeviceInvitation({ workspace, close }: { workspace: WorkspaceDashboard; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [invite, setInvite] = useState<z.infer<typeof invitation>>();
  const [image, setImage] = useState('');
  const [candidate, setCandidate] = useState<z.infer<typeof pending>>();
  const [proof, setProof] = useState<z.infer<typeof challenge>>();
  const [credential, setCredential] = useState('');
  const [approved, setApproved] = useState(false);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const controller = new AbortController();
    lifetime.current = controller;
    return () => { controller.abort(); element?.close(); };
  }, []);
  const rpc = useCallback((packet: EnrollmentRequest, signal?: AbortSignal) =>
    workspace.enrollment(packet, signal ?? lifetime.current!.signal), [workspace]);

  async function create() {
    setBusy(true); setError('');
    try {
      const created = invitation.parse(await rpc({ op: 'create' }));
      const url = new URL(created.url);
      const pair = parseWorkspacePairingLink(url.hash, location.origin);
      if (url.origin !== location.origin || url.pathname !== '/workspace/connect' || pair.workspaceId !== workspace.device.workspaceId ||
        pair.inviteId !== created.inviteId || pair.expiresAt !== created.expiresAt) throw new ConnectionProblem('The invitation does not match this workspace.');
      setInvite(created);
      const { default: qrcode } = await import('qrcode-generator');
      const qr = qrcode(0, 'M');
      qr.addData(created.url, 'Byte'); qr.make();
      setImage(qr.createDataURL(4, 16));
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    if (!invite || approved || expired) return;
    const timer = setTimeout(() => { setExpired(true); setImage(''); setProof(undefined); }, Math.max(0, invite.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [invite, approved, expired]);

  useEffect(() => {
    if (!invite || expired || approved) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const inviteId = invite.inviteId;
    async function check() {
      try {
        const result = review.parse(await rpc({ op: 'review', inviteId }, signal));
        signal.throwIfAborted();
        if (result.status === 'waiting') { timer = setTimeout(check, 2500); return; }
        if (result.status === 'approved') { setApproved(true); return; }
        if (result.member.account !== workspace.device.account?.id) throw new ConnectionProblem('This device requested another account.');
        setCandidate(result);
        const fresh = challenge.parse(await rpc({ op: 'challenge', inviteId, requestId: result.requestId, head: result.head, comparison: result.comparison }, signal));
        signal.throwIfAborted();
        setCredential(fresh.credentialIds.find(id => workspace.device.account?.credentialIds.includes(id)) ?? fresh.credentialIds[0]);
        setProof(fresh);
      } catch (cause) { if (!signal.aborted) setError(message(cause)); }
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [invite, expired, approved, refresh, workspace, rpc]);

  useEffect(() => {
    // The normal periodic roster refresh will also pick up the change if the writer reconnects.
    if (approved) void workspace.refreshRoster().catch(() => {});
  }, [approved, workspace]);

  const checkAgain = () => { setProof(undefined); setCandidate(undefined); setError(''); setRefresh(n => n + 1); };
  async function approve() {
    if (!proof || !invite || !candidate || !credential) return;
    if (Date.now() >= proof.expiresAt) { checkAgain(); return; }
    setBusy(true); setError('');
    try {
      const policy = workspace.getRoster().browserDevices;
      if (!policy || policy.origin !== location.origin) throw new ConnectionProblem('Workspace browser policy changed.');
      const assertion = await confirmWorkspacePasskey({ rpId: policy.rpId, credentialId: credential, challenge: proof.challenge });
      lifetime.current!.signal.throwIfAborted();
      const receipt = await rpc({ op: 'approve', inviteId: invite.inviteId, requestId: candidate.requestId, head: candidate.head,
        comparison: candidate.comparison, challengeId: proof.challengeId, credentialId: credential, assertion });
      if (z.object({ memberId: z.string() }).parse(receipt).memberId !== candidate.member.id) throw new ConnectionProblem('Could not confirm this device.');
      setApproved(true);
    } catch (cause) {
      setError(cause instanceof Error && cause.message === 'passkey_cancelled' ? 'Passkey confirmation cancelled.' : message(cause));
      setProof(undefined);
    } finally { setBusy(false); }
  }

  async function cancel() {
    if (!invite) return;
    setBusy(true); setError('');
    try { await rpc({ op: 'cancel', inviteId: invite.inviteId }); close(); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} aria-labelledby="invite-device-title" className="computers-dialog w-[min(95vw,28rem)] p-5"
    onCancel={event => { event.preventDefault(); if (!busy) { if (invite && !approved && !expired && !error) void cancel(); else close(); } }}>
    <h2 id="invite-device-title" className="mb-3 text-lg font-semibold">Add a device</h2>
    {approved ? <p role="status">Device approved. Finish opening the workspace on the new device.</p>
      : expired ? <p role="status">Invitation expired. Create a new invitation to try again.</p>
      : !invite ? <p>Create a private invitation for another browser or installed app on your workspace account.</p>
      : candidate ? <div className="space-y-2">
        <p>Compare this code with the one on <strong>{candidate.member.label}</strong>.</p>
        <output aria-label="Device confirmation code" className="block font-mono text-2xl">{candidate.comparison}</output>
        {proof && proof.credentialIds.length > 1 && <label>Passkey<select value={credential} onChange={event => setCredential(event.target.value)}>
          {proof.credentialIds.map(id => <option key={id} value={id}>{id.slice(0, 12)}…</option>)}</select></label>}
      </div> : <div className="space-y-3">
        <p>On your phone, open FTown, scan this code, and choose <strong>Use existing workspace passkey</strong>.</p>
        {image && <img alt="Device invitation QR code" src={image} className="mx-auto w-full max-w-72" style={{ imageRendering: 'pixelated' }} />}
        <label className="block text-sm">Private invitation link<input readOnly type="password" autoComplete="off" value={invite.url} onFocus={e => e.target.select()}
          className="block min-h-11 w-full rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-2" /></label>
        <button type="button" className="btn-ghost min-h-11" onClick={() => Promise.resolve().then(() => navigator.clipboard.writeText(invite.url))
          .then(() => setCopied(true)).catch(() => setError('Select and copy the invitation link.'))}>{copied ? 'Link copied' : 'Copy link'}</button>
        <p role="status" className="text-sm">Waiting for a device · Expires {new Date(invite.expiresAt).toLocaleTimeString()}</p>
      </div>}
    {error && <p className="my-2" role="alert">{error}</p>}
    {!invite && error.includes('invitation permission') && <div className="my-2 space-y-1 text-sm">
      <p>To authorize this browser, run this once on the writer:</p>
      <code className="block break-all select-all">ftown workspace browser-devices grant-enrollment {workspace.device.endpoint.endpoint.id}</code>
    </div>}
    <div className="mt-4 flex flex-wrap justify-end gap-2">
      {(!invite || approved || expired || error) && <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={close}>Close</button>}
      {invite && !approved && !expired && <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={() => void cancel()}>Cancel invitation</button>}
      {!invite && <button type="button" className="btn-accent min-h-11 px-4" disabled={busy} onClick={() => void create()}>Create invitation</button>}
      {invite && error && !approved && !expired && !proof && <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={checkAgain}>Check request</button>}
      {candidate && !expired && !approved && <button type="button" className="btn-accent min-h-11 px-4" disabled={!proof || busy} onClick={() => void approve()}>Codes match · Approve</button>}
    </div>
  </dialog>;
}
