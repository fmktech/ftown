/** No test may reach the tmux server of the person, which holds all agents. */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { reachesRealTmux } from '../../scripts/test-env/guard-tmux.mjs';
import { createTmuxSession, isTmuxAvailable } from './tmux.js';

const windows = process.platform === 'win32', REFUSED = /would reach the real tmux server/;
const list = ['-L', 'ftown-guard-test', 'list-sessions'];

test('a call is refused when tmux would take its default place', { skip: windows }, t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-guard-')), link = join(root, 'link'); symlinkSync('/tmp', link);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [args, env, real] of [
    [list, {}, true], [list, { TMUX_TMPDIR: '' }, true], [list, { TMUX_TMPDIR: join(root, 'gone') }, true], [list, { TMUX_TMPDIR: '/tmp' }, true], [list, { TMUX_TMPDIR: link }, true],
    [list, { TMUX_TMPDIR: root }, false], [['-V'], {}, false],
    [['-S', '/tmp/tmux-1/ftown', 'list-sessions'], { TMUX_TMPDIR: root }, true], [['-S', join(link, 'tmux-1/ftown'), 'list-sessions'], {}, true],
    [['-S', join(root, 'tmux-1/ftown'), 'list-sessions'], {}, false], [['-S', join(root, 's'), 'list-sessions'], {}, false],
    [['-f', '/dev/null', '-S', '/tmp/tmux-1/ftown', 'list-sessions'], { TMUX_TMPDIR: root }, true], [['-S/tmp/tmux-1/ftown', 'list-sessions'], { TMUX_TMPDIR: root }, true],
    [['-f', '/dev/null', '-S', join(root, 's'), 'list-sessions'], {}, false],
    // -S inside the command of a session is not the socket.
    [['-L', 'ftown', 'new-session', '-S', join(root, 's')], {}, true],
  ] as const) assert.equal(reachesRealTmux(args, env), real, `${args.join(' ')} ${JSON.stringify(env)}`);
});

test('every way to start a program is watched, before anything starts', { skip: windows }, async () => {
  const env = { PATH: process.env.PATH };
  for (const start of [() => execFileSync('tmux', list, { env }), () => spawnSync('/usr/bin/tmux', list, { env }), () => spawn('tmux', list, { env }), () => execFile('tmux', list, { env })]) assert.throws(start, REFUSED);
  let refused!: Promise<unknown>;
  assert.doesNotThrow(() => { refused = promisify(execFile)('tmux', list, { env }); }, 'as a program that cannot be started: the promise is rejected');
  await assert.rejects(refused, REFUSED);
  // As it happened: the folder is in the environment of the test, but not in that of the call.
  await assert.rejects(createTmuxSession({ sessionId: 'guard', command: 'true', cwd: tmpdir(), cols: 80, rows: 24, env: {} }), REFUSED);
});

test('other programs are started as always', { skip: windows }, async () => {
  const args = ['-c', 'printf out; printf err >&2'];
  assert.deepEqual(await promisify(execFile)('sh', args), { stdout: 'out', stderr: 'err' });
  // The promise has the program on it, so that it can be written to.
  const reads = promisify(execFile)('sh', ['-c', 'read a; echo "got $a"'], { timeout: 10_000 });
  reads.child.stdin!.end('one\n');
  assert.deepEqual(await reads, { stdout: 'got one\n', stderr: '' });
  assert.equal(String(execFileSync('sh', args, { stdio: ['ignore', 'pipe', 'ignore'] })), 'out');
  const both = spawnSync('sh', args); assert.deepEqual([String(both.stdout), String(both.stderr)], ['out', 'err']);
  assert.deepEqual(await new Promise(resolve => execFile('sh', args, (error, out, err) => resolve([error, out, err]))), [null, 'out', 'err']);
});

test('a tmux server that a test forgot ends with it', { skip: windows || (process.env.CI !== 'true' && !isTmuxAvailable() ? 'needs tmux' : false), timeout: 30_000 }, async t => {
  const isolate = fileURLToPath(new URL('../../scripts/test-env/isolate-process.mjs', import.meta.url));
  const [pid, folder] = JSON.parse(execFileSync(process.execPath, ['--import', isolate, '--input-type=module', '-e', `
    import { execFileSync } from 'node:child_process';
    const tmux = (...args) => String(execFileSync('tmux', ['-L', 'ftown', '-f', '/dev/null', ...args]));
    tmux('new-session', '-d', '-s', 'forgotten', 'sleep 600');
    console.log(JSON.stringify([Number(tmux('display-message', '-p', '#{pid}')), process.env.TMUX_TMPDIR]));`], { encoding: 'utf8' })) as [number, string];
  const lives = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(() => { if (lives()) process.kill(pid); });
  assert.notEqual(folder, process.env.TMUX_TMPDIR);
  assert.equal(existsSync(folder), false);
  // tmux answers before the server has gone.
  while (lives()) await delay(20, undefined, { signal: t.signal });
});
