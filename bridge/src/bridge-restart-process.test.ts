import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { freePort } from './port-forward-fixtures.test.js';
import type { PortForwardList } from './port-forward-protocol.js';
import { isTmuxAvailable } from './tmux.js';
import { endsWithTest } from '../../scripts/test-env/with-test.mjs';

// Real bridges in a temporary home with their own tmux socket. They run the built package, like an installed ftown.
const built = fileURLToPath(new URL('../dist/ftown-cli.js', import.meta.url));
const skip = process.platform === 'win32' ? 'POSIX only'
  : process.env.CI !== 'true' && !(existsSync(built) && isTmuxAvailable()) ? 'needs npm run build and tmux' : false;
const SECRET = 'restart-test-provider-key', PROXY = 'http://user:restart-test-password@127.0.0.1:9';
const LOCAL = ['--local', '--no-update', '--api-url', 'http://127.0.0.1'];

interface Pointer { pid: number; port: number; token: string; dataDir: string; endpoint: { id: string } }
interface Result { code: number; output: string }

function executable(name: string): string | undefined {
  return (process.env.PATH ?? '').split(delimiter).map(directory => join(directory, name)).find(path => existsSync(path));
}

async function installation(t: TestContext, owner = process.pid) {
  // A short path: tmux sockets have a length limit.
  const root = realpathSync(mkdtempSync('/tmp/ftown-restart-')), home = join(root, 'home'), bin = join(root, 'bin'), ftown = join(home, '.ftown');
  for (const directory of [home, bin, join(root, 'tmux')]) mkdirSync(directory);
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const name of ['sh', 'bash', 'ps']) { const path = executable(name); if (path) symlinkSync(path, join(bin, name)); }
  // Every bridge process notes its options and a digest of its settings, so that the test itself writes no secret.
  const starts = join(root, 'starts');
  writeFileSync(join(root, 'note.mjs'), `
    import { appendFileSync, readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
    const recorded = () => { try { const record = JSON.parse(readFileSync(${JSON.stringify(join(ftown, 'bridge-restart.json'))}, 'utf8')); return record.pid === process.pid && Object.keys(record); } catch { return false; } };
    if (process.argv[2] === 'start' && process.argv[3] === '--foreground') appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid, entry: process.argv[1], recorded: recorded(), args: process.argv.slice(3),
      settings: createHash('sha256').update([process.env.ZAI_API_KEY, process.env.HTTPS_PROXY, process.env.FTOWN_PEER_FORWARD, process.env.FTOWN_PORT_FORWARD].join()).digest('hex') }) + '\\n');`);
  const env = { HOME: home, USERPROFILE: home, PATH: bin, SHELL: '/bin/sh', TERM: 'xterm-256color', TMUX_TMPDIR: join(root, 'tmux'), FTOWN_NO_AUTO_UPDATE: '1', NODE_OPTIONS: endsWithTest(owner) };
  const settings = { ZAI_API_KEY: SECRET, HTTPS_PROXY: PROXY, FTOWN_PEER_FORWARD: '0', FTOWN_PORT_FORWARD: '0', NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${join(root, 'note.mjs')}` };
  const installed = join(ftown, 'cli', 'dist', 'ftown-cli.js');
  const cli = (args: string[], more: NodeJS.ProcessEnv = {}, entry = args[0] === 'start' ? installed : built) => new Promise<Result>(resolve => {
    execFile(process.execPath, [entry, ...args], { cwd: root, env: { ...env, ...more }, timeout: 90_000 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }));
  });
  const pointer = (): Pointer | undefined => { try { return JSON.parse(readFileSync(join(ftown, 'bridge.json'), 'utf8')); } catch { return undefined; } };
  const log = () => readFileSync(join(ftown, 'logs', 'bridge.log'), 'utf8');
  const process_ = (current: Pointer, init: RequestInit = {}) => fetch(`http://127.0.0.1:${current.port}/api/bridge/process`,
    { ...init, headers: { Authorization: `Bearer ${current.token}` } });
  const until = async <T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> => {
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await delay(50)) { const result = await check(); if (result) return result; }
    throw new Error(`${what}\n${existsSync(join(ftown, 'logs', 'bridge.log')) ? log().slice(-4_000) : ''}`);
  };
  /** The sessions of the running bridge are attached again, so a restart is allowed. */
  const settled = () => until('sessions restored', () => (log().match(/Session resurrection finished/g)?.length ?? 0) >= (log().match(/Listening on port/g)?.length ?? 0));
  /** The bridges of this home that still run. Their command line names this home's own files, or, for one started from the built package, bridge.json its PID. */
  const bridges = () => execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n').flatMap(line => {
    const pid = Number.parseInt(line, 10);
    return line.includes(installed) || (line.includes(built) && pid === pointer()?.pid) ? [pid] : [];
  });
  t.after(async () => {
    const running = bridges();
    // A failed test can end in the middle of a restart, when `ftown stop` refuses, or before the bridge has written bridge.json.
    if (!pointer() || (await cli(['stop'])).code !== 0) await until('bridge killed', () => {
      const left = bridges();
      for (const pid of left) { running.push(pid); try { process.kill(pid, 'SIGKILL'); } catch { /* It has just ended. */ } }
      return !left.length;
    });
    await until('bridge ended', () => !running.some(alive));
    try { execFileSync('tmux', ['-L', 'ftown', 'kill-server'], { env: { ...process.env, TMUX_TMPDIR: env.TMUX_TMPDIR }, stdio: 'ignore' }); } catch { /* No tmux session. */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const setup = await cli(['setup']);
  assert.equal(setup.code, 0, setup.output);
  return { root, bin, ftown, installed, env, settings, cli, pointer, log, until, settled, request: process_, bridges,
    starts: () => readFileSync(starts, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { pid: number; entry: string; recorded: string[] | false; args: string[]; settings: string }) };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function filesWith(directory: string, texts: string[]): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
    .filter(path => {
      let content: Buffer;
      // A running bridge replaces its files through temporary ones, which can vanish between listing and reading them.
      try { content = readFileSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      return texts.some(text => content.includes(text));
    });
}

test('a restarted bridge keeps its options, settings and tmux sessions, even if the command is killed', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t);
  symlinkSync(executable('tmux')!, join(f.bin, 'tmux'));
  const started = await f.cli(['start', '--background', ...LOCAL, '--no-allow-updates'], f.settings);
  assert.equal(started.code, 0, started.output);
  const first = f.pointer()!;
  await f.settled();
  const created = await f.cli(['sessions', 'create', '--shell', 'shell', '--name', 'survivor', '--workdir', f.root, '--project', 'restart', '--new-project']);
  assert.equal(created.code, 0, created.output);
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', 'ftown', ...args], { env: { ...process.env, TMUX_TMPDIR: f.env.TMUX_TMPDIR }, encoding: 'utf8' }).trim();
  const pane = await f.until('tmux session', () => { try { return tmux('list-panes', '-a', '-F', '#{pane_pid}'); } catch { return undefined; } });

  // An update holds the reservation: neither the command nor the bridge restarts.
  const reservation = join(f.ftown, 'update-reservation.json');
  writeFileSync(reservation, JSON.stringify({ schema: 1, operationId: '7bac2a7f-c58e-4845-856f-8283fb07ad96', ownerPid: process.pid, token: 'c'.repeat(64) }), { mode: 0o600 });
  assert.match((await f.cli(['restart'])).output, /Update in progress/);
  const refused = await f.request(first, { method: 'POST', body: '{"action":"restart"}' });
  assert.deepEqual([refused.status, await refused.json()], [409, { error: 'A bridge upgrade is in progress. Restart again after it finishes.' }]);
  rmSync(reservation);

  // The command dies as soon as the bridge has accepted, as it would with its own session.
  await f.until('bridge can restart', async () => {
    const command = spawn(process.execPath, [built, 'restart'], { cwd: f.root, env: f.env, stdio: 'ignore' });
    const exit = once(command, 'exit');
    while (command.exitCode === null && !f.log().includes('[Bridge] Restarting')) await delay(5);
    command.kill('SIGKILL');
    await exit;
    return f.log().includes('[Bridge] Restarting');
  });
  const ready = async (old: Pointer) => f.until('next bridge', async () => {
    const current = f.pointer();
    return current && current.pid !== old.pid && (await (await f.request(current).catch(() => undefined))?.json() as { ready?: boolean } | undefined)?.ready && current;
  });
  const second = await ready(first);
  assert.equal(alive(first.pid), false);
  await f.settled();
  assert.equal(tmux('list-panes', '-a', '-F', '#{pane_pid}'), pane);
  const session = tmux('list-sessions', '-F', '#{session_name}');
  const typed = await f.cli(['sessions', 'keys', session.replace(/^ftown-/, ''), 'echo restarted-$((40+2))\r']);
  assert.equal(typed.code, 0, typed.output);
  await f.until('terminal attached again', () => tmux('capture-pane', '-p', '-t', `${session}:`).includes('restarted-42'));

  // The answer names only the next process, and an update option of the command wins.
  const flagged = await f.cli(['restart', '--allow-updates']);
  assert.match(flagged.output, new RegExp(`^Bridge restarted \\(PID \\d+, version ${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\\)\\. Logs: .*bridge\\.log$`, 'm'));
  await f.settled();
  const third = f.pointer()!;
  const accepted = await f.request(third, { method: 'POST', body: '{"action":"restart"}' });
  const answer = await accepted.json() as object;
  assert.deepEqual([accepted.status, Object.keys(answer)], [202, ['pid']]);
  const fourth = await ready(third);
  assert.deepEqual(answer, { pid: fourth.pid });

  const options = ['--foreground', ...LOCAL, '--no-allow-updates'];
  const settings = createHash('sha256').update([SECRET, PROXY, '0', '0'].join()).digest('hex');
  assert.deepEqual(f.starts(), [
    { pid: first.pid, entry: f.installed, recorded: false, args: options, settings },
    { pid: second.pid, entry: f.installed, recorded: ['pid', 'startedAt'], args: options, settings },
    { pid: third.pid, entry: f.installed, recorded: ['pid', 'startedAt'], args: [...options, '--allow-updates'], settings },
    { pid: fourth.pid, entry: f.installed, recorded: ['pid', 'startedAt'], args: [...options, '--allow-updates'], settings },
  ]);
  assert.equal(existsSync(join(f.ftown, 'bridge-restart.json')), false, 'the running bridge answers for itself');
  // While it runs, because a stop removes files such as bridge.json, and after the stop, when no file can escape the search.
  const secrets = [SECRET, PROXY, 'restart-test-password'];
  assert.deepEqual(filesWith(f.root, secrets), []);
  const stopped = await f.cli(['stop']);
  assert.equal(stopped.code, 0, stopped.output);
  await f.until('bridge exit', () => !alive(fourth.pid));
  assert.deepEqual(filesWith(f.root, secrets), []);
});

test('a restarted bridge listens on the saved port forwards again', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t);
  const started = await f.cli(['start', '--background', ...LOCAL], f.settings);
  assert.equal(started.code, 0, started.output);
  const { dataDir, endpoint } = f.pointer()!;
  // As `ftown forward` leaves it; the other bridge is only needed once a connection arrives.
  const file = join(dataDir, `port-forwards-${endpoint.id}.json`), localPort = await freePort();
  const saved = JSON.stringify({ version: 1, forwards: [{ id: 'aaaaaaaa', localPort, bridgeId: 'desk-0001', bridge: 'Desk', remotePort: 3000 }] });
  writeFileSync(file, saved, { mode: 0o600 });
  // The first restart takes the port, and the second one takes it over from a bridge that listens on it.
  for (let restart = 1; restart <= 2; restart++) {
    await f.settled();
    const restarted = await f.cli(['restart']);
    assert.equal(restarted.code, 0, restarted.output);
    const listening = await f.until('saved forward', async () => {
      const listed = await f.cli(['forward', 'list', '--json']);
      assert.equal(listed.code, 0, listed.output);
      const { forwards } = JSON.parse(listed.output) as PortForwardList;
      return forwards[0]?.detail !== 'Not listening yet.' && forwards;
    });
    assert.deepEqual(listening, [{ id: 'aaaaaaaa', localPort, bridge: { id: 'desk-0001', name: 'Desk' }, remotePort: 3000, state: 'listening',
      connections: 0, bytesSent: 0, bytesReceived: 0 }]);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
});

