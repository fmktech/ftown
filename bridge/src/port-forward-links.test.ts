import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PeerTargetError, type PeerControl, type PeerDiscovery } from './peer-control.js';
import { PeerLinkError, type PeerLinkName, type PeerLinks } from './peer-link.js';
import type { PortForwarder } from './port-forward.js';
import {
  attachPortForwarding, PORT_FORWARD_CONNECT_MS, PORT_FORWARD_MAX_REQUESTS, portForwardLinks, RequestTurns,
} from './port-forward-links.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import type { ApplicationJson } from './security/protocol.js';

const OPEN = { type: 'open', streamId: '5e0d3c52-7d1b-4c0e-9a35-0d6f1c9b7a11', port: 3000 } as const;
const LAN: PeerLinkName = { endpointId: 'ep-desk', channel: 'in-lan', network: 'lan' };
const peer = (bridgeId: string, label: string): LedgerBridge => ({ bridgeId, label, endpoint: { id: `ep-${bridgeId}` } }) as LedgerBridge;
const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
/** What the promise rejected with by now; fails if it is still pending or resolved. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  let outcome: { error: unknown } | string = 'still pending';
  promise.then(() => { outcome = 'resolved'; }, (error: unknown) => { outcome = { error }; });
  await settle();
  return typeof outcome === 'string' ? assert.fail(outcome) : (outcome as { error: unknown }).error;
}
const isUnsent = (error: unknown) => assert.ok(error instanceof PeerLinkError && error.reason === 'unsent');

interface Sent { bridgeId: string; channel: string; body: unknown; signal: AbortSignal; answer(status: number, body?: ApplicationJson): void; fail(error: Error): void }

/** Links and control with one bridge, `desk`. Requests count as sent, so they stay open until the test answers them, aborted or not. */
function fixture() {
  const state = {
    peers: [peer('desk', 'Desk')], current: (): boolean => true,
    preferred: null as PeerLinkName | null,
    dial: async (): Promise<boolean> => false,
    dials: [] as [string, PeerDiscovery | undefined][],
    /** Inbound channel to the channel requests are sealed for. */
    open: new Map([['in-lan', 'out-lan'], ['in-tunnel', 'out-tunnel']]),
    sent: [] as Sent[], frames: [] as unknown[][], holds: [] as string[],
  };
  const exact = (endpointId: string, channel: string) => endpointId === 'ep-desk' && state.open.has(channel);
  const links: Parameters<typeof portForwardLinks>[0] = {
    bridgeId: 'laptop',
    preferredLink: bridgeId => bridgeId === 'desk' ? state.preferred : null,
    isLinkOpen: exact,
    linkRequestChannel: (endpointId, channel) => exact(endpointId, channel) ? { bridgeId: 'desk', channel: state.open.get(channel)! } : null,
    sendOnLink: async (...call) => { state.frames.push(call); },
    holdLink: channel => { state.holds.push(`hold ${channel}`); return () => { state.holds.push(`release ${channel}`); }; },
  };
  const resolve = (target: string) => {
    const found = state.peers.find(candidate => candidate.bridgeId === target || candidate.label === target);
    if (!found) throw new PeerTargetError(404, `Unknown bridge "${target}"`);
    return found;
  };
  const control: Parameters<typeof portForwardLinks>[1] = {
    resolve,
    connectDirect: (target, discovery) => { state.dials.push([target, discovery]); return state.dial(); },
    connectionError: target => `No data connection to ${resolve(target).label}.`,
    portRequest: (bridgeId, channel, body, signal) => new Promise((done, reject) => {
      state.sent.push({ bridgeId, channel, body, signal, fail: reject,
        answer: (status, answer = status === 200 ? { ok: true } : { error: 'port_forward_refused' }) => done({ status, body: answer }) });
    }),
  };
  const roster = { peers: () => state.peers, current: () => state.current() };
  return { state, links, control, roster, adapter: portForwardLinks(links, control, roster) };
}

test('connect returns the preferred link with the bridge it belongs to, and passes on who waits', async () => {
  const { state, adapter } = fixture();
  state.dial = async () => true;
  state.preferred = LAN;
  assert.deepEqual(await adapter.connect('Desk', 'user'), { bridgeId: 'desk', ...LAN });
  state.preferred = { endpointId: 'ep-desk', channel: 'in-tunnel', network: 'forwarded', via: 'Studio' };
  assert.deepEqual(await adapter.connect('desk', 'on-demand'),
    { bridgeId: 'desk', endpointId: 'ep-desk', channel: 'in-tunnel', network: 'forwarded', via: 'Studio' });
  assert.deepEqual(state.dials, [['desk', 'user'], ['desk', 'on-demand']]);
});

