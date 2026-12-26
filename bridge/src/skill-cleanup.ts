import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { backupFolder, skillNameSchema } from './shared-skills-record.js';
import { foldersIn, noteIn, timeAt, timeOf } from './skill-backups.js';
import { CLUTTER } from './skill-inventory.js';
import { SkillRefused } from './skill-tree.js';
import { SKILL_CLEAN_CHOICES, SKILL_CLEAN_REASONS, type SkillCleanAnswer, type SkillCleanChoice, type SkillCleanReason } from './skills-protocol.js';

/**
 * Deletes earlier versions, only when a person asks for it. A unit is one folder in the backup, of one change: it goes whole or not at all.
 * It is renamed into `.cleaning` first. From then on no list shows it, also none of an older ftown, whose skill names cannot begin with a dot.
 */
const CLEANING = '.cleaning';
/** The names this file gives there. */
const LEFTOVER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const cleaningFolder = (home: string) => join(backupFolder(home), CLEANING);
/** `older`: this long ago. */
export const CLEAN_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const DEPTH = 40;
/** Bytes of one list in an answer. */
const LIST_BYTES = 40_000;

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(code(error) ?? '');
const isFolder = (path: string) => lstat(path).then(info => info.isDirectory(), error => { if (gone(error)) return false; throw error; });
/** A Mac has one folder for `PDF` and `pdf`. */
export const foldName = (name: string) => name.normalize('NFC').toLowerCase();
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
/** Also when a link spells the path in other letters. On a disk that tells them apart, this at worst keeps more. */
export const insideAnyCase = (root: string, path: string) => inside(foldName(root), foldName(path));

interface Walk { bytes: number; /** Changes with every entry that is added, removed or written. */ signature: string }
/** Lets everything else in the bridge run between two slices of a long walk. */
function breather(): () => Promise<void> | undefined {
  let since = performance.now();
  return () => performance.now() - since < 8 ? undefined : new Promise(resolve => setImmediate(() => { since = performance.now(); resolve(); }));
}
/**
 * Every entry below a path, links by their text. Reads no file. One call after the other without a promise for each: a backup with
 * node_modules has 100,000 entries, and the browser waits only some seconds.
 */
async function walk(root: string): Promise<Walk> {
  let bytes = 0;
  const hash = createHash('sha256'), pending = [''], pause = breather();
  const attempt = <T>(run: () => T): T | string => { try { return run(); } catch (error) { return String(code(error)); } };
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    const names = attempt(() => readdirSync(join(root, folder)));
    if (typeof names === 'string') { hash.update(`${JSON.stringify(folder)} ${names}\n`); continue; }
    for (const name of names.sort()) {
      await pause();
      const path = join(folder, name), full = join(root, path), info = attempt(() => lstatSync(full));
      if (typeof info === 'string') { hash.update(`${JSON.stringify(path)} ${info}\n`); continue; }
      if (info.isDirectory()) pending.push(path);
      if (info.isFile()) bytes += info.size;
      hash.update(`${JSON.stringify(path)} ${info.mode}${info.isDirectory() ? '' : ` ${info.size} ${info.mtimeMs} ${info.ino}`}${info.isSymbolicLink() ? JSON.stringify(attempt(() => readlinkSync(full))) : ''}\n`);
    }
  }
  return { bytes, signature: hash.digest('hex') };
}

/**
 * Whether the list of earlier versions shows a version of it: with SKILL.md, and every file can be read. What the list ignores,
 * such as node_modules, is judged by its permissions; everything else is opened.
 */
async function hasVersion(unit: string): Promise<boolean> {
  const pause = breather(), me = process.getuid?.();
  const opens = async (root: string, depth = 0, clutter = false): Promise<void> => {
    if (depth > DEPTH) throw new Error('too deep');
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      await pause();
      const path = join(root, entry.name), ignored = clutter || CLUTTER.has(entry.name);
      if (entry.isDirectory()) await opens(path, depth + 1, ignored);
      else if (entry.isFile()) {
        if (ignored) { const info = lstatSync(path); if (me === undefined || (info.uid === me && info.mode & 0o400)) continue; }
        closeSync(openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
      }
    }
  };
  for (const kept of await foldersIn(unit)) {
    const path = join(unit, kept);
    if (await lstat(join(path, 'SKILL.md')).then(info => info.isFile() || info.isSymbolicLink(), () => false) && await opens(path).then(() => true, () => false)) return true;
  }
  return false;
}

