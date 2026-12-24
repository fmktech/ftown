import { execFile } from 'node:child_process';
import { platform as osPlatform } from 'node:os';
import { detectWsl2 } from './wsl2.js';

const RECHECK_MS = 60_000;
const TOOL_TIMEOUT_MS = 2_000;

/** Runs a clipboard tool. A tool that is still waiting at the limit has reached a display, so that is not an error. */
export type RunTool = (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number | 'ENOENT'; stderr: string }>;

const runTool: RunTool = (file, args, env) => new Promise(resolve => {
  execFile(file, args, { env, timeout: TOOL_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (error, _stdout, stderr) => {
    const code = error?.code as number | string | undefined;
    resolve({ code: typeof code === 'number' ? code : code === 'ENOENT' || code === 'EACCES' ? 'ENOENT' : 0, stderr });
  });
});

/** The tools programs use to read a Linux clipboard. Listing formats does not transfer the contents. */
const LINUX_TOOLS = [
  { display: 'WAYLAND_DISPLAY', file: 'wl-paste', args: ['--list-types'], unreachable: /failed to connect|compositor/i },
  { display: 'DISPLAY', file: 'xclip', args: ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], unreachable: /can't open display/i },
] as const;

/** Whether programs in this bridge's sessions can read a clipboard on this computer. */
export function hostClipboard(options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; run?: RunTool; wsl?: () => boolean; now?: () => number } = {}): () => Promise<boolean> {
  const { platform = osPlatform(), env = process.env, run = runTool, wsl = detectWsl2, now = Date.now } = options;
  if (platform !== 'linux' || wsl()) return async () => true;
  let checkedAt = -Infinity;
  let answer: Promise<boolean> | undefined;
  const check = async () => {
    for (const tool of LINUX_TOOLS) {
      if (!env[tool.display]) continue;
      const { code, stderr } = await run(tool.file, [...tool.args], env);
      if (code !== 'ENOENT' && !(code !== 0 && tool.unreachable.test(stderr))) return true;
    }
    return false;
  };
  return () => {
    if (answer && now() - checkedAt < RECHECK_MS) return answer;
    checkedAt = now();
    const next = check().catch(() => false);
    // Only the first answer is worth waiting for. Later ones replace it when they are there, so a hanging tool delays no one.
    if (!answer) return answer = next;
    void next.then(() => { answer = next; });
    return answer;
  };
}
