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

/** Starts `sleep` through the helper, whose process first loads `preload`. Whatever goes wrong, no program and no open pipe stays behind. */
async function started(t: TestContext, preload = '') {
  const { startWithTest } = await import('../../scripts/test-env/with-test.mjs');
  const before = process.env.NODE_OPTIONS;
  if (preload) process.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
  let child: ReturnType<typeof startWithTest>;
  try { child = startWithTest('/bin/sh', ['-c', 'echo $$; exec sleep 1000']); }
  finally { if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before; }
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.pipe(process.stderr);
  const pid = () => Number(output);
  t.after(() => {
    child.kill('SIGKILL');
    if (pid() && alive(pid())) process.kill(pid(), 'SIGKILL');
    child.stdout.destroy();
  });
  return { child, exit: once(child, 'exit'), pid };
}

test('the test itself ends such a program with kill', { skip, timeout: 30_000 }, async t => {
  const { child, exit, pid } = await started(t);
  await once(child.stdout, 'data');
  child.kill();
  await exit;
  assert.equal(alive(pid()), false);
});

test('a kill in the moment in which the program starts ends it, too', { skip, timeout: 30_000 }, async t => {
  // The program can tell the test that it runs before the helper goes on after its start. Here the signal comes right there.
  const { child, exit, pid } = await started(t, `
    import child_process from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
    const { spawn } = child_process;
    child_process.spawn = (...args) => { const child = spawn(...args); process.kill(process.pid, 'SIGTERM'); return child; };
    syncBuiltinESMExports();`);
  const closed = once(child.stdout, 'close');
  await exit;
  // Nothing holds the pipe any more, so the program is gone, whether or not it came to print its PID.
  await Promise.race([closed, once(t.signal, 'abort')]);
  assert.equal(t.signal.aborted, false);
  assert.equal(pid() > 0 && alive(pid()), false);
});

test('a program does not start any more when the test has gone before', { skip, timeout: 30_000 }, async t => {
  const { child, exit, pid } = await started(t, `import { once } from 'node:events'; if (process.connected) await once(process, 'disconnect');`);
  child.disconnect();
  await exit;
  assert.equal(pid(), 0);
});
