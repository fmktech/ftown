import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runFtown, usage } from './ftown-cli.js';
import { secureFixture } from './security/bridge/fixtures.test.js';

async function capture(run: () => Promise<unknown>): Promise<string> {
  let text = ''; const originalOut = process.stdout.write; const originalError = process.stderr.write;
  const write = ((chunk: string | Uint8Array) => { text += chunk.toString(); return true; }) as typeof process.stdout.write;
  process.stdout.write = write; process.stderr.write = write;
  try { await run(); return text; } finally { process.stdout.write = originalOut; process.stderr.write = originalError; }
}

describe('in-process canonical commands', () => {
  it('discovers setup and groups, rejecting the retired workflow route', async () => {
    assert.match(usage(), /setup\|start\|stop\|restart\|sessions\|harness\|env/);
    assert.doesNotMatch(usage(), /workflows/);
    let code: number | undefined;
    await capture(async () => { code = await runFtown(['workflows']); });
    assert.equal(code, 1);
  });
  it('routes canonical start through the read-only readiness gate before bridge loading', async () => {
    const previous = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), 'ftown-start-unready-'));
    process.env.HOME = home;
    try {
      for (const argv of [[], ['--local'], ['start', '--solo']]) {
        await assert.rejects(runFtown(argv), /npx ftown@[\d.]+ setup/);
      }
      assert.equal(existsSync(join(home, '.ftown')), false);
    } finally {
      if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('forwards default/root flags and explicit start to the same start route unchanged', async () => {
    const calls: string[][] = [];
    const start = async (argv: string[]) => { calls.push(argv); return 7; };
    assert.equal(await runFtown([], start), 7);
    const rootOptions = ['--local', '--api-url', 'http://127.0.0.1', '--port', '8040'];
    assert.equal(await runFtown(rootOptions, start), 7);
    assert.equal(await runFtown(['--solo'], start), 7);
    assert.equal(await runFtown(['start', ...rootOptions], start), 7);
    assert.deepEqual(calls, [[], rootOptions, ['--solo'], rootOptions]);
  });
  it('keeps explicit help read-only and unknown positional commands out of startup', async () => {
    let started = false;
    const start = async () => { started = true; throw new Error('must not start'); };
    const previous = process.env.HOME; const home = mkdtempSync(join(tmpdir(), 'ftown-root-help-'));
    process.env.HOME = home;
    try {
      const text = await capture(async () => {
        for (const help of ['--help', '-h', 'help']) assert.equal(await runFtown([help], start), 0);
        assert.equal(await runFtown(['not-a-command'], start), 1);
      });
      assert.match(text, /With no subcommand, start the bridge/);
      assert.match(text, /Unknown subcommand "not-a-command"/);
      assert.equal(started, false); assert.equal(existsSync(join(home, '.ftown')), false);
    } finally {
      if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('directs a legacy discussion notification reply to its thread without mailing a similarly named session', async t => {
    const home = mkdtempSync(join(tmpdir(), 'ftown-discussion-reply-'));
    const sessions = [{ id: 'worker', name: 'project-discussion helper' }];
    const recipients: string[] = [];
    const secure = await secureFixture(home, async url => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/sessions') return Response.json({ sessions });
      recipients.push(path);
      return Response.json({ id: 'mail-id' });
    });
    const previousDir = process.env.FTOWN_DATA_DIR;
    const previousFetch = globalThis.fetch;
    t.after(async () => {
      globalThis.fetch = previousFetch;
      if (previousDir === undefined) delete process.env.FTOWN_DATA_DIR; else process.env.FTOWN_DATA_DIR = previousDir;
      await secure.security.close();
      rmSync(home, { recursive: true, force: true });
    });
    writeFileSync(join(home, 'bridge.json'), JSON.stringify(secure.pointer));
    process.env.FTOWN_DATA_DIR = home;
    globalThis.fetch = secure.fetch;
    const thread = 'fa944e05-796c-45de-b121-34312db94b79';
    const args = ['harness', 'mail', 'send', 'project-discussion', 'Hello!', '--thread', thread];
    const hint = await capture(async () => { assert.equal(await runFtown(args), 1); });
    assert.ok(hint.includes('ftown discuss reply ' + thread));
    assert.deepEqual(recipients, []);
    sessions[0].name = 'project-discussion';
    await capture(async () => { assert.equal(await runFtown(args), 0); });
    assert.deepEqual(recipients, ['/api/sessions/worker/inbox']);
  });
  it('routes quota to the quota CLI with its own help and usage exit codes', async () => {
    assert.match(usage(), /setup\|start\|stop\|restart\|sessions\|harness\|env\|accounts\|security\|quota/);
    assert.match(usage(), /quota {6}Subscription quota left, routing advice and model lists per harness \(--json for agents\)/);
    const text = await capture(async () => {
      assert.equal(await runFtown(['quota', '--help']), 0);
      assert.equal(await runFtown(['quota', 'bogus']), 2);
    });
    assert.match(text, /^Usage: ftown quota /m);
  });
  it('routes forward to the port forward CLI with its own help and port check', async () => {
    assert.match(usage(), /transfer\|forward\|instructions/);
    assert.match(usage(), /forward    Open a port of another bridge on this computer/);
    const text = await capture(async () => {
      assert.equal(await runFtown(['forward', '--help']), 0);
      assert.equal(await runFtown(['forward', 'x', '--bridge', 'mac-studio.local']), 2);
    });
    assert.match(text, /^Usage: ftown forward /m);
    assert.match(text, /x is not a port number \(1 to 65535\)\./);
  });
  it('runs repeated harness parsers and env help without import/exit side effects', async () => {
    const text = await capture(async () => {
      assert.equal(await runFtown(['harness', '--help']), 0);
      assert.equal(await runFtown(['harness', '--help']), 0);
      assert.equal(await runFtown(['env', '--help']), 0);
    });
    assert.equal((text.match(/Usage: ftown harness/g) ?? []).length, 2);
    assert.match(text, /Usage: ftown env/);
  });
  it('shares the callers fetch, HOME and process for session commands', async () => {
    const previous = process.env.HOME;
    const previousDataDir = process.env.FTOWN_DATA_DIR;
    const home = mkdtempSync(join(tmpdir(), 'ftown-cli-'));
    const original = globalThis.fetch;
    process.env.HOME = home;
    // An inherited data dir would resolve to the production bridge.json.
    process.env.FTOWN_DATA_DIR = join(home, '.ftown', 'data');
    try {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(join(home, '.ftown'));
      const requests: string[] = [];
      const secure = await secureFixture(join(home, '.ftown'), (async (url) => { requests.push(String(url)); return new Response('{"sessions":[]}', { status: 200 }); }) as typeof fetch);
      writeFileSync(join(home, '.ftown/bridge.json'), JSON.stringify(secure.pointer));
      globalThis.fetch = secure.fetch;
      await capture(async () => { assert.equal(await runFtown(['sessions', 'list']), 0); });
      assert.deepEqual(requests, ['http://127.0.0.1:1234/api/sessions']);
    } finally {
      globalThis.fetch = original;
      if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
      if (previousDataDir === undefined) delete process.env.FTOWN_DATA_DIR; else process.env.FTOWN_DATA_DIR = previousDataDir;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('CLI entry recognition', () => {
  it('recognizes physical, parent-symlink and npm-bin paths without running on import', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const { isCliEntry } = await import('./ftown-cli.js');
    const temporary = mkdtempSync(join(tmpdir(), 'ftown-entry-'));
    try {
      const dist = join(temporary, 'node_modules', 'ftown-bridge', 'dist');
      const bin = join(temporary, 'node_modules', '.bin');
      mkdirSync(dist, { recursive: true }); mkdirSync(bin);
      const target = join(dist, 'ftown-cli.js'); writeFileSync(target, 'export {};');
      const npmBin = join(bin, 'ftown'); symlinkSync('../ftown-bridge/dist/ftown-cli.js', npmBin);
      const parentLink = join(temporary, 'linked-dist'); symlinkSync(dist, parentLink);
      const moduleUrl = pathToFileURL(realpathSync(target)).href;
      assert.equal(isCliEntry(moduleUrl, target), true);
      assert.equal(isCliEntry(moduleUrl, npmBin), true);
      assert.equal(isCliEntry(moduleUrl, join(parentLink, 'ftown-cli.js')), true);
      assert.equal(isCliEntry('file:///different-module.js', npmBin), false);
      assert.equal(isCliEntry(moduleUrl, undefined), false);
      assert.equal(isCliEntry(moduleUrl, join(temporary, 'missing')), false);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
});
