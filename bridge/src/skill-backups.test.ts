import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { skillChangeRequest } from './skill-sharing.js';
import { network, skill } from './skill-sync-network.test.js';
import { skillBackupsSchema, skillChangeSchema, skillDiffSchema, type SkillChangeAnswer } from './skills-protocol.js';

type Computer = Awaited<ReturnType<typeof network>>['A'];
const versions = async (computer: Computer, name = 'pdf') => skillBackupsSchema.parse(await computer.ask({ action: 'backups', name }));
const folder = '.ftown/skill-backups/pdf';

test('earlier versions are listed newest first, with what replaced them and where that came from', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  assert.deepEqual(await versions(A), { bridgeId: 'A', name: 'pdf', skills: [], bytes: 0, versions: [], more: 0 });
  await A.share('all');
  await rounds();
  for (const body of ['two', 'three']) { await B.edit(body); await rounds(); }
  const list = (await versions(A)).versions;
  // The folder that the first share replaced, then what each edit of B replaced.
  assert.deepEqual(list.map(({ action, by, files, current }) => [action, by, files, current]), [['share', 'B', 1, false], ['share', 'B', 1, false], ['share', undefined, 1, false]]);
  assert.ok(list.every(({ at }, index) => !index || at <= list[index - 1].at));
  assert.equal(list[0].path, `~/${folder}/${list[0].id}`);
  assert.match(list[0].path, /^~\/\.ftown\/skill-backups\/pdf\/[^/]+\/shared$/);
  const diff = skillDiffSchema.parse(await A.ask({ action: 'diff', name: 'pdf', backup: list[0].id }));
  assert.match(diff.comparisons[0].files[0].text!, /-three\n.*\+two/s);
});

test('an earlier version is used again on every computer, and the replaced one is kept in turn', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  await B.edit('two');
  await rounds();
  const [{ id }] = (await versions(A)).versions;
  await A.share(undefined, { backup: id });
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), (await A.states()).B], ['one', 'one', 'same']);
  const list = (await versions(A)).versions;
  assert.equal(list[0].by, undefined);
  // What has the same files as the one in use is marked.
  assert.deepEqual(list.map(version => version.current), [false, true, true]);
  await A.share(undefined, { backup: list[0].id });
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['two', 'two']);
});

test('a removed skill is among all names with a backup, and can be brought back', async t => {
  const { A } = await network(t, 'A');
  await A.share();
  await A.end('remove');
  const all = await versions(A, '');
  assert.deepEqual([all.versions, all.skills.map(({ name, count, here }) => [name, count, here])], [[], [['pdf', 2, false]]]);
  const [newest] = (await versions(A)).versions;
  assert.equal(newest.action, 'remove');
  await A.share(undefined, { backup: newest.id });
  assert.equal(await A.has(), 'one');
  assert.equal((await versions(A, '')).skills[0].here, true);
});

test('only backups of that skill are listed and compared: no link, no other folder, no broken list', async t => {
  const { A } = await network(t, 'A');
  await A.share();
  await A.write('elsewhere/SKILL.md', skill('private'));
  await A.write('.ftown/skill-backups/other/2026-01-01T00-00-00Z-0000000a/shared/SKILL.md', skill('other'));
  // Written by hand or damaged: shown by its date alone.
  await A.write(`${folder}/2026-01-01T00-00-00Z-0000000b/shared/SKILL.md`, skill('old'));
  await A.write(`${folder}/2026-01-01T00-00-00Z-0000000b/backup.json`, '{"action":7');
  await A.write(`${folder}/notes/shared/SKILL.md`, skill('not a backup'));
  await mkdir(join(A.home, folder, '2026-01-02T00-00-00Z-0000000c'), { recursive: true });
  await symlink(join(A.home, 'elsewhere'), join(A.home, folder, '2026-01-02T00-00-00Z-0000000c/shared'));
  const list = (await versions(A)).versions;
  assert.equal(list.length, 2);
  assert.deepEqual([list[1].at, list[1].action, list[1].by], [Date.UTC(2026, 0, 1), undefined, undefined]);
  for (const backup of ['2026-01-02T00-00-00Z-0000000c/shared', '../other/2026-01-01T00-00-00Z-0000000a/shared', 'notes/shared', '../../../elsewhere', join(A.home, 'elsewhere'), '2026-01-01T00-00-00Z-0000000b', '2026-01-01T00-00-00Z-0000000b/..', '2026-01-01T00-00-00Z-0000000b/gone'])
    for (const action of ['diff', 'share'] as const) await assert.rejects(A.ask({ action, name: 'pdf', backup }) as Promise<unknown>, /There is no such earlier version of pdf/, `${action} ${backup}`);
  await rm(join(A.home, '.ftown/skill-backups'), { recursive: true });
  await mkdir(join(A.home, '.ftown/skill-backups'));
  await symlink(join(A.home, 'elsewhere'), join(A.home, folder));
  assert.deepEqual((await versions(A)).versions, []);
  assert.deepEqual((await versions(A, '')).skills, []);
});

