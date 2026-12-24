import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, cp, lstat, mkdir, open, readlink, realpath, readdir, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessAccount } from './accounts.js';
import { locateSkills, mergeReaders, type LocatedSkill, type ScanOptions } from './skill-inventory.js';
import { readFrontMatter } from './skill-front-matter.js';
import { SKILL_FOLDERS, accountDirs, skillRoots, type SkillHarness } from './skill-roots.js';
import { copyTree, fingerprint, readTree, SkillRefused, type SkillTree } from './skill-tree.js';
import { backupFolder, isOwnLink, journalPath, readJournal, readRecord, recordPath, sharedFolder, skillNameSchema, syncFolder, unfinishedPaths, writeJson,
  type ChangeStep, type Journal, type SharedEntry, type SharedRecord } from './shared-skills-record.js';
import { plainText, SKILL_PATH_CHARS, type SkillChange, type SkillChangeAnswer, type SkillChangeRequest, type SkillChoice, type SkillDiffAnswer, type SkillInventory, type SkillReader } from './skills-protocol.js';
import { diffSkills } from './skill-diff.js';

export interface SharingOptions extends Omit<ScanOptions, 'project' | 'changing'> {
  /** Tests stop or fail a change here. */ checkpoint?: (step: string) => void | Promise<void>;
  /** Called when folders may have changed. */ onChange?: () => void;
  /** How long to wait for a change by another process. */ lockMs?: number;
}
export interface SkillSharing {
  request(request: SkillChangeRequest): Promise<SkillChangeAnswer | SkillDiffAnswer>;
  /** Links shared skills into the folders of a harness or account that came later. Returns what the user should know. */
  catchUp(): Promise<string[]>;
  /** Finishes or undoes a change that was interrupted, touching only the places it names. Null: there was none. */
  resume(): Promise<string | null>;
  changing(): boolean;
}

/** A path to change: `path` as the harness knows it, `work` with the links of its parent folders resolved. */
interface Place { path: string; work: string; readers: LocatedSkill['places'][number]['readers']; skill: LocatedSkill; /** Reached through a link inside the skills folder. */ through: boolean }
interface Target { root: string; work: string }
interface Plan { answer: SkillChangeAnswer; tree: SkillTree | null; steps: ChangeStep[]; /** Fingerprint of what each step replaces. */ seen: string[]; commit: (record: SharedRecord, now: number) => void }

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

const OWN_DISK = (folder: string) => `${folder} is a disk or mount of its own, so a skill in it cannot be exchanged in one step`;
const DIFFERENT = 'its content is different';
const SOURCE_REASON = { ftown: 'is part of ftown, which updates it', plugin: 'comes from a plugin, which manages it', 'claude.ai': 'comes from claude.ai, which manages it',
  project: 'belongs to a project and is shared with that project', system: 'was installed by an administrator' } as const;

