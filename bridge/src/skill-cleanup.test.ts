import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { planCleanup } from './skill-cleanup.js';
import { createSkillSharing, skillChangeRequest } from './skill-sharing.js';
import { network, skill } from './skill-sync-network.test.js';
import { skillBackupsSchema, skillCleanSchema, type SkillChangeRequest, type SkillCleanAnswer } from './skills-protocol.js';

const NOW = Date.UTC(2026, 11, 26, 12), DAY = 24 * 60 * 60 * 1000;
const stamp = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-');
const md = (name: string, body: string) => skill(body).replace('name: pdf', `name: ${name}`);
const exists = (path: string) => lstat(path).then(() => true, () => false);

/** One computer with a backup folder that a test fills by hand. */
async function computer(t: TestContext, options: { step?: (step: string) => void | Promise<void>; freeMs?: number } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skill-clean-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (path: string, content: string, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content, { mode }); };
  await write('bin/claude', '#!/bin/sh\n', 0o755);
  const hooks = { step: options.step };
  const sharing = createSkillSharing({ bridgeId: 'A', home, env: { PATH: join(home, 'bin') }, accounts: [], systemFolders: false, now: () => NOW, freeMs: options.freeMs ?? 60_000, checkpoint: step => hooks.step?.(step) });
  let made = 0;
  /** A backup of `name` from so many days ago; returns its path in the home folder. */
  const unit = async (name: string, days: number, files: Record<string, string> = { 'shared/SKILL.md': md(name, `${days}`) }, note: Record<string, unknown> | null = {}) => {
    const at = NOW - days * DAY, path = `.ftown/skill-backups/${name}/${stamp(at)}-${(++made).toString(16).padStart(8, '0')}`;
    await mkdir(join(home, path), { recursive: true });
    if (note) await write(`${path}/backup.json`, JSON.stringify({ version: 1, action: 'remove', name, at, own: true, places: [], ...note }));
    for (const [file, content] of Object.entries(files)) await write(`${path}/${file}`, content);
    return path;
  };
  const clean = async (request: Partial<SkillChangeRequest>, asked: () => Promise<ReadonlySet<string> | null> = async () => new Set()) => {
    const answer = skillCleanSchema.parse(JSON.parse(JSON.stringify(await sharing.clean(skillChangeRequest({ action: 'clean', name: '', what: 'all', ...request }), asked))));
    const stays = answer.lastKept.bytes + answer.kept.reduce((bytes, part) => bytes + part.bytes, 0);
    assert.equal(answer.goes.bytes + stays + answer.rest.bytes + answer.other, answer.total, 'the parts add up to the total');
    assert.equal(answer.skills.reduce((bytes, part) => bytes + part.bytes, answer.more.bytes), answer.goes.bytes);
    return answer;
  };
  const yes = async (request: Partial<SkillChangeRequest>, plan?: SkillCleanAnswer, asked?: () => Promise<ReadonlySet<string> | null>) => { plan ??= await clean(request, asked); return clean({ ...request, ...(plan.before !== undefined && { before: plan.before }), expect: plan.digest }, asked); };
  const left = async (...paths: string[]) => Promise.all(paths.map(path => exists(join(home, path))));
  const page = async () => skillBackupsSchema.parse(await sharing.request({ action: 'backups', name: '' }));
  return { home, write, unit, clean, yes, left, sharing, hooks, page };
}
const reasons = (answer: SkillCleanAnswer) => answer.kept.map(({ reason, count }) => [reason, count]);
const cleaning = '.ftown/skill-backups/.cleaning';

