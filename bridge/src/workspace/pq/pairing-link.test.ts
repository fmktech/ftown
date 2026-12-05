import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createWorkspacePairingLink, parseWorkspacePairingLink, type WorkspacePairingLink } from './pairing-link.js';

const origin = 'https://workspace.example';
const b64 = () => randomBytes(32).toString('base64url');
const link = (overrides: Partial<WorkspacePairingLink> = {}): WorkspacePairingLink => ({
  version: 1,
  workspaceId: b64(),
  namespace: b64(),
  writerId: b64(),
  writerKeyDigest: b64(),
  inviteId: randomUUID(),
  secret: b64(),
  expiresAt: Date.now() + 600_000,
  origin,
  ...overrides,
});
const encode = (value: unknown) => '#pair=' + Buffer.from(JSON.stringify(value)).toString('base64url');
const wire = (l: WorkspacePairingLink) => ({
  v: l.version, w: l.workspaceId, n: l.namespace, wr: l.writerId, k: l.writerKeyDigest,
  i: l.inviteId, s: l.secret, e: l.expiresAt, o: l.origin,
});

test('a pairing link round-trips in the URL fragment of the dashboard connect page', () => {
  const value = link();
  const url = new URL(createWorkspacePairingLink(value));
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, '/workspace/connect');
  assert.equal(url.search, '');
  assert.ok(url.hash.length <= 1024);
  assert.deepEqual(parseWorkspacePairingLink(url.hash, origin), value);
  const local = link({ origin: 'http://localhost:5173' });
  assert.deepEqual(parseWorkspacePairingLink(new URL(createWorkspacePairingLink(local)).hash, 'http://localhost:5173'), local);
});

test('pairing link parsing is strict', () => {
  const value = link();
  const hash = new URL(createWorkspacePairingLink(value)).hash;
  assert.throws(() => parseWorkspacePairingLink(hash, 'https://other.example'), /Invalid workspace pairing link/);
  assert.throws(() => parseWorkspacePairingLink(hash, origin, value.expiresAt), /Invalid workspace pairing link/);
  assert.throws(() => parseWorkspacePairingLink(hash.replace('#pair=', '#invite='), origin), /Invalid/);
  assert.throws(() => parseWorkspacePairingLink(hash + '=', origin), /Invalid/);
  assert.throws(() => parseWorkspacePairingLink('#pair=' + 'A'.repeat(1100), origin), /Invalid/);
  const valid = wire(value);
  assert.deepEqual(parseWorkspacePairingLink(encode(valid), origin), value);
  const cases: unknown[] = [
    { ...valid, extra: 1 },
    (({ n: _n, ...rest }) => rest)(valid),
    { ...valid, v: 2 },
    { ...valid, w: valid.w.slice(1) },
    { ...valid, w: valid.w.slice(0, 42) + '_' },
    { ...valid, k: 'A'.repeat(44) },
    { ...valid, i: valid.i.toUpperCase() },
    { ...valid, i: 'not-a-uuid' },
    { ...valid, s: valid.s + 'A' },
    { ...valid, e: String(valid.e) },
    { ...valid, e: 1.5 },
    { ...valid, o: 'http://workspace.example' },
    { ...valid, o: origin + '/' },
    [valid],
    null,
  ];
  for (const item of cases) assert.throws(() => parseWorkspacePairingLink(encode(item), origin), /Invalid workspace pairing link/, JSON.stringify(item));
  assert.throws(() => parseWorkspacePairingLink(encode({ ...valid, o: 'http://workspace.example' }), 'http://workspace.example'), /Invalid/);
  assert.throws(() => createWorkspacePairingLink(link({ origin: 'http://workspace.example' })), /Invalid workspace pairing link/);
  assert.throws(() => createWorkspacePairingLink(link({ expiresAt: 0 })), /Invalid workspace pairing link/);
});
