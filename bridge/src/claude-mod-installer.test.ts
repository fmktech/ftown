import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CLAUDE_MOD_FILES, claudeModLaunchPath, claudeModProbe, createClaudeModLaunchPath, installClaudeMod, readClaudeVersion, supportsClaudeMods } from './claude-mod-installer.js';

test('Claude Mod assets install independently of the original package and repair in place', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'ftown-claude-mod-'));
  try {
    const source = join(temporary, 'source');
    const home = join(temporary, 'home');
    for (const file of CLAUDE_MOD_FILES) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      writeFileSync(join(source, file), file);
    }
    const destination = installClaudeMod(source, home);
    writeFileSync(join(destination, 'hooks/register.js'), 'damaged');
    assert.equal(installClaudeMod(source, home), destination);
    rmSync(source, { recursive: true });
    for (const file of CLAUDE_MOD_FILES) {
      assert.equal(readFileSync(join(destination, file), 'utf8'), file);
      assert.equal(statSync(join(destination, file)).mode & 0o777, 0o600);
    }
    assert.equal(claudeModLaunchPath({ home, probeVersion: () => '2.1.302 (Claude Code)' }), destination);
    assert.equal(claudeModLaunchPath({ home, probeVersion: () => '2.1.286 (Claude Code)' }), undefined);
    assert.equal(claudeModLaunchPath({ home, probeVersion: () => { throw new Error('missing'); } }), undefined);
    rmSync(join(destination, 'hooks/register.js'));
    assert.equal(claudeModLaunchPath({ home, probeVersion: () => { throw new Error('must not probe missing assets'); } }), undefined);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('Claude Mod installation refuses foreign symlink destinations', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'ftown-claude-symlink-'));
  try {
    const home = join(temporary, 'home');
    const outside = join(temporary, 'outside');
    mkdirSync(join(home, '.ftown'), { recursive: true }); mkdirSync(outside);
    symlinkSync(outside, join(home, '.ftown/claude-plugin'));
    assert.throws(() => installClaudeMod('/unused', home), /symlink/);
    assert.deepEqual(readdirSync(outside), []);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('Claude Mod version gate rejects unknown and prerelease versions', () => {
  for (const version of ['2.1.287', '2.1.302 (Claude Code)', '2.2.0', '3.0.0']) assert.equal(supportsClaudeMods(version), true, version);
  for (const version of ['', 'unknown', '2.1.286', '2.0.999', '1.99.999', '2.1.287-beta.1', 'bad 2.1.302']) assert.equal(supportsClaudeMods(version), false, version);
});

test('a claude that hangs is cut off at the limit and launches without the Mod', { skip: process.platform === 'win32' ? 'POSIX #! claude shim' : false }, t => {
  const temporary = mkdtempSync(join(tmpdir(), 'ftown-claude-hang-'));
  const path = process.env.PATH; const { timeoutMs } = claudeModProbe;
  t.after(() => {
    claudeModProbe.timeoutMs = timeoutMs;
    if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
    rmSync(temporary, { recursive: true, force: true });
  });
  assert.equal(timeoutMs, 1500);
  for (const file of CLAUDE_MOD_FILES) {
    const target = join(temporary, '.ftown/claude-plugin', file);
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, 'asset');
  }
  // It ignores SIGTERM and would answer with a compatible version, but only long after the limit; a slow machine only
  // makes it later. The probe blocks the bridge, so nothing less than SIGKILL keeps the limit.
  writeFileSync(join(temporary, 'claude'), `#!${process.execPath}\nprocess.on('SIGTERM', () => {});\nsetTimeout(() => console.log('2.1.302 (Claude Code)'), 20_000);\n`);
  chmodSync(join(temporary, 'claude'), 0o755);
  process.env.PATH = temporary;
  claudeModProbe.timeoutMs = 50;
  assert.throws(readClaudeVersion, { code: 'ETIMEDOUT', signal: 'SIGKILL' });
  assert.equal(claudeModLaunchPath({ home: temporary }), undefined);
});

test('default compatibility cache ignores wall steps at its exact expiry', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'ftown-claude-cache-'));
  const originalDateNow = Date.now;
  const originalPerformanceNow = Object.getOwnPropertyDescriptor(performance, 'now');
  let wall = 1_000_000, elapsed = 0;
  Date.now = () => wall;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => elapsed });
  try {
    for (const jump of [-600_000, 600_000]) for (const supported of [true, false]) {
      const home = join(temporary, `${jump}-${supported}`);
      const destination = join(home, '.ftown/claude-plugin');
      for (const file of CLAUDE_MOD_FILES) { mkdirSync(dirname(join(destination, file)), { recursive: true }); writeFileSync(join(destination, file), 'asset'); }
      let version = supported ? '2.1.302' : '2.1.286', calls = 0;
      const launchPath = createClaudeModLaunchPath(() => { calls++; return version; });
      wall = 1_000_000; elapsed = 0;
      assert.equal(launchPath({ home }), supported ? destination : undefined);
      version = supported ? '2.1.286' : '2.1.302'; wall += jump; elapsed = 59_999;
      assert.equal(launchPath({ home }), supported ? destination : undefined);
      assert.equal(calls, 1);
      elapsed = 60_000;
      assert.equal(launchPath({ home }), supported ? undefined : destination);
      assert.equal(calls, 2);
    }
  } finally {
    Date.now = originalDateNow;
    if (originalPerformanceNow) Object.defineProperty(performance, 'now', originalPerformanceNow);
    else delete (performance as { now?: () => number }).now;
    rmSync(temporary, { recursive: true, force: true });
  }
});
