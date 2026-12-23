import { strict as assert } from 'node:assert';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DAY, credit, digest, freePort, hasIPv6, newId, reach, scenario, sendBulk, turns, waitFor, type End, type Fixture } from './port-forward-fixtures.test.js';
import {
  PORT_FORWARD_CREDIT as CREDIT, PORT_FORWARD_CREDIT_BATCH, PORT_FORWARD_CREDIT_FRAMES, PORT_FORWARD_DATA as DATA, PORT_FORWARD_FIN as FIN,
  PORT_FORWARD_MAX_FRAME, PORT_FORWARD_MAX_PAYLOAD, PORT_FORWARD_MAX_UNCREDITED_FRAMES, PORT_FORWARD_RESET as RESET, PORT_FORWARD_WINDOW,
} from './port-forward-protocol.js';

const MiB = 1024 * 1024;
const noIPv6 = !hasIPv6 && '::1 is not available';
const NAME = 'mac-studio.local';

/** Injects DATA in the largest frames, all within one loop turn. */
function injectBytes(f: Fixture, to: End, id: string, bytes: number): void {
  for (let left = bytes; left > 0; left -= PORT_FORWARD_MAX_PAYLOAD) f.net.inject(to, id, DATA, Buffer.alloc(Math.min(left, PORT_FORWARD_MAX_PAYLOAD), 'x'));
}
/** The sender stands at its window: the next frame, which may be a full one, does not fit any more. */
const isFull = (f: Fixture, from: End, id: string) => f.net.outstanding(from, id).bytes > PORT_FORWARD_WINDOW - PORT_FORWARD_MAX_PAYLOAD;
const creditedBy = (f: Fixture, end: End, id: string) => f.net.frames(end, id, CREDIT).reduce((sum, s) => sum + s.payload.readUInt32BE(), 0);

// --- Whole connections -------------------------------------------------------------------------------------------------------------

scenario('32 MiB each way arrive intact while a second connection keeps its small round trips', async f => {
  f.net.keepPayloads = true;
  const server = await f.server(undefined, { paused: true });
  const forward = await f.forward(server.port);
  const bulk = await f.pair(forward, server, true), small = await f.pair(forward, server);
  small.remote.socket.on('data', chunk => { small.remote.socket.write(chunk); });
  let moved = 0;
  f.net.onDeliver = send => { if (send.id === bulk.id) moved += send.size; send.payload = send.kind === DATA ? Buffer.alloc(0) : send.payload; };
  const last = f.gate();
  const work = Promise.all([
    sendBulk(bulk.client, 32 * MiB, last.passed), sendBulk(bulk.remote, 32 * MiB, last.passed), digest(bulk.remote, 32 * MiB), digest(bulk.client, 32 * MiB),
  ]);
  await waitFor(() => moved > 2 * MiB, 'the large transfer to run');
  let worst = 0;
  for (let i = 0; i < 20; i++) {
    const before = moved;
    await small.client.echo(`round trip ${i};`);
    worst = Math.max(worst, moved - before);
  }
  assert.ok(worst < 16 * MiB, `a round trip waited for ${worst} bytes of the other connection`);
  last.open();
  const [up, down, upSeen, downSeen] = await work;
  assert.equal(upSeen, up); assert.equal(downSeen, down);
  assert.equal(f.info(forward.id).bytesSent, 32 * MiB + small.client.total);
  assert.equal(f.info(forward.id).bytesReceived, 32 * MiB + small.client.total);
});

scenario('an HTTP request and its response pass through', async f => {
  const web = createHttpServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(part)).on('end', () => {
      res.writeHead(201, { 'x-path': req.url }); res.end(Buffer.concat([Buffer.from('got:'), ...parts]));
    });
  });
  web.headersTimeout = web.requestTimeout = 0;
  await new Promise<void>(resolve => { web.listen(0, '127.0.0.1', resolve); });
  f.cleanup(() => new Promise<void>(resolve => { web.close(() => resolve()); web.closeAllConnections(); }));
  const forward = await f.forward((web.address() as AddressInfo).port);
  const body = Buffer.alloc(300_000, 'body');
  const answer = await new Promise<{ status?: number; path: unknown; body: Buffer }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: forward.localPort, path: '/hello?x=1', method: 'POST', agent: false }, res => {
      const parts: Buffer[] = [];
      res.on('data', part => parts.push(part)).on('error', reject)
        .on('end', () => resolve({ status: res.statusCode, path: res.headers['x-path'], body: Buffer.concat(parts) }));
    });
    req.on('error', reject); req.end(body);
  });
  assert.equal(answer.status, 201); assert.equal(answer.path, '/hello?x=1');
  assert.ok(answer.body.equals(Buffer.concat([Buffer.from('got:'), body])));
});