test('a direct session is ended only with --force, and a bridge that cannot start is reported', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t);
  assert.equal((await f.cli(['start', '--background', ...LOCAL])).code, 0);
  const first = f.pointer()!;
  await f.settled();
  const created = await f.cli(['sessions', 'create', '--shell', 'shell', '--name', 'direct', '--workdir', f.root, '--project', 'restart', '--new-project']);
  assert.equal(created.code, 0, created.output);
  const refused = await f.cli(['restart']);
  assert.equal(refused.code, 1);
  assert.match(refused.output, /1 direct session is running.*--force/);
  assert.equal(f.pointer()!.pid, first.pid);
  const forced = await f.cli(['restart', '--force']);
  assert.equal(forced.code, 0, forced.output);
  const second = f.pointer()!;
  assert.notEqual(second.pid, first.pid);

  await f.settled();
  // It passes every check before the restart and fails only when it starts.
  writeFileSync(f.installed, 'if (!process.argv.includes("--help")) { console.log("fails at start"); process.exit(3); }');
  const failed = await f.cli(['restart']);
  assert.equal(failed.code, 1);
  assert.match(failed.output, /stopped before it was ready, so no bridge is running now\. Run ftown start.*bridge\.log/);
  assert.match(f.log(), /fails at start/);
  assert.equal(alive(second.pid), false);
});

