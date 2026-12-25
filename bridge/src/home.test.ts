import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir as systemHome, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { homedir, homeOf, refuseRealHome } from './home.js';
import { writeSetupState } from './setup-state.js';

const account = userInfo().homedir, source = fileURLToPath(new URL('.', import.meta.url));
const withEnv = (values: NodeJS.ProcessEnv, run: () => void) => {
  const before = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  Object.assign(process.env, values);
  try { run(); } finally { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
};

test('a test gets no path in the real home folder, from no function that asks for it', () => {
  assert.equal(homedir(), systemHome());
  assert.notEqual(homedir(), account);
  withEnv({ HOME: account }, () => {
    // The state of the setup and the tmux settings were each written there by a test once.
    for (const use of [homedir, () => writeSetupState({ schema: 1, completedMigrations: [] }), () => homeOf(process.env), () => homeOf({ HOME: `${account}/` })]) assert.throws(use, /must not use the real home folder/);
  });
});

test('a configuration folder in the real home is refused as well; the repository and temporary folders are not', () => {
  for (const [name, value] of [['CLAUDE_CONFIG_DIR', '.claude-other'], ['FTOWN_DATA_DIR', '.ftown/data'], ['XDG_CONFIG_HOME', '.config'], ['CODEX_HOME', 'Library/x']]) {
    withEnv({ [name]: join(account, value) }, () => assert.throws(homedir, new RegExp(`real folder in ${name}`)));
  }
  refuseRealHome(tmpdir(), { CLAUDE_CONFIG_DIR: join(tmpdir(), 'x'), FTOWN_REPO: join(account, 'projects/ftown'), EDITOR: join(account, '.local/bin/x') });
});

for (const how of ['--test', 'without --test']) test(`one test file started with the real home stops before it writes, and so do its child processes: ${how}`, t => {
  // Another account's home cannot be had here, so this one stands for it: the file replaces the answer of the system.
  const dir = mkdtempSync(join(tmpdir(), 'ftown-home-test-')), home = join(dir, 'home');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, 'account.mjs'), file = join(dir, 'one.test.ts'), child = join(dir, 'child.ts');
  writeFileSync(preload, `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; import { mkdirSync } from 'node:fs';
    mkdirSync(${JSON.stringify(home)}, { recursive: true }); const info = os.userInfo(); os.userInfo = () => ({ ...info, homedir: ${JSON.stringify(home)} }); syncBuiltinESMExports();`);
  const setup = JSON.stringify(join(source, 'setup-state.ts'));
  const attempt = `import { writeSetupState } from ${setup}; try { writeSetupState({ schema: 1, completedMigrations: [] }); console.log('WROTE'); } catch (error) { console.log('REFUSED ' + error.message); }`;
  writeFileSync(child, attempt);
  writeFileSync(file, `${attempt}
    import { spawnSync } from 'node:child_process'; console.log(spawnSync(process.execPath, [...process.execArgv.filter(value => !value.startsWith('--test')), ${JSON.stringify(child)}], { encoding: 'utf8' }).stdout);`);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  const { stdout, stderr } = spawnSync(process.execPath, ['--import', preload, '--import', import.meta.resolve('tsx'), ...(how === '--test' ? ['--test'] : []), file], { env, encoding: 'utf8' });
  assert.equal(stdout.match(/REFUSED A test must not use the real home folder/g)?.length, 2, stdout + stderr);
  assert.doesNotMatch(stdout, /WROTE/);
  assert.equal(existsSync(join(home, '.ftown')), false);
});

test('the standalone client starts: bundled into one CommonJS file there is no import.meta.url, and it never counts as a test', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-home-bundle-')), file = join(dir, 'client.cjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // As scripts/release/build-native-client.mjs does it, with the whole client: any module of it may ask while it loads.
  await build({ stdin: { contents: "import './workspace/native-client-cli.ts'; import { homedir } from './home.ts'; console.log(homedir());", sourcefile: 'entry.ts', resolveDir: source },
    bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile: file, logLevel: 'silent' });
  const { stdout, stderr, status } = spawnSync(process.execPath, [file], { env: { HOME: account, NODE_TEST_CONTEXT: 'child-v8', FTOWN_IN_TEST: '1' }, encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), account);
});

test('only home.ts asks the system for the home folder', () => {
  // Compared or handed on, never made into a path that is written.
  const allowed = new Map([['update-release.ts', 2], ['native-mail.ts', 1], ['update-handoff.ts', 1], ['hook-adapters.ts', 2]]);
  const found = readdirSync(source, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'home.ts').flatMap(name => {
    const text = readFileSync(join(source, name), 'utf8').replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, '');
    const imports = /import[^;]*\bhomedir\b[^;]*from 'node:os'|\bos\.homedir\b|userInfo\(\)\.homedir/.test(text) ? [`${name}: homedir of the system`] : [];
    const reads = text.match(/\benv\??\.HOME\b(?!\?\.trim)/g)?.length ?? 0;
    return [...imports, ...(reads > (allowed.get(name) ?? 0) ? [`${name}: ${reads} times env.HOME`] : [])];
  });
  assert.deepEqual(found, [], 'use homedir() or homeOf() of home.ts');
});

test('the isolation of npm test keeps what is meant for the tests, and nothing else of ftown', () => {
  const { stdout } = spawnSync(process.execPath, ['--import', new URL('../../scripts/test-env/isolate-process.mjs', import.meta.url).href, '-e', 'console.log(JSON.stringify([process.env.FTOWN_TEST_CENTRIFUGO_BIN, process.env.FTOWN_DATA_DIR ?? null]))'],
    { env: { ...process.env, FTOWN_TEST_CENTRIFUGO_BIN: '/bin/centrifugo', FTOWN_DATA_DIR: '/data' }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(stdout), ['/bin/centrifugo', null]);
});
