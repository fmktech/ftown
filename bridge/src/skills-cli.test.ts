import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LocalApiServer } from './local-api-server.js';
import type { PeerControl } from './peer-control.js';
import type { BridgeSecurityService } from './security/bridge/security.js';
import { classifyCommand, classifyHttp } from './security/bridge/permissions.js';
import type { VerifiedApplication } from './security/protocol.js';
import { createSkillService, scanSkills } from './skill-inventory.js';
import { createSkillSync, type SkillSync } from './skill-sync.js';
import { createSkillSharing, skillChangeRequest } from './skill-sharing.js';
import { runSkills, type SkillsAsk } from './skills-cli.js';
import type { Skill, SkillInventory } from './skills-protocol.js';

const skill = (name: string, hash: string, harness = 'claude', extra: Partial<Skill> = {}): Skill => ({ name, description: `About ${name}`, source: 'user', state: 'ok',
  hash: hash.repeat(64), files: 1, bytes: 10, modifiedAt: 1, places: [{ path: `~/.${harness}/skills/${name}`, readers: [{ harness }] }], ...extra });
const page = (bridgeId: string, skills: Skill[]) => ({ bridgeId, takenAt: 5, incomplete: false, issues: [], skills, total: skills.length, nextCursor: null,
  harnesses: [{ id: 'claude', known: true, installed: true }, { id: 'codex', known: true, installed: false }] });

