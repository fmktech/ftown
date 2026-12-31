import { ConnectionProblem } from './connection-problem';
import { fromBase64Url, fromHex } from '../../../../bridge/src/workspace/pq/bytes';
import { mlDsa87Spki, type WorkspaceMember, type WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';
import type { WorkspacePairingLink } from '../../../../bridge/src/workspace/pq/pairing-link';
import { BrokerCooldownError } from '../../../../bridge/src/workspace/pq/broker-gate';
import { RelayAuthorizationError, RelayClient, RelayUnavailableError } from '../../../../bridge/src/workspace/pq/relay-client';
import { inviteRelayId, inviteRelaySecret, relayAddress } from '../../../../bridge/src/workspace/pq/relay-identity';
import { RelayStreamMux, relayCarrier } from '../../../../bridge/src/workspace/pq/relay-stream';
import { beginTls, connectBrowserSession, connectPairingSession, type BegunTls } from '../../../../bridge/src/workspace/pq/session-client';
import { acceptRosterUpdate, acceptStoredRoster, loadRoster, RosterQuarantinedError, saveWorkspaceUnlock } from './ledger-store';
import { deviceSigner } from './device-signer';
import { earlySocket } from './early-socket';
import { firstSession, type Way } from './first-session';
import { dialLocal, localWay, noteLocalTry } from './local-dial';
import type { StoredDevice } from './device-store';
import { turnedAway } from './open-tabs';
import { askWeb, suspectOutage, webSilent } from './web-reach';
import { loadPageWasm, type FtownTls } from './wasm';

async function openRelay(wasm: FtownTls, workspaceId: string, namespace: string, id: string, secret: string, target: string, signal: AbortSignal,
  dialEarly?: typeof earlySocket, late?: () => void, begin?: () => BegunTls, first?: () => boolean) {
  signal.throwIfAborted();
  const peer = relayAddress(wasm, workspaceId, target);
  let mux: RelayStreamMux | undefined;
  let connected = false, begun: BegunTls | undefined;
  const early = dialEarly?.();
  const relay = new RelayClient({ brokerOrigin: location.origin, fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }), peers: [peer],
    identity: { namespace, peer: relayAddress(wasm, workspaceId, id), secret }, first, onState(state) {
      if (state === 'connected') connected = true;
      if (connected && state !== 'connected') mux?.disconnect();
    } });
  let closing: Promise<void> | undefined;
  // A document reload can drop the WebSocket without a relay leave notification.
  // Publish the close frames while the departing document still owns its socket.
  const pageHidden = (event: PageTransitionEvent) => {
    if (!event.persisted) void close();
  };
  let slow: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (closing) return closing;
    clearTimeout(slow); // an early socket stays for the next try, which is all the closer to it
    window.removeEventListener('pagehide', pageHidden);
    signal.removeEventListener('abort', close);
    const timeout = setTimeout(() => relay.close(), 2000);
    closing = Promise.resolve(mux?.close()).finally(() => { clearTimeout(timeout); relay.close(); });
    return closing;
  };
  window.addEventListener('pagehide', pageHidden);
  signal.addEventListener('abort', close, { once: true });
  // Permission and socket may take longer over a far line. Meanwhile the other ways need not wait for this one.
  slow = setTimeout(() => late?.(), 10_000);
  try {
    const [ch] = await relay.connect().catch(error => {
      // No answer at all, or a pause because of that. An answer with an error is one.
      if (!signal.aborted && (error instanceof BrokerCooldownError || error instanceof TypeError || (error as Error)?.name === 'TimeoutError')) suspectOutage();
      throw error;
    });
    mux = new RelayStreamMux({ publish: frame => ch.publish(frame) });
    // This mux only dials. A second tab or a roster probe can open another
    // stream on the same channel; only the bridge answers those opens.
    let heardAt = Date.now();
    ch.onPublication(data => {
      heardAt = Date.now();
      if (typeof data === 'object' && data !== null && 'd' in data && data.d === 1) mux!.receive(data);
      else mux!.receiveEcho(data);
    });
    await relay.connected();
    await ch.ready(10_000);
    clearTimeout(slow); early?.drop();
    signal.throwIfAborted();
    begun = begin?.();
    const carrier = relayCarrier(await mux.openWhenReady(begun?.first));
    return { carrier, begun, close, heardAt: () => heardAt };
  } catch (error) { begun?.end(); close(); throw error; }
}

