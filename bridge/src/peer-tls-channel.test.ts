import { strict as assert } from 'node:assert';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { selfSignedCertificate } from './direct-transport/dtls-identity.js';
import type { LinkDataChannel } from './peer-link.js';
import { peerHybridTlsAvailable, wrapPeerTlsChannel } from './peer-tls-channel.js';

function identity(name: string) {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const cert = selfSignedCertificate(key, name, new Date(Date.now() - 60_000), new Date(Date.now() + 86_400_000));
  return { key, cert, fingerprint: new X509Certificate(cert).fingerprint256 };
}

// Deliver the TLS byte stream in fragments, even when the sender issued a single DataChannel message.
class TestChannel implements LinkDataChannel {
  peer!: TestChannel;
  open = true;
  buffered = 0;
  onOpened = () => {};
  onClose = () => {};
  receive = (_message: string | Buffer | ArrayBuffer) => {};
  transmitted: Buffer[] = [];
  sendMessage(): boolean { throw new Error('Unexpected plaintext transport'); }
  sendMessageBinary(message: Buffer) {
    const packet = Buffer.from(message);
    this.transmitted.push(packet);
    queueMicrotask(() => {
      if (this.peer.open) for (let i = 0; i < packet.length; i += 19) this.peer.receive(packet.subarray(i, i + 19));
    });
    return false; // A native queued send is accepted.
  }
  bufferedAmount() { return this.buffered; }
  isOpen() { return this.open; }
  close() {
    if (!this.open) return;
    this.open = false; this.onClose(); this.peer.close();
  }
  onOpen(cb: () => void) { this.onOpened = cb; }
  onClosed(cb: () => void) { this.onClose = cb; }
  onError() {}
  onMessage(cb: (message: string | Buffer | ArrayBuffer) => void) { this.receive = cb; }
}

const server = identity('desk'), client = identity('studio');
function pair(wrongPin?: 'server' | 'client', serverIdentity = server, clientIdentity = client, strictServer = false, strictClient = false) {
  const a = new TestChannel(), b = new TestChannel();
  a.peer = b; b.peer = a;
  const left = wrapPeerTlsChannel(a, { server: false, ...clientIdentity, requireMlDsa: strictClient,
    peerFingerprint: wrongPin === 'client' ? clientIdentity.fingerprint : serverIdentity.fingerprint });
  const right = wrapPeerTlsChannel(b, { server: true, ...serverIdentity, requireMlDsa: strictServer,
    peerFingerprint: wrongPin === 'server' ? serverIdentity.fingerprint : clientIdentity.fingerprint });
  return { left, right, a, b };
}

test('hybrid TLS authenticates both pins and carries ordered text and binary over fragmented SCTP', { timeout: 5000 }, async t => {
  assert.equal(peerHybridTlsAvailable(), true);
  const { left, right, a, b } = pair();
  t.after(() => left.close());
  assert.equal(left.sendMessage('early'), false);
  await Promise.all([left, right].map(link => new Promise<void>(resolve => link.onOpen(resolve))));
  const marker = 'unique terminal é 🔑 fragment';
  const payload = Buffer.alloc(61_440, 0x71);
  const received: (string | Buffer | ArrayBuffer)[] = [];
  const arrived = Promise.withResolvers<void>();
  right.onMessage(message => { received.push(message); if (received.length === 4) arrived.resolve(); });
  const answered = Promise.withResolvers<void>();
  left.onMessage(message => { assert.equal(message, 'reply'); answered.resolve(); });
  left.sendMessage(marker); left.sendMessageBinary!(payload); left.sendMessage(''); left.sendMessageBinary!(Buffer.alloc(0));
  right.sendMessage('reply');
  await Promise.all([arrived.promise, answered.promise]);
  assert.deepEqual(received, [marker, payload, '', Buffer.alloc(0)]);
  assert.equal(Buffer.concat(a.transmitted).includes(Buffer.from(marker)), false);
  assert.equal(Buffer.concat(b.transmitted).includes(Buffer.from('reply')), false);
});