test('the cleanup of these tests also ends a bridge that is just restarting', { skip, timeout: 120_000 }, async t => {
  let pids: number[] = [], root = '', bridges = (): number[] => [];
  t.after(() => { for (const pid of bridges()) process.kill(pid, 'SIGKILL'); });
  await t.test('left in the middle of a restart', async t => {
    const f = await installation(t);
    ({ root, bridges } = f);
    assert.equal((await f.cli(['start', '--background', ...LOCAL])).code, 0);
    const first = f.pointer()!;
    await f.settled();
    const accepted = await f.request(first, { method: 'POST', body: '{"action":"restart"}' });
    assert.equal(accepted.status, 202);
    const { pid: next } = await accepted.json() as { pid: number };
    pids = [first.pid, next];
    // Paused while it starts, so that `ftown stop` cannot end it.
    await f.until('next bridge starting', () => f.log().match(/ftown-bridge starting/g)?.length === 2);
    process.kill(next, 'SIGSTOP');
  });
  assert.deepEqual([pids.length, pids.filter(alive), existsSync(root)], [2, [], false]);
});

test('a bridge and its tmux sessions end when the test process that started them is gone', { skip, timeout: 120_000 }, async t => {
  // Stands in for the test process, so that it can be killed.
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }), exit = once(owner, 'exit');
  t.after(() => { owner.kill('SIGKILL'); });
  const f = await installation(t, owner.pid);
  symlinkSync(executable('tmux')!, join(f.bin, 'tmux'));
  assert.equal((await f.cli(['start', '--background', ...LOCAL])).code, 0);
  await f.settled();
  const created = await f.cli(['sessions', 'create', '--shell', 'shell', '--name', 'left', '--workdir', f.root, '--project', 'restart', '--new-project']);
  assert.equal(created.code, 0, created.output);
  const pane = Number(await f.until('tmux session', () => { try {
    return execFileSync('tmux', ['-L', 'ftown', 'list-panes', '-a', '-F', '#{pane_pid}'], { env: { ...process.env, TMUX_TMPDIR: f.env.TMUX_TMPDIR }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return undefined; } }));
  // After a restart it is another process, which nobody here has started.
  assert.equal((await f.cli(['restart'])).code, 0);
  const { pid } = f.pointer()!;
  assert.deepEqual([pid, pane].map(alive), [true, true]);
  owner.kill('SIGKILL');
  await exit;
  await f.until('bridge and tmux ended', () => ![pid, pane].some(alive));
});

