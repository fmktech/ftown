/** What a program says just before its end stays on its terminal, with a real tmux on a server of its own. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import xterm from '@xterm/headless';
import type { IPty } from 'node-pty';
import { ProcessRunner } from './claude-runner.js';
import { __resetSessionShellResolverForTest, __setSessionShellResolverForTest, createTmuxSession, endRefusedStart, isTmuxAvailable, isTmuxProgramOver, takeTmuxEnd } from './tmux.js';
import { waitUntil } from './wait-until.test.js';
import { endTmuxServer } from '../../scripts/test-env/tmux-server.mjs';

const options = { skip: !isTmuxAvailable() && process.env.CI !== 'true' ? 'tmux is not installed' : false, timeout: 60_000 };

async function tmuxOfItsOwn(t: TestContext) {
  const id = randomUUID(), root = await mkdtemp(join(tmpdir(), 'ftown-last-')), previous = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, HOME: process.env.HOME };
  Object.assign(process.env, { TMUX_TMPDIR: root, HOME: root });
  const runners: ProcessRunner[] = [], pages: InstanceType<typeof xterm.Terminal>[] = [];
  const sessions = () => { try { return String(execFileSync('tmux', ['-L', 'ftown', 'list-sessions', '-F', '#{session_name}'], { stdio: ['ignore', 'pipe', 'ignore'] })).trim(); } catch { return ''; } };
  t.after(async () => {
    for (const runner of runners) runner.stopAll();
    endTmuxServer(root);
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    for (const page of pages) page.dispose();
    await rm(root, { recursive: true, force: true });
  });
  /** A bridge, and a page that sees all of its output. */
  const bridge = (dependencies: ConstructorParameters<typeof ProcessRunner>[0] = {}) => {
    const runner = new ProcessRunner(dependencies), page = new xterm.Terminal({ cols: 80, rows: 10, scrollback: 5000, allowProposedApi: true }), ends: string[] = [];
    let raw = '';
    runners.push(runner); pages.push(page);
    runner.on('data', (_id, data) => { raw += data; page.write(data); });
    runner.on('complete', () => ends.push('complete')); runner.on('error', (_id, error) => ends.push(error.message));
    const lines = async () => {
      await new Promise<void>(resolve => page.write('', resolve));
      const buffer = page.buffer.active, all = Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)!.translateToString(true));
      while (all.length && !all.at(-1)) all.pop();
      return all;
    };
    return { runner, page, ends, raw: () => raw, lines, run: (command: string) => runner.run(id, command, { workingDir: root, cols: 80, rows: 10 }),
      ended: async () => { await waitUntil(() => ends.length > 0); return ends; } };
  };
  return { id, root, bridge, sessions };
}

for (const [how, last, end] of [
  ['with 0', 'exit 0', 'complete'],
  ['with 3', 'exit 3', 'Process exited with code 3'],
  ['by KILL', 'kill -9 $$', 'Process ended by SIGKILL'],
  ['with 1 in the place of its shell', "exec /bin/sh -c 'exit 1'", 'Process exited with code 1'],
] as const) test(`the last sentence of a program that ends ${how} stays, and how it ended is told`, options, async t => {
  const { bridge, sessions } = await tmuxOfItsOwn(t), b = bridge();
  b.run(`printf 'the last sentence\\n'; ${last}`);
  assert.deepEqual(await b.ended(), [end]);
  assert.deepEqual(await b.lines(), ['the last sentence']);
  assert.doesNotMatch(b.raw(), /\[(exited|detached)/);
  assert.equal(b.page.buffer.active.type, 'normal', 'the page can scroll');
  assert.equal(sessions(), '', 'nothing of it stays in tmux');
});

test('lines above the last screen, colours, line drawing, wide letters and long lines stay as they were', options, async t => {
  const { bridge, root } = await tmuxOfItsOwn(t), b = bridge(), long = 'x'.repeat(100), edge = 'y'.repeat(80);
  await writeFile(join(root, 'program.cjs'), `
    for (let i = 0; i < 30; i++) console.log('line ' + i);
    console.log('${long}'); console.log('${edge}'); console.log('\\x1b(0lqk\\x1b(B \\x1b[31mred\\x1b[m \u4e2d\u6587 end'); process.exitCode = 3;
  `);
  b.run(`exec '${process.execPath}' '${join(root, 'program.cjs')}'`);
  assert.deepEqual(await b.ended(), ['Process exited with code 3']);
  assert.deepEqual(await b.lines(), [...Array.from({ length: 30 }, (_, i) => `line ${i}`), 'x'.repeat(80), 'x'.repeat(20), edge, '\u250c\u2500\u2510 red \u4e2d\u6587 end']);
  const buffer = b.page.buffer.active, row = Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)!).find(line => line.translateToString().includes('red'))!;
  assert.deepEqual([row.getCell(4)!.getFgColor(), row.getCell(8)!.isFgDefault()], [1, true]);
  b.page.resize(120, 10);
  assert.ok((await b.lines()).includes(long), 'a wider page shows a long line in one');
});

