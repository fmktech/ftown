import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { resolveDefaultDataDir, resolveFtownHome } from './ftown-home.js';
import { acquireReadyWorkspaceBridgeInstance } from './workspace/cutover.js';
import { stageProjectData } from './migrate-project-data.js';
import { validateAccount, type AccountsFile } from './accounts.js';
import { childNames, existsAs, privateDirectory, privateFile, stageSessions } from './migrate-sessions.js';

const pendingName = '.ftown-migrate-pending';
const summarySchema = z.object({
  sessions: z.number(), existingSessions: z.number(), archivedSessions: z.number(), projects: z.number(), unreadableArchiveEntries: z.number(),
});
const manifestSchema = z.object({
  sourceBridgeId: z.string(), destinationBridgeId: z.string(), summary: summarySchema,
  projects: z.array(z.string().regex(/^projects\/[a-zA-Z0-9_-]+\/board\.sqlite$/)),
  sessions: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)),
});
type Manifest = z.infer<typeof manifestSchema>;

function applicationId(dir: string, role: 'source' | 'destination') {
  const file = join(dir, 'bridge-id');
  if (!existsAs(file, 'file')) {
    throw new Error(role === 'source' ? `Source backup is missing ${file}.`
      : `No bridge identity in destination ${dir}. Initialize or enroll the destination bridge first.`);
  }
  const id = readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error(`Invalid ${role} bridge identity in ${file}.`);
  return id;
}