function run(args: string[], ask: SkillsAsk, confirm?: () => Promise<boolean>, name = 'laptop') {
  const out: string[] = [], err: string[] = [];
  return runSkills(args, { ask, confirm, name, cwd: '/work/app', out: text => out.push(text), err: text => err.push(text) })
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
  for (const [args, expected] of [[['copy'], /Unknown skills command/], [['share'], /Expected: ftown skills share <name>/], [['pick', 'pdf', 'laptop', '--account', 'work'], /only with "here"/], [['share', 'pdf', '--all', '--bridge', 'a'], /Use one of --all, --bridge and --only-here/], [['pick', 'pdf'], /pick <name> here\|<computer>/], [['pick', 'pdf', 'laptop', '--from', 'x'], /--from only with "here"/], [['sync', 'pdf'], /Expected: ftown skills sync/],
    [['diff', 'pdf', '--bridge', 'a', '--on', 'b'], /not both/], [['share', 'pdf', '--bridge', ','], /needs a value/],
    [['remove', 'pdf', '--bridge', 'a', '--bridge', 'b'], /Use --bridge once/], [['share', 'pdf', '--from', 'x', '--on', 'a'], /full path/], [['unshare', 'pdf', '--harness', 'claude'], /Unknown option/], [['diff', 'pdf', '--yes'], /Unknown option/],
    [['share', 'pdf', '--harness', ','], /needs a value/], [['list', '--bridge', 'a', '--all-bridges'], /not both/], [['list', '--harness', 'x'], /Unknown harness/],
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
  assert.equal(classifyCommand('change_skill').permission, 'control');
  assert.deepEqual([classifyHttp('POST', '/api/skills/change').permission, classifyHttp('POST', '/api/skills/change').mutating], ['control', true]);
  assert.throws(() => classifyHttp('GET', '/api/skills/change'));
  assert.deepEqual([classifyHttp('POST', '/api/skills/sync').permission, classifyHttp('POST', '/api/skills/sync').mutating], ['control', true]);
  assert.throws(() => classifyHttp('GET', '/api/skills/sync'));
  assert.throws(() => classifyHttp('POST', '/api/skills/sync?x=1'));
});

test('the route answers one page and refuses fields it does not know', async () => {
  const server = new LocalApiServer();
  server.setSecurity({ bridgeId: 'a', revalidate: async () => {} } as unknown as BridgeSecurityService,
    { bridgeId: 'a' } as Parameters<LocalApiServer['setSecurity']>[1], async () => null);
  const { total: _total, nextCursor: _next, ...inventory } = page('a', [skill('pdf', '1')]);
  server.setPeerControl({} as PeerControl, undefined, undefined, undefined, undefined, { ...createSkillService({ scan: async () => inventory as SkillInventory }),
    sharing: { request: async () => { throw new Error('Someone else changes skills'); } } });
  const ask = (body?: unknown, path = '/api/skills') => server.dispatchSecure({
    principal: { endpoint: { id: 'peer', ownerId: 'o', kind: 'bridge', publicKey: '', createdAt: 0 }, permission: 'control' },
    application: { type: 'application', route: { kind: 'http', requestId: 'r', method: 'POST', path }, data: { ...(body !== undefined && { body }) }, mcp: null },
  } as unknown as VerifiedApplication) as Promise<{ status: number; body: { total?: number; error?: string } }>;
  assert.equal((await ask()).body.total, 1);
  assert.deepEqual(await ask({ path: '/etc' }), { status: 400, body: { error: 'Invalid skills request' } });
  assert.equal((await ask({ cursor: 'x' })).status, 400);
  assert.deepEqual(await ask({ action: 'share', name: 'pdf', all: true }, '/api/skills/change'), { status: 400, body: { error: 'Invalid skills request' } });
  assert.deepEqual(await ask({ action: 'share', name: 'pdf' }, '/api/skills/change'), { status: 400, body: { error: 'Someone else changes skills' } });
});

test('share, diff, unshare and remove from the command line: shown first, asked, and told where the backup is', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skills-cli-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (path: string, content: string, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content, { mode }); };
  await write('bin/claude', '#!/bin/sh\n', 0o755); await write('bin/codex', '#!/bin/sh\n', 0o755);
  await write('.claude/skills/pdf/SKILL.md', '---\nname: pdf\ndescription: d\n---\none\u001b[2J\n');
  await write('.agents/skills/pdf/SKILL.md', '---\nname: pdf\ndescription: d\n---\ntwo\n');
  await write('.agents/skills/pdf/go.sh', 'true\n');
  const sharing = createSkillSharing({ bridgeId: 'a', home, env: { PATH: join(home, 'bin') }, accounts: [], systemFolders: false });
  const ask: SkillsAsk = async (_method, path, body) => {
    assert.equal(path, '/api/skills/change');
    try { return { status: 200, body: JSON.parse(JSON.stringify(await sharing.request(skillChangeRequest(body)))) }; } catch (error) { return { status: 400, body: { error: (error as Error).message } }; }
  };
  const conflict = await run(['share', 'pdf'], ask);
  assert.equal(conflict.status, 1);
  assert.match(conflict.err, /2 different versions here\. Nothing was changed/);
  assert.match(conflict.err, /~\/\.agents\/skills\/pdf \(2 files, .*, changed \d{4}-\d\d-\d\d \d\d:\d\d.*\)\n {4}used by codex \(default\)/);
  assert.match(conflict.err, /ftown skills share pdf --from ~\/\.agents\/skills\/pdf/);
  const diff = await run(['diff', 'pdf'], ask);
  assert.match(diff.out, /A {2}~\/\.agents\/skills\/pdf[^]*A → B\n {2}SKILL\.md: differs\n[^]*-two\n[^]*\+one[^]*go\.sh: only in A/);
  assert.doesNotMatch(diff.out, /\u001b/);
  const dry = await run(['share', 'pdf', '--from', '~/.agents/skills/pdf', '--dry-run'], ask);
  assert.match(dry.out, /go\.sh {3}script[^]*~\/\.claude\/skills\/pdf: link to the shared copy; the folder there now goes to the backup[^]*Nothing was changed/);
  assert.equal((await run(['share', 'pdf', '--from', '~/.agents/skills/pdf'], ask, async () => false)).status, 1);
  assert.equal((await lstat(join(home, '.claude/skills/pdf'))).isDirectory(), true);
  const quiet = await run(['share', 'pdf', '--from', '~/.agents/skills/pdf'], ask);
  assert.equal(quiet.status, 1);
  assert.match(quiet.out, /go\.sh {3}script/);
  assert.match(quiet.err, /^Nothing was changed\. Look at the files and places, the scripts too, then use --yes to share it\.$/);
  assert.equal((await lstat(join(home, '.claude/skills/pdf'))).isDirectory(), true);
  const shared = await run(['share', 'pdf', '--from', '~/.agents/skills/pdf', '--yes'], ask);
  assert.equal(shared.status, 0, shared.err);
  assert.match(shared.out, /pdf is shared\. Backup, kept until you delete it: ~\/\.ftown\/skill-backups\/pdf\//);
  assert.match((await run(['share', 'pdf'], ask)).out, /already shared like this/);
  const unsure = await run(['remove', 'pdf'], ask);
  assert.deepEqual([unsure.status, unsure.err], [1, 'Nothing was changed. Look at the files and places, then use --yes to remove it.']);
  assert.match((await run(['unshare', 'pdf'], ask)).err, /use --yes to unshare it/);
  assert.equal((await lstat(join(home, '.claude/skills/pdf'))).isSymbolicLink(), true);
  assert.match((await run(['unshare', 'pdf', '--yes'], ask)).out, /every place has its own copy/);
  await run(['share', 'pdf', '--yes'], ask);
  assert.match((await run(['remove', 'pdf', '--yes'], ask)).out, /pdf is deleted\. Backup, kept/);
  await assert.rejects(lstat(join(home, '.claude/skills/pdf')), /ENOENT/);

  // One that is not shared: from every place or from the named one, and back again.
  for (const folder of ['.claude', '.codex']) await write(`${folder}/skills/note/SKILL.md`, '---\nname: note\ndescription: d\n---\none\n');
  const plan = await run(['remove', 'note', '--dry-run'], ask);
  assert.match(plan.out, /~\/\.claude\/skills\/note: goes to the backup\n {2}~\/\.codex\/skills\/note: goes to the backup/);
  assert.match((await run(['remove', 'note', '--copy', '.codex/skills/note', '--yes'], ask)).err, /note is not at .*work\/\.codex\/skills\/note|note is not at/);
  assert.match((await run(['remove', 'note', '--copy', '~/.codex/skills/note', '--yes'], ask)).out, /Left as they are:\n {2}~\/\.claude\/skills\/note: you did not choose it[^]*note is deleted from the places you chose\. Backup/);
  await run(['remove', 'note', '--yes'], ask);
  await assert.rejects(lstat(join(home, '.claude/skills/note')), /ENOENT/);
  const id = /ftown skills restore note --backup (\S+)/.exec((await run(['backups', 'note'], ask)).out)![1];
  assert.match((await run(['restore', 'note', '--backup', id, '--yes'], ask)).out, /~\/\.claude\/skills\/note: comes back here[^]*note is back where it was\./);
  assert.equal((await lstat(join(home, '.claude/skills/note'))).isDirectory(), true);
  assert.match((await run(['restore', 'note'], ask)).err, /--backup is missing; ftown skills backups note shows the ids/);
  assert.match((await run(['remove', 'note', '--all', '--copy', '~/x'], ask)).err, /Use --copy or --all, not both/);
});

