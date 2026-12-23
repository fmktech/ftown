import { strict as assert } from 'node:assert';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { DAY, FullBuffer, credit, digest, engineSocket, freePort, hasIPv6, newId, reach, scenario, sendBulk, turns, waitFor, type Conn, type End, type Fixture } from './port-forward-fixtures.test.js';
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
  assert.equal(f.info(forward.id).detail, `The connection to ${NAME} was lost.`);
  f.b.linkClosed('a', 'link-1');
});

scenario('a link that is gone without notice is noticed when the server speaks', async f => {
  const server = await f.server();
  const { conn } = await f.served(server);
  await waitFor(() => f.net.pending === 0, 'a quiet link');
  f.net.dropLink('link-1', false);
  conn.socket.write('into the void');
  await conn.whenReset();
  assert.equal(f.net.sent.length, 0);
  assert.equal(f.lines.b.length, 1);
  assert.match(f.lines.b[0], /The connection was lost\.$/);
});

scenario('a link that is gone without notice is noticed with nothing to send', async f => {
  const server = await f.echoServer();
  const forward = await f.forward(server.port);
  const { client, id } = await f.pair(forward, server);
  f.net.dropHook = send => send.kind === CREDIT && send.from === 'b';
  await client.echo('up');
  await waitFor(() => f.net.frames('a', id, CREDIT).some(send => send.settled) && f.net.pending === 0, 'the last CREDIT');
  const sent = f.net.sent.length;
  f.net.dropLink('link-1', false);
  f.net.inject('a', id, CREDIT, credit(1));
  await client.whenReset();
  assert.equal(f.info(forward.id).detail, `The connection to ${NAME} was lost.`);
  assert.equal(f.net.sent.length, sent);
  f.b.linkClosed('a', 'link-1');
});

