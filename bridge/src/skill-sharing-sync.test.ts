import assert from 'node:assert/strict';
import files, { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { journalPath } from './shared-skills-record.js';
import type { HarnessAccount } from './accounts.js';
import { unpackSkill } from './skill-package.js';
import { createSkillSharing, skillChangeRequest, type SharingOptions, type Taken } from './skill-sharing.js';
import type { SkillVersion } from './skill-sync-protocol.js';
import type { SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

const skill = (body: string) => `---\nname: pdf\ndescription: About pdf\n---\n${body}\n`;
const own = '.ftown/shared-skills/pdf';

/** Counters by computer: their keys also carry random letters. */
const counts = (version: Record<string, number>) => Object.fromEntries(Object.entries(version).map(([key, count]) => [key.slice(0, key.lastIndexOf('.')), count]));

async function computer(t: TestContext, id: string, more: Partial<SharingOptions> = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-take-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (path: string, content: string, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content); await chmod(join(home, path), mode); };
  await write('bin/claude', '#!/bin/sh\n', 0o755);
  const clock = { now: 1_000_000 };
  const options: SharingOptions = { bridgeId: id, home, env: { PATH: join(home, 'bin') }, accounts: [], systemFolders: false, now: () => clock.now, ...more };
  const sharing = createSkillSharing(options);
  const change = async (request: SkillChangeRequest) => {
    const plan = await sharing.request(request) as SkillChangeAnswer;
    return sharing.request({ ...request, expect: plan.digest }) as Promise<SkillChangeAnswer>;
  };
  const version = async (edits: 'settled' | 'now' | 'look' | 'held' = 'look') => (await sharing.sync.current(edits)).skills.find(item => item.name === 'pdf')!;
  /** What an exchange does with the version of another computer. */
  const take = async (other: { id: string; sharing: typeof sharing; version(): Promise<SkillVersion> }): Promise<Taken | 'fetched'> => {
    const theirs = await other.version();
    const first = await sharing.sync.take(other.id, theirs, null);
    if (first !== 'files') return first;
    const second = await sharing.sync.take(other.id, theirs, await unpackSkill(await other.sharing.sync.pack('pdf', theirs.hash, id), join(home, 'incoming', randomUUID(), 'pdf'), theirs));
    return second === 'done' ? 'fetched' : second;
  };
  const read = (path = `${own}/SKILL.md`) => readFile(join(home, path), 'utf8').then(text => text.replace(/^---[^]*---\n/, '').trim(), () => null);
  const record = async () => JSON.parse(await readFile(join(home, '.ftown/shared-skills.json'), 'utf8'));
  return { id, home, write, clock, options, sharing, change, version, take, read, record, edit: (body: string) => write(`${own}/SKILL.md`, skill(body)) };
}
async function pair(t: TestContext, more: Partial<SharingOptions> = {}) {
  const a = await computer(t, 'A'), b = await computer(t, 'B', more);
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.write('.claude/skills/pdf/run.sh', 'echo');
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  assert.equal(await b.take(a), 'fetched');
  return { a, b };
}

test('an edit counts when it rested; dates, permissions and .DS_Store never count', async t => {
  const { b } = await pair(t);
  const before = await b.version();
  await utimes(join(b.home, own, 'run.sh'), 1, 1);
  await chmod(join(b.home, own, 'run.sh'), 0o600);
  await b.write(`${own}/.DS_Store`, 'x');
  assert.deepEqual(await b.version('now'), before);

  await b.edit('two');
  assert.deepEqual((await b.sharing.sync.current()).problems.map(problem => problem.kind), ['editing']);
  b.clock.now += 26_000;
  await b.edit('two and more');
  assert.deepEqual(await b.version('settled'), before, 'it changed again, so it rests anew');
  b.clock.now += 26_000;
  assert.deepEqual(await b.version('look'), before, 'a list only looks');
  const after = await b.version('settled');
  assert.deepEqual([counts(after.version), after.by, after.at], [{ A: 1, B: 1 }, 'B', b.clock.now]);
});

test('a version that only turns a file into a program arrives, and does not come back as an edit', async t => {
  const { a, b } = await pair(t);
  await chmod(join(a.home, own, 'run.sh'), 0o755);
  const sent = await a.version('now');
  assert.deepEqual(counts(sent.version), { A: 2 });
  assert.equal(await b.take(a), 'fetched');
  assert.equal((await lstat(join(b.home, own, 'run.sh'))).mode & 0o100, 0o100);
  assert.deepEqual(await b.version('now'), sent);
  assert.deepEqual([...await b.sharing.sync.details()], [['pdf', { brought: ['run.sh'], links: ['~/.claude/skills/pdf'] }]]);
});

test('a newer version never replaces an edit that was not looked at, also not one made while it is put in place', async t => {
  let during: (() => Promise<void>) | undefined;
  const { a, b } = await pair(t, { checkpoint: async step => { if (step === 'switching') { const run = during; during = undefined; await run?.(); } } });
  await a.edit('two');
  await a.version('now');
  await b.edit('mine');
  assert.equal((await b.take(a) as { kind: string }).kind, 'editing');
  assert.equal(await b.read(), 'mine');
  await b.edit('one');
  during = () => b.edit('mine again');
  await assert.rejects(b.take(a), /changed by someone else meanwhile. Everything was put back/);
  assert.equal(await b.read(), 'mine again');
  assert.deepEqual(counts((await b.record()).sync.pdf.version), { A: 1 });
});

test('what stays on a computer survives an update: .git, a link the user took away and a copy the user made', async t => {
  const { a, b } = await pair(t);
  await b.write(`${own}/.git/config`, 'mine');
  await unlink(join(b.home, '.claude/skills/pdf'));
  await b.write('.agents/skills/pdf/SKILL.md', skill('its own copy')).catch(() => undefined);
  await a.edit('two');
  await a.version('now');
  assert.equal(await b.take(a), 'fetched');
  assert.deepEqual([await b.read(), await b.read(`${own}/.git/config`)], ['two', 'mine']);
  await assert.rejects(lstat(join(b.home, '.claude/skills/pdf')), /ENOENT/);
});

test('an equal copy is taken over without fetching, and a skill that is only shared here counts as the user\'s own', async t => {
  const a = await computer(t, 'A'), b = await computer(t, 'B'), c = await computer(t, 'C');
  for (const one of [a, b]) await one.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await b.write('.claude/skills/pdf/.git/config', 'mine');
  await c.write('.claude/skills/pdf/SKILL.md', skill('other'));
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await c.change({ action: 'share', name: 'pdf' });
  assert.equal(await b.take(a), 'done');
  assert.equal(await b.read(`${own}/.git/config`), 'mine');
  assert.equal((await readdir(join(b.home, '.ftown/skill-backups/pdf'))).length, 1);
  assert.equal((await c.take(a) as { kind: string }).kind, 'different');
  assert.equal(await c.read(), 'other');
});

test('choices travel; harnesses and accounts that are not here are no error', async t => {
  const accounts: HarnessAccount[] = [{ id: 'work', harness: 'claude', configDir: join(await realpath(tmpdir()), `ftown-work-${randomUUID()}`) }];
  t.after(() => rm(accounts[0].configDir!, { recursive: true, force: true }));
  const a = await computer(t, 'A', { accounts }), b = await computer(t, 'B');
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.change({ action: 'share', name: 'pdf', computers: ['B'], harnesses: ['claude'], accounts: ['default', 'work'] });
  assert.deepEqual((await a.version()).computers, ['A', 'B']);
  assert.equal(await b.take(a), 'fetched');
  assert.equal(await b.read('.claude/skills/pdf/SKILL.md'), 'one');
  // Off the list again: B keeps a copy of its own and syncs no more.
  await a.change({ action: 'share', name: 'pdf', computers: 'here' });
  assert.equal(await b.take(a), 'done');
  assert.equal((await lstat(join(b.home, '.claude/skills/pdf'))).isDirectory(), true);
  assert.equal((await b.version()).state, 'out');
});

test('the end everywhere: unshare leaves every computer its copy, also one with an edit', async t => {
  const { a, b } = await pair(t);
  await b.edit('mine');
  await b.version('now');
  await a.change({ action: 'unshare', name: 'pdf', everywhere: true });
  assert.equal(await b.take(a), 'done');
  assert.deepEqual([await b.read('.claude/skills/pdf/SKILL.md'), await a.read('.claude/skills/pdf/SKILL.md'), await b.read()], ['mine', 'one', null]);
  await a.take(b);
  assert.deepEqual(await a.version(), await b.version());
});

test('an older ftown that ended the sharing meanwhile only took this computer out', async t => {
  const { a, b } = await pair(t);
  const record = await b.record();
  record.removed.pdf = { hash: record.skills.pdf.hash, at: 1, by: 'B' };
  delete record.skills.pdf;
  await writeFile(join(b.home, '.ftown/shared-skills.json'), JSON.stringify(record));
  assert.equal((await b.version()).state, 'left');
  assert.equal(await b.take(a), 'nothing');
  assert.equal(await a.sharing.sync.take('B', await b.version(), null), 'nothing');
});

test('a bad edit from another computer is taken back with a version from the backup, everywhere', async t => {
  const { a, b } = await pair(t);
  await a.edit('bad');
  await a.version('now');
  await b.take(a);
  const [folder] = await readdir(join(b.home, '.ftown/skill-backups/pdf'));
  const done = await b.change({ action: 'share', name: 'pdf', from: `~/.ftown/skill-backups/pdf/${folder}/shared` });
  assert.deepEqual([done.done, done.sync!.computers], [true, 'all']);
  assert.equal(await a.take(b), 'fetched');
  assert.deepEqual([await a.read(), await b.read()], ['one', 'one']);
});

test('files that never travel do not stop a skill, however many there are', async t => {
  const { a, b } = await pair(t);
  for (let index = 0; index < 2_100; index++) await a.write(`${own}/node_modules/m${index}.js`, '');
  await a.edit('two');
  assert.deepEqual(counts((await a.version('now')).version), { A: 2 });
  assert.equal(await b.take(a), 'fetched');
  assert.deepEqual((await readdir(join(b.home, own))).sort(), ['SKILL.md', 'run.sh']);
  await b.edit('three');
  await b.version('now');
  assert.equal(await a.take(b), 'fetched');
  assert.deepEqual([await a.read(), (await readdir(join(a.home, own, 'node_modules'))).length], ['three', 2_100]);
});

test('a password file added later stops the skill here and is never sent', async t => {
  const { a, b } = await pair(t);
  await a.write(`${own}/.env`, 'KEY=1');
  const { skills, problems } = await a.sharing.sync.current('now');
  assert.deepEqual(counts(skills[0].version), { A: 1 });
  assert.match(problems[0].text, /\.env may hold passwords/);
  await assert.rejects(a.sharing.sync.pack('pdf', skills[0].hash, 'B'), /\.env/);
  assert.equal(await b.take(a), 'nothing');
});

test('a plan for other computers than the ones that were shown is refused', async t => {
  const { a } = await pair(t);
  const expectRefused = async (shown: SkillChangeRequest, sent: SkillChangeRequest) => {
    const { digest } = await a.sharing.request(shown) as SkillChangeAnswer;
    await assert.rejects(a.sharing.request({ ...sent, expect: digest }), /Something changed since this was shown/, JSON.stringify([shown, sent]));
  };
  const share = { action: 'share', name: 'pdf' } as const, remove = { action: 'remove', name: 'pdf' } as const, unshare = { action: 'unshare', name: 'pdf' } as const;
  await expectRefused({ ...share, computers: ['B', 'C'] }, { ...share, computers: ['B'] });
  await expectRefused({ ...share, computers: 'here' }, { ...share, computers: ['B'] });
  for (const end of [remove, unshare]) { await expectRefused(end, { ...end, everywhere: true }); await expectRefused({ ...end, everywhere: true }, end); }
  await a.change(unshare);
  await expectRefused(share, { ...share, computers: 'all' });
  await expectRefused({ ...share, computers: 'all' }, share);
});

test('a version fits into the record, with room for later changes', async t => {
  const { a, b } = await pair(t);
  const theirs = await a.version();
  const many = Object.fromEntries(Array.from({ length: 999 }, (_, index) => [`X${index}.a`, 1]));
  for (const version of [{ ...theirs.version, 'X.a': 1e12 }, { ...theirs.version, ...many }]) {
    const taken = await b.sharing.sync.take('A', { ...theirs, version }, null) as { kind: string; text: string };
    assert.deepEqual([taken.kind, /more changes/.test(taken.text)], ['refused', true]);
  }
  await b.edit('two');
  assert.deepEqual(counts((await b.version('now')).version), { A: 1, B: 1 });
  assert.equal(await a.take(b), 'fetched');
});

test('requests about computers are checked', () => {
  for (const good of [{ computers: ['Studio'] }, { pick: 'here' }, { pick: 'Studio' }, { pick: 'here', from: '~/x' }]) assert.deepEqual(skillChangeRequest({ action: 'share', name: 'pdf', ...good }), { action: 'share', name: 'pdf', ...good });
  for (const bad of [{ action: 'share', computers: [] }, { action: 'share', computers: 'some' }, { action: 'share', everywhere: true }, { action: 'remove', everywhere: false }, { action: 'remove', computers: 'all' },
    { action: 'share', pick: 'Studio', from: '~/x' }, { action: 'share', pick: 'Studio', computers: 'all' }, { action: 'share', pick: 'Studio', harnesses: 'all' }, { action: 'share', pick: 'here', move: true }, { action: 'share', from: '~/x', backup: 'x/shared' }, { action: 'share', pick: 'here', backup: 'x/shared' }, { action: 'unshare', pick: 'here' }, { action: 'diff', everywhere: true }, { action: 'share', against: 'B' }]) assert.throws(() => skillChangeRequest({ name: 'pdf', ...bad }), /Invalid/, JSON.stringify(bad));
});

/** B is held where its old folder of pdf is aside and the new one is not there yet. `rests`: an edit of another skill there has rested and is not counted yet. */
async function switching(t: TestContext, rests = false, at = 'aside') {
  let reached!: () => void, go!: () => void, armed = false;
  const aside = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { go = resolve; });
  const { a, b } = await pair(t, { checkpoint: async step => { if (armed && step === at) { reached(); await gate; } } });
  t.after(() => go());
  const other = '.ftown/shared-skills/aaa/SKILL.md', text = (body: string) => `---\nname: aaa\ndescription: About aaa\n---\n${body}\n`;
  if (rests) {
    await b.write('.claude/skills/aaa/SKILL.md', text('one'));
    await b.change({ action: 'share', name: 'aaa', computers: 'all' });
    await b.write(other, text('two'));
    await b.sharing.sync.current();
    b.clock.now += 60_000;
  }
  await a.edit('two');
  await a.version('now');
  armed = true;
  const taken = b.take(a);
  await aside;
  return { b, go: async () => { go(); assert.equal(await taken, 'fetched'); } };
}
const kinds = ({ problems }: { problems: Array<{ name: string; kind: string }> }) => problems.map(({ name, kind }) => `${name} ${kind}`);
test('a page or a change by the user that looks while ftown switches a skill waits for the end of that; a clean-up, which holds the lock, does not', async t => {
  const { b, go } = await switching(t);
  assert.deepEqual(kinds(await b.sharing.sync.current('held')), ['pdf refused']);
  const looked = b.sharing.sync.current('look');
  await go();
  assert.deepEqual(kinds(await looked), []);
});
for (const how of ['settled', 'look'] as const) test(`the new files are there and the record is not written yet: that is no edit (${how})`, async t => {
  const { b, go } = await switching(t, false, 'switched');
  assert.deepEqual(kinds(await b.sharing.sync.current('held')), ['pdf editing']);
  const looked = b.sharing.sync.current(how);
  await go();
  assert.deepEqual(kinds(await looked), []);
});
test('a folder that goes while a page reads it is no error', async t => {
  const { b } = await pair(t), folder = join(b.home, own), real = files.readdir;
  let armed = true;
  const mock = t.mock.method(files, 'readdir', async (...args: Parameters<typeof real>) => {
    if (!armed || String(args[0]) !== folder) return real(...args);
    armed = false;
    await rename(folder, `${folder}-aside`);
    try { return await real(...args); } finally { await rename(`${folder}-aside`, folder); }
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(kinds(await b.sharing.sync.current('look')), []);
  assert.equal(armed, false);
});
test('an edit that has rested counts at once, also when another skill is switched in that moment', async t => {
  const { b, go } = await switching(t, true);
  const looked = b.sharing.sync.current();
  await go();
  assert.deepEqual(kinds(await looked), []);
  assert.deepEqual(counts((await looked).skills.find(({ name }) => name === 'aaa')!.version), { B: 2 });
});
test('a change that was undone right after the look: the folder is there again, so it is not gone', async t => {
  const { b } = await pair(t), folder = join(b.home, own), real = files.lstat;
  let armed = true;
  const mock = t.mock.method(files, 'lstat', async (...args: Parameters<typeof real>) => {
    if (!armed || String(args[0]) !== folder) return real(...args);
    armed = false;
    await rename(folder, `${folder}-aside`);
    try { return await real(...args); } finally { await rename(`${folder}-aside`, folder); }
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(kinds(await b.sharing.sync.current()), []);
  assert.equal(armed, false);
});
test('a copy that is really gone is told, whoever asks', async t => {
  const { b } = await pair(t);
  await rename(join(b.home, own), join(b.home, 'elsewhere'));
  for (const how of ['settled', 'now', 'look', 'held'] as const) assert.match((await b.sharing.sync.current(how)).problems[0].text!, /^Its shared copy is gone/);
});
test('a page does not fail when somebody else holds the lock for long: it tells what is there', async t => {
  const { b } = await pair(t, { lockMs: 50 });
  await b.edit('mine');
  await b.write(journalPath(''), '{}');
  const db = new DatabaseSync(join(b.home, '.ftown/shared-skills.lock'));
  db.exec('BEGIN EXCLUSIVE');
  t.after(() => db.close());
  assert.deepEqual(kinds(await b.sharing.sync.current('look')), ['pdf editing']);
  await assert.rejects(b.sharing.sync.current(), /Another change of shared skills is running/);
});
test('a skill that is refused while ftown switches it is looked at again after that, too', async t => {
  const { b } = await pair(t), outside = join(b.home, own, 'outside');
  await files.symlink('/etc', outside);
  await b.write(journalPath(''), '{}');
  // The first look is over when it asks whether a change is under way. The link goes then, as with the end of a switch.
  const real = files.lstat;
  let asked = false;
  const mock = t.mock.method(files, 'lstat', async (...args: Parameters<typeof real>) => { if (String(args[0]) === journalPath(b.home) && !asked) { asked = true; await rm(outside); } return real(...args); });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(kinds(await b.sharing.sync.current('look')), []);
});
