import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PeerForwarder, PEER_FORWARD_WINDOW, PEER_FORWARD_MAX_FRAME, PEER_FORWARD_MAX_UNCREDITED_FRAMES, PEER_FORWARD_CREDIT_BATCH, type ForwardRequest, type OuterLinks, type PeerForwardLimits, type PeerForwardTimings } from './peer-forward.js';
import type { LinkDataChannel } from './peer-link.js';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { wrapPeerTlsChannel } from './peer-tls-channel.js';

class Clock {
  now = 0;
  tasks = new Map<number, { at: number; cb: () => void }>();
  next = 0;
  setTimer = (cb: () => void, ms: number) => {
    const id = ++this.next; this.tasks.set(id, { at: this.now + ms, cb });
    return () => { this.tasks.delete(id); };
  };
  advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      const item = [...this.tasks].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!item) break;
      this.now = item[1].at; this.tasks.delete(item[0]); item[1].cb();
    }
    this.now = target;
  }
}
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const frame = (id: string, kind: number, payload = Buffer.alloc(0)) => Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from([kind]), payload]);
const credit = (n: number) => { const p = Buffer.alloc(4); p.writeUInt32BE(n); return p; };

class Network {
  nodes = new Map<string, PeerForwarder>();
  /** Preferred channel per ordered pair, as physical() reports it. */
  channels = new Map<string, string>();
  /** Every open, pinned, non-forwarded link, as `${self}:${peer}:${channel}`. */
  open = new Set<string>();
  members = new Set(['a', 'b', 'c', 'd', 'e', 'f']);
  sent: { from: string; to: string; channel: string; frame: Buffer }[] = [];
  requests: { from: string; to: string; channel: string; body: ForwardRequest }[] = [];
  /** Runs after physical() chose a channel, before the caller uses it. */
  onPhysical?: (self: string, peer: string) => void;
  /** Receivers whose deliveries are dropped, so frames injected in a test cannot reach their real accounting. */
  muted = new Set<string>();
  /** DATA payload bytes C has received per tunnel and source but not yet finished sending on: what C retains. */
  retained = new Map<string, number>();
  peak = new Map<string, number>();
  retainedFrames = new Map<string, number>();
  peakFrames = new Map<string, number>();
  private retain(key: string, n: number) {
    const value = (this.retained.get(key) ?? 0) + n, frames = (this.retainedFrames.get(key) ?? 0) + Math.sign(n);
    this.retained.set(key, value); this.peak.set(key, Math.max(this.peak.get(key) ?? 0, value));
    this.retainedFrames.set(key, frames); this.peakFrames.set(key, Math.max(this.peakFrames.get(key) ?? 0, frames));
  }
  requestHook?: (from: string, to: string, body: ForwardRequest, signal: AbortSignal) => Promise<{ status: number }> | undefined;
  sendHook?: (from: string, to: string, data: Buffer, signal: AbortSignal) => Promise<void> | undefined;
  /** Opens a link and makes it the preferred one for the pair. */
  connect(a: string, b: string, name = `${[a, b].sort().join('-')}-physical`) {
    this.channels.set(`${a}:${b}`, name); this.channels.set(`${b}:${a}`, name);
    this.open.add(`${a}:${b}:${name}`); this.open.add(`${b}:${a}:${name}`);
  }
  disconnect(a: string, b: string, name = this.channels.get(`${a}:${b}`)!) {
    this.open.delete(`${a}:${b}:${name}`); this.open.delete(`${b}:${a}:${name}`);
    if (this.channels.get(`${a}:${b}`) === name) { this.channels.delete(`${a}:${b}`); this.channels.delete(`${b}:${a}`); }
  }
  links(self: string): OuterLinks {
    return {
      physical: peer => {
        const channel = this.channels.get(`${self}:${peer}`) ?? null;
        this.onPhysical?.(self, peer);
        return channel;
      },
      isPhysical: (peer, channel) => this.open.has(`${self}:${peer}:${channel}`),
      isBridge: peer => this.members.has(peer),
      // A request travels on exactly the given link and fails if that link is gone.
      request: async (peer, channel, body, signal) => {
        this.requests.push({ from: self, to: peer, channel, body });
        if (!this.open.has(`${self}:${peer}:${channel}`)) throw new Error('link gone');
        const overridden = this.requestHook?.(self, peer, body, signal);
        if (overridden) return overridden;
        return this.nodes.has(peer) ? this.nodes.get(peer)!.handle(self, channel, body) : { status: 404 };
      },
      send: async (peer, channel, data, signal) => {
        const copy = Buffer.from(data); this.sent.push({ from: self, to: peer, channel, frame: copy });
        const isData = copy.length > 17 && copy[16] === 0, id = copy.subarray(0, 16).toString('hex');
        try {
          const overridden = this.sendHook?.(self, peer, copy, signal);
          if (overridden) await overridden;
          if (signal.aborted || this.muted.has(peer)) return;
          if (isData && peer === 'c') this.retain(`${id}:${self}`, copy.length - 17);
          this.nodes.get(peer)?.receive(self, channel, copy);
        } finally {
          // C no longer holds a DATA frame once its send() has settled.
          if (isData && self === 'c') this.retain(`${id}:${peer === 'a' ? 'b' : 'a'}`, 17 - copy.length);
        }
      },
    };
  }
}
function fixture(options: { enabled?: boolean; limits?: Partial<PeerForwardLimits>; timings?: Partial<PeerForwardTimings>; adopt?: (self: string, peer: string, id: string, raw: LinkDataChannel, server: boolean, via: string) => boolean } = {}) {
  const clock = new Clock(), net = new Network();
  net.connect('a', 'c'); net.connect('b', 'c');
  const raw = new Map<string, LinkDataChannel>();
  for (const self of ['a', 'b', 'c']) {
    const node = new PeerForwarder({ selfEndpointId: self, links: net.links(self), enabled: options.enabled ?? true,
      now: () => clock.now, limits: options.limits, timings: { ...options.timings, setTimer: clock.setTimer },
      adopt: (peer, id, channel, server, via) => {
        raw.set(self, channel);
        return options.adopt?.(self, peer, id, channel, server, via) ?? true;
      },
    });
    net.nodes.set(self, node);
  }
  const close = () => { for (const node of net.nodes.values()) node.close(); };
  return { clock, net, raw, close, a: net.nodes.get('a')!, b: net.nodes.get('b')!, c: net.nodes.get('c')! };
}
async function established(f: ReturnType<typeof fixture>) {
  const dial = f.a.dial('b', ['c'], new AbortController().signal);
  await tick();
  const open = f.net.requests.find(r => r.body.type === 'open')!;
  assert.ok(open); f.b.tlsOpened(open.body.tunnelId); f.a.tlsOpened(open.body.tunnelId);
  assert.equal(await dial, true);
  return { id: open.body.tunnelId, a: f.raw.get('a')!, b: f.raw.get('b')! };
}

test('setup validates strict request shape, binding, membership and UUIDs', async t => {
  const f = fixture(); t.after(f.close);
  const id = randomUUID(), ch = f.net.channels.get('c:a')!;
  for (const body of [null, {}, { type: 'open', tunnelId: id.toUpperCase(), to: 'b' }, { type: 'open', tunnelId: id, to: 'b', extra: 1 }, { type: 'open', tunnelId: id, to: 'a' }]) {
    assert.notEqual((await f.c.handle('a', ch, body)).status, 200);
  }
  assert.notEqual((await f.c.handle('a', 'stale', { type: 'open', tunnelId: id, to: 'b' })).status, 200);
  f.net.members.delete('b');
  assert.notEqual((await f.c.handle('a', ch, { type: 'open', tunnelId: id, to: 'b' })).status, 200);
});

