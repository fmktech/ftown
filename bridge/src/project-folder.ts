import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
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

/** The words of the system for its codes. They end what `ls` says; before them stands the folder, whose name can be anything. */
const WORDS: [RegExp, string][] = [[/: No such file or directory$/, 'ENOENT'], [/: Not a directory$/, 'ENOTDIR'], [/: Permission denied$/, 'EACCES'], [/: Operation not permitted$/, 'EPERM'], [/: File name too long$/, 'ENAMETOOLONG']];

/**
 * In a process of its own. A look at a network drive that hangs would hold one of the few threads with which node reads files, and a few such
 * folders would stop ftown for all agents. With "/." at the end it also needs the right to enter.
 */
function lookFromOutside(folder: string): Promise<void> {
  return new Promise((there, fails) => {
    const child = execFile('ls', ['-d', '--', `${folder}/.`], { env: { ...process.env, LC_ALL: 'C' } }, (error, _out, said) => {
      clearTimeout(end);
      if (!error) { there(); return; }
      // Without `ls` ftown has to look itself.
      if (/^spawn\b/.test(String((error as { syscall?: unknown }).syscall ?? ''))) { try { lookHere(folder); there(); } catch (fault) { fails(fault); } return; }
      const words = said.trim();
      fails(Object.assign(new Error(words), { code: WORDS.find(([ends]) => ends.test(words))?.[1] }));
    });
    const end = setTimeout(() => { child.kill('SIGKILL'); }, 2 * FOLDER_LIMIT_MS);
    // One that hangs keeps nobody from ending.
    end.unref();
    child.unref();
    for (const line of [child.stdin, child.stdout, child.stderr]) (line as Socket | null)?.unref();
  });
}

function lookHere(folder: string): void {
  if (!statSync(folder).isDirectory()) throw fileInstead();
  accessSync(folder, constants.X_OK);
}

/** Looks that have not come back. Further agents of the same folder wait for the same one. */
const looks = new Map<string, Promise<void>>();

/** tmux starts a program in the home folder when its own is gone, and says nothing. So each start looks first. */
export async function lookAtFolder(folder: string, look: (folder: string) => Promise<void> = lookFromOutside,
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
