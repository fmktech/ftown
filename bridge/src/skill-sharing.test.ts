import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HarnessAccount } from './accounts.js';
import { createSkillService, scanSkills } from './skill-inventory.js';
import { createSkillSharing, skillChangeRequest, type SharingOptions } from './skill-sharing.js';
import { copyTree, readTree } from './skill-tree.js';
import { skillDoneText } from './skills-matrix.js';
import { skillChangeSchema, skillDiffSchema, type SkillBackupsAnswer, type SkillChangeAnswer, type SkillChangeRequest, type SkillDiffAnswer } from './skills-protocol.js';

const matter = (name: string, body = 'body') => `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`;
const here = dirname(fileURLToPath(import.meta.url));
/** Makes one change and kills itself at the given checkpoint, as a power failure would. */
const crash = `import { createSkillSharing } from './skill-sharing.js';
const [home, path, request, stopAt] = process.argv.slice(1);
let count = 0;
const sharing = createSkillSharing({ bridgeId: 'bridge', home, env: { PATH: path }, accounts: [], systemFolders: false,
  checkpoint: () => { if (++count === Number(stopAt)) process.kill(process.pid, 'SIGKILL'); } });
const change = JSON.parse(request);
const plan = await sharing.request(change);
await sharing.request({ ...change, expect: plan.digest });
console.log('completed');`;

async function fixture(t: TestContext, programs = ['claude', 'codex']) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-share-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  const write = async (path: string, content: string, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content, { mode }); };
  for (const program of programs) await write(`bin/${program}`, '#!/bin/sh\n', 0o755);
  const options: SharingOptions = { bridgeId: 'bridge', home, env: { PATH: bin }, accounts: [], systemFolders: false };
  const ask = async (request: SkillChangeRequest, more: Partial<SharingOptions> = {}) => {
    const answer = await createSkillSharing({ ...options, ...more }).request(request);
    return (request.action === 'diff' ? skillDiffSchema : skillChangeSchema).parse(JSON.parse(JSON.stringify(answer))) as SkillChangeAnswer;
  };
  const run = async (request: SkillChangeRequest, more: Partial<SharingOptions> = {}) => {
    const plan = await ask(request, more);
    assert.equal(plan.done, false);
    return ask({ ...request, expect: plan.digest }, more);
  };
  /** Every file and link below the harness folders and ftown's own; what ftown keeps for itself is left out. */
  const state = async (folder = '') => {
    const found: Record<string, string> = {};
    const walk = async (path: string): Promise<void> => {
      for (const entry of await readdir(join(home, path), { withFileTypes: true })) {
        const name = path ? `${path}/${entry.name}` : entry.name;
        if (['bin', '.ftown/skill-backups', '.ftown/shared-skills.lock', '.ftown/shared-skills.json'].includes(name)) continue;
        if (entry.isSymbolicLink()) found[name] = `-> ${await readlink(join(home, name))}`;
        else if (entry.isDirectory()) await walk(name);
        else found[name] = await readFile(join(home, name), 'utf8');
      }
    };
    await walk(folder);
    return found;
  };
  const read = (path: string) => readFile(join(home, path), 'utf8');
  const record = async () => JSON.parse(await read('.ftown/shared-skills.json'));
  const scan = (accounts: HarnessAccount[] = []) => scanSkills({ ...options, accounts });
  const missing = (path: string) => lstat(join(home, path)).then(() => false, () => true);
  return { home, bin, write, ask, run, state, read, record, scan, missing, options };
}
const refused = (request: Promise<unknown>, pattern: RegExp) => assert.rejects(request, pattern);

test('share keeps one copy and links it for every harness and account; the plan changes nothing', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/pdf/scripts/run.sh', '#!/bin/sh\n', 0o755);
  const accounts: HarnessAccount[] = [{ id: 'work', harness: 'claude', configDir: join(f.home, '.claude-work') }];
  const before = await f.state();
  const plan = await f.ask({ action: 'share', name: 'pdf' }, { accounts });
  assert.deepEqual(await f.state(), before);
  assert.deepEqual(plan.files.map(file => [file.path, file.script]), [['SKILL.md', false], ['scripts/run.sh', true]]);
  assert.deepEqual(plan.steps, [
    { path: '~/.ftown/shared-skills/pdf', to: 'copy', was: 'nothing' }, { path: '~/.claude/skills/pdf', to: 'link', was: 'folder' },
    { path: '~/.claude-work/skills/pdf', to: 'link', was: 'nothing' }, { path: '~/.agents/skills/pdf', to: 'link', was: 'nothing' }]);

  const done = await f.ask({ action: 'share', name: 'pdf', expect: plan.digest }, { accounts });
  assert.equal(done.done, true);
  assert.deepEqual(await f.state(), {
    '.agents/skills/pdf': '-> ../../.ftown/shared-skills/pdf', '.claude-work/skills/pdf': '-> ../../.ftown/shared-skills/pdf', '.claude/skills/pdf': '-> ../../.ftown/shared-skills/pdf',
    '.ftown/shared-skills/pdf/SKILL.md': matter('pdf'), '.ftown/shared-skills/pdf/scripts/run.sh': '#!/bin/sh\n' });
  assert.equal((await lstat(join(f.home, '.ftown/shared-skills/pdf/scripts/run.sh'))).mode & 0o777, 0o755);
  assert.match(done.backup!, /^~\/\.ftown\/skill-backups\/pdf\//);
  const backup = done.backup!.slice(2);
  const [kept] = JSON.parse(await f.read(`${backup}/backup.json`)).places;
  assert.equal(kept.path, join(f.home, '.claude/skills/pdf'));
  assert.equal(await f.read(`${backup}/${kept.kept}/SKILL.md`), matter('pdf'));

  const inventory = await f.scan(accounts);
  assert.equal(inventory.skills.length, 1);
  assert.deepEqual(inventory.skills[0].shared, { harnesses: 'all', accounts: 'all', changed: [] });
  assert.equal(inventory.skills[0].source, 'user');
  assert.equal(inventory.interrupted, undefined);
  assert.equal((await f.ask({ action: 'share', name: 'pdf' }, { accounts })).nothing, true);
});

