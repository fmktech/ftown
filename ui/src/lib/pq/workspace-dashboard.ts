import { ConnectionProblem } from './connection-problem';
import { BrokerCooldownError } from '../../../../bridge/src/workspace/pq/broker-gate';
import type { EnrollmentRequest } from '../../../../bridge/src/workspace/pq/enrollment-rpc';
import { leaseOrdering, type WorkspaceMember, type WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import { isWorkspaceVersion } from '../../../../bridge/src/workspace/pq/member-list-mark';
import { CommandRefused, LocalBrowserClient } from '../local-browser-client';
import { SecureEndpointRuntime } from '../secure-endpoint-runtime';
import type { CommandResponse } from '@/types';
import { HybridTerminalTransport } from '../direct-transport/hybrid-terminal-transport';
import { LoopbackPeer } from '../direct-transport/loopback-peer';
import { CHECKING } from './checking';
import { workspaceDashboardTransport, type Waiting, type WorkspacePath } from './dashboard-transport';
import type { StoredDevice } from './device-store';
import { dialRemembered, lastLocalTry, localWay, noteLocalTry, onLocalTry, parseLocalWay, rememberLocalWay, type LocalTry } from './local-dial';
import { askWeb, onWebBack, onWebReach, webSilent, webTrouble } from './web-reach';
import { RetryTimes } from './retry-times';
import { onTabClosed, turnedAway } from './open-tabs';
import { noteSeen, seenLately } from './seen-computers';
import { LEASE_LEFT_MS, openDeviceSession, refreshDeviceRoster, rosterArrived, rosterAwaited, type DeviceConnection, type Reach } from './workspace-connection';
import { WorkspaceMessageClient } from './workspace-message-client';
import { acceptRosterUpdate, acceptStoredRoster, RosterQuarantinedError } from './ledger-store';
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
  waiting?: Waiting;
  online: boolean;
  terminalGeneration: number;
  /** The connection (`terminalGeneration`) over which it did not know the question which member list it has. It may be updated before the next one. */
  namesNoList?: number;
};
/** So long the page waits for the few bytes that say which member list a computer has. Nobody waits for it, and a slow line is silent for a while. */
export const LIST_MARK_WAIT_MS = 20_000;
/** So many computers may leave that question unanswered in one round, which has to end within 45 s. */
const SILENT_AT_MOST = 2;
/** So many rounds in a row may end without a word about the list. Then it is fetched whole, or a removed computer would stay in the page. */
const PUT_OFF_AT_MOST = 3;
/** The whole list waits so long for a terminal that is just opening, and otherwise for the next round. */
const OPENING_WAIT_MS = 3_000;
const OPENING_LOOK_MS = 100;
/** One that was lost so lately is probably on its way back, and only it may be able to say in a few bytes that nothing has changed. */
const BACK_SOON_MS = 120_000;
/** A connection that answers sooner is not shown as being checked: at every return to the page the line would flicker. */
export const CHECKING_AFTER_MS = 500;
/** Without internet, missing computers are looked for in the own network at this pace. After ten tries they are more likely gone. */
export const LOCAL_LOOK_MS = 30_000, LOCAL_LOOKS = 10, LOCAL_LOOK_LATER_MS = 120_000;
/** A phone comes back to the page often, and a computer that is switched off costs requests each time. */
export const FRONT_AGAIN_MS = 60_000;
const TABS_SPREAD_MS = 1_000;
/**
 * Chromium and Firefox open one socket to the relay after the other, on a slow line for several seconds each. The computer whose terminal
 * is on the page gets the first one. It also asks first, and the others so much later, so that on a quick line it is first as well.
 */
export const SHOWN_FIRST_MS = 200;
const ROSTER_WAIT_MIN_MS = 3_000;
const ROSTER_WAIT_MAX_MS = 30_000;

