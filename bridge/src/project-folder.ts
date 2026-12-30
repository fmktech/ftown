import { accessSync, constants, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { StartFault } from './types.js';

/** The folder an agent is to work in cannot be used. The message is for the person. */
export class FolderFault extends Error {
  constructor(message: string, readonly why?: StartFault) { super(message); }
}

const fileInstead = () => Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });

function faultOf(folder: string, error: unknown): FolderFault {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new FolderFault(`the project folder is missing: ${folder}`, 'folder_missing');
  if (code === 'EACCES' || code === 'EPERM') return new FolderFault(`no permission to open the project folder: ${folder}`, 'no_permission');
  return new FolderFault(`the project folder cannot be opened (${code ?? 'unknown fault'}): ${folder}`);
}

/** tmux starts a program in the home folder when its own is gone, and says nothing. So each start looks first. It must not wait: a network folder can hang. */
export async function lookAtFolder(folder: string): Promise<void> {
  try {
    if (!(await stat(folder)).isDirectory()) throw fileInstead();
    await access(folder, constants.X_OK);
  } catch (error) { throw faultOf(folder, error); }
}

/** For a start without tmux, which cannot wait. */
export function lookAtFolderSync(folder: string): void {
  try {
    if (!statSync(folder).isDirectory()) throw fileInstead();
    accessSync(folder, constants.X_OK);
  } catch (error) { throw faultOf(folder, error); }
}
