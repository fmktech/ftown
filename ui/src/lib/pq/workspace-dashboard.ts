import { ConnectionProblem } from './connection-problem';
import type { EnrollmentRequest } from '../../../../bridge/src/workspace/pq/enrollment-rpc';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import { LocalBrowserClient } from '../local-browser-client';
import { SecureEndpointRuntime } from '../secure-endpoint-runtime';
import { HybridTerminalTransport } from '../direct-transport/hybrid-terminal-transport';
import { LoopbackPeer } from '../direct-transport/loopback-peer';
import { CHECKING } from './checking';
import { workspaceDashboardTransport, type WorkspacePath } from './dashboard-transport';
import type { StoredDevice } from './device-store';
import { dialRemembered, lastLocalTry, noteLocalTry, onLocalTry, parseLocalWay, rememberLocalWay, type LocalTry } from './local-dial';
import { askWeb } from './web-reach';
import { openDeviceSession, refreshDeviceRoster, rosterArrived, rosterAwaited, type DeviceConnection } from './workspace-connection';
import { WorkspaceMessageClient } from './workspace-message-client';
import { acceptRosterUpdate, RosterQuarantinedError } from './ledger-store';
import { loadPageWasm } from './wasm';
import { WorkspaceTerminalTransport } from './workspace-terminal-transport';

type Owner = {
  controller: AbortController;
  client?: LocalBrowserClient;
  tunnel?: ReturnType<typeof workspaceDashboardTransport>;
  member: WorkspaceMember;
  path: WorkspacePath;
  /** Silent for so long that it is shown. */
  checking?: boolean;
  online: boolean;
  terminalGeneration: number;
};
/** A connection that answers sooner is not shown as being checked: at every return to the page the line would flicker. */
export const CHECKING_AFTER_MS = 500;
const AUTO_RETRY_MIN_MS = 60_000;
const AUTO_RETRY_MAX_MS = 30 * 60_000;
const ROSTER_WAIT_MIN_MS = 3_000;
const ROSTER_WAIT_MAX_MS = 30_000;

export type WorkspaceComputer = { bridgeId: string; label: string; privateOnly: boolean; connecting?: boolean; needsUnlock?: boolean; path?: WorkspacePath | typeof CHECKING; online: boolean; terminalGeneration: number; localTry?: LocalTry };

function sameEnrollment(left: WorkspaceMember | undefined, right: WorkspaceMember) {
  return !!left && left.id === right.id && left.publicKey === right.publicKey &&
    left.endpoint.id === right.endpoint.id && left.endpoint.publicKey === right.endpoint.publicKey &&
    left.certFingerprint === right.certFingerprint && left.rendezvousGrantDigest === right.rendezvousGrantDigest;
}

export function workspaceBridges(roster: WorkspaceSnapshot) {
  return roster.members.filter((m): m is WorkspaceMember & { bridgeId: string } =>
    m.role === 'bridge' && !!m.bridgeId);
}

/** Owns authenticated connections for one enrolled installation and workspace. */
export class WorkspaceDashboard {
  private readonly security: SecureEndpointRuntime;
  readonly client: WorkspaceMessageClient;
  readonly terminals = new WorkspaceTerminalTransport();
  private readonly pending = new Map<string, { member: WorkspaceMember; controller: AbortController }>();
  private readonly lockedMembers = new Map<string, WorkspaceMember>();
  /** Automatic dials that ended locked or failed wait before the next roster refresh retries them. */
  private readonly autoRetry = new Map<string, { at: number; delayMs: number }>();
  private readonly owners = new Map<string, Owner>();
  private readonly listeners = new Set<() => void>();
  private computers: WorkspaceComputer[] = [];
  private roster: WorkspaceSnapshot;
  private closed = false;
  private readonly stopTries: () => void;
  private terminalGeneration = 0;
  /** Computers were not opened because a newer roster was still missing: all are tried again soon, and as soon as it is there. */
  private rosterWait: { timer?: ReturnType<typeof setTimeout>; delayMs: number } | null = null;

