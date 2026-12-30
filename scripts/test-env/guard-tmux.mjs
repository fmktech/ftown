// In a test process: no call of tmux may reach the server of the person, which holds all agents. tmux takes its default place without a word
// when TMUX_TMPDIR is missing in the environment of the call, or names a folder that is not there. So such a call is refused before it starts.
// Not seen here: exec and `sh -c "tmux …"`, node-pty, and what another program calls. These rely on TMUX_TMPDIR of the test process.
import childProcess from 'node:child_process';
import { realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';

const DEFAULT = realpathSync('/tmp');
const place = folder => { try { return realpathSync(folder); } catch { return undefined; } };

/** The socket given with -S, among the options before the command. */
function socketOf(args) {
  for (let at = 0; args[at]?.startsWith('-'); at++) {
    if (args[at].startsWith('-S')) return args[at].slice(2) || args[at + 1] || '';
    if (/^-[cfLT]$/.test(args[at])) at++;
  }
}

/** Whether these arguments and this environment can lead to the default place. */
export function reachesRealTmux(args, env) {
  if (args.length === 1 && args[0] === '-V') return false;
  const socket = socketOf(args);
  // <folder>/tmux-<uid>/<name>; a socket elsewhere is one of the test's own.
  if (socket !== undefined) return place(dirname(dirname(socket))) === DEFAULT && /^tmux-\d+$/.test(basename(dirname(socket)));
  const folder = env.TMUX_TMPDIR && place(env.TMUX_TMPDIR);
  return !folder || folder === DEFAULT;
}

function check(file, rest) {
  if (basename(String(file)) !== 'tmux') return;
  const args = Array.isArray(rest[0]) ? rest[0] : [], options = rest.find(value => value && typeof value === 'object' && !Array.isArray(value));
  if (reachesRealTmux(args, options?.env ?? process.env)) throw new Error(`This test would reach the real tmux server: tmux ${args.slice(0, 3).join(' ')} …. Give the call a TMUX_TMPDIR of the test in its env.`);
}

/** Puts the check before every way to start a program that ftown uses. */
export function guardTmux() {
  if (process.platform === 'win32') return;
  for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
    const real = childProcess[name], guarded = Object.assign(function (file, ...rest) { check(file, rest); return real.call(this, file, ...rest); }, real);
    // Without this promisify(execFile) would give only the output and not { stdout, stderr }. Its promise has the program on it as `child`, so it is
    // passed on as it is: an async function would make another one.
    const promised = real[promisify.custom];
    if (promised) Object.defineProperty(guarded, promisify.custom, { value: (file, ...rest) => { try { check(file, rest); } catch (error) { return Promise.reject(error); } return promised(file, ...rest); } });
    childProcess[name] = guarded;
  }
  // `import { execFile }` would keep the old one otherwise.
  syncBuiltinESMExports();
}
