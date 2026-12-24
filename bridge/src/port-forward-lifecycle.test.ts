import { strict as assert } from 'node:assert';
import crypto from 'node:crypto';
import fs, { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type Server } from 'node:net';
import { networkInterfaces } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PortForwarder } from './port-forward.js';
import {
  NAMES, added, freePort, hasIPv6, listen, newId, reach, scenario, turns, waitFor, type Fixture,
} from './port-forward-fixtures.test.js';
import {
  PORT_FORWARD_DATA as DATA, PORT_FORWARD_RESET as RESET,
  type PortForwardInfo, type PortForwardList, type PortForwarderOptions,
} from './port-forward-protocol.js';

const noIPv6 = !hasIPv6 && '::1 is not available';
const NAME = NAMES.b;
const NOT_ACCEPTED = `${NAME} did not accept the request. Check that both computers have the right time and the same ftown version.`;
/** Remote ports nobody serves: unassigned or long obsolete ones, so that no test reaches a real server of this computer. */
const UNUSED = 4;
const inUse = (port: number) => `Port ${port} is in use on this computer. Choose another with --local-port.`;
const refused = (status: number, error: string) => ({ status, body: { error } });

interface Saved { id: string; localPort: number; bridgeId: string; bridge: string; remotePort: number; removed?: true }
const entry = (localPort: number, more: Partial<Saved> = {}): Saved =>
  ({ id: 'aaaaaaaa', localPort, bridgeId: 'bridge-b', bridge: NAME, remotePort: UNUSED, ...more });
/** Writes the file as an earlier run left it, and starts A over it. */
async function save(f: Fixture, content: unknown): Promise<void> {
  await mkdir(dirname(f.file('a')), { recursive: true });
  await writeFile(f.file('a'), typeof content === 'string' ? content : JSON.stringify(content));
  f.start('a');
}
const saveForwards = (f: Fixture, ...forwards: unknown[]) => save(f, { version: 1, forwards });
const saved = async (f: Fixture) => JSON.parse(await readFile(f.file('a'), 'utf8')) as { version: number; forwards: Saved[] };
/** The files moved aside, in the order of their names. */
const aside = async (f: Fixture) => (await readdir(dirname(f.file('a')))).filter(name => name.includes('.unreadable-')).sort().map(name => join(dirname(f.file('a')), name));
/** Replaces a function of Node until the test calls the result, or ends. */
function replace<T extends object, K extends keyof T>(f: Fixture, module: T, name: K, value: T[K]): () => void {
  const original = module[name];
  const set = (current: T[K]) => { module[name] = current; syncBuiltinESMExports(); };
  set(value);
  const restore = () => set(original);
  f.cleanup(restore);
  return restore;
}
/** Another program on this computer that holds a port until it is closed. */
async function occupy(f: Fixture, port: number, host: string, ipv6Only = false): Promise<{ port: number; free(): Promise<void> }> {
  const server: Server = createServer(socket => { socket.on('error', () => {}); socket.destroy(); });
  const taken = await listen(server, port, host, ipv6Only);
  const free = () => new Promise<void>(resolve => { server.close(() => resolve()); });
  f.cleanup(free);
  return { port: taken, free };
}
/** Neither loopback address answers on the port. */
async function assertFree(port: number): Promise<void> {
  assert.equal(await reach(port), 'ECONNREFUSED');
  if (hasIPv6) assert.equal(await reach(port, '::1'), 'ECONNREFUSED');
}
async function assertNothingKept(f: Fixture, port?: number): Promise<void> {
  assert.deepEqual(f.a.list(), []);
  assert.deepEqual((await saved(f).catch(() => ({ forwards: [] }))).forwards, []);
  if (port !== undefined) await assertFree(port);
}

// --- Adding -------------------------------------------------------------------------------------------------------------------------------

scenario('add reaches a listening port, reports the network and leaves no connection behind', async f => {
  const server = await f.server(conn => { conn.socket.write('a greeting the probe must drop'); });
  f.net.connectHook = async () => ({ ...f.net.link('b', 'link-1'), network: 'forwarded', via: 'office' });
  const reply = added(await f.add(server.port));
  assert.equal(reply.remote, 'listening'); assert.equal(reply.network, 'forwarded'); assert.equal(reply.via, 'office');
  const { forward } = reply;
  assert.match(forward.id, /^[0-9a-f]{8}$/);
  assert.deepEqual({ ...forward, localPort: 0, id: '', bytesReceived: 0 }, {
    id: '', localPort: 0, bridge: { id: 'bridge-b', name: NAME }, remotePort: server.port, state: 'listening', connections: 0, bytesSent: 0, bytesReceived: 0,
  });
  assert.deepEqual(f.a.list().map(item => item.id), [forward.id]);
  assert.ok(f.net.connects.every(c => c.kind === 'user' && c.bridge === NAME));
  assert.deepEqual(Object.keys(f.net.requests.at(-1)!.body).sort(), ['port', 'streamId', 'type']);
  assert.equal(f.net.requests.at(-1)!.body.port, server.port);
  await waitFor(() => f.net.holds.a === 0 && f.net.holds.b === 0 && f.net.pending === 0, 'the probe to be over');
  for (const conn of await server.settled()) await conn.whenClosed();
});

scenario('the probe drops DATA that beats its answer', async f => {
  const server = await f.server(conn => { conn.socket.write('hello'); });
  const gate = f.gate();
  f.net.answerHook = async (_request, answer) => { await gate.passed; return answer; };
  const reply = f.add(server.port);
  await waitFor(() => f.net.sent.some(s => s.from === 'b' && s.kind === DATA && s.settled), 'early DATA for the probe');
  gate.open();
  assert.equal(added(await reply).remote, 'listening');
  await waitFor(() => f.net.sent.some(s => s.from === 'a' && s.kind === RESET && s.settled), 'the RESET of the probe');
  for (const conn of await server.settled()) await conn.whenClosed();
});

scenario('the local port defaults to the remote port, and a port without a server is added as such', async f => {
  const port = await freePort();
  // Both ends share this computer here: the probe itself would reach the new listener.
  f.net.requestHook = async () => ({ status: 502 });
  const reply = added(await f.a.add('bridge-b', port));
  assert.equal(reply.remote, 'nothing');
  assert.equal(reply.forward.localPort, port); assert.equal(reply.forward.remotePort, port);
  assert.equal(reply.network, 'lan'); assert.equal(reply.via, undefined);
  assert.equal(await reach(port), 'open');
  await waitFor(() => f.info(reply.forward.id).connections === 0, 'the test connection to end');
});