test('copies that differ change nothing until one is picked; the others go to the backup', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf', 'one'));
  await f.write('.agents/skills/pdf/SKILL.md', matter('pdf', 'two'));
  await f.write('.agents/skills/pdf/extra.txt', 'x');
  const before = await f.state();
  const plan = await f.run({ action: 'share', name: 'pdf' });
  assert.equal(plan.done, false);
  assert.deepEqual(plan.conflict.map(copy => copy.readers), [[{ harness: 'codex', accounts: ['default'] }], [{ harness: 'claude', accounts: ['default'] }]]);
  assert.deepEqual(plan.conflict.map(copy => [copy.paths, copy.files]), [[['~/.agents/skills/pdf'], 2], [['~/.claude/skills/pdf'], 1]]);
  assert.deepEqual(await f.state(), before);

  const diff = await f.ask({ action: 'diff', name: 'pdf' }) as unknown as SkillDiffAnswer;
  assert.deepEqual(diff.versions.map(version => version.letter), ['A', 'B']);
  assert.deepEqual(diff.comparisons[0].files.map(file => [file.path, file.status]), [['SKILL.md', 'changed'], ['extra.txt', 'removed']]);
  assert.match(diff.comparisons[0].files[0].text!, /^@@[^]*\n-two\n\+one$/m);

  const done = await f.run({ action: 'share', name: 'pdf', from: '~/.agents/skills/pdf' });
  assert.equal(done.done, true);
  assert.equal(await f.read('.claude/skills/pdf/SKILL.md'), matter('pdf', 'two'));
  const backup = done.backup!.slice(2);
  const places = JSON.parse(await f.read(`${backup}/backup.json`)).places as Array<{ path: string; kept: string }>;
  assert.equal(await f.read(`${backup}/${places.find(place => place.path.includes('.claude'))!.kept}/SKILL.md`), matter('pdf', 'one'));
});

test('what must not be shared is refused with the reason, and nothing changes', async t => {
  const f = await fixture(t);
  const skill = async (name: string) => f.write(`.claude/skills/${name}/SKILL.md`, matter(name));
  for (const name of ['env', 'out', 'big', 'many', 'taken']) await skill(name);
  await f.write('.claude/skills/env/conf/.env.local', 'KEY=1');
  await f.write('.claude/skills/env/.env.example', 'KEY=');
  await symlink('/etc/hosts', join(f.home, '.claude/skills/out/hosts'));
  await f.write('.claude/skills/big/data.bin', 'x'.repeat(21 * 1024 * 1024));
  for (let index = 0; index <= 2_000; index++) await f.write(`.claude/skills/many/${index}`, '');
  await f.write('.agents/skills/taken', 'a file');
  await f.write('.ftown/skills/ftown/SKILL.md', matter('ftown'));
  await f.write('dev/app/.claude/skills/deploy/SKILL.md', matter('deploy'));
  await f.write('.claude/skills/synced/x/cloud/SKILL.md', matter('cloud'));
  const before = await f.state();
  const share = (name: string, more = {}) => f.ask({ action: 'share', name, ...more });
  await refused(share('env'), /env cannot be shared: conf\/\.env\.local may hold passwords or keys/);
  await refused(share('out'), /hosts is a link to something outside the skill/);
  await refused(share('big'), /larger than 20 MB/);
  await refused(share('many'), /more than 2,000 files/);
  await refused(share('taken'), /~\/\.agents\/skills\/taken is something else with this name/);
  await refused(share('ftown'), /ftown is part of ftown/);
  await refused(share('cloud'), /comes from claude\.ai/);
  await refused(share('deploy', { from: '~/dev/app/.claude/skills/deploy' }), /belongs to a project/);
  await refused(share('absent'), /No skill named absent/);
  await refused(share('env', { from: '~/.claude/skills/out' }), /outside the skill/);
  await refused(share('../env'), /not a skill name/);
  await refused(f.ask({ action: 'unshare', name: 'env' }), /not shared/);
  assert.deepEqual(await f.state(), before);
});

test('chosen harnesses get their own folder; who else reads it is said; a new choice moves the links', async t => {
  const f = await fixture(t, ['claude', 'codex', 'cursor-agent']);
  await f.write('dev/pdf/SKILL.md', matter('pdf'));
  const from = '~/dev/pdf';
  await refused(f.ask({ action: 'share', name: 'pdf', from, harnesses: ['kimi-code'] }), /not known/);
  await refused(f.ask({ action: 'share', name: 'pdf', from, accounts: ['nobody'] }), /Unknown account/);
  const done = await f.run({ action: 'share', name: 'pdf', from, harnesses: ['claude'] });
  assert.deepEqual(done.alsoRead, ['cursor']);
  assert.equal(await f.missing('.agents/skills/pdf'), true);
  assert.equal(await f.read('dev/pdf/SKILL.md'), matter('pdf'), 'a folder given with --from stays');
  await f.run({ action: 'share', name: 'pdf', harnesses: ['codex'] });
  assert.equal(await f.missing('.claude/skills/pdf'), true);
  assert.equal(await readlink(join(f.home, '.codex/skills/pdf')), '../../.ftown/shared-skills/pdf');
  assert.deepEqual((await f.record()).skills.pdf.harnesses, ['codex']);
});

test('unshare gives every place its own copy; links the user changed are left', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/pdf/run.sh', '#!/bin/sh\n', 0o755);
  await f.run({ action: 'share', name: 'pdf' });
  await f.write('.ftown/shared-skills/pdf/SKILL.md', matter('pdf', 'edited'));
  await rm(join(f.home, '.agents/skills/pdf'));
  await f.write('.agents/skills/pdf/SKILL.md', matter('pdf', 'mine'));
  const done = await f.run({ action: 'unshare', name: 'pdf' });
  assert.deepEqual(done.left, [{ path: '~/.agents/skills/pdf', reason: 'it was changed since, so it is no longer a link of ftown' }]);
  assert.deepEqual(await f.state(), { '.agents/skills/pdf/SKILL.md': matter('pdf', 'mine'), '.claude/skills/pdf/SKILL.md': matter('pdf', 'edited'), '.claude/skills/pdf/run.sh': '#!/bin/sh\n' });
  assert.equal((await lstat(join(f.home, '.claude/skills/pdf/run.sh'))).mode & 0o777, 0o755);
  assert.deepEqual(await f.record().then(record => [record.skills, record.removed]), [{}, {}]);
});

test('remove takes only links of ftown, keeps a backup and records it; sharing again forgets the removal', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.run({ action: 'share', name: 'pdf' });
  const done = await f.run({ action: 'remove', name: 'pdf' });
  assert.deepEqual(await f.state(), {});
  assert.equal((await f.record()).removed.pdf.by, 'bridge');
  const backup = done.backup!.slice(2);
  assert.equal(await f.read(`${backup}/shared/SKILL.md`), matter('pdf'));
  await f.run({ action: 'share', name: 'pdf', from: `~/${backup}/shared` });
  assert.deepEqual((await f.record()).removed, {});
  assert.equal(await f.read('.claude/skills/pdf/SKILL.md'), matter('pdf'));
});

