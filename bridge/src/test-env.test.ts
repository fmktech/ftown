import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { REAL_CONFIG_ENV, isolatedEnv, namesRealConfig } from '../../scripts/test-env/real-config-env.mjs';
import { changedMarkedConfig, prepareMarkedConfig } from '../../scripts/test-env/marked-config.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const bridge = dirname(source);
const shellHelper = join(bridge, '../scripts/test-env/real-config-env.sh');

/**
 * Variables bridge code reads that name no configuration folder of the caller.
 * HOME does, and every helper replaces it. Before adding a name
 * here, check that a test bridge that inherits it cannot write to a real folder;
 * otherwise add it to scripts/test-env/real-config-env.txt.
 */
const HARMLESS = new Set<string>([
  'HOME', 'PATH', 'SHELL', 'TERM', 'COLORTERM', 'FORCE_COLOR', 'NO_COLOR', 'SYSTEMROOT',
  'CI', 'NODE_ENV', 'NODE_TEST_CONTEXT', 'HOOK_EVENT_NAME',
  // Computed names: callers pass the literal, which the scanner finds, or only delete.
  'config-dirs.ts: env[name]', 'native-mail.ts: env[key]',
  // Provider and shell-type keys: provider credentials, not folders.
  'env-commands.ts: env[provider]', 'env-commands.ts: env[flavor]', 'env-commands.ts: env[source]',
  "create-ftown-session.ts: env[shellType ?? '']",
  // DISPLAY and WAYLAND_DISPLAY: the address of a screen, not a folder. The check only lists clipboard formats.
  'host-clipboard.ts: env[tool.display]',
]);

/** Names of environment variables that a source file mentions as a read or a name. */
function environmentNames(file: string): Set<string> {
  const names = new Set<string>();
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const isEnv = (node: ts.Node): boolean => {
    while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) node = node.expression;
    if (ts.isBinaryExpression(node)) return isEnv(node.left) || isEnv(node.right);
    return /env$/i.test(ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : '');
  };
  const constants = new Map<string, string>();
  for (const statement of tree.statements) if (ts.isVariableStatement(statement)) for (const { name, initializer } of statement.declarationList.declarations) {
    if (initializer && ts.isStringLiteralLike(initializer)) constants.set(name.getText(), initializer.text);
  }
  const visit = (node: ts.Node): void => {
    // env.NAME, process.env.NAME, options.env?.NAME
    if (ts.isPropertyAccessExpression(node) && isEnv(node.expression) && /^[A-Z][A-Z0-9_]*$/.test(node.name.text)) names.add(node.name.text);
    // const { NAME } = process.env
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isEnv(node.initializer)) {
      for (const element of node.name.elements) if (!element.dotDotDotToken) names.add((element.propertyName ?? element.name).getText());
    }
    // env[CONSTANT] with the constant in the same file; any other computed name needs a review.
    if (ts.isElementAccessExpression(node) && isEnv(node.expression) && !ts.isStringLiteralLike(node.argumentExpression)) {
      const constant = constants.get(node.argumentExpression.getText());
      names.add(constant ?? `${basename(file)}: env[${node.argumentExpression.getText()}]`);
    }
    if (ts.isStringLiteralLike(node)) {
      // env['NAME'], override(env, 'NAME')
      const parent = node.parent;
      if (/^[A-Z][A-Z0-9_]*$/.test(node.text) && ((ts.isElementAccessExpression(parent) && isEnv(parent.expression))
        || (ts.isCallExpression(parent) && parent.arguments.some(isEnv)))) names.add(node.text);
      // A location variable named anywhere else, such as in a constant or a lookup table.
      if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*_(HOME|DIR|CONFIG|ROOT)$/.test(node.text)) names.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return names;
}

test('the test environment covers every variable that bridge code reads', () => {
  const files = readdirSync(source, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const file of files) for (const name of environmentNames(join(source, file))) {
    seen.add(name);
    if (!namesRealConfig(name) && !HARMLESS.has(name)) unknown.push(`${name} (src/${file})`);
  }
  // Guard the scanner itself: these are read in four different ways.
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'PI_CODING_AGENT_DIR', 'FTOWN_DATA_DIR']) {
    assert.ok(seen.has(name), `the scanner no longer finds ${name}`);
  }
  assert.deepEqual(unknown, [], 'Add each variable to scripts/test-env/real-config-env.txt, or to HARMLESS here after review');
  assert.deepEqual([...HARMLESS].filter(name => !seen.has(name)), [], 'HARMLESS names that bridge code no longer reads');
});

test('the variable scanner finds each way to read a new variable', t => {
  const dir = scratch(t);
  const file = join(dir, 'installer.ts');
  writeFileSync(file, `
    process.env.NEW_A; (options.env ?? process.env).NEW_B; env['NEW_C']; override(env, 'NEW_D');
    const { NEW_E, NEW_F: renamed } = process.env; const table = ['NEW_G_HOME'];
    env[NAME]; env[other()];
    const NAME = 'NEW_H';
  `);
  assert.deepEqual([...environmentNames(file)].sort(), ['NEW_A', 'NEW_B', 'NEW_C', 'NEW_D', 'NEW_E', 'NEW_F', 'NEW_G_HOME', 'NEW_H', 'installer.ts: env[other()]']);
});

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-test-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/** Run a command through the shell helper that start-services.sh uses. */
const shellIsolated = (home: string, tmux: string, command: string[]) =>
  ['-c', 'set -euo pipefail; source "$0"; run_isolated "$@"', shellHelper, home, tmux, ...command];

