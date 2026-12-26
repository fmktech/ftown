import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, opendir, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from './home.js';
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadAccounts, type HarnessAccount } from './accounts.js';
import { readFrontMatter } from './skill-front-matter.js';
import { accountDirs, projectFolders, SKILL_FOLDERS, SKILL_HARNESSES, skillRoots, type RootReader, type SkillRoot } from './skill-roots.js';
import { backupFolder, readSharedState } from './shared-skills-record.js';
import { plainText, SKILL_DESCRIPTION_CHARS, SKILL_NAME_CHARS, SKILL_PATH_CHARS, SKILLS_PAGE_BYTES,
  type Skill, type SkillHarnessInfo, type SkillInventory, type SkillPlace, type SkillsPage, type SkillState } from './skills-protocol.js';

export interface SkillLimits {
  /** Per skill. */ files: number; bytes: number;
  /** Per computer. */ skills: number; ms: number;
  /** Per folder listed, and folders searched below one entry of a skills folder. */ entries: number; folders: number;
}
export const SKILL_LIMITS: SkillLimits = { files: 2_000, bytes: 64 * 1024 * 1024, skills: 2_000, ms: 15_000, entries: 5_000, folders: 200 };
const FRONT_MATTER_BYTES = 64 * 1024;
const SETTINGS_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_PLACES = 100;
const MAX_ISSUES = 50;
const MAX_FILE_DEPTH = 32;
/** File operations of a scan share the process's few file threads with the rest of the bridge: use two at most. */
const WORKERS = 2;
/** Written by file managers, version control and package managers, not part of a skill's content. */
export const CLUTTER = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.git', '__pycache__', 'node_modules']);

export interface ScanOptions {
  bridgeId: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  accounts?: HarnessAccount[];
  /** Absolute folder whose project skills are included. */
  project?: string;
  limits?: Partial<SkillLimits>;
  now?: () => number;
  /** True while this process changes shared skills: an open change is then not an interrupted one. */
  changing?: () => boolean;
  /** False leaves out the folders an administrator fills for every user. */
  systemFolders?: boolean;
}

interface ScanRoot extends SkillRoot { plugin?: string; /** The folder may itself be one skill. */ self?: boolean; skip?: string }
interface Found { root: ScanRoot; path: string; name: string; depth: number; real: string | null; link?: string; state?: SkillState }
type Entry = { name: string; kind: 'dir' | 'file' | 'link' | 'other' };

class TimedOut extends Error {}
const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const missing = (error: unknown) => code(error) === 'ENOENT' || code(error) === 'ENOTDIR';
const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Reads at most `limit` bytes of a regular file; never waits on a pipe or device. */
async function readStart(path: string, limit: number): Promise<{ text: string; complete: boolean }> {
  const file = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Not a file');
    const buffer = Buffer.alloc(Math.min(info.size, limit) + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return { text: buffer.subarray(0, Math.min(size, limit)).toString('utf8'), complete: size <= limit };
  } finally { await file.close(); }
}

/** A JSON settings file of a harness; an absent or damaged one names no plugins. */
async function readJson(path: string): Promise<Record<string, unknown>> {
  try {
    const { text, complete } = await readStart(await realpath(path), SETTINGS_BYTES);
    return complete ? record(JSON.parse(text)) : {};
  } catch { return {}; }
}

/** The same folder can be reached through several accounts or plugins: each reader and account is kept once. */
export function mergeReaders(into: SkillPlace['readers'], more: SkillPlace['readers']): void {
  for (const reader of more) {
    const same = into.find(other => other.harness === reader.harness);
    if (!same) into.push(reader);
    else if (reader.accounts) same.accounts = [...new Set([...same.accounts ?? [], ...reader.accounts])];
  }
}

/** Orders `1.10.0` after `1.9.0`, as Codex does when it picks the installed version it loads. */
const compareVersions = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/** Where a listed skill really is: the display paths of the inventory are cleaned text. `real` is null when it cannot be opened. */
export interface LocatedSkill { skill: Skill; real: string | null; places: Array<{ path: string; root: string; readers: SkillPlace['readers'] }> }

export async function scanSkills(options: ScanOptions): Promise<SkillInventory> { return (await locateSkills(options)).inventory; }