test('a change needs the plan it was shown, a readable record and a folder it may write to', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const plan = await f.ask({ action: 'share', name: 'pdf' });
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf', 'changed'));
  await refused(f.ask({ action: 'share', name: 'pdf', expect: plan.digest }), /Something changed since/);
  if (process.getuid?.() !== 0) {
    await mkdir(join(f.home, '.agents/skills'), { recursive: true });
    await chmod(join(f.home, '.agents/skills'), 0o555);
    const before = await f.state();
    await refused(f.ask({ action: 'share', name: 'pdf' }), /No permission to write to ~\/\.agents\/skills\. Nothing was changed/);
    assert.deepEqual(await f.state(), before);
    await chmod(join(f.home, '.agents/skills'), 0o755);
  }
  await f.write('.ftown/shared-skills.json', '{"version":2}');
  await refused(f.ask({ action: 'share', name: 'pdf' }), /written by a newer ftown/);
  await f.write('.ftown/shared-skills.json', '{');
  await refused(f.ask({ action: 'share', name: 'pdf' }));
  assert.equal((await f.scan()).sharedUnreadable, true);
  assert.equal(await f.read('.ftown/shared-skills.json'), '{');
});

test('a full disk at any point puts everything back', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf', 'one'));
  await f.write('.agents/skills/pdf/SKILL.md', matter('pdf', 'two'));
  const before = await f.state();
  const request = { action: 'share', name: 'pdf', from: '~/.claude/skills/pdf' } as const;
  let failures = 0;
  for (let stop = 1; ; stop++) {
    let count = 0;
    const checkpoint = (step: string) => { if (step !== 'undoing' && ++count === stop) throw Object.assign(new Error('write'), { code: 'ENOSPC' }); };
    const plan = await f.ask(request);
    const failure = await f.ask({ ...request, expect: plan.digest }, { checkpoint }).then(() => null, error => error as Error);
    if (!failure) break;
    failures++;
    assert.match(failure.message, /The disk is full\. Everything was put back/);
    assert.deepEqual(await f.state(), before, `stopped at ${stop}`);
    await refused(readdir(join(f.home, '.ftown/skill-backups/pdf')), /ENOENT/);
  }
  assert.ok(failures >= 10, String(failures));
});

test('an edit between the plan and the exchange is noticed and kept', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const edit = (path: string, content: string) => ({ checkpoint: async (step: string) => { if (step === 'switching') await f.write(path, content); } });
  await refused(f.run({ action: 'share', name: 'pdf' }, edit('.claude/skills/pdf/new.txt', 'late')), /~\/\.claude\/skills\/pdf was changed by someone else meanwhile\. Everything was put back/);
  assert.deepEqual(await f.state(), { '.claude/skills/pdf/SKILL.md': matter('pdf'), '.claude/skills/pdf/new.txt': 'late' });
  await f.run({ action: 'share', name: 'pdf' });
  const shared = await f.state();
  for (const action of ['unshare', 'remove'] as const) {
    await refused(f.run({ action, name: 'pdf' }, edit('.ftown/shared-skills/pdf/new.txt', action)), /shared-skills\/pdf was changed by someone else meanwhile\. Everything was put back/);
    assert.deepEqual(await f.state(), { ...shared, '.ftown/shared-skills/pdf/new.txt': action });
  }
});

test('a shared copy that is gone or damaged is reported and nothing is deleted; sharing again repairs it', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const { backup } = await f.run({ action: 'share', name: 'pdf' });
  await rm(join(f.home, '.ftown/shared-skills/pdf/SKILL.md'));
  await f.write('.ftown/shared-skills/pdf/rest.txt', 'rest');
  for (const [reason, change] of [[/damaged/, () => rm(join(f.home, '.ftown/shared-skills/pdf'), { recursive: true })], [/is gone/, async () => {}]] as const) {
    const before = await f.state();
    for (const action of ['unshare', 'remove'] as const) await refused(f.run({ action, name: 'pdf' }), reason);
    assert.deepEqual(await f.state(), before);
    await change();
  }
  const [kept] = JSON.parse(await f.read(`${backup!.slice(2)}/backup.json`)).places;
  assert.equal((await f.run({ action: 'share', name: 'pdf', from: `${backup}/${kept.kept}` })).done, true);
  assert.equal(await f.read('.agents/skills/pdf/SKILL.md'), matter('pdf'));
  assert.equal((await f.scan()).backups, '~/.ftown/skill-backups');
});

test('an undo that fails too is ended by the next change', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const before = await f.state();
  for (let stop = 1; stop <= 3; stop++) {
    let undone = 0;
    const checkpoint = (step: string) => { if (step === 'committed' || (step === 'undoing' && ++undone === stop)) throw new Error('disk gone'); if (step === 'switched' && ++switched === 3) throw new Error('disk gone'); };
    let switched = 0;
    await refused(f.run({ action: 'share', name: 'pdf' }, { checkpoint }), /Nothing is lost; the next skills change tries again/);
    assert.equal((await f.scan()).interrupted?.name, 'pdf');
    assert.deepEqual((await f.ask({ action: 'share', name: 'pdf' })).recovered, { action: 'share', name: 'pdf', result: 'undone' });
    assert.deepEqual(await f.state(), before);
  }
});

