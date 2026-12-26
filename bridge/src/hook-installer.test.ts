import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, before, after } from 'node:test';
import { claudeKnowsStopFailure, installClaudeHooks } from './hook-installer.js';
import { ASK_HOOK_TIMEOUT_SECONDS } from './attention-prompt-protocol.js';

test('setup reports invalid user settings as failure without replacing them', () => {
  const previous = process.env.HOME; const home = mkdtempSync(join(tmpdir(), 'ftown-hooks-')); process.env.HOME = home;
  try {
    const path = join(home, '.claude/settings.json'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '{invalid');
    assert.equal(installClaudeHooks('/tmp/notify.sh'), false);
    assert.equal(readFileSync(path, 'utf8'), '{invalid');
    writeFileSync(path, '{"custom":"keep"}');
    assert.equal(installClaudeHooks('/tmp/notify.sh'), true);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).custom, 'keep');
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; rmSync(home, { recursive: true, force: true }); }
});

function withTempHome(run: (home: string, settingsPath: string) => void): void {
  const previous = process.env.HOME; const home = mkdtempSync(join(tmpdir(), 'ftown-hooks-ask-')); process.env.HOME = home;
  try {
    const settingsPath = join(home, '.claude/settings.json');
    run(home, settingsPath);
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; rmSync(home, { recursive: true, force: true }); }
}

type AnyHookEntry = { matcher?: string; hooks?: Array<Record<string, unknown>> };

function readPreToolUse(settingsPath: string): AnyHookEntry[] {
  const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: { PreToolUse: AnyHookEntry[] } };
  return parsed.hooks.PreToolUse;
}

function askEntries(entries: AnyHookEntry[]): Array<{ matcher?: string; hook: Record<string, unknown> }> {
  const found: Array<{ matcher?: string; hook: Record<string, unknown> }> = [];
  for (const entry of entries) {
    for (const hook of entry.hooks ?? []) {
      if (typeof hook.command === 'string' && hook.command.includes('ask-hook')) found.push({ matcher: entry.matcher, hook });
    }
  }
  return found;
}

test('fresh install adds an AskUserQuestion PreToolUse ask-hook with the contract timeout and no async', () => {
  withTempHome((home, settingsPath) => {
    assert.equal(installClaudeHooks('/tmp/notify.sh'), true);
    const found = askEntries(readPreToolUse(settingsPath));
    assert.equal(found.length, 1);
    assert.equal(found[0].matcher, 'AskUserQuestion');
    assert.equal(found[0].hook.type, 'command');
    assert.equal(found[0].hook.command, `${join(home, '.ftown', 'bin', 'ftown-harness')} ask-hook`);
    assert.equal(found[0].hook.timeout, ASK_HOOK_TIMEOUT_SECONDS);
    assert.equal('async' in found[0].hook, false);
  });
});

test('second install run leaves exactly one ask-hook entry and an identical settings file', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'hooks', 'notify.sh');
    assert.equal(installClaudeHooks(notify), true);
    const first = readFileSync(settingsPath, 'utf8');
    assert.equal(installClaudeHooks(notify), true);
    assert.equal(readFileSync(settingsPath, 'utf8'), first);
    assert.equal(askEntries(readPreToolUse(settingsPath)).length, 1);
  });
});

test('install repairs a wrong timeout, a stray async flag, and a bare command path on the ask-hook entry', () => {
  withTempHome((home, settingsPath) => {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'ftown-harness ask-hook', timeout: 30, async: true }] }] },
    }));
    assert.equal(installClaudeHooks(join(home, '.ftown', 'hooks', 'notify.sh')), true);
    const found = askEntries(readPreToolUse(settingsPath));
    assert.equal(found.length, 1);
    assert.equal(found[0].matcher, 'AskUserQuestion');
    assert.equal(found[0].hook.command, `${join(home, '.ftown', 'bin', 'ftown-harness')} ask-hook`);
    assert.equal(found[0].hook.timeout, ASK_HOOK_TIMEOUT_SECONDS);
    assert.equal('async' in found[0].hook, false);
  });
});

test('install keeps an already-correct ask-hook entry and leaves the settings file unchanged', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'hooks', 'notify.sh');
    assert.equal(installClaudeHooks(notify), true);
    const before = readFileSync(settingsPath, 'utf8');
    assert.equal(installClaudeHooks(notify), true);
    assert.equal(readFileSync(settingsPath, 'utf8'), before);
    const found = askEntries(readPreToolUse(settingsPath));
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].hook, {
      type: 'command',
      command: `${join(home, '.ftown', 'bin', 'ftown-harness')} ask-hook`,
      timeout: ASK_HOOK_TIMEOUT_SECONDS,
    });
  });
});

