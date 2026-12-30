import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { installation, LOCAL, skip } from './bridge-process-fixtures.test.js';

/** rerun-settles.test.ts connects the parts itself. This one sees that the real program does too. */
test('in a real bridge, Rerun closes the notice of the crash', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), stays = join(f.root, 'stays');
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const { port, token } = f.pointer()!;
  const ask = async (method: string, path: string, body?: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${port}/api/sessions${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await answer.text();
    assert.ok(answer.ok, `${method} ${path}: ${answer.status} ${text}`);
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
