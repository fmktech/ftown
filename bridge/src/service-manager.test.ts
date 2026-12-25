import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isManaged, managedNotice, openFolderNotice, restartCommand, serviceOf, type Launch } from './service-manager.js';

const launch = (more: Partial<Launch> = {}): Launch => ({ background: true, terminal: false, pid: 50, ppid: 40, platform: 'linux', cgroup: '0::/user.slice/user-1000.slice/session-3.scope', show: async () => { throw new Error('not asked'); }, ...more });

test('a bridge updates itself in the background or at a terminal, and nowhere else', async () => {
  for (const [more, managed] of [
    [{}, false], [{ background: false, terminal: true }, false], [{ ppid: 1 }, false],
    [{ background: false }, true], [{ background: false, terminal: true, ppid: 1 }, true], [{ pid: 1 }, true],
    [{ platform: 'darwin', cgroup: '' }, false], [{ platform: 'darwin', cgroup: '', background: false }, true],
  ] as const) assert.equal(await isManaged(launch(more)), managed, JSON.stringify(more));
});

test('in a unit it asks which process is the main one; no answer is no proof', async () => {
  const cgroup = '0::/system.slice/some.service', answer = (text: string) => launch({ cgroup, show: async () => text });
  for (const [text, managed] of [['MainPID=50\nActiveState=active\n', true], ['MainPID=7\nActiveState=active\n', false], ['MainPID=0\nActiveState=activating\n', true], ['MainPID=0\nActiveState=active\n', false], ['', true]] as const)
    assert.equal(await isManaged(answer(text)), managed, text);
  assert.equal(await isManaged(launch({ cgroup })), true);
  assert.deepEqual(serviceOf('0::/user.slice/user-1000.slice/user@1000.service/app.slice/my.service\n'), { unit: 'my.service', user: true });
  assert.equal(serviceOf('0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-1.scope'), null);
  assert.deepEqual(serviceOf('12:cpu:/\n1:name=systemd:/system.slice/cron.service'), { unit: 'cron.service', user: false });
  assert.equal(serviceOf('0::/'), null);
  assert.match(managedNotice('2.0.0')!, /2\.0\.0 is available.*no terminal.*npx ftown@2\.0\.0 setup, then restart ftown or its service/);
  assert.equal(managedNotice(null), null);
  assert.equal(openFolderNotice(null), null);
  assert.equal(openFolderNotice('2.0.0'), 'ftown 2.0.0 is available. It does not update itself here, because other users of this computer can change ~/.ftown. Run: chmod 700 ~/.ftown');
});

test('the command to restart names the unit of this bridge, or there is none', async () => {
  const user = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/', system = '0::/system.slice/', state = (pid: number, active = 'active') => async () => `MainPID=${pid}\nActiveState=${active}\n`;
  for (const [cgroup, show, command] of [
    [`${system}ftown-bridge.service`, state(50), 'sudo systemctl restart ftown-bridge'], [`${user}ftown.service`, state(50), 'systemctl --user restart ftown'],
    // A script of the unit started it.
    [`${system}ftown.service`, state(40), 'sudo systemctl restart ftown'], [`${system}ftown@one.service`, state(50), 'sudo systemctl restart ftown@one'],
    [`${system}a.socket.service`, state(50), 'sudo systemctl restart a.socket.service'],
    // A job of another service, a unit that is not running, no answer, a terminal, and no unit at all.
    [`${system}cron.service`, state(7), null], [`${system}ftown.service`, state(50, 'activating'), null], [`${system}ftown.service`, async () => { throw new Error('no answer'); }, null],
    [`${user}run-1.scope`, state(50), null], ['0::/user.slice/user-1000.slice/user@1000.service', state(40), null], ['', state(50), null],
    ...['a b', '-x', 'a;reboot', '$(x)', 'a`x`', "a'b", 'a\\x2db', 'a:b', `${'a'.repeat(201)}`].map(name => [`${system}${name}.service`, state(50), null] as const),
  ] as const) assert.equal(await restartCommand(launch({ cgroup, show })), command, cgroup);
  assert.equal(await restartCommand(launch({ platform: 'darwin', cgroup: `${system}ftown.service`, show: state(50) })), null);
  assert.match(managedNotice('2.0.0', 'sudo systemctl restart ftown')!, /npx ftown@2\.0\.0 setup, then sudo systemctl restart ftown\.$/);
});