test('an older computer is named; the peer gets the same request', async () => {
  const seen: unknown[] = [];
  const old = await run(['unshare', 'pdf', '--bridge', 'desk'], async (_method, path, body) => { seen.push([path, body]); return { status: 403, body: { error: 'permission_denied' } }; });
  assert.deepEqual(seen, [['/api/peers/http', { bridge: 'desk', method: 'POST', path: '/api/skills/change', body: { action: 'unshare', name: 'pdf' }, timeoutMs: 60_000 }]]);
  assert.match(old.err, /desk does not accept this: its ftown is older than 0\.30\.125/);
});

test('two computers from the command line: share with all, who changed it, a question on both sides, and an end for all', async t => {
  const syncs = new Map<string, SkillSync>();
  const labels: Record<string, string> = { A: 'laptop', B: 'studio' };
  const made = await Promise.all(['A', 'B'].map(async id => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skills-two-')));
    const write = async (path: string, content: string) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content, { mode: path.startsWith('bin/') ? 0o755 : 0o644 }); };
    await write('bin/claude', '#!/bin/sh\n');
    const scan = { bridgeId: id, home, env: { PATH: join(home, 'bin') }, accounts: [], systemFolders: false };
    const other = id === 'A' ? 'B' : 'A';
    const sync = createSkillSync({ bridgeId: id, home, sharing: createSkillSharing(scan), peers: { list: () => [{ bridgeId: other, label: labels[other] }], allowed: async () => async () => {}, connect: async () => true,
      linked: () => true, turn: () => () => {}, ask: async (_peer, body) => { try { return { status: 200, body: JSON.parse(JSON.stringify(await syncs.get(other)!.serve(id, body))) }; } catch (error) { return { status: 400, body: { error: (error as Error).message } }; } } } });
    syncs.set(id, sync);
    t.after(async () => { await sync.close(); await rm(home, { recursive: true, force: true }); });
    const service = createSkillService({ scan: async () => sync.annotate(await scanSkills(scan)) });
    const ask: SkillsAsk = async (_method, path, body) => {
      const answer = async () => path === '/api/peers' ? { peers: [{ bridgeId: other, label: labels[other] }] } : path === '/api/skills' ? service.page({}) : path === '/api/skills/change' ? sync.request(skillChangeRequest(body))
        : (body as { action: string }).action === 'now' ? sync.now() : sync.compare('pdf', (body as { with: string }).with);
      try { return { status: 200, body: JSON.parse(JSON.stringify(await answer())) }; } catch (error) { return { status: 400, body: { error: (error as Error).message } }; }
    };
    return { write, cli: (...args: string[]) => run(args, ask, undefined, labels[id]), ask: (confirm: (question: string) => Promise<boolean>, ...args: string[]) => run(args, ask, confirm, labels[id]) };
  }));
  const [a, b] = made;
  const text = (body: string) => `---\nname: pdf\ndescription: d\n---\n${body}\n`;
  await a.write('.claude/skills/pdf/SKILL.md', text('one'));
  const questions: string[] = [];
  const no = async (question: string) => { questions.push(question); return false; };
  for (const choice of [['--bridge', 'studio'], ['--all']]) await a.ask(no, 'share', 'pdf', ...choice);
  assert.deepEqual(questions, ['Sync pdf of this computer with studio?', 'Sync pdf of this computer with all your other computers?']);
  assert.match((await b.cli('share', 'pdf', '--bridge', 'laptop')).err, /No skill named pdf was found on this computer\. --bridge names the computers that get the skill of this one; [^]*use --on/);
  const asked = await a.cli('share', 'pdf', '--all');
  assert.match(asked.out, /Computers: all your computers, also ones you add later\.\n\nAn edit on any of these computers reaches the others later without a question, new and changed scripts too/);
  assert.equal(asked.status, 1);
  assert.match((await a.cli('share', 'pdf', '--all', '--yes')).out, /It goes to the other computers as soon as they are connected/);
  assert.match((await b.cli('sync')).out, /laptop: (took pdf|nothing new here)/);
  await b.write('.ftown/shared-skills/pdf/SKILL.md', text('two'));
  await b.write('.ftown/shared-skills/pdf/go.sh', 'true');
  await b.cli('sync');
  assert.match((await a.cli('list')).out, /pdf is synced with all your computers, also ones you add later\. Last change: studio, \d{4}-\d\d-\d\d \d\d:\d\d\. It brought new or changed scripts: go\.sh\.\n {2}studio: in sync/);

  await b.cli('unshare', 'pdf', '--yes');
  await b.write('.claude/skills/pdf/SKILL.md', text('three'));
  await a.write('.ftown/shared-skills/pdf/SKILL.md', text('four'));
  await a.cli('sync');
  assert.match((await a.cli('list')).out, /studio: stopped syncing it/);
  await b.cli('share', 'pdf', '--bridge', 'laptop', '--yes');
  await b.cli('sync');
  assert.match((await b.cli('list')).out, /laptop: changed on both sides\n {2}Compare: ftown skills diff pdf --bridge laptop\. Pick: ftown skills pick pdf here\|laptop/, 'only one of them changed for whom it is, and knew the choice of the other one');
  assert.match((await b.cli('diff', 'pdf', '--bridge', 'laptop')).out, /-three\n.*\+four/);
  const pick = await b.cli('pick', 'pdf', 'laptop');
  assert.match(pick.out, /The one here goes to the backup/);
  assert.match(pick.err, /use --yes to pick it/);
  assert.equal((await b.cli('pick', 'pdf', 'laptop', '--yes')).status, 0);
  await b.cli('sync');
  assert.match((await a.cli('list')).out, /studio: in sync/);

  // The same files, for others: both sides are named, and there is nothing to compare.
  await b.cli('unshare', 'pdf', '--yes');
  await a.cli('share', 'pdf', '--harness', 'claude', '--yes');
  await b.cli('share', 'pdf', '--bridge', 'laptop', '--yes');
  await b.cli('sync');
  const whom = (await b.cli('list')).out;
  assert.match(whom, /laptop: same files, but another choice of who gets them\n {4}The choice of studio:\n {6}≠ studio: all harnesses and accounts\n {6}≠ laptop: all harnesses and accounts\n {4}The choice of laptop:\n {6}≠ studio: Claude: all accounts\n {6}≠ laptop: Claude: all accounts\n {2}Pick the choice that is right for all: ftown skills pick pdf here\|laptop/);
  assert.doesNotMatch(whom, /Compare/);
  assert.equal((await b.cli('pick', 'pdf', 'here', '--yes')).status, 0);
  await b.cli('sync');
  assert.match((await a.cli('list')).out, /pdf is synced with laptop, studio\.[^]*studio: in sync/);

  // Studio took the version of laptop with the pick above, and once an edit of it before.
  await a.write('.ftown/shared-skills/pdf/SKILL.md', text('five'));
  await a.cli('sync');
  const earlier = (await b.cli('backups', 'pdf')).out;
  assert.match(earlier, /^Earlier versions of pdf, newest first:\n {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}replaced by the version of laptop \(2 files, \d+ B\)\n {4}[^/ ]+\/shared\n/);
  const [, path] = /--backup (\S+)$/.exec(earlier)!;
  assert.match((await b.cli('diff', 'pdf', '--backup', path)).out, /-five\n.*\+four/s);
  await b.write('.ftown/shared-skills/pdf/extra.md', 'x');
  const again = await b.cli('share', 'pdf', '--backup', path);
  assert.match(again.err, /use --yes to share it/);
  assert.match(again.out, /Files that go away: extra\.md/);
  assert.equal((await b.cli('share', 'pdf', '--backup', path, '--yes')).status, 0);
  await b.cli('sync');
  assert.match((await a.cli('backups', 'pdf')).out, /replaced by the version of studio/);
  assert.match((await b.cli('backups', 'nothing')).out, /^No earlier versions of nothing\.$/);
  for (const bad of [['backups', 'pdf', '--yes'], ['backups', 'pdf', '--backup', 'x'], ['backups', 'a', 'b'], ['diff', 'pdf', '--backup', 'x', '--bridge', 'laptop'], ['share', 'pdf', '--backup', 'x', '--from', '~/x']]) assert.equal((await b.cli(...bad)).status, 1, bad.join(' '));

  const end = await a.cli('remove', 'pdf', '--all', '--yes');
  assert.match(end.out, /This deletes pdf on every computer that syncs it[^]*pdf is deleted\. The other computers follow/);
  await a.cli('sync');
  assert.match((await b.cli('list')).out, /No skills found/);
  assert.match((await b.cli('backups')).out, /^pdf: \d+ earlier versions, the last from .*; the skill is not here any more\n/);
  assert.match((await b.cli('pick', 'pdf', 'here')).err, /nothing to pick/);

  // Two copies of its own there: the suggested command says which one, and is the whole answer.
  await b.write('.claude/skills/pdf/SKILL.md', text('six'));
  await b.write('.codex/skills/pdf/SKILL.md', text('seven'));
  await a.write('.claude/skills/pdf/SKILL.md', text('eight'));
  await a.cli('share', 'pdf', '--all', '--yes');
  await a.cli('sync');
  await b.cli('sync');
  const which = await b.cli('pick', 'pdf', 'here', '--yes');
  assert.match(which.err, /pdf has 2 different versions here\. Nothing was changed\./);
  const [, folder] = /ftown skills pick pdf here --from (\S+)$/m.exec(which.err)!;
  assert.equal((await b.cli('pick', 'pdf', 'here', '--from', folder, '--yes')).status, 0);
  await b.cli('sync');
  await a.cli('sync');
  assert.match((await a.cli('list')).out, /studio: in sync/);
});