scenario('a server that starts later is reached without a new forward', async f => {
  const port = await freePort();
  const reply = added(await f.add(port));
  assert.equal(reply.remote, 'nothing');
  const failed = await f.client(reply.forward.localPort);
  await failed.whenReset();
  assert.equal(f.info(reply.forward.id).detail, `Nothing listens on port ${port} on ${NAME}.`);
  await f.server(conn => { conn.socket.end('up now'); }, { port });
  assert.equal((await (await f.client(reply.forward.localPort)).toEnd()).toString(), 'up now');
  assert.equal(f.info(reply.forward.id).detail, undefined);
});

scenario('a bridge that cannot be reached fails with its own sentence before the port is looked at', async f => {
  const port = await freePort();
  let during = '';
  f.net.connectHook = async () => { during = await reach(port); return { error: 'mac-studio.local is asleep, it seems.' }; };
  assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(502, 'mac-studio.local is asleep, it seems.'));
  assert.equal(during, 'ECONNREFUSED');
  const busy = await occupy(f, 0, '127.0.0.1');
  assert.deepEqual(await f.a.add(NAME, UNUSED, busy.port), refused(502, 'mac-studio.local is asleep, it seems.'));
  assert.equal(f.net.requests.length, 0);
  await assertNothingKept(f, port);
});

for (const [what, host, ipv6Only] of [['127.0.0.1', '127.0.0.1', false], ['::1 only', '::1', true], ['0.0.0.0', '0.0.0.0', false], ['every address', '::', false]] as const) {
  scenario(`a local port that another program holds on ${what} is refused`, async f => {
    const busy = await occupy(f, await freePort(), host, ipv6Only);
    assert.deepEqual(await f.a.add(NAME, UNUSED, busy.port), refused(409, inUse(busy.port)));
    assert.equal(f.net.requests.length, 0, 'no probe before the port is taken');
    await assertNothingKept(f);
    await busy.free();
    await assertFree(busy.port);
  }, { skip: host.includes(':') && noIPv6 });
}

scenario('a local port that never answers a connection counts as in use after one second', async f => {
  // On every address: macOS would then let 127.0.0.1 be taken beside it, so only the check can tell.
  const port = await f.hangingPort('0.0.0.0');
  let done = false;
  const reply = f.a.add(NAME, UNUSED, port).finally(() => { done = true; });
  await waitFor(() => f.clock.has(1000), 'the timer of the check');
  f.clock.advance(999); await turns(20);
  assert.equal(done, false);
  f.clock.advance(1);
  assert.deepEqual(await reply, refused(409, inUse(port)));
  assert.equal(f.clock.tasks.size, 0);
  await assertNothingKept(f);
});

scenario('the same local port cannot be forwarded twice', async f => {
  const { forward } = added(await f.add(UNUSED));
  assert.deepEqual(await f.a.add(NAME, UNUSED + 1, forward.localPort), refused(409, inUse(forward.localPort)));
  assert.equal(f.a.list().length, 1);
});

for (const host of ['127.0.0.1', '::1']) {
  scenario(`a port that is taken on ${host} right after the check is in use, and the other address is given back`, async f => {
    const port = await freePort();
    let taken: Promise<unknown> | undefined;
    f.clock.onCancel = ms => { if (ms === 1000 && !f.clock.has(1000)) taken ??= occupy(f, port, host, host === '::1'); };
    assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(409, inUse(port)));
    assert.ok(taken, 'the port was checked'); await taken;
    if (hasIPv6) assert.equal(await reach(port, host === '::1' ? '127.0.0.1' : '::1'), 'ECONNREFUSED');
    await assertNothingKept(f);
  }, { skip: host === '::1' && noIPv6 });
}

/** A privileged port this user may not take, or undefined when it may take them all. */
async function forbiddenPort(): Promise<number | undefined> {
  for (const port of [991, 989, 987, 81]) {
    const server = createServer();
    try { await listen(server, port, '127.0.0.1'); await new Promise<void>(resolve => { server.close(() => resolve()); }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EACCES') return port; }
  }
  return undefined;
}
const privileged = await forbiddenPort();
scenario('a privileged local port says that it needs administrator rights', async f => {
  assert.deepEqual(await f.a.add(NAME, UNUSED, privileged!), refused(409, `Port ${privileged} needs administrator rights on this computer. Choose another with --local-port.`));
  await assertNothingKept(f);
}, { skip: privileged === undefined && 'this user may take every port' });

const lan = Object.values(networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal)?.address;
scenario('nothing but this computer can connect', async f => {
  const { forward } = added(await f.add(UNUSED));
  assert.equal(await reach(forward.localPort), 'open');
  if (hasIPv6) assert.equal(await reach(forward.localPort, '::1'), 'open');
  assert.equal(await reach(forward.localPort, lan!), 'ECONNREFUSED');
}, { skip: !lan && 'no other IPv4 address' });

scenario('a remote port the other bridge does not allow is not added', async f => {
  const port = await freePort();
  assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(502, `${NAME} does not allow forwarding port ${UNUSED}.`));
  await assertNothingKept(f, port);
}, { enabled: false });

scenario('a bridge that does not accept the request is not added', async f => {
  const port = await freePort();
  f.net.requestHook = async () => ({ status: 400 });
  assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(502, NOT_ACCEPTED));
  await assertNothingKept(f, port);
});

for (const [what, answer] of [
  ['another status', async () => ({ status: 429 })],
  ['a bridge that is not ready', async () => ({ status: 503 })],
  ['a request that fails on an open link', async () => { throw new Error('bad envelope'); }],
] as [string, () => Promise<{ status: number }>][]) {
  scenario(`${what} adds the forward as unconfirmed`, async f => {
    f.net.requestHook = answer;
    const reply = added(await f.add(UNUSED));
    assert.equal(reply.remote, 'unconfirmed'); assert.equal(reply.forward.state, 'listening');
  });
}

scenario('a probe without an answer ends after openMs as unconfirmed', async f => {
  const never = f.gate({ status: 200 });
  f.net.requestHook = () => never.passed;
  const reply = f.add(UNUSED);
  await waitFor(() => f.net.requests.length === 1 && f.clock.has(15_000), 'the probe');
  f.clock.advance(15_000);
  assert.equal(added(await reply).remote, 'unconfirmed');
  assert.equal(f.net.requests[0].signal.aborted, true);
});

