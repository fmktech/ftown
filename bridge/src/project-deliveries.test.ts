import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PeerControl } from './peer-control.js';
import type { ProjectBoardStore } from './project-board-store.js';
import { projectDeliveries } from './project-deliveries.js';
import { deliverDiscussionMail } from './project-discussion-delivery.js';
import { deliverTicketNotifications, type TicketNotificationInbox } from './ticket-notifications.js';

test('one delivery per project runs at a time; a request during a periodic run gets its own afterwards', async () => {
  const runs: { id: string; periodic: boolean; end: () => void }[] = [];
  const { deliver, running } = projectDeliveries((id, periodic) => new Promise(end => { runs.push({ id, periodic, end }); }));
  const started = () => runs.map(({ id, periodic }) => [id, periodic]);
  const timer = deliver('a', true);
  assert.equal(deliver('a', true), timer);
  const request = deliver('a', false);
  assert.equal(deliver('a', false), request);
  assert.equal(deliver('a', true), request);
  void deliver('b', false);
  assert.deepEqual(started(), [['a', true], ['b', false]]);
  assert.equal(running().length, 2);
  runs[0].end();
  await timer;
  await Promise.resolve();
  assert.deepEqual(started(), [['a', true], ['b', false], ['a', false]]);
  assert.equal(deliver('a', false), request, 'the ended run does not forget its successor');
  runs[2].end(); runs[1].end();
  await Promise.all(running());
  assert.equal(running().length, 0);
  void deliver('a', true);
  assert.equal(runs.length, 4);
});

/** Two tickets and two discussion notices for bridge B, which refuses all of them. */
function refused() {
  const calls: string[] = [];
  let turn = true;
  const peers = {
    list: async () => [{ bridgeId: 'B' }],
    connectDirect: async (_target: string, discovery: string) => { calls.push(`connect ${discovery}`); return true; },
    periodicTurn: (_target: string, task: string) => { calls.push(`turn ${task}`); return turn; },
    directHttp: async () => { calls.push('ticket'); return { status: 500, body: null }; },
    http: async (...args: unknown[]) => { calls.push(`mail ${args[5]}`); return { status: 201, body: null }; },
  } as unknown as PeerControl;
  const rows = [1, 2].map(seq => ({ seq, id: String(seq), bridgeId: 'B', sessionId: 's', threadId: 't', body: '' }));
  const page = (_id: string, after: number) => rows.filter(row => row.seq > after);
  const projects = { pendingNotifications: page, pendingDiscussionMail: page, projectName: () => 'P', acknowledgeDiscussionMail() {} } as unknown as ProjectBoardStore;
  return { calls, peers, projects, deny: () => { turn = false; } };
}

for (const [name, run, sent] of [
  ['ticket', (f: ReturnType<typeof refused>, periodic?: boolean) => deliverTicketNotifications(f.projects, {} as TicketNotificationInbox, 'A', f.peers, 'p', periodic),
    { request: ['connect on-demand', 'ticket'], timer: ['connect timer', 'turn tickets p', 'ticket'], denied: ['connect timer', 'turn tickets p'] }],
  ['discussion', (f: ReturnType<typeof refused>, periodic?: boolean) => deliverDiscussionMail(f.projects, 'p', 'A', f.peers, async () => null, async () => ({ ok: true }), periodic),
    { request: ['mail on-demand', 'mail on-demand'], timer: ['turn discussions p', 'mail timer', 'mail timer'], denied: ['turn discussions p'] }],
] as const) {
  test(`a periodic ${name} retry opens no tunnel and respects its turn on a forwarded link`, async () => {
    const f = refused();
    await run(f);
    assert.deepEqual(f.calls.splice(0), sent.request);
    await run(f, true);
    assert.deepEqual(f.calls.splice(0), sent.timer);
    f.deny();
    await run(f, true);
    assert.deepEqual(f.calls.splice(0), sent.denied);
  });
}
