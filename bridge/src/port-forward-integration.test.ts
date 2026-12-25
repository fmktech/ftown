import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type RequestListener } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MARKER, cut, openLan, options, trio, type Bridge } from './peer-trio-fixtures.test.js';
import { freePort, hasIPv6, listen } from './port-forward-fixtures.test.js';
import { PORT_FORWARD_MAX_REQUESTS } from './port-forward-links.js';
import { steadyClock } from './steady-clock.test.js';
import {
  PORT_FORWARD_LOCAL, PORT_FORWARD_RESET, PORT_FORWARD_WIRE, type PortForwardAdded, type PortForwardList, type PortForwardOpen,
  type PortForwardTimings,
} from './port-forward-protocol.js';
import type { BridgePointer } from './wire-types.js';

/** `ftown forward` between complete bridges on real sockets, driven by the command itself where a user would. */

const MIB = 1024 ** 2;
const GREETING = 'hello from Desk';

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** An HTTP server on Desk's loopback. It greets, echoes bodies, and echoes whatever follows an upgrade. */
async function serve(t: TestContext, respond: RequestListener = (req, res) => {
  if (req.method === 'POST') req.pipe(res); else res.end(GREETING);
}) {
  const server = createServer(respond), upgraded: Socket[] = [];
  let connections = 0;
  server.on('connection', () => { connections++; });
  server.on('upgrade', (_req, socket: Socket) => {
    upgraded.push(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
    socket.pipe(socket);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    for (const socket of upgraded) socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, upgraded, connections: () => connections };
}

/** Rejects while anything listens on the port, which comes from freePort(), so no other program takes it. */
async function assertFree(port: number): Promise<void> {
  for (const host of hasIPv6 ? ['127.0.0.1', '::1'] : ['127.0.0.1']) {
    const server = createTcpServer();
    await listen(server, port, host, host === '::1');
    server.close();
    await once(server, 'close');
  }
}

/** One request on a connection of its own. */
async function http(url: string, body?: Buffer): Promise<{ status?: number; body: Buffer }> {
  const sent = request(url, { method: body ? 'POST' : 'GET', agent: false });
  sent.end(body);
  const [response] = await once(sent, 'response') as [IncomingMessage];
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return { status: response.statusCode, body: Buffer.concat(chunks) };
}
const local = (port: number, path = '/') => `http://127.0.0.1:${port}${path}`;
const greets = async (port: number) => assert.equal((await http(local(port))).body.toString(), GREETING);

/** A connection that stays open after an upgrade, as a WebSocket does. */
async function upgrade(t: TestContext, port: number) {
  const sent = request(local(port), { agent: false, headers: { Connection: 'Upgrade', Upgrade: 'echo' } });
  sent.end();
  const [response, socket, head] = await once(sent, 'upgrade') as [IncomingMessage, Socket, Buffer];
  assert.deepEqual([response.statusCode, head.length], [101, 0]);
  t.after(() => { socket.destroy(); });
  const failed = new Promise<NodeJS.ErrnoException>(resolve => { socket.once('error', resolve); });
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  return { failed, async echoes(line: string): Promise<void> {
    socket.write(`${line}\n`);
    assert.deepEqual(await lines.next(), { done: false, value: line });
  } };
}

/** Runs the real command as a user of `from` does: another process that knows only the pointer the bridge left. */
async function commandLine(t: TestContext, from: Bridge) {
  const home = await mkdtemp(join(tmpdir(), 'ftown-forward-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pointer: BridgePointer = { port: from.localApiPort, token: randomBytes(16).toString('hex'), dataDir: from.dataDir, ownerId: from.security.endpoint.ownerId,
    endpoint: from.security.endpoint, bridgeId: from.id, pid: process.pid, startedAt: new Date().toISOString() };
  await writeFile(join(from.dataDir, 'bridge.json'), JSON.stringify(pointer), { mode: 0o600 });
  const cli = fileURLToPath(new URL('./ftown-cli.ts', import.meta.url));
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: home, FTOWN_DATA_DIR: from.dataDir };
  return (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve, reject) => {
    execFile(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'forward', ...args], { env, signal: t.signal }, (error, out, err) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ code: error ? Number(error.code) : 0, out, err });
    });
  });
}
type Command = Awaited<ReturnType<typeof commandLine>>;