test('older versions go, and the sizes of a plan add up to the total that the page shows', async t => {
  const { write, unit, clean, yes, left, page } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  const young = await unit('pdf', 2), old = await unit('pdf', 31, { '0-pdf/SKILL.md': md('pdf', 'x'), '0-pdf/.git/pack': 'g'.repeat(5_000), '1-pdf/SKILL.md': md('pdf', 'x') });
  await unit('site-workspace', 1, { '0-site-workspace/data.bin': 'd'.repeat(90_000) });
  await write('.ftown/skill-backups/notes.txt', 'mine');
  await write('.ftown/skill-backups/pdf/keep/SKILL.md', 'mine too');
  const plan = await clean({ what: 'older' });
  assert.equal(plan.total, (await page()).bytes);
  assert.deepEqual([plan.done, plan.before, plan.goes.count, plan.skills.map(({ name }) => name)], [false, NOW - 30 * DAY, 1, ['pdf']]);
  // The folder without SKILL.md has a name and a size, and ftown cannot bring it back.
  assert.deepEqual(plan.last.map(({ name, skill, chosen, bytes }) => [name, skill, chosen, bytes > 90_000]), [['site-workspace', false, false, true]]);
  assert.deepEqual(plan.other, 'mine'.length + 'mine too'.length);
  assert.deepEqual([plan.choices.older.count, plan.choices.previous.count, plan.choices.all.count], [1, 1, 2]);
  assert.deepEqual(await left(young, old), [true, true]);
  const done = await yes({ what: 'older' }, plan);
  assert.deepEqual([done.done, done.failed, done.freeing], [true, undefined, undefined]);
  assert.deepEqual(await left(young, old, cleaning, '.ftown/skill-backups/notes.txt', '.ftown/skill-backups/pdf/keep/SKILL.md', '.claude/skills/pdf/SKILL.md'), [true, false, false, true, true, true]);
  assert.equal((await page()).bytes, plan.total - plan.goes.bytes);
});

test('a plan is carried out as it was shown, or not at all', async t => {
  const { home, write, unit, clean, left } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  const one = await unit('pdf', 40), two = await unit('pdf', 50);
  const changes: Array<() => Promise<unknown>> = [
    () => unit('pdf', 60), () => write(`${two}/shared/more.txt`, 'x'), () => write(`${two}/shared/more.txt`, 'xy'),
    () => rm(join(home, two), { recursive: true }), () => chmod(join(home, one, 'shared/SKILL.md'), 0o600),
  ];
  for (const change of changes) {
    const plan = await clean({});
    await change();
    await assert.rejects(clean({ expect: plan.digest }), /changed since you looked\. Nothing was deleted/);
    assert.deepEqual(await left(one, cleaning), [true, false]);
  }
  // What only becomes 30 days old in between is not part of it: the time of the plan counts.
  const plan = await clean({ what: 'older' });
  await unit('pdf', 30 - 1 / 24);
  assert.equal((await clean({ what: 'older', before: plan.before })).digest, plan.digest);
  await assert.rejects(clean({ what: 'older', before: NOW + 1 }), /still to come/);
});

test('all but the newest version: the newest one that can be read stays, whatever lies above it', async t => {
  const { home, write, unit, yes, left } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  const links = await unit('pdf', 1, {}), unreadable = await unit('pdf', 2), good = await unit('pdf', 3), old = await unit('pdf', 4), older = await unit('pdf', 5);
  await chmod(join(home, unreadable, 'shared/SKILL.md'), 0);
  const done = await yes({ what: 'previous' });
  assert.deepEqual([done.goes.count, reasons(done)], [2, [['newest', 3]]]);
  assert.deepEqual(await left(links, unreadable, good, old, older), [true, true, true, false, false]);
});

test('two changes in one second: the time in the note says which one is newer', async t => {
  const { write, unit, yes, left } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  const at = NOW - 3 * DAY;
  // By name the second would be the newer one.
  const newer = await unit('pdf', 3, undefined, { at: at + 900 }), older = await unit('pdf', 3, undefined, { at: at + 100 });
  await yes({ what: 'previous' });
  assert.deepEqual(await left(newer, older), [true, false]);
});