scenario('a link that is lost during the probe adds nothing', async f => {
  const port = await freePort();
  f.net.requestHook = async () => { f.net.dropLink('link-1'); throw new Error('link gone'); };
  assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(502, `The connection to ${NAME} was lost. Try again.`));
  await assertNothingKept(f, port);
});

scenario('a forward that cannot be saved is not kept', async f => {
  await writeFile(join(f.dir, 'blocked'), '');
  const node = f.start('a', join(f.dir, 'blocked', 'forwards.json'));
  const port = await freePort();
  assert.deepEqual(await node.add(NAME, UNUSED, port), refused(502, 'Could not save the forward.'));
  assert.deepEqual(node.list(), []);
  await assertFree(port);
});

scenario('the limit of forwards counts those still being added', async f => {
  const { forward } = added(await f.add(UNUSED));
  const gate = f.gate();
  f.net.connectHook = async () => { await gate.passed; return { error: 'gone' }; };
  const second = f.a.add(NAME, UNUSED + 1, await freePort());
  await waitFor(() => f.net.connects.length === 2, 'an add in progress');
  const full = refused(409, 'This computer already keeps 2 forwards. Stop one first.');
  assert.deepEqual(await f.a.add(NAME, UNUSED + 2, await freePort()), full);
  assert.equal(f.net.connects.length, 2, 'no dial at the limit');
  gate.open();
  assert.deepEqual(await second, refused(502, 'gone'));
  f.net.connectHook = undefined;
  added(await f.add(UNUSED + 3));
  assert.deepEqual(await f.a.add(NAME, UNUSED + 4, await freePort()), full);
  assert.equal((await f.a.stop(forward.id)).status, 200);
  added(await f.add(UNUSED + 5));
}, { limits: { a: { forwards: 2 } } });

for (const stage of ['dial', 'probe'] as const) {
  scenario(`close() during the ${stage} of an add leaves nothing`, async f => {
    const port = await freePort();
    const gate = f.gate();
    if (stage === 'dial') f.net.connectHook = async () => { await gate.passed; return undefined; };
    else f.net.requestHook = async () => { await gate.passed; return { status: 200 }; };
    const reply = f.a.add(NAME, UNUSED, port);
    await waitFor(() => (stage === 'dial' ? f.net.connects : f.net.requests).length === 1, `the ${stage}`);
    await f.a.close();
    gate.open();
    assert.notEqual((await reply).status, 200);
    assert.equal(f.clock.tasks.size, 0);
    await assertNothingKept(f, port);
  });
}

scenario('close() while the local port is checked leaves nothing', async f => {
  const port = await f.hangingPort();
  const reply = f.a.add(NAME, UNUSED, port);
  await waitFor(() => f.clock.has(1000), 'the check');
  const closed = f.a.close();
  f.clock.advance(1000);
  await closed;
  assert.notEqual((await reply).status, 200);
  assert.equal(f.clock.tasks.size, 0);
  await assertNothingKept(f);
});

scenario('local() adds, lists and stops, and refuses every other body', async f => {
  const port = await freePort();
  const reply = added(await f.a.local({ action: 'add', bridge: NAME, port: UNUSED, localPort: port }));
  assert.equal(reply.forward.localPort, port);
  const listed = await f.a.local({ action: 'list' });
  assert.equal(listed.status, 200);
  assert.deepEqual((listed.body as PortForwardList).forwards.map(item => item.id), [reply.forward.id]);
  const connects = f.net.connects.length;
  const add = { action: 'add', bridge: NAME, port: UNUSED };
  for (const body of [
    null, undefined, 'list', 7, [], {}, { action: 'ADD' }, { action: 'restore' }, { action: 'list', extra: 1 },
    { ...add, extra: 1 }, { ...add, bridge: '' }, { ...add, bridge: 'x'.repeat(201) }, { ...add, bridge: 5 }, { action: 'add', port: UNUSED },
    { action: 'add', bridge: NAME }, ...[0, -1, 65536, 1.5, String(UNUSED), null, NaN].flatMap(bad => [{ ...add, port: bad }, { ...add, localPort: bad }]),
    { action: 'stop' }, { action: 'stop', id: 5 }, { action: 'stop', id: reply.forward.id, extra: 1 },
  ]) assert.deepEqual(await f.a.local(body), refused(400, 'Invalid forward request.'), JSON.stringify(body));
  assert.equal(f.net.connects.length, connects);
  assert.deepEqual(await f.a.local({ action: 'stop', id: 'ffffffffff' }), refused(404, 'No forward ffffffffff.'));
  assert.deepEqual(await f.a.local({ action: 'stop', id: reply.forward.id }), { status: 200, body: { stopped: reply.forward.id } });
  assert.deepEqual(f.a.list(), []);
});

scenario('a bridge name of 200 characters and the highest port are allowed', async f => {
  const name = 'n'.repeat(200);
  assert.deepEqual(await f.a.local({ action: 'add', bridge: name, port: 65535, localPort: 1 }), refused(502, `No bridge is called ${name}.`));
});

scenario('limits can only be lowered and timings must be valid', async f => {
  const make = (more: Partial<PortForwarderOptions>) => () => new PortForwarder({ links: f.net.links('a'), file: f.file('a'), enabled: true, ownPorts: () => [], log: () => {}, ...more });
  for (const limits of [{ forwards: 33 }, { streamsPerLink: 129 }, { streams: 257 }]) assert.throws(make({ limits }), /^Error: Invalid limit$/);
  for (const timings of [{ openMs: -1 }, { sendMs: Infinity }, { retryMs: NaN }]) assert.throws(make({ timings }), /^Error: Invalid timing$/);
  await make({ limits: { forwards: 32, streamsPerLink: 128, streams: 256 }, timings: { creditIdleMs: 0 } })().close();
});

scenario('flushMs is checked like the other timings', async f => {
  for (const flushMs of [-1, Infinity, NaN]) {
    assert.throws(() => new PortForwarder({ links: f.net.links('a'), file: f.file('a'), enabled: true, ownPorts: () => [], log: () => {}, timings: { flushMs } }), /^Error: Invalid timing$/);
  }
});

// --- Stopping -----------------------------------------------------------------------------------------------------------------------------