test('a bridge starts and restarts with a notice when the setup record names a newer version, until its command corrects that', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t);
  const record = join(f.ftown, 'setup-state.json'), { packageVersion: version, ...rest } = JSON.parse(readFileSync(record, 'utf8')) as { packageVersion: string; completedMigrations: string[] };
  writeFileSync(record, JSON.stringify({ ...rest, packageVersion: '999.0.0' }), { mode: 0o600 });
  const notice = `The setup record of ftown names version 999.0.0, but ${version} is installed, complete and running. Until the record is corrected, an update to version 999.0.0 or an older one is refused. Run: npx ftown@${version} setup`;
  const told = async () => {
    const listed = await f.cli(['bridges', '--resources', '--json']);
    assert.equal(listed.code, 0, listed.output);
    return (JSON.parse(listed.output) as { resources: { notice?: string } }).resources.notice;
  };
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  assert.ok(f.log().includes(`[Bridge] ${notice}`));
  assert.equal(await told(), notice);
  const restarted = await f.cli(['restart']);
  assert.equal(restarted.code, 0, restarted.output);
  assert.equal(await told(), notice);
  const setup = await f.cli(['setup']);
  assert.equal(setup.code, 0, setup.output);
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { ...rest, packageVersion: version });
  assert.equal(await told(), undefined);

  // A migration that this version does not know: a newer one changed something here.
  writeFileSync(record, JSON.stringify({ packageVersion: '999.0.0', ...rest, completedMigrations: [...rest.completedMigrations, 'a-later-one-v1'] }), { mode: 0o600 });
  assert.match((await f.cli(['restart'])).output, /missing, incomplete or outdated.*This bridge keeps running/);
  assert.match((await f.cli(['setup'])).output, /999\.0\.0 is newer than/);
});