test('the last copy of a deleted skill goes only when it is ticked', async t => {
  const { home, unit, clean, yes, left } = await computer(t);
  const a1 = await unit('gone-a', 1), a2 = await unit('gone-a', 90), b = await unit('gone-b', 1), unreadable = await unit('gone-c', 1), c = await unit('gone-c', 2), undone = await unit('gone-d', 90, { 'edited/SKILL.md': md('gone-d', 'e') }, null);
  await chmod(join(home, unreadable, 'shared/SKILL.md'), 0);
  const plan = await clean({});
  assert.deepEqual(plan.last.map(({ name, count, skill, undone, chosen }) => [name, count, skill, undone, chosen]).sort(), [['gone-a', 1, true, undefined, false], ['gone-b', 1, true, undefined, false], ['gone-c', 2, true, undefined, false], ['gone-d', 1, true, true, false]]);
  assert.deepEqual([plan.goes.count, plan.lastTotal.count, plan.lastKept.count], [1, 5, 5]);
  assert.ok(plan.last[0].at);
  await yes({});
  assert.deepEqual(await left(a1, a2, b, unreadable, c, undone), [true, false, true, true, true, true]);
  // A tick counts for this skill alone, and for every version of it, whatever its age.
  const a3 = await unit('gone-a', 3);
  const done = await yes({ what: 'older', last: ['gone-a'] });
  assert.deepEqual(done.last.filter(({ chosen }) => chosen).map(({ name }) => name), ['gone-a']);
  assert.deepEqual(await left(a1, a3, b, unreadable, c, undone), [false, false, true, true, true, true]);
  await yes({ what: 'older', last: 'all' });
  assert.deepEqual(await left(b, unreadable, c, undone), [false, false, false, false]);
});

test('a broken link is no copy: the version in the backup is still the last one', async t => {
  const { home, unit, clean } = await computer(t);
  await unit('pdf', 40);
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await symlink('/nowhere/pdf', join(home, '.claude/skills/pdf'));
  assert.deepEqual((await clean({})).last.map(({ name }) => name), ['pdf']);
});

test('a version that a skill here is a link into stays, also when everything is ticked', async t => {
  const { home, unit, clean, yes, left } = await computer(t);
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  const version = await unit('pdf', 40), whole = await unit('docx', 40, { 'SKILL.md': md('docx', 'x'), 'shared/SKILL.md': md('docx', 'x') }), other = await unit('notes', 40), free = await unit('free', 40);
  await symlink(join(home, version, 'shared'), join(home, '.claude/skills/pdf'));
  await symlink(join(home, whole), join(home, '.claude/skills/docx'));
  await symlink(join(home, other, 'shared'), join(home, '.claude/skills/another-name'));
  const plan = await clean({ last: 'all' });
  assert.deepEqual([plan.goes.count, reasons(plan)], [1, [['linked', 3]]]);
  assert.deepEqual(plan.kept[0].skills.map(({ name, path }) => [name, path]).sort(), [['docx', '~/.claude/skills/docx'], ['notes', '~/.claude/skills/another-name'], ['pdf', '~/.claude/skills/pdf']]);
  // Not ticked, it is said to be a last copy nowhere, because it stays anyway.
  assert.deepEqual((await clean({})).last.map(({ name }) => name), ['free']);
  await yes({ last: 'all' });
  assert.deepEqual(await left(version, whole, other, free), [true, true, true, false]);
  assert.match(await readFile(join(home, '.claude/skills/pdf/SKILL.md'), 'utf8'), /name: pdf/);
});

