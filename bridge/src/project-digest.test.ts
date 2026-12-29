import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ProjectBoardStore } from './project-board-store.js';
import { createCommandHandler } from './command-rpc.js';
import { answerDigests } from './project-digest.js';
import { DIGEST_ANSWER_BYTES, DIGEST_BYTES, DIGEST_PROJECTS, type DigestAnswer } from './project-digest-protocol.js';
import type { DiscussionAuthor } from './project-discussion-protocol.js';
import { classifyCommand } from './security/bridge/permissions.js';
import type { CommandResponse } from './types.js';

const bridgeId = 'home';
const person: DiscussionAuthor = { name: 'User' };
/** An agent may be called like the person. */
const agent: DiscussionAuthor = { name: 'User', bridgeId, sessionId: 'agent' };
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-digest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00.000Z') });
  const store = new ProjectBoardStore(dir, bridgeId);
  const project = () => {
    const projectId = randomUUID();
    const edit = (action: string, fields = {}) => {
      t.mock.timers.tick(1000);
      return store.mutate({ bridgeId, projectId, action, ...fields }, 'User');
    };
    const ticket = (fields = {}) => { const ticketId = randomUUID(); edit('create_ticket', { ticketId, title: 'Work', ...fields }); return ticketId; };
    const say = (author: DiscussionAuthor, text: string, threadId?: string, title = 'Talk', channelId = 'general') => {
      t.mock.timers.tick(1000);
      const postId = randomUUID(), thread = threadId ?? randomUUID();
      store.discussion(projectId, threadId ? { action: 'reply', threadId, postId, text }
        : { action: 'create_thread', channelId, threadId: thread, title, postId, text }, author, true);
      return { threadId: thread, postId };
    };
    edit('create_project', { name: 'Project ' + projectId });
    return { projectId, edit, ticket, say, file: join(dir, 'projects', projectId, 'board.sqlite'), digest: () => store.digest(projectId) };
  };
  // The clock stands still, so a slow machine changes no answer.
  const ask = (projects: object[]) => answerDigests({ projects }, id => store.digest(id), () => 0);
  return { dir, store, project, ask };
}

test('the board part has counts as the board shows them and the three tickets changed last', t => {
  const { store, project } = fixture(t);
  const p = project();
  const [a, b, c, d] = [p.ticket({ title: 'a' }), p.ticket({ title: 'b', stage: 'Review' }), p.ticket({ title: 'c' }),
    p.ticket({ title: 'd', sessionIds: ['s1', 's2', 's3', 's4', 's5'] })];
  p.edit('update_ticket', { ticketId: a, body: 'Newer' });
  store.recordWorkerStates(p.projectId, new Map([['s1', { blocked: true }]]));
  const { board } = p.digest();
  assert.equal(board!.ticketCount, 4);
  assert.deepEqual(board!.columns.map(({ id, count }) => [id, count]),
    [['Backlog', 2], ['In progress', 0], ['Blocked', 1], ['Review', 1], ['Done', 0]]);
  assert.deepEqual(board!.tickets.map(({ id, column }) => [id, column]), [[a, 'Backlog'], [d, 'Blocked'], [c, 'Backlog']]);
  assert.equal(board!.tickets.some(ticket => ticket.id === b), false);
  assert.deepEqual(board!.tickets[1], { id: d, title: 'd', column: 'Blocked', changedAt: '2026-01-01T00:00:05.000Z', sessionIds: ['s1', 's2', 's3'], moreSessions: 2 });
  assert.equal(board!.changedAt, board!.tickets[0].changedAt);

  // The same places as the whole board gives.
  const whole = store.read(p.projectId);
  for (const column of board!.columns) {
    assert.equal(column.count, whole.tickets.filter(ticket => (ticket.blocked ? 'Blocked' : ticket.stage) === column.id).length, column.id);
  }
  // Without a "Blocked" column a blocked ticket stays in its own.
  p.edit('configure_columns', { previousColumns: whole.columns, columns: whole.columns.filter(column => column.id !== 'Blocked') });
  assert.deepEqual(p.digest().board!.columns.map(column => column.count), [3, 0, 1, 0]);
});

