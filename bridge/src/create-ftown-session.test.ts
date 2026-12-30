import '../../scripts/test-env/isolate-process.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { buildSessionCommand } from './agent-commands.js';
import { saveAccounts } from './accounts.js';
import { HOOKED_SHELL_TYPES, launchCapabilities, probeLaunchCapabilities } from './harness-registry.js';
import { TerminalManager } from './terminal-manager.js';
import type { PlanItem, PlanState, SessionPlan } from './coordination/contract-c.js';
import {
  assertProviderAuthAvailable,
  AccountSelectionError,
  buildChildBriefing,
  canResumeStoredSession,
  createFtownSession,
  deriveRelaunchCommand,
  findMissingProviderAuth,
  InvalidEffortError,
  InvalidShellTypeError,
  nextAvailableGeneratedName,
  projectWorkspace,
  parseCreateSessionBody,
  PlanItemError,
  prepareWorkingDir,
  ProviderAuthMissingError,
  relaunchFtownSession,
  resolveProviderAuthEnv,
  resolveProviderRuntimeEnv,
  WorkingDirMissingError,
  WorktreeError,
} from './create-ftown-session.js';
import type { CreatePlanStoreDep, CreateFtownSessionDeps } from './create-ftown-session.js';
import type { SessionWorktree, WorktreeCreateRequest } from './coordination/contract-b.js';
import type { Session } from './types.js';
import { checkSessionAccount, type CreateFtownSessionInput } from './create-ftown-session.js';
import { BridgeUpdatingError } from './security/bridge/errors.js';