test('nothing outside is touched through a link, wherever it lies', async t => {
  const { home, write, unit, yes, left, clean } = await computer(t);
  await write('outside/SKILL.md', md('pdf', 'mine'));
  await mkdir(join(home, 'outside/closed'), { mode: 0o555 });
  const mode = async () => [(await stat(join(home, 'outside'))).mode & 0o777, (await stat(join(home, 'outside/closed'))).mode & 0o777];
  const before = await mode();
  const kept = await unit('pdf', 40, { 'shared/SKILL.md': md('pdf', 'x'), 'shared/deep/file': 'x' });
  await symlink(join(home, 'outside'), join(home, kept, 'shared/link'));
  await symlink(join(home, 'outside'), join(home, kept, 'shared/deep/link'));
  await symlink(join(home, 'outside'), join(home, '.ftown/skill-backups/docx'));
  await symlink(join(home, 'outside'), join(home, `.ftown/skill-backups/pdf/${stamp(NOW - 50 * DAY)}-0000ffff`));
  for (const path of ['shared/deep', 'shared', '']) await chmod(join(home, kept, path), 0o555);
  const done = await yes({ last: 'all' });
  assert.deepEqual([done.goes.count, done.failed], [1, undefined]);
  assert.deepEqual(await left(kept, cleaning, 'outside/SKILL.md', '.ftown/skill-backups/docx'), [false, false, true, true]);
  assert.deepEqual(await mode(), before);
  // The folder of the clean-up itself is a link, with a name in it that ftown could have made.
  await write('outside/01234567-89ab-cdef-0123-456789abcdef/file', 'mine');
  await symlink(join(home, 'outside'), join(home, cleaning));
  const next = await unit('pdf', 41);
  await assert.rejects(yes({ last: 'all' }), /\.cleaning is not a folder of its own/);
  await rm(join(home, next), { recursive: true });
  assert.equal((await yes({ last: 'all' })).rest.count, 0);
  assert.equal(await readFile(join(home, 'outside/01234567-89ab-cdef-0123-456789abcdef/file'), 'utf8'), 'mine');
  // The whole backup folder is one.
  await rm(join(home, '.ftown/skill-backups'), { recursive: true });
  await write(`outside/pdf/${stamp(NOW - 50 * DAY)}-0000fffe/shared/SKILL.md`, md('pdf', 'mine'));
  await symlink(join(home, 'outside'), join(home, '.ftown/skill-backups'));
  assert.deepEqual([(await clean({ last: 'all' })).goes.count, (await yes({ last: 'all' })).goes.count], [0, 0]);
  assert.ok(await exists(join(home, `outside/pdf/${stamp(NOW - 50 * DAY)}-0000fffe/shared/SKILL.md`)));
});

test('only what a clean-up put there is taken from its folder', async t => {
  const { write, yes, clean, left } = await computer(t);
  await write(`${cleaning}/mine/file`, 'mine');
  await write(`${cleaning}/01234567-89ab-cdef-0123-456789abcdef/file`, 'left');
  const plan = await clean({});
  assert.deepEqual([plan.rest, plan.other], [{ count: 1, bytes: 4 }, 4]);
  await yes({});
  assert.deepEqual(await left(`${cleaning}/mine/file`, `${cleaning}/01234567-89ab-cdef-0123-456789abcdef`), [true, false]);
});

test('a clean-up that is interrupted anywhere leaves whole versions or none, and the next one takes the rest', async t => {
  for (const step of ['clean-moving', 'clean-moved', 'clean-deleting']) for (const nth of [1, 2]) {
    const { home, unit, clean, yes, hooks } = await computer(t);
    const units = [await unit('one', 40), await unit('two', 41), await unit('three', 42)];
    const whole = await Promise.all(units.map(async path => (await readdir(join(home, path), { recursive: true })).sort()));
    let count = 0;
    hooks.step = at => { if (at === step && ++count === nth) throw new Error('stopped'); };
    // A failure of the deleting alone is part of the answer: nobody sees these versions any more.
    await yes({ last: 'all' }).then(({ failed }) => assert.equal(failed?.length, 1), (error: Error) => assert.match(error.message, /stopped/));
    assert.equal(count, nth);
    for (const [index, path] of units.entries()) if (await exists(join(home, path))) assert.deepEqual((await readdir(join(home, path), { recursive: true })).sort(), whole[index]);
    hooks.step = undefined;
    const plan = await clean({ last: 'all' });
    assert.equal(plan.goes.count + plan.rest.count > 0, true);
    await yes({ last: 'all' }, plan);
    assert.deepEqual((await readdir(join(home, '.ftown/skill-backups'))), [], `${step} ${nth}`);
  }
});

