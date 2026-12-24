import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { opencodeSkillsDir } from './install-ftown-skill.js';
import { defaultDependencies, packageRoot, performSetup, type SetupDependencies } from './setup.js';
import { setupAccountTargets } from './setup.js';
import { saveAccounts } from './accounts.js';
import { readSetupState, REQUIRED_SETUP_ASSETS } from './setup-state.js';
import { REQUIRED_RUNTIME_FILES } from './installation-manifest.js';

async function fixture(run: (home: string, root: string) => Promise<void>): Promise<void> {
  const previous = process.env.HOME;
  const savedOpen = process.env.OPENCODE_CONFIG_DIR;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  const { CLAUDE_CONFIG_DIR: savedClaude, CODEX_HOME: savedCodex } = process.env;
  const temporary = mkdtempSync(join(tmpdir(), 'ftown-setup-'));
  const home = join(temporary, 'home'); const root = join(temporary, 'package'); mkdirSync(home); mkdirSync(root);
  writeFileSync(join(root, 'package.json'), '{"version":"1.2.3"}');
  process.env.HOME = home;
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  try { await run(home, root); } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    if (savedOpen === undefined) delete process.env.OPENCODE_CONFIG_DIR; else process.env.OPENCODE_CONFIG_DIR = savedOpen;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
    if (savedClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaude;
    if (savedCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodex;
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** The stubbed skill install still has to leave the link readiness checks. */
function linkOpencodeFtownSkill(home: string): void {
  const dir = opencodeSkillsDir(home, process.env);
  mkdirSync(dir, { recursive: true });
  const link = join(dir, 'ftown');
  try { unlinkSync(link); } catch { /* absent on the first install */ }
  symlinkSync(relative(dir, join(home, '.ftown', 'skills', 'ftown')), link);
}

function dependencies(home: string, calls: string[], fail = false): SetupDependencies {
  return {
    migrate: (repair) => { calls.push(`migrate:${repair}`); return []; },
    installRuntime: () => { calls.push('runtime'); },
    integrations: async () => { calls.push('integrations'); if (fail) throw new Error('required hook failure'); return [{ name: 'missing native binary', status: 'skipped' }, { name: 'disabled plugin', status: 'skipped' }]; },
    skillAndPath: () => {
      calls.push('skill/path');
      for (const path of REQUIRED_SETUP_ASSETS) {
        const full = join(home, '.ftown', path); mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, path === 'cli/installation.json' ? JSON.stringify({ schema: 1, packageVersion: '1.2.3', files: REQUIRED_RUNTIME_FILES }) : path === 'cli/package.json' ? '{"version":"1.2.3"}' : 'asset');
      }
      linkOpencodeFtownSkill(home);
    },
  };
}

test('explicit setup installs once; repair rechecks optional integrations; upgrade refreshes readiness', async () => fixture(async (home, root) => {
  const calls: string[] = []; const deps = dependencies(home, calls);
  assert.equal((await performSetup({ root, dependencies: deps })).action, 'installed');
  assert.equal(readSetupState().packageVersion, '1.2.3');
  const count = calls.length;
  assert.equal((await performSetup({ root, dependencies: deps })).action, 'current'); assert.equal(calls.length, count);
  await performSetup({ root, repair: true, dependencies: deps }); assert.ok(calls.includes('migrate:true'));
  writeFileSync(join(root, 'package.json'), '{"version":"1.2.4"}');
  await performSetup({ root, dependencies: deps }); assert.equal(readSetupState().packageVersion, '1.2.4');
}));

test('required failure invalidates readiness and leaves setup retryable', async () => fixture(async (home, root) => {
  const calls: string[] = [];
  await assert.rejects(performSetup({ root, dependencies: dependencies(home, calls, true) }), /required hook failure/);
  assert.equal(readSetupState().packageVersion, undefined);
  assert.equal(calls.includes('skill/path'), false);
  await performSetup({ root, dependencies: dependencies(home, calls) });
  assert.equal(readSetupState().packageVersion, '1.2.3');
  await assert.rejects(performSetup({ root, repair: true, dependencies: dependencies(home, calls, true) }), /required hook failure/);
  assert.equal(readSetupState().packageVersion, undefined, 'a failed repair cannot leave stale ready state');
}));


test('a held setup serializes integration writes and stale versions fail before mutation', async () => fixture(async (home, root) => {
  const calls: string[] = [];
  let releaseIntegration: (() => void) | undefined;
  let started: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const deps = dependencies(home, calls);
  deps.integrations = async () => { started?.(); await new Promise<void>((resolve) => { releaseIntegration = resolve; }); return []; };
  const active = performSetup({ root, dependencies: deps });
  await ready;
  await assert.rejects(performSetup({ root, dependencies: dependencies(home, calls) }), /Another ftown setup/);
  releaseIntegration?.(); await active;
  writeFileSync(join(root, 'package.json'), '{"version":"1.2.2"}');
  const count = calls.length;
  await assert.rejects(performSetup({ root, repair: true, dependencies: dependencies(home, calls) }), /newer/);
  assert.equal(calls.length, count);
  assert.equal(readSetupState().packageVersion, '1.2.3');
}));

test('setup targets the default and every distinct registered account config under a temporary HOME', async () => fixture(async (home) => {
  saveAccounts({ version: 1, accounts: [
    { id: 'personal', harness: 'claude', configDir: join(home, 'claude-personal') },
    { id: 'codex-lab', harness: 'codex', configDir: join(home, 'codex-lab') },
    { id: 'default-copy', harness: 'claude', configDir: join(home, '.claude') },
  ] });
  assert.deepEqual(setupAccountTargets().map(account => account.configDir), [
    join(home, 'claude-personal'), join(home, 'codex-lab'),
  ]);
}));

test('real setup installers write each harness only to its own account directory', async () => fixture(async (home) => {
  const previous = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  const bin = join(home, 'bin'); mkdirSync(bin);
  const codex = join(bin, 'codex'); writeFileSync(codex, '#!/bin/sh\nexit 0\n'); chmodSync(codex, 0o755);
  const claudeDefault = join(home, 'claude-default'); const codexDefault = join(home, 'codex-default');
  const claudeAccount = join(home, 'claude-account'); const codexAccount = join(home, 'codex-account');
  const claude = join(bin, 'claude'); writeFileSync(claude, '#!/bin/sh\necho "2.1.358 (Claude Code)"\n'); chmodSync(claude, 0o755);
  process.env.PATH = `${bin}:/bin:/usr/bin`;
  process.env.CLAUDE_CONFIG_DIR = claudeDefault; process.env.CODEX_HOME = codexDefault;
  try {
    saveAccounts({ version: 1, accounts: [
      { id: 'claude-work', harness: 'claude', configDir: claudeAccount },
      { id: 'codex-work', harness: 'codex', configDir: codexAccount },
    ] });
    const deps = defaultDependencies();
    // As left by an older version: without the hook for a turn that failed, and with one of the user's own.
    const own = { matcher: '', hooks: [{ type: 'command', command: '/own/hook.sh' }] };
    const notify = join(home, '.ftown', 'notify.sh');
    mkdirSync(claudeAccount);
    writeFileSync(join(claudeAccount, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: notify, async: true }] }], StopFailure: [own] } }));
    await deps.integrations(packageRoot());
    deps.skillAndPath(packageRoot());
    for (const dir of [claudeDefault, claudeAccount]) {
      const { hooks } = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      const commands = (event: string) => hooks[event].flatMap(entry => entry.hooks.map(hook => hook.command));
      assert.equal(commands('Stop').filter(command => command === notify).length, 1);
      assert.deepEqual(commands('StopFailure'), dir === claudeAccount ? ['/own/hook.sh', notify] : [notify]);
    }
    for (const dir of [claudeDefault, claudeAccount]) assert.ok(existsSync(join(dir, 'settings.json')));
    for (const dir of [codexDefault, codexAccount]) assert.ok(existsSync(join(dir, 'hooks.json')));
    assert.ok(existsSync(join(claudeAccount, 'skills', 'ftown', 'SKILL.md')));
    assert.equal(existsSync(join(codexAccount, 'settings.json')), false);
    assert.ok(existsSync(join(codexAccount, 'skills', 'ftown', 'SKILL.md')));
    assert.equal(existsSync(join(claudeAccount, 'hooks.json')), false);
    assert.equal(process.env.CLAUDE_CONFIG_DIR, claudeDefault);
    assert.equal(process.env.CODEX_HOME, codexDefault);
  } finally {
    for (const key of ['PATH', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
}));