test('a full-screen program that is killed leaves the screen that was seen', options, async t => {
  const { bridge } = await tmuxOfItsOwn(t), b = bridge();
  b.run("printf 'below\\n\\033[?1049h\\033[2J\\033[3;5Hin full screen'; kill -9 $$");
  assert.deepEqual(await b.ended(), ['Process ended by SIGKILL']);
  assert.deepEqual((await b.lines()).slice(-3), ['', '', '    in full screen']);
});

test('a history that is too long gives way to the last screen', options, async t => {
  const { bridge, root } = await tmuxOfItsOwn(t), b = bridge();
  await writeFile(join(root, 'program.cjs'), "let all = ''; for (let i = 0; i < 1200; i++) { for (let k = 0; k < 60; k++) all += `\\x1b[3${k % 7}mz`; all += '\\x1b[m\\n'; } process.stdout.write(all + 'the last sentence\\n');");
  b.run(`exec '${process.execPath}' '${join(root, 'program.cjs')}'`);
  assert.deepEqual(await b.ended(), ['complete']);
  const lines = await b.lines();
  assert.equal(lines.at(-1), 'the last sentence'); assert.equal(lines.length, 9);
});

test('a program that ended before the client was attached is not taken for a running one', options, async t => {
  const { bridge, id, sessions } = await tmuxOfItsOwn(t);
  const b = bridge({ createTmuxSession: async o => { await createTmuxSession(o); await over(id); } });
  b.run("printf 'the last sentence\\n'; exit 3");
  assert.deepEqual(await b.ended(), ['Process exited with code 3']);
  assert.deepEqual(await b.lines(), ['the last sentence']);
  assert.equal(sessions(), '');
});

test('a program that ended while no bridge was there tells its end and its last words to the next one', options, async t => {
  const { bridge, id, root } = await tmuxOfItsOwn(t), one = bridge(), two = bridge();
  const go = join(root, 'go');
  one.run(`echo READY; while [ ! -e '${go}' ]; do sleep 0.05; done; printf 'the last sentence\\n'; exit 3`);
  await waitUntil(() => one.raw().includes('READY'));
  one.runner.stopAll(); await waitUntil(() => !one.runner.isRunning(id));
  await writeFile(go, ''); await over(id);
  assert.deepEqual(one.ends, []);
  assert.equal(two.runner.reattach(id), true);
  assert.deepEqual(await two.ended(), ['Process exited with code 3']);
  assert.deepEqual(await two.lines(), ['READY', 'the last sentence']);
});

test('a program that is started again at its end keeps its new session', options, async t => {
  const { bridge, id, sessions } = await tmuxOfItsOwn(t), b = bridge();
  let again = 0;
  b.runner.on('complete', () => { if (again++ < 5) b.run('exit 0'); else b.run('echo AGAIN; while :; do sleep 1; done'); });
  b.run('exit 0');
  await waitUntil(() => b.raw().includes('AGAIN'));
  assert.equal(sessions(), `ftown-${id}`); assert.equal(b.runner.isRunning(id), true); assert.equal(b.ends.length, 6);
});

async function over(id: string): Promise<void> {
  let is = false;
  await waitUntil(() => { void isTmuxProgramOver(id).then(value => { is ||= value; }); return is; });
}

/** The processes of a session: the first one of its terminal and all below it. */
function processes(id: string): number[] {
  const first = Number(execFileSync('tmux', ['-L', 'ftown', 'display-message', '-p', '-t', `=ftown-${id}:`, '#{pane_pid}'], { encoding: 'utf8' }));
  const all = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const found = [first];
  for (const parent of found) for (const [pid, above] of all) if (above === parent) found.push(pid);
  return found;
}
const gone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('nothing of a session stays behind after its own end, a stop and another start', options, async t => {
  const { bridge, id, root, sessions } = await tmuxOfItsOwn(t), b = bridge();
  const go = join(root, 'go'), command = (run: string) => `echo ${run} $PPID; while [ ! -e '${go}' ]; do sleep 0.05; done; exit 3`;
  // Each run has its own word: tmux may draw the screen of the one before again.
  const ready = async (run: string) => { await waitUntil(() => b.raw().includes(run)); const found = processes(id); assert.ok(found.length >= 2, `${found}`); return found; };
  b.run(command('FIRST')); const first = await ready('FIRST');
  b.run(command('SECOND')); await waitUntil(() => first.every(gone)); // another start
  const second = await ready('SECOND');
  b.runner.stop(id); await waitUntil(() => second.every(gone)); // a stop or a removal
  assert.equal(sessions(), ''); assert.deepEqual(b.ends, []);
  b.run(command('THIRD')); const third = await ready('THIRD');
  await writeFile(go, ''); assert.deepEqual(await b.ended(), ['Process exited with code 3']);
  await waitUntil(() => third.every(gone)); assert.equal(sessions(), '');
});

