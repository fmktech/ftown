import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { homedir } from './home.js';
import { dirname, join } from 'node:path';

export const CLAUDE_MOD_FILES = ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.js'] as const;

export function installClaudeMod(bundledPath: string, home = homedir()): string {
  const destination = join(home, '.ftown', 'claude-plugin');
  for (const relative of CLAUDE_MOD_FILES) {
    const target = join(destination, relative);
    for (const directory of [join(home, '.ftown'), destination, dirname(target)]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (lstatSync(directory).isSymbolicLink()) throw new Error(`Setup refuses symlink directory: ${directory}`);
    }
    if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`Setup refuses symlink asset: ${target}`);
    copyFileSync(join(bundledPath, relative), target);
    chmodSync(target, 0o600);
  }
  return destination;
}

export function supportsClaudeMods(version: string): boolean {
  const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\s|$)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 287)));
}

type LaunchOptions = { home?: string; probeVersion?: () => string; now?: () => number };

/** Create an independent cache around the default compatibility probe. */
export function createClaudeModLaunchPath(defaultProbe: () => string): (options?: LaunchOptions) => string | undefined {
  let cached: { key: string; expires: number; compatible: boolean } | undefined;
  return (options: LaunchOptions = {}): string | undefined => {
    const home = options.home ?? homedir();
    const destination = join(home, '.ftown', 'claude-plugin');
    if (!CLAUDE_MOD_FILES.every((file) => existsSync(join(destination, file)))) return undefined;
    const key = `${home}\0${process.env.PATH ?? ''}`;
    const now = options.now?.() ?? performance.now();
    let compatible: boolean;
    if (!options.probeVersion && cached?.key === key && now < cached.expires) compatible = cached.compatible;
    else {
      try {
        compatible = supportsClaudeMods((options.probeVersion ?? defaultProbe)());
      } catch { compatible = false; }
      if (!options.probeVersion) cached = { key, expires: now + 60_000, compatible };
    }
    return compatible ? destination : undefined;
  };
}

/**
 * How long `claude --version` may take before a launch goes on without the Mod. A test that starts a real executable sets
 * 0 (no limit): how long its first start takes depends on the machine's load.
 */
export const claudeModProbe = { timeoutMs: 1500 };

export const readClaudeVersion = (): string => execFileSync('claude', ['--version'], {
  encoding: 'utf8', timeout: claudeModProbe.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8192,
  stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
});

/** Read-only, bounded compatibility probe; a missing/old CLI retains classic hooks. */
export const claudeModLaunchPath = createClaudeModLaunchPath(readClaudeVersion);
