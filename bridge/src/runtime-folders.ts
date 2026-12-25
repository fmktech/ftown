import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from './home.js';
import { CLI_RUNTIME_MODULES, RUNTIME_DIRECTORIES, RUNTIME_INVENTORY_FILE } from './installation-manifest.js';

/**
 * The folders of the installed version, all beside each other in ~/.ftown, so that one becomes the other by its name only:
 * `cli` is the installed one, `next` is being filled by a setup, `previous` is the one a setup has just replaced, until that setup
 * is done, `saved` is the one an update can go back to, and `failed` is one that was put aside.
 */
export type RuntimeFolder = 'cli' | 'next' | 'previous' | 'saved' | 'failed';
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

/**
 * An exchange that was interrupted: `cli` is missing or not whole, and beside it is a version that is. That one becomes `cli`.
 * Returns its version. The caller has the setup lock.
 */
export function finishExchange(home = homedir()): string | null {
  const cli = runtimeFolder('cli', home);
  const found = unfinishedExchange(home);
  if (!found) return null;
  if (statOf(cli)) { clearFolder(runtimeFolder('failed', home)); renameSync(cli, runtimeFolder('failed', home)); }
  renameSync(found.path, cli);
  return found.version;
}
export function unfinishedExchange(home = homedir()): { path: string; version: string } | null {
  if (wholeVersion(runtimeFolder('cli', home)) !== null) return null;
  for (const folder of FALLBACK_FOLDERS) {
    const path = runtimeFolder(folder, home), version = wholeVersion(path);
    if (version !== null) return { path, version };
  }
  return null;
}

/** `next` becomes `cli`. False when `cli` cannot be renamed, because it is a disk of its own: then nothing has changed. */
export function exchangeRuntime(home = homedir(), checkpoint: (step: 'away' | 'there') => void = () => {}): boolean {
  const [cli, next, previous, failed] = (['cli', 'next', 'previous', 'failed'] as const).map(folder => runtimeFolder(folder, home));
  if (statOf(cli)) {
    // One that is still there is from a setup that did not end well: it is the last one known to work, and `cli` is not.
    const keep = wholeVersion(previous) !== null, to = keep ? failed : previous;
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
  const next = runtimeFolder('next', home);
  clearFolder(next);
  mkdirSync(next, { mode: 0o700 });
  return next;
}

/** The folder that this program was started from. */
function ownFolder(): string | null {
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
    const [{ assertUpdateReservationAllowed }, { acquireSetupLock }] = await Promise.all([import('./update-handoff.js'), import('./setup-state.js')]);
    assertUpdateReservationAllowed(home);
    const release = acquireSetupLock(home);
    try { finished = finishExchange(home) !== null; } finally { release(); }
    if (finished) console.warn('ftown: an interrupted setup was undone; the version from before it is installed.');
  }
  const entry = join(runtimeFolder('cli', home), ENTRY);
  return at >= 0 && (finished || at > 0) && existsSync(entry) ? entry : null;
}