test('a board without known changes, a deleted board and a project without posts leave those parts out', t => {
  const { project } = fixture(t);
  const p = project();
  assert.deepEqual(Object.keys(p.digest()), ['board']);
  p.ticket();
  const db = new DatabaseSync(p.file);
  db.exec('DROP TABLE ticket_changes');
  db.close();
  const { board } = p.digest();
  assert.equal(board!.ticketCount, 1);
  assert.deepEqual(board!.tickets, []);
  assert.equal('changedAt' in board!, false);
  p.edit('delete_board');
  assert.deepEqual(p.digest(), {});
});

test('the thread with the newest post comes with its last two posts; archived channels stay out', t => {
  const { store, project } = fixture(t);
  const p = project(), channelId = randomUUID();
  const first = p.say(agent, 'one', undefined, 'First');
  const second = p.say(agent, 'other', undefined, 'Second');
  const two = p.say(person, 'two', first.threadId), three = p.say(agent, 'three', first.threadId);
  assert.deepEqual(p.digest().thread, { id: first.threadId, channelId: 'general', title: 'First', posts: [
    { id: two.postId, text: 'two', author: person, createdAt: '2026-01-01T00:00:04.000Z' },
    { id: three.postId, text: 'three', author: agent, createdAt: '2026-01-01T00:00:05.000Z' },
  ] });
  store.discussion(p.projectId, { action: 'create_channel', channelId, name: 'old' }, person, true);
  const gone = p.say(person, 'mine', undefined, 'Old', channelId);
  p.say(agent, 'answer', gone.threadId);
  assert.equal(p.digest().thread!.id, gone.threadId);
  assert.equal(p.digest().answered!.threadId, gone.threadId);
  store.discussion(p.projectId, { action: 'archive_channel', channelId }, person, true);
  assert.equal(p.digest().thread!.id, first.threadId);
  assert.equal(p.digest().answered!.threadId, first.threadId);
  assert.notEqual(second.threadId, first.threadId);
});

test('"answered" is the newest post after the last word of the person, also in a quieter thread', t => {
  const { project } = fixture(t);
  const p = project();
  const mine = p.say(person, 'question');
  assert.equal(p.digest().answered, undefined, 'nobody answered yet');
  const other = p.say(agent, 'agents among themselves');
  p.say({ name: 'Peer', bridgeId: 'other' }, 'yes', other.threadId);
  assert.equal(p.digest().answered, undefined, 'the person did not write there');
  const answer = p.say(agent, 'answer', mine.threadId);
  p.say(agent, 'more', other.threadId);
  assert.equal(p.digest().thread!.id, other.threadId);
  assert.deepEqual(p.digest().answered, { threadId: mine.threadId, postId: answer.postId, createdAt: '2026-01-01T00:00:05.000Z' });
  p.say(person, 'thanks', mine.threadId);
  assert.equal(p.digest().answered, undefined, 'the person has written since');
});