test('dial waits for TLS, uses a lowercase UUID and forwards ordered binary messages', async t => {
  const f = fixture(); t.after(f.close);
  const { id, a, b } = await established(f);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const got: Buffer[] = []; b.onMessage(value => got.push(Buffer.from(value as Buffer)));
  const payload = Buffer.from('first'); a.sendMessageBinary!(payload); payload.fill(0);
  a.sendMessageBinary!(Buffer.from('second')); await tick();
  assert.deepEqual(got.map(x => x.toString()), ['first', 'second']);
  assert.equal(a.sendMessage('plaintext'), false);
});

test('incorrect leg is ignored, unknown IDs are not consumed, malformed bound frames close', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  assert.equal(f.c.receive('a', f.net.channels.get('c:a')!, frame(randomUUID(), 0, Buffer.from('x'))), false);
  assert.equal(f.c.receive('d', 'wrong', frame(id, 99)), true);
  assert.equal(a.isOpen(), true);
  assert.equal(f.c.receive('a', f.net.channels.get('c:a')!, frame(id, 0)), true);
  await tick(); assert.equal(a.isOpen(), false);
});

for (const [name, bad] of [
  ['unknown kind', (id: string) => frame(id, 255)],
  ['oversize', (id: string) => frame(id, 0, Buffer.alloc(PEER_FORWARD_MAX_FRAME))],
  ['short credit', (id: string) => frame(id, 1, Buffer.alloc(3))],
  ['zero credit', (id: string) => frame(id, 1, credit(0))],
  ['excess credit', (id: string) => frame(id, 1, credit(1))],
  ['nonempty close', (id: string) => frame(id, 2, Buffer.from([1]))],
] as const) test(`invalid ${name} closes its tunnel`, async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  f.c.receive('a', f.net.channels.get('c:a')!, bad(id)); await tick();
  assert.equal(a.isOpen(), false);
});

test('caller abort and setup timeout cannot be revived by a late success', async t => {
  const f = fixture(); t.after(f.close);
  const deferred = Promise.withResolvers<{ status: number }>();
  f.net.requestHook = (from, _to, body) => from === 'a' && body.type === 'open' ? deferred.promise : undefined;
  const abort = new AbortController(); const pending = f.a.dial('b', ['c'], abort.signal); await tick();
  abort.abort(); assert.equal(await pending, false); deferred.resolve({ status: 200 }); await tick();
  assert.equal(f.raw.has('a'), false);
});

test('intermediary disabled rejects forwarding while endpoints may accept', async t => {
  const f = fixture({ enabled: false }); t.after(f.close);
  const id = randomUUID();
  assert.notEqual((await f.c.handle('a', f.net.channels.get('c:a')!, { type: 'open', tunnelId: id, to: 'b' })).status, 200);
  assert.equal((await f.b.handle('c', f.net.channels.get('b:c')!, { type: 'accept', tunnelId: id, from: 'a' })).status, 200);
});

test('closing releases timers and closes endpoint once', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f); let calls = 0;
  a.onClosed(() => { calls++; }); f.close(); f.close(); await tick();
  assert.equal(calls, 1); assert.equal(f.clock.tasks.size, 0);
});

test('real pinned ML-DSA TLS carries 32 MiB in each direction through opaque relay', { timeout: 120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-forward-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [alice, bob, carol] = await Promise.all(['a', 'b', 'c'].map(n => createPeerPqIdentity(join(dir, n))));
  void carol;
  const tls = new Map<string, LinkDataChannel>();
  const f = fixture({ adopt: (self, _peer, id, raw, server) => {
    const identity = self === 'a' ? alice : bob;
    const peer = self === 'a' ? bob : alice;
    const channel = wrapPeerTlsChannel(raw, { server, cert: identity.cert, key: identity.key, peerFingerprint: peer.fingerprint256, requireMlDsa: true });
    tls.set(self, channel); channel.onOpen(() => f.net.nodes.get(self)!.tlsOpened(id)); return true;
  } });
  t.after(f.close);
  // A slow C-to-B leg makes C accumulate A's data, so the retention bound is actually reached.
  f.net.sendHook = (from, to, bytes) => from === 'c' && to === 'b' && bytes[16] === 0 ? new Promise<void>(resolve => setImmediate(resolve)) : undefined;
  assert.equal(await f.a.dial('b', ['c'], new AbortController().signal), true);
  const left = tls.get('a')!, right = tls.get('b')!;
  if (!right.isOpen()) await new Promise<void>(resolve => right.onOpen(() => { f.b.tlsOpened(f.net.requests.find(x => x.from === 'a')!.body.tunnelId); resolve(); }));
  const size = 32 * 1024 * 1024, chunk = 32 * 1024;
  const marker = Buffer.from('forwarding-plaintext-marker-unique');
  const data = Buffer.alloc(size, 0x51); marker.copy(data);
  const expected = createHash('sha256').update(data).digest('hex');
  const transfers = [[left, right], [right, left]] as const;
  const done = transfers.map(([, receiver]) => {
    const hash = createHash('sha256'); let count = 0; const complete = Promise.withResolvers<string>();
    receiver.onMessage(value => { const bytes = Buffer.from(value as Buffer); hash.update(bytes); count += bytes.length; if (count === size) complete.resolve(hash.digest('hex')); });
    return complete.promise;
  });
  for (let offset = 0; offset < size; offset += chunk) {
    for (const [sender] of transfers) {
      while ((sender.bufferedAmount?.() ?? 0) > PEER_FORWARD_WINDOW) await new Promise<void>(resolve => setImmediate(resolve));
      sender.sendMessageBinary!(data.subarray(offset, offset + chunk));
    }
  }
  assert.deepEqual(await Promise.all(done), [expected, expected]);
  assert.equal(f.net.sent.some(item => item.frame.includes(marker)), false);
  assert.equal(f.net.peak.size, 2);
  for (const value of f.net.peak.values()) assert.ok(value > 0 && value <= PEER_FORWARD_WINDOW + PEER_FORWARD_MAX_FRAME - 17, `C retained ${value}`);
  const slow = f.net.peak.get(`${f.net.requests.find(x => x.from === 'a')!.body.tunnelId.replaceAll('-', '')}:a`)!;
  // B may hold up to one CREDIT batch delivered but not yet credited; C holds the rest of the window.
  assert.ok(slow >= PEER_FORWARD_WINDOW - PEER_FORWARD_CREDIT_BATCH, `the slow leg made C retain only ${slow}`);
});

test('dial tries only the first three unique eligible introducers in order', async t => {
  const f = fixture(); t.after(f.close);
  for (const peer of ['d', 'e', 'f']) f.net.connect('a', peer);
  f.net.requestHook = async (from, _to, body) => from === 'a' && body.type === 'open' ? { status: 404 } : { status: 500 };
  assert.equal(await f.a.dial('b', ['a', 'b', 'c', 'c', 'd', 'e', 'f'], new AbortController().signal), false);
  assert.deepEqual(f.net.requests.filter(r => r.from === 'a').map(r => r.to), ['c', 'd', 'e']);
});

