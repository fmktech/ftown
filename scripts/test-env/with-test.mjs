// What a test starts must not outlive it, also when the test process is killed and no cleanup runs.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

/** For NODE_OPTIONS of a Node process: it, and every Node process it starts, ends itself when this test process (or `owner`) is gone. */
export const endsWithTest = (owner = process.pid) => `--import=${new URL(`./end-with-test.mjs?owner=${owner}`, import.meta.url).href}`;

/** Starts a program that is not Node. `kill()` ends it; `signal()` sends it another signal and resolves when that is done. */
export function startWithTest(command, args) {
  const child = fork(fileURLToPath(new URL('./run-with-test.mjs', import.meta.url)), [command, ...args], { execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  return Object.assign(child, { signal: async name => { const answer = once(child, 'message'); child.send(name); await answer; } });
}
