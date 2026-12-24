import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalApiServer } from './local-api-server.js';
import type { PeerControl } from './peer-control.js';
import type { BridgeSecurityService } from './security/bridge/security.js';
import { classifyCommand, classifyHttp } from './security/bridge/permissions.js';
import type { VerifiedApplication } from './security/protocol.js';
import { createSkillService } from './skill-inventory.js';
import { runSkills, type SkillsAsk } from './skills-cli.js';
import { plainText, type Skill, type SkillInventory } from './skills-protocol.js';

const skill = (name: string, hash: string, harness = 'claude', extra: Partial<Skill> = {}): Skill => ({ name, description: `About ${name}`, source: 'user', state: 'ok',
  hash: hash.repeat(64), files: 1, bytes: 10, modifiedAt: 1, places: [{ path: `~/.${harness}/skills/${name}`, readers: [{ harness }] }], ...extra });
const page = (bridgeId: string, skills: Skill[]) => ({ bridgeId, takenAt: 5, incomplete: false, issues: [], skills, total: skills.length, nextCursor: null,
  harnesses: [{ id: 'claude', known: true, installed: true }, { id: 'codex', known: true, installed: false }] });

function run(args: string[], ask: SkillsAsk) {
  const out: string[] = [], err: string[] = [];
  return runSkills(args, { ask, name: 'laptop', cwd: '/work/app', out: text => out.push(text), err: text => err.push(text) })
    .then(status => ({ status, out: out.join('\n'), err: err.join('\n') }));
}
const several: SkillsAsk = async (method, path, body) => {
  if (path === '/api/peers?probe=1') return { status: 200, body: { peers: [{ bridgeId: 'b', label: 'desk', online: true }, { bridgeId: 'c', label: 'old', online: true },
    { bridgeId: 'd', label: 'asleep', online: false }, { bridgeId: 'e', label: 'lost', online: true }] } };
  if (path === '/api/skills') return { status: 200, body: page('a', [skill('pdf', '1'), skill('mine', '1', 'codex')]) };
  const { bridge } = body as { bridge: string };
  if (bridge === 'b') return { status: 200, body: page('b', [skill('pdf', '2')]) };
  if (bridge === 'c') return { status: 403, body: { error: 'permission_denied' } };
  assert.equal(bridge, 'e', 'an offline computer is not asked');
  return { status: 503, body: { error: 'Bridge lost is offline' } };
};

test('one computer: this folder is the project, and a harness that is not installed is marked', async () => {
  const requests: unknown[] = [];
  const result = await run(['list'], async (...request) => { requests.push(request); return { status: 200, body: page('a', [skill('pdf', '1'), skill('mine', '1', 'codex')]) }; });
  assert.deepEqual(requests, [['POST', '/api/skills', { project: '/work/app' }]]);
  assert.equal(result.status, 0);
  assert.match(result.out, /^\s+SKILL\s+SOURCE\s+STATE\s+READ BY\s+FOLDER$/m);
  assert.match(result.out, /pdf\s+User folder\s+OK\s+claude\s+~\/\.claude\/skills\/pdf/);
  assert.match(result.out, /mine\s+User folder\s+OK\s+\(codex\)/);
});

test('several computers: one row per skill, differing copies marked, unreachable and old ones named', async () => {
  const { status, out, err } = await run(['list', '--all-bridges'], several);
  assert.equal(status, 0);
  assert.match(out, /SKILL\s+SOURCE\s+laptop\s+desk\s+old\s+asleep\s+lost/);
  assert.match(out, /^!\s+pdf\s+User folder\s+version A\s+version B\s+\?\s+\?\s+\?$/m);
  assert.match(out, /^\s+mine\s+User folder\s+ok\s+-\s+\?/m);
  assert.match(err, /old: update needed; its ftown is older than 0\.30\.121/);
  assert.match(err, /asleep: offline/);
  assert.match(err, /lost: offline; Bridge lost is offline/);
});

test('--json carries the inventories and the comparison; --harness narrows both', async () => {
  const all = JSON.parse((await run(['list', '--all-bridges', '--json'], several)).out);
  assert.deepEqual(all.computers.map((computer: { status: string }) => computer.status), ['ready', 'ready', 'outdated', 'offline', 'offline']);
  assert.equal(all.skills.find((row: { name: string }) => row.name === 'pdf').differs, true);
  const codex = JSON.parse((await run(['list', '--all-bridges', '--json', '--harness', 'codex'], several)).out);
  assert.deepEqual(codex.skills.map((row: { name: string }) => row.name), ['mine']);
});