test('the shell and JavaScript helpers drop the same variables and keep deliberate ones', t => {
  const dir = scratch(t);
  const inherited: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: '/unowned', KEEP: 'a\nCLAUDE_FAKE=b' };
  for (const glob of REAL_CONFIG_ENV) inherited[glob.replace('*', 'SAMPLE')] = '/unowned';
  const print = [process.execPath, '-e', 'console.log(JSON.stringify(process.env))'];
  const shell = JSON.parse(execFileSync('bash', shellIsolated(dir, join(dir, 'tmux'), ['env', 'CODEX_HOME=/chosen', ...print]),
    { env: inherited, encoding: 'utf8' })) as Record<string, string>;
  const script = isolatedEnv(dir, { CODEX_HOME: '/chosen', FTOWN_DATA_DIR: join(dir, '.ftown/data'), TMUX_TMPDIR: join(dir, 'tmux') }, inherited);
  for (const name of ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']) delete shell[name]; // set by bash or macOS
  assert.deepEqual(shell, script);
  assert.equal(script.CODEX_HOME, '/chosen');
  assert.equal(script.KEEP, inherited.KEEP);
  assert.equal(Object.values(script).includes('/unowned'), false);
});

const cli = join(bridge, 'dist/ftown-cli.js');
test('setup, start and stop of a test bridge leave the caller\'s configuration unchanged', {
  // The minimal CI job and a fresh checkout have no build; CI jobs that build must run this.
  skip: !existsSync(cli) && process.env.CI !== 'true' && 'run npm run build first', timeout: 120_000,
}, async t => {
  const dir = scratch(t);
  // Fake harness commands, so setup runs the Codex and OpenCode installers too.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const name of ['codex', 'opencode']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const caller = (name: string): NodeJS.ProcessEnv => ({
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), LANG: 'C.UTF-8', SHELL: '/bin/sh',
    HOME: join(dir, name, 'marked'), ...prepareMarkedConfig(join(dir, name)),
  });

  await t.test('control: setup with only HOME replaced does change the marked folders', () => {
    const inherited = caller('control');
    const home = join(dir, 'control-home');
    mkdirSync(home);
    const result = spawnSync(process.execPath, [cli, 'setup'], { cwd: home, env: { ...inherited, HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const changed = changedMarkedConfig(join(dir, 'control'));
    for (const path of ['CLAUDE_CONFIG_DIR/settings.json', 'CLAUDE_CONFIG_DIR/CLAUDE.md', 'CODEX_HOME/hooks.json', 'OPENCODE_CONFIG_DIR/skills']) {
      assert.ok(changed.includes(`marked/${path}`), `${path} did not change: ${changed.join(', ')}`);
    }
  });

  for (const helper of ['shell', 'script'] as const) await t.test(`${helper} helper`, async t => {
    const inherited = caller(helper);
    const home = join(dir, `${helper}-home`);
    const tmux = join(dir, `${helper}-tmux`);
    mkdirSync(home); mkdirSync(tmux);
    const settings = { FTOWN_PEER_LAN_PORT: '0', FTOWN_WORKSPACE_ENROLLMENT_PORT: '0', FTOWN_WORKSPACE_NATIVE_PORT: '0' };
    const run = (...args: string[]) => {
      const command = [process.execPath, ...args];
      const stdio: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe'];
      return helper === 'shell'
        ? spawn('bash', shellIsolated(home, tmux, ['env', ...Object.entries(settings).map(pair => pair.join('=')), ...command]), { env: inherited, stdio })
        : spawn(command[0], args, { cwd: home, stdio,
          env: isolatedEnv(home, { FTOWN_DATA_DIR: join(home, '.ftown/data'), TMUX_TMPDIR: tmux, ...settings }, inherited) });
    };

    const setup = run(cli, 'setup');
    let output = '';
    for (const stream of [setup.stdout, setup.stderr]) stream.on('data', chunk => { output += chunk; });
    assert.equal((await once(setup, 'close'))[0], 0, output);
    assert.ok(existsSync(join(home, '.claude/settings.json')), 'setup must install into the scratch HOME');
    assert.ok(existsSync(join(home, '.codex/hooks.json')), 'setup must install into the scratch HOME');

    const child = run(join(bridge, 'dist/index.js'), '--local', '--api-url', 'http://127.0.0.1');
    const closed = once(child, 'close');
    t.after(async () => { child.kill('SIGKILL'); await closed; });
    output = '';
    await new Promise<void>((resolve, reject) => {
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
        output += chunk;
        if (output.includes('Ready and listening for commands')) resolve();
      });
      void closed.then(() => reject(new Error(`bridge exited before readiness:\n${output}`)));
    });
    // The bridge is the process itself in both helpers, so this signal reaches it.
    child.kill('SIGTERM');
    await closed;
    assert.deepEqual(changedMarkedConfig(join(dir, helper)), []);
  });
});
