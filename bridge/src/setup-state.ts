import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync, unlinkSync, rmdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { REQUIRED_SETUP_ASSETS, RUNTIME_INVENTORY_FILE, parseRuntimeInventory } from './installation-manifest.js';
export { REQUIRED_SETUP_ASSETS } from './installation-manifest.js';
import { opencodeSkillsDir } from './install-ftown-skill.js';
import { homedir } from './home.js';
import { runtimeFolder, wholeVersion } from './runtime-folders.js';
import { join, relative } from 'node:path';

export interface SetupState { schema: 1; packageVersion?: string; completedMigrations: string[]; /** Begun and not finished. */ startedMigrations?: string[] }
export function setupStatePath(home = homedir()): string { return join(home, '.ftown', 'setup-state.json'); }

export function readSetupState(home = homedir()): SetupState {
  try {
    const value = JSON.parse(readFileSync(setupStatePath(home), 'utf8')) as Partial<SetupState>;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1 || !Array.isArray(value.completedMigrations) || !value.completedMigrations.every((id) => typeof id === 'string')) return { schema: 1, completedMigrations: [] };
    return { schema: 1, ...(typeof value.packageVersion === 'string' ? { packageVersion: value.packageVersion } : {}), completedMigrations: value.completedMigrations,
      ...(Array.isArray(value.startedMigrations) && value.startedMigrations.length ? { startedMigrations: value.startedMigrations.map(String) } : {}) };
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
  const { startedMigrations, ...rest } = state;
  writeFileSync(temporary, JSON.stringify(startedMigrations?.length ? state : rest, null, 2) + '\n', { mode: 0o600, flush: true });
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

/** Migrations of this version, in the order of setup-migrations.ts. Kept here because a start compares them without loading what they do. */
export const SETUP_MIGRATION_IDS = ['legacy-cwd-data-v1', 'retired-factory-loop-assets-v1', 'retired-ticket-workflow-assets-v1', 'retired-split-skills-v1'] as const;

/** Every file of exactly this version is installed. They are looked for, not compared. */
function setupFilesComplete(version: string, home: string): boolean {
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
  return !missing && ftownOpencodeSkillLinked(home);
}

/**
 * What to tell the user when only the number in the setup record is another one, or null. The files are complete and of this
 * version, every migration of it is done and there is no other one: a migration that this version does not know is the sign that
 * a newer one changed something here, which this one may not be able to read.
 */
export function setupNotice(version: string, home = homedir()): string | null {
  const { packageVersion } = readSetupState(home);
  if (packageVersion === version || !migrationsFit(home) || !setupFilesComplete(version, home)) return null;
  return `${packageVersion ? `The setup record of ftown names version ${packageVersion}, but` : 'The last setup of ftown did not finish, but'} ${version} is installed, complete and running.${packageVersion && isNewer(packageVersion, version) ? ` Until the record is corrected, an update to version ${packageVersion} or an older one is refused.` : ''} Run: ${setupHint(version)}`;
}

/** Every migration of this version is done, and none that it does not know was done or begun. */
function migrationsFit(home: string): boolean {
  const { completedMigrations, startedMigrations = [] } = readSetupState(home), known: readonly string[] = SETUP_MIGRATION_IDS;
  return known.every(id => completedMigrations.includes(id)) && [...completedMigrations, ...startedMigrations].every(id => known.includes(id));
}

/**
 * For starting a bridge: none at all is the worst outcome. So it starts when its own files are whole and the data fits, also when the
 * number differs or something beside them is missing: a launcher, a hook, a link of the skill. Returns the notice.
 */
export function assertSetupStartable(version: string, home = homedir()): string | null {
  const notice = setupNotice(version, home);
  if (notice !== null) return notice;
  try { assertSetupReady(version, home); return null; }
  catch (error) {
    if (!migrationsFit(home) || wholeVersion(runtimeFolder('cli', home)) !== version) throw error;
    return partsNotice(version, home);
  }
}
/** What a running bridge tells: only what is quick to look up. */
export const runningNotice = (version: string, home = homedir()): string | null => setupNotice(version, home) ?? partsNotice(version, home);
function partsNotice(version: string, home: string): string | null {
  const there = (asset: string) => { try { return lstatSync(join(home, '.ftown', asset)).isFile(); } catch { return false; } };
  if (REQUIRED_SETUP_ASSETS.filter(asset => !asset.startsWith('cli/')).every(there) && ftownOpencodeSkillLinked(home)) return null;
  return `Parts of ftown beside the bridge are missing, such as hooks, launchers or its skill. ${version} is running all the same. Run: ${setupHint(version)}${readSetupState(home).packageVersion === version ? ' --repair' : ''}`;
}

export function assertSetupReady(version: string, home = homedir()): void {
  const state = readSetupState(home);
  if (state.packageVersion !== version || !setupFilesComplete(version, home)) {
    const repair = state.packageVersion === version ? ' --repair' : '';
    throw new Error(`FTown setup is missing, incomplete or outdated. Run: ${setupHint(version)}${repair}`);
  }
}

const isNewer = (version: string, than: string): boolean => version.localeCompare(than, undefined, { numeric: true }) > 0;

/**
 * Whether the setup of `target` would refuse here, asked before the running bridge ends for that version: afterwards none might be
 * able to start. It names the command that corrects this, or is null. Setup asks the same with assertSetupVersion.
 */
export function setupRefusal(target: string, running: string, home = homedir()): string | null {
  let installed: unknown;
  try { installed = (JSON.parse(readFileSync(join(home, '.ftown', 'cli', 'package.json'), 'utf8')) as { version?: unknown }).version; } catch { /* Setup goes by the record then. */ }
  const recorded = readSetupState(home).packageVersion;
  const newest = [recorded, typeof installed === 'string' ? installed : undefined].reduce((a, b) => a && b ? isNewer(b, a) ? b : a : a ?? b, undefined);
  if (!newest || !isNewer(newest, target)) {
    if (recorded !== target) return null;
    // With its own number in the record, a setup changes nothing: it only looks whether everything is there.
    try { assertSetupReady(target, home); return null; } catch { /* It would refuse. */ }
  }
  return setupNotice(running, home) ? setupHint(running) : `${setupHint(newest ?? target)} --repair`;
}

/** Reject stale npm-cache setup rather than overwrite a newer installed runtime. */
export function assertSetupVersion(version: string, installed: string | undefined): void {
  if (installed && isNewer(installed, version)) {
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
