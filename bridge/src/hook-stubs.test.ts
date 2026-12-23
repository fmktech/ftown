// Executables shared by the hook script tests.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root: string | undefined;
const ready = new Map<string, string>();

/**
 * Writes an executable once per test process and runs it once before any test uses it. macOS checks a new executable on
 * its first run, one file at a time for the whole machine: with many new scripts that run waits several seconds, longer
 * than the hook adapters let the inbox CLI take. Later runs of the same file do not wait.
 */
export function sharedExecutable(name: string, body: string, probe: string[] = []): string {
  const existing = ready.get(name);
  if (existing) return existing;
  if (!root) {
    const created = root = mkdtempSync(join(tmpdir(), 'ftown-hook-stubs-'));
    process.once('exit', () => rmSync(created, { recursive: true, force: true }));
  }
  const dir = join(root, name);
  mkdirSync(dir);
  const path = join(dir, name);
  writeFileSync(path, body, { mode: 0o755 });
  const { error } = spawnSync(path, probe, { stdio: 'ignore' });
  if (error) throw error;
  ready.set(name, path);
  return path;
}

/**
 * Installs a stubbed `ftown security proxy` as `ftown` in `bin`. It records the request from stdin in
 * $FTOWN_TEST_PROXY_REQUEST and answers with the contents of $FTOWN_TEST_PROXY_RESPONSE.
 */
export function installProxyStub(bin: string): void {
  symlinkSync(sharedExecutable('ftown', [
    '#!/bin/sh',
    '[ "$1" = security ] && [ "$2" = proxy ] || exit 1',
    '/bin/cat > "$FTOWN_TEST_PROXY_REQUEST"',
    '/bin/cat "$FTOWN_TEST_PROXY_RESPONSE"',
    '',
  ].join('\n')), join(bin, 'ftown'));
}

/** Stand-in for the installed `ftown-harness`: runs the hook entry point from source through tsx. */
export function hookHarness(hookCli: string, tsxLoader: string): string {
  const entry = `import { runHookCli } from ${JSON.stringify(hookCli)}; process.exit(await runHookCli(process.argv.slice(1)));`;
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return sharedExecutable('ftown-harness', [
    '#!/bin/bash',
    '# Answer the wrapper capability probe without paying tsx startup twice.',
    'if [ "${1:-}" = hook ] && [ "${2:-}" = "--help" ]; then echo "hook help"; exit 0; fi',
    'shift',
    `exec ${quote(process.execPath)} --import ${quote(tsxLoader)} --input-type=module --eval ${quote(entry)} -- "$@"`,
    '',
  ].join('\n'), ['hook', '--help']);
}
