import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CLAUDE_MOD_FILES, claudeModProbe } from './claude-mod-installer.js';

const originalHome = process.env.HOME;
let isolatedHome: string;
before(() => { isolatedHome = mkdtempSync(join(tmpdir(), 'ftown-agent-commands-')); process.env.HOME = isolatedHome; });
after(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; rmSync(isolatedHome, { recursive: true, force: true }); });

import {
  buildGrokCommand,
  buildMuseCommand,
  buildAntigravityCommand,
  buildPiCommand,
  buildSessionCommand,
  shellQuote,
} from './agent-commands.js';

describe('dashboard-generated Claude launch compatibility', () => {
  it('adds the compatible Mod to exact defaults/resumes, preserving real custom commands', { skip: process.platform === 'win32' ? 'POSIX #!/bin/sh claude shim' : false }, t => {
    const { timeoutMs } = claudeModProbe; t.after(() => { claudeModProbe.timeoutMs = timeoutMs; });
    claudeModProbe.timeoutMs = 0;
    const oldHome = process.env.HOME; const oldPath = process.env.PATH;
    const home = mkdtempSync(join(tmpdir(), 'ftown-ui-mod-'));
    try {
      process.env.HOME = home;
      for (const relative of CLAUDE_MOD_FILES) {
        const path = join(home, '.ftown/claude-plugin', relative);
        mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'asset');
      }
      const bin = join(home, 'bin'); mkdirSync(bin);
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.302 (Claude Code)"\n'); chmodSync(join(bin, 'claude'), 0o755);
      process.env.PATH = bin;
      const base = 'claude --allow-dangerously-skip-permissions';
      const mod = ` --plugin-dir '${join(home, '.ftown/claude-plugin')}'`;
      for (const shellType of ['claude', 'zai', 'kimi', 'deepseek', 'fireworks'] as const) {
        assert.equal(buildSessionCommand({ shellType, command: base, model: 'preserve-ui-model-behavior', initialPrompt: 'do not append' }), base + mod);
        assert.equal(buildSessionCommand({ shellType, command: base + ' --resume native-id', claudeSessionId: 'native-id', initialPrompt: 'do not replay' }), base + mod + ' --resume native-id');
        assert.equal(buildSessionCommand({ shellType, command: base + " --resume 'native-id'", claudeSessionId: 'native-id' }), base + mod + " --resume 'native-id'");
      }
      for (const command of [base + ' --resume wrong-id', base + ' --model sonnet', 'custom-claude --resume native-id']) {
        assert.equal(buildSessionCommand({ shellType: 'claude', command, claudeSessionId: 'native-id' }), command);
      }
      assert.equal(buildSessionCommand({ shellType: 'shell', command: base }), base);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('buildSessionCommand — pi', () => {
  it('launches Pi as an interactive coding agent', () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'pi' }),
      'pi --extension "$HOME/.ftown/pi/ftown.js"',
    );
  });

  it('passes the model and initial prompt through Pi CLI arguments', () => {
    const options = { model: 'anthropic/claude-sonnet-4', initialPrompt: "review today's diff" };
    assert.strictEqual(
      buildSessionCommand({ shellType: 'pi', ...options }),
      process.platform === 'win32'
        ? "pi --extension \"$HOME/.ftown/pi/ftown.js\" --model 'anthropic/claude-sonnet-4' 'review today''s diff'"
        : "pi --extension \"$HOME/.ftown/pi/ftown.js\" --model 'anthropic/claude-sonnet-4' 'review today'\\''s diff'",
    );
    assert.strictEqual(buildSessionCommand({ shellType: 'pi', ...options }), buildPiCommand(options));
  });

  it('continues the workdir session without replaying its original prompt', () => {
    assert.strictEqual(
      buildSessionCommand({
        shellType: 'pi',
        model: 'openai/gpt-5',
        initialPrompt: 'do not replay',
        resume: true,
      }),
      "pi --extension \"$HOME/.ftown/pi/ftown.js\" -c --model 'openai/gpt-5'",
    );
  });

  it('resumes the exact native Pi session when its UUID is known', () => {
    assert.strictEqual(
      buildSessionCommand({
        shellType: 'pi',
        piSessionId: '550e8400-e29b-41d4-a716-446655440000',
        resume: true,
      }),
      "pi --extension \"$HOME/.ftown/pi/ftown.js\" --session '550e8400-e29b-41d4-a716-446655440000'",
    );
  });
});

describe('buildSessionCommand — grok', () => {
  it('launches bare grok with --always-approve when no model/prompt', () => {
    assert.strictEqual(buildSessionCommand({ shellType: 'grok' }), 'grok --always-approve');
  });

  it("appends -m '<model>' when a model is provided", () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'grok', model: 'grok-4.5' }),
      "grok --always-approve -m 'grok-4.5'",
    );
  });

  it('appends the shell-quoted initial prompt as the last positional arg', () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'grok', model: 'grok-4.5', initialPrompt: 'hello world' }),
      "grok --always-approve -m 'grok-4.5' 'hello world'",
    );
  });

  it('shell-escapes a single quote in the initial prompt', () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'grok', initialPrompt: "it's fine" }),
      process.platform === 'win32' ? "grok --always-approve 'it''s fine'" : "grok --always-approve 'it'\\''s fine'",
    );
  });

  it('produces the same string as buildGrokCommand for matching inputs', () => {
    const options = { model: 'grok-4.5', initialPrompt: "it's fine" };
    assert.strictEqual(
      buildSessionCommand({ shellType: 'grok', ...options }),
      buildGrokCommand(options),
    );
  });

  it('resume restores the native session with -r, without model or prompt', () => {
    assert.strictEqual(
      buildSessionCommand({
        shellType: 'grok',
        model: 'grok-4.5',
        initialPrompt: 'do not replay',
        grokSessionId: 'g-abc',
      }),
      "grok --always-approve -r 'g-abc'",
    );
    assert.strictEqual(
      buildSessionCommand({ shellType: 'grok', grokSessionId: 'g-abc' }),
      buildGrokCommand({ grokSessionId: 'g-abc' }),
    );
  });
});