test('two changes in the same second are in the order they were made', async t => {
  const { A } = await network(t, 'A');
  const second = Date.UTC(2026, 0, 1);
  // The names alone would give another order.
  for (const [id, at, body] of [['0000000b', second + 100, 'first'], ['0000000a', second + 900, 'last'], ['0000000c', second + 500, 'middle']] as const) {
    await A.write(`${folder}/2026-01-01T00-00-00Z-${id}/shared/SKILL.md`, skill(body));
    await A.write(`${folder}/2026-01-01T00-00-00Z-${id}/backup.json`, JSON.stringify({ version: 1, action: 'share', name: 'pdf', at, places: [] }));
  }
  assert.deepEqual((await versions(A)).versions.map(({ path }) => path.split('/').at(-2)!.slice(-1)), ['a', 'c', 'b']);
});

test('a long list says how many more there are; the copies of one change with the same files are one version', async t => {
  const { A } = await network(t, 'A');
  await A.write('.agents/skills/pdf/SKILL.md', skill('one'));
  await A.share();
  assert.equal((await versions(A)).versions.length, 1);
  assert.equal((await readdir(join(A.home, folder, (await readdir(join(A.home, folder)))[0]))).length, 3);
  for (let index = 0; index < 60; index++) await A.write(`${folder}/2026-01-01T00-00-${String(index).padStart(2, '0')}Z-0000000a/shared/SKILL.md`, skill(String(index)));
  const { versions: list, more } = await versions(A);
  assert.deepEqual([list.length, more], [50, 11]);
});

test('a request for backups takes a name or none, and nothing else', () => {
  for (const good of [{ action: 'backups', name: '' }, { action: 'backups', name: 'pdf' }, { action: 'diff', name: 'pdf', backup: 'x/shared' }, { action: 'share', name: 'pdf', backup: 'x/shared', computers: 'all' }]) assert.deepEqual(skillChangeRequest(good), good);
  for (const bad of [{ action: 'backups' }, { action: 'backups', name: 'pdf', from: '~/x' }, { action: 'backups', name: 'pdf', expect: 'a'.repeat(64) }, { action: 'backups', name: '', computers: 'all' }, { action: 'diff', name: 'pdf', from: '~/x' }, { action: 'diff', name: 'pdf', backup: 'x', against: 'B' }, { action: 'share', name: 'pdf', backup: 'x', from: '~/x' }, { action: 'share', name: 'pdf', backup: 'x', pick: 'here' }, { action: 'share', name: 'pdf', backup: 7 }, { action: 'unshare', name: 'pdf', backup: 'x' }])
    assert.throws(() => skillChangeRequest(bad), /Invalid/, JSON.stringify(bad));
});

test('using an earlier version skips no question, and says which scripts come back', async t => {
  const { A, B, away, rounds } = await network(t, 'A', 'B');
  await A.write('.claude/skills/pdf/run.sh', '#!/bin/sh\n');
  await A.share('all');
  await rounds();
  await rm(join(A.home, '.ftown/shared-skills/pdf/run.sh'));
  await A.edit('two');
  await rounds();
  const [{ id }] = (await versions(B)).versions;
  // Both change it while they are apart.
  away.add('A');
  await A.edit('of A');
  await A.now();
  const plan = await B.ask({ action: 'share', name: 'pdf', backup: id }) as SkillChangeAnswer;
  assert.deepEqual([plan.brought, plan.sync?.computers], [['run.sh'], 'all']);
  await B.share(undefined, { backup: id });
  away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), (await A.states()).B, (await B.states()).A], ['of A', 'one', 'conflict', 'conflict']);
});

