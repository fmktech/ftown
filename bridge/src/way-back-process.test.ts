import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import * as pty from 'node-pty';
import { alive, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { wholeVersion } from './runtime-folders.js';
import type { UpdateReceipt } from './update-runtime-contract.js';

/** The version a test updates to: newer than any real one. */
const NEW = '999.0.0';
/** What happens when the command of the new version is started: code before its own. */
interface Broken { setup?: string; start?: string }
interface Options { broken?: Broken; /** Code of the old bridge between the commit and its end. */ ending?: string; times?: Partial<Record<'end' | 'stop' | 'setup' | 'ready' | 'again', number>>; cwd?: string; background?: boolean; /** HOME of the old bridge, when it is not the real path. */ link?: string; /** The old bridge changes its mind and goes on. */ cancel?: boolean; from?: string; to?: string }

/** The real helper between a stand-in for the old bridge, which has its files, and the real bridges it starts. The package is this one with another number. */
async function updated(t: TestContext) {
  let helpers = (): number[] => [];
  // Before the bridges are ended: a helper that lives on would start one more.
  t.after(() => { for (const pid of helpers()) try { process.kill(pid, 'SIGKILL'); } catch { /* It has just ended. */ } });
  const f = await installation(t);
  // Everything here finds this one: no test bridge may see the tmux server of the computer.
  writeFileSync(join(f.bin, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const old = JSON.parse(readFileSync(join(f.ftown, 'cli/package.json'), 'utf8')).version as string;
  // Every bridge says what it takes itself for: one that a service manager runs never updates itself.
  const launches = join(f.root, 'launches');
  const asked = join(f.ftown, 'cli/dist/service-manager.js'), code_ = readFileSync(asked, 'utf8'), line = 'this.launch = launch;';
  assert.ok(code_.includes(line));
  writeFileSync(asked, code_.replace(line, `${line}
    void isManaged(launch).then(async managed => (await import('node:fs')).appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ pid: process.pid, managed, background: process.env.FTOWN_BACKGROUND_BRIDGE === '1' }) + '\\n'));`));
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const { bridgeId, ownerId, endpoint } = JSON.parse(readFileSync(join(f.ftown, 'bridge.json'), 'utf8')) as { bridgeId: string; ownerId: string; endpoint: { id: string } };
  assert.equal((await f.cli(['stop'])).code, 0);
  const updates = join(f.ftown, 'updates'), folders = () => Object.fromEntries(['', '-next', '-previous', '-saving', '-saved', '-failed'].flatMap(name => { const version = wholeVersion(join(f.ftown, `cli${name}`)); return existsSync(join(f.ftown, `cli${name}`)) ? [[`cli${name}`, version]] : []; }));
  const receipt = () => (JSON.parse(readFileSync(join(updates, 'operation.json'), 'utf8')) as UpdateReceipt).operation;
  const processes = (...parts: string[]) => execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n').filter(line => parts.every(part => line.includes(part))).map(line => Number.parseInt(line, 10));
  helpers = () => processes(`${updates}/`);
  /** The bridge that a way back starts; the one of the new version has other options. */
  const backAgain = () => processes(f.installed, '--foreground --no-update --allow-updates')[0];
  const run = async ({ broken = {}, ending = '', times = {}, cwd = f.root, background = true, from = old, to = NEW, cancel = false, link }: Options) => {
    const operationId = randomUUID(), jobDir = join(updates, operationId), modules = join(jobDir, 'install/node_modules'), packageRoot = join(modules, 'ftown'), code = join(f.ftown, 'cli/dist');
    const bridge = join(f.root, 'old-bridge.mjs');
    writeFileSync(bridge, `
      import { cpSync, chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { setTimeout as delay } from 'node:timers/promises';
      const { prepareWithWayBack } = await import(${JSON.stringify(join(code, 'way-back.js'))});
      const { prepareHandoff, reserveUpdate, writeUpdateReceipt, HELPER_TIMES } = await import(${JSON.stringify(join(code, 'update-handoff.js'))});
      const home = realpathSync(process.env.HOME), cli = join(home, '.ftown/cli'), now = new Date().toISOString();
      await reserveUpdate(home, ${JSON.stringify(operationId)});
      await writeUpdateReceipt(${JSON.stringify(updates)}, { schema: 1, bridgeId: ${JSON.stringify(bridgeId)}, operation: { id: ${JSON.stringify(operationId)}, targetVersion: '${to}', phase: 'restarting', startedAt: now, updatedAt: now, error: null } });
      const prepared = await prepareWithWayBack(${JSON.stringify(from)}, async () => {
        mkdirSync(${JSON.stringify(modules)}, { recursive: true, mode: 0o700 });
        cpSync(join(cli, 'node_modules'), ${JSON.stringify(modules)}, { recursive: true });
        cpSync(cli, ${JSON.stringify(packageRoot)}, { recursive: true, filter: path => path !== join(cli, 'node_modules') });
        const info = JSON.parse(readFileSync(${JSON.stringify(join(packageRoot, 'package.json'))}, 'utf8'));
        writeFileSync(${JSON.stringify(join(packageRoot, 'package.json'))}, JSON.stringify({ ...info, version: '${to}' }));
        const entry = ${JSON.stringify(join(packageRoot, 'dist/ftown-cli.js'))};
        const broken = ${JSON.stringify(Object.entries(broken).map(([command, what]) => `if (process.argv[2] === '${command}') { ${what} }`).join('\n'))};
        writeFileSync(entry, readFileSync(entry, 'utf8').replace('\\n', '\\n' + broken + '\\n'));
        writeFileSync(${JSON.stringify(join(jobDir, 'owner.json'))}, JSON.stringify({ operationId: ${JSON.stringify(operationId)}, version: '${to}' }), { mode: 0o600 });
        chmodSync(${JSON.stringify(jobDir)}, 0o700);
        return { protocol: 1, operationId: ${JSON.stringify(operationId)}, targetVersion: '${to}', jobDir: ${JSON.stringify(jobDir)}, packageRoot: ${JSON.stringify(packageRoot)}, packageEntry: entry };
      }, async () => {});
      const handoff = await prepareHandoff(prepared, { mode: 'local', background: ${background}, home, dataDir: join(home, '.ftown/data'), cwd: ${JSON.stringify(cwd)}, apiUrl: 'http://127.0.0.1',
        bridgeId: ${JSON.stringify(bridgeId)}, ownerId: ${JSON.stringify(ownerId)}, endpointId: ${JSON.stringify(endpoint.id)} }, new AbortController().signal, { ...HELPER_TIMES, stop: 3_000, again: 3_000, ...${JSON.stringify(times)} });
      if (${cancel}) {
        const lock = JSON.parse(readFileSync(join(home, '.ftown/update-reservation.json'), 'utf8'));
        // As if the answer to the commit had been lost: the mark is there, and this bridge goes on.
        if (${JSON.stringify(ending)}) await handoff.commit();
        await handoff.cancel();
        let alive = true; try { process.kill(lock.ownerPid, 0); } catch { alive = false; }
        process.exit(alive ? 3 : 0);
      }
      await handoff.commit();
      ${ending}
      process.exit(0);`);
    mkdirSync(join(f.ftown, 'logs'), { recursive: true });
    const log = openSync(join(f.ftown, 'logs/bridge.log'), 'a', 0o600);
    const child = fork(bridge, [], { cwd: f.root, execArgv: [], env: { ...f.env, ...link && { HOME: link }, NODE_OPTIONS: '', FTOWN_BACKGROUND_BRIDGE: '1' }, stdio: ['ignore', log, log, 'ipc'] });
    const code_ = await new Promise(done => child.once('exit', (code, signal) => done(signal ?? code)));
    return { code: code_, jobDir };
  };
  /** The bridge that is ready now, and its version. */
  const ready = (not?: number) => f.until('a bridge is ready', async () => {
    const current = f.pointer();
    const state = current && current.pid !== not && await (await f.request(current).catch(() => undefined))?.json().catch(() => undefined) as { ready?: boolean; version?: string } | undefined;
    return state && state.ready ? { pid: current!.pid, version: state.version } : undefined;
  });
  const done = () => f.until('the helper ended', () => !helpers().length);
  /** Which bridge runs, whether the files are whole, and whether a stop and a start by hand work afterwards. */
  const good = async (version: string) => {
    const running = await ready();
    assert.equal(running.version, version, f.log().slice(-3_000));
    await done();
    assert.equal(folders().cli, version);
    assert.equal(f.bridges().length, 1);
    assert.ok(alive(running.pid));
    assert.ok(!existsSync(join(f.ftown, 'update-reservation.json')));
    await f.settled();
    assert.equal((await f.cli(['stop'])).code, 0);
    const again = await f.cli(['start', '--background', ...LOCAL]);
    assert.equal(again.code, 0, again.output);
    assert.equal((await ready()).version, version);
  };
  return { ...f, old, run, ready, good, done, folders, receipt, helpers, backAgain, launches: (): { pid: number; managed: boolean; background: boolean }[] => existsSync(launches) ? readFileSync(launches, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [], attempt: () => { try { return JSON.parse(readFileSync(join(f.ftown, 'update-attempt.json'), 'utf8')) as { version: string; starts?: number }; } catch { return null; } } };
}
const limit = { skip, timeout: 300_000 };

// Each has its own home and mostly waits for its processes, so two run side by side: one after the other, the whole suite waited for this file.
describe('the way back', { concurrency: 2 }, () => {

test('an update that works leaves the new bridge, the version before it to go back to, and no download', limit, async t => {
  const f = await updated(t);
  const { jobDir } = await f.run({});
  await f.good(NEW);
  assert.deepEqual([f.folders(), f.receipt().phase, f.attempt(), existsSync(jobDir)], [{ cli: NEW, 'cli-saved': f.old }, 'succeeded', null, false]);
  // By hand, offline, and with an installed version that does not even load.
  writeFileSync(f.installed, 'throw new Error("broken");');
  const back = execFileSync(join(f.ftown, 'ftown'), ['setup', '--previous'], { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.match(back, new RegExp(`ftown ${f.old.replaceAll('.', '\\.')} is installed again`));
  assert.deepEqual(f.folders(), { cli: f.old, 'cli-failed': NEW });
  const restarted = await f.cli(['restart']);
  assert.equal(restarted.code, 0, restarted.output);
  assert.equal((await f.ready()).version, f.old);
  assert.equal(f.attempt()!.version, NEW, 'and the next automatic update does not bring it back');
  assert.match((await f.cli(['setup', '--previous'], {}, f.installed)).output, /No other version is saved here/);
});

for (const [what, broken, reason, times] of [
  ['the setup fails', { setup: 'process.exit(1);' }, /could not be set up/, {}],
  ['the setup hangs, with a child of its own', { setup: `const { spawn } = await import('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); await new Promise(() => setInterval(() => {}, 1000));` }, /could not be set up/, { setup: 1_500 }],
  ['the new bridge ends at once', { start: 'process.exit(1);' }, /did not get ready.*Going back deleted nothing/, {}],
  ['the new bridge never gets ready and does not listen', { start: `process.on('SIGTERM', () => {}); await new Promise(() => setInterval(() => {}, 1000));` }, /did not get ready/, { ready: 2_000 }],
] as const) test(`the old bridge runs again when ${what}`, limit, async t => {
  const f = await updated(t);
  await f.run({ broken, times });
  await f.good(f.old);
  assert.equal(f.receipt().phase, 'failed');
  assert.match(f.receipt().error!, reason);
  assert.match(f.receipt().error!, new RegExp(`${f.old.replaceAll('.', '\\.')} is running again`));
  assert.equal(f.attempt()!.version, NEW);
});

test('a bridge that is back is started once more when it crashes, and never when somebody stops it', limit, async t => {
  const f = await updated(t), again = /it is started one more time/g, broken = { start: 'process.exit(1);' }, times = { again: 60_000 };
  await f.run({ broken, times });
  let { pid } = await f.ready(); await f.settled();
  assert.equal(f.helpers().length, 1, 'it is still watched');
  process.kill(pid, 'SIGKILL');
  ({ pid } = await f.ready(pid)); await f.done(); await f.settled();
  assert.equal((await f.cli(['stop'])).code, 0);
  for (const [how, stop] of [
    ['ftown stop', async () => { await f.settled(); assert.equal((await f.cli(['stop'])).code, 0); }],
    ['SIGTERM', async () => { process.kill((await f.ready(pid)).pid, 'SIGTERM'); }],
    ['SIGINT', async () => { process.kill((await f.ready(pid)).pid, 'SIGINT'); }],
    // It has just begun and does not listen to signals yet, so they end it directly.
    ...(['SIGTERM', 'SIGINT', 'SIGHUP'] as const).map(signal => [`${signal} before it is ready`, async () => { process.kill(await f.until('it begins', f.backAgain), signal); }] as const),
  ] as const) {
    await f.run({ broken, times });
    if (how === 'ftown stop') await f.ready(pid);
    await stop();
    await f.done();
    assert.deepEqual([f.bridges(), f.log().match(again)?.length], [[], 1], how);
  }
});

test('in a home that is reached through a link, with a ~/.ftown that others may read, an update works and one that fails goes back', limit, async t => {
  const f = await updated(t), link = join(f.root, 'link'), user = { HOME: link, USERPROFILE: link };
  symlinkSync(join(f.root, 'home'), link); chmodSync(f.ftown, 0o755);
  // Whoever uses this home finds the bridge with its own commands afterwards.
  const stop = async () => { const stopped = await f.cli(['stop'], user); assert.deepEqual([stopped.code, f.bridges()], [0, []], stopped.output); };
  await f.run({ link });
  const { pid } = await f.ready(); await f.done(); await f.settled();
  assert.deepEqual([f.folders().cli, f.receipt().phase], [NEW, 'succeeded']);
  await stop();
  await f.run({ link, from: NEW, to: '999.0.1', broken: { start: 'process.exit(1);' } });
  assert.equal((await f.ready(pid)).version, NEW); await f.done(); await f.settled();
  assert.deepEqual([f.folders().cli, f.receipt().phase], [NEW, 'failed']);
  await stop();
});

test('the old bridge is told to end when it hangs, and its folder may be gone', limit, async t => {
  const f = await updated(t), cwd = join(f.root, 'worktree'); mkdirSync(cwd);
  const { code } = await f.run({ cwd, broken: { start: 'process.exit(1);' }, times: { end: 1_000 }, ending: `rmSync(${JSON.stringify(cwd)}, { recursive: true }); await delay(120_000);` });
  assert.equal(code, 'SIGTERM');
  await f.good(f.old);
});

test('nothing that cannot be written keeps the old bridge from starting', limit, async t => {
  const f = await updated(t), updates = join(f.ftown, 'updates');
  await f.run({ broken: { start: 'process.exit(1);' }, ending: `chmodSync(${JSON.stringify(updates)}, 0o500);` });
  try { await f.good(f.old); } finally { chmodSync(updates, 0o700); }
  assert.equal(f.receipt().phase, 'restarting');
  assert.match(f.log(), /The outcome could not be written/);
});

test('data that a new version has begun to change is never given to the old one: the new one is repaired', limit, async t => {
  const f = await updated(t), record = join(f.ftown, 'setup-state.json');
  await f.run({ broken: { setup: `if (!process.argv.includes('--repair')) { const { readFileSync, writeFileSync } = await import('node:fs'); const state = JSON.parse(readFileSync(${JSON.stringify(record)}, 'utf8'));
    delete state.packageVersion; writeFileSync(${JSON.stringify(record)}, JSON.stringify({ ...state, startedMigrations: ['a-later-one-v1'] })); process.exit(1); }` } });
  await f.good(NEW);
  assert.equal(f.folders()['cli-saved'], f.old);
  assert.match(f.receipt().error!, /had already changed data that .* cannot read, so ftown repaired it/);
  assert.match((await f.cli(['setup', '--previous'])).output, /changed data that the saved one cannot read/);
});

test('a helper that is killed leaves something that starts; with nobody there the old version is back at the second start', limit, async t => {
  const f = await updated(t), mark = join(f.root, 'bridge-started');
  await f.run({ broken: { start: `if (process.env.FTOWN_UPDATE_CONTEXT) { (await import('node:fs')).writeFileSync(${JSON.stringify(mark)}, ''); await new Promise(() => setInterval(() => {}, 1000)); } if (process.env.FTOWN_BACKGROUND_BRIDGE === '1') process.exit(1);` } });
  await f.until('the new bridge was started', () => existsSync(mark));
  for (const pid of f.helpers()) process.kill(pid, 'SIGKILL');
  for (const pid of f.bridges()) process.kill(pid, 'SIGKILL');
  await f.until('all ended', () => !f.helpers().length && !f.bridges().length);
  assert.equal(f.folders().cli, NEW);
  const first = await f.cli(['start', '--background', ...LOCAL]);
  assert.notEqual(first.code, 0, 'the new one gets one more chance');
  assert.equal(f.attempt()!.starts, 1);
  const second = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /did not get ready, so .* is installed again/);
  await f.good(f.old);
});

for (const committed of [false, true]) test(`an update that is cancelled ${committed ? 'after' : 'before'} the commit changes nothing, and its version can come again`, limit, async t => {
  const f = await updated(t), setup = join(f.root, 'setup-began');
  const { code } = await f.run({ cancel: true, ending: committed ? 'committed' : '', broken: { setup: `(await import('node:fs')).writeFileSync(${JSON.stringify(setup)}, '');` } });
  assert.equal(code, 0, 'the helper has ended');
  assert.deepEqual([f.helpers(), existsSync(setup), f.folders(), f.attempt()], [[], false, { cli: f.old, 'cli-saved': f.old }, null]);
  // Its reservation is of a process that is gone, so the next one works.
  await f.run({});
  await f.good(NEW);
});

for (const [way, args, background] of [
  ['in the background', ['--background', ...LOCAL], true],
  ['in the foreground of a terminal', ['--foreground', ...LOCAL], false],
  ['as a local bridge at a terminal', LOCAL, false],
] as const) test(`a bridge that was started ${way} updates itself again and again`, limit, async t => {
  const f = await updated(t);
  const terminal = pty.spawn(process.execPath, [f.installed, 'start', ...args], { cwd: f.root, env: f.env as Record<string, string> });
  t.after(() => { try { terminal.kill('SIGKILL'); } catch { /* It has ended. */ } });
  /** The bridge that runs now, by its own account. */
  const running = async (version: string) => {
    const { pid } = await f.until(`${version} is ready`, async () => { const now = await f.ready(); return now.version === version && !f.helpers().length && now; });
    const launch = await f.until('it tells how it was started', () => f.launches().find(launch => launch.pid === pid));
    assert.deepEqual(launch, { pid, managed: false, background }, `${version} can update itself`);
    assert.equal((await f.cli(['stop'])).code, 0);
    await f.until('it ended', () => !alive(pid));
  };
  await running(f.old);
  // The helper of a release from before this one gives its bridge no mark, only the context of the update.
  await f.run({ background, broken: { start: `if (JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version === '${NEW}') delete process.env.FTOWN_STARTED_BY_UPDATE;` } });
  await running(NEW);
  await f.run({ background, from: NEW, to: '999.0.1' });
  await running('999.0.1');
  await f.run({ background, from: '999.0.1', to: '999.0.2', broken: { start: 'process.exit(1);' } });
  await running('999.0.1');
  assert.equal(f.receipt().phase, 'failed');
  // The log is there and has the reason, also when the first bridge wrote to a terminal.
  assert.match(f.receipt().error!, /The log is on the selected computer: ~\/\.ftown\/logs\/bridge\.log$/);
  assert.match(f.log(), /\[Update\] 999\.0\.2 did not get ready/);
  await f.run({ background, from: '999.0.1', to: '999.0.3' });
  await running('999.0.3');
  assert.deepEqual([f.receipt().phase, f.folders(), f.attempt()], ['succeeded', { cli: '999.0.3', 'cli-saved': '999.0.1' }, null]);
});
});
