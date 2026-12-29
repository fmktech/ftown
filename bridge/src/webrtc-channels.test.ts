import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanup, type DataChannel, initLogger, PeerConnection } from 'node-datachannel';
import { AddressedListener, type AddressedConnection } from './direct-transport/addressed-listener.js';
import { ADDRESSED_UFRAG_PREFIX } from './direct-transport/contract.js';
import { PEER_LINK_LABEL, PeerLinks } from './peer-link.js';
import { connectInOrder, LIBRARY_FAULT, noteLibraryFault, openDespiteLibraryFault } from './library-fault.test.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { closeChannel, heldChannels, lostChannelCount, retainChannel, retainReceivedChannel } from './webrtc-channels.js';
import { remoteEnrollmentPeer } from './workspace/remote-enrollment-peer.js';

const COUNT = 10;
const peer = {
  bridgeId: 'other', endpoint: { version: 1, id: 'endpoint', ownerId: 'account', kind: 'bridge', publicKey: 'key' },
  authPublicKey: 'auth', label: 'Other', approvedAt: 1,
} satisfies LedgerBridge;
const peerLinks = (factory?: ConstructorParameters<typeof PeerLinks>[0]['factory']) => new PeerLinks({ factory, bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: [], log() {},
  execute: async () => { throw new Error('Unexpected request'); } });

async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i++) { if (check()) return; await delay(10); }
  throw new Error(what);
}

function described(pc: PeerConnection): Promise<string> {
  return new Promise(resolve => {
    const done = () => { if (pc.gatheringState() === 'complete') resolve(pc.localDescription()!.sdp); };
    pc.onGatheringStateChange(done);
    done();
  });
}

/** Another device that opens more channels than the bridge takes. Resolves once the bridge has closed them. */
async function offerChannels(labels: string[], answer: (sdp: string) => Promise<string>): Promise<void> {
  const pc = new PeerConnection('device', { iceServers: [] });
  let connected = false, closed = 0;
  pc.onStateChange(state => { if (state === 'connected') connected = true; });
  const channels = labels.map(label => pc.createDataChannel(label));
  for (const channel of channels) channel.onClosed(() => { closed++; });
  await connectInOrder(pc, await described(pc), async sdp => ({ sdp: await answer(sdp) }));
  await until('connected', () => connected);
  await until('a channel closed by the bridge', () => closed > 0);
  pc.close();
  await until('all channels closed', () => closed === channels.length);
}

/** The device's own channels. One that is garbage-collected closes itself, and crashes the cleanup. */
const deviceChannels: DataChannel[] = [];
function deviceChannel(device: PeerConnection, label: string): void {
  const channel = device.createDataChannel(label);
  channel.onClosed(() => undefined);
  deviceChannels.push(channel);
}

/** Channels that a device opened, none of them held yet, and the device's end of the connection. */
async function received(): Promise<{ device: PeerConnection; bridge: PeerConnection; channels: DataChannel[] }> {
  const device = new PeerConnection('device', { iceServers: [] }), bridge = new PeerConnection('bridge', { iceServers: [] });
  const channels: DataChannel[] = [];
  for (let i = 0; i < COUNT; i++) deviceChannel(device, 'any');
  bridge.onDataChannel(channel => { channels.push(channel); });
  await connectInOrder(device, await described(device), async sdp => {
    bridge.setRemoteDescription(sdp, 'offer');
    return { sdp: await described(bridge) };
  });
  await until('all channels', () => channels.length === COUNT);
  return { device, bridge, channels };
}
/** Until the library has closed a channel of a closed connection on its own thread. This one is kept busy, so it cannot hear of it. */
function closedMeanwhile(channel: DataChannel): void {
  const from = Date.now();
  while (channel.isOpen()) if (Date.now() - from > 10_000) throw new Error('The channel stays open');
}