  constructor(readonly device: StoredDevice, roster: WorkspaceSnapshot) {
    this.roster = roster;
    this.security = new SecureEndpointRuntime(device.endpoint, []);
    this.client = new WorkspaceMessageClient(this.security);
    this.updateRoster(roster);
    this.stopTries = onLocalTry(() => { if (!this.closed) this.changed(); });
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.computers;
  /** The latest signed roster accepted by updateRoster. */
  getRoster = () => this.roster;
  member(id: string) { return workspaceBridges(this.roster).find(member => member.bridgeId === id); }

  enrollment(packet: EnrollmentRequest, signal: AbortSignal): Promise<unknown> {
    const writer = workspaceBridges(this.roster).find(member => member.id === this.roster.writerId);
    const owner = writer && this.owners.get(writer.bridgeId);
    if (!owner?.online || !owner.tunnel) throw new ConnectionProblem('Connect to the workspace writer to manage invitations.');
    return owner.tunnel.enrollment(packet, AbortSignal.any([signal, owner.controller.signal, AbortSignal.timeout(15_000)]));
  }

  /** Owners with an authenticated session, the writer first. */
  private openOwners() {
    return [...this.owners.values()].filter(owner => owner.online && owner.tunnel?.open)
      .sort((a, b) => Number(b.member.id === this.roster.writerId) - Number(a.member.id === this.roster.writerId));
  }

  hasOpenSession() { return this.openOwners().length > 0; }

  /**
   * Refresh the roster over an already open bridge session instead of dialling the relay broker. Returns null when no
   * session is open or none answered, so the caller can fall back to the broker path.
   */
  async rosterFromOpenSession(signal: AbortSignal): Promise<WorkspaceSnapshot | null> {
    const wasm = await loadPageWasm();
    for (const owner of this.openOwners()) {
      signal.throwIfAborted();
      try {
        const bundle = await Promise.race([owner.tunnel!.fetchRoster(), new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
        const { snapshot } = await acceptRosterUpdate(this.device.workspaceId, bundle, wasm);
        rosterArrived(snapshot);
        if (this.closed) return null;
        this.updateRoster(snapshot);
        return snapshot;
      } catch (error) {
        if (error instanceof RosterQuarantinedError || signal.aborted) throw error;
      }
    }
    return null;
  }

  refreshRoster() {
    return refreshDeviceRoster(this.device, AbortSignal.timeout(15_000), next => {
      if (!this.closed) this.updateRoster(next);
    });
  }

  private changed() {
    this.computers = workspaceBridges(this.roster).map(({ id, bridgeId, label, rendezvousGrantDigest }) => {
      const owner = this.owners.get(bridgeId);
      return { bridgeId, label, privateOnly: !rendezvousGrantDigest, connecting: this.pending.has(bridgeId),
        needsUnlock: this.lockedMembers.has(bridgeId), path: owner?.checking ? CHECKING : owner?.path, online: owner?.online ?? false, terminalGeneration: owner?.terminalGeneration ?? 0, localTry: lastLocalTry(id) };
    });
    for (const listener of this.listeners) listener();
  }

  updateRoster(next: WorkspaceSnapshot) {
    if (this.closed || next.workspaceId !== this.device.workspaceId) throw new ConnectionProblem('Workspace changed');
    if (next.generation < this.roster.generation || (next.generation === this.roster.generation && next.revision < this.roster.revision)) return;
    if (next.generation === this.roster.generation && next.revision === this.roster.revision && next.head !== this.roster.head)
      throw new ConnectionProblem('Workspace roster changed unexpectedly');
    const generationChanged = this.roster.generation !== next.generation;
    if (this.rosterWait && next.head !== this.roster.head) {
      clearTimeout(this.rosterWait.timer); this.rosterWait = null;
      queueMicrotask(() => { if (!this.closed) this.connectAvailable(); });
    }
    if (generationChanged) this.autoRetry.clear();
    this.roster = next;
    for (const id of next.revoked) rememberLocalWay(id, null);
    const members = workspaceBridges(next);
    const byId = new Map(members.map(member => [member.bridgeId, member]));
    for (const [id, member] of this.lockedMembers) {
      if (generationChanged || !sameEnrollment(byId.get(id), member)) this.lockedMembers.delete(id);
    }
    for (const [id, attempt] of this.pending) {
      if (generationChanged || !sameEnrollment(byId.get(id), attempt.member)) attempt.controller.abort();
    }
    for (const [id, owner] of this.owners) {
      if (generationChanged || !sameEnrollment(byId.get(id), owner.member)) this.detach(id);
    }
    // Retire replaced local pins first. The signed workspace roster authorizes the replacement.
    const previous = this.security.pinnedBridges();
    const retained = previous.filter(pin => pin.endpoint.id === byId.get(pin.bridgeId)?.endpoint.id);
    if (retained.length !== previous.length) this.security.replacePins(retained);
    this.security.replacePins(members.filter(m => m.rendezvousGrantDigest).map(m => ({ bridgeId: m.bridgeId, endpoint: m.endpoint, permissions: ['read', 'control'] })));
    this.changed();
  }

  reserveConnection(member: WorkspaceMember, controller: AbortController) {
    const id = member.bridgeId;
    if (!id || this.closed || controller.signal.aborted || !member.rendezvousGrantDigest ||
        !sameEnrollment(this.member(id), member) || this.owners.has(id) || this.pending.has(id)) return false;
    this.pending.set(id, { member, controller });
    controller.signal.addEventListener('abort', () => {
      if (this.pending.get(id)?.controller !== controller) return;
      this.pending.delete(id);
      this.changed();
    }, { once: true });
    this.changed();
    return true;
  }

  /** Try the installation's existing unlock on each eligible computer, without opening a prompt. */
  connectAvailable() {
    const now = Date.now();
    for (const member of workspaceBridges(this.roster)) {
      const id = member.bridgeId;
      if (id && now < (this.autoRetry.get(id)?.at ?? 0)) continue;
      const controller = new AbortController();
      if (!this.reserveConnection(member, controller)) continue;
      const deferred = () => {
        if (!id || this.closed) return;
        const delayMs = Math.min(AUTO_RETRY_MAX_MS, 2 * (this.autoRetry.get(id)?.delayMs ?? AUTO_RETRY_MIN_MS / 2));
        this.autoRetry.set(id, { at: Date.now() + delayMs, delayMs });
      };
      void openDeviceSession(this.device, member, controller.signal).then(async link => {
        if (controller.signal.aborted) { link.close(); return; }
        if (link.session.unlockState.unlocked) {
          await this.attach(member, link, controller);
        } else {
          deferred();
          try {
            this.acceptConnectionRoster(link);
            if (!controller.signal.aborted && member.bridgeId) this.lockedMembers.set(member.bridgeId, member);
          } finally {
            controller.abort();
            link.close();
          }
        }
      }).catch(() => {
        if (rosterAwaited(this.device.workspaceId)) this.waitForRoster(); else deferred();
        // Keep the current dashboard usable. A later roster refresh or a manual connection can retry.
        controller.abort();
      });
    }
  }

  private waitForRoster() {
    const wait = this.rosterWait ??= { delayMs: ROSTER_WAIT_MIN_MS / 2 };
    if (this.closed || wait.timer) return;
    wait.delayMs = Math.min(ROSTER_WAIT_MAX_MS, 2 * wait.delayMs);
    wait.timer = setTimeout(() => { wait.timer = undefined; this.connectAvailable(); }, wait.delayMs);
  }

  private acceptConnectionRoster(link: DeviceConnection) {
    this.updateRoster(link.snapshot);
    if (this.roster.head !== link.snapshot.head || this.roster.generation !== link.snapshot.generation) {
      throw new ConnectionProblem('Workspace roster changed while connecting. Try again.');
    }
  }

  private detach(id: string) {
    const owner = this.owners.get(id);
    if (!owner) return;
    this.owners.delete(id);
    owner.controller.abort();
    owner.client?.close();
    this.client.remove(id);
    this.terminals.remove(id);
    this.terminals.forgetHeld(id);
    this.security.disconnected(id);
    this.changed();
  }

  async attach(member: WorkspaceMember, link: DeviceConnection, controller: AbortController) {
    const { signal } = controller;
    const id = member.bridgeId;
    let verified: WorkspaceMember | undefined;
    try {
      signal.throwIfAborted();
      this.acceptConnectionRoster(link);
      verified = id ? this.member(id) : undefined;
      if (!verified?.rendezvousGrantDigest || !id || !sameEnrollment(verified, member) || this.owners.has(id) || !link.session.unlockState.unlocked)
        throw new ConnectionProblem('Computer is unavailable for this session');
    } catch (error) {
      controller.abort(); link.close(); throw error;
    }
    const owner: Owner = { controller, member: verified, path: link.local ? 'Direct connection' : 'Encrypted relay', online: false, terminalGeneration: 0 };
    this.pending.delete(id);
    this.lockedMembers.delete(id);
    this.autoRetry.delete(id);
    this.owners.set(id, owner);
    const detach = () => { if (this.owners.get(id) === owner) this.detach(id); };
    const locked = () => {
      if (this.owners.get(id) !== owner) return;
      this.lockedMembers.set(id, owner.member);
      detach();
    };
    signal.addEventListener('abort', detach, { once: true });
    let checking: ReturnType<typeof setTimeout> | undefined;
    const check = (silent: boolean) => {
      if (silent) { checking ??= setTimeout(() => { owner.checking = true; this.changed(); }, CHECKING_AFTER_MS); return; }
      clearTimeout(checking); checking = undefined;
      if (owner.checking) { owner.checking = false; this.changed(); }
    };
    signal.addEventListener('abort', () => clearTimeout(checking), { once: true });
    const tunnel = workspaceDashboardTransport(link, signal, {
      reconnect: async relayOnly => {
        const fresh = await openDeviceSession(this.device, owner.member, signal, relayOnly);
        try {
          signal.throwIfAborted();
          this.acceptConnectionRoster(fresh);
          signal.throwIfAborted();
          return fresh;
        } catch (error) { fresh.close(); throw error; }
      },
      locked,
      unavailable: detach,
      // The initial connection has no terminals yet: nothing to prepare.
      prepare: async socket => {
        if (!owner.client) return;
        const next = terminalOver(owner.client, socket);
        if (await next.open(id) && !signal.aborted) { prepared?.dispose(); prepared = next; return; }
        next.dispose();
        throw new Error('The terminal connection did not open');
      },
      handover: (change, usable, silent) => this.terminals.handover(id, change, usable, silent),
      nearby: attempt => dialRemembered(owner.member.id, attempt),
      nearbyStands: () => { noteLocalTry(owner.member.id, 'connected'); void askWeb(); },
      doubted: doubted => { if (!signal.aborted) check(doubted); },
      interrupted: (silent, returned) => {
        if (signal.aborted) return;
        this.terminals.setSilent(id, silent, returned);
        check(silent);
      },
      changed: path => {
        if (signal.aborted) return;
        if (owner.path === path) return;
        owner.path = path;
        clearTimeout(checking); checking = undefined; owner.checking = false; // `changed` below tells it
        if (path === 'Reconnecting') {
          this.terminals.remove(id);
          setOnline(false);
        } else if (owner.client) {
          replaceTerminal(owner.client);
        }
        this.changed();
      },
    });
    owner.tunnel = tunnel;
    const setOnline = (online: boolean) => {
      if (signal.aborted || !owner.client || online === owner.online || (online && owner.path === 'Reconnecting')) return;
      owner.online = online;
      if (online) { this.client.add(owner.client); void this.learnLocalWay(id, owner); }
      else this.client.remove(id);
      this.changed();
    };
    const boot = { version: 1 as const, protocolVersion: 1 as const, ownerId: this.device.workspaceId,
      userId: this.device.workspaceId, relayUserId: this.device.workspaceId, hostname: verified.label,
      bridgeId: id, endpoint: verified.endpoint, localPort: verified.lan?.port ?? 1 };
    /** Opened over the coming connection, for the next change of path. */
    let prepared: HybridTerminalTransport | undefined;
    signal.addEventListener('abort', () => prepared?.dispose(), { once: true });
    const terminalOver = (client: LocalBrowserClient, socket: typeof tunnel.socket) => new HybridTerminalTransport({
      centrifuge: client, userId: boot.userId, clientId: crypto.randomUUID(), localOnly: true,
      securityRuntime: this.security, publishCommand: () => {},
      loopbackPeerFactory: options => new LoopbackPeer({ ...options, sessionSocket: socket }),
      getLocalAdvert: async target => target === id ? { localPort: boot.localPort } : null,
      upgradeBackoffMs: [2000, 5000, 10000],
    });
    const replaceTerminal = (client: LocalBrowserClient) => {
      owner.terminalGeneration = ++this.terminalGeneration;
      const ready = owner.path === 'Direct connection' ? prepared : undefined;
      if (!ready) prepared?.dispose();
      prepared = undefined;
      this.terminals.add(id, ready ?? terminalOver(client, tunnel.socket));
    };
    try {
      this.security.discover(id, verified.endpoint);
      const channel = 'local-http:' + id;
      await this.security.handshake(id, channel, async packet => {
        const reply = await tunnel.request('/api/security/envelope', packet, signal);
        signal.throwIfAborted();
        await this.security.receive(reply, channel);
      });
      signal.throwIfAborted();
      owner.client = new LocalBrowserClient({ bridgeId: id, port: boot.localPort }, boot,
        setOnline, detach, undefined, this.security, tunnel.request, tunnel, quietSignal => this.terminals.quiet(quietSignal));
      if (owner.path !== 'Reconnecting') replaceTerminal(owner.client);
      owner.client.start();
      this.changed();
    } catch (error) { detach(); throw error; }
  }

  /** Asked at every new connection, since an address changes. Kept for the time without internet; an older computer has none. */
  private async learnLocalWay(id: string, owner: Owner) {
    const { client, member } = owner;
    try {
      const { success, data } = await client!.command({ type: 'get_direct_address', requestId: crypto.randomUUID(), payload: { bridgeId: id } });
      if (!success || !data || typeof data !== 'object' || this.owners.get(id) !== owner) return;
      const { address, localTicket } = data as { address?: unknown; localTicket?: unknown };
      rememberLocalWay(member.id, parseLocalWay(address, localTicket));
    } catch { /* What is known stays; the next connection asks again. */ }
  }

  dispose() {
    this.closed = true;
    this.stopTries();
    clearTimeout(this.rosterWait?.timer);
    for (const attempt of this.pending.values()) attempt.controller.abort();
    for (const id of this.owners.keys()) this.detach(id);
    this.client.dispose(); this.terminals.dispose(); this.security.dispose();
    this.listeners.clear();
  }
}