interface Unit extends Walk { name: string; folder: string; path: string; at: number; /** Without one it only says which links were deleted. */ folders: number; noted: boolean; /** Whether ftown can bring it back; asked once. */ version: () => Promise<boolean> }
interface Found { units: Unit[]; rest: { count: number; bytes: number }; other: number }

async function find(home: string): Promise<Found> {
  const root = backupFolder(home), found: Found = { units: [], rest: { count: 0, bytes: 0 }, other: 0 };
  if (!await isFolder(root)) return found;
  const sizeOf = async (path: string) => { const info = await lstat(path).catch(() => null); return info?.isDirectory() ? (await walk(path)).bytes : info?.isFile() ? info.size : 0; };
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const folder = join(root, entry.name);
    if (!entry.isDirectory()) { found.other += await sizeOf(folder); continue; }
    const cleaning = entry.name === CLEANING, skill = skillNameSchema.safeParse(entry.name).success;
    for (const child of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, child.name);
      if (cleaning && child.isDirectory() && LEFTOVER.test(child.name)) { found.rest.count++; found.rest.bytes += (await walk(path)).bytes; }
      else if (skill && child.isDirectory() && !Number.isNaN(timeOf(child.name))) {
        let version: Promise<boolean> | undefined;
        const [note, folders, size] = await Promise.all([noteIn(path), foldersIn(path), walk(path)]);
        found.units.push({ ...size, name: entry.name, folder: child.name, path, at: timeAt(child.name, note), folders: folders.length, noted: note.action !== undefined, version: () => version ??= hasVersion(path) });
      } else found.other += await sizeOf(path);
    }
  }
  found.units.sort((a, b) => b.at - a.at || (a.folder < b.folder ? 1 : -1));
  return found;
}

/** What the rest of ftown knows of these units. */
export interface CleanupView {
  /** Names of units that an unfinished or undone change needs. */ changes: ReadonlySet<string>;
  /** Skills with an open question, by `foldName`. */ questions: ReadonlySet<string>;
  /** Real paths that skills of this computer are read from, with the path a harness knows. */ places: ReadonlyArray<{ real: string; path: string }>;
  /** Whether the skill has readable content here, outside the backup. */ isHere: (name: string) => boolean;
  /** The backup folder with every link of its parents resolved. */ root: string;
}
export interface CleanupRequest { what: SkillCleanChoice; before?: number; last?: 'all' | readonly string[] }
export interface CleanupPlan { answer: SkillCleanAnswer; goes: Unit[]; home: string }

const sum = (units: readonly Unit[]) => ({ count: units.length, bytes: units.reduce((bytes, unit) => bytes + unit.bytes, 0) });
/** As much of a list as fits in an answer. */
function fitting<T>(list: readonly T[], most = 1_000): T[] {
  let size = 0;
  return list.slice(0, most).filter(item => (size += Buffer.byteLength(JSON.stringify(item)) + 1) <= LIST_BYTES);
}
const byName = (units: readonly Unit[]) => {
  const names = new Map<string, Unit[]>();
  for (const unit of units) names.set(unit.name, [...names.get(unit.name) ?? [], unit]);
  return [...names].map(([name, own]) => ({ name, ...sum(own) })).sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1));
};

