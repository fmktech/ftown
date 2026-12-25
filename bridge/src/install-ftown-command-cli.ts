import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from './home.js';
import { join, sep } from 'node:path';
import { CLI_LAUNCHERS, REQUIRED_RUNTIME_FILES, RUNTIME_DIRECTORIES, RUNTIME_INVENTORY_FILE, parseRuntimeInventory } from './installation-manifest.js';
import { assertNoSymlinks, copyProductionDependencies, copyRuntimeTree } from './production-dependencies.js';
import { SETUP_MIGRATION_IDS } from './setup-state.js';
import { clearFolderQuietly, exchangeRuntime, FALLBACK_FOLDERS, freshNext, isRealDirectory, runtimeFolder } from './runtime-folders.js';
export { CLI_RUNTIME_MODULES } from './installation-manifest.js';

function assertRealDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) throw new Error(`Setup refuses symlink directory: ${path}`);
}

/** Copies the files of the package into this folder. The list of them comes last: without it a half-copied runtime never passes for a whole one. */
function copyRuntime(packageRoot: string, runtime: string): void {
  const packageInfo = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version: string };
  if (typeof packageInfo.version !== 'string') throw new Error('Package version is missing');
  const files = ['package.json'];
  for (const directory of RUNTIME_DIRECTORIES) files.push(...copyRuntimeTree(join(packageRoot, directory), join(runtime, directory), runtime));
  files.push(...copyProductionDependencies(packageRoot, runtime));
  const inventory = parseRuntimeInventory({ schema: 1, packageVersion: packageInfo.version, files: [...new Set(files)].sort() });
  writeFileSync(join(runtime, 'package.json'), JSON.stringify(packageInfo) + '\n', { mode: 0o600 });
  writeFileSync(join(runtime, RUNTIME_INVENTORY_FILE), JSON.stringify({ ...inventory, migrations: SETUP_MIGRATION_IDS }) + '\n', { mode: 0o600 });
}

const quoted = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`;
/**
 * Hooks of every agent go through a launcher, also while a setup exchanges the files. So it takes the first folder with a list, which
 * a setup writes last, and names the installed one when there is none, for the error of Node. The saved version puts itself back: the
 * installed one may be what does not work.
 */
const launcher = (ftown: string, group: string) => `#!/usr/bin/env bash
# Managed by ftown setup
set -euo pipefail
root=${quoted(ftown)}
folders='${['cli', ...FALLBACK_FOLDERS.map(folder => `cli-${folder}`)].join(' ')}'
${group ? '' : `if [ "\${1:-} \${2:-}" = 'setup --previous' ]; then folders="cli-saved $folders"; fi
`}for folder in $folders; do
  if [ -f "$root/$folder/${RUNTIME_INVENTORY_FILE}" ] && [ -f "$root/$folder/dist/ftown-cli.js" ]; then
    exec node "$root/$folder/dist/ftown-cli.js"${group ? ` ${group}` : ''} "$@"
  fi
done
exec node "$root/cli/dist/ftown-cli.js"${group ? ` ${group}` : ''} "$@"
`;

/** Install one self-contained CLI; legacy launchers only select a command group. The version before stays whole until this one is. */
export function installFtownCommandCli(packageRoot: string, home = homedir(), checkpoint: (step: 'copied' | 'away' | 'there') => void = () => {}): string {
  const ftown = join(home, '.ftown');
  const runtime = runtimeFolder('cli', home);
  assertRealDirectory(ftown);
  if (lstatSync(runtime, { throwIfNoEntry: false }) && !isRealDirectory(runtime)) throw new Error(`Setup refuses symlink directory: ${runtime}`);
  assertNoSymlinks(runtime);
  const source = realpathSync(packageRoot), installed = existsSync(runtime) ? realpathSync(runtime) : null;
  if (installed !== null && source.startsWith(`${installed}${sep}`)) throw new Error('Setup source must not be nested inside its managed runtime');
  if (source !== installed) {
    const next = freshNext(home);
    try { copyRuntime(packageRoot, next); } catch (error) { clearFolderQuietly(next); throw error; }
    checkpoint('copied');
    if (!exchangeRuntime(home, checkpoint)) {
      console.warn(`ftown: ${runtime} cannot be renamed, so its files are replaced one by one.`);
      // First: without it a half-copied runtime never passes for a complete one.
      for (const asset of [RUNTIME_INVENTORY_FILE, ...RUNTIME_DIRECTORIES, 'node_modules']) rmSync(join(runtime, asset), { recursive: true, force: true });
      copyRuntime(packageRoot, runtime);
      clearFolderQuietly(next);
    }
  } else {
    const inventory = parseRuntimeInventory(JSON.parse(readFileSync(join(runtime, RUNTIME_INVENTORY_FILE), 'utf8')));
    for (const file of [...REQUIRED_RUNTIME_FILES, ...inventory.files]) {
      if (!existsSync(join(runtime, file)) || !lstatSync(join(runtime, file)).isFile()) throw new Error('Installed FTown runtime is incomplete. Repair from the matching npx ftown@VERSION setup --repair package.');
    }
  }
  assertRealDirectory(join(ftown, 'bin'));
  for (const { path: relative, group } of CLI_LAUNCHERS) {
    const path = join(ftown, relative), beside = `${path}.${process.pid}.tmp`;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Setup refuses foreign launcher symlink: ${path}`);
    // Beside and renamed: a hook that starts meanwhile finds the old one or the new one, never a half one.
    rmSync(beside, { force: true });
    writeFileSync(beside, launcher(ftown, group), { mode: 0o755, flag: 'wx' });
    chmodSync(beside, 0o755);
    renameSync(beside, path);
  }
  return join(ftown, 'ftown');
}