describe('account-aware session creation', () => {
  it('injects account configuration only into process env and inherits/narrows child policy', async () => {
    const previousHome = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), 'ftown-account-create-'));
    process.env.HOME = home;
    try {
      const work = join(home, 'work'); mkdirSync(work);
      saveAccounts({ version: 1, accounts: [
        { id: 'personal', harness: 'claude', configDir: join(home, 'claude-personal') },
        { id: 'other', harness: 'claude', configDir: join(home, 'claude-other') },
        { id: 'codex-lab', harness: 'codex', configDir: join(home, 'codex-lab') },
      ] }, home);
      const { deps, runs, saved } = fakeDeps();
      const launched = await createFtownSession(deps, { projectName: 'Test project', shellType: 'claude', account: 'personal', workingDir: work });
      assert.deepEqual(runs[0].env, { CLAUDE_CONFIG_DIR: join(home, 'claude-personal') });
      assert.equal(launched.command.includes(join(home, 'claude-personal')), false);
      assert.equal(launched.account, 'personal');

      const parent = { ...fakeSession('parent'), shellType: 'claude' as const, account: 'personal', allowedAccounts: ['personal', 'other'] };
      const childHarness = fakeDeps([parent]);
      const child = await createFtownSession(childHarness.deps, { projectName: 'Test project', parentSessionId: 'parent', workingDir: work, allowedAccounts: ['personal'] });
      assert.equal(child.account, 'personal');
      assert.deepEqual(child.allowedAccounts, ['personal']);
      assert.deepEqual(childHarness.runs[0].env, { CLAUDE_CONFIG_DIR: join(home, 'claude-personal') });

      // Immediate-parent settings apply within the restrictions of all local ancestors.
      const alias = { ...fakeSession('alias'), parentSessionId: 'parent', shellType: 'claude' as const, account: 'personal', allowedAccounts: ['personal', 'other'] };
      const aliased = fakeDeps([{ ...parent, allowedAccounts: ['personal'] }, alias]);
      const sibling = await createFtownSession(aliased.deps, { projectName: 'Test project', parentSessionId: 'alias', workingDir: work });
      assert.equal(sibling.parentSessionId, 'alias');
      assert.equal(sibling.account, 'personal');
      assert.deepEqual(sibling.allowedAccounts, ['personal']);
      const codexParent = { ...fakeSession('codex-parent'), shellType: 'codex' as const, account: 'codex-lab' };
      const claudeAlias = { ...fakeSession('claude-alias'), parentSessionId: 'codex-parent', shellType: 'claude' as const };
      const codexAliasHarness = fakeDeps([codexParent, claudeAlias]);
      const codexChild = await createFtownSession(codexAliasHarness.deps, { projectName: 'Test project', parentSessionId: 'claude-alias', workingDir: work });
      assert.equal(codexChild.shellType, 'claude');
      assert.equal(codexChild.account, undefined);
      assert.equal(codexAliasHarness.runs[0].env?.CODEX_HOME, undefined);
      const restricted = fakeDeps([{ ...parent, allowedAccounts: ['personal'] }, alias]);
      await assert.rejects(createFtownSession(restricted.deps, { projectName: 'Test project', parentSessionId: 'alias', account: 'other', workingDir: work }),
        (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_not_allowed');
      const grandchild = fakeDeps([{ ...parent, allowedAccounts: ['personal', 'default'] }, { ...alias, allowedAccounts: ['personal'] }]);
      await assert.rejects(createFtownSession(grandchild.deps, { projectName: 'Test project', parentSessionId: 'alias', account: 'default', workingDir: work }),
        (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_not_allowed');

      const rejected = fakeDeps([{ ...parent, allowedAccounts: ['personal'] }]);
      await assert.rejects(createFtownSession(rejected.deps, { projectName: 'Test project', parentSessionId: 'parent', account: 'other', workingDir: work }),
        (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_not_allowed');

      // A child on another harness takes no account from its parent, but the parent's limit still holds.
      const childOf = (parentFields: Partial<Session>, input: Partial<CreateFtownSessionInput>) => {
        const f = fakeDeps([{ ...parent, allowedAccounts: undefined, ...parentFields }]);
        return createFtownSession(f.deps, { projectName: 'Test project', parentSessionId: 'parent', workingDir: work, ...input })
          .then(child => ({ child, env: f.runs[0].env }));
      };
      for (const shellType of ['grok', 'antigravity', 'codex'] as const) {
        const { child: other, env } = await childOf({}, { shellType });
        assert.equal(other.account, undefined);
        assert.equal(env?.CLAUDE_CONFIG_DIR, undefined);
        assert.equal((await childOf({ allowedAccounts: ['personal', 'default'] }, { shellType })).child.account, undefined);
        await assert.rejects(childOf({ allowedAccounts: ['personal'] }, { shellType }), (error: unknown) => error instanceof AccountSelectionError
          && error.code === 'account_not_allowed' && /personal is for claude/.test(error.message) && /default account/.test(error.message) && error.message.includes(shellType));
        await assert.rejects(childOf({}, { shellType, account: 'personal' }),
          (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_harness_mismatch');
      }
      assert.equal((await childOf({ account: 'default' }, { shellType: 'grok' })).child.account, undefined);
      // A handoff asks the same before it stops the old session.
      const check = (limit: string[], account?: string) => checkSessionAccount(fakeDeps([{ ...parent, allowedAccounts: limit }]).deps,
        { projectName: 'Test project', parentSessionId: 'parent', shellType: 'codex', account });
      await check(['personal', 'default'], 'default');
      for (const account of ['default', undefined]) await assert.rejects(check(['personal'], account),
        (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_not_allowed');
      assert.equal((await childOf({ shellType: 'codex', account: 'codex-lab' }, { shellType: 'claude' })).child.account, undefined);
      assert.equal((await childOf({ allowedAccounts: ['personal', 'codex-lab'] }, { shellType: 'codex', account: 'codex-lab' })).child.account, 'codex-lab');
      await assert.rejects(childOf({}, { shellType: 'grok', account: 'default' }),
        (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_harness_mismatch');
      const mismatch = fakeDeps();
      await assert.rejects(createFtownSession(mismatch.deps, { projectName: 'Test project', shellType: 'codex', account: 'personal', workingDir: work }),
        (error: unknown) => error instanceof AccountSelectionError && error.code === 'account_harness_mismatch');
      assert.equal(saved.length, 1);
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function restoreHome(realHome: string | undefined): void {
  if (realHome === undefined) delete process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
  else process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = realHome;
}

function fakeSession(name: string): Session {
  return {
    id: name,
    name,
    command: 'cmd',
    status: 'running',
    bridgeId: 'bridge',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

interface RecordedRun {
  sessionId: string;
  command: string;
  workingDir?: string;
  env?: Record<string, string>;
  initialInput?: string;
  initialInputDelay?: number;
  submitSuffix?: string;
  hookPort?: number;
  hookToken?: string;
  parentSessionId?: string;
  cols?: number;
  rows?: number;
}

function fakeDeps(existingSessions: Session[] = []): {
  deps: CreateFtownSessionDeps;
  saved: Session[];
  runs: RecordedRun[];
} {
  const sessions = [...existingSessions];
  const saved: Session[] = [];
  const runs: RecordedRun[] = [];

  return {
    saved,
    runs,
    deps: {
      store: {
        loadSession: async (id: string) => sessions.find((session) => session.id === id) ?? null,
        listSessions: async () => sessions,
        saveSession: async (session: Session) => {
          saved.push(session);
          sessions.unshift(session);
        },
      } as CreateFtownSessionDeps['store'],
      runner: {
        getPreferredRuntime: () => 'direct',
        run: (
          sessionId: string,
          command: string,
          opts: {
            workingDir?: string;
            env?: Record<string, string>;
            initialInput?: string;
            initialInputDelay?: number;
            submitSuffix?: string;
            hookPort?: number;
            hookToken?: string;
            parentSessionId?: string;
            cols?: number;
            rows?: number;
          },
        ) => {
          runs.push({
            sessionId,
            command,
            workingDir: opts.workingDir,
            env: opts.env,
            initialInput: opts.initialInput,
            initialInputDelay: opts.initialInputDelay,
            submitSuffix: opts.submitSuffix,
            hookPort: opts.hookPort,
            hookToken: opts.hookToken,
            parentSessionId: opts.parentSessionId,
            ...(opts.cols !== undefined ? { cols: opts.cols } : {}),
            ...(opts.rows !== undefined ? { rows: opts.rows } : {}),
          });
        },
      } as CreateFtownSessionDeps['runner'],
      withSession: async (_id: string, task: () => Promise<void>) => task(),
      centrifugo: {
        publishSessionUpdate: async () => {},
      } as CreateFtownSessionDeps['centrifugo'],
      userId: 'user',
      bridgeId: 'bridge',
      hookPort: 1,
      hookToken: 'token',
      notifyScriptPath: '/tmp/notify.sh',
      wireTerminalInput: () => {},
    },
  };
}

// Callers can suppress automatic briefing without changing task delivery.
describe('parseCreateSessionBody — suppressBriefing plumbing', () => {
  it('parses suppressBriefing: true', () => {
    assert.strictEqual(parseCreateSessionBody({ suppressBriefing: true }).suppressBriefing, true);
  });

  it('defaults suppressBriefing to false when absent', () => {
    assert.strictEqual(parseCreateSessionBody({ prompt: 'do x' }).suppressBriefing, false);
  });

  it('only accepts the strict boolean true (not truthy strings)', () => {
    assert.strictEqual(parseCreateSessionBody({ suppressBriefing: 'yes' }).suppressBriefing, false);
    assert.strictEqual(parseCreateSessionBody({ suppressBriefing: 1 }).suppressBriefing, false);
  });

  it('still passes through the other create fields', () => {
    const input = parseCreateSessionBody({ prompt: 'do x', shellType: 'claude', suppressBriefing: true });
    assert.strictEqual(input.prompt, 'do x');
    assert.strictEqual(input.shellType, 'claude');
    assert.strictEqual(input.suppressBriefing, true);
  });

  it('passes through the muse native session id for resume creates', () => {
    const input = parseCreateSessionBody({ shellType: 'muse', museSessionId: 'sess-abc' });
    assert.strictEqual(input.museSessionId, 'sess-abc');
    assert.strictEqual(parseCreateSessionBody({ shellType: 'muse' }).museSessionId, undefined);
  });

  it('passes through the grok and antigravity native session ids as strings only', () => {
    const grok = parseCreateSessionBody({ shellType: 'grok', grokSessionId: 'grok-abc' });
    assert.strictEqual(grok.grokSessionId, 'grok-abc');
    assert.strictEqual(parseCreateSessionBody({ shellType: 'grok', grokSessionId: 42 }).grokSessionId, undefined);
    assert.strictEqual(parseCreateSessionBody({ shellType: 'grok' }).grokSessionId, undefined);
    const agy = parseCreateSessionBody({ shellType: 'antigravity', antigravitySessionId: 'conv-abc' });
    assert.strictEqual(agy.antigravitySessionId, 'conv-abc');
    assert.strictEqual(
      parseCreateSessionBody({ shellType: 'antigravity', antigravitySessionId: { id: 'x' } }).antigravitySessionId,
      undefined,
    );
    assert.strictEqual(parseCreateSessionBody({ shellType: 'antigravity' }).antigravitySessionId, undefined);
  });
});

describe('parseCreateSessionBody — missing working dir confirmation plumbing', () => {
  it('parses createMissingWorkingDir only when strictly true', () => {
    assert.strictEqual(
      parseCreateSessionBody({ createMissingWorkingDir: true }).createMissingWorkingDir,
      true,
    );
    assert.strictEqual(
      parseCreateSessionBody({ createMissingWorkingDir: 'true' }).createMissingWorkingDir,
      false,
    );
    assert.strictEqual(parseCreateSessionBody({}).createMissingWorkingDir, false);
  });
});

describe('prepareWorkingDir', () => {
  it('throws a structured error when the working directory is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'ftw-missing-wd-'));
    const missing = join(root, 'missing', 'nested');
    try {
      assert.throws(
        () => prepareWorkingDir(missing, false),
        (err: unknown) => {
          assert.ok(err instanceof WorkingDirMissingError);
          assert.strictEqual(err.code, 'working_dir_missing');
          assert.strictEqual(err.workingDir, resolve(missing));
          return true;
        },
      );
      assert.strictEqual(existsSync(missing), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates a missing working directory only when explicitly allowed', () => {
    const root = mkdtempSync(join(tmpdir(), 'ftw-create-wd-'));
    const missing = join(root, 'missing', 'nested');
    try {
      assert.strictEqual(prepareWorkingDir(missing, true), resolve(missing));
      assert.strictEqual(existsSync(missing), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects paths that exist but are not directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'ftw-file-wd-'));
    const file = join(root, 'file.txt');
    try {
      writeFileSync(file, 'not a directory');
      assert.throws(() => prepareWorkingDir(file, true), /not a directory/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('nextAvailableGeneratedName', () => {
  it('appends numeric suffixes when the generated name already exists', () => {
    assert.strictEqual(nextAvailableGeneratedName('medieval-new5', []), 'medieval-new5');
    assert.strictEqual(
      nextAvailableGeneratedName('medieval-new5', ['medieval-new5', 'medieval-new5_1']),
      'medieval-new5_2',
    );
  });
});

describe('createFtownSession — working directory and generated name preflight', () => {
  it('blocks a missing working directory before saving or running the Codex CLI', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    const root = mkdtempSync(join(tmpdir(), 'ftw-create-preflight-'));
    const missing = join(root, 'missing-project');
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps();

    try {
      await assert.rejects(
        () => createFtownSession(harness.deps, { projectName: 'Test project', shellType: 'codex', workingDir: missing }),
        (err: unknown) => {
          assert.ok(err instanceof WorkingDirMissingError);
          assert.strictEqual(err.workingDir, resolve(missing));
          return true;
        },
      );
      assert.strictEqual(harness.saved.length, 0);
      assert.strictEqual(harness.runs.length, 0);
      assert.strictEqual(existsSync(missing), false);
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the workspace basename as the generated session name and suffixes collisions', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    const root = mkdtempSync(join(tmpdir(), 'ftw-name-wd-'));
    const workdir = join(root, 'medieval-new5');
    mkdirSync(workdir);
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps([
      fakeSession('medieval-new5'),
      fakeSession('medieval-new5_1'),
    ]);

    try {
      const session = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'shell',
        workingDir: workdir,
      });
      assert.strictEqual(session.name, 'medieval-new5_2');
      assert.strictEqual(session.workingDir, resolve(workdir));
      assert.strictEqual(harness.saved.length, 1);
      assert.strictEqual(harness.runs.length, 1);
      assert.strictEqual(harness.runs[0].workingDir, resolve(workdir));
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createFtownSession — historical automation metadata is not a creation feature', () => {
  it('does not tag fresh sessions as automation even if untyped input contains legacy loopId', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    try {
      const tagged = fakeDeps();
      const withLoop = await createFtownSession(tagged.deps, { projectName: 'Test project', shellType: 'shell', loopId: 'loop-42' } as never);
      assert.strictEqual(withLoop.loopId, undefined);
      assert.strictEqual(tagged.saved[0].loopId, undefined);

      const plain = fakeDeps();
      const withoutLoop = await createFtownSession(plain.deps, { projectName: 'Test project', shellType: 'shell' });
      assert.strictEqual(withoutLoop.loopId, undefined);
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// Provider API tokens live on the bridge machine under provider-specific keys and are
// mapped onto the Anthropic auth var at session creation — so secrets never travel
// through the browser or the spawn command. The source token may arrive via the bridge
// process env, the ~/.ftown/env.json store, or the per-create input env (last wins).
describe('resolveProviderAuthEnv — provider token mapping', () => {
  it('maps ZAI_API_TOKEN -> ANTHROPIC_AUTH_TOKEN for the zai flavor', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('zai', { processEnv: { ZAI_API_TOKEN: 'tok-zai' } }),
      { ANTHROPIC_AUTH_TOKEN: 'tok-zai' },
    );
  });

  it('maps FIREWORKS_API_TOKEN -> ANTHROPIC_AUTH_TOKEN for the fireworks flavor', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('fireworks', { processEnv: { FIREWORKS_API_TOKEN: 'tok-fw' } }),
      { ANTHROPIC_AUTH_TOKEN: 'tok-fw' },
    );
  });

  it('maps KIMI_API_TOKEN -> ANTHROPIC_API_KEY for the kimi flavor', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('kimi', { processEnv: { KIMI_API_TOKEN: 'tok-kimi' } }),
      { ANTHROPIC_API_KEY: 'tok-kimi' },
    );
  });

  it('maps DEEPSEEK_API_TOKEN -> ANTHROPIC_API_KEY for the deepseek flavor', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('deepseek', { processEnv: { DEEPSEEK_API_TOKEN: 'tok-ds' } }),
      { ANTHROPIC_API_KEY: 'tok-ds' },
    );
  });

  it('reads the source token from the store env', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('zai', { processEnv: {}, storeEnv: { ZAI_API_TOKEN: 'store-zai' } }),
      { ANTHROPIC_AUTH_TOKEN: 'store-zai' },
    );
  });

  it('reads the source token from the per-create input env', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('kimi', { processEnv: {}, inputEnv: { KIMI_API_TOKEN: 'input-kimi' } }),
      { ANTHROPIC_API_KEY: 'input-kimi' },
    );
  });

  it('applies precedence inputEnv > storeEnv > processEnv for the source token', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('zai', {
        processEnv: { ZAI_API_TOKEN: 'from-process' },
        storeEnv: { ZAI_API_TOKEN: 'from-store' },
        inputEnv: { ZAI_API_TOKEN: 'from-input' },
      }),
      { ANTHROPIC_AUTH_TOKEN: 'from-input' },
    );
    assert.deepEqual(
      resolveProviderAuthEnv('zai', {
        processEnv: { ZAI_API_TOKEN: 'from-process' },
        storeEnv: { ZAI_API_TOKEN: 'from-store' },
      }),
      { ANTHROPIC_AUTH_TOKEN: 'from-store' },
    );
  });

  it('returns nothing when the provider token is absent in every source', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('zai', { processEnv: {}, storeEnv: {}, inputEnv: {} }),
      {},
    );
  });

  it('returns nothing for unmapped shell types and undefined', () => {
    for (const unmapped of ['claude', 'cursor', 'codex', 'shell', 'opencode', 'muse'] as const) {
      assert.deepEqual(
        resolveProviderAuthEnv(unmapped, { processEnv: { ANTHROPIC_API_KEY: 'x' } }),
        {},
      );
    }
    assert.deepEqual(resolveProviderAuthEnv(undefined, { processEnv: {} }), {});
  });

  it('does not leak another provider token into this flavor', () => {
    assert.deepEqual(
      resolveProviderAuthEnv('kimi', { processEnv: { ZAI_API_TOKEN: 'tok-zai' } }),
      {},
    );
  });
});

describe('resolveProviderRuntimeEnv — provider CLI defaults', () => {
  it('returns the z.ai endpoint, model defaults, timeout, and compaction window', () => {
    assert.deepEqual(resolveProviderRuntimeEnv('zai'), {
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.5-air',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.2[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.2[1m]',
      API_TIMEOUT_MS: '3000000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
    });
  });

  it('returns nothing for non-provider shell types and undefined', () => {
    for (const shellType of ['claude', 'cursor', 'codex', 'shell', 'opencode', 'muse'] as const) {
      assert.deepEqual(resolveProviderRuntimeEnv(shellType), {});
    }
    assert.deepEqual(resolveProviderRuntimeEnv(undefined), {});
  });
});

describe('createFtownSession — provider runtime env', () => {
  it('adds z.ai runtime defaults for CLI-spawned sessions and maps only the auth target', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    mkdirSync(join(home, '.ftown'), { recursive: true });
    writeFileSync(join(home, '.ftown', 'env.json'), JSON.stringify({ ZAI_API_TOKEN: 'tok-zai' }));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps();

    try {
      const session = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'zai',
        prompt: 'do provider work',
      });

      assert.strictEqual(session.env?.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
      assert.strictEqual(session.env?.ANTHROPIC_DEFAULT_OPUS_MODEL, 'glm-5.2[1m]');
      assert.strictEqual(session.env?.ANTHROPIC_AUTH_TOKEN, 'tok-zai');
      assert.strictEqual(session.env?.ZAI_API_TOKEN, undefined);
      assert.deepEqual(harness.runs[0].env, session.env);
      assert.match(harness.runs[0].command, /^claude --allow-dangerously-skip-permissions 'do provider work'$/);
      assert.strictEqual(harness.runs[0].initialInput, undefined);
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('lets caller env override provider defaults while provider auth still wins', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    mkdirSync(join(home, '.ftown'), { recursive: true });
    writeFileSync(join(home, '.ftown', 'env.json'), JSON.stringify({ ZAI_API_TOKEN: 'tok-zai' }));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps();

    try {
      const session = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'zai',
        env: {
          ANTHROPIC_BASE_URL: 'https://custom.example/anthropic',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'custom-opus',
          ANTHROPIC_AUTH_TOKEN: 'do-not-use',
        },
      });

      assert.strictEqual(session.env?.ANTHROPIC_BASE_URL, 'https://custom.example/anthropic');
      assert.strictEqual(session.env?.ANTHROPIC_DEFAULT_OPUS_MODEL, 'custom-opus');
      assert.strictEqual(session.env?.ANTHROPIC_AUTH_TOKEN, 'tok-zai');
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// Creating a provider-flavored session without its machine token must fail loudly with a
// fixable, secret-free error — naming the env-var KEY and the `ftown env set` remedy,
// never the token value.
describe('assertProviderAuthAvailable — mapped flavors require a token', () => {
  it('throws ProviderAuthMissingError naming provider, source KEY and fix when absent everywhere', () => {
    assert.throws(
      () => assertProviderAuthAvailable('zai', { processEnv: {}, storeEnv: {}, inputEnv: {} }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderAuthMissingError);
        assert.strictEqual(err.name, 'ProviderAuthMissingError');
        assert.strictEqual(err.provider, 'zai');
        assert.strictEqual(err.source, 'ZAI_API_TOKEN');
        assert.strictEqual(err.fix, 'ftown env set zai <token>');
        assert.ok(err.message.includes('zai'));
        assert.ok(err.message.includes('ZAI_API_TOKEN'));
        assert.ok(err.message.includes('ftown env set zai <token>'));
        return true;
      },
    );
  });

  it('carries the correct source KEY and fix per mapped flavor', () => {
    const cases = [
      ['fireworks', 'FIREWORKS_API_TOKEN'],
      ['kimi', 'KIMI_API_TOKEN'],
      ['deepseek', 'DEEPSEEK_API_TOKEN'],
    ] as const;
    for (const [flavor, source] of cases) {
      assert.throws(
        () => assertProviderAuthAvailable(flavor, { processEnv: {} }),
        (err: unknown) => {
          assert.ok(err instanceof ProviderAuthMissingError);
          assert.strictEqual(err.provider, flavor);
          assert.strictEqual(err.source, source);
          assert.strictEqual(err.fix, `ftown env set ${flavor} <token>`);
          return true;
        },
      );
    }
  });

  it('never embeds the token value in the error (only the KEY)', () => {
    // No value can exist when the token is absent, but guard against a future regression
    // that surfaces a found value in the message: the message must not contain a token.
    assert.throws(
      () => assertProviderAuthAvailable('zai', { processEnv: {} }),
      (err: unknown) => err instanceof ProviderAuthMissingError && !err.message.includes('tok-'),
    );
  });

  it('does not throw when the token is present in ANY source', () => {
    assert.doesNotThrow(() =>
      assertProviderAuthAvailable('zai', { processEnv: { ZAI_API_TOKEN: 'p' } }),
    );
    assert.doesNotThrow(() =>
      assertProviderAuthAvailable('zai', { processEnv: {}, storeEnv: { ZAI_API_TOKEN: 's' } }),
    );
    assert.doesNotThrow(() =>
      assertProviderAuthAvailable('zai', { processEnv: {}, inputEnv: { ZAI_API_TOKEN: 'i' } }),
    );
  });

  it('does not throw for unmapped shell types or undefined', () => {
    for (const unmapped of ['claude', 'cursor', 'codex', 'shell', 'opencode', 'muse'] as const) {
      assert.doesNotThrow(() => assertProviderAuthAvailable(unmapped, { processEnv: {} }));
    }
    assert.doesNotThrow(() => assertProviderAuthAvailable(undefined, { processEnv: {} }));
  });
});

// Non-throwing twin of the guard, used by resurrection to re-block a dead session whose
// provider token has since disappeared. Must mirror the guard symmetrically.
describe('findMissingProviderAuth — non-throwing guard twin', () => {
  it('returns the same error the guard would throw when the token is missing', () => {
    const err = findMissingProviderAuth('deepseek', { processEnv: {}, storeEnv: {} });
    assert.ok(err instanceof ProviderAuthMissingError);
    assert.strictEqual(err.provider, 'deepseek');
    assert.strictEqual(err.source, 'DEEPSEEK_API_TOKEN');
    assert.strictEqual(err.fix, 'ftown env set deepseek <token>');
  });

  it('returns undefined when the token is present in any source', () => {
    assert.strictEqual(
      findMissingProviderAuth('zai', { processEnv: {}, storeEnv: { ZAI_API_TOKEN: 's' } }),
      undefined,
    );
  });

  it('returns undefined for unmapped shell types and undefined', () => {
    assert.strictEqual(findMissingProviderAuth('claude', { processEnv: {} }), undefined);
    assert.strictEqual(findMissingProviderAuth(undefined, { processEnv: {} }), undefined);
  });
});

// The custom-vs-builder relaunch-command heuristic has exactly one home: the session
// module. Resurrection and the revive route both consume it from here.
describe('deriveRelaunchCommand — single home of the relaunch heuristic', () => {
  const stored = {
    shellType: 'claude' as const,
    workingDir: undefined,
    model: undefined,
    claudeSessionId: 'sess-abc',
    cursorSessionId: undefined,
    codexSessionId: undefined,
  };
  const builderDefault = buildSessionCommand({ shellType: 'claude' });
  const builderResume = buildSessionCommand({ shellType: 'claude', claudeSessionId: 'sess-abc' });

  it('rebuilds a builder-default stored command into the resume command', () => {
    const derived = deriveRelaunchCommand({ ...stored, command: builderDefault });
    assert.deepEqual(derived, { command: builderResume, isCustom: false });
    assert.match(derived.command, /--resume 'sess-abc'/);
  });

  it('treats a stored command matching the resume build as builder-generated too', () => {
    assert.deepEqual(deriveRelaunchCommand({ ...stored, command: builderResume }), {
      command: builderResume,
      isCustom: false,
    });
  });

  it('reruns a custom command verbatim instead of injecting --resume', () => {
    const derived = deriveRelaunchCommand({ ...stored, command: 'my-wrapper --flag' });
    assert.deepEqual(derived, { command: 'my-wrapper --flag', isCustom: true });
  });

  it('rebuilds a builder-default kimi-code stored command into the -c resume command (workdir-based)', () => {
    const kimiStored = {
      shellType: 'kimi-code' as const,
      workingDir: '/tmp/work',
      model: undefined,
      claudeSessionId: undefined,
      cursorSessionId: undefined,
      codexSessionId: undefined,
    };
    const kimiDefault = buildSessionCommand({ shellType: 'kimi-code' });
    const derived = deriveRelaunchCommand({ ...kimiStored, command: kimiDefault });
    assert.strictEqual(derived.isCustom, false);
    assert.match(derived.command, /--yolo -c$/);
  });

  it('rebuilds a builder-default Pi command into a workdir-based -c resume command', () => {
    const piStored = {
      shellType: 'pi' as const,
      workingDir: '/tmp/work',
      model: 'anthropic/claude-sonnet-4',
      claudeSessionId: undefined,
      cursorSessionId: undefined,
      codexSessionId: undefined,
    };
    const piDefault = buildSessionCommand({ shellType: 'pi', model: piStored.model });
    assert.deepEqual(deriveRelaunchCommand({ ...piStored, command: piDefault }), {
      command: "pi --extension \"$HOME/.ftown/pi/ftown.js\" -c --model 'anthropic/claude-sonnet-4'",
      isCustom: false,
    });
  });

  it('relaunches the exact Pi conversation after its extension reports a native id', () => {
    const stored = {
      shellType: 'pi' as const,
      command: buildSessionCommand({ shellType: 'pi' }),
      piSessionId: '550e8400-e29b-41d4-a716-446655440000',
    };

    assert.deepEqual(deriveRelaunchCommand(stored), {
      command: "pi --extension \"$HOME/.ftown/pi/ftown.js\" --session '550e8400-e29b-41d4-a716-446655440000'",
      isCustom: false,
    });
  });

  it('rebuilds a builder-default muse stored command into the resume-by-id command', () => {
    const museDefault = buildSessionCommand({ shellType: 'muse', workingDir: '/tmp/work' });
    assert.deepEqual(deriveRelaunchCommand({
      shellType: 'muse',
      command: museDefault,
      workingDir: '/tmp/work',
      museSessionId: 'sess-abc',
    }), {
      command: "muse --yolo --workspace '/tmp/work' resume 'sess-abc'",
      isCustom: false,
    });
  });

  for (const { shellType, idField, id, resume } of [
    { shellType: 'grok', idField: 'grokSessionId', id: 'grok-abc', resume: "grok --always-approve -r 'grok-abc'" },
    {
      shellType: 'antigravity',
      idField: 'antigravitySessionId',
      id: 'conv-abc',
      resume: "agy --dangerously-skip-permissions --conversation 'conv-abc'",
    },
  ] as const) {
    it(`rebuilds a builder-default ${shellType} stored command into the resume-by-id command`, () => {
      const fresh = buildSessionCommand({ shellType, workingDir: '/tmp/work', model: 'some/model' });
      assert.deepEqual(deriveRelaunchCommand({
        shellType,
        command: fresh,
        workingDir: '/tmp/work',
        model: 'some/model',
        [idField]: id,
      }), { command: resume, isCustom: false });
    });

    it(`treats a stored ${shellType} id-resume command as builder-generated`, () => {
      assert.deepEqual(deriveRelaunchCommand({
        shellType,
        command: resume,
        workingDir: '/tmp/work',
        model: 'some/model',
        [idField]: id,
      }), { command: resume, isCustom: false });
    });

    it(`relaunches a ${shellType} session without a native id as the fresh default command`, () => {
      const fresh = buildSessionCommand({ shellType, workingDir: '/tmp/work', model: 'some/model' });
      const derived = deriveRelaunchCommand({ shellType, command: fresh, workingDir: '/tmp/work', model: 'some/model' });
      assert.deepEqual(derived, { command: fresh, isCustom: false });
      // A stray claudeSessionId must not change the grok/antigravity command.
      assert.deepEqual(
        deriveRelaunchCommand({ shellType, command: fresh, workingDir: '/tmp/work', model: 'some/model', claudeSessionId: 'c' }),
        { command: fresh, isCustom: false },
      );
    });

    it(`reruns a custom ${shellType} command verbatim`, () => {
      const custom = `my-${shellType}-wrapper --flag`;
      assert.deepEqual(
        deriveRelaunchCommand({ shellType, command: custom, workingDir: '/tmp/work', [idField]: id }),
        { command: custom, isCustom: true },
      );
    });
  }

  it('upgrades a pre-extension Pi command to the hooked resume command', () => {
    assert.deepEqual(deriveRelaunchCommand({
      shellType: 'pi',
      model: 'openai/gpt-5',
      command: "pi --model 'openai/gpt-5'",
    }), {
      command: "pi --extension \"$HOME/.ftown/pi/ftown.js\" -c --model 'openai/gpt-5'",
      isCustom: false,
    });
  });

  it('KNOWN LIMITATION: a pre-model-fix claude session (stored command lacks --model) is misclassified as custom and relaunched without --model or --resume', () => {
    const derived = deriveRelaunchCommand({
      ...stored,
      model: 'opus',
      // Stored before the builder emitted --model, so it no longer matches the builder output.
      command: buildSessionCommand({ shellType: 'claude' }),
    });
    assert.strictEqual(derived.isCustom, true);
    assert.strictEqual(derived.command, buildSessionCommand({ shellType: 'claude' }));
    assert.doesNotMatch(derived.command, /--resume|--model/);
  });
});

describe('canResumeStoredSession — which stored sessions can resume', () => {
  it('routes each harness to its own recorded agent-session id', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'omp', piSessionId: 'native-id' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'omp' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'claude', claudeSessionId: 'c' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: undefined, claudeSessionId: 'c' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'cursor', cursorSessionId: 'u' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'codex', codexSessionId: 'x' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'cursor', claudeSessionId: 'c' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'codex', claudeSessionId: 'c' }), false);
  });

  it('resumes kimi-code by working directory — no recorded id required', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'kimi-code' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'kimi-code', claudeSessionId: '  ' }), true);
  });

  it('resumes muse by its captured plugin-reported session id', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'muse', museSessionId: 'sess_1' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'muse', claudeSessionId: 'c' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'muse' }), false);
  });

  it('resumes grok and antigravity only by their own captured hook-reported ids', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'grok' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'grok', claudeSessionId: 'c' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'grok', grokSessionId: 'g' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'grok', grokSessionId: '  ' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'antigravity' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'antigravity', claudeSessionId: 'c' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'antigravity', antigravitySessionId: 'a' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'antigravity', antigravitySessionId: ' \t ' }), false);
  });

  it('resumes Pi by working directory — no recorded id required', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'pi' }), true);
  });

  it('resumes opencode by its captured plugin-reported session id', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'opencode', opencodeSessionId: 'ses_1' }), true);
    assert.strictEqual(canResumeStoredSession({ shellType: 'opencode', claudeSessionId: 'c' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'opencode' }), false);
  });

  it('never resumes plain shells or sessions with no recorded id', () => {
    assert.strictEqual(canResumeStoredSession({ shellType: 'shell', claudeSessionId: 'c' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'claude' }), false);
    assert.strictEqual(canResumeStoredSession({ shellType: 'claude', claudeSessionId: '  ' }), false);
  });
});

