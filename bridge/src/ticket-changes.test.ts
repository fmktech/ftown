import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { stageProjectData } from './migrate-project-data.js';
import { ProjectBoardStore } from './project-board-store.js';

const bridgeId = 'home';
const table = "SELECT count(*) AS n FROM sqlite_schema WHERE name='ticket_changes'";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ftown-ticket-changes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00.000Z') });
  const board = (dataDir = join(root, 'data')) => {
    const store = new ProjectBoardStore(dataDir, bridgeId), projectId = randomUUID();
    const edit = (action: string, fields = {}) => store.mutate({ bridgeId, projectId, action, ...fields }, 'User');
    const talk = (fields: Record<string, unknown>) => store.discussion(projectId, fields, { name: 'User' }, true);
    edit('create_project', { name: 'Project ' + projectId });
    const sql = <T>(fn: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(join(dataDir, 'projects', projectId, 'board.sqlite'));
      try { return fn(db); } finally { db.close(); }
    };
    return { dataDir, store, projectId, edit, talk, sql, changes: () => store.ticketChanges(projectId) };
  };
  /** Lets a second pass, does the work, and tells for which tickets the time moved to now. */
  const changed = (b: ReturnType<typeof board>, work: () => unknown) => {
    t.mock.timers.tick(1000);
    const before = b.changes();
    work();
    const now = new Date().toISOString();
    return [...b.changes()].filter(([id, at]) => {
      if (at === before.get(id)) return false;
      assert.equal(at, now);
      return true;
    }).map(([id]) => id);
  };
  return { root, board, changed };
}

test('every edit of a ticket notes its time; a repeated request and what agents do beside it do not', t => {
  const { board, changed } = fixture(t);
  const b = board(), ticketId = randomUUID(), other = randomUUID(), threadId = randomUUID(), made = randomUUID();
  const create = { ticketId, title: 'Work', stage: 'Review', sessionIds: ['a'] };
  const comment = { ticketId, commentId: randomUUID(), text: 'Look' };
  const update = (fields: object) => () => b.edit('update_ticket', { ticketId, ...fields });
  const states = (state: object) => () => b.store.recordWorkerStates(b.projectId, new Map([['a', state]]));

  assert.deepEqual(changed(b, () => b.edit('create_ticket', create)), [ticketId]);
  assert.deepEqual(changed(b, () => b.edit('create_ticket', create)), [], 'the same request again');
  assert.deepEqual(changed(b, () => b.edit('create_ticket', { ticketId: other, title: 'Other' })), [other]);
  for (const fields of [{ title: 'New' }, { body: 'Text' }, { stage: 'Done' }, { assignee: { kind: 'user' } },
    { parentTicketId: other }, { addSessionId: 'b' }, { removeSessionId: 'b' }]) {
    assert.deepEqual(changed(b, update(fields)), [ticketId], JSON.stringify(fields));
    assert.deepEqual(changed(b, update(fields)), [], 'again: ' + JSON.stringify(fields));
  }
  update({ addSessionId: 'moves' })();
  const move = () => b.edit('update_ticket', { ticketId: other, addSessionId: 'moves' });
  assert.deepEqual(changed(b, move).sort(), [ticketId, other].sort(), 'the ticket that loses the agent changed too');
  assert.deepEqual(changed(b, move), []);
  assert.deepEqual(changed(b, () => b.edit('add_ticket_comment', comment)), [ticketId]);
  assert.deepEqual(changed(b, () => b.edit('add_ticket_comment', comment)), []);
  assert.deepEqual(changed(b, states({ blocked: true, status: 'running' })), []);
  assert.deepEqual(changed(b, states({ blocked: false, status: 'completed' })), []);
  assert.deepEqual(changed(b, () => b.edit('rename_project', { name: 'Renamed' })), []);

  b.talk({ action: 'create_thread', channelId: 'general', threadId, title: 'Talk', postId: randomUUID(), text: 'Hello' });
  assert.deepEqual(changed(b, () => b.talk({ action: 'create_ticket', threadId, ticketId: made, title: 'From the thread' })), [made]);
  assert.deepEqual(changed(b, () => b.talk({ action: 'create_ticket', threadId, ticketId: made, title: 'From the thread' })), []);
});

