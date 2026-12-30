import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { isTmuxAvailable, tmuxProgramState } from './tmux.js';

const uid = process.getuid?.() ?? 0, windows = process.platform === 'win32' ? 'POSIX only' : false;
const server = (pid: number, user = uid, name = 'tmux') => `${String(pid).padStart(7)} ${user} ${name} -L ftown -f /home/me/my files/tmux.conf new-session -d -s ftown-other -c /work\n`;
const OTHERS = `      1     0 /sbin/init\n     40 ${uid} tmux -L ftown attach-session -t =ftown-other\n     41 ${uid} tmux new-session -s mine\n     42 ${uid} sh -c tmux -L ftown -f x new-session y\n`;
const failure = (stderr: string, more: object = {}) => Object.assign(new Error('failed'), { code: 1, stderr, ...more });
const NONE = failure("can't find session: ftown-s\n"), NO_SERVER = failure('no server running on /tmp/tmux-1/ftown\n'),
  NO_SOCKET = failure('error connecting to /tmp/tmux-1/ftown (No such file or directory)\n'), NO_TMUX = failure('', { code: 'ENOENT' });

const state = (has: Error | undefined, list: string | Error, pid: string | Error = '7') => tmuxProgramState('s', {
  tmux: async args => {
    if (args[0] === 'has-session') { assert.deepEqual(args, ['has-session', '-t', '=ftown-s']); if (has) throw has; return ''; }
    if (pid instanceof Error) throw pid; return `${pid}\n${pid}\n`;
  },
  processes: async () => { if (list instanceof Error) throw list; return list; },
});

test('a program is gone only if tmux says so and no other server of ftown is there', { skip: windows }, async () => {
  assert.equal(await state(undefined, OTHERS), 'there');
  assert.equal(await state(NONE, OTHERS + server(7)), 'gone');
  for (const none of [NO_SERVER, NO_SOCKET, NO_TMUX]) {
    assert.equal(await state(none, OTHERS), 'gone');
    assert.equal(await state(none, OTHERS + server(8, uid + 1)), 'gone', 'the server of another user');
    for (const name of ['tmux', '/opt/homebrew/bin/tmux']) assert.equal(await state(none, OTHERS + server(8, uid, name)), 'unknown', 'a server that has lost its socket');
  }
  assert.equal(await state(NONE, OTHERS + server(7) + server(8)), 'unknown');
  assert.equal(await state(NONE, OTHERS), 'unknown', 'the list does not show the server that answered');
});

test('without a clear answer nobody knows', { skip: windows }, async () => {
  for (const said of [failure('', { killed: true, signal: 'SIGTERM', code: null }), failure('error connecting to /tmp/tmux-1/ftown (Permission denied)\n'), failure('server exited unexpectedly\n'), failure('')]) {
    assert.equal(await state(said, OTHERS), 'unknown');
  }
  assert.equal(await state(NONE, new Error('no ps')), 'unknown');
  assert.equal(await state(NONE, OTHERS + server(7), new Error('gone meanwhile')), 'unknown');
});

/** The real tmux and the real ps, in a folder of its own. Servers of other tests and of the person's own ftown are left out of the list. */
test('real tmux: there, gone, a server without its socket, and a second one beside it', { skip: windows || (process.env.CI !== 'true' && !isTmuxAvailable() ? 'needs tmux' : false), timeout: 60_000 }, async t => {
  const root = mkdtempSync('/tmp/ftown-state-'), before = process.env.TMUX_TMPDIR, pids: string[] = [];
  process.env.TMUX_TMPDIR = root;
  t.after(() => {
    if (before === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = before;
    for (const pid of pids) try { process.kill(Number(pid)); } catch { /* It has ended. */ }
    rmSync(root, { recursive: true, force: true });
  });
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', 'ftown', '-f', '/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const start = (id: string) => { tmux('new-session', '-d', '-s', `ftown-${id}`, 'sleep 600'); const pid = tmux('list-sessions', '-F', '#{pid}').split('\n')[0]; if (!pids.includes(pid)) pids.push(pid); };
  const now = (id: string) => tmuxProgramState(id, { processes: async () => {
    const { stdout } = await promisify(execFile)('ps', ['-axww', '-o', 'pid=,uid=,args='], { maxBuffer: 64 * 1024 * 1024 });
    return stdout.split('\n').filter(line => !line.includes('-L ftown') || pids.includes(line.trim().split(/\s+/)[0])).join('\n');
  } });
  assert.equal(await now('one'), 'gone', 'no server yet');
  start('one');
  assert.equal(await now('one'), 'there');
  assert.equal(await now('two'), 'gone');
  // A clean-up of /tmp.
  const folder = join(root, `tmux-${uid}`), socket = join(folder, 'ftown');
  renameSync(socket, join(folder, 'away'));
  assert.equal(await now('one'), 'unknown');
  start('two');
  assert.equal(pids.length, 2);
  assert.equal(await now('one'), 'unknown', 'only the second server answers');
  tmux('kill-server');
  assert.equal(await now('one'), 'unknown', 'the second has ended, the first lives');
});
