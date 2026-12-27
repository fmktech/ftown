import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, cp, lstat, mkdir, open, readlink, realpath, readdir, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { homedir } from './home.js';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { HarnessAccount } from './accounts.js';
import { CLUTTER, locateSkills, mergeReaders, type LocatedSkill, type ScanOptions } from './skill-inventory.js';
import { readFrontMatter } from './skill-front-matter.js';
import { SKILL_FOLDERS, accountDirs, skillRoots, type SkillHarness } from './skill-roots.js';
import { copyTree, fingerprint, readTree, SkillRefused, type SkillTree } from './skill-tree.js';
import { fitting, writeRecord, backupFolder, isOwnLink, journalPath, readJournal, readRecord, recordPath, sharedFolder, skillNameSchema, syncFolder, syncedAs, unfinishedPaths, writeJson,
  type ChangeStep, type Journal, type SharedEntry, type SharedRecord, type SyncedEntry } from './shared-skills-record.js';
import { z } from 'zod';
import { plainText, skillAllowedSchema, SKILL_CLEAN_CHOICES, SKILL_PATH_CHARS, type SkillCleanChoice, type SkillChange, type SkillBackupsAnswer, type SkillChangeAnswer, type SkillCleanAnswer, type SkillChangeRequest, type SkillChoice, type SkillDiffAnswer, type SkillInventory, type SkillAllowed, type SkillReader, skillPerComputerSchema } from './skills-protocol.js';
import { allowedHere, allowedOf, choiceOfVersion, chosenReach, knownReach, marker, markerIn, NotOnList, oldChoice, oldLists, perComputer, reachesAccount, sameAllowed, withLater, withReach, readReach, type Numbered, type Reach } from './skill-reach.js';
import { backupNames, backupPath, backupsOf, deletedPlaces } from './skill-backups.js';
import { cleaningFolder, deleteMoved, foldName, insideAnyCase, moveOut, planCleanup } from './skill-cleanup.js';
import { compareTrees, diffSkills } from './skill-diff.js';
import { contentFiles, keepIgnored, newScripts, packSkill, scriptsOf, syncHash } from './skill-package.js';
import { versionSchema, type Counters, type SkillListing, type SkillVersion, type SyncProblem } from './skill-sync-protocol.js';
import { chosenOf, compareCounters, contains, countedMarks, decide, forked, isFor, isHidden, isUnnamed, joinCounters, joinMarks, joinVersions, keptSettings, namedAs, namedIn, type HeldVersion, nextCounters, sameChoice, sameSettings, union, type OwnVersion } from './skill-versions.js';

export interface SharingOptions extends Omit<ScanOptions, 'project' | 'changing'> {
  /** Tests stop or fail a change here. */ checkpoint?: (step: string) => void | Promise<void>;
  /** Called when folders may have changed. */ onChange?: () => void;
  /** How long to wait for a change by another process. */ lockMs?: number;
  /** How long an edit must rest before it goes to other computers. */ settleMs?: number; /** Tests: this computer still has an ftown before 0.30.142, with its rule for links and without what its record did not know. */ older?: () => boolean; /** How long the answer of a clean-up waits for the deleting. */ freeMs?: number; now?: () => number;
}
export interface SkillSharing {
  /** Everything but `clean`, which needs to know what other computers say. */
  request(request: SkillChangeRequest): Promise<SkillChangeAnswer | SkillDiffAnswer | SkillBackupsAnswer | SkillCleanAnswer>;
  /** Deletes earlier versions. `asked`: the skills whose version the user still has to choose; null when nobody can say. */
  clean(request: SkillChangeRequest, asked?: () => Promise<ReadonlySet<string> | null>): Promise<SkillCleanAnswer>;
  /** Links shared skills into the folders of a harness or account that came later. Returns what the user should know. */
  catchUp(): Promise<string[]>;
  /** Finishes or undoes a change that was interrupted, touching only the places it names. Null: there was none. */
  resume(): Promise<string | null>;
  changing(): boolean;
  sync: SharedSync;
}
/** A version of another computer that the user weighs against the one here. `tree`: its files, already fetched. */
export interface Picked { over: SkillVersion[]; /** The computers these are on. */ on: readonly string[]; /** Set to use this one of `over`. */ theirs?: SkillVersion; tree?: SkillTree }
export type Taken = 'done' | 'nothing' | /** Fetch the files, then ask again with them. */ 'files' | SyncProblem;
/** What syncing between computers needs of this one. */
export interface SharedSync {
  /** The versions this computer has. An edit counts once it was the same in two looks some time apart, with `now` right away, and with `look` never: that writes nothing. */
  current(edits?: 'settled' | 'now' | 'look' | 'held'): Promise<Pick<SkillListing, 'place' | 'problems'> & { skills: OwnVersion[] }>;
  /** Before what another computer says is believed: when it knows higher numbers of this one, the record here is an old one, and these numbers must not be used again. */
  heard(skills: SkillVersion[], /** Other bridges that use this home folder: their numbers are numbers of this record, too. */ mates?: readonly string[], /** Choices for each computer that may be the lost one of a skill here. */ passed?: ReadonlyMap<string, readonly Reach[]>): Promise<void>;
  /** The other bridges that use this home folder, and the ones that were found to use another one: all of a home have one choice of accounts. */
  home(mates: readonly string[], apart: readonly string[]): Promise<void>;
  take(from: string, theirs: SkillVersion, files: SkillTree | null): Promise<Taken>;
  /** For the computer `to`, if the skill is for it. */ pack(name: string, hash: string, to: string): Promise<Buffer>;
  pick(request: SkillChangeRequest, picked: Picked): Promise<SkillChangeAnswer>;
  compare(name: string, theirs: SkillTree, where: string): Promise<SkillDiffAnswer>;
  /** Of each synced skill: the scripts that its last version added or changed here, and the links ftown made. */ details(): Promise<Map<string, { brought: string[]; links: string[] }>>;
}

/** A path to change: `path` as the harness knows it, `work` with the links of its parent folders resolved. */
interface Place { path: string; work: string; readers: LocatedSkill['places'][number]['readers']; skill: LocatedSkill; /** Reached through a link inside the skills folder. */ through: boolean }
interface Target { root: string; work: string }
interface Plan { answer: SkillChangeAnswer; tree: SkillTree | null; /** By step, when each puts another copy in place. */ trees?: Array<SkillTree | undefined>; /** What goes was not shared and can come back to its places. */ own?: true; /** The present copy: its .git and the like go into the new one. */ present?: SkillTree; steps: ChangeStep[]; /** Fingerprint of what each step replaces. */ seen: string[]; /** The computer whose version comes, for the backup. */ by?: string; commit: (record: SharedRecord, now: number) => void }

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const exists = async (path: string) => { try { await lstat(path); return true; } catch (error) { if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return false; throw error; } };
const within = (root: string, path: string) => path === root || path.startsWith(root + sep);

/** The path with every existing parent resolved; the last part is kept, so a link stays a link. */
async function workPath(path: string): Promise<string> {
  const rest = [basename(path)];
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    try { return join(await realpath(folder), ...rest); }
    catch (error) { if (dirname(folder) === folder || code(error) !== 'ENOENT') throw error; rest.unshift(basename(folder)); }
  }
}

/** Held by the system for this process only: it ends with the process, however that ends. Never delete the file. */
async function lock(home: string, waitMs: number): Promise<DatabaseSync> {
  await mkdir(join(home, '.ftown'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, '.ftown', 'shared-skills.lock'));
  const until = performance.now() + waitMs;
  for (;;) {
    try { db.exec('BEGIN EXCLUSIVE'); return db; }
    catch (error) {
      if ((error as { errcode?: number }).errcode !== 5 || performance.now() > until) {
        db.close();
        throw (error as { errcode?: number }).errcode === 5 ? new SkillRefused('Another change of shared skills is running on this computer; try again when it has ended') : error;
      }
      await delay(50);
    }
  }
}

/** Setup runs without knowing which computer this is; the record does. */
export const SETUP = 'setup';
const OWN_DISK = (folder: string) => `${folder} is a disk or mount of its own, so a skill in it cannot be exchanged in one step`;
const DIFFERENT = 'its content is different';
const KEPT = 'nobody who reads it was chosen, but the link was kept when that was said; it goes when you choose again who gets it';
/** Two looks at an edit are one round apart, and a round may come a little early. */
const SETTLE_MS = 25_000;
/** Kept forever, each a few hundred bytes. */
const MAX_SYNCED = 1_000;
export const versionOf = (name: string, entry: SyncedEntry): SkillVersion => versionSchema.parse({ ...entry, name });
/** For whom a skill is. `reach`: with a choice for each computer; `allowed`: for a skill on this computer alone, when the lists cannot say it. */
interface Settings { harnesses: SkillChoice; accounts: SkillChoice; reach?: Reach; allowed?: SkillAllowed }
/** In a plan, before anything is counted. */
const UNCOUNTED: Numbered = { key: 'plan', n: 1 };
interface How { /** With another computer's version: its choice was said with a plan that names what goes, and the links here do not follow it yet. `older`: said on an ftown before 0.30.142, so what goes is what that one takes. */ takes?: boolean | 'older'; /** The present files and settings: only the links are put right. */ relink?: true; /** For whom it is after the user answered a question. */ settled?: ReturnType<typeof keptSettings> & { /** An answer names the computers it was asked for. */ names: string[][] }; mode: 'user' | /** Setup: only adds links. */ 'later' | /** Another computer's version: leaves alone what the user changed here. */ 'synced'; tree?: SkillTree; over?: SkillVersion[]; sync?: SyncedEntry; keepLinks?: boolean }
const SOURCE_REASON = { ftown: 'is part of ftown, which updates it', plugin: 'comes from a plugin, which manages it', 'claude.ai': 'comes from claude.ai, which manages it',
  project: 'belongs to a project and is shared with that project', system: 'was installed by an administrator' } as const;
const DELETE_WHERE = { ftown: 'Every setup puts it back', plugin: 'Remove or turn off the plugin in its harness', 'claude.ai': 'Turn it off in the settings of claude.ai',
  project: 'Delete it in that project', system: 'Only an administrator can delete it' } as const;