scenario('an upgraded connection survives a quiet day without any timer and still works', async f => {
  const web = createHttpServer();
  web.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', chunk => { socket.write(chunk); });
    f.cleanup(() => socket.destroy());
  });
  web.headersTimeout = web.requestTimeout = 0;
  await new Promise<void>(resolve => { web.listen(0, '127.0.0.1', resolve); });
  f.cleanup(() => { web.close(); });
  const forward = await f.forward((web.address() as AddressInfo).port);
  const client = await f.client(forward.localPort);
  client.socket.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n');
  const head = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n';
  assert.equal(await client.text(head.length), head);
  await client.echo('before');
  await waitFor(() => f.clock.tasks.size === 0 && f.net.pending === 0, 'no timer on a quiet connection');
  f.clock.advance(DAY);
  await turns(20);
  assert.equal(f.info(forward.id).connections, 1);
  assert.deepEqual(f.net.holds, { a: 1, b: 1 });
  await client.echo('a day later');
});

scenario('a server that speaks first is heard in order, although its DATA beats the answer', async f => {
  const server = await f.server(conn => { conn.socket.write(Buffer.concat([Buffer.from('first,'), Buffer.alloc(3 * MiB, 'm'), Buffer.from(',last')])); });
  const forward = await f.forward(server.port);
  const gate = f.gate();
  f.net.answerHook = async (_request, answer) => { await gate.passed; return answer; };
  const client = await f.client(forward.localPort);
  client.socket.write('early words');
  await waitFor(() => f.net.requests.length === 1, 'the open');
  const id = f.net.requests[0].body.streamId;
  await waitFor(() => isFull(f, 'b', id) && f.net.pending === 1, 'a full window before the answer');
  assert.equal(client.total, 0);
  assert.equal(f.net.frames('a', id).length, 0, 'nothing leaves A before the answer');
  gate.open();
  assert.equal(await client.text(6), 'first,');
  assert.ok((await client.read(3 * MiB)).equals(Buffer.alloc(3 * MiB, 'm')));
  assert.equal(await client.text(5), ',last');
  assert.equal(await (await server.next()).text(11), 'early words');
});

scenario('a FIN that beats the answer is delivered after the DATA before it', async f => {
  const server = await f.server(conn => { conn.socket.end('bye'); });
  const forward = await f.forward(server.port);
  const gate = f.gate();
  f.net.answerHook = async (_request, answer) => { await gate.passed; return answer; };
  const client = await f.client(forward.localPort);
  await waitFor(() => f.net.sent.some(s => s.from === 'b' && s.kind === FIN && s.settled), 'an early FIN');
  assert.equal(client.ended, false);
  gate.open();
  assert.equal((await client.toEnd()).toString(), 'bye');
  client.socket.end('thanks');
  assert.equal((await (await server.next()).toEnd()).toString(), 'thanks');
  await client.whenClosed();
});

for (const [what, count, size] of [['bytes', Math.ceil(PORT_FORWARD_WINDOW / 32768), 32768], ['frames', PORT_FORWARD_MAX_UNCREDITED_FRAMES, 1]] as const) {
  scenario(`early DATA at the limit of ${what} is kept, one more frame resets, and a late 200 is answered with RESET`, async f => {
    const gate = f.gate<number>(200);
    f.script(() => gate.passed);
    const forward = await f.forward(await freePort());
    const client = await f.client(forward.localPort);
    await waitFor(() => f.net.requests.length === 1, 'the open');
    const id = f.net.requests[0].body.streamId;
    for (let i = 0; i < count; i++) assert.equal(f.net.inject('a', id, DATA, Buffer.alloc(size)), true);
    assert.equal(f.info(forward.id).connections, 1);
    assert.equal(f.net.frames('a', id).length, 0);
    assert.equal(f.net.inject('a', id, DATA, Buffer.alloc(1)), true);
    await client.whenReset();
    assert.equal(client.total, 0);
    assert.equal(f.net.frames('a', id, RESET).length, 1);
    gate.open(200);
    await waitFor(() => f.net.frames('a', id, RESET).length === 2, 'a RESET for the late 200');
  });
}

scenario('B sends nothing before its answer, even when the server speaks at once', async f => {
  const server = await f.server(conn => { conn.socket.end('now'); });
  const forward = await f.forward(server.port);
  for (let i = 0; i < 20; i++) {
    const client = await f.client(forward.localPort);
    assert.equal((await client.toEnd()).toString(), 'now');
    client.socket.end();
    const id = f.net.requests[i].body.streamId;
    assert.ok(f.net.frames('b', id)[0].seq > f.net.answered.get(id)!);
  }
});

