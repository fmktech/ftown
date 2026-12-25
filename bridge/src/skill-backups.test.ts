import assert from 'node:assert/strict';
import { mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { skillChangeRequest } from './skill-sharing.js';
import { network, skill } from './skill-sync-network.test.js';
import { skillBackupsSchema, skillDiffSchema } from './skills-protocol.js';

type Computer = Awaited<ReturnType<typeof network>>['A'];
const versions = async (computer: Computer, name = 'pdf') => skillBackupsSchema.parse(await computer.ask({ action: 'backups', name }));
const folder = '.ftown/skill-backups/pdf';

test('earlier versions are listed newest first, with what replaced them and where that came from', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  assert.deepEqual(await versions(A), { bridgeId: 'A', name: 'pdf', skills: [], versions: [], more: 0 });
  await A.share('all');
  await rounds();
  for (const body of ['two', 'three']) { await B.edit(body); await rounds(); }
  const list = (await versions(A)).versions;
  // The folder that the first share replaced, then what each edit of B replaced.
  assert.deepEqual(list.map(({ action, by, files, current }) => [action, by, files, current]), [['share', 'B', 1, false], ['share', 'B', 1, false], ['share', undefined, 1, false]]);
  assert.ok(list.every(({ at }, index) => !index || at <= list[index - 1].at));
  assert.match(list[0].path, /^~\/\.ftown\/skill-backups\/pdf\/[^/]+\/shared$/);
  const diff = skillDiffSchema.parse(await A.ask({ action: 'diff', name: 'pdf', from: list[0].path }));
  assert.match(diff.comparisons[0].files[0].text!, /-three\n.*\+two/s);
});

test('an earlier version is used again on every computer, and the replaced one is kept in turn', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  await B.edit('two');
  await rounds();
  const [{ path }] = (await versions(A)).versions;
  await A.share(undefined, { from: path });
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), (await A.states()).B], ['one', 'one', 'same']);
  const list = (await versions(A)).versions;
  assert.equal(list[0].by, undefined);
  // What has the same files as the one in use is marked.
  assert.deepEqual(list.map(version => version.current), [false, true, true]);
  await A.share(undefined, { from: list[0].path });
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
  await A.share(undefined, { from: newest.path });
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
  for (const from of ['~/elsewhere', `~/${folder}/2026-01-02T00-00-00Z-0000000c/shared`, '~/.ftown/skill-backups/other/2026-01-01T00-00-00Z-0000000a/shared', `~/${folder}/../../../elsewhere`])
    await assert.rejects(A.ask({ action: 'diff', name: 'pdf', from }) as Promise<unknown>, /is not an earlier version of pdf/, from);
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
  for (const good of [{ action: 'backups', name: '' }, { action: 'backups', name: 'pdf' }, { action: 'diff', name: 'pdf', from: '~/x' }]) assert.deepEqual(skillChangeRequest(good), good);
  for (const bad of [{ action: 'backups' }, { action: 'backups', name: 'pdf', from: '~/x' }, { action: 'backups', name: 'pdf', expect: 'a'.repeat(64) }, { action: 'backups', name: '', computers: 'all' }, { action: 'diff', name: 'pdf', from: '~/x', against: 'B' }, { action: 'unshare', name: 'pdf', from: '~/x' }])
    assert.throws(() => skillChangeRequest(bad), /Invalid/, JSON.stringify(bad));
});
