import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, renameSync, statfsSync, statSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from './home.js';
import { RUNTIME_INVENTORY_FILE } from './installation-manifest.js';
import { canRead, clearFolder, clearFolderQuietly, installedIsGood, ownFolder, runtimeFolder, wholeVersion } from './runtime-folders.js';
import { acquireSetupLock, assertSetupStartable, readSetupState, writeSetupState } from './setup-state.js';
import { assertUpdateReservationAllowed, clearAttempt, readAttempt, writeAttempt } from './update-handoff.js';
import type { PreparedRelease } from './update-runtime-contract.js';

/**
 * The way back from an update that does not work. All that takes time or space is done while the old bridge still runs: afterwards
 * going back is two renames and a start. Data is never set back.
 */

/** Why an update was not begun, for the user: the bridge has not ended. */
export class UpdateNotBegun extends Error {}

const MARGIN = 64 * 1024 * 1024;
function sizeOf(folder: string): number {
  const { files } = JSON.parse(readFileSync(join(folder, RUNTIME_INVENTORY_FILE), 'utf8')) as { files: string[] };
  return files.reduce((sum, file) => sum + lstatSync(join(folder, file)).size, 0);
}
export type Room = (path: string) => { disk: number; free: number };
export const roomAt: Room = path => { const { bavail, bsize } = statfsSync(path); return { disk: statSync(path).dev, free: bavail * bsize }; };

/** Before the download, and again before the bridge ends. `copies`: how many more versions will lie in ~/.ftown at the same time. */
function assertRoom(copies: number, cache: boolean, home: string, room: Room): void {
  const size = sizeOf(runtimeFolder('cli', home)), own = room(join(home, '.ftown')), other = room(home);
  const needs = [{ ...own, bytes: copies * size + MARGIN }, { ...other, bytes: (cache ? size : 0) + MARGIN / 4 }];
  for (const { disk, free } of needs) {
    const bytes = needs.filter(need => need.disk === disk).reduce((sum, need) => sum + need.bytes, 0);
    if (free < bytes) throw new UpdateNotBegun(`Not enough free space: the update needs ${Math.ceil(bytes / 1024 / 1024)} MB, ${Math.floor(free / 1024 / 1024)} MB are free.`);
  }
}

function assertCanGoBack(version: string, home: string): void {
  try { accessSync(process.execPath, constants.X_OK); }
  catch { throw new UpdateNotBegun(`The Node program that runs ftown is gone: ${process.execPath}. Restart ftown with the present one first.`); }
  if (wholeVersion(runtimeFolder('cli', home)) !== version) throw new UpdateNotBegun(`The installed files are not a whole ${version}, so there would be no way back. Run: npx ftown@${version} setup --repair`);
  try { assertSetupStartable(version, home); } catch (error) { throw new UpdateNotBegun((error as Error).message); }
  // It is exchanged by its name; a disk of its own has none to change.
  if (lstatSync(runtimeFolder('cli', home)).dev !== lstatSync(join(home, '.ftown')).dev) throw new UpdateNotBegun('~/.ftown/cli is a disk of its own, so there would be no way back.');
}