export type WorkspaceComputer = { bridgeId: string; label: string; privateOnly: boolean; connecting?: boolean; needsUnlock?: boolean; path?: WorkspacePath | typeof CHECKING; online: boolean; terminalGeneration: number; localTry?: LocalTry;
  /** It was lost and is dialled again only after some time. `asked`: somebody has asked for it sooner. */
  waiting?: Waiting;
  /** The page can reach it without internet: it is connected directly, or its address on the own network is known. */
  nearby?: boolean };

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
  readonly terminals: WorkspaceTerminalTransport;
  private readonly pending = new Map<string, { member: WorkspaceMember; controller: AbortController; quietly?: boolean }>();
  /** These did not say which member list they have, nor did another: when the list is fetched whole, then from these last. */
  private silentOwners?: Set<Owner>;
  /** Rounds in a row that asked and learned nothing, also those that were cut off. */
  private putOff = 0;
  /** A computer has named another list, and a terminal was just opening. That waits only once: it may be a removal. */
  private namedPutOff = false;
  /** Computers without a connection: since when they are being connected or were lost. */
  private readonly awaySince = new Map<string, number>();
  /** Computers that did not know the question when they were last asked. */
  private readonly older = new Set<string>();
  private readonly lockedMembers = new Map<string, WorkspaceMember>();
  /** Automatic dials that ended locked or failed wait before they are tried again. */
  private readonly autoRetry = new RetryTimes(id => webTrouble() || seenLately(id));
  /** Computers whose last answer was that they let no more tabs in. A closed tab may have made room. */
  private readonly full = new Set<string>();
  private stopTabs: (() => void) | undefined;
  private tabTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private localAt = 0;
  private localLooks = 0;
  private frontAt = Date.now();
  private readonly owners = new Map<string, Owner>();
  private readonly listeners = new Set<() => void>();
  private computers: WorkspaceComputer[] = [];
  private roster: WorkspaceSnapshot;
  private closed = false;
  private readonly stops: (() => void)[];
  private terminalGeneration = 0;
  /** Computers were not opened because a newer roster was still missing: all are tried again soon, and as soon as it is there. */
  private rosterWait: { timer?: ReturnType<typeof setTimeout>; delayMs: number } | null = null;

  constructor(readonly device: StoredDevice, roster: WorkspaceSnapshot) {
    this.roster = roster;
    this.terminals = new WorkspaceTerminalTransport(device.workspaceId);
    this.terminals.wanted = this.hurry;
    this.terminals.unheard = id => this.owners.get(id)?.tunnel?.unheard();
    this.terminals.unanswered = (id, waits) => this.owners.get(id)?.tunnel?.unanswered(waits);
    this.security = new SecureEndpointRuntime(device.endpoint, []);
    this.client = new WorkspaceMessageClient(this.security);
    this.updateRoster(roster);
    const front = () => this.front();
    document.addEventListener('visibilitychange', front); window.addEventListener('pageshow', front);
    this.stops = [onLocalTry(() => { if (!this.closed) this.changed(); }), onWebBack(() => this.tryMissing(true)), onWebReach(() => this.arm()),
      () => { document.removeEventListener('visibilitychange', front); window.removeEventListener('pageshow', front); }];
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

  /** Dials a lost computer now, or as soon as it may. */
  readonly hurry = (bridgeId: string) => { this.owners.get(bridgeId)?.tunnel?.hurry(); };

  hasOpenSession() { return this.openOwners().length > 0; }

  /**
   * Refresh the roster over an already open bridge session instead of dialling the relay broker. Returns null when no
   * session is open or none could send it, so the caller can fall back to the broker path. 'later': the caller comes back soon.
   *
   * The list is large, 100 KB and more, and everything else on a slow line waits behind it. So each computer says first
   * which one it has. One that has the stored one ends the round. One that names another sends that. Older computers do not
   * know the question; they send the list only when nobody else can answer, now or in a moment. After a few rounds without an answer,
   * or when the lease ends soon, the list is fetched all the same.
   */
  async rosterFromOpenSession(signal: AbortSignal): Promise<WorkspaceSnapshot | 'later' | null> {
    const wasm = await loadPageWasm();
    const { silentOwners: before } = this;
    const presses = rosterAwaited(this.device.workspaceId) || this.roster.leaseUntil <= Date.now() + LEASE_LEFT_MS;
    const ask = !presses && this.putOff < PUT_OFF_AT_MOST;
    this.silentOwners = undefined;
    if (ask) this.putOff++; else this.putOff = 0;
    const open = this.openOwners();
    const fetchFrom = async (owner: Owner): Promise<WorkspaceSnapshot | null> => {
      try {
        const bundle = await Promise.race([owner.tunnel!.fetchRoster(), new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
        const { snapshot } = await acceptRosterUpdate(this.device.workspaceId, bundle, wasm);
        this.putOff = 0; this.namedPutOff = false;
        rosterArrived(snapshot);
        if (!this.closed) this.updateRoster(snapshot);
        return snapshot;
      } catch (error) {
        if (error instanceof RosterQuarantinedError || signal.aborted) throw error;
        return null;
      }
    };
    let from = open;
    if (ask) {
      const unsaid = new Set<Owner>();
      let silent = 0;
      from = [];
      for (const owner of open) {
        signal.throwIfAborted();
        const kept = owner.namesNoList === owner.terminalGeneration ? 'unknown' : await this.storedListIfCurrent(owner, wasm, signal);
        if (this.closed) return null;
        if (kept === 'unknown') { this.older.add(owner.member.bridgeId!); from.push(owner); continue; }
        if (kept === 'silent' || kept === 'lost') {
          unsaid.add(owner);
          if (kept === 'silent' && ++silent >= SILENT_AT_MOST) break;
          continue;
        }
        this.older.delete(owner.member.bridgeId!);
        if (kept) {
          this.putOff = 0; this.namedPutOff = false;
          rosterArrived(kept);
          this.updateRoster(kept); // another tab may have stored it
          return kept;
        }
        if (!this.namedPutOff && !await this.terminalsOpened(signal)) { this.namedPutOff = true; return 'later'; }
        const named = await fetchFrom(owner);
        if (this.closed) return null;
        if (named) return named;
      }
      const backSoon = [...this.awaySince].some(([id, since]) => this.member(id) && !this.older.has(id) && Date.now() - since < BACK_SOON_MS);
      if (unsaid.size || (from.length && backSoon)) { this.silentOwners = unsaid; return 'later'; }
    } else if (before) from.sort((a, b) => Number(before.has(a)) - Number(before.has(b)));
    if (!from.length) return null;
    if (ask && !await this.terminalsOpened(signal)) return 'later';
    for (const owner of from) {
      signal.throwIfAborted();
      const snapshot = await fetchFrom(owner);
      if (this.closed) return null;
      if (snapshot) return snapshot;
    }
    return null;
  }

  /** False: one is still opening. The list would share the line with it. */
  private async terminalsOpened(signal: AbortSignal): Promise<boolean> {
    for (let waited = 0; this.terminals.opening(); waited += OPENING_LOOK_MS) {
      if (waited >= OPENING_WAIT_MS) return false;
      await new Promise(resolve => setTimeout(resolve, OPENING_LOOK_MS));
      signal.throwIfAborted();
    }
    return true;
  }

  /**
   * The stored list, verified again, if the computer names exactly that one and no newer lease. Null: another one, it has to be fetched.
   * 'unknown': an older computer. 'lost': the question or its answer did not come through, or the computer refused it for the moment. That says nothing about the list.
   * The answer only spares the download. Members, keys and the lease are those of the signed list.
   */
  private async storedListIfCurrent(owner: Owner, wasm: Awaited<ReturnType<typeof loadPageWasm>>, signal: AbortSignal): Promise<WorkspaceSnapshot | 'silent' | 'lost' | 'unknown' | null> {
    const waiting = new AbortController(), stop = AbortSignal.any([signal, waiting.signal]), connection = owner.terminalGeneration;
    let timer: ReturnType<typeof setTimeout> | undefined, answer: CommandResponse | 'silent';
    try {
      answer = await Promise.race([
        owner.client!.command({ type: 'get_member_list_mark', requestId: crypto.randomUUID(), payload: { bridgeId: owner.member.bridgeId! } }, { signal: stop, deadline: Date.now() + LIST_MARK_WAIT_MS + 5_000 }),
        new Promise<'silent'>((resolve, reject) => {
          timer = setTimeout(() => resolve('silent'), LIST_MARK_WAIT_MS);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
    } catch (error) {
      if (signal.aborted) throw error;
      console.debug('No answer which list of computers it has:', owner.member.label, error instanceof CommandRefused ? `refused, ${error.reason ?? 'no reason'}` : error);
      if (!(error instanceof CommandRefused && error.reason === 'permission_denied')) return 'lost';
      owner.namesNoList = connection;
      return 'unknown';
    } finally { clearTimeout(timer); waiting.abort(); }
    if (answer === 'silent') return answer;
    if (!answer.success) {
      if ((answer.data as { retryable?: unknown } | undefined)?.retryable === true) return 'lost';
      owner.namesNoList = connection;
      return 'unknown';
    }
    const mark = (answer.data as { mark?: unknown } | undefined)?.mark;
    if (!isWorkspaceVersion(mark)) return null;
    try {
      const stored = await acceptStoredRoster(this.device.workspaceId, mark, wasm);
      return stored && leaseOrdering(mark) <= leaseOrdering(stored.snapshot) && stored.snapshot.leaseUntil > Date.now() + LEASE_LEFT_MS ? stored.snapshot : null;
    } catch (error) {
      if (error instanceof RosterQuarantinedError || signal.aborted) throw error;
      return null;
    }
  }

  refreshRoster() {
    return refreshDeviceRoster(this.device, AbortSignal.timeout(15_000), next => {
      if (!this.closed) this.updateRoster(next);
    });
  }

  private changed() {
    this.computers = workspaceBridges(this.roster).map(({ id, bridgeId, label, rendezvousGrantDigest }) => {
      const owner = this.owners.get(bridgeId);
      return { bridgeId, label, privateOnly: !rendezvousGrantDigest, connecting: this.pending.has(bridgeId) && !this.pending.get(bridgeId)!.quietly,
        needsUnlock: this.lockedMembers.has(bridgeId), path: owner?.checking ? CHECKING : owner?.path, online: owner?.online ?? false, waiting: owner?.waiting || undefined, terminalGeneration: owner?.terminalGeneration ?? 0, localTry: lastLocalTry(id),
        nearby: owner?.path === 'Direct connection' || !!localWay(id) };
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

  /** `quietly`: only a look in the own network, which nobody sees and which makes room for anything else. */
  reserveConnection(member: WorkspaceMember, controller: AbortController, quietly = false) {
    const id = member.bridgeId;
    const look = this.pending.get(id ?? '');
    if (look?.quietly && !quietly && !controller.signal.aborted) look.controller.abort();
    if (!id || this.closed || controller.signal.aborted || !member.rendezvousGrantDigest ||
        !sameEnrollment(this.member(id), member) || this.owners.has(id) || this.pending.has(id)) return false;
    this.pending.set(id, { member, controller, quietly });
    if (!quietly) this.noteAway(id);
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
    this.noteSeen();
    for (const member of workspaceBridges(this.roster)) {
      const id = member.bridgeId;
      if (id && now >= this.autoRetry.at(id)) this.tryComputer(member);
    }
  }

  private async open(member: WorkspaceMember, signal: AbortSignal, reach: Reach): Promise<DeviceConnection> {
    // Without internet nothing goes over the relay.
    if (reach !== 'local' && !webSilent() && this.terminals.showsOther(member.bridgeId!)) {
      await new Promise<void>(resolve => {
        const go = () => { clearTimeout(timer); signal.removeEventListener('abort', go); resolve(); }, timer = setTimeout(go, SHOWN_FIRST_MS);
        signal.addEventListener('abort', go, { once: true });
      });
      signal.throwIfAborted();
    }
    return openDeviceSession(this.device, member, signal, reach, () => this.terminals.shows(member.bridgeId!));
  }

  private tryComputer(member: WorkspaceMember, reach: 'any' | 'local' = 'any') {
    const id = member.bridgeId, controller = new AbortController();
    if (!id || !this.reserveConnection(member, controller, reach === 'local')) return;
    const deferred = (how: 'locked' | 'failed', error?: unknown) => {
      // A look in the own network alone says nothing about the way over the internet.
      if (this.closed || (reach === 'local' && how === 'failed')) return;
      if (how === 'locked') this.autoRetry.locked(id); else this.autoRetry.failed(id, error);
      // Held back inside the page: the computer has said nothing new.
      if (!(error instanceof BrokerCooldownError)) this.noteFull(id, turnedAway(error));
    };
    void this.open(member, controller.signal, reach).then(async link => {
      if (controller.signal.aborted) { link.close(); return; }
      if (link.session.unlockState.unlocked) {
        await this.attach(member, link, controller);
      } else {
        deferred('locked');
        try {
          this.acceptConnectionRoster(link);
          if (!controller.signal.aborted && member.bridgeId) this.lockedMembers.set(member.bridgeId, member);
        } finally {
          controller.abort();
          link.close();
        }
      }
    }).catch(error => {
      if (rosterAwaited(this.device.workspaceId)) this.waitForRoster(); else deferred('failed', error);
      // Keep the current dashboard usable. A later roster refresh or a manual connection can retry.
      controller.abort();
      this.arm();
    });
  }

  private noteFull(id: string, full: boolean) {
    if (full) this.full.add(id); else this.full.delete(id);
    if (!this.full.size) { this.stopTabs?.(); this.stopTabs = undefined; return; }
    this.stopTabs ??= onTabClosed(this.device.workspaceId, () => {
      // Not all waiting tabs in the same moment. The pauses begin anew: the place of a tab that has crashed is free only after some seconds.
      clearTimeout(this.tabTimer);
      this.tabTimer = setTimeout(() => {
        if (document.hidden) return;
        for (const id of this.full) this.autoRetry.begin(id, false);
        this.lookForMissing();
      }, Math.random() * TABS_SPREAD_MS);
    });
  }

  /** Neither connected nor just being tried. A locked one waits for a person. */
  private missing() {
    return workspaceBridges(this.roster).filter(member => member.rendezvousGrantDigest && !this.owners.has(member.bridgeId) && !this.pending.has(member.bridgeId) && !this.lockedMembers.has(member.bridgeId));
  }

  /** The timer for the next missing computer. While a newer roster is awaited, that has its own. */
  private arm() {
    clearTimeout(this.retryTimer);
    if (this.closed || this.rosterWait?.timer) return;
    const missing = this.missing();
    if (!missing.length) return;
    let at = Math.min(...missing.map(({ bridgeId }) => this.autoRetry.at(bridgeId)));
    if (!webSilent()) this.localAt = this.localLooks = 0;
    else if (missing.some(({ id }) => localWay(id))) at = Math.min(at, this.localAt ||= Date.now() + LOCAL_LOOK_MS);
    this.retryTimer = setTimeout(() => this.lookForMissing(), Math.max(0, at - Date.now()));
  }

  private lookForMissing() {
    // `front` goes on once somebody looks.
    if (this.closed || document.hidden) return;
    const now = Date.now(), nearby = webSilent() && !!this.localAt && now >= this.localAt;
    if (nearby) this.localAt = now + (++this.localLooks < LOCAL_LOOKS ? LOCAL_LOOK_MS : LOCAL_LOOK_LATER_MS);
    for (const member of this.missing()) {
      if (now >= this.autoRetry.at(member.bridgeId)) this.tryComputer(member);
      else if (nearby && localWay(member.id)) this.tryComputer(member, 'local');
    }
    this.arm();
  }

  /** Every missing computer at once, and then a few times in short order. */
  private tryMissing(full: boolean) {
    if (this.closed) return;
    // One that is just being tried may still wait for an answer from before.
    for (const id of [...this.missing().map(member => member.bridgeId), ...this.pending.keys()]) this.autoRetry.begin(id, full);
    this.lookForMissing();
  }

  private front() {
    if (this.closed || document.hidden) return;
    this.localAt = this.localLooks = 0;
    if (Date.now() - this.frontAt < FRONT_AGAIN_MS) { this.arm(); return; }
    this.frontAt = Date.now();
    for (const { bridgeId } of this.missing()) if (webTrouble() || seenLately(bridgeId)) this.autoRetry.begin(bridgeId, true);
    this.lookForMissing();
  }

  /** From the first moment on. A further attempt does not begin the time anew. */
  private noteAway(id: string) { if (!this.awaySince.has(id)) this.awaySince.set(id, Date.now()); }

  private noteSeen() { noteSeen([...this.owners].flatMap(([id, owner]) => owner.online ? [id] : [])); }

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
    this.noteAway(id);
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
      reconnect: async reach => {
        const fresh = await this.open(owner.member, signal, reach);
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
      waiting: waiting => { if (signal.aborted) return; owner.waiting = waiting; this.changed(); },
      shown: () => this.terminals.shows(id),
      stepsAside: () => this.terminals.numbersInput(id),
      emptied: () => this.terminals.sizesAgain(id),
      others: () => { for (const [other, { tunnel }] of this.owners) if (other !== id) tunnel?.suspect(); },
      relayReplaced: () => {
        if (signal.aborted || !owner.client) return;
        clearTimeout(checking); checking = undefined; owner.checking = false;
        replaceTerminal(owner.client);
        this.changed();
      },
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
      this.noteSeen(); // also the end of a connection counts
      owner.online = online;
      if (online) this.awaySince.delete(id); else this.noteAway(id);
      this.noteSeen();
      // Not before: one that connects and then fails each time must not begin anew each time.
      if (online) { this.autoRetry.delete(id); this.noteFull(id, false); this.client.add(owner.client); void this.learnLocalWay(id, owner); }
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
        setOnline, detach, undefined, this.security, tunnel.request, tunnel, quietSignal => this.terminals.quiet(quietSignal),
        (question, since, stop) => this.terminals.terminalFirst(question, since, stop));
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
      this.changed();
    } catch { /* What is known stays; the next connection asks again. */ }
  }

  dispose() {
    this.closed = true;
    for (const stop of this.stops) stop();
    this.stopTabs?.();
    clearTimeout(this.tabTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.rosterWait?.timer);
    for (const attempt of this.pending.values()) attempt.controller.abort();
    for (const id of this.owners.keys()) this.detach(id);
    this.client.dispose(); this.terminals.dispose(); this.security.dispose();
    this.listeners.clear();
  }
}
