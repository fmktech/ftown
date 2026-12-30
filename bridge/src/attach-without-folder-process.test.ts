import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { executable, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { apiResponse } from './cli-client.js';
import { NOT_SHOWN } from './program-state.js';

test('an agent whose folder is gone goes on over a restart of ftown, and ftown attaches to it once', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), folder = join(f.root, 'own');
  for (const name of ['tmux', 'sleep']) symlinkSync(executable(name)!, join(f.bin, name));
  mkdirSync(folder);
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const ask = async (method: string, path: string, body?: unknown) => (await apiResponse(f.pointer()!, method, `/api/sessions${path}`, body)).body as any;
  const { session } = await ask('POST', '', { name: 'solo', projectName: 'P', shellType: 'shell', workingDir: folder, command: 'read a; echo "got $a."; read b; echo "got $b."; sleep 600' });
  const attached = () => f.log().split('Attached to tmux session').length - 1, says = async (words: string) => (await ask('GET', `/${session.id}/screen`)).lines?.join('\n').includes(words);
  await f.until('it is attached', () => attached() === 1);
  await ask('POST', `/${session.id}/keys`, { keys: 'one\n' });
  await f.until('it answers', () => says('got one.'));
  rmSync(folder, { recursive: true });
  const restarted = await f.cli(['restart']);
  assert.equal(restarted.code, 0, restarted.output);
  await f.until('it is attached again', () => attached() >= 2);
  await ask('POST', `/${session.id}/keys`, { keys: 'two\n' });
  await f.until('it can be typed to and seen', () => says('got two.'));
  assert.equal(attached(), 2);
});

test('an agent whose terminal cannot be shown says so after a few tries, goes on, and can be stopped and started again', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), refuse = join(f.root, 'refuse');
  symlinkSync(executable('sleep')!, join(f.bin, 'sleep'));
  writeFileSync(join(f.bin, 'tmux'), `#!/bin/sh\ncase "$*" in *attach-session*) [ -e '${refuse}' ] && exit 1 ;; esac\nexec '${executable('tmux')!}' "$@"\n`, { mode: 0o755 });
  const started = await f.cli(['start', '--background', ...LOCAL]);
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const ask = async (method: string, path: string, body?: unknown) => (await apiResponse(f.pointer()!, method, `/api/sessions${path}`, body)).body as any;
  const { session } = await ask('POST', '', { name: 'solo', projectName: 'P', shellType: 'shell', workingDir: f.root, command: 'echo begin; sleep 600' });
  const tries = () => f.log().split('Attached to tmux session').length - 1, status = async () => (await ask('GET', `/${session.id}`)).session?.status;
  const says = async (words: string) => (await ask('GET', `/${session.id}/screen`)).lines?.join(' ').replace(/\s+/g, ' ').includes(words);
  await f.until('it is seen', () => says('begin'));
  writeFileSync(refuse, '');
  const restarted = await f.cli(['restart']);
  assert.equal(restarted.code, 0, restarted.output);
  await f.until('it is told', () => f.log().includes(`No tmux client stays attached to ${session.id}`));
  const last = tries();
  // One before the restart, seven after it. A slow computer can need more, as a client that lasts a second begins the count anew.
  assert.ok(last >= 8, `${last} tries`);
  assert.equal(await status(), 'running');
  await f.until('the terminal says it', () => readFileSync(join(f.ftown, 'data/sessions', session.id, 'terminal.log'), 'utf8').includes(NOT_SHOWN));
  await ask('POST', `/${session.id}/stop`);
  await f.until('it is stopped', async () => await status() === 'completed');
  assert.equal(tries(), last, 'nobody tries again');
  rmSync(refuse);
  await ask('POST', `/${session.id}/retry`);
  await f.until('it is seen again', () => says('begin'));
});
