import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const skip = process.platform === 'win32' && 'POSIX only';
const helper = JSON.stringify(new URL('../../scripts/test-env/with-test.mjs', import.meta.url).href);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Runs `start` in a stand-in for a test process, which prints the PIDs of what it started, and kills the stand-in. */
async function killed(t: TestContext, start: string): Promise<number[]> {
  const stand = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'; import { once } from 'node:events'; import { endsWithTest, startWithTest } from ${helper};
    ${start}
    setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(stand, 'exit');
  let pids: number[] = [];
  t.after(() => { for (const pid of [stand.pid!, ...pids]) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  pids = JSON.parse(String((await once(stand.stdout, 'data'))[0])) as number[];
  assert.deepEqual(pids.map(alive), pids.map(() => true));
  stand.kill('SIGKILL');
  await exit;
  return pids;
}

test('a detached process and what it starts end themselves when the test process is killed', { skip, timeout: 30_000 }, async t => {
  const pids = await killed(t, `
    const inner = "setInterval(() => {}, 1000)";
    const outer = "const c = require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(inner) + "], { detached: true, stdio: 'ignore' }); console.log(JSON.stringify([process.pid, c.pid])); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    const child = spawn(process.execPath, ['-e', outer], { detached: true, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, NODE_OPTIONS: endsWithTest() } });
    child.stdout.on('data', data => process.stdout.write(data));`);
  assert.equal(pids.length, 2);
  while (pids.some(alive)) await delay(20, undefined, { signal: t.signal });
});

test('a program that is not Node ends when the test process is killed, also while it is stopped', { skip, timeout: 30_000 }, async t => {
  const pids = await killed(t, `
    const child = startWithTest('/bin/sh', ['-c', 'echo $$; exec sleep 1000']);
    const [line] = await once(child.stdout, 'data');
    await child.signal('SIGSTOP');
    console.log(JSON.stringify([child.pid, Number(line)]));`);
  while (pids.some(alive)) await delay(20, undefined, { signal: t.signal });
});

test('the test itself ends such a program with kill', { skip, timeout: 30_000 }, async () => {
  const { startWithTest } = await import('../../scripts/test-env/with-test.mjs');
  const child = startWithTest('/bin/sh', ['-c', 'echo $$; exec sleep 1000']), exit = once(child, 'exit');
  const pid = Number((await once(child.stdout, 'data'))[0]);
  child.kill();
  await exit;
  assert.equal(alive(pid), false);
});
