import { execFile } from 'node:child_process';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';

/** The folder itself counts as inside. */
export function isInside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way === '' || (!isAbsolute(way) && way !== '..' && !way.startsWith('../') && !way.startsWith('..\\'));
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** Process number and working folder of every program of this person. */
async function fromProc(root: string, uid: number): Promise<Array<[number, string]>> {
  const found: Array<[number, string]> = [];
  for (const name of await readdir(root)) {
    if (!/^\d+$/.test(name)) continue;
    try { found.push([Number(name), await readlink(`${root}/${name}/cwd`)]); }
    catch (error) {
      // It has ended meanwhile.
      if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ESRCH') continue;
      // Programs of others and of the system never tell; that is no reason to refuse. The parts of a login (sshd, systemd's sd-pam) run as this
      // person and are on nearly every computer, but the system keeps them to itself: their entries belong to root.
      const owner = await lstat(`${root}/${name}/cwd`).then(info => info.uid, () => null);
      if (owner === uid) throw new Error(`process ${name} does not tell where it works`);
    }
  }
  return found;
}
function fromLsof(uid: number): Promise<Array<[number, string]>> {
  return new Promise((resolve, reject) => execFile('lsof', ['-a', '-d', 'cwd', '-u', String(uid), '-Fpn'], { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
    // It ends with 1 for a single process that it could not read; what it has read is there all the same.
    if (error && codeOf(error) !== undefined && typeof error.code !== 'number') { reject(error); return; }
    if (error?.killed) { reject(new Error('lsof did not answer')); return; }
    const found: Array<[number, string]> = [];
    let pid = 0;
    for (const line of stdout.split('\n')) { if (line[0] === 'p') pid = Number(line.slice(1)); else if (line[0] === 'n') found.push([pid, line.slice(1)]); }
    resolve(found);
  }));
}

/** The programs of this person that work in the folder or below it. Throws when that cannot be told. */
export async function programsIn(folder: string, { platform = process.platform, proc = '/proc', uid = process.getuid?.() ?? -1, self = process.pid }: { platform?: NodeJS.Platform; proc?: string; uid?: number; self?: number } = {}): Promise<number[]> {
  if (platform !== 'linux' && platform !== 'darwin') throw new Error('this system does not tell where programs work');
  const all = platform === 'linux' ? await fromProc(proc, uid) : await fromLsof(uid);
  // ftown itself has to be among them, else the list says nothing.
  if (!all.some(([pid]) => pid === self)) throw new Error('the list of programs is not complete');
  return all.filter(([, path]) => isInside(path, folder)).map(([pid]) => pid);
}