test('--bridge asks that computer only and fails when it does not answer', async () => {
  const seen: unknown[] = [];
  const ok = await run(['list', '--bridge', 'desk', '--project=/srv/app'], async (_method, _path, body) => { seen.push(body); return { status: 200, body: page('b', []) }; });
  assert.deepEqual(seen, [{ bridge: 'desk', method: 'POST', path: '/api/skills', body: { project: '/srv/app' }, timeoutMs: 40_000 }]);
  assert.match(ok.out, /No skills found/);
  const old = await run(['list', '--bridge', 'c'], several);
  assert.equal(old.status, 1);
  assert.equal(old.out, '');
  assert.match(old.err, /update needed/);
  const unknown = await run(['list', '--bridge', 'nobody'], async () => ({ status: 404, body: { error: 'No bridge named nobody' } }));
  assert.equal(unknown.status, 1);
  assert.equal(unknown.err, 'nobody: No bridge named nobody');
});

test('a computer\'s name and message are printed as plain text, and an answer for another computer is refused', async () => {
  const { err, out } = await run(['list', '--all-bridges'], async (_method, path, body) => path === '/api/skills' ? { status: 200, body: page('a', []) }
    : path !== '/api/peers/http' ? { status: 200, body: { peers: [{ bridgeId: 'b', label: 'de\u001b[2Jsk' }, { bridgeId: 'c', label: 'other' }] } }
      : (body as { bridge: string }).bridge === 'b' ? { status: 500, body: { error: 'bad\u001b]52;c;eA==\u0007 answer' } } : { status: 200, body: page('b', [skill('pdf', '1')]) });
  assert.doesNotMatch(out + err, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  assert.match(err, /de \[2Jsk: bad +\]52;c;eA== +answer/);
  assert.match(err, /other: Invalid skills answer/);
  assert.doesNotMatch(out, /pdf/);
});

test('wrong options are explained', async () => {
  const never: SkillsAsk = async () => assert.fail('no request expected');
  for (const [args, expected] of [[['share'], /Unknown skills command/], [['list', '--bridge', 'a', '--all-bridges'], /not both/], [['list', '--harness', 'x'], /Unknown harness/],
    [['list', '--harness', 'kimi-code'], /not known/], [['list', '--bridge', 'a', '--project', 'x'], /absolute/], [['list', '--wat'], /Unknown option/]] as const) {
    const { status, err } = await run([...args], never);
    assert.equal(status, 1);
    assert.match(err, expected);
  }
});

test('the request is a read for the command and the route, and only in that form', () => {
  assert.equal(classifyCommand('list_skills').permission, 'read');
  assert.deepEqual([classifyHttp('POST', '/api/skills').permission, classifyHttp('POST', '/api/skills').mutating], ['read', false]);
  assert.throws(() => classifyHttp('GET', '/api/skills'));
  assert.throws(() => classifyHttp('POST', '/api/skills?x=1'));
  assert.throws(() => classifyHttp('POST', '/api/skills/x'));
});

test('the route answers one page and refuses fields it does not know', async () => {
  const server = new LocalApiServer();
  server.setSecurity({ bridgeId: 'a', revalidate: async () => {} } as unknown as BridgeSecurityService,
    { bridgeId: 'a' } as Parameters<LocalApiServer['setSecurity']>[1], async () => null);
  const { total: _total, nextCursor: _next, ...inventory } = page('a', [skill('pdf', '1')]);
  server.setPeerControl({} as PeerControl, undefined, undefined, undefined, undefined, createSkillService({ scan: async () => inventory as SkillInventory }));
  const ask = (body?: unknown) => server.dispatchSecure({
    principal: { endpoint: { id: 'peer', ownerId: 'o', kind: 'bridge', publicKey: '', createdAt: 0 }, permission: 'control' },
    application: { type: 'application', route: { kind: 'http', requestId: 'r', method: 'POST', path: '/api/skills' }, data: { ...(body !== undefined && { body }) }, mcp: null },
  } as unknown as VerifiedApplication) as Promise<{ status: number; body: { total?: number; error?: string } }>;
  assert.equal((await ask()).body.total, 1);
  assert.deepEqual(await ask({ path: '/etc' }), { status: 400, body: { error: 'Invalid skills request' } });
  assert.equal((await ask({ cursor: 'x' })).status, 400);
});

test('plain text keeps the joiners that scripts and emoji need, and nothing else that is invisible', () => {
  for (const text of ['\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u0915\u094d\u200d\u0937', '\u{1f469}\u200d\u{1f4bb}']) assert.equal(plainText(text, 100), text);
  assert.equal(plainText('a\u202eb\u200bc\u2060d\ufeff\u001b[1m', 100), 'abcd [1m');
  assert.equal(plainText(' \u200d\u200c ', 100), '');
  assert.equal(plainText('\u200dname\u200c', 100), 'name');
});
