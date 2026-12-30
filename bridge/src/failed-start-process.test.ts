import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { executable, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { apiResponse } from './cli-client.js';
import { SessionStore } from './session-store.js';

/** failed-start.test.ts connects the parts itself. This one sees that the real program does too. */
test('a real bridge frees a session that is stored as running without a program', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), tmux = join(f.ftown, 'cli/dist/tmux.js'), wait = join(f.root, 'wait');
  for (const name of ['tmux', 'sleep']) symlinkSync(executable(name)!, join(f.bin, name));
  // Other tests and the person's own ftown have tmux servers too, which this bridge would rightly count.
  const code = readFileSync(tmux, 'utf8'), servers = 'export async function ftownTmuxServers() {';
  assert.equal(code.split(servers).length, 2);
  writeFileSync(tmux, code.replace(servers, `${servers} return [];`));
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const { dataDir } = f.pointer()!, store = new SessionStore(dataDir);
  const ask = async (method: string, path: string, body?: unknown) => {
    const answer = await apiResponse(f.pointer()!, method, `/api/sessions${path}`, body);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