test('connect turns what the user can act on into a sentence', async () => {
  const { state, control, links, roster, adapter } = fixture();
  assert.deepEqual(await adapter.connect('Desc', 'user'), { error: 'Unknown bridge "Desc"' });
  assert.deepEqual(state.dials, []);
  assert.deepEqual(await adapter.connect('Desk', 'user'), { error: 'No data connection to Desk.' });
  state.dial = async () => { throw new Error('dial failed'); };
  assert.deepEqual(await adapter.connect('Desk', 'user'), { error: 'No data connection to Desk.' });
  // A failed dial does not hide a link the other bridge opened meanwhile.
  state.preferred = LAN;
  assert.deepEqual(await adapter.connect('Desk', 'user'), { bridgeId: 'desk', ...LAN });
  state.preferred = null;
  state.dial = async () => { state.peers = []; return false; };
  assert.deepEqual(await adapter.connect('Desk', 'user'), { error: 'Unknown bridge "desk"' }, 'the bridge left while this one dialed');
  const broken = portForwardLinks(links, { ...control, resolve: () => { throw new TypeError('broken'); } }, roster);
  await assert.rejects(broken.connect('Desk', 'user'), TypeError);
});

test('connect names the mistake when the bridge is this computer', async () => {
  const { state, links, control, roster } = fixture();
  const adapter = portForwardLinks(links, { ...control, resolve: () => assert.fail('this bridge is not looked up') }, roster);
  for (const input of ['laptop', ' laptop\n']) {
    assert.deepEqual(await adapter.connect(input, 'user'), { error: 'That is this computer. Choose another bridge with --bridge.' });
  }
  assert.deepEqual(state.dials, []);
});

test('connect stops waiting for a dial that never ends, and then takes any open link', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, adapter } = fixture();
  state.dial = () => new Promise(() => {});
  for (const [link, expected] of [[null, { error: 'No data connection to Desk.' }], [LAN, { bridgeId: 'desk', ...LAN }]] as const) {
    state.preferred = link;
    let result: unknown;
    void adapter.connect('Desk', 'user').then(value => { result = value; });
    t.mock.timers.tick(PORT_FORWARD_CONNECT_MS - 1);
    await settle();
    assert.equal(result, undefined);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(result, expected);
  }
});

test('the wait for a dial keeps no timer afterwards and never keeps the process alive', async t => {
  const { state, adapter } = fixture();
  const real = globalThis.setTimeout;
  const made: NodeJS.Timeout[] = [];
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void, ms?: number) => {
    const timer = real(callback, ms);
    if (ms === PORT_FORWARD_CONNECT_MS) made.push(timer);
    return timer;
  }) as typeof setTimeout);
  const cleared = t.mock.method(globalThis, 'clearTimeout').mock;
  let finish = (_ok: boolean) => {};
  state.dial = () => new Promise(resolve => { finish = resolve; });
  const connecting = adapter.connect('Desk', 'user');
  await settle();
  const referenced = made[0].hasRef();
  finish(false);
  await connecting;
  assert.equal(made.length, 1);
  assert.equal(referenced, false);
  assert.ok(cleared.calls.some(call => call.arguments[0] === made[0]));
});

test('a request travels on exactly the named link, and is refused when that link is gone', async () => {
  const { state, adapter } = fixture();
  const { signal } = new AbortController();
  const answer = adapter.request('ep-desk', 'in-tunnel', OPEN, signal);
  await settle();
  assert.deepEqual(state.sent.map(({ bridgeId, channel, body }) => ({ bridgeId, channel, body })), [{ bridgeId: 'desk', channel: 'out-tunnel', body: OPEN }]);
  assert.equal(state.sent[0].signal, signal);
  state.sent[0].answer(502);
  assert.deepEqual(await answer, { status: 502 });
  isUnsent(await rejection(adapter.request('ep-other', 'in-tunnel', OPEN, signal)));
  state.open.delete('in-tunnel');
  isUnsent(await rejection(adapter.request('ep-desk', 'in-tunnel', OPEN, signal)));
  assert.equal(state.sent.length, 1);
});

/** Starts n requests on a link and records how each settles. */
function burst(adapter: ReturnType<typeof portForwardLinks>, n: number, channel = 'in-lan') {
  return Array.from({ length: n }, (_, port) => {
    const abort = new AbortController();
    const entry = { abort, outcome: undefined as unknown };
    adapter.request('ep-desk', channel, { ...OPEN, port }, abort.signal)
      .then(answer => { entry.outcome = answer.status; }, (error: unknown) => { entry.outcome = error; });
    return entry;
  });
}
const ports = (sent: Sent[]) => sent.map(({ body }) => (body as { port: number }).port);