for (const first of ['client', 'server'] as const) {
  scenario(`half-close: the ${first} ends first and still receives everything`, async f => {
    const server = await f.server();
    const forward = await f.forward(server.port);
    const { client, remote, id } = await f.pair(forward, server);
    const [early, late] = first === 'client' ? [client, remote] : [remote, client];
    early.socket.end('question');
    assert.equal((await late.toEnd()).toString(), 'question');
    assert.equal(f.info(forward.id).connections, 1);
    const reply = Buffer.alloc(3 * MiB, first);
    late.socket.end(reply);
    assert.ok((await early.toEnd()).equals(reply));
    await Promise.all([client.whenClosed(), remote.whenClosed()]);
    await waitFor(() => f.info(forward.id).connections === 0 && f.net.holds.a === 0 && f.net.holds.b === 0, 'the finished connection to be released');
    assert.equal(client.error, undefined); assert.equal(remote.error, undefined);
    assert.deepEqual(f.net.sent.filter(s => s.kind === RESET), []);
    assert.equal(f.net.frames('a', id, FIN).length, 1); assert.equal(f.net.frames('b', id, FIN).length, 1);
  });
}

scenario('IPv6-only server', async f => {
  const server = await f.echoServer({ host: '::1', port: await freePort() });
  assert.equal(await reach(server.port), 'ECONNREFUSED');
  const forward = await f.forward(server.port);
  await (await f.client(forward.localPort)).echo('over ::1');
}, { skip: noIPv6 });

scenario('a client can connect over ::1', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  await (await f.client(forward.localPort, { host: '::1' })).echo('six');
}, { skip: noIPv6 });

scenario('bytes are counted by payload and stay after the connection ended', async f => {
  const server = await f.server();
  const forward = await f.forward(server.port);
  const { client, remote } = await f.pair(forward, server);
  client.socket.end('12345'); await remote.toEnd();
  remote.socket.end('123456789'); await client.toEnd();
  await waitFor(() => f.info(forward.id).connections === 0, 'the connection to end');
  assert.equal(f.info(forward.id).bytesSent, 5); assert.equal(f.info(forward.id).bytesReceived, 9);
});

// --- Flow control --------------------------------------------------------------------------------------------------------------------

scenario('a reader that stops holds the server back, not the other connections, and loses nothing', async f => {
  const server = await f.server();
  const forward = await f.forward(server.port);
  const slow = await f.pair(forward, server, true);
  const quick = await f.pair(forward, server);
  quick.remote.socket.on('data', chunk => { quick.remote.socket.write(chunk); });
  const bytes = 32 * MiB, content = Buffer.alloc(bytes, 'abcdefg');
  slow.remote.socket.end(content);
  // It can only stand still at a full window if A returns no CREDIT for bytes the client's socket has not taken.
  await waitFor(() => isFull(f, 'b', slow.id) && f.net.pending === 0, 'the window to fill');
  for (let i = 0; i < 20; i++) await quick.client.echo(`still quick ${i}`);
  await waitFor(() => isFull(f, 'b', slow.id), 'the window to be full again if the socket took a little more');
  assert.ok(slow.remote.socket.writableLength > bytes / 2, `the server still holds only ${slow.remote.socket.writableLength} bytes`);
  slow.client.start();
  assert.ok((await slow.client.toEnd()).equals(content));
});

scenario('a flood of one-byte frames resets at the frame limit', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const flooded = await f.pair(forward, server, true), other = await f.pair(forward, server);
  await waitFor(() => f.net.pending === 0, 'a quiet link');
  // In one loop turn no write callback can run, so nothing can be credited in between.
  for (let i = 0; i < PORT_FORWARD_MAX_UNCREDITED_FRAMES; i++) f.net.inject('a', flooded.id, DATA, Buffer.alloc(1));
  assert.equal(f.net.frames('a', flooded.id, RESET).length, 0);
  assert.equal(f.info(forward.id).connections, 2);
  f.net.inject('a', flooded.id, DATA, Buffer.alloc(1));
  await flooded.remote.whenReset();
  assert.equal(f.info(forward.id).connections, 1);
  await other.client.echo('unharmed');
});

scenario('thousands of tiny writes pass, credited by frame count alone', async f => {
  const server = await f.server();
  const forward = await f.forward(server.port);
  const { client, remote, id } = await f.pair(forward, server);
  const count = 3000;
  let frames = 0;
  f.net.onDeliver = send => { if (send.id === id && send.from === 'a' && send.kind === DATA) frames++; };
  for (let i = 0; i < count; i++) {
    client.socket.write(String(i % 10));
    await waitFor(() => frames === i + 1, `tiny frame ${i}`);
  }
  assert.equal(await remote.text(count), Array.from({ length: count }, (_, i) => i % 10).join(''));
  const credits = f.net.frames('b', id, CREDIT);
  assert.ok(credits.length > 0);
  assert.ok(credits.every(s => s.payload.readUInt32BE() >= PORT_FORWARD_CREDIT_FRAMES), 'no CREDIT below a batch while its timer has not run');
}, { timings: { creditIdleMs: 1000 } });