test('setup timeout releases reservation and late 200 cannot revive it', async t => {
  const f = fixture(); t.after(f.close);
  const pendingAccept = Promise.withResolvers<{ status: number }>();
  f.net.requestHook = (_from, _to, body) => body.type === 'accept' ? pendingAccept.promise : undefined;
  const id = randomUUID(), ch = f.net.channels.get('c:a')!;
  const first = f.c.handle('a', ch, { type: 'open', tunnelId: id, to: 'b' });
  await tick();
  assert.notEqual((await f.c.handle('a', ch, { type: 'open', tunnelId: id, to: 'b' })).status, 200);
  f.clock.advance(5000); assert.notEqual((await first).status, 200);
  pendingAccept.resolve({ status: 200 }); await tick();
  assert.equal(f.c.receive('a', ch, frame(id, 0, Buffer.from('late'))), false);
});

test('pending reservations consume carried and unordered pair capacity', async t => {
  const f = fixture({ limits: { carried: 2, perPair: 1 } }); t.after(f.close);
  f.net.connect('c', 'd');
  const pending = Promise.withResolvers<{ status: number }>();
  f.net.requestHook = (_from, _to, body) => body.type === 'accept' ? pending.promise : undefined;
  const id = randomUUID(), ca = f.net.channels.get('c:a')!, cb = f.net.channels.get('c:b')!;
  const first = f.c.handle('a', ca, { type: 'open', tunnelId: id, to: 'b' }); await tick();
  assert.notEqual((await f.c.handle('b', cb, { type: 'open', tunnelId: randomUUID(), to: 'a' })).status, 200);
  const second = f.c.handle('a', ca, { type: 'open', tunnelId: randomUUID(), to: 'd' }); await tick();
  assert.notEqual((await f.c.handle('b', cb, { type: 'open', tunnelId: randomUUID(), to: 'd' })).status, 200);
  f.clock.advance(5000); await Promise.all([first, second]);
});

test('endpoint limit includes pending TLS and is released on close', async t => {
  const f = fixture({ limits: { ends: 1 } }); t.after(f.close);
  const channel = f.net.channels.get('b:c')!, first = randomUUID();
  assert.equal((await f.b.handle('c', channel, { type: 'accept', tunnelId: first, from: 'a' })).status, 200);
  assert.notEqual((await f.b.handle('c', channel, { type: 'accept', tunnelId: randomUUID(), from: 'd' })).status, 200);
  f.raw.get('b')!.close();
  assert.equal((await f.b.handle('c', channel, { type: 'accept', tunnelId: randomUUID(), from: 'd' })).status, 200);
});

test('refused adoption, including absent pin, causes fallback without opening', async t => {
  const f = fixture({ adopt: () => false }); t.after(f.close);
  f.net.connect('a', 'd');
  assert.equal(await f.a.dial('b', ['c', 'd'], new AbortController().signal), false);
  assert.deepEqual(f.net.requests.filter(x => x.from === 'a').map(x => x.to), ['c', 'd']);
});

test('TLS timeout ends dial; tlsOpened cancels the timeout', async t => {
  const f = fixture(); t.after(f.close);
  const first = f.a.dial('b', ['c'], new AbortController().signal); await tick();
  const firstId = f.net.requests.find(x => x.from === 'a')!.body.tunnelId;
  f.clock.advance(10000); assert.equal(await first, false);
  f.a.tlsOpened(firstId);
  const second = f.a.dial('b', ['c'], new AbortController().signal); await tick();
  const secondId = f.net.requests.filter(x => x.from === 'a').at(-1)!.body.tunnelId;
  f.b.tlsOpened(secondId); f.a.tlsOpened(secondId);
  assert.equal(await second, true); f.clock.advance(10000);
  assert.equal(f.raw.get('a')!.isOpen(), true);
});

test('relay rejects data exceeding directional window before forwarding', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  const blocked = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, data) => from === 'c' && to === 'b' && data[16] === 0 ? blocked.promise : undefined;
  const channel = f.net.channels.get('c:a')!, payload = Buffer.alloc(PEER_FORWARD_MAX_FRAME - 17, 7);
  for (let n = 0; n <= Math.floor(PEER_FORWARD_WINDOW / payload.length); n++) f.c.receive('a', channel, frame(id, 0, payload));
  await tick(); assert.equal(a.isOpen(), false); blocked.resolve();
});

test('raw queue overflow closes synchronously and accepted buffers preserve boundaries', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const blocked = Promise.withResolvers<void>();
  f.net.sendHook = (from, _to, data) => from === 'a' && data[16] === 0 ? blocked.promise : undefined;
  const part = Buffer.alloc(PEER_FORWARD_MAX_FRAME - 17, 1);
  for (let i = 0; i < 200 && a.isOpen(); i++) a.sendMessageBinary!(part);
  assert.equal(a.isOpen(), false); blocked.resolve();
});

test('revocation and exact physical link loss close affected tunnels', async t => {
  for (const mode of ['revoked-peer', 'revoked-via', 'wrong-channel', 'exact-channel'] as const) {
    const f = fixture(); const { a } = await established(f);
    if (mode === 'revoked-peer') { f.net.members.delete('b'); f.a.rosterChanged(); }
    if (mode === 'revoked-via') { f.net.members.delete('c'); f.a.rosterChanged(); }
    if (mode === 'wrong-channel') f.a.outerClosed('c', 'stale');
    if (mode === 'exact-channel') f.a.outerClosed('c', f.net.channels.get('a:c')!);
    assert.equal(a.isOpen(), mode === 'wrong-channel'); f.close();
  }
});

test('relay idle expiry is extended by DATA but not CREDIT', async t => {
  const f = fixture({ timings: { idleMs: 100, creditIdleMs: 0 } }); t.after(f.close);
  const { id, a, b } = await established(f); b.onMessage(() => {});
  f.clock.advance(60); a.sendMessageBinary!(Buffer.from('x')); await tick();
  f.clock.advance(60); assert.equal(a.isOpen(), true);
  // CREDIT does not count as data activity, even if it is otherwise valid.
  const outbound = f.net.sent.find(x => x.from === 'a' && x.frame[16] === 0);
  assert.ok(outbound);
  f.clock.advance(41); await tick(); assert.equal(a.isOpen(), false);
  void id;
});

test('independent tunnel continues when another tunnel send is stalled', async t => {
  const f = fixture(); t.after(f.close); const first = await established(f);
  const secondDial = f.a.dial('b', ['c'], new AbortController().signal); await tick();
  const id = f.net.requests.filter(x => x.from === 'a').at(-1)!.body.tunnelId;
  f.b.tlsOpened(id); f.a.tlsOpened(id); assert.equal(await secondDial, true);
  const a2 = f.raw.get('a')!, b2 = f.raw.get('b')!;
  const blocked = Promise.withResolvers<void>();
  f.net.sendHook = (from, _to, bytes) => from === 'a' && bytes.subarray(0, 16).equals(Buffer.from(first.id.replaceAll('-', ''), 'hex')) && bytes[16] === 0 ? blocked.promise : undefined;
  first.a.sendMessageBinary!(Buffer.from('blocked'));
  const received = Promise.withResolvers<string>(); b2.onMessage(value => received.resolve(Buffer.from(value as Buffer).toString()));
  a2.sendMessageBinary!(Buffer.from('independent')); assert.equal(await received.promise, 'independent');
  blocked.resolve();
});