async function listed(command: Command): Promise<PortForwardList['forwards']> {
  const { code, out, err } = await command('list', '--json');
  assert.deepEqual([code, err], [0, '']);
  return (JSON.parse(out) as PortForwardList).forwards;
}

/** A forward from Studio to Desk, without the command. */
async function forward(a: Bridge, port: number): Promise<PortForwardAdded> {
  const { status, body } = await a.ports.add('Desk', port, await freePort());
  assert.equal(status, 200, JSON.stringify(body));
  return body as PortForwardAdded;
}

/** The streams Desk is asked to open from now on: which link each request came on, and the frames that follow on it. */
function streamsAt(t: TestContext, b: Bridge) {
  const asked = t.mock.method(b.ports, 'handle').mock, frames = t.mock.method(b.links, 'receiveBinary').mock;
  return () => asked.calls.map(({ arguments: [, channel, body] }) => {
    const id = Buffer.from((body as PortForwardOpen).streamId.replaceAll('-', ''), 'hex');
    return { channel, frames: frames.calls.map(call => call.arguments).filter(([, , frame]) => frame.subarray(0, 16).equals(id)) };
  });
}

/** Ends A's wait for the answers to its open requests when told; in the trio it never ends by itself. */
function giveUpOnDemand(a: Bridge): () => void {
  const { timing } = a.ports as unknown as { timing: PortForwardTimings };
  const { openMs, setTimer } = timing, waits = new Set<() => void>();
  timing.setTimer = (callback, delayMs) => {
    if (delayMs !== openMs) return setTimer(callback, delayMs);
    waits.add(callback);
    return () => { waits.delete(callback); };
  };
  return () => { for (const over of [...waits]) over(); };
}

/** Nothing the other end sends on the current LAN link arrives any more, not even what is on its way. */
function deafen(end: Bridge, other: Bridge): void {
  const { links } = end.links as unknown as { links: Set<{ inboundChannel: string; dc: { onMessage(listener: () => void): void } }> };
  // Links are named by the channel their owner receives on, which is the one the other end's requests are sealed for.
  const link = [...links].find(candidate => candidate.inboundChannel === other.links.channel(end.id, true));
  assert.ok(link);
  link.dc.onMessage(() => {});
}

/** A connection that is expected to fail. */
async function assertReset(port: number): Promise<void> {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  await assert.rejects(once(socket.resume(), 'close'), { code: 'ECONNRESET' });
}

/** What `end` still keeps for connections to or from `other`. */
function kept(end: Bridge, other: Bridge) {
  const { streams, slots } = end.ports as unknown as { streams: Map<string, unknown>; slots: Set<unknown> };
  const { links } = end.links as unknown as { links: Set<{ peer: { bridgeId: string }; holds: number }> };
  return { streams: streams.size, slots: slots.size, holds: [...links].filter(link => link.peer.bridgeId === other.id).map(link => link.holds) };
}

/** Checks a GET and a large POST, whose body and answer hold the marker. */
async function transfers(url: string): Promise<void> {
  assert.deepEqual(await http(url), { status: 200, body: Buffer.from(GREETING) });
  const body = Buffer.concat([Buffer.from(MARKER.repeat(MIB / 32)), randomBytes(MIB)]);
  const answer = await http(url, body);
  assert.deepEqual([answer.status, answer.body.length, sha256(answer.body)], [200, body.length, sha256(body)]);
}

