import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { HarnessAccount } from './accounts.js';
import { claudeConfigDir, codexHome, opencodeConfigDir, xdgConfigHome } from './config-dirs.js';
import type { ShellType } from './harness-registry.js';
import type { SkillReader, SkillSource } from './skills-protocol.js';

/** Harnesses with their own skill folders. Provider flavors run Claude and read Claude's folders. */
export type SkillHarness = Exclude<ShellType, 'shell' | 'zai' | 'kimi' | 'deepseek' | 'fireworks'>;

interface Dirs { home: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }
interface AccountDir { account: string; dir: string }
interface SkillFolders {
  /** Program names that start this harness. */
  programs: string[];
  /** How many folders below a skills folder a SKILL.md may be: 1 is `skills/<name>/SKILL.md`. */
  depth: number;
  user: (dirs: Dirs) => string[];
  /** Folders inside each account's configuration folder. */
  account?: { harness: 'claude' | 'codex'; dir: (dirs: Dirs) => string };
  /** Installed for every user by an administrator. */
  system?: (dirs: Dirs) => string[];
  /** Below the project folder and each folder above it, up to the repository root. */
  project: string[];
  /** Searches project folders up to the root of the disk instead. */
  projectToRoot?: boolean;
}

const override = (value: string | undefined): string | undefined => value?.trim() ? value : undefined;
const agents = ({ home }: Dirs) => join(home, '.agents', 'skills');
/** Other harnesses read Claude's default folder, not the one CLAUDE_CONFIG_DIR names. */
const claudeDefault = ({ home }: Dirs) => join(home, '.claude', 'skills');
const grokSkills = ({ home, env }: Dirs) => join(override(env.GROK_HOME) ?? join(home, '.grok'), 'skills');
const cursorSkills = ({ home }: Dirs) => join(home, '.cursor', 'skills');

/**
 * Which skill folders each harness reads. The only such table: confirm a change against the harness's documentation or
 * source. `null` means nobody confirmed it, and ftown then says so. Checked 2026-12-24:
 *   claude       https://code.claude.com/docs/en/skills (locations, `synced`), /plugins/loading (plugins)
 *   codex        https://learn.chatgpt.com/docs/build-skills; openai/codex codex-rs/ext/skills/src/host_roots.rs ($CODEX_HOME/skills)
 *   opencode     https://opencode.ai/docs/skills; anomalyco/opencode packages/core/src/config/{discovery,plugin/skill,plugin/skill-scan}.ts
 *   grok         https://docs.x.ai/build/features/skills-plugins-marketplaces; xai-org/grok-build user-guide/08-skills.md
 *   muse         https://dev.meta.ai/docs/muse-code/extending
 *   antigravity  https://antigravity.google/docs/skills (Antigravity CLI)
 *   cursor       https://cursor.com/docs/skills; Cursor's published CLI package 2026.12.23 (index.js, skill folder list)
 *   pi           badlogic/pi-mono packages/coding-agent docs/skills.md and src/core/package-manager.ts
 *   omp          can1357/oh-my-pi docs/skills.md and packages/coding-agent/src/discovery
 */
export const SKILL_FOLDERS: Record<SkillHarness, SkillFolders | null> = {
  claude: {
    programs: ['claude'], depth: 1,
    account: { harness: 'claude', dir: ({ home, env }) => claudeConfigDir(home, env) },
    user: () => [],
    system: ({ platform }) => platform === 'darwin' ? ['/Library/Application Support/ClaudeCode/.claude/skills']
      : platform === 'win32' ? ['C:\\Program Files\\ClaudeCode\\.claude\\skills'] : ['/etc/claude-code/.claude/skills'],
    project: ['.claude/skills'],
  },
  codex: {
    programs: ['codex'], depth: 6,
    account: { harness: 'codex', dir: ({ home, env }) => codexHome(home, env) },
    user: dirs => [agents(dirs)],
    system: ({ platform }) => platform === 'win32' ? [] : ['/etc/codex/skills'],
    project: ['.agents/skills', '.codex/skills'],
  },
  opencode: {
    programs: ['opencode'], depth: 6,
    user: dirs => [...['skills', 'skill'].map(name => join(opencodeConfigDir(dirs.home, dirs.env), name)), claudeDefault(dirs), agents(dirs)],
    project: ['.opencode/skills', '.opencode/skill', '.claude/skills', '.agents/skills'], projectToRoot: true,
  },
  grok: {
    programs: ['grok'], depth: 6,
    user: dirs => [grokSkills(dirs), agents(dirs), claudeDefault(dirs), cursorSkills(dirs)],
    project: ['.grok/skills', '.agents/skills', '.claude/skills', '.cursor/skills'],
  },
  muse: {
    programs: ['muse'], depth: 1,
    user: dirs => [join(xdgConfigHome(dirs.home, dirs.env), 'muse', 'skills'), agents(dirs), claudeDefault(dirs),
      join(codexHome(dirs.home, dirs.env), 'skills')],
    project: ['.agents/skills', '.claude/skills', '.codex/skills'],
  },
  antigravity: {
    programs: ['agy'], depth: 1,
    user: dirs => [join(dirs.home, '.gemini', 'config', 'skills'), agents(dirs),
      join(dirs.home, '.gemini', 'antigravity-cli', 'skills'), join(dirs.home, '.gemini', 'skills')],
    project: ['.agents/skills', '.agent/skills'],
  },
  cursor: {
    programs: ['cursor-agent', 'agent'], depth: 6,
    user: dirs => [cursorSkills(dirs), agents(dirs), claudeDefault(dirs), join(dirs.home, '.codex', 'skills'), grokSkills(dirs)],
    project: ['.cursor/skills', '.agents/skills', '.claude/skills', '.codex/skills', '.grok/skills'],
  },
  pi: {
    programs: ['pi'], depth: 6,
    user: dirs => [join(override(dirs.env.PI_CODING_AGENT_DIR) ?? join(dirs.home, '.pi', 'agent'), 'skills'), agents(dirs)],
    project: ['.pi/skills', '.agents/skills'],
  },
  omp: {
    programs: ['omp'], depth: 1,
    user: dirs => [join(override(dirs.env.PI_CODING_AGENT_DIR) ?? join(dirs.home, override(dirs.env.PI_CONFIG_DIR) ?? '.omp', 'agent'), 'skills'),
      agents(dirs), join(dirs.home, '.agent', 'skills')],
    project: ['.omp/skills', '.agents/skills', '.agent/skills', '.claude/skills', '.codex/skills', '.opencode/skills'],
  },
  'kimi-code': null,
};
export const SKILL_HARNESSES = Object.keys(SKILL_FOLDERS) as SkillHarness[];

