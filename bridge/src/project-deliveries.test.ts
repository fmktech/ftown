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

/** Two pages of tickets and discussion notices for bridge B, which answers `status`. */
function backlog() {
  const calls: string[] = [];
  const f = { calls, status: 503, turn: true };
  const peers = {
    list: async () => [{ bridgeId: 'B' }],
    connectDirect: async (_target: string, discovery: string) => { calls.push(`connect ${discovery}`); return true; },
    periodicTurn: (_target: string, task: string, queued: boolean) => { calls.push(`turn ${task} ${queued}`); return f.turn ? () => { calls.push('done'); } : null; },
    directHttp: async (_target: string, _path: string, { id }: { id: string }) => { calls.push('ticket'); return { status: f.status, body: { id } }; },
    http: async (...args: unknown[]) => { calls.push(`mail ${args[5] ?? 'on-demand'}`); return { status: f.status === 200 ? 201 : f.status, body: null }; },
  } as unknown as PeerControl;
  const pages = [[1, 2], [3]].map(page => page.map(seq => ({ seq, id: String(seq), bridgeId: 'B', sessionId: 's', threadId: 't', body: '' })));
  const page = (_id: string, after: number) => pages.find(rows => rows[0].seq > after) ?? [];
  const projects = { pendingNotifications: page, pendingDiscussionMail: page, projectName: () => 'P', acknowledgeDiscussionMail() {}, acknowledgeNotification() {} } as unknown as ProjectBoardStore;
  return Object.assign(f, { peers, projects });
}

for (const [name, run, connect, send, task] of [
  ['ticket', (f: ReturnType<typeof backlog>, periodic?: boolean) => deliverTicketNotifications(f.projects, {} as TicketNotificationInbox, 'A', f.peers, 'p', periodic),
    ['connect on-demand'], 'ticket', 'turn tickets p true'],
  ['discussion', (f: ReturnType<typeof backlog>, periodic?: boolean) => deliverDiscussionMail(f.projects, 'p', 'A', f.peers, async () => null, async () => ({ ok: true }), periodic),
    [], 'mail on-demand', 'turn discussions p true'],
] as const) {
  test(`a periodic ${name} retry may open a tunnel, and only one that got through ends its wait`, async () => {
    const f = backlog();
    await run(f);
    assert.deepEqual(f.calls.splice(0), [...connect, send]);
    await run(f, true);
    assert.deepEqual(f.calls.splice(0), [...connect, task, send], 'refused: the rest waits');
    f.turn = false;
    await run(f, true);
    assert.deepEqual(f.calls.splice(0), [...connect, task]);
    Object.assign(f, { turn: true, status: 200 });
    await run(f, true);
    assert.deepEqual(f.calls, [...connect, task, send, send, 'done', ...connect, task, send, 'done'], 'every page is sent');
  });
}