test('another clean-up may remove the empty folder that both use, at any moment between two versions', async t => {
  const { home, unit, yes, left, hooks } = await computer(t);
  const units = [await unit('one', 40), await unit('two', 41)];
  let removed = 0;
  // The first version is out and deleted by the other one, which then takes the empty folder away.
  hooks.step = async step => { if (step === 'clean-moving') { await rm(join(home, cleaning), { recursive: true }); removed++; } };
  const done = await yes({ last: 'all' });
  assert.deepEqual([done.done, done.goes.count, done.failed, removed], [true, 2, undefined, 2]);
  assert.deepEqual(await left(...units, cleaning), [false, false, false]);
});

test('a link in other letters than the folder on the disk counts too', async t => {
  const { home, unit } = await computer(t);
  const used = await unit('pdf', 40);
  await unit('notes', 40);
  const root = join(home, '.ftown/skill-backups');
  for (const real of [join(home, used, 'shared'), join(home, used), join(root, 'pdf')].map(path => root + path.slice(root.length).toUpperCase())) {
    const { answer } = await planCleanup('A', home, { what: 'all', last: 'all' }, { root, changes: new Set(), questions: new Set(), places: [{ real, path: '~/x' }], isHere: () => false }, NOW);
    assert.deepEqual([answer.skills.map(({ name }) => name), reasons(answer)], [['notes'], [['linked', 1]]], real);
  }
});

test('a real link in other letters, on a disk that does not tell them apart', async t => {
  const { home, unit, clean, yes, left } = await computer(t);
  const used = await unit('pdf', 50), newest = await unit('pdf', 40);
  if (!await exists(join(home, '.FTOWN'))) return t.skip('this disk tells upper from lower case');
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  const link = join(home, '.claude/skills/pdf');
  await symlink(join(home, used, 'shared').replace('/pdf/', '/PDF/'), link);
  t.diagnostic(`realpath gives ${(await realpath(link)).slice(home.length)}`);
  // Only the backup has the skill: the link does not make it one that is here, so its last copy stays too.
  const plan = await clean({});
  assert.deepEqual([plan.goes.count, reasons(plan), plan.lastKept.bytes > 0], [0, [['linked', 1]], true]);
  await yes({ last: 'all' });
  assert.deepEqual(await left(used, newest), [true, false]);
});

test('two spellings of one name are one skill, in one folder or in two', async t => {
  const { unit, clean, yes, left } = await computer(t);
  const old = await unit('Docx', 50), young = await unit('docx', 40);
  const plan = await clean({});
  assert.deepEqual([plan.goes.count, plan.last.length, plan.lastTotal.count], [1, 1, 1]);
  await yes({});
  assert.deepEqual(await left(old, young), [false, true]);
  assert.equal((await yes({ last: ['DOCX'] })).goes.count, 1);
  assert.deepEqual(await left(old, young), [false, false]);
});

test('a link to a folder above the versions keeps them all', async t => {
  const { home, write, unit, clean } = await computer(t);
  await unit('pdf', 50); await unit('pdf', 40);
  await write('.ftown/skill-backups/pdf/SKILL.md', md('pdf', 'by hand'));
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await symlink(join(home, '.ftown/skill-backups/pdf'), join(home, '.claude/skills/pdf'));
  const plan = await clean({ last: 'all' });
  assert.deepEqual([plan.goes.count, reasons(plan)], [0, [['linked', 2]]]);
});

