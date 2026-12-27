import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { peerSessionTree, startPeerProjectDirectory, startPeerSessionCache } from './peer-session-cache.js';

it('remembers the last peer status across restart and clears it on an empty owner snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-projects-'));
  const path = join(dir, 'cache.json');
  const peer = { bridgeId: 'b', endpointId: 'key-b', label: 'B', approvedAt: 'today' };
  const row = { id: 'child', bridgeId: 'b', name: 'child', parentSessionId: 'root', projectName: 'Shared',
    status: 'running', createdAt: 'yesterday', updatedAt: 'today' };
  let online = true, rosterCurrent = true;
  let rows = [row];
  const peers = { periodicTurn: () => () => {}, list: async () => rosterCurrent ? [peer] : [], http: async () => {
    if (!online) throw new Error('offline');
    return { status: 200, body: { sessions: rows } };
  } };
  let cache = await startPeerSessionCache(peers, path);
  try {
    await cache.refresh();
    await cache.stop();
    online = false;
    rosterCurrent = false;
    cache = await startPeerSessionCache(peers, path, undefined, () => rosterCurrent);
    await cache.refresh();
    assert.deepEqual(await cache.list(), []);
    rosterCurrent = true;
    await cache.refresh();
    assert.deepEqual(await cache.list(), [row]);
    online = true;
    rows = [];
    await cache.refresh();
    assert.deepEqual(await cache.list(), []);
  } finally {
    await cache.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it('discards a foreign snapshot and revoked peers, and coalesces overlapping reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-cache-'));
  const peer = { bridgeId: 'b', endpointId: 'key-b', label: 'B', approvedAt: 'today' };
  let approved = [peer];
  let owner = 'b';
  let calls = 0;
  const cache = await startPeerSessionCache({ periodicTurn: () => () => {}, list: async () => approved, http: async () => {
    calls++;
    return { status: 200, body: { sessions: [{ id: 'child', name: 'Child', bridgeId: owner, status: 'completed', createdAt: '1', updatedAt: '2' }] } };
  } }, join(dir, 'cache.json'));
  try {
    await Promise.all([cache.refresh(), cache.refresh()]);
    assert.equal(calls, 1);
    assert.equal((await cache.list()).length, 1);
    owner = 'wrong';
    await cache.refresh();
    assert.deepEqual(await cache.list(), []);
    owner = 'b';
    await cache.refresh();
    approved = [];
    assert.deepEqual(await cache.list(), []);
    await cache.refresh();
    approved = [peer];
    assert.deepEqual(await cache.list(), []);
  } finally {
    await cache.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it('refreshes only when it has its turn on the link, which only a complete answer ends, and otherwise keeps the last snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-turns-'));
  const tasks: string[] = [], read: string[] = [];
  let turn = true, status = 503;
  const done: string[] = [];
  const session = { id: 'child', bridgeId: 'b', name: 'child', status: 'running', createdAt: '1', updatedAt: '2' };
  const peers = {
    list: async () => [{ bridgeId: 'b', endpointId: 'key-b', label: 'B', approvedAt: 'today' }],
    connectDirect: async () => true,
    periodicTurn: (_target: string, task: string) => { tasks.push(task); return turn ? () => { done.push(task); } : null; },
    http: async () => { read.push('sessions'); return { status, body: { sessions: [session] } }; },
    directHttp: async () => { read.push('projects'); return { status, body: { projects: [] } }; },
  };
  const sessions = await startPeerSessionCache(peers, join(dir, 'sessions.json'));
  const projects = await startPeerProjectDirectory(peers, join(dir, 'projects.json'));
  t.after(async () => { await Promise.all([sessions.stop(), projects.stop()]); await rm(dir, { recursive: true, force: true }); });
  // The refresh each cache starts with ends first.
  await Promise.all([sessions.refresh(), projects.refresh()]);
  tasks.length = read.length = 0;
  await Promise.all([sessions.refresh(), projects.refresh()]);
  assert.deepEqual([tasks.splice(0).sort(), read.splice(0).sort()], [['projects', 'sessions'], ['projects', 'sessions']]);
  assert.deepEqual(done, []);
  status = 200;
  await Promise.all([sessions.refresh(), projects.refresh()]);
  assert.deepEqual([done.sort(), tasks.splice(0).length, read.splice(0).length], [['projects', 'sessions'], 2, 2]);
  turn = false;
  await Promise.all([sessions.refresh(), projects.refresh()]);
  assert.deepEqual([tasks.sort(), read], [['projects', 'sessions'], []]);
  assert.deepEqual(await sessions.list(), [session]);
});

it('reads the sessions of another computer again only when they have changed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-same-'));
  const session = { id: 'child', bridgeId: 'b', name: 'child', status: 'running', createdAt: '1', updatedAt: '2', prompt: 'long '.repeat(1000) };
  let sessions = [session], status = 200, old = false, wrong = false, turns = 0, changes = 0;
  const asked: (string | null)[] = [], bytes: number[] = [];
  const peers = {
    list: async () => [{ bridgeId: 'b', endpointId: 'key-b', label: 'B', approvedAt: 'today' }], periodicTurn: () => () => { turns++; },
    http: async (_id: string, _method: string, path: string) => {
      const query = new URL(path, 'http://x').searchParams;
      assert.equal(query.get('boardAttention'), '1'); assert.equal(query.get('tree'), '1');
      asked.push(query.get('mark'));
      const body = status !== 200 ? {} : old ? { sessions } : wrong ? { same: 'another' } : peerSessionTree(sessions, query.get('mark'));
      bytes.push(JSON.stringify(body).length);
      return { status, body };
    },
  };
  const open = () => startPeerSessionCache(peers as never, join(dir, 'sessions.json'), () => { changes++; });
  let cache = await open();
  t.after(async () => { await cache.stop(); await rm(dir, { recursive: true, force: true }); });
  const { prompt: _prompt, ...kept } = session;
  await cache.refresh(); assert.deepEqual(await cache.list(), [kept]);
  await cache.refresh(); assert.deepEqual(await cache.list(), [kept]);
  assert.equal(asked[0], null); assert.match(asked[1]!, /^[\w-]{22}$/);
  assert.ok(bytes[0] < 300 && bytes[1] < 40); assert.equal(turns, 2); assert.equal(changes, 1);

  sessions = [{ ...session, prompt: 'another' }]; await cache.refresh(); assert.equal(bytes[2], bytes[1]); // not one of the fields that are kept
  sessions = [{ ...session, status: 'completed' }]; await cache.refresh();
  assert.equal((await cache.list())[0].status, 'completed'); assert.equal(changes, 2);

  // An answer that names another list counts for nothing: the rows stay, and the whole list is asked for.
  wrong = true; turns = 0; await cache.refresh(); assert.equal(turns, 0); assert.equal((await cache.list()).length, 1);
  wrong = false; await cache.refresh(); assert.equal(asked.at(-1), null);

  // A computer of an older version gives whole sessions and no mark.
  old = true; await cache.refresh(); await cache.refresh(); assert.equal(asked.at(-1), null); assert.deepEqual(await cache.list(), [{ ...kept, status: 'completed' }]);
  old = false; await cache.refresh();
  status = 403; await cache.refresh(); assert.deepEqual(await cache.list(), []);
  status = 200; await cache.refresh(); assert.equal(asked.at(-1), null); assert.equal((await cache.list()).length, 1);

  await cache.stop(); cache = await open(); await cache.refresh(); assert.equal(asked.at(-1), null);
});