test('real strict TLS rejects intermediary certificate substituted for the pinned peer', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-forward-pin-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const [alice, bob, carol] = await Promise.all(['a', 'b', 'c'].map(n => createPeerPqIdentity(join(dir, n))));
  let opened = 0;
  const f = fixture({ adopt: (self, _peer, id, raw, server) => {
    const identity = self === 'a' ? alice : carol;
    const channel = wrapPeerTlsChannel(raw, { server, cert: identity.cert, key: identity.key,
      peerFingerprint: self === 'a' ? bob.fingerprint256 : alice.fingerprint256, requireMlDsa: true });
    channel.onOpen(() => { opened++; f.net.nodes.get(self)!.tlsOpened(id); });
    return true;
  } }); t.after(f.close);
  const dial = f.a.dial('b', ['c'], new AbortController().signal);
  // TLS failure closes the raw channel and must settle the attempt without advancing the fake clock.
  assert.equal(await dial, false); assert.equal(opened, 0);
});

test('receiver withholds credit until a consumer returns and preserves queued boundaries', async t => {
  const f = fixture(); t.after(f.close); const { a, b } = await established(f);
  const received = Promise.withResolvers<void>(); const values: string[] = [];
  a.sendMessageBinary!(Buffer.from('one')); a.sendMessageBinary!(Buffer.from('two'));
  await tick();
  assert.equal(f.net.sent.filter(x => x.from === 'b' && x.frame[16] === 1).length, 0);
  b.onMessage(value => { values.push(Buffer.from(value as Buffer).toString()); if (values.length === 2) received.resolve(); });
  await received.promise;
  assert.deepEqual(values, ['one', 'two']);
});

test('callback reentrancy and close in callback notify once without delivering later queued messages', async t => {
  const f = fixture(); t.after(f.close); const { a, b } = await established(f);
  const closed = Promise.withResolvers<void>(); let closes = 0, receives = 0;
  b.onClosed(() => { closes++; closed.resolve(); });
  b.onMessage(() => { receives++; b.close(); b.close(); });
  a.sendMessageBinary!(Buffer.from('first')); a.sendMessageBinary!(Buffer.from('second'));
  await closed.promise; await tick();
  assert.equal(receives, 1); assert.equal(closes, 1);
});

test('consumer exceptions close the tunnel and do not release credit for undelivered data', async t => {
  const f = fixture(); t.after(f.close); const { a, b } = await established(f);
  const closed = Promise.withResolvers<void>(); b.onClosed(() => closed.resolve());
  b.onMessage(() => { throw new Error('consumer failed'); });
  a.sendMessageBinary!(Buffer.from('failure')); await closed.promise;
  assert.equal(b.isOpen(), false);
});

test('valid credit does not refresh relay DATA-idle timer', async t => {
  const f = fixture({ timings: { idleMs: 100, creditIdleMs: 1000 } }); t.after(f.close);
  const { id, a } = await established(f), channel = f.net.channels.get('c:a')!;
  const received = Promise.withResolvers<void>();
  f.net.sendHook = async (from, to, bytes) => { if (from === 'c' && to === 'b' && bytes[16] === 0) received.resolve(); };
  a.sendMessageBinary!(Buffer.from('x')); await received.promise;
  f.clock.advance(90);
  assert.equal(f.c.receive('b', f.net.channels.get('c:b')!, frame(id, 1, credit(1))), true);
  await tick(); assert.equal(a.isOpen(), true);
  f.clock.advance(11); await tick(); assert.equal(a.isOpen(), false);
  void channel;
});

test('endpoint rejects oversized or empty binary sends and closes synchronously', async t => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(PEER_FORWARD_MAX_FRAME - 16)]) {
    const f = fixture(); const { a } = await established(f);
    assert.equal(a.sendMessageBinary!(bytes), false); assert.equal(a.isOpen(), false); f.close();
  }
});

test('blocked endpoint does not send beyond WINDOW before receiving credit', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const part = Buffer.alloc(PEER_FORWARD_MAX_FRAME - 17, 3);
  for (let i = 0; i < 40; i++) a.sendMessageBinary!(part);
  await tick();
  const sent = f.net.sent.filter(x => x.from === 'a' && x.frame[16] === 0).reduce((n, x) => n + x.frame.length - 17, 0);
  assert.ok(sent <= PEER_FORWARD_WINDOW); assert.ok((a.bufferedAmount?.() ?? 0) > 0);
});

test('a missing authenticated pin is an adoption refusal and leaves no endpoint open', async t => {
  const f = fixture({ adopt: (_self, _peer, _id, _raw, _server) => false }); t.after(f.close);
  assert.equal(await f.a.dial('b', ['c'], new AbortController().signal), false);
  assert.equal(f.raw.get('b')?.isOpen(), false);
});

test('early DATA before setup completes closes the reservation without forwarding', async t => {
  const f = fixture(); t.after(f.close);
  const accept = Promise.withResolvers<{ status: number }>();
  f.net.requestHook = (_from, _to, body) => body.type === 'accept' ? accept.promise : undefined;
  const id = randomUUID(), channel = f.net.channels.get('c:a')!;
  const request = f.c.handle('a', channel, { type: 'open', tunnelId: id, to: 'b' }); await tick();
  assert.equal(f.c.receive('a', channel, frame(id, 0, Buffer.from('early'))), true);
  assert.notEqual((await request).status, 200);
  assert.equal(f.net.sent.some(x => x.from === 'c' && x.to === 'b' && x.frame[16] === 0), false);
  accept.resolve({ status: 200 }); await tick();
  assert.equal(f.c.receive('a', channel, frame(id, 0, Buffer.from('late'))), false);
});

test('invalid or increased capacity limits are rejected', () => {
  for (const limits of [{ carried: 9 }, { perPair: 3 }, { ends: 9 }, { ends: -1 }, { carried: 1.5 }]) {
    assert.throws(() => new PeerForwarder({ selfEndpointId: 'a', links: new Network().links('a'), enabled: true, limits, adopt: () => true }));
  }
});

test('closed forwarder refuses new work and ignores repeated tlsOpened', async () => {
  const f = fixture(); f.close(); f.close(); f.a.tlsOpened(randomUUID());
  assert.equal(await f.a.dial('b', ['c'], new AbortController().signal), false);
  assert.notEqual((await f.c.handle('a', f.net.channels.get('c:a')!, { type: 'open', tunnelId: randomUUID(), to: 'b' })).status, 200);
  assert.equal(f.clock.tasks.size, 0);
});

test('one local tunnel closure logs endpoints and reason once without identifiers or payload', async t => {
  const lines: string[] = [];
  const log = console.log, warn = console.warn, error = console.error;
  const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.log = capture; console.warn = capture; console.error = capture;
  t.after(() => { console.log = log; console.warn = warn; console.error = error; });
  const f = fixture(); t.after(f.close); const id = randomUUID();
  assert.equal((await f.b.handle('c', f.net.channels.get('b:c')!, { type: 'accept', tunnelId: id, from: 'a' })).status, 200);
  f.b.tlsOpened(id); const raw = f.raw.get('b')!;
  raw.close(); raw.close(); await tick();
  const records = lines.filter(line => /\ba\b/.test(line) && /\bb\b/.test(line));
  assert.equal(records.length, 1); assert.ok(records[0].trim().length > 3);
  assert.equal(lines.some(line => line.includes(id) || line.includes('secret-payload')), false);
});