test('a version with a file that cannot be read is not the newest one, also when the list ignores that file', async t => {
  const { home, write, unit, yes, left } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  const oldest = await unit('pdf', 60), older = await unit('pdf', 50), young = await unit('pdf', 40, { 'shared/SKILL.md': md('pdf', 'x'), 'shared/node_modules/a.js': 'x' });
  await chmod(join(home, young, 'shared/node_modules/a.js'), 0o000);
  await yes({ what: 'previous' });
  assert.deepEqual(await left(oldest, older, young), [false, true, true]);
});

test('the answer does not wait long for the deleting, and another change can run meanwhile', async t => {
  let go!: () => void;
  const waits = new Promise<void>(resolve => { go = resolve; });
  const { home, write, unit, yes, clean, sharing, left } = await computer(t, { freeMs: 1, step: step => step === 'clean-deleting' ? waits : undefined });
  const old = await unit('gone', 40);
  const done = await yes({ last: 'all' });
  assert.deepEqual([done.done, done.freeing, await left(old)], [true, true, [false]]);
  assert.equal((await clean({})).rest.count, 1);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  assert.equal(((await sharing.request({ action: 'share', name: 'pdf' })) as { done: boolean }).done, false);
  go();
  await sharing.clean({ action: 'clean', name: '', what: 'all', expect: (await clean({})).digest });
  while (await exists(join(home, cleaning))) await new Promise(resolve => setImmediate(resolve));
});

test('a real change: its new last version, an unfinished one and an undone one are not touched', async t => {
  const { home, write, sharing, unit, clean, left, hooks } = await computer(t);
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'one'));
  const make = async (request: SkillChangeRequest) => { const plan = await sharing.request(request) as { digest: string }; return sharing.request({ ...request, expect: plan.digest }) as Promise<{ done: boolean; backup: string | null }>; };
  // The plan of a clean-up that was made before a change does not fit after it.
  await unit('pdf', 40);
  const plan = await clean({});
  let during: Promise<unknown> | undefined;
  hooks.step = step => { if (step === 'switching') during ??= assert.rejects(clean({ expect: plan.digest }), /changed since you looked/); };
  const shared = await make({ action: 'share', name: 'pdf' });
  hooks.step = undefined;
  await during;
  assert.deepEqual(await left(shared.backup!.slice(2)), [true]);
  // A made change whose old folder waits for the backup, because it cannot be moved from its place: also a name in other
  // letters stays. Some disks, such as a Mac's, have one folder for both names.
  const waiting = await unit('Docx', 5), folder = waiting.split('/').at(-1)!;
  await write('locked/aside/SKILL.md', 'x');
  await chmod(join(home, 'locked'), 0o500);
  await write('.ftown/shared-skills/.unfinished-0a.json', JSON.stringify({ version: 1, id: '0a', action: 'remove', name: 'docx', at: NOW, hash: '', phase: 'switching', backup: join(home, '.ftown/skill-backups/docx', folder),
    steps: [{ path: join(home, 'x'), aside: join(home, 'locked/aside'), old: { backup: '0-docx' } }] }));
  const stays = await clean({ last: 'all' }).finally(() => chmod(join(home, 'locked'), 0o700));
  assert.deepEqual([stays.skills.map(({ name }) => name), stays.kept.map(({ reason }) => reason)], [['pdf'], ['change']]);
  assert.ok(stays.kept[0].skills.some(({ name }) => name === 'Docx'));
  assert.ok(await exists(join(home, 'locked/aside')), 'the change still waits');
  // Where an undone change put what was edited meanwhile, as long as the list points there.
  const undone = await unit('notes', 1, { 'edited/SKILL.md': md('notes', 'e') }, null), path = '.ftown/shared-skills.json', record = JSON.parse(await readFile(join(home, path), 'utf8'));
  await write(path, JSON.stringify({ ...record, recovered: { action: 'share', name: 'notes', result: 'undone', at: NOW, kept: join(home, undone) } }));
  assert.ok((await clean({ last: 'all' })).kept.find(({ reason }) => reason === 'change')!.skills.some(({ name }) => name === 'notes'));
});