test('requests beyond the limit of a link wait in order, and every outcome lets the next one start', async () => {
  const { state, adapter } = fixture();
  const max = PORT_FORWARD_MAX_REQUESTS;
  const requests = burst(adapter, max + 4);
  await settle();
  assert.deepEqual(ports(state.sent), Array.from({ length: max }, (_, i) => i));
  burst(adapter, 1, 'in-tunnel');
  await settle();
  assert.equal(state.sent.pop()!.channel, 'out-tunnel', 'another link has its own limit');

  state.sent[3].answer(200);
  await settle();
  assert.deepEqual(ports(state.sent).slice(max), [max]);
  state.sent[5].fail(new PeerLinkError('lost'));
  await settle();
  assert.deepEqual(ports(state.sent).slice(max), [max, max + 1]);
  requests[7].abort.abort(new Error('too late'));
  await settle();
  assert.deepEqual(ports(state.sent).slice(max), [max, max + 1], 'the other bridge still works on what was sent');
  state.sent[7].answer(200);
  await settle();
  assert.deepEqual(ports(state.sent).slice(max), [max, max + 1, max + 2]);
  assert.deepEqual([requests[3].outcome, (requests[5].outcome as Error).message, requests[7].outcome], [200, 'Peer link lost', 200]);
  assert.equal(requests[max + 3].outcome, undefined);
});

test('turns that were passed on still count against the limit', async () => {
  const { state, adapter } = fixture();
  const max = PORT_FORWARD_MAX_REQUESTS;
  burst(adapter, max + 5);
  await settle();
  for (let i = 0; i < 5; i++) state.sent[i].answer(200);
  await settle();
  assert.equal(state.sent.length, max + 5);
  burst(adapter, 5);
  await settle();
  assert.equal(state.sent.length, max + 5);
  for (const { answer } of state.sent.slice(5, 8)) answer(200);
  await settle();
  assert.equal(state.sent.length, max + 8);
});

test('only the forwarder of the other bridge gives its own reasons', async () => {
  const { state, adapter } = fixture();
  const seen = [];
  for (const [status, body] of [
    [200, { ok: true }], [403, undefined], [429, undefined], [503, undefined], [403, { error: 'permission_denied' }], [404, { error: 'Not found' }],
    [502, { error: 'Bad gateway' }], [429, null], [504, 'timeout'], [403, ['port_forward_refused']], [503, { error: 'Port forwarding is starting' }],
  ] as [number, ApplicationJson | undefined][]) {
    const answer = adapter.request('ep-desk', 'in-lan', OPEN, new AbortController().signal);
    await settle();
    state.sent.at(-1)!.answer(status, body);
    seen.push(await answer);
  }
  assert.deepEqual(seen, [200, 403, 429, 503, 400, 400, 400, 400, 400, 400, 503].map(status => ({ status })));
});

test('an aborted waiter is refused at once and gives up its place', async () => {
  const { state, adapter } = fixture();
  const max = PORT_FORWARD_MAX_REQUESTS;
  const requests = burst(adapter, max + 2);
  await settle();
  const reason = new Error('closed');
  requests[max].abort.abort(reason);
  await settle();
  assert.equal(requests[max].outcome, reason);
  assert.equal(state.sent.length, max);
  state.sent[0].answer(200);
  await settle();
  assert.deepEqual(ports(state.sent).slice(max), [max + 1]);
  assert.equal(await rejection(adapter.request('ep-desk', 'in-lan', OPEN, AbortSignal.abort(reason))), reason);
});

test('a link that closes ends the requests that wait for a turn on it', async () => {
  const { state, adapter } = fixture();
  const max = PORT_FORWARD_MAX_REQUESTS;
  const requests = burst(adapter, max + 3);
  await settle();
  state.open.delete('in-lan');
  isUnsent(await rejection(adapter.request('ep-desk', 'in-lan', OPEN, new AbortController().signal)));
  assert.equal(requests[max].outcome, undefined);
  state.sent[0].fail(new PeerLinkError('lost'));
  await settle();
  assert.deepEqual(requests.slice(max).map(({ outcome }) => (outcome as PeerLinkError).reason), ['unsent', 'unsent', 'unsent']);
  assert.equal(state.sent.length, max);
});