for (const action of ['share', 'unshare', 'remove'] as const) test(`killed at any point of ${action}: no content is lost, the list says so, the next change ends it`, { timeout: 180_000 }, async t => {
  for (let stop = 1, completed = false; !completed; stop++) {
    assert.ok(stop < 40);
    const f = await fixture(t);
    await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
    await f.write('.agents/skills/pdf/SKILL.md', matter('pdf'));
    await f.write('.claude/skills/other/SKILL.md', matter('other'));
    if (action !== 'share') await f.run({ action: 'share', name: 'pdf' });
    const before = await f.state();
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', crash, f.home, f.bin, JSON.stringify({ action, name: 'pdf' }), String(stop)], { encoding: 'utf8', cwd: here });
    completed = child.stdout.includes('completed');
    assert.ok(completed || child.signal === 'SIGKILL', child.stderr);
    const everything = await Promise.all((await readdir(f.home, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')));
    assert.ok(everything.includes(matter('pdf')), `lost at ${stop}`);
    assert.deepEqual(Object.keys(await f.state()).filter(path => /skills\/(.*\/)?\.ftown-/.test(path)), [], 'no harness sees what is being exchanged');
    const listed = await f.scan();
    const open = !await f.missing('.ftown/shared-skills/.pending.json');
    assert.equal(!!listed.interrupted, open);
    if (!completed && open) assert.deepEqual([listed.interrupted!.action, listed.interrupted!.name], [action, 'pdf']);
    if (stop % 2) {
      // The start of the bridge ends it, and changes nothing else: a harness installed since gets no links.
      await f.write('bin/agy', '#!/bin/sh\n', 0o755);
      const ended = await createSkillSharing(f.options).resume();
      assert.equal(ended === null, !open);
      if (open) assert.equal(`${action} pdf was ${(await f.scan()).recovered!.result}`, ended);
      assert.equal(await createSkillSharing(f.options).resume(), null);
    } else {
      // Any later change ends it, also one of another skill.
      const next = await f.ask({ action: 'share', name: 'other' });
      assert.equal(next.recovered?.name, open ? 'pdf' : undefined);
    }
    const after = await f.state();
    assert.deepEqual(Object.keys(after).filter(path => path.includes('.ftown-') || path.includes('.pending')), []);
    const committed = (await f.record().catch(() => null))?.skills.pdf !== undefined === (action === 'share');
    if (!committed) assert.deepEqual(after, before, `stopped at ${stop}`);
    else {
      const claude = f.read('.claude/skills/pdf/SKILL.md');
      if (action === 'remove') await refused(claude, /ENOENT/); else assert.equal(await claude, matter('pdf'));
      const [time] = await readdir(join(f.home, '.ftown/skill-backups/pdf'));
      assert.ok(time, 'a backup is kept');
    }
  }
});

test('two changes at the same time follow each other, also from the bridge and setup', async t => {
  const f = await fixture(t);
  for (const name of ['one', 'two', 'three']) await f.write(`.claude/skills/${name}/SKILL.md`, matter(name));
  await Promise.all(['one', 'two', 'three'].map(name => f.run({ action: 'share', name })));
  assert.deepEqual(Object.keys((await f.record()).skills).sort(), ['one', 'three', 'two']);
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const inside = new Promise<void>(resolve => { reached = resolve; });
  const first = f.run({ action: 'unshare', name: 'one' }, { checkpoint: step => { if (step === 'journal') { reached(); return held; } } });
  await inside;
  await refused(f.ask({ action: 'remove', name: 'two' }, { lockMs: 0 }), /Another change of shared skills is running/);
  release();
  assert.equal((await first).done, true);
});

test('a harness or account that comes later gets the skill at setup; what the user changed is left', async t => {
  const f = await fixture(t, ['claude']);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/own/SKILL.md', matter('own'));
  assert.deepEqual(await createSkillSharing(f.options).catchUp(), []);
  assert.equal(await f.missing('.ftown'), true, 'nothing shared, nothing written');
  await f.run({ action: 'share', name: 'pdf' });
  await f.run({ action: 'share', name: 'own', harnesses: ['claude'], accounts: ['default'] });
  assert.equal(await f.missing('.agents'), true);
  await f.write('bin/codex', '#!/bin/sh\n', 0o755);
  const accounts: HarnessAccount[] = [{ id: 'work', harness: 'claude', configDir: join(f.home, '.claude-work') }, { id: 'old', harness: 'claude', configDir: join(f.home, '.claude-old') }];
  await f.write('.claude-old/skills/pdf/SKILL.md', matter('pdf', 'another'));
  const setup = () => createSkillSharing({ ...f.options, accounts }).catchUp();
  const notes = (await setup()).join('\n');
  assert.match(notes, /pdf: ~\/\.claude-old\/skills\/pdf was left as it is: its content differs/);
  assert.equal(await readlink(join(f.home, '.agents/skills/pdf')), '../../.ftown/shared-skills/pdf');
  assert.equal(await readlink(join(f.home, '.claude-work/skills/pdf')), '../../.ftown/shared-skills/pdf');
  assert.equal(await f.missing('.claude-work/skills/own'), true);
  await rm(join(f.home, '.claude-work/skills/pdf'));
  assert.match((await setup()).join('\n'), /~\/\.claude-work\/skills\/pdf was left as it is: the link of ftown was removed/);
  assert.equal(await f.missing('.claude-work/skills/pdf'), true);
  assert.deepEqual((await f.scan(accounts)).skills.find(skill => skill.name === 'pdf' && skill.shared)!.shared!.changed, ['~/.claude-work/skills/pdf']);
});

test('a skills folder that is a link is followed once; skills behind a link inside it are only reported', async t => {
  const f = await fixture(t);
  await f.write('dotfiles/skills/pdf/SKILL.md', matter('pdf'));
  await mkdir(join(f.home, '.claude')); await mkdir(join(f.home, '.agents'));
  await symlink('../dotfiles/skills', join(f.home, '.claude/skills'));
  await symlink('../dotfiles/skills', join(f.home, '.agents/skills'));
  const done = await f.run({ action: 'share', name: 'pdf' });
  assert.equal(done.steps.length, 2);
  assert.equal(await f.read('.claude/skills/pdf/SKILL.md'), matter('pdf'));
  await f.write('repo/group/csv/SKILL.md', matter('csv'));
  await symlink(join(f.home, 'repo'), join(f.home, 'dotfiles/skills/repo'));
  await f.write('repo/tool/SKILL.md', matter('tool'));
  const plan = await f.run({ action: 'share', name: 'tool' });
  assert.match(plan.left[0].reason, /reached through a link you made/);
  assert.equal(await f.read('repo/tool/SKILL.md'), matter('tool'));
});

test('a request is checked before anything is read', () => {
  const digest = 'a'.repeat(64);
  assert.deepEqual(skillChangeRequest({ action: 'share', name: 'pdf', harnesses: ['claude'], accounts: 'all', expect: digest }), { action: 'share', name: 'pdf', harnesses: ['claude'], accounts: 'all', expect: digest });
  for (const bad of [null, [], {}, { action: 'list', name: 'x' }, { action: 'share', name: 1 }, { action: 'share', name: 'x', harnesses: [] }, { action: 'share', name: 'x', harnesses: ['../x'] },
    { action: 'share', name: 'x', from: 'a\0b' }, { action: 'share', name: 'x', expect: 'yes' }, { action: 'remove', name: 'x', from: '/x' }, { action: 'diff', name: 'x', expect: digest }, { action: 'share', name: 'x', all: true }])
    assert.throws(() => skillChangeRequest(bad), /Invalid skills request/);
});

test('a list asked for after a change is not answered by a scan that began before it', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let scans = 0;
  const service = createSkillService({ scan: async () => { const first = ++scans === 1; const found = await f.scan(); if (first) await held; return found; } });
  const before = service.page({});
  await createSkillSharing({ ...f.options, onChange: service.changed }).request({ action: 'share', name: 'pdf' }).then(plan =>
    createSkillSharing({ ...f.options, onChange: service.changed }).request({ action: 'share', name: 'pdf', expect: (plan as SkillChangeAnswer).digest }));
  const after = service.page({});
  release();
  assert.ok((await after).skills[0].shared);
  await before;
  assert.equal(scans, 2);
});

test('an edit made while a change is put back is kept and its place is named, also inside .git', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.run({ action: 'share', name: 'pdf' });
  const shared = await f.state();
  let placed = 0, edited = false;
  const failure = await f.run({ action: 'unshare', name: 'pdf' }, { checkpoint: async step => {
    if (step === 'switched' && ++placed === 2) throw new Error('stop');
    // Between the decision to move the new folder away and the move itself.
    if (step === 'moving' && !edited) { edited = true; await f.write('.agents/skills/pdf/late.txt', 'late'); await f.write('.claude/skills/pdf/late.txt', 'late'); }
  } }).then(() => assert.fail('must stop'), error => error as Error);
  const folder = /What was edited meanwhile is in ~\/(\S+)$/.exec(failure.message)?.[1];
  assert.ok(folder, failure.message);
  assert.deepEqual(await f.state(), shared);
  const kept = await readdir(join(f.home, folder), { recursive: true });
  assert.equal(kept.filter(path => path.endsWith('late.txt')).length, 2);

  // A commit after a crash, before the next start.
  placed = 0;
  await refused(f.run({ action: 'unshare', name: 'pdf' }, { checkpoint: step => { if ((step === 'switched' && ++placed === 2) || step === 'moving') throw new Error('stop'); } }), /Nothing is lost/);
  await f.write('.claude/skills/pdf/.git/commit', 'work');
  const ended = await createSkillSharing(f.options).resume();
  assert.match(ended!, /unshare pdf was undone; what was edited meanwhile is in ~\/\.ftown\/skill-backups\/pdf\//);
  assert.deepEqual(await f.state(), shared);
  const notice = (await f.scan()).recovered!;
  assert.equal((await readdir(join(f.home, notice.kept!.slice(2)), { recursive: true })).filter(path => path.endsWith('.git/commit')).length, 1);
});

test('the default account stays the standard folder in a session of another account', async t => {
  for (const [harness, variable] of [['claude', 'CLAUDE_CONFIG_DIR'], ['codex', 'CODEX_HOME']] as const) {
    const f = await fixture(t);
    await f.write('dev/pdf/SKILL.md', matter('pdf'));
    const accounts: HarnessAccount[] = [{ id: 'work', harness, configDir: join(f.home, 'work') }];
    await f.run({ action: 'share', name: 'pdf', from: '~/dev/pdf', harnesses: [harness], accounts: ['default'] }, { accounts });
    await symlink('work', join(f.home, 'alias')); await mkdir(join(f.home, 'work'));
    for (const dir of ['work', 'alias']) {
      const env = { ...f.options.env, [variable]: join(f.home, dir) };
      assert.deepEqual(await createSkillSharing({ ...f.options, env, accounts }).catchUp(), []);
      assert.equal(await f.missing('work/skills/pdf'), true);
      assert.equal(await f.missing(`.${harness}/skills/pdf`), false);
    }
  }
});

test('a link the user made to the shared copy becomes a copy too, or is named', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.grok/skills/keep.txt', '');
  const share = async () => {
    await f.run({ action: 'share', name: 'pdf' });
    await symlink('../../.ftown/shared-skills/pdf', join(f.home, '.grok/skills/mine'));
    await rm(join(f.home, '.agents/skills/pdf'), { recursive: true });
    await symlink(join(f.home, '.ftown/shared-skills/pdf'), join(f.home, '.agents/skills/pdf'));
  };
  await share();
  const done = await f.run({ action: 'unshare', name: 'pdf' });
  assert.deepEqual(done.left, []);
  assert.deepEqual(done.steps.filter(step => step.note).map(step => step.path).sort(), ['~/.agents/skills/pdf', '~/.grok/skills/mine']);
  for (const path of ['.claude/skills/pdf', '.agents/skills/pdf', '.grok/skills/mine']) {
    assert.equal((await lstat(join(f.home, path))).isDirectory(), true);
    assert.equal(await f.read(`${path}/SKILL.md`), matter('pdf'));
  }
  await rm(join(f.home, '.grok/skills/mine'), { recursive: true });
  await share();
  const removed = await f.run({ action: 'remove', name: 'pdf' });
  assert.deepEqual(removed.left.map(place => place.path).sort(), ['~/.agents/skills/pdf', '~/.grok/skills/mine']);
  assert.ok(removed.left.every(place => /points to nothing afterwards/.test(place.reason)));
});

test('the plan says when other content is replaced, why a link goes, and what remove leaves', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf', 'one'));
  await f.write('.agents/skills/pdf/SKILL.md', matter('pdf', 'two'));
  const plan = await f.ask({ action: 'share', name: 'pdf', from: '~/.claude/skills/pdf' });
  assert.deepEqual(plan.steps.map(step => [step.path, step.note]), [['~/.ftown/shared-skills/pdf', undefined], ['~/.agents/skills/pdf', 'its content is different'], ['~/.claude/skills/pdf', undefined]]);
  await f.run({ action: 'share', name: 'pdf', from: '~/.claude/skills/pdf' });
  await rm(join(f.home, 'bin/codex'));
  const gone = await f.ask({ action: 'share', name: 'pdf' });
  assert.equal(gone.nothing, true, 'a program that is only missing from PATH costs no link');
  assert.deepEqual(gone.left, [{ path: '~/.agents/skills/pdf', reason: 'no harness that reads this folder was found; the link stays' }]);
  await f.write('bin/codex', '#!/bin/sh\n', 0o755);
  const fewer = await f.ask({ action: 'share', name: 'pdf', harnesses: ['claude'] });
  assert.deepEqual(fewer.steps.map(step => [step.path, step.to, step.note]), [['~/.agents/skills/pdf', 'nothing', 'not chosen']]);
  await f.write('.grok/skills/pdf/SKILL.md', matter('pdf', 'three'));
  assert.deepEqual((await f.ask({ action: 'remove', name: 'pdf' })).left.map(place => place.path), ['~/.grok/skills/pdf']);
});