scenario('without CREDIT the sender stops at the window of bytes, and sends no more than what is credited', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  client.socket.write(Buffer.alloc(32 * MiB, 'z'));
  await waitFor(() => isFull(f, 'a', id) && f.net.pending === 0, 'a full window');
  await turns(100);
  const first = f.net.bytes('a', id);
  assert.ok(first <= PORT_FORWARD_WINDOW);
  assert.ok(client.socket.writableLength > 0, 'the client is held back');
  f.net.inject('a', id, CREDIT, credit(200_000));
  await waitFor(() => isFull(f, 'a', id) && f.net.pending === 0, 'the window to fill again');
  await turns(100);
  assert.ok(f.net.bytes('a', id) > first);
  assert.ok(f.net.bytes('a', id) <= PORT_FORWARD_WINDOW + 200_000);
});

scenario('without CREDIT the sender stops at exactly the limit of frames', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  const sent = () => f.net.frames('a', id, DATA).length;
  for (let i = 0; i < PORT_FORWARD_MAX_UNCREDITED_FRAMES; i++) {
    client.socket.write('x');
    await waitFor(() => sent() === i + 1 && f.net.pending === 0, `tiny frame ${i}`);
  }
  client.socket.write('y');
  // Another connection goes through completely after that write, so A has had its chance to send it.
  const other = await f.lone(forward);
  other.client.socket.write('other');
  await waitFor(() => f.net.bytes('a', other.id) === 5, 'the other connection');
  await turns(100);
  assert.equal(sent(), PORT_FORWARD_MAX_UNCREDITED_FRAMES);
  f.net.inject('a', id, CREDIT, credit(1));
  await waitFor(() => sent() === PORT_FORWARD_MAX_UNCREDITED_FRAMES + 1, 'one more frame');
  assert.equal(f.net.frames('a', id, DATA).at(-1)!.payload.toString(), 'y');
});

scenario('CREDIT that waited is summed and goes ahead of queued DATA', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  const gate = f.gate();
  f.net.sendHook = send => send.kind === DATA ? gate.passed : undefined;
  client.socket.write(Buffer.alloc(400_000, 'q'));
  await waitFor(() => f.net.frames('a', id, DATA).length === 1, 'a DATA frame in flight');
  for (const size of [1000, 200, 30]) { f.net.inject('a', id, DATA, Buffer.alloc(size)); await turns(3); }
  await client.read(1230);
  await turns(20);
  assert.equal(f.net.frames('a', id).length, 1, 'one send at a time');
  f.net.sendHook = undefined;
  gate.open();
  await waitFor(() => f.net.bytes('a', id) === 400_000, 'all DATA');
  const after = f.net.frames('a', id).slice(1);
  assert.equal(after[0].kind, CREDIT); assert.equal(after[0].payload.readUInt32BE(), 1230);
  assert.equal(after.filter(s => s.kind === CREDIT).length, 1);
});

scenario('CREDIT waits for a batch of bytes or for its timer, counted from the first accepted byte', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  const credits = () => f.net.frames('a', id, CREDIT).map(s => s.payload.readUInt32BE());
  f.net.inject('a', id, DATA, Buffer.alloc(10));
  await client.read(10);
  await waitFor(() => f.clock.has(1000), 'the credit timer');
  f.clock.advance(600);
  f.net.inject('a', id, DATA, Buffer.alloc(5));
  await client.read(5); await turns(20);
  f.clock.advance(399); await turns(5);
  assert.deepEqual(credits(), []);
  f.clock.advance(1); await turns(5);
  assert.deepEqual(credits(), [15]);
  assert.equal(f.clock.tasks.size, 0);
  injectBytes(f, 'a', id, PORT_FORWARD_CREDIT_BATCH);
  await client.read(PORT_FORWARD_CREDIT_BATCH);
  await waitFor(() => creditedBy(f, 'a', id) >= 15 + PORT_FORWARD_CREDIT_BATCH, 'CREDIT for a full batch without the clock');
}, { timings: { creditIdleMs: 1000 } });

scenario('a stream that ends takes its credit timer along', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  f.net.inject('a', id, DATA, Buffer.from('owed'));
  await client.read(4);
  await waitFor(() => f.clock.has(1000), 'the credit timer');
  f.net.inject('a', id, RESET);
  await client.whenReset();
  assert.equal(f.clock.tasks.size, 0);
}, { timings: { creditIdleMs: 1000 } });

