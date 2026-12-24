// Fake "real" configuration for isolation checks: marked folders, the variables
// that point to them, and a comparison that reports any change.
//   node marked-config.mjs prepare <new dir>   prints NAME=value lines
//   node marked-config.mjs verify <dir>        exits 1 when a folder changed
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FOLDERS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR', 'GH_CONFIG_DIR', 'ZDOTDIR', 'FTOWN_DATA_DIR'];
const FILES = { CLAUDE_CONFIG_DIR: ['settings.json', 'CLAUDE.md'], CODEX_HOME: ['config.toml', 'hooks.json', 'AGENTS.md'],
  ZDOTDIR: ['.zshenv', '.zshrc'] };

function snapshot(root) {
  const entries = {};
  const visit = (path, name) => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      entries[name] = 'directory';
      for (const entry of readdirSync(path).sort()) visit(join(path, entry), `${name}/${entry}`);
    } else entries[name] = stat.isSymbolicLink() ? `link ${readlinkSync(path)}`
      : stat.isFile() ? `${stat.mtimeMs} ${readFileSync(path, 'base64')}` : 'other';
  };
  visit(root, 'marked');
  return entries;
}

/** Create the marked folders in a new directory and return the variables that name them. */
export function prepareMarkedConfig(dir) {
  dir = resolve(dir);
  const root = join(dir, 'marked');
  mkdirSync(root, { recursive: true });
  const env = {};
  for (const name of FOLDERS) {
    env[name] = join(root, name);
    mkdirSync(env[name]);
    writeFileSync(join(env[name], 'marker'), name);
    for (const file of FILES[name] ?? []) writeFileSync(join(env[name], file), file.endsWith('.json') ? '{}\n' : '# marker\n');
  }
  env.FTOWN_BRIDGE_POINTER = join(root, 'bridge.json');
  env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  env.HISTFILE = join(root, 'history');
  for (const name of ['FTOWN_BRIDGE_POINTER', 'GIT_CONFIG_GLOBAL', 'HISTFILE']) writeFileSync(env[name], '');
  writeFileSync(join(dir, 'before.json'), JSON.stringify(snapshot(root)));
  return env;
}

/** Paths under the marked folders that were added, removed or changed since prepareMarkedConfig. */
export function changedMarkedConfig(dir) {
  const before = JSON.parse(readFileSync(join(resolve(dir), 'before.json'), 'utf8'));
  const after = snapshot(join(resolve(dir), 'marked'));
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]).sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , action, dir] = process.argv;
  if (!dir || !['prepare', 'verify'].includes(action)) { console.error('Usage: marked-config.mjs prepare|verify <dir>'); process.exit(2); }
  if (action === 'prepare') for (const [name, value] of Object.entries(prepareMarkedConfig(dir))) console.log(`${name}=${value}`);
  else {
    const changed = changedMarkedConfig(dir);
    if (changed.length) { console.error(`Marked configuration changed:\n${changed.join('\n')}`); process.exit(1); }
    console.log('Marked configuration unchanged');
  }
}
