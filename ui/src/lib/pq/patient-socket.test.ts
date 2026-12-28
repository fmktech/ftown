// @vitest-environment jsdom
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RelayClient as Client } from '../../../../bridge/src/workspace/pq/relay-client';

const url = 'wss://relay.example/connection/websocket';
/** Sockets on a line with `way` ms there and back: open after three trips, each answer after one. */
class Socket {
  static readonly OPEN = 1;
  static all: Socket[] = []; static way = 100; static dead = false; static busy = 0;
  /** As in Chromium and Firefox: one opens after the other. `refused`: each fails at once. */
  static oneByOne = false; static free = 0; static refused = false;
  readyState = 0; binaryType = ''; sent: string[] = []; at = Date.now(); openedAt?: number;
  onopen: ((event: unknown) => void) | null = null; onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null; onmessage: ((event: unknown) => void) | null = null;
  constructor(readonly address: string) {
    Socket.all.push(this);
    if (Socket.refused) { setTimeout(() => this.lost(), 5); return; }
    const begins = Socket.oneByOne ? Math.max(Date.now(), Socket.free) : Date.now();
    Socket.free = begins + 3 * Socket.way;
    if (!Socket.dead) setTimeout(() => { if (this.readyState) return; this.readyState = 1; this.openedAt = Date.now(); this.onopen?.({}); }, Socket.free - Date.now());
  }
  lost() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '' }); }
  close() { this.readyState = 3; }
  send(data: string) {
    for (const line of data.split('\n').filter(Boolean)) {
      const command = JSON.parse(line); this.sent.push(...Object.keys(command).filter(key => key !== 'id'));
      const reply = command.connect ? { connect: { client: 'c', version: 'v' } } : command.subscribe ? { subscribe: {} } : null;
      if (reply) setTimeout(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ id: command.id, ...reply }) }); }, Socket.way + Socket.busy);
    }
  }
}
const id = () => randomBytes(32).toString('base64url');
let RelayClient: typeof Client, relayPairChannel: (typeof import('../../../../bridge/src/workspace/pq/relay-client'))['relayPairChannel'];
let made: Client[] = [], start = 0;
const alive = () => Socket.all.filter(socket => socket.readyState < 2);
beforeEach(async () => {
  vi.useFakeTimers(); Object.assign(Socket, { all: [], way: 100, dead: false, busy: 0, oneByOne: false, free: 0, refused: false }); made = []; start = Date.now(); vi.stubGlobal('WebSocket', Socket);
  vi.resetModules(); ({ RelayClient, relayPairChannel } = await import('../../../../bridge/src/workspace/pq/relay-client')); await import('./early-socket');
});
afterEach(() => { for (const relay of made) relay.close(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function dial(peers = [id()], permitMs = () => 0, broker = 'https://broker.example', first?: () => boolean) {
  const namespace = id(), own = id(), states: string[] = [];
  const relay = new RelayClient({ brokerOrigin: broker, peers, identity: { namespace, peer: own, secret: id() }, first, onState: state => states.push(state),
    fetch: (_url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ url, token: 'a.b.c', expiresAt: Date.now() + 3_600_000, channels: (JSON.parse(init!.body as string).peers as string[]).map(peer => ({ peer, channel: relayPairChannel(namespace, own, peer), token: 'a.b.c' })) })), permitMs());
      init!.signal!.addEventListener('abort', () => { clearTimeout(timer); reject(init!.signal!.reason); }, { once: true });
    }) });
  made.push(relay);
  const result: { how?: string; at?: number } = {};
  void relay.connect().then(async ([first]) => { await relay.connected(); await first.ready(10_000); }).then(() => 'ready', () => 'failed').then(how => { result.how = how; result.at = Date.now() - start; });
  return { relay, states, result };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const add = async (relay: Client) => { const adding = relay.addPeers([id()]); await pass(1); return adding; };

it.each([1_000, 1_500, 2_000, 3_000, 4_900, 5_000, 6_000])('connects over a line with %i ms there and back, on the first socket', async way => {
  Socket.way = way; const d = dial(); await pass(60_000);
  expect(d.result.how).toBe('ready');
  const used = Socket.all.filter(socket => socket.sent.length); expect(used).toEqual([Socket.all[0]]);
  expect(used[0].sent.filter(sent => sent === 'connect')).toHaveLength(1);
  // Opened, taken over within the pause between two tries of the library (at most a few seconds), and one answer.
  expect(d.result.at!).toBeLessThan(3 * way + way + 4_500);
  expect(alive()).toEqual([Socket.all[0]]); // the others are closed
});