/** The line of one file or link in a skill's content hash. `name` uses "/" and composed letters. */
export const hashLine = (kind: 'file' | 'link', name: string, value: string): string => `${kind}\0${name}\0${value}\n`;
export function hashContent(content: Array<[name: string, line: string]>): string {
  content.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return createHash('sha256').update(content.map(([, line]) => line).join('')).digest('hex');
}

/**
 * Lists the skills of this computer. Reads only: the skills folders of every harness and account, plugins their settings turn on,
 * and the named project folder. A damaged skill becomes a state of that skill; reaching a limit sets `incomplete`.
 */
export async function locateSkills(options: ScanOptions): Promise<{ inventory: SkillInventory; located: LocatedSkill[]; accounts: HarnessAccount[] }> {
  const { bridgeId, home = homedir(), env = process.env, project, systemFolders = true } = options;
  const limits = { ...SKILL_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const takenAt = Date.now();
  const startedAt = now();
  const dirs = { home, env, platform: process.platform };
  const issues: SkillInventory['issues'] = [];
  let incomplete = false;
  const shown = (path: string) => plainText(path === home ? '~' : inside(home, path) ? '~' + path.slice(home.length) : path, SKILL_PATH_CHARS);
  const issue = (path: string, problem: SkillInventory['issues'][number]['problem']) => {
    incomplete = true;
    if (issues.length < MAX_ISSUES && !issues.some(known => known.path === shown(path))) issues.push({ path: shown(path), problem });
  };

  // The clock is checked before each file operation; the timer also ends one that hangs on a dead network folder.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimedOut()), limits.ms); });
  deadline.catch(() => undefined);
  const timed = <T>(run: () => Promise<T>): Promise<T> => {
    if (now() - startedAt > limits.ms) return Promise.reject(new TimedOut());
    return Promise.race([run(), deadline]);
  };

  const list = async (path: string): Promise<{ entries: Entry[]; more: boolean }> => {
    const entries: Entry[] = [];
    const folder = await opendir(path);
    try {
      for (;;) {
        const entry = await folder.read();
        if (!entry) return { entries: entries.sort((a, b) => a.name < b.name ? -1 : 1), more: false };
        if (entries.length >= limits.entries) return { entries, more: true };
        entries.push({ name: entry.name, kind: entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other' });
      }
    } finally { await folder.close(); }
  };
  const folderNames = async (path: string): Promise<string[]> => {
    try { return (await timed(() => list(path))).entries.filter(entry => entry.kind !== 'file' && !entry.name.startsWith('.')).map(entry => entry.name); }
    catch (error) {
      if (error instanceof TimedOut) throw error;
      if (!missing(error)) issue(path, 'unreadable');
      return [];
    }
  };

  async function managedRoots(accounts: readonly HarnessAccount[], userRoots: SkillRoot[], projects: string[]): Promise<ScanRoot[]> {
    const roots: ScanRoot[] = [];
    const reader = (harness: 'claude' | 'codex' | 'antigravity', account?: string): RootReader =>
      ({ harness, depth: SKILL_FOLDERS[harness]!.depth, ...(account && { accounts: [account] }) });

    const claude = accountDirs('claude', dirs, accounts);
    for (const dir of new Set([...claude.map(entry => resolve(entry.dir)), join(home, '.claude')])) {
      const ids = claude.filter(entry => resolve(entry.dir) === dir).map(entry => entry.account);
      const readers: RootReader[] = ids.length ? [{ ...reader('claude'), accounts: ids }] : [];
      // Skills Claude downloads from claude.ai. Harnesses that search Claude's folder in depth find them too.
      const synced = join(dir, 'skills', 'synced');
      const deep = (userRoots.find(root => root.path === join(dir, 'skills'))?.readers ?? [])
        .filter(other => other.harness !== 'claude' && other.depth > 2).map(other => ({ ...other, depth: other.depth - 2 }));
      for (const bucket of await folderNames(synced)) roots.push({ path: join(synced, bucket), source: 'claude.ai', readers: [...readers, ...deep] });
      if (!ids.length) continue;
      const enabled = record((await timed(() => readJson(join(dir, 'settings.json')))).enabledPlugins);
      const plugins = join(dir, 'plugins');
      for (const bucket of await folderNames(join(plugins, 'synced'))) for (const name of await folderNames(join(plugins, 'synced', bucket))) {
        if (enabled[`${name}@synced`] !== false) roots.push(...await claudePlugin(join(plugins, 'synced', bucket, name), `${name}@claude.ai`, readers));
      }
      const installed = record((await timed(() => readJson(join(env.CLAUDE_CODE_PLUGIN_CACHE_DIR?.trim() || plugins, 'installed_plugins.json')))).plugins);
      for (const [plugin, installs] of Object.entries(installed)) {
        if (enabled[plugin] === false || !Array.isArray(installs)) continue;
        for (const install of installs.map(record)) {
          const own = install.projectPath === undefined || (typeof install.projectPath === 'string' && projects.includes(resolve(install.projectPath)));
          if (own && typeof install.installPath === 'string' && isAbsolute(install.installPath)) roots.push(...await claudePlugin(install.installPath, plugin, readers));
        }
      }
    }

    for (const { account, dir } of accountDirs('codex', dirs, accounts)) {
      const cache = join(dir, 'plugins', 'cache');
      const markets = await folderNames(cache);
      if (!markets.length) continue;
      const config = await timed(() => readStart(join(dir, 'config.toml'), SETTINGS_BYTES)).then(file => file.text, () => '');
      for (const market of markets) for (const name of await folderNames(join(cache, market))) {
        const heading = `[plugins."${name}@${market}"]`;
        const lines = config.split(/\r?\n/).map(line => line.trim());
        const start = lines.indexOf(heading);
        const section = start < 0 ? [] : lines.slice(start + 1);
        const end = section.findIndex(line => line.startsWith('['));
        if (start < 0 || section.slice(0, end < 0 ? undefined : end).some(line => /^enabled\s*=\s*false\b/.test(line))) continue;
        const versions = (await folderNames(join(cache, market, name))).sort(compareVersions);
        const version = versions.includes('local') ? 'local' : versions.at(-1);
        if (version) roots.push({ path: join(cache, market, name, version, 'skills'), source: 'plugin', plugin: `${name}@${market}`, readers: [reader('codex', account)] });
      }
    }

    const antigravity = join(home, '.gemini', 'config', 'plugins');
    for (const name of await folderNames(antigravity))
      roots.push({ path: join(antigravity, name, 'skills'), source: 'plugin', plugin: name, readers: [reader('antigravity')] });
    return roots;
  }

  /** A Claude plugin's `skills` folder and the further folders its manifest names, which must stay inside the plugin. */
  async function claudePlugin(path: string, plugin: string, readers: RootReader[]): Promise<ScanRoot[]> {
    const roots: ScanRoot[] = [{ path: join(path, 'skills'), source: 'plugin', plugin, readers }];
    const { skills } = await timed(() => readJson(join(path, '.claude-plugin', 'plugin.json')));
    for (const extra of (Array.isArray(skills) ? skills : [skills]).slice(0, 50)) {
      if (typeof extra !== 'string') continue;
      const target = resolve(path, extra);
      try {
        if (inside(resolve(path), target) && target !== roots[0].path
          && inside(await timed(() => realpath(path)), await timed(() => realpath(target)))) roots.push({ path: target, source: 'plugin', plugin, readers, self: true });
      } catch (error) { if (error instanceof TimedOut) throw error; }
    }
    return roots;
  }

  /** The skills below one entry of a skills folder. A linked folder is searched one level down only, so a link to a home folder or disk is not a scan. */
  async function search(root: ScanRoot, rootReal: string, name: string, kind: Entry['kind'], maxDepth: number): Promise<Found[]> {
    const top = join(root.path, name);
    const found: Found[] = [];
    const seen = new Set<string>();
    const queue = [{ path: top, depth: 1, kind, left: maxDepth - 1 }];
    let folders = 0;
    for (const item of queue) {
      const base = { root, path: item.path, name: basename(item.path), depth: item.depth };
      let real: string;
      try { real = await timed(() => realpath(item.path)); }
      catch (error) {
        if (error instanceof TimedOut) throw error;
        if (item.kind !== 'link') { found.push({ ...base, real: null, state: 'unreadable' }); continue; }
        const target = await timed(() => readLink(item.path));
        found.push({ ...base, real: null, link: target, state: code(error) === 'ELOOP' ? 'link-loop' : missing(error) ? 'broken-link' : 'unreadable' });
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      // Skills folders reached through a link hold links too.
      const linked = item.kind === 'link' || rootReal !== root.path;
      const link = linked ? { link: shown(real) } : {};
      let entries: Entry[];
      try {
        if (item.kind === 'link' && !(await timed(() => stat(real))).isDirectory()) continue;
        if (++folders > limits.folders) { issue(top, 'too-many'); break; }
        entries = (await timed(() => list(real))).entries;
      } catch (error) {
        if (error instanceof TimedOut) throw error;
        found.push({ ...base, ...link, real: null, state: 'unreadable' });
        continue;
      }
      if (entries.some(entry => entry.name === 'SKILL.md' && (entry.kind === 'file' || entry.kind === 'link'))) { found.push({ ...base, ...link, real }); continue; }
      const left = item.kind === 'link' ? Math.min(1, item.left) : item.left;
      if (left > 0) for (const entry of entries) {
        if ((entry.kind === 'dir' || entry.kind === 'link') && !entry.name.startsWith('.') && !CLUTTER.has(entry.name))
          queue.push({ path: join(item.path, entry.name), depth: item.depth + 1, kind: entry.kind, left: left - 1 });
      }
    }
    // Links that lead nowhere matter only as an entry of the skills folder or beside other skills.
    const useful = found.filter(item => item.depth === 1 || item.state === undefined || found.some(other => other.state === undefined));
    if (useful.length) return useful;
    const link = kind === 'link' || rootReal !== root.path ? { link: shown(await timed(() => realpath(top)).catch(() => top)) } : {};
    if (kind === 'link' && !(await timed(() => stat(top))).isDirectory()) return [];
    return [{ root, path: top, name, depth: 1, real: null, ...link, state: 'no-skill-file' }];
  }

  async function readLink(path: string): Promise<string> {
    const target = await readlink(path);
    return plainText(isAbsolute(target) ? shown(target) : target, SKILL_PATH_CHARS);
  }

  async function searchRoot(root: ScanRoot): Promise<Found[]> {
    const maxDepth = Math.max(1, ...root.readers.map(reader => reader.depth));
    let rootReal: string;
    let entries: Entry[];
    try {
      rootReal = (await timed(() => lstat(root.path))).isSymbolicLink() ? await timed(() => realpath(root.path)) : root.path;
      const listed = await timed(() => list(root.path));
      if (listed.more) issue(root.path, 'too-many');
      entries = listed.entries;
    } catch (error) {
      if (error instanceof TimedOut) issue(root.path, 'timed-out');
      else if (!missing(error)) issue(root.path, 'unreadable');
      return [];
    }
    if (root.self && entries.some(entry => entry.name === 'SKILL.md' && entry.kind !== 'dir'))
      return [{ root, path: root.path, name: basename(root.path), depth: 1, ...await timed(() => realpath(root.path)).then(real => ({ real }),
        (error): Pick<Found, 'real' | 'state'> => ({ real: null, state: error instanceof TimedOut ? 'timed-out' : 'unreadable' })) }];
    const found: Found[] = [];
    for (const { name, kind } of entries) {
      if ((kind !== 'dir' && kind !== 'link') || name.startsWith('.') || CLUTTER.has(name) || name.toLowerCase() === root.skip) continue;
      try { found.push(...await search(root, rootReal, name, kind, maxDepth)); }
      catch (error) {
        if (!(error instanceof TimedOut)) { found.push({ root, path: join(root.path, name), name, depth: 1, real: null, state: 'unreadable' }); continue; }
        incomplete = true;
        found.push({ root, path: join(root.path, name), name, depth: 1, real: null, state: 'timed-out' });
      }
      if (found.length > limits.skills) { issue(root.path, 'too-many'); break; }
    }
    return found;
  }

  /** Name, description, size and content hash of one real skill folder. */
  async function inspect(real: string): Promise<Pick<Skill, 'state' | 'hash' | 'files' | 'bytes' | 'modifiedAt'> & { name?: string; description?: string }> {
    const problems = new Set<SkillState>();
    const content: Array<[path: string, line: string]> = [];
    let files = 0, bytes = 0, modified = 0;
    let head: ReturnType<typeof readFrontMatter> = null;
    let failed = false;
    try {
      const main = await timed(() => realpath(join(real, 'SKILL.md')));
      if (!inside(real, main)) problems.add('outside-link');
      else head = readFrontMatter((await timed(() => readStart(main, FRONT_MATTER_BYTES))).text);
    } catch (error) { failed = true; problems.add(error instanceof TimedOut ? 'timed-out' : missing(error) ? 'no-skill-file' : 'unreadable'); }
    if (!failed && !problems.size && !head) problems.add('bad-front-matter');

    const buffer = Buffer.alloc(CHUNK_BYTES);
    const hashFile = async (path: string): Promise<string> => {
      const file = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const hash = createHash('sha256');
        for (;;) {
          const { bytesRead } = await timed(() => file.read(buffer, 0, buffer.length, null));
          if (!bytesRead) return hash.digest('hex');
          bytes += bytesRead;
          if (bytes > limits.bytes) throw new RangeError('Skill too large');
          hash.update(buffer.subarray(0, bytesRead));
        }
      } finally { await file.close(); }
    };
    const pending = [{ path: real, name: '', depth: 0 }];
    try {
      for (let folder = pending.pop(); folder; folder = pending.pop()) {
        const { path: current, name: prefix, depth } = folder;
        let listed: Awaited<ReturnType<typeof list>>;
        try { listed = await timed(() => list(current)); }
        catch (error) { if (error instanceof TimedOut) throw error; problems.add('unreadable'); continue; }
        if (listed.more || depth > MAX_FILE_DEPTH) throw new RangeError('Skill too large');
        for (const entry of listed.entries) {
          if (CLUTTER.has(entry.name)) continue;
          const path = join(current, entry.name);
          // macOS may return decomposed letters; the same name must hash alike everywhere.
          const name = (prefix ? prefix + '/' : '') + entry.name.normalize('NFC');
          if (entry.kind === 'dir') { pending.push({ path, name, depth: depth + 1 }); continue; }
          if (entry.kind === 'other') continue;
          if (++files > limits.files) throw new RangeError('Skill too large');
          try {
            if (entry.kind === 'link') {
              const target = await timed(() => realpath(path)).catch(error => { if (error instanceof TimedOut) throw error; return null; });
              if (target === null || !inside(real, target)) problems.add('outside-link');
              else content.push([name, hashLine('link', name, relative(real, target).split(sep).join('/').normalize('NFC'))]);
              continue;
            }
            const info = await timed(() => lstat(path));
            modified = Math.max(modified, info.mtimeMs);
            if (bytes + info.size > limits.bytes) { bytes += info.size; throw new RangeError('Skill too large'); }
            content.push([name, hashLine('file', name, await hashFile(path))]);
          } catch (error) {
            if (error instanceof TimedOut || error instanceof RangeError) throw error;
            problems.add('unreadable');
          }
        }
      }
    } catch (error) {
      if (!(error instanceof TimedOut) && !(error instanceof RangeError)) throw error;
      problems.add(error instanceof TimedOut ? 'timed-out' : 'too-large');
    }
    if (problems.has('timed-out')) incomplete = true;
    const state = (['no-skill-file', 'unreadable', 'bad-front-matter', 'timed-out', 'too-large', 'outside-link'] as const).find(problem => problems.has(problem)) ?? 'ok';
    const comparable = [...problems].every(problem => problem === 'bad-front-matter');
    const hash = comparable ? hashContent(content) : null;
    return { state, hash, files, bytes, modifiedAt: modified ? Math.round(modified) : null, name: head?.name, description: head?.description };
  }

  const harnesses = async (accounts: readonly HarnessAccount[]): Promise<SkillHarnessInfo[]> => {
    const path = (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute);
    const names = (program: string) => process.platform === 'win32' ? ['.exe', '.cmd', '.bat'].map(suffix => program + suffix) : [program];
    const runnable = async (file: string) => {
      try { return (await stat(file)).isFile() && (await access(file, fsConstants.X_OK), true); } catch { return false; }
    };
    return Promise.all(SKILL_HARNESSES.map(async harness => {
      const folders = SKILL_FOLDERS[harness];
      const files = folders ? path.flatMap(dir => folders.programs.flatMap(names).map(name => join(dir, name)))
        : [join(home, '.kimi-code', 'bin', names('kimi')[0])];
      let installed = false;
      for (const file of files) if (await timed(() => runnable(file)).catch(() => false)) { installed = true; break; }
      const own = folders?.account && accounts.filter(account => account.harness === harness).map(({ id, label }) => ({ id, ...(label && { label: plainText(label, SKILL_NAME_CHARS) }) }));
      return { id: harness, known: folders !== null, installed, ...(own && { accounts: [{ id: 'default' }, ...own] }) };
    }));
  };

  try {
    let accounts = options.accounts;
    if (!accounts) {
      try { accounts = loadAccounts().accounts; }
      catch { accounts = []; issue(join(home, '.ftown', 'accounts.json'), 'unreadable'); }
    }
    // Before the scan, so a scan that runs out of time does not make every program look absent, or every skill look unshared.
    const shared = await timed(() => readSharedState(home));
    const programs = await harnesses(accounts);
    const projects = project === undefined ? undefined : await projectFolders(project, path => timed(() => lstat(path)).then(() => true, () => false));
    const claudeSkills = new Set([...accountDirs('claude', dirs, accounts).map(({ dir }) => resolve(dir, 'skills')), join(home, '.claude', 'skills')]);
    const base = skillRoots(dirs, accounts, projects).filter(root => systemFolders || root.source !== 'system');
    const roots: ScanRoot[] = base.map(root => claudeSkills.has(root.path) ? { ...root, skip: 'synced' } : root);
    try { roots.push(...await managedRoots(accounts, base, projects?.inside ?? [])); }
    catch (error) { if (!(error instanceof TimedOut)) throw error; incomplete = true; }

    const skills = new Map<string, Skill & { folder: string }>();
    const locations = new Map<string, LocatedSkill['places']>();
    const reals: string[] = [];
    const ownCopies = await timed(() => realpath(join(home, '.ftown', 'skills'))).catch(() => null);
    for (const root of roots) for (const item of await searchRoot(root)) {
      const place: SkillPlace = { path: shown(item.path), ...(item.link !== undefined && { link: item.link }),
        readers: root.readers.filter(reader => reader.depth >= item.depth).map(({ depth: _depth, ...reader }) => reader) };
      const key = item.real ?? item.path;
      const known = skills.get(key);
      const location = locations.get(key)?.find(other => other.path === item.path);
      if (location) mergeReaders(location.readers, structuredClone(place.readers));
      else if (known || skills.size < limits.skills) locations.set(key, [...locations.get(key) ?? [], { path: item.path, root: root.path, readers: structuredClone(place.readers) }]);
      if (known) {
        const same = known.places.find(other => other.path === place.path);
        if (same) mergeReaders(same.readers, place.readers);
        else if (known.places.length < MAX_PLACES) known.places.push(place);
        continue;
      }
      if (skills.size >= limits.skills) { issue(root.path, 'too-many'); break; }
      const source = item.real && ownCopies && inside(ownCopies, item.real) ? 'ftown' : root.source;
      skills.set(key, { folder: item.name, name: '', description: '', source, ...(root.plugin && { plugin: plainText(root.plugin, SKILL_NAME_CHARS * 2) }),
        state: item.state ?? 'timed-out', hash: null, files: 0, bytes: 0, modifiedAt: null, places: [place] });
      if (item.real) reals.push(item.real);
    }
    let next = 0;
    await Promise.all(Array.from({ length: WORKERS }, async () => {
      while (next < reals.length) {
        const real = reals[next++];
        const skill = skills.get(real)!;
        try { Object.assign(skill, await inspect(real)); }
        catch { skill.state = 'unreadable'; }
      }
    }));
    const located = [...skills].map(([key, { folder, ...skill }]): LocatedSkill => {
      const entry = Object.entries(shared.skills).find(([name]) => key === shared.folder(name))?.[1];
      return { real: reals.includes(key) ? key : null, places: locations.get(key) ?? [], skill: { ...skill,
        name: plainText(skill.name || folder, SKILL_NAME_CHARS) || '(no name)', description: plainText(skill.description ?? '', SKILL_DESCRIPTION_CHARS, true),
        ...(entry && { shared: { harnesses: entry.harnesses, accounts: entry.accounts, ...(entry.allowed && { allowed: entry.allowed }), changed: entry.changed.map(shown) } }) } };
    });
    located.sort((a, b) => a.skill.name.localeCompare(b.skill.name, 'en') || a.skill.places[0].path.localeCompare(b.skill.places[0].path, 'en'));
    return { accounts: [...accounts], located, inventory: { bridgeId, takenAt, harnesses: programs, incomplete, issues, skills: located.map(entry => entry.skill),
      ...(shared.interrupted && !options.changing?.() && { interrupted: shared.interrupted }), ...(shared.recovered && { recovered: { ...shared.recovered, ...(shared.recovered.kept && { kept: shown(shared.recovered.kept) }) } }), ...(shared.unfinished.length && { unfinished: shared.unfinished.map(shown) }), ...(shared.backups && { backups: shown(backupFolder(home)) }), ...(shared.damaged && { sharedUnreadable: true }) } };
  } finally { clearTimeout(timer); }
}

const SNAPSHOT_MS = 60_000;
const SNAPSHOTS = 8;
export interface SkillService {
  page(request: { cursor?: string; project?: string }): Promise<SkillsPage>;
  /** Skills were changed: a list asked for from now on is not answered by a scan that began before. */ changed(): void;
}

/** Checks a request from another program or computer. */
export function skillsRequest(value: unknown): { cursor?: string; project?: string } {
  const { cursor, project, ...rest } = record(value ?? {});
  if (Object.keys(rest).length || (cursor !== undefined && typeof cursor !== 'string') || (project !== undefined && typeof project !== 'string'))
    throw new Error('Invalid skills request');
  return { ...(cursor !== undefined && { cursor }), ...(project !== undefined && { project }) };
}

/** Answers in pages of one scan, kept briefly so a later page matches the first. One scan runs at a time. */
export function createSkillService({ scan, pageBytes = SKILLS_PAGE_BYTES, now = Date.now }: {
  scan: (project: string | undefined) => Promise<SkillInventory>; pageBytes?: number; now?: () => number;
}): SkillService {
  const snapshots = new Map<string, { inventory: SkillInventory; at: number }>();
  const running = new Map<string, Promise<SkillInventory>>();
  let last: Promise<unknown> = Promise.resolve();
  const answer = (id: string, inventory: SkillInventory, start: number): SkillsPage => {
    let end = start;
    let size = 2;
    while (end < inventory.skills.length) {
      const bytes = Buffer.byteLength(JSON.stringify(inventory.skills[end])) + 1;
      if (end > start && size + bytes > pageBytes) break;
      size += bytes; end++;
    }
    return { ...inventory, skills: inventory.skills.slice(start, end), total: inventory.skills.length,
      nextCursor: end < inventory.skills.length ? `${id}.${end}` : null };
  };
  return {
    changed: () => running.clear(),
    async page({ cursor, project }) {
      for (const [id, { at }] of snapshots) if (now() - at > SNAPSHOT_MS) snapshots.delete(id);
      if (cursor !== undefined) {
        const match = /^([0-9a-f-]{36})\.(\d{1,6})$/.exec(cursor);
        if (!match) throw new Error('Invalid skills cursor');
        const snapshot = snapshots.get(match[1]);
        if (!snapshot) throw new Error('This skills list has expired; ask again');
        snapshot.at = now();
        return answer(match[1], snapshot.inventory, Number(match[2]));
      }
      if (project !== undefined && (!isAbsolute(project) || project.includes('\0') || project.length > 4_096)) throw new Error('The project folder must be an absolute path');
      const key = project ?? '';
      let current = running.get(key);
      if (!current) {
        if (running.size >= 4) throw new Error('Too many skills requests; try again shortly');
        const started = last.then(() => scan(project)).finally(() => { if (running.get(key) === started) running.delete(key); });
        current = started;
        running.set(key, current);
        last = current.catch(() => undefined);
      }
      const inventory = await current;
      const id = randomUUID();
      const first = answer(id, inventory, 0);
      if (first.nextCursor !== null) {
        snapshots.set(id, { inventory, at: now() });
        while (snapshots.size > SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
      }
      return first;
    },
  };
}