scenario('no CREDIT is sent once FIN arrived', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  f.net.inject('a', id, DATA, Buffer.from('end')); f.net.inject('a', id, FIN);
  assert.equal((await client.toEnd()).toString(), 'end');
  await turns(20);
  f.clock.advance(5000); await turns(5);
  assert.deepEqual(f.net.frames('a', id, CREDIT), []);
  assert.equal(f.clock.tasks.size, 0);
  assert.equal(f.info(forward.id).connections, 1);
}, { timings: { creditIdleMs: 1000 } });

scenario('FIN waits for DATA the socket has not taken yet, and nothing may follow it', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const good = await f.lone(forward), bad = await f.lone(forward);
  // All in one loop turn: the socket asks to wait after its first writes, so the rest is still queued when FIN comes.
  for (const { id } of [good, bad]) { injectBytes(f, 'a', id, PORT_FORWARD_WINDOW - PORT_FORWARD_MAX_PAYLOAD); f.net.inject('a', id, FIN); }
  assert.equal(f.net.inject('a', bad.id, DATA, Buffer.from('late')), true);
  assert.equal(f.net.frames('a', bad.id, RESET).length, 1);
  assert.equal(f.net.frames('a', good.id, RESET).length, 0);
  assert.equal((await good.client.toEnd()).length, PORT_FORWARD_WINDOW - PORT_FORWARD_MAX_PAYLOAD);
});

scenario('payloads are cut into frames of at most 60 KiB and FIN follows all of them', async f => {
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  const content = Buffer.alloc(500_000, 'frames');
  client.socket.end(content);
  await waitFor(() => f.net.frames('a', id, FIN).length === 1, 'the FIN');
  const sent = f.net.frames('a', id);
  assert.equal(sent.at(-1)!.kind, FIN);
  assert.ok(sent.every(s => s.size <= PORT_FORWARD_MAX_PAYLOAD));
  assert.ok(Buffer.concat(sent.map(s => s.payload)).equals(content));
});

// --- Frames that break the rules -------------------------------------------------------------------------------------------------------

const raw = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
const malformed: [string, (f: Fixture, to: End, id: string) => boolean][] = [
  ['shorter than its header', (f, to, id) => f.net.receive(to, to === 'a' ? 'b' : 'a', 'link-1', raw(id))],
  ['longer than 60 KiB', (f, to, id) => f.net.inject(to, id, DATA, Buffer.alloc(PORT_FORWARD_MAX_FRAME - 16))],
  ['of an unknown kind', (f, to, id) => f.net.inject(to, id, 4)],
  ['DATA without payload', (f, to, id) => f.net.inject(to, id, DATA)],
  ['CREDIT of zero', (f, to, id) => f.net.inject(to, id, CREDIT, credit(0))],
  ['CREDIT above what is owed', (f, to, id) => f.net.inject(to, id, CREDIT, credit(1))],
  ['FIN with a payload', (f, to, id) => f.net.inject(to, id, FIN, Buffer.alloc(1))],
  ['RESET with a payload', (f, to, id) => f.net.inject(to, id, RESET, Buffer.alloc(1))],
  ['a second FIN', (f, to, id) => f.net.inject(to, id, FIN) && f.net.inject(to, id, FIN)],
  ['DATA after FIN', (f, to, id) => f.net.inject(to, id, FIN) && f.net.inject(to, id, DATA, Buffer.alloc(1))],
  ['DATA beyond the window', (f, to, id) => { injectBytes(f, to, id, PORT_FORWARD_WINDOW); return f.net.inject(to, id, DATA, Buffer.alloc(1)); }],
];
for (const to of ['a', 'b'] as const) {
  for (const [what, inject] of malformed) {
    scenario(`a frame ${what} resets only its own stream at ${to === 'a' ? 'the listening' : 'the serving'} end`, async f => {
      const server = await f.echoServer();
      const forward = await f.forward(server.port);
      const victim = await f.pair(forward, server), other = await f.pair(forward, server);
      await victim.client.echo('works');
      await waitFor(() => f.net.pending === 0 && f.clock.tasks.size === 0 && f.net.outstanding(to, victim.id).bytes === 0, 'every byte credited');
      assert.equal(f.net.sent.some(s => s.kind === RESET), false);
      assert.equal(inject(f, to, victim.id), true);
      await waitFor(() => f.net.holds[to] === 1, 'the stream to be reset');
      if (!what.startsWith('RESET')) {
        assert.equal(f.net.frames(to, victim.id, RESET).length, 1);
        await (to === 'a' ? victim.remote : victim.client).whenReset();
      }
      await other.client.echo('the other stream lives');
      assert.equal(f.info(forward.id).connections, 1);
    });
  }
}