scenario('stop closes the connections on both ends and frees the port', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port), other = await f.forward(server.port);
  const { client, remote } = await f.pair(forward, server), kept = await f.pair(other, server);
  await client.echo('up');
  assert.deepEqual(await f.a.stop('00000000'), refused(404, 'No forward 00000000.'));
  assert.deepEqual(await f.a.stop(forward.id), { status: 200, body: { stopped: forward.id } });
  await Promise.all([client.whenReset(), remote.whenReset()]);
  await assertFree(forward.localPort);
  assert.deepEqual((await saved(f)).forwards.map(item => item.id), [other.id]);
  assert.deepEqual(await f.a.stop(forward.id), refused(404, `No forward ${forward.id}.`));
  await kept.client.echo('not touched');
});

scenario('stop ends connections that still wait for the dial', async f => {
  const forward = await f.forward(UNUSED);
  const gate = f.gate();
  f.net.connectHook = async () => { await gate.passed; return undefined; };
  const client = await f.client(forward.localPort);
  await waitFor(() => f.info(forward.id).connections === 1, 'a waiting connection');
  await f.a.stop(forward.id);
  await client.whenReset();
  gate.open(); await turns(10);
  assert.equal(f.net.requests.length, 0);
});

scenario('a forward in error can be stopped and is not retried', async f => {
  const busy = await occupy(f, await freePort(), '127.0.0.1');
  await saveForwards(f, entry(busy.port));
  await f.a.restore();
  assert.equal(f.info('aaaaaaaa').state, 'error');
  assert.equal((await f.a.stop('aaaaaaaa')).status, 200);
  assert.equal(f.clock.tasks.size, 0);
  await busy.free();
  f.clock.advance(60_000); await turns(20);
  await assertNothingKept(f, busy.port);
});

for (const how of ['stop', 'close', 'removal'] as const) {
  scenario(`${how} while the port of a saved forward is being checked leaves no listener and no timer`, async f => {
    const port = await f.hangingPort();
    await saveForwards(f, entry(port));
    const restored = f.a.restore();
    await waitFor(() => f.clock.has(1000), 'the check');
    let ended: Promise<unknown> = Promise.resolve();
    if (how === 'stop') ended = f.a.stop('aaaaaaaa');
    else if (how === 'close') ended = f.a.close();
    else { f.net.names.set('bridge-b', null); f.a.rosterChanged(); }
    f.clock.advance(1000);
    await Promise.all([restored, ended]); await turns(10);
    assert.equal(f.clock.tasks.size, 0, 'no retry');
    if (how === 'stop') assert.deepEqual(f.a.list(), []);
    if (how === 'removal') assert.equal(f.info('aaaaaaaa').state, 'removed');
  });

  scenario(`${how} while a retry takes the freed port leaves no listener and no timer`, async f => {
    const busy = await occupy(f, await freePort(), '127.0.0.1');
    await saveForwards(f, entry(busy.port));
    await f.a.restore();
    await busy.free();
    f.clock.advance(30_000);
    let ended: Promise<unknown> = Promise.resolve();
    if (how === 'stop') ended = f.a.stop('aaaaaaaa');
    else if (how === 'close') ended = f.a.close();
    else { f.net.names.set('bridge-b', null); f.a.rosterChanged(); }
    await ended;
    await waitFor(() => f.clock.tasks.size === 0, 'no timer');
    await turns(50);
    await assertFree(busy.port);
    if (how === 'removal') assert.equal(f.info('aaaaaaaa').state, 'removed');
  });
}

for (const how of ['stop', 'close'] as const) {
  scenario(`${how} at any step between the check of the port and the last listener leaves none`, async f => {
    // Node runs all queued ticks before the promise reactions, so a moment is some rounds of both and then some ticks.
    for (let step = 0; step < 32; step++) {
      const rounds = step >> 2, ticks = step & 3;
      const port = await freePort();
      await saveForwards(f, entry(port));
      const node = f.start('a');
      let ended: Promise<unknown> | undefined;
      f.clock.onCancel = ms => {
        if (ms !== 1000 || f.clock.has(1000) || ended) return;
        ended = (async () => {
          for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => { process.nextTick(resolve); });
          await new Promise<void>((resolve, reject) => {
            const tick = (left: number) => {
              if (left > 0) process.nextTick(tick, left - 1);
              else (how === 'stop' ? node.stop('aaaaaaaa') : node.close()).then(() => resolve(), reject);
            };
            tick(ticks);
          });
        })();
      };
      await node.restore();
      assert.ok(ended, 'the port was checked');
      await ended; await turns(3);
      f.clock.onCancel = undefined;
      await assertFree(port);
      assert.equal(f.clock.tasks.size, 0);
    }
  });
}

// --- The file -----------------------------------------------------------------------------------------------------------------------------

scenario('forwards are saved for this user only and come back without a dial', async f => {
  const server = await f.echoServer();
  const first = await f.forward(server.port), second = await f.forward(UNUSED + 1);
  const third = await f.forward(UNUSED + 2);
  await f.a.stop(second.id);
  assert.equal((await stat(f.file('a'))).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(f.file('a')))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(dirname(f.file('a'))), ['forwards.json']);
  const line = (forward: PortForwardInfo): Saved => ({ id: forward.id, localPort: forward.localPort, bridgeId: 'bridge-b', bridge: NAME, remotePort: forward.remotePort });
  assert.deepEqual(await saved(f), { version: 1, forwards: [line(first), line(third)] });
  await f.a.close();
  await assertFree(first.localPort);
  const next = f.start('a');
  assert.deepEqual(next.list(), []);
  await next.restore();
  assert.equal(f.net.connects.length, 0); assert.equal(f.net.requests.length, 0);
  assert.deepEqual(next.list().map(item => [item.id, item.localPort, item.remotePort, item.state]).sort(),
    [first, third].map(item => [item.id, item.localPort, item.remotePort, 'listening']).sort());
  await (await f.client(first.localPort)).echo('back');
  assert.deepEqual(f.net.connects.map(c => c.kind), ['on-demand']);
});