it('a good line has exactly one socket', async () => {
  const d = dial(); await pass(60_000); expect(d.result).toEqual({ how: 'ready', at: 400 }); expect(Socket.all).toHaveLength(1);
});

it('a dead relay: never more than two sockets at a time, nothing is sent, and all end', async () => {
  Socket.dead = true; const d = dial(); let most = 0;
  for (let i = 0; i < 60; i++) { await pass(1_000); most = Math.max(most, alive().length); }
  expect(most).toBe(2); expect(d.result.how).toBe('failed'); expect(Socket.all.flatMap(socket => socket.sent)).toEqual([]);
  d.relay.close(); await pass(31_000); expect(alive()).toEqual([]);
});

it('the line becomes good while the old socket still waits: a fresh one is there within one try of the library', async () => {
  Socket.dead = true; const d = dial(); await pass(12_000); expect(d.result.how).toBeUndefined();
  Socket.dead = false; await pass(10_000);
  expect(d.result.how).toBe('ready'); expect(alive()).toHaveLength(1);
});

it('refused: told at once, and dialled again as before', async () => {
  Socket.dead = true; const d = dial(); await pass(10); Socket.all[0].lost(); await pass(10); expect(d.states).toContain('connecting');
  Socket.dead = false; await pass(3_000); expect(d.result.how).toBe('ready'); expect(Socket.all).toHaveLength(2);
});

it('a try that has ended leaves its socket to the next one', async () => {
  Socket.way = 3_000; const first = dial(); await pass(6_000); first.relay.close(); const next = dial(); await pass(10_000);
  expect(next.result.how).toBe('ready'); expect(Socket.all[0].sent).toEqual(['connect', 'subscribe']);
});

it.each([2_000, 3_000, 4_500])('six computers at %i ms there and back: none is much later than the others', async way => {
  for (let run = 0; run < 5; run++) {
    Socket.way = way; Socket.all = []; start = Date.now(); const all = Array.from({ length: 6 }, () => dial()); let most = 0;
    for (let i = 0; i < 60; i++) { await pass(1_000); most = Math.max(most, alive().length); }
    expect(all.map(one => one.result.how)).toEqual(Array(6).fill('ready'));
    const at = all.map(one => one.result.at!); expect(Math.max(...at) - Math.min(...at)).toBeLessThan(2_000);
    expect(most).toBeLessThanOrEqual(8); expect(alive()).toHaveLength(6);
    for (const one of all) one.relay.close();
    await pass(31_000); expect(alive()).toEqual([]);
  }
});

it('a permission that needs 14 s: the second request gets 20 s, at once and without a pause', async () => {
  // The clock of the test does not move AbortSignal.timeout, and a DOMException is no Error in jsdom.
  const limits: number[] = []; vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    limits.push(ms); const end = new AbortController(); setTimeout(() => end.abort(Object.assign(new Error('late'), { name: 'TimeoutError' })), ms); return end.signal; });
  try {
    const slow = () => 14_000, first = dial([id()], slow, 'https://far.example'); await pass(10_500); expect(first.result.how).toBe('failed');
    const second = dial([id()], slow, 'https://far.example'); await pass(15_000); expect(second.result.how).toBe('ready'); expect(limits).toEqual([10_000, 20_000]);
  } finally { vi.mocked(AbortSignal.timeout).mockRestore(); }
});

it('far away a channel that is added later also has time for its answer', async () => {
  Socket.way = 5_500; const d = dial(); await pass(60_000); expect(d.result.how).toBe('ready');
  const [added] = await add(d.relay); let ready = false; void added.ready().then(() => { ready = true; });
  await pass(6_000); expect(ready).toBe(true); expect(alive()).toEqual([Socket.all[0]]);
  expect(d.states.filter(state => state === 'connected')).toHaveLength(1);
});

it('near by the login keeps its 5 s, also when the relay is slow to answer', async () => {
  Socket.busy = 4_500; const d = dial(); await pass(6_000); expect(d.result.how).toBe('ready'); expect(Socket.all).toHaveLength(1);
});