describe('createFtownSession — Pi launch', () => {
  it('passes the task and model on the Pi command line without typed-input races', async () => {
    const harness = fakeDeps();
    const session = await createFtownSession(harness.deps, {
      projectName: 'Test project',
      shellType: 'pi',
      model: 'openai/gpt-5',
      prompt: "inspect today's changes",
    });

    assert.strictEqual(session.shellType, 'pi');
    assert.strictEqual(
      session.command,
      "pi --extension \"$HOME/.ftown/pi/ftown.js\" --model 'openai/gpt-5'",
    );
    assert.strictEqual(
      harness.runs[0].command,
      "pi --extension \"$HOME/.ftown/pi/ftown.js\" --model 'openai/gpt-5' 'inspect today'\\''s changes'",
    );
    assert.strictEqual(harness.runs[0].initialInput, undefined);
  });

  it('createFtownSession — grok and antigravity records store their native session ids', async () => {
    const harness = fakeDeps();
    const grok = await createFtownSession(harness.deps, { projectName: 'Test project', shellType: 'grok', grokSessionId: 'grok-abc' });
    assert.strictEqual(grok.grokSessionId, 'grok-abc');
    assert.strictEqual(harness.saved.at(-1)?.grokSessionId, 'grok-abc');
    assert.strictEqual(harness.runs.at(-1)?.command, "grok --always-approve -r 'grok-abc'");
    const agy = await createFtownSession(harness.deps, { projectName: 'Test project', shellType: 'antigravity', antigravitySessionId: 'conv-abc' });
    assert.strictEqual(agy.antigravitySessionId, 'conv-abc');
    assert.strictEqual(harness.saved.at(-1)?.antigravitySessionId, 'conv-abc');
    assert.strictEqual(harness.runs.at(-1)?.command, "agy --dangerously-skip-permissions --conversation 'conv-abc'");
  });

  it('createFtownSession — opencode launch passes the prompt as a --prompt CLI arg', async () => {
    const harness = fakeDeps();
    const session = await createFtownSession(harness.deps, {
      projectName: 'Test project',
      shellType: 'opencode',
      model: 'opencode-go/kimi-k3.1-pro',
      prompt: "inspect today's changes",
      env: { PATH: '/tools:/usr/bin', OPENCODE_CONFIG_CONTENT: '{"model":"ignored"}' },
    });

    assert.strictEqual(session.shellType, 'opencode');
    assert.strictEqual(session.command, 'opencode --standalone --auto');
    assert.strictEqual(
      harness.runs[0].command,
      "opencode --standalone --auto --prompt 'inspect today'\\''s changes'",
    );
    assert.strictEqual(harness.runs[0].initialInput, undefined);
    assert.strictEqual(session.env?.PATH, '/tools:/usr/bin');
    assert.strictEqual(session.env?.OPENCODE_CONFIG_CONTENT, '{"model":"opencode-go/kimi-k3.1-pro"}');
    assert.strictEqual(harness.runs[0].env?.OPENCODE_CONFIG_CONTENT, '{"model":"opencode-go/kimi-k3.1-pro"}');
    session.opencodeSessionId = 'ses_resume';
    const relaunch = deriveRelaunchCommand(session);
    assert.strictEqual(relaunch.isCustom, false);
    assert.strictEqual(relaunch.command, "opencode --standalone --auto --session 'ses_resume'");
  });

  it('createFtownSession — opencode without a model keeps the frozen command and env', async () => {
    const harness = fakeDeps();
    const session = await createFtownSession(harness.deps, {
      projectName: 'Test project',
      shellType: 'opencode',
      prompt: 'hello',
    });
    assert.strictEqual(session.command, 'opencode --auto');
    assert.strictEqual(harness.runs[0].command, "opencode --auto --prompt 'hello'");
    assert.strictEqual(session.env, undefined);
  });
});

