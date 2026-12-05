import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { resolveDefaultDataDir, resolveFtownHome } from './ftown-home.js';
import { acquireReadyWorkspaceBridgeInstance } from './workspace/cutover.js';
import { stageProjectData } from './migrate-project-data.js';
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

function applicationId(dir: string) {
  const file = join(dir, 'bridge-id');
  if (!existsAs(file, 'file')) throw new Error(`No bridge identity in ${dir}. Initialize or enroll the destination bridge first.`);
  return z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).parse(readFileSync(file, 'utf8').trim());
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

export async function migrateBridge(from: string, target: string, dryRun = false) {
  const input = realpathSync(from);
  const nested = join(input, 'data');
  const fromHome = existsAs(nested, 'directory') && existsAs(join(nested, 'bridge-id'), 'file');
  const sourceDir = fromHome ? nested : input;
  const sourceHome = fromHome ? input : resolveFtownHome(sourceDir);
  const destinationDir = realpathSync(target);
  const destinationHome = resolveFtownHome(resolve(target));
  if (sourceDir === destinationDir || sourceDir.startsWith(destinationDir + sep) || destinationDir.startsWith(sourceDir + sep))
    throw new Error('Choose distinct, non-overlapping bridge data directories.');
  const sourceBridgeId = applicationId(sourceDir);
  const destinationBridgeId = applicationId(destinationDir);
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

export async function runMigrate(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    from: { type: 'string' }, 'data-dir': { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  const usage = 'ftown migrate --from <old .ftown folder> [--data-dir <destination data directory>] [--dry-run]';
  if (values.help) { console.log(usage + '\nImport sessions, archive and hosted project boards into a stopped bridge.'); return 0; }
  if (!values.from) throw new Error(usage);
  const summary = await migrateBridge(values.from, values['data-dir'] ?? process.env.FTOWN_DATA_DIR ?? resolveDefaultDataDir(), values['dry-run']);
  console.log(`${values['dry-run'] ? 'Would import' : 'Imported'} ${summary.sessions} sessions, ${summary.archivedSessions} archived sessions and ${summary.projects} hosted projects. Kept ${summary.existingSessions} existing or previously archived sessions.`);
  if (summary.unreadableArchiveEntries) console.warn(`Skipped ${summary.unreadableArchiveEntries} unreadable source archive entries. The original archive is still in the old folder.`);
  return 0;
}
