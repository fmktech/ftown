import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsPromises, { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { HarnessAccount } from './accounts.js';
import { createSkillService, scanSkills, type SkillLimits } from './skill-inventory.js';
import { collectSkills, skillsPageSchema, type Skill, type SkillInventory } from './skills-protocol.js';

const posix = process.platform !== 'win32';
const matter = (name: string, description = `About ${name}`) => `---\nname: ${name}\ndescription: ${description}\n---\nSECRET BODY of ${name}\n`;

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skills-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (path: string, content: string | Buffer = '') => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), content);
  };
  const link = async (target: string, path: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await symlink(target, join(home, path));
  };
  const scan = (options: { accounts?: HarnessAccount[]; project?: string; env?: NodeJS.ProcessEnv; limits?: Partial<SkillLimits>; now?: () => number } = {}) =>
    // No PATH, so nothing installed on the test machine is found; `systemFolders` keeps /etc out.
    scanSkills({ bridgeId: 'bridge', home, env: {}, accounts: [], systemFolders: false, ...options });
  return { home, write, link, scan };
}
const named = (inventory: SkillInventory, name: string): Skill => {
  const found = inventory.skills.filter(skill => skill.name === name);
  assert.equal(found.length, 1, `${name}: ${JSON.stringify(inventory.skills.map(skill => [skill.name, skill.state]))}`);
  return found[0];
};
const states = (inventory: SkillInventory) => Object.fromEntries(inventory.skills.map(skill => [skill.name, skill.state]));

test('one real folder with links is one skill with every place, harness and account; content never leaves', async t => {
  const f = await fixture(t);
  await f.write('.ftown/skills/ftown/SKILL.md', matter('ftown'));
  await f.write('.ftown/skills/ftown/references/a.md', 'four');
  await f.link('../../.ftown/skills/ftown', '.claude/skills/ftown');
  await f.link('../../.ftown/skills/ftown', '.agents/skills/ftown');
  await f.link('../../.ftown/skills/ftown', '.claude-work/skills/ftown');
  await utimes(join(f.home, '.ftown/skills/ftown/SKILL.md'), 1_700_000_000, 1_700_000_000);
  await utimes(join(f.home, '.ftown/skills/ftown/references/a.md'), 1_600_000_000, 1_600_000_000);
  const inventory = await f.scan({ accounts: [{ id: 'work', harness: 'claude', configDir: join(f.home, '.claude-work') }] });
  const skill = named(inventory, 'ftown');
  assert.equal(skill.source, 'ftown');
  assert.equal(skill.state, 'ok');
  assert.equal(skill.description, 'About ftown');
  assert.equal(skill.files, 2);
  assert.equal(skill.bytes, Buffer.byteLength(matter('ftown')) + 4);
  assert.equal(skill.modifiedAt, 1_700_000_000_000);
  assert.deepEqual(skill.places.map(place => place.path).sort(), [
    '~/.agents/skills/ftown', '~/.claude-work/skills/ftown', '~/.claude/skills/ftown', '~/.ftown/skills/ftown'].map(path => path.split('/').join(posix ? '/' : '\\')));
  const place = (path: string) => skill.places.find(entry => entry.path.replaceAll('\\', '/') === path)!;
  assert.equal(place('~/.claude/skills/ftown').link?.replaceAll('\\', '/'), '~/.ftown/skills/ftown');
  assert.equal(place('~/.ftown/skills/ftown').link, undefined);
  assert.deepEqual(place('~/.ftown/skills/ftown').readers, []);
  assert.deepEqual(place('~/.claude-work/skills/ftown').readers, [{ harness: 'claude', accounts: ['work'] }]);
  assert.deepEqual(place('~/.claude/skills/ftown').readers.find(reader => reader.harness === 'claude'), { harness: 'claude', accounts: ['default'] });
  assert.ok(!JSON.stringify(inventory).includes('SECRET'));
  assert.deepEqual(inventory.harnesses.find(harness => harness.id === 'kimi-code'), { id: 'kimi-code', known: false, installed: false });
  assert.deepEqual(inventory.harnesses.find(harness => harness.id === 'claude')?.accounts, [{ id: 'default' }, { id: 'work' }]);
});

