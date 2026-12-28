import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkspaceSnapshot } from './ledger-core.js';
import { isWorkspaceVersion, servedVersion, workspaceVersion } from './member-list-mark.js';

const list = { generation: 1, revision: 4, head: 'h'.repeat(43), leaseUntil: 1_000, leaseOrder: 7, revoked: [], members: [{ id: 'air', role: 'bridge' }, { id: 'page', role: 'pq-browser' }] } as unknown as WorkspaceSnapshot;

test('a computer names its list, with nothing about the members, only while it may serve it', () => {
  assert.deepEqual(servedVersion(list, 'air', 999), { generation: 1, revision: 4, head: 'h'.repeat(43), leaseUntil: 1_000, leaseOrder: 7 });
  assert.equal(servedVersion(list, 'air', 1_000), null);
  assert.equal(servedVersion({ ...list, revoked: ['air'] }, 'air', 999), null);
  assert.equal(servedVersion(list, 'gone', 999), null);
  assert.equal(servedVersion(list, 'page', 999), null);
});

test('only a complete mark counts as one', () => {
  const mark = workspaceVersion(list);
  assert.equal(isWorkspaceVersion(mark), true);
  assert.equal(isWorkspaceVersion(JSON.parse(JSON.stringify({ ...mark, leaseOrder: undefined }))), true);
  for (const broken of [null, 'x', [], { ...mark, generation: -1 }, { ...mark, revision: 1.5 }, { ...mark, head: 'h' }, { ...mark, head: undefined }, { ...mark, leaseUntil: 0 }, { ...mark, leaseUntil: '9' }, { ...mark, leaseOrder: null }])
    assert.equal(isWorkspaceVersion(broken), false, JSON.stringify(broken));
});
