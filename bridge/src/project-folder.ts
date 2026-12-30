import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import type { StartFault } from './types.js';

/** The folder an agent is to work in cannot be used. The message is for the person. */
export class FolderFault extends Error {
  constructor(message: string, readonly why?: StartFault) { super(message); }
}

/** So long a folder has to answer, as a drive can have to wake up first. */
export const FOLDER_LIMIT_MS = 15_000;

const MISSING = ['ENOENT', 'ENOTDIR'], CLOSED = ['EACCES', 'EPERM'];
const fileInstead = () => Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });

function faultOf(folder: string, error: unknown): FolderFault {
  const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown fault';
  if (MISSING.includes(code)) return new FolderFault(`the project folder is missing: ${folder}`, 'folder_missing');
  if (CLOSED.includes(code)) return new FolderFault(`no permission to open the project folder: ${folder}`, 'no_permission');
  return new FolderFault(`the project folder cannot be opened (${code}): ${folder}`);
}

/** Says "ok" or the code of the fault. Entering needs a right of its own. */
const LOOK = `const { accessSync, constants, statSync } = require('fs'), folder = process.argv[1];
let said = 'ok';
try { if (statSync(folder).isDirectory()) accessSync(folder, constants.X_OK); else said = 'ENOTDIR'; } catch (error) { said = error.code; }
process.stdout.write(String(said));`;

/**
 * In a process of its own. A look at a network drive that hangs would hold one of the few threads with which node reads files, and a few such
 * folders would stop ftown for all agents. Not with `ls` or another program of the system: each has its own words for a fault. `node`: for the tests.
 */
export function lookFromOutside(folder: string, node = process.execPath): Promise<void> {
  return new Promise((there, fails) => {
    const { NODE_OPTIONS: _theirs, ...env } = process.env;
    const child = execFile(node, ['-e', LOOK, '--', folder], { env }, (error, said) => {
      clearTimeout(end);
      if (!error && said === 'ok') there();
      else if (!error && /^E[A-Z0-9]+$/.test(said)) fails(Object.assign(new Error(said), { code: said }));
      // It hung: a look from here would hang too.
      else if (child.killed) fails(error);
      // Node is not in its place any more, as after an update of it, or it could not start: ftown looks itself.
      else lookFromHere(folder).then(there, fails);
    });
    const end = setTimeout(() => { child.kill('SIGKILL'); }, 2 * FOLDER_LIMIT_MS);
    // One that hangs keeps nobody from ending.
    end.unref();
    child.unref();
    for (const line of [child.stdin, child.stdout, child.stderr]) (line as Socket | null)?.unref();
  });
}

async function lookFromHere(folder: string): Promise<void> {
  if (!(await stat(folder)).isDirectory()) throw fileInstead();
  await access(folder, constants.X_OK);
}

function lookHere(folder: string): void {
  if (!statSync(folder).isDirectory()) throw fileInstead();
  accessSync(folder, constants.X_OK);
}

/** Looks that have not come back. Further agents of the same folder wait for the same one. */
const looks = new Map<string, Promise<void>>();

/** tmux starts a program in the home folder when its own is gone, and says nothing. So each start looks first. */
export async function lookAtFolder(folder: string, look: (folder: string) => Promise<void> = folder => lookFromOutside(folder),
  limit: (over: () => void) => () => void = over => { const timer = setTimeout(over, FOLDER_LIMIT_MS); return () => clearTimeout(timer); }): Promise<void> {
  let seen = looks.get(folder);
  if (!seen) {
    seen = look(folder).finally(() => { looks.delete(folder); });
    looks.set(folder, seen);
  }
  await new Promise<void>((there, fails) => {
    const done = limit(() => fails(new FolderFault(`the project folder does not answer: ${folder}`)));
    seen.then(() => { done(); there(); }, (error: unknown) => { done(); fails(faultOf(folder, error)); });
  });
}

/** For a start without tmux, which cannot wait. */
export function lookAtFolderSync(folder: string): void {
  try { lookHere(folder); } catch (error) { throw faultOf(folder, error); }
}