const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}` };
const systemd = process.platform === 'linux' && spawnSync('systemctl', ['--user', 'show', '-p', 'Version'], { env }).status === 0;
/** What the test takes for a bridge asks the real function and then ends; `helper` tells whether something it started lives on, which is what an update needs. */
test('real units: every one that ends the helper with the bridge is recognised', { skip: !systemd && 'needs a systemd user session', timeout: 120_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-unit-')), out = join(root, 'out'), id = randomUUID().slice(0, 8), units: string[] = [];
  t.after(() => { for (const unit of units) for (const action of ['stop', 'reset-failed']) spawnSync('systemctl', ['--user', action, unit], { env, stdio: 'ignore' }); rmSync(root, { recursive: true, force: true }); });
  const bridge = join(root, 'bridge.mjs'), module = new URL('./service-manager.ts', import.meta.url).href;
  writeFileSync(bridge, `import { appendFileSync } from 'node:fs'; import { spawn } from 'node:child_process'; import { setTimeout as delay } from 'node:timers/promises';
    const [name, background, fork] = process.argv.slice(2);
    if (fork) { spawn(process.execPath, [...process.execArgv, process.argv[1], name, background], { detached: true, stdio: 'ignore' }).unref(); await delay(1500); process.exit(0); }
    const { isManaged, restartCommand, thisLaunch } = await import(${JSON.stringify(module)});
    const first = await isManaged(thisLaunch({ FTOWN_BACKGROUND_BRIDGE: background }));
    // A unit that is still starting is asked again, as before every update.
    await delay(3000); const managed = await isManaged(thisLaunch({ FTOWN_BACKGROUND_BRIDGE: background }));
    appendFileSync(${JSON.stringify(out)}, name + ' first ' + first + '\\n' + name + ' managed ' + managed + '\\n' + name + ' command ' + await restartCommand(thisLaunch()) + '\\n');
    spawn('sh', ['-c', 'sleep 3; echo "' + name + ' helper lives" >> ${out}'], { detached: true, stdio: 'ignore' }).unref();
    await delay(200);`);
  const node = [process.execPath, '--import', import.meta.resolve('tsx'), bridge];
  const run = async (name: string, properties: string[], command: string[], scope = false) => {
    const unit = `ftown-test-${id}-${name}`; if (!scope) units.push(`${unit}.service`);
    await promisify(execFile)('systemd-run', ['--user', '--quiet', '--collect', ...scope ? ['--scope'] : properties.map(property => `--property=${property}`), `--unit=${unit}`, ...command], { env });
  };
  await Promise.all([
    run('direct', [], [...node, 'direct', '0']), run('script', [], ['/bin/sh', '-c', '"$@"; true', 'sh', ...node, 'script', '0']),
    run('forking', ['Type=forking'], [...node, 'forking', '1', 'fork']), run('process', ['KillMode=process'], [...node, 'process', '0']),
    run('restart', ['Restart=always', 'RestartSec=60'], [...node, 'restart', '0']), run('scope', [], [...node, 'scope', '1'], true),
  ]);
  const lines = () => { try { return readFileSync(out, 'utf8').trim().split('\n'); } catch { return []; } };
  for (const until = Date.now() + 60_000; (!lines().includes('scope helper lives') || lines().filter(line => line.includes(' managed ')).length < 6) && Date.now() < until;) await delay(100);
  await delay(4_000); // Nothing announces a helper that was ended.
  const found = Object.fromEntries(['direct', 'script', 'forking', 'process', 'restart', 'scope'].map(name => [name, [lines().includes(`${name} managed true`), lines().includes(`${name} helper lives`)]]));
  assert.deepEqual(found, { direct: [true, false], script: [true, false], forking: [true, false], process: [true, true], restart: [true, false], scope: [false, true] }, lines().join('\n'));
  for (const name of ['direct', 'script', 'forking', 'process', 'restart']) assert.ok(lines().includes(`${name} command systemctl --user restart ftown-test-${id}-${name}`), `${name}\n${lines().join('\n')}`);
  assert.ok(lines().includes('scope command null'));
  assert.ok(lines().includes('forking first true'), 'also while it starts');
});