test('the content hash depends on names and bytes only, so equal copies match on any computer', async t => {
  const one = await fixture(t);
  const two = await fixture(t);
  // Different creation order, times, location, mode, name form and clutter; the same content.
  await one.write('.claude/skills/x/SKILL.md', matter('x'));
  await one.write('.claude/skills/x/b/caf\u00e9.txt', 'data');
  await one.write('.claude/skills/x/a.txt', 'a');
  await two.write('.codex/skills/x/a.txt', 'a');
  await two.write('.codex/skills/x/b/cafe\u0301.txt', 'data');
  await two.write('.codex/skills/x/.DS_Store', 'finder');
  await two.write('.codex/skills/x/.git/HEAD', 'ref');
  await two.write('.codex/skills/x/SKILL.md', matter('x'));
  await utimes(join(two.home, '.codex/skills/x/a.txt'), 1, 1);
  const hash = named(await one.scan(), 'x').hash;
  assert.match(hash!, /^[a-f0-9]{64}$/);
  assert.equal(named(await two.scan(), 'x').hash, hash);
  await two.write('.codex/skills/x/a.txt', 'b');
  assert.notEqual(named(await two.scan(), 'x').hash, hash);
  await two.write('.codex/skills/x/a.txt', 'a');
  await two.write('.codex/skills/x/c.txt', '');
  assert.notEqual(named(await two.scan(), 'x').hash, hash);
});

test('each damaged skill gets its own state and the rest of the list survives', { skip: !posix }, async t => {
  const f = await fixture(t);
  const at = '.claude/skills/';
  await f.write(at + 'good/SKILL.md', matter('good'));
  await f.link('nowhere', at + 'broken');
  await f.link('loop-b', at + 'loop-a');
  await f.link('loop-a', at + 'loop-b');
  await f.write(at + 'empty/readme.txt', 'no skill file');
  await f.write(at + 'matter/SKILL.md', '# No front matter');
  await f.write(at + 'undescribed/SKILL.md', '---\nname: undescribed\n---\n');
  await f.write(at + 'unclosed/SKILL.md', '---\nname: unclosed\n');
  await f.write(at + 'dirskill/SKILL.md/x', 'a folder called SKILL.md');
  await f.write('secret.txt', 'TOP SECRET');
  await f.write(at + 'outside/SKILL.md', matter('outside'));
  await f.link('../../../secret.txt', at + 'outside/notes.txt');
  await f.link(join(f.home, 'secret.txt'), at + 'outmain/SKILL.md');
  await f.write(at + 'inner/SKILL.md', matter('inner'));
  await f.link('.', at + 'inner/self');
  await f.link('SKILL.md', at + 'inner/again.md');
  await f.write(at + 'dangling/SKILL.md', matter('dangling'));
  await f.link('gone.txt', at + 'dangling/notes.txt');
  await f.write(at + 'plain-file.md', 'ignored');
  execFileSync('mkfifo', [join(f.home, at, 'good', 'pipe')]);
  const inventory = await f.scan();
  assert.deepEqual(states(inventory), { good: 'ok', broken: 'broken-link', 'loop-a': 'link-loop', 'loop-b': 'link-loop', empty: 'no-skill-file',
    matter: 'ok', undescribed: 'ok', unclosed: 'bad-front-matter', dirskill: 'no-skill-file', outside: 'outside-link', outmain: 'outside-link',
    inner: 'ok', dangling: 'outside-link' });
  assert.equal(named(inventory, 'outside').hash, null);
  assert.equal(named(inventory, 'outside').description, 'About outside');
  assert.equal(named(inventory, 'broken').places[0].link, 'nowhere');
  assert.ok(!JSON.stringify(inventory).includes('SECRET'));
  assert.ok(skillsPageSchema.safeParse({ ...inventory, total: 1, nextCursor: null }).success);
});

test('unreadable files and folders are reported for that skill or folder', { skip: !posix || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/good/SKILL.md', matter('good'));
  await f.write('.claude/skills/locked/SKILL.md', matter('locked'));
  await f.write('.claude/skills/partly/SKILL.md', matter('partly'));
  await f.write('.claude/skills/partly/key', 'x');
  await f.write('.gemini/skills/hidden/SKILL.md', matter('hidden'));
  await chmod(join(f.home, '.claude/skills/locked/SKILL.md'), 0);
  await chmod(join(f.home, '.claude/skills/partly/key'), 0);
  await chmod(join(f.home, '.gemini/skills'), 0);
  // Restored before the fixture's own cleanup, which could not list the folder otherwise.
  const inventory = await f.scan().finally(() => chmod(join(f.home, '.gemini/skills'), 0o700));
  assert.deepEqual(states(inventory), { good: 'ok', locked: 'unreadable', partly: 'unreadable' });
  assert.equal(named(inventory, 'partly').hash, null);
  assert.deepEqual(inventory.issues, [{ path: '~/.gemini/skills', problem: 'unreadable' }]);
  assert.equal(inventory.incomplete, true);
});