test('the plan names the files that go away', async t => {
  const { A } = await network(t, 'A');
  await A.share();
  await A.write('.ftown/shared-skills/pdf/docs/new.md', 'x');
  await A.write('.ftown/shared-skills/pdf/.git/config', 'x');
  await A.edit('two');
  const [{ id }] = (await versions(A)).versions;
  const plan = skillChangeSchema.parse(await A.ask({ action: 'share', name: 'pdf', backup: id }));
  assert.deepEqual([plan.gone, plan.brought], [['docs/new.md'], []]);
  // Nothing is replaced.
  assert.equal(skillChangeSchema.parse(await A.ask({ action: 'share', name: 'pdf' })).gone, undefined);
});

test('the same version has the same hash on every computer, and the size of all of them is known', async t => {
  const { A, B, C, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  await C.edit('two');
  await rounds();
  const [ofA, ofB] = await Promise.all([A, B].map(async computer => (await versions(computer)).versions[0]));
  assert.equal(ofA.hash, ofB.hash);
  assert.equal(ofA.by, 'C');
  const all = await versions(A, '');
  assert.ok(all.bytes >= 2 * Buffer.byteLength(skill('one')), String(all.bytes));
});

const back = async (computer: Computer, text: string) => {
  for (const { id, path } of (await versions(computer)).versions) if ((await readFile(join(computer.home, path.slice(2), 'SKILL.md'), 'utf8')).includes(text)) return computer.share('all', { backup: id });
  assert.fail(`no earlier version with ${text}`);
};

// Choosing an earlier version is a decision, also when it is the one that was there before an edit nobody has heard of yet.
for (const how of ['after an edit', 'after an edit that was counted', 'after an end', 'after a removal'] as const) test(`going back to an earlier version is asked about when another computer changed the skill meanwhile: ${how}`, async t => {
  const { A, B, away, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  const removed = how === 'after a removal';
  if (removed) { await B.edit('two'); await rounds(); await A.end('remove', true); await rounds(); }
  if (how === 'after an end') { await A.end('unshare', true); await rounds(); }
  away.add('A');
  // The other one. A removed skill is brought back there too, in another version.
  if (removed) await back(B, 'two');
  else { await B.edit('three'); if (how === 'after an end') await B.share('all'); else await B.now(); await A.edit('four'); }
  if (how === 'after an edit that was counted') await A.now();
  await back(A, 'one');
  if (removed) { await A.edit('five'); await back(A, 'two'); await A.edit('six'); await back(A, 'one'); }
  away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['one', removed ? 'two' : 'three']);
  assert.ok(['conflict', 'here'].includes((await A.states()).B), JSON.stringify(await A.states()));
  await A.pick('here');
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['one', 'one']);
});

test('using the version that is there already is no edit: there is nothing to do', async t => {
  const { A, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  const plan = await A.plan({ action: 'share', computers: 'all', backup: (await versions(A)).versions[0].id });
  assert.deepEqual([plan.nothing, plan.steps], [true, []]);
});

for (const removed of [false, true]) test(`two computers that go back to the same version while apart are not asked${removed ? ', also when it was removed' : ''}`, async t => {
  const { A, B, away, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  // Each has a backup of version three in the end.
  await B.edit('two');
  await rounds();
  await A.edit('three');
  await rounds();
  await back(B, 'two');
  await rounds();
  if (removed) { await A.end('remove', true); await rounds(); }
  away.add('A');
  await back(A, 'three');
  await back(B, 'three');
  away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await A.states(), await B.states()], ['three', 'three', { B: 'same' }, { A: 'same' }]);
  // And the next edit goes on from there, without a question.
  await A.edit('four');
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await A.states()], ['four', 'four', { B: 'same' }]);
});