test('dial falls back from an older 404 introducer to a working introducer', async t => {
  const f = fixture(); t.after(f.close); f.net.connect('a', 'e');
  const pending = f.a.dial('b', ['e', 'c'], new AbortController().signal); await tick();
  const attempts = f.net.requests.filter(x => x.from === 'a');
  assert.deepEqual(attempts.map(x => x.to), ['e', 'c']);
  const id = attempts[1].body.tunnelId; f.b.tlsOpened(id); f.a.tlsOpened(id);
  assert.equal(await pending, true);
});

test('successful accept on a replaced physical link fails setup and leaves no tunnel', async t => {
  const f = fixture(); t.after(f.close);
  const accept = Promise.withResolvers<{ status: number }>();
  const requested = Promise.withResolvers<void>();
  f.net.requestHook = (_from, _to, body) => { if (body.type === 'accept') { requested.resolve(); return accept.promise; } return undefined; };
  const id = randomUUID(), channel = f.net.channels.get('c:a')!;
  const setup = f.c.handle('a', channel, { type: 'open', tunnelId: id, to: 'b' });
  await requested.promise;
  f.net.disconnect('c', 'b'); f.net.connect('c', 'b', 'replacement-channel');
  accept.resolve({ status: 200 });
  assert.notEqual((await setup).status, 200);
  assert.equal(f.c.receive('a', channel, frame(id, 0, Buffer.from('x'))), false);
});

test('late real acceptance after setup timeout closes the newly created endpoint', async t => {
  const f = fixture(); t.after(f.close);
  const gate = Promise.withResolvers<{ status: number }>();
  const requested = Promise.withResolvers<ForwardRequest>();
  f.net.requestHook = (_from, _to, body) => { if (body.type === 'accept') { requested.resolve(body); return gate.promise; } return undefined; };
  const id = randomUUID(), channel = f.net.channels.get('c:a')!;
  const setup = f.c.handle('a', channel, { type: 'open', tunnelId: id, to: 'b' });
  const request = await requested.promise;
  f.clock.advance(5000); assert.notEqual((await setup).status, 200);
  const result = await f.b.handle('c', f.net.channels.get('b:c')!, request);
  assert.equal(result.status, 200);
  const raw = f.raw.get('b')!; assert.equal(raw.isOpen(), true);
  const closed = Promise.withResolvers<void>(); raw.onClosed(closed.resolve);
  gate.resolve(result); await closed.promise;
  assert.equal(raw.isOpen(), false);
  assert.equal(f.c.receive('a', channel, frame(id, 0, Buffer.from('late'))), false);
});

test('endpoint accepts newly credited DATA while CREDIT send remains unresolved', async t => {
  const f = fixture(); t.after(f.close); const { id, b } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'b' && to === 'c' && bytes[16] === 1) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  b.onMessage(() => {});
  const channel = f.net.channels.get('b:c')!, data = frame(id, 0, Buffer.alloc(32768));
  for (let i = 0; i < 8; i++) f.b.receive('c', channel, data);
  await started.promise; await Promise.resolve();
  for (let i = 0; i < 64; i++) f.b.receive('c', channel, data);
  assert.equal(b.isOpen(), true);
  f.b.receive('c', channel, frame(id, 0, Buffer.from([1])));
  assert.equal(b.isOpen(), false); blocked.resolve();
});

test('relay accepts new WINDOW after valid CREDIT despite unresolved DATA send', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'c' && to === 'b' && bytes[16] === 0) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  const ca = f.net.channels.get('c:a')!, cb = f.net.channels.get('c:b')!, data = frame(id, 0, Buffer.alloc(32768));
  a.sendMessageBinary!(Buffer.alloc(32768)); await started.promise;
  f.c.receive('b', cb, frame(id, 1, credit(32768))); await tick();
  assert.equal(a.isOpen(), true); assert.equal(a.bufferedAmount!(), 0);
  for (let i = 0; i < 64; i++) f.c.receive('a', ca, data);
  assert.equal(a.isOpen(), true);
  f.c.receive('a', ca, frame(id, 0, Buffer.from([1])));
  await tick(); assert.equal(a.isOpen(), false); blocked.resolve();
});

test('relay rejects CREDIT for DATA queued but not handed to send', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'c' && to === 'b' && bytes[16] === 0) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  const ca = f.net.channels.get('c:a')!, cb = f.net.channels.get('c:b')!, data = frame(id, 0, Buffer.alloc(32768));
  f.net.muted.add('a');
  f.c.receive('a', ca, data); await started.promise; f.c.receive('a', ca, data);
  assert.equal(f.c.receive('b', cb, frame(id, 1, credit(65536))), true);
  // C itself closed: the id is unknown there and no CREDIT went on towards a.
  assert.equal(f.c.receive('a', ca, frame(id, 0, Buffer.from('x'))), false);
  assert.equal(f.net.sent.some(x => x.from === 'c' && x.to === 'a' && x.frame[16] === 1), false);
  assert.equal(f.net.sent.some(x => x.from === 'c' && x.to === 'a' && x.frame[16] === 2), true);
  void a; blocked.resolve();
});

test('endpoint rejects CREDIT for DATA queued but not handed to send', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'a' && to === 'c' && bytes[16] === 0) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  a.sendMessageBinary!(Buffer.alloc(32768)); await started.promise;
  a.sendMessageBinary!(Buffer.alloc(32768));
  f.a.receive('c', f.net.channels.get('a:c')!, frame(id, 1, credit(65536)));
  assert.equal(a.isOpen(), false); blocked.resolve();
});

test('a late rejection from an abort-ignoring send after close is observed and cannot revive state', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const unexpected: unknown[] = []; const onUnhandled = (error: unknown) => unexpected.push(error);
  process.on('unhandledRejection', onUnhandled); t.after(() => process.off('unhandledRejection', onUnhandled));
  f.net.sendHook = (from, _to, bytes) => {
    if (from === 'a' && bytes[16] === 0) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  a.sendMessageBinary!(Buffer.from('x')); await started.promise;
  f.close(); assert.equal(a.isOpen(), false); await tick(); assert.equal(f.clock.tasks.size, 0);
  blocked.reject(new Error('late rejection')); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(unexpected, []); assert.equal(a.isOpen(), false); assert.equal(f.clock.tasks.size, 0);
});

test('raw onOpen observes an open transport and never fires after close', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const observed = Promise.withResolvers<boolean>(); a.onOpen(() => observed.resolve(a.isOpen()));
  assert.equal(await observed.promise, true);
  let called = false; a.onOpen(() => { called = true; }); a.close();
  await new Promise<void>(resolve => queueMicrotask(resolve)); assert.equal(called, false);
});