test('a backup that cannot be written stops no other change and is tried again', { skip: process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  for (const name of ['pdf', 'csv']) await f.write(`.claude/skills/${name}/SKILL.md`, matter(name));
  let folder = '';
  const done = await f.run({ action: 'share', name: 'pdf' }, { checkpoint: async step => {
    if (step !== 'committed') return;
    const parent = join(f.home, '.ftown/skill-backups/pdf');
    folder = join(parent, (await readdir(parent))[0]);
    await chmod(folder, 0o555);
  } });
  assert.deepEqual([done.done, done.unfinished], [true, true]);
  const listed = await f.scan();
  assert.equal(listed.interrupted, undefined);
  assert.match(listed.unfinished![0], /^~\/\.claude\/\.ftown-old-/);
  const other = await f.run({ action: 'share', name: 'csv' });
  assert.deepEqual([other.done, other.unfinished], [true, true]);
  await chmod(folder, 0o755);
  assert.equal((await f.ask({ action: 'share', name: 'csv' })).unfinished, undefined);
  assert.equal((await f.scan()).unfinished, undefined);
  assert.ok((await readdir(folder, { recursive: true })).some(path => path.endsWith('SKILL.md')));
});

test('names of object members and names that differ only in case are safe; leftovers of a kill are cleared', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/constructor/SKILL.md', matter('constructor'));
  await f.write('dev/PDF/SKILL.md', matter('PDF'));
  await refused(f.ask({ action: 'unshare', name: 'constructor' }), /constructor is not shared/);
  await refused(f.ask({ action: 'share', name: 'pdf', harnesses: ['constructor'] }), /Unknown harness/);
  await f.run({ action: 'share', name: 'constructor' });
  await f.run({ action: 'remove', name: 'constructor' });
  await f.run({ action: 'share', name: 'pdf' });
  await refused(f.ask({ action: 'share', name: 'PDF', from: '~/dev/PDF' }), /pdf is shared already/);
  await f.write('.ftown/shared-skills/.pending.json.1234.tmp', '{');
  await f.ask({ action: 'share', name: 'pdf' });
  assert.equal(await f.missing('.ftown/shared-skills/.pending.json.1234.tmp'), true);
});

