import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { initializeProjectDatabase, ProjectBoardStore, supportedProjectVersion } from './project-board-store.js';

interface ProjectMigration {
  sourceDir: string;
  destinationDir: string;
  stageDir: string;
  sourceBridgeId: string;
  destinationBridgeId: string;
  importedProjectIds?: ReadonlySet<string>;
}

const projectId = z.uuid().refine(id => id === id.toLowerCase());

function boardIds(dataDir: string) {
  const root = join(dataDir, 'projects');
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error('Expected a project directory at ' + root);
  return readdirSync(root, { withFileTypes: true }).filter(entry => projectId.safeParse(entry.name).success).map(entry => {
    if (!entry.isDirectory()) throw new Error('Expected a project directory at ' + join(root, entry.name));
    return entry.name;
  });
}

// A stopped bridge can leave committed data in a WAL or a hot rollback journal.
// Recover on a private copy so inspecting a backup never checkpoints the original.
function copyForReading(dataDir: string, id: string, scratchDir: string) {
  const relative = join('projects', id, 'board.sqlite');
  const path = join(scratchDir, relative);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (const suffix of ['', '-wal', '-journal']) {
    const source = join(dataDir, relative) + suffix;
    const stat = lstatSync(source, { throwIfNoEntry: false });
    if (!stat && suffix) continue;
    if (!stat?.isFile()) throw new Error('Expected a regular project database file at ' + source);
    copyFileSync(source, path + suffix);
  }
  return path;
}

function metadata(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    if (typeof version !== 'number' || version < 0 || version > supportedProjectVersion)
      throw new Error('Unsupported project database version ' + version);
    // Only ordinary application tables can take part in an offline import or
    // schema upgrade. Additional data stays in the source backup.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger')").get() ||
        db.prepare("SELECT 1 FROM pragma_table_list WHERE type IN ('virtual','shadow')").get())
      throw new Error('Unexpected objects in project database');
    const projects = db.prepare('SELECT name, deleted FROM project').all();
    if (projects.length !== 1 || typeof projects[0].name !== 'string' || ![0, 1].includes(Number(projects[0].deleted)))
      throw new Error('Invalid project metadata');
    const home = version >= 4 ? db.prepare('SELECT phase, revision FROM project_home').get() : { phase: 'active', revision: 0 };
    if (!home || !Number.isSafeInteger(home.revision) || Number(home.revision) < 0)
      throw new Error('Invalid project home');
    if (home.phase !== 'moved' && home.phase !== 'active') throw new Error('Finish the storage move for project ' + projects[0].name + ' before importing it');
    return { name: projects[0].name, active: !projects[0].deleted && home.phase === 'active', revision: Number(home.revision) };
  } finally { db.close(); }
}

function rebuildBoard(sourcePath: string, stagedPath: string, name: string, revision: number, sourceId: string, destinationId: string) {
  mkdirSync(dirname(stagedPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(stagedPath);
  try {
    chmodSync(stagedPath, 0o600);
    initializeProjectDatabase(db, name);
    db.prepare('ATTACH DATABASE ? AS old').run(sourcePath);
    db.exec('PRAGMA trusted_schema=OFF; BEGIN; PRAGMA defer_foreign_keys=ON');
    // Table/column names come from our installed schema. Source SQL, move
    // receipts, and arbitrary extra tables never become part of the new board.
    const tables = db.prepare(`SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT IN
      ('project_home','project_move_receipts') ORDER BY name='sqlite_sequence', name`).all();
    for (const { name: table } of tables) {
      const columns = db.prepare('SELECT name FROM pragma_table_info(?, ?) ORDER BY cid').all(table, 'main')
        .map(row => '"' + row.name + '"').join(',');
      db.exec(`DELETE FROM main."${table}"; INSERT INTO main."${table}" (${columns})
        SELECT ${columns} FROM old."${table}" ORDER BY rowid`);
    }
    if (sourceId !== destinationId) {
      for (const [table, field] of [['tickets', 'assignee'], ['notification_outbox', 'payload'],
        ['discussion_threads', 'author'], ['discussion_posts', 'author']]) {
        db.prepare(`UPDATE ${table} SET ${field}=json_set(${field}, '$.bridgeId', ?) WHERE json_extract(${field}, '$.bridgeId')=?`)
          .run(destinationId, sourceId);
      }
      for (const table of ['discussion_mail', 'discussion_followers']) {
        db.prepare(`UPDATE ${table} SET bridge_id=? WHERE bridge_id=?`).run(destinationId, sourceId);
      }
    }
    db.prepare('UPDATE project_home SET revision=?').run(revision + Number(sourceId !== destinationId));
    if (db.prepare('PRAGMA main.foreign_key_check').get()) throw new Error('Dangling reference in project ' + name);
    db.exec('COMMIT');
  } finally { db.close(); }
}

/** The caller holds both bridges offline and atomically publishes the returned staged files. */
export async function stageProjectData({ sourceDir, destinationDir, stageDir, sourceBridgeId, destinationBridgeId, importedProjectIds }: ProjectMigration): Promise<string[]> {
  const sourceIds = boardIds(sourceDir).filter(id => !importedProjectIds?.has(id));
  if (!sourceIds.length) return [];
  const destinationIds = new Set(boardIds(destinationDir));
  const names = new Set<string>();
  const paths: string[] = [];
  const scratch = mkdtempSync(join(stageDir, '.project-import-'));
  try {
    for (const id of destinationIds) {
      const path = copyForReading(destinationDir, id, join(scratch, 'existing'));
      const project = metadata(path);
      if (project.active) names.add(project.name);
      rmSync(dirname(path), { recursive: true });
    }
    for (const id of sourceIds) {
      const path = copyForReading(sourceDir, id, scratch);
      const project = metadata(path);
      if (project.active) {
        if (destinationIds.has(id) || names.has(project.name)) throw new Error('A project with this ID or name already exists: ' + project.name + ' (' + id + ')');
        // Upgrade older boards through the same schema migrations as the running bridge.
        new ProjectBoardStore(scratch, sourceBridgeId).projectName(id);
        const relative = 'projects/' + id + '/board.sqlite';
        rebuildBoard(path, join(stageDir, relative), project.name, project.revision, sourceBridgeId, destinationBridgeId);
        names.add(project.name);
        paths.push(relative);
      }
      rmSync(dirname(path), { recursive: true });
    }
    return paths;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
