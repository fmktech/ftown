import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, posix, sep } from 'node:path';
import { z } from 'zod';
import { CLUTTER } from './skill-inventory.js';
import { readTree, SHARE_LIMITS, SkillRefused, type SkillTree } from './skill-tree.js';

/** What travels: every file that counts as content. What the list ignores (.git, node_modules, .DS_Store) stays on its computer. */
const PATH_CHARS = 1_024;
const HEAD_BYTES = 4 * 1024 * 1024;
export const PACKAGE_BYTES = SHARE_LIMITS.bytes + HEAD_BYTES + 4;
const headSchema = z.array(z.object({ path: z.string().min(1).max(PATH_CHARS), bytes: z.number().int().nonnegative().max(SHARE_LIMITS.bytes),
  program: z.literal(true).optional(), link: z.string().min(1).max(PATH_CHARS).optional() }).strict()).max(SHARE_LIMITS.files);

const wire = (path: string) => path.split(sep).join('/');
export function contentFiles(tree: SkillTree): SkillTree['files'] {
  const content = new Set(tree.lines.map(([path]) => path));
  return tree.files.filter(file => content.has(file.path));
}
const isProgram = (file: SkillTree['files'][number]) => file.link === undefined && (file.mode & 0o100) !== 0;

/** The content and which files are programs; dates, other permissions and ignored files do not count. */
export function syncHash(tree: SkillTree): string {
  const programs = contentFiles(tree).filter(isProgram).map(file => wire(file.path).normalize('NFC')).sort();
  return createHash('sha256').update(JSON.stringify([tree.hash, programs])).digest('hex');
}
/** Every script with what is in it and whether it runs, to tell which of them a later version adds or changes. */
export function scriptsOf(tree: SkillTree): Record<string, string> {
  const lines = new Map(tree.lines);
  return Object.fromEntries(contentFiles(tree).filter(file => file.script).map(file => [wire(file.path),
    createHash('sha256').update(`${isProgram(file)} ${lines.get(file.path)}`).digest('hex').slice(0, 16)]));
}
export const newScripts = (before: Record<string, string>, after: Record<string, string>): string[] =>
  Object.keys(after).filter(path => !Object.hasOwn(before, path) || before[path] !== after[path]).sort();

export async function packSkill(tree: SkillTree): Promise<Buffer> {
  const files = contentFiles(tree);
  const contents = await Promise.all(files.map(async file => file.link === undefined ? readFile(join(tree.root, file.path)) : Buffer.alloc(0)));
  const head = Buffer.from(JSON.stringify(files.map((file, index) => ({ path: wire(file.path), bytes: contents[index].length,
    ...(isProgram(file) && { program: true }), ...(file.link !== undefined && { link: wire(file.link) }) }))));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(head.length);
  return Buffer.concat([size, head, ...contents]);
}

const damaged = () => new Error('The files did not arrive as they were sent; ftown tries again');
/** Writes a received skill into the new folder `to`, and accepts it only when it is exactly the promised version and may be shared. */
export async function unpackSkill(data: Buffer, to: string, expected: { hash: string; content: string }): Promise<SkillTree> {
  if (data.length < 4 || data.length > PACKAGE_BYTES) throw damaged();
  const start = 4 + data.readUInt32BE(0);
  if (start > data.length || start > HEAD_BYTES + 4) throw damaged();
  let value: unknown;
  try { value = JSON.parse(data.toString('utf8', 4, start)); } catch { throw damaged(); }
  const head = headSchema.safeParse(value);
  if (!head.success) throw damaged();
  for (const { path } of head.data) {
    const parts = path.split('/');
    if (path.includes('\0') || parts.some(part => part === '' || part === '.' || part === '..' || CLUTTER.has(part) || Buffer.byteLength(part) > 255)
      || (sep === '\\' && /[\\:]/.test(path))) throw new SkillRefused('It has a file name that is not allowed');
  }
  // Everything is decided before the first file is written. Names are compared as a disk does that knows no upper and lower case.
  const same = (path: string) => path.normalize('NFC').toLowerCase();
  const names = new Set(head.data.map(file => same(file.path)));
  if (names.size !== head.data.length) throw new SkillRefused('Two of its files have the same name on this disk');
  for (const { path, link } of head.data) {
    for (let around = posix.dirname(path); around !== '.'; around = posix.dirname(around)) if (names.has(same(around))) throw new SkillRefused('Two of its files have the same name on this disk');
    if (link === undefined) continue;
    const target = posix.normalize(posix.join(posix.dirname(path), link));
    if (link.includes('\0') || link.includes('\\') || posix.isAbsolute(link) || target === '..' || target.startsWith('../')) throw new SkillRefused(`It has a link to something outside the skill: ${path}`);
  }
  if (head.data.reduce((sum, file) => sum + (file.link === undefined ? file.bytes : 0), 0) !== data.length - start) throw damaged();
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await mkdir(to);
  let offset = start;
  try {
    for (const file of head.data) {
      if (file.link !== undefined) continue;
      const path = join(to, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data.subarray(offset, offset += file.bytes), { flag: 'wx', mode: file.program ? 0o755 : 0o644 });
    }
    // After every file, so that nothing is written through a link.
    for (const file of head.data) if (file.link !== undefined) {
      await mkdir(dirname(join(to, file.path)), { recursive: true });
      await symlink(file.link, join(to, file.path));
    }
  } catch (error) {
    if (['EEXIST', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new SkillRefused('Two of its files have the same name on this disk');
    throw error;
  }
  const tree = await readTree(to, true);
  if (tree.hash !== expected.content || syncHash(tree) !== expected.hash) throw damaged();
  return tree;
}

/** Brings what stays on this computer (.git, node_modules) from its present copy into the new version, where the folder around it still exists. */
export async function keepIgnored(from: SkillTree, to: string): Promise<void> {
  const ignored = (path: string) => path.split(sep).findIndex(part => CLUTTER.has(part));
  const goes = async (path: string) => {
    const depth = ignored(path);
    if (depth < 0) return false;
    const around = path.split(sep).slice(0, depth).join(sep);
    return lstat(join(to, around)).then(info => info.isDirectory(), () => false);
  };
  for (const folder of [...from.folders].sort((a, b) => a.path < b.path ? -1 : 1)) if (await goes(folder.path)) await mkdir(join(to, folder.path), { recursive: true, mode: folder.mode | 0o700 });
  for (const file of from.files) {
    if (!await goes(file.path)) continue;
    const path = join(from.root, file.path);
    if (file.link !== undefined) await symlink(await readlink(path), join(to, file.path));
    else await copyFile(path, join(to, file.path), constants.COPYFILE_EXCL);
  }
}