test('a kill while the list of the backup is written leaves nothing behind and claims no edit', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const before = await f.state();
  const crash = { checkpoint: (step: string) => { if (step === 'switching' || step === 'undoing') throw new Error('stop'); } };
  await refused(f.run({ action: 'share', name: 'pdf' }, crash), /Nothing is lost/);
  const parent = join(f.home, '.ftown/skill-backups/pdf');
  const [folder] = await readdir(parent);
  await f.write(`.ftown/skill-backups/pdf/${folder}/backup.json.1234.tmp`, '{');
  assert.equal(await createSkillSharing(f.options).resume(), 'share pdf was undone');
  assert.equal((await f.scan()).recovered!.kept, undefined);
  await refused(readdir(parent), /ENOENT/);
  assert.deepEqual(await f.state(), before);
});

const kept = async (f: Awaited<ReturnType<typeof fixture>>, name = 'pdf') => (await createSkillSharing(f.options).request({ action: 'backups', name })) as SkillBackupsAnswer;

test('a skill that is not shared is deleted from every place, and comes back exactly there', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/pdf/scripts/run.sh', '#!/bin/sh\n', 0o755);
  await f.write('.claude/skills/pdf/.git/config', 'mine');
  await symlink('../../../notes.txt', join(f.home, '.claude/skills/pdf/notes'));
  await f.write('.codex/skills/pdf/SKILL.md', matter('pdf', 'another text'));
  await mkdir(join(f.home, '.agents/skills'), { recursive: true });
  await symlink('../../.claude/skills/pdf', join(f.home, '.agents/skills/pdf'));
  // Another skill in a folder of that name, and one beside it.
  await f.write('.cursor/skills/pdf/SKILL.md', matter('other'));
  await f.write('.claude/skills/env/SKILL.md', matter('env'));
  const before = await f.state();
  const plan = await f.ask({ action: 'remove', name: 'pdf' });
  assert.deepEqual(await f.state(), before, 'the plan changes nothing');
  assert.deepEqual(plan.steps, [{ path: '~/.agents/skills/pdf', to: 'nothing', was: 'link', note: 'it leads to ~/.claude/skills/pdf' },
    { path: '~/.claude/skills/pdf', to: 'nothing', was: 'folder' }, { path: '~/.codex/skills/pdf', to: 'nothing', was: 'folder' }]);
  assert.deepEqual(plan.copies, [{ path: '~/.agents/skills/pdf', link: '~/.claude/skills/pdf', chosen: true }, { path: '~/.claude/skills/pdf', chosen: true }, { path: '~/.codex/skills/pdf', chosen: true }]);
  const done = await f.ask({ action: 'remove', name: 'pdf', expect: plan.digest });
  assert.ok(done.done && done.backup);
  assert.deepEqual(await f.state(), Object.fromEntries(Object.entries(before).filter(([path]) => !path.includes('/pdf') || path.startsWith('.cursor'))));

  const { versions, links } = await kept(f);
  assert.deepEqual([versions.length, versions[0].places, links?.map(({ path, link }) => [path, link])],
    [2, ['~/.agents/skills/pdf', '~/.claude/skills/pdf', '~/.codex/skills/pdf'], [['~/.agents/skills/pdf', '~/.claude/skills/pdf']]]);
  const back = { action: 'share', name: 'pdf', backup: versions[0].id, back: true } as const;
  const shown = await f.ask(back);
  assert.deepEqual([shown.back, shown.steps.map(step => [step.path, step.to, step.note])], [true, [['~/.agents/skills/pdf', 'copy', 'a link to ~/.claude/skills/pdf'], ['~/.claude/skills/pdf', 'copy', undefined], ['~/.codex/skills/pdf', 'copy', undefined]]]);
  await f.run(back);
  assert.deepEqual(await f.state(), before);
  assert.equal((await lstat(join(f.home, '.claude/skills/pdf/scripts/run.sh'))).mode & 0o111, 0o111);
  assert.deepEqual((await f.record()).skills, {}, 'it is not shared');
  assert.equal((await kept(f)).versions.length, 2, 'the backup stays');
  await refused(f.ask(back), /~\/\.agents\/skills\/pdf is there again\. Nothing was changed/);
});

