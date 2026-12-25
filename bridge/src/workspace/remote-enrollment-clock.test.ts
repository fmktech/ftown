/** A remote invitation between computers whose clocks differ from the signal broker's. The broker's check is the one its server runs. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { initializeWorkspace } from './device.js';
import { createRemoteEnrollmentRequest, joinRemoteWorkspace, serveRemoteWorkspaceInvite } from './remote-enrollment.js';
import { parseRemoteInviteSignal } from './remote-enrollment-signal.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';

const options = { skip: !workspaceRendezvousCryptoAvailable() };

/** The broker's clock stands. Both computers run in this process, on one clock that `ahead` sets against the broker's. */
async function world(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'ftown-remote-clock-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const brokerNow = Math.floor(Date.now() / 1000) * 1000;
  const w = { ahead: 0, accepted: [] as string[], refused: 0, cancelled: false };
  t.mock.method(Date, 'now', () => brokerNow + w.ahead);
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const message = parseRemoteInviteSignal(JSON.parse(String(init.body)), brokerNow);
    const headers = { date: new Date(brokerNow).toUTCString() };
    if (!message) { w.refused++; return Response.json({ error: 'invalid_request' }, { status: 400, headers }); }
    if (w.cancelled) return Response.json({ error: 'signal_unavailable' }, { status: 409, headers });
    if (!w.accepted.includes(message.type)) w.accepted.push(message.type);
    return Response.json(message.type.startsWith('read-') ? { frame: null } : { accepted: true }, { headers });
  });
  const writer = join(base, 'writer'), applicant = join(base, 'applicant'), request = join(base, 'request'), file = join(base, 'invite');
  await initializeWorkspace(writer, join(base, 'kit'), 'disposable remote clock passphrase', 'strict');
  await createRemoteEnrollmentRequest(applicant, request);
  const until = async (type: string, run: (signal: AbortSignal) => Promise<unknown>) => {
    const stop = new AbortController();
    const running = run(stop.signal).then(() => undefined, (error: unknown) => error);
    const seen = (async () => { while (!w.accepted.includes(type)) await new Promise(resolve => setImmediate(resolve)); })();
    const error = await Promise.race([running, seen.then(() => 'accepted')]);
    if (error !== 'accepted') { w.accepted.push(type); throw error; }
    stop.abort(); await running;
  };
  return Object.assign(w, {
    /** Resolves when the invitation waits for the other device, rejects with what the person reads. */
    invite: () => until('read-offer', signal => serveRemoteWorkspaceInvite(writer, { request, out: file, origin: 'https://broker.example', signal, onReady() {} })),
    join: () => until('read-answer', signal => joinRemoteWorkspace(applicant, file, { signal })),
  });
}

// The broker takes an invitation up to 10 s ahead, and an offer from 25 s behind to 5 s ahead. The inviting computer checks the offer by
// its own clock with the same limits, and near 25 s too little time is left for the answer. These tests end once the offer is accepted.
for (const [inviting, joining] of [[1_000, 1_000], [5_000, 5_000], [9_000, 0], [0, -20_000], [-20_000, -24_000]]) {
  test(`a remote invitation works with the inviting clock ${inviting / 1000} s and the joining clock ${joining / 1000} s from the broker's`, options, async t => {
    const w = await world(t);
    w.ahead = inviting; await w.invite();
    w.ahead = joining; await w.join();
    assert.equal(w.refused, 0);
    assert.deepEqual(w.accepted.filter(type => type !== 'cancel'), ['open', 'read-offer', 'offer', 'read-answer']);
  });
}

test('a clock that is minutes ahead is named to the person who invites', options, async t => {
  const w = await world(t);
  w.ahead = 3 * 60_000;
  await assert.rejects(w.invite(), { message: "This computer's clock is about 3 minutes ahead. Set it and try again." });
});

test('a clock that is behind is named to the person who joins', options, async t => {
  const w = await world(t);
  await w.invite();
  w.ahead = -30_000; // the invitation itself still looks right, but the offer already seems expired to the broker
  await assert.rejects(w.join(), { message: "This computer's clock is about 30 seconds behind. Set it and try again." });
  w.ahead = -4 * 60_000;
  await assert.rejects(w.join(), /clock is behind the clock of the computer that issued the invitation/);
});

test('a clock is not blamed for an invitation that was cancelled', options, async t => {
  const w = await world(t);
  await w.invite();
  w.ahead = -15_000; w.cancelled = true;
  await assert.rejects(w.join(), { message: 'Remote enrollment signal slot is unavailable' });
});
