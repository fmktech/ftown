import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from './home.js';
import { CLI_RUNTIME_MODULES, RUNTIME_DIRECTORIES, RUNTIME_INVENTORY_FILE } from './installation-manifest.js';
import { acquireSetupLock, readSetupState, SETUP_MIGRATION_IDS } from './setup-state.js';
import { assertUpdateReservationAllowed } from './update-handoff.js';

/**
 * The folders of the installed version, all beside each other in ~/.ftown, so that one becomes the other by its name only:
 * `cli` is the installed one, `next` is being filled by a setup, `previous` is the one a setup has just replaced, until that setup
 * has worked, `saved` is the one an update can go back to (`saving` until its copy is whole), and `failed` is one that was put aside
 * (`broken` while `failed` itself is needed).
 */
export type RuntimeFolder = 'cli' | 'next' | 'previous' | 'saving' | 'saved' | 'failed' | 'broken';
export const runtimeFolder = (folder: RuntimeFolder, home = homedir()): string => join(home, '.ftown', folder === 'cli' ? 'cli' : `cli-${folder}`);
/** Where to look for a whole version when `cli` is none, best first. The others were never known to work. */
export const FALLBACK_FOLDERS = ['previous', 'saved'] as const;
const ENTRY = 'dist/ftown-cli.js';

const statOf = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export const isRealDirectory = (path: string): boolean => statOf(path)?.isDirectory() === true;

/**
 * The version in this folder when every file of its own list is there, or null. The list is of the version that wrote it, which may
 * be older or newer than this code: so nothing else is expected in it than what starts a version.
 */
export function wholeVersion(folder: string): string | null {
  try {
    if (!isRealDirectory(folder)) return null;
    const { schema, packageVersion, files } = JSON.parse(readFileSync(join(folder, RUNTIME_INVENTORY_FILE), 'utf8')) as { schema?: unknown; packageVersion?: unknown; files?: unknown };
    if (schema !== 1 || typeof packageVersion !== 'string' || !Array.isArray(files) || ![ENTRY, 'package.json'].every(file => files.includes(file))) return null;
    if ((JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { version?: unknown }).version !== packageVersion) return null;
    const own = new Set<string>(CLI_RUNTIME_MODULES.map(name => `dist/${name}.js`)), directories = new Set<string>();
    for (const file of files) {
      if (typeof file !== 'string' || !file || file.includes('\\') || file.split('/').some(part => ['', '.', '..'].includes(part))) return null;
      let parent = folder;
      for (const part of file.split('/').slice(0, -1)) {
        parent = join(parent, part);
        if (!directories.has(parent)) { if (!isRealDirectory(parent)) return null; directories.add(parent); }
      }
      const stat = statOf(join(folder, file));
      // A power cut can leave the name of a file without its content.
      if (!stat?.isFile() || (own.has(file) && !stat.size)) return null;
    }
    return packageVersion;
  } catch { return null; }
}

/**
 * Empties the name of a folder: takes away what a setup puts into one, never through a link. Anything else in it is not ftown's:
 * it stays, under a name that nothing uses.
 */
export function clearFolder(path: string, log: (line: string) => void = line => console.warn(line)): void {
  const stat = statOf(path);
  if (!stat) return;
  if (stat.isDirectory()) {
    // First, so that what is left never passes for a whole version.
    for (const name of [RUNTIME_INVENTORY_FILE, 'package.json', ...RUNTIME_DIRECTORIES, 'node_modules']) rmSync(join(path, name), { recursive: true, force: true });
    try { rmdirSync(path); return; } catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }
  let kept = '', number = 0;
  do kept = `${path}-kept-${++number}`; while (statOf(kept));
  renameSync(path, kept);
  log(`ftown: ${path} had something in it that ftown did not put there. It is in ${kept} now.`);
}

/** A name that a setup or a start gives up is worth no error: the next setup tries again. */
export function clearFolderQuietly(path: string): void {
  try { clearFolder(path); } catch (error) { console.warn(`ftown: ${path} could not be removed: ${error instanceof Error ? error.message : String(error)}`); }
}

const ALL_FOLDERS: readonly RuntimeFolder[] = ['cli', 'next', 'previous', 'saved', 'failed', 'broken'];
/**
 * Whether this folder has the last whole version that can read the data here. Whatever a setup, a start or an update gives up, that
 * one never leaves the disk: without it there is no bridge.
 */
export function isLastReader(folder: RuntimeFolder, home = homedir()): boolean {
  const reads = (name: RuntimeFolder) => { const path = runtimeFolder(name, home); return wholeVersion(path) !== null && canRead(path, home); };
  return reads(folder) && !ALL_FOLDERS.some(name => name !== folder && reads(name));
}

/** Clears names that a setup or a start does not need any more. Nothing depends on it, so an error only leaves them there. */
export function tidyFolders(folders: readonly RuntimeFolder[], home = homedir()): void {
  for (const folder of folders) try {
    if (statOf(runtimeFolder(folder, home)) && !isLastReader(folder, home)) clearFolderQuietly(runtimeFolder(folder, home));
  } catch (error) { console.warn(`ftown: ${runtimeFolder(folder, home)} stays: ${error instanceof Error ? error.message : String(error)}`); }
}

/**
 * An exchange that was interrupted: `cli` is missing or not whole, and beside it is a version that is. That one becomes `cli`.
 * Returns its version. The caller has the setup lock.
 */
