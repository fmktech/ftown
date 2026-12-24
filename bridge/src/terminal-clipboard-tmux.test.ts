/** Copy and paste through a real tmux with ftown's options, on a socket of its own. The browser side has its own tests in ui/. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as pty from 'node-pty';
import { pastedImagePaths } from './protocol/session-images.js';
import { TMUX_CONFIG, isTmuxAvailable } from './tmux.js';

const skip = !isTmuxAvailable() && process.env.CI !== 'true' ? 'tmux is not installed' : false;

/** Runs a node program in a tmux pane and attaches to it the way the bridge does. */
async function pane(t: TestContext, program: string) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-clip-'));
  const socket = join(dir, 's');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TMUX') && !name.startsWith('FTOWN_'))) as Record<string, string>;
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args], { env, encoding: 'utf8' });
  await writeFile(join(dir, 'tmux.conf'), TMUX_CONFIG);
  await writeFile(join(dir, 'program.cjs'), program);
  tmux('-f', join(dir, 'tmux.conf'), 'new-session', '-d', '-s', 'clip', '-x', '400', '-y', '24', process.execPath, join(dir, 'program.cjs'), socket);
  const client = pty.spawn('tmux', ['-S', socket, 'attach-session', '-t', '=clip'], { name: 'xterm-256color', cols: 400, rows: 24, env });
  let output = ''; let wake = () => {};
  client.onData(data => { output += data; wake(); });
  t.after(async () => {
    client.kill();
    try { tmux('kill-server'); } catch { /* The program may have ended the server already. */ }
    await rm(dir, { recursive: true, force: true });
  });
  /** Waits for output, not for time; the test's own limit reports a missing match. */
  const until = async (pattern: RegExp): Promise<RegExpExecArray> => {
    for (;;) {
      const match = pattern.exec(output);
      if (match) return match;
      await new Promise<void>(resolve => { wake = resolve; });
    }
  };
  return { client, until };
}

test('a copy made like Claude Code does reaches the outer terminal as OSC 52 with an empty selection', { skip, timeout: 60_000 }, async t => {
  const text = 'copié ✓\nline two';
  const { client, until } = await pane(t, `
    const { execFileSync } = require('node:child_process');
    process.stdin.setRawMode(true);
    process.stdin.once('data', () => execFileSync('tmux', ['-S', process.argv[2], 'load-buffer', '-w', '-'], { input: ${JSON.stringify(text)} }));
    console.log('READY');
  `);
  // The client is attached once it shows the program's output.
  await until(/READY/);
  client.write('x');
  // eslint-disable-next-line no-control-regex
  const [, selection, data] = await until(/\x1b\]52;([^;]*);([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/);
  assert.equal(selection, '');
  assert.equal(Buffer.from(data, 'base64').toString('utf8'), text);
});

test('a pasted image path arrives in the program unchanged, as one bracketed paste', { skip, timeout: 60_000 }, async t => {
  const { client, until } = await pane(t, `
    process.stdin.setRawMode(true);
    let input = '';
    process.stdin.on('data', data => { input += data; if (input.endsWith('\\x1b[201~')) console.log('GOT:' + Buffer.from(input).toString('hex') + ':END'); });
    process.stdout.write('\\x1b[?2004hREADY');
  `);
  await until(/READY/);
  const text = `\x1b[200~${pastedImagePaths(['/data dir/sessions/a/pasted-images/image-1.png', '/b/image-2.jpg'])}\x1b[201~`;
  client.write(text);
  const [, hex] = await until(/GOT:([0-9a-f]+):END/);
  assert.equal(Buffer.from(hex, 'hex').toString('utf8'), text);
});
