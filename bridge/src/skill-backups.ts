import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { backupFolder, skillNameSchema } from './shared-skills-record.js';
import { readTree, type SkillTree } from './skill-tree.js';
import { SKILL_CHANGES, type SkillBackupsAnswer } from './skills-protocol.js';

const MAX_VERSIONS = 50;
const MAX_NAMES = 1_000;
/** Folder of one change: when it was made, and the start of its id. */
const FOLDER = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\dZ)-[0-9a-f]{8}$/;
const timeOf = (folder: string) => { const match = FOLDER.exec(folder); return match ? Date.parse(`${match[1]}:${match[2]}:${match[3]}`) : NaN; };
/** Damaged or by an older ftown: the date in the folder name is enough then. */
const noteSchema = z.object({ action: z.enum(SKILL_CHANGES).optional().catch(undefined), by: z.string().min(1).max(200).optional().catch(undefined), at: z.number().optional().catch(undefined) }).catch({});

/** The real folders in one; a link could lead anywhere. */
async function foldersIn(path: string): Promise<string[]> {
  if (!await lstat(path).then(info => info.isDirectory(), () => false)) return [];
  return (await readdir(path, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name);
}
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
export async function backupsOf(home: string, name: string, current: string | null, shown: (path: string) => string): Promise<Pick<SkillBackupsAnswer, 'versions' | 'more'>> {
  const versions: SkillBackupsAnswer['versions'] = [];
  const changes = await Promise.all((await changesOf(home, name)).map(async folder => {
    const note = noteSchema.parse(await readFile(join(backupFolder(home), name, folder, 'backup.json'), 'utf8').then(JSON.parse).catch(() => ({})));
    // The name has only the second.
    const second = timeOf(folder), at = note.at !== undefined && Math.floor(note.at / 1000) * 1000 === second ? Math.floor(note.at) : second;
    return { folder, note, at };
  }));
  changes.sort((a, b) => b.at - a.at);
  let more = 0;
  for (const { folder, note, at } of changes) {
    // Not read any more: one version each is close enough for a number.
    if (versions.length >= MAX_VERSIONS) { more++; continue; }
    const path = join(backupFolder(home), name, folder);
    for (const { path: kept, tree } of await versionsIn(path)) {
      if (versions.length >= MAX_VERSIONS) { more++; continue; }
      versions.push({ path: shown(kept), at, ...(note.action && { action: note.action }), ...(note.by && { by: note.by }), files: tree.files.length, bytes: tree.bytes, current: tree.hash === current });
    }
  }
  return { versions, more };
}

/** Every name with a backup, also of skills that are not here any more. Reads no files. */
export async function backupNames(home: string, isHere: (name: string) => boolean): Promise<SkillBackupsAnswer['skills']> {
  const skills: SkillBackupsAnswer['skills'] = [];
  for (const name of (await foldersIn(backupFolder(home))).filter(name => skillNameSchema.safeParse(name).success).sort()) {
    const changes = await changesOf(home, name);
    if (changes.length) skills.push({ name, count: changes.length, at: timeOf(changes[0]), here: isHere(name) });
    if (skills.length >= MAX_NAMES) break;
  }
  return skills;
}

/** The files of an earlier version of exactly this skill; null for any other path. */
export async function backupTree(home: string, name: string, path: string): Promise<SkillTree | null> {
  const change = dirname(path);
  // As it is listed: below the folder of a change, and reached without a link.
  if (dirname(change) !== join(backupFolder(home), name) || Number.isNaN(timeOf(change.slice(dirname(change).length + 1)))) return null;
  const [real, root] = await Promise.all([realpath(path), realpath(backupFolder(home))]).catch(() => ['', '']);
  if (!real || real !== join(root, path.slice(backupFolder(home).length + 1))) return null;
  return readTree(path, false).catch(() => null);
}