export function finishExchange(home = homedir()): string | null {
  const cli = runtimeFolder('cli', home);
  const found = unfinishedExchange(home);
  if (!found) return null;
  const failed = runtimeFolder('failed', home), broken = runtimeFolder('broken', home);
  // The best one can be the one that was put aside: then its name is free only after it has become `cli`.
  const aside = found.path === failed ? broken : failed;
  if (statOf(cli)) { clearFolder(aside); renameSync(cli, aside); }
  renameSync(found.path, cli);
  if (statOf(broken)) { clearFolder(failed); renameSync(broken, failed); }
  return found.version;
}
export function unfinishedExchange(home = homedir()): { path: string; version: string } | null {
  if (wholeVersion(runtimeFolder('cli', home)) !== null) return null;
  const whole = (folders: readonly RuntimeFolder[]) => folders.flatMap(folder => { const path = runtimeFolder(folder, home), version = wholeVersion(path); return version === null ? [] : [{ path, version }]; });
  const good = whole(FALLBACK_FOLDERS);
  // The others have never worked. But a version that refuses the data here is no bridge at all.
  return good.length ? [...good, ...whole(['failed', 'next'])].find(({ path }) => canRead(path, home)) ?? good[0] : null;
}
/** Whether the version in this folder knows every migration that was done or begun here, and has none of its own to do. */
export function canRead(folder: string, home = homedir()): boolean {
  let known: readonly unknown[] = SETUP_MIGRATION_IDS.slice(0, 4);
  // Lists have the migrations since the version that knew these four.
  try { const { migrations } = JSON.parse(readFileSync(join(folder, RUNTIME_INVENTORY_FILE), 'utf8')) as { migrations?: unknown }; if (Array.isArray(migrations)) known = migrations; } catch { return false; }
  const { completedMigrations, startedMigrations = [] } = readSetupState(home);
  return known.every(id => completedMigrations.includes(id as string)) && [...completedMigrations, ...startedMigrations].every(id => known.includes(id));
}

/** The installed version works, because its bridge is ready: the one before it is not needed any more, and must never come back over it. */
export function installedIsGood(version: string, home = homedir()): void {
  const previous = runtimeFolder('previous', home);
  if (!statOf(previous) || wholeVersion(runtimeFolder('cli', home)) !== version) return;
  let release: () => void;
  // A setup is exchanging these folders: a later start asks again.
  try { release = acquireSetupLock(home); } catch { return; }
  try { if (wholeVersion(runtimeFolder('cli', home)) === version) tidyFolders(['previous'], home); } finally { release(); }
}

/** `next` becomes `cli`. False when `cli` cannot be renamed, because it is a disk of its own: then nothing has changed. */
export function exchangeRuntime(home = homedir(), checkpoint: (step: 'away' | 'there') => void = () => {}): boolean {
  const [cli, next, previous, failed, broken] = (['cli', 'next', 'previous', 'failed', 'broken'] as const).map(folder => runtimeFolder(folder, home));
  if (statOf(cli)) {
    // One that is still there is the last one known to work, and `cli` is not: it would have been removed otherwise.
    const keep = wholeVersion(previous) !== null, to = !keep ? previous : isLastReader('failed', home) ? broken : failed;
    clearFolder(to);
    try { renameSync(cli, to); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      // On Windows a folder with an open file has no other name.
      if (['EBUSY', 'EXDEV'].includes(code) || (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(code))) return false;
      throw error;
    }
    checkpoint('away');
  }
  renameSync(next, cli);
  checkpoint('there');
  return true;
}

/** The empty folder that a setup fills. */
export function freshNext(home = homedir()): string {
  const next = runtimeFolder('next', home), failed = runtimeFolder('failed', home);
  if (isLastReader('next', home)) { clearFolder(failed); renameSync(next, failed); }
  clearFolder(next);
  mkdirSync(next, { mode: 0o700 });
  return next;
}

export const installedEntry = (home = homedir()): string => join(runtimeFolder('cli', home), ENTRY);
/** The folder that this program was started from. */
export function ownFolder(): string | null {
  // The standalone client is one file and has none.
  const url: string | undefined = import.meta.url;
  if (!url) return null;
  try { return realpathSync(resolve(dirname(fileURLToPath(url)), '..')); } catch { return resolve(dirname(fileURLToPath(url)), '..'); }
}

/**
 * Before a start or a setup: finishes an exchange that was interrupted, and tells whether this program has to be started again from
 * `cli`: it would load the rest of itself from a folder that has another name now, or will have.
 */
export async function entryAfterExchange(home = homedir(), own = ownFolder()): Promise<string | null> {
  const names = (['cli', 'failed', ...FALLBACK_FOLDERS] as const).map(folder => runtimeFolder(folder, home));
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  const at = own === null ? -1 : names.findIndex(path => real(path) === own);
  let finished = false;
  if (unfinishedExchange(home)) {
    assertUpdateReservationAllowed(home);
    const release = acquireSetupLock(home);
    try { finished = finishExchange(home) !== null; } finally { release(); }
    if (finished) console.warn('ftown: an interrupted setup was undone; the version from before it is installed.');
  }
  const entry = installedEntry(home);
  return at >= 0 && (finished || at > 0) && existsSync(entry) ? entry : null;
}
