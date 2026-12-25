import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync, unlinkSync, rmdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { REQUIRED_SETUP_ASSETS, RUNTIME_INVENTORY_FILE, parseRuntimeInventory } from './installation-manifest.js';
export { REQUIRED_SETUP_ASSETS } from './installation-manifest.js';
import { opencodeSkillsDir } from './install-ftown-skill.js';
import { homedir } from './home.js';
import { join, relative } from 'node:path';

export interface SetupState { schema: 1; packageVersion?: string; completedMigrations: string[] }
export function setupStatePath(home = homedir()): string { return join(home, '.ftown', 'setup-state.json'); }

export function readSetupState(home = homedir()): SetupState {
  try {
    const value = JSON.parse(readFileSync(setupStatePath(home), 'utf8')) as Partial<SetupState>;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1 || !Array.isArray(value.completedMigrations) || !value.completedMigrations.every((id) => typeof id === 'string')) return { schema: 1, completedMigrations: [] };
    return { schema: 1, ...(typeof value.packageVersion === 'string' ? { packageVersion: value.packageVersion } : {}), completedMigrations: value.completedMigrations };
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return { schema: 1, completedMigrations: [] };
    throw error;
  }
}

export function writeSetupState(state: SetupState, home = homedir()): void {
  const dir = join(home, '.ftown');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) throw new Error('Setup directory must be a real directory');
  const path = setupStatePath(home);
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Setup state must not be a symlink');
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}

export function setupHint(version: string): string {
  return `npx ftown@${version} setup`;
}

/** True when ~/.config/opencode/skills/ftown (or the env override) is the canonical skill link. */
function ftownOpencodeSkillLinked(home: string): boolean {
  const skillsDir = opencodeSkillsDir(home, process.env);
  const linkPath = join(skillsDir, 'ftown');
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    return readlinkSync(linkPath) === relative(skillsDir, join(home, '.ftown', 'skills', 'ftown'));
  } catch {
    return false;
  }
}

export function assertSetupReady(version: string, home = homedir()): void {
  const state = readSetupState(home);
  let inventoryFiles: string[] = [];
  let validInventory = false;
  try {
    const root = lstatSync(join(home, '.ftown'));
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Setup directory must be real');
    const inventory = parseRuntimeInventory(JSON.parse(readFileSync(join(home, '.ftown', 'cli', RUNTIME_INVENTORY_FILE), 'utf8')));
    validInventory = inventory.packageVersion === version;
    inventoryFiles = inventory.files.map((file) => `cli/${file}`);
  } catch { /* Missing/invalid inventory requires explicit setup or repair. */ }
  const directories = new Set<string>();
  const missing = !validInventory || [...REQUIRED_SETUP_ASSETS, ...inventoryFiles].some((asset) => {
    const parts = asset.split('/'); let parent = join(home, '.ftown');
    try {
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        if (!directories.has(parent)) {
          const stat = lstatSync(parent);
          if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
          directories.add(parent);
        }
      }
    } catch { return true; }
    try { return !lstatSync(join(home, '.ftown', asset)).isFile(); } catch { return true; }
  });
  if (state.packageVersion !== version || missing || !ftownOpencodeSkillLinked(home)) {
    const repair = state.packageVersion === version ? ' --repair' : '';
    throw new Error(`FTown setup is missing, incomplete or outdated. Run: ${setupHint(version)}${repair}`);
  }
}

/** Reject stale npm-cache setup rather than overwrite a newer installed runtime. */
export function assertSetupVersion(version: string, installed: string | undefined): void {
  if (installed && installed.localeCompare(version, undefined, { numeric: true }) > 0) {
    throw new Error(`Installed FTown ${installed} is newer than ${version}. Run matching setup: ${setupHint(installed)} --repair`);
  }
}

/** Atomic nonempty-directory lock. Reclaim only an exact provably dead owner. */
export function acquireSetupLock(home = homedir()): () => void {
  const parent = join(home, '.ftown'); mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (lstatSync(parent).isSymbolicLink()) throw new Error('Setup directory must be real');
  const token = randomBytes(12).toString('hex');
  const owner = `owner-${process.pid}-${token}.json`;
  const candidate = join(parent, `.setup-pending-${process.pid}-${token}`);
  const lock = join(parent, 'setup.lock');
  mkdirSync(candidate, { mode: 0o700 });
  writeFileSync(join(candidate, owner), JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { renameSync(candidate, lock); acquired = true; break; }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        const stat = lstatSync(lock);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Setup lock has an unknown owner; preserved');
        const entries = readdirSync(lock);
        if (entries.length === 0) continue; // owner is releasing; never recursively remove a lock
        const match = entries.length === 1 ? /^owner-(\d+)-([a-f0-9]+)\.json$/.exec(entries[0]) : null;
        if (!match) throw new Error('Setup lock has an unknown owner; preserved');
        const marker = join(lock, entries[0]);
        let recorded: { pid?: number; token?: string };
        try {
          if (!lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink()) throw new Error('unknown marker');
          recorded = JSON.parse(readFileSync(marker, 'utf8')) as { pid?: number; token?: string };
        } catch { throw new Error('Setup lock has an unknown owner; preserved'); }
        const pid = Number(match[1]);
        if (!recorded || recorded.pid !== pid || recorded.token !== match[2]) throw new Error('Setup lock has an unknown owner; preserved');
        let dead = false;
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); }
          catch (probe) { dead = (probe as NodeJS.ErrnoException).code === 'ESRCH'; }
        }
        if (!dead) throw new Error(`Another ftown setup owns the lock (pid ${pid}); retry after it finishes`);
        // An active successor uses a different owner filename. Removing this exact
        // dead marker and rmdir of an empty dir cannot displace a successor.
        try { unlinkSync(join(lock, entries[0])); } catch (unlinkError) { if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError; }
        try { rmdirSync(lock); } catch (removeError) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((removeError as NodeJS.ErrnoException).code ?? '')) throw removeError; }
      }
    }
    if (!acquired) throw new Error('Setup lock changed; retry after the other setup finishes');
    return () => {
      try { unlinkSync(join(lock, owner)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try { rmdirSync(lock); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    };
  } finally { if (!acquired) rmSync(candidate, { recursive: true, force: true }); }
}
