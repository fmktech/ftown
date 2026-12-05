import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { stageProjectData } from './migrate-project-data.js';
import { ProjectBoardStore } from './project-board-store.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ftown-project-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = { sourceDir: join(root, 'backup'), destinationDir: join(root, 'current'), stageDir: join(root, 'stage') };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  return { ...dirs, sourceBridgeId: 'old-bridge', destinationBridgeId: 'new-bridge' };
}

test('offline project import recovers committed WAL data, ticket links and discussion routing under the enrolled bridge', async t => {
  const options = fixture(t);
  const { sourceBridgeId, destinationBridgeId, sourceDir, stageDir } = options;
  const original = join(sourceDir, 'writer');
  const store = new ProjectBoardStore(original, sourceBridgeId);
  const projectId = randomUUID(), ticketId = randomUUID(), threadId = randomUUID(), postId = randomUUID();
  const base = { projectId, bridgeId: sourceBridgeId };
  store.mutate({ ...base, action: 'create_project', name: 'Work' });
  const relative = join('projects', projectId, 'board.sqlite');
  const keeper = new DatabaseSync(join(original, relative));
  try {
    keeper.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN; SELECT name FROM project');
    store.mutate({ ...base, action: 'create_ticket', ticketId, title: 'Restore',
      assignee: { kind: 'bridge', bridgeId: sourceBridgeId }, sessionIds: ['worker'] });
    store.mutate({ ...base, action: 'add_ticket_comment', ticketId, commentId: randomUUID(), text: 'Keep this', }, 'Reviewer');
    store.discussion(projectId, { action: 'create_thread', channelId: 'general', threadId, title: 'Discussion', postId,
      text: 'Hello', mentions: [{ bridgeId: sourceBridgeId, sessionId: 'worker' }] }, { name: 'Peer', bridgeId: 'another', sessionId: 'peer' }, true);
    store.discussion(projectId, { action: 'follow', threadId }, { name: 'Worker', bridgeId: sourceBridgeId, sessionId: 'worker' }, true);
    mkdirSync(dirname(join(sourceDir, relative)), { recursive: true });
    for (const suffix of ['', '-wal']) copyFileSync(join(original, relative) + suffix, join(sourceDir, relative) + suffix);
  } finally { keeper.close(); }
  const originalWal = readFileSync(join(sourceDir, relative) + '-wal');
  assert.deepEqual(await stageProjectData(options), [relative]);
  const restored = new ProjectBoardStore(stageDir, destinationBridgeId);
  assert.deepEqual(restored.list(), [{ id: projectId, name: 'Work', bridgeId: destinationBridgeId, homeRevision: 1 }]);
  const [ticket] = restored.read(projectId).tickets;
  assert.deepEqual(ticket.assignee, { kind: 'bridge', bridgeId: destinationBridgeId });
  assert.deepEqual(ticket.sessionIds, ['worker']);
  assert.equal(restored.comments(projectId, ticketId).comments[0].text, 'Keep this');
  assert.equal(restored.pendingNotifications(projectId)[0].bridgeId, destinationBridgeId);
  restored.discussion(projectId, { action: 'reply', threadId, postId: randomUUID(), text: 'Still subscribed' },
    { name: 'Peer', bridgeId: 'another', sessionId: 'peer' }, true);
  assert.deepEqual(restored.pendingDiscussionMail(projectId).map(row => row.bridgeId), [destinationBridgeId, destinationBridgeId]);
  assert.deepEqual(restored.discussion(projectId, { action: 'thread', threadId }).thread,
    store.discussion(projectId, { action: 'thread', threadId }).thread);
  assert.deepEqual(readFileSync(join(sourceDir, relative) + '-wal'), originalWal);
  assert.deepEqual(readdirSync(dirname(join(sourceDir, relative))).sort(), ['board.sqlite', 'board.sqlite-wal']);
});

test('a legacy board upgrades in staging, while its original database and current projects remain intact', async t => {
  const options = fixture(t);
  const projectId = randomUUID(), ticketId = randomUUID();
  const relative = join('projects', projectId, 'board.sqlite');
  mkdirSync(dirname(join(options.sourceDir, relative)), { recursive: true });
  const legacy = new DatabaseSync(join(options.sourceDir, relative));
  legacy.exec(`CREATE TABLE project (name TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
    INSERT INTO project VALUES ('Legacy',0);
    CREATE TABLE tickets (id TEXT PRIMARY KEY, title TEXT NOT NULL, stage TEXT NOT NULL);
    CREATE TABLE ticket_sessions (session_id TEXT PRIMARY KEY,ticket_id TEXT NOT NULL REFERENCES tickets(id),blocked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE unlinked_sessions (session_id TEXT PRIMARY KEY)`);
  legacy.prepare('INSERT INTO tickets VALUES (?,?,?)').run(ticketId, 'Original work', 'Done');
  legacy.close();
  const sourceBytes = readFileSync(join(options.sourceDir, relative));
  const current = new ProjectBoardStore(options.destinationDir, options.destinationBridgeId);
  const currentId = randomUUID();
  current.mutate({ action: 'create_project', bridgeId: options.destinationBridgeId, projectId: currentId, name: 'Current work' });
  assert.deepEqual(await stageProjectData(options), [relative]);
  assert.equal(new ProjectBoardStore(options.stageDir, options.destinationBridgeId).read(projectId).tickets[0].title, 'Original work');
  assert.equal(current.projectName(currentId), 'Current work');
  assert.deepEqual(readFileSync(join(options.sourceDir, relative)), sourceBytes);
  current.mutate({ action: 'rename_project', bridgeId: options.destinationBridgeId, projectId: currentId, name: 'Legacy' });
  await assert.rejects(stageProjectData(options), /already exists/);
  assert.equal(current.projectName(currentId), 'Legacy');
});
