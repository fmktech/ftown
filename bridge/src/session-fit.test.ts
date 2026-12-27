import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fitSessions, SESSION_LIST_BYTES, SESSION_LIST_MOST_BYTES } from './session-fit.js';
import { toDashboardWireSession } from './session-wire.js';
import type { Session } from './types.js';

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const words = (length: number) => 'some words of a text '.repeat(Math.ceil(length / 21)).slice(0, length);
const make = (i: number, more: Partial<Session> = {}): Session => ({ id: `session-${i}`, name: `Session ${i}`, command: 'claude', status: 'completed', bridgeId: 'bridge',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', workingDir: `/srv/project/${i}`, ...more });
const many = (count: number, more: (i: number) => Partial<Session> = () => ({})) => Array.from({ length: count }, (_, i) => make(i, more(i)));
/** What the page and the command line act on: never cut, never missing. */
const KEPT = ['id', 'status', 'bridgeId', 'createdAt', 'updatedAt', 'workingDir', 'shellType', 'account', 'allowedAccounts', 'projectName', 'projectId', 'parentBridgeId', 'parentSessionId',
  'pullRequestUrl', 'claudeSessionId', 'worktree', 'runtime', 'model', 'preview'] as const;
const full = (text: number): Partial<Session> => ({ prompt: words(text), command: words(text), lastError: words(text), errorReason: words(text), shellType: 'claude', account: 'work',
  allowedAccounts: ['work', 'home'], projectName: 'App', projectId: 'p-1', parentBridgeId: 'other', parentSessionId: 'root', pullRequestUrl: 'https://github.com/o/r/pull/1',
  claudeSessionId: 'c-1', runtime: 'tmux', model: 'opus', worktree: { path: '/srv/tree', branch: 'topic' } as never,
  brief: { text: words(text), notes: [{ ts: '1', text: 'old' }, { ts: '2', text: 'new' }], updatedAt: '2026-12-01T00:00:00.000Z' },
  block: { reason: 'crashed', screenTail: words(text), detectedAt: '2026-12-01T00:00:00.000Z', transitionKey: 'crashed||error' },
  card: { state: 'blocked', headline: words(140), next: words(280), blockedOn: { kind: 'user' as never, text: words(280), ref: 'session-1' }, updatedAt: '2026-12-01T00:00:00.000Z' } });

function check(before: Session[], limit: number) {
  const copy = structuredClone(before), { sessions, shortened } = fitSessions(before, limit);
  assert.deepEqual(before, copy, 'the sessions given are not changed');
  assert.ok(size(sessions) <= limit, `${size(sessions)} of ${limit}`);
  assert.deepEqual(sessions.map(s => s.id), before.map(s => s.id), 'every session, in its order');
  sessions.forEach((row, i) => { for (const key of KEPT) assert.deepEqual(row[key], before[i]![key], key); });
  return { sessions, shortened };
}

describe('fitSessions', () => {
  it('leaves a list alone that fits', () => {
    const rows = many(20, () => full(300)), { sessions, shortened } = fitSessions(rows, SESSION_LIST_BYTES);
    assert.deepEqual(sessions, rows); assert.equal(shortened, false);
  });

  it('gives every session of a computer with many, in fewer words', () => {
    assert.equal(check(many(71, () => ({ prompt: words(5_000) })), SESSION_LIST_BYTES).shortened, true);
    check([make(0), ...many(3, () => ({ prompt: words(150_000) }))], SESSION_LIST_BYTES);
    check(many(150, () => full(20_000)), SESSION_LIST_BYTES);
    check(many(200, () => full(5_000)), SESSION_LIST_BYTES);
  });

  it('shortens the longest first, and only as many as needed', () => {
    const rows = [...many(50, () => ({ prompt: words(400) })), make(99, { prompt: words(200_000) })];
    const { sessions } = check(rows, SESSION_LIST_BYTES);
    assert.deepEqual(sessions.slice(0, 50), rows.slice(0, 50)); assert.equal(sessions[50]!.prompt!.length, 300);
  });

  it('keeps the words of sessions that run longer than those of finished ones', () => {
    const texts = many(100, i => ({ status: i % 2 ? 'running' : 'completed', prompt: words(i % 2 ? 1_500 : 1_000) })), first = check(texts, size(texts) - 10_000).sessions;
    assert.deepEqual(first.filter((_, i) => i % 2), texts.filter((_, i) => i % 2));
    const rows = many(200, i => ({ status: i % 2 ? 'running' : 'completed', card: { state: 'working', headline: words(140), next: words(280), updatedAt: '' } }));
    const { sessions } = check(rows, size(rows) - 25_000);
    assert.deepEqual(sessions.filter((_, i) => i % 2), rows.filter((_, i) => i % 2));
    assert.ok(sessions.some((row, i) => !(i % 2) && row.card!.headline.length <= 100));
  });

  it('cuts no character in two, and counts bytes, not characters', () => {
    const { sessions } = check(many(100, i => ({ prompt: 'x'.repeat(i % 2) + '😀'.repeat(3_000), lastError: '界'.repeat(3_000) })), 100_000);
    for (const row of sessions) for (const text of [row.prompt, row.lastError]) assert.ok(text === undefined || text.isWellFormed());
    assert.ok(sessions.some(row => row.prompt?.endsWith('…')));
  });

  it('keeps the newest notes of a brief and what a block is known by', () => {
    const notes = Array.from({ length: 50 }, (_, i) => ({ ts: String(i), text: `note ${i}` }));
    const brief = check([make(0, { brief: { text: words(16_000), notes, updatedAt: '' } })], 2_000).sessions[0]!.brief!;
    assert.equal(brief.text!.length, 300); assert.deepEqual(brief.notes, notes.slice(-6));
    const { sessions } = check(many(60, () => full(10_000)), SESSION_LIST_BYTES);
    assert.deepEqual(sessions[0]!.block && { ...sessions[0]!.block, screenTail: '' }, { reason: 'crashed', screenTail: '', detectedAt: '2026-12-01T00:00:00.000Z', transitionKey: 'crashed||error' });
    assert.equal(sessions[0]!.card!.state, 'blocked'); assert.equal(sessions[0]!.card!.blockedOn!.ref, 'session-1');
  });

  it('keeps every preview, which the page has from nowhere else, as long as the list fits without that', () => {
    const preview = { files: [{ path: '/srv/project/report.html', name: 'report.html' }], updatedAt: '2026-12-01T00:00:00.000Z' } as never;
    const rows = many(200, i => ({ ...full(1_000), status: i % 10 ? 'completed' : 'running', ...(i % 4 === 0 && { preview }) }));
    const previews = (list: Session[]) => list.filter(row => row.preview).map(row => row.id);
    const { sessions } = fitSessions(rows, SESSION_LIST_BYTES, SESSION_LIST_MOST_BYTES);
    assert.ok(size(sessions) > SESSION_LIST_BYTES && size(sessions) <= SESSION_LIST_MOST_BYTES); assert.deepEqual(previews(sessions), previews(rows));
    // Too large even then: those of finished sessions go first, and only as many as needed.
    const less = fitSessions(rows, SESSION_LIST_BYTES, size(sessions) - 1_000).sessions, left = previews(less);
    assert.ok(left.length > 20 && left.length < 50, String(left.length)); assert.equal(less.length, 200);
    assert.deepEqual(left.filter(id => rows.find(row => row.id === id)!.status === 'running'), previews(rows.filter(row => row.status === 'running')));
  });

  it('refuses clearly when not even the shortest form fits, and never leaves a session out', () => {
    assert.throws(() => fitSessions(many(5_000), SESSION_LIST_BYTES), /5000 sessions/);
    const rows = many(300, () => full(1_000)), { sessions } = fitSessions(rows, SESSION_LIST_BYTES, SESSION_LIST_MOST_BYTES);
    assert.throws(() => fitSessions(rows, SESSION_LIST_BYTES), /300 sessions/);
    assert.deepEqual(sessions.map(row => row.id), rows.map(row => row.id)); assert.ok(size(sessions) > SESSION_LIST_BYTES && size(sessions) <= SESSION_LIST_MOST_BYTES);
  });

  it('is quick with many sessions: a row is measured only when it changes', () => {
    let measured = 0; const rows = many(500, () => ({ prompt: words(2_000) }));
    for (const row of rows) Object.defineProperty(row, 'toJSON', { enumerable: false, value() { measured++; return { ...this }; } });
    fitSessions(rows, SESSION_LIST_BYTES); assert.ok(measured <= 500, String(measured));
  });
});

describe('what a page gets of a session', () => {
  it('has the beginning of the first prompt only; the stored session keeps all of it', () => {
    const session = make(1, { prompt: words(5_000) });
    const { prompt } = toDashboardWireSession(session);
    assert.equal(prompt!.length, 300); assert.ok(prompt!.endsWith('…') && session.prompt!.startsWith(prompt!.slice(0, -1))); assert.equal(session.prompt!.length, 5_000);
    assert.equal(toDashboardWireSession(make(2, { prompt: words(300) })).prompt, words(300));
    assert.equal('prompt' in toDashboardWireSession(make(3)), false);
  });
});
