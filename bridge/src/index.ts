#!/usr/bin/env node
import { executeCli, isCliEntry } from './cli-entry.js';
import { assertBridgeRuntime, nodeStatus } from './node-runtime.js';
import type * as Runtime from './bridge-runtime.js';
export type { RunBridgeDeps } from './bridge-runtime.js';

/** Keep the package entry usable by embeddings without loading PTY, SQLite or WebRTC before preflight. */
export async function runBridge(argv: string[], commandName = 'ftown-bridge', deps?: Runtime.RunBridgeDeps): Promise<number> {
  if (argv[argv.length - 1] === '--help' || argv[argv.length - 1] === '-h') {
    const runtime = nodeStatus(process.versions.node);
    if (!runtime.ok) {
      console.log(`Usage: ${commandName} [--local-only | --local | --solo] [--data-dir <path>]\n${runtime.detail}`);
      return 0;
    }
  }
  assertBridgeRuntime();
  return (await import('./bridge-runtime.js')).runBridge(argv, commandName, deps);
}

export async function finishUpdateRestartAdmission(...args: Parameters<typeof Runtime.finishUpdateRestartAdmission>): Promise<void> {
  return (await import('./bridge-runtime.js')).finishUpdateRestartAdmission(...args);
}

if (isCliEntry(import.meta.url, process.argv[1])) {
  void executeCli(() => runBridge(process.argv.slice(2)));
}