describe('buildSessionCommand — muse', () => {
  it('launches bare muse with --yolo when no workdir/model/prompt', () => {
    assert.strictEqual(buildSessionCommand({ shellType: 'muse' }), 'muse --yolo');
  });

  it("appends --workspace '<workdir>' when a workdir is provided", () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'muse', workingDir: '/tmp/w' }),
      "muse --yolo --workspace '/tmp/w'",
    );
  });

  it("appends --model '<model>' when a model is provided", () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'muse', workingDir: '/tmp/w', model: 'm1' }),
      "muse --yolo --workspace '/tmp/w' --model 'm1'",
    );
  });

  it('appends the shell-quoted initial prompt as the last positional arg', () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'muse', workingDir: '/tmp/w', model: 'm1', initialPrompt: 'hello world' }),
      "muse --yolo --workspace '/tmp/w' --model 'm1' 'hello world'",
    );
  });

  it('shell-escapes a single quote in the initial prompt', () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'muse', initialPrompt: "it's fine" }),
      process.platform === 'win32' ? "muse --yolo 'it''s fine'" : "muse --yolo 'it'\\''s fine'",
    );
  });

  it('resume restores the native session without model or prompt', () => {
    assert.strictEqual(
      buildSessionCommand({
        shellType: 'muse',
        workingDir: '/tmp/w',
        model: 'm1',
        initialPrompt: 'do not replay',
        museSessionId: 'sess-abc',
      }),
      "muse --yolo --workspace '/tmp/w' resume 'sess-abc'",
    );
  });

  it('produces the same string as buildMuseCommand for matching inputs', () => {
    const options = { workingDir: '/tmp/w', model: 'm1', initialPrompt: "it's fine" };
    assert.strictEqual(
      buildSessionCommand({ shellType: 'muse', ...options }),
      buildMuseCommand(options),
    );
    assert.strictEqual(
      buildSessionCommand({ shellType: 'muse', workingDir: '/tmp/w', museSessionId: 'sess-abc' }),
      buildMuseCommand({ workingDir: '/tmp/w', museSessionId: 'sess-abc' }),
    );
  });
});

describe('buildSessionCommand — antigravity', () => {
  it('launches bare agy with --dangerously-skip-permissions when no model/prompt', () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'antigravity', workingDir: '/tmp/w' }),
      'agy --dangerously-skip-permissions',
    );
  });

  it("appends --model '<model>' and -i '<prompt>' on a fresh spawn", () => {
    assert.strictEqual(
      buildSessionCommand({ shellType: 'antigravity', model: 'm1', initialPrompt: 'hello world' }),
      "agy --dangerously-skip-permissions --model 'm1' -i 'hello world'",
    );
  });

  it('resume restores the native conversation without model or prompt', () => {
    assert.strictEqual(
      buildSessionCommand({
        shellType: 'antigravity',
        model: 'm1',
        initialPrompt: 'do not replay',
        antigravitySessionId: 'conv-abc',
      }),
      "agy --dangerously-skip-permissions --conversation 'conv-abc'",
    );
  });

  it('produces the same string as buildAntigravityCommand for matching inputs', () => {
    const options = { model: 'm1', initialPrompt: "it's fine" };
    assert.strictEqual(
      buildSessionCommand({ shellType: 'antigravity', ...options }),
      buildAntigravityCommand(options),
    );
    assert.strictEqual(
      buildSessionCommand({ shellType: 'antigravity', antigravitySessionId: 'conv-abc' }),
      buildAntigravityCommand({ antigravitySessionId: 'conv-abc' }),
    );
  });
});

describe('buildSessionCommand — claude model flag', () => {
  it('omits --model when model is unset', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude' }),
      'claude --allow-dangerously-skip-permissions --permission-mode auto',
    );
  });

  it('omits --model when model is blank', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', model: '  ' }),
      'claude --allow-dangerously-skip-permissions --permission-mode auto',
    );
  });

  it('appends --model when the session has a model', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', model: 'sonnet' }),
      `claude --allow-dangerously-skip-permissions --permission-mode auto --model 'sonnet'`,
    );
  });

  it('keeps --model alongside --resume', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', model: 'opus', claudeSessionId: 'abc-123' }),
      `claude --allow-dangerously-skip-permissions --permission-mode auto --model 'opus' --resume 'abc-123'`,
    );
  });

  it('keeps --model alongside an initial prompt', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', model: 'sonnet', initialPrompt: 'do the thing' }),
      `claude --allow-dangerously-skip-permissions --permission-mode auto --model 'sonnet' ${shellQuote('do the thing')}`,
    );
  });

  it('resume wins over initial prompt (unchanged precedence)', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', claudeSessionId: 'abc', initialPrompt: 'hi' }),
      `claude --allow-dangerously-skip-permissions --permission-mode auto --resume 'abc'`,
    );
  });

  it('shell-quotes a hostile model value', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', model: `x'; rm -rf /` }),
      process.platform === 'win32'
        ? "claude --allow-dangerously-skip-permissions --permission-mode auto --model 'x''; rm -rf /'"
        : `claude --allow-dangerously-skip-permissions --permission-mode auto --model 'x'\\''; rm -rf /'`,
    );
  });

  it('does not touch the custom-command override path', () => {
    assert.equal(
      buildSessionCommand({ shellType: 'claude', model: 'sonnet', command: 'my-wrapper' }),
      'my-wrapper',
    );
  });
});
