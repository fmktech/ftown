import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { alive, installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { UNREACHABLE } from './program-state.js';
import { SessionStore } from './session-store.js';

/** no-second-start.test.ts connects the parts itself. This one sees that the real program does too, with a real tmux that loses its socket. */
test('a real bridge leaves a program alone whose tmux has lost its socket', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t), tmux = join(f.ftown, 'cli/dist/tmux.js'), own = join(f.root, 'own-servers');
  // Other tests have tmux servers too, which this bridge would rightly count.
  const code = readFileSync(tmux, 'utf8'), servers = 'export async function ftownTmuxServers() {';
  assert.equal(code.split(servers).length, 2);
  writeFileSync(own, '');
  writeFileSync(tmux, `import { readFileSync as readOwn } from 'node:fs';\n${code.replace(servers, `export async function ftownTmuxServers() {
    const own = readOwn(${JSON.stringify(own)}, 'utf8').split(' '); return (await everyServer()).filter(pid => own.includes(pid));
}
async function everyServer() {`)}`);
  const start = async () => { const { code: ended, output } = await f.cli(['start', '--background', ...LOCAL]); assert.equal(ended, 0, output); await f.settled(); };
  const ask = async (method: string, path: string, body?: unknown) => {
    const { port, token } = f.pointer()!;
    const answer = await fetch(`http://127.0.0.1:${port}/api/sessions${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: answer.status, body: JSON.parse(await answer.text()) };
  };
  await start();
  const store = new SessionStore(f.pointer()!.dataDir), noted = join(f.root, 'program');
  const { session } = (await ask('POST', '', { name: 'solo', projectName: 'P', shellType: 'shell', workingDir: f.root, command: `echo $$ >> ${noted}; exec sleep 600` })).body;
  const programs = () => { try { return readFileSync(noted, 'utf8').trim().split('\n').map(Number); } catch { return []; } };
  await f.until('the program runs', () => programs()[0] > 0);
  const said = execFileSync('tmux', ['-L', 'ftown', 'list-sessions', '-F', '#{pid} #{socket_path}'], { env: { ...process.env, TMUX_TMPDIR: f.env.TMUX_TMPDIR }, encoding: 'utf8' }).trim().split(' ');
  const server = Number(said[0]);
  t.after(() => { if (alive(server)) process.kill(server); });
  assert.ok(said[1].startsWith(f.root), said[1]);
  writeFileSync(own, String(server));

  assert.equal((await f.cli(['stop'])).code, 0);
  rmSync(said[1]);
  await start();
  assert.equal((await store.loadSession(session.id))!.status, 'running');
  assert.ok(alive(programs()[0]));
  const screen = JSON.stringify((await ask('GET', `/${session.id}/screen`)).body).replace(/\\[rn]|\s/g, '');
  assert.ok(screen.includes(UNREACHABLE.replace(/\s/g, '')), screen);
  for (const [method, path] of [['POST', '/stop'], ['POST', '/retry'], ['DELETE', '']]) {
    const answer = await ask(method, `/${session.id}${path}`);
    assert.deepEqual([answer.status, answer.body.error], [409, UNREACHABLE], method + path);
  }
  assert.equal(programs().length, 1, 'no second program');
  const restarted = await f.cli(['restart']);
  assert.equal(restarted.code, 0, `it does not hold up a restart: ${restarted.output}`);
  await f.settled();
  assert.ok(alive(programs()[0]));

  // As after a restart of the computer: the server is gone, and nobody has to be careful any more.
  process.kill(server);
  await f.until('the server ended', () => !alive(server));
  assert.equal((await f.cli(['stop'])).code, 0);
  await start();
  assert.notEqual((await store.loadSession(session.id))!.status, 'running');
});