test('the list says since when a skill is not synced here any more, and names nobody who may not have done it', async () => {
  const off = { ...skill('pdf', '1'), sync: { computers: null, off: { by: 'b', at: 1_700_000_000_000 }, brought: [], more: 0, states: [] } };
  const listed = await run(['list'], async (_method, path) => ({ status: 200, body: path.startsWith('/api/peers') ? { peers: [{ bridgeId: 'b', label: 'desk', online: true }] } : page('a', [off]) }));
  assert.match(listed.out, /pdf is no longer synced here since 2023-11-1\d \d\d:\d\d: this computer was taken off the list\./);
});

test('accounts for each computer from the command line: named before the yes, shown in the list, and moved with one yes', async t => {
  const homes = new Map<string, string>(), syncs = new Map<string, SkillSync>();
  const labels: Record<string, string> = { A: 'laptop', B: 'studio:2' }, accounts: Record<string, string[]> = { A: ['work', 'private'], B: ['client'] };
  const other = (id: string) => id === 'A' ? 'B' : 'A';
  const asks = new Map<string, SkillsAsk>();
  for (const id of ['A', 'B']) {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skills-accounts-')));
    homes.set(id, home);
    await mkdir(join(home, 'bin')); await writeFile(join(home, 'bin/claude'), '#!/bin/sh\n', { mode: 0o755 });
    const scan = { bridgeId: id, home, env: { PATH: join(home, 'bin') }, accounts: accounts[id].map(account => ({ id: account, harness: 'claude' as const, label: account === 'client' ? 'Client North' : undefined, configDir: join(home, `.claude-${account}`) })), systemFolders: false };
    const sync = createSkillSync({ bridgeId: id, home, sharing: createSkillSharing(scan), peers: { list: () => [{ bridgeId: other(id), label: labels[other(id)] }], allowed: async () => async () => {}, connect: async () => true,
      linked: () => true, turn: () => () => {}, ask: async (_peer, body) => ({ status: 200, body: JSON.parse(JSON.stringify(await syncs.get(other(id))!.serve(id, body))) }) } });
    syncs.set(id, sync);
    t.after(async () => { await sync.close(); await rm(home, { recursive: true, force: true }); });
    const service = createSkillService({ scan: async () => sync.annotate(await scanSkills(scan)) });
    asks.set(id, async (method, path, body) => {
      if (path === '/api/peers/http') { const { bridge, path: to, body: sent } = body as { bridge: string; path: string; body: unknown }; assert.equal(bridge, other(id)); return asks.get(bridge)!(method, to, sent); }
      const answer = async () => path.startsWith('/api/peers') ? { peers: [{ bridgeId: other(id), label: labels[other(id)] }] } : path === '/api/skills' ? service.page({}) : path === '/api/skills/change' ? sync.request(skillChangeRequest(body)) : sync.now();
      try { return { status: 200, body: JSON.parse(JSON.stringify(await answer())) }; } catch (error) { return { status: 400, body: { error: (error as Error).message } }; }
    });
  }
  const cli = (id: string, ...args: string[]) => run(args, asks.get(id)!, undefined, labels[id]);
  await mkdir(join(homes.get('A')!, '.claude-work/skills/pdf'), { recursive: true });
  await writeFile(join(homes.get('A')!, '.claude-work/skills/pdf/SKILL.md'), '---\nname: pdf\ndescription: d\n---\none\n');

  const all = await cli('A', 'share', 'pdf', '--bridge', 'studio:2', '--dry-run');
  assert.match(all.out, /Who gets it:\n {2}this computer: Claude: Default, work, private\n {2}studio:2: Claude: Default, Client North\n/, 'also when nothing was chosen');
  assert.match((await cli('A', 'share', 'pdf', '--account', 'client')).err, /Unknown account client/);
  assert.match((await cli('A', 'share', 'pdf', '--account', 'other:client')).err, /No paired computer is called other/);
  const args = ['share', 'pdf', '--bridge', 'studio:2', '--account', 'here:private,studio:2:claude/client', '--account', 'others:none', '--move'];
  const plan = await cli('A', ...args);
  assert.equal(plan.err.replace(/^Nothing was changed.*/, ''), '');
  assert.match(plan.out, /~\/\.claude-work\/skills\/pdf: goes to the backup \(not chosen\)[^]*Who gets it:\n {2}this computer: Claude: private\n {2}studio:2: Claude: Client North\n/);
  assert.equal(plan.status, 1);
  assert.equal((await cli('A', ...args, '--yes')).status, 0);
  await cli('A', 'sync');
  const list = await cli('B', 'list');
  assert.match(list.out + list.err, /studio:2: Claude: Client North\n/);
  assert.match(list.out + list.err, /laptop: accounts private · all other harnesses\n/);
  await assert.rejects(readFile(join(homes.get('A')!, '.claude-work/skills/pdf/SKILL.md')));
  assert.match(await readFile(join(homes.get('B')!, '.claude-client/skills/pdf/SKILL.md'), 'utf8'), /one/);
  for (const [wrong, expected] of [[['--account', 'studio:2:all,studio:2:client'], /go with no other account/], [['--account', 'x:pi/home'], /is not <account>/], [['--account', 'work,others:none'], /not both/], [['--account', ':work'], /is not <computer>:<account>/]] as const)
    assert.match((await cli('A', 'share', 'pdf', ...wrong)).err, expected);

  // Both lose what was chosen, and have not chosen the same: the list says what to do, and that ends it.
  const lose = async (id: string, mark: string) => {
    const path = join(homes.get(id)!, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(path, 'utf8')), one = record.sync.pdf, key = Object.keys(one.version).find(key => key.startsWith(`${id}.`)) ?? `${id}.11111111`;
    delete one.reach; delete one.before;
    one.version[key] = (one.version[key] ?? 0) + 1; one.chosen = { [key]: one.version[key] }; one.accounts = [mark];
    await writeFile(path, JSON.stringify(record));
    await rm(join(homes.get(id)!, '.ftown/skill-sync'), { recursive: true, force: true });
  };
  await lose('A', 'chosen-per-computer-aaaaaaaaaaaa'); await lose('B', 'chosen-per-computer-bbbbbbbbbbbb');
  await cli('A', 'sync');
  assert.match((await cli('A', 'list')).out, /Choose anew who gets it, with the files here: ftown skills pick pdf here --account <computer>:<account>/);
  assert.match((await cli('A', 'pick', 'pdf', 'here', '--yes')).err, /It is not known who gets pdf by either choice/);
  const anew = await cli('A', 'pick', 'pdf', 'here', '--account', 'here:work,studio:2:claude/client,others:none', '--yes');
  assert.equal(anew.status, 0, anew.err);
  await cli('A', 'sync');
  assert.match((await cli('B', 'list')).out, /laptop: in sync/);
});
