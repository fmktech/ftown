import { createSecureContext, connect, TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import { PeerConnection, type DataChannel } from 'node-datachannel';
import { STUN_SERVERS } from '../direct-transport/contract.js';
import type { PeerPqIdentity } from '../peer-pq-identity.js';
import type { LinkDataChannel } from '../peer-link.js';
import { openPeerDataStream } from '../peer-tls-channel.js';
import { closeChannel, retainChannel, retainReceivedChannel } from '../webrtc-channels.js';
import { nativePeerCertificate, nativeTlsProfile, NativeWire } from './native-client-tls.js';

const channelName = 'ftown-remote-enrollment';
const enrollmentAlpn = 'ftown-native-enrollment/1';

function discard(channel: DataChannel): void {
  retainReceivedChannel(channel);
  closeChannel(channel);
}

/** The channel for a stream, held until its end is told. */
function held(channel: DataChannel): LinkDataChannel {
  return {
    sendMessage: message => channel.sendMessage(message),
    sendMessageBinary: message => channel.sendMessageBinary(message),
    bufferedAmount: () => channel.bufferedAmount(),
    isOpen: () => channel.isOpen(),
    close: () => closeChannel(channel),
    onOpen: cb => channel.onOpen(cb),
    onClosed: cb => retainChannel(channel, cb),
    onError: cb => channel.onError(cb),
    onMessage: cb => channel.onMessage(cb),
  };
}

export const noDirectPath = (publicIce?: boolean): string => publicIce
  ? 'No direct path. Use a private VPN or try again from another network.'
  : 'No direct path. Public ICE is disabled. Use a private VPN or opt in on both devices.';

/**
 * A path was found, and the connection ended before anything went over it. libdatachannel 0.24.6 does that to a few connections in
 * 10,000 (paullouisageneau/libdatachannel#1657 and #1672). To be removed with a node-datachannel that contains 0.24.9 or newer, together
 * with the new invitation in remote-enrollment.test.ts, which waits for exactly these words.
 */
export const CONNECTION_BROKE = 'The connection broke while it was being set up. Please invite again.';

type EnrollmentConnection = Pick<PeerConnection, 'onStateChange' | 'onIceStateChange' | 'onDataChannel' | 'createDataChannel' | 'localDescription'
  | 'onGatheringStateChange' | 'gatheringState' | 'setRemoteDescription' | 'state' | 'close'>;

export function remoteEnrollmentPeer(name: string, server: boolean, publicIce: boolean, signal: AbortSignal,
  connect: () => EnrollmentConnection = () => new PeerConnection(channelName + '-' + name, { iceServers: publicIce ? [...STUN_SERVERS] : [] })) {
  signal.throwIfAborted();
  const pc = connect();
  let pathFound = false;
  let dc: DataChannel | undefined;
  let carrier: Duplex | undefined;
  let abortGather: (() => void) | undefined;
  let abortOpen: (() => void) | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    abortGather?.();
    abortOpen?.();
    signal.removeEventListener('abort', close);
    carrier?.destroy();
    pc.close();
  };
  const channel = new Promise<Duplex>((resolve, reject) => {
    abortOpen = () => reject(new Error(pathFound && !closed ? CONNECTION_BROKE : noDirectPath(publicIce)));
    // The news that the channel ended can be told before the news of the path.
    const ended = () => setImmediate(() => abortOpen?.());
    const bind = (candidate: DataChannel) => {
      if (dc || candidate.getLabel() !== channelName) {
        discard(candidate);
        return;
      }
      dc = candidate;
      if (server) retainReceivedChannel(candidate); // the stream holds it as well, but this one also sees that it is closed already
      carrier = openPeerDataStream(held(candidate), wire => {
        abortOpen = undefined;
        resolve(wire);
      });
      carrier.on('error', ended);
      carrier.once('close', ended);
    };
    // Before the listener for the end: when both wait for this thread, the first one is told first, and the library drops the rest with the end.
    pc.onIceStateChange(state => { if (state === 'connected' || state === 'completed') pathFound = true; });
    pc.onStateChange(state => {
      if (state !== 'failed' && state !== 'closed') return;
      ended();
      carrier?.destroy();
    });
    if (server) pc.onDataChannel(bind);
    else pc.onDataChannel(discard);
    if (!server) {
      // Create the channel after registering the gathering callback below.
      queueMicrotask(() => {
        if (signal.aborted || !abortOpen) return;
        try { bind(pc.createDataChannel(channelName)); }
        catch (error) { reject(error); }
      });
    }
  });
  void channel.catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  function gather(type: 'offer' | 'answer'): Promise<string> {
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        abortGather = undefined;
        try {
          const description = pc.localDescription();
          if (description?.type !== type) throw new Error('No direct path. Unable to gather ICE candidates.');
          resolve(description.sdp);
        } catch (error) { reject(error); }
      };
      const timer = setTimeout(finish, 3_000);
      abortGather = () => {
        abortGather = undefined;
        clearTimeout(timer);
        reject(new Error('Remote enrollment ended before ICE completed'));
      };
      pc.onGatheringStateChange(state => {
        if (state === 'complete' && abortGather) finish();
      });
      if (pc.gatheringState() === 'complete') finish();
    });
  }
  /** Applies the answer. The library throws when the connection broke meanwhile; its end is then told by `channel`. */
  function accept(sdp: string): void {
    try { pc.setRemoteDescription(sdp, 'answer'); }
    catch (error) { if (!['failed', 'closed'].includes(pc.state())) throw error; }
  }
  return { pc, channel, gather, accept, close };
}

export async function openRemoteEnrollmentTls(
  stream: Duplex, local: PeerPqIdentity, pin: string, server: boolean, signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (stream.destroyed) throw new Error('Remote enrollment peer closed before TLS');
  const secureContext = createSecureContext({ ...nativeTlsProfile, cert: local.cert, key: local.key });
  const options = { secureContext, ALPNProtocols: [enrollmentAlpn], rejectUnauthorized: false };
  const socket = server
    ? new TLSSocket(stream, { ...options, isServer: true, requestCert: true })
    : connect({ ...options, socket: stream });
  const abort = () => socket.destroy(new Error('Remote enrollment ended'));
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  signal.addEventListener('abort', abort, { once: true });
  socket.once('close', () => {
    signal.removeEventListener('abort', abort);
    stream.destroy();
  });
  socket.on('error', () => socket.destroy());
  stream.on('error', () => socket.destroy());
  stream.once('close', () => socket.destroy());
  try {
    const cert = await new Promise<ReturnType<typeof nativePeerCertificate>>((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new Error('Remote enrollment TLS timed out')), 5_000);
      socket.once('close', () => {
        clearTimeout(timer);
        reject(new Error('Remote enrollment failed pinned TLS verification'));
      });
      socket.once(server ? 'secure' : 'secureConnect', () => {
        clearTimeout(timer);
        try {
          const peer = nativePeerCertificate(socket, enrollmentAlpn);
          if (peer.fingerprint256 !== pin) throw new Error('Remote enrollment certificate pin mismatch');
          resolve(peer);
        } catch (error) { reject(error); }
      });
    });
    // The applicant polls over this socket during approval. A silent carrier
    // or an incomplete receipt must release both processes on its own.
    socket.setTimeout(10_000, () => socket.destroy(new Error('Remote enrollment peer stopped responding')));
    return { wire: new NativeWire(socket), cert, closed, close: () => socket.destroy() };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
