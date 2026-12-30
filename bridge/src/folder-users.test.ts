import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isInside, programsIn } from './folder-users.js';

async function folder(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ftown-users-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

describe('who works in a folder', () => {
  it('knows inside from beside', () => {
    for (const path of ['/a/b', '/a/b/', '/a/b/c', '/a/b/..c']) assert.equal(isInside(path, '/a/b'), true, path);
    for (const path of ['/a', '/', '/a/bc', '/a/b-2/c', '/a/c']) assert.equal(isInside(path, '/a/b'), false, path);
  });

  it('finds a real program in it or below it, and no other', { skip: process.platform !== 'linux' && process.platform !== 'darwin' }, async (t) => {
    const root = await folder(t); await mkdir(join(root, 'w/deep'), { recursive: true }); await mkdir(join(root, 'w-2'));
    const start = async (cwd: string) => { const child = spawn(process.execPath, ['-e', 'process.stdout.write("up"); process.stdin.resume()'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] }); t.after(async () => { const over = once(child, 'exit'); child.kill(); await over; }); await once(child.stdout, 'data'); return child.pid!; };
    const below = await start(join(root, 'w/deep')); await start(join(root, 'w-2'));
    assert.deepEqual(await programsIn(join(root, 'w')), [below]);
  });

  it('refuses to say "nobody" when the look fails: no list, a list without ftown itself, an own program that does not tell', async (t) => {
    const proc = await folder(t), uid = process.getuid?.() ?? 0, look = { platform: 'linux' as const, proc, self: 7 };
    await assert.rejects(programsIn('/w', { ...look, proc: join(proc, 'none') }));
    await assert.rejects(programsIn('/w', { ...look, uid }), /not complete/);
    await mkdir(join(proc, '7')); await symlink('/elsewhere', join(proc, '7/cwd')); await mkdir(join(proc, 'sys')); await mkdir(join(proc, '8'));
    assert.deepEqual(await programsIn('/w', { ...look, uid }), []);
    // Not a link: reading it fails, as for a program that keeps its folder to itself.
    await writeFile(join(proc, '8/cwd'), '');
    await assert.rejects(programsIn('/w', { ...look, uid }), /process 8 does not tell/);
    // The same of somebody else: no reason to refuse.
    assert.deepEqual(await programsIn('/w', { ...look, uid: uid + 1 }), []);
    await assert.rejects(programsIn('/w', { ...look, platform: 'win32' }), /does not tell/);
  });
});