test('install moves an ask-hook misplaced under matcher "" into the AskUserQuestion group', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'hooks', 'notify.sh');
    const askCommand = `${join(home, '.ftown', 'bin', 'ftown-harness')} ask-hook`;
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: askCommand, timeout: ASK_HOOK_TIMEOUT_SECONDS }] }] },
    }));
    assert.equal(installClaudeHooks(notify), true);
    const entries = readPreToolUse(settingsPath);
    assert.equal(entries.some((e) => (e.matcher ?? '') === '' && (e.hooks ?? []).some((h) => String(h.command).includes('ask-hook'))), false);
    const found = askEntries(entries);
    assert.equal(found.length, 1);
    assert.equal(found[0].matcher, 'AskUserQuestion');
    assert.equal(found[0].hook.command, askCommand);
    assert.equal(found[0].hook.timeout, ASK_HOOK_TIMEOUT_SECONDS);
    const first = readFileSync(settingsPath, 'utf8');
    assert.equal(installClaudeHooks(notify), true);
    assert.equal(readFileSync(settingsPath, 'utf8'), first);
  });
});

test('install removes only the misplaced ask-hook from a shared "" group and keeps the user hook', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'hooks', 'notify.sh');
    const askCommand = `${join(home, '.ftown', 'bin', 'ftown-harness')} ask-hook`;
    const userHook = { type: 'command', command: '/opt/user/guard.sh', timeout: 5 };
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '', hooks: [userHook, { type: 'command', command: askCommand, timeout: ASK_HOOK_TIMEOUT_SECONDS }] }] },
    }));
    assert.equal(installClaudeHooks(notify), true);
    const entries = readPreToolUse(settingsPath);
    const plainGroup = entries.find((e) => (e.matcher ?? '') === '' && (e.hooks ?? []).some((h) => h.command === '/opt/user/guard.sh'));
    assert.ok(plainGroup);
    assert.deepEqual(plainGroup.hooks, [userHook]);
    assert.equal(askEntries(entries).length, 1);
    assert.equal(askEntries(entries)[0].matcher, 'AskUserQuestion');
    const first = readFileSync(settingsPath, 'utf8');
    assert.equal(installClaudeHooks(notify), true);
    assert.equal(readFileSync(settingsPath, 'utf8'), first);
  });
});

test('install leaves user PreToolUse hooks and other ftown hooks untouched', () => {
  withTempHome((home, settingsPath) => {
    const userBash = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/my-audit.sh', timeout: 5 }] };
    const userAll = { matcher: '', hooks: [{ type: 'command', command: '/opt/user/guard.sh' }] };
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [userBash, userAll] } }));
    assert.equal(installClaudeHooks(join(home, '.ftown', 'hooks', 'notify.sh')), true);
    const entries = readPreToolUse(settingsPath);
    assert.deepEqual(entries[0], userBash);
    assert.deepEqual(entries[1], userAll);
    assert.equal(askEntries(entries).length, 1);
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, AnyHookEntry[]> };
    const stopCommands = (parsed.hooks.Stop ?? []).flatMap((e) => e.hooks ?? []).map((h) => h.command);
    assert.ok(stopCommands.some((c) => typeof c === 'string' && c.includes('hook-pump')));
    assert.equal(stopCommands.some((c) => typeof c === 'string' && c.includes('ask-hook')), false);
  });
});

test('Claude hooks use CLAUDE_CONFIG_DIR and fall back when it is blank', () => {
  const previousHome = process.env.HOME;
  const previousConfig = process.env.CLAUDE_CONFIG_DIR;
  const home = mkdtempSync(join(tmpdir(), 'ftown-claude-config-'));
  process.env.HOME = home;
  try {
    process.env.CLAUDE_CONFIG_DIR = join(home, 'custom');
    assert.equal(installClaudeHooks(join(home, 'notify')), true);
    assert.equal(existsSync(join(home, 'custom', 'settings.json')), true);
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), false);
    process.env.CLAUDE_CONFIG_DIR = ' ';
    assert.equal(installClaudeHooks(join(home, 'notify')), true);
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    rmSync(home, { recursive: true, force: true });
  }
});

