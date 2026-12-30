import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executable, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { apiResponse } from './cli-client.js';
import { SessionStore } from './session-store.js';

async function bridgeOfItsOwn(t: TestContext) {
  const f = await installation(t), tmux = join(f.ftown, 'cli/dist/tmux.js');
  for (const name of ['tmux', 'sleep']) symlinkSync(executable(name)!, join(f.bin, name));
  // Other tests and the person's own ftown have tmux servers too, which this bridge would rightly count.
  const code = readFileSync(tmux, 'utf8'), servers = 'export async function ftownTmuxServers() {';
  assert.equal(code.split(servers).length, 2);
  writeFileSync(tmux, code.replace(servers, `${servers} return [];`));
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  return f;
}

/** failed-start.test.ts connects the parts itself. This one sees that the real program does too. */
test('a real bridge frees a session that is stored as running without a program', { skip, timeout: 240_000 }, async t => {
  const f = await bridgeOfItsOwn(t), wait = join(f.root, 'wait');
  const { dataDir } = f.pointer()!, store = new SessionStore(dataDir);
  const ask = async (method: string, path: string, body?: unknown) => {
    const answer = await apiResponse(f.pointer()!, method, `/api/sessions${path}`, body);
    return { status: answer.status, body: answer.body as any };
  };
  const { session } = (await ask('POST', '', { name: 'solo', projectName: 'P', shellType: 'shell', workingDir: f.root, command: `test -e ${wait} && exec sleep 600; exit 0` })).body;
  const status = async () => (await store.loadSession(session.id))!.status;
  /** What an older version left behind when it could not store the end. */
  const stuck = async () => { await f.until('the end is stored', async () => await status() === 'completed'); await store.saveSession({ ...(await store.loadSession(session.id))!, status: 'running' }); };
  await stuck();
  assert.deepEqual((await ask('POST', `/${session.id}/stop`)).body, { stopped: true });
  assert.equal(await status(), 'completed');
  await stuck();
  writeFileSync(wait, '');
  assert.equal((await ask('POST', `/${session.id}/retry`)).status, 200);
  const again = await ask('POST', `/${session.id}/retry`);
  assert.deepEqual([again.status, again.body.error], [409, 'Session is already running']);
});

test('a real bridge that cannot bring a session back tells it as a failed start, not by its old screen', { skip, timeout: 240_000 }, async t => {
  const f = await bridgeOfItsOwn(t), store = new SessionStore(f.pointer()!.dataDir), at = new Date().toISOString();
  await store.saveSession({ id: 'lost', name: 'lost', command: 'pi', shellType: 'pi', status: 'running', bridgeId: f.pointer()!.bridgeId, workingDir: f.root, createdAt: at, updatedAt: at });
  await store.appendTerminalData('lost', 'Error: usage limit reached\r\n');
  // The disk is full just when the program would be started.
  const file = join(f.ftown, 'cli/dist/create-ftown-session.js'), code = readFileSync(file, 'utf8'), start = 'await staggerHarnessSpawn(session.shellType);';
  assert.equal(code.split(start).length, 2);
  writeFileSync(file, code.replace(start, "throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });"));
  // It is stored as running, but has no program that could end.
  const restarted = await f.cli(['restart', '--force']);
  assert.equal(restarted.code, 0, restarted.output);
  await f.until('the failed start is told', async () => !!(await store.loadSession('lost'))?.block);
  const { status, block } = (await store.loadSession('lost'))!;
  assert.deepEqual([status, block!.reason, block!.start, block!.screenTail], ['error', 'crashed', { failed: true, why: 'disk_full' }, '']);
});
