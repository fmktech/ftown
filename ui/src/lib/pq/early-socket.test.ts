import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RelayClient, relayPairChannel } from '../../../../bridge/src/workspace/pq/relay-client';

const url = 'wss://relay.example/connection/websocket';
/** A relay that answers the connect and subscribe commands of the real relay library. */
class Socket {
  static readonly OPEN = 1;
  static all: Socket[] = [];
  readyState = 0; binaryType = ''; sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null; onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null; onmessage: ((event: unknown) => void) | null = null;
  constructor(readonly address: string) { Socket.all.push(this); }
  open() { this.readyState = 1; this.onopen?.({}); }
  lost() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '' }); }
  close() { this.readyState = 3; }
  send(data: string) {
    for (const line of data.split('\n').filter(Boolean)) {
      const command = JSON.parse(line); this.sent.push(...Object.keys(command).filter(key => key !== 'id'));
      const reply = command.connect ? { connect: { client: 'c', version: 'v' } } : command.subscribe ? { subscribe: {} } : null;
      if (reply) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: command.id, ...reply }) }));
    }
  }
}
const id = () => randomBytes(32).toString('base64url');
const settle = () => vi.advanceTimersByTimeAsync(0);
let earlySocket: typeof import('./early-socket').earlySocket;
beforeEach(async () => { vi.useFakeTimers(); Socket.all = []; vi.stubGlobal('WebSocket', Socket); vi.resetModules(); ({ earlySocket } = await import('./early-socket')); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** The permission comes when `grant` is called. */
function opening(address = url) {
  const early = earlySocket(url)!, states: string[] = [], namespace = id(), own = id(), peer = id();
  let grant!: () => void; const granted = new Promise<void>(resolve => { grant = resolve; });
  const relay = new RelayClient({ brokerOrigin: 'https://broker.example', peers: [peer], identity: { namespace, peer: own, secret: id() }, websocket: early.websocket,
    onState: state => states.push(state), fetch: async () => { await granted;
      return Response.json({ url: address, token: 'a.b.c', expiresAt: Date.now() + 3_600_000, channels: [{ peer, channel: relayPairChannel(namespace, own, peer), token: 'a.b.c' }] }); } });
  const channel = relay.connect().then(async ([first]) => { await first.ready(5_000); return 'ready'; });
  return { early, relay, states, grant, channel };
}

it('open before the permission: the relay client goes on with it, and nothing was sent before', async () => {
  const o = opening(); expect(Socket.all).toHaveLength(1); Socket.all[0].open(); await settle(); expect(Socket.all[0].sent).toEqual([]);
  o.grant(); expect(await o.channel).toBe('ready');
  expect(Socket.all).toHaveLength(1); expect(Socket.all[0].sent).toEqual(['connect', 'subscribe']); expect(o.states.at(-1)).toBe('connected');
  o.early.drop(); expect(Socket.all[0].readyState).toBe(1); // it belongs to the relay client now, which still says goodbye on it
  o.relay.close();
});

it('open after the permission: it is waited for, not dialled again', async () => {
  const o = opening(); o.grant(); await settle(); expect(Socket.all).toHaveLength(1); expect(Socket.all[0].sent).toEqual([]);
  Socket.all[0].open(); expect(await o.channel).toBe('ready'); expect(Socket.all[0].sent.filter(sent => sent === 'connect')).toHaveLength(1); o.relay.close();
});

it.each([['closed', 3], ['closing', 2]])('%s before the permission: a new one is dialled at once', async (_name, state) => {
  const o = opening(); Socket.all[0].open(); Socket.all[0].readyState = state; o.grant(); await settle();
  expect(Socket.all).toHaveLength(2); Socket.all[1].open(); expect(await o.channel).toBe('ready'); expect(Socket.all[0].sent).toEqual([]); o.relay.close();
});

it('the address in the permission decides: to another one a new socket goes, and the early one is closed', async () => {
  const o = opening('wss://other.example/connection/websocket'); Socket.all[0].open(); o.grant(); await settle();
  expect(Socket.all.map(socket => socket.address)).toEqual([url, 'wss://other.example/connection/websocket']); expect(Socket.all[0].readyState).toBe(3); expect(Socket.all[0].sent).toEqual([]);
  Socket.all[1].open(); expect(await o.channel).toBe('ready'); o.relay.close();
});

it('lost later: the relay client dials a new one, as always', async () => {
  const o = opening(); Socket.all[0].open(); o.grant(); await o.channel;
  Socket.all[0].lost(); while (Socket.all.length < 2) await vi.advanceTimersByTimeAsync(100);
  Socket.all[1].open(); await settle(); expect(o.states.at(-1)).toBe('connected'); o.relay.close();
});

it('lost between the hand-over and its open: not told as open', async () => {
  const early = earlySocket(url)!; Socket.all[0].open();
  const socket = new (early.websocket as typeof Socket)(url), opened = vi.fn(); socket.onopen = opened; socket.readyState = 3;
  await settle(); expect(opened).not.toHaveBeenCalled();
});

it('dropped when it is not needed; once per page; only to an address that a permission could name', () => {
  for (const address of [undefined, '', 'ws://relay.example/connection/websocket', 'https://relay.example']) expect(earlySocket(address)).toBeUndefined();
  expect(Socket.all).toHaveLength(0);
  const early = earlySocket(url)!; early.drop(); early.drop(); expect(Socket.all[0].readyState).toBe(3);
  expect(earlySocket(url)).toBeUndefined(); expect(Socket.all).toHaveLength(1);
});
