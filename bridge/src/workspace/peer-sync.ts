import { MAX_ROSTER_BYTES, leaseOrdering, canonical, digest, exportWorkspaceState, importWorkspaceState, readWorkspace, verifyWorkspaceState, workspaceForkEvidence, type WorkspaceSnapshot } from './authority.js';

export const ROSTER_PREFIX = '@ftown-roster/1 ';
export { MAX_ROSTER_BYTES } from './authority.js';
const CHUNK = 96 * 1024;
const MAX_RECEIVERS = 2;
const STALL_MS = 10_000;

export function workspaceVersion(s: Pick<WorkspaceSnapshot, 'generation' | 'revision' | 'head' | 'leaseUntil' | 'leaseOrder'>) {
  return { generation: s.generation, revision: s.revision, head: s.head, leaseUntil: s.leaseUntil, ...(s.leaseOrder === undefined ? {} : {leaseOrder:s.leaseOrder}) };
}
type Version = ReturnType<typeof workspaceVersion>;
function version(value: unknown): value is Version {
  if (!value || typeof value !== 'object') return false;
  const v = value as Version;
  return Number.isSafeInteger(v.generation) && v.generation >= 0 && Number.isSafeInteger(v.revision) && v.revision >= 0
    && (v.leaseOrder === undefined || Number.isSafeInteger(v.leaseOrder) && v.leaseOrder > 0)
    && typeof v.head === 'string' && /^[\w-]{43}$/.test(v.head) && Number.isSafeInteger(v.leaseUntil) && v.leaseUntil > 0;
}
export function sameVersion(a: Version, b: Version): boolean {
  return a.generation === b.generation && a.revision === b.revision && a.head === b.head && a.leaseUntil === b.leaseUntil && leaseOrdering(a) === leaseOrdering(b);
}
function advertisedAdvance(local: Version, remote: Version): boolean {
  if (local.generation !== remote.generation) return remote.generation > local.generation;
  return remote.revision > local.revision || (remote.revision === local.revision && (remote.head !== local.head || leaseOrdering(remote) > leaseOrdering(local)));
}

export interface RosterSyncLink { receive(frame: string): void; draining(): boolean; close(): void }
export interface RosterSync { attach(peer: { id: string; fingerprint: string; local: string }, send: (frame: string) => boolean, disconnect: () => void): RosterSyncLink; close(): void }

