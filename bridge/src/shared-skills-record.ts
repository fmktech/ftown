import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { SKILL_CHANGES, SKILL_NAME_CHARS, type SkillInventory, skillAllowedSchema } from './skills-protocol.js';
import { reachSchema, countersSchema, placeSchema, versionFields } from './skill-sync-protocol.js';
import { SkillRefused } from './skill-tree.js';

/** ftown's record of the skills it keeps once per computer in ~/.ftown/shared-skills and links from the harness folders. */
export const sharedFolder = (home: string, name = '') => join(home, '.ftown', 'shared-skills', name);
export const recordPath = (home: string) => join(home, '.ftown', 'shared-skills.json');
export const journalPath = (home: string) => join(home, '.ftown', 'shared-skills', '.pending.json');
/** Changes that are made, but whose old folders could not be moved to the backup yet. */
export async function unfinishedPaths(home: string): Promise<string[]> {
  const names = await readdir(sharedFolder(home)).catch(error => { if (absent(error)) return [] as string[]; throw error; });
  return names.filter(name => /^\.unfinished-[0-9a-f-]+\.json$/.test(name)).map(name => sharedFolder(home, name));
}
export const backupFolder = (home: string) => join(home, '.ftown', 'skill-backups');

/** Also a folder name on every system: no separators, no leading dot, nothing a shell or terminal treats specially. */
export const skillNameSchema = z.string().max(SKILL_NAME_CHARS).regex(/^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M} ._-]*[\p{L}\p{N}\p{M}_-])?$/u);
const choice = z.union([z.literal('all'), z.array(z.string()).max(200)]);
const time = z.number().int().nonnegative();
/** Unknown fields are kept, so a later ftown can add what sharing between computers needs. */
const entrySchema = z.looseObject({
  /** Content when this computer last shared it. A different content now is an edit. */ hash: z.string(),
  harnesses: choice, accounts: choice, /** Of a skill on this computer alone, when the two lists cannot say it. */ allowed: skillAllowedSchema.optional(),
  /** Links ftown made. `target` is the exact link text: any other text is someone else's link. */
  links: z.array(z.looseObject({ path: z.string(), target: z.string() })),
  sharedAt: time, changedAt: time, by: z.string(),
});
/** What syncing between computers needs to know of a skill. Kept beside `skills`, so it outlives the skill and an older ftown. */
const syncedSchema = z.looseObject({ ...versionFields,
  /** The scripts of this version, by path. */ scripts: z.record(z.string(), z.string()),
  /** After the end of syncing: the version of the files that stayed here, which need not be those of the version that ended it. */
  base: z.object({ version: countersSchema, hash: z.string() }).optional(),
  /** The key each bridge of this home counts under; see `countersSchema`. */ keys: z.record(z.string(), z.string()).optional(),
  /** With `out`: since when that is known here. `by` made the last change of that version; who shortened the list is not known. */ off: z.object({ by: z.string(), at: time }).optional(),
  /** Choices for each computer that it had before, newest first: another computer may have lost one of them on the way. */ before: z.array(reachSchema).optional().catch(undefined),
  /** The lost choice (its marker) with which the skill first came here: nobody here had it before, so what is chosen for later computers is meant for this one. */ first: z.string().optional().catch(undefined),
  /** The choice (its numbers in `named` or `reach`) for which the links here were last put right: no later edit takes a link for it again. */ righted: countersSchema.optional().catch(undefined),
  /** Keys it counted under before. */ retired: z.array(z.string()).optional(),
  /** Scripts that are new or changed since the version this computer had before. */ brought: z.array(z.string()),
});
const recordSchema = z.looseObject({
  version: z.literal(1),
  /** The last change that was completed; tells an interrupted one which side of its commit it is on. */ operation: z.string().nullable(),
  skills: z.record(skillNameSchema, entrySchema),
  /** How the last interrupted change ended, until the next change. */
  recovered: z.looseObject({ action: z.enum(SKILL_CHANGES), name: z.string(), result: z.enum(['finished', 'undone']), at: time, kept: z.string().optional() }).optional(),
  /** Removed on purpose, so another computer does not bring them back. */
  removed: z.record(skillNameSchema, z.looseObject({ hash: z.string(), at: time, by: z.string() })),
  /** Ids of the bridges that use this home, as far as one of them found out: they have one choice of accounts. */ here: z.array(z.string()).optional(),
  sync: z.record(skillNameSchema, syncedSchema).optional(), place: placeSchema.optional(),
});
export type SyncedEntry = z.infer<typeof syncedSchema>;
export type SharedEntry = z.infer<typeof entrySchema>;
export type SharedRecord = z.infer<typeof recordSchema>;

/**
 * One path that changes. `aside` receives what is there now, `next` is what comes instead. Both lie on the disk of `path`, so
 * each move is one rename, and outside every skills folder, so no harness takes them for a skill. Without `aside` nothing was there, without `next` nothing comes.
 */