test('a session of an older version that runs over an update ends as it did there', options, async t => {
  const { bridge, id, root } = await tmuxOfItsOwn(t), b = bridge(), go = join(root, 'go'), exit = join(tmpdir(), `ftown-exit-${id}`);
  const inner = `trap 'printf "%s" "$?" > "${exit}"' EXIT\necho READY; while [ ! -e '${go}' ]; do sleep 0.05; done; echo 'the last sentence'; exit 3`;
  execFileSync('tmux', ['-L', 'ftown', '-f', '/dev/null', 'new-session', '-d', '-s', `ftown-${id}`, '-x', '80', '-y', '10', `/bin/sh -c '${inner.replaceAll("'", `'\\''`)}'`], { env: process.env });
  assert.equal(b.runner.reattach(id), true);
  await waitUntil(() => b.raw().includes('READY')); assert.equal(await isTmuxProgramOver(id), false);
  b.runner.write(id, 'typed'); await waitUntil(() => b.raw().includes('typed'));
  await writeFile(go, ''); assert.deepEqual(await b.ended(), ['Process exited with code 3']);
  assert.equal((await b.lines()).at(-1), '[exited]');
});

test('without a tmux that can be called, or after the end of the whole group, a session ends as before and is not held', options, async t => {
  const { bridge, root, sessions } = await tmuxOfItsOwn(t);
  // The shell that stays behind has the PATH with which the tmux server was started, here by this first session.
  const tmux = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  await writeFile(join(root, 'tmux'), `#!/bin/sh\ncase "$1" in set-option) echo asked > '${root}/asked'; exit 1 ;; esac\nexec '${tmux}' "$@"\n`, { mode: 0o755 });
  const b = bridge({ createTmuxSession: o => createTmuxSession({ ...o, env: { ...o.env, PATH: `${root}:${o.env.PATH}` } }) });
  // Nothing holds this session, so it may end only when the client is attached: before that tmux would say "no sessions".
  b.run(`echo READY; while [ ! -e '${root}/go' ]; do sleep 0.05; done; exit 3`);
  await waitUntil(() => b.raw().includes('READY')); await writeFile(join(root, 'go'), '');
  assert.deepEqual(await b.ended(), ['Process exited with code 3']);
  assert.equal((await b.lines()).at(-1), '[exited]'); assert.equal(sessions(), '');
  assert.equal(readFileSync(join(root, 'asked'), 'utf8'), 'asked\n');
  const c = bridge(); c.run('sleep 0.2; kill 0; sleep 30');
  assert.equal((await c.ended()).length, 1);
  assert.equal(sessions(), '');
});

test('a start that a real tmux sends to a server that is just ending gets its program from the next server', options, async t => {
  const { bridge, root, sessions } = await tmuxOfItsOwn(t), place = join(root, `tmux-${process.getuid!()}`), b = bridge();
  await mkdir(place, { mode: 0o700 });
  // As a server at its end: it takes the call and is gone. The first call ends the session before, the second one is the start.
  let calls = 0;
  const ending = createServer(call => { call.on('error', () => {}); if (++calls === 2) ending.close(); call.destroy(); });
  await new Promise<void>(listening => ending.listen(join(place, 'ftown'), listening));
  b.run('echo the last sentence; exit 3');
  assert.deepEqual(await b.ended(), ['Process exited with code 3']); assert.deepEqual(await b.lines(), ['the last sentence']);
  assert.equal(calls, 2); assert.equal(sessions(), '');
});

/** A bridge whose tmux answers the first starts of a session by itself. `asked` counts all starts of a session, `started` those of the program. */
async function tmuxThatAnswers(t: TestContext, answers: number, answer: (id: string) => string) {
  const own = await tmuxOfItsOwn(t), { root } = own, tmux = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  const lines = (file: string) => { try { return readFileSync(join(root, file), 'utf8').trim().split('\n').length; } catch { return 0; } };
  await writeFile(join(root, 'tmux'), `#!/bin/sh\ncase "$*" in *new-session*) echo asked >> '${root}/asked'; [ "$(wc -l < '${root}/asked')" -gt ${answers} ] || { ${answer(own.id)}; exit 1; } ;; esac\nexec '${tmux}' "$@"\n`, { mode: 0o755 });
  const b = own.bridge({ createTmuxSession: o => createTmuxSession({ ...o, env: { ...o.env, PATH: `${root}:${o.env.PATH}` } }),
    // Only the server of this test is asked: another one on the computer that does not answer would leave it open whether the program runs.
    endRefusedStart: id => endRefusedStart(id, async () => own.sessions().includes(id) ? 'there' : 'gone') });
  b.run(`echo started >> '${root}/started'; echo the last sentence; exit 3`); await b.ended();
  return { ...own, b, asked: () => lines('asked'), started: () => lines('started') };
}

for (const [answers, words] of [[1, 'server exited unexpectedly'], [3, 'server exited']] as const)
  test(`a session that meets the end of the tmux server is started again, and its program only once: ${answers} times "${words}"`, options, async t => {
    const { b, asked, started } = await tmuxThatAnswers(t, answers, () => `echo '${words}' >&2`);
    assert.deepEqual(b.ends, ['Process exited with code 3']); assert.deepEqual(await b.lines(), ['the last sentence']);
    assert.deepEqual([asked(), started()], [answers + 1, 1]);
  });

for (const [why, answers, answer, words, times] of [
  ['another error', 1, () => "echo 'no space for new pane' >&2", /no space for new pane/, 1],
  // The first thing that a session does is to take away the file with its environment.
  ['an end when its program may have begun', 1, (id: string) => `rm -- '${tmpdir()}/ftown-env-${id}'; echo 'server exited unexpectedly' >&2`, /server exited unexpectedly/, 1],
  ['an end that comes every time', 100, () => "echo 'server exited unexpectedly' >&2", /server exited unexpectedly/, 5],
] as const) test(`a session is not started again for ever or by mistake: ${why}`, options, async t => {
  const { b, id, asked, started } = await tmuxThatAnswers(t, answers, answer);
  assert.equal(b.ends.length, 1); assert.match(b.ends[0], words); assert.deepEqual([asked(), started()], [times, 0]);
  assert.equal(existsSync(join(tmpdir(), `ftown-env-${id}`)), false);
});

for (const file of ['/bin/sh', '/bin/bash']) test(`a program does not start without its own environment: ${file}`, { ...options, skip: options.skip || (existsSync(file) ? false : `${file} is not there`) }, async t => {
  const own = await tmuxOfItsOwn(t), { root, id } = own, tmux = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  __setSessionShellResolverForTest(() => ({ file, kind: 'bash' })); t.after(() => __resetSessionShellResolverForTest());
  // As after a start that tmux refused although it had begun: the file with the environment is taken away before the program reads it.
  await writeFile(join(root, 'tmux'), `#!/bin/sh\ncase "$*" in *new-session*) rm -- '${tmpdir()}/ftown-env-${id}' ;; esac\nexec '${tmux}' "$@"\n`, { mode: 0o755 });
  const b = own.bridge({ createTmuxSession: o => createTmuxSession({ ...o, env: { ...o.env, PATH: `${root}:${o.env.PATH}` } }) });
  b.run(`echo started >> '${root}/started'`);
  assert.match((await b.ended())[0], /^Process exited with code [1-9]/);
  assert.equal(existsSync(join(root, 'started')), false);
});

// On macOS /bin/sh is bash too, and called so it ends at a variable that it refuses, before anything of ftown can say more.
const shIsBash = existsSync('/bin/sh') && execFileSync('/bin/sh', ['-c', 'echo "$BASH_VERSION"'], { encoding: 'utf8' }).trim() !== '';
for (const file of shIsBash ? ['/bin/bash'] : ['/bin/sh', '/bin/bash']) test(`a variable that the shell does not let be set stops no start: ${file}`, { ...options, skip: options.skip || (existsSync(file) ? false : `${file} is not there`) }, async t => {
  const { bridge, root } = await tmuxOfItsOwn(t);
  __setSessionShellResolverForTest(() => ({ file, kind: 'bash' })); t.after(() => __resetSessionShellResolverForTest());
  // Some people export UID for docker. bash refuses it, wherever it stands.
  // The server runs already, as it does on a computer: bash says nothing against a variable that it got from the server.
  execFileSync('tmux', ['-L', 'ftown', '-f', '/dev/null', 'new-session', '-d', '-s', 'before', 'exec sleep 600']);
  const b = bridge({ createTmuxSession: o => createTmuxSession({ ...o, env: { UID: '502', ...o.env, MARK: 'its own', EUID: '502' } }) });
  b.run(`echo "$MARK, \${__ftown_env_read-not told}" > '${root}/started'; exit 3`);
  assert.deepEqual(await b.ended(), ['Process exited with code 3']);
  assert.equal(readFileSync(join(root, 'started'), 'utf8'), 'its own, not told\n');
});

test('Ctrl-Z does not stop a program that is not in a shell with jobs, Ctrl-C ends it', options, async t => {
  const { bridge, id } = await tmuxOfItsOwn(t), b = bridge();
  b.run('echo READY; while read -r line; do echo "got $line."; done');
  await waitUntil(() => b.raw().includes('READY'));
  b.runner.write(id, '\x1a'); b.runner.write(id, 'more\r'); await waitUntil(() => b.raw().includes('more.'));
  b.runner.write(id, '\x03');
  await b.ended();
  const c = bridge();
  c.run("trap 'echo the last sentence; exit 5' INT; echo READY; while :; do sleep 0.05; done");
  await waitUntil(() => c.raw().includes('READY')); c.runner.write(id, '\x03');
  assert.deepEqual(await c.ended(), ['Process exited with code 5']); assert.match((await c.lines()).at(-1)!, /the last sentence$/);
});

for (const [name, kill] of [['zsh', '$$'], ['fish', '$fish_pid']] as const) {
  const file = (process.env.PATH ?? '').split(':').map(dir => join(dir, name)).find(path => existsSync(path));
  // The login shell of a Mac: there this has to run.
  const needed = name === 'zsh' && process.platform === 'darwin' && process.env.CI === 'true';
  test(`with ${name} as the login shell too, the last sentence stays and the end is told`, { ...options, skip: options.skip || (file || needed ? false : `${name} is not installed`) }, async t => {
    const { bridge, sessions } = await tmuxOfItsOwn(t);
    __setSessionShellResolverForTest(() => ({ file: file!, kind: name })); t.after(() => __resetSessionShellResolverForTest());
    for (const [last, end] of [['exit 0', 'complete'], ['exit 3', 'Process exited with code 3'], [`kill -9 ${kill}`, 'Process ended by SIGKILL']]) {
      const b = bridge(); b.run(`echo the last sentence; ${last}`);
      assert.deepEqual(await b.ended(), [end]); assert.equal((await b.lines()).at(-1), 'the last sentence'); assert.equal(sessions(), '');
    }
  });
}

test('no farewell of a tmux client is shown, in whatever pieces it comes, and without a last screen the end is still said', () => {
  const farewell = '\x1b[?1049l\x1b[23;0;0t[detached (from session x)]\r\n', all = `one\x1b[?1000l${farewell}`;
  for (const [end, shown] of [[{ screen: 'words\r\n', status: 0 }, 'words\r\n'], [{ status: 0 }, '[exited]\r\n']] as const) for (let cut = 0; cut <= all.length; cut++) {
    let write!: (data: string) => void, exit!: (event: { exitCode: number }) => void, raw = '';
    const runner = new ProcessRunner({ takeTmuxEnd: () => end, isTmuxProgramOver: async () => false, tmuxRunName: async () => 'r',
      spawn: () => ({ pid: 1, onData: (f: typeof write) => { write = f; }, onExit: (f: typeof exit) => { exit = f; }, kill() {} }) as unknown as IPty });
    runner.hasTmuxSession = () => true; runner.on('data', (_id, data) => { raw += data; });
    runner.reattach('s'); write(all.slice(0, cut)); write(all.slice(cut)); exit({ exitCode: 0 });
    assert.equal(raw, `one\x1b[?1000l\x1b[?1049l\x1b[H\x1b[2J${shown}`, `cut at ${cut}`);
  }
});

test('an end is taken only once, and not from a program that runs or is not there', options, async t => {
  const { bridge, id } = await tmuxOfItsOwn(t), b = bridge();
  assert.equal(takeTmuxEnd(id), undefined);
  b.run('echo READY; while :; do sleep 1; done'); await waitUntil(() => b.raw().includes('READY'));
  assert.equal(takeTmuxEnd(id), undefined); assert.equal(await isTmuxProgramOver(id), false); assert.equal(b.runner.isRunning(id), true);
});