for (const to of ['a', 'b'] as const) {
  for (const payload of [Buffer.alloc(0), Buffer.from([0, 0, 1]), Buffer.from([0, 0, 0, 1, 0])]) {
    scenario(`CREDIT of ${payload.length} bytes resets the stream at ${to === 'a' ? 'the listening' : 'the serving'} end although bytes are owed`, async f => {
      const server = await f.server();
      const { client, remote, id } = await f.pair(await f.forward(server.port), server);
      f.net.dropHook = send => send.kind === CREDIT;
      const [near, far] = to === 'a' ? [client, remote] : [remote, client];
      near.socket.write('owed');
      await far.read(4);
      await waitFor(() => f.net.pending === 0 && f.clock.tasks.size === 0, 'a quiet link');
      assert.equal(f.net.outstanding(to, id).bytes, 4);
      assert.equal(f.net.inject(to, id, CREDIT, payload), true);
      await Promise.all([near.whenReset(), far.whenReset()]);
    });
  }
}

scenario('frames that belong to no stream are left to others', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, id } = await f.pair(forward, server);
  await client.echo('up');
  for (const node of [f.a, f.b]) {
    const from = node === f.a ? 'b' : 'a';
    assert.equal(node.receive(from, 'link-1', Buffer.alloc(0)), false);
    assert.equal(node.receive(from, 'link-1', raw(id).subarray(0, 15)), false);
    assert.equal(node.receive(from, 'link-1', Buffer.concat([raw(newId()), Buffer.from([RESET])])), false);
    assert.equal(node.receive(from, 'link-1', Buffer.from('{"type":"something else, longer than a header"}')), false);
    assert.equal(node.receive(from, 'link-1', 'text' as unknown as Buffer), false);
  }
  await client.echo('still up');
});

scenario('frames of a stream from another link or bridge are ignored', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, id } = await f.pair(forward, server);
  await client.echo('up');
  f.net.openLink('link-2');
  for (const to of ['a', 'b'] as const) {
    const from = to === 'a' ? 'b' : 'a';
    for (const [source, channel] of [[from, 'link-2'], ['mallory', 'link-1']]) {
      for (const [kind, payload] of [[DATA, Buffer.from('evil')], [CREDIT, credit(1)], [FIN, Buffer.alloc(0)], [RESET, Buffer.alloc(0)], [9, Buffer.alloc(0)]] as const) {
        assert.equal(f.net.inject(to, id, kind, payload, source, channel), true);
      }
    }
  }
  await client.echo('still up');
  assert.equal(f.net.sent.some(s => s.kind === RESET), false);
  assert.equal(client.total, 'up'.length + 'still up'.length);
});

// --- Ends that disappear -----------------------------------------------------------------------------------------------------------------

scenario('a client that resets makes the connection at the server fail', async f => {
  const server = await f.echoServer();
  const { client, remote } = await f.pair(await f.forward(server.port), server);
  await client.echo('up');
  client.socket.resetAndDestroy();
  await remote.whenReset();
});

scenario('a server that resets makes the connection at the client fail', async f => {
  const server = await f.echoServer();
  const { client, remote } = await f.pair(await f.forward(server.port), server);
  await client.echo('up');
  remote.socket.resetAndDestroy();
  await client.whenReset();
});

for (const ended of ['client', 'server'] as const) {
  scenario(`a reset after the ${ended} had ended still ends both connections`, async f => {
    const server = await f.server();
    const forward = await f.forward(server.port);
    const { client, remote } = await f.pair(forward, server);
    const [quiet, other] = ended === 'client' ? [client, remote] : [remote, client];
    quiet.socket.end('done');
    await other.toEnd();
    other.socket.resetAndDestroy();
    await quiet.whenClosed();
    await waitFor(() => f.info(forward.id).connections === 0 && f.net.holds.b === 0, 'the connection to be released');
  });
}

scenario('RESET while B still connects cancels that and leaves nothing', async f => {
  const port = await f.hangingPort();
  const id = newId();
  const answer = f.b.handle('a', 'link-1', { type: 'open', streamId: id, port });
  await waitFor(() => f.clock.has(5000), 'the connect timer');
  assert.equal(f.net.inject('b', id, RESET), true);
  await turns(5);
  assert.equal(f.clock.has(5000), false);
  assert.deepEqual(await answer, { status: 502 });
  assert.equal(f.clock.tasks.size, 0); assert.equal(f.net.holds.b, 0);
});

for (const [what, kind, payload] of [['DATA', DATA, Buffer.from('x')], ['CREDIT', CREDIT, credit(1)], ['FIN', FIN, Buffer.alloc(0)]] as const) {
  scenario(`${what} before the answer of B breaks the rules and cancels the connect`, async f => {
    const port = await f.hangingPort();
    const id = newId();
    const answer = f.b.handle('a', 'link-1', { type: 'open', streamId: id, port });
    await waitFor(() => f.clock.has(5000), 'the connect timer');
    assert.equal(f.net.inject('b', id, kind, payload), true);
    // Checked before the answer: the system itself gives such a connect up after some seconds.
    await turns(5);
    assert.equal(f.clock.has(5000), false);
    assert.deepEqual(await answer, { status: 502 });
    await waitFor(() => f.net.holds.b === 0, 'the hold to be released');
  });
}

