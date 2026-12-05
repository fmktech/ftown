import { fromBase64Url, fromHex } from '../../../../bridge/src/workspace/pq/bytes';
import { mlDsa87Spki, type WorkspaceMember, type WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';
import type { WorkspacePairingLink } from '../../../../bridge/src/workspace/pq/pairing-link';
import { RelayAuthorizationError, RelayClient } from '../../../../bridge/src/workspace/pq/relay-client';
import { inviteRelayId, inviteRelaySecret, relayAddress } from '../../../../bridge/src/workspace/pq/relay-identity';
import { RelayStreamMux, relayCarrier } from '../../../../bridge/src/workspace/pq/relay-stream';
import { connectBrowserSession, connectPairingSession } from '../../../../bridge/src/workspace/pq/session-client';
import { acceptRosterUpdate, loadRoster, saveWorkspaceUnlock } from './ledger-store';
import { deviceSigner } from './device-signer';
import type { StoredDevice } from './device-store';
import { loadPageWasm, type FtownTls } from './wasm';

async function openRelay(wasm: FtownTls, workspaceId: string, namespace: string, id: string, secret: string, target: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const peer = relayAddress(wasm, workspaceId, target);
  let mux: RelayStreamMux | undefined;
  let connected = false;
  const relay = new RelayClient({ brokerOrigin: location.origin, fetch: (input, init) => fetch(input, init), peers: [peer],
    identity: { namespace, peer: relayAddress(wasm, workspaceId, id), secret }, onState(state) {
      if (state === 'connected') connected = true;
      if (connected && state !== 'connected') mux?.disconnect();
    } });
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    signal.removeEventListener('abort', close);
    const timeout = setTimeout(() => relay.close(), 2000);
    closing = Promise.resolve(mux?.close()).finally(() => { clearTimeout(timeout); relay.close(); });
    return closing;
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    const [ch] = await relay.connect();
    mux = new RelayStreamMux({ publish: frame => ch.publish(frame) });
    ch.onPublication(data => mux!.receive(data));
    await ch.ready(10_000);
    signal.throwIfAborted();
    const carrier = relayCarrier(await mux.openWhenReady());
    return { carrier, close };
  } catch (error) { close(); throw error; }
}

export async function openPair(invite: WorkspacePairingLink, signal: AbortSignal) {
  const wasm = await loadPageWasm();
  const dial = () => openRelay(wasm, invite.workspaceId, invite.namespace, inviteRelayId(invite.inviteId),
    inviteRelaySecret(wasm, invite.secret), invite.writerId, signal);
  let link: Awaited<ReturnType<typeof dial>>;
  for (let attempt = 0; ; attempt++) {
    try { link = await dial(); break; }
    catch (error) {
      // A freshly issued invitation may reach the browser before the writer publishes its grant.
      if (!(error instanceof RelayAuthorizationError) || error.status !== 401 || attempt >= 3 || Date.now() >= invite.expiresAt) throw error;
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const done = () => { signal.removeEventListener('abort', cancel); resolve(); };
        const timer = setTimeout(done, 750 * 2 ** attempt);
        const cancel = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
  }
  try {
    const session = await connectPairingSession({ tls: wasm, carrier: link.carrier, workspaceId: invite.workspaceId,
      inviteId: invite.inviteId, writer: { memberId: invite.writerId, spkiSha256: fromBase64Url(invite.writerKeyDigest, 32) } });
    return { session, close() { session.close(); return link.close(); } };
  } catch (error) { link.close(); throw error; }
}

export async function openDeviceSession(device: StoredDevice, target: WorkspaceMember, signal: AbortSignal) {
  const wasm = await loadPageWasm();
  const { workspaceId } = device;
  const roster = await loadRoster(workspaceId, wasm);
  if (!roster?.rendezvousNamespace || !device.account) throw new Error('Workspace enrollment unavailable');
  function checked(state: WorkspaceSnapshot) {
    const member = state.members.find(m => m.id === device.endpoint.endpoint.id && m.role === 'pq-browser');
    const bridge = state.members.find(m => m.role === 'bridge' && m.id === target.id);
    if (state.browserDevices?.origin !== location.origin || member?.publicKey !== device.publicKey ||
        member.account !== device.account!.id || !bridge?.certFingerprint || bridge.publicKey !== target.publicKey ||
        bridge.certFingerprint !== target.certFingerprint || bridge.endpoint.publicKey !== target.endpoint.publicKey)
      throw new Error('This workspace enrollment is no longer active');
    return bridge;
  }
  const bridge = checked(roster);
  const authenticate = (carrier: ByteCarrier) => connectBrowserSession({ tls: wasm, hooks: wasm, carrier, workspaceId,
    bridge: { memberId: bridge.id, spki: mlDsa87Spki(bridge.publicKey), certSha256: fromHex(bridge.certFingerprint!.replaceAll(':', '').toLowerCase()) },
    device: { ...deviceSigner(device, wasm), accountId: device.account!.id }, view: roster });
  const link = await openRelay(wasm, workspaceId, roster.rendezvousNamespace, device.endpoint.endpoint.id, device.relaySecret, bridge.id, signal);
  try {
    const session = await authenticate(link.carrier);
    const { snapshot, unlockReceipt } = await acceptRosterUpdate(workspaceId, await session.fetchRoster(), wasm);
    checked(snapshot);
    if (snapshot.leaseUntil <= Date.now() || session.view.head !== snapshot.head) throw new Error('This bridge needs a current workspace roster');
    signal.throwIfAborted();
    if (!session.unlockState.unlocked && unlockReceipt?.body.member === device.endpoint.endpoint.id &&
        unlockReceipt.body.account === device.account.id) await session.resumeUnlock(unlockReceipt);
    const unlock: typeof session.unlock = async assert => {
      const result = await session.unlock(assert);
      if (result.unlocked && result.receipt && result.receipt.body.issuer === bridge.id) {
        // This connection is already unlocked if persistent browser storage is full.
        await saveWorkspaceUnlock(device, result.receipt, snapshot).catch(() => {});
      }
      return result;
    };
    return { session, snapshot, authenticate, unlock, close() { session.close(); return link.close(); } };
  } catch (error) { link.close(); throw error; }
}

export type DeviceConnection = Awaited<ReturnType<typeof openDeviceSession>>;
