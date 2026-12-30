import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { endRefusedStart, ftownTmuxServers, inContainer, isTmuxAvailable, lookForTmuxPrograms, lookUntilSure, serversInPs, tmuxProgramState } from './tmux.js';
import { endTmuxServer } from '../../scripts/test-env/tmux-server.mjs';

const uid = process.getuid?.() ?? 0, windows = process.platform === 'win32' ? 'POSIX only' : false;
const server = (pid: number, user = uid, name = 'tmux') => `${String(pid).padStart(7)} ${user} ${name} -L ftown -f /home/me/my files/tmux.conf new-session -d -s ftown-other -c /work\n`;
const OTHERS = `      1     0 /sbin/init\n     40 ${uid} tmux -L ftown attach-session -t =ftown-other\n     41 ${uid} tmux new-session -s mine\n     42 ${uid} sh -c tmux -L ftown -f x new-session y\n`;
const failure = (stderr: string, more: object = {}) => Object.assign(new Error('failed'), { code: 1, stderr, ...more });
const NO_SERVER = failure('no server running on /tmp/tmux-1/ftown\n'), NO_SOCKET = failure('error connecting to /tmp/tmux-1/ftown (No such file or directory)\n'), NO_TMUX = failure('', { code: 'ENOENT' });

/** `at`: what tmux answers at each place, first at its usual one. `places`: the folder of each server that is not at the usual one. */
const look = (at: Record<string, string | Error>, servers: string[] | Error, places: Record<string, string> = {}) => lookForTmuxPrograms({
  list: async where => { const said = at[where.join(' ')] ?? NO_SOCKET; if (said instanceof Error) throw said; return said; },
  servers: async () => { if (servers instanceof Error) throw servers; return servers; },
  place: async pid => places[pid],
});
const USUAL = '-L ftown', state = async (id: string, ...asked: Parameters<typeof look>) => tmuxProgramState(id, () => look(...asked));

test('a program is gone only if no server of ftown is there that nobody can ask', { skip: windows }, async () => {
  const one = { [USUAL]: '7 ftown-a\n7 ftown-b\n7 other\n' };
  assert.equal(await state('a', one, ['7']), 'there');
  assert.equal(await state('c', one, ['7']), 'gone');
  for (const none of [NO_SERVER, NO_SOCKET, NO_TMUX]) {
    assert.equal(await state('a', { [USUAL]: none }, []), 'gone');
    assert.equal(await state('a', { [USUAL]: none }, ['8']), 'unknown', 'a server that has lost its socket');
  }
  assert.equal(await state('c', one, ['7', '8']), 'unknown');
  assert.equal(await state('a', one, ['7', '8']), 'there');
  assert.equal(await state('c', one, []), 'unknown', 'the list does not show the server that answered');
});

test('a server at another place is asked there, and only that very one may answer', { skip: windows }, async () => {
  const at = { [USUAL]: '7 ftown-a\n', '-S /lab/ftown': '8 ftown-b\n' };
  assert.equal(await state('c', at, ['7', '8'], { 8: '/lab' }), 'gone', 'a second home is harmless');
  assert.equal(await state('b', at, ['7', '8'], { 8: '/lab' }), 'unknown', 'it runs, but not here');
  assert.equal(await state('c', { ...at, '-S /lab/ftown': '9 ftown-b\n' }, ['7', '8'], { 8: '/lab' }), 'unknown');
  assert.equal(await state('c', { [USUAL]: '7 ftown-a\n', '-S /own/ftown': '7 ftown-a\n' }, ['7', '8'], { 8: '/own' }), 'unknown', 'a second server has taken its place');
});

test('without a clear answer nobody knows', { skip: windows }, async () => {
  for (const said of [failure('', { killed: true, signal: 'SIGTERM', code: null }), failure('error connecting to /tmp/tmux-1/ftown (Permission denied)\n'), failure('server exited unexpectedly\n'), failure(''), '']) {
    assert.equal(await state('a', { [USUAL]: said }, []), 'unknown');
  }
  assert.equal(await state('a', { [USUAL]: NO_SERVER }, new Error('no list')), 'unknown');
});

test('an unsure look is taken again, a few times, and a sure one is not', async () => {
  const run = async (unsure: number) => { let looks = 0; const waits: number[] = [], seen = await lookUntilSure(5, async () => ({ here: new Set<string>(), elsewhere: new Set<string>(), ...(++looks <= unsure ? { unsure: 'busy' } : {}) }), async ms => { waits.push(ms); }); return [looks, waits.length, seen.unsure]; };
  assert.deepEqual(await run(0), [1, 0, undefined]);
  assert.deepEqual(await run(2), [3, 2, undefined]);
  assert.deepEqual(await run(99), [5, 4, 'busy']);
});

test('a server in a container is not one of this computer', async () => {
  const spaces: Record<string, string> = { self: 'pid:[1]', 7: 'pid:[1]', 8: 'pid:[2]' };
  const inside = (pid: string) => inContainer(pid, async of => { if (!spaces[of]) throw new Error('EACCES'); return spaces[of]; });
  assert.deepEqual([await inside('7'), await inside('8'), await inside('9')], [false, true, false]);
});

test('servers in the lines of ps: those of this user, however tmux was called, and no clients', () => {
  assert.deepEqual(serversInPs(OTHERS + server(7) + server(8, uid + 1) + server(9, uid, '/opt/homebrew/bin/tmux'), uid), ['7', '9']);
});

/** The real tmux and the real processes, in a folder of its own. Servers of other tests and of the person's own ftown are left out of the list. */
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
  const now = (id: string) => tmuxProgramState(id, () => lookForTmuxPrograms({ servers: async () => (await ftownTmuxServers()).filter(pid => pids.includes(pid)) }));
  assert.equal(await now('one'), 'gone', 'no server yet');
  start('one');
  assert.equal(await now('one'), 'there');
  assert.equal(await now('two'), 'gone');
  assert.ok((await ftownTmuxServers()).includes(pids[0]), 'the server is known by its process');
  // tmux has refused a part of a start only, and the program runs.
  start('refused');
  assert.equal(await endRefusedStart('refused', async () => 'unknown'), false);
  start('refused');
  assert.equal(await endRefusedStart('refused', now), true);
  assert.deepEqual([await now('refused'), await now('one')], ['gone', 'there']);
  // A clean-up of /tmp.
  const folder = join(root, `tmux-${uid}`), socket = join(folder, 'ftown');
  renameSync(socket, join(folder, 'away'));
  assert.equal(await now('one'), 'unknown');
  start('two');
  assert.equal(pids.length, 2);
  assert.equal(await now('one'), 'unknown', 'only the second server answers');
  endTmuxServer(root);
  assert.throws(() => tmux('list-sessions'), 'the second server has ended');
  assert.equal(await now('one'), 'unknown', 'the second has ended, the first lives');
  // The first one's socket is back, but at the place of another ftown.
  if (process.platform === 'linux') {
    const lab = join(root, 'lab'); mkdirSync(lab);
    process.env.TMUX_TMPDIR = lab; start('three'); process.env.TMUX_TMPDIR = root;
    process.kill(Number(pids[0])); pids.shift();
    while ((await ftownTmuxServers()).some(pid => pid !== pids.at(-1) && pids.includes(pid))) await new Promise(done => setTimeout(done, 20));
    assert.equal(await now('three'), 'unknown', 'it runs in the other place');
    assert.equal(await now('four'), 'gone', 'the other place is asked, and does not know it');
  }
});