test('the command opens a port of another bridge over LAN, lists it and stops it', options, async t => {
  const { a, b } = await trio(t);
  await openLan(a, b);
  const { port, connections } = await serve(t), localPort = await freePort(), command = await commandLine(t, a);
  const onA = t.mock.method(a.api, 'dispatchSecure').mock, onB = t.mock.method(b.api, 'dispatchSecure').mock;

  const added = await command(String(port), '--bridge', 'Desk', '--local-port', String(localPort));
  assert.deepEqual([added.code, added.err], [0, '']);
  const [headline, hint] = added.out.split('\n');
  assert.equal(headline, `http://localhost:${localPort} -> Desk port ${port} (LAN)`);
  const id = /^Stop it with: ftown forward stop ([0-9a-f]{8})$/.exec(hint)?.[1];
  assert.ok(id, added.out);

  await transfers(headline.split(' ')[0]);
  const [item, ...others] = await listed(command);
  assert.deepEqual([item.id, item.localPort, item.bridge, item.remotePort, item.state, item.detail, others],
    [id, localPort, { id: b.id, name: 'Desk' }, port, 'listening', undefined, []]);
  assert.ok(item.bytesSent >= 2 * MIB && item.bytesReceived >= 2 * MIB, `${item.bytesSent} sent, ${item.bytesReceived} received`);

  assert.deepEqual(await command('stop', id), { code: 0, out: `Stopped forward ${id}.\n`, err: '' });
  await assertFree(localPort);
  assert.deepEqual(await listed(command), []);

  const seen = (calls: typeof onA.calls) => calls.map(({ arguments: [{ principal, envelope, application: { route } }] }) =>
    [principal.endpoint.kind, principal.endpoint.id, envelope.channel, route.kind === 'http' && `${route.method} ${route.path}`]);
  const [{ arguments: [{ principal: cli }] }] = onA.calls;
  assert.deepEqual(seen(onA.calls), Array(4).fill(['local-cli', cli.endpoint.id, `local-http:${a.id}`, `POST ${PORT_FORWARD_LOCAL}`]));
  // The check of the port, the GET and the POST.
  assert.deepEqual(seen(onB.calls), Array(3).fill(['bridge', a.endpoint, a.links.channel(b.id, true), `POST ${PORT_FORWARD_WIRE}`]));
  assert.equal(connections(), 3);
});

test('the command reaches a bridge through a third, which carries the connections without seeing into them', options, async t => {
  const { a, b, c, carried, handledByC } = await trio(t);
  const { port } = await serve(t), localPort = await freePort(), command = await commandLine(t, a);
  const handed = t.mock.method(a.links, 'sendOnLink').mock, onC = t.mock.method(c.ports, 'handle').mock;
  const added = await command(String(port), '--bridge', 'Desk', '--local-port', String(localPort));
  assert.deepEqual([added.code, added.err], [0, '']);
  assert.equal(added.out.split('\n')[0], `http://localhost:${localPort} -> Desk port ${port} (via Hub)`);

  const before = carried();
  await transfers(local(localPort));
  assert.ok(carried() - before >= 2 * MIB, `${carried() - before} bytes went through C`);
  assert.ok(handed.calls.some(call => call.arguments[2].includes(MARKER)), 'the frames A hands to its link hold the marker in the clear');
  assert.ok(!handledByC().some(frame => frame.includes(MARKER)), 'C handled plaintext');
  assert.equal(onC.callCount(), 0);
  for (const [end, other] of [[a, b], [b, a]]) {
    assert.deepEqual([end.links.network(other.id), end.links.via(other.id), end.links.protection(other.id)], ['forwarded', c.id, 'pinned-pq-tls']);
  }
});

test('an open connection stays on its forwarded link when a LAN link opens, and the next one uses LAN', options, async t => {
  const { a, b } = await trio(t);
  const { port } = await serve(t);
  const { forward: { localPort }, network, via } = await forward(a, port);
  assert.deepEqual([network, via], ['forwarded', 'Hub']);
  const streams = streamsAt(t, b);

  const socket = await upgrade(t, localPort);
  await socket.echoes('before');
  await openLan(a, b);
  await socket.echoes('beside');
  await greets(localPort);
  await socket.echoes('after');

  const [first, second, ...others] = streams();
  assert.deepEqual(others, []);
  assert.equal(second.channel, a.links.channel(b.id, true));
  assert.notEqual(first.channel, second.channel);
  for (const [stream, physical] of [[first, false], [second, true]] as const) {
    assert.ok(stream.frames.length > 0);
    // B names the link by the channel it receives on, which is the one A's requests are sealed for.
    for (const [endpoint, channel, , direct] of stream.frames) assert.deepEqual([endpoint, channel, direct], [a.endpoint, stream.channel, physical]);
  }
});