test('one project stays within its bytes with the longest texts, and is cut in the agreed order', t => {
  const { project } = fixture(t);
  const long = (n: number, character: string) => character.repeat(n);
  // A character that needs four bytes, and one that JSON writes with six.
  for (const character of ['😀', '\u0001', 'x']) {
    const p = project();
    const columns = Array.from({ length: 32 }, (_, i) => ({ id: randomUUID(), label: `${i} ${long(20, character === '\u0001' ? 'é' : character)}` }));
    p.edit('configure_columns', { previousColumns: p.edit('rename_project', { name: 'P' + p.projectId }).columns, columns });
    for (let i = 0; i < 3; i++) p.ticket({ title: '.' + long(250, character) + '.', sessionIds: Array.from({ length: 5 }, (_, n) => `${i}-${n}-${'s'.repeat(190)}`) });
    const mine = p.say(person, '.' + long(2000, character === '\u0001' ? '\t' : character), undefined, long(120, character === '\u0001' ? 'é' : character));
    p.say({ name: long(200, character), bridgeId: 'b'.repeat(200), sessionId: 's'.repeat(200) }, long(2000, character === '\u0001' ? 'é' : character), mine.threadId);
    const digest = p.digest();
    assert.ok(size(digest) <= DIGEST_BYTES, `${JSON.stringify(character)}: ${size(digest)}`);
    assert.ok(size(digest) > DIGEST_BYTES / 2, 'not more is taken away than needed: ' + size(digest));
    assert.deepEqual(digest.thread!.posts, [], 'posts go first');
    assert.deepEqual(digest.board!.tickets.flatMap(ticket => ticket.sessionIds), [], 'then agents');
    assert.ok(digest.board!.tickets.every(ticket => ticket.moreSessions === 5), 'their number stays');
    assert.ok(digest.board!.columns.length + (digest.board!.moreColumns ?? 0) === 32, 'and no column is dropped silently');
    assert.ok(digest.answered);
    assert.ok(!JSON.stringify(digest).includes('\\ud'), 'no character is cut in half');
  }
});

test('of many agents with long ids one stays for each ticket, and no ticket goes for them', t => {
  const { project } = fixture(t);
  const p = project();
  for (let i = 0; i < 3; i++) p.ticket({ title: 'T' + i, sessionIds: Array.from({ length: 5 }, (_, n) => `${i}-${n}-${'s'.repeat(190)}`) });
  const said = p.say(agent, 'Hello');
  const digest = p.digest();
  assert.deepEqual(digest.board!.tickets.map(ticket => [ticket.title, ticket.sessionIds.length, ticket.moreSessions]), [['T2', 1, 4], ['T1', 1, 4], ['T0', 1, 4]]);
  assert.deepEqual([digest.thread!.id, digest.thread!.posts], [said.threadId, []]);
  assert.equal('moreColumns' in digest.board!, false);
});

test('columns are cut only when no ticket is left, and short texts are not cut at all', t => {
  const { project } = fixture(t);
  const p = project();
  p.ticket({ title: 't'.repeat(80), sessionIds: ['a'] });
  const said = p.say(person, 'p'.repeat(120));
  const digest = p.digest();
  assert.equal(digest.board!.tickets[0].title, 't'.repeat(80));
  assert.equal(digest.thread!.posts[0].text, 'p'.repeat(120));
  p.edit('update_ticket', { ticketId: digest.board!.tickets[0].id, title: 't'.repeat(81) });
  p.say(person, 'p'.repeat(121), said.threadId);
  assert.equal(p.digest().board!.tickets[0].title, 't'.repeat(79) + '…');
  assert.equal(p.digest().thread!.posts[1].text, 'p'.repeat(119) + '…');
  p.edit('update_ticket', { ticketId: digest.board!.tickets[0].id, title: '😀'.repeat(81) });
  assert.equal(p.digest().board!.tickets[0].title, '😀'.repeat(79) + '…');
  const columns = Array.from({ length: 32 }, (_, i) => ({ id: randomUUID(), label: String(i).padStart(64, '€') }));
  p.edit('configure_columns', { previousColumns: p.edit('rename_project', { name: 'New' }).columns, columns, moveTo: { Backlog: columns[0].id } });
  const wide = p.digest().board!;
  assert.deepEqual(wide.tickets, []);
  assert.ok(wide.columns.length > 0 && wide.moreColumns! > 0);
  assert.deepEqual(wide.columns.map(column => column.id), columns.slice(0, wide.columns.length).map(column => column.id), 'the first ones stay');
  assert.equal(wide.columns[0].count, 1);
});