test('only the chosen places are deleted; a link to one of them is named', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.codex/skills/pdf/SKILL.md', matter('pdf'));
  await mkdir(join(f.home, '.agents/skills'), { recursive: true });
  await symlink(join(f.home, '.claude/skills/pdf'), join(f.home, '.agents/skills/pdf'));
  const request = { action: 'remove', name: 'pdf', copies: ['~/.claude/skills/pdf'] } as const;
  const plan = await f.ask({ ...request, copies: [...request.copies] });
  assert.deepEqual([plan.steps.map(step => step.path), plan.left, plan.copies?.map(copy => copy.chosen)], [['~/.claude/skills/pdf'],
    [{ path: '~/.agents/skills/pdf', reason: 'this link stays, but points to nothing afterwards' }, { path: '~/.codex/skills/pdf', reason: 'you did not choose it' }], [false, true, false]]);
  await f.run({ ...request, copies: [...request.copies] });
  assert.deepEqual([await f.missing('.claude/skills/pdf'), await f.missing('.codex/skills/pdf'), await f.missing('.agents/skills/pdf')], [true, false, false]);
  await refused(f.ask({ ...request, copies: [...request.copies] }), /pdf is not at ~\/\.claude\/skills\/pdf\. Nothing was changed/);
  // The link that leads nowhere now can be deleted like anything else.
  await f.run({ action: 'remove', name: 'pdf', copies: ['~/.agents/skills/pdf'] });
  assert.equal(await f.missing('.agents/skills/pdf'), true);
});

test('of a link only the link goes, and nothing outside the skills folder is touched', async t => {
  const f = await fixture(t);
  await f.write('dev/pdf/SKILL.md', matter('pdf'));
  await f.write('dev/pack/notes/SKILL.md', matter('notes'));
  await mkdir(join(f.home, '.claude/skills'), { recursive: true });
  await symlink('../../dev/pdf', join(f.home, '.claude/skills/pdf'));
  await symlink(join(f.home, 'dev/pack'), join(f.home, '.claude/skills/pack'));
  const plan = await f.ask({ action: 'remove', name: 'pdf' });
  assert.deepEqual(plan.steps, [{ path: '~/.claude/skills/pdf', to: 'nothing', was: 'link', note: '~/dev/pdf stays' }]);
  await f.run({ action: 'remove', name: 'pdf' });
  assert.deepEqual([await f.missing('.claude/skills/pdf'), await f.read('dev/pdf/SKILL.md')], [true, matter('pdf')]);
  const { versions, links } = await kept(f);
  assert.deepEqual([versions, links?.map(({ path, link }) => [path, link])], [[], [['~/.claude/skills/pdf', '~/dev/pdf']]]);
  await refused(f.ask({ action: 'remove', name: 'notes' }), /~\/\.claude\/skills\/pack\/notes is not deleted: it is in a folder that a link in the skills folder leads to/);
  assert.equal(await f.read('dev/pack/notes/SKILL.md'), matter('notes'));
});

test('what is not the user\'s own is not deleted, and the answer says where to do it', async t => {
  const f = await fixture(t);
  await f.write('.ftown/skills/ftown/SKILL.md', matter('ftown'));
  await mkdir(join(f.home, '.claude/skills'), { recursive: true });
  await symlink(join(f.home, '.ftown/skills/ftown'), join(f.home, '.claude/skills/ftown'));
  await f.write('dev/app/.claude/skills/deploy/SKILL.md', matter('deploy'));
  await f.write('.claude/skills/env/SKILL.md', matter('env'));
  const before = await f.state();
  await refused(f.ask({ action: 'remove', name: 'ftown' }), /ftown is part of ftown, which updates it\. Every setup puts it back/);
  await refused(f.ask({ action: 'remove', name: 'deploy' }), /No skill named deploy.*A skill of a project is a file of that project: delete it there/);
  await refused(f.ask({ action: 'remove', name: 'env', everywhere: true }), /not synced from here/);
  assert.deepEqual(await f.state(), before);
});

test('an edit after the plan, or while it is deleted, stops the deletion and loses nothing', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const plan = await f.ask({ action: 'remove', name: 'pdf' });
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf', 'edited'));
  await refused(f.ask({ action: 'remove', name: 'pdf', expect: plan.digest }), /Something changed since this was shown/);
  await refused(f.run({ action: 'remove', name: 'pdf' }, { checkpoint: async step => { if (step === 'switching') await f.write('.claude/skills/pdf/SKILL.md', matter('pdf', 'later')); } }), /changed by someone else meanwhile\. Everything was put back/);
  assert.equal(await f.read('.claude/skills/pdf/SKILL.md'), matter('pdf', 'later'));
  await refused(f.run({ action: 'remove', name: 'pdf' }, { checkpoint: step => { if (step === 'journal') throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } }), /The disk is full\. Everything was put back/);
  assert.equal(await f.read('.claude/skills/pdf/SKILL.md'), matter('pdf', 'later'));
});

test('a shared skill goes as a whole; a copy beside it can be deleted afterwards', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.run({ action: 'share', name: 'pdf' });
  await refused(f.ask({ action: 'remove', name: 'pdf', copies: ['~/.claude/skills/pdf'] }), /pdf is shared now, so it goes as a whole/);
  await f.run({ action: 'remove', name: 'pdf' });
  assert.equal((await kept(f)).versions[0].places, undefined);
  await refused(f.ask({ action: 'share', name: 'pdf', backup: (await kept(f)).versions[0].id, back: true }), /is not known\. Share it instead/);
});

test('a changed note of a backup cannot put files anywhere else', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.run({ action: 'remove', name: 'pdf' });
  const [{ id }] = (await kept(f)).versions, note = `.ftown/skill-backups/pdf/${id.split('/')[0]}/backup.json`, value = JSON.parse(await f.read(note));
  for (const path of [join(f.home, '.bashrc'), join(f.home, '.claude/skills/../../x'), join(f.home, '.claude/skills')]) {
    await f.write(note, JSON.stringify({ ...value, places: [{ ...value.places[0], path }] }));
    await refused(f.ask({ action: 'share', name: 'pdf', backup: id, back: true }), /in no skills folder of this computer any more/);
  }
});

test('a kill at any moment of a deletion or a return leaves the skill as a whole there or in the backup', { timeout: 240_000 }, async t => {
  for (const back of [false, true]) for (let stop = 1, completed = false; !completed; stop++) {
    const f = await fixture(t);
    await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
    await f.write('.codex/skills/pdf/SKILL.md', matter('pdf', 'two'));
    const full = await f.state();
    if (back) await f.run({ action: 'remove', name: 'pdf' });
    const empty = back ? await f.state() : {};
    const request = back ? { action: 'share', name: 'pdf', back: true, backup: (await kept(f)).versions[0].id } : { action: 'remove', name: 'pdf' };
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', crash, f.home, f.bin, JSON.stringify(request), String(stop)], { encoding: 'utf8', cwd: here });
    completed = child.stdout.includes('completed');
    assert.ok(completed || child.signal === 'SIGKILL', child.stderr);
    await createSkillSharing(f.options).resume();
    const now = await f.state(), has = Object.keys(now).some(path => path.startsWith('.claude/'));
    assert.deepEqual(now, has ? full : empty, `${back ? 'return' : 'deletion'} killed at ${stop}`);
    if (!has) assert.equal((await kept(f)).versions.length, 2);
    if (completed) assert.equal(has, back);
  }
});