export function createSkillSharing(options: SharingOptions): SkillSharing {
  const { bridgeId, home = homedir(), env = process.env, checkpoint = () => {}, onChange = () => {}, lockMs = 10_000 } = options;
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
      catch (error) { throw new Error(`An interrupted change (${journal.action} ${journal.name}) cannot be undone yet: ${text(error)}. Nothing is lost; the next skills change tries again`); }
    }
    const recovered = { action: journal.action, name: journal.name, result: committed ? 'finished' as const : 'undone' as const };
    // Only a notice for the list: the work is done without it.
    await readRecord(home).then(record => writeJson(recordPath(home), { ...record, recovered: { ...recovered, at: Date.now(), ...(kept && { kept }) } })).catch(() => undefined);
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
        await writeJson(join(backup, 'backup.json'), { version: 1, action, name, at, places: await Promise.all(kept.map(async step => {
          const link = await readlink(step.path).catch(() => null);
          return { path: step.path, kept: (step.old as { backup: string }).backup, ...(link !== null && { link }) };
        })) });
        plan.answer.backup = shown(backup);
      }
      for (const step of steps) {
        if (!step.next) continue;
        await mkdir(dirname(step.path), { recursive: true });
        await mkdir(dirname(step.next), { recursive: true });
        if (step.target !== undefined) await symlink(step.target, step.next);
        else { await copyTree(plan.tree!, step.next); step.made = await fingerprint(step.next, true); }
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
      await writeJson(recordPath(home), record);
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

  interface View { inventory: SkillInventory; located: LocatedSkill[]; accounts: HarnessAccount[]; record: SharedRecord; canonical: (name: string) => string; /** Where to prepare a change of this path: on its disk, but outside every skills folder. */ hold: (path: string) => string }
  async function look(): Promise<View> {
    const record = await readRecord(home);
    const base = await workPath(sharedFolder(home, 'x')).then(dirname);
    const found = await locateSkills({ ...options, home, env, changing: () => true });
    const roots = await Promise.all(skillRoots(dirs, found.accounts).map(root => workPath(join(root.path, 'x')).then(dirname)));
    const outermost = (path: string) => roots.filter(root => within(root, path)).sort((a, b) => a.length - b.length)[0] ?? dirname(path);
    return { ...found, record, canonical: name => join(base, name), hold: path => dirname(outermost(path)) };
  }

  const recordedAs = (view: View, name: string): SharedEntry | undefined => Object.hasOwn(view.record.skills, name) ? view.record.skills[name] : undefined;

  /** Whether the chosen harnesses and accounts include this reader completely. */
  const chosen = (reader: { harness: string; accounts?: string[] }, harnesses: SkillChoice, accounts: SkillChoice) =>
    (harnesses === 'all' || harnesses.includes(reader.harness)) && (!reader.accounts || accounts === 'all' || reader.accounts.every(id => accounts.includes(id)));

  /** Harnesses that count as present: their program was found, or the user registered an account for them. */
  const present = (view: View) => view.inventory.harnesses.filter(({ installed, accounts }) => installed || (accounts?.length ?? 0) > 1);

  /** The folders that get a link: the folder most harnesses share when all its readers are chosen, otherwise each harness's own. */
  async function targets(view: View, harnesses: SkillChoice, accounts: SkillChoice): Promise<Target[]> {
    const agents = join(home, '.agents', 'skills');
    const roots = new Set<string>();
    const here = present(view).filter(harness => harness.known);
    const wanted = harnesses === 'all' ? here.map(harness => harness.id) : harnesses;
    const readsAgents = (id: string) => SKILL_FOLDERS[id as SkillHarness]?.user(dirs).includes(agents) ?? false;
    const wide = here.filter(harness => readsAgents(harness.id)).every(({ id, accounts: own }) =>
      chosen({ harness: id, ...(own && { accounts: own.map(account => account.id) }) }, harnesses, accounts));
    for (const id of wanted) {
      const folders = SKILL_FOLDERS[id as SkillHarness];
      if (!folders) continue;
      if (wide && readsAgents(id)) roots.add(agents);
      else if (folders.account) {
        for (const { account, dir } of accountDirs(folders.account.harness, dirs, view.accounts)) if (accounts === 'all' || accounts.includes(account)) roots.add(join(dir, 'skills'));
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

  async function writable(steps: readonly ChangeStep[]): Promise<void> {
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
    if (refused.size) throw new SkillRefused(`No permission to write to ${[...refused].join(', ')}. Nothing was changed. Change the permission, or choose harnesses that do not use it`);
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

  async function planShare(view: View, request: SkillChangeRequest, later = false): Promise<Plan> {
    const { name } = request;
    const entry = recordedAs(view, name);
    const alike = [...Object.keys(view.record.skills), ...await readdir(sharedFolder(home)).catch(() => [])].find(other => other !== name && other.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase());
    if (!entry && alike) throw new SkillRefused(`${alike} is shared already, and some disks take ${name} for the same name. Rename one of them first`);
    const harnesses = request.harnesses ?? entry?.harnesses ?? 'all';
    const accounts = request.accounts ?? entry?.accounts ?? 'all';
    for (const id of harnesses === 'all' ? [] : harnesses) {
      if (!Object.hasOwn(SKILL_FOLDERS, id)) throw new SkillRefused(`Unknown harness ${id}`);
      if (!SKILL_FOLDERS[id as SkillHarness]) throw new SkillRefused(`Which folder ${id} reads skills from is not known, so it cannot get this one`);
    }
    const ids = new Set(view.inventory.harnesses.flatMap(harness => harness.accounts?.map(account => account.id) ?? []));
    for (const id of accounts === 'all' ? [] : accounts) if (!ids.has(id)) throw new SkillRefused(`Unknown account ${id}; see ftown accounts list`);

    const copies = await placesOf(view, name);
    const own = view.canonical(name);
    const { real, conflict } = later ? { real: own, conflict: [] } : await sourceOf(view, name, request.from, copies);
    if (!real && !conflict.length) throw new SkillRefused(`${name} cannot be read; repair it first`);
    const tree = real ? await readTree(real, !later).catch(error => {
      if (code(error) === 'ENOENT') throw new SkillRefused(`${shown(real)} is gone`);
      throw error instanceof SkillRefused ? new SkillRefused(`${name} cannot be shared: ${error.message}`) : error;
    }) : null;
    const answer = await base(view, 'share', name, tree);
    if (conflict.length) { answer.conflict = conflict; answer.digest = digestOf(conflict); return { answer, tree, steps: [], seen: [], commit: () => {} }; }
    if (!tree!.files.some(file => file.path === 'SKILL.md')) throw new SkillRefused(`${shown(real!)} has no SKILL.md`);
    const known = view.located.find(item => item.real === tree!.root)?.skill.name ?? await nameIn(tree!.root);
    if (known !== name) throw new SkillRefused(known ? `The skill in ${shown(real!)} is named ${known}, not ${name}` : `The name in SKILL.md of ${shown(real!)} cannot be read`);

    const folders = await targets(view, harnesses, accounts);
    if (!folders.length) throw new SkillRefused('No harness was found that could read it');
    const installed = new Set(present(view).map(harness => harness.id));
    const linkText = (work: string) => relative(dirname(work), own);
    const steps: ChangeStep[] = [];
    const links: SharedEntry['links'] = [];
    const wanted: string[] = [];
    const recorded = new Map((entry?.links ?? []).map(link => [link.path, link]));
    const left = (path: string, reason: string) => { answer.left.push({ path: shown(path), reason }); };

    const current = await exists(own) ? view.located.find(item => item.real === own)?.skill.hash ?? (await readTree(own, false)).hash : null;
    if (tree!.root !== own && current !== tree!.hash) {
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

    for (const copy of copies) {
      const isTarget = folders.some(folder => folder.work === dirname(copy.work));
      const readers = copy.readers.filter(reader => installed.has(reader.harness));
      const inScope = isTarget || (readers.length > 0 && readers.every(reader => chosen(reader, harnesses, accounts)));
      const linked = await isOwnLink(copy.work, linkText(copy.work));
      if (linked) { if (inScope) await put(copy.path, copy.work); continue; }
      const equal = copy.skill.skill.hash === tree!.hash;
      if (copy.through) left(copy.path, 'it is reached through a link you made, so ftown does not change it');
      else if (!inScope) { if (!equal || readers.length) left(copy.path, equal ? 'its harnesses were not chosen' : 'its harnesses were not chosen; its content differs'); }
      else if (later && recorded.has(copy.work)) { links.push(recorded.get(copy.work)!); left(copy.path, 'the link of ftown was changed'); }
      else if (later && !equal) left(copy.path, 'its content differs; share the skill again to pick one');
      else await put(copy.path, copy.work, !equal);
    }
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
    for (const link of recorded.values()) {
      if (wanted.includes(link.path) || links.some(other => other.path === link.path)) continue;
      if (later) { links.push(link); continue; }
      if (!await isOwnLink(link.path, link.target)) { if (await exists(link.path)) left(link.path, 'the link of ftown was changed'); continue; }
      const readers = await readersAt(dirname(link.path));
      const wants = readers.filter(reader => chosen(reader, harnesses, accounts));
      // Its program may only be missing from the PATH of whoever asks: the harness must not lose the skill for that.
      if (wants.length && !wants.some(reader => installed.has(reader.harness))) {
        links.push(link);
        left(link.path, 'no harness that reads this folder was found; the link stays');
        continue;
      }
      steps.push({ path: link.path, aside: view.hold(link.path), old: { own: link.target } });
      answer.steps.push({ path: shown(link.path), to: 'nothing', was: 'own-link', note: wants.length ? `${wants.map(reader => reader.harness).join(', ')} gets it from another folder` : 'not chosen' });
    }
    const reached = new Set([...copies.filter(copy => wanted.includes(copy.work)).flatMap(copy => copy.readers.map(reader => reader.harness)),
      ...folders.flatMap(folder => readersOfFolder(folder.root))]);
    answer.alsoRead = [...reached].filter(id => installed.has(id) && harnesses !== 'all' && !harnesses.includes(id)).sort();
    answer.nothing = !steps.length && !!entry && same(entry.harnesses, harnesses) && same(entry.accounts, accounts) && entry.hash === tree!.hash;
    await writable(steps);
    const seen = await Promise.all(steps.map(step => fingerprint(step.path)));
    answer.digest = digestOf([name, harnesses, accounts, tree!.root, tree!.hash, steps, links, seen]);
    return { answer, tree, steps, seen, commit: (record, now) => {
      const before = Object.hasOwn(record.skills, name) ? record.skills[name] : undefined;
      // Setup only adds links: an edit of the shared copy stays visible as one.
      record.skills[name] = later && before ? { ...before, links } : { ...before, hash: tree!.hash, harnesses, accounts, links, by: bridgeId, sharedAt: before?.sharedAt ?? now, changedAt: now };
      delete record.removed[name];
    } };
  }
  const same = (a: SkillChoice, b: SkillChoice) => JSON.stringify(a === 'all' ? a : [...a].sort()) === JSON.stringify(b === 'all' ? b : [...b].sort());
  const readersOfFolder = (root: string): string[] => Object.entries(SKILL_FOLDERS).flatMap(([id, folders]) => folders?.user(dirs).some(path => resolve(path) === resolve(root)) ? [id] : []);
  async function nameIn(root: string): Promise<string | null> {
    const file = await open(join(root, 'SKILL.md'), 'r');
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
      return readFrontMatter(buffer.toString('utf8', 0, bytesRead))?.name || basename(root);
    } finally { await file.close(); }
  }

  async function planEnd(view: View, action: 'unshare' | 'remove', name: string): Promise<Plan> {
    const entry = recordedAs(view, name);
    if (!entry) throw new SkillRefused(action === 'remove' ? `${name} is not shared. ftown removes only skills it shares; delete the folder yourself, or share it first` : `${name} is not shared`);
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
    answer.digest = digestOf([action, name, tree?.hash, steps, seen]);
    return { answer, tree, steps, seen, commit: (record, now) => {
      delete record.skills[name];
      if (action === 'remove') record.removed[name] = { hash: tree?.hash ?? entry.hash, at: now, by: bridgeId };
    } };
  }

  async function change(request: SkillChangeRequest): Promise<SkillChangeAnswer> {
    const action = request.action as SkillChange;
    const { recovered, unfinished: waiting } = await recover();
    const view = await look();
    const plan = action === 'share' ? await planShare(view, request) : await planEnd(view, action, request.name);
    const answer = { ...plan.answer, ...(recovered && { recovered }), ...(waiting && { unfinished: true }) };
    if (request.expect === undefined || answer.conflict.length || answer.nothing) return answer;
    if (request.expect !== answer.digest) throw new SkillRefused('Something changed since this was shown. Nothing was done; look at it again');
    const { unfinished } = await carryOut(action, request.name, plan);
    return { ...answer, done: true, backup: plan.answer.backup, ...((unfinished || waiting) && { unfinished: true }) };
  }

  return {
    changing: () => busy > 0,
    request: request => {
      if (!skillNameSchema.safeParse(request.name).success) return Promise.reject(new SkillRefused('This is not a skill name ftown can use as a folder name'));
      return request.action === 'diff' ? diff(request.name) : exclusively(() => change(request));
    },
    resume: async () => {
      if (!await exists(journalPath(home))) return null;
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
            const plan = await planShare(view, { action: 'share', name }, true);
            for (const { path, reason } of plan.answer.left) notes.push(`${name}: ${path} was left as it is: ${reason}`);
            if (plan.steps.length) { await carryOut('share', name, plan); notes.push(`${name}: linked into ${plan.answer.steps.map(step => step.path).join(', ')}`); }
          } catch (error) { notes.push(`${name}: ${text(error)}`); }
        }
        return notes;
      });
    },
  };

  async function diff(name: string): Promise<SkillDiffAnswer> {
    const view = await look();
    const own = view.canonical(name);
    const found = view.located.filter(entry => entry.skill.source !== 'system' && (entry.skill.name === name || entry.places.some(place => basename(place.path) === name)));
    if (!found.length) throw new SkillRefused(`No skill named ${name} was found on this computer`);
    return { bridgeId, name, ...await diffSkills(found, own, shown) };
  }
}

/** Checks a request from another program or computer. */
export function skillChangeRequest(value: unknown): SkillChangeRequest {
  const { action, name, from, harnesses, accounts, expect, ...rest } = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const choice = (list: unknown) => list === undefined || list === 'all' || (Array.isArray(list) && list.length > 0 && list.length <= 200 && list.every(id => typeof id === 'string' && /^[a-z0-9-]{1,32}$/.test(id)));
  if (Object.keys(rest).length || !['share', 'unshare', 'remove', 'diff'].includes(action as string) || typeof name !== 'string'
    || (from !== undefined && (typeof from !== 'string' || !from || from.length > 4_096 || from.includes('\0')))
    || !choice(harnesses) || !choice(accounts) || (expect !== undefined && (typeof expect !== 'string' || !/^[a-f0-9]{64}$/.test(expect)))
    || (action !== 'share' && (from !== undefined || harnesses !== undefined || accounts !== undefined)) || (action === 'diff' && expect !== undefined)) throw new Error('Invalid skills request');
  return { action, name, ...(from !== undefined && { from }), ...(harnesses !== undefined && { harnesses }), ...(accounts !== undefined && { accounts }), ...(expect !== undefined && { expect }) } as SkillChangeRequest;
}
