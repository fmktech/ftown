import type { PeerLinksOptions } from '../peer-link.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { peerHybridTlsAvailable } from '../peer-tls-channel.js';
import type { ApprovedEndpoint, EndpointIdentity, InboundTransportContext } from '../security/protocol.js';
import type { LedgerBridge } from '../security/ledger/protocol.js';
import { readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { startWorkspaceEnrollmentListener, refreshWorkspaceFromWriter } from './listener.js';
import { exportWorkspaceState, readWorkspace, workspacePeerBootstrap, requireWorkspaceMember, type WorkspaceMember, type WorkspaceSnapshot } from './authority.js';
import { WorkspaceBrowserAccess } from './browser-access.js';

/** The signed roster is the sole source of application permissions and transport pins for this workspace. */
export class WorkspaceRuntime {
  readonly browserAccess: WorkspaceBrowserAccess;
  readonly tls: NonNullable<PeerLinksOptions['hybridTls']>;
  private listeningPort?: number;
  private constructor(readonly dataDir: string, readonly bridgeId: string, readonly identity: EndpointIdentity,
    readonly authPublicKey: string, browserOrigin: string) {
    this.browserAccess = new WorkspaceBrowserAccess(dataDir, browserOrigin, identity, bridgeId);
    const local = loadPeerPqIdentity(dataDir);
    const member = this.snapshot.members.find(item => item.id === identity.endpoint.id);
    if (!local || !member || member.role !== 'bridge' || member.bridgeId !== bridgeId ||
      member.endpoint.publicKey !== identity.endpoint.publicKey || member.authPublicKey !== authPublicKey ||
      local.fingerprint256 !== member.certFingerprint) throw new Error('Workspace bridge credentials do not match its signed enrollment.');
    const fingerprint = (id: string) => {
      const peer = this.active(id);
      return peer?.role === 'bridge' ? peer.certFingerprint : undefined;
    };
    this.tls = {
      available: peerHybridTlsAvailable(true), cert: local.cert, key: local.key, fingerprint: local.fingerprint256,
      requireHybrid: true, has: () => true, remember: () => {},
      independentTrust: { ...local, requireAll: true, fingerprint,
        accepts: (bridge, id) => { const peer = this.active(id); return peer?.role === 'bridge' && peer.bridgeId === bridge; },
        acceptsFingerprint: (id, cert) => fingerprint(id) === cert },
    };
  }
  static async open(dataDir: string, bridgeId: string, origin: string): Promise<WorkspaceRuntime> {
    const snapshot = readWorkspace(dataDir);
    const bound = await readLedgerIdentity(dataDir);
    if (!snapshot || !bound?.endpoint || bound.endpoint.ownerId !== snapshot.workspaceId)
      throw new Error('Restore the enrolled workspace identity before starting this bridge.');
    return new WorkspaceRuntime(dataDir, bridgeId, { endpoint: bound.endpoint, keyPair: bound.keyPair }, bound.authPublicKey, origin);
  }
  /** Where devices enroll, while listen() is active. */
  get enrollmentPort(): number | undefined { return this.listeningPort; }
  /** The listener is independent from data admission so stale replicas can catch up. */
  async listen(onMembershipChanged: () => void): Promise<() => void> {
    const listener = await startWorkspaceEnrollmentListener(this.dataDir);
    this.listeningPort = listener.port;
    const ownId = this.identity.endpoint.id;
    let busy = false;
    const stop = new AbortController();
    let nextSync = 0;
    const tick = () => {
      if (stop.signal.aborted) return;
      onMembershipChanged();
      if (busy || Date.now() < nextSync) return;
      busy = true;
      // Verify and propagate signed lease changes even while application links are idle.
      const sync = async () => {
        if (this.snapshot.writerId === ownId) exportWorkspaceState(this.dataDir);
        else await refreshWorkspaceFromWriter(this.dataDir, stop.signal);
      };
      void sync().catch(() => { /* A disconnected replica keeps only its previously signed lease. */ })
        .finally(() => { busy = false; nextSync = Date.now() + 15_000; if (!stop.signal.aborted) onMembershipChanged(); });
    };
    const timer = setInterval(tick, 1000);
    timer.unref();
    tick();
    return () => { stop.abort(); clearInterval(timer); listener.close(); this.listeningPort = undefined; };
  }
  get snapshot(): WorkspaceSnapshot {
    const snapshot = readWorkspace(this.dataDir);
    if (!snapshot || snapshot.workspaceId !== this.identity.endpoint.ownerId) throw new Error('Workspace trust unavailable');
    return snapshot;
  }
  private active(id: string): WorkspaceMember | null {
    try {
      const self = requireWorkspaceMember(this.dataDir, this.identity.endpoint.id);
      if (self.endpoint.ownerId !== this.identity.endpoint.ownerId || self.role !== 'bridge' || self.bridgeId !== this.bridgeId ||
        self.endpoint.publicKey !== this.identity.endpoint.publicKey || self.authPublicKey !== this.authPublicKey) return null;
      return requireWorkspaceMember(this.dataDir, id);
    } catch { return null; }
  }
  private browserSessions?: { unlockedUntil(id: string): number | null };
  setBrowserSessions(server?: { unlockedUntil(id: string): number | null }): void {
    this.browserSessions = server;
  }
  approvedEndpoint(id: string): ApprovedEndpoint | null {
    const member = this.active(id);
    if (!member || member.id === this.identity.endpoint.id) return null;
    if (member.role === 'browser' && (this.snapshot.policy !== 'standard' || !this.browserAccess.unlocked(id))) return null;
    // A post-quantum browser device is admitted only through its authenticated session transport.
    if (member.role === 'pq-browser' && !this.browserSessions?.unlockedUntil(id)) return null;
    return { endpoint: member.endpoint, label: member.label, permissions: ['read','control'],
      approvedAt: new Date(member.approvedAt ?? 0).toISOString(), expiresAt: new Date(this.snapshot.leaseUntil).toISOString(), grantId: null, source: 'account' };
  }
  peerAddresses(id: string) {
    const member = this.active(id);
    if (!member || member.role !== 'bridge') return [];
    const primary = workspacePeerBootstrap(this.dataDir, member);
    if (!primary) return [];
    return member.lan && (member.lan.host !== primary.host || member.lan.port !== primary.port) ? [primary, member.lan] : [primary];
  }
  peerBridges(): LedgerBridge[] {
    if (!this.active(this.identity.endpoint.id)) return [];
    return this.snapshot.members.flatMap(member => member.role === 'bridge' && member.bridgeId && member.authPublicKey && member.id !== this.identity.endpoint.id
      ? [{ bridgeId: member.bridgeId, endpoint: member.endpoint, authPublicKey: member.authPublicKey, label: member.label, approvedAt: member.approvedAt ?? 0 }] : []);
  }
  allowRoute(id: string, route: InboundTransportContext): boolean {
    const member = this.active(id);
    if (!member) return false;
    if (member.role === 'bridge') return route.transport === 'bridge-link' && route.authenticatedEndpointId === id;
    if (member.role === 'client') return route.authenticatedEndpointId === id;
    if (member.role === 'pq-browser') return route.authenticatedEndpointId === id && !!this.browserSessions?.unlockedUntil(id) &&
      (route.transport === 'local-http' || route.transport === 'local-events' || route.transport === 'loopback-ws');
    return this.snapshot.policy === 'standard' && this.browserAccess.unlocked(id) &&
      (route.transport === 'local-http' || route.transport === 'local-events' || route.transport === 'loopback-ws' || route.transport === 'webrtc');
  }
}
