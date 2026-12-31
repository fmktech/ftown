import { spawn, spawnSync } from 'node:child_process';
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

  it('finds it by lsof too, whatever stands in the name of the folder and in whatever language ftown was started', { skip: process.platform === 'win32' }, async (t) => {
    // A Mac always has it. The next test needs none.
    if (spawnSync('lsof', ['-v']).error) { assert.notEqual(process.platform, 'darwin'); t.diagnostic('no lsof on this computer'); return; }
    const root = await folder(t), before = process.env.LC_ALL; t.after(async () => { if (before === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = before; });
    for (const name of ['plain', 'Área ü', 'line\nbreak', 'back\\slash', 'back\\x41', 'tab\tstop', 'ctl\u0001', 'del\u007f', 'hat^A', '\u{1f33f}\u202e']) {
      const at = join(root, name); await mkdir(join(at, 'deep'), { recursive: true });
      const child = spawn(process.execPath, ['-e', 'process.stdout.write("up"); process.stdin.resume()'], { cwd: join(at, 'deep'), stdio: ['pipe', 'pipe', 'ignore'] }), over = once(child, 'exit');
      try {
        await once(child.stdout, 'data');
        for (const language of ['C', 'C.UTF-8']) { process.env.LC_ALL = language; assert.deepEqual(await programsIn(at, { platform: 'darwin' }), [child.pid], `${JSON.stringify(name)} in ${language}`); }
        assert.deepEqual(await programsIn(join(root, `${name}-2`), { platform: 'darwin' }), []);
      } finally { child.kill(); await over; }
    }
    assert.deepEqual(await programsIn(join(root, 'AREA U'), { platform: 'darwin' }), []);
  });

  it('reads what a Mac writes, and refuses a name that nobody can read', { skip: process.platform === 'win32' }, async (t) => {
    const bin = await folder(t), path = process.env.PATH; t.after(async () => { process.env.PATH = path; });
    process.env.PATH = `${bin}:${path}`;
    const says = async (lines: string) => { await writeFile(join(bin, 'out'), lines); await writeFile(join(bin, 'lsof'), `#!/bin/sh\ncat '${bin}/out'\n`, { mode: 0o755 }); };
    const ask = (at: string) => programsIn(at, { platform: 'darwin', self: 7 });
    // The accent as a letter of its own, as the disk of a Mac may have it.
    await says('p7\nfcwd\nn/\np8\nfcwd\nn/Users/me/A\\xcc\\x81rea/x\n'); assert.deepEqual(await ask('/Users/me/\u00c1rea'), [8]); assert.deepEqual(await ask('/users/me/\u00e1rea'), [8]); assert.deepEqual(await ask('/Users/me/Area'), []);
    // A backslash that this lsof left as it is.
    await says('p7\nfcwd\nn/\np8\nfcwd\nn/Users/me/a\\new/x\n'); assert.deepEqual(await ask('/Users/me/a\\new'), [8]); assert.deepEqual(await ask('/Users/me/a\new'), [8]);
    await says('p7\nfcwd\nn/\np8\nfcwd\nn/Users/me/\\q\n'); await assert.rejects(ask('/Users/me/w'), /cannot be read/);
    await says('p7\nfcwd\nn/\n'); await assert.rejects(ask('/Users/me/\uFFFD'), /cannot be read/);
    await says('p8\nfcwd\nn/x\n'); await assert.rejects(ask('/w'), /not complete/);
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

  it('leaves out the person\'s own service manager with a right that ftown lacks, and nobody else who does not tell', async (t) => {
    // systemd --user has one capability more than ftown on newer systems (Ubuntu 26.04), and Linux then keeps its folder from ftown.
    const proc = await folder(t), uid = process.getuid?.() ?? 0, look = { platform: 'linux' as const, proc, self: 7, uid };
    const user = `/user.slice/user-${uid}.slice`, manager = `0::${user}/user@${uid}.service/init.scope\n`, wake = '0000000800000000', none = '0000000000000000';
    await mkdir(join(proc, '7')); await symlink('/elsewhere', join(proc, '7/cwd')); await mkdir(join(proc, '8')); await writeFile(join(proc, '8/cwd'), '');
    const status = (pid: number, permitted: string, effective: string) => writeFile(join(proc, `${pid}/status`), `Name:\tx\nCapInh:\t${wake}\nCapPrm:\t${permitted}\nCapEff:\t${effective}\nCapBnd:\t000001ffffffffff\n`);
    const set = async (group: string | null, theirs: string, ours: string) => { await rm(join(proc, '8/cgroup'), { force: true }); if (group !== null) await writeFile(join(proc, '8/cgroup'), group); await status(8, theirs, none); await status(7, 'ffffffffffffffff', ours); };
    const leftOut = async (why: string) => assert.deepEqual(await programsIn('/w', look), [], why), refuses = (why: string) => assert.rejects(programsIn('/w', look), /process 8 \(systemd\) does not tell/, why);
    await writeFile(join(proc, '8/comm'), 'systemd\n');

    await refuses('neither rights nor place are known');
    await set(manager, wake, none); await leftOut('the manager with one right more');
    let asked = 0; const second = async (path: string) => { if (path.includes('/7/')) return '/elsewhere'; if (asked++) return '/w/deep'; throw Object.assign(new Error('refused'), { code: 'EACCES' }); };
    assert.deepEqual(await programsIn('/w', { ...look, readFolder: second }), [8], 'one that tells at the second look');
    await set(manager, '0000000800000400', '0000000000000400'); await leftOut('ftown has a right itself, the manager that one and one more');
    await set(manager, '0000000000000400', wake); await leftOut('each has one that the other lacks');
    for (const [theirs, ours, why] of [[none, none, 'no rights at all'], [wake, wake, 'the same right'], [wake, '0000000800000400', 'fewer than ftown'], ['', none, 'not told'], ['zz', none, 'not a number'], [wake, '', 'its own not told']]) { await set(manager, theirs, ours); await refuses(why); }
    await set(manager, wake, none); await rm(join(proc, '8/status')); await refuses('no status');
    await set(manager, wake, none); await rm(join(proc, '7/status')); await refuses('no status of ftown');
    for (const group of [null, '', `1:name=systemd:${user}/user@${uid}.service/init.scope\n`, `0::${user}/session-3.scope\n`, `0::${user}/user@${uid}.service/app.slice/x.service\n`, `${manager.trim()}/below\n`,
      `0::/user.slice/user@${uid}1.service/init.scope\n`, `0::/user.slice/xuser@${uid}.service/init.scope\n`, '0::/init.scope\n', '0::/system.slice/ftown-bridge.service\n', '0::/system.slice/other.service\n']) { await set(group, wake, none); await refuses(String(group)); }
  });

  it('believes a refusal only when a second look says the same: a program may end or become another in between', async (t) => {
    const proc = await folder(t), look = { platform: 'linux' as const, proc, self: 7, uid: process.getuid?.() ?? 0 };
    await mkdir(join(proc, '7')); await symlink('/elsewhere', join(proc, '7/cwd')); await mkdir(join(proc, '8')); await writeFile(join(proc, '8/cwd'), '');
    const refused = Object.assign(new Error('refused'), { code: 'EACCES' });
    const answers = (...list: Array<string | Error>) => async (path: string) => { if (path.includes('/7/')) return '/elsewhere'; const next = list.shift()!; if (typeof next === 'string') return next; throw next; };
    assert.deepEqual(await programsIn('/w', { ...look, readFolder: answers(refused, Object.assign(new Error('gone'), { code: 'ENOENT' })) }), []);
    assert.deepEqual(await programsIn('/w', { ...look, readFolder: answers(refused, '/w/deep') }), [8]);
    await assert.rejects(programsIn('/w', { ...look, readFolder: answers(refused, refused) }), /process 8 does not tell/);
  });
});