test('a known mark costs one line; every change gives another mark, and reading writes nothing', async t => {
  const { store, project, ask } = fixture(t);
  const p = project(), ticketId = p.ticket({ sessionIds: ['s'] });
  const before = [readFileSync(p.file), statSync(p.file).mtimeMs] as const;
  const mark = async () => { const [entry] = (await ask([{ projectId: p.projectId }])).projects; assert.ok('digest' in entry); return entry.mark; };
  let known = await mark();
  assert.equal(await mark(), known);
  assert.deepEqual(await ask([{ projectId: p.projectId, mark: known }]), { projects: [{ projectId: p.projectId, mark: known, unchanged: true }], left: [] });
  assert.deepEqual([readFileSync(p.file), statSync(p.file).mtimeMs], before);
  // The last one is what an older version writes: it notes no time.
  const old = () => { const db = new DatabaseSync(p.file); db.prepare("UPDATE tickets SET stage='Done' WHERE id=?").run(ticketId); db.close(); };
  for (const change of [() => p.edit('update_ticket', { ticketId, title: 'New' }), () => p.say(agent, 'Hello'),
    () => store.recordWorkerStates(p.projectId, new Map([['s', { blocked: true }]])), () => store.recordWorkerStates(p.projectId, new Map([['s', { blocked: false }]])), old]) {
    change();
    const [entry] = (await ask([{ projectId: p.projectId, mark: known }])).projects;
    assert.ok('digest' in entry, String(change));
    known = entry.mark;
  }
});

test('the whole answer stays within its bytes, names what it left out, and the rest comes with the next question', async t => {
  const { project, ask } = fixture(t);
  const ids = Array.from({ length: DIGEST_PROJECTS }, () => {
    const p = project();
    for (let i = 0; i < 3; i++) p.ticket({ title: 'T'.repeat(200), sessionIds: ['a' + i, 'b' + i, 'c' + i] });
    p.say(agent, 'x'.repeat(500));
    return p.projectId;
  });
  const marks = new Map<string, string>();
  let rounds = 0;
  for (let open = ids; open.length; rounds++) {
    const answer: DigestAnswer = await ask(open.map(projectId => ({ projectId })));
    assert.ok(size(answer) <= DIGEST_ANSWER_BYTES, String(size(answer)));
    assert.deepEqual([...answer.projects.map(entry => entry.projectId), ...answer.left], open, 'nothing is lost, the order stays');
    assert.ok(answer.projects.length >= 2);
    for (const entry of answer.projects) { assert.ok('digest' in entry); marks.set(entry.projectId, entry.mark); }
    open = answer.left;
  }
  assert.ok(rounds > 5);
  const quiet = await ask(ids.map(projectId => ({ projectId, mark: marks.get(projectId) })));
  assert.deepEqual(quiet.left, []);
  assert.ok(quiet.projects.every(entry => 'unchanged' in entry));
  assert.ok(size(quiet) <= DIGEST_ANSWER_BYTES);
});

test('a small answer behind a big one that did not fit still comes', async t => {
  const { ask, project } = fixture(t);
  const ids = Array.from({ length: 8 }, () => {
    const p = project();
    for (let i = 0; i < 3; i++) p.ticket({ title: 'T'.repeat(80), sessionIds: ['s'.repeat(60) + i] });
    p.say(agent, 'x'.repeat(120));
    p.say(agent, 'x'.repeat(120));
    return p.projectId;
  });
  const [last] = (await ask([{ projectId: ids[7] }])).projects;
  assert.ok('digest' in last);
  const answer = await ask(ids.map((projectId, i) => ({ projectId, ...(i === 7 && { mark: last.mark }) })));
  assert.ok(answer.left.length > 0);
  assert.equal(answer.left.includes(ids[7]), false);
});