scenario('a saved forward whose port is busy is an error that retries until it listens', async f => {
  const busy = await occupy(f, await freePort(), '127.0.0.1'), free = await freePort();
  await saveForwards(f, entry(busy.port), entry(free, { id: 'bbbbbbbb' }));
  await f.a.restore();
  assert.equal(f.info('bbbbbbbb').state, 'listening');
  assert.equal(f.info('aaaaaaaa').state, 'error'); assert.equal(f.info('aaaaaaaa').detail, inUse(busy.port));
  const [firstTry] = f.clock.tasks.keys();
  f.clock.advance(30_000);
  await waitFor(() => f.clock.has(30_000) && !f.clock.tasks.has(firstTry), 'the next retry to be planned');
  assert.equal(f.info('aaaaaaaa').state, 'error');
  await busy.free();
  f.clock.advance(29_999); await turns(20);
  assert.equal(f.info('aaaaaaaa').state, 'error');
  f.clock.advance(1);
  await waitFor(() => f.info('aaaaaaaa').state === 'listening', 'the retry to succeed');
  assert.equal(f.info('aaaaaaaa').detail, undefined);
  await waitFor(() => f.clock.tasks.size === 0, 'no more retries');
  assert.equal(await reach(busy.port), 'open');
  assert.ok(f.net.connects.every(c => c.kind === 'on-demand'));
});

for (const [what, content] of [
  ['not JSON', '{"version":1,"forw'], ['of another version', { version: 2, forwards: [] }], ['not a list', { version: 1, forwards: {} }], ['null', 'null'],
] as const) {
  scenario(`a file that is ${what} is logged and treated as empty`, async f => {
    await save(f, content);
    await f.a.restore();
    assert.deepEqual(f.a.list(), []);
    assert.equal(f.lines.a.length, 1);
    const old = await readFile(f.file('a'), 'utf8');
    await chmod(f.file('a'), 0o640);
    f.setAside = 1;
    added(await f.add(UNUSED));
    assert.equal((await saved(f)).forwards.length, 1);
    const [path] = await aside(f);
    assert.equal(await readFile(path, 'utf8'), old); assert.equal((await stat(path)).mode & 0o777, 0o640);
    added(await f.add(UNUSED));
    assert.deepEqual(f.lines.a.slice(1), [`[Forward] Moved the unreadable list of saved forwards to ${path}.`]);
  });
}

scenario('a file that cannot be read is moved aside by the first change', async f => {
  // Reading a directory fails for every user on every system.
  await mkdir(f.file('a'), { recursive: true });
  await writeFile(join(f.file('a'), 'kept'), 'content');
  await f.a.restore();
  assert.equal(f.lines.a.length, 1);
  f.setAside = 1;
  const { forward } = added(await f.add(UNUSED));
  assert.deepEqual((await saved(f)).forwards.map(item => item.id), [forward.id]);
  assert.equal(await readFile(join((await aside(f))[0], 'kept'), 'utf8'), 'content');
});

scenario('an unreadable file stays where it is while nothing is saved', async f => {
  await save(f, 'broken');
  await f.a.restore();
  assert.equal((await f.a.local({ action: 'list' })).status, 200);
  assert.equal((await f.a.stop('aaaaaaaa')).status, 404);
  f.a.rosterChanged();
  await f.a.close();
  assert.equal(await readFile(f.file('a'), 'utf8'), 'broken');
  assert.deepEqual(await readdir(dirname(f.file('a'))), ['forwards.json']);
});

scenario('every unreadable file is kept, whatever is there already', async f => {
  f.setAside = 3;
  await save(f, 'first');
  added(await f.add(UNUSED));
  await f.a.close();
  await save(f, 'second');
  const taken = `${f.file('a')}.unreadable-cccccccc`;
  await writeFile(taken, 'not ours');
  // The id of the forward, a name that is taken, and one that is free.
  const next = ['bbbbbbbb', 'cccccccc', 'dddddddd'];
  const random = crypto.randomBytes;
  const restore = replace(f, crypto, 'randomBytes', ((size: number) => {
    const value = size === 4 ? next.shift() : undefined;
    return value ? Buffer.from(value, 'hex') : random(size);
  }) as typeof random);
  added(await f.add(UNUSED));
  restore();
  assert.deepEqual(next, []);
  assert.equal(await readFile(taken, 'utf8'), 'not ours');
  assert.equal(await readFile(`${f.file('a')}.unreadable-dddddddd`, 'utf8'), 'second');
  assert.deepEqual((await Promise.all((await aside(f)).map(path => readFile(path, 'utf8')))).sort(), ['first', 'not ours', 'second']);
});

for (const step of ['rename', 'writeFile'] as const) {
  scenario(`an unreadable file stays when ${step === 'rename' ? 'it cannot be moved' : 'the new one cannot be written'}, and the next change tries again`, async f => {
    await save(f, 'broken');
    await f.a.restore();
    const original = fs[step] as (...args: unknown[]) => Promise<void>, port = await freePort();
    let failed = 0;
    const restore = replace(f, fs, step, (async (...args: unknown[]) => {
      if (step === 'rename' ? args[0] === f.file('a') : basename(String(args[0])).startsWith('forwards.json.')) {
        failed++;
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      }
      return original(...args);
    }) as never);
    assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(502, 'Could not save the forward.'));
    restore();
    assert.ok(failed > 0);
    assert.deepEqual(f.a.list(), []);
    await assertFree(port);
    assert.equal(await readFile(f.file('a'), 'utf8'), 'broken');
    assert.deepEqual(await readdir(dirname(f.file('a'))), ['forwards.json']);
    assert.equal(f.lines.a.length, 1);
    f.setAside = 1;
    added(await f.add(UNUSED));
    assert.equal(await readFile((await aside(f))[0], 'utf8'), 'broken');
    assert.equal((await saved(f)).forwards.length, 1);
  });
}

scenario('an unreadable file that is gone by the first change is no obstacle', async f => {
  await save(f, 'broken');
  await f.a.restore();
  await rm(f.file('a'));
  added(await f.add(UNUSED));
  assert.equal((await saved(f)).forwards.length, 1);
  assert.equal(f.lines.a.length, 1);
});

scenario('a missing file is no forwards and nothing to log', async f => {
  await f.a.restore();
  assert.deepEqual(f.a.list(), []); assert.deepEqual(f.lines.a, []);
});

scenario('invalid and duplicate entries are skipped', async f => {
  const port = await freePort(), other = await freePort();
  const bad = (id: string, more: Record<string, unknown>) => ({ ...entry(other), id, ...more });
  await saveForwards(f, null, 'x', {}, bad('b0000001', { localPort: 0 }), bad('b0000002', { remotePort: 70000 }), bad('b0000003', { bridgeId: 5 }),
    bad('NOTHEX!!', {}), bad('b0000004', { bridge: 1 }), entry(port), entry(other));
  await f.a.restore();
  assert.deepEqual(f.a.list().map(item => [item.id, item.localPort, item.state]), [['aaaaaaaa', port, 'listening']]);
  await assertFree(other);
});

