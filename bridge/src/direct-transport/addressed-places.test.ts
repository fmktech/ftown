import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { after, test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PeerConnection, cleanup } from 'node-datachannel';
import { ADDRESSED_CHANNEL_ID, ADDRESSED_UFRAG_PREFIX } from './contract.js';
import { loadOrCreateDtlsIdentity } from './dtls-identity.js';
import { AddressedListener, type AddressedConnection } from './addressed-listener.js';
import { freePort } from '../free-port.test.js';

/** Real packets on a real port: connections nobody follows up, and one client that answers. */

after(() => { cleanup(); });

/** A first STUN check as a browser sends it, from a socket that ignores everything it gets back. */
function firstCheck(n: number): Buffer {
  const server = `${ADDRESSED_UFRAG_PREFIX}silentsilentsilentsile${String(n).padStart(4, '0')}`;
  const name = Buffer.from(`${server}:sil${n}`);
  const padded = Buffer.alloc(Math.ceil(name.length / 4) * 4);
  name.copy(padded);
  const head = Buffer.alloc(24);
  // The length counts the signature that follows, as the signature itself expects.
  head.writeUInt16BE(0x0001, 0); head.writeUInt16BE(4 + padded.length + 24, 2); head.writeUInt32BE(0x2112a442, 4); head.writeUInt32BE(n + 1, 16);
  head.writeUInt16BE(0x0006, 20); head.writeUInt16BE(name.length, 22);
  const check = Buffer.concat([head, padded]);
  return Buffer.concat([check, Buffer.from([0, 8, 0, 20]), createHmac('sha1', server).update(check).digest()]);
}

function stands(pc: PeerConnection): boolean {
  try { return ['connected', 'completed'].includes(pc.iceState()); } catch { return false; /* closed */ }
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-places-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = loadOrCreateDtlsIdentity(dir);
  const port = await freePort();
  const built: PeerConnection[] = [];
  const kept: unknown[] = [];
  let changed = () => {};
  const listener = new AddressedListener({ port, identity, log: () => {},
    connectionFactory: (name, config) => {
      const pc = new PeerConnection(name, config);
      built.push(pc);
      changed();
      return pc as unknown as AddressedConnection;
    },
    adopt: (pc, channel) => { kept.push(pc); channel.onMessage(message => { channel.sendMessage(`echo:${String(message)}`); }); return true; } });
  t.after(() => listener.stop());

  const sockets: Socket[] = [];
  t.after(() => { for (const socket of sockets) socket.close(); });
  /** Sends `count` first checks that nobody follows up and waits until the listener has acted on all of them. */
  async function silent(count: number, expected = count): Promise<void> {
    const before = built.length;
    const done = new Promise<void>(resolve => { changed = () => { if (built.length >= before + expected) resolve(); }; });
    const socket = createSocket('udp4');
    sockets.push(socket);
    await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
    for (let n = 0; n < count; n++) socket.send(firstCheck(before + n), port, '127.0.0.1');
    await done;
  }
  /** A client as a browser: it knows address, port and fingerprint. Resolves with the echo, or `none` when nothing came in time. */
  async function client(through = port): Promise<string> {
    const pc = new PeerConnection('client', { iceServers: [], bindAddress: '127.0.0.1', disableAutoNegotiation: true });
    t.after(() => pc.close());
    const channel = pc.createDataChannel('', { negotiated: true, id: ADDRESSED_CHANNEL_ID });
    const offer = await new Promise<string>(resolve => { pc.onLocalDescription(sdp => resolve(sdp)); pc.setLocalDescription('offer'); });
    const ufrag = `${ADDRESSED_UFRAG_PREFIX}${/a=ice-pwd:(\S+)/.exec(offer)![1]}`;
    const reply = new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve('none'), 15_000);
      channel.onMessage(message => { clearTimeout(timer); resolve(String(message)); });
      channel.onOpen(() => { channel.sendMessage('hello'); });
    });
    pc.setRemoteDescription(['v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=ice-lite', `m=application ${through} UDP/DTLS/SCTP webrtc-datachannel`,
      'c=IN IP4 127.0.0.1', 'a=mid:0', 'a=setup:passive', `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${ufrag}`, `a=fingerprint:sha-256 ${identity.fingerprint}`,
      'a=sctp-port:5000', 'a=max-message-size:262144', `a=candidate:1 1 UDP 1 127.0.0.1 ${through} typ host`, 'a=end-of-candidates', ''].join('\r\n'), 'answer');
    return reply;
  }
  /** A line on which nothing comes back to the client until `open` is called. Resolves with its port. */
  async function lossyLine() {
    const front = createSocket('udp4'), back = createSocket('udp4');
    sockets.push(front, back);
    let clientPort = 0, passes = false;
    front.on('message', (data, from) => { clientPort = from.port; back.send(data, port, '127.0.0.1'); });
    back.on('message', data => { if (passes) front.send(data, clientPort, '127.0.0.1'); });
    for (const socket of [front, back]) await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
    return { port: front.address().port, open: () => { passes = true; } };
  }
  /** Resolves when the listener has built that many connections. */
  const builtCount = (count: number) => new Promise<void>(resolve => { changed = () => { if (built.length >= count) resolve(); }; changed(); });
  return { built, silent, client, lossyLine, builtCount };
}

test('connections that do not answer leave room for one that does', { timeout: 30_000 }, async t => {
  const f = await setup(t);
  await f.silent(16);
  assert.equal(await f.client(), 'echo:hello');
  // What the places are counted by: only the one that answers ever stands.
  assert.deepEqual(f.built.map(stands), [...Array<boolean>(16).fill(false), true]);
});

test('a client whose answers were lost for longer than the time-out gets in with its next check', { timeout: 30_000 }, async t => {
  const f = await setup(t);
  const line = await f.lossyLine();
  const reply = f.client(line.port);
  // The first connection has been given up, and the client's next check has started another one.
  await f.builtCount(2);
  line.open();
  assert.equal(await reply, 'echo:hello');
});