test('nested skills are shown only to harnesses that look that deep', async t => {
  const f = await fixture(t);
  await f.write('.agents/skills/team/deploy/SKILL.md', matter('deploy'));
  await f.write('.agents/skills/team/deploy/examples/SKILL.md', matter('inside a skill'));
  await f.write('pack/skills/one/SKILL.md', matter('one'));
  await f.write('pack/skills/one/deeper/two/SKILL.md', matter('two'));
  if (posix) await f.link('../../pack/skills', '.agents/skills/pack');
  const inventory = await f.scan();
  assert.deepEqual(named(inventory, 'deploy').places[0].readers.map(reader => reader.harness).sort(), ['codex', 'cursor', 'grok', 'opencode', 'pi']);
  assert.equal(inventory.skills.some(skill => skill.name === 'inside a skill' || skill.name === 'two'), false);
  if (posix) assert.equal(named(inventory, 'one').state, 'ok');
});

test('a link to a huge folder does not start a disk scan', { skip: !posix }, async t => {
  const f = await fixture(t);
  await f.write('big/a/b/c/SKILL.md', matter('deep'));
  await f.link(join(f.home, 'big'), '.agents/skills/everything');
  await f.link('/', '.agents/skills/root');
  assert.deepEqual(states(await f.scan()), { everything: 'no-skill-file', root: 'no-skill-file' });
});

test('limits on files, bytes, skills and time give a state instead of an error', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 12; index++) await f.write(`.claude/skills/files/f${index}`, 'x');
  await f.write('.claude/skills/files/SKILL.md', matter('files'));
  await f.write('.claude/skills/bytes/SKILL.md', matter('bytes'));
  await f.write('.claude/skills/bytes/blob', Buffer.alloc(200_000));
  await f.write('.claude/skills/fine/SKILL.md', matter('fine'));
  const limited = await f.scan({ limits: { files: 10, bytes: 100_000 } });
  assert.deepEqual(states(limited), { files: 'too-large', bytes: 'too-large', fine: 'ok' });
  assert.equal(named(limited, 'bytes').description, 'About bytes');
  assert.equal(named(limited, 'bytes').hash, null);
  const few = await f.scan({ limits: { skills: 2 } });
  assert.equal(few.skills.length, 2);
  assert.equal(few.incomplete, true);
  // The clock passes the limit while the scan runs; no real waiting.
  let time = 0;
  const late = await f.scan({ limits: { ms: 1000 }, now: () => time += 400 });
  assert.equal(late.incomplete, true);
  assert.ok(late.skills.every(skill => skill.state === 'timed-out' || skill.state === 'ok'));
});

test('hundreds of skills keep the event loop free and leave the folders untouched', async t => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 400 }, (_, index) => f.write(`.claude/skills/s${index}/SKILL.md`, matter(`s${index}`))));
  const before = await readdir(f.home, { recursive: true });
  let turns = 0;
  let running = true;
  const spin = () => { turns++; if (running) setImmediate(spin); };
  setImmediate(spin);
  const inventory = await f.scan();
  running = false;
  assert.equal(inventory.skills.length, 400);
  assert.equal(inventory.incomplete, false);
  assert.ok(turns > 400, `the event loop turned ${turns} times`);
  assert.deepEqual((await readdir(f.home, { recursive: true })).sort(), before.sort());
});