const stepSchema = z.object({
  path: z.string(), aside: z.string().optional(), next: z.string().optional(),
  /** Fingerprint of the folder at `next` before anyone could edit it. */ made: z.string().optional(),
  /** Set for a link ftown makes. */ target: z.string().optional(),
  /** Set for what is moved aside: a link of ftown is dropped, anything else goes to the backup. */
  old: z.union([z.object({ own: z.string() }), z.object({ backup: z.string() })]).optional(),
});
export type ChangeStep = z.infer<typeof stepSchema>;
export const journalSchema = z.object({
  version: z.literal(1), id: z.string(), action: z.enum(SKILL_CHANGES), name: skillNameSchema, at: time,
  /** Content of the folders this change puts in place. */ hash: z.string(),
  phase: z.enum(['preparing', 'switching']), backup: z.string(), steps: z.array(stepSchema),
});
export type Journal = z.infer<typeof journalSchema>;

/** The version of a synced skill. An ftown that knew no syncing may have ended the sharing: then this computer only left. */
export function syncedAs(record: SharedRecord, name: string): SyncedEntry | undefined {
  const entry = record.sync && Object.hasOwn(record.sync, name) ? record.sync[name] : undefined;
  return entry?.state === 'shared' && !Object.hasOwn(record.skills, name) ? { ...entry, state: 'left' } : entry;
}

const absent = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (absent(error)) return undefined; throw error; }
}
export async function readRecord(home: string): Promise<SharedRecord> {
  const value = await readJson(recordPath(home));
  if (value === undefined) return { version: 1, operation: null, skills: {}, removed: {} };
  const version = (value as { version?: unknown } | null)?.version;
  if (typeof version === 'number' && version > 1) throw new Error(`${recordPath(home)} was written by a newer ftown; update ftown on this computer`);
  const parsed = recordSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${recordPath(home)} is damaged; nothing was changed. Restore it, or move it away: links and copies stay, and the skills can be shared again`);
  return parsed.data;
}
export async function readJournal(home: string, path = journalPath(home)): Promise<Journal | null> {
  const value = await readJson(path);
  if (value === undefined) return null;
  const parsed = journalSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${path} is damaged; nothing was changed. It names the folders of an interrupted change: put the .ftown-old folders back by hand, then move this file away`);
  return parsed.data;
}

/** Replaces a file in one step that survives a power failure. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
    await syncFolder(dirname(path));
  } catch (error) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
}
/** A record that could not be read again is never written. */
export async function writeRecord(home: string, record: SharedRecord): Promise<void> {
  const checked = recordSchema.safeParse(record);
  if (!checked.success) throw new SkillRefused(`The record of shared skills would not be readable any more (${checked.error.issues[0]?.path.join('.')}); nothing was changed`);
  await writeJson(recordPath(home), record);
}
/** Leaves room for the changes this computer makes later. */
const MAX_COUNT = 9e11, MAX_KEYS = 900;
export function fitting<T extends SyncedEntry>(entry: T): T {
  if (Object.keys(entry.version).length > MAX_KEYS || Object.values(entry.version).some(count => count > MAX_COUNT) || !syncedSchema.safeParse(entry).success)
    throw new SkillRefused('The other computers count more changes of it than ftown can follow');
  return entry;
}
export async function syncFolder(path: string): Promise<void> {
  const folder = await open(path, 'r');
  try { await folder.sync(); } finally { await folder.close(); }
}
export async function isOwnLink(path: string, target: string): Promise<boolean> {
  try { return (await lstat(path)).isSymbolicLink() && await readlink(path) === target; } catch { return false; }
}

/** What the list says about sharing. Never throws: a damaged record is a fact to show, not a reason to list nothing. */
export async function readSharedState(home: string): Promise<{
  skills: Record<string, SharedEntry & { changed: string[] }>; folder: (name: string) => string; interrupted?: SkillInventory['interrupted']; recovered?: SkillInventory['recovered']; unfinished: string[]; backups: boolean; damaged: boolean;
}> {
  const base = await realpath(sharedFolder(home)).catch(() => sharedFolder(home));
  let damaged = false;
  const [record, journal] = await Promise.all([readRecord(home), readJournal(home)].map(read => read.catch(() => { damaged = true; return null; }))) as [SharedRecord | null, Journal | null];
  const unfinished: string[] = [];
  for (const path of await unfinishedPaths(home).catch(() => [])) for (const { aside } of (await readJournal(home, path).catch(() => null))?.steps ?? [])
    if (aside && await lstat(aside).then(() => true, () => false)) unfinished.push(aside);
  const skills = Object.fromEntries(await Promise.all(Object.entries(record?.skills ?? {}).map(async ([name, entry]) => {
    const own = await Promise.all(entry.links.map(link => isOwnLink(link.path, link.target)));
    return [name, { ...entry, changed: entry.links.filter((_, index) => !own[index]).map(link => link.path) }] as const;
  })));
  return { skills, folder: name => join(base, name), damaged, unfinished, backups: await lstat(backupFolder(home)).then(() => true, () => false),
    ...(record?.recovered && { recovered: { action: record.recovered.action, name: record.recovered.name, result: record.recovered.result, at: record.recovered.at, ...(record.recovered.kept && { kept: record.recovered.kept }) } }), ...(journal && { interrupted: { action: journal.action, name: journal.name, at: journal.at } }) };
}
