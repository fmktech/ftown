import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSkillSharing, skillChangeRequest } from './skill-sharing.js';
import { runSkills, type SkillsAsk } from './skills-cli.js';
import type { SkillChangeRequest } from './skills-protocol.js';

const NOW = Date.UTC(2026, 11, 26, 12), DAY = 24 * 60 * 60 * 1000;
async function computer(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-clean-cli-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (path: string, content: string) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content); };
  const sharing = createSkillSharing({ bridgeId: 'A', home, env: { PATH: '' }, accounts: [], systemFolders: false, now: () => NOW, freeMs: 60_000 });
  const requests: unknown[] = [];
  const ask: SkillsAsk = async (_method, path, body) => {
    requests.push([path, body]);
    const request = skillChangeRequest(path === '/api/peers/http' ? (body as { body: unknown }).body : body);
    try { return { status: 200, body: JSON.parse(JSON.stringify(request.action === 'clean' ? await sharing.clean(request, async () => new Set()) : await sharing.request(request as SkillChangeRequest))) }; }
    catch (error) { return { status: 400, body: { error: (error as Error).message } }; }
  };
  const unit = async (name: string, days: number, file = 'shared/SKILL.md') => {
    const at = NOW - days * DAY, path = `.ftown/skill-backups/${name}/${new Date(at).toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-')}-0000000${days % 10}`;
    await write(`${path}/${file}`, `---\nname: ${name}\ndescription: d\n---\n${days}\n`);
    await write(`${path}/backup.json`, JSON.stringify({ version: 1, action: 'remove', name, at }));
    return () => lstat(join(home, path)).then(() => true, () => false);
  };
  return { write, unit, ask, requests };
}
async function run(ask: SkillsAsk, args: string[], confirm?: (question: string) => Promise<boolean>) {
  const out: string[] = [], err: string[] = [];
  const status = await runSkills(['backups', 'clean', ...args], { ask, confirm, name: 'laptop', cwd: '/work', out: text => out.push(text), err: text => err.push(text) });
  return { status, out: out.join('\n'), err: err.join('\n') };
}

test('a clean-up shows its plan, says that it cannot be undone, and waits for a yes', async t => {
  const { write, unit, ask, requests } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', '---\nname: pdf\ndescription: d\n---\nnow\n');
  const old = await unit('pdf', 40), young = await unit('pdf', 2), gone = await unit('gone', 50), folder = await unit('site-workspace', 41, '0-site-workspace/data.bin');
  const dry = await run(ask, ['--older-than-30-days', '--dry-run']);
  assert.equal(dry.status, 0);
  assert.match(dry.out, /^This deletes 1 earlier version, .*:\n {2}pdf: 1 earlier version/);
  assert.match(dry.out, /The last copies of skills that are not on this computer any more stay \(2 earlier versions, /);
  assert.match(dry.out, /site-workspace: .*, from 2026-11-15 .*; no readable SKILL\.md, so ftown cannot bring it back/);
  assert.match(dry.out, /Nothing was deleted \(--dry-run\)\.$/);
  assert.deepEqual(await Promise.all([old(), young(), gone(), folder()]), [true, true, true, true]);
  const silent = await run(ask, ['--older-than-30-days']);
  assert.deepEqual([silent.status, silent.err], [1, 'Nothing was deleted. Look at the plan, then use --yes.']);
  assert.match(silent.out, /This cannot be undone: ftown keeps no other copy\.$/);
  const questions: string[] = [];
  assert.equal((await run(ask, ['--older-than-30-days'], async question => { questions.push(question); return false; })).status, 1);
  assert.match(questions[0], /^Delete 1 earlier version, .* for good\?$/);
  assert.equal(await old(), true);
  const done = await run(ask, ['--older-than-30-days'], async () => true);
  assert.deepEqual([done.status, /Deleted: 1 earlier version, /.test(done.out)], [0, true]);
  assert.deepEqual(await Promise.all([old(), young(), gone(), folder()]), [false, true, true, true]);
  // The time of the plan goes back with the yes.
  assert.equal((requests.at(-1) as [string, SkillChangeRequest])[1].before, NOW - 30 * DAY);
  const nothing = await run(ask, ['--older-than-30-days', '--yes']);
  assert.equal(nothing.status, 0);
  assert.match(nothing.out, /^Nothing that may go is older than 30 days\./);
  assert.match(nothing.out, /--all would delete 1 earlier version, /);
  assert.match((await run(ask, ['--all', '--last', 'nobody', '--yes'])).err, /There is no last copy of nobody to delete\. Nothing was deleted/);
  assert.equal(await gone(), true);
  const json = JSON.parse((await run(ask, ['--all', '--last', 'gone', '--yes', '--json', '--on', 'studio'])).out);
  assert.deepEqual([json.done, json.goes.count], [true, 2]);
  assert.equal((requests.at(-1) as [string, { bridge: string }])[1].bridge, 'studio');
  assert.deepEqual(await Promise.all([young(), gone(), folder()]), [false, false, true]);
  assert.equal((await run(ask, ['--all', '--last-copies', '--yes'])).status, 0);
  assert.equal(await folder(), false);
});

test('without a choice nothing is asked or deleted, and a skill called clean can still be listed', async t => {
  const { unit, ask, requests } = await computer(t);
  await unit('clean', 3);
  for (const [args, text] of [[[], /Say what goes: --older-than-30-days, --keep-newest/], [['--all', '--keep-newest'], /Use one of/], [['pdf', '--all'], /Expected no name/], [['--all', '--force'], /Unknown option --force/], [['--last'], /--last needs a value/], [['--all', '--dry-run=1'], /Unknown option/]] as Array<[string[], RegExp]>) {
    const result = await run(ask, args);
    assert.equal(result.status, 1);
    assert.match(result.err, text);
  }
  assert.deepEqual(requests, []);
  const out: string[] = [];
  assert.equal(await runSkills(['backups', '--', 'clean'], { ask, name: 'laptop', cwd: '/work', out: text => out.push(text), err: text => out.push(text) }), 0);
  assert.match(out.join('\n'), /^Earlier versions of clean, newest first:/);
});

test('a computer with an older ftown, or one that allows no changes, is named', async () => {
  const old = await run(async () => ({ status: 400, body: { error: 'Invalid skills request' } }), ['--all', '--on', 'studio']);
  assert.match(old.err, /studio cannot clean up yet: its ftown is older than 0\.30\.138\. Update it first/);
  assert.match((await run(async () => ({ status: 403, body: { error: 'permission_denied' } }), ['--all', '--on', 'studio'])).err, /studio does not accept this/);
});
