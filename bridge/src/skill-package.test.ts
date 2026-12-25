import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { keepIgnored, newScripts, packSkill, scriptsOf, syncHash, unpackSkill } from './skill-package.js';
import { readTree } from './skill-tree.js';

async function folder(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ftown-package-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path: string, content: string | Buffer, mode = 0o644) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content, { mode }); };
  return { root, write, tree: (path: string) => readTree(join(root, path), true) };
}
const promise = async (tree: Awaited<ReturnType<typeof readTree>>) => ({ hash: syncHash(tree), content: tree.hash });

test('a skill arrives with its bytes, programs and links, without what the list ignores', async t => {
  const f = await folder(t);
  await f.write('a/SKILL.md', 'text');
  await f.write('a/bin/run', Buffer.from([0, 255, 10, 13]), 0o755);
  await f.write('a/empty.txt', '');
  await f.write('a/.git/config', 'mine');
  await symlink('bin/run', join(f.root, 'a/go'));
  const tree = await f.tree('a');
  const got = await unpackSkill(await packSkill(tree), join(f.root, 'in/a'), await promise(tree));
  assert.deepEqual(got.files.map(file => file.path), ['SKILL.md', 'bin/run', 'empty.txt', 'go']);
  assert.deepEqual([...await readFile(join(f.root, 'in/a/bin/run'))], [0, 255, 10, 13]);
  assert.equal((await lstat(join(f.root, 'in/a/bin/run'))).mode & 0o777, 0o755);
  assert.equal(await readlink(join(f.root, 'in/a/go')), 'bin/run');
});

test('dates, other permissions and ignored files are no edit; the program bit is', async t => {
  const f = await folder(t);
  await f.write('a/SKILL.md', 'text');
  await f.write('a/run.sh', 'x');
  const before = await f.tree('a');
  await utimes(join(f.root, 'a/run.sh'), 1, 1);
  await chmod(join(f.root, 'a/run.sh'), 0o600);
  await f.write('a/.DS_Store', 'x');
  assert.equal(syncHash(await f.tree('a')), syncHash(before));
  await chmod(join(f.root, 'a/run.sh'), 0o755);
  const after = await f.tree('a');
  assert.notEqual(syncHash(after), syncHash(before));
  assert.deepEqual(newScripts(scriptsOf(before), scriptsOf(after)), ['run.sh']);
  assert.deepEqual(newScripts(scriptsOf(after), scriptsOf(after)), []);
});

test('a package that is not what was promised, or reaches outside, is refused', async t => {
  const f = await folder(t);
  await f.write('a/SKILL.md', 'text');
  const tree = await f.tree('a'), good = await packSkill(tree), expected = await promise(tree);
  let count = 0;
  const open = (data: Buffer, want = expected) => unpackSkill(data, join(f.root, `in${count++}/a`), want);
  const made = (files: unknown[], body = '') => { const head = Buffer.from(JSON.stringify(files)), size = Buffer.alloc(4); size.writeUInt32BE(head.length); return Buffer.concat([size, head, Buffer.from(body)]); };
  await assert.rejects(open(good.subarray(0, -1)), /did not arrive/);
  await assert.rejects(open(Buffer.concat([good.subarray(0, -1), Buffer.from('X')])), /did not arrive/);
  await assert.rejects(open(Buffer.from([255, 255, 255, 255])), /did not arrive/);
  await assert.rejects(open(good, { ...expected, hash: 'f'.repeat(64) }), /did not arrive/);
  for (const path of ['../x', '/x', 'a//b', './x', '.git/hooks/pre-commit', 'node_modules/x/i.js', 'x\0y']) await assert.rejects(open(made([{ path, bytes: 1 }], 'x')), /not allowed/, path);
  await assert.rejects(open(made([{ path: '.env', bytes: 1 }], 'x')), /passwords or keys/);
  await assert.rejects(open(made([{ path: 'x', bytes: 0, link: '../../a/SKILL.md' }])), /outside the skill/);
  // Nothing is written before the whole list is checked.
  const outside = async () => (await readdir(f.root)).filter(name => !/^(a|in\d+)$/.test(name));
  for (const files of [[{ path: 'd', bytes: 0, link: '..' }, { path: 'd/new/x', bytes: 0, link: 'y' }], [{ path: 'd', bytes: 0, link: '../..' }, { path: 'D/x', bytes: 0, link: 'y' }],
    [{ path: 'd', bytes: 0, link: 'e' }, { path: 'd/x', bytes: 0, link: 'y' }], [{ path: 'x', bytes: 0, link: '/tmp' }], [{ path: 'x', bytes: 0, link: 'a/../../y' }]]) {
    await assert.rejects(open(made(files)), /same name|outside the skill/, JSON.stringify(files));
    await assert.rejects(lstat(join(f.root, `in${count - 1}`)), /ENOENT/);
  }
  assert.deepEqual(await outside(), []);
  // Through a link of its own, a file would land outside.
  await assert.rejects(open(made([{ path: 'd', bytes: 0, link: '..' }, { path: 'd/x', bytes: 1 }], 'x')), /same name|outside/);
  await assert.rejects(open(made([{ path: 'x', bytes: 1 }, { path: 'x', bytes: 1 }], 'xy')), /same name/);
});

test('two names that a disk without upper and lower case takes for one are refused before anything is written', async t => {
  const f = await folder(t);
  for (const [index, [one, other]] of [['Notes.md', 'notes.md'], ['docs/A.md', 'docs/a.md'], ['\u00c9.md', 'e\u0301.md'], ['Docs', 'docs/a.md']].entries()) {
    const head = Buffer.from(JSON.stringify([one, other].map(path => ({ path, bytes: 1 })))), size = Buffer.alloc(4);
    size.writeUInt32BE(head.length);
    const to = join(f.root, `case${index}`);
    await assert.rejects(unpackSkill(Buffer.concat([size, head, Buffer.from('xy')]), to, { hash: '', content: '' }), /same name on this disk/, one);
    await assert.rejects(lstat(to), /ENOENT/);
  }
});

test('what stays on a computer moves into the new version, where its folder still exists', async t => {
  const f = await folder(t);
  await f.write('old/SKILL.md', 'old');
  await f.write('old/.git/hooks/x', 'hook', 0o755);
  await f.write('old/gone/node_modules/x.js', 'x');
  await f.write('new/SKILL.md', 'new');
  await keepIgnored(await readTree(join(f.root, 'old'), false), join(f.root, 'new'));
  assert.deepEqual((await readTree(join(f.root, 'new'), false)).files.map(file => file.path), ['.git/hooks/x', 'SKILL.md']);
  assert.equal(await readFile(join(f.root, 'new/SKILL.md'), 'utf8'), 'new');
});