for (const bad of ['client', 'server'] as const) {
  test(`a wrong ${bad} pin closes both sides before either application can send`, { timeout: 5000 }, async t => {
    const { left, right } = pair(bad);
    t.after(() => left.close());
    const opened: number[] = [];
    await Promise.all([left, right].map((link, index) => new Promise<void>(resolve => {
      link.onOpen(() => opened.push(index)); link.onClosed(resolve);
    })));
    assert.deepEqual(opened, []);
    assert.equal(left.sendMessage('data'), false);
    assert.equal(right.sendMessage('data'), false);
  });
}

test('independently pinned TLS requires ML-DSA authentication by both peers', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-tls-identities-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [alice, bob] = await Promise.all([createPeerPqIdentity(join(dir, 'a')), createPeerPqIdentity(join(dir, 'b'))]);
  const a = { ...alice, fingerprint: alice.fingerprint256 }, b = { ...bob, fingerprint: bob.fingerprint256 };
  const { left, right } = pair(undefined, a, b, true, true);
  t.after(() => left.close());
  await Promise.all([left, right].map(link => new Promise<void>(resolve => link.onOpen(resolve))));
  const received = new Promise(resolve => right.onMessage(resolve));
  left.sendMessage('verified');
  assert.equal(await received, 'verified');

  for (const bad of [
    () => pair('client', a, b, true, true),
    () => pair('server', a, b, true, true),
    () => pair(undefined, a, client, true, false),
    () => pair(undefined, server, b, false, true),
  ]) {
    const denied = bad();
    let opens = 0;
    await Promise.all([denied.left, denied.right].map(link => new Promise<void>(resolve => {
      link.onOpen(() => { opens++; }); link.onClosed(resolve);
    })));
    assert.equal(opens, 0);
  }
});

test('a TLS 1.3 peer offering only a classical group cannot open the hybrid channel', { timeout: 5000 }, async t => {
  const { Duplex } = await import('node:stream');
  const { connect } = await import('node:tls');
  const a = new TestChannel(), b = new TestChannel();
  a.peer = b; b.peer = a;
  const hybrid = wrapPeerTlsChannel(b, { server: true, ...server, peerFingerprint: client.fingerprint });
  const wire = new Duplex({ read() {}, write(chunk, _, done) { a.sendMessageBinary(chunk); done(); } });
  a.onMessage(message => wire.push(message));
  const legacy = connect({ socket: wire, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519',
    rejectUnauthorized: false, cert: client.cert, key: client.key });
  legacy.on('error', () => {});
  t.after(() => { legacy.destroy(); wire.destroy(); hybrid.close(); });
  let opens = 0;
  hybrid.onOpen(() => { opens++; });
  await new Promise<void>(resolve => hybrid.onClosed(resolve));
  assert.equal(opens, 0);
  assert.equal(hybrid.isOpen(), false);
});

test('queued file frames resume in order when SCTP drains and an oversized backlog closes the link', { timeout: 5000 }, async t => {
  const { left, right, a } = pair();
  t.after(() => left.close());
  await Promise.all([left, right].map(link => new Promise<void>(resolve => link.onOpen(resolve))));
  const first = Buffer.alloc(60 * 1024, 0x01);
  const second = Buffer.alloc(60 * 1024, 0x02);
  const chunks: (string | Buffer | ArrayBuffer)[] = [];
  const done = Promise.withResolvers<void>();
  right.onMessage(chunk => { chunks.push(chunk); if (chunks.length === 2) done.resolve(); });
  a.buffered = 3 * 1024 * 1024;
  const oldCount = a.transmitted.length;
  left.sendMessageBinary!(first); left.sendMessageBinary!(second);
  assert.ok(left.bufferedAmount!() >= a.buffered);
  assert.equal(a.transmitted.length, oldCount);
  a.buffered = 0;
  const keepAlive = setInterval(() => {}, 1000);  // The real SCTP connection keeps the event loop alive while draining.
  t.after(() => clearInterval(keepAlive));
  await done.promise;
  assert.deepEqual(chunks, [first, second]);
  a.buffered = 9 * 1024 * 1024;
  assert.equal(left.sendMessage('over capacity'), false);
  assert.equal(left.isOpen(), false);
  assert.equal(right.isOpen(), false);
});