scenario('no more saved forwards than the limit are restored', async f => {
  await saveForwards(f, entry(await freePort(), { id: '00000001' }), entry(await freePort(), { id: '00000002' }), entry(await freePort(), { id: '00000003' }));
  await f.a.restore();
  assert.deepEqual(f.a.list().map(item => item.id), ['00000001', '00000002']);
}, { limits: { a: { forwards: 2 } } });

scenario('saved forwards count before restore() took their ports, and an earlier add keeps them', async f => {
  const ports = [await freePort(), await freePort()];
  await saveForwards(f, entry(ports[0]), entry(ports[1], { id: 'bbbbbbbb' }));
  assert.deepEqual(((await f.a.local({ action: 'list' })).body as PortForwardList).forwards.map(item => item.id), ['aaaaaaaa', 'bbbbbbbb']);
  const { forward } = added(await f.add(UNUSED));
  assert.deepEqual((await saved(f)).forwards.map(item => item.id).sort(), ['aaaaaaaa', 'bbbbbbbb', forward.id].sort());
  assert.deepEqual(f.a.list().map(item => item.id).sort(), ['aaaaaaaa', 'bbbbbbbb', forward.id].sort());
  for (const port of ports) await assertFree(port);
  assert.deepEqual(await f.a.add(NAME, UNUSED, await freePort()), refused(409, 'This computer already keeps 3 forwards. Stop one first.'));
  await f.a.restore();
  assert.deepEqual(f.a.list().map(item => item.state), ['listening', 'listening', 'listening']);
  for (const port of ports) assert.equal(await reach(port), 'open');
}, { limits: { a: { forwards: 3 } } });

scenario('a saved forward can be stopped before restore()', async f => {
  const ports = [await freePort(), await freePort()];
  await saveForwards(f, entry(ports[0]), entry(ports[1], { id: 'bbbbbbbb' }));
  assert.deepEqual(await f.a.stop('aaaaaaaa'), { status: 200, body: { stopped: 'aaaaaaaa' } });
  assert.deepEqual((await saved(f)).forwards.map(item => item.id), ['bbbbbbbb']);
  await f.a.restore();
  assert.deepEqual(f.a.list().map(item => [item.id, item.state]), [['bbbbbbbb', 'listening']]);
  await assertFree(ports[0]);
});

for (const together of [true, false]) {
  scenario(`restore() twice ${together ? 'at once' : 'in turn'} listens once`, async f => {
    const port = await freePort();
    await saveForwards(f, entry(port));
    if (together) await Promise.all([f.a.restore(), f.a.restore()]);
    else { await f.a.restore(); await f.a.restore(); }
    assert.deepEqual(f.a.list().map(item => [item.id, item.state]), [['aaaaaaaa', 'listening']]);
    assert.equal(f.clock.tasks.size, 0);
    assert.equal(await reach(port), 'open');
    await f.a.stop('aaaaaaaa');
    await assertFree(port);
  });
}

// --- Bridges that leave --------------------------------------------------------------------------------------------------------------------

scenario('a forward whose bridge left the roster ends for good', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, remote } = await f.pair(forward, server);
  await client.echo('up');
  f.a.rosterChanged();
  assert.equal(f.info(forward.id).state, 'listening');
  await client.echo('still up');
  f.net.names.set('bridge-b', null);
  f.a.rosterChanged();
  await Promise.all([client.whenReset(), remote.whenReset()]);
  const gone = () => {
    assert.equal(f.info(forward.id).state, 'removed');
    assert.equal(f.info(forward.id).detail, `${NAME} is no longer one of your bridges.`);
    assert.equal(f.info(forward.id).bridge.name, NAME);
  };
  gone();
  await assertFree(forward.localPort);
  await f.a.close();
  assert.equal((await saved(f)).forwards[0].removed, true);
  // It stays removed, even when the bridge is paired again.
  f.net.names.set('bridge-b', NAME);
  await f.start('a').restore();
  gone();
  await assertFree(forward.localPort);
  f.a.rosterChanged();
  gone();
  assert.equal((await f.a.stop(forward.id)).status, 200);
  assert.deepEqual((await saved(f)).forwards, []);
});

scenario('a saved forward of a bridge that left meanwhile is removed at restore', async f => {
  const port = await freePort();
  await saveForwards(f, entry(port));
  f.net.names.set('bridge-b', null);
  await f.a.restore();
  assert.equal(f.info('aaaaaaaa').state, 'removed');
  assert.equal(f.info('aaaaaaaa').bridge.name, NAME);
  await assertFree(port);
});

scenario('a forward in error stops its retries when its bridge leaves', async f => {
  const busy = await occupy(f, await freePort(), '127.0.0.1');
  await saveForwards(f, entry(busy.port));
  await f.a.restore();
  f.net.names.set('bridge-b', null);
  f.a.rosterChanged();
  assert.equal(f.info('aaaaaaaa').state, 'removed');
  assert.equal(f.clock.tasks.size, 0);
});

scenario('rosterChanged resets streams of closed links on both ends, and list shows the current name', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, remote } = await f.pair(forward, server);
  await client.echo('up');
  await waitFor(() => f.net.pending === 0, 'a quiet link');
  f.net.openLink('link-2');
  const kept = await f.pair(forward, server);
  f.net.dropLink('link-1', false);
  f.net.names.set('bridge-b', 'studio (new)');
  f.b.rosterChanged();
  await remote.whenReset();
  assert.equal(client.closed, false);
  f.a.rosterChanged();
  await client.whenReset();
  assert.equal(f.info(forward.id).bridge.name, 'studio (new)');
  assert.equal(f.info(forward.id).connections, 1);
  await kept.client.echo('other link');
});

scenario('a roster change asks once for each link', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const first = await f.pair(forward, server), second = await f.pair(forward, server);
  f.net.openLink('link-2');
  const third = await f.pair(forward, server), fourth = await f.pair(forward, server);
  for (const { client } of [first, second, third, fourth]) await client.echo('up');
  await waitFor(() => f.net.pending === 0, 'quiet links');
  f.net.asked.a = 0;
  f.a.rosterChanged();
  assert.equal(f.net.asked.a, 2);
  f.net.dropLink('link-1', false);
  f.a.rosterChanged();
  assert.equal(f.net.asked.a, 4);
  await Promise.all([first.client.whenReset(), second.client.whenReset()]);
  await third.client.echo('other link'); await fourth.client.echo('other link');
  f.b.linkClosed('a', 'link-1');
});

