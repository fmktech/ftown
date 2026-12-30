/**
 * Cache behavior for hasTmuxSession: the has-session probe is a synchronous
 * tmux subprocess run on every terminal_watch (and re-sent every ~20s by each
 * watcher), so it must be served from a short-TTL cache — both true and false
 * outcomes — rather than spawning tmux each time. Uses the injected test probe/
 * clock seams so no real tmux process is spawned.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createTmuxSession,
  hasTmuxSession,
  invalidateTmuxSessionCache,
  __setTmuxProbeForTest,
  __resetTmuxProbeForTest,
  tmuxRefusal,
} from './tmux.js';

afterEach(() => {
  __resetTmuxProbeForTest();
});

describe('hasTmuxSession negative/positive cache', () => {
  it('probes tmux only once for repeated calls within the TTL', () => {
    let calls = 0;
    let clock = 1000;
    __setTmuxProbeForTest({ probe: () => { calls += 1; return true; }, now: () => clock });

    assert.strictEqual(hasTmuxSession('s1'), true);
    assert.strictEqual(hasTmuxSession('s1'), true);
    clock += 1999; // still inside the 2000ms window
    assert.strictEqual(hasTmuxSession('s1'), true);
    assert.strictEqual(calls, 1);
  });

  it('caches a false result too (foreign/dead session does not re-spawn tmux)', () => {
    let calls = 0;
    let clock = 1000;
    __setTmuxProbeForTest({ probe: () => { calls += 1; return false; }, now: () => clock });

    assert.strictEqual(hasTmuxSession('gone'), false);
    assert.strictEqual(hasTmuxSession('gone'), false);
    assert.strictEqual(calls, 1);
  });

  it('re-probes after the TTL expires', () => {
    let calls = 0;
    let clock = 1000;
    __setTmuxProbeForTest({ probe: () => { calls += 1; return true; }, now: () => clock });

    assert.strictEqual(hasTmuxSession('s1'), true);
    clock += 2001; // past the 2000ms TTL
    assert.strictEqual(hasTmuxSession('s1'), true);
    assert.strictEqual(calls, 2);
  });

  it('keys the cache per sessionId', () => {
    let calls = 0;
    __setTmuxProbeForTest({ probe: () => { calls += 1; return true; }, now: () => 1000 });

    hasTmuxSession('a');
    hasTmuxSession('b');
    hasTmuxSession('a');
    assert.strictEqual(calls, 2);
  });

  it('invalidateTmuxSessionCache forces the next call to re-probe', () => {
    let calls = 0;
    __setTmuxProbeForTest({ probe: () => { calls += 1; return true; }, now: () => 1000 });

    hasTmuxSession('s1');
    invalidateTmuxSessionCache('s1');
    hasTmuxSession('s1');
    assert.strictEqual(calls, 2);
  });
});

describe('tmux session environment', () => {
  it('drops the background marker that an older tmux server still carries', { skip: process.platform === 'win32' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ftown-tmux-env-'));
    const { HOME, PATH } = process.env;
    t.after(() => { Object.assign(process.env, { HOME, PATH }); rmSync(dir, { recursive: true, force: true }); });
    // Stands in for tmux: runs the shell command of `new-session` with the environment of a server that a background bridge started.
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh
case "$*" in *new-session*) ;; *) exit 1 ;; esac
for command; do :; done
export FTOWN_BACKGROUND_BRIDGE=1 FTOWN_STARTED_BY_UPDATE=1 FROM_SERVER=1
exec /bin/sh -c "$command"
`, { mode: 0o755 });
    Object.assign(process.env, { HOME: dir, PATH: `${dir}:${PATH}` });
    const output = join(dir, 'seen');
    await createTmuxSession({ sessionId: 'environment-test', command: `env > '${output}'`, cwd: dir, cols: 80, rows: 24,
      env: { HOME: dir, PATH: process.env.PATH!, TMUX_TMPDIR: dir, FROM_BRIDGE: '1' } });
    const seen = readFileSync(output, 'utf8');
    assert.match(seen, /^FROM_SERVER=1$/m);
    assert.match(seen, /^FROM_BRIDGE=1$/m);
    assert.doesNotMatch(seen, /FTOWN_BACKGROUND_BRIDGE|FTOWN_STARTED_BY_UPDATE/);
  });

  it('a start that tmux refuses takes its files away, but not those of a newer start', { skip: process.platform === 'win32', timeout: 20_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ftown-tmux-newer-')), id = `newer-${process.pid}`, file = join(tmpdir(), `ftown-env-${id}`), { PATH } = process.env;
    t.after(() => { process.env.PATH = PATH; rmSync(dir, { recursive: true, force: true }); rmSync(file, { force: true }); });
    // Stands in for tmux: a start with SLOW says that it is there, waits until it is let go and is refused. One without is taken.
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh
case "$*" in *new-session*) ;; *) exit 1 ;; esac
[ -n "$SLOW" ] || exit 0
echo there > '${dir}/there'; read -r go < "${dir}/$SLOW"; echo refused >&2; exit 1
`, { mode: 0o755 });
    execFileSync('mkfifo', ['there', 'one', 'two'].map(name => join(dir, name)));
    process.env.PATH = `${dir}:${PATH}`;
    const start = (extra: Record<string, string>) => createTmuxSession({ sessionId: id, command: 'true', cwd: dir, cols: 80, rows: 24, env: { PATH: process.env.PATH!, TMUX_TMPDIR: dir, ...extra } });
    const slow = async (name = 'one') => { const refused = assert.rejects(start({ SLOW: name }), /refused/); await readFile(join(dir, 'there')); return { refused, go: () => writeFile(join(dir, name), 'go\n') }; };
    const alone = await slow(); assert.equal(existsSync(file), true); await alone.go(); await alone.refused;
    assert.equal(existsSync(file), false, 'nobody else needs it');
    const old = await slow(); await start({ NEW: '1' }); await old.go(); await old.refused;
    assert.match(readFileSync(file, 'utf8'), /NEW/, 'the new run has not read it yet');
    const older = await slow(), newer = await slow('two'); await older.go(); await older.refused; assert.equal(existsSync(file), true);
    await newer.go(); await newer.refused; assert.equal(existsSync(file), false, 'the newer one still knows that it is the latest');
  });

  it('says why the files of a start cannot be written, and leaves none', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ftown-tmux-files-')), before = process.env.TMPDIR, id = 'files', file = join(dir, `ftown-env-${id}`);
    t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; rmSync(dir, { recursive: true, force: true }); });
    process.env.TMPDIR = dir; writeFileSync(file, 'half', { mode: 0o400 });
    const error = await createTmuxSession({ sessionId: id, command: 'true', cwd: dir, cols: 80, rows: 24, env: { TMUX_TMPDIR: dir } }).then(() => undefined, (fault: unknown) => fault);
    assert.match(tmuxRefusal(error), /^EACCES: permission denied/);
    assert.equal(existsSync(file), false);
  });
});