for (const shared of [true, false]) test(`before a yes the plan names what goes away, and what never travels stays: ${shared ? 'shared' : 'not shared any more'}`, async t => {
  const { A } = await network(t, 'A');
  const folder = shared ? '.ftown/shared-skills/pdf' : '.claude/skills/pdf';
  // The first version had a .git of its own then.
  await A.write('.claude/skills/pdf/.git/HEAD', 'old commit');
  await A.write('.claude/skills/pdf/.git/old', 'old');
  await A.share('here', { harnesses: ['claude'] });
  if (!shared) await A.end('unshare');
  await A.write(`${folder}/SKILL.md`, skill('two'));
  await A.write(`${folder}/notes/mine.md`, 'mine');
  await A.write(`${folder}/run.sh`, 'echo');
  await A.write(`${folder}/.git/HEAD`, 'new commit');
  await A.write(`${folder}/.git/refs/new`, 'new');
  await A.write(`${folder}/node_modules/x/index.js`, 'x');
  let id = '';
  for (const version of (await versions(A)).versions) if ((await readFile(join(A.home, version.path.slice(2), 'SKILL.md'), 'utf8')).includes('one')) id = version.id;
  const plan = await A.plan({ action: 'share', backup: id });
  assert.deepEqual([plan.gone, plan.nothing], [['notes/mine.md', 'run.sh'], false]);
  await A.share(undefined, { backup: id });
  const now = join(A.home, '.ftown/shared-skills/pdf');
  assert.equal(await A.has(), 'one');
  assert.deepEqual((await readdir(now)).sort(), ['.git', 'SKILL.md', 'node_modules']);
  assert.deepEqual((await readdir(join(now, '.git'))).sort(), ['HEAD', 'old', 'refs']);
  assert.equal(await readFile(join(now, '.git/HEAD'), 'utf8'), 'new commit');
  assert.equal(await readFile(join(now, 'node_modules/x/index.js'), 'utf8'), 'x');
  // The backup it came from is as it was.
  assert.deepEqual((await readdir(join(A.home, '.ftown/skill-backups/pdf', id, '.git'))).sort(), ['HEAD', 'old']);
  assert.equal(await readFile(join(A.home, '.ftown/skill-backups/pdf', id, '.git/HEAD'), 'utf8'), 'old commit');
});

test('a removed skill comes back as it was, with a word about each of its scripts', async t => {
  const { A } = await network(t, 'A');
  await A.write('.claude/skills/pdf/.git/HEAD', 'old commit');
  await A.write('.claude/skills/pdf/run.sh', 'echo');
  await A.share();
  await A.end('remove');
  const [{ id }] = (await versions(A)).versions;
  assert.deepEqual((await A.plan({ action: 'share', backup: id })).brought, ['run.sh']);
  await A.share(undefined, { backup: id });
  assert.equal(await readFile(join(A.home, '.ftown/shared-skills/pdf/.git/HEAD'), 'utf8'), 'old commit');
});

test('after sharing stopped, a version is in use only when every copy has its files', async t => {
  const { A, B, away, rounds } = await network(t, 'A', 'B');
  await A.write('bin/codex', '#!/bin/sh\n', 0o755);
  await A.share('all');
  await rounds();
  await A.end('unshare');
  await rounds();
  away.add('A');
  await B.edit('of B');
  await A.write('.claude/skills/pdf/SKILL.md', skill('of A'));
  const texts = async () => Promise.all(['.claude', '.agents'].map(async root => (await readFile(join(A.home, root, 'skills/pdf/SKILL.md'), 'utf8')).includes('one')));
  assert.deepEqual(await texts(), [false, true]);
  let id = '';
  const { versions: list } = await versions(A);
  for (const version of list) if ((await readFile(join(A.home, version.path.slice(2), 'SKILL.md'), 'utf8')).includes('one')) id = version.id;
  assert.deepEqual(list.map(version => version.current), list.map(() => false));
  await A.share('all', { backup: id });
  away.clear();
  await rounds();
  // Both sides are an edit: asked, and nothing replaced.
  assert.deepEqual([await A.has(), await B.has()], ['one', 'of B']);
  assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict']);
});

test('the plan says when more than one copy here has a .git: one stays, the others are only in the backup', async t => {
  const { A } = await network(t, 'A');
  await A.write('bin/codex', '#!/bin/sh\n', 0o755);
  await A.share('here');
  await A.end('unshare');
  for (const root of ['.claude', '.agents']) { await A.write(`${root}/skills/pdf/SKILL.md`, skill('two')); await A.write(`${root}/skills/pdf/.git/HEAD`, `of ${root}`); }
  await A.share('here');
  await A.write('.ftown/shared-skills/pdf/SKILL.md', skill('three'));
  await A.share();
  await A.end('unshare');
  await A.write('.claude/skills/pdf/.git/HEAD', 'of .claude'); await A.write('.agents/skills/pdf/.git/HEAD', 'of .agents');
  const [{ id }] = (await versions(A)).versions;
  const plan = await A.plan({ action: 'share', backup: id });
  const notes = plan.steps.filter(step => step.path.endsWith('/skills/pdf')).map(step => /\.git/.test(step.note ?? ''));
  assert.deepEqual(notes.sort(), [false, true]);
  await A.share(undefined, { backup: id });
  const kept = await readFile(join(A.home, '.ftown/shared-skills/pdf/.git/HEAD'), 'utf8');
  const other = plan.steps.find(step => /\.git/.test(step.note ?? ''))!.path;
  assert.equal(kept, other.includes('.claude') ? 'of .agents' : 'of .claude');
});