test('plugin and claude.ai skills name the source that manages them', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/synced/org_user/pdf/SKILL.md', matter('pdf'));
  await f.write('.claude/skills/synced/.bucket-org_user/x/SKILL.md', matter('internal'));
  await f.write('.claude/plugins/synced/org_user/design/skills/critique/SKILL.md', matter('critique'));
  await f.write('.claude/plugins/synced/org_user/off/skills/off/SKILL.md', matter('off'));
  await f.write('.claude/plugins/cache/m/tools/1.0/skills/review/SKILL.md', matter('review'));
  await f.write('.claude/plugins/cache/m/tools/1.0/extra/lint/SKILL.md', matter('lint'));
  await f.write('.claude/plugins/cache/m/tools/1.0/.claude-plugin/plugin.json', JSON.stringify({ skills: ['./extra', '../../../../../../outside'] }));
  await f.write('outside/leak/SKILL.md', matter('leak'));
  await f.write('.claude/plugins/cache/m/idle/1.0/skills/idle/SKILL.md', matter('idle'));
  await f.write('.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {
    'tools@m': [{ scope: 'user', installPath: join(f.home, '.claude/plugins/cache/m/tools/1.0') }],
    'idle@m': [{ scope: 'user', installPath: join(f.home, '.claude/plugins/cache/m/idle/1.0') }],
    'other@m': [{ scope: 'project', projectPath: '/elsewhere', installPath: join(f.home, 'outside') }], bad: 'x' } }));
  await f.write('.claude/settings.json', JSON.stringify({ enabledPlugins: { 'tools@m': true, 'idle@m': false, 'off@synced': false } }));
  await f.write('.codex/plugins/cache/market/hub/1.9.0/skills/old/SKILL.md', matter('old'));
  await f.write('.codex/plugins/cache/market/hub/1.10.0/skills/new/SKILL.md', matter('new'));
  await f.write('.codex/plugins/cache/market/unused/1.0.0/skills/unused/SKILL.md', matter('unused'));
  await f.write('.codex/config.toml', 'model = "x"\n[plugins."hub@market"]\nenabled = true\n[plugins."unused@market"]\nenabled = false\n');
  await f.write('.gemini/config/plugins/maps/skills/route/SKILL.md', matter('route'));
  const inventory = await f.scan();
  const listed = inventory.skills.map(({ name, source, plugin, places }) => [name, source, plugin, places[0].readers.map(reader => reader.harness).join()]).sort();
  assert.deepEqual(listed, [
    ['critique', 'plugin', 'design@claude.ai', 'claude'], ['lint', 'plugin', 'tools@m', 'claude'], ['new', 'plugin', 'hub@market', 'codex'],
    ['pdf', 'claude.ai', undefined, 'claude,opencode,grok,cursor'], ['review', 'plugin', 'tools@m', 'claude'], ['route', 'plugin', 'maps', 'antigravity']]);
});

test('project skills are read only for the named folder, up to its repository root', async t => {
  const f = await fixture(t);
  await f.write('repo/.git/HEAD', '');
  await f.write('repo/.agents/skills/build/SKILL.md', matter('build'));
  await f.write('repo/web/.claude/skills/page/SKILL.md', matter('page'));
  await f.write('repo/api/.claude/skills/server/SKILL.md', matter('server'));
  assert.deepEqual((await f.scan()).skills, []);
  const inventory = await f.scan({ project: join(f.home, 'repo/web') });
  assert.deepEqual(inventory.skills.map(skill => [skill.name, skill.source]).sort(), [['build', 'project'], ['page', 'project']]);
});

test('text from a skill cannot carry terminal codes, and long text is cut', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/x/SKILL.md', `---\nname: "a\\x1b[31mb\\u202e\\u200b\\u061c\\U000E0041"\ndescription: ${'long '.repeat(1000)}\n---\n`);
  const [skill] = (await f.scan()).skills;
  assert.equal(skill.name, 'a [31mb');
  assert.equal(skill.description.length, 1024);
});

test('installed programs are found on the PATH only', { skip: !posix }, async t => {
  const f = await fixture(t);
  await f.write('bin/codex', '#!/bin/sh\n');
  await f.write('bin/grok', 'not executable');
  await chmod(join(f.home, 'bin/codex'), 0o755);
  await chmod(join(f.home, 'bin/grok'), 0o644);
  const inventory = await f.scan({ env: { PATH: join(f.home, 'bin') } });
  assert.deepEqual(inventory.harnesses.filter(harness => harness.installed).map(harness => harness.id), ['codex']);
});

test('the service pages one consistent scan, shares a running scan and refuses an unknown cursor', async t => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 30 }, (_, index) => f.write(`.claude/skills/s${index}/SKILL.md`, matter(`s${index}`, 'd'.repeat(900)))));
  let scans = 0;
  let time = 1_000;
  const service = createSkillService({ pageBytes: 8_000, now: () => time, scan: async () => { scans++; return f.scan(); } });
  const [first, same] = await Promise.all([service.page({}), service.page({})]);
  assert.equal(scans, 1);
  assert.equal(first.total, 30);
  assert.ok(first.nextCursor && same.nextCursor);
  assert.ok(Buffer.byteLength(JSON.stringify(first.skills)) <= 8_000);
  await rm(join(f.home, '.claude'), { recursive: true });
  let pages = 0;
  const all = await collectSkills(async cursor => { pages++; return cursor ? service.page({ cursor }) : first; }, 'bridge');
  assert.equal(new Set(all.skills.map(skill => skill.name)).size, 30);
  assert.ok(pages > 3);
  time += 120_000;
  await assert.rejects(service.page({ cursor: first.nextCursor }), /expired/);
  await assert.rejects(service.page({ cursor: 'nonsense' }), /cursor/);
  await assert.rejects(service.page({ project: 'relative' }), /absolute/);
  assert.equal((await service.page({})).total, 0);
});

