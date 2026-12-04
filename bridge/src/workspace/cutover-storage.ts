import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { get, type WorkspaceBundle, type WorkspaceSnapshot } from './authority.js';
import { readGuard } from './continuity.js';

export function cutoverStat(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export function requireCutoverDirectory(path: string): void {
  const stat = cutoverStat(path);
  if (!stat?.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw new Error(`Expected an owner-only directory: ${path}`);
  }
}

export function readCutoverFile(path: string, limit = 128 * 1024 * 1024, ownerOnly = true): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit || (ownerOnly && process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw new Error(`Expected an owner-only regular file: ${path}`);
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function syncCutoverPath(path: string): void {
  if (process.platform === 'win32' && cutoverStat(path)?.isDirectory()) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function syncCutoverMove(source: string, destination: string): void {
  syncCutoverPath(dirname(destination));
  if (dirname(source) !== dirname(destination)) syncCutoverPath(dirname(source));
}

export function readCutoverTrust(path: string): { bundle: WorkspaceBundle | null; upstream: unknown } {
  const stat = cutoverStat(path);
  if (!stat) return { bundle: null, upstream: null };
  // SQLite opens by pathname. The checkout is offline, and both the directory and file are owner-only.
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw new Error(`Expected an owner-only workspace trust database: ${path}`);
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try { return { bundle: get<WorkspaceBundle>(db, 'bundle'), upstream: get(db, 'upstream') }; } finally { db.close(); }
}

export function readCutoverContinuity(path: string): Pick<WorkspaceSnapshot, 'workspaceId' | 'generation' | 'revision' | 'head'> | null {
  const stat = cutoverStat(path);
  if (!stat?.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw new Error('Restore the retained workspace continuity store before recovery.');
  }
  const db = new DatabaseSync(':memory:');
  try {
    const uri = pathToFileURL(path);
    uri.searchParams.set('mode', 'ro');
    db.prepare('ATTACH DATABASE ? AS continuity').run(uri.href);
    const retained = readGuard(db);
    if (retained && (typeof retained.workspaceId !== 'string' || typeof retained.head !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(retained.workspaceId) || !/^[A-Za-z0-9_-]{43}$/.test(retained.head) ||
      !Number.isSafeInteger(retained.generation) || retained.generation < 1 ||
      !Number.isSafeInteger(retained.revision) || retained.revision < 0)) throw new Error('Invalid retained workspace checkpoint');
    return retained;
  } finally { db.close(); }
}