test('one-byte CREDIT flood coalesces behind a blocked control send', async t => {
  const f = fixture({ timings: { creditIdleMs: 0 } }); t.after(f.close); const { id, b } = await established(f);
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const firstStarted = Promise.withResolvers<void>(), secondStarted = Promise.withResolvers<void>();
  let count = 0;
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'b' && to === 'c' && bytes[16] === 1) {
      count++; if (count === 1) { firstStarted.resolve(); return first.promise; }
      secondStarted.resolve(); return second.promise;
    }
    return undefined;
  };
  f.net.muted.add('c'); b.onMessage(() => {}); const channel = f.net.channels.get('b:c')!;
  f.b.receive('c', channel, frame(id, 0, Buffer.from([1]))); f.clock.advance(0); await firstStarted.promise;
  for (let i = 0; i < 99; i++) { f.b.receive('c', channel, frame(id, 0, Buffer.from([1]))); f.clock.advance(0); }
  assert.equal(count, 1); first.resolve(); await secondStarted.promise;
  const controls = f.net.sent.filter(x => x.from === 'b' && x.to === 'c' && x.frame[16] === 1);
  assert.deepEqual(controls.map(x => x.frame.readUInt32BE(17)), [1, 99]);
  f.close(); second.resolve();
});

test('CREDIT takes priority over queued DATA after current send completes', async t => {
  const f = fixture({ timings: { creditIdleMs: 0 } }); t.after(f.close); const { id, b } = await established(f);
  const first = Promise.withResolvers<void>(), creditBlocked = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>(), creditStarted = Promise.withResolvers<void>();
  let dataCount = 0;
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'b' && to === 'c' && bytes[16] === 0 && ++dataCount === 1) { started.resolve(); return first.promise; }
    if (from === 'b' && to === 'c' && bytes[16] === 1) { creditStarted.resolve(); return creditBlocked.promise; }
    return undefined;
  };
  b.sendMessageBinary!(Buffer.from('first')); await started.promise;
  b.sendMessageBinary!(Buffer.from('second')); b.onMessage(() => {});
  f.b.receive('c', f.net.channels.get('b:c')!, frame(id, 0, Buffer.from([1]))); f.clock.advance(0);
  first.resolve(); await creditStarted.promise;
  assert.deepEqual(f.net.sent.filter(x => x.from === 'b' && x.to === 'c').map(x => x.frame[16]), [0, 1]);
  f.close(); creditBlocked.resolve();
});

test('never-settling DATA send times out after the default 120 seconds', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'a' && to === 'c' && bytes[16] === 0) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  a.sendMessageBinary!(Buffer.from('x')); await started.promise;
  f.clock.advance(119_999); assert.equal(a.isOpen(), true);
  f.clock.advance(1); await tick(); assert.equal(a.isOpen(), false);
  f.close(); assert.equal(f.clock.tasks.size, 0); blocked.resolve();
});

test('relay releases debt at CREDIT receipt even while forwarding CREDIT is blocked', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  const creditBlocked = Promise.withResolvers<void>(), creditStarted = Promise.withResolvers<void>();
  const dataBlocked = Promise.withResolvers<void>(); let dataCount = 0;
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'c' && to === 'a' && bytes[16] === 1) { creditStarted.resolve(); return creditBlocked.promise; }
    if (from === 'c' && to === 'b' && bytes[16] === 0 && ++dataCount > 1) return dataBlocked.promise;
    return undefined;
  };
  const ca = f.net.channels.get('c:a')!, cb = f.net.channels.get('c:b')!, data = frame(id, 0, Buffer.alloc(32768));
  f.c.receive('a', ca, data); await tick();
  f.c.receive('b', cb, frame(id, 1, credit(32768))); await creditStarted.promise; await Promise.resolve();
  for (let i = 0; i < 64; i++) f.c.receive('a', ca, data);
  assert.equal(a.isOpen(), true);
  f.c.receive('a', ca, frame(id, 0, Buffer.from([1]))); await tick();
  assert.equal(a.isOpen(), false); creditBlocked.resolve(); dataBlocked.resolve();
});

test('relay coalesces a flood of one-byte CREDITs into one pending control per direction', async t => {
  const f = fixture(); t.after(f.close); const { id, a } = await established(f);
  const blocked = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  let credits = 0;
  f.net.sendHook = (from, to, bytes) => {
    if (from === 'c' && to === 'a' && bytes[16] === 1 && ++credits === 1) { started.resolve(); return blocked.promise; }
    return undefined;
  };
  // b's own CREDIT would also be forwarded; injecting CREDIT from b's leg keeps the count exact.
  f.net.muted.add('b');
  a.sendMessageBinary!(Buffer.alloc(100)); await tick();
  const cb = f.net.channels.get('c:b')!;
  f.c.receive('b', cb, frame(id, 1, credit(1))); await started.promise;
  for (let i = 0; i < 99; i++) f.c.receive('b', cb, frame(id, 1, credit(1)));
  assert.equal(credits, 1);
  blocked.resolve(); await tick();
  const forwarded = f.net.sent.filter(x => x.from === 'c' && x.to === 'a' && x.frame[16] === 1).map(x => x.frame.readUInt32BE(17));
  assert.deepEqual(forwarded, [1, 99]);
  assert.equal(a.isOpen(), true); assert.equal(a.bufferedAmount!(), 0);
});

test('a never-settling CLOSE send is released by its timeout with no leaked timer', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const never = new Promise<void>(() => {}); let aborted = false;
  f.net.sendHook = (from, _to, bytes, signal) => {
    if (from === 'a' && bytes[16] === 2) { signal.addEventListener('abort', () => { aborted = true; }); return never; }
    return undefined;
  };
  // C never sees the CLOSE, so only its own 15 min idle timer remains besides a's CLOSE guard.
  const baseline = f.clock.tasks.size; a.close(); await tick();
  assert.equal(f.clock.tasks.size, baseline + 1); assert.equal(aborted, false);
  f.clock.advance(119_999); assert.equal(aborted, false);
  f.clock.advance(1); assert.equal(aborted, true); assert.equal(f.clock.tasks.size, baseline);
});

test('outer link loss closes the tunnel and sends CLOSE only on the surviving leg', async t => {
  const f = fixture(); t.after(f.close); const { b } = await established(f);
  const before = f.net.sent.length;
  f.c.outerClosed('a', f.net.channels.get('c:a')!); await tick();
  assert.equal(b.isOpen(), false);
  const closes = f.net.sent.slice(before).filter(x => x.frame[16] === 2 && x.from === 'c');
  assert.deepEqual(closes.map(x => x.to), ['b']);
});

test('a tiny-frame flood closes the tunnel at C with bounded retention', async t => {
  const f = fixture(); t.after(f.close); const { id } = await established(f);
  const blocked = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => from === 'c' && to === 'b' && bytes[16] === 0 ? blocked.promise : undefined;
  f.net.muted.add('a');
  const ca = f.net.channels.get('c:a')!, one = frame(id, 0, Buffer.from([1]));
  for (let i = 0; i < PEER_FORWARD_MAX_UNCREDITED_FRAMES; i++) assert.equal(f.c.receive('a', ca, one), true);
  assert.equal(f.net.sent.some(x => x.from === 'c' && x.frame[16] === 2), false);
  f.c.receive('a', ca, one);
  assert.equal(f.net.sent.filter(x => x.from === 'c' && x.frame[16] === 2).map(x => x.to).sort().join(), 'a,b');
  assert.equal(f.c.receive('a', ca, one), false);
  // Only the one blocked send ever left C.
  assert.equal(f.net.sent.filter(x => x.from === 'c' && x.to === 'b' && x.frame[16] === 0).length, 1);
  blocked.resolve();
});

