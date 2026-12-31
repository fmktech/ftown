import { execFile, spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

/*
 * What `git worktree remove` would delete without a word. It asks `git status`, and that is silent about files that git ignores, about new
 * files when the person has set `status.showUntrackedFiles=no`, and about changed files with a mark (assume-unchanged, skip-worktree).
 */
const execFileAsync = promisify(execFile);
const LIMIT_MS = 30_000, MAX_BYTES = 10 * 1024 * 1024;
const MAX_NAMES = 3, MAX_NAME_LENGTH = 80, MAX_PATTERNS = 50, MAX_PATTERN_LENGTH = 200;

/** `names`: the first few, fit to be shown. */
export interface NamedFiles { count: number; folders: number; names: string[] }
export interface WorktreeContents {
  /** Changed or new files that git would report. */
  dirty: boolean;
  /** Ignored by git, and not plainly something that can be built again. */
  ignored: NamedFiles;
  /** There, but with a mark that hides their changes from git status. */
  hidden: NamedFiles;
  /** What stands in ftown.rebuildable and is not used. */
  unusedPatterns: string[];
}

/** In doubt a name is not here: rather one worktree too many than somebody's work. `out` and `.cache` hold work in real projects. */
const REBUILT_FOLDERS = new Set(['node_modules', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', 'dist', 'build', 'target', 'coverage', '__pycache__', '.venv', 'venv',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', 'test-results', 'playwright-report']);
const REBUILT_FILES = /^(?:.+\.(?:tsbuildinfo|pyc)|\.DS_Store|Thumbs\.db)$/;

/** Names come from anybody: nothing in them may move a terminal's cursor or turn its text around. */
export function shownName(name: string): string {
  const safe = name.replace(/\n/g, '\\n').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => { const code = char.codePointAt(0)!; return code < 256 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`; });
  const letters = [...safe];
  return letters.length > MAX_NAME_LENGTH ? `${letters.slice(0, MAX_NAME_LENGTH - 1).join('')}…` : safe;
}
const none = (): NamedFiles => ({ count: 0, folders: 0, names: [] });
function add(files: NamedFiles, name: string): void {
  files.count++;
  if (name.endsWith('/')) files.folders++;
  if (files.names.length < MAX_NAMES) files.names.push(shownName(name));
}

/** `*` within one name. Goes back to the last star only, so that no pattern can take long. */
function nameMatches(pattern: string, name: string): boolean {
  let p = 0, n = 0, star = -1, from = 0;
  while (n < name.length) {
    if (pattern[p] === '*') { star = p++; from = n; }
    else if (p < pattern.length && pattern[p] === name[n]) { p++; n++; }
    else if (star >= 0) { p = star + 1; n = ++from; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}
/** The same one level higher: `**` stands for any number of folders. */
function pathMatches(pattern: readonly string[], path: readonly string[]): boolean {
  let p = 0, n = 0, star = -1, from = 0;
  while (n < path.length) {
    if (pattern[p] === '**') { star = p++; from = n; }
    else if (p < pattern.length && nameMatches(pattern[p], path[n])) { p++; n++; }
    else if (star >= 0) { p = star + 1; n = ++from; }
    else return false;
  }
  while (pattern[p] === '**') p++;
  return p === pattern.length;
}
/** Goes only when it is named exactly, never by a wide pattern. */
const precious = (name: string) => /^\.(?:env|security-notes$)/i.test(name);

/** A name counts anywhere, a path from the top of the worktree. */
export function readPatterns(raw: readonly string[]): { matches: (path: string) => boolean; unused: string[] } {
  const used: string[][] = [], unused: string[] = [];
  raw.forEach((text, place) => {
    const parts = text.replace(/\/$/, '').split('/');
    if (place >= MAX_PATTERNS || text.length > MAX_PATTERN_LENGTH || !text.replace(/[*?./]/g, '') || parts.some(part => part === '' || part === '.' || part === '..')) unused.push(shownName(text));
    else used.push(parts.length === 1 ? ['**', ...parts] : parts);
  });
  return { unused, matches: path => {
    const parts = path.replace(/\/$/, '').split('/'), exact = parts.filter(precious);
    return used.some(pattern => exact.every(name => pattern.includes(name)) && pathMatches(pattern, parts));
  } };
}

const environment = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0' });
async function git(cwd: string, args: readonly string[], maxBytes = MAX_BYTES): Promise<string> {
  try { return (await execFileAsync('git', [...args], { cwd, timeout: LIMIT_MS, maxBuffer: maxBytes, env: environment() })).stdout; }
  catch (error) {
    if ((error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Too many files to look through');
    throw error;
  }
}
async function patternsOf(folder: string): Promise<string[]> {
  try { return (await git(folder, ['config', '--get-all', '-z', 'ftown.rebuildable'])).split('\0').slice(0, -1); }
  catch (error) { if ((error as { code?: unknown }).code === 1) return []; throw error; }
}
/** Null: not there. */
async function kindOf(path: string): Promise<'link' | 'other' | null> {
  try { return (await lstat(path)).isSymbolicLink() ? 'link' : 'other'; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) return null; throw error; }
}

/** The index of a large project does not have to fit into memory: only the marked files are kept. */
function markedFiles(folder: string, maxBytes: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['ls-files', '-v', '-z'], { cwd: folder, env: environment(), stdio: ['ignore', 'pipe', 'pipe'], timeout: LIMIT_MS }), marked: string[] = [];
    let rest = '', size = 0, said = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => { said = (said + text).slice(-2_000); });
    child.stdout.on('data', (text: string) => {
      const lines = (rest + text).split('\0'); rest = lines.pop()!;
      // A small letter: assume-unchanged. S: skip-worktree.
      for (const line of lines) if (/^(?:[a-z]|S) /.test(line)) { marked.push(line.slice(2)); size += line.length; }
      if (size > maxBytes) { child.kill(); reject(new Error('Too many files to look through')); }
    });
    child.on('error', reject);
    child.on('close', (code, signal) => code === 0 ? resolve(marked) : reject(new Error(said.trim() || `git ls-files ended with ${signal ?? code}`)));
  });
}

/** Throws when it cannot look: then nobody may take the folder for empty. `now` and `maxBytes`: for the tests. */
export async function lookInWorktree(folder: string, { now = Date.now, maxBytes = MAX_BYTES }: { now?: () => number; maxBytes?: number } = {}): Promise<WorktreeContents> {
  const end = now() + LIMIT_MS, inTime = () => { if (now() > end) throw new Error('Looking through the files took too long'); };
  // No setting of the person may change the answer. Git names an ignored folder once and does not go into it.
  const lines = (await git(folder, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=none'], maxBytes)).split('\0');
  const found: WorktreeContents = { dirty: false, ignored: none(), hidden: none(), unusedPatterns: [] }, ignored: string[] = [];
  for (let at = 0; at < lines.length - 1; at++) {
    const line = lines[at], path = line.slice(3);
    if (line.startsWith('!! ')) { ignored.push(path); continue; }
    found.dirty = true;
    // The old name follows as an entry of its own.
    if (/[RC]/.test(line.slice(0, 2))) at++;
  }
  if (ignored.length) {
    const project = readPatterns(await patternsOf(folder));
    for (const path of ignored) {
      inTime();
      const isFolder = path.endsWith('/'), name = path.replace(/\/$/, '').split('/').pop()!;
      if ((isFolder ? REBUILT_FOLDERS.has(name) : REBUILT_FILES.test(name)) || project.matches(path)) {
        // Somebody works in it when it has a repository of its own.
        if (!isFolder || await kindOf(join(folder, path, '.git')) === null) continue;
      } else if (!isFolder && await kindOf(join(folder, path)) === 'link') continue;
      add(found.ignored, path);
    }
    if (found.ignored.count) found.unusedPatterns = project.unused;
  }
  const gone = new Set<string>();
  for (const path of await markedFiles(folder, maxBytes)) {
    inTime();
    // A sparse checkout leaves whole folders out: look for each only once.
    const parent = path.slice(0, path.lastIndexOf('/') + 1);
    if (gone.has(parent)) continue;
    // A name that is no UTF-8 cannot be looked up here: rather keep.
    if (path.includes('\uFFFD') || await kindOf(join(folder, path)) !== null) add(found.hidden, path);
    else if (parent && await kindOf(join(folder, parent)) === null) gone.add(parent);
  }
  return found;
}

function listed({ count, folders, names }: NamedFiles, what: string): string {
  const kind = folders === 0 ? (count === 1 ? 'file' : 'files') : folders === count ? (count === 1 ? 'folder' : 'folders') : 'files or folders';
  const more = count - names.length;
  return `${count} ${kind} ${what}: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
/** Null: nothing that would be missed. Uncommitted changes are told by whoever asks. */
export function silentLoss({ ignored, hidden, unusedPatterns }: Pick<WorktreeContents, 'ignored' | 'hidden' | 'unusedPatterns'>): string | null {
  const parts = [...(ignored.count ? [listed(ignored, 'that git ignores')] : []), ...(hidden.count ? [listed(hidden, 'hidden from git status')] : [])];
  if (!parts.length) return null;
  const unused = unusedPatterns.length ? ` (not used from ftown.rebuildable: ${unusedPatterns.slice(0, MAX_NAMES).map(text => `'${text}'`).join(', ')}${unusedPatterns.length > MAX_NAMES ? ` and ${unusedPatterns.length - MAX_NAMES} more` : ''})` : '';
  return parts.join('; ') + unused;
}
