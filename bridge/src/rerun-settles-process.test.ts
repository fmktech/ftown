import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { executable, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { apiResponse } from './cli-client.js';

/** rerun-settles.test.ts connects the parts itself. This one sees that the real program does too. */
test('in a real bridge, Rerun closes the notice of the crash', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), stays = join(f.root, 'stays');
  for (const name of ['tmux', 'sleep']) symlinkSync(executable(name)!, join(f.bin, name));
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const ask = async (method: string, path: string, body?: unknown) => {
    const answer = await apiResponse(f.pointer()!, method, `/api/sessions${path}`, body), text = JSON.stringify(answer.body);
    assert.ok(answer.status < 300, `${method} ${path}: ${answer.status} ${text}`);
    return JSON.parse(text);
  };
  const { session } = await ask('POST', '', { name: 'solo', projectName: 'P', shellType: 'shell', workingDir: f.root, command: `test -e ${stays} && exec sleep 600; exit 3` });
  const open = async () => ((await ask('GET', `/${session.id}/attention`)).events as { title: string; resolvedAt?: string }[]).filter(item => !item.resolvedAt).map(item => item.title);
  await f.until('the notice of the crash', async () => (await open()).length);
  assert.deepEqual(await open(), ['Session blocked']);
  writeFileSync(stays, '');
  assert.equal((await ask('POST', `/${session.id}/retry`)).session.status, 'running');
  assert.deepEqual(await open(), []);
});
