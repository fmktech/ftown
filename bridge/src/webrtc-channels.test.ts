import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanup, PeerConnection } from 'node-datachannel';
import { AddressedListener, type AddressedConnection } from './direct-transport/addressed-listener.js';
import { ADDRESSED_UFRAG_PREFIX } from './direct-transport/contract.js';
import { PEER_LINK_LABEL, PeerLinks } from './peer-link.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { heldChannels } from './webrtc-channels.js';
import { remoteEnrollmentPeer } from './workspace/remote-enrollment-peer.js';

const COUNT = 10;
const peer = {
  bridgeId: 'other', endpoint: { version: 1, id: 'endpoint', ownerId: 'account', kind: 'bridge', publicKey: 'key' },
  authPublicKey: 'auth', label: 'Other', approvedAt: 1,
} satisfies LedgerBridge;
const peerLinks = () => new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: [], log() {},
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
  pc.setRemoteDescription(await answer(await described(pc)), 'answer');
  await until('connected', () => connected);
  await until('a channel closed by the bridge', () => closed > 0);
  pc.close();
  await until('all channels closed', () => closed === channels.length);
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
};

const self = fileURLToPath(import.meta.url), child = process.argv.indexOf('--drop-channels');
if (child > 0) {
  await scenarios[process.argv[child + 1]]();
  await until(`${heldChannels()} channels are still held`, () => heldChannels() === 0);
  for (let i = 0; i < 10; i++) { (globalThis as unknown as { gc(): void }).gc(); await delay(10); }
  cleanup();
  console.log('cleaned up');
  process.exit(0);
}

for (const scenario of Object.keys(scenarios)) {
  test(`the native cleanup survives ${scenario}`, async () => {
    const { error, output } = await new Promise<{ error: Error | null; output: string }>(resolve => {
      execFile(process.execPath, ['--expose-gc', '--import', 'tsx', self, '--drop-channels', scenario], { timeout: 60_000 },
        (error, stdout, stderr) => resolve({ error, output: stdout + stderr }));
    });
    assert.equal(error, null, output);
    assert.match(output, /cleaned up/);
  });
}
