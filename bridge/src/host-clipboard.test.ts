import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostClipboard, type RunTool } from './host-clipboard.js';

const linux = (env: NodeJS.ProcessEnv, run: RunTool, now?: () => number) => hostClipboard({ platform: 'linux', env, run, wsl: () => false, now });
/** The answer after the check that the first call starts. The tools here answer without delay. */
const settled = async (probe: () => boolean | undefined) => { probe(); await new Promise(resolve => setImmediate(resolve)); return probe(); };
const never: RunTool = async () => { throw new Error('must not run'); };

test('macOS and WSL always have a clipboard; Linux without a display never has', async () => {
  assert.equal(await settled(hostClipboard({ platform: 'darwin', env: {}, run: never })), true);
  assert.equal(await settled(hostClipboard({ platform: 'linux', env: {}, run: never, wsl: () => true })), true);
  assert.equal(await settled(linux({}, never)), false);
});

test('Linux needs a display that answers and an installed tool', async () => {
  const answer = (code: number | 'ENOENT', stderr = ''): RunTool => async () => ({ code, stderr });
  assert.equal(await settled(linux({ DISPLAY: ':0' }, answer(0))), true);
  assert.equal(await settled(linux({ DISPLAY: ':0' }, answer(1, 'Error: target TARGETS not available'))), true, 'an empty clipboard is still usable');
  assert.equal(await settled(linux({ DISPLAY: 'localhost:10' }, answer(1, "Error: Can't open display: localhost:10"))), false);
  assert.equal(await settled(linux({ DISPLAY: ':0' }, answer('ENOENT'))), false);
  assert.equal(await settled(linux({ WAYLAND_DISPLAY: 'wayland-0' }, answer(1, 'Nothing is copied'))), true);
  assert.equal(await settled(linux({ WAYLAND_DISPLAY: 'wayland-0' }, answer(1, 'Failed to connect to a Wayland server'))), false);
});

test('the answer is checked again after a minute, not on every call', async () => {
  let clock = 0, runs = 0;
  const probe = linux({ DISPLAY: ':0' }, async () => { runs++; return { code: runs === 1 ? 0 : 'ENOENT', stderr: '' }; }, () => clock);
  assert.equal(await settled(probe), true); assert.equal(probe(), true); assert.equal(runs, 1);
  clock = 60_001;
  assert.equal(probe(), true, 'the last answer is given while the new check runs');
  assert.equal(await settled(probe), false); assert.equal(runs, 2);
});

test('a clipboard tool that hangs never holds up the answer', () => {
  assert.equal(linux({ DISPLAY: ':0' }, () => new Promise(() => {}))(), undefined);
});