test('setup offers later harnesses the shared skills, also when ftown itself is current', async () => fixture(async (home, root) => {
  const calls: string[] = [];
  const deps: SetupDependencies = { ...dependencies(home, calls), sharedSkills: async () => { calls.push('shared'); } };
  await performSetup({ root, dependencies: deps });
  assert.equal(calls.at(-1), 'shared');
  assert.equal((await performSetup({ root, dependencies: deps })).action, 'current');
  assert.equal(calls.filter(call => call === 'shared').length, 2);
}));

test('an account at the standard folder is set up when the environment names another folder, also through a link', async () => fixture(async (home) => {
  const previous = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  const bin = join(home, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  process.env.PATH = `${bin}:/bin:/usr/bin`;
  const harnesses = [{ harness: 'claude', variable: 'CLAUDE_CONFIG_DIR', standard: join(home, '.claude'), hooks: 'settings.json' },
    { harness: 'codex', variable: 'CODEX_HOME', standard: join(home, '.codex'), hooks: 'hooks.json' }] as const;
  try {
    for (const { harness, variable, standard, hooks } of harnesses) {
      const run = async (named: string | undefined, accounts: string[], before: () => void = () => {}) => {
        for (const other of harnesses) { delete process.env[other.variable]; rmSync(other.standard, { recursive: true, force: true }); }
        for (const name of ['work', 'free', 'link']) rmSync(join(home, name), { recursive: true, force: true });
        before();
        if (named) process.env[variable] = named;
        saveAccounts({ version: 1, accounts: accounts.map((configDir, i) => ({ id: `a${i}`, harness, configDir })) });
        const deps = defaultDependencies();
        const results = await deps.integrations(packageRoot());
        deps.skillAndPath(packageRoot());
        assert.equal(process.env[variable], named);
        const has = (dir: string) => existsSync(join(dir, hooks));
        const note = results.find(result => result.name === `${harness} default account`);
        return { work: has(join(home, 'work')), standard: has(standard), exists: existsSync(standard), free: has(join(home, 'free')), note: note && `${note.status} ${note.detail}` };
      };
      const work = join(home, 'work'), free = join(home, 'free'), link = join(home, 'link');
      const withStandard = () => mkdirSync(standard);
      // The variable names a folder that is no account, and an account is registered at the standard folder.
      assert.deepEqual(await run(free, [standard]), { work: false, standard: true, exists: true, free: true, note: undefined });
      assert.deepEqual(await run(free, [link], () => { withStandard(); symlinkSync(standard, link); }), { work: false, standard: true, exists: true, free: true, note: undefined });
      // It names a registered account: the default account is the standard folder, if there is one.
      const both = await run(work, [work], withStandard);
      assert.deepEqual({ ...both, note: undefined }, { work: true, standard: true, exists: true, free: false, note: undefined });
      assert.ok(both.note?.startsWith('installed') && both.note.includes(standard), both.note);
      const missing = await run(work, [work]);
      assert.deepEqual({ ...missing, note: undefined }, { work: true, standard: false, exists: false, free: false, note: undefined });
      assert.ok(missing.note?.startsWith('skipped') && missing.note.includes(standard) && /missing/.test(missing.note), missing.note);
      assert.deepEqual(await run(work, [work, standard]).then(result => [result.work, result.standard]), [true, true], 'an account registered there is set up');
      // The variable names the standard folder through a registered link.
      assert.deepEqual(await run(link, [link], () => { withStandard(); symlinkSync(standard, link); }), { work: false, standard: true, exists: true, free: false, note: undefined });
      // Without the variable nothing changes.
      assert.deepEqual(await run(undefined, [work]), { work: true, standard: true, exists: true, free: false, note: undefined });
    }
  } finally {
    for (const key of ['PATH', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
}));