for (const network of ['lan', 'forwarded'] as const) {
  test(`losing the ${network} link resets open connections, and the next connection dials again`, options, async t => {
    const { a, b } = await trio(t);
    if (network === 'lan') await openLan(a, b);
    const { port, upgraded } = await serve(t);
    const added = await forward(a, port);
    assert.equal(added.network, network);
    const { localPort } = added.forward, streams = streamsAt(t, b);
    const socket = await upgrade(t, localPort);
    await socket.echoes('before');
    const ended = new Promise(resolve => { upgraded[0].once('close', resolve); });

    await cut(a, b);
    assert.equal((await socket.failed).code, 'ECONNRESET');
    await ended;
    assert.deepEqual(a.ports.list().map(item => [item.state, item.connections, item.detail]), [['listening', 0, 'The connection to Desk was lost.']]);

    const dialed = t.mock.method(a.control, 'connectDirect').mock;
    await greets(localPort);
    assert.deepEqual(dialed.calls.map(call => call.arguments), [[b.id, 'on-demand']]);
    const [first, second] = streams();
    assert.notEqual(second.channel, first.channel);
    assert.deepEqual(a.ports.list().map(item => item.detail), [undefined]);
  });
}

test('a hundred connections opened at once are all answered', options, async t => {
  const { a, b } = await trio(t);
  await openLan(a, b);
  const count = 100;
  // Every answer waits until all requests are there, so all connections are open together.
  const held: (() => void)[] = [];
  const { port, connections } = await serve(t, (req, res) => {
    held.push(() => { res.end(req.url); });
    if (held.length === count) for (const answer of held) answer();
  });
  const { forward: { localPort } } = await forward(a, port);
  const before = connections();

  // B answers no open request until as many wait as A may send.
  const handle = b.ports.handle.bind(b.ports);
  const full = Promise.withResolvers<void>();
  let waiting = 0, most = 0;
  t.mock.method(b.ports, 'handle', async (...args: Parameters<typeof handle>) => {
    most = Math.max(most, ++waiting);
    if (waiting === PORT_FORWARD_MAX_REQUESTS) full.resolve();
    await full.promise;
    try { return await handle(...args); } finally { waiting--; }
  });
  const paths = Array.from({ length: count }, (_, index) => `/${index}`);
  const answers = await Promise.all(paths.map(path => http(local(localPort, path))));
  assert.deepEqual(answers.map(({ status, body }) => [status, body.toString()]), paths.map(path => [200, path]));
  assert.equal(connections() - before, count);
  assert.equal(most, PORT_FORWARD_MAX_REQUESTS);
});

test('a connection opened after the other end gave up on it is closed again', options, async t => {
  const { a, b } = await trio(t);
  await openLan(a, b);
  const server = createTcpServer(), ended: (string | undefined)[] = [];
  let open = 0;
  server.on('connection', socket => {
    let code: string | undefined;
    open++;
    socket.on('error', (error: NodeJS.ErrnoException) => { code = error.code; });
    socket.on('close', () => { open--; ended.push(code); server.emit('ended'); });
    socket.resume();
  });
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endings = async (count: number) => { while (ended.length < count) await once(server, 'ended', { signal: t.signal }); };
  const { forward: { localPort } } = await forward(a, (server.address() as AddressInfo).port);
  // The check of the port is over on both ends.
  await endings(1);

  const giveUp = giveUpOnDemand(a), late = Promise.withResolvers<void>();
  const execute = b.links.execute.bind(b.links), receive = b.links.receiveBinary.bind(b.links);
  t.mock.method(b.links, 'execute', async (...args: Parameters<typeof execute>) => {
    // The request reached B, which admits it only after the RESET that follows it.
    giveUp();
    await late.promise;
    return execute(...args);
  });
  t.mock.method(b.links, 'receiveBinary', (...args: Parameters<typeof receive>) => {
    receive(...args);
    if (args[2][16] === PORT_FORWARD_RESET) late.resolve();
  });
  const answers = t.mock.method(b.ports, 'handle').mock;
  await assertReset(localPort);
  await endings(2);
  assert.deepEqual(await Promise.all(answers.calls.map(call => call.result)), [{ status: 200 }]);
  assert.deepEqual([ended[1], ended.length, open], ['ECONNRESET', 2, 0]);
  for (const [end, other] of [[a, b], [b, a]]) assert.deepEqual(kept(end, other), { streams: 0, slots: 0, holds: [0] });
  assert.equal(a.ports.list()[0].connections, 0);
});