test('a card that moves to "In progress" because its agent runs counts as changed, once', t => {
  const { board, changed } = fixture(t);
  const b = board(), ticketId = randomUUID();
  b.edit('create_ticket', { ticketId, title: 'Work', sessionIds: ['a'] });
  b.edit('create_ticket', { ticketId: randomUUID(), title: 'Untouched', sessionIds: ['c'] });
  const run = () => b.store.recordWorkerStates(b.projectId, new Map([['a', { status: 'running' as const }]]));
  assert.deepEqual(changed(b, run), [ticketId]);
  assert.equal(b.store.read(b.projectId).tickets[0].stage, 'In progress');
  assert.deepEqual(changed(b, run), []);
});

test('an edit that fails notes nothing', t => {
  const { board, changed } = fixture(t);
  const b = board(), ticketId = randomUUID();
  b.edit('create_ticket', { ticketId, title: 'Work' });
  assert.deepEqual(changed(b, () => assert.throws(() =>
    b.edit('update_ticket', { ticketId, title: 'New', parentTicketId: ticketId }), /own ancestor/)), []);
});

test('a board from before has no table: reading works and makes none, the first edit makes it, the format number stays', t => {
  const { board } = fixture(t);
  const b = board(), ticketId = randomUUID(), later = randomUUID();
  b.edit('create_ticket', { ticketId, title: 'Old' });
  b.sql(db => db.exec('DROP TABLE ticket_changes'));
  assert.deepEqual([...b.changes()], []);
  assert.equal(b.store.read(b.projectId).tickets.length, 1);
  assert.equal(b.sql(db => db.prepare(table).get()!.n), 0);
  b.edit('create_ticket', { ticketId: later, title: 'New' });
  assert.deepEqual([...b.changes().keys()], [later]);
  assert.equal(b.sql(db => db.prepare('PRAGMA user_version').get()!.user_version), 4);
});

test('deleting works with the statements of an older version, and leaves no times behind', t => {
  const { board } = fixture(t);
  for (const statements of [
    // As 0.30.149 deletes a ticket, a board and a project.
    'DELETE FROM tickets',
    'UPDATE project SET board_enabled=0; INSERT OR IGNORE INTO deleted_tickets SELECT id FROM tickets; DELETE FROM ticket_sessions; DELETE FROM tickets; DELETE FROM board_columns',
    'UPDATE project SET deleted=1; DELETE FROM discussion_channels; DELETE FROM ticket_sessions; DELETE FROM deleted_tickets; DELETE FROM tickets',
  ]) {
    const b = board();
    b.edit('create_ticket', { ticketId: randomUUID(), title: 'Work' });
    assert.equal(b.changes().size, 1);
    b.sql(db => db.exec(statements));
    assert.equal(b.sql(db => db.prepare('SELECT count(*) AS n FROM ticket_changes').get()!.n), 0);
  }
});

test('a time whose ticket is gone is not given', t => {
  const { board } = fixture(t);
  const b = board(), ticketId = randomUUID();
  b.edit('create_ticket', { ticketId, title: 'Stays' });
  b.edit('create_ticket', { ticketId: randomUUID(), title: 'Goes' });
  // Another program may delete without looking at what refers to the ticket.
  b.sql(db => db.exec("PRAGMA foreign_keys=OFF; DELETE FROM tickets WHERE title='Goes'"));
  assert.deepEqual([...b.changes().keys()], [ticketId]);
});

test('importing works for a board with and without the table, and starts without times', async t => {
  const { root, board } = fixture(t);
  const [sourceDir, destinationDir, stageDir] = ['source', 'destination', 'stage'].map(name => join(root, name));
  for (const dir of [destinationDir, stageDir]) mkdirSync(dir);
  const boards = [board(sourceDir), board(sourceDir)];
  for (const b of boards) b.edit('create_ticket', { ticketId: randomUUID(), title: 'Work' });
  boards[1].sql(db => db.exec('DROP TABLE ticket_changes'));
  const paths = await stageProjectData({ sourceDir, destinationDir, stageDir, sourceBridgeId: bridgeId, destinationBridgeId: 'new' });
  assert.equal(paths.length, 2);
  const imported = new ProjectBoardStore(stageDir, 'new');
  for (const { projectId } of boards) {
    assert.equal(imported.read(projectId).tickets.length, 1);
    assert.deepEqual([...imported.ticketChanges(projectId)], []);
    const ticketId = imported.read(projectId).tickets[0].id;
    imported.mutate({ bridgeId: 'new', projectId, action: 'update_ticket', ticketId, title: 'Changed' });
    assert.deepEqual([...imported.ticketChanges(projectId).keys()], [ticketId]);
  }
});