// Tests in this module own temporary homes and must not access inherited harness paths.
const inheritedPathOverrides: NodeJS.ProcessEnv = {};
const pathOverrideNames = [
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'OPENCODE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
] as const;
before(() => {
  for (const name of pathOverrideNames) {
    inheritedPathOverrides[name] = process.env[name];
    delete process.env[name];
  }
});
after(() => {
  for (const name of pathOverrideNames) {
    const value = inheritedPathOverrides[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

test('setup also hooks the end of a turn and of a tool that failed', () => {
  withTempHome((_home, settingsPath) => {
    assert.equal(installClaudeHooks('/tmp/notify.sh', true), true);
    const hooks = (JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, AnyHookEntry[]> }).hooks;
    for (const event of ['StopFailure', 'PostToolUseFailure']) assert.deepEqual(hooks[event].flatMap(entry => entry.hooks?.map(hook => hook.command)), ['/tmp/notify.sh']);
  });
});

test('an older Claude, which would ignore the whole file, does not get the hook and loses it again', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'notify.sh');
    const own = { matcher: '', hooks: [{ type: 'command', command: '/own/hook.sh' }] };
    mkdirSync(dirname(settingsPath), { recursive: true });
    installClaudeHooks(notify, false);
    const read = () => (JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, unknown> }).hooks;
    assert.equal('StopFailure' in read(), false);
    installClaudeHooks(notify, true);
    assert.equal('StopFailure' in read(), true);
    installClaudeHooks(notify, false);
    assert.equal('StopFailure' in read(), false);
    assert.equal('PostToolUseFailure' in read(), false);
    assert.equal('Stop' in read(), true);
    // The user's own entry is the user's business.
    writeFileSync(settingsPath, JSON.stringify({ hooks: { StopFailure: [own, { matcher: 'rate_limit', hooks: [{ type: 'command', command: notify }, ...own.hooks] }] } }));
    installClaudeHooks(notify, false);
    assert.deepEqual(read().StopFailure, [own, { matcher: 'rate_limit', hooks: own.hooks }]);
  });
});

test('the hook for a failed tool is added and taken away without touching another byte', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'notify.sh');
    const read = () => readFileSync(settingsPath, 'utf8');
    const own = { type: 'command', command: '/own/hook.sh "ü"', timeout: 7 };
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls:*)'] },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [own] }] }, env: { A: '1' } }));
    installClaudeHooks(notify, true);
    // As 0.30.136 leaves it: all but the new hook, which comes last.
    const added = `,\n    "PostToolUseFailure": ${JSON.stringify([{ matcher: '', hooks: [{ type: 'command', command: notify, async: true }] }], null, 2).replaceAll('\n', '\n    ')}`;
    const withHook = read();
    assert.equal(withHook.split(added).length, 2);
    const before = withHook.replace(added, '');
    writeFileSync(settingsPath, before);
    installClaudeHooks(notify, true);
    const again = JSON.parse(read()) as { hooks: Record<string, unknown> };
    assert.notEqual(read(), before);
    assert.equal(read().replace(added, ''), before);
    assert.deepEqual(Object.keys(again.hooks).filter(event => !(event in (JSON.parse(before) as typeof again).hooks)), ['PostToolUseFailure']);
    // An older Claude: both hooks it may not know go, the user's own entry for the same event stays.
    const mine = JSON.parse(withHook) as { hooks: Record<string, unknown[]> };
    mine.hooks.PostToolUseFailure.push({ matcher: 'Bash', hooks: [own] });
    writeFileSync(settingsPath, JSON.stringify(mine, null, 2) + '\n');
    installClaudeHooks(notify, false);
    mine.hooks.PostToolUseFailure.shift(); delete mine.hooks.StopFailure;
    assert.equal(read(), JSON.stringify(mine, null, 2) + '\n');
  });
});

test('a settings file with nothing to change is not written again, however it is laid out', () => {
  withTempHome((home, settingsPath) => {
    const notify = join(home, '.ftown', 'notify.sh');
    mkdirSync(dirname(settingsPath), { recursive: true });
    installClaudeHooks(notify, true);
    const laidOut = '\n' + JSON.stringify(JSON.parse(readFileSync(settingsPath, 'utf8')), null, '\t') + '\n\n';
    writeFileSync(settingsPath, laidOut);
    assert.equal(installClaudeHooks(notify, true), true);
    assert.equal(readFileSync(settingsPath, 'utf8'), laidOut);
  });
});

test('the oldest Claude on the computer decides whether the hook is known', () => {
  withTempHome(home => {
    const place = (dir: string, body: string) => {
      mkdirSync(join(home, dir), { recursive: true });
      const path = join(home, dir, 'claude'); writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path;
    };
    const path = [join(home, 'a'), join(home, 'b'), '/usr/bin', '/bin'].join(':');
    const known = () => claudeKnowsStopFailure({ path, home, fixed: [] });
    assert.equal(known(), false, 'no Claude');
    const first = place('a', 'echo "2.1.78 (Claude Code)"');
    assert.equal(known(), true);
    mkdirSync(join(home, 'b')); symlinkSync(first, join(home, 'b', 'claude'));
    assert.equal(known(), true, 'a link to the same one');
    rmSync(join(home, 'b', 'claude'));
    place('b', 'echo "2.1.77 (Claude Code)"');
    assert.equal(known(), false);
    place('b', 'exit 1');
    assert.equal(known(), false, 'a version that cannot be read');
    place('b', 'echo "3.0.0"');
    assert.equal(known(), true);
    place('.claude/local', 'echo "2.0.76 (Claude Code)"');
    assert.equal(known(), false, 'one outside the path');
  });
});