/** Each one drops channels the way a running bridge does. */
const scenarios: Record<string, () => Promise<void>> = {
  async 'dials that get no answer'() {
    for (let i = 0; i < COUNT; i++) {
      const links = peerLinks();
      assert.equal(await links.ensure(peer, async () => { throw new Error('unreachable'); }), false);
      links.closeAll();
    }
  },
  async 'more than one channel on a link'() {
    const links = peerLinks();
    await offerChannels(Array(COUNT).fill(PEER_LINK_LABEL), async sdp => (await links.accept(peer, 'pair', sdp)).sdp);
    links.closeAll();
  },
  async 'a link whose connection has just closed'() {
    let connection: PeerConnection | undefined, own: DataChannel | undefined, listeners = 0, disturbed = 0;
    const links = peerLinks((name, config) => {
      const pc = connection = new PeerConnection(name, config);
      return new Proxy(pc, { get: (_target, key: keyof PeerConnection) => key !== 'onDataChannel' ? (pc[key] as () => unknown).bind(pc)
        : (cb: (channel: DataChannel) => void) => pc.onDataChannel(channel => {
          own = channel;
          cb(new Proxy(channel, { get: (_channel, name: keyof DataChannel) => (...args: never[]) => {
            if (name === 'onClosed') listeners++;
            if (name === 'close' && !channel.isOpen()) disturbed++;
            return (channel[name] as (...args: never[]) => unknown)(...args);
          } }));
        }) }) as never;
    });
    const device = new PeerConnection('device', { iceServers: [] });
    deviceChannel(device, PEER_LINK_LABEL);
    await connectInOrder(device, await described(device), sdp => links.accept(peer, 'pair', sdp));
    await until('the channel', () => !!own);
    connection!.close();
    closedMeanwhile(own!);
    links.closeAll();
    device.close();
    assert.deepEqual([listeners, disturbed], [1, 0]);
  },
  async 'connections to the fixed address that are refused'() {
    let request: ((request: { ufrag: string; localUfrag: string; host: string; port: number }) => void) | undefined;
    let refused = 0;
    new AddressedListener({ port: 1, identity: { certPath: '', keyPath: '' } as never, log() {}, adopt: () => { refused++; return false; },
      muxFactory: () => ({ onUnhandledStunRequest(cb: typeof request) { request = cb; }, stop() {} }) as never,
      connectionFactory: name => new PeerConnection(name, { iceServers: [], disableAutoNegotiation: true }) as unknown as AddressedConnection });
    for (let i = 0; i < COUNT; i++) request!({ ufrag: `uFr${i}`, localUfrag: `${ADDRESSED_UFRAG_PREFIX}abcdefghijklmnopqrstuvwx`, host: '127.0.0.1', port: 50_000 });
    assert.equal(refused, COUNT);
  },
  async 'channels with another name during an enrollment'() {
    const remote = remoteEnrollmentPeer('inviting', true, false, new AbortController().signal);
    await offerChannels(Array(COUNT).fill('another'), async sdp => {
      const answer = remote.gather('answer');
      remote.pc.setRemoteDescription(sdp, 'offer');
      return answer;
    });
    remote.close();
  },
  async 'an enrollment that ends before anybody answers'() {
    const joining = remoteEnrollmentPeer('joining', false, false, new AbortController().signal);
    await joining.gather('offer');
    assert.equal(heldChannels(), 1);
    joining.close();
  },
  async 'channels that were closed before the bridge saw them'() {
    const { device, bridge, channels } = await received();
    bridge.close();
    for (const channel of channels) closedMeanwhile(channel);
    let told = 0;
    for (const channel of channels) retainReceivedChannel(channel, () => { told++; });
    await until('all told', () => told === channels.length);
    // It closes them one after the other, so at least the end of the first was told before anybody listened.
    assert.ok(lostChannelCount() > 0, 'the library does not repeat the end of a channel');
    device.close();
  },
  async 'channels that close while their listener changes'() {
    const { device, bridge, channels } = await received();
    let told = 0;
    for (const channel of channels) retainReceivedChannel(channel);
    bridge.close();
    closedMeanwhile(channels[0]);
    for (const channel of channels) retainChannel(channel, () => { told++; });
    await until('all told', () => told === channels.length);
    assert.equal(lostChannelCount(), 0);
    device.close();
  },
  async 'channels that are closed while their connection closes'() {
    const { device, bridge, channels } = await received();
    let told = 0;
    for (const channel of channels) retainReceivedChannel(channel, () => { told++; });
    bridge.close();
    closedMeanwhile(channels[0]);
    for (const channel of channels) closeChannel(channel);
    device.close();
    await until('all told', () => told === channels.length);
  },
};

const self = fileURLToPath(import.meta.url), child = process.argv.indexOf('--drop-channels');
if (child > 0) {
  initLogger('Error', (_level, message) => { console.error(message); });
  await scenarios[process.argv[child + 1]]();
  await until(`${heldChannels()} channels are still held`, () => heldChannels() === 0);
  for (let i = 0; i < 10; i++) { (globalThis as unknown as { gc(): void }).gc(); await delay(10); }
  cleanup();
  console.log('cleaned up');
  process.exit(0);
}

/**
 * What the library does with the end of a channel (data-channel-wrapper.cpp, libdatachannel's impl/channel.cpp): it is told once, to
 * the listener of that moment; `close()` and a new listener drop what has not arrived.
 */