test('a start finishes a setup that was stopped between the two names, and runs from the installed folder', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), launcher = join(f.ftown, 'ftown'), cli = join(f.ftown, 'cli');
  const launched = (...args: string[]) => new Promise<Result>(resolve => execFile(launcher, args, { cwd: f.root, env: { ...f.env, NODE_OPTIONS: f.settings.NODE_OPTIONS }, timeout: 90_000 },
    (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr })));
  renameSync(cli, `${cli}-previous`);
  // An older setup by hand was stopped here as well.
  mkdirSync(join(cli, 'dist'), { recursive: true }); writeFileSync(join(cli, 'dist/ftown-cli.js'), 'throw new Error("half");');
  rmSync(join(f.ftown, 'notify.sh'));
  const started = await launched('start', '--background', ...LOCAL);
  assert.equal(started.code, 0, started.output);
  assert.match(started.output, /an interrupted setup was undone/);
  assert.equal(f.starts().at(-1)!.entry, f.installed);
  assert.deepEqual(readdirSync(f.ftown).filter(name => name.startsWith('cli')).sort(), ['cli', 'cli-failed']);
  assert.match(f.log(), /Parts of ftown beside the bridge are missing.*setup --repair/);
  await f.settled();
  assert.equal((await f.cli(['restart'])).code, 0);
  // Its bridge was ready, so nothing from before is kept.
  assert.ok(!existsSync(`${cli}-previous`));
  const setup = await launched('setup', '--repair');
  assert.equal(setup.code, 0, setup.output);
  assert.deepEqual(readdirSync(f.ftown).filter(name => name.startsWith('cli')), ['cli']);
  assert.ok(existsSync(join(f.ftown, 'notify.sh')));
});

