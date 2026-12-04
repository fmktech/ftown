import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceBundle, WorkspaceSnapshot, WriterHandoff } from './authority.js';

interface Guard {
  workspaceId: string;
  generation: number;
  revision: number;
  head: string;
  leaseOrder?: number;
  revoked: string[];
  quarantined: boolean;
  frozen?: WriterHandoff;
}
export const continuityPath = (dir: string) => join(dir, 'security', 'workspace-continuity.sqlite');
export function continuityStamp(dir: string): string {
  if (!existsSync(continuityPath(dir))) return 'absent';
  const s = statSync(continuityPath(dir), { bigint: true });
  return s.dev + '/' + s.ino + '/' + s.mtimeNs;
}
// Both databases use SQLite rollback journals on the same filesystem. SQLite's super-journal
// commits the accepted checkpoint and the independently retained high-water mark together.
export function attachContinuity(db: DatabaseSync, dir: string): void {
  mkdirSync(join(dir, 'security'), { recursive: true, mode: 0o700 });
  db.prepare('ATTACH DATABASE ? AS continuity').run(continuityPath(dir));
  chmodSync(continuityPath(dir), 0o600);
  for (const schema of ['main', 'continuity']) {
    const journal = db.prepare('PRAGMA ' + schema + '.journal_mode').get();
    if (journal?.journal_mode !== 'delete')
      throw new Error('Workspace continuity requires SQLite rollback journals');
    db.exec('PRAGMA ' + schema + '.synchronous=FULL');
  }
}
export function readGuard(db: DatabaseSync): Guard | null {
  const row = db.prepare('SELECT value FROM continuity.checkpoint WHERE id=1').get();
  return row ? (JSON.parse(String(row.value)) as Guard) : null;
}
function writeGuard(db: DatabaseSync, value: Guard): void {
  db.prepare('INSERT OR REPLACE INTO continuity.checkpoint(id,value) VALUES(1,?)').run(JSON.stringify(value));
}
export function checkStoredHead(db: DatabaseSync, bundle: WorkspaceBundle | null): void {
  const guard = readGuard(db);
  if (!guard && !bundle) return;
  const l = bundle?.lease.body;
  if (
    !guard ||
    !l ||
    guard.workspaceId !== l.workspaceId ||
    guard.generation !== l.generation ||
    guard.revision !== l.revision ||
    guard.head !== l.head ||
    (guard.leaseOrder !== undefined && l.order !== guard.leaseOrder)
  ) {
    throw new Error(
      'The local trust database does not match the retained workspace checkpoint. Restore or import a verified newer checkpoint.',
    );
  }
}
export function frozenHandoff(db: DatabaseSync): WriterHandoff | undefined {
  return readGuard(db)?.frozen;
}
export function saveFrozenHandoff(db: DatabaseSync, transfer: WriterHandoff): void {
  const guard = readGuard(db);
  if (!guard) throw new Error('Missing workspace continuity checkpoint');
  writeGuard(db, { ...guard, frozen: transfer });
}
export function forkEvidence(db: DatabaseSync, generation: number): WorkspaceBundle[] {
  const row = db.prepare('SELECT a,b FROM continuity.forks WHERE generation=?').get(generation);
  return row ? ([JSON.parse(String(row.a)), JSON.parse(String(row.b))] as WorkspaceBundle[]) : [];
}
export function noteFork(
  db: DatabaseSync,
  state: WorkspaceSnapshot,
  accepted: WorkspaceBundle,
  fork: WorkspaceBundle,
): void {
  const guard = readGuard(db);
  if (!guard) throw new Error('Missing workspace continuity checkpoint');
  db.prepare('INSERT OR IGNORE INTO continuity.forks(generation,a,b) VALUES(?,?,?)').run(
    state.generation,
    JSON.stringify(accepted),
    JSON.stringify(fork),
  );
  writeGuard(db, { ...guard, quarantined: true, revoked: [...new Set([...guard.revoked, ...state.revoked])] });
}
export function advanceGuard(
  db: DatabaseSync,
  next: WorkspaceSnapshot,
  ancestorAt: (revision: number) => string,
): void {
  const guard = readGuard(db);
  if (guard) {
    if (
      next.workspaceId !== guard.workspaceId ||
      next.generation < guard.generation ||
      (next.generation === guard.generation &&
        (guard.quarantined || next.revision < guard.revision || ancestorAt(guard.revision) !== guard.head))
    ) {
      throw new Error('Workspace update conflicts with retained generation, head or quarantine');
    }
    if (
      guard.generation === next.generation &&
      guard.leaseOrder !== undefined &&
      (next.leaseOrder === undefined ||
        next.leaseOrder < guard.leaseOrder ||
        (next.revision > guard.revision && next.leaseOrder === guard.leaseOrder))
    )
      throw new Error('Workspace lease order conflicts with the retained checkpoint');
    if (guard.revoked.some((id) => !next.revoked.includes(id)))
      throw new Error('Workspace update omitted a known revocation');
  }
  writeGuard(db, {
    ...(guard?.generation === next.generation && guard.frozen ? { frozen: guard.frozen } : {}),
    workspaceId: next.workspaceId,
    generation: next.generation,
    revision: next.revision,
    head: next.head,
    ...(next.leaseOrder !== undefined ? { leaseOrder: next.leaseOrder } : {}),
    revoked: next.revoked,
    quarantined: false,
  });
}