/** Makes the plan and changes nothing. */
export async function planCleanup(bridgeId: string, home: string, request: CleanupRequest, view: CleanupView, now: number): Promise<CleanupPlan> {
  const { units, rest, other } = await find(home);
  const before = request.what === 'older' && request.before !== undefined ? request.before : Math.max(0, now - CLEAN_AFTER_MS);
  if (before > now) throw new SkillRefused('This time is still to come');
  const skills = new Map<string, Unit[]>();
  for (const unit of units) { const key = foldName(unit.name); skills.set(key, [...skills.get(key) ?? [], unit]); }
  const held = new Map<Unit, { reason: SkillCleanReason; path?: string }>();
  // As `insideAnyCase`, with each path folded once: there can be many of both.
  const places = view.places.map(({ real, path }) => ({ real: foldName(real), path }));
  for (const unit of units) {
    const real = foldName(join(view.root, unit.name, unit.folder)), linked = places.find(place => inside(real, place.real) || inside(place.real, real));
    if (view.changes.has(unit.folder)) held.set(unit, { reason: 'change' });
    else if (view.questions.has(foldName(unit.name))) held.set(unit, { reason: 'question' });
    else if (linked) held.set(unit, { reason: 'linked', path: linked.path });
  }
  // The newest version, and what is newer than it but could not be read.
  const newest = new Map<string, Unit[]>();
  for (const [key, own] of skills) {
    const at = await (async () => { for (const [index, unit] of own.entries()) if (unit.folders && await unit.version()) return index; return own.findIndex(unit => unit.folders); })();
    newest.set(key, at < 0 ? own.slice(0, 1) : own.slice(0, at + 1).filter(unit => unit.folders));
  }
  /** What is left of a skill that is not here any more. */
  const last = [...skills].flatMap(([key, own]) => {
    const stays = newest.get(key)!.filter(unit => unit.folders), left = stays.filter(unit => !held.has(unit));
    // The oldest of them is the one that ftown can bring back: when it stays anyway, nothing is lost.
    return stays.length && !held.has(stays.at(-1)!) && !view.isHere(own[0].name) ? [{ key, name: own[0].name, units: left, all: own }] : [];
  });
  const readable = new Map(await Promise.all(last.map(async ({ key, units }) => [key, await units.at(-1)!.version()] as const)));
  const wanted = request.last === 'all' ? null : new Set((request.last ?? []).map(foldName));
  const ticked = last.filter(({ key }) => !wanted || wanted.has(key));
  const kept = new Map<Unit, SkillCleanReason | 'last'>();
  const select = (what: SkillCleanChoice, chosen: typeof last): Unit[] => {
    const also = new Set(chosen.flatMap(({ all }) => all)), protect = new Set(last.filter(skill => !chosen.includes(skill)).flatMap(({ units }) => units));
    return units.filter(unit => {
      const reason = held.get(unit)?.reason ?? (also.has(unit) ? null : protect.has(unit) ? 'last'
        : what === 'older' && unit.at >= before ? 'recent' : what === 'previous' && newest.get(foldName(unit.name))!.some(stays => stays.at <= unit.at) ? 'newest' : null);
      if (reason) kept.set(unit, reason); else kept.delete(unit);
      return !reason;
    });
  };
  const choices = Object.fromEntries(SKILL_CLEAN_CHOICES.map(what => [what, sum(select(what, []))])) as SkillCleanAnswer['choices'];
  const goes = select(request.what, ticked);
  const going = byName(goes), listed = fitting(going);
  const staying = (reason: string) => units.filter(unit => kept.get(unit) === reason);
  const left = listed.reduce((amount, skill) => ({ count: amount.count - skill.count, bytes: amount.bytes - skill.bytes }), sum(goes));
  return { home, goes, answer: {
    bridgeId, action: 'clean', what: request.what, ...(request.what === 'older' && { before }), done: false,
    digest: createHash('sha256').update(JSON.stringify(['clean', goes.map(({ name, folder, signature }) => [name, folder, signature])])).digest('hex'),
    total: sum(units).bytes + rest.bytes + other, goes: sum(goes), choices, skills: listed, more: left,
    last: fitting(last.map(({ key, name, units }) => ({ name, ...sum(units), at: units[0].at, skill: readable.get(key)!, ...(units.some(unit => !unit.noted) && { undone: true }), chosen: ticked.some(skill => skill.key === key) }))
      .sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))),
    lastTotal: sum(last.flatMap(({ units }) => units)), lastKept: sum(staying('last')),
    kept: SKILL_CLEAN_REASONS.flatMap(reason => {
      const own = staying(reason);
      return own.length ? [{ reason, ...sum(own), skills: byName(own).slice(0, 50).map(skill => { const path = own.map(unit => unit.name === skill.name && held.get(unit)?.path).find(Boolean); return { ...skill, ...(path && { path }) }; }) }] : [];
    }), rest, other } };
}

