import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';

import { lookInWorktree, readPatterns } from './worktree-contents.js';
import { GitWorktrees, type SessionWorktree } from './worktrees.js';

/** With the real git: what `git worktree remove` would delete without a word must keep the worktree. */
const run = promisify(execFile);
const identity = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, env: { ...process.env, ...identity } })).stdout.trim();

async function repository(t: { after(fn: () => Promise<void>): void }, ignore: string, files: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ftown-wt-keeps-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, 'init', '-b', 'main');
  await put(repo, { '.gitignore': `.claude/worktrees/\n${ignore}`, 'README.md': '# test\n', ...files });
  await git(repo, 'add', '-A'); await git(repo, 'commit', '-m', 'first');
  const worktrees = new GitWorktrees(), wt = await worktrees.create({ fromDir: repo, name: 'child' });
  return { root, repo, worktrees, wt };
}
async function put(folder: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) { await mkdir(dirname(join(folder, name)), { recursive: true }); await writeFile(join(folder, name), text); }
}
/** What `sessions remove` and `worktrees prune` do. */
async function retire(worktrees: GitWorktrees, wt: SessionWorktree): Promise<string> {
  const decision = worktrees.decide(await worktrees.status(wt));
  if (decision.action === 'retain') { assert.ok(existsSync(wt.path)); return decision.reason; }
  await worktrees.remove(wt, { force: false, deleteBranch: decision.deleteBranch });
  assert.equal(existsSync(wt.path), false);
  return 'removed';
}