function migrationSource(from: string) {
  const input = realpathSync(from);
  function sourceAt(root: string) {
    const data = join(root, 'data');
    if (lstatSync(data, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(join(data, 'bridge-id'), { throwIfNoEntry: false })?.isFile())
      return { sourceDir: data, sourceHome: root };
    if (!lstatSync(join(root, 'bridge-id'), { throwIfNoEntry: false })?.isFile()) return;
    const parent = dirname(root);
    const hasParentRegistry = basename(root) === 'data' &&
      !lstatSync(join(root, 'session-registry.json'), { throwIfNoEntry: false }) &&
      lstatSync(join(parent, 'session-registry.json'), { throwIfNoEntry: false })?.isFile();
    return { sourceDir: root, sourceHome: hasParentRegistry ? parent : resolveFtownHome(root) };
  }
  const direct = sourceAt(input);
  if (direct) return direct;
  // A backup container may hold a renamed home, including a hidden .ftown.
  // Only inspect immediate directories; stay out of symlinks and cutover archives.
  const matches = readdirSync(input, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.workspace-cutover-'))
    .map(entry => sourceAt(join(input, entry.name))).filter(match => match !== undefined);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1)
    throw new Error('Multiple source bridges found. Pass one of these folders to --from:\n' +
      matches.map(m => m.sourceHome).sort().join('\n'));
  throw new Error(`No source bridge identity found under ${input}. Pass the old ftown home containing data/bridge-id or its data directory containing bridge-id to --from.`);
}
function readJson(path: string) {
  if (!existsAs(path, 'file')) throw new Error(`Missing ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function publish(stage: string, destination: string, home: string, manifest: Manifest, receipt: string) {
  for (const [name, paths] of [
    ['sessions', manifest.sessions.map(id => join('sessions', id))],
    ['projects', manifest.projects],
  ] as const) {
    if (paths.length === 0) continue;
    const parent = join(destination, name);
    if (!existsAs(parent, 'directory')) privateDirectory(parent);
    for (const path of paths) {
      const from = join(stage, path);
      const to = join(destination, path);
      const kind = name === 'sessions' ? 'directory' : 'file';
      if (!existsAs(from, kind)) {
        if (!existsAs(to, kind)) throw new Error(`Incomplete migration at ${to}`);
        continue; // Already published before an interruption.
      }
      if (!existsAs(dirname(to), 'directory')) privateDirectory(dirname(to));
      if (lstatSync(to, { throwIfNoEntry: false })) throw new Error(`Destination already exists at ${to}`);
      renameSync(from, to);
    }
  }
  const archive = join(stage, 'archive.jsonl');
  if (existsAs(archive, 'file')) renameSync(archive, join(destination, 'archive.jsonl'));
  // The registry may be on a different volume from the data directory.
  const registry = join(stage, 'session-registry.json');
  if (existsAs(registry, 'file')) {
    const tmp = join(home, '.session-registry-' + randomUUID());
    try { copyFileSync(registry, tmp); renameSync(tmp, join(home, 'session-registry.json')); }
    finally { rmSync(tmp, { force: true }); }
  }
  const stagedReceipt = join(stage, 'receipt.json');
  if (existsAs(stagedReceipt, 'file')) renameSync(stagedReceipt, receipt);
  // Atomically release the startup fence before discarding staged metadata.
  const completed = join(destination, '.ftown-migrate-complete-' + randomUUID());
  renameSync(stage, completed);
  rmSync(completed, { recursive: true, force: true });
}

export type AccountsImport = 'imported' | 'kept' | 'none' | 'invalid';
/** Bring the old home's accounts.json along; never overwrites a registry the new home already has. */
export function migrateAccounts(sourceHome: string, destinationHome: string, dryRun: boolean): AccountsImport {
  const from = join(sourceHome, 'accounts.json');
  const to = join(destinationHome, 'accounts.json');
  if (!existsAs(from, 'file')) return 'none';
  if (lstatSync(to, { throwIfNoEntry: false })) return 'kept';
  let accounts: AccountsFile['accounts'];
  try {
    const data = JSON.parse(readFileSync(from, 'utf8')) as AccountsFile;
    if (data.version !== 1 || !Array.isArray(data.accounts)) return 'invalid';
    accounts = data.accounts.map(validateAccount);
    if (new Set(accounts.map(a => a.id)).size !== accounts.length) return 'invalid';
  } catch { return 'invalid'; }
  if (!dryRun) privateFile(to, `${JSON.stringify({ version: 1, accounts }, null, 2)}\n`);
  return 'imported';
}

async function migrateBridgeData(from: string, target: string, dryRun = false) {
  const { sourceDir, sourceHome } = migrationSource(from);
  if (!lstatSync(target, { throwIfNoEntry: false }))
    throw new Error(`Destination data directory ${target} is missing. Initialize or enroll the destination bridge first.`);
  const destinationDir = realpathSync(target);
  const destinationHome = resolveFtownHome(resolve(target));
  if (sourceDir === destinationDir || sourceDir.startsWith(destinationDir + sep) || destinationDir.startsWith(sourceDir + sep))
    throw new Error('Choose distinct, non-overlapping bridge data directories.');
  const sourceBridgeId = applicationId(sourceDir, 'source');
  const destinationBridgeId = applicationId(destinationDir, 'destination');
  const sourceLock = await acquireReadyWorkspaceBridgeInstance(sourceDir);
  try {
    const lock = await acquireReadyWorkspaceBridgeInstance(destinationDir, { resumeDataMigration: true });
    try {
      const pending = join(destinationDir, pendingName);
      const receipt = join(destinationDir, '.ftown-import-' + createHash('sha256').update(sourceBridgeId).digest('hex') + '.json');
      if (existsAs(pending, 'directory')) {
        const manifest = manifestSchema.parse(readJson(join(pending, 'manifest.json')));
        if (manifest.sourceBridgeId !== sourceBridgeId || manifest.destinationBridgeId !== destinationBridgeId)
          throw new Error('Resume the pending migration with its original source bridge.');
        if (!dryRun) publish(pending, destinationDir, destinationHome, manifest, receipt);
        return manifest.summary;
      }
      const previous = new Set<string>(existsAs(receipt, 'file') ? z.array(z.string()).parse(readJson(receipt)) : []);
      const stageDir = mkdtempSync(join(dryRun ? tmpdir() : destinationDir, '.ftown-migrate-stage-'));
      try {
        const options = { sourceDir, destinationDir, stageDir, sourceHome, destinationHome, sourceBridgeId, destinationBridgeId };
        const counts = stageSessions(options);
        const projects = await stageProjectData({ ...options, importedProjectIds: previous });
        const manifest = manifestSchema.parse({ sourceBridgeId, destinationBridgeId, projects,
          sessions: childNames(join(stageDir, 'sessions')), summary: { ...counts, projects: projects.length } });
        if (dryRun || (!counts.sessions && !counts.archivedSessions && !projects.length)) return manifest.summary;
        for (const path of projects) previous.add(path.split('/')[1]);
        privateFile(join(stageDir, 'receipt.json'), JSON.stringify([...previous]));
        privateFile(join(stageDir, 'manifest.json'), JSON.stringify(manifest));
        renameSync(stageDir, pending);
        publish(pending, destinationDir, destinationHome, manifest, receipt);
        return manifest.summary;
      } finally { rmSync(stageDir, { recursive: true, force: true }); }
    } finally { lock.close(); }
  } finally { sourceLock.close(); }
}

export async function migrateBridge(from: string, target: string, dryRun = false) {
  const summary = await migrateBridgeData(from, target, dryRun);
  const { sourceHome } = migrationSource(from);
  const accounts = migrateAccounts(sourceHome, resolveFtownHome(resolve(target)), dryRun);
  return { ...summary, accounts };
}

export async function runMigrate(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    from: { type: 'string' }, 'data-dir': { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  const usage = 'ftown migrate --from <old .ftown folder> [--data-dir <destination data directory>] [--dry-run]';
  if (values.help) { console.log(usage + '\nImport sessions, archive and hosted project boards into a stopped bridge.'); return 0; }
  if (!values.from) throw new Error(usage);
  const summary = await migrateBridge(values.from, values['data-dir'] ?? process.env.FTOWN_DATA_DIR ?? resolveDefaultDataDir(), values['dry-run']);
  console.log(`${values['dry-run'] ? 'Would import' : 'Imported'} ${summary.sessions} sessions, ${summary.archivedSessions} archived sessions and ${summary.projects} hosted projects. Kept ${summary.existingSessions} existing or previously archived sessions.`);
  if (summary.accounts === 'imported') console.log(`${values['dry-run'] ? 'Would import' : 'Imported'} the harness account registry (accounts.json).`);
  if (summary.accounts === 'kept') console.log('Kept the existing accounts.json; the old registry was not merged. Compare with `ftown accounts list`.');
  if (summary.accounts === 'invalid') console.warn('Skipped the old accounts.json because it is invalid. Re-add accounts with `ftown accounts add`.');
  if (summary.unreadableArchiveEntries) console.warn(`Skipped ${summary.unreadableArchiveEntries} unreadable source archive entries. The original archive is still in the old folder.`);
  return 0;
}