test('a bridge attached to a terminal is not restarted', { skip, timeout: 120_000 }, async t => {
  const f = await installation(t);
  const child = spawn(process.execPath, [built, 'start', '--foreground', ...LOCAL], { cwd: f.root, env: f.env, stdio: 'ignore' });
  t.after(async () => { if (child.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; } });
  await f.until('attached bridge', async () => {
    const current = f.pointer();
    return current?.pid === child.pid && (await (await f.request(current!).catch(() => undefined))?.json() as { ready?: boolean } | undefined)?.ready;
  });
  const refused = await f.cli(['restart', '--force']);
  assert.equal(refused.code, 1);
  assert.match(refused.output, /runs in the foreground.*terminal or service manager/);
  assert.equal(f.pointer()!.pid, child.pid);
});

test('a restart runs the installed version, and is refused while that version cannot start', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t);
  // Started from another copy of the package, as npx does.
  const started = await f.cli(['start', '--background', ...LOCAL], f.settings, built);
  assert.equal(started.code, 0, started.output);
  const first = f.pointer()!;
  await f.settled();
  const root = join(f.ftown, 'cli');
  const change = (file: string, values: object) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...values }), { mode: 0o600 });
  const { engines, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines: { node: string }; version: string };
  const refused = async (message: RegExp) => {
    const result = await f.cli(['restart']);
    assert.deepEqual([result.code, f.pointer()?.pid, alive(first.pid)], [1, first.pid, true], result.output);
    assert.match(result.output, message);
  };

  // An interrupted setup: the files are newer than the recorded installation.
  change(join(root, 'package.json'), { version: '99.0.0' });
  await refused(/Run: npx ftown@99\.0\.0 setup\. This bridge keeps running/);
  change(join(root, 'installation.json'), { packageVersion: '99.0.0' });
  change(join(f.ftown, 'setup-state.json'), { packageVersion: '99.0.0' });

  change(join(root, 'package.json'), { engines: { node: '>=99.0.0' } });
  await refused(new RegExp(`ftown 99\\.0\\.0 needs Node\\.js >=99\\.0\\.0, and this bridge runs on ${process.version}.*ftown stop, then ftown start.*keeps running`));
  change(join(root, 'package.json'), { engines });

  const entry = readFileSync(f.installed);
  writeFileSync(f.installed, 'import "./missing-module.js";');
  await refused(/ftown 99\.0\.0 does not load.*npx ftown@99\.0\.0 setup --repair.*keeps running/);
  assert.match(f.log(), /missing-module/);
  rmSync(f.installed);
  await refused(/Run: npx ftown@99\.0\.0 setup --repair/);
  writeFileSync(f.installed, entry);
  const manifest = readFileSync(join(root, 'package.json'));
  rmSync(join(root, 'package.json'));
  await refused(/No usable ftown is installed.*npx ftown setup.*keeps running/);
  writeFileSync(join(root, 'package.json'), manifest);

  // In the environment of the bridge: the check depends on more variables than HOME.
  const check = join(f.root, 'check.mjs');
  writeFileSync(check, `import { installedEntry } from ${JSON.stringify(new URL('../dist/bridge-restart.js', import.meta.url).href)};
    await installedEntry(process.env, ${JSON.stringify(join(f.root, 'removed-node'))});`);
  const gone = await f.cli([], {}, check);
  assert.equal(gone.code, 1);
  assert.match(gone.output, /Node\.js that runs this bridge is gone.*keeps running/);

  const restarted = await f.cli(['restart']);
  assert.match(restarted.output, /^Bridge restarted \(PID \d+, version 99\.0\.0\)/m);
  assert.notEqual(version, '99.0.0');
  assert.deepEqual(f.starts().map(start => start.entry), [built, f.installed]);
});