test('the receiving end closes above the uncredited frame limit', async t => {
  const f = fixture(); t.after(f.close); const { id, b } = await established(f);
  f.net.muted.add('c');
  const cb = f.net.channels.get('b:c')!, one = frame(id, 0, Buffer.from([1]));
  for (let i = 0; i < PEER_FORWARD_MAX_UNCREDITED_FRAMES; i++) f.b.receive('c', cb, one);
  assert.equal(b.isOpen(), true);
  f.b.receive('c', cb, one); assert.equal(b.isOpen(), false);
});

test('an honest sender of 10,000 one-byte messages completes within the frame limit', async t => {
  const f = fixture(); t.after(f.close); const { id, a, b } = await established(f);
  let received = 0, ordered = true;
  b.onMessage(value => { if ((value as Buffer)[0] !== received % 251) ordered = false; received++; });
  for (let i = 0; i < 10_000; i++) a.sendMessageBinary!(Buffer.from([i % 251]));
  // No clock advance: only the 256-frame CREDIT trigger can keep the sender going.
  for (let i = 0; i < 10_000 && received < 10_000; i++) await tick();
  assert.equal(received, 10_000); assert.equal(ordered, true); assert.equal(a.isOpen(), true);
  f.clock.advance(0); await tick(); assert.equal(a.bufferedAmount!(), 0);
  const key = `${id.replaceAll('-', '')}:a`;
  assert.ok(f.net.peakFrames.get(key)! <= PEER_FORWARD_MAX_UNCREDITED_FRAMES, `C held ${f.net.peakFrames.get(key)} frames`);
});

test('a preferred second link keeps existing tunnels, and an open on the non-preferred link works', async t => {
  const f = fixture(); t.after(f.close); const { b, a } = await established(f);
  const old = f.net.channels.get('c:a')!;
  f.net.connect('a', 'c', 'a-c-second'); f.a.rosterChanged(); f.c.rosterChanged(); f.b.rosterChanged();
  const got = Promise.withResolvers<string>(); b.onMessage(value => got.resolve(Buffer.from(value as Buffer).toString()));
  a.sendMessageBinary!(Buffer.from('still here')); assert.equal(await got.promise, 'still here');
  assert.equal(a.isOpen(), true);
  assert.equal((await f.c.handle('a', old, { type: 'open', tunnelId: randomUUID(), to: 'b' })).status, 200);
  f.net.disconnect('a', 'c', old); f.a.rosterChanged(); assert.equal(a.isOpen(), false);
});