class NativeChannel {
  private listener: (() => void) | undefined; private open = true; private gone = false; private called = false;
  closes = 0;
  constructor(private readonly stream = 1) { if (stream === 65_535) this.open = false; }
  getId() { this.check(); return this.stream; }
  isOpen() { return !this.gone && this.open; }
  onClosed(cb: () => void) { this.check(); this.listener = cb; this.called = false; }
  close() { this.closes++; if (this.open || this.stream === 65_535) this.tell(); this.open = false; this.gone = true; if (!this.called) this.listener = undefined; }
  /** On the library's own thread: first it is closed, then it is told, then JavaScript hears it. */
  markClosed() { this.open = false; }
  tell() { this.called = !!this.listener; if (!this.called) this.listener = undefined; }
  deliver() { if (this.called) { this.called = false; this.gone = true; this.listener!(); } }
  private check() { if (this.gone) throw new Error('called on destroyed channel'); }
}
const turns = async (count: number) => { for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve)); };

test('a new listener hears the end that was already on its way', async () => {
  const channel = new NativeChannel(), told: string[] = [], held = heldChannels();
  retainReceivedChannel(channel, () => told.push('first'));
  channel.markClosed(); channel.tell();
  retainChannel(channel, () => told.push('second'));
  channel.deliver();
  assert.deepEqual([told, heldChannels() - held], [['second'], 0]);
});

test('a channel that the library is just closing is left alone, so its end arrives', async () => {
  const channel = new NativeChannel(), lost = lostChannelCount(); let told = 0;
  retainReceivedChannel(channel, () => { told++; });
  channel.markClosed();
  closeChannel(channel);
  channel.tell();
  await turns(5);
  assert.deepEqual([channel.closes, told], [0, 0]);
  channel.deliver();
  closeChannel(channel);
  await turns(5);
  assert.deepEqual([channel.closes, told, lostChannelCount() - lost], [0, 1, 0]);
});

test('an end that is lost is told all the same, once, and the channel stays held', async () => {
  const held = heldChannels(), lost = lostChannelCount(); let told = 0;
  const early = new NativeChannel(); early.markClosed(); early.tell();
  retainReceivedChannel(early, () => { told++; });
  // It closes between the question whether it is open and `close()`.
  const between = new NativeChannel(), isOpen = between.isOpen.bind(between);
  retainReceivedChannel(between, () => { told++; });
  between.isOpen = () => { const open = isOpen(); between.markClosed(); return open; };
  closeChannel(between);
  assert.equal(heldChannels() - held, 2);
  await turns(5);
  assert.deepEqual([told, heldChannels() - held, lostChannelCount() - lost], [2, 0, 2]);
});

test('a channel that never got a stream is closed itself, and one that waits for its connection is not', async () => {
  const unused = new NativeChannel(65_535), waiting = new NativeChannel(); let told = 0;
  waiting.markClosed(); // not open yet looks the same
  retainChannel(unused, () => { told++; }); retainChannel(waiting);
  closeChannel(unused); closeChannel(waiting);
  unused.deliver();
  assert.deepEqual([unused.closes, waiting.closes, told], [1, 0, 1]);
  waiting.tell(); waiting.deliver();
});

/** Whether a child ended because the library broke its connection. A crash never counts: it is what these tests look for. */
const brokenByLibrary = (error: { signal?: NodeJS.Signals | null } | null, output: string): boolean => !!error && !error.signal && output.includes(LIBRARY_FAULT);

test('a child that crashed is not started again, whatever the library reported before', () => {
  const ended = Object.assign(new Error('ended'), { signal: null }), crashed = Object.assign(new Error('crashed'), { signal: 'SIGSEGV' as const });
  assert.equal(brokenByLibrary(ended, `DTLS recv: ${LIBRARY_FAULT}`), true);
  assert.equal(brokenByLibrary(crashed, `DTLS recv: ${LIBRARY_FAULT}`), false);
  assert.equal(brokenByLibrary(ended, 'another error'), false);
  assert.equal(brokenByLibrary(null, LIBRARY_FAULT), false);
});

for (const scenario of Object.keys(scenarios)) {
  test(`the native cleanup survives ${scenario}`, async () => {
    const { error, output } = await openDespiteLibraryFault(() => new Promise<{ error: Error | null; output: string } | undefined>(resolve => {
      execFile(process.execPath, ['--expose-gc', '--import', 'tsx', self, '--drop-channels', scenario], { timeout: 60_000 },
        (error, stdout, stderr) => {
          const output = stdout + stderr;
          if (!brokenByLibrary(error, output)) return resolve({ error, output });
          noteLibraryFault();
          resolve(undefined);
        });
    }));
    assert.equal(error, null, output);
    assert.match(output, /cleaned up/);
  });
}