// --- Refusals -----------------------------------------------------------------------------------------------------------------------------

scenario('failed opens reset the client and explain themselves until one succeeds', async f => {
  let answer: () => number = () => 200;
  f.script(() => answer());
  const forward = await f.forward(UNUSED);
  const lost = `The connection to ${NAME} was lost.`;
  for (const [status, sentence] of [
    [502, `Nothing listens on port ${UNUSED} on ${NAME}.`], [504, `Port ${UNUSED} on ${NAME} did not answer.`], [403, `${NAME} does not allow forwarding port ${UNUSED}.`],
    [429, `${NAME} has too many open connections.`], [400, NOT_ACCEPTED],
    [503, `${NAME} is not ready yet. Try again in a moment.`], [409, lost], [0, lost],
  ] as const) {
    answer = () => { if (status === 0) throw new Error('broken'); return status; };
    await (await f.client(forward.localPort)).whenReset();
    assert.equal(f.info(forward.id).detail, sentence);
    assert.equal(f.info(forward.id).state, 'listening');
  }
  answer = () => 200;
  await f.lone(forward);
  assert.equal(f.info(forward.id).detail, undefined);
});

scenario('an open without an answer is given up after openMs', async f => {
  const never = f.gate<number>(200);
  f.script(() => never.passed);
  const forward = await f.forward(UNUSED);
  const client = await f.client(forward.localPort);
  await waitFor(() => f.net.requests.length === 1, 'the open');
  f.clock.advance(14_999); await turns(5);
  assert.equal(client.closed, false); assert.equal(f.net.requests[0].signal.aborted, false);
  f.clock.advance(1);
  await client.whenReset();
  assert.equal(f.net.requests[0].signal.aborted, true);
  assert.equal(f.info(forward.id).detail, `The connection to ${NAME} was lost.`);
});

const open = (port: unknown, more: Record<string, unknown> = {}) => ({ type: 'open', streamId: newId(), port, ...more });

scenario('B answers 502 when nothing listens and 200 when something does', async f => {
  const server = await f.echoServer();
  assert.deepEqual(await f.b.handle('a', 'link-1', open(await freePort())), { status: 502 });
  assert.equal(f.net.holds.b, 0);
  const body = open(server.port);
  assert.deepEqual(await f.b.handle('a', 'link-1', body), { status: 200 });
  assert.equal(f.net.holds.b, 1);
  assert.deepEqual(await f.b.handle('a', 'link-1', body), { status: 409 }, 'a known stream id');
  assert.equal(f.net.inject('b', body.streamId as string, RESET), true);
  await (await server.next()).whenReset();
});

scenario('B gives up a connect after connectMs', async f => {
  const port = await f.hangingPort();
  let status = 0;
  const answer = f.b.handle('a', 'link-1', open(port)).then(result => { status = result.status; });
  await waitFor(() => f.clock.has(5000), 'the connect timer');
  f.clock.advance(4999); await turns(10);
  assert.equal(status, 0);
  f.clock.advance(1);
  await answer;
  assert.equal(status, 504);
  assert.equal(f.net.holds.b, 0); assert.equal(f.clock.tasks.size, 0);
});

scenario('B refuses every body but the exact one', async f => {
  const server = await f.server();
  const v1 = 'c232ab00-9414-11ec-b3c8-9f6bdeced846';
  for (const body of [
    null, undefined, [], 'open', {}, open(server.port, { type: 'close' }), open(server.port, { extra: 1 }), open(server.port, { host: '10.0.0.1' }),
    open(server.port, { streamId: newId().toUpperCase() }), open(server.port, { streamId: v1 }), open(server.port, { streamId: 'x' }), open(server.port, { streamId: 7 }),
    { type: 'open', port: server.port }, { type: 'open', streamId: newId() }, open(0), open(65536), open(-1), open(80.5), open(String(server.port)), open(null),
  ]) assert.deepEqual(await f.b.handle('a', 'link-1', body), { status: 400 }, JSON.stringify(body));
  assert.deepEqual(await server.settled(), []);
});

scenario('B refuses everything while forwarding is off, but forwards its own', async f => {
  const server = await f.echoServer();
  assert.deepEqual(await f.b.handle('a', 'link-1', open(server.port)), { status: 403 });
  assert.deepEqual(await f.b.handle('a', 'link-1', open('bad')), { status: 400 }, 'the body is checked first');
  assert.deepEqual(await server.settled(), []);
  const forward = await f.forward(server.port, 'b');
  await (await f.client(forward.localPort)).echo('the other way');
}, { enabled: false });

let own: number[] = [];
scenario('B refuses ports the bridge itself listens on, read at every open', async f => {
  const server = await f.server();
  own = [server.port];
  assert.deepEqual(await f.b.handle('a', 'link-1', open(server.port)), { status: 403 });
  assert.deepEqual(await server.settled(), []);
  own = [];
  assert.deepEqual(await f.b.handle('a', 'link-1', open(server.port)), { status: 200 });
  f.lossy = true;
}, { ownPorts: () => new Set(own) });

scenario('B refuses the local port of its own forward, which would be a loop', async f => {
  const forward = await f.forward(UNUSED, 'b');
  assert.deepEqual(await f.b.handle('a', 'link-1', open(forward.localPort)), { status: 403 });
  await f.b.stop(forward.id);
  assert.deepEqual(await f.b.handle('a', 'link-1', open(forward.localPort)), { status: 502 });
});

scenario('B refuses a link that is not open', async f => {
  const server = await f.server();
  assert.deepEqual(await f.b.handle('a', 'link-9', open(server.port)), { status: 403 });
  assert.deepEqual(await f.b.handle('mallory', 'link-1', open(server.port)), { status: 403 });
  assert.deepEqual(await server.settled(), []);
});

scenario('B answers 429 at its limit per link and at its limit in all, and frees the slots', async f => {
  const server = await f.server();
  f.net.openLink('link-2'); f.net.openLink('link-3');
  const status = async (channel: string, body = open(server.port)) => (await f.b.handle('a', channel, body)).status;
  const first = open(server.port);
  assert.equal(await status('link-1', first), 200); assert.equal(await status('link-1'), 200);
  assert.equal(await status('link-1'), 429, 'per link');
  assert.equal(await status('link-2'), 200);
  assert.equal(await status('link-3'), 429, 'in all');
  assert.equal(f.net.holds.b, 3);
  f.net.inject('b', first.streamId as string, RESET, undefined, 'a', 'link-1');
  await turns(5);
  assert.equal(await status('link-3'), 200);
  f.lossy = true;
}, { limits: { b: { streamsPerLink: 2, streams: 3 } } });

