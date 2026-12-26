import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { alive, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { apiResponse } from './cli-client.js';
import type { BridgePointer, MailMessage } from './wire-types.js';

test('a bridge that is stopped between marking a mail and answering still gives it to its reader', { skip }, async t => {
  const f = await installation(t), hold = join(f.root, 'hold.mjs');
  // The mark is on disk, but the bridge learns of it only later: the stop falls into this time.
  writeFileSync(hold, `
    import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => { await rename(from, to); if (String(to).endsWith('inbox.jsonl')) await new Promise(done => setTimeout(done, 700)); };
    syncBuiltinESMExports();`);
  const started = await f.cli(['start', '--background', ...LOCAL], { NODE_OPTIONS: `${f.env.NODE_OPTIONS} --import=${hold}` });
  assert.equal(started.code, 0, started.output);
  const current = f.pointer()!, pointer = current as unknown as BridgePointer;
  await f.settled();
  const folder = join(current.dataDir, 'sessions', 'agent'), inbox = join(folder, 'inbox.jsonl');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'session.json'), JSON.stringify({ id: 'agent', name: 'agent', command: 'x', shellType: 'pi', status: 'completed', bridgeId: pointer.bridgeId, createdAt: '', updatedAt: '' }));
  writeFileSync(inbox, JSON.stringify({ id: 'm1', ts: new Date().toISOString(), from: 'x', to: 'agent', type: 'message', body: 'important' }) + '\n');
  const reading = apiResponse(pointer, 'GET', '/api/sessions/agent/inbox?wait=0')
    .then(answer => (answer.body as unknown as { messages: MailMessage[] }).messages.map(message => message.body), () => []);
  const marked = () => !!(JSON.parse(readFileSync(inbox, 'utf8')) as MailMessage).deliveredAt;
  await f.until('mail marked', marked);
  process.kill(current.pid, 'SIGTERM');
  assert.deepEqual(await reading, ['important']);
  await f.until('bridge ended', () => !alive(current.pid));
  assert.equal(marked(), true);
});
