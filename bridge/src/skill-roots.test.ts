import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { HARNESSES } from './harness-registry.js';
import { projectFolders, SKILL_FOLDERS, skillRoots } from './skill-roots.js';

const home = resolve('/fake/home');
const dirs = (env: NodeJS.ProcessEnv = {}) => ({ home, env, platform: 'linux' as const });
const readers = (roots: ReturnType<typeof skillRoots>, ...path: string[]) =>
  Object.fromEntries((roots.find(root => root.path === resolve(join(home, ...path)))?.readers ?? []).map(reader => [reader.harness, reader.accounts ?? true]));

test('every harness in the registry has an entry, and an unconfirmed one is null instead of a guess', () => {
  const own = Object.entries(HARNESSES).filter(([name, spec]) => name !== 'shell' && !('providerBase' in spec)).map(([name]) => name);
  assert.deepEqual(Object.keys(SKILL_FOLDERS).sort(), own.sort());
  assert.equal(SKILL_FOLDERS['kimi-code'], null);
});

test('a shared folder is listed once with every harness and account that reads it', () => {
  const roots = skillRoots(dirs(), [
    { id: 'work', harness: 'claude', configDir: join(home, '.claude-work') },
    { id: 'main', harness: 'claude', configDir: join(home, '.claude') },
    { id: 'lab', harness: 'codex', configDir: join(home, '.codex-lab') },
  ]);
  assert.equal(new Set(roots.map(root => root.path)).size, roots.length);
  assert.deepEqual(readers(roots, '.agents/skills'), { codex: ['default', 'lab'], opencode: true, grok: true, muse: true,
    antigravity: true, cursor: true, pi: true, omp: true });
  assert.deepEqual(readers(roots, '.claude/skills'), { claude: ['default', 'main'], opencode: true, grok: true, muse: true, cursor: true });
  assert.deepEqual(readers(roots, '.claude-work/skills'), { claude: ['work'] });
  assert.deepEqual(readers(roots, '.codex/skills'), { codex: ['default'], muse: true, cursor: true });
  assert.deepEqual(readers(roots, '.codex-lab/skills'), { codex: ['lab'] });
  assert.deepEqual(readers(roots, '.gemini/config/skills'), { antigravity: true });
  assert.deepEqual(readers(roots, '.omp/agent/skills'), { omp: true });
  assert.deepEqual(readers(roots, '.pi/agent/skills'), { pi: true });
  assert.deepEqual(readers(roots, '.ftown/skills'), {});
});

test('configuration variables move only the folders of the harness that honours them', () => {
  const roots = skillRoots(dirs({ CLAUDE_CONFIG_DIR: join(home, 'c'), CODEX_HOME: join(home, 'x'), OPENCODE_CONFIG_DIR: join(home, 'o'),
    XDG_CONFIG_HOME: join(home, 'g'), GROK_HOME: join(home, 'k') }), []);
  assert.deepEqual(readers(roots, 'c/skills'), { claude: ['default'] });
  assert.deepEqual(readers(roots, '.claude/skills'), { opencode: true, grok: true, muse: true, cursor: true });
  assert.deepEqual(readers(roots, 'x/skills'), { codex: ['default'], muse: true });
  for (const name of ['skills', 'skill']) assert.deepEqual(readers(roots, 'o', name), { opencode: true });
  assert.deepEqual(readers(roots, 'g/muse/skills'), { muse: true });
  assert.deepEqual(readers(roots, 'k/skills'), { grok: true, cursor: true });
});

test('project folders reach up to the repository root and never replace a user folder', async () => {
  const repo = join(home, 'code/app');
  const exists = async (path: string) => path === join(repo, '.git');
  const { inside, above } = await projectFolders(join(repo, 'packages/web'), exists);
  assert.deepEqual(inside, [join(repo, 'packages/web'), join(repo, 'packages'), repo]);
  assert.deepEqual([above[0], above.at(-1)], [join(home, 'code'), resolve('/')]);
  assert.deepEqual((await projectFolders(join(home, 'loose/dir'), exists)).inside, [join(home, 'loose/dir')]);
  await assert.rejects(projectFolders('relative', exists), /absolute/);
  const roots = skillRoots(dirs(), [], { inside: [repo], above: [join(home, 'code'), home] });
  assert.deepEqual(readers(roots, 'code/.claude/skills'), { opencode: true });
  assert.deepEqual(readers(roots, 'code/app/.opencode/skill'), { opencode: true });
  assert.equal(roots.find(root => root.path === join(repo, '.claude/skills'))?.source, 'project');
  assert.equal(roots.find(root => root.path === join(home, '.claude/skills'))?.source, 'user');
});