test('no link is remembered once its requests are over', async () => {
  const turns = new RequestTurns();
  const running: (() => void)[] = [];
  const start = (signal: AbortSignal, channel = 'in-lan') => turns.run(channel, signal, () => new Promise<void>(resolve => { running.push(resolve); }));
  const { signal } = new AbortController(), waiter = new AbortController();
  let finished = 0;
  const count = () => { finished++; };
  for (let i = 0; i < PORT_FORWARD_MAX_REQUESTS; i++) void start(signal).then(count);
  const other = turns.run('in-tunnel', signal, async () => { throw new Error('refused'); });
  const aborted = start(waiter.signal);
  void start(signal).then(count);
  assert.equal(turns.size, 2);
  assert.match(String(await rejection(other)), /refused/);
  assert.equal(turns.size, 1);
  waiter.abort(new Error('closed'));
  assert.match(String(await rejection(aborted)), /closed/);
  running.shift()!();
  await settle();
  assert.equal(running.length, PORT_FORWARD_MAX_REQUESTS);
  assert.equal(turns.size, 1);
  for (const finish of running) finish();
  await settle();
  assert.equal(finished, PORT_FORWARD_MAX_REQUESTS + 1);
  assert.equal(turns.size, 0);
  assert.match(String(await rejection(start(AbortSignal.abort(new Error('closed'))))), /closed/);
  assert.equal(turns.size, 0);
});

test('frames, state and holds name the exact link', async () => {
  const { state, adapter } = fixture();
  const { signal } = new AbortController(), frame = Buffer.from('frame');
  await adapter.send('ep-desk', 'in-tunnel', frame, signal);
  assert.deepEqual(state.frames, [['ep-desk', 'in-tunnel', frame, signal]]);
  assert.deepEqual([adapter.isOpen('ep-desk', 'in-tunnel'), adapter.isOpen('ep-other', 'in-tunnel'), adapter.isOpen('ep-desk', 'gone')], [true, false, false]);
  adapter.hold('in-tunnel')();
  assert.deepEqual(state.holds, ['hold in-tunnel', 'release in-tunnel']);
});

test('a bridge is reported gone only by a current roster', () => {
  const { state, adapter } = fixture();
  state.peers = [peer('desk', 'Desk'), peer('unnamed', '')];
  assert.deepEqual([adapter.bridgeName('desk'), adapter.bridgeName('unnamed'), adapter.bridgeName('gone')], ['Desk', 'unnamed', null]);
  assert.deepEqual([adapter.bridgeName('ep-desk'), adapter.bridgeName('ep-unnamed'), adapter.bridgeName('ep-gone')], ['Desk', 'unnamed', null], 'by endpoint id');
  state.current = () => false;
  assert.deepEqual([adapter.bridgeName('desk'), adapter.bridgeName('gone')], ['Desk', undefined]);
  state.current = () => { throw new Error('closed'); };
  assert.equal(adapter.bridgeName('gone'), undefined);
});

async function attached(t: TestContext, env: { FTOWN_PORT_FORWARD?: string }) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-port-links-'));
  const { state, links, control, roster } = fixture();
  const given: unknown[] = [];
  const setPortForwarder = (forwarder: unknown) => { given.push(forwarder); };
  const lines = t.mock.method(console, 'log', () => {}).mock;
  const file = join(dir, 'forwards.json');
  let own: number[] = [];
  const forwarder: PortForwarder = attachPortForwarding({ links: { ...links, setPortForwarder } as unknown as PeerLinks, control: control as PeerControl,
    api: { setPortForwarder }, roster, file, ownPorts: () => own, env });
  t.after(async () => { await forwarder.close(); await rm(dir, { recursive: true, force: true }); });
  return { state, forwarder, given, file, setOwn: (ports: number[]) => { own = ports; }, logged: () => lines.calls.map(call => String(call.arguments.at(0))) };
}

test('attaching gives one forwarder to the links and the local API, with the ports read at every open', async t => {
  const { forwarder, given, file, setOwn, logged } = await attached(t, {});
  assert.deepEqual(given, [forwarder, forwarder]);
  await assert.rejects(access(file), 'nothing is restored or written yet');
  setOwn([OPEN.port]);
  assert.deepEqual(await forwarder.handle('ep-desk', 'in-lan', OPEN), { status: 403 });
  assert.equal(logged().length, 1);
  assert.match(logged()[0], /^\[Forward\] (?!\[Forward\]).*The bridge uses this port itself\./);
});

test('FTOWN_PORT_FORWARD=0 refuses ports of this computer', async t => {
  const { forwarder, logged } = await attached(t, { FTOWN_PORT_FORWARD: '0' });
  assert.deepEqual(await forwarder.handle('ep-desk', 'in-lan', OPEN), { status: 403 });
  assert.match(logged()[0], /^\[Forward\] (?!\[Forward\]).*Port forwarding is turned off on this computer\./);
});