/** Lets the owner change a folder. Opened without following a link: that could lead anywhere. */
async function allow(path: string): Promise<void> {
  const folder = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)).catch(error => { if (code(error) === 'EACCES') return null; throw error; });
  if (folder) { try { await folder.chmod((await folder.stat()).mode & 0o777 | 0o700); } finally { await folder.close(); } return; }
  // Nobody may even look in. It was a folder a moment ago, in a place that only ftown writes to.
  if (await isFolder(path)) await chmod(path, 0o700);
}

type Failed = NonNullable<SkillCleanAnswer['failed']>;
type Say = (error: unknown) => string;

/** Takes the units out of every list, each in one step. */
export async function moveOut({ goes, home }: CleanupPlan, checkpoint: (step: string) => void | Promise<void>, shown: (path: string) => string, say: Say): Promise<Failed> {
  const root = backupFolder(home), cleaning = cleaningFolder(home), failed: Failed = [];
  if (!goes.length) return failed;
  try { await mkdir(cleaning, { mode: 0o700 }); }
  catch (error) { if (code(error) !== 'EEXIST') throw new SkillRefused(`${say(error)}. Nothing was deleted: ftown needs the folder ${shown(cleaning)} for it`); }
  for (const { path } of goes) {
    await checkpoint('clean-moving');
    // A link could lead anywhere.
    for (const folder of [root, cleaning]) {
      // Another clean-up that is ready takes the empty folder away.
      if (folder === cleaning) await mkdir(cleaning, { mode: 0o700 }).catch(() => undefined);
      if (!await isFolder(folder)) throw new SkillRefused(`${shown(folder)} is not a folder of its own. Nothing more was deleted`);
    }
    if (!await isFolder(dirname(path)) || !await isFolder(path)) { failed.push({ path: shown(path), text: 'it is not there any more' }); continue; }
    const to = join(cleaning, randomUUID());
    try { await rename(path, to).catch(async error => { if (code(error) !== 'EACCES' && code(error) !== 'EPERM') throw error; await allow(path); await rename(path, to); }); }
    catch (error) { failed.push({ path: shown(path), text: say(error) }); continue; }
    await rmdir(dirname(path)).catch(() => undefined);
    await checkpoint('clean-moved');
  }
  return failed.slice(0, 50);
}

/** Deletes what was taken out, now or by a clean-up that was interrupted. Something that is gone already is fine: another one took it. */
export async function deleteMoved(home: string, checkpoint: (step: string) => void | Promise<void>, shown: (path: string) => string, say: Say): Promise<Failed> {
  const cleaning = cleaningFolder(home), failed: Failed = [];
  const real = async () => await isFolder(backupFolder(home)) && await isFolder(cleaning);
  if (!await real()) return failed;
  for (const name of await readdir(cleaning).catch(() => [] as string[])) {
    const path = join(cleaning, name);
    if (!LEFTOVER.test(name)) continue;
    await checkpoint('clean-deleting');
    if (!await real()) break;
    if (!await isFolder(path)) continue;
    try {
      await rm(path, { recursive: true, force: true }).catch(async () => {
        const pending = [path];
        for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) { await allow(folder).catch(() => undefined); for (const child of await foldersIn(folder)) pending.push(join(folder, child)); }
        await rm(path, { recursive: true, force: true });
      });
    } catch (error) { if (!gone(error)) failed.push({ path: shown(path), text: say(error) }); }
  }
  if (await real()) await rmdir(cleaning).catch(() => undefined);
  return failed.slice(0, 50);
}