scenario('a client that resets while B connects takes the attempt with it', async f => {
  const forward = await f.forward(await f.hangingPort());
  const client = await f.client(forward.localPort);
  await waitFor(() => f.clock.has(5000), 'the connect timer of B');
  client.socket.resetAndDestroy();
  await waitFor(() => f.info(forward.id).connections === 0, 'A to notice');
  await waitFor(() => f.clock.tasks.size === 0 && f.net.holds.b === 0, 'B to give up');
});

scenario('a lost link resets its connections, sends nothing, and the next one uses the new link', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const first = await f.pair(forward, server);
  await first.client.echo('one');
  await waitFor(() => f.net.pending === 0, 'a quiet link');
  const sent = f.net.sent.length;
  f.net.dropLink('link-1');
  await Promise.all([first.client.whenReset(), first.remote.whenReset()]);
  assert.equal(f.net.sent.length, sent);
  assert.deepEqual(f.net.holds, { a: 0, b: 0 });
  const failed = await f.client(forward.localPort);
  await failed.whenReset();
  assert.equal(f.info(forward.id).detail, `${NAME} cannot be reached.`);
  f.net.openLink('link-2');
  const second = await f.pair(forward, server);
  await second.client.echo('two');
  assert.deepEqual(f.net.connects.map(c => c.kind), ['on-demand', 'on-demand', 'on-demand']);
  assert.ok(f.net.connects.every(c => c.bridge === 'bridge-b'));
  assert.equal(f.net.requests.at(-1)!.channel, 'link-2');
});

scenario('a connection stays on its link when a better one opens', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const first = await f.pair(forward, server);
  await first.client.echo('one');
  f.net.openLink('link-2');
  const second = await f.pair(forward, server);
  await second.client.echo('two'); await first.client.echo('one again');
  assert.ok(f.net.frames('a', first.id).every(s => s.channel === 'link-1'));
  assert.ok(f.net.frames('b', second.id).every(s => s.channel === 'link-2'));
  assert.deepEqual([...f.net.holdChannels].sort(), ['link-1', 'link-1', 'link-2', 'link-2']);
  f.net.dropLink('link-1');
  await first.client.whenReset();
  await second.client.echo('not touched');
});

scenario('a link that is gone without notice is noticed at the next send', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client } = await f.pair(forward, server);
  await client.echo('up');
  await waitFor(() => f.net.pending === 0, 'a quiet link');
  const sent = f.net.sent.length;
  f.net.dropLink('link-1', false);
  client.socket.write('into the void');
  await client.whenReset();
  assert.equal(f.net.sent.length, sent);
  f.b.linkClosed('a', 'link-1');
});

scenario('connections that wait at the same time share one dial', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const gate = f.gate();
  f.net.connectHook = async () => { await gate.passed; return undefined; };
  const clients = await Promise.all([1, 2, 3].map(() => f.client(forward.localPort)));
  await waitFor(() => f.info(forward.id).connections === 3, 'three waiting connections');
  assert.equal(f.net.requests.length, 0);
  gate.open();
  await Promise.all(clients.map((client, i) => client.echo(`client ${i}`)));
  assert.equal(f.net.connects.length, 1);
  await (await f.client(forward.localPort)).echo('later');
  assert.equal(f.net.connects.length, 2, 'the link is not remembered');
});

scenario('a client that leaves during the dial causes no open', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const gate = f.gate();
  f.net.connectHook = async () => { await gate.passed; return undefined; };
  const gone = await f.client(forward.localPort);
  await waitFor(() => f.info(forward.id).connections === 1, 'a waiting connection');
  gone.socket.resetAndDestroy();
  await waitFor(() => f.info(forward.id).connections === 0, 'A to notice that the client left');
  const stays = await f.client(forward.localPort);
  await waitFor(() => f.info(forward.id).connections === 1, 'the second connection');
  gate.open();
  await stays.echo('here');
  assert.equal(f.net.requests.length, 1);
});