// All three session-launch entry points — fresh create with a resume id, the
// retry_session RPC, and restart resurrection — must hand the runner the same
// invocation. This is the lock on "how is a session launched has one answer".
describe('relaunchFtownSession — retained terminal geometry', () => {
  it('retains account policy and launch environment through retry and resume', async () => {
    const h = fakeDeps();
    const session = { ...fakeSession('account-relaunch'), status: 'error' as const, account: 'work',
      allowedAccounts: ['work', 'default'], env: { CLAUDE_CONFIG_DIR: join(tmpdir(), 'ftown-work') } };
    await relaunchFtownSession(h.deps, session, 'retry');
    await relaunchFtownSession(h.deps, session, 'resume');
    for (const saved of h.saved) {
      assert.equal(saved.account, 'work');
      assert.deepEqual(saved.allowedAccounts, ['work', 'default']);
    }
    assert.deepEqual(h.runs.map(run => run.env), [session.env, session.env]);
  });
  it('uses current manager dimensions for retry and resume, including later resizes', async () => {
    const h = fakeDeps();
    const manager = new TerminalManager();
    const session = { ...fakeSession('sized'), status: 'error' as const };
    manager.write(session.id, '');
    manager.resize(session.id, 80, 37);
    h.deps.getTerminalSize = (id) => manager.getSize(id);
    try {
      await relaunchFtownSession(h.deps, session, 'retry');
      await relaunchFtownSession(h.deps, session, 'resume');
      manager.resize(session.id, 91, 29);
      await relaunchFtownSession(h.deps, session, 'retry');
      assert.deepEqual(h.runs.map(({ cols, rows }) => ({ cols, rows })), [
        { cols: 80, rows: 37 }, { cols: 80, rows: 37 }, { cols: 91, rows: 29 },
      ]);
    } finally { manager.destroy(session.id); }
  });

  it('starts a program again with the size of the one that ended, whose terminal is gone', async () => {
    const h = fakeDeps(), manager = new TerminalManager();
    const session = { ...fakeSession('ended'), status: 'error' as const };
    manager.write(session.id, '');
    manager.resize(session.id, 126, 38);
    manager.end(session.id);
    h.deps.getTerminalSize = (id) => manager.getSize(id);
    try {
      await relaunchFtownSession(h.deps, session, 'retry');
      assert.deepEqual({ cols: h.runs[0].cols, rows: h.runs[0].rows }, { cols: 126, rows: 38 });
    } finally { manager.destroy(session.id); }
  });

  it('omits dimensions with no lookup or when the lookup has no terminal', async () => {
    const h = fakeDeps();
    const session = { ...fakeSession('missing'), status: 'error' as const };
    await relaunchFtownSession(h.deps, session, 'retry');
    h.deps.getTerminalSize = () => undefined;
    await relaunchFtownSession(h.deps, session, 'resume');
    for (const run of h.runs) {
      assert.equal(Object.hasOwn(run, 'cols'), false);
      assert.equal(Object.hasOwn(run, 'rows'), false);
    }
  });

  it('reads dimensions after awaited preparation and does not affect fresh creates', async () => {
    const h = fakeDeps();
    const manager = new TerminalManager();
    const session = { ...fakeSession('late-size'), status: 'error' as const };
    manager.write(session.id, '');
    manager.resize(session.id, 80, 37);
    h.deps.getTerminalSize = (id) => manager.getSize(id);
    h.deps.centrifugo.publishSessionUpdate = async () => { manager.resize(session.id, 94, 31); };
    try {
      await relaunchFtownSession(h.deps, session, 'retry');
      assert.deepEqual({ cols: h.runs[0].cols, rows: h.runs[0].rows }, { cols: 94, rows: 31 });
      await createFtownSession(h.deps, { projectName: 'Test project', command: 'cmd', shellType: 'shell' });
      assert.equal(Object.hasOwn(h.runs[1], 'cols'), false);
      assert.equal(Object.hasOwn(h.runs[1], 'rows'), false);
    } finally { manager.destroy(session.id); }
  });
});