test('a full disk: the backup of the change that waits for room stays, and the rest can go', async t => {
  const { home, write, unit, clean, yes, hooks, left, sharing } = await computer(t);
  const needed = await unit('pdf', 1), other = await unit('gone', 40);
  await write('.ftown/shared-skills/.pending.json', JSON.stringify({ version: 1, id: 'x', action: 'share', name: 'pdf', at: NOW, hash: '', phase: 'switching', backup: join(home, needed), steps: [{ path: join(home, 'a'), aside: join(home, 'b') }] }));
  hooks.step = step => { if (step === 'undoing') throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
  await assert.rejects(sharing.request({ action: 'share', name: 'pdf' }), /The disk is full/);
  assert.deepEqual(reasons(await clean({ last: 'all' })), [['change', 1]]);
  await yes({ last: 'all' });
  assert.deepEqual(await left(needed, other), [true, false]);
  // Any other reason is looked at first.
  hooks.step = step => { if (step === 'undoing') throw new Error('strange'); };
  await assert.rejects(clean({ last: 'all' }), /strange/);
});

test('versions of a skill with an open question stay, and all synced ones when nobody can say', async t => {
  const { A, B, rounds, away } = await network(t, 'A', 'B', 'C');
  const clean = async (more: Partial<SkillChangeRequest> = {}) => skillCleanSchema.parse(await A.ask({ action: 'clean', name: '', what: 'all', last: 'all', ...more }));
  await A.share('all');
  await rounds();
  assert.deepEqual(reasons(await clean()), []);
  away.add('B');
  await A.edit('from A'); await B.edit('from B');
  await A.now(); await B.now();
  away.delete('B');
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  const plan = await clean();
  assert.deepEqual([plan.goes.count, reasons(plan).map(([reason]) => reason)], [0, ['question']]);
  assert.ok(plan.kept[0].count >= 1);
  await A.pick('here'); await rounds();
  assert.deepEqual(reasons(await clean()), []);
  assert.ok((await clean()).goes.count > 0);
  // What was heard cannot be read, or is gone although a skill is synced.
  const folder = join(A.home, '.ftown/skill-sync'), [file] = (await readdir(folder)).filter(name => name.startsWith('computers-'));
  for (const damage of [() => writeFile(join(folder, file), '{"version":1,'), () => rm(join(folder, file))]) {
    away.add('B').add('C');
    await A.restart(damage);
    assert.deepEqual([(await clean()).goes.count, reasons(await clean()).map(([reason]) => reason)], [0, ['question']]);
  }
  // The file of another bridge with this home cannot be read, while this one knows all it heard.
  away.clear();
  await rounds();
  assert.deepEqual(reasons(await clean()), []);
  await writeFile(join(folder, `computers-${'0'.repeat(16)}.json`), '{"version":1,');
  assert.deepEqual([(await clean()).goes.count, reasons(await clean()).map(([reason]) => reason)], [0, ['question']]);
});

test('the open questions are read without waiting for a round that waits for the lock', async t => {
  const { A, hooks, rounds } = await network(t, 'A', 'B');
  await A.share('all'); await rounds();
  await A.edit('two');
  let round: Promise<unknown> | undefined, ended = false;
  const order: boolean[] = [];
  hooks.questions = async (_id: string, when: 'before' | 'after') => {
    if (when === 'after') { order.push(ended); return; }
    // The round looks at the edit, and has to wait for the lock of the clean-up to write it down.
    const looks = new Promise<void>(resolve => { hooks.looking = () => resolve(); });
    round = A.now().finally(() => { ended = true; });
    await looks;
  };
  await A.ask({ action: 'clean', name: '', what: 'all' });
  assert.deepEqual(order, [false]);
  await round;
  assert.equal(await A.shared(), 'two');
});

test('a skill that is here only as a link into its backup, or cannot be read, still has a last copy', async t => {
  const { home, write, unit, clean } = await computer(t);
  const last = (answer: SkillCleanAnswer) => answer.last.map(({ name }) => name);
  const old = await unit('pdf', 50), young = await unit('pdf', 40);
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await symlink(join(home, old, 'shared'), join(home, '.claude/skills/pdf'));
  const linked = await clean({});
  assert.deepEqual([linked.goes.count, last(linked), reasons(linked)], [0, ['pdf'], [['linked', 1]]]);
  await rm(join(home, '.claude/skills/pdf'));
  await write('.claude/skills/pdf/SKILL.md', md('pdf', 'now'));
  assert.deepEqual([(await clean({})).goes.count, last(await clean({}))], [2, []]);
  // Not all of its files can be read, so nobody knows whether it is whole.
  await write('.claude/skills/pdf/fill.py', 'x', 0o000);
  const unread = await clean({});
  assert.deepEqual([unread.goes.count, last(unread)], [1, ['pdf']]);
  assert.ok(await exists(join(home, young)));
});

test('a request is checked, and only a running bridge carries it out', async t => {
  const ok = { action: 'clean', name: '', what: 'all' };
  assert.deepEqual(skillChangeRequest({ ...ok, what: 'older', before: 5, last: ['pdf'], expect: 'a'.repeat(64) }), { ...ok, what: 'older', before: 5, last: ['pdf'], expect: 'a'.repeat(64) });
  for (const wrong of [{ name: 'pdf' }, { what: 'some' }, { what: undefined }, { before: 5 }, { what: 'older', before: -1 }, { what: 'older', before: 1.5 }, { last: 'pdf' }, { last: ['../x'] }, { last: ['.cleaning'] }, { last: [7] }, { from: '~/x' }, { backup: 'x' }, { everywhere: true }, { copies: ['~/x'] }, { computers: 'all' }, { harnesses: 'all' }, { back: true }, { expect: 'x' }, { more: 1 }])
    assert.throws(() => skillChangeRequest({ ...ok, ...wrong }), /Invalid skills request/, JSON.stringify(wrong));
  for (const field of [{ what: 'all' }, { before: 1 }, { last: 'all' }]) for (const action of ['share', 'remove', 'backups', 'diff']) assert.throws(() => skillChangeRequest({ action, name: 'pdf', ...field }), /Invalid skills request/);
  const { sharing } = await computer(t);
  await assert.rejects(sharing.request({ action: 'clean', name: '', what: 'all' }), /only by a running bridge/);
});

test('a folder without a readable SKILL.md is listed with its size', async t => {
  const { sharing, unit } = await computer(t);
  const path = await unit('site-workspace', 3, { '0-site-workspace/a.bin': 'x'.repeat(700) });
  const list = skillBackupsSchema.parse(await sharing.request({ action: 'backups', name: 'site-workspace' }));
  assert.deepEqual([list.versions, list.folders], [[], [{ path: `~/${path}/0-site-workspace`, at: NOW - 3 * DAY, bytes: 700 }]]);
});

test('a long list is cut to fit one answer, and what it leaves out is counted', async t => {
  const { unit, clean } = await computer(t);
  for (let index = 0; index < 350; index++) await unit(`${'ü'.repeat(90)}${index}`, 40, { 'shared/SKILL.md': 'x' });
  const plan = await clean({ last: 'all' });
  assert.ok(Buffer.byteLength(JSON.stringify(plan)) < 120_000);
  assert.deepEqual([plan.goes.count, plan.skills.length + plan.more.count, plan.lastTotal.count], [350, 350, 350]);
  assert.ok(plan.more.count > 0 && plan.last.length < 350);
});