export function createSkillSharing(options: SharingOptions): SkillSharing {
  const { bridgeId, home = homedir(), env = process.env, checkpoint = () => {}, onChange = () => {}, lockMs = 10_000, settleMs = SETTLE_MS, older = () => false, freeMs = 3_000, now: clock = Date.now } = options;
  const dirs = { home, env, platform: process.platform };
  const shown = (path: string) => plainText(within(home, path) ? '~' + path.slice(home.length) : path, SKILL_PATH_CHARS);
  let busy = 0;
  let last: Promise<unknown> = Promise.resolve();

  function exclusively<T>(run: () => Promise<T>): Promise<T> {
    const result = last.then(async () => {
      busy++;
      try {
        const db = await lock(home, lockMs);
        try { return await run(); } finally { db.close(); onChange(); }
      } finally { busy--; }
    });
    last = result.catch(() => undefined);
    return result;
  }

  // --- Carrying out a change -------------------------------------------------------------------------------------

  async function toBackup(from: string, folder: string, name: string): Promise<void> {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    let to = join(folder, name);
    for (let more = 2; await exists(to); more++) to = join(folder, `${name}-${more}`);
    try { await rename(from, to); }
    catch (error) {
      if (code(error) !== 'EXDEV') throw error;
      const part = `${to}.part`;
      await rm(part, { recursive: true, force: true });
      await cp(from, part, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      await rename(part, to);
      await rm(from, { recursive: true, force: true });
    }
  }

  async function finish(journal: Journal, file = journalPath(home)): Promise<void> {
    for (const { aside, old, target } of journal.steps) {
      if (!aside || !old || !await exists(aside)) continue;
      if ('own' in old && await isOwnLink(aside, old.own)) await unlink(aside);
      else await toBackup(aside, journal.backup, 'backup' in old ? old.backup : basename(target ?? aside));
      await checkpoint('finishing');
    }
    await rm(file, { force: true });
    await syncFolder(sharedFolder(home));
  }
  /** The change is made. A backup that cannot be written now must not stop other changes: it is tried again with each. */
  async function finishOrPostpone(journal: Journal): Promise<boolean> {
    try { await finish(journal); return true; }
    catch { await rename(journalPath(home), sharedFolder(home, `.unfinished-${journal.id}.json`)).catch(() => undefined); return false; }
  }

  /**
   * Puts every place back. Works from any point of an interrupted change, also of an interrupted undo. A new folder is moved
   * away first and compared after that, so an edit is either in it or impossible; an edited one is kept. Returns where.
   */
  async function undo(journal: Journal): Promise<string | null> {
    let kept = false;
    if (journal.phase === 'switching') {
      for (const { path, aside, next, target } of [...journal.steps].reverse()) {
        // With `aside` gone as well, this place was put back before.
        if (next && !await exists(next) && await exists(path) && (!aside || await exists(aside)) && (target === undefined || await isOwnLink(path, target))) {
          await checkpoint('moving');
          await rename(path, next);
        }
        if (aside && await exists(aside)) {
          if (await exists(path)) { await toBackup(path, journal.backup, 'found-instead'); kept = true; }
          await rename(aside, path);
        }
        await checkpoint('undoing');
      }
      for (const { next, made } of journal.steps) {
        if (!next || !made || !await exists(next) || await fingerprint(next, true).catch(() => 'unreadable') === made) continue;
        await toBackup(next, journal.backup, 'edited');
        kept = true;
      }
      await writeJson(journalPath(home), { ...journal, phase: 'preparing' }).catch(async error => {
        // No room to write: the copies about to be deleted are what fills the disk.
        if (code(error) !== 'ENOSPC') throw error;
      });
    }
    for (const { next } of journal.steps) if (next) await rm(next, { recursive: true, force: true });
    // With what a kill left while it was written: that is no edit.
    for (const name of await readdir(journal.backup).catch(() => [])) if (/^backup\.json(\..+\.tmp)?$/.test(name)) await rm(join(journal.backup, name), { force: true });
    for (const folder of [journal.backup, dirname(journal.backup)]) await rmdir(folder).catch(() => undefined);
    // Also what an earlier, interrupted undo kept there.
    kept ||= await exists(journal.backup);
    await rm(journalPath(home), { force: true });
    await syncFolder(sharedFolder(home));
    return kept ? journal.backup : null;
  }

  async function recover(): Promise<{ recovered?: SkillChangeAnswer['recovered']; unfinished: boolean }> {
    let unfinished = false;
    // What a kill left while a file was written.
    for (const [folder, pattern] of [[sharedFolder(home), /^\.pending\.json\..+\.tmp$/], [dirname(recordPath(home)), /^shared-skills\.json\..+\.tmp$/]] as const)
      for (const name of await readdir(folder).catch(() => [])) if (pattern.test(name)) await rm(join(folder, name), { force: true });
    for (const path of await unfinishedPaths(home)) {
      try { const journal = await readJournal(home, path); if (journal) await finish(journal, path); }
      catch { unfinished = true; }
    }
    const journal = await readJournal(home);
    if (!journal) return { unfinished };
    const committed = (await readRecord(home)).operation === journal.id;
    let kept: string | null = null;
    if (committed) unfinished = !await finishOrPostpone(journal) || unfinished;
    else {
      try { kept = await undo(journal); }
      catch (error) { throw new Error(`An interrupted change (${journal.action} ${journal.name}) cannot be undone yet: ${text(error)}. Nothing is lost; the next skills change tries again`, { cause: error }); }
    }
    const recovered = { action: journal.action, name: journal.name, result: committed ? 'finished' as const : 'undone' as const };
    // Only a notice for the list: the work is done without it.
    await readRecord(home).then(record => writeRecord(home, { ...record, recovered: { ...recovered, at: Date.now(), ...(kept && { kept }) } })).catch(() => undefined);
    return { recovered: { ...recovered, ...(kept && { kept: shown(kept) }) }, unfinished };
  }

  async function carryOut(action: SkillChange, name: string, plan: Plan): Promise<{ unfinished: boolean }> {
    const id = randomUUID();
    const at = Date.now();
    const short = id.slice(0, 8);
    const backup = join(backupFolder(home), name, `${new Date(at).toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-')}-${short}`);
    const steps = plan.steps.map((step, index): ChangeStep => ({ ...step,
      ...(step.aside !== undefined && { aside: join(step.aside, `.ftown-old-${short}-${index}`) }),
      ...(step.next !== undefined && { next: join(step.next, `.ftown-new-${short}-${index}`) }) }));
    const journal: Journal = { version: 1, id, action, name, at, hash: plan.tree?.hash ?? '', phase: 'preparing', backup, steps };
    plan.answer.backup = null;
    await mkdir(sharedFolder(home), { recursive: true, mode: 0o700 });
    await writeJson(journalPath(home), journal);
    try {
      await checkpoint('journal');
      const kept = steps.filter(step => step.old && 'backup' in step.old);
      if (kept.length) {
        await writeJson(join(backup, 'backup.json'), { version: 1, action, name, at, ...(plan.by !== undefined && { by: plan.by }), ...(plan.own && { own: true }), places: await Promise.all(kept.map(async step => {
          const link = await readlink(step.path).catch(() => null);
          return { path: step.path, kept: (step.old as { backup: string }).backup, ...(link !== null && { link }) };
        })) });
        plan.answer.backup = shown(backup);
      }
      for (const [index, step] of steps.entries()) {
        if (!step.next) continue;
        await mkdir(dirname(step.path), { recursive: true });
        await mkdir(dirname(step.next), { recursive: true });
        if (step.target !== undefined) await symlink(step.target, step.next);
        else { const own = plan.trees?.[index]; await copyTree(own ?? plan.tree!, step.next, own ? own.mode : plan.present?.mode); if (plan.present) await keepIgnored(plan.present, step.next); step.made = await fingerprint(step.next, true); }
        await checkpoint('prepared');
      }
      journal.phase = 'switching';
      await writeJson(journalPath(home), journal);
      await checkpoint('switching');
      for (const [index, { path, aside, next }] of steps.entries()) {
        if (aside) await rename(path, aside);
        else if (await exists(path)) throw new Error(`${shown(path)} appeared while the skill was changed`);
        await checkpoint('aside');
        if (next) await rename(next, path);
        // The plan is a moment old: an edit made since then must not end in a backup unseen.
        if (aside && await fingerprint(aside) !== plan.seen[index]) throw new SkillRefused(`${shown(path)} was changed by someone else meanwhile`);
        await syncFolder(dirname(path));
        await checkpoint('switched');
      }
      const record = await readRecord(home);
      plan.commit(record, at);
      record.operation = id;
      delete record.recovered;
      await writeRecord(home, record);
      await checkpoint('committed');
    } catch (error) {
      // The record may have been replaced before the failure: only the record says on which side of the commit this is.
      if ((await readRecord(home)).operation !== id) {
        let kept: string | null;
        try { kept = await undo(journal); }
        catch (second) { throw new Error(`${text(error)}. Not everything could be put back yet (${text(second)}). Nothing is lost; the next skills change tries again`); }
        throw new Error(`${text(error)}. Everything was put back${kept ? `. What was edited meanwhile is in ${shown(kept)}` : ''}`);
      }
    }
    return { unfinished: !await finishOrPostpone(journal) };
  }
  const text = (error: unknown): string => code(error) === 'ENOSPC' ? 'The disk is full'
    : code(error) === 'EXDEV' ? OWN_DISK(shown(dirname((error as NodeJS.ErrnoException).path ?? home)))
    : code(error) === 'EACCES' || code(error) === 'EPERM' ? `No permission to write to ${shown(dirname((error as NodeJS.ErrnoException).path ?? home))}`
      : error instanceof Error ? error.message : String(error);

  // --- Planning --------------------------------------------------------------------------------------------------

  interface View { inventory: SkillInventory; located: LocatedSkill[]; accounts: HarnessAccount[]; record: SharedRecord; canonical: (name: string) => string; /** Where to prepare a change of this path: on its disk, but outside every skills folder. */ hold: (path: string) => string; /** Whether the path is in a skills folder of a harness. */ inRoot: (path: string) => boolean }
  async function look(): Promise<View> {
    const record = await readRecord(home);
    const base = await workPath(sharedFolder(home, 'x')).then(dirname);
    const found = await locateSkills({ ...options, home, env, changing: () => true });
    const roots = await Promise.all(skillRoots(dirs, found.accounts).map(root => workPath(join(root.path, 'x')).then(dirname)));
    const outermost = (path: string) => roots.filter(root => within(root, path)).sort((a, b) => a.length - b.length)[0] ?? dirname(path);
    return { ...found, record, canonical: name => join(base, name), hold: path => dirname(outermost(path)), inRoot: path => roots.some(root => path !== root && within(root, path)) };
  }

  const recordedAs = (view: View, name: string): SharedEntry | undefined => Object.hasOwn(view.record.skills, name) ? view.record.skills[name] : undefined;

  /** Whether the chosen harnesses and accounts include this reader completely. */
  const chosen = (reader: { harness: string; accounts?: string[] }, allowed: SkillAllowed) =>
    reachesAccount(allowed, reader.harness) && (!reader.accounts || reader.accounts.every(id => reachesAccount(allowed, reader.harness, id)));
  const partly = (reader: { harness: string; accounts?: string[] }, allowed: SkillAllowed) =>
    reachesAccount(allowed, reader.harness) && (!reader.accounts || reader.accounts.some(id => reachesAccount(allowed, reader.harness, id)));
  /** What these settings mean on this computer; undefined when that is not known here: then its links stay as they are. */
  function allowedBy(record: SharedRecord, settings: Settings): SkillAllowed | undefined {
    const choice = choiceOfVersion(settings);
    if (choice.kind === 'plain') return settings.allowed ?? allowedOf(settings);
    return choice.kind === 'known' && (record.here?.length || bridgeId !== SETUP) ? allowedHere(choice.reach, [...record.here ?? [], bridgeId]) : undefined;
  }

  /** Harnesses that count as present: their program was found, or the user registered an account for them. */
  const present = (view: View) => view.inventory.harnesses.filter(({ installed, accounts }) => installed || (accounts?.length ?? 0) > 1);

  /** The folders that get a link: the folder most harnesses share when all its readers are chosen, otherwise each harness's own. */
  async function targets(view: View, allowed: SkillAllowed): Promise<Target[]> {
    const { harnesses } = allowed;
    const agents = join(home, '.agents', 'skills');
    const roots = new Set<string>();
    const here = present(view).filter(harness => harness.known);
    const wanted = harnesses === 'all' ? here.map(harness => harness.id) : harnesses;
    const readsAgents = (id: string) => SKILL_FOLDERS[id as SkillHarness]?.user(dirs).includes(agents) ?? false;
    const wide = here.filter(harness => readsAgents(harness.id)).every(({ id, accounts: own }) =>
      chosen({ harness: id, ...(own && { accounts: own.map(account => account.id) }) }, allowed));
    for (const id of wanted) {
      const folders = SKILL_FOLDERS[id as SkillHarness];
      if (!folders) continue;
      if (wide && readsAgents(id)) roots.add(agents);
      else if (folders.account) {
        for (const { account, dir } of accountDirs(folders.account.harness, dirs, view.accounts)) if (reachesAccount(allowed, id, account)) roots.add(join(dir, 'skills'));
      } else roots.add(folders.user(dirs)[0]);
    }
    const found = new Map<string, Target>();
    for (const root of roots) { const work = await workPath(join(root, 'x')).then(dirname); if (!found.has(work)) found.set(work, { root, work }); }
    return [...found.values()];
  }

  async function placesOf(view: View, name: string): Promise<Place[]> {
    const found = new Map<string, Place>();
    for (const skill of view.located) for (const { path, root, readers } of skill.places) {
      // The front matter names a skill; a folder with that name takes its place in a harness folder all the same.
      if (skill.skill.source !== 'user' || (skill.skill.name !== name && basename(path) !== name && skill.real !== view.canonical(name))) continue;
      const work = await workPath(path);
      const direct = join(await realpath(root), relative(root, path));
      if (dirname(work) === dirname(view.canonical(name))) continue;
      const known = found.get(work);
      if (known) for (const reader of readers) known.readers.push(reader);
      else found.set(work, { path, work, readers: [...readers], skill, through: work !== direct });
    }
    return [...found.values()];
  }

  async function writable(steps: readonly ChangeStep[], way = 'Change the permission, or choose harnesses that do not use it'): Promise<void> {
    const refused = new Set<string>();
    const nearest = async (folder: string) => { while (!await exists(folder) && dirname(folder) !== folder) folder = dirname(folder); return folder; };
    for (const { path, aside, next } of steps) {
      const folder = await nearest(dirname(path));
      const hold = await nearest((aside ?? next)!);
      // A folder that moves to another parent must be writable itself.
      const moved = aside !== undefined && (await lstat(path)).isDirectory() ? [path] : [];
      for (const place of [folder, hold, ...moved]) try { await access(place, constants.W_OK | constants.X_OK); } catch { refused.add(shown(place)); }
      if ((await lstat(folder)).dev !== (await lstat(hold)).dev) throw new SkillRefused(`${OWN_DISK(shown(folder))}. Nothing was changed`);
    }
    if (refused.size) throw new SkillRefused(`No permission to write to ${[...refused].join(', ')}. Nothing was changed. ${way}`);
  }

  const digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const wasOf = async (path: string): Promise<SkillChangeAnswer['steps'][number]['was']> =>
    !await exists(path) ? 'nothing' : (await lstat(path)).isSymbolicLink() ? 'link' : 'folder';

  async function base(view: View, action: SkillChange, name: string, tree: SkillTree | null): Promise<SkillChangeAnswer> {
    return { bridgeId, action, name, digest: '', done: false, nothing: false, conflict: [], steps: [], left: [], alsoRead: [], backup: null,
      files: (tree?.files ?? []).slice(0, 500).map(file => ({ path: plainText(file.path.split(sep).join('/'), SKILL_PATH_CHARS), bytes: file.bytes, script: file.script })),
      fileCount: tree?.files.length ?? 0, bytes: tree?.bytes ?? 0,
      unknown: present(view).filter(harness => !harness.known).map(harness => harness.id) };
  }

  /** Finds what to share and refuses what is not the user's own skill. */
  async function sourceOf(view: View, name: string, from: string | undefined, copies: readonly Place[]): Promise<{ real: string | null; conflict: SkillChangeAnswer['conflict'] }> {
    const own = view.canonical(name);
    const isShared = Object.hasOwn(view.record.skills, name) && await exists(own);
    if (from !== undefined) {
      const path = resolve(from === '~' || from.startsWith('~/') ? home + from.slice(1) : from);
      if (!isAbsolute(from) && !from.startsWith('~/')) throw new SkillRefused('--from must be a full path or start with ~/');
      const real = await realpath(path).catch(() => { throw new SkillRefused(`${shown(path)} does not exist`); });
      const known = view.located.find(entry => entry.real === real);
      if (known && known.skill.source !== 'user') throw new SkillRefused(`${name} ${SOURCE_REASON[known.skill.source]}`);
      if (!known && within(join(home, '.ftown'), real) && !within(await realpath(backupFolder(home)).catch(() => backupFolder(home)), real)) throw new SkillRefused(`${shown(real)} is a folder of ftown`);
      if (!known && /[\\/]\.[a-z-]+[\\/]skills?[\\/]/i.test(real) && !within(backupFolder(home), real)) throw new SkillRefused(`${name} ${SOURCE_REASON.project}`);
      return { real, conflict: [] };
    }
    const groups = new Map<string, { paths: string[]; files: number; bytes: number; modifiedAt: number | null; readable: boolean; readers: SkillReader[]; real: string | null }>();
    const installed = new Set(present(view).map(harness => harness.id));
    const add = (entry: LocatedSkill, paths: string[], from: readonly SkillReader[]) => {
      const readers = structuredClone(from.filter(reader => installed.has(reader.harness)));
      // Two copies that could not be read are never taken for equal.
      const key = entry.skill.hash ?? `unread ${entry.real ?? paths[0]}`;
      const group = groups.get(key);
      if (group) { group.paths.push(...paths); mergeReaders(group.readers, readers); return; }
      groups.set(key, { paths, files: entry.skill.files, bytes: entry.skill.bytes, modifiedAt: entry.skill.modifiedAt, readable: !!entry.skill.hash, readers, real: entry.real });
    };
    const shared = isShared && view.located.find(entry => entry.real === own);
    if (shared) add(shared, [shown(own)], shared.places.flatMap(place => place.readers));
    for (const copy of copies) if (copy.skill.real !== own || !isShared) add(copy.skill, [shown(copy.path)], copy.readers);
    if (groups.size > 1) return { real: null, conflict: [...groups.values()].map(({ real: _real, ...group }) => group) };
    const [only] = groups.values();
    if (only) return { real: only.real, conflict: [] };
    const other = view.located.find(entry => entry.skill.name === name || entry.places.some(place => basename(place.path) === name));
    if (other && other.skill.source !== 'user') throw new SkillRefused(`${name} ${SOURCE_REASON[other.skill.source]}`);
    throw new SkillRefused(`No skill named ${name} was found on this computer`);
  }

  async function planShare(view: View, request: SkillChangeRequest, how: How = { mode: 'user' }): Promise<Plan> {
    const { name } = request;
    const { mode } = how, later = mode !== 'user';
    const entry = recordedAs(view, name);
    const alike = [...Object.keys(view.record.skills), ...await readdir(sharedFolder(home)).catch(() => [])].find(other => other !== name && other.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase());
    if (!entry && alike) throw new SkillRefused(`${alike} is shared already, and some disks take ${name} for the same name. Rename one of them first`);
    const synced = syncedAs(view.record, name);
    const settings = settingsOf(view.record, request, how);
    const { harnesses, accounts } = settings(UNCOUNTED), allowed = allowedBy(view.record, settings(UNCOUNTED));
    // A harness or account another computer chose may not exist here.
    const earlier = allowedBy(view.record, presentSettings(view.record, name));
    const named = mode === 'user' && !how.settled ? request.chosen ? request.chosen.on.find(({ for: ids }) => ids.some(id => id === bridgeId || view.record.here?.includes(id)))?.choice ?? undefined : request.harnesses || request.accounts || !entry ? allowedOf({ harnesses, accounts }) : undefined : undefined;
    for (const id of !named || named.harnesses === 'all' ? [] : named.harnesses) {
      if (!Object.hasOwn(SKILL_FOLDERS, id)) throw new SkillRefused(`Unknown harness ${id}`);
      if (!SKILL_FOLDERS[id as SkillHarness]) throw new SkillRefused(`Which folder ${id} reads skills from is not known, so it cannot get this one`);
    }
    const idsOf = (harness?: string) => new Set(view.inventory.harnesses.flatMap(item => harness === undefined || item.id === harness ? item.accounts?.map(account => account.id) ?? [] : []));
    for (const harness of ['claude', 'codex'] as const) {
      const list = named && reachesAccount(named, harness) ? named.accounts[harness] : undefined, other = named?.accounts[harness === 'claude' ? 'codex' : 'claude'];
      // One that was chosen before and is gone since stays in the choice, and one of another computer when the same is said once more.
      for (const id of !list || list === 'all' ? [] : list) if (!(Array.isArray(other) && other.includes(id) ? idsOf() : idsOf(harness)).has(id) && !(earlier && (request.chosen || sameAllowed(named!, earlier)) && earlier.accounts[harness]?.includes(id))) throw new SkillRefused(`Unknown account ${id}; see ftown accounts list`);
    }

    const copies = await placesOf(view, name);
    const own = view.canonical(name);
    const { real, conflict } = how.tree ? { real: how.tree.root, conflict: [] } : later ? { real: own, conflict: [] } : await sourceOf(view, name, request.from, copies);
    if (!real && !conflict.length) throw new SkillRefused(`${name} cannot be read; repair it first`);
    let tree = how.tree ?? (real ? await readTree(real, !later).catch(error => {
      if (code(error) === 'ENOENT') throw new SkillRefused(`${shown(real)} is gone`);
      throw error instanceof SkillRefused ? new SkillRefused(`${name} cannot be shared: ${error.message}`) : error;
    }) : null);
    const answer = await base(view, 'share', name, tree);
    if (conflict.length) { answer.conflict = conflict; answer.digest = digestOf(conflict); return { answer, tree, steps: [], seen: [], commit: () => {} }; }
    if (!tree!.files.some(file => file.path === 'SKILL.md')) throw new SkillRefused(`${shown(real!)} has no SKILL.md`);
    const known = view.located.find(item => item.real === tree!.root)?.skill.name ?? await nameIn(tree!.root);
    if (known !== name) throw new SkillRefused(known ? `The skill in ${shown(real!)} is named ${known}, not ${name}` : `The name in SKILL.md of ${shown(real!)} cannot be read`);

    // A link of somebody who was not chosen goes only by a choice that was said with a plan which names it. An edit alone never takes one.
    const takes = older() ? 'older' : (mode === 'user' ? isSaid(request, how, entry) || (!!how.settled && goesBy(synced, how.settled.settings)) : how.takes ?? false);
    const folders = allowed ? await targets(view, allowed) : [];
    const sharedWith = computersFor(synced, request, how.over ?? []);
    // On another computer it can still be for somebody, and here for nobody.
    if (allowed && !folders.length) { if (mode === 'user' && sharedWith === 'here' && synced?.state !== 'shared') throw new SkillRefused('No harness was found that could read it'); answer.noneHere = true; }
    const installed = new Set(present(view).map(harness => harness.id));
    const linkText = (work: string) => relative(dirname(work), own);
    const steps: ChangeStep[] = [];
    const links: SharedEntry['links'] = [];
    const wanted: string[] = [];
    const recorded = new Map((entry?.links ?? []).map(link => [link.path, link]));
    const left = (path: string, reason: string) => { answer.left.push({ path: shown(path), reason }); };

    const inUse = tree!.root === own ? undefined : await exists(own) ? await readTree(own, false) : null;
    const current = inUse && syncHash(inUse);
    if (inUse || (inUse === null && request.backup !== undefined)) answer.brought = newScripts(inUse ? scriptsOf(inUse) : {}, scriptsOf(tree!)).slice(0, 500);
    /** What the new version takes the place of. */
    const replaced: SkillTree[] = inUse ? [inUse] : [];
    // An earlier version in place of other files, or of none. While nothing is shared, each harness folder has its own copy: one with other files is enough.
    const restored = request.backup !== undefined && (current ? current !== syncHash(tree!) : !copies.length || copies.some(copy => copy.skill.skill.hash !== tree!.hash));
    if (current !== undefined && current !== syncHash(tree!)) {
      steps.push({ path: own, next: view.hold(own), ...(current !== null && { aside: view.hold(own), old: { backup: 'shared' } }) });
      answer.steps.push({ path: shown(own), to: 'copy', was: current === null ? 'nothing' : 'folder', ...(current !== null && { note: DIFFERENT }) });
    }
    const put = async (path: string, work: string, differs = false) => {
      wanted.push(work);
      const target = linkText(work);
      const now = await wasOf(work);
      if (await isOwnLink(work, target)) { links.push({ path: work, target }); return; }
      steps.push({ path: work, next: view.hold(work), target, ...(now !== 'nothing' && { aside: view.hold(work), old: { backup: `${steps.length}-${basename(work)}` } }) });
      answer.steps.push({ path: shown(path), to: 'link', was: now, ...(differs && { note: DIFFERENT }) });
      links.push({ path: work, target });
    };

    // Not known who gets it here: nothing is added, and nothing is taken away.
    if (!allowed) links.push(...recorded.values());
    for (const copy of allowed ? copies : []) {
      const isTarget = folders.some(folder => folder.work === dirname(copy.work));
      const readers = copy.readers.filter(reader => installed.has(reader.harness));
      const inScope = isTarget || (readers.length > 0 && readers.every(reader => chosen(reader, allowed!)));
      const linked = await isOwnLink(copy.work, linkText(copy.work));
      if (linked) { if (inScope) await put(copy.path, copy.work); continue; }
      const equal = copy.skill.skill.hash === tree!.hash;
      if (copy.through) left(copy.path, 'it is reached through a link you made, so ftown does not change it');
      else if (!inScope && request.move && readers.length && !readers.some(reader => partly(reader, allowed!))) {
        steps.push({ path: copy.work, aside: view.hold(copy.work), old: { backup: `${steps.length}-${basename(copy.work)}` } });
        answer.steps.push({ path: shown(copy.path), to: 'nothing', was: await wasOf(copy.work), note: ['not chosen', ...equal ? [] : [DIFFERENT]].join('; ') });
      } else if (!inScope) {
        const why = readers.some(reader => partly(reader, allowed!)) ? 'not everybody who reads this folder was chosen' : readers.some(reader => reachesAccount(allowed!, reader.harness)) ? 'this account was not chosen' : 'its harnesses were not chosen';
        if (!equal || readers.length) left(copy.path, equal ? why : `${why}; its content differs`);
      }
      else if (later && recorded.has(copy.work)) { links.push(recorded.get(copy.work)!); left(copy.path, 'the link of ftown was changed'); }
      else if (later && !equal) left(copy.path, 'its content differs; share the skill again to pick one');
      else {
        // Behind a link of the user nothing goes away.
        if (request.backup !== undefined && (await lstat(copy.work)).isDirectory()) replaced.push(await readTree(copy.work, false));
        await put(copy.path, copy.work, !equal);
      }
    }
    if (replaced.length) {
      const next = new Set(contentFiles(tree!).map(file => file.path));
      answer.gone = [...new Set(replaced.flatMap(old => contentFiles(old).filter(file => !next.has(file.path)).map(file => file.path.split(sep).join('/'))))].slice(0, 500);
    }
    // An earlier version is only what travels: the .git and node_modules of today stay, as with a version from another computer.
    const today = request.backup === undefined ? undefined : inUse ?? replaced.find(old => old.files.length > contentFiles(old).length) ?? replaced[0];
    for (const old of replaced) if (today && old !== today && old.files.length > contentFiles(old).length) {
      const step = answer.steps.find(step => step.path === shown(old.root));
      if (step) step.note = [step.note, 'its .git, node_modules and the like are only in the backup afterwards'].filter(Boolean).join('; ');
    }
    if (today) tree = { ...tree!, files: contentFiles(tree!), folders: tree!.folders.filter(folder => !folder.path.split(sep).some(part => CLUTTER.has(part))) };
    for (const { root, work: folder } of folders) {
      // A copy under another folder name already serves this folder.
      if (copies.some(copy => dirname(copy.work) === folder && wanted.includes(copy.work))) continue;
      const work = join(folder, name);
      if (wanted.includes(work) || copies.some(copy => copy.work === work)) continue;
      if (later && recorded.has(work) && !await isOwnLink(work, linkText(work))) { links.push(recorded.get(work)!); left(join(root, name), 'the link of ftown was removed'); continue; }
      if (await wasOf(work) !== 'nothing' && !await isOwnLink(work, linkText(work))) {
        if (later) { left(join(root, name), 'something else has this name'); continue; }
        throw new SkillRefused(`${shown(join(root, name))} is something else with this name. Move or rename it first`);
      }
      await put(join(root, name), work);
    }
    const readersAt = async (folder: string): Promise<SkillReader[]> => {
      const found: SkillReader[] = [];
      for (const root of skillRoots(dirs, view.accounts)) if (await workPath(join(root.path, 'x')).then(dirname) === folder) mergeReaders(found, structuredClone(root.readers));
      return found;
    };
    for (const link of allowed ? recorded.values() : []) {
      if (wanted.includes(link.path) || links.some(other => other.path === link.path)) continue;
      if (mode === 'later' || how.keepLinks) { links.push(link); continue; }
      if (!await isOwnLink(link.path, link.target)) { if (await exists(link.path)) left(link.path, 'the link of ftown was changed'); continue; }
      const readers = await readersAt(dirname(link.path));
      const wants = readers.filter(reader => chosen(reader, allowed!));
      // Its program may only be missing from the PATH of whoever asks: the harness must not lose the skill for that. But not at the
      // cost of one that is here, reads the same folder and was not chosen.
      if (wants.length && !(takes === 'older' ? wants : readers).some(reader => installed.has(reader.harness))) {
        links.push(link);
        left(link.path, 'no harness that reads this folder was found; the link stays');
        continue;
      }
      if (!takes) { links.push(link); left(link.path, KEPT); continue; }
      steps.push({ path: link.path, aside: view.hold(link.path), old: { own: link.target } });
      answer.steps.push({ path: shown(link.path), to: 'nothing', was: 'own-link', note: wants.some(reader => installed.has(reader.harness)) ? `${wants.filter(reader => installed.has(reader.harness)).map(reader => reader.harness).join(', ')} gets it from another folder` : 'not chosen' });
    }
    const reached = new Set([...copies.filter(copy => wanted.includes(copy.work)).flatMap(copy => copy.readers.map(reader => reader.harness)),
      ...folders.flatMap(folder => readersOfFolder(folder.root))]);
    answer.alsoRead = [...reached].filter(id => installed.has(id) && allowed && !reachesAccount(allowed, id)).sort();
    const sync = how.sync ?? (mode === 'later' ? synced : sharedSync(view, request, tree!, settings, how, restored));
    const computersOf = (value: SyncedEntry | undefined) => value?.state === 'shared' ? value.computers : null;
    if (computersOf(sync) || computersOf(synced)) answer.sync = { computers: computersOf(sync), before: computersOf(synced), everywhere: false,
      // An earlier ftown left links to some who were not chosen: with a choice that is said anew they go, on every computer.
      ...(mode === 'user' && takes && synced && sync !== synced && isUnnamed(synced) && sync && namedIn(sync) && { kept: true as const }) };
    // Counted now: with the number, the lists name the choice for each computer.
    const last = sync?.state === 'shared' ? settingsIn(sync) : settings(UNCOUNTED);
    if (allowed) { const reach = knownReach(last); answer.goesTo = skillPerComputerSchema.parse(reach ? perComputer(reach) : { rest: allowed, on: [] }); }
    answer.nothing = !steps.length && !!entry && sameChoice(entry.harnesses, last.harnesses) && sameChoice(entry.accounts, last.accounts) && isDeepStrictEqual(entry.allowed, last.allowed) && entry.hash === tree!.hash && sync === synced;
    await writable(steps);
    const seen = await Promise.all(steps.map(step => fingerprint(step.path)));
    answer.digest = digestOf([name, harnesses, accounts, allowed, how.tree ? null : tree!.root, syncHash(tree!), steps, links, seen, sync && [sync.state, sync === synced, sync.computers, synced?.version, how.over?.map(other => other.version)]]);
    return { answer, tree, ...(today && { present: today }), steps, seen, commit: (record, now) => {
      const before = Object.hasOwn(record.skills, name) ? record.skills[name] : undefined;
      // Setup only adds links: an edit of the shared copy stays visible as one.
      const { harnesses, accounts, allowed } = last;
      record.skills[name] = (mode === 'later' || how.relink) && before ? { ...before, links } : { ...before, hash: tree!.hash, harnesses, accounts, allowed, links, by: sync?.by ?? bridgeId, sharedAt: before?.sharedAt ?? now, changedAt: now };
      delete record.removed[name];
      if (sync) setSync(record, name, sync.at ? sync : { ...sync, at: now });
    } };
  }

  /** Whether this request says who gets the skill, and not only what else is to change. */
  const isSaid = ({ harnesses, accounts, chosen }: SkillChangeRequest, { settled }: How, entry: SharedEntry | undefined) => settled ? settled.answers : !entry || [harnesses, accounts, chosen].some(value => value !== undefined);
  /** Whether the links here still have to follow the choice in `next`. */
  const isDue = (synced: SyncedEntry | undefined, next: Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach' | 'named'>) => { const named = namedIn(next); return !!named && !(synced?.righted && contains(synced.righted, named)); };
  /**
   * Whether somebody chose anew on an ftown before 0.30.142: a later version that comes with other harnesses or accounts than this computer knew. An older choice
   * with a newer edit is not later than what this computer has, so it is a question and does not come here. Its `chosen` cannot tell more:
   * a computer in between may have filled it in from an earlier choice of the same accounts.
   */
  const isOlders = (synced: SyncedEntry | undefined, next: Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach' | 'named'>): boolean => synced?.state === 'shared' && isUnnamed({ ...next, state: 'shared' })
    && !(sameChoice(synced.harnesses, next.harnesses) && sameChoice(synced.accounts, next.accounts));
  const goesBy = (synced: SyncedEntry | undefined, next: Parameters<typeof isOlders>[1]): boolean | 'older' => isDue(synced, next) || (isOlders(synced, next) && 'older');
  const rightedBy = (synced: SyncedEntry | undefined, next: Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach' | 'named'>) => { const named = namedIn(next); return named ? joinCounters(synced?.righted ?? {}, named) : synced?.righted; };
  /** The present settings of a skill, or those a skill starts with. */
  function presentSettings(record: SharedRecord, name: string): Settings {
    const synced = syncedAs(record, name), entry = Object.hasOwn(record.skills, name) ? record.skills[name] : undefined;
    return synced?.state === 'shared' ? settingsIn(synced) : entry ? { harnesses: entry.harnesses, accounts: entry.accounts, allowed: entry.allowed } : { harnesses: 'all', accounts: 'all' };
  }
  const settingsIn = ({ harnesses, accounts, reach }: SyncedEntry): Settings => ({ harnesses, accounts, reach });
  const computersFor = (synced: SyncedEntry | undefined, request: SkillChangeRequest, over: readonly SkillVersion[]) =>
    request.computers ?? (synced?.state === 'shared' ? synced.computers : over.find(version => version.state === 'shared')?.computers ?? 'here');
  /** For whom it is after this change, with the number that change gets. */
  function settingsOf(record: SharedRecord, request: SkillChangeRequest, how: How): (set: Numbered) => Settings {
    const { name, chosen, harnesses, accounts } = request;
    const synced = syncedAs(record, name), present = presentSettings(record, name), choice = choiceOfVersion(present);
    if (how.sync) { const sync = how.sync; return () => settingsIn(sync); }
    if (how.mode !== 'user') return () => present;
    const wanted = computersFor(synced, request, how.over ?? []), alone = wanted === 'here' && synced?.state !== 'shared';
    const listed = wanted === 'all' ? null : [...wanted === 'here' ? [] : wanted, bridgeId];
    const list = listed ?? 'all' as const, again = !!how.over?.length;
    const chosenFor = (from: Reach | SkillAllowed, wish: Parameters<typeof chosenReach>[1]) => (set: Numbered): Settings => {
      const reach = chosenReach(from, wish, list, set, again);
      if (!readReach(reach)) throw new SkillRefused('This is a choice for more computers and accounts than ftown can keep');
      return { ...oldChoice(reach), reach };
    };
    if (how.settled) { const { settings, answers } = how.settled; return settings.reach && answers ? chosenFor(settings.reach, { on: how.settled.names.map(ids => ({ for: ids, choice: allowedHere(settings.reach!, ids) ?? settings.reach!.rest })) }) : () => settings; }
    if (harnesses !== undefined || accounts !== undefined) {
      if ((choice.kind !== 'plain' || present.allowed) && (harnesses === undefined || accounts === undefined)) throw new SkillRefused(`${name} has a choice of its own for each computer. To replace it, choose both the harnesses and the accounts`);
      return () => ({ harnesses: harnesses ?? present.harnesses, accounts: accounts ?? present.accounts });
    }
    if (!chosen) {
      if (choice.kind === 'known') return chosenFor(choice.reach, { on: [] });
      const own = present.allowed;
      return own && !alone ? chosenFor(own, { on: [] }) : () => present;
    }
    const strange = listed ? chosen.on.filter(entry => entry.choice && !entry.for.some(id => listed.includes(id) || record.here?.includes(id))) : [];
    if (strange.length) throw new NotOnList(name, strange.map(entry => entry.for));
    const others = chosen.rest ?? chosen.later;
    if (choice.kind === 'lost' && !others) throw new SkillRefused(`It is not known who gets ${name}. Choose for every computer`);
    const from = choice.kind === 'known' ? choice.reach : choice.kind === 'lost' ? others! : present.allowed ?? allowedOf(present);
    const wish = withLater(from, chosen, (request.places ?? [[bridgeId]]).filter(ids => !listed || ids.some(id => listed.includes(id))));
    if (!alone) return chosenFor(from, wish);
    const allowed = allowedHere(chosenReach(from, wish, list, UNCOUNTED), [...record.here ?? [], bridgeId]);
    if (!allowed) throw new SkillRefused('Two different choices were made for this computer');
    const lists = oldLists([allowed]);
    return () => ({ ...lists, ...(!sameAllowed(allowed, allowedOf(lists)) && { allowed }) });
  }

  const isFirst = (synced: SyncedEntry): boolean => choiceOfVersion(synced).kind === 'lost' && synced.first === markerIn(synced.accounts);
  function setSync(record: SharedRecord, name: string, next: SyncedEntry): void {
    const old = record.sync && Object.hasOwn(record.sync, name) ? record.sync[name] : undefined, reach = knownReach(next), earlier = old && knownReach(old);
    const before = [...earlier && !(reach && marker(reach) === marker(earlier)) ? [earlier] : [], ...old?.before ?? []].slice(0, 10);
    // `filled` is noted only of the version of another computer. Taken over with it, this one would not know its own choice.
    const { reach: _reach, before: _before, filled: _filled, first, ...plain } = next as SyncedEntry & Pick<SkillVersion, 'filled'>, sync: SyncedEntry = { ...plain, ...(first && isFirst(next) && { first }), ...(reach && { reach }), ...(before.length > 0 && { before }) };
    if (older()) for (const key of ['reach', 'before', 'first', 'chosen', 'named', 'righted'] as const) delete sync[key];
    (record.sync ??= {})[name] = sync;
    record.place ??= { id: randomUUID(), seen: [bridgeId] };
  }
  const baseOf = (synced: SyncedEntry): SyncedEntry['base'] => synced.state === 'shared' ? { version: synced.edited, hash: synced.hash } : synced.base;
  /** The next version of this computer. Its key is kept with the entry: without the entry nobody can say which numbers it used. */
  function counted(synced: SyncedEntry | undefined, ...others: Counters[]): Pick<SyncedEntry, 'version' | 'keys' | 'retired'> {
    const key = synced?.keys?.[bridgeId] ?? newKey();
    return { version: nextCounters(key, synced?.version ?? {}, ...others), keys: { ...synced?.keys, [bridgeId]: key }, ...(synced?.retired && { retired: synced.retired }) };
  }
  /** With what its new number stands for. `over`: the versions it was chosen over. */
  const marked = <T extends SyncedEntry>(entry: T, over: readonly SkillVersion[] = []): T => ({ ...entry, marks: countedMarks(entry.keys![bridgeId], entry, ...over.map(version => version.marks)) });
  const newKey = () => `${bridgeId}.${randomBytes(4).toString('hex')}`;
  const renewed = (synced: SyncedEntry): SyncedEntry => ({ ...synced, keys: { [bridgeId]: newKey() }, retired: [...synced.retired ?? [], ...Object.values(synced.keys ?? {})].slice(-100) });
  /** With the retired keys. Once a version was counted under a present one, by any bridge of this home, only who has seen that version can be newer than it. */
  const ownVersion = (name: string, synced: SyncedEntry): OwnVersion => {
    const anew = Object.values(synced.keys ?? {}).some(key => synced.version[key]);
    return { ...versionOf(name, synced), ...(synced.before && { before: synced.before }), ...(synced.retired && (anew ? { retired: synced.retired } : { stale: synced.retired })), ...(synced.state === 'out' && synced.off && { off: synced.off }) };
  };
  async function heard(skills: SkillVersion[], mates: readonly string[] = [], passed: ReadonlyMap<string, readonly Reach[]> = new Map()): Promise<void> {
    const ids = [bridgeId, ...mates];
    /** Keys of this computer that they count higher than the record here, and that it does not know as retired. */
    const old = (record: SharedRecord) => skills.flatMap(({ name, version }) => {
      const synced = syncedAs(record, name);
      const higher = synced ? Object.keys(version).filter(key => ids.includes(key.slice(0, key.lastIndexOf('.'))) && !synced.retired?.includes(key) && version[key] > (synced.version[key] ?? 0)) : [];
      return higher.length ? [{ name, version, higher }] : [];
    });
    /** The same version, of which they know more: it came here through an ftown that knew no marks. */
    const more = (record: SharedRecord) => skills.flatMap(theirs => {
      const synced = theirs.marks && syncedAs(record, theirs.name);
      if (!synced || synced.state !== theirs.state || synced.hash !== theirs.hash || compareCounters(synced.version, theirs.version) !== 'equal' || !sameSettings(versionOf(theirs.name, synced), theirs)) return [];
      const marks = joinMarks(synced.version, synced.marks, theirs.marks);
      // One in the middle can have dropped that a person said it with a plan: then the links here did not follow yet.
      const named = namedIn(versionOf(theirs.name, synced)) || !namedIn(theirs) ? synced.named : theirs.named;
      return isDeepStrictEqual([marks, named], [synced.marks, synced.named]) ? [] : [{ name: theirs.name, marks, named }];
    });
    /** The choice for each computer that got lost on the way here. */
    const found = (record: SharedRecord) => [...new Set(skills.map(({ name }) => name))].flatMap(name => {
      const synced = syncedAs(record, name);
      if (synced?.state !== 'shared' || choiceOfVersion(synced).kind !== 'lost') return [];
      const { reach } = withReach(synced, [...synced.before ?? [], ...skills.flatMap(theirs => theirs.name === name ? knownReach(theirs) : []), ...passed.get(name) ?? []]);
      return reach && !unsaid.has(unsaidAs(name, reach)) ? [{ name, reach }] : [];
    });
    const unsaidAs = (name: string, reach: Reach) => JSON.stringify([name, marker(reach), [...ids].sort()]);
    const before = await readRecord(home);
    if (!old(before).length && !more(before).length && !found(before).length) return;
    await exclusively(async () => {
      await recover();
      const record = await readRecord(home);
      for (const { name, version, higher } of old(record)) {
        const synced = record.sync![name];
        // A key they have never heard of is newer than all of these. Any other one may come from the same old record.
        const next = Object.values(synced.keys ?? {}).some(key => synced.version[key] && !Object.hasOwn(version, key)) ? synced : renewed(synced);
        setSync(record, name, { ...next, retired: [...new Set([...next.retired ?? [], ...higher])].slice(-100) });
      }
      const later = more(record);
      for (const { name, marks, named } of later) setSync(record, name, { ...record.sync![name], marks, named });
      const names: Array<{ name: string; reach: Reach }> = [];
      for (const one of found(record)) if (await isUnsaid(record, one.name, one.reach, ids)) unsaid.add(unsaidAs(one.name, one.reach)); else names.push(one);
      for (const { name, reach } of names) setSync(record, name, { ...record.sync![name], reach });
      await writeRecord(home, record);
      await relink([...new Set([...names, ...later.filter(({ name }) => isDue(record.sync![name], record.sync![name]))].map(({ name }) => name))]);
    });
  }
  /** Found choices that stay out of the record, so that this is not looked at in every exchange. */
  const unsaid = new Set<string>();
  /**
   * The last place where a choice of another computer changes links here. One that was made only for computers added later, and does not name this
   * one, would take the skill from somebody, or give it to somebody, without a word: whoever made it did not know that this computer has the skill.
   * It stays unknown here then, in the record too, until a person chooses. decide() asks earlier, wherever it can see the choice.
   */
  async function isUnsaid(record: SharedRecord, name: string, reach: Reach, ids: readonly string[]): Promise<boolean> {
    const synced = record.sync![name], here = [...record.here ?? [], ...ids];
    if (!reach.later || isFirst(synced) || reach.on.some(entry => entry.for.some(id => here.includes(id)))) return false;
    try {
      const view = await look(), own = view.canonical(name);
      if (!await exists(own)) return true;
      return (await planShare(view, { action: 'share', name }, { mode: 'synced', relink: true, takes: true, tree: await readTree(own, false), sync: { ...synced, reach } })).steps.length > 0;
    } catch (error) { if (error instanceof SkillRefused) return true; throw error; }
  }
  /** Whether a person said who gets it here: by name, or for everybody. */
  const isSaidFor = (record: SharedRecord, next: Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach' | 'named'>): boolean => {
    const reach = knownReach(next), here = [...record.here ?? [], bridgeId];
    return reach ? !reach.later || reach.on.some(entry => entry.for.some(id => here.includes(id))) : !!namedIn(next);
  };
  /** The same choice with other files: where nobody said who gets the skill here, it stays unknown, and no link changes. */
  async function stillUnsaid(record: SharedRecord, name: string, next: Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach'>): Promise<boolean> {
    const synced = syncedAs(record, name), reach = knownReach(next);
    return !!reach && synced?.state === 'shared' && choiceOfVersion(synced).kind === 'lost' && markerIn(synced.accounts) === marker(reach) && isUnsaid(record, name, reach, [bridgeId]);
  }
  /** Puts the links right after it became known who gets these skills here. What cannot be done now is tried again with the next change. */
  async function relink(names: readonly string[], moved = false): Promise<void> {
    for (const name of names) try {
      const view = await look(), own = view.canonical(name), synced = syncedAs(view.record, name);
      if (synced?.state !== 'shared' || !await exists(own)) continue;
      const sync = { ...synced, righted: rightedBy(synced, synced) };
      const plan = await planShare(view, { action: 'share', name }, { mode: 'synced', relink: true, takes: moved || isDue(synced, synced), tree: await readTree(own, false), sync });
      if (plan.steps.length) await carryOut('share', name, plan);
      else if (!isDeepStrictEqual(sync.righted, synced.righted)) { setSync(view.record, name, sync); await writeRecord(home, view.record); }
    } catch (error) { if (!(error instanceof SkillRefused)) throw error; }
  }
  async function homeOf(mates: readonly string[], apart: readonly string[]): Promise<void> {
    if (!await exists(recordPath(home))) return;
    const here = ({ here: known = [] }: SharedRecord) => [...new Set([...known, bridgeId, ...mates])].filter(id => id === bridgeId || !apart.includes(id)).sort();
    const isKnown = (record: SharedRecord) => isDeepStrictEqual(record.here, here(record));
    if (isKnown(await readRecord(home))) return;
    await exclusively(async () => {
      await recover();
      const record = await readRecord(home);
      if (isKnown(record)) return;
      record.here = here(record);
      await writeRecord(home, record);
      await relink(Object.entries(record.sync ?? {}).flatMap(([name, synced]) => synced.state === 'shared' && knownReach(synced) ? [name] : []), true);
    });
  }
  /**
   * The version a share by the user makes; the present one when nothing about it changes. `restored`: the user chose an
   * earlier version. That is an edit, also when its files are those of the synced version and only an edit in between is undone.
   */
  function sharedSync(view: View, request: SkillChangeRequest, tree: SkillTree, settings: (set: Numbered) => Settings, { over = [], settled }: How, restored: boolean): SyncedEntry | undefined {
    const synced = syncedAs(view.record, request.name);
    const active = synced?.state === 'shared';
    const wanted = computersFor(synced, request, over);
    if (wanted === 'here' && !active) return synced;
    if (!synced && Object.keys(view.record.sync ?? {}).length >= MAX_SYNCED) throw new SkillRefused(`More than ${MAX_SYNCED.toLocaleString('en')} skills were synced from this computer; ftown cannot follow more`);
    const computers = wanted === 'all' ? wanted : [...new Set([...wanted === 'here' ? [] : wanted, bridgeId])].sort();
    const hash = syncHash(tree);
    const { harnesses: before, accounts: were } = settings(UNCOUNTED);
    const said = isSaid(request, { mode: 'user', settled }, recordedAs(view, request.name));
    // The same again, but nobody has said it with a plan that names what goes: links of others can still be there, here and on other computers.
    const renews = !older() && active && said && isUnnamed(synced);
    if (active && !over.length && !restored && synced.hash === hash && sameChoice(synced.computers, computers) && sameChoice(synced.harnesses, before) && sameChoice(synced.accounts, were) && !renews) return synced;
    const scripts = scriptsOf(tree);
    // It must not claim the files of the version that ended the syncing here; numbers of its old key may be in use without its knowing.
    const ended = synced?.state === 'out' || synced?.state === 'stopped';
    const files = ended ? synced.base ?? { version: {}, hash: '' } : synced && { version: synced.edited, hash: synced.hash };
    const next = counted(ended ? { ...renewed(synced), version: files!.version } : synced, ...over.map(version => version.version));
    const key = next.keys![bridgeId], { harnesses, accounts, reach } = settings({ key, n: next.version[key] });
    // Also after leaving or an end: one that was away then may still sync the earlier version.
    const former = formerOf(synced, over);
    const version = { harnesses, accounts, reach, named: settled && !settled.answers ? settled.settings.named : said ? namedAs({ [key]: next.version[key] }, { harnesses, accounts }) : synced?.named };
    return fitting(marked({ ...synced, ...next, former, state: 'shared' as const, edited: files && !over.length && !restored && files.hash === hash ? files.version : next.version, base: undefined, start: active ? synced.start : next.version,
      hash, content: tree.hash, computers, ...version, righted: said || settled ? rightedBy(synced, version) : synced?.righted, chosen: settled && !settled.answers ? settled.settings.chosen
        : active && !over.length && !renews && sameChoice(synced.computers, computers) && sameChoice(synced.harnesses, harnesses) && sameChoice(synced.accounts, accounts) ? chosenOf(versionOf(request.name, synced)) : { [key]: next.version[key] },
      by: bridgeId, at: 0, scripts, brought: synced ? newScripts(synced.scripts, scripts) : [] }, over));
  }
  const readersOfFolder = (root: string): string[] => Object.entries(SKILL_FOLDERS).flatMap(([id, folders]) => folders?.user(dirs).some(path => resolve(path) === resolve(root)) ? [id] : []);
  async function nameIn(root: string): Promise<string | null> {
    const file = await open(join(root, 'SKILL.md'), 'r');
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
      return readFrontMatter(buffer.toString('utf8', 0, bytesRead))?.name || basename(root);
    } finally { await file.close(); }
  }

  async function planEnd(view: View, action: 'unshare' | 'remove', name: string, how: { everywhere?: boolean; over?: SkillVersion[]; on?: readonly string[]; sync?: SyncedEntry } = {}): Promise<Plan> {
    const entry = recordedAs(view, name);
    if (!entry) throw new SkillRefused(`${name} is not shared`);
    const own = view.canonical(name);
    const there = await exists(own);
    // Always what the shared copy holds now, with every edit since it was shared.
    const tree = there ? await readTree(own, false).catch(() => null) : null;
    const linked = (await Promise.all(entry.links.map(link => isOwnLink(link.path, link.target)))).some(Boolean);
    // Without links and without a copy only the record is left to clear.
    if (there ? !tree?.files.some(file => file.path === 'SKILL.md') : linked)
      throw new SkillRefused(`The shared copy ${shown(own)} is ${there ? 'damaged: its SKILL.md or another file cannot be read' : 'gone'}. Nothing was changed. Put it back, or share the skill again with --from and a folder that has it; backups are in ${shown(backupFolder(home))}`);
    const answer = await base(view, action, name, tree);
    const steps: ChangeStep[] = [];
    for (const link of entry.links) {
      if (!await isOwnLink(link.path, link.target)) { answer.left.push({ path: shown(link.path), reason: await exists(link.path) ? 'it was changed since, so it is no longer a link of ftown' : 'it was removed since' }); continue; }
      const hold = view.hold(link.path);
      steps.push({ path: link.path, aside: hold, old: { own: link.target }, ...(action === 'unshare' && { next: hold }) });
      answer.steps.push({ path: shown(link.path), to: action === 'unshare' ? 'copy' : 'nothing', was: 'own-link' });
    }
    for (const place of await placesOf(view, name)) {
      if (steps.some(step => step.path === place.work)) continue;
      if (place.skill.real !== own) {
        if (action === 'remove') answer.left.push({ path: shown(place.path), reason: 'it is a copy of its own, not a link of ftown, so it stays' });
        continue;
      }
      // A link the user made to the shared copy would point to nothing.
      const known = answer.left.findIndex(left => left.path === shown(place.work) || left.path === shown(place.path));
      if (known >= 0) answer.left.splice(known, 1);
      if (action === 'remove') answer.left.push({ path: shown(place.path), reason: 'it is your own link to the shared copy; it points to nothing afterwards' });
      else if (place.through) throw new SkillRefused(`${shown(place.path)} leads to the shared copy through a link you made, and would point to nothing. Nothing was changed. Remove that link first`);
      else {
        const hold = view.hold(place.work);
        steps.push({ path: place.work, aside: hold, next: hold, old: { backup: `${steps.length}-${basename(place.work)}` } });
        answer.steps.push({ path: shown(place.path), to: 'copy', was: 'link', note: 'a link you made' });
      }
    }
    if (there) { steps.push({ path: own, aside: view.hold(own), old: { backup: 'shared' } }); answer.steps.push({ path: shown(own), to: 'nothing', was: 'folder' }); }
    await writable(steps);
    const seen = await Promise.all(steps.map(step => fingerprint(step.path)));
    const synced = syncedAs(view.record, name);
    const active = synced?.state === 'shared';
    if (active) answer.sync = { computers: null, before: synced.computers, everywhere: !!how.everywhere, ...(how.over && notListed(synced, how.over, how.on)) };
    const next = counted(synced, ...(how.over ?? []).map(other => other.version));
    if (synced) fitting({ ...synced, ...next });
    answer.digest = digestOf([action, name, tree?.hash, steps, seen, active && [synced.version, how.over?.map(other => other.version), !!how.everywhere]]);
    return { answer, tree, steps, seen, commit: (record, now) => {
      delete record.skills[name];
      if (action === 'remove') record.removed[name] = { hash: tree?.hash ?? entry.hash, at: now, by: how.sync?.by ?? bridgeId };
      if (how.sync) setSync(record, name, how.sync);
      else if (active) setSync(record, name, how.everywhere ? marked({ ...synced, base: baseOf(synced), former: formerOf(synced, how.over ?? []), state: action === 'remove' ? 'removed' : 'stopped', ...next, by: bridgeId, at: now }, how.over) : { ...synced, state: 'left' });
    } };
  }

  /** Whoever the versions of an answer were for hears of it: one that is not on the list any more, or never was, would wait for ever. */
  const formerOf = (synced: SyncedEntry | undefined, over: readonly SkillVersion[]) => union(...synced ? [synced.former, synced.computers] : [], ...over.flatMap(other => other.state === 'shared' ? [other.former, other.computers] : []));
  /** The computers in the question that a removal does not reach, because its list does not name them. */
  const notListed = (synced: SyncedEntry, over: readonly SkillVersion[], on: readonly string[] = []) => {
    const keeps = [...new Set([...on.filter((_, index) => over[index].state === 'shared'), ...over.flatMap(({ state, computers }) => state !== 'shared' || computers === 'all' ? [] : computers)])].filter(id => !isFor(synced, id)).sort();
    return keeps.length ? { keeps } : {};
  };

  /** Deletes copies and links that ftown does not share. What a link points to is never touched. */
  async function planDelete(view: View, { name, copies: only, everywhere }: SkillChangeRequest): Promise<Plan> {
    if (everywhere) throw new SkillRefused(`${name} is not synced from here, so it can only be deleted on this computer`);
    // Another skill can be in a folder of this name; that one stays.
    const places = (await placesOf(view, name)).filter(place => place.skill.skill.name === name).sort((a, b) => a.path < b.path ? -1 : 1);
    if (!places.length) {
      const other = view.located.find(entry => entry.skill.name === name && entry.skill.source !== 'user');
      if (other) throw new SkillRefused(`${name} ${SOURCE_REASON[other.skill.source as keyof typeof SOURCE_REASON]}. ${DELETE_WHERE[other.skill.source as keyof typeof SOURCE_REASON]}`);
      throw new SkillRefused(`No skill named ${name} was found in the skill folders of this computer. A skill of a project is a file of that project: delete it there`);
    }
    const wanted = only && new Set(await Promise.all(only.map(path => workPath(resolve(path.startsWith('~/') ? home + path.slice(1) : path)))));
    for (const path of wanted ?? []) if (!places.some(place => place.work === path)) throw new SkillRefused(`${name} is not at ${shown(path)}. Nothing was changed; look at it again`);
    const chosen = places.filter(place => !place.through && (!wanted || wanted.has(place.work)));
    const links = new Map<string, string>();
    for (const { work } of places) { const link = await readlink(work).catch(() => null); if (link !== null) links.set(work, shown(resolve(dirname(work), link))); }
    const OUTSIDE = 'it is in a folder that a link in the skills folder leads to; delete it there';
    if (!chosen.length) throw new SkillRefused(`${shown((places.find(place => !wanted || wanted.has(place.work)) ?? places[0]).path)} is not deleted: ${OUTSIDE}`);
    const goes = new Set(chosen.filter(place => !links.has(place.work)).map(place => place.work));
    const trees = await Promise.all([...goes].map(path => readTree(path, false).catch(() => null)));
    for (const [index, path] of [...goes].entries()) if (trees[index]?.special.length) throw new SkillRefused(`${shown(path)} has ${plainText(trees[index]!.special[0], 200)}, a pipe, socket or device. A backup cannot keep that, so nothing was deleted. Take it out first`);
    const answer = await base(view, 'remove', name, trees.length && trees.every(tree => tree && tree.hash === trees[0]?.hash) ? trees[0] : null);
    answer.copies = places.filter(place => !place.through).map(({ path, work }) => ({ path: shown(path), ...(links.has(work) && { link: links.get(work)! }), chosen: chosen.some(place => place.work === work) }));
    const steps: ChangeStep[] = [];
    for (const place of places) {
      const { path, work, skill } = place, link = links.get(work);
      if (!chosen.includes(place)) {
        answer.left.push({ path: shown(path), reason: place.through ? OUTSIDE : link !== undefined && skill.real && goes.has(skill.real) ? 'this link stays, but points to nothing afterwards' : 'you did not choose it' });
        continue;
      }
      steps.push({ path: work, aside: view.hold(work), old: { backup: `${steps.length}-${basename(work)}` } });
      const tree = link === undefined ? trees[[...goes].indexOf(work)] : null;
      answer.steps.push({ path: shown(path), to: 'nothing', was: link === undefined ? 'folder' : 'link', ...(link !== undefined
        ? { note: plainText(skill.real && goes.has(skill.real) ? `it leads to ${link}` : `${link} stays`, 200) }
        : !tree?.files.some(file => file.path === 'SKILL.md') && { note: 'it has no readable SKILL.md, so only the backup folder has it afterwards' }) });
    }
    await writable(steps, 'Change the permission first');
    const seen = await Promise.all(steps.map(step => fingerprint(step.path)));
    answer.digest = digestOf(['delete', name, steps, seen, answer.left]);
    return { answer, tree: null, own: true, steps, seen, commit: (record, now) => { record.removed[name] = { hash: trees[0]?.hash ?? '', at: now, by: bridgeId }; } };
  }

  /** Puts back what one deletion took, at exactly the places it was. */
  async function planBack(view: View, name: string, id: string): Promise<Plan> {
    const places = await deletedPlaces(home, name, id);
    if (!places) throw new SkillRefused(`Where this version of ${name} was is not known. Share it instead`);
    const steps: ChangeStep[] = [], trees: Array<SkillTree | undefined> = [], shows: SkillChangeAnswer['steps'] = [];
    for (const place of places) {
      if (!view.inRoot(place.path) || await workPath(place.path) !== place.path) throw new SkillRefused(`${shown(place.path)} is in no skills folder of this computer any more. Nothing was changed. Share the version instead`);
      if (await exists(place.path)) throw new SkillRefused(`${shown(place.path)} is there again. Nothing was changed. Delete that one first, or share the version instead`);
      const link = 'link' in place;
      steps.push({ path: place.path, next: view.hold(place.path), ...(link && { target: place.link }) });
      const tree = link ? undefined : await readTree(place.from, false);
      // Links keep their text: it was written for the place they go back to, not for the backup.
      for (const file of tree?.files ?? []) if (file.link !== undefined) file.link = await readlink(join(tree!.root, file.path));
      trees.push(tree);
      shows.push({ path: shown(place.path), to: 'copy', was: 'nothing', ...(link && { note: plainText(`a link to ${shown(resolve(dirname(place.path), place.link))}`, 200) }) });
    }
    const all = trees.filter(tree => tree !== undefined);
    const answer = await base(view, 'share', name, all.every(tree => tree.hash === all[0].hash) ? all[0] : null);
    Object.assign(answer, { steps: shows, back: true });
    await writable(steps, 'Change the permission first');
    answer.digest = digestOf(['back', name, id, steps, all.map(tree => tree.hash)]);
    return { answer, tree: all[0], trees, steps, seen: steps.map(() => 'nothing'), commit: record => { delete record.removed[name]; } };
  }

  /** Keeps a removal that another computer changed the skill against. Only while no skill of that name is here: a new one is what the user keeps then. */
  async function planStayRemoved(view: View, name: string, over: SkillVersion[], on: readonly string[]): Promise<Plan> {
    const synced = syncedAs(view.record, name)!;
    const answer = await base(view, 'remove', name, null);
    answer.sync = { computers: null, before: synced.computers, everywhere: true, ...notListed(synced, over, on) };
    const next = counted(synced, ...over.map(other => other.version));
    fitting({ ...synced, ...next });
    answer.digest = digestOf(['stay removed', name, synced.version, over.map(other => other.version)]);
    return { answer, tree: null, steps: [], seen: [], commit: (record, now) => setSync(record, name, marked({ ...synced, ...next, former: formerOf(synced, over), by: bridgeId, at: now }, over)) };
  }

  async function planPick(view: View, request: SkillChangeRequest, { over, on, theirs, tree }: Picked): Promise<Plan> {
    const { name } = request;
    const synced = syncedAs(view.record, name), mine = synced && versionOf(name, synced);
    // Said anew, not one of the two: it is chosen like any other, and is newer than all of them.
    const anew = request.chosen !== undefined || request.computers !== undefined || request.harnesses !== undefined || request.accounts !== undefined;
    const held = over.map((version, index) => ({ version, id: on[index] })), own = mine && { version: mine, id: bridgeId }, there = held.find(({ version }) => version === theirs);
    const kept = there ? keptSettings(there, [...own ? [own] : [], ...held.filter(other => other !== there)]) : own?.version.state === 'shared' && !anew ? keptSettings(own, held) : undefined;
    // Nobody can agree to a choice that is not known: then it is the one that is, and the plan names what every computer gets by it.
    const isLost = ({ version }: HeldVersion) => !!version.filled || choiceOfVersion(version).kind === 'lost', isShared = ({ version }: HeldVersion) => version.state === 'shared' && !isHidden(version), one = there ?? own;
    if (kept?.answers && one && isShared(one) && isLost(one)) {
      const known = [...own ? [own] : [], ...held].filter(other => other !== one && isShared(other) && !isLost(other));
      if (known.length) {
        if (known.some(({ version }) => version.hash === one.version.hash) || !known.every(({ version }) => sameSettings(version, known[0].version))) throw new SkillRefused(`It is not known who gets ${name} by the choice of ${there ? 'that computer' : 'this computer'}, so it cannot be used. Use the other one, or choose anew who gets it`);
        kept.settings = keptSettings(known[0], []).settings;
      } else if ([...own ? [own] : [], ...held].some(other => other !== one && isShared(other) && !sameSettings(other.version, one.version))) throw new SkillRefused(`It is not known who gets ${name} by either choice, so none of them can be used. Choose anew who gets it`);
    }
    if (kept && !kept.answers && await stillUnsaid(view.record, name, kept.settings)) kept.settings = { ...kept.settings, reach: undefined };
    const settled = kept && { ...kept, names: [bridgeId, ...on].filter(id => isFor(kept.settings, id)).map(id => [id]) };
    const plan = theirs?.state === 'removed' ? await planEnd(view, 'remove', name, { everywhere: true, over, on })
      : theirs ? await planShare(view, { ...request, computers: settled!.settings.computers },
        { mode: 'user', over, settled, tree: await withIgnored(view, name, tree!) })
        : request.from === undefined && syncedAs(view.record, name)?.state === 'removed' && !recordedAs(view, name) && !(await placesOf(view, name)).length ? await planStayRemoved(view, name, over, on)
          : await planShare(view, settled ? { ...request, computers: settled.settings.computers } : request, { mode: 'user', over, settled });
    if (plan.answer.sync && !anew) plan.answer.sync.picked = theirs ? 'there' : 'here';
    return plan;
  }
  /** The fetched files with what never travels, such as .git, from the copy here. */
  async function withIgnored(view: View, name: string, files: SkillTree): Promise<SkillTree> {
    const own = view.canonical(name);
    if (!recordedAs(view, name) || !await exists(own)) return files;
    await keepIgnored(await readTree(own, false), files.root);
    return readTree(files.root, false);
  }

  async function change(request: SkillChangeRequest, picked?: Picked): Promise<SkillChangeAnswer> {
    let action = request.action as SkillChange;
    const { recovered, unfinished: waiting } = await recover();
    const view = await look();
    if (request.copies && recordedAs(view, request.name)) throw new SkillRefused(`${request.name} is shared now, so it goes as a whole. Nothing was changed; look at it again`);
    const plan = picked ? await planPick(view, request, picked) : request.back ? await planBack(view, request.name, request.backup!) : action === 'remove' && !recordedAs(view, request.name) ? await planDelete(view, request) : action === 'share' ? await planShare(view, request.backup === undefined ? request : { ...request, from: await kept(request.name, request.backup) }) : await planEnd(view, action, request.name, { everywhere: request.everywhere });
    action = plan.answer.action;
    const answer = { ...plan.answer, ...(recovered && { recovered }), ...(waiting && { unfinished: true }) };
    // What the plan says of other computers is part of what a person agrees to.
    if (request.bound !== undefined) answer.digest = digestOf([answer.digest, request.bound]);
    if (request.expect === undefined || answer.conflict.length || answer.nothing) return answer;
    if (request.expect !== answer.digest) throw new SkillRefused('Something changed since this was shown. Nothing was done; look at it again');
    const { unfinished } = await carryOut(action, request.name, plan);
    return { ...answer, done: true, backup: plan.answer.backup, ...((unfinished || waiting) && { unfinished: true }) };
  }

  // --- Between computers -----------------------------------------------------------------------------------------

  /** Edits seen but not yet at rest, by skill. */
  const resting = new Map<string, { hash: string; since: number }>();
  /** The last complete look at each shared copy: hashing 20 MB again is only needed when a file date, size or permission moved. */
  const looks = new Map<string, { stamp: string; tree?: SkillTree; refused?: string }>();

  async function stampOf(root: string): Promise<string> {
    const lines: string[] = [];
    const pending = [''];
    for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
      for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
        if (CLUTTER.has(entry.name)) continue;
        const name = join(folder, entry.name);
        const info = await lstat(join(root, name), { bigint: true });
        lines.push(`${name}\0${info.mode} ${info.size} ${info.mtimeNs} ${info.ctimeNs} ${info.ino}`);
        if (lines.length > 20_000) return randomUUID();
        if (info.isDirectory()) pending.push(name);
      }
    }
    return lines.sort().join('\n');
  }
  async function lookAt(name: string): Promise<{ tree?: SkillTree; refused?: string; gone?: true }> {
    const own = sharedFolder(home, name);
    if (!await exists(own)) return { gone: true, refused: 'Its shared copy is gone. Share it again with --from and a folder that has it; backups are in ' + shown(backupFolder(home)) };
    const stamp = await stampOf(own);
    const known = looks.get(name);
    if (known?.stamp === stamp) return known;
    const found = await readTree(own, 'content').then((tree): { tree?: SkillTree; refused?: string } => tree.files.some(file => file.path === 'SKILL.md') ? { tree } : { refused: 'It has no SKILL.md' },
      error => { if (error instanceof SkillRefused) return { refused: error.message }; throw error; });
    // Changed while it was read: the next look reads it again.
    if (await stampOf(own) === stamp) looks.set(name, { stamp, ...found }); else looks.delete(name);
    return found;
  }

  /** `look` counts no edit. `held` neither, for one who holds the lock: then nothing is changing, and to wait would never end. `tries`: a change by ftown itself moves the folder aside and puts the new one there. Then it is neither gone nor edited: this looks again when that change has ended. */
  async function current(edited: 'settled' | 'now' | 'look' | 'held' = 'settled', tries = 3): Promise<Pick<SkillListing, 'place' | 'skills' | 'problems'>> {
    // Most computers sync nothing: leave no trace there.
    if (!await exists(recordPath(home))) return { place: null, skills: [], problems: [] };
    let record = await readRecord(home);
    const problems: SyncProblem[] = [], counts = edited === 'settled' || edited === 'now';
    const editing = (name: string): SyncProblem => ({ name, kind: 'editing', text: 'It was edited a moment ago; the edit goes to the other computers when it has been the same for half a minute' });
    /** The files that count as an edit, by name. */ const edits = new Map<string, string>();
    for (const name of Object.keys(record.sync ?? {})) {
      const synced = syncedAs(record, name)!;
      if (synced.state !== 'shared') continue;
      // It can also go while it is read, or be back already.
      const mayWait = edited !== 'held' && tries > 0;
      const { tree, refused, gone } = await lookAt(name).catch((error): Awaited<ReturnType<typeof lookAt>> => { if (mayWait && code(error) === 'ENOENT') return { gone: true }; throw error; });
      const hash = tree && syncHash(tree);
      if (hash === synced.hash) { resting.delete(name); continue; }
      // The new files are there a moment before the record says so: that is no edit.
      if (mayWait && ((gone && refused === undefined) || await exists(journalPath(home)) || (gone && await exists(sharedFolder(home, name))) || (await readRecord(home)).operation !== record.operation)) {
        // A page has to show something, also when the lock is held for long.
        const free = await exclusively(async () => true).catch(error => { if (edited === 'look') return false; throw error; });
        return current(edited, free ? tries - 1 : 0);
      }
      if (hash === undefined) { problems.push({ name, kind: 'refused', text: refused! }); continue; }
      const seen = resting.get(name);
      if (edited === 'now' || (edited === 'settled' && seen?.hash === hash && clock() - seen.since >= settleMs)) { edits.set(name, hash); continue; }
      if (counts && seen?.hash !== hash) resting.set(name, { hash, since: clock() });
      problems.push(editing(name));
    }
    const unseen = counts && record.place && !record.place.seen.includes(bridgeId);
    if (edits.size || unseen) await exclusively(async () => {
      await recover();
      record = await readRecord(home);
      for (const [name, before] of edits) {
        const synced = syncedAs(record, name);
        if (synced?.state !== 'shared') continue;
        // Looked at again: an interrupted change that was undone just now had put other files there.
        const { tree, refused } = await lookAt(name);
        if (refused !== undefined) { problems.push({ name, kind: 'refused', text: refused }); continue; }
        const hash = syncHash(tree!);
        if (synced.hash === hash) continue;
        if (edited !== 'now' && hash !== before) { resting.set(name, { hash, since: clock() }); problems.push(editing(name)); continue; }
        const scripts = scriptsOf(tree!), at = clock();
        resting.delete(name);
        const next = counted(synced);
        setSync(record, name, marked({ ...synced, ...next, chosen: chosenOf(versionOf(name, synced)), edited: next.version, hash, content: tree!.hash, by: bridgeId, at, scripts, brought: newScripts(synced.scripts, scripts) }));
        record.skills[name] = { ...record.skills[name], hash: tree!.hash, by: bridgeId, changedAt: at };
      }
      if (record.place && !record.place.seen.includes(bridgeId)) record.place = { ...record.place, seen: [...record.place.seen, bridgeId].slice(-100) };
      await writeRecord(home, record);
    });
    return { place: record.place ?? null, problems, skills: Object.keys(record.sync ?? {}).sort().map(name => ownVersion(name, syncedAs(record, name)!)) };
  }

  /** Makes a version of another computer the one here. Never replaces anything the user has not shared or has edited since. */
  async function take(from: string, sent: SkillVersion, files: SkillTree | null): Promise<Taken> {
    const { name } = sent;
    const problem = (kind: SyncProblem['kind'], text: string): SyncProblem => ({ name, kind, text });
    const edited = problem('editing', 'It was edited on this computer; the edit is looked at first');
    const different = problem('different', 'Another skill of this name is there');
    await recover();
    const view = await look();
    const synced = syncedAs(view.record, name);
    const mine = synced && ownVersion(name, synced), theirs = withReach(sent, [synced?.reach, ...synced?.before ?? []]);
    const decision = decide(mine, theirs, bridgeId, from);
    if (decision !== 'take' && decision !== 'join') return 'nothing';
    // With its marks as they are, also when it has none: the own ones were made for another version, and would claim to be all there is to know.
    const { name: _name, ...target } = decision === 'join' ? joinVersions(mine!, theirs) : { ...theirs, marks: theirs.marks, reach: theirs.reach, named: theirs.named, chosen: theirs.chosen ?? (mine?.state === 'shared' && sameSettings(mine, theirs) ? chosenOf(mine) : undefined) };
    if (target.state === 'shared' && isFor(target, bridgeId) && await stillUnsaid(view.record, name, target)) target.reach = undefined;
    fitting({ ...synced, ...target, scripts: {}, brought: [] });
    if (!synced && Object.keys(view.record.sync ?? {}).length >= MAX_SYNCED) return problem('refused', `More than ${MAX_SYNCED.toLocaleString('en')} skills are synced; ftown cannot follow more`);
    const active = mine?.state === 'shared';
    const own = view.canonical(name);
    let present: SkillTree | null = null;
    if (active) {
      if (!await exists(own)) return problem('refused', 'Its shared copy is gone');
      present = await readTree(own, false);
      if (syncHash(present) !== mine.hash) return edited;
    }
    let plan: Plan;
    if (target.state !== 'shared' || !isFor(target, bridgeId)) {
      const sync: SyncedEntry = target.state === 'shared' ? { ...synced!, base: baseOf(synced!), state: 'out', version: theirs.version, marks: undefined, off: { by: theirs.by, at: clock() } } : { ...synced!, base: baseOf(synced!), ...target };
      if (!active) {
        setSync(view.record, name, sync);
        await writeRecord(home, view.record);
        return 'done';
      }
      plan = await planEnd(view, target.state === 'removed' ? 'remove' : 'unshare', name, { sync });
    } else {
      let tree = active && mine.hash === target.hash ? present : null;
      if (!active) {
        if (view.located.some(entry => entry.skill.source === 'ftown' && entry.skill.name === name)) return problem('refused', `${name} ${SOURCE_REASON.ftown}`);
        const copies = (await placesOf(view, name)).map(place => place.skill);
        const shared = recordedAs(view, name) && view.located.find(entry => entry.real === own);
        if (shared) copies.push(shared);
        if (copies.some(copy => copy.skill.hash !== target.content)) return different;
        const same = copies.length ? await readTree(copies[0].real!, false) : null;
        if (same && syncHash(same) === target.hash) tree = same;
      }
      if (!tree && !files) return 'files';
      tree ??= active ? await withIgnored(view, name, files!) : files!;
      const scripts = scriptsOf(tree);
      const brought = synced?.hash === target.hash ? synced.brought : tree === files || active ? newScripts(synced?.scripts ?? {}, scripts) : [];
      plan = await planShare(view, { action: 'share', name },
        { mode: 'synced', tree, takes: goesBy(synced, target), keepLinks: !active && !isSaidFor(view.record, target), sync: { ...synced, ...target, righted: rightedBy(synced, target), scripts, brought, first: !active || isFirst(synced!) ? markerIn(target.accounts) : undefined } });
    }
    // After the plan took its fingerprints: from here on an edit makes the change fail and be put back.
    for (const { path, old, aside } of plan.steps) {
      if (!aside || !old || !('backup' in old)) continue;
      const there = await readTree(path, false);
      if (active && path === own ? syncHash(there) !== mine.hash : ![target.content, mine?.content].includes(there.hash)) return active ? edited : different;
    }
    await carryOut(plan.answer.action, name, { ...plan, by: theirs.by });
    return 'done';
  }

  const sync: SharedSync = {
    heard,
    home: homeOf,
    current,
    details: async () => { const record = await readRecord(home); return new Map(Object.entries(record.sync ?? {}).map(([name, entry]) => [name, { brought: entry.brought, links: Object.hasOwn(record.skills, name) ? record.skills[name].links.map(link => shown(link.path)) : [] }])); },
    take: (from, theirs, files) => !skillNameSchema.safeParse(theirs.name).success ? Promise.resolve({ name: theirs.name, kind: 'refused', text: 'Its name cannot be a folder name' })
      : exclusively(() => take(from, theirs, files).catch((error): SyncProblem => {
        if (error instanceof SkillRefused) return { name: theirs.name, kind: 'refused', text: error.message };
        throw error;
      })),
    pack: async (name, hash, to) => {
      if (!skillNameSchema.safeParse(name).success) throw new SkillRefused('This skill is not synced here');
      const synced = syncedAs(await readRecord(home), name);
      if (synced?.state !== 'shared' || synced.hash !== hash || !isFor(synced, to)) throw new SkillRefused('This version is not here any more');
      const tree = await readTree(sharedFolder(home, name), 'content');
      if (syncHash(tree) !== hash) throw new SkillRefused('This version is not here any more');
      return packSkill(tree);
    },
    pick: (request, picked) => exclusively(() => change(request, picked)),
    compare: async (name, theirs, where) => {
      const view = await look();
      const own = view.canonical(name);
      const here = recordedAs(view, name) && await exists(own) ? own : (await placesOf(view, name))[0]?.skill.real;
      if (!here) throw new SkillRefused(`No skill named ${name} was found on this computer`);
      const tree = await readTree(here, false);
      const version = (letter: string, path: string, shared: boolean, of: SkillTree) => ({ letter, paths: [path], shared, files: contentFiles(of).length, modifiedAt: letter === 'A' ? of.modifiedAt : null });
      return { bridgeId, name, versions: [version('A', shown(here), here === own, tree), version('B', where, true, theirs)],
        comparisons: [{ from: 'A', to: 'B', ...await compareTrees(tree, theirs, { texts: 0, chars: 0 }) }], unreadable: [] };
    },
  };

  return {
    sync, clean,
    changing: () => busy > 0,
    request: request => {
      if (request.action === 'clean') return Promise.reject(new SkillRefused('Earlier versions are cleaned up only by a running bridge'));
      if (request.action === 'backups' && !request.name) return backups('');
      if (!skillNameSchema.safeParse(request.name).success) return Promise.reject(new SkillRefused('This is not a skill name ftown can use as a folder name'));
      if (request.pick !== undefined) return Promise.reject(new SkillRefused('Computers are compared only by a running bridge'));
      if (request.action === 'backups') return backups(request.name);
      return request.action === 'diff' ? request.backup === undefined ? diff(request.name) : diffWithBackup(request.name, request.backup) : exclusively(() => change(request));
    },
    resume: async () => {
      if (!await exists(journalPath(home)) && !(await unfinishedPaths(home)).length) return null;
      return exclusively(async () => { const { recovered: ended } = await recover(); return ended ? `${ended.action} ${ended.name} was ${ended.result}${ended.kept ? `; what was edited meanwhile is in ${ended.kept}` : ''}` : null; });
    },
    catchUp: async () => {
      // Most computers share nothing: leave no trace there.
      if (!await exists(recordPath(home)) && !await exists(journalPath(home))) return [];
      return exclusively(async () => {
        const notes: string[] = [];
        const { recovered, unfinished } = await recover();
        if (recovered) notes.push(`${recovered.name}: an interrupted ${recovered.action} was ${recovered.result}${recovered.kept ? `; what was edited meanwhile is in ${recovered.kept}` : ''}`);
        if (unfinished) notes.push('some old folders could not be moved to the backup yet; see ftown skills list');
        const names = Object.keys((await readRecord(home)).skills);
        if (!names.length) return notes;
        const view = await look();
        for (const name of names) {
          try {
            if (!await exists(view.canonical(name))) { notes.push(`${name}: its shared copy is gone`); continue; }
            const plan = await planShare(view, { action: 'share', name }, { mode: 'later' });
            for (const { path, reason } of plan.answer.left) notes.push(`${name}: ${path} was left as it is: ${reason}`);
            if (plan.steps.length) { await carryOut('share', name, plan); notes.push(`${name}: linked into ${plan.answer.steps.map(step => step.path).join(', ')}`); }
          } catch (error) { notes.push(`${name}: ${text(error)}`); }
        }
        return notes;
      });
    },
  };

  async function backups(name: string): Promise<SkillBackupsAnswer> {
    // What had to wait is missing in this list. That it still cannot be written is no reason to show nothing.
    if ((await unfinishedPaths(home)).length) await exclusively(recover).catch(() => undefined);
    const view = await look();
    const named = (name: string) => view.located.filter(entry => entry.skill.source === 'user' && (entry.skill.name === name || entry.places.some(place => basename(place.path) === name)));
    if (!name) return { bridgeId, name, ...await backupNames(home, name => named(name).length > 0), versions: [], more: 0 };
    const own = view.canonical(name);
    const shared = view.located.find(entry => entry.real === own), hashes = new Set((shared ? [shared] : named(name)).map(entry => entry.skill.hash));
    // Copies with different files: no version is the one in use.
    return { bridgeId, name, skills: [], bytes: 0, ...await backupsOf(home, name, hashes.size === 1 ? [...hashes][0] : null, shown) };
  }
  async function clean(request: SkillChangeRequest, asked: () => Promise<ReadonlySet<string> | null> = async () => null): Promise<SkillCleanAnswer> {
    const answer = await exclusively(async () => {
      // On a full disk a change can wait for room that only a clean-up makes: its backup is known, so the rest can go.
      await recover().catch(error => { if (code((error as Error).cause) !== 'ENOSPC') throw error; });
      const journals = [await readJournal(home), ...await Promise.all((await unfinishedPaths(home)).map(path => readJournal(home, path)))];
      const record = await readRecord(home);
      const view = await look();
      const root = await realpath(backupFolder(home)).catch(() => backupFolder(home));
      const places = (await Promise.all(view.located.flatMap(entry => entry.places.map(async ({ path }) => {
        const real = await realpath(path).catch(() => null);
        return real === null ? [] : [{ real, path: shown(path), entry }];
      })))).flat();
      const named = new Set(places.filter(({ real, entry }) => entry.skill.source === 'user' && entry.skill.hash !== null && !insideAnyCase(root, real)).flatMap(({ path, entry }) => [foldName(entry.skill.name), foldName(basename(path))]));
      const names = await asked();
      const plan = await planCleanup(bridgeId, home, { what: request.what!, before: request.before, last: request.last }, { root,
        changes: new Set([...journals.map(journal => journal?.backup), record.recovered?.kept].flatMap(path => path === undefined ? [] : [basename(path)])),
        questions: new Set([...names ?? Object.keys(record.sync ?? {})].map(foldName)), places, isHere: name => named.has(foldName(name)) }, clock());
      if (request.expect === undefined) return plan.answer;
      if (request.expect !== plan.answer.digest) throw new SkillRefused('The earlier versions changed since you looked. Nothing was deleted; look at the plan again');
      const failed = await moveOut(plan, checkpoint, shown, text);
      return { ...plan.answer, done: true, ...(failed.length && { failed }) };
    });
    if (!answer.done) return answer;
    // Without the lock: nothing knows these folders any more, and other changes need not wait.
    const deleting = deleteMoved(home, checkpoint, shown, text).catch(error => [{ path: shown(cleaningFolder(home)), text: text(error) }]);
    let end: NodeJS.Timeout | undefined;
    const more = await Promise.race([deleting, new Promise<null>(resolve => { end = setTimeout(resolve, freeMs, null); })]).finally(() => clearTimeout(end));
    const failed = [...answer.failed ?? [], ...more ?? []].slice(0, 50);
    return { ...answer, ...(more === null && { freeing: true }), ...(failed.length && { failed }) };
  }
  async function kept(name: string, id: string): Promise<string> {
    const path = await backupPath(home, name, id);
    if (!path) throw new SkillRefused(`There is no such earlier version of ${name}`);
    return path;
  }
  async function diffWithBackup(name: string, id: string): Promise<SkillDiffAnswer> {
    const path = await kept(name, id);
    return sync.compare(name, await readTree(path, false), shown(path));
  }
  async function diff(name: string): Promise<SkillDiffAnswer> {
    const view = await look();
    const own = view.canonical(name);
    const found = view.located.filter(entry => entry.skill.source !== 'system' && (entry.skill.name === name || entry.places.some(place => basename(place.path) === name)));
    if (!found.length) throw new SkillRefused(`No skill named ${name} was found on this computer`);
    return { bridgeId, name, ...await diffSkills(found, own, shown) };
  }
}

const chosenSchema = skillPerComputerSchema.partial({ rest: true }).extend({ later: skillAllowedSchema.optional() }).strict().refine(({ on, rest, later }) => { if (rest && later) return false; const ids = on.flatMap(entry => entry.for); return new Set(ids).size === ids.length; });
const sawSchema = z.object({ mark: z.string().max(64).nullable(), other: z.string().max(64).optional(), shows: z.array(z.array(z.string().min(1).max(200)).min(1).max(100)).max(1_000) }).strict();
/** Checks a request from another program or computer. */
export function skillChangeRequest(value: unknown): SkillChangeRequest {
  const { action, name, from, harnesses, accounts, chosen, move, computers, everywhere, pick, against, backup, back, copies, expect, what, before, last, saw, ...rest } = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const choice = (list: unknown) => list === undefined || list === 'all' || (Array.isArray(list) && list.length > 0 && list.length <= 200 && list.every(id => typeof id === 'string' && /^[a-z0-9-]{1,32}$/.test(id)));
  const computer = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 200;
  if ((computers !== undefined && computers !== 'here' && computers !== 'all' && !(Array.isArray(computers) && computers.length > 0 && computers.length <= 1_000 && computers.every(computer)))
    || (everywhere !== undefined && (everywhere !== true || (action !== 'unshare' && action !== 'remove'))) || (action !== 'share' && (computers !== undefined || pick !== undefined))
    || (against !== undefined && (action !== 'diff' || !computer(against)))
    || (pick !== undefined && (!computer(pick) || (from !== undefined && pick !== 'here') || (pick !== 'here' && [harnesses, accounts, computers].some(value => value !== undefined))))) throw new Error('Invalid skills request');
  if ((back !== undefined && (back !== true || action !== 'share' || backup === undefined || [harnesses, accounts, computers].some(value => value !== undefined)))
    || (copies !== undefined && (action !== 'remove' || everywhere !== undefined || !Array.isArray(copies) || !copies.length || copies.length > 500 || !copies.every(path => typeof path === 'string' && /^(~\/|\/)/.test(path) && path.length <= 4_096 && !path.includes('\0'))))) throw new Error('Invalid skills request');
  if (action === 'clean' ? name !== '' || !SKILL_CLEAN_CHOICES.includes(what as SkillCleanChoice) || (before !== undefined && (what !== 'older' || !Number.isSafeInteger(before) || (before as number) < 0))
      || (last !== undefined && last !== 'all' && !(Array.isArray(last) && last.length <= 1_000 && last.every(name => skillNameSchema.safeParse(name).success)))
    : [what, before, last].some(value => value !== undefined)) throw new Error('Invalid skills request');
  const seen = saw === undefined ? undefined : sawSchema.safeParse(saw).data;
  if (saw !== undefined && (!seen || ['diff', 'backups', 'clean'].includes(action as string))) throw new Error('Invalid skills request');
  const choices = chosen === undefined ? undefined : chosenSchema.safeParse(chosen).data;
  if ((chosen !== undefined && (!choices || action !== 'share' || [harnesses, accounts, back].some(value => value !== undefined) || (pick !== undefined && pick !== 'here'))) || (move !== undefined && (move !== true || action !== 'share' || back !== undefined || (pick !== undefined && (pick !== 'here' || [harnesses, accounts, computers, chosen].every(value => value === undefined)))))) throw new Error('Invalid skills request');
  if (Object.keys(rest).length || !['share', 'unshare', 'remove', 'diff', 'backups', 'clean'].includes(action as string) || typeof name !== 'string'
    || (from !== undefined && (typeof from !== 'string' || !from || from.length > 4_096 || from.includes('\0')))
    || !choice(harnesses) || !choice(accounts) || (expect !== undefined && (typeof expect !== 'string' || !/^[a-f0-9]{64}$/.test(expect)))
    || (backup !== undefined && (typeof backup !== 'string' || !backup || backup.length > 400 || (action !== 'share' && action !== 'diff') || [from, against, pick].some(value => value !== undefined)))
    || (action !== 'share' && (from !== undefined || harnesses !== undefined || accounts !== undefined)) || ((action === 'diff' || action === 'backups') && expect !== undefined)) throw new Error('Invalid skills request');
  return { action, name, ...(from !== undefined && { from }), ...(harnesses !== undefined && { harnesses }), ...(accounts !== undefined && { accounts }), ...(choices && { chosen: choices }), ...(move !== undefined && { move }), ...(computers !== undefined && { computers }), ...(everywhere !== undefined && { everywhere }), ...(back !== undefined && { back }), ...(copies !== undefined && { copies: copies as string[] }), ...(pick !== undefined && { pick }), ...(against !== undefined && { against }), ...(backup !== undefined && { backup }), ...(expect !== undefined && { expect }), ...(seen && { saw: seen }), ...(what !== undefined && { what }), ...(before !== undefined && { before }), ...(last !== undefined && { last }) } as SkillChangeRequest;
}