/** The server takes changes of invitations again after at most a minute, so a new one is known by then. */
export const INVITATION_WAIT_MS = 75_000;

async function dialWhileGrantPublishes<T>(dial: () => Promise<T>, signal: AbortSignal, expiresAt = Infinity, onWaiting?: (waiting: boolean) => void): Promise<T> {
  const started = performance.now();
  const finished = (attempt: number) => onWaiting ? performance.now() - started >= INVITATION_WAIT_MS : attempt >= 3;
  for (let attempt = 0; ; attempt++) {
    try { const link = await dial(); onWaiting?.(false); return link; }
    catch (error) {
      // The writer publishes relay grants asynchronously after issuing or approving an invitation.
      const unknown = error instanceof RelayAuthorizationError && error.status === 401;
      // While someone waits, a server that takes no requests for a moment is no reason to give up. A pause asks it nothing.
      const paused = !!onWaiting && (error instanceof RelayUnavailableError || error instanceof BrokerCooldownError);
      if (!(unknown || paused) || finished(attempt) || Date.now() >= expiresAt) throw error;
      signal.throwIfAborted();
      onWaiting?.(true);
      await new Promise<void>((resolve, reject) => {
        const done = () => { signal.removeEventListener('abort', cancel); resolve(); };
        const timer = setTimeout(done, Math.min(5_000, 750 * 2 ** attempt));
        const cancel = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
  }
}

const INVITATION_UNKNOWN = 'The server does not know this invitation. It may have been used, cancelled or expired, or the computer that created it is offline. Check that computer, then try again or create a new invitation.';

/** `onWaiting`: someone looks at the screen and is told, so wait until the server must know a new invitation. */
export async function openPair(invite: WorkspacePairingLink, signal: AbortSignal, onWaiting?: (waiting: boolean) => void) {
  const wasm = await loadPageWasm();
  const link = await dialWhileGrantPublishes(
    () => openRelay(wasm, invite.workspaceId, invite.namespace, inviteRelayId(invite.inviteId),
      inviteRelaySecret(wasm, invite.secret), invite.writerId, signal),
    signal, invite.expiresAt, onWaiting).catch(error => {
    if (error instanceof RelayAuthorizationError && error.status === 401) throw new ConnectionProblem(INVITATION_UNKNOWN);
    throw error;
  });
  try {
    const session = await connectPairingSession({ tls: wasm, carrier: link.carrier, workspaceId: invite.workspaceId,
      inviteId: invite.inviteId, writer: { memberId: invite.writerId, spkiSha256: fromBase64Url(invite.writerKeyDigest, 32) } });
    return { session, close() { session.close(); return link.close(); } };
  } catch (error) { link.close(); throw error; }
}

class InactiveWorkspaceDevice extends Error { name = 'InactiveWorkspaceDevice'; }

type RosterPlace = Pick<WorkspaceSnapshot, 'generation' | 'revision' | 'head'>;
const reaches = (roster: RosterPlace, place: RosterPlace) => roster.generation > place.generation || (roster.generation === place.generation &&
  (roster.revision > place.revision || (roster.revision === place.revision && roster.head === place.head)));
/** Newer rosters the writer has named and this page has not loaded yet. They are loaded before any computer is opened. */
const awaited = new Map<string, RosterPlace>();
export const rosterAwaited = (workspaceId: string) => awaited.has(workspaceId);
/** For every accepted roster, however it came. */
export function rosterArrived(roster: WorkspaceSnapshot): void {
  const wanted = awaited.get(roster.workspaceId);
  if (wanted && reaches(roster, wanted)) awaited.delete(roster.workspaceId);
}

/** A stored roster whose lease ends sooner than this is fetched again before anything is opened with it. */
export const LEASE_LEFT_MS = 10 * 60_000;

/**
 * The local way waits this long for the relay, or until that has failed. With internet everything stays as it is, the relay as the reserve
 * of a direct connection included, and the computer is not even asked.
 */
export const RELAY_HEAD_START_MS = 1_500;
/** After a local connection that was refused, broke or did not last, the relay is tried to its end first, for this long.
 *  Not while there is no internet: then there is no relay to wait for. */
export const RELAY_FIRST_MS = 60_000;
const LASTING_MS = 30_000;
const localFailedAt = new Map<string, number>();
function headStart(bridgeId: string, failed: Promise<void>, signal: AbortSignal): Promise<void> {
  const relayFirst = !webSilent() && Date.now() - (localFailedAt.get(bridgeId) ?? -Infinity) < RELAY_FIRST_MS;
  return new Promise((resolve, reject) => {
    const timer = relayFirst ? undefined : setTimeout(resolve, RELAY_HEAD_START_MS);
    void failed.then(resolve);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

/** `local`: only over the network that both are in, without a request to the server. `relay`: a direct connection stands, only its reserve is missing. */
export type Reach = 'any' | 'relay' | 'local';

/**
 * `renew`: the caller wants the newest lease as well. The greeting names the end of the lease the computer holds, so the
 * roster is downloaded only when that is later than the stored one. It decides about the download alone: what counts is the
 * signed lease in the roster. `soon`: a stored lease that lasts a while will do; the renewal can come later.
 */
async function verifiedDeviceLink(device: StoredDevice, target: WorkspaceMember, signal: AbortSignal,
  renew: false | 'now' | 'soon' = false, greeted?: () => void, reach: Reach = 'any', first?: () => boolean) {
  const wasm = await loadPageWasm();
  const { workspaceId } = device;
  const roster = await loadRoster(workspaceId, wasm);
  if (!roster?.rendezvousNamespace || !device.account) throw new ConnectionProblem('Workspace enrollment unavailable');
  function checked(state: WorkspaceSnapshot) {
    const member = state.members.find(m => m.id === device.endpoint.endpoint.id && m.role === 'pq-browser');
    const bridge = state.members.find(m => m.role === 'bridge' && m.id === target.id);
    if (state.browserDevices?.origin !== location.origin || member?.publicKey !== device.publicKey ||
        member.account !== device.account!.id) throw new InactiveWorkspaceDevice('This workspace enrollment is no longer active');
    if (!bridge?.certFingerprint || bridge.publicKey !== target.publicKey ||
        bridge.certFingerprint !== target.certFingerprint || bridge.endpoint.publicKey !== target.endpoint.publicKey)
      throw new ConnectionProblem('The enrollment of the selected computer is no longer active');
    return bridge;
  }
  const bridge = checked(roster);
  const signer = deviceSigner(device, wasm);
  const pins = { spki: mlDsa87Spki(bridge.publicKey), certSha256: fromHex(bridge.certFingerprint!.replaceAll(':', '').toLowerCase()) };
  const authenticate = (carrier: ByteCarrier, claim?: () => Promise<void>, begun?: BegunTls) => connectBrowserSession({ tls: wasm, hooks: wasm, carrier, begun, workspaceId,
    bridge: { memberId: bridge.id, ...pins },
    device: { ...signer, accountId: device.account!.id, ...(claim && { sign: async (message: Uint8Array) => { await claim(); return signer.sign(message); } }) }, view: roster });
  const namespace = roster.rendezvousNamespace;
  let relayFailed = () => {};
  const noRelay = new Promise<void>(resolve => { relayFailed = resolve; });
  const relay: Way = { ended: () => relayFailed(), open: attempt => dialWhileGrantPublishes(
    () => openRelay(wasm, workspaceId, namespace, device.endpoint.endpoint.id, device.relaySecret, bridge.id, attempt, earlySocket, relayFailed, () => beginTls(wasm, pins), first), attempt, roster.leaseUntil) };
  const near = reach === 'relay' ? null : localWay(bridge.id);
  if (!near && reach !== 'relay') noteLocalTry(bridge.id, 'no-address');
  let direct = false;
  const local: Way[] = near && typeof RTCPeerConnection !== 'undefined' ? [{
    async open(attempt) { if (reach !== 'local') await headStart(bridge.id, noRelay, attempt); const carrier = await dialLocal(near, attempt); return { carrier, close: () => carrier.close() }; },
    ended(how) { direct = how === 'connected'; if (direct) void askWeb(); if (how === 'refused') localFailedAt.set(bridge.id, Date.now()); noteLocalTry(bridge.id, how === 'not-opened' ? 'no-answer' : how); } }] : [];
  const { session, line: link } = await firstSession(ways(reach === 'local' ? local : [relay, ...local]), authenticate, signal);
  if (direct) {
    const since = Date.now();
    session.onClose(error => { if (error && !signal.aborted && Date.now() - since < LASTING_MS) localFailedAt.set(bridge.id, Date.now()); });
  }
  try {
    // The last word of the writer counts.
    if (bridge.id === roster.writerId) {
      if (reaches(roster, session.view)) awaited.delete(workspaceId); else awaited.set(workspaceId, session.view);
    }
    greeted?.();
    // The whole roster is large. On a weak line its download can take longer than the connection lasts.
    let accepted = await acceptStoredRoster(workspaceId, session.view, wasm);
    if (accepted && renew && session.view.leaseUntil > accepted.snapshot.leaseUntil &&
        (renew === 'now' || accepted.snapshot.leaseUntil < Date.now() + LEASE_LEFT_MS)) accepted = null;
    if (!accepted) {
      const bundle = await session.fetchRoster();
      signal.throwIfAborted();
      accepted = await acceptRosterUpdate(workspaceId, bundle, wasm);
    }
    const { snapshot, unlockReceipt, legacyUnlockReceipt } = accepted;
    checked(snapshot);
    if (snapshot.leaseUntil <= Date.now() || session.view.head !== snapshot.head) throw new ConnectionProblem('The selected computer needs a current workspace roster');
    rosterArrived(snapshot);
    if (rosterAwaited(workspaceId)) throw new ConnectionProblem('A newer list of your computers is still being loaded. Try again in a moment.');
    signal.throwIfAborted();
    const unlock: typeof session.unlock = async assert => {
      const result = await session.unlock(assert);
      if (result.unlocked && result.receipt && result.receipt.body.issuer === bridge.id) {
        // This connection is already unlocked if persistent browser storage is full.
        await saveWorkspaceUnlock(device, result.receipt, snapshot, result.legacyReceipt).catch(() => {});
      }
      return result;
    };
    /** `local`: over the network that both are in, without the relay. `lineHeardAt`: see `Line.heardAt`. */
    return { local: direct, lineHeardAt: link.heardAt, session, snapshot, authenticate, unlock, unlockReceipt, legacyUnlockReceipt, close() { session.close(); return link.close(); } };
  } catch (error) { session.close(); void link.close(); throw error; }
}

function ways(some: Way[]): [Way, ...Way[]] {
  if (!some.length) throw new ConnectionProblem('No address of this computer is known in this network');
  return some as [Way, ...Way[]];
}

/** Presents the unlock this installation already has. Nothing is asked of the person here. */
async function resumed(device: StoredDevice, link: Awaited<ReturnType<typeof verifiedDeviceLink>>) {
  try {
    const { unlockReceipt, legacyUnlockReceipt, ...connection } = link;
    const receipt = unlockReceipt ?? legacyUnlockReceipt;
    if (!link.session.unlockState.unlocked && receipt?.body.member === device.endpoint.endpoint.id &&
        receipt.body.account === device.account?.id) await link.session.resumeUnlock(receipt, legacyUnlockReceipt);
    return connection;
  } catch (error) { await link.close(); throw error; }
}

/** `first`: somebody looks at a terminal of this computer, so of several that connect it goes first. */
export async function openDeviceSession(device: StoredDevice, target: WorkspaceMember, signal: AbortSignal, reach: Reach = 'any', first?: () => boolean) {
  return resumed(device, await verifiedDeviceLink(device, target, signal, false, undefined, reach, first));
}

/** A session that is open already, for whoever goes on with it. Its controller ends it. */
export type OpenedSession = { bridgeId: string; connection: DeviceConnection; controller: AbortController };

/** Errors that mean this device can no longer use the workspace, as opposed to a transient outage. */
export const AUTHORITATIVE_ROSTER_ERRORS = new Set(['InactiveWorkspaceDevice', 'RosterQuarantinedError']);

/** A computer that has not greeted by then does not answer. A roster on its way after the greeting may take longer. */
const GREETING_MS = 12_000;

/**
 * Ask the writer first. If unavailable, replicas may know different revisions.
 * Resolves to false when there was a computer to ask and none answered, to 'refused' when at least one of those turned this page away.
 * `enter`: the first computer that answers is offered as an open session, so that nobody has to connect to it a second time.
 * `loading`: a newer roster has been named and is loaded first.
 * Whoever takes it returns true. Without a session the computer answered, but would not go on. The writer is asked first, as before.
 */
export async function refreshDeviceRoster(device: StoredDevice, signal: AbortSignal, publish: (view: WorkspaceSnapshot, respondingBridgeId: string) => void,
  enter?: (bridgeId: string, opened?: OpenedSession) => boolean, loading?: () => void, reach: Reach = 'any'): Promise<boolean | 'refused'> {
  const cached = await loadRoster(device.workspaceId, await loadPageWasm());
  if (!cached || signal.aborted) return true;
  const bridges = cached.members.filter(m => m.role === 'bridge' && m.rendezvousGrantDigest);
  bridges.sort((a, b) => Number(b.id === cached.writerId) - Number(a.id === cached.writerId));
  let answered = !bridges.length, refused = false;
  for (const bridge of bridges) {
    signal.throwIfAborted();
    const controller = new AbortController(), attempt = controller.signal;
    const end = () => controller.abort(signal.reason);
    signal.addEventListener('abort', end, { once: true });
    const silent = setTimeout(() => controller.abort(new DOMException('No greeting', 'TimeoutError')), GREETING_MS);
    try {
      const link = await verifiedDeviceLink(device, bridge, attempt, enter ? 'soon' : 'now', () => {
        clearTimeout(silent);
        if (rosterAwaited(device.workspaceId)) loading?.();
      }, reach);
      let taken = false;
      try {
        attempt.throwIfAborted();
        answered = true;
        publish(link.snapshot, bridge.id);
        if (enter) {
          const connection = await resumed(device, link).catch(() => undefined);
          attempt.throwIfAborted();
          // From here on the session lives as long as its new owner wants, not as long as this refresh.
          const entered = enter(bridge.id, connection && { bridgeId: bridge.id, connection, controller });
          taken = entered && !!connection;
          if (entered) enter = undefined;
        }
        if (bridge.id === link.snapshot.writerId) return true;
      } finally { if (!taken) await link.close(); }
    } catch (error) {
      if (error instanceof RosterQuarantinedError || error instanceof InactiveWorkspaceDevice || signal.aborted) throw error;
      if (turnedAway(error)) refused = true;
      // An offline or lagging replica does not invalidate the cached roster.
    } finally { clearTimeout(silent); signal.removeEventListener('abort', end); }
  }
  return answered || (refused && 'refused');
}

export type DeviceConnection = Awaited<ReturnType<typeof openDeviceSession>>;