const modeOf = async (f: Awaited<ReturnType<typeof fixture>>, path: string) => ((await lstat(join(f.home, path))).mode & 0o777).toString(8);

test('a private skill folder is still private when it comes back, is shared, or an earlier version is used again', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/pdf/docs/a.md', 'a');
  await chmod(join(f.home, '.claude/skills/pdf/docs'), 0o770);
  await chmod(join(f.home, '.claude/skills/pdf'), 0o700);
  await f.run({ action: 'remove', name: 'pdf' });
  await f.run({ action: 'share', name: 'pdf', backup: (await kept(f)).versions[0].id, back: true });
  assert.deepEqual([await modeOf(f, '.claude/skills/pdf'), await modeOf(f, '.claude/skills/pdf/docs')], ['700', '770']);
  await f.run({ action: 'share', name: 'pdf' });
  assert.equal(await modeOf(f, '.ftown/shared-skills/pdf'), '700');
  await f.run({ action: 'remove', name: 'pdf' });
  await f.run({ action: 'share', name: 'pdf', backup: (await kept(f)).versions[0].id });
  assert.equal(await modeOf(f, '.ftown/shared-skills/pdf'), '700');
  await f.run({ action: 'unshare', name: 'pdf' });
  assert.equal(await modeOf(f, '.claude/skills/pdf'), '700');
});

for (const how of ['the start of the bridge', 'a look at the deleted skills']) test(`a backup that had to wait is completed by ${how}`, { skip: process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  const backups = join(f.home, '.ftown/skill-backups/pdf');
  const again = () => how.startsWith('the start') ? createSkillSharing(f.options).resume() : createSkillSharing(f.options).request({ action: 'backups', name: '' });
  let folder = '';
  try {
    const done = await f.run({ action: 'remove', name: 'pdf' }, { checkpoint: async step => { if (step === 'switching') { folder = join(backups, (await readdir(backups))[0]); await chmod(folder, 0o555); } } });
    assert.deepEqual([done.done, done.unfinished], [true, true]);
    await again();
    assert.equal((await f.scan()).unfinished?.length, 1, 'it still cannot be written, and that is no error');
  } finally { if (folder) await chmod(folder, 0o755); }
  await again();
  assert.equal((await f.scan()).unfinished, undefined);
  const list = await createSkillSharing(f.options).request({ action: 'backups', name: '' }) as SkillBackupsAnswer;
  assert.deepEqual(list.skills.map(skill => [skill.name, skill.here]), [['pdf', false]]);
  assert.equal((await kept(f)).versions.length, 1);
});

test('the result says so when a place was left out', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.codex/skills/pdf/SKILL.md', matter('pdf'));
  assert.match(skillDoneText(await f.run({ action: 'remove', name: 'pdf', copies: ['~/.claude/skills/pdf'] })), /^pdf is deleted from the places you chose\. Backup/);
  assert.match(skillDoneText(await f.run({ action: 'remove', name: 'pdf' })), /^pdf is deleted\. Backup/);
});

test('the owner can always write to a copy', async t => {
  const f = await fixture(t);
  await f.write('from/docs/a.md', 'a');
  await chmod(join(f.home, 'from/docs'), 0o555);
  try { await copyTree(await readTree(join(f.home, 'from'), false), join(f.home, 'to'), 0o555); } finally { await chmod(join(f.home, 'from/docs'), 0o755); }
  assert.deepEqual([await modeOf(f, 'to'), await modeOf(f, 'to/docs')], ['755', '755']);
});

test('a copy with a pipe is not deleted, because the backup could not bring it back whole', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.write('.codex/skills/pdf/SKILL.md', matter('pdf'));
  assert.equal(spawnSync('mkfifo', [join(f.home, '.claude/skills/pdf/queue')]).status, 0);
  await refused(f.ask({ action: 'remove', name: 'pdf' }), /~\/\.claude\/skills\/pdf has queue, a pipe, socket or device\. A backup cannot keep that, so nothing was deleted\. Take it out first$/);
  await f.run({ action: 'remove', name: 'pdf', copies: ['~/.codex/skills/pdf'] });
  assert.deepEqual([await f.missing('.codex/skills/pdf'), await f.missing('.claude/skills/pdf')], [true, false]);
});

test('a deletion says before it starts when it may not write there', { skip: process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await chmod(join(f.home, '.claude/skills'), 0o555);
  try { await refused(f.ask({ action: 'remove', name: 'pdf' }), /No permission to write to ~\/\.claude\/skills\. Nothing was changed\. Change the permission first$/); } finally { await chmod(join(f.home, '.claude/skills'), 0o755); }
});

test('a backup that changed after the plan is not put back', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/pdf/SKILL.md', matter('pdf'));
  await f.run({ action: 'remove', name: 'pdf' });
  const [{ id, path }] = (await kept(f)).versions, request = { action: 'share', name: 'pdf', backup: id, back: true } as const;
  const plan = await f.ask(request);
  await f.write(`${path.slice(2)}/SKILL.md`, matter('pdf', 'other text'));
  await refused(f.ask({ ...request, expect: plan.digest }), /Something changed since this was shown/);
  assert.equal(await f.missing('.claude/skills/pdf'), true);
});

test('requests to delete or put back are checked', () => {
  const bad = (request: object) => assert.throws(() => skillChangeRequest(request), /Invalid skills request/);
  assert.deepEqual(skillChangeRequest({ action: 'remove', name: 'pdf', copies: ['~/a', '/b'] }), { action: 'remove', name: 'pdf', copies: ['~/a', '/b'] });
  assert.deepEqual(skillChangeRequest({ action: 'share', name: 'pdf', backup: 'x/y', back: true }), { action: 'share', name: 'pdf', back: true, backup: 'x/y' });
  for (const copies of [[], ['a'], 'x', [1], ['~/a\0']]) bad({ action: 'remove', name: 'pdf', copies });
  bad({ action: 'share', name: 'pdf', copies: ['~/a'] }); bad({ action: 'remove', name: 'pdf', copies: ['~/a'], everywhere: true });
  bad({ action: 'share', name: 'pdf', back: true }); bad({ action: 'share', name: 'pdf', backup: 'x/y', back: true, computers: 'all' }); bad({ action: 'diff', name: 'pdf', backup: 'x/y', back: true });
});