describe('a worktree with files that git ignores', () => {
  it('stays, and says which', async (t) => {
    const { worktrees, wt } = await repository(t, '.env\nnotes/\n*.log\n.security-notes/\n');
    await put(wt.path, { '.env': 'KEY=1' });
    assert.equal(await retire(worktrees, wt), '1 file that git ignores: .env');
    await put(wt.path, { 'notes/a': 'x', 'notes/b': 'y', 'deep/er/run.log': 'z', '.security-notes/plan.md': 'p' });
    assert.equal(await retire(worktrees, wt), '4 files or folders that git ignores: .env, .security-notes/, deep/er/run.log and 1 more');
    assert.equal(await readFile(join(wt.path, 'notes/a'), 'utf8'), 'x');
  });

  it('goes when only what can be built again is there', async (t) => {
    const { worktrees, wt } = await repository(t, 'node_modules\ndist/\nbuild/\ntarget/\ncoverage/\n__pycache__/\n*.tsbuildinfo\n.DS_Store\n');
    await put(wt.path, { 'node_modules/a/index.js': '', 'ui/node_modules/b/index.js': '', 'dist/x.js': '', 'pkg/build/x': '', 'target/x': '', 'coverage/x': '', 'a/__pycache__/x.pyc': '', 'ui/tsconfig.tsbuildinfo': '', '.DS_Store': '' });
    assert.equal(await retire(worktrees, wt), 'removed');
  });

  it('stays for one note beside a lot that can be built again', async (t) => {
    const { worktrees, wt } = await repository(t, 'node_modules\nnote.md\n');
    await put(wt.path, { 'node_modules/a': '', 'src/note.md': 'mine' });
    assert.equal(await retire(worktrees, wt), '1 file that git ignores: src/note.md');
  });

  it('counts "out" and ".cache", a file with the name of a folder, a note in a folder that is not ignored, and a folder with a repository of its own', async (t) => {
    for (const [ignore, file, words] of [
      ['out/', 'out/design.md', '1 folder that git ignores: out/'], ['.cache/', '.cache/x', '1 folder that git ignores: .cache/'],
      ['build', 'build', '1 file that git ignores: build'], ['secret.md', 'dist/secret.md', '1 file that git ignores: dist/secret.md'],
    ] as const) {
      const { worktrees, wt } = await repository(t, `${ignore}\n`, file.startsWith('dist/') ? { 'dist/kept.js': '' } : {});
      await put(wt.path, { [file]: 'mine' });
      assert.equal(await retire(worktrees, wt), words, file);
    }
    const { worktrees, wt } = await repository(t, 'dist/\nbuild/\n');
    await put(wt.path, { 'dist/work.md': 'mine', 'build/.git': 'gitdir: /elsewhere\n' }); await git(join(wt.path, 'dist'), 'init');
    assert.equal(await retire(worktrees, wt), '2 folders that git ignores: build/, dist/');
  });

  it('does not count links: only the link goes', async (t) => {
    const { root, worktrees, wt } = await repository(t, '.env\nnode_modules\nlinked\n');
    await put(root, { 'elsewhere/keep': 'k', 'main.env': 'KEY=1' });
    await symlink(join(root, 'main.env'), join(wt.path, '.env')); await symlink(join(root, 'elsewhere'), join(wt.path, 'node_modules')); await symlink('/nowhere/at/all', join(wt.path, 'linked'));
    assert.equal(await retire(worktrees, wt), 'removed');
    assert.equal(await readFile(join(root, 'elsewhere/keep'), 'utf8'), 'k'); assert.equal(await readFile(join(root, 'main.env'), 'utf8'), 'KEY=1');
  });

  it('shows odd names so that they can do nothing on a terminal', async (t) => {
    const { worktrees, wt } = await repository(t, '*.odd\n');
    await put(wt.path, { 'a\nremoved \u001b[31mb.odd': '', [`${'n'.repeat(120)}.odd`]: '' });
    const reason = await retire(worktrees, wt);
    assert.match(reason, /^2 files that git ignores: a\\nremoved \\x1b\[31mb\.odd, n{40,}….*$/);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(reason, /[\x00-\x1f]/); assert.ok(reason.length < 200, reason);
  });
});

describe('a worktree with files that git says nothing about', () => {
  it('stays for a plain new file, whatever the person has set in git', async (t) => {
    const { repo, worktrees, wt } = await repository(t, '.env\n');
    await git(repo, 'config', 'status.showUntrackedFiles', 'no');
    await put(wt.path, { '.env': '' });
    assert.equal(await retire(worktrees, wt), '1 file that git ignores: .env');
    await put(wt.path, { 'new.md': 'mine' });
    assert.equal(await retire(worktrees, wt), 'uncommitted changes');
  });

  it('stays for a file that is hidden from git status, not for one that a sparse checkout left out', async (t) => {
    const { worktrees, wt } = await repository(t, '', { 'config.json': '{}', 'local.json': '{}', 'far/away.txt': '' });
    await git(wt.path, 'update-index', '--skip-worktree', 'far/away.txt'); await rm(join(wt.path, 'far'), { recursive: true });
    await git(wt.path, 'update-index', '--assume-unchanged', 'config.json'); await writeFile(join(wt.path, 'config.json'), '{"mine":1}');
    assert.equal(await retire(worktrees, wt), '1 file hidden from git status: config.json');
    await git(wt.path, 'update-index', '--skip-worktree', 'local.json');
    assert.equal(await retire(worktrees, wt), '2 files hidden from git status: config.json, local.json');
    await git(wt.path, 'update-index', '--no-assume-unchanged', 'config.json'); await writeFile(join(wt.path, 'config.json'), '{}'); await git(wt.path, 'update-index', '--no-skip-worktree', 'local.json');
    assert.equal(await retire(worktrees, wt), 'removed');
  });

  it('does not read the second name of a rename as an ignored file', async (t) => {
    const { worktrees, wt } = await repository(t, '', { '!! old.md': 'a text that is long enough to be known again\n' });
    await git(wt.path, 'mv', '!! old.md', 'new.md');
    const status = await worktrees.status(wt);
    assert.equal(status.dirty, true); assert.equal(status.ignored.count, 0);
  });
});

describe('ftown.rebuildable: what a project can build again', () => {
  const setting = (repo: string, ...patterns: string[]) => patterns.reduce((before, pattern) => before.then(() => git(repo, 'config', '--add', 'ftown.rebuildable', pattern)), Promise.resolve(''));

  it('lets a worktree go that has only such files, by path or by name', async (t) => {
    for (const pattern of ['ui/public/*.wasm', 'ui/**/tls.wasm', 'tls.wasm', '**/tls.wasm', 'ui/public/tls.wasm']) {
      const { repo, worktrees, wt } = await repository(t, '*.wasm\nnode_modules\n');
      await put(wt.path, { 'ui/public/tls.wasm': '', 'node_modules/a': '' });
      assert.equal(await retire(worktrees, wt), '1 file that git ignores: ui/public/tls.wasm');
      await setting(repo, pattern);
      assert.equal(await retire(worktrees, wt), 'removed', pattern);
    }
  });

  it('says nothing about files elsewhere', async (t) => {
    const { repo, worktrees, wt } = await repository(t, '*.wasm\ncerts/\n');
    await setting(repo, 'ui/*.wasm', 'certs/ca.pem', 'uiXpublic/tls.wasm'); await put(wt.path, { 'ui/public/tls.wasm': '', 'certs/ca.pem': '' });
    assert.equal(await retire(worktrees, wt), '2 files or folders that git ignores: certs/, ui/public/tls.wasm');
  });

  it('does not use a pattern that hits everything or leaves the project, and says so', async (t) => {
    for (const pattern of ['*', '**', '.', '/', '*.*', '**/*', '', './', '/etc/x', '../x', 'a/../b', 'x'.repeat(201)]) {
      const { repo, worktrees, wt } = await repository(t, 'work.md\n');
      await setting(repo, pattern); await put(wt.path, { 'work.md': 'mine' });
      assert.match(await retire(worktrees, wt), /^1 file that git ignores: work\.md \(not used from ftown\.rebuildable: .*\)$/, JSON.stringify(pattern));
    }
  });

  it('lets .env and .security-notes go only when they are named exactly', async (t) => {
    for (const pattern of ['.env*', '.e*', '*env.local', '**/.env.*', '.security*', 'conf/**', 'conf/*', '.ENV.local*']) {
      const { repo, worktrees, wt } = await repository(t, '.env*\n.security-notes/\n');
      await setting(repo, pattern); await put(wt.path, { 'conf/.env.local': '', 'conf/.security-notes/a': '' });
      assert.equal(await retire(worktrees, wt), '2 files or folders that git ignores: conf/.env.local, conf/.security-notes/', pattern);
    }
    const { repo, worktrees, wt } = await repository(t, '.env*\n.security-notes/\n');
    await setting(repo, 'conf/.env.local', '.security-notes'); await put(wt.path, { 'conf/.env.local': '', 'conf/.security-notes/a': '' });
    assert.equal(await retire(worktrees, wt), 'removed');
  });
});

describe('what goes with a forced removal', () => {
  it('is named before, also when the base is gone', async (t) => {
    const { repo, worktrees, wt } = await repository(t, '.env\nnode_modules\n');
    assert.deepEqual(await worktrees.whatGoes(wt), []);
    await put(wt.path, { '.env': '', 'node_modules/a': '', 'new.md': '' });
    await git(wt.path, 'checkout', '--detach', '-q'); await git(wt.path, 'commit', '--allow-empty', '-m', 'on no branch');
    const lost = { ...wt, base: 'never-there' };
    await assert.rejects(worktrees.status(lost));
    assert.deepEqual(await worktrees.whatGoes(lost), ['uncommitted changes', '1 commit that is in no branch', '1 file that git ignores: .env']);
    await worktrees.remove(wt, { force: true, deleteBranch: false }); assert.equal(existsSync(wt.path), false); assert.ok(existsSync(repo));
  });
  it('says so when nobody could look', async (t) => {
    const { worktrees, wt } = await repository(t, '');
    await writeFile(join(wt.path, '.git'), 'gitdir: /nowhere\n');
    assert.deepEqual(await worktrees.whatGoes(wt), ['files that ftown could not look at']);
    await assert.rejects(worktrees.status(wt), 'and without force it stays');
  });
});

describe('a look that does not end well', () => {
  it('is an error, never an empty folder: too long', async (t) => {
    const { wt } = await repository(t, '*.dat\n');
    await put(wt.path, { 'a.dat': '' });
    let clock = 0; await assert.rejects(lookInWorktree(wt.path, { now: () => (clock += 40_000) }), /took too long/);
  });
  it('is an error, never an empty folder: more names than fit, of ignored files and of marked ones', async (t) => {
    // Short names and a small limit: a Mac allows 1024 bytes for a whole path.
    const { wt } = await repository(t, '*.dat\n'), names = Array.from({ length: 20 }, (_, n) => `${n + 10}.dat`);
    await put(wt.path, Object.fromEntries(names.map(name => [name, ''])));
    // Each is written as "!! 10.dat" and a zero: 10 bytes.
    assert.equal((await lookInWorktree(wt.path, { maxBytes: 200 })).ignored.count, 20);
    await assert.rejects(lookInWorktree(wt.path, { maxBytes: 199 }), /Too many files to look through/);
    // Known to git now and marked, so git status is silent. Each is written as "S 10.dat".
    await git(wt.path, 'add', '-f', ...names); await git(wt.path, 'commit', '-qm', 'known'); await git(wt.path, 'update-index', '--skip-worktree', ...names);
    assert.equal((await lookInWorktree(wt.path, { maxBytes: 160 })).hidden.count, 20);
    await assert.rejects(lookInWorktree(wt.path, { maxBytes: 159 }), /Too many files to look through/);
  });
  it('has room for ten megabytes of names, and says so when there are more', { skip: process.platform === 'win32' }, async (t) => {
    // A git that writes what stands in a file: as many real files would take minutes.
    const { root, wt } = await repository(t, ''), path = process.env.PATH, bin = join(root, 'bin'); t.after(async () => { process.env.PATH = path; });
    await mkdir(bin); await writeFile(join(bin, 'git'), `#!/bin/sh\nfor word; do [ ! -f '${bin}'/"$word" ] || exec cat '${bin}'/"$word"; done\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const says = (word: string, line: string, megabytes: number) => writeFile(join(bin, word), `${line}\0`.repeat(Math.ceil(megabytes * 1024 * 1024 / (line.length + 1))));
    const built = `!! ${'n'.repeat(1_000)}.pyc`, marked = `S ${'n'.repeat(1_000)}`;
    await says('status', built, 9.9); assert.equal((await lookInWorktree(wt.path)).ignored.count, 0);
    await says('status', built, 10.1); await assert.rejects(lookInWorktree(wt.path), /Too many files to look through/);
    await says('status', '', 0); await says('ls-files', marked, 10.1); await assert.rejects(lookInWorktree(wt.path), /Too many files to look through/);
  });
  it('takes no long time for a pattern made to be slow', () => {
    const { matches } = readPatterns([`${'*a'.repeat(90)}b`, Array.from({ length: 40 }, () => '**/a').join('/')]);
    const begin = process.cpuUsage(); assert.equal(matches(`${Array.from({ length: 1_000 }, () => 'a').join('/')}/${'a'.repeat(4_000)}`), false);
    assert.ok(process.cpuUsage(begin).user < 5_000_000);
  });
});