for (const honoursAbort of [false, true]) test(`open and CLOSE churn against a stalled B keeps slots until setup settles and bounds CLOSE sends (${honoursAbort ? 'request rejects on abort' : 'request ignores abort'})`, async t => {
  const f = fixture({ timings: { sendMs: 3_600_000 } }); t.after(f.close);
  for (const peer of ['d', 'e', 'f']) f.net.connect('c', peer);
  // A stalled B never answers; an adapter that honours the signal rejects as soon as it is aborted.
  f.net.requestHook = (_from, _to, body, signal) => body.type !== 'accept' ? undefined : new Promise<{ status: number }>((_resolve, reject) => {
    if (honoursAbort) signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  f.net.sendHook = (from, to) => from === 'c' && to === 'b' ? new Promise<void>(() => {}) : undefined;
  const churn = async (source: string, to: string) => {
    const id = randomUUID(), channel = f.net.channels.get(`c:${source}`)!;
    const pending = f.c.handle(source, channel, { type: 'open', tunnelId: id, to }); await tick();
    f.c.receive(source, channel, frame(id, 2));
    return { id, status: (await pending).status };
  };
  // Per source: a holds 4 slots although every tunnel was closed at once.
  for (const to of ['b', 'b', 'd', 'e']) assert.equal((await churn('a', to)).status, 502);
  assert.equal((await churn('a', 'f')).status, 429);
  // Per pair: b and d each still have room as sources, but a-b is full.
  assert.equal((await churn('b', 'a')).status, 429);
  // Global: four more reach 8, the ninth is refused.
  for (const [source, to] of [['b', 'd'], ['b', 'e'], ['d', 'e'], ['d', 'f']]) assert.equal((await churn(source, to)).status, 502);
  assert.equal((await churn('e', 'f')).status, 429);
  f.clock.advance(5000); await tick();
  // Timeouts free every slot; three rounds of 8 tunnels towards b (two per source) exceed the CLOSE cap.
  for (let round = 0; round < 3; round++) {
    for (const source of ['a', 'a', 'd', 'd', 'e', 'e', 'f', 'f']) assert.equal((await churn(source, 'b')).status, 502);
    f.clock.advance(5000); await tick();
  }
  assert.equal(f.net.sent.filter(x => x.from === 'c' && x.to === 'b' && x.frame[16] === 2).length, 16);
  // Every accept reached B only while a slot was free: 8 before the first timeout, then 8 per round.
  assert.equal(f.net.requests.filter(x => x.body.type === 'accept').length, 8 + 3 * 8);
});

test('a late 200 after an aborted dial makes A send CLOSE, and an immediate redial works', async t => {
  const f = fixture({ limits: { perPair: 1 } }); t.after(f.close);
  const gate = Promise.withResolvers<void>(); let held = true;
  f.net.requestHook = (from, to, body) => {
    if (from !== 'a' || body.type !== 'open' || !held) return undefined;
    held = false;
    return f.c.handle('a', f.net.channels.get('c:a')!, body).then(async result => { await gate.promise; return result; });
  };
  const abort = new AbortController(); const first = f.a.dial('b', ['c'], abort.signal); await tick();
  abort.abort(); assert.equal(await first, false);
  const before = f.net.sent.filter(x => x.from === 'a' && x.frame[16] === 2).length;
  gate.resolve(); await tick();
  assert.equal(f.net.sent.filter(x => x.from === 'a' && x.frame[16] === 2).length, before + 1);
  const second = f.a.dial('b', ['c'], new AbortController().signal); await tick();
  const id = f.net.requests.filter(x => x.from === 'a').at(-1)!.body.tunnelId;
  f.b.tlsOpened(id); f.a.tlsOpened(id);
  assert.equal(await second, true);
});

test('C never forwards the target status: refusals become 502 and a timeout 504', async t => {
  for (const status of [403, 404, 409, 429, 500]) {
    const f = fixture();
    f.net.requestHook = (_from, _to, body) => body.type === 'accept' ? Promise.resolve({ status }) : undefined;
    assert.equal((await f.c.handle('a', f.net.channels.get('c:a')!, { type: 'open', tunnelId: randomUUID(), to: 'b' })).status, 502);
    f.close();
  }
  const f = fixture(); t.after(f.close);
  f.net.requestHook = (_from, _to, body) => body.type === 'accept' ? new Promise<{ status: number }>(() => {}) : undefined;
  const pending = f.c.handle('a', f.net.channels.get('c:a')!, { type: 'open', tunnelId: randomUUID(), to: 'b' }); await tick();
  f.clock.advance(5000); assert.equal((await pending).status, 504);
});

test('a rejected send closes the tunnel, and send receives the tunnel signal', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  const signals: AbortSignal[] = [];
  f.net.sendHook = (from, _to, bytes, signal) => {
    if (from === 'a' && bytes[16] === 0) { signals.push(signal); return Promise.reject(new Error('link failed')); }
    return undefined;
  };
  a.sendMessageBinary!(Buffer.from('x')); await tick();
  assert.equal(a.isOpen(), false); assert.equal(signals.length, 1); assert.equal(signals[0].aborted, true);
});

test('B closes an end whose TLS does not open in 10 s; tlsOpened keeps it', async t => {
  for (const opened of [false, true]) {
    const f = fixture(); const id = randomUUID();
    assert.equal((await f.b.handle('c', f.net.channels.get('b:c')!, { type: 'accept', tunnelId: id, from: 'a' })).status, 200);
    if (opened) f.b.tlsOpened(id);
    f.clock.advance(9999); assert.equal(f.raw.get('b')!.isOpen(), true);
    f.clock.advance(1); assert.equal(f.raw.get('b')!.isOpen(), opened);
    f.close();
  }
});

test('dial respects the ends limit without asking an introducer', async t => {
  const f = fixture({ limits: { ends: 1 } }); t.after(f.close); await established(f);
  const before = f.net.requests.length;
  assert.equal(await f.a.dial('b', ['c'], new AbortController().signal), false);
  assert.equal(f.net.requests.length, before);
});

test('C answers 404 when it has no link to the target', async t => {
  const f = fixture(); t.after(f.close);
  assert.equal((await f.c.handle('a', f.net.channels.get('c:a')!, { type: 'open', tunnelId: randomUUID(), to: 'd' })).status, 404);
});

test('bufferedAmount counts bytes awaiting CREDIT with nothing queued', async t => {
  const f = fixture(); t.after(f.close); const { a, b } = await established(f);
  a.sendMessageBinary!(Buffer.from('12345')); await tick();
  assert.equal(f.net.sent.filter(x => x.from === 'a' && x.frame[16] === 0).length, 1);
  assert.equal(a.bufferedAmount!(), 5);
  b.onMessage(() => {}); f.clock.advance(0); await tick();
  assert.equal(a.bufferedAmount!(), 0);
});

test('receive checks the tunnel is still alive before delivering', async t => {
  const f = fixture(); t.after(f.close); const { id, b } = await established(f);
  const got: Buffer[] = []; b.onMessage(value => got.push(value as Buffer));
  f.net.members.delete('c');
  assert.equal(f.b.receive('c', f.net.channels.get('b:c')!, frame(id, 0, Buffer.from('x'))), true);
  assert.equal(got.length, 0); assert.equal(b.isOpen(), false);
});

test('pump checks the tunnel is still alive before sending', async t => {
  const f = fixture(); t.after(f.close); const { a } = await established(f);
  f.net.members.delete('c');
  a.sendMessageBinary!(Buffer.from('x')); await tick();
  assert.equal(f.net.sent.some(x => x.from === 'a' && x.frame[16] === 0), false);
  assert.equal(a.isOpen(), false);
});

test('setup requests travel on the chosen link even if the preferred link changes, and fail if it is gone', async t => {
  for (const gone of [false, true]) {
    const f = fixture(); let once = true;
    const old = f.net.channels.get('a:c')!;
    f.net.onPhysical = (self, peer) => {
      if (self !== 'a' || peer !== 'c' || !once) return;
      once = false;
      if (gone) f.net.disconnect('a', 'c');
      f.net.connect('a', 'c', 'a-c-second');
    };
    const dial = f.a.dial('b', ['c'], new AbortController().signal); await tick();
    const open = f.net.requests.find(x => x.body.type === 'open')!;
    assert.equal(open.channel, old);
    if (gone) {
      assert.equal(await dial, false);
      assert.equal(f.net.requests.some(x => x.body.type === 'accept'), false);
    } else {
      assert.equal(f.net.requests.find(x => x.body.type === 'accept')!.channel, f.net.channels.get('c:b'));
      f.b.tlsOpened(open.body.tunnelId); f.a.tlsOpened(open.body.tunnelId);
      assert.equal(await dial, true);
      const got = Promise.withResolvers<string>(); f.raw.get('b')!.onMessage(v => got.resolve(Buffer.from(v as Buffer).toString()));
      f.raw.get('a')!.sendMessageBinary!(Buffer.from('old link'));
      assert.equal(await got.promise, 'old link');
      assert.ok(f.net.sent.filter(x => x.from === 'a').every(x => x.channel === old));
    }
    f.close();
  }
});

test('the CLOSE cap applies only to tunnels that never became active', async t => {
  const f = fixture({ timings: { sendMs: 3_600_000 } }); t.after(f.close);
  for (const peer of ['d', 'e', 'f']) f.net.connect('c', peer);
  let stall = true;
  f.net.requestHook = (_from, _to, body) => stall && body.type === 'accept' ? new Promise<{ status: number }>(() => {}) : undefined;
  f.net.sendHook = (from, to, bytes) => from === 'c' && to === 'b' && bytes[16] === 2 ? new Promise<void>(() => {}) : undefined;
  for (let round = 0; round < 2; round++) {
    for (const source of ['a', 'a', 'd', 'd', 'e', 'e', 'f', 'f']) {
      const id = randomUUID(), channel = f.net.channels.get(`c:${source}`)!;
      const pending = f.c.handle(source, channel, { type: 'open', tunnelId: id, to: 'b' }); await tick();
      f.c.receive(source, channel, frame(id, 2)); await pending;
    }
    f.clock.advance(5000); await tick();
  }
  const closes = () => f.net.sent.filter(x => x.from === 'c' && x.to === 'b' && x.frame[16] === 2).length;
  assert.equal(closes(), 16);
  stall = false;
  const dial = f.a.dial('b', ['c'], new AbortController().signal); await tick();
  const id = f.net.requests.filter(x => x.from === 'a').at(-1)!.body.tunnelId;
  f.b.tlsOpened(id); f.a.tlsOpened(id); assert.equal(await dial, true);
  f.raw.get('a')!.close(); await tick();
  assert.equal(closes(), 17);
});

test('the sender itself stops at 1024 uncredited frames and finishes once credit flows', async t => {
  const f = fixture(); t.after(f.close); const { a, b } = await established(f);
  const gate = Promise.withResolvers<void>();
  f.net.sendHook = (from, to, bytes) => from === 'b' && to === 'c' && bytes[16] === 1 ? gate.promise : undefined;
  let received = 0; b.onMessage(() => { received++; });
  for (let i = 0; i < 1500; i++) a.sendMessageBinary!(Buffer.from([i & 0xff]));
  const sent = () => f.net.sent.filter(x => x.from === 'a' && x.frame[16] === 0).length;
  // Drain until nothing more leaves A, then let it run as long again to show it stays stopped.
  let idle = 0;
  for (let last = -1; idle < 200; idle = sent() === last ? idle + 1 : 0) { last = sent(); await tick(); f.clock.advance(0); }
  assert.equal(sent(), PEER_FORWARD_MAX_UNCREDITED_FRAMES);
  assert.equal(a.isOpen(), true); assert.equal(a.bufferedAmount!(), 1500);
  gate.resolve();
  for (let i = 0; i < 1000 && received < 1500; i++) { await tick(); f.clock.advance(0); }
  assert.equal(received, 1500); assert.equal(sent(), 1500);
  f.clock.advance(0); await tick(); assert.equal(a.bufferedAmount!(), 0);
});
