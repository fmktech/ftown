import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('a real bridge starts no agent in another folder than its own', { skip, timeout: 240_000 }, async t => {
  const f = await bridgeOfItsOwn(t), store = new SessionStore(f.pointer()!.dataDir), folder = join(f.root, 'own'), where = join(f.root, 'where');
  // A stand-in for an agent that can go on with its conversation. It notes where it works.
  writeFileSync(join(f.bin, 'pi'), `#!/bin/sh\npwd >> '${where}'\nexec sleep 600\n`, { mode: 0o755 });
  const worked = () => { try { return readFileSync(where, 'utf8').trim().split('\n'); } catch { return []; } };
  const ask = async (method: string, path: string, body?: unknown) => { const answer = await apiResponse(f.pointer()!, method, `/api/sessions${path}`, body); return { status: answer.status, body: answer.body as any }; };
  const missing = { failed: true, why: 'folder_missing' }, words = `the project folder is missing: ${folder}`;
  mkdirSync(folder);
  const { session: { id } } = (await ask('POST', '', { name: 'solo', projectName: 'P', shellType: 'pi', workingDir: folder })).body;
  const stored = async () => (await store.loadSession(id))!, refused = async () => { const { status, block } = await stored(); return status === 'error' && !!block?.start; };
  await f.until('it works', () => worked().length === 1);

  rmSync(folder, { recursive: true });
  const handed = await ask('POST', `/${id}/handoff`, { shellType: 'pi' });
  assert.deepEqual([handed.status, handed.body.error, (await stored()).status], [500, `Nothing was handed off: ${words}`, 'running']);

  await ask('POST', `/${id}/stop`);
  await ask('POST', `/${id}/retry`);
  await f.until('Rerun is refused', refused);
  const told = await stored();
  assert.deepEqual([told.block!.start, told.errorReason], [missing, `The program could not be started: ${words}. As soon as it is back, Rerun works again.`]);

  // As after a restart of the computer: the program is gone, and the session is stored as running.
  assert.equal((await f.cli(['stop'])).code, 0);
  const { block: _block, errorReason: _reason, ...before } = told;
  await store.saveSession({ ...before, status: 'running' });
  assert.equal((await f.cli(['start', '--background', ...LOCAL])).code, 0);
  await f.until('the start of ftown is refused', refused);
  assert.deepEqual((await stored()).block!.start, missing);
  assert.equal(worked().length, 1, 'nothing worked anywhere else');

  mkdirSync(folder);
  assert.equal((await ask('POST', `/${id}/retry`)).status, 200);
  await f.until('it works again', () => worked().length === 2);
  assert.deepEqual(new Set(worked()), new Set([folder]));
  assert.equal((await stored()).block, undefined);

  await ask('POST', `/${id}/stop`); rmSync(folder, { recursive: true });
  assert.equal((await ask('DELETE', `/${id}`)).status, 200);
  assert.equal(await store.loadSession(id), null);
});