it('only the login has more time: a relay that dies later is noticed as quickly as on a good line', async () => {
  const lost = async (way: number) => {
    Socket.way = way; Socket.all = []; start = Date.now(); const [peer] = [id()], d = dial([peer]); await pass(60_000); expect(d.result.how).toBe('ready');
    const [added] = await add(d.relay); await pass(way + 100);
    Socket.all.find(socket => socket.sent.length)!.send = () => {}; // nothing comes back any more
    const at = Date.now(); let failed = 0; void added.publish({ a: 1 }).catch(() => { failed = Date.now() - at; }); await pass(15_000); d.relay.close(); await pass(31_000); return failed;
  };
  const good = await lost(100); expect(good).toBeGreaterThan(0); expect(good).toBeLessThan(5_050); expect(await lost(4_000)).toBe(good);
});

it('after the first time the socket is dialled together with the request for the permission', async () => {
  const first = dial(); await pass(1_000); first.relay.close();
  Socket.way = 3_000; Socket.all = []; start = Date.now(); const again = dial([id()], () => 9_000); await pass(13_000);
  expect(again.result).toEqual({ how: 'ready', at: 12_000 }); // permission and socket 9 s together, then one trip
  expect(Socket.all.filter(socket => socket.sent.length)).toEqual([Socket.all[0]]); expect(alive()).toHaveLength(1);
});

it('six with a slow permission get a socket each, and on a good line exactly one', async () => {
  const first = dial(); await pass(1_000); first.relay.close(); Socket.all = [];
  const all = Array.from({ length: 6 }, () => dial([id()], () => 300)); await pass(2_000);
  expect(all.map(one => one.result.how)).toEqual(Array(6).fill('ready')); expect(Socket.all).toHaveLength(6); expect(alive()).toHaveLength(6);
  for (const one of all) one.relay.close(); await pass(31_000);
  Socket.way = 3_000; Socket.all = []; start = Date.now(); const far = Array.from({ length: 6 }, () => dial([id()], () => 9_000)); await pass(13_000);
  expect(far.map(one => one.result.at)).toEqual(Array(6).fill(12_000));
});

it('the relay has moved: the socket to the old address ends at once', async () => {
  const first = dial(); await pass(1_000); first.relay.close(); await pass(100); Socket.all = [];
  const json = Response.json.bind(Response), spy = vi.spyOn(Response, 'json').mockImplementation(body => json({ ...body as object, url: 'wss://other.example/connection/websocket' }));
  const again = dial([id()], () => 1_000); await pass(5_000); spy.mockRestore();
  expect(again.result.how).toBe('ready'); expect(alive().map(socket => socket.address)).toEqual(['wss://other.example/connection/websocket']);
});

it('a socket dialled in an outage does not hold up the next try: a fresh one goes out with the request', async () => {
  const first = dial(); await pass(1_000); first.relay.close(); await pass(100); Socket.all = [];
  Socket.dead = true; const lost = dial([id()], () => 60_000); await pass(5_000); lost.relay.close(); await pass(10); expect(Socket.all).toHaveLength(1);
  Socket.dead = false; start = Date.now(); const next = dial([id()], () => 300); await pass(3_000);
  expect(next.result).toEqual({ how: 'ready', at: 400 }); expect(Socket.all).toHaveLength(2); expect(alive()).toHaveLength(1);
});

it('a socket that is open and unused is taken by the next try, however old', async () => {
  const first = dial(); await pass(1_000); first.relay.close(); await pass(100); Socket.all = [];
  const lost = dial([id()], () => 60_000); await pass(8_000); lost.relay.close(); await pass(10);
  start = Date.now(); const next = dial([id()], () => 300); await pass(3_000);
  expect(next.result).toEqual({ how: 'ready', at: 400 }); expect(Socket.all).toHaveLength(1);
});

it('refused by the server: the next request goes out without a socket', async () => {
  const first = dial(); await pass(1_000); first.relay.close(); Socket.all = [];
  const spy = vi.spyOn(Response, 'json').mockImplementation(() => new Response('{}', { status: 403 }));
  dial(); await pass(31_000); expect(Socket.all).toHaveLength(1); expect(alive()).toEqual([]);
  dial(); await pass(100); expect(Socket.all).toHaveLength(1); spy.mockRestore();
});

it('no permission: nothing is sent on the socket, the next try takes it, else it ends by itself', async () => {
  const first = dial(); await pass(1_000); first.relay.close(); Socket.all = [];
  const refused = () => { const one = dial([id()], () => 60_000); return one; };
  const one = refused(); await pass(10); one.relay.close(); await pass(1_000); expect(Socket.all).toHaveLength(1);
  const two = dial(); await pass(1_000); expect(two.result.how).toBe('ready'); expect(Socket.all).toHaveLength(1); two.relay.close();
  Socket.all = []; const three = refused(); await pass(10); three.relay.close(); await pass(31_000);
  expect(alive()).toEqual([]); expect(Socket.all.flatMap(socket => socket.sent)).toEqual([]);
});

