import { leaseOrdering, type WorkspaceSnapshot } from './ledger-core.js';

/** Which member list somebody has, in a few bytes. It says nothing about the members: what counts is the signed list. No Node-only imports: the page uses it too. */
export function workspaceVersion(s: Pick<WorkspaceSnapshot, 'generation' | 'revision' | 'head' | 'leaseUntil' | 'leaseOrder'>) {
  return { generation: s.generation, revision: s.revision, head: s.head, leaseUntil: s.leaseUntil, ...(s.leaseOrder === undefined ? {} : {leaseOrder:s.leaseOrder}) };
}
export type WorkspaceVersion = ReturnType<typeof workspaceVersion>;
export function isWorkspaceVersion(value: unknown): value is WorkspaceVersion {
  if (!value || typeof value !== 'object') return false;
  const v = value as WorkspaceVersion;
  return Number.isSafeInteger(v.generation) && v.generation >= 0 && Number.isSafeInteger(v.revision) && v.revision >= 0
    && (v.leaseOrder === undefined || Number.isSafeInteger(v.leaseOrder) && v.leaseOrder > 0)
    && typeof v.head === 'string' && /^[\w-]{43}$/.test(v.head) && Number.isSafeInteger(v.leaseUntil) && v.leaseUntil > 0;
}
export function sameVersion(a: WorkspaceVersion, b: WorkspaceVersion): boolean {
  return a.generation === b.generation && a.revision === b.revision && a.head === b.head && a.leaseUntil === b.leaseUntil && leaseOrdering(a) === leaseOrdering(b);
}
/** What a computer names as its list: nothing once its lease is over or it is no member itself, as for the list. */
export function servedVersion(s: WorkspaceSnapshot, computerId: string, now = Date.now()): WorkspaceVersion | null {
  return s.leaseUntil > now && !s.revoked.includes(computerId) && s.members.some(m => m.id === computerId && m.role === 'bridge') ? workspaceVersion(s) : null;
}
