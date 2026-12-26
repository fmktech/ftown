import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { backupFolder, skillNameSchema } from './shared-skills-record.js';
import { readTree, type SkillTree } from './skill-tree.js';
import { SKILL_CHANGES, type SkillBackupsAnswer } from './skills-protocol.js';

const MAX_VERSIONS = 50;
const MAX_NAMES = 1_000;
/** Folder of one change: when it was made, and the start of its id. */
const FOLDER = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\dZ)-[0-9a-f]{8}$/;
export const timeOf = (folder: string) => { const match = FOLDER.exec(folder); return match ? Date.parse(`${match[1]}:${match[2]}:${match[3]}`) : NaN; };
/** Damaged or by an older ftown: the date in the folder name is enough then. */
const noteSchema = z.object({ action: z.enum(SKILL_CHANGES).optional().catch(undefined), by: z.string().min(1).max(200).optional().catch(undefined), at: z.number().optional().catch(undefined),
  /** It was not shared, and can go back to its places. */ own: z.literal(true).optional().catch(undefined),
  places: z.array(z.object({ path: z.string().min(1).max(4_096), kept: z.string().min(1).max(300), link: z.string().max(4_096).optional() })).max(500).optional().catch(undefined) }).catch({});
export const noteIn = async (folder: string) => noteSchema.parse(await readFile(join(folder, 'backup.json'), 'utf8').then(JSON.parse).catch(() => ({})));

/** The real folders in one; a link could lead anywhere. */
export async function foldersIn(path: string): Promise<string[]> {
  if (!await lstat(path).then(info => info.isDirectory(), () => false)) return [];
  return (await readdir(path, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name);
}
/** When the change was made. The name of its folder has only the second. */
export const timeAt = (folder: string, note: { at?: number }) => { const second = timeOf(folder); return note.at !== undefined && Math.floor(note.at / 1000) * 1000 === second ? Math.floor(note.at) : second; };
const changesOf = async (home: string, name: string) =>
  (await foldersIn(join(backupFolder(home), name))).filter(folder => !Number.isNaN(timeOf(folder))).sort((a, b) => timeOf(b) - timeOf(a) || (a < b ? 1 : -1));

/** The versions in one backup; copies with the same files count once. */
async function versionsIn(path: string): Promise<Array<{ path: string; tree: SkillTree }>> {
  const found = new Map<string, { path: string; tree: SkillTree }>();
  for (const kept of (await foldersIn(path)).sort((a, b) => Number(b === 'shared') - Number(a === 'shared') || (a < b ? -1 : 1))) {
    const tree = await readTree(join(path, kept), false).catch(() => null);
    if (tree?.files.some(file => file.path === 'SKILL.md') && !found.has(tree.hash)) found.set(tree.hash, { path: join(path, kept), tree });
  }
  return [...found.values()];
}

/** Earlier versions of one skill, newest first. `current`: hash of the files in use. */
export async function backupsOf(home: string, name: string, current: string | null, shown: (path: string) => string): Promise<Pick<SkillBackupsAnswer, 'versions' | 'more' | 'links' | 'folders'>> {
  const versions: SkillBackupsAnswer['versions'] = [];
  const changes = await Promise.all((await changesOf(home, name)).map(async folder => {
    const note = await noteIn(join(backupFolder(home), name, folder));
    return { folder, note, at: timeAt(folder, note) };
  }));
  changes.sort((a, b) => b.at - a.at);
  const folders: NonNullable<SkillBackupsAnswer['folders']> = [];
  let more = 0;
  const links = changes.flatMap(({ note, at }) => note.own ? (note.places ?? []).flatMap(({ path, link }) => link === undefined ? [] : [{ path: shown(path), link: shown(resolve(dirname(path), link)), at }]) : []).slice(0, 200);
  for (const { folder, note, at } of changes) {
    // Not read any more: one version each is close enough for a number.
    if (versions.length >= MAX_VERSIONS) { more++; continue; }
    const path = join(backupFolder(home), name, folder), found = await versionsIn(path);
    // Without a readable SKILL.md it is no version, but it takes room and somebody may miss it.
    if (!found.length) for (const kept of await foldersIn(path)) if (folders.length < MAX_VERSIONS) folders.push({ path: shown(join(path, kept)), at, bytes: await sizeOf(join(path, kept)) });
    for (const { path: kept, tree } of found) {
      if (versions.length >= MAX_VERSIONS) { more++; continue; }
      versions.push({ id: `${folder}/${basename(kept)}`, path: shown(kept), hash: tree.hash, at, ...(note.action && { action: note.action }), ...(note.by && { by: note.by }), ...(note.own && note.places?.length && { places: note.places.map(place => shown(place.path)) }), files: tree.files.length, bytes: tree.bytes, current: tree.hash === current });
    }
  }
  return { versions, more, ...(links.length && { links }), ...(folders.length && { folders }) };
}

/** Every name with a backup, also of skills that are not here any more, and the size of them all. Reads no file. */
export async function backupNames(home: string, isHere: (name: string) => boolean): Promise<Pick<SkillBackupsAnswer, 'skills' | 'bytes'>> {
  const skills: SkillBackupsAnswer['skills'] = [];
  for (const name of (await foldersIn(backupFolder(home))).filter(name => skillNameSchema.safeParse(name).success).sort()) {
    const changes = await changesOf(home, name);
    if (changes.length) skills.push({ name, count: changes.length, at: timeOf(changes[0]), here: isHere(name) });
    if (skills.length >= MAX_NAMES) break;
  }
  return { skills, bytes: await sizeOf(backupFolder(home)) };
}
async function sizeOf(root: string): Promise<number> {
  let bytes = 0;
  if (!await lstat(root).then(info => info.isDirectory(), () => false)) return bytes;
  const pending = [root];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) bytes += await lstat(path).then(info => info.size, () => 0);
    }
  }
  return bytes;
}

/** The folder of an earlier version of exactly this skill, as `backupsOf` names it; null for anything else. */
export async function backupPath(home: string, name: string, id: string): Promise<string | null> {
  const [folder, kept, ...rest] = id.split('/');
  if (rest.length || kept === undefined || !(await changesOf(home, name)).includes(folder)) return null;
  const path = join(backupFolder(home), name, folder);
  // Only what is really in there, so no `..` and no link.
  return (await foldersIn(path)).includes(kept) ? join(path, kept) : null;
}

/** What one deletion took from its places: folders that are in the backup, and links by their text. Null when that is not known. */
export async function deletedPlaces(home: string, name: string, id: string): Promise<Array<{ path: string; from: string } | { path: string; link: string }> | null> {
  const folder = id.split('/')[0];
  if (!await backupPath(home, name, id)) return null;
  const inside = join(backupFolder(home), name, folder), { own, places } = await noteIn(inside), there = await foldersIn(inside);
  if (!own || !places?.length || !places.every(({ path, kept, link }) => isAbsolute(path) && (link !== undefined || there.includes(kept)))) return null;
  return places.map(({ path, kept, link }) => link !== undefined ? { path, link } : { path, from: join(inside, kept) });
}