test('a link whose other end went silent is closed, and the next connection dials again', options, async t => {
  const { a, b } = await trio(t);
  await openLan(a, b);
  const { port } = await serve(t);
  const { forward: { localPort } } = await forward(a, port);
  const silent = a.links.channel(b.id, true);
  deafen(a, b);
  const giveUp = giveUpOnDemand(a), exchange = a.links.exchange.bind(a.links);
  // Both waits are 15 s: A gives up as soon as the request is sent, and the link counts as silent right after.
  const hurried = t.mock.method(a.links, 'exchange', (...[bridgeId, packet, timeoutMs, closeOnTimeout, silentMs]: Parameters<typeof exchange>) => {
    const answer = exchange(bridgeId, packet, timeoutMs, closeOnTimeout, silentMs && 1);
    giveUp();
    return answer;
  }).mock;

  await assertReset(localPort);
  await Promise.all([[a, b], [b, a]].map(([end, other]) => end.until(() => end.links.channel(other.id) === null)));
  assert.equal(hurried.callCount(), 1);
  hurried.restore();
  assert.deepEqual(a.ports.list().map(item => [item.state, item.connections, item.detail]), [['listening', 0, 'The connection to Desk was lost.']]);

  const dialed = t.mock.method(a.control, 'connectDirect').mock;
  await greets(localPort);
  assert.deepEqual(dialed.calls.map(call => call.arguments), [[b.id, 'on-demand']]);
  assert.notEqual(a.links.channel(b.id), silent);
  assert.deepEqual(a.ports.list().map(item => item.detail), [undefined]);
});

test('a bridge with port forwarding turned off refuses, and the command says so', options, async t => {
  const { a, b } = await trio(t, true, { 'desk-0001': { FTOWN_PORT_FORWARD: '0' } });
  await openLan(a, b);
  const { port, connections } = await serve(t), localPort = await freePort(), command = await commandLine(t, a);
  assert.deepEqual(await command(String(port), '--bridge', 'Desk', '--local-port', String(localPort)),
    { code: 1, out: '', err: `Desk does not allow forwarding port ${port}.\n` });
  assert.equal(connections(), 0);
  assert.deepEqual(a.ports.list(), []);
  await assertFree(localPort);
});

test('the ports a bridge itself listens on are refused, and nothing connects to them', options, async t => {
  const { a, b } = await trio(t);
  await openLan(a, b);
  const command = await commandLine(t, a), localPort = await freePort();
  const asked = t.mock.method(b.ports, 'handle').mock;
  let connections = 0;
  b.api.getHttpServer()!.on('connection', () => { connections++; });
  for (const port of [b.localApiPort, b.lan.port]) {
    assert.deepEqual(await command(String(port), '--bridge', 'Desk', '--local-port', String(localPort)),
      { code: 1, out: '', err: `Desk does not allow forwarding port ${port}.\n` });
  }
  assert.deepEqual(await Promise.all(asked.calls.map(call => call.result)), [{ status: 403 }, { status: 403 }]);
  assert.equal(connections, 0);
  assert.deepEqual(a.ports.list(), []);
  await assertFree(localPort);
});

test('a forward returns after a restart and dials once a connection arrives', options, async t => {
  const { a, b } = await trio(t);
  const { port } = await serve(t);
  const { forward: { id, localPort } } = await forward(a, port);
  await greets(localPort);
  await cut(a, b);
  const dialed = t.mock.method(a.control, 'connectDirect').mock;
  await a.restartPorts();
  assert.deepEqual(a.ports.list(), [{ id, localPort, bridge: { id: b.id, name: 'Desk' }, remotePort: port, state: 'listening', connections: 0,
    bytesSent: 0, bytesReceived: 0 }]);
  assert.deepEqual([dialed.callCount(), a.links.channel(b.id)], [0, null]);
  await greets(localPort);
  assert.deepEqual(dialed.calls.map(call => call.arguments), [[b.id, 'on-demand']]);
  assert.equal(a.links.network(b.id), 'forwarded');
});

test('the command names the reason when the other bridge cannot be reached', options, async t => {
  steadyClock(t);
  const { a, b } = await trio(t, false);
  const command = await commandLine(t, a), localPort = await freePort();
  const failed = await command('3000', '--bridge', 'Desk', '--local-port', String(localPort));
  assert.deepEqual(failed, { code: 1, out: '', err: `${a.control.connectionError(b.id)}\n` });
  assert.equal(failed.err, 'Desk did not answer. No other bridge could forward either.\n');
  assert.deepEqual(await command('list'), { code: 0, out: 'No forwards.\n', err: '' });
  await assertFree(localPort);
});