it('two computers at the same time get a socket each', async () => {
  Socket.way = 2_500; const a = dial(), b = dial(); await pass(40_000);
  expect([a.result.how, b.result.how]).toEqual(['ready', 'ready']); expect(alive()).toHaveLength(2);
  expect(Socket.all.filter(socket => socket.sent.includes('connect'))).toHaveLength(2);
});

it('a socket that opens for nobody ends after 20 s, before the relay ends it', async () => {
  Socket.way = 3_000; const d = dial(); await pass(6_000); d.relay.close(); await pass(3_500); expect(alive()).toHaveLength(1); await pass(20_000); expect(alive()).toEqual([]);
  expect(Socket.all.flatMap(socket => socket.sent)).toEqual([]);
});

it.each(['pagehide', 'hidden'])('%s: no socket stays for a later try', async how => {
  Socket.dead = true; const d = dial(); await pass(6_000); d.relay.close(); expect(alive().length).toBeGreaterThan(0);
  if (how === 'hidden') { vi.spyOn(document, 'hidden', 'get').mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange')); } else window.dispatchEvent(new Event('pagehide'));
  expect(alive()).toEqual([]); vi.restoreAllMocks();
});

it('offline: what is still opening ends, and online dials anew', async () => {
  Socket.dead = true; const d = dial(); await pass(3_000); const before = alive(); expect(before).toHaveLength(1);
  window.dispatchEvent(new Event('offline')); expect(before[0].readyState).toBe(3);
  Socket.dead = false; window.dispatchEvent(new Event('online')); await pass(1_000); expect(d.result.how).toBe('ready');
});

it('a relay that stops answering on an open socket is noticed as before', async () => {
  const d = dial(); await pass(2_000); expect(d.states.at(-1)).toBe('connected');
  Socket.all[0].lost(); await pass(10); expect(d.states.at(-1)).toBe('connecting'); await pass(3_000); expect(d.states.at(-1)).toBe('connected'); expect(Socket.all).toHaveLength(2);
});

/** Six computers over one slow line. `first`: is that one's terminal on the page now? */
const six = (first: (n: number) => boolean, permitMs = 7_000) => Array.from({ length: 6 }, (_, n) => dial([id()], () => permitMs + n * 100, undefined, () => first(n)));

it.each([0, 3, 5])('six computers, and the browser opens one socket at a time: the one looked at gets the first (%i)', async shown => {
  Object.assign(Socket, { way: 2_000, oneByOne: true }); const all = six(n => n === shown); await pass(120_000);
  // The last ones reach the limit of their try, as before, and are asked again by the page.
  expect(all[shown].result.how).toBe('ready'); expect(all.filter(({ result }) => result.at! < all[shown].result.at!)).toEqual([]);
  // The first socket is open after 6 s, its permission is there after 7.5 s at the latest, then two answers and a short pause.
  expect(all[shown].result.at!).toBeLessThan(16_000);
  expect(all.filter(({ result }) => result.how === 'ready').length).toBeGreaterThanOrEqual(4);
});

it('the one looked at asked last, and all have their permission before a socket is open: it still gets the first', async () => {
  Object.assign(Socket, { way: 1_000, oneByOne: true }); const all = six(n => n === 5, 100); await pass(60_000);
  expect(all[5].result).toEqual({ how: 'ready', at: 4_100 }); expect(Math.min(...all.slice(0, 5).map(({ result }) => result.at!))).toBeGreaterThan(7_000);
});

it('another terminal is opened while all wait: its computer gets the next socket', async () => {
  Object.assign(Socket, { way: 2_000, oneByOne: true }); let shown = 1; const all = six(n => n === shown);
  await pass(8_000); shown = 5; await pass(100_000);
  const order = all.map(({ result }, n) => ({ n, at: result.at! })).sort((a, b) => a.at - b.at).map(({ n }) => n);
  expect(order.indexOf(5)).toBeLessThanOrEqual(1);
});

it.each([true, false])('sockets that fail at once are not dialled more often because somebody looks (%s)', async first => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5); Socket.refused = true;
  dial([id()], () => 0, undefined, () => first); await pass(30_000);
  expect(Socket.all.length).toBeLessThanOrEqual(8); vi.restoreAllMocks();
});
