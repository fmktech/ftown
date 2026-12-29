import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';
import type { BrowserSession } from '../../../../bridge/src/workspace/pq/session-client';
import { ADDRESSED_CHANNEL_ID, STUN_SERVERS } from '@ftown/protocol/direct-transport';

export interface DirectCarrier extends ByteCarrier {
  /** The browser hears nothing from the other end; the connection may still come back. Without a listener it is closed. */
  onInterrupted(listener: () => void): void;
  /** When something last arrived, by the clock. */
  readonly heardAt: number;
  /** How many bytes have left the queue of the browser. */
  readonly passed: number;
}

type Wait = (target: EventTarget, event: string, ready: () => boolean) => Promise<void>;

/** Non-trickle ICE. An unsupported or unreachable direct path leaves the relay session usable. */
export function openDirectCarrier(session: BrowserSession, signal: AbortSignal, hostOnly: boolean): Promise<DirectCarrier> {
  return carry(signal, { iceServers: hostOnly ? [] : [{ urls: STUN_SERVERS }] }, 'ftown-browser-session', { ordered: true }, hostOnly ? 5000 : 12_000, async (pc, wait) => {
    await wait(pc, 'icegatheringstatechange', () => pc.iceGatheringState === 'complete');
    const answer = await Promise.race([session.offerDirect(pc.localDescription!.sdp, hostOnly),
      wait(pc, 'connectionstatechange', () => false).then(() => '')]);
    if (answer.length > 20_000 || /(?:^|\n)\s*a=candidate:[^\r\n]*\btyp\s+relay\b/i.test(answer)) throw new Error('Invalid direct path');
    return answer;
  });
}

/** With no signaling: the computer's half of the exchange is written here, from what is known about it (see `localAnswer`). */
export function openLocalCarrier(signal: AbortSignal, answer: (offer: string) => Promise<string>): Promise<DirectCarrier> {
  // Negotiated in advance on both sides: the computer creates the same channel.
  return carry(signal, {}, '', { negotiated: true, id: ADDRESSED_CHANNEL_ID, ordered: true }, 5000, pc => answer(pc.localDescription!.sdp));
}

async function carry(signal: AbortSignal, config: RTCConfiguration, label: string, init: RTCDataChannelInit, openMs: number,
  answerTo: (pc: RTCPeerConnection, wait: Wait) => Promise<string>): Promise<DirectCarrier> {
  signal.throwIfAborted();
  const pc = new RTCPeerConnection(config);
  const channel = pc.createDataChannel(label, init);
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = 64 * 1024;
  const closed = new AbortController();
  const listeners: ((e?: Error) => void)[] = [];
  let data: ((bytes: Uint8Array) => void) | undefined;
  let interrupted: (() => void) | undefined, heardAt = Date.now(), written = 0;
  const close = () => {
    if (closed.signal.aborted) return;
    closed.abort(); signal.removeEventListener('abort', close);
    channel.close(); pc.close();
    for (const fn of listeners.splice(0)) fn();
  };
  signal.addEventListener('abort', close, { once: true });
  channel.onclose = close;
  channel.onerror = close;
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'disconnected' && interrupted) interrupted();
    else if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) close();
  };
  channel.onmessage = ev => {
    if (!data || !(ev.data instanceof ArrayBuffer) || ev.data.byteLength > 65536) close();
    else { heardAt = Date.now(); data(new Uint8Array(ev.data)); }
  };
  const timeout = setTimeout(close, openMs);
  function wait(target: EventTarget, event: string, ready: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const done = () => { target.removeEventListener(event, change); closed.signal.removeEventListener('abort', failed); };
      const change = () => { if (ready()) { done(); resolve(); } };
      const failed = () => { done(); reject(new Error('Direct path unavailable')); };
      target.addEventListener(event, change); closed.signal.addEventListener('abort', failed);
      if (closed.signal.aborted) failed(); else change();
    });
  }
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await pc.setRemoteDescription({ type: 'answer', sdp: await answerTo(pc, wait) });
    await wait(channel, 'open', () => channel.readyState === 'open');
    return { kind: 'direct', close, get heardAt() { return heardAt; }, get passed() { return written - channel.bufferedAmount; }, onInterrupted(fn) { interrupted = fn; if (pc.connectionState === 'disconnected') fn(); }, onData(fn) { data = fn; }, onClose(fn) { if (closed.signal.aborted) fn(); else listeners.push(fn); },
      async write(bytes) {
        for (let offset = 0; offset < bytes.length; offset += 16384) {
          if (channel.bufferedAmount > 256 * 1024) await wait(channel, 'bufferedamountlow', () => channel.bufferedAmount <= 65536);
          const part = new Uint8Array(bytes.subarray(offset, offset + 16384));
          channel.send(part); written += part.length;
        }
      } };
  } catch (error) { close(); throw error; }
  finally { clearTimeout(timeout); }
}