/** Replaces one file operation for the code under test. */
function replace<K extends 'opendir' | 'lstat'>(t: TestContext, name: K, make: (real: (path: string) => Promise<unknown>) => (path: string) => Promise<unknown>) {
  const real = fsPromises[name] as unknown as (path: string) => Promise<unknown>;
  t.mock.method(fsPromises, name, make(real) as never);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test('an operation that never ends stops at the time limit, and installed programs stay known', { skip: !posix }, async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/x/SKILL.md', matter('x'));
  await f.write('bin/claude', '');
  await chmod(join(f.home, 'bin/claude'), 0o755);
  replace(t, 'opendir', real => path => String(path) === join(f.home, '.claude/skills') ? new Promise(() => {}) : real(path));
  // The programs are found before the folder hangs; only the hanging operation waits for the limit.
  const inventory = await f.scan({ limits: { ms: 1_000 }, env: { PATH: join(f.home, 'bin') } });
  assert.equal(inventory.incomplete, true);
  assert.deepEqual(inventory.skills, []);
  assert.ok(inventory.harnesses.find(harness => harness.id === 'claude')?.installed);
});

test('a file that grows while it is read stops at the size limit', async t => {
  const f = await fixture(t);
  await f.write('.claude/skills/log/SKILL.md', matter('log'));
  await f.write('.claude/skills/log/out', Buffer.alloc(200_000));
  // Its size was still small when it was looked up.
  replace(t, 'lstat', real => async path => { const info = await real(path) as { size: number }; if (String(path).endsWith('out')) info.size = 1; return info; });
  const skill = named(await f.scan({ limits: { bytes: 100_000 } }), 'log');
  assert.deepEqual([skill.state, skill.hash], ['too-large', null]);
});

test('a folder with too many entries is reported as cut off', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 6; index++) await f.write(`.claude/skills/s${index}/SKILL.md`, matter(`s${index}`));
  await f.write('.agents/skills/wide/SKILL.md', matter('wide'));
  for (let index = 0; index < 6; index++) await f.write(`.agents/skills/wide/f${index}`);
  const inventory = await f.scan({ limits: { entries: 5 } });
  assert.deepEqual(inventory.issues.map(issue => issue.problem), ['too-many']);
  assert.equal(inventory.skills.filter(skill => /^s\d$/.test(skill.name)).length, 5);
  assert.equal(inventory.skills.find(skill => skill.places[0].path.endsWith('wide'))?.state === 'ok', false);
});

test('a SKILL.md that leads to a pipe does not wait for a writer, and a link back to its folder adds no places', { skip: !posix }, async t => {
  const f = await fixture(t);
  await f.write('.agents/skills/piped/readme', '');
  execFileSync('mkfifo', [join(f.home, '.agents/skills/piped/pipe')]);
  await f.link('pipe', '.agents/skills/piped/SKILL.md');
  await f.write('.agents/skills/team/deploy/SKILL.md', matter('deploy'));
  await f.link('.', '.agents/skills/team/again');
  const inventory = await f.scan();
  assert.equal(named(inventory, 'piped').state, 'unreadable');
  assert.equal(named(inventory, 'deploy').places.length, 1);
});

test('a plugin folder shared by two accounts names both', async t => {
  const f = await fixture(t);
  const installPath = join(f.home, 'cache/tools');
  await f.write('cache/tools/skills/review/SKILL.md', matter('review'));
  for (const dir of ['.claude', '.claude-b']) await f.write(`${dir}/plugins/installed_plugins.json`, JSON.stringify({ plugins: { 'tools@m': [{ scope: 'user', installPath }] } }));
  const inventory = await f.scan({ accounts: [{ id: 'b', harness: 'claude', configDir: join(f.home, '.claude-b') }] });
  assert.deepEqual(named(inventory, 'review').places.map(place => place.readers), [[{ harness: 'claude', accounts: ['default', 'b'] }]]);
});

test('scans for different projects run one after the other', async () => {
  let running = 0, most = 0;
  const service = createSkillService({ scan: async () => {
    most = Math.max(most, ++running);
    await new Promise(resolve => setImmediate(resolve));
    running--;
    return { bridgeId: 'b', takenAt: 1, harnesses: [], incomplete: false, issues: [], skills: [] };
  } });
  await Promise.all([service.page({}), service.page({ project: '/a' }), service.page({ project: '/b' })]);
  assert.equal(most, 1);
});