scenario('a slot stays taken until the late answer for a client that left, which is answered with RESET', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const gate = f.gate();
  f.net.answerHook = async (_request, answer) => { await gate.passed; return answer; };
  const gone = await f.client(forward.localPort);
  await waitFor(() => f.net.answered.size === 1, 'the answer of B');
  const { body: { streamId: id }, signal } = f.net.requests[0];
  gone.socket.resetAndDestroy();
  await waitFor(() => f.net.frames('a', id, RESET).some(s => s.settled), 'the first RESET');
  assert.equal(f.info(forward.id).connections, 0);
  assert.equal(signal.aborted, false);
  await (await f.client(forward.localPort)).whenReset();
  assert.equal(f.net.requests.length, 1, 'no open while the slot is taken');
  gate.open();
  await waitFor(() => f.net.frames('a', id, RESET).length === 2 && f.net.pending === 0, 'a RESET for the late answer');
  await turns(5);
  await (await f.client(forward.localPort)).echo('free again');
}, { limits: { a: { streams: 1 } } });

scenario('a slot stays taken until the RESET was sent or timed out', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, id } = await f.pair(forward, server);
  await client.echo('up');
  f.lossy = true; // B never hears of that RESET
  const never = f.gate();
  f.net.sendHook = send => send.kind === RESET && send.from === 'a' ? never.passed : undefined;
  client.socket.resetAndDestroy();
  await waitFor(() => f.net.frames('a', id, RESET).length === 1, 'the RESET');
  assert.equal(f.info(forward.id).connections, 0);
  await (await f.client(forward.localPort)).whenReset();
  assert.equal(f.net.requests.length, 1);
  f.clock.advance(20_000);
  assert.equal(f.net.frames('a', id, RESET)[0].signal.aborted, true);
  await waitFor(() => f.net.pending === 0, 'the aborted RESET');
  await turns(5);
  f.net.sendHook = undefined;
  await (await f.client(forward.localPort)).echo('free again');
}, { limits: { a: { streams: 1 } } });

for (const from of ['a', 'b'] as const) {
  scenario(`a send that fails at ${from} resets the stream`, async f => {
    const server = await f.echoServer();
    const forward = await f.forward(server.port);
    const victim = await f.pair(forward, server), other = await f.pair(forward, server);
    f.net.sendHook = send => send.from === from && send.id === victim.id && send.kind === DATA ? Promise.reject(new Error('channel full')) : undefined;
    victim.client.socket.write('hello');
    await Promise.all([victim.client.whenReset(), victim.remote.whenClosed()]);
    assert.equal(f.net.frames(from, victim.id, RESET).length, 1);
    await other.client.echo('fine');
  });

  scenario(`a send that never settles at ${from} is given up after sendMs`, async f => {
    const server = await f.echoServer();
    const forward = await f.forward(server.port);
    const { client, remote, id } = await f.pair(forward, server);
    const never = f.gate();
    f.net.sendHook = send => send.from === from && send.kind === DATA ? never.passed : undefined;
    client.socket.write('hello');
    await waitFor(() => f.net.frames(from, id, DATA).length === 1 && f.clock.has(20_000), 'a stuck send');
    const stuck = f.net.frames(from, id, DATA)[0];
    await waitFor(() => f.net.pending === 1, 'only the stuck send');
    f.clock.advance(19_999);
    await turns(5);
    assert.equal(stuck.signal.aborted, false); assert.equal(client.closed, false);
    f.clock.advance(1);
    assert.equal(stuck.signal.aborted, true);
    await Promise.all([client.whenReset(), remote.whenClosed()]);
    await waitFor(() => f.clock.tasks.size === 0, 'no timer left');
  });
}

scenario('close() resets connections on both ends, aborts what is pending and refuses everything after', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, remote, id } = await f.pair(forward, server);
  await client.echo('up');
  const never = f.gate();
  f.net.answerHook = async (_request, answer) => { await never.passed; return answer; };
  const waiting = await f.client(forward.localPort);
  await waitFor(() => f.net.answered.size === 2, 'an open without answer');
  f.net.sendHook = send => send.kind === DATA ? never.passed : undefined;
  client.socket.write('stuck');
  await waitFor(() => f.net.sent.some(s => s.kind === DATA && !s.settled), 'a send without end');
  const stuck = f.net.sent.find(s => s.kind === DATA && !s.settled)!;
  await Promise.all([f.a.close(), f.b.close()]);
  await Promise.all([client.whenReset(), waiting.whenReset(), remote.whenClosed()]);
  assert.equal(f.net.requests[1].signal.aborted, true); assert.equal(stuck.signal.aborted, true);
  assert.equal(f.clock.tasks.size, 0); assert.deepEqual(f.net.holds, { a: 0, b: 0 });
  assert.equal(await reach(forward.localPort), 'ECONNREFUSED');
  assert.notEqual((await f.a.add(NAME, server.port, await freePort())).status, 200);
  assert.deepEqual(await f.b.handle('a', 'link-1', { type: 'open', streamId: newId(), port: server.port }), { status: 403 });
  assert.equal(f.net.inject('a', id, RESET), false); assert.equal(f.net.inject('b', id, RESET), false);
});
