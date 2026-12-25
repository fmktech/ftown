import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, opendir, readlink, realpath, symlink, utimes } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { CLUTTER, hashContent, hashLine } from './skill-inventory.js';

export const SHARE_LIMITS = { files: 2_000, bytes: 20 * 1024 * 1024 };
const DEPTH = 40;
const SCRIPT = new Set(['.sh', '.bash', '.zsh', '.fish', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.php', '.lua', '.ps1', '.bat', '.cmd', '.applescript']);

export class SkillRefused extends Error {}
export interface TreeFile { path: string; bytes: number; script: boolean; mode: number; mtimeMs: number; /** Link text for the copy. */ link?: string }
export interface SkillTree { root: string; /** Of the folder itself. */ mode: number; /** Pipes, sockets and devices: no copy has them. */ special: string[]; folders: Array<{ path: string; mode: number }>; files: TreeFile[]; bytes: number; hash: string; modifiedAt: number | null; /** Path and hash line of everything that counts as content. */ lines: Array<[path: string, line: string]> }

/** Example files say which settings exist, not what they are. */
export const isSecretFile = (name: string) => /^\.env(\..+)?$/i.test(name) && !/\.(example|sample|template|dist)$/i.test(name);
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

async function hashFile(path: string): Promise<{ hash: string; bytes: number; start: string }> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0, start = '';
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return { hash: hash.digest('hex'), bytes, start };
      if (!bytes) start = buffer.toString('latin1', 0, Math.min(2, bytesRead));
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await file.close(); }
}

/**
 * Every file of a skill, with the content hash the list shows. `strict` refuses what must not be shared; without it, for
 * giving a skill back, everything that can be copied is.
 * `content` is strict too, but reads only what counts as content: what the list ignores, such as node_modules, never leaves the computer.
 */
export async function readTree(path: string, strict: boolean | 'content'): Promise<SkillTree> {
  const root = await realpath(path);
  const tree: SkillTree = { root, mode: (await lstat(root)).mode & 0o777, special: [], folders: [], files: [], bytes: 0, hash: '', modifiedAt: null, lines: [] };
  const content: Array<[string, string]> = [];
  const count = (path: string, shown: string, line: string) => { content.push([shown.normalize('NFC'), line]); tree.lines.push([path, line]); };
  const refuse = (text: string) => { if (strict) throw new SkillRefused(text); };
  const pending = [{ path: '', depth: 0, clutter: false }];
  for (let folder = pending.pop(); folder; folder = pending.pop()) {
    if (folder.depth > DEPTH) throw new SkillRefused(`${folder.path} is nested too deeply`);
    for await (const entry of await opendir(join(root, folder.path))) {
      if (strict === 'content' && CLUTTER.has(entry.name)) continue;
      const name = join(folder.path, entry.name);
      const full = join(root, name);
      const shown = name.split(sep).join('/');
      const clutter = folder.clutter || CLUTTER.has(entry.name);
      if (isSecretFile(entry.name)) refuse(`${shown} may hold passwords or keys. Move it out of the skill first`);
      const info = await lstat(full);
      if (info.isDirectory()) {
        tree.folders.push({ path: name, mode: info.mode & 0o777 });
        pending.push({ path: name, depth: folder.depth + 1, clutter });
        continue;
      }
      if (tree.files.length >= SHARE_LIMITS.files) refuse(`It has more than ${SHARE_LIMITS.files.toLocaleString('en')} files`);
      if (info.isSymbolicLink()) {
        const target = await realpath(full).catch(() => null);
        let link = await readlink(full);
        if (target === null || !inside(root, target)) {
          refuse(`${shown} is a link to something outside the skill`);
          if (!isAbsolute(link)) link = join(dirname(full), link);
        } else {
          link = relative(dirname(full), target) || '.';
          if (!clutter) count(name, shown, hashLine('link', shown.normalize('NFC'), relative(root, target).split(sep).join('/').normalize('NFC')));
        }
        tree.files.push({ path: name, bytes: 0, script: false, mode: 0, mtimeMs: info.mtimeMs, link });
        continue;
      }
      if (!info.isFile()) { refuse(`${shown} is not a file or folder`); tree.special.push(shown); continue; }
      if (tree.bytes + info.size > SHARE_LIMITS.bytes) refuse(`It is larger than ${SHARE_LIMITS.bytes / 1024 ** 2} MB`);
      const { hash, bytes, start } = await hashFile(full);
      tree.bytes += bytes;
      if (!clutter) {
        count(name, shown, hashLine('file', shown.normalize('NFC'), hash));
        tree.modifiedAt = Math.max(tree.modifiedAt ?? 0, Math.round(info.mtimeMs));
      }
      tree.files.push({ path: name, bytes, mode: info.mode & 0o777, mtimeMs: info.mtimeMs, script: !!(info.mode & 0o111) || start === '#!' || SCRIPT.has(extname(entry.name).toLowerCase()) });
    }
  }
  tree.files.sort((a, b) => a.path < b.path ? -1 : 1);
  tree.hash = hashContent(content);
  return tree;
}

/** Exactly what lies at a path, links by their text: the same before and after it is moved, and different after any edit. `everything` includes what the list ignores, such as .git. */
export async function fingerprint(path: string, everything = false): Promise<string> {
  const info = await lstat(path).catch(error => { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null; throw error; });
  if (!info) return 'nothing';
  if (info.isSymbolicLink()) return `link ${await readlink(path)}`;
  if (!info.isDirectory()) return `file ${info.size} ${info.mtimeMs}`;
  const lines: string[] = [];
  const pending = [''];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    for await (const entry of await opendir(join(path, folder))) {
      if (!everything && CLUTTER.has(entry.name)) continue;
      const name = join(folder, entry.name);
      const full = join(path, name);
      if (entry.isDirectory()) { pending.push(name); lines.push(`folder ${JSON.stringify(name)}\n`); }
      else if (entry.isSymbolicLink()) lines.push(hashLine('link', name, await readlink(full)));
      else if (entry.isFile()) lines.push(hashLine('file', name, (await hashFile(full)).hash));
      else lines.push(`other ${JSON.stringify(name)}\n`);
    }
  }
  return `folder ${createHash('sha256').update(lines.sort().join('')).digest('hex')}`;
}

/** Writes a complete copy to disk before it returns, and compares its content with the original. `mode`: of the folder, when another one than the original's. */
export async function copyTree(tree: SkillTree, to: string, mode = tree.mode): Promise<void> {
  // Nobody else looks in before everything has its own mode.
  await mkdir(to, { mode: 0o700 });
  // A parent comes before what is in it.
  for (const folder of [...tree.folders].sort((a, b) => a.path < b.path ? -1 : 1)) await mkdir(join(to, folder.path), { mode: folder.mode | 0o700 });
  for (const file of tree.files) {
    const target = join(to, file.path);
    if (file.link !== undefined) { await symlink(file.link, target); continue; }
    await copyFile(join(tree.root, file.path), target, constants.COPYFILE_EXCL);
    await chmod(target, file.mode | 0o200);
    await utimes(target, file.mtimeMs / 1000, file.mtimeMs / 1000);
    const handle = await open(target, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  // Not left to the umask.
  for (const folder of tree.folders) await chmod(join(to, folder.path), folder.mode | 0o700);
  await chmod(to, mode | 0o700);
  if ((await readTree(to, false)).hash !== tree.hash) throw new Error('The skill changed while it was copied; try again');
}