/** This stream carries only signed membership history inside mutually authenticated peer TLS. No caller can invoke application commands. */
export class WorkspacePeerSync implements RosterSync {
  private readonly listeners = new Set<() => void>();
  private receiving = 0;
  private cached?: { version: Version; wire: Buffer };
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly dir: string, private readonly workspaceId: string, private readonly changed: () => void) {}

  private current(): Version {
    const s = readWorkspace(this.dir);
    if (!s || s.workspaceId !== this.workspaceId) throw new Error('Workspace identity changed');
    return workspaceVersion(s);
  }
  private needs(local: Version, remote: Version): boolean {
    if (remote.generation !== local.generation || remote.revision >= local.revision) return advertisedAdvance(local, remote);
    const b = exportWorkspaceState(this.dir);
    const point = remote.revision ? b.records[remote.revision - 1]?.body : b.delegation.body;
    return point !== undefined && digest(canonical(point)) !== remote.head;
  }

  private bytes(v: Version): Buffer {
    if (this.cached && sameVersion(this.cached.version, v)) return this.cached.wire;
    const wire = Buffer.from(JSON.stringify(exportWorkspaceState(this.dir)));
    if (wire.length > MAX_ROSTER_BYTES) throw new Error('Workspace ledger exceeds the peer transfer limit');
    this.cached = { version: v, wire };
    return wire;
  }
  private tick() { for (const update of this.listeners) update(); }

  attach(peer: { id: string; fingerprint: string; local: string }, send: (frame: string) => boolean, disconnect: () => void): RosterSyncLink {
    let closed = false, last: Version | undefined, desired: Version | undefined;
    let download: { target: Version; chunks: Buffer[]; offset: number; total?: number; progress: number } | undefined;
    let served: { target: Version; offset: number } | undefined;
    let lastServe: { version: Version; at: number } | undefined;
    let headWindow = performance.now(), heads = 0;
    let drain: { version: Version; wire: Buffer; until: number } | undefined;
    const sendPart = (v: Version, bytes: Buffer, offset: number) => {
      if (!served || served.offset !== offset || !sameVersion(served.target, v) || offset >= bytes.length) throw new Error('Unexpected workspace read');
      const part = bytes.subarray(offset, offset + CHUNK);
      served.offset += part.length;
      transmit({ type: 'chunk', version: v, offset, total: bytes.length, data: part.toString('base64') });
    };
    const transmit = (payload: unknown) => {
      if (!closed && !send(ROSTER_PREFIX + JSON.stringify(payload))) throw new Error('Roster link closed');
    };
    const discard = () => { if (download) { download = undefined; this.receiving--; } };
    const update = () => {
      if (closed) return;
      try {
        if (drain) { if (performance.now() >= drain.until) disconnect(); return; }
        const local = this.current();
        if (!last || !sameVersion(last, local)) {
          last = local;
          transmit({ type: 'head', version: local });
        }
        if (download && performance.now() - download.progress > STALL_MS) { discard(); desired = undefined; disconnect(); return; }
        if (!download && desired && !this.needs(local, desired)) desired = undefined;
        if (!download && desired && this.receiving < MAX_RECEIVERS) {
          download = { target: desired, chunks: [], offset: 0, progress: performance.now() };
          this.receiving++;
          transmit({ type: 'read', version: desired, offset: 0 });
        }
      } catch { disconnect(); }
    };
    this.listeners.add(update);
    this.timer ??= setInterval(() => this.tick(), 1000);
    this.timer.unref();
    // Both peers bind their roster receiver before the first message is sent.
    queueMicrotask(update);

    return {
      receive: frame => {
        if (closed) return;
        if (frame.length > CHUNK * 1.4 + 2048) throw new Error('Oversized workspace frame');
        const m = JSON.parse(frame.slice(ROSTER_PREFIX.length));
        if (!version(m.version)) throw new Error('Invalid workspace head');
        if (m.type === 'received') {
          if (served && sameVersion(served.target, m.version)) served = undefined;
          if (drain) disconnect();
          return;
        }
        if (drain) {
          if (m.type !== 'read' || !sameVersion(m.version, drain.version)) throw new Error('Workspace quarantine');
          sendPart(drain.version, drain.wire, m.offset);
          return;
        }
        if (m.type === 'head') {
          if (performance.now() - headWindow >= 1000) { headWindow = performance.now(); heads = 0; }
          if (++heads > 32) throw new Error('Too many workspace heads');
          if (download && !sameVersion(download.target, m.version)) discard();
          desired = m.version;
          update();
          return;
        }
        if (!Number.isSafeInteger(m.offset) || m.offset < 0 || m.offset % CHUNK) throw new Error('Invalid workspace offset');
        if (m.type === 'read') {
          const local = this.current();
          if (!sameVersion(local, m.version)) { update(); return; }
          if (!m.offset) {
            if (lastServe && performance.now() - lastServe.at < 1000 && sameVersion(lastServe.version, local)) throw new Error('Repeated workspace read');
            served = { target: local, offset: 0 };
            lastServe = { version: local, at: performance.now() };
          }
          sendPart(local, this.bytes(local), m.offset);
          return;
        }
        if (m.type !== 'chunk') throw new Error('Unknown workspace frame');
        // An advertisement for a newer head may cross the previous transfer's final chunk.
        if (!download || !sameVersion(download.target, m.version)) return;
        if (m.offset !== download.offset || !Number.isSafeInteger(m.total) || m.total <= m.offset || m.total > MAX_ROSTER_BYTES
          || (download.total !== undefined && m.total !== download.total) || typeof m.data !== 'string') throw new Error('Invalid workspace chunk');
        const size = Math.min(CHUNK, m.total - m.offset);
        if (m.data.length !== Math.ceil(size / 3) * 4) throw new Error('Invalid workspace chunk length');
        const bytes = Buffer.from(m.data, 'base64');
        if (bytes.length !== size) throw new Error('Invalid workspace data');
        download.total = m.total;
        download.chunks.push(bytes);
        download.offset += bytes.length;
        download.progress = performance.now();
        if (download.offset < m.total) { transmit({ type: 'read', version: m.version, offset: download.offset }); return; }
        const bundle = JSON.parse(Buffer.concat(download.chunks, m.total).toString('utf8'));
        discard();
        desired = undefined;
        transmit({ type: 'received', version: m.version });
        if (!this.needs(this.current(), m.version)) return;
        // Import verifies the root, every signature and ancestry. Even a signed conflict can change local admission to quarantined.
        try {
          const installed = importWorkspaceState(this.dir, bundle, this.workspaceId);
          if (!sameVersion(installed, m.version) && this.needs(installed, m.version)) throw new Error('Advertised workspace head mismatch');
        } catch (error) {
          // Both branches must be delivered even when their sizes differ. Application admission closes immediately.
          // A quarantined connection can finish only its already-requested, immutable, signed checkpoint.
          const old = this.cached;
          if (!old || !served || !sameVersion(served.target, old.version)) throw error;
          const evidence = workspaceForkEvidence(this.dir, m.version.generation);
          if (evidence.length !== 2 || !evidence.every(branch => {
            const state = verifyWorkspaceState(branch, this.workspaceId);
            return state.leaseUntil > Date.now() && state.members.some(x => x.role === 'bridge' && x.id === peer.local)
              && state.members.some(x => x.role === 'bridge' && x.id === peer.id && x.certFingerprint === peer.fingerprint);
          })) throw error;
          drain = { ...old, until: performance.now() + 30_000 };
        } finally { this.changed(); this.tick(); }
      },
      draining: () => !!drain && !closed && performance.now() < drain.until,
      close: () => {
        closed = true; discard(); this.listeners.delete(update);
        if (!this.listeners.size) this.close();
      },
    };
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.cached = undefined;
    this.listeners.clear();
  }
}
