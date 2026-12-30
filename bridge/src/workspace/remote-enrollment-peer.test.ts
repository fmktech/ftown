import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONNECTION_BROKE, noDirectPath, remoteEnrollmentPeer } from './remote-enrollment-peer.js';

/** A connection that does what the test says. `rejected` is what the person reads. */
function joining(signal = new AbortController().signal) {
  let state = (_: string): void => {}, ice = (_: string): void => {}, open = (): void => {}, closed = (): void => {}, isOpen = false, now = 'connecting';
  const channel = { getLabel: () => 'ftown-remote-enrollment', isOpen: () => isOpen, close() {}, sendMessageBinary: () => true, sendMessage: () => true,
    bufferedAmount: () => 0, onOpen(cb: () => void) { open = cb; }, onClosed(cb: () => void) { closed = cb; }, onError() {}, onMessage() {} };
  let refuse: Error | undefined;
  const listeners: string[] = [];
  const peer = remoteEnrollmentPeer('test', false, false, signal, () => ({
    onStateChange(cb: typeof state) { state = cb; listeners.push('end'); }, onIceStateChange(cb: typeof ice) { ice = cb; listeners.push('path'); }, onDataChannel() {}, createDataChannel: () => channel,
    localDescription: () => null, onGatheringStateChange() {}, gatheringState: () => 'new', state: () => now, close() {},
    setRemoteDescription() { if (refuse) throw refuse; },
  }) as never);
  return { peer, listeners, rejected: peer.channel.then(() => 'open', (error: Error) => error.message),
    ice: (value: string) => ice(value), end(value = 'closed') { now = value; state(value); }, open() { isOpen = true; open(); },
    channelEnds: () => closed(), refuse(error: Error) { refuse = error; } };
}
const turn = () => new Promise(resolve => setImmediate(resolve));

for (const end of ['failed', 'closed']) {
  test(`a connection that has found its path and is ${end} before it opens: it broke`, async () => {
    const j = joining(); await turn();
    j.ice('checking'); j.ice('connected'); j.end(end);
    assert.equal(await j.rejected, CONNECTION_BROKE);
  });
  test(`a connection without a path that is ${end}: no direct path`, async () => {
    const j = joining(); await turn();
    j.ice('checking'); j.ice('failed'); j.end(end);
    assert.equal(await j.rejected, noDirectPath(false));
  });
}
test('the news of the path is not lost when it comes together with the end', async () => {
  const j = joining(); await turn();
  j.channelEnds();
  // Everything that follows from the end runs first, as between two pieces of news of the library.
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => process.nextTick(resolve));
  j.ice('connected');
  assert.equal(await j.rejected, CONNECTION_BROKE);
  // When the connection itself ends, the library tells waiting news by the order of the listeners, and nothing after the end.
  assert.deepEqual(j.listeners, ['path', 'end']);
});
test('a connection that this side ends itself did not break', async () => {
  const stop = new AbortController(), j = joining(stop.signal); await turn();
  j.ice('connected'); stop.abort();
  assert.equal(await j.rejected, noDirectPath(false));
});
test('a connection that was open is not told to have broken while it was set up', async () => {
  const j = joining(); await turn();
  j.ice('connected'); j.open(); j.end();
  assert.equal(await j.rejected, 'open');
});
test('an answer that comes into a connection that has just broken: it broke. Any other fault of an answer is told as it is', async () => {
  const broken = joining(); await turn();
  broken.refuse(new Error('without ICE transport')); broken.ice('connected'); broken.end();
  broken.peer.accept('answer');
  assert.equal(await broken.rejected, CONNECTION_BROKE);
  const wrong = joining(); await turn();
  wrong.refuse(new Error('not a description'));
  assert.throws(() => wrong.peer.accept('answer'), /not a description/);
  wrong.peer.close();
});
test('the real library: a connection whose encryption fails after its path was found: it broke', { timeout: 30_000 }, async t => {
  const stop = new AbortController(); t.after(() => stop.abort());
  const j = remoteEnrollmentPeer('joining', false, false, stop.signal), writer = remoteEnrollmentPeer('writer', true, false, stop.signal);
  const offer = await j.gather('offer');
  const answering = writer.gather('answer');
  writer.pc.setRemoteDescription(offer, 'offer');
  // The path does not depend on the fingerprint, the encryption that follows it does.
  const answer = await answering, wrong = answer.replace(/(a=fingerprint:sha-256 )(..)/i, (_, name: string, first: string) => name + (first === '00' ? '11' : '00'));
  assert.notEqual(wrong, answer);
  j.accept(wrong);
  await assert.rejects(j.channel, { message: CONNECTION_BROKE });
});
