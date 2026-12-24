import { execFile } from 'node:child_process';
import { basename, join, sep } from 'node:path';
import type { LocatedSkill } from './skill-inventory.js';
import { isSecretFile, readTree, type SkillTree } from './skill-tree.js';
import { plainText, SKILL_PATH_CHARS, type SkillDiffAnswer } from './skills-protocol.js';

const MAX_FILES = 200;
const MAX_TEXTS = 50;
const FILE_BYTES = 256 * 1024;
const TEXT_CHARS = 20_000;
const TOTAL_CHARS = 100_000;

/** Lines that differ, from git, which ftown requires anyway. Null when git shows no text. */
function lines(from: string, to: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    // No configuration: a user's own diff program or colours must not run or appear here.
    execFile('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', from, to],
      { cwd: sep, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' }, maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }, (error, stdout) => {
        if (error && error.code !== 1) { reject(new Error('git could not compare the files')); return; }
        const start = stdout.search(/^@@ /m);
        resolve(start < 0 ? null : stdout.slice(start));
      });
  });
}

/** Compares every version of a skill on this computer with the shared one, or with the one most places have. */
export async function diffSkills(found: readonly LocatedSkill[], own: string, shown: (path: string) => string): Promise<Pick<SkillDiffAnswer, 'versions' | 'comparisons' | 'unreadable'>> {
  const groups = new Map<string, LocatedSkill[]>();
  for (const entry of found) if (entry.skill.hash && entry.real) groups.set(entry.skill.hash, [...groups.get(entry.skill.hash) ?? [], entry]);
  const isShared = (entries: LocatedSkill[]) => entries.some(entry => entry.real === own);
  const places = (entries: LocatedSkill[]) => entries.flatMap(entry => entry.places.map(place => place.path));
  const ordered = [...groups.values()].sort((a, b) => Number(isShared(b)) - Number(isShared(a)) || places(b).length - places(a).length);
  // The same letters as in the list would need every computer; these are for this answer only.
  const letter = (index: number) => String.fromCharCode(65 + index % 26) + (index < 26 ? '' : String(Math.floor(index / 26)));
  const versions = ordered.slice(0, 100).map((entries, index) => ({ letter: letter(index), paths: places(entries).map(shown), shared: isShared(entries),
    files: entries[0].skill.files, modifiedAt: entries[0].skill.modifiedAt }));
  const comparisons: SkillDiffAnswer['comparisons'] = [];
  const first = ordered.length > 1 ? await readTree(ordered[0][0].real!, false) : null;
  const used = { chars: 0, texts: 0 };
  for (const [index, entries] of ordered.slice(1, 100).entries()) {
    comparisons.push({ from: versions[0].letter, to: versions[index + 1].letter, ...await compareTrees(first!, await readTree(entries[0].real!, false), used) });
  }
  return { versions, comparisons, unreadable: found.filter(entry => !entry.skill.hash || !entry.real).flatMap(entry => entry.places.map(place => shown(place.path))) };
}

/** The files that differ. `used` limits the text of one answer. */
export async function compareTrees(first: SkillTree, second: SkillTree, used: { texts: number; chars: number }): Promise<Pick<SkillDiffAnswer['comparisons'][number], 'files' | 'more'>> {
  const files: SkillDiffAnswer['comparisons'][number]['files'] = [];
  const changed = await changes(first, second);
  for (const { path, status } of changed.slice(0, MAX_FILES)) {
    const file: (typeof files)[number] = { path: plainText(path.split(sep).join('/'), SKILL_PATH_CHARS), status };
    const pair = [first, second].map(tree => tree.files.find(item => item.path === path));
    if (status === 'changed') {
      if (isSecretFile(basename(path))) file.note = 'its content is not shown, it may hold passwords or keys';
      else if (pair.some(item => item!.link !== undefined)) file.note = 'link';
      else if (pair.some(item => item!.bytes > FILE_BYTES) || used.texts >= MAX_TEXTS || used.chars >= TOTAL_CHARS) file.note = 'too much to show';
      else {
        used.texts++;
        const text = await lines(join(first.root, path), join(second.root, path));
        if (text === null) file.note = 'not a text file';
        else { file.text = text.length > TEXT_CHARS ? text.slice(0, TEXT_CHARS) + '\n…' : text; used.chars += file.text.length; }
      }
    }
    files.push(file);
  }
  return { files, more: changed.length > MAX_FILES };
}

async function changes(from: SkillTree, to: SkillTree): Promise<Array<{ path: string; status: 'added' | 'removed' | 'changed' }>> {
  const before = new Map(from.lines), after = new Map(to.lines);
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap(path => {
    const status = !before.has(path) ? 'added' as const : !after.has(path) ? 'removed' as const : before.get(path) !== after.get(path) ? 'changed' as const : null;
    return status ? [{ path, status }] : [];
  });
}