scenario('A resets connections beyond its limits at once', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const first = await f.pair(forward, server), second = await f.pair(forward, server);
  await (await f.client(forward.localPort)).whenReset();
  assert.equal(f.net.requests.length, 2, 'the limit per link');
  f.net.openLink('link-2');
  const third = await f.pair(forward, server);
  const connects = f.net.connects.length;
  await (await f.client(forward.localPort)).whenReset();
  assert.equal(f.net.connects.length, connects, 'no dial at the limit in all');
  for (const pair of [first, second, third]) await pair.client.echo('fine');
}, { limits: { a: { streamsPerLink: 2, streams: 3 } } });

// --- A links adapter that fails ---------------------------------------------------------------------------------------------------------

for (const fault of ['connect', 'null', 'isOpen', 'hold', 'bridgeName'] as const) {
  const what = fault === 'null' ? 'connect() without a result' : `${fault}() that throws`;
  scenario(`${what} closes the connection and keeps no slot`, async f => {
    const server = await f.echoServer();
    const forward = await f.forward(server.port);
    f.net.broken.a.add(fault);
    // The name is only needed to say what went wrong.
    if (fault === 'bridgeName') f.net.requestHook = async () => ({ status: 502 });
    f.lossy = fault === 'isOpen'; // Without isOpen() A cannot tell B.
    for (let i = 0; i < 3; i++) {
      const client = await f.client(forward.localPort);
      client.socket.write('anyone?');
      await client.whenClosed();
    }
    await waitFor(() => f.net.holds.a === 0 && f.net.pending === 0, 'the failed connections to be released');
    f.net.broken.a.clear(); f.net.requestHook = undefined;
    await turns(5);
    assert.equal(f.info(forward.id).connections, 0);
    await (await f.client(forward.localPort)).echo('works again');
  }, { limits: { a: { streams: 2 } } });

  scenario(`${what} fails an add, which creates nothing`, async f => {
    const port = await freePort();
    f.net.broken.a.add(fault);
    // isOpen() is asked when the probe has failed.
    if (fault === 'isOpen') f.net.requestHook = async () => { throw new Error('no answer'); };
    for (let i = 0; i < 3; i++) assert.deepEqual(await f.a.add(NAME, UNUSED, port), refused(502, `The connection to ${NAME} was lost. Try again.`));
    f.net.broken.a.clear(); f.net.requestHook = undefined;
    assert.equal(f.net.holds.a, 0);
    await assertNothingKept(f, port);
    added(await f.add(UNUSED));
  }, { limits: { a: { streams: 2, forwards: 1 } } });
}

let portsBroken = false;
for (const fault of ['hold', 'isOpen', 'ownPorts'] as const) {
  scenario(`B answers 403 when ${fault}() throws, and keeps no slot`, async f => {
    const server = await f.echoServer();
    if (fault === 'ownPorts') portsBroken = true; else f.net.broken.b.add(fault);
    for (let i = 0; i < 3; i++) assert.deepEqual(await f.b.handle('a', 'link-1', open(server.port)), { status: 403 });
    portsBroken = false; f.net.broken.b.clear();
    assert.equal(f.net.holds.b, 0); assert.equal(f.clock.tasks.size, 0);
    for (const conn of await server.settled()) await conn.whenClosed();
    await (await f.client((await f.forward(server.port)).localPort)).echo('works again');
  }, { limits: { b: { streams: 2 } }, ownPorts: () => { if (portsBroken) throw new Error('no ports'); return []; } });
}

// --- Logs ---------------------------------------------------------------------------------------------------------------------------------

scenario('A logs each reason once per forward and never what was sent', async f => {
  const port = await freePort();
  const one = await f.forward(port), two = await f.forward(port);
  f.lines.a.length = 0;
  for (let i = 0; i < 10; i++) {
    const client = await f.client(one.localPort);
    client.socket.write('hunter2');
    await client.whenReset();
  }
  assert.equal(f.lines.a.length, 1, f.lines.a.join('\n'));
  assert.ok(f.lines.a[0].startsWith(`[Forward] ${NAME} port ${port}: `), f.lines.a[0]);
  await (await f.client(two.localPort)).whenReset();
  assert.equal(f.lines.a.length, 2);
  f.net.connectHook = async () => ({ error: 'asleep\n[Forward] forged' });
  await (await f.client(one.localPort)).whenReset(); await (await f.client(one.localPort)).whenReset();
  assert.equal(f.lines.a.length, 3);
  assert.doesNotMatch([...f.lines.a, ...f.lines.b].join(''), /hunter2/);
  for (const line of f.lines.a) assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/);
});

scenario('B logs a refused bridge by name, or by endpoint id when the name is unknown', async f => {
  const refuse = async (port: number) => { assert.equal((await f.b.handle('a', 'link-1', open(port))).status, 403); };
  f.net.names.set('a', NAMES.a);
  await refuse(1000);
  f.net.names.set('a', 'renamed');
  await refuse(1000);
  f.net.names.set('a', null);
  await refuse(1001);
  f.net.names.set('a', undefined);
  await refuse(1002);
  f.net.broken.b.add('bridgeName');
  await refuse(1003);
  f.net.broken.b.clear();
  const why = 'The bridge uses this port itself.';
  assert.deepEqual(f.lines.b, [`[Forward] ${NAMES.a} port 1000: ${why}`, `[Forward] a port 1001: ${why}`, `[Forward] a port 1002: ${why}`, `[Forward] a port 1003: ${why}`]);
}, { ownPorts: () => [1000, 1001, 1002, 1003] });

scenario('B logs each reason once per bridge and port, and at most 256 lines', async f => {
  for (let i = 0; i < 5; i++) assert.equal((await f.b.handle('a', 'link-1', open(1000))).status, 403);
  assert.equal(f.lines.b.length, 1);
  assert.match(f.lines.b[0], /^\[Forward\] .+ port 1000: ./);
  for (let port = 1001; port <= 1400; port++) await f.b.handle('a', 'link-1', open(port));
  assert.equal(f.lines.b.length, 256);
}, { ownPorts: function* () { for (let port = 1000; port <= 1400; port++) yield port; } });