test('a question that takes long stops reading and leaves the rest for the next one, but always answers one', async t => {
  const { store, project } = fixture(t);
  const ids = [project(), project(), project(), project()].map(p => p.projectId);
  let clock = 0, reads = 0;
  const slow = async (each: number, projects: object[]) => { reads = 0; return answerDigests({ projects }, id => { reads++; clock += each; return store.digest(id); }, () => clock); };
  const ask = ids.map(projectId => ({ projectId }));
  const some = await slow(60, ask);
  assert.deepEqual([some.projects.map(entry => entry.projectId), some.left, reads], [ids.slice(0, 2), ids.slice(2), 2]);
  assert.deepEqual([(await slow(5000, ask)).left, reads], [ids.slice(1), 1]);
  assert.deepEqual([(await slow(10, ask)).left, reads], [[], 4]);
});

test('after each project everything else that waits gets its turn', async t => {
  const { store, project } = fixture(t);
  const ids = [project(), project(), project()].map(p => p.projectId);
  const order: string[] = [];
  const answer = answerDigests({ projects: ids.map(projectId => ({ projectId })) }, id => {
    order.push('read');
    setImmediate(() => order.push('other work'));
    return store.digest(id);
  }, () => 0);
  assert.equal((await answer).projects.length, 3);
  assert.deepEqual(order.slice(0, 5), ['read', 'other work', 'read', 'other work', 'read']);
});

test('a project that cannot be read does not spoil the others', async t => {
  const { ask, project } = fixture(t);
  const [deleted, there] = [project(), project()], unknown = randomUUID();
  deleted.edit('delete_project');
  const { projects, left } = await ask([deleted, { projectId: unknown }, there].map(({ projectId }) => ({ projectId })));
  assert.deepEqual(projects.slice(0, 2), [{ projectId: deleted.projectId, error: 'Project has been deleted' },
    { projectId: unknown, error: 'Project not found on this bridge' }]);
  assert.ok('digest' in projects[2]);
  assert.deepEqual(left, []);
});

test('a question that is empty, too long, doubled or has anything else in it is refused', async t => {
  const { ask } = fixture(t);
  const projectId = randomUUID();
  for (const projects of [[], [{}], [{ projectId: '../x' }], [{ projectId }, { projectId }], [{ projectId, mark: 'm'.repeat(65) }], [{ projectId, more: 1 }],
    Array.from({ length: DIGEST_PROJECTS + 1 }, () => ({ projectId: randomUUID() }))]) {
    await assert.rejects(ask(projects), /Invalid project digest request/);
  }
});

test('the command needs the reading right, looks at no agent and takes only the stored state', async t => {
  assert.deepEqual(classifyCommand('get_project_digests'), { permission: 'read', mutating: false, operation: 'get_project_digests', sessionId: null });
  const { store, project } = fixture(t);
  const p = project();
  p.ticket({ sessionIds: ['s'] });
  const asked: string[] = [];
  const deps: Pick<Parameters<typeof createCommandHandler>[0], 'bridgeId' | 'projectBoards' | 'observeProject' | 'security'> = { bridgeId, projectBoards: store, observeProject: async () => { throw new Error('looked at the agents'); },
    security: { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => { asked.push(permission); } } } as never };
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ ...deps, sessionController: {} as never, publishCommandResponse: async response => { responses.push(response); } });
  const projects = [{ projectId: p.projectId }];
  const send = async (payload: Record<string, unknown>, verified = true) => {
    await handler({ type: 'get_project_digests', requestId: 'r', payload } as never, verified ? { envelope: { messageId: 'r' }, principal: { endpoint: { kind: 'browser', id: 'x' } },
      application: { route: { kind: 'command', requestId: 'r', command: 'get_project_digests', sessionId: null }, data: { payload } } } as never : undefined);
    return responses.splice(0);
  };
  assert.deepEqual(await send({ bridgeId, projects }), [{ requestId: 'r', success: true, data: await answerDigests({ projects }, id => store.digest(id)) }]);
  assert.deepEqual(asked, ['read', 'read'], 'before reading, and again before the answer goes out');
  assert.equal((await send({ bridgeId, projects }, false))[0].success, false, 'without a verified sender');
  assert.equal((await send({ bridgeId, projects, more: 1 }))[0].success, false);
  assert.deepEqual(await send({ bridgeId: 'another', projects }), []);
});