/** A reader sees a skill at most `depth` folders below the skills folder. */
export interface RootReader extends SkillReader { depth: number }
export interface SkillRoot { path: string; source: SkillSource; readers: RootReader[] }

export const realFolder = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
/**
 * Each harness's configuration folders: the default one and every registered account. A session of an account names that
 * account's folder in the environment; the default is then still the standard folder.
 */
export function accountDirs(harness: 'claude' | 'codex', dirs: Dirs, accounts: readonly HarnessAccount[]): AccountDir[] {
  const own = accounts.filter(account => account.harness === harness).map(({ id, configDir }) => ({ account: id, dir: configDir }));
  const { dir } = SKILL_FOLDERS[harness]!.account!;
  const named = dir(dirs);
  return [{ account: 'default', dir: own.some(account => realFolder(account.dir) === realFolder(named)) ? dir({ ...dirs, env: {} }) : named }, ...own];
}

/** Every skills folder once, with all the harnesses and accounts that read it. */
export function skillRoots(dirs: Dirs, accounts: readonly HarnessAccount[], project: ProjectFolders = { inside: [], above: [] }): SkillRoot[] {
  const roots = new Map<string, SkillRoot>();
  const add = (path: string, source: SkillSource, harness?: SkillHarness, account?: string) => {
    const key = resolve(path);
    // The first source wins: a project folder that is also a user folder (the home folder) stays the user's.
    let root = roots.get(key);
    if (!root) { root = { path: key, source, readers: [] }; roots.set(key, root); }
    if (!harness) return;
    let reader = root.readers.find(candidate => candidate.harness === harness);
    if (!reader) { reader = { harness, depth: SKILL_FOLDERS[harness]!.depth }; root.readers.push(reader); }
    if (account && !reader.accounts?.includes(account)) reader.accounts = [...reader.accounts ?? [], account];
  };
  // ftown's own copy: harnesses see it only through links.
  add(join(dirs.home, '.ftown', 'skills'), 'ftown');
  // The one copy of each shared skill, also when all its links are gone.
  add(join(dirs.home, '.ftown', 'shared-skills'), 'user');
  for (const harness of SKILL_HARNESSES) {
    const folders = SKILL_FOLDERS[harness];
    if (!folders) continue;
    const configs = folders.account ? accountDirs(folders.account.harness, dirs, accounts) : [];
    for (const { account, dir } of configs) add(join(dir, 'skills'), 'user', harness, account);
    for (const path of folders.user(dirs)) {
      if (configs.length) for (const { account } of configs) add(path, 'user', harness, account);
      else add(path, 'user', harness);
    }
    for (const path of folders.system?.(dirs) ?? []) add(path, 'system', harness);
  }
  for (const harness of SKILL_HARNESSES) for (const folder of [...project.inside, ...SKILL_FOLDERS[harness]?.projectToRoot ? project.above : []]) {
    for (const path of SKILL_FOLDERS[harness]?.project ?? []) add(join(folder, path), 'project', harness);
  }
  return [...roots.values()];
}

/** `inside`: the project folder up to its repository root, or the folder alone outside a repository. `above`: every folder over those. */
export interface ProjectFolders { inside: string[]; above: string[] }

export async function projectFolders(project: string, exists: (path: string) => Promise<boolean>): Promise<ProjectFolders> {
  if (!isAbsolute(project)) throw new Error('The project folder must be an absolute path');
  const folders: string[] = [];
  let end = 1;
  for (let folder = resolve(project); folders.length < 40; folder = dirname(folder)) {
    folders.push(folder);
    if (end === 1 && await exists(join(folder, '.git'))) end = folders.length;
    if (dirname(folder) === folder) break;
  }
  return { inside: folders.slice(0, end), above: folders.slice(end) };
}