scenario('a busy stream does not ask for its link before every frame', async f => {
  const size = 200 * PORT_FORWARD_MAX_PAYLOAD;
  const server = await f.server(conn => { conn.socket.end(Buffer.alloc(size)); });
  const forward = await f.forward(server.port);
  f.net.keepPayloads = false;
  f.net.asked.a = f.net.asked.b = 0;
  const { client, id } = await f.pair(forward, server);
  assert.equal((await client.toEnd()).length, size);
  client.socket.end();
  await waitFor(() => f.info(forward.id).connections === 0, 'the end');
  const frames = f.net.frames('b', id).length, credits = f.net.frames('a', id, CREDIT).length;
  assert.ok(frames > 200 && credits > 20, `${frames} frames, ${credits} CREDITs`);
  assert.ok(f.net.asked.a < 10, `the receiving end asked ${f.net.asked.a} times`);
  // A CREDIT that comes while there is nothing to send asks.
  assert.ok(f.net.asked.b < credits + 10 && f.net.asked.b < frames, `the sending end asked ${f.net.asked.b} times for ${frames} frames`);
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

for (const [what, leave] of [
  ['its client left', (_f: Fixture, client: Conn) => { client.socket.resetAndDestroy(); }],
  ['its link closed', (f: Fixture) => { f.net.dropLink('link-1'); f.net.openLink('link-2'); }],
] as const) {
  scenario(`an open that waits for its turn is never sent once ${what}`, async f => {
    const server = await f.echoServer();
    const forward = await f.forward(server.port);
    const turn = f.gate();
    let waiting = 0;
    f.net.turnHook = () => { waiting++; return turn.passed; };
    const gone = await f.client(forward.localPort);
    await waitFor(() => waiting === 1, 'the open to wait');
    leave(f, gone);
    await waitFor(() => f.info(forward.id).connections === 0 && f.net.pending === 0, 'the open to be given up');
    f.net.turnHook = undefined;
    turn.open();
    await (await f.client(forward.localPort)).echo('the slot is free');
    assert.equal(f.net.requests.length, 1);
  }, { limits: { a: { streams: 1 } } });
}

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
  assert.equal(signal.aborted, true, 'which gives up only what was not sent yet');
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
  f.clock.advance(120_000);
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
    await waitFor(() => f.net.frames(from, id, DATA).length === 1 && f.clock.has(120_000), 'a stuck send');
    const stuck = f.net.frames(from, id, DATA)[0];
    await waitFor(() => f.net.pending === 1, 'only the stuck send');
    f.clock.advance(119_999);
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

// --- RESET does not overtake data ----------------------------------------------------------------------------------------------------------

const FLUSH_MS = 2000;
/** Bytes that differ everywhere, so that a lost, doubled or moved piece shows. */
const numbered = (bytes: number, from = 0) => {
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) out[i] = (from + i) * 31 % 251;
  return out;
};
const sentData = (f: Fixture, from: End, id: string) => Buffer.concat(f.net.frames(from, id, DATA).map(s => s.payload));
const kinds = (f: Fixture, from: End, id: string) => f.net.frames(from, id).map(s => s.kind);
/** Writes and waits until the engine's socket has taken all of it out of the system: from there on it is the engine's to deliver. */
async function handOver(conn: Conn, engine: { bytesRead: number }, data: Buffer): Promise<void> {
  const total = engine.bytesRead + data.length;
  conn.socket.write(data);
  await waitFor(() => engine.bytesRead === total, `the engine's socket to read ${data.length} bytes`);
}
/** A connection between a socket of the test and one end of the engine; the other bridge is played by the test. */
async function oneEnd(f: Fixture, end: End): Promise<{ conn: Conn; id: string; forwardId?: string }> {
  if (end === 'b') return f.served(await f.server());
  f.script();
  const forward = await f.forward(await freePort());
  const { client, id } = await f.lone(forward);
  return { conn: client, id, forwardId: forward.id };
}
/**
 * The sender's flush, waiting for CREDIT: the window is exactly full, 1000 bytes are queued and 2000 more in the socket's readable
 * buffer (it was paused, but below its high-water mark, so it still notices the reset), then the socket is reset.
 */
async function deadWithFullWindow(f: Fixture, end: End, before?: (one: { conn: Conn; id: string }) => Promise<void>) {
  const one = await oneEnd(f, end), engine = await engineSocket(one.conn);
  for (let sent = 0; sent < PORT_FORWARD_WINDOW; sent += 32_768) {
    await handOver(one.conn, engine, numbered(32_768, sent));
    await waitFor(() => f.net.bytes(end, one.id) === sent + 32_768 && f.net.pending === 0, 'the next part of the window');
  }
  await handOver(one.conn, engine, numbered(1000, PORT_FORWARD_WINDOW));
  await handOver(one.conn, engine, numbered(2000, PORT_FORWARD_WINDOW + 1000));
  await before?.(one);
  one.conn.socket.resetAndDestroy();
  await waitFor(() => engine.closed, 'the engine to notice the reset');
  await turns(20);
  assert.deepEqual(kinds(f, end, one.id).filter(kind => kind !== DATA), [], 'nothing but DATA leaves while DATA waits');
  assert.equal(f.net.holds[end], 1, 'the stream lives on for its flush');
  return { ...one, engine };
}
/**
 * From now on every write of this socket fails the way net reports EPIPE and ECONNRESET. Node then destroys it and emits 'error', but
 * 'close' only once the system has closed the handle, and that waits for close().
 */
function failWrites(f: Fixture, socket: Socket): { failed: boolean; closed: boolean; close: () => void } {
  const raw = socket as unknown as {
    _write: (chunk: Buffer, encoding: string, done: (error: Error) => void) => void; _writev: unknown; _handle: { close(done: () => void): void };
  };
  const handle = raw._handle, closeHandle = handle.close.bind(handle);
  let held: (() => void) | undefined, released = false;
  const state = { failed: false, closed: false, close: () => { released = true; held?.(); held = undefined; } };
  raw._writev = null;
  raw._write = (_chunk, _encoding, done) => done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  handle.close = done => { if (released) closeHandle(done); else held = () => closeHandle(done); };
  socket.on('error', () => { state.failed = true; });
  socket.prependListener('close', () => { state.closed = true; });
  f.cleanup(state.close);
  return state;
}
/** One send of 10 bytes in flight, 1000 bytes queued behind it, and 2000 in the readable buffer of the engine's paused socket. */
async function pausedWithRest(f: Fixture, end: End) {
  const one = await oneEnd(f, end), engine = await engineSocket(one.conn), gate = f.gate(), content = numbered(3010);
  let sends = 0;
  f.net.sendHook = send => send.kind === DATA && ++sends === 1 ? gate.passed : undefined;
  await handOver(one.conn, engine, content.subarray(0, 10));
  await waitFor(() => sends === 1, 'a send in flight');
  await handOver(one.conn, engine, content.subarray(10, 1010));
  await handOver(one.conn, engine, content.subarray(1010));
  assert.equal(engine.readableLength, 2000, 'the rest waits in the readable buffer');
  const finish = async () => {
    await waitFor(() => f.net.holds[end] === 0 && f.net.pending === 0 && f.clock.tasks.size === 0, 'the end of the stream');
    assert.equal(engine.bytesRead, content.length);
    const sent = sentData(f, end, one.id);
    assert.ok(sent.equals(content), `all ${engine.bytesRead} bytes that were read are sent, in order (${sent.length} were)`);
    assert.deepEqual(kinds(f, end, one.id).filter(kind => kind !== DATA), [RESET], 'one RESET and no FIN');
    assert.equal(kinds(f, end, one.id).at(-1), RESET);
  };
  return { ...one, engine, gate, finish };
}
/** The receiver's flush: of five payloads one was written, the system takes no more, and RESET came. */
async function resetWhileWriting(f: Fixture, end: End) {
  const one = await oneEnd(f, end), engine = await engineSocket(one.conn), buffer = new FullBuffer(engine, 1);
  const content = numbered(5 * 30_000);
  for (let i = 0; i < 5; i++) f.net.inject(end, one.id, DATA, content.subarray(i * 30_000, (i + 1) * 30_000));
  assert.ok(engine.writableNeedDrain, 'the socket takes no more');
  assert.ok((await one.conn.read(30_000)).equals(content.subarray(0, 30_000)));
  await waitFor(() => f.net.pending === 0 && f.clock.tasks.size === 0, 'the CREDIT for the first payload');
  const before = f.net.frames(end, one.id).length;
  assert.equal(f.net.inject(end, one.id, RESET), true);
  await turns(20);
  assert.equal(f.net.holds[end], 1, 'the stream lives on for its flush');
  assert.equal(engine.destroyed, false, 'the socket is kept for the rest of the data');
  return { ...one, engine, buffer, content, before };
}

scenario('data the server sent before it reset reaches the client first, then the connection is cut', async f => {
  const server = await f.server();
  const { client, remote, id } = await f.pair(await f.forward(server.port), server);
  const engine = await engineSocket(remote), dataGate = f.gate(), resetGate = f.gate(), content = numbered(31_010);
  f.net.sendHook = send => send.from !== 'b' ? undefined : send.kind === DATA ? dataGate.passed : send.kind === RESET ? resetGate.passed : undefined;
  await handOver(remote, engine, content.subarray(0, 10));
  await waitFor(() => f.net.frames('b', id).length === 1, 'a send in flight');
  // The first of these is queued behind it and pauses the socket; the second stays in the socket's readable buffer.
  await handOver(remote, engine, content.subarray(10, 1010));
  await handOver(remote, engine, content.subarray(1010));
  remote.socket.resetAndDestroy();
  await waitFor(() => engine.closed, 'B to notice the reset');
  await turns(20);
  assert.deepEqual(kinds(f, 'b', id), [DATA], 'RESET waits for the send in flight and the DATA behind it');
  dataGate.open();
  await waitFor(() => kinds(f, 'b', id).includes(RESET), 'the RESET');
  assert.ok(sentData(f, 'b', id).equals(content), 'everything B had read was sent, in order');
  assert.ok(f.net.frames('b', id, DATA).every(s => s.settled), 'RESET waits for the last DATA');
  assert.ok((await client.read(content.length)).equals(content));
  assert.equal(client.closed, false);
  resetGate.open();
  await client.whenReset();
  assert.equal(client.ended, false, 'an aborted answer must not look complete');
  await waitFor(() => f.net.holds.a === 0 && f.net.holds.b === 0, 'both ends to finish');
  assert.deepEqual(kinds(f, 'b', id).filter(kind => kind !== DATA && kind !== CREDIT), [RESET], 'one RESET and no FIN');
  assert.equal(kinds(f, 'b', id).at(-1), RESET);
  assert.equal(f.net.frames('a', id, RESET).length, 0, 'no RESET comes back');
  assert.equal(f.clock.tasks.size, 0);
});

scenario('a server that answers and dies during a stalled upload still has its whole answer delivered', async f => {
  const server = await f.server(undefined, { paused: true });
  const { client, remote, id } = await f.pair(await f.forward(server.port), server);
  const engine = await engineSocket(remote);
  client.socket.write(Buffer.alloc(32 * MiB, 'upload'));
  await waitFor(() => isFull(f, 'a', id) && f.net.pending === 0, 'the upload to stall');
  const answer = Buffer.concat([Buffer.from('HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\nContent-Length: 50000\r\n\r\n'), numbered(50_000)]);
  const dataGate = f.gate(), resetGate = f.gate();
  // A RESET after the whole answer waits until the client has read it, so that the cut hits a quiet connection.
  f.net.sendHook = send => send.from !== 'b' ? undefined : send.kind === DATA ? dataGate.passed
    : send.kind === RESET && f.net.bytes('b', id) === answer.length ? resetGate.passed : undefined;
  await handOver(remote, engine, answer.subarray(0, 20_000));
  await handOver(remote, engine, answer.subarray(20_000));
  // As a server's close() does while request data is unread.
  remote.socket.resetAndDestroy();
  await waitFor(() => engine.closed, 'B to notice that the server died');
  await turns(20);
  dataGate.open();
  assert.ok((await client.read(answer.length)).equals(answer));
  resetGate.open();
  await client.whenClosed();
  assert.equal(client.ended, false);
  await waitFor(() => f.net.holds.a === 0 && f.net.holds.b === 0 && f.clock.tasks.size === 0, 'both ends to finish');
});

for (const end of ['a', 'b'] as const) {
  const at = end === 'a' ? 'the listening' : 'the serving';
  const slots = { limits: { [end]: { streams: 1 } } };

  scenario(`RESET of ${at} end waits for CREDIT when the window is full, and follows the DATA`, async f => {
    const { id } = await deadWithFullWindow(f, end);
    f.clock.advance(FLUSH_MS - 1);
    f.net.inject(end, id, CREDIT, credit(PORT_FORWARD_WINDOW));
    await waitFor(() => kinds(f, end, id).includes(RESET), 'the RESET');
    assert.ok(sentData(f, end, id).equals(numbered(PORT_FORWARD_WINDOW + 3000)), 'everything that was read, in order');
    assert.equal(kinds(f, end, id).at(-1), RESET);
    await waitFor(() => f.net.holds[end] === 0 && f.clock.tasks.size === 0, 'the end of the stream');
    assert.deepEqual(kinds(f, end, id).filter(kind => kind !== DATA), [RESET]);
  });

  scenario(`a send that settles between a failed write and 'close' costs ${at} end nothing that it had read`, async f => {
    const { id, engine, gate, finish } = await pausedWithRest(f, end), writes = failWrites(f, engine);
    f.net.inject(end, id, DATA, Buffer.from('into the void'));
    await waitFor(() => writes.failed, 'Node to give the socket up');
    gate.open();
    await waitFor(() => f.net.bytes(end, id) === 1010 && f.net.pending === 0, 'the queued DATA');
    await turns(20);
    assert.equal(writes.closed, false, 'all of this comes before close');
    assert.deepEqual(kinds(f, end, id), [DATA, DATA], 'RESET waits for what is still in the readable buffer');
    writes.close();
    await finish();
  });

  scenario(`without CREDIT ${at} end sends RESET after flushMs, not before, and frees its slot`, async f => {
    const { id, forwardId } = await deadWithFullWindow(f, end);
    const refused = async () => {
      if (end === 'b') return (await f.b.handle('a', 'link-1', { type: 'open', streamId: newId(), port: 4 })).status === 429;
      const opens = f.net.requests.length, client = await f.client(f.info(forwardId!).localPort);
      await client.whenReset();
      return f.net.requests.length === opens;
    };
    f.clock.advance(FLUSH_MS - 1); await turns(20);
    assert.equal(f.net.frames(end, id, RESET).length, 0);
    assert.equal(f.net.holds[end], 1);
    if (forwardId) assert.equal(f.info(forwardId).connections, 1, 'a stream counts until its flush is over');
    assert.equal(await refused(), true, 'the slot is still taken');
    f.clock.advance(1);
    assert.equal(f.net.frames(end, id, RESET).length, 1, 'RESET at once');
    assert.equal(f.net.holds[end], 0);
    if (forwardId) assert.equal(f.info(forwardId).connections, 0);
    await waitFor(() => f.net.pending === 0 && f.clock.tasks.size === 0, 'the RESET to be sent');
    await turns(5);
    assert.equal(f.net.bytes(end, id), PORT_FORWARD_WINDOW, 'the queued DATA is dropped');
    if (end === 'b') assert.equal((await f.b.handle('a', 'link-1', { type: 'open', streamId: newId(), port: 4 })).status, 502);
    else await f.lone(f.info(forwardId!));
  }, slots);

  scenario(`flushMs also ends a flush of ${at} end that waits for a send, and is not extended by progress`, async f => {
    const { conn, id } = await oneEnd(f, end), engine = await engineSocket(conn), gates = [f.gate(), f.gate()];
    let sends = 0;
    f.net.sendHook = send => send.kind === DATA ? gates[sends++]?.passed : undefined;
    await handOver(conn, engine, numbered(10));
    await waitFor(() => sends === 1, 'a send in flight');
    await handOver(conn, engine, numbered(1000));
    conn.socket.resetAndDestroy();
    await waitFor(() => engine.closed, 'the engine to notice the reset');
    await turns(20);
    assert.deepEqual(kinds(f, end, id), [DATA], 'RESET waits for the send in flight and the DATA behind it');
    f.clock.advance(FLUSH_MS - 1);
    gates[0].open();
    await waitFor(() => sends === 2, 'the next DATA');
    assert.equal(f.net.frames(end, id, RESET).length, 0);
    f.clock.advance(1);
    assert.equal(f.net.frames(end, id, DATA)[1].signal.aborted, true);
    await waitFor(() => f.net.frames(end, id, RESET).length === 1 && f.net.holds[end] === 0 && f.clock.tasks.size === 0, 'the RESET');
  });

  scenario(`while ${at} end flushes to the link, received DATA and FIN are dropped without CREDIT`, async f => {
    const { id } = await deadWithFullWindow(f, end);
    injectBytes(f, end, id, PORT_FORWARD_CREDIT_BATCH + 1);
    assert.equal(f.net.inject(end, id, FIN), true);
    await turns(20);
    assert.deepEqual(kinds(f, end, id).filter(kind => kind !== DATA), []);
    assert.equal(f.net.holds[end], 1);
    f.net.inject(end, id, CREDIT, credit(PORT_FORWARD_WINDOW));
    await waitFor(() => kinds(f, end, id).at(-1) === RESET, 'the flush to go on');
    assert.ok(sentData(f, end, id).equals(numbered(PORT_FORWARD_WINDOW + 3000)), 'everything that was read, in order');
    assert.equal(f.net.frames(end, id, CREDIT).length, 0);
  });

  scenario(`CREDIT that ${at} end still owes is not sent once its socket died`, async f => {
    const { id } = await deadWithFullWindow(f, end, async one => {
      f.net.inject(end, one.id, DATA, Buffer.from('owed'));
      assert.equal(await one.conn.text(4), 'owed');
      await waitFor(() => f.clock.has(1000), 'the credit timer');
    });
    f.clock.advance(FLUSH_MS - 1); await turns(20);
    f.net.inject(end, id, CREDIT, credit(PORT_FORWARD_WINDOW));
    await waitFor(() => kinds(f, end, id).at(-1) === RESET, 'the RESET');
    assert.equal(f.net.frames(end, id, CREDIT).length, 0);
  }, { timings: { creditIdleMs: 1000 } });

  for (const [what, inject, resets] of [
    ['a frame of an unknown kind', (f, id) => f.net.inject(end, id, 9), 1],
    ['DATA beyond the window', (f, id) => { injectBytes(f, end, id, PORT_FORWARD_WINDOW); return f.net.inject(end, id, DATA, Buffer.alloc(1)); }, 1],
    ['DATA after FIN', (f, id) => f.net.inject(end, id, FIN) && f.net.inject(end, id, DATA, Buffer.alloc(1)), 1],
    ['RESET', (f, id) => f.net.inject(end, id, RESET), 0],
  ] as [string, (f: Fixture, id: string) => boolean, number][]) {
    scenario(`${what} ends the flush of ${at} end to the link at once`, async f => {
      const { id } = await deadWithFullWindow(f, end);
      assert.equal(inject(f, id), true);
      assert.equal(f.net.holds[end], 0);
      await waitFor(() => f.net.pending === 0 && f.clock.tasks.size === 0, 'no timer left');
      assert.deepEqual(kinds(f, end, id).filter(kind => kind !== DATA), Array(resets).fill(RESET));
      assert.equal(f.net.bytes(end, id), PORT_FORWARD_WINDOW);
    });
  }

  scenario(`after RESET ${at} end writes what it had received, reads and sends nothing more, then cuts`, async f => {
    const { conn, id, forwardId, engine, buffer, content, before } = await resetWhileWriting(f, end);
    conn.socket.write('too late');
    for (const [kind, payload] of [[DATA, Buffer.from('after')], [CREDIT, credit(1)], [FIN, Buffer.alloc(0)], [RESET, Buffer.alloc(0)],
      // Not even a frame that breaks the protocol counts any more.
      [9, Buffer.alloc(0)], [DATA, Buffer.alloc(0)], [CREDIT, Buffer.alloc(3)], [RESET, Buffer.alloc(1)]] as const) {
      assert.equal(f.net.inject(end, id, kind, payload), true);
    }
    await turns(20);
    assert.equal(f.net.holds[end], 1, 'later frames change nothing');
    if (forwardId) assert.equal(f.info(forwardId).connections, 1, 'a stream counts until its flush is over');
    // The last write is only reported once the test has seen its data arrive: the cut then hits a quiet connection.
    buffer.holdAt = content.length; buffer.open();
    assert.ok((await conn.read(120_000)).equals(content.subarray(30_000)));
    await waitFor(() => buffer.held, 'the last write');
    assert.equal(conn.closed, false); assert.equal(f.net.holds[end], 1);
    buffer.confirmLast();
    await conn.whenReset();
    assert.equal(conn.ended, false); assert.equal(conn.total, content.length);
    await waitFor(() => f.net.holds[end] === 0 && f.clock.tasks.size === 0, 'the end of the stream');
    assert.equal(engine.destroyed, true);
    if (forwardId) assert.equal(f.info(forwardId).connections, 0);
    assert.equal(f.net.frames(end, id).length, before, 'nothing was sent after the RESET');
  });

  scenario(`a socket that takes nothing more ends the flush of ${at} end after flushMs, not before`, async f => {
    const { conn, id, engine, before } = await resetWhileWriting(f, end);
    f.clock.advance(FLUSH_MS - 1); await turns(20);
    assert.equal(engine.destroyed, false); assert.equal(f.net.holds[end], 1);
    f.clock.advance(1);
    assert.equal(engine.destroyed, true); assert.equal(f.net.holds[end], 0); assert.equal(f.clock.tasks.size, 0);
    await conn.whenReset();
    assert.equal(conn.total, 30_000);
    assert.equal(f.net.frames(end, id).length, before);
  });
}

scenario('RESET drops what the receiver still had to send', async f => {
  const { conn, id } = await oneEnd(f, 'a'), engine = await engineSocket(conn), buffer = new FullBuffer(engine), gate = f.gate();
  f.net.sendHook = send => send.kind === DATA ? gate.passed : undefined;
  await handOver(conn, engine, numbered(10));
  await waitFor(() => f.net.frames('a', id).length === 1, 'a send in flight');
  await handOver(conn, engine, numbered(1000));
  f.net.inject('a', id, DATA, Buffer.from('answer')); f.net.inject('a', id, RESET);
  gate.open();
  await waitFor(() => f.net.pending === 0, 'the send in flight to end');
  await turns(20);
  assert.equal(f.net.holds.a, 1, 'the stream lives on for its flush');
  buffer.holdAt = 6; buffer.open();
  assert.equal(await conn.text(6), 'answer');
  await waitFor(() => buffer.held, 'the last write');
  buffer.confirmLast();
  await conn.whenReset();
  assert.deepEqual(kinds(f, 'a', id), [DATA], 'the queued DATA and the CREDIT are dropped');
});

scenario('DATA and RESET that beat the answer: the client gets the DATA, then the cut, and the late 200 starts nothing', async f => {
  const answer = f.gate<number>(200);
  f.script(() => answer.passed);
  const forward = await f.forward(await freePort());
  const client = await f.client(forward.localPort);
  await waitFor(() => f.net.requests.length === 1, 'the open');
  const id = f.net.requests[0].body.streamId, engine = await engineSocket(client), buffer = new FullBuffer(engine);
  await handOver(client, engine, Buffer.from('early words'));
  const content = numbered(90_000);
  for (let i = 0; i < 3; i++) f.net.inject('a', id, DATA, content.subarray(i * 30_000, (i + 1) * 30_000));
  f.net.inject('a', id, RESET);
  buffer.holdAt = content.length; buffer.open();
  assert.ok((await client.read(content.length)).equals(content));
  assert.equal(client.closed, false);
  await waitFor(() => buffer.held, 'the last write');
  buffer.confirmLast();
  await client.whenReset();
  assert.equal(client.ended, false);
  await waitFor(() => f.net.holds.a === 0, 'the end of the stream');
  assert.deepEqual(kinds(f, 'a', id), [], 'nothing leaves A before the answer');
  answer.open(200);
  await waitFor(() => f.net.frames('a', id).length > 0 && f.net.pending === 0, 'the RESET for the late 200');
  await turns(20);
  assert.deepEqual(kinds(f, 'a', id), [RESET]);
  assert.equal(f.info(forward.id).connections, 0);
});

scenario('an answer that arrives during the flush of early DATA starts nothing', async f => {
  const answer = f.gate<number>(200);
  f.script(() => answer.passed);
  const forward = await f.forward(await freePort());
  const client = await f.client(forward.localPort);
  await waitFor(() => f.net.requests.length === 1, 'the open');
  const id = f.net.requests[0].body.streamId, engine = await engineSocket(client), buffer = new FullBuffer(engine);
  await handOver(client, engine, Buffer.from('early words'));
  f.net.inject('a', id, DATA, Buffer.from('answer')); f.net.inject('a', id, RESET);
  await turns(5);
  assert.equal(engine.destroyed, false, 'the socket is kept for the data');
  answer.open(200);
  await waitFor(() => f.net.pending === 0, 'the answer');
  await turns(20);
  assert.equal(f.net.holds.a, 1, 'the flush goes on');
  assert.deepEqual(kinds(f, 'a', id).filter(kind => kind !== RESET), [], 'no DATA and no CREDIT');
  buffer.holdAt = 6; buffer.open();
  assert.equal(await client.text(6), 'answer');
  await waitFor(() => buffer.held, 'the last write');
  buffer.confirmLast();
  await client.whenReset();
  await waitFor(() => f.net.holds.a === 0 && f.clock.tasks.size === 0, 'the end of the stream');
});

type Cause = 'stop' | 'close' | 'removal' | 'link lost' | 'link found closed' | 'socket dies';
for (const flush of ['to the link', 'to the socket'] as const) {
  for (const [end, causes] of [['a', ['stop', 'close', 'removal', 'link lost', 'link found closed', 'socket dies']], ['b', ['close', 'link lost', 'link found closed', 'socket dies']]] as [End, Cause[]][]) {
    for (const cause of causes) {
      if (cause === 'socket dies' && flush === 'to the link') continue;
      scenario(`${cause} ends a flush ${flush} at ${end === 'a' ? 'the listening' : 'the serving'} end at once`, async f => {
        const one = await (flush === 'to the link' ? deadWithFullWindow(f, end) : resetWhileWriting(f, end));
        const before = f.net.frames(end, one.id).length, node = f[end];
        let ended: Promise<unknown> = Promise.resolve();
        if (cause === 'stop') ended = f.a.stop(one.forwardId!);
        else if (cause === 'close') ended = node.close();
        else if (cause === 'removal') { f.net.names.set('bridge-b', null); f.a.rosterChanged(); }
        else if (cause === 'link lost') f.net.dropLink('link-1');
        else if (cause === 'link found closed') { f.net.dropLink('link-1', false); node.rosterChanged(); }
        else one.engine.destroy(new Error('the socket failed'));
        await ended;
        // The clock stands still, so no timer can have done it.
        await waitFor(() => f.net.holds[end] === 0 && one.engine.destroyed && f.net.pending === 0 && f.clock.tasks.size === 0, 'the end of the stream');
        await turns(5);
        const after = kinds(f, end, one.id).slice(before);
        // Only the end that was still sending owes the other one a RESET, and only a link that is open can carry it.
        const owed = flush === 'to the link' && !cause.startsWith('link');
        assert.deepEqual(after, owed ? [RESET] : []);
        if (cause === 'link lost' || cause === 'link found closed') f.net.openLink('link-1');
      });
    }
  }
}

for (const how of ['fails', 'gets stuck'] as const) {
  scenario(`a send that ${how} ends a flush to the link at once`, async f => {
    const { conn, id } = await oneEnd(f, 'a'), engine = await engineSocket(conn);
    let fail!: (error: Error) => void;
    const sending = new Promise<void>((_, reject) => { fail = reject; });
    sending.catch(() => {});
    f.net.sendHook = send => send.kind === DATA ? sending : undefined;
    await handOver(conn, engine, numbered(10));
    await waitFor(() => f.net.frames('a', id).length === 1, 'a send in flight');
    await handOver(conn, engine, numbered(1000));
    // sendMs has begun before the flush, so it can end within flushMs.
    f.clock.advance(119_000);
    conn.socket.resetAndDestroy();
    await waitFor(() => engine.closed, 'A to notice the reset');
    await turns(20);
    assert.deepEqual(kinds(f, 'a', id), [DATA], 'RESET waits for the send in flight and the DATA behind it');
    if (how === 'fails') fail(new Error('channel full')); else f.clock.advance(1000);
    await waitFor(() => f.net.holds.a === 0 && f.net.pending === 0 && f.clock.tasks.size === 0, 'the end of the stream');
    assert.deepEqual(kinds(f, 'a', id), [DATA, RESET], 'the queued DATA is dropped');
    fail(new Error('over'));
  });

  scenario(`a send that ${how} ends a flush to the socket at once`, async f => {
    const { conn, id } = await oneEnd(f, 'a'), engine = await engineSocket(conn);
    new FullBuffer(engine);
    let fail!: (error: Error) => void;
    const sending = new Promise<void>((_, reject) => { fail = reject; });
    sending.catch(() => {});
    f.net.sendHook = send => send.kind === DATA ? sending : undefined;
    await handOver(conn, engine, numbered(10));
    await waitFor(() => f.net.frames('a', id).length === 1, 'a send in flight');
    f.clock.advance(119_000);
    f.net.inject('a', id, DATA, Buffer.from('answer')); f.net.inject('a', id, RESET);
    await turns(5);
    assert.equal(engine.destroyed, false, 'the socket is kept for the data');
    if (how === 'fails') fail(new Error('channel full')); else f.clock.advance(1000);
    await waitFor(() => engine.destroyed && f.net.holds.a === 0 && f.net.pending === 0 && f.clock.tasks.size === 0, 'the end of the stream');
    assert.deepEqual(kinds(f, 'a', id), [DATA]);
    fail(new Error('over'));
  });
}

scenario('after a write() that returned false nothing is written before drain', async f => {
  const { conn, id } = await oneEnd(f, 'a'), engine = await engineSocket(conn), buffer = new FullBuffer(engine);
  const events: (boolean | 'drain')[] = [], write = engine.write.bind(engine) as (...args: unknown[]) => boolean;
  engine.write = ((...args: unknown[]) => { const more = write(...args); events.push(more); return more; }) as typeof engine.write;
  // Before the engine's own listener, which writes again.
  engine.prependListener('drain', () => { events.push('drain'); });
  const content = numbered(900_000);
  for (let at = 0; at < content.length; at += 30_000) f.net.inject('a', id, DATA, content.subarray(at, at + 30_000));
  await turns(20);
  assert.equal(events.at(-1), false, 'the last write was refused');
  assert.equal(events.filter(event => event === false).length, 1, `${events.length} writes into a socket that takes no more`);
  buffer.open();
  assert.ok((await conn.read(content.length)).equals(content));
  // How many follow depends on the system: Linux takes the rest without refusing another write.
  assert.ok(events.includes('drain'));
  events.forEach((event, i) => { if (event === false && i + 1 < events.length) assert.equal(events[i + 1], 'drain', `write ${i} was refused`); });
  assert.equal(events.filter(event => event !== 'drain').length, content.length / 30_000);
});
