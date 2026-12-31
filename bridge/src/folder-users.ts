import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';

/** The folder itself counts as inside. */
export function isInside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way === '' || (!isAbsolute(way) && way !== '..' && !way.startsWith('../') && !way.startsWith('..\\'));
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

type ReadFolder = (path: string) => Promise<string>;

/** One set of rights (capabilities) of a program, as bits. */
async function rightsOf(entry: string, which: 'CapPrm' | 'CapEff'): Promise<bigint | null> {
  const found = new RegExp(`^${which}:\\s*([0-9a-f]+)$`, 'm').exec(await readFile(`${entry}/status`, 'utf8').catch(() => ''));
  return found && BigInt(`0x${found[1]}`);
}

/** systemd --user of this person. Newer systems give it one right more than others have (CAP_WAKE_ALARM), and Linux keeps the folder of a program from everybody who has fewer rights.
 *  Only systemd itself is in this place, and it works in no project. Its rights alone say too little: at a desk the programs of the person may have the same one. */
async function isOwnManager(root: string, name: string, uid: number, self: number): Promise<boolean> {
  const theirs = await rightsOf(`${root}/${name}`, 'CapPrm'), ours = await rightsOf(`${root}/${self}`, 'CapEff');
  if (theirs === null || ours === null || (theirs & ~ours) === 0n) return false;
  const groups = await readFile(`${root}/${name}/cgroup`, 'utf8').catch(() => '');
  return groups.split('\n').some(line => line.startsWith('0::/') && line.endsWith(`/user@${uid}.service/init.scope`));
}

/** Where one program works. Null: it has ended, or it need not tell. */
async function folderOf(root: string, name: string, uid: number, self: number, readFolder: ReadFolder): Promise<string | null> {
  const entry = `${root}/${name}`;
  // Between the refusal and the question whose program it is, it may have ended or become another. So only a second refusal counts.
  for (let look = 1; ; look++) {
    try { return await readFolder(`${entry}/cwd`); }
    catch (error) {
      if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ESRCH') return null;
      // Programs of others and of the system never tell; that is no reason to refuse. The parts of a login (sshd, systemd's sd-pam) run as this
      // person and are on nearly every computer, but the system keeps them to itself: their entries belong to root.
      const owner = await lstat(`${entry}/cwd`).then(info => info.uid, () => null);
      if (owner !== uid) return null;
      if (look === 1) continue;
      if (await isOwnManager(root, name, uid, self)) return null;
      const called = (await readFile(`${entry}/comm`, 'utf8').catch(() => '')).replace(/[\x00-\x1f\x7f]/g, '');
      throw new Error(`process ${name}${called && ` (${called})`} does not tell where it works`);
    }
  }
}

/** Process number and working folder of every program of this person. */
async function fromProc(root: string, uid: number, self: number, readFolder: ReadFolder): Promise<Array<[number, string]>> {
  const found: Array<[number, string]> = [];
  for (const name of await readdir(root)) {
    if (!/^\d+$/.test(name)) continue;
    const folder = await folderOf(root, name, uid, self, readFolder);
    if (folder !== null) found.push([Number(name), folder]);
  }
  return found;
}
/** lsof writes a backslash, a line break and, without a UTF-8 language, every accent in a form of its own. Undone byte by byte; `^A` for a control character cannot be undone.
 *  An older lsof may leave a backslash as it is, so both readings count. */
function readLsofName(written: string): string {
  const named: Record<string, string> = { '\\': '\\', n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
  const bytes = written.replace(/\\(?:x([0-9a-f]{2})|([\\ntrbf])|)/g, (whole, hex?: string, name?: string) => {
    if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
    if (name) return named[name];
    throw new Error(`the list of programs has a name that cannot be read: ${whole}`);
  });
  return Buffer.from(bytes, 'latin1').toString('utf8');
}
/** A folder as readLsofName would give it. On a Mac large and small letters, and the two ways to write an accent, name the same folder. Too much alike only means: it stays. */
const alike = (path: string): string => path.replace(/[\x00-\x07\x0b\x0e-\x1f\x7f]/g, char => char === '\x7f' ? '^?' : `^${String.fromCharCode(char.charCodeAt(0) + 64)}`).normalize('NFC').toLowerCase();

function fromLsof(uid: number): Promise<Array<[number, string]>> {
  return new Promise((resolve, reject) => execFile('lsof', ['-a', '-d', 'cwd', '-u', String(uid), '-Fpn'], { timeout: 30_000, maxBuffer: 10 * 1024 * 1024, encoding: 'latin1' }, (error, stdout) => {
    // It ends with 1 for a single process that it could not read; what it has read is there all the same.
    if (error && codeOf(error) !== undefined && typeof error.code !== 'number') { reject(error); return; }
    if (error?.killed) { reject(new Error('lsof did not answer')); return; }
    const found: Array<[number, string]> = [];
    let pid = 0;
    try { for (const line of stdout.split('\n')) { if (line[0] === 'p') pid = Number(line.slice(1)); else if (line[0] === 'n') found.push([pid, readLsofName(line.slice(1))], [pid, line.slice(1)]); } }
    catch (cause) { reject(cause as Error); return; }
    resolve(found);
  }));
}

/** The programs of this person that work in the folder or below it. Throws when that cannot be told. */
export async function programsIn(folder: string, { platform = process.platform, proc = '/proc', uid = process.getuid?.() ?? -1, self = process.pid, readFolder = readlink }: { platform?: NodeJS.Platform; proc?: string; uid?: number; self?: number; readFolder?: ReadFolder } = {}): Promise<number[]> {
  if (platform !== 'linux' && platform !== 'darwin') throw new Error('this system does not tell where programs work');
  if (folder.includes('\uFFFD')) throw new Error('the name of the folder cannot be read');
  const all = platform === 'linux' ? await fromProc(proc, uid, self, readFolder) : await fromLsof(uid);
  // ftown itself has to be among them, else the list says nothing.
  if (!all.some(([pid]) => pid === self)) throw new Error('the list of programs is not complete');
  const same = platform === 'darwin' ? alike : (path: string) => path;
  return [...new Set(all.filter(([, path]) => isInside(same(path), same(folder))).map(([pid]) => pid))];
}