describe('relaunchFtownSession — entry-point parity with createFtownSession', () => {
  it('fresh create with a resume id, retry, and resume relaunch produce the same runner.run invocation', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps();

    try {
      const session = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'claude',
        claudeSessionId: 'sess-abc',
      });
      session.status = 'error';
      await relaunchFtownSession(harness.deps, session, 'retry');
      session.status = 'error';
      await relaunchFtownSession(harness.deps, session, 'resume');

      assert.strictEqual(harness.runs.length, 3);
      const shape = (run: RecordedRun) => ({
        sessionId: run.sessionId,
        command: run.command,
        workingDir: run.workingDir,
        env: run.env,
        hookPort: run.hookPort,
        hookToken: run.hookToken,
        parentSessionId: run.parentSessionId,
      });
      const [create, retry, resume] = harness.runs.map(shape);
      assert.match(create.command, /--resume 'sess-abc'/);
      assert.deepEqual(retry, create);
      assert.deepEqual(resume, create);
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('retry reruns the stored command and clears prior failure metadata', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps();
    const session: Session = {
      ...fakeSession('retry-me'),
      command: 'my-wrapper --flag',
      status: 'error',
      errorReason: 'boom',
      lastError: 'boom',
      exitCode: 1,
      block: { reason: 'crashed', screenTail: '', detectedAt: '2026-01-01T00:00:00Z', transitionKey: 'crashed||error' },
      runtime: 'tmux',
      bridgeId: 'old-bridge',
      env: { FOO: 'bar' },
      parentSessionId: 'parent-1',
    };

    try {
      const command = await relaunchFtownSession(harness.deps, session, 'retry');
      assert.strictEqual(command, 'my-wrapper --flag');
      assert.strictEqual(session.status, 'running');
      assert.strictEqual(session.bridgeId, 'bridge');
      assert.strictEqual(session.errorReason, undefined);
      assert.strictEqual(session.block, undefined);
      assert.strictEqual(session.lastError, undefined);
      assert.strictEqual(session.exitCode, undefined);
      assert.strictEqual(session.runtime, 'direct', 'as the new program runs, not as the old one did');
      assert.strictEqual(harness.saved.length, 1);
      assert.deepEqual(harness.runs[0], {
        sessionId: 'retry-me',
        command: 'my-wrapper --flag',
        workingDir: undefined,
        env: { FOO: 'bar' },
        initialInput: undefined,
        initialInputDelay: undefined,
        submitSuffix: undefined,
        hookPort: 1,
        hookToken: 'token',
        parentSessionId: 'parent-1',
      });
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('resume relaunch derives the command via the heuristic, refreshes runtime, and clears errorReason', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    const harness = fakeDeps();
    const session: Session = {
      ...fakeSession('resume-me'),
      command: buildSessionCommand({ shellType: 'claude' }),
      shellType: 'claude',
      claudeSessionId: 'sess-xyz',
      status: 'error',
      errorReason: 'stale',
      runtime: 'tmux',
    };

    try {
      const command = await relaunchFtownSession(harness.deps, session, 'resume');
      assert.strictEqual(command, buildSessionCommand({ shellType: 'claude', claudeSessionId: 'sess-xyz' }));
      assert.strictEqual(session.status, 'running');
      assert.strictEqual(session.errorReason, undefined);
      assert.strictEqual(session.runtime, 'direct');
      assert.strictEqual(harness.runs[0].command, command);
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('resumes a legacy stored agy session as antigravity using antigravitySessionId', async () => {
    const harness = fakeDeps();
    const legacySession: Session = {
      ...fakeSession('legacy-agy'),
      command: 'agy --dangerously-skip-permissions',
      shellType: 'agy' as unknown as Session['shellType'],
      antigravitySessionId: 'conv-legacy-123',
      status: 'error',
      errorReason: 'stale',
      runtime: 'tmux',
    };

    assert.strictEqual(canResumeStoredSession(legacySession), true);
    const { command: derivedCmd, isCustom } = deriveRelaunchCommand(legacySession);
    assert.strictEqual(isCustom, false);
    assert.strictEqual(derivedCmd, "agy --dangerously-skip-permissions --conversation 'conv-legacy-123'");

    const command = await relaunchFtownSession(harness.deps, legacySession, 'resume');
    assert.strictEqual(command, "agy --dangerously-skip-permissions --conversation 'conv-legacy-123'");
    assert.strictEqual(legacySession.shellType, 'antigravity');
    assert.strictEqual(HOOKED_SHELL_TYPES.has(legacySession.shellType), true);
    assert.strictEqual(legacySession.status, 'running');
    assert.strictEqual(legacySession.errorReason, undefined);
    assert.strictEqual(harness.runs[0].command, command);
    assert.strictEqual(harness.saved[0].shellType, 'antigravity');
  });

  it('refuses to retry a session with no stored command (pre-v0.2.0 records)', async () => {
    const harness = fakeDeps();
    const session: Session = { ...fakeSession('no-cmd'), command: '', status: 'error' };
    await assert.rejects(
      () => relaunchFtownSession(harness.deps, session, 'retry'),
      /Session has no command to relaunch/,
    );
    assert.strictEqual(harness.saved.length, 0);
    assert.strictEqual(harness.runs.length, 0);
  });
});

describe('buildChildBriefing', () => {
  it('identifies the child and parent and directs result and escalation reporting through mail', () => {
    const briefing = buildChildBriefing({
      childName: 'worker',
      childId: 'c1',
      parentName: 'orch',
      parentId: 'p1',
    });
    assert.match(briefing, /child session 'worker' \(c1\)/);
    assert.match(briefing, /parent 'orch' \(p1\)/);
    assert.match(briefing, /ftown harness mail send --parent --type result/);
    assert.match(briefing, /--type escalation when blocked/);
    assert.doesNotMatch(briefing, /mail read|list|screen|remove|very last|keep.*open/i);
    assert.doesNotMatch(briefing, /fticket|FTS|TICKET_ID|fallback|resource leases/i);
  });

});



describe('child task delivery', () => {
  it('keeps the requested task after the short briefing and supports suppression', async () => {
    for (const suppressBriefing of [false, true]) {
      const harness = fakeDeps([fakeSession('parent')]);
      await createFtownSession(harness.deps, { projectName: 'Test project', name: 'worker', shellType: 'claude', parentSessionId: 'parent', prompt: 'bounded task', suppressBriefing });
      const command = harness.runs[0].command;
      assert.match(command, /bounded task/);
      assert.doesNotMatch(command, /self-remov|very last command|keep the session open/);
      if (suppressBriefing) assert.doesNotMatch(command, /\[ftown\]|Task:/);
      else {
        assert.match(command, /\[ftown\]/);
        assert.match(command, /ftown harness mail send --parent --type result/);
        assert.match(command, /Task: bounded task/);
      }
    }
  });
});


describe('legacy orchestrator compatibility', () => {
  it('ignores role requests while preserving task, parent and explicitly supplied env', async () => {
    for (const legacy of [false, true]) {
      const harness = fakeDeps([fakeSession('parent')]);
      await createFtownSession(harness.deps, { projectName: 'Test project', name: 'ordinary', shellType: 'claude', parentSessionId: 'parent', prompt: 'ordinary task', orchestrator: legacy });
      assert.equal(harness.saved[0].env, undefined);
      assert.equal(harness.saved[0].parentSessionId, 'parent');
      assert.match(harness.runs[0].command, /ordinary task/);
      assert.doesNotMatch(harness.runs[0].command, /ORCHESTRATOR|references\/orchestrator/);
    }
    const harness = fakeDeps();
    await createFtownSession(harness.deps, { projectName: 'Test project', shellType: 'claude', prompt: 'keep my env', env: { FTOWN_ORCHESTRATOR: 'custom', USER_SETTING: 'keep' }, orchestrator: true });
    assert.deepEqual(harness.saved[0].env, { FTOWN_ORCHESTRATOR: 'custom', USER_SETTING: 'keep' });
    assert.equal(parseCreateSessionBody({ orchestrator: true, prompt: 'task' }).orchestrator, undefined);
  });
});

// These are actual create calls with the browser's commandless payload shape.
// Expectations assert the external launch contract, not another command builder.
describe('commandless standard launch boundary', () => {
  it('uses registry model/workspace flags and delivers the quoted task exactly once', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftown-structured-unit-'));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    try {
      const prompt = "inspect today's changes";
      const quotedPrompt = "'inspect today'\\''s changes'";
      const cases = [
        { shellType: 'claude', base: "claude --allow-dangerously-skip-permissions --permission-mode auto --model 'provider/model'" },
        { shellType: 'cursor', base: `agent --force --workspace '${home}' --model 'provider/model'` },
        { shellType: 'codex', base: "codex --approve-for-me -c sandbox_workspace_write.network_access=true --dangerously-bypass-hook-trust -m 'provider/model'" },
        { shellType: 'grok', base: "grok --always-approve -m 'provider/model'" },
        { shellType: 'muse', base: `muse --yolo --workspace '${home}' --model 'provider/model'` },
      ] as const;
      for (const { shellType, base } of cases) {
        const h = fakeDeps();
        const session = await createFtownSession(h.deps, { projectName: 'Test project', shellType, model: 'provider/model', prompt,
          workingDir: home, env: { CUSTOM_SETTING: 'kept verbatim' } });
        assert.equal(session.command, base, `${shellType}: persisted command excludes the task`);
        assert.equal(session.prompt, prompt);
        assert.equal(session.model, 'provider/model');
        assert.equal(h.runs[0].command, `${base} ${quotedPrompt}`);
        assert.equal(h.runs[0].workingDir, home);
        assert.equal(h.runs[0].env?.CUSTOM_SETTING, 'kept verbatim');
        assert.equal(h.runs[0].initialInput, undefined, `${shellType}: no second typed task`);
        assert.equal(h.runs[0].initialInputDelay, undefined);
        assert.equal(h.runs[0].submitSuffix, undefined);
      }
    } finally { restoreHome(realHome); rmSync(home, { recursive: true, force: true }); }
  });

  it('passes the antigravity task via -i and never replays it in the persisted command', async () => {
    const h = fakeDeps();
    const session = await createFtownSession(h.deps, { projectName: 'Test project', shellType: 'antigravity', model: 'provider/model',
      prompt: "inspect today's changes" });
    const base = "agy --dangerously-skip-permissions --model 'provider/model'";
    assert.equal(session.command, base);
    assert.equal(h.runs[0].command, `${base} -i 'inspect today'\\''s changes'`);
    assert.equal(h.runs[0].initialInput, undefined);
    assert.equal(h.runs[0].submitSuffix, undefined);
  });

  it('retains typed task delivery for shell and kimi-code without putting it into the command', async () => {
    for (const shellType of ['shell', 'kimi-code'] as const) {
      const h = fakeDeps();
      const session = await createFtownSession(h.deps, { projectName: 'Test project', shellType, prompt: 'one task' });
      assert.equal(h.runs[0].command, session.command);
      assert.equal(h.runs[0].command.includes('one task'), false);
      assert.equal(h.runs[0].initialInput, 'one task');
      assert.equal(h.runs[0].initialInputDelay, 2000);
      assert.equal(h.runs[0].submitSuffix, '\r');
    }
  });

  it('delivers a new resume-create task once but never replays it on resurrection', async () => {
    const h = fakeDeps();
    const session = await createFtownSession(h.deps, { projectName: 'Test project', shellType: 'claude', claudeSessionId: 'native-id',
      model: 'chosen-model', prompt: 'new follow-up task' });
    assert.match(h.runs[0].command, /--model 'chosen-model' --resume 'native-id'$/);
    assert.equal(h.runs[0].command.includes('new follow-up task'), false);
    assert.equal(h.runs[0].initialInput, 'new follow-up task');
    assert.equal(h.runs[0].submitSuffix, '\r');
    session.status = 'error';
    await relaunchFtownSession(h.deps, session, 'resume');
    assert.equal(h.runs[1].command, h.runs[0].command);
    assert.equal(h.runs[1].initialInput, undefined);
    assert.equal(h.runs[1].initialInputDelay, undefined);
  });

  it('preserves old-browser/custom commands and raw input byte-for-byte', async () => {
    const h = fakeDeps();
    const command = "my-wrapper --custom 'chosen model'";
    const session = await createFtownSession(h.deps, { projectName: 'Test project', shellType: 'claude', command, prompt: 'metadata only',
      initialInput: 'raw input\r', initialInputDelay: 37, env: { WRAPPER_SETTING: 'preserved' } });
    assert.equal(session.command, command);
    assert.equal(h.runs[0].command, command);
    assert.equal(h.runs[0].initialInput, 'raw input\r');
    assert.equal(h.runs[0].initialInputDelay, 37);
    assert.equal(h.runs[0].submitSuffix, '');
    assert.equal(h.runs[0].env?.WRAPPER_SETTING, 'preserved');
  });
});

describe('update launch admission', () => {
  it('drains an already-admitted relaunch and refuses new creates while frozen', async () => {
    const { UpdateAdmission } = await import('./update-admission.js');
    const admission = new UpdateAdmission();
    const { deps, runs } = fakeDeps();
    deps.updateAdmission = admission;
    let publishStarted!: () => void;
    const started = new Promise<void>(resolve => { publishStarted = resolve; });
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    deps.centrifugo.publishSessionUpdate = async () => { publishStarted(); await gate; };
    const launch = relaunchFtownSession(deps, fakeSession('existing'), 'retry');
    await started; admission.freeze();
    await assert.rejects(createFtownSession(deps, { projectName: 'Test project', command: 'safe', shellType: 'shell' }), BridgeUpdatingError);
    let drained = false; const drain = admission.drain(1000).then(() => { drained = true; });
    await Promise.resolve(); assert.equal(drained, false);
    resume(); await launch; await drain;
    assert.equal(runs.length, 1);
  });
});

describe('parseCreateSessionBody — worktree plumbing', () => {
  it('accepts undefined, strict true, and { branch?, base? } objects', () => {
    assert.strictEqual(parseCreateSessionBody({}).worktree, undefined);
    assert.strictEqual(parseCreateSessionBody({ worktree: undefined }).worktree, undefined);
    assert.strictEqual(parseCreateSessionBody({ worktree: true }).worktree, true);
    assert.deepEqual(parseCreateSessionBody({ worktree: {} }).worktree, {});
    assert.deepEqual(parseCreateSessionBody({ worktree: { branch: 'feat/x' } }).worktree, { branch: 'feat/x' });
    assert.deepEqual(parseCreateSessionBody({ worktree: { base: 'main' } }).worktree, { base: 'main' });
    assert.deepEqual(
      parseCreateSessionBody({ worktree: { branch: 'feat/x', base: 'main' } }).worktree,
      { branch: 'feat/x', base: 'main' },
    );
  });

  it('rejects non-strict or malformed worktree inputs with a validation error', () => {
    for (const invalid of [
      false,
      'yes',
      'true',
      1,
      null,
      [],
      ['branch'],
      { branch: 123 },
      { base: false },
      { branch: 'ok', extra: 'nope' },
      { unknown: 'x' },
    ]) {
      assert.throws(
        () => parseCreateSessionBody({ worktree: invalid }),
        (err: unknown) => {
          assert.ok(err instanceof WorktreeError);
          assert.match(err.message, /Invalid worktree option/i);
          return true;
        },
        `expected validation error for ${JSON.stringify(invalid)}`,
      );
    }
  });
});

describe('createFtownSession — bridge-owned worktree creation', () => {
  it('creates a worktree from explicit workdir, parent workdir, or cwd, and sets workingDir and session.worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ftw-wt-create-'));
    const explicitDir = join(root, 'explicit-repo');
    const parentDir = join(root, 'parent-repo');
    mkdirSync(explicitDir);
    mkdirSync(parentDir);

    try {
      const calls: WorktreeCreateRequest[] = [];
      const parentSession: Session = { ...fakeSession('parent-1'), workingDir: parentDir };
      const harness = fakeDeps([parentSession, fakeSession('explicit-repo')]);
      harness.deps.worktrees = {
        create: async (req: WorktreeCreateRequest): Promise<SessionWorktree> => {
          calls.push(req);
          return {
            repoRoot: req.fromDir,
            path: join(req.fromDir, '.claude', 'worktrees', req.name),
            branch: req.branch ?? `ftown/${req.name}`,
            base: req.base ?? 'main',
            createdByBridge: true,
          };
        },
        remove: async () => {},
      };

      // 1. Explicit workingDir + generated suffixed name + branch/base options
      const s1 = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'cursor',
        workingDir: explicitDir,
        worktree: { branch: 'feat/custom', base: 'develop' },
      });
      assert.strictEqual(s1.name, 'explicit-repo_1');
      assert.deepEqual(calls[0], {
        fromDir: resolve(explicitDir),
        name: 'explicit-repo_1',
        branch: 'feat/custom',
        base: 'develop',
      });
      const expectedPath1 = join(resolve(explicitDir), '.claude', 'worktrees', 'explicit-repo_1');
      assert.strictEqual(s1.workingDir, expectedPath1);
      assert.deepEqual(s1.worktree, {
        repoRoot: resolve(explicitDir),
        path: expectedPath1,
        branch: 'feat/custom',
        base: 'develop',
        createdByBridge: true,
      });
      assert.strictEqual(harness.runs[0].workingDir, expectedPath1);
      assert.match(s1.command, new RegExp(`--workspace '${expectedPath1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));

      // 2. Inherited parent workingDir + explicit session name + worktree: true
      const s2 = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'shell',
        parentSessionId: 'parent-1',
        name: 'child-worker',
        worktree: true,
      });
      assert.deepEqual(calls[1], {
        fromDir: parentDir,
        name: 'child-worker',
      });
      const expectedPath2 = join(parentDir, '.claude', 'worktrees', 'child-worker');
      assert.strictEqual(s2.workingDir, expectedPath2);
      assert.strictEqual(s2.worktree?.path, expectedPath2);
      assert.strictEqual(harness.runs[1].workingDir, expectedPath2);

      // 3. Fallback to process.cwd() when neither workingDir nor parent workingDir is present
      const s3 = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'shell',
        name: 'cwd-worker',
        worktree: true,
      });
      assert.deepEqual(calls[2], {
        fromDir: process.cwd(),
        name: 'cwd-worker',
      });
      assert.strictEqual(s3.workingDir, join(process.cwd(), '.claude', 'worktrees', 'cwd-worker'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('surfaces WorktreeError before saving or launching the session', async () => {
    const harness = fakeDeps();
    harness.deps.worktrees = {
      create: async () => {
        throw new WorktreeError('detached_head', 'detached HEAD; pass --base');
      },
      remove: async () => {},
    };

    await assert.rejects(
      () =>
        createFtownSession(harness.deps, {
          projectName: 'Test project',
          shellType: 'shell',
          name: 'fails-wt',
          worktree: true,
        }),
      (err: unknown) => {
        assert.ok(err instanceof WorktreeError);
        assert.strictEqual(err.code, 'detached_head');
        assert.match(err.message, /detached HEAD/);
        return true;
      },
    );
    assert.strictEqual(harness.saved.length, 0);
    assert.strictEqual(harness.runs.length, 0);
  });

  it('cleans up the created worktree when saveSession or runner.run throws, and logs a warning if cleanup fails', async () => {
    const removed: Array<{ wt: SessionWorktree; opts: { force: boolean; deleteBranch: boolean } }> = [];
    let removeError: Error | undefined;
    const makeWorktrees = () => ({
      create: async (req: WorktreeCreateRequest): Promise<SessionWorktree> => ({
        repoRoot: req.fromDir,
        path: `/tmp/wt/${req.name}`,
        branch: req.branch ?? `ftown/${req.name}`,
        base: req.base ?? 'main',
        createdByBridge: true,
      }),
      remove: async (wt: SessionWorktree, opts: { force: boolean; deleteBranch: boolean }) => {
        removed.push({ wt, opts });
        if (removeError) throw removeError;
      },
    });

    // 1. saveSession throws -> worktrees.remove called with { force: false, deleteBranch: true }
    const h1 = fakeDeps();
    h1.deps.worktrees = makeWorktrees();
    h1.deps.store.saveSession = async () => {
      throw new Error('disk full');
    };
    await assert.rejects(
      () => createFtownSession(h1.deps, { projectName: 'Test project', shellType: 'shell', name: 'save-fail', worktree: true }),
      /disk full/,
    );
    assert.strictEqual(removed.length, 1);
    assert.strictEqual(removed[0].wt.path, '/tmp/wt/save-fail');
    assert.deepEqual(removed[0].opts, { force: false, deleteBranch: true });

    // 2. runner.run throws AND cleanup also throws -> logs warning with path and rethrows original error
    const h2 = fakeDeps();
    h2.deps.worktrees = makeWorktrees();
    h2.deps.runner.run = () => {
      throw new Error('spawn failed');
    };
    removeError = new Error('git worktree remove failed');
    const warnings: string[] = [];
    const prevWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      await assert.rejects(
        () => createFtownSession(h2.deps, { projectName: 'Test project', shellType: 'shell', name: 'spawn-fail', worktree: true }),
        /spawn failed/,
      );
    } finally {
      console.warn = prevWarn;
    }
    assert.strictEqual(removed.length, 2);
    assert.strictEqual(removed[1].wt.path, '/tmp/wt/spawn-fail');
    assert.deepEqual(removed[1].opts, { force: false, deleteBranch: true });
    assert.ok(warnings.some((w) => w.includes('/tmp/wt/spawn-fail')));
  });
});

// ─────────────── plan-item create plumbing (phase C, contract-c) ───────────────

describe('parseCreateSessionBody — planItem plumbing', () => {
  it('accepts p<n> ids and ignores anything else', () => {
    assert.strictEqual(parseCreateSessionBody({ planItem: 'p1' }).planItem, 'p1');
    assert.strictEqual(parseCreateSessionBody({ planItem: 'p123456' }).planItem, 'p123456');
    assert.strictEqual(parseCreateSessionBody({}).planItem, undefined);
    assert.strictEqual(parseCreateSessionBody({ planItem: 'item1' }).planItem, undefined);
    assert.strictEqual(parseCreateSessionBody({ planItem: 'p' }).planItem, undefined);
    assert.strictEqual(parseCreateSessionBody({ planItem: 'p1234567' }).planItem, undefined);
    assert.strictEqual(parseCreateSessionBody({ planItem: 42 }).planItem, undefined);
  });
});

describe('createFtownSession — plan-item binding', () => {
  function parentPlanSession(): Session {
    return { ...fakeSession('parent'), parentSessionId: undefined };
  }

  function planItem(id: string, state: string): PlanItem {
    return {
      id,
      title: `item ${id}`,
      after: [],
      priority: 2,
      state: state as PlanState,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
  }

  interface PlanRecorder { calls: Array<{ parentId: string; itemId: string; childId: string }> }
  function planStore(
    plan: SessionPlan | null,
    recorder?: PlanRecorder,
    failStart?: Error,
  ): CreatePlanStoreDep {
    return {
      get: async () => plan,
      startForChild: async (parentId: string, itemId: string, childId: string) => {
        if (failStart) throw failStart;
        recorder?.calls.push({ parentId, itemId, childId });
      },
    };
  }

  it('starts a todo item after the child is created', async () => {
    const harness = fakeDeps([parentPlanSession()]);
    const recorder: PlanRecorder = { calls: [] };
    harness.deps.planStore = planStore({ items: [planItem('p1', 'todo')], seq: 1 }, recorder);
    const session = await createFtownSession(harness.deps, {
      projectName: 'Test project',
      shellType: 'claude', prompt: 'do p1', parentSessionId: 'parent', planItem: 'p1',
    });
    assert.equal(harness.runs.length, 1, 'session launched');
    assert.deepEqual(recorder.calls, [{ parentId: 'parent', itemId: 'p1', childId: session.id }]);
    assert.equal(harness.saved.length, 1);
  });

  it('fails 400-mapped BEFORE creating the session for an unknown item', async () => {
    const harness = fakeDeps([parentPlanSession()]);
    const recorder: PlanRecorder = { calls: [] };
    harness.deps.planStore = planStore({ items: [planItem('p1', 'todo')], seq: 1 }, recorder);
    await assert.rejects(
      createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'claude', prompt: 'task', parentSessionId: 'parent', planItem: 'p9',
      }),
      (err: unknown) => err instanceof PlanItemError && /p9 does not exist/.test(err.message),
    );
    assert.equal(harness.saved.length, 0, 'no session record');
    assert.equal(harness.runs.length, 0, 'no launch');
    assert.deepEqual(recorder.calls, []);
  });

  it('fails 400-mapped when the item is not todo', async () => {
    const harness = fakeDeps([parentPlanSession()]);
    const recorder: PlanRecorder = { calls: [] };
    harness.deps.planStore = planStore({ items: [planItem('p1', 'started')], seq: 1 }, recorder);
    await assert.rejects(
      createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'claude', prompt: 'task', parentSessionId: 'parent', planItem: 'p1',
      }),
      (err: unknown) => err instanceof PlanItemError && /p1 is started, not todo/.test(err.message),
    );
    assert.equal(harness.saved.length, 0);
    assert.equal(harness.runs.length, 0);
  });

  it('requires a parent session', async () => {
    const harness = fakeDeps();
    const recorder: PlanRecorder = { calls: [] };
    harness.deps.planStore = planStore({ items: [planItem('p1', 'todo')], seq: 1 }, recorder);
    await assert.rejects(
      createFtownSession(harness.deps, { projectName: 'Test project', shellType: 'claude', prompt: 'task', planItem: 'p1' }),
      (err: unknown) => err instanceof PlanItemError && /requires a parent/.test(err.message),
    );
    assert.equal(harness.saved.length, 0);
    assert.equal(harness.runs.length, 0);
  });

  it('keeps the session when startForChild fails, warning only', async () => {
    const harness = fakeDeps([parentPlanSession()]);
    const warnings: string[] = [];
    const prevWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      harness.deps.planStore = planStore(
        { items: [planItem('p1', 'todo')], seq: 1 },
        undefined,
        new Error('plan save race'),
      );
      const session = await createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'claude', prompt: 'task', parentSessionId: 'parent', planItem: 'p1',
      });
      assert.equal(harness.saved.length, 1, 'session stays');
      assert.equal(session.id, harness.saved[0].id);
      assert.equal(harness.runs.length, 1, 'session launched');
      assert.ok(warnings.some((w) => w.includes('plan item p1') && w.includes('plan save race')));
    } finally {
      console.warn = prevWarn;
    }
  });

  it('fails when the parent has no plan yet', async () => {
    const harness = fakeDeps([parentPlanSession()]);
    harness.deps.planStore = planStore(null);
    await assert.rejects(
      createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'claude', prompt: 'task', parentSessionId: 'parent', planItem: 'p1',
      }),
      (err: unknown) => err instanceof PlanItemError && /p1 does not exist/.test(err.message),
    );
    assert.equal(harness.saved.length, 0);
  });

  it('never creates a worktree when plan-item validation fails', async () => {
    const worktreeCalls: unknown[] = [];
    const worktrees = {
      create: async (req: WorktreeCreateRequest): Promise<SessionWorktree> => {
        worktreeCalls.push(req);
        return {
          repoRoot: req.fromDir,
          path: join(req.fromDir, '.claude', 'worktrees', req.name),
          branch: req.branch ?? `ftown/${req.name}`,
          base: req.base ?? 'main',
          createdByBridge: true,
        };
      },
      remove: async () => {},
    };
    for (const case_ of [
      { label: 'unknown item', plan: { items: [planItem('p1', 'todo')], seq: 1 } as SessionPlan, planItem: 'p9' },
      { label: 'non-todo item', plan: { items: [planItem('p1', 'started')], seq: 1 } as SessionPlan, planItem: 'p1' },
      { label: 'no plan yet', plan: null, planItem: 'p1' },
    ]) {
      const harness = fakeDeps([parentPlanSession()]);
      harness.deps.worktrees = worktrees;
      harness.deps.planStore = planStore(case_.plan);
      await assert.rejects(
        createFtownSession(harness.deps, {
          projectName: 'Test project',
          shellType: 'claude', prompt: 'task', worktree: true,
          parentSessionId: 'parent', planItem: case_.planItem,
        }),
        PlanItemError,
        case_.label,
      );
      assert.equal(harness.saved.length, 0, `${case_.label}: no session record`);
    }
    assert.equal(worktreeCalls.length, 0, 'worktree api create never called');
  });
});

describe('requireGreenPr plumbing and briefing', () => {
  it('parseCreateSessionBody accepts strict true for requireGreenPr', () => {
    assert.equal(parseCreateSessionBody({ requireGreenPr: true }).requireGreenPr, true);
    assert.equal(parseCreateSessionBody({ requireGreenPr: false }).requireGreenPr, undefined);
    assert.equal(parseCreateSessionBody({ requireGreenPr: 'true' }).requireGreenPr, undefined);
    assert.equal(parseCreateSessionBody({}).requireGreenPr, undefined);
  });

  it('buildChildBriefing appends green PR instructions only when requireGreenPr is true', () => {
    const plain = buildChildBriefing({
      childName: 'worker',
      childId: 'c1',
      parentName: 'orch',
      parentId: 'p1',
    });
    assert.doesNotMatch(plain, /ftown sessions pr/);

    const guarded = buildChildBriefing({
      childName: 'worker',
      childId: 'c1',
      parentName: 'orch',
      parentId: 'p1',
      requireGreenPr: true,
    });
    assert.match(guarded, /not done until its PR is green/i);
    assert.match(guarded, /ftown sessions pr <url>/);
    assert.match(guarded, /flakes are failures/i);
    assert.match(guarded, /only then set the card done/i);
  });

  it('createFtownSession persists requireGreenPr and includes it in child briefing', async () => {
    const harness = fakeDeps([fakeSession('parent')]);
    const created = await createFtownSession(harness.deps, {
      projectName: 'Test project',
      name: 'pr-worker',
      shellType: 'claude',
      parentSessionId: 'parent',
      prompt: 'ship feature',
      requireGreenPr: true,
    });
    assert.equal(created.requireGreenPr, true);
    assert.equal(harness.saved[0].requireGreenPr, true);
    assert.match(harness.runs[0].command, /not done until its PR is green/i);
  });
});

describe('parseCreateSessionBody — shellType alias and validation', () => {
  it('maps alias agy to canonical harness key antigravity', () => {
    const input = parseCreateSessionBody({ shellType: 'agy', prompt: 'test' });
    assert.strictEqual(input.shellType, 'antigravity');
  });

  it('preserves canonical shellType antigravity', () => {
    const input = parseCreateSessionBody({ shellType: 'antigravity', prompt: 'test' });
    assert.strictEqual(input.shellType, 'antigravity');
  });

  it('leaves shellType undefined when omitted', () => {
    const input = parseCreateSessionBody({ prompt: 'test' });
    assert.strictEqual(input.shellType, undefined);
  });

  it('rejects unknown shellType with 400 InvalidShellTypeError listing valid values', () => {
    assert.throws(
      () => parseCreateSessionBody({ shellType: 'bogus', prompt: 'test' }),
      (err: unknown) => {
        assert.ok(err instanceof InvalidShellTypeError);
        assert.strictEqual(err.status, 400);
        assert.strictEqual(err.code, 'invalid_shell_type');
        assert.match(err.message, /Invalid shellType "bogus"/);
        assert.match(err.message, /Valid values:/);
        assert.match(err.message, /antigravity/);
        assert.match(err.message, /agy/);
        return true;
      },
    );
  });
});

describe('createFtownSession — shellType alias, rejection, and canonical storage', () => {
  it('resolves alias agy to canonical antigravity, stores it, and launches agy CLI', async () => {
    const harness = fakeDeps();
    const session = await createFtownSession(harness.deps, {
      projectName: 'Test project',
      shellType: 'agy' as any,
      model: 'gemini-4-hydrogen-medium',
      prompt: 'hello world',
    });

    assert.strictEqual(session.shellType, 'antigravity');
    assert.strictEqual(harness.saved[0].shellType, 'antigravity');
    assert.strictEqual(session.command, "agy --dangerously-skip-permissions --model 'gemini-4-hydrogen-medium'");
    assert.doesNotMatch(session.command, /claude/);
    assert.strictEqual(
      harness.runs[0].command,
      "agy --dangerously-skip-permissions --model 'gemini-4-hydrogen-medium' -i 'hello world'",
    );
  });

  it('rejects unknown shellType and creates no session record', async () => {
    const harness = fakeDeps();
    await assert.rejects(
      () => createFtownSession(harness.deps, {
        projectName: 'Test project',
        shellType: 'bogus' as any,
        prompt: 'hello world',
      }),
      (err: unknown) => {
        assert.ok(err instanceof InvalidShellTypeError);
        assert.strictEqual((err as InvalidShellTypeError).status, 400);
        assert.match((err as InvalidShellTypeError).message, /Valid values:/);
        return true;
      },
    );
    assert.strictEqual(harness.saved.length, 0);
    assert.strictEqual(harness.runs.length, 0);
  });
});

describe('WSL2 /mnt workdir warning (injected probe)', () => {
  const sessionAt = (workingDir: string): Session => ({ ...fakeSession('wsl'), workingDir });

  it('warns on retry when WSL2 is detected and the workdir is under /mnt/', async () => {
    const warnings: string[] = [];
    const harness = fakeDeps();
    const deps: CreateFtownSessionDeps = {
      ...harness.deps,
      isWsl2: () => true,
      warn: (message) => { warnings.push(message); },
    };

    await relaunchFtownSession(deps, sessionAt('/mnt/c/Users/me/project'), 'retry');

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /WSL2/);
    assert.match(warnings[0], /\/mnt\/c\/Users\/me\/project/);
  });

  it('stays silent for a Linux-filesystem workdir even under WSL2', async () => {
    const warnings: string[] = [];
    const harness = fakeDeps();
    const deps: CreateFtownSessionDeps = {
      ...harness.deps,
      isWsl2: () => true,
      warn: (message) => { warnings.push(message); },
    };

    await relaunchFtownSession(deps, sessionAt('/home/me/project'), 'retry');

    assert.equal(warnings.length, 0);
  });

  it('stays silent for a /mnt workdir when the probe says this is not WSL2', async () => {
    const warnings: string[] = [];
    const harness = fakeDeps();
    const deps: CreateFtownSessionDeps = {
      ...harness.deps,
      isWsl2: () => false,
      warn: (message) => { warnings.push(message); },
    };

    await relaunchFtownSession(deps, sessionAt('/mnt/c/Users/me/project'), 'retry');

    assert.equal(warnings.length, 0);
  });
});

// Effort is a launch option of its own, so agents never have to pass a full --command (which runs verbatim and drops the
// flags ftown launches each harness with, leaving e.g. codex asking for approvals and hook trust).
describe('reasoning effort', () => {
  it('keeps the unattended flags of every harness and adds its own effort flag', () => {
    const codex = buildSessionCommand({ shellType: 'codex', model: 'm1', effort: 'high' });
    assert.ok(codex.startsWith('codex --approve-for-me -c sandbox_workspace_write.network_access=true --dangerously-bypass-hook-trust '), codex);
    assert.match(codex, / -c 'model_reasoning_effort="high"' /);
    assert.match(buildSessionCommand({ shellType: 'claude', effort: 'max' }), /^claude --allow-dangerously-skip-permissions --permission-mode auto .*--effort 'max'/);
    assert.match(buildSessionCommand({ shellType: 'grok', effort: 'low' }), /^grok --always-approve .*--reasoning-effort 'low'/);
    assert.match(buildSessionCommand({ shellType: 'muse', effort: 'low' }), /^muse --yolo .*--reasoning-effort 'low'/);
    assert.match(buildSessionCommand({ shellType: 'antigravity', effort: 'low' }), /^agy --dangerously-skip-permissions .*--effort 'low'/);
    // A codex resume keeps its effort: the thread is restored, its effort is not.
    assert.match(buildSessionCommand({ shellType: 'codex', effort: 'high', codexSessionId: 'thread-1' }), /-c 'model_reasoning_effort="high"' resume 'thread-1'$/);
    // No effort, no flag: commands of existing sessions are unchanged.
    assert.equal(buildSessionCommand({ shellType: 'codex', model: 'm1' }), "codex --approve-for-me -c sandbox_workspace_write.network_access=true --dangerously-bypass-hook-trust -m 'm1'");
  });

  it('rejects a malformed level as soon as the request is read', () => {
    assert.equal(parseCreateSessionBody({ shellType: 'codex', effort: 'xhigh' }).effort, 'xhigh');
    assert.equal(parseCreateSessionBody({ shellType: 'codex' }).effort, undefined);
    assert.equal(parseCreateSessionBody({ shellType: 'codex', effort: '' }).effort, undefined);
    for (const bad of ['HIGH', 'high; rm -rf /', 7, 'a'.repeat(17)]) {
      assert.throws(() => parseCreateSessionBody({ shellType: 'codex', effort: bad }), (error: unknown) => error instanceof InvalidEffortError, String(bad));
    }
  });

  it('is checked against the harness actually launched, including one inherited from the parent', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ftown-effort-'));
    try {
      const codexParent = { ...fakeSession('codex-parent'), shellType: 'codex' as const };
      const inherited = fakeDeps([codexParent]);
      const child = await createFtownSession(inherited.deps, { parentSessionId: 'codex-parent', workingDir: work, effort: 'high' });
      assert.equal(child.effort, 'high');
      assert.match(child.command, /^codex --approve-for-me -c sandbox_workspace_write.network_access=true --dangerously-bypass-hook-trust -c 'model_reasoning_effort="high"'/);

      const shellParent = { ...fakeSession('shell-parent'), shellType: 'shell' as const };
      await assert.rejects(createFtownSession(fakeDeps([shellParent]).deps, { parentSessionId: 'shell-parent', workingDir: work, effort: 'high' }), /shell sessions take no effort level/);
      await assert.rejects(createFtownSession(fakeDeps().deps, { projectName: 'Test project', shellType: 'opencode', workingDir: work, effort: 'high' }), /#<level> suffix/);
      // No harness named and no parent: a claude session.
      const plain = await createFtownSession(fakeDeps().deps, { projectName: 'Test project', workingDir: work, effort: 'max' });
      assert.match(plain.command, /^claude .*--effort 'max'/);
      assert.equal(plain.effort, 'max');
    } finally { rmSync(work, { recursive: true, force: true }); }
  });

  it('is replayed on relaunch, and a stored command built with it still counts as builder-generated', () => {
    const stored = { shellType: 'codex' as const, workingDir: undefined, model: 'm1', effort: 'high', codexSessionId: 'thread-1' };
    const command = buildSessionCommand({ shellType: 'codex', model: 'm1', effort: 'high' });
    const derived = deriveRelaunchCommand({ ...stored, command });
    assert.equal(derived.isCustom, false);
    assert.equal(derived.command, buildSessionCommand({ shellType: 'codex', model: 'm1', effort: 'high', codexSessionId: 'thread-1' }));
  });
});

// Reviewed approvals are the default: codex runs sandboxed with its automatic reviewer, claude in auto permission mode.
describe('reviewed approvals by default', () => {
  const restore = { ...launchCapabilities };
  const reset = () => Object.assign(launchCapabilities, restore);

  it('launches codex with --approve-for-me and network, and claude in auto mode; provider flavors keep their mode', () => {
    assert.equal(buildSessionCommand({ shellType: 'codex' }), 'codex --approve-for-me -c sandbox_workspace_write.network_access=true --dangerously-bypass-hook-trust');
    assert.match(buildSessionCommand({ shellType: 'claude' }), /^claude --allow-dangerously-skip-permissions --permission-mode auto/);
    // Auto mode is for Anthropic's own models; a flavor talks to another provider's API.
    assert.doesNotMatch(buildSessionCommand({ shellType: 'zai' }), /--permission-mode/);
  });

  it('keeps the old flags on a CLI too old for the new ones', async () => {
    try {
      await probeLaunchCapabilities(async cli => cli === 'codex' ? 'Usage: codex\n  --dangerously-bypass-approvals-and-sandbox\n' : 'Usage: claude\n  --permission-mode <mode>  (choices: "acceptEdits", "default", "plan")\n');
      assert.equal(buildSessionCommand({ shellType: 'codex' }), 'codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust');
      assert.doesNotMatch(buildSessionCommand({ shellType: 'claude' }), /--permission-mode/);
      await probeLaunchCapabilities(async cli => cli === 'codex' ? '  --approve-for-me\n' : '  --permission-mode <mode>   Permission mode\n      (choices: "acceptEdits", "auto", "bypassPermissions")\n');
      assert.match(buildSessionCommand({ shellType: 'codex' }), /--approve-for-me/);
      assert.match(buildSessionCommand({ shellType: 'claude' }), /--permission-mode auto/);
      // A CLI that is missing or does not answer changes nothing.
      Object.assign(launchCapabilities, { codexApproveForMe: false, claudeAutoMode: true });
      await probeLaunchCapabilities(async () => null);
      assert.deepEqual({ ...launchCapabilities }, { codexApproveForMe: false, claudeAutoMode: true });
    } finally { reset(); }
  });

  it('still rebuilds and resumes commands stored by older bridges', () => {
    const legacyCodex = 'codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust';
    const codex = deriveRelaunchCommand({ shellType: 'codex', workingDir: undefined, model: undefined, codexSessionId: 'thread-9', command: legacyCodex });
    assert.deepEqual(codex, { command: buildSessionCommand({ shellType: 'codex', codexSessionId: 'thread-9' }), isCustom: false });
    assert.match(codex.command, /^codex --approve-for-me .* resume 'thread-9'$/);
    const legacyClaude = buildSessionCommand({ shellType: 'claude', model: 'opus', legacyApprovals: true });
    assert.doesNotMatch(legacyClaude, /--permission-mode/);
    const claude = deriveRelaunchCommand({ shellType: 'claude', workingDir: undefined, model: 'opus', claudeSessionId: 'sess-1', command: legacyClaude });
    assert.equal(claude.isCustom, false);
    assert.match(claude.command, /--permission-mode auto .*--resume 'sess-1'$/);
    // A genuinely custom command is still replayed exactly.
    assert.deepEqual(deriveRelaunchCommand({ shellType: 'codex', workingDir: undefined, model: undefined, codexSessionId: 'thread-9', command: 'codex --model x' }),
      { command: 'codex --model x', isCustom: true });
  });
});

it('requires a nonblank project on roots and inherits a remote parent project', async () => {
  const { deps } = fakeDeps();
  await assert.rejects(createFtownSession(deps, { shellType: 'shell', projectName: '  ' }), /Project name/);
  deps.loadRemoteParent = async () => ({ ...fakeSession('parent'), bridgeId: 'remote', projectName: 'Shared' });
  const child = await createFtownSession(deps, { shellType: 'shell', parentSessionId: 'parent', parentBridgeId: 'remote' });
  assert.equal(child.projectName, 'Shared');
  assert.equal(child.parentSessionId, 'parent');
  assert.equal(child.parentBridgeId, 'remote');
});

it('retains the direct local parent and inherits a legacy missing project from its remote ancestor', async () => {
  const legacy = fakeDeps([fakeSession('legacy')]);
  const child = await createFtownSession(legacy.deps, { parentSessionId: 'legacy', shellType: 'shell' });
  assert.equal(child.projectName, 'Unassigned');

  const harness = fakeDeps([{ ...fakeSession('alias'), shellType: 'shell', parentSessionId: 'root', parentBridgeId: 'remote' }]);
  harness.deps.loadRemoteParent = async (bridgeId, id) => {
    assert.deepEqual([bridgeId, id], ['remote', 'root']);
    return { ...fakeSession(id), bridgeId, projectName: 'Shared', shellType: 'shell', account: 'remote-only', allowedAccounts: [] };
  };
  const sibling = await createFtownSession(harness.deps, { parentSessionId: 'alias' });
  assert.deepEqual([sibling.parentSessionId, sibling.parentBridgeId, sibling.projectName, sibling.shellType], ['alias', 'bridge', 'Shared', 'shell']);
  assert.equal(sibling.account, undefined);
  assert.equal(sibling.allowedAccounts, undefined);
});

it('uses a stable project directory on the destination bridge without interpreting labels as paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-project-root-'));
  const previous = process.env.FTOWN_PROJECT_DIR;
  process.env.FTOWN_PROJECT_DIR = root;
  try {
    const harness = fakeDeps();
    const created = await createFtownSession(harness.deps, { projectName: 'demo', shellType: 'shell' });
    assert.equal(created.workingDir, join(root, 'demo'));
    assert.equal(harness.runs[0].workingDir, created.workingDir);
    const escaped = projectWorkspace('../demo');
    assert.match(escaped.slice(root.length + 1), /^demo\.[0-9a-f]{12}$/);
    assert.equal(projectWorkspace('../demo'), escaped);
    assert.notEqual(projectWorkspace('Demo'), escaped);
  } finally {
    if (previous === undefined) delete process.env.FTOWN_PROJECT_DIR; else process.env.FTOWN_PROJECT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});


it('validates the entire ancestry before launching or binding to a manager on another bridge', async () => {
  const h = fakeDeps();
  const parents: Record<string, Session> = {
    middle: { ...fakeSession('middle'), bridgeId: 'second', parentSessionId: 'top', parentBridgeId: 'third', shellType: 'shell' },
    top: { ...fakeSession('top'), bridgeId: 'third', projectName: 'Shared' },
  };
  h.deps.loadRemoteParent = async (owner, id) => {
    assert.equal(parents[id].bridgeId, owner);
    return parents[id];
  };
  const calls: string[][] = [];
  h.deps.remotePlanStore = owner => ({
    get: async id => { calls.push([owner, id]); return { items: [{ id: 'p1', state: 'todo' }] }; },
    startForChild: async (id, item, child) => { calls.push([owner, id, item, child]); },
  });
  const input = { parentSessionId: 'middle', parentBridgeId: 'second', planItem: 'p1' };
  const child = await createFtownSession(h.deps, input);
  assert.deepEqual([child.parentBridgeId, child.parentSessionId, child.projectName], ['second', 'middle', 'Shared']);
  assert.deepEqual(calls, [['second', 'middle'], ['second', 'middle', 'p1', child.id]]);
  Object.assign(parents.top, { parentSessionId: 'middle', parentBridgeId: 'second' });
  await assert.rejects(createFtownSession(h.deps, input), /Cycle/);
  assert.equal(h.runs.length, 1);
  delete parents.top;
  await assert.rejects(createFtownSession(h.deps, input), /Parent session unavailable/);
  assert.equal(calls.length, 2);
});


it('accepts 32 ancestry edges and rejects a 33rd before creating a worker', async () => {
  const nodes = Array.from({ length: 33 }, (_, i) => ({
    ...fakeSession('node' + i), projectName: 'Nested', shellType: 'shell' as const,
    ...(i ? { parentSessionId: 'node' + (i - 1) } : {}),
  }));
  const h = fakeDeps(nodes);
  assert.equal((await createFtownSession(h.deps, { parentSessionId: 'node31' })).parentSessionId, 'node31');
  await assert.rejects(createFtownSession(h.deps, { parentSessionId: 'node32' }), /32 parent links/);
  assert.equal(h.saved.length, 1);
});

describe('createFtownSession — project identity', () => {
  it('canonicalises a requested name or ID to the board project and stores projectId; children inherit both', async () => {
    const realHome = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const home = mkdtempSync(join(tmpdir(), 'ftw-home-'));
    const work = mkdtempSync(join(tmpdir(), 'ftw-project-id-'));
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
    try {
      const legacy = { ...fakeSession('legacy'), projectName: 'Infra' };
      const harness = fakeDeps([legacy]);
      harness.deps.listProjects = async () => [{ id: 'proj-app', name: 'App' }];
      const byName = await createFtownSession(harness.deps, { projectName: '  app ', shellType: 'shell', workingDir: work });
      assert.strictEqual(byName.projectName, 'App');
      assert.strictEqual(byName.projectId, 'proj-app');
      const byId = await createFtownSession(harness.deps, { projectId: 'proj-app', shellType: 'shell', workingDir: work });
      assert.strictEqual(byId.projectName, 'App');
      assert.strictEqual(byId.projectId, 'proj-app');
      const legacyName = await createFtownSession(harness.deps, { projectName: 'INFRA', shellType: 'shell', workingDir: work });
      assert.strictEqual(legacyName.projectName, 'Infra');
      assert.strictEqual(legacyName.projectId, undefined);
      const fresh = await createFtownSession(harness.deps, { projectName: 'Brand New', shellType: 'shell', workingDir: work });
      assert.strictEqual(fresh.projectName, 'Brand New');
      assert.strictEqual(fresh.projectId, undefined);
      const child = await createFtownSession(harness.deps, { projectName: 'Ignored', parentSessionId: byName.id, shellType: 'shell', workingDir: work });
      assert.strictEqual(child.projectName, 'App');
      assert.strictEqual(child.projectId, 'proj-app');
      // A peer may know a board this bridge has not remembered yet.
      const peerBoard = await createFtownSession(harness.deps, { projectName: 'Remote', projectId: 'proj-remote', shellType: 'shell', workingDir: work });
      assert.strictEqual(peerBoard.projectId, 'proj-remote');
      await assert.rejects(createFtownSession(harness.deps, { projectId: 'proj-missing', shellType: 'shell', workingDir: work }), /Unknown project ID/);
      const unassignedParent = { ...fakeSession('loose'), shellType: 'shell' as const };
      const loose = fakeDeps([unassignedParent]);
      const unassigned = await createFtownSession(loose.deps, { parentSessionId: 'loose', shellType: 'shell', workingDir: work });
      assert.strictEqual(unassigned.projectName, 'Unassigned');
      assert.strictEqual(unassigned.projectId, undefined);
    } finally {
      restoreHome(realHome);
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('parses a well-formed projectId from the create body and drops a malformed one', () => {
    assert.strictEqual(parseCreateSessionBody({ projectName: 'App', projectId: 'proj-app' }).projectId, 'proj-app');
    assert.strictEqual(parseCreateSessionBody({ projectName: 'App', projectId: '../x' }).projectId, undefined);
  });
});