/** A checked copy of the installed version, beside it. Asynchronous: the bridge serves people meanwhile. */
export async function saveInstalled(version: string, home = homedir()): Promise<void> {
  const saving = runtimeFolder('saving', home), saved = runtimeFolder('saved', home);
  clearFolder(saving);
  try {
    await cp(runtimeFolder('cli', home), saving, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    if (wholeVersion(saving) !== version) throw new Error('the copy is not whole');
    clearFolder(saved);
    renameSync(saving, saved);
  } catch (error) {
    clearFolderQuietly(saving);
    throw new UpdateNotBegun(`The present version could not be saved: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Downloads a version, and saves the present one, so that there is a way back before the bridge ends. */
export async function prepareWithWayBack(version: string, download: () => Promise<PreparedRelease>, discard: (prepared: PreparedRelease) => Promise<void>,
  home = homedir(), room: Room = roomAt): Promise<PreparedRelease> {
  assertCanGoBack(version, home);
  assertRoom(3, true, home, room);
  const prepared = await download();
  try {
    assertRoom(2, false, home, room);
    await saveInstalled(version, home);
    return prepared;
  } catch (error) { await discard(prepared).catch(() => undefined); throw error; }
}

/**
 * Makes the saved version the installed one: `wanted`, or any. It needs no space. `data`: a newer version changed something that the
 * saved one cannot read.
 */
export function goBack(wanted?: string, home = homedir()): { version: string } | 'data' | 'nothing' {
  const cli = runtimeFolder('cli', home), installed = wholeVersion(cli);
  if (wanted !== undefined && installed === wanted) { if (!canRead(cli, home)) return 'data'; }
  else {
    const there = (['saved', 'previous'] as const).map(folder => ({ path: runtimeFolder(folder, home), version: wholeVersion(runtimeFolder(folder, home)) }))
      .filter(({ version }) => version !== null && version !== installed && (wanted === undefined || version === wanted));
    if (!there.length) return 'nothing';
    const from = there.find(({ path }) => canRead(path, home));
    if (!from) return 'data';
    if (existsSync(cli)) { clearFolder(runtimeFolder('failed', home)); renameSync(cli, runtimeFolder('failed', home)); }
    try { renameSync(from.path, cli); }
    catch (error) { if (installed !== null) renameSync(runtimeFolder('failed', home), cli); throw error; }
    wanted = from.version!;
  }
  // Hooks and skill may be those of the other version: without a number a start says so. A full disk must not keep it from starting.
  try {
    const { packageVersion, ...state } = readSetupState(home);
    if (packageVersion !== undefined && packageVersion !== wanted) writeSetupState(state, home);
  } catch (error) { console.warn(`ftown: the setup record could not be corrected: ${error instanceof Error ? error.message : String(error)}`); }
  return { version: wanted };
}

/** Whether an automatic update to this version has to wait for a newer one. A record that nobody can read: better none than one every half hour. */
export function wasTried(version: string, home = homedir()): boolean {
  const attempt = readAttempt(home);
  return attempt === 'unreadable' || attempt?.version === version;
}

/**
 * Before a start: the installed version was set up by an update and was never ready. At a terminal somebody reads what to do. With
 * nobody there it gets one more chance; after that the version before it comes back. Returns whether that has happened.
 */
export function backBeforeStart(person: boolean, home = homedir(), say: (line: string) => void = line => console.warn(line)): boolean {
  const attempt = readAttempt(home);
  if (attempt === null || attempt === 'unreadable') return false;
  if (wholeVersion(runtimeFolder('cli', home)) !== attempt.version || wholeVersion(runtimeFolder('saved', home)) !== attempt.from || !canRead(runtimeFolder('saved', home), home)) return false;
  if (person) { say(`ftown: ${attempt.version} was installed by an update and has not been ready yet. If it does not start, run: ftown setup --previous`); return false; }
  let release = () => {};
  // Whatever goes wrong here, the start itself is tried.
  try {
    assertUpdateReservationAllowed(home);
    release = acquireSetupLock(home);
    if (!attempt.starts) { writeAttempt(home, { ...attempt, starts: 1 }); return false; }
    const back = goBack(attempt.from, home);
    if (typeof back === 'string') return false;
    say(`ftown: ${attempt.version} did not get ready, so ${back.version} is installed again.`);
    return true;
  } catch (error) { say(`ftown: the version before could not be put back: ${error instanceof Error ? error.message : String(error)}`); return false; }
  finally { release(); }
}

/** `ftown setup --previous`: by hand, without a network. */
export function setupPrevious(home = homedir(), say: (line: string) => void = line => console.warn(line)): string {
  assertUpdateReservationAllowed(home);
  const release = acquireSetupLock(home);
  try {
    const installed = wholeVersion(runtimeFolder('cli', home)), back = goBack(undefined, home);
    if (back === 'nothing') throw new Error('No other version is saved here. Install one with: npx ftown@VERSION setup');
    if (back === 'data') throw new Error(`The installed version has changed data that the saved one cannot read. Repair the installed one: npx ftown@${installed ?? 'latest'} setup --repair`);
    // Otherwise the next automatic update would install it again.
    if (installed) try { writeAttempt(home, { schema: 1, version: installed, from: back.version, at: new Date().toISOString() }); }
    catch (error) { say(`ftown: ${installed} could not be marked as tried, so an automatic update can install it again: ${error instanceof Error ? error.message : String(error)}`); }
    return back.version;
  } finally { release(); }
}

/** A version that is ready is no failed one, and what a setup replaced is not needed any more. */
export function readyNow(version: string, home = homedir()): void {
  installedIsGood(version, home);
  const attempt = readAttempt(home);
  try { if (attempt === 'unreadable' || attempt?.version === version) clearAttempt(home); }
  catch (error) { console.warn(`[Bridge] The mark of the last update could not be removed: ${error instanceof Error ? error.message : String(error)}`); }
}

/** The command: run by the saved version, because the installed one may be what does not work. */
export async function putBackPrevious(args: string[], runAgain: (entry: string, argv: string[]) => Promise<number>, home = homedir(), own = ownFolder()): Promise<number> {
  if (args.length !== 1) { console.error('Usage: ftown setup --previous'); return 1; }
  try {
    const saved = runtimeFolder('saved', home);
    if (wholeVersion(saved) !== null && own !== realpathSync(saved)) return await runAgain(join(saved, 'dist/ftown-cli.js'), ['setup', '--previous']);
    const version = setupPrevious(home);
    console.log(`ftown ${version} is installed again. Run ftown start, or ftown restart if a bridge is running.\nTo bring its hooks and skill back as well: npx ftown@${version} setup`);
    return 0;
  } catch (error) { console.error(`ftown setup: ${error instanceof Error ? error.message : String(error)}`); return 1; }
}
