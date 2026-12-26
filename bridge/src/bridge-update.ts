import { randomUUID } from 'node:crypto';
import type { VerifiedPrincipal } from './security/protocol.js';
import type { BridgeUpdateAccepted, BridgeUpdateBlock, BridgeUpdateErrorCode, BridgeUpdateOperation, BridgeUpdateStatus } from './update-protocol.js';
import type { PreparedHandoff, PreparedRelease, RestartDescriptor, StableRelease, UpdateReceipt, UpdateReservation } from './update-runtime-contract.js';
import { FORWARDED, StillOpenError, UpdateAdmission, UpdateResponseTicket } from './update-admission.js';
import { NpmUnreachableError, supportsNode } from './update-release.js';
import { CLOSE_FOLDER } from './update-handoff.js';
import { UpdateNotBegun } from './way-back.js';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function compareVersions(a: string, b: string): number {
  if (!versionPattern.test(a) || !versionPattern.test(b)) throw new Error('Invalid version');
  const left = a.split('.').map(BigInt), right = b.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}
export class BridgeUpdateError extends Error {
  constructor(readonly code: BridgeUpdateErrorCode, message: string) { super(message); }
}
const failure = (code: BridgeUpdateErrorCode, message: string): BridgeUpdateError => new BridgeUpdateError(code, message);

/** What a dashboard waits for through this computer ends by itself after 20 s. */
const FORWARDS_MS = 25_000;
const CHANGES_MS = 15_000;
/** An automatic update that something passing stopped is tried again soon, once each per version; then every half hour as usual. */
const REPEATS_MS = [2, 5, 10].map(minutes => minutes * 60_000);

/** Sessions that would not survive a restart now. */
class BusyError extends Error {}
/**
 * For the person at the dashboard. The log has the reason itself. The way by hand is named only where it helps and does no harm:
 * it needs npm too, and `ftown restart` ends the sessions that would not survive it.
 */
function sentenceFor(error: unknown, version: string): string {
  const byHand = `If this happens again, run this on the selected computer: npx ftown@${version} setup, then ftown restart.`;
  if (error instanceof UpdateNotBegun) return error.message;
  if (error instanceof StillOpenError) return error.operations.has(FORWARDED)
    ? `Update not started: a dashboard was still waiting for another computer through this one. Try again in a moment. ${byHand}`
    : `Update not started: something on this computer was still being changed. Try again in a moment. ${byHand}`;
  if (error instanceof BusyError) return 'Update not started: a session was just starting or ending, or would not survive the restart. Try again in a moment.';
  if (error instanceof NpmUnreachableError) return 'Update not started: npm, where new versions come from, could not be reached. Check the network and try again.';
  return 'Update could not be started. The reason is in ~/.ftown/logs/bridge.log on that computer.';
}
const passing = (error: unknown): boolean => error instanceof StillOpenError || error instanceof BusyError || error instanceof NpmUnreachableError;

export interface BridgeUpdateDependencies {
  bridgeId: string;
  currentVersion: string;
  stagingRoot: string;
  resuming?: boolean;
  restart: RestartDescriptor;
  /** Null means supported; otherwise a stable, non-secret block reason. */
  support(): 'not_enabled' | 'unsupported_launch' | null;
  /** Finds out what `support` and `managed` answer from. */
  refreshSupport?(): Promise<void>;
  /** A service manager runs this bridge: updates are on, but only that manager can restart it. */
  managed?(): boolean;
  /** The command that restarts its service, when that is known. */
  restartCommand?(): string | null;
  /** Whether this version was tried here and did not get ready. */
  tried?(version: string): boolean;
  /** The command that corrects the setup here when the setup of `target` would refuse, or null. */
  setupRefusal(target: string): string | null;
  /** Whether others can change ~/.ftown. */
  folderOpen?(): boolean;
  /** Why sessions would not survive a restart now, for the log, or null. */
  busy(): Promise<string | null>;
  authorize(principal: VerifiedPrincipal, permission: 'read' | 'control'): Promise<void>;
  resolve(signal: AbortSignal): Promise<StableRelease>;
  prepare(release: StableRelease, operationId: string, signal: AbortSignal): Promise<PreparedRelease>;
  discard(prepared: PreparedRelease): Promise<void>;
  reserve(operationId: string): Promise<UpdateReservation>;
  prepareHandoff(prepared: PreparedRelease, restart: RestartDescriptor, signal: AbortSignal): Promise<PreparedHandoff>;
  readReceipt(): Promise<UpdateReceipt | null>;
  writeReceipt(receipt: UpdateReceipt): Promise<void>;
  shutdown(): Promise<void>;
  admission: UpdateAdmission;
  now?: () => number;
  /** Runs something later; the answer calls it off. */
  later?(ms: number, run: () => void): () => void;
  nodeVersion?: string;
}

/** Server-owned update state. The transport owns and signals the returned ticket. */
export class BridgeUpdateCoordinator {
  private operation: BridgeUpdateOperation | null = null;
  private initializing: Promise<void> | null = null;
  private latest: StableRelease | null = null;
  private checkedAt: number | null = null;
  private fetchPending: Promise<StableRelease | null> | null = null;
  private acceptance: Promise<BridgeUpdateAccepted> | null = null;
  private readonly now: () => number;
  private repeats: { version: string; made: number } | null = null;
  private callOff: (() => void) | null = null;
  private skipped = '';
  private unreachable = false;
  constructor(private readonly deps: BridgeUpdateDependencies) { this.now = deps.now ?? Date.now; }

  async initialize(): Promise<void> {
    if (!this.initializing) this.initializing = this.deps.readReceipt().then(async receipt => {
      if (receipt?.schema === 1 && receipt.bridgeId === this.deps.bridgeId) {
        this.operation = receipt.operation;
        // A normal start cannot pass the reservation guard while the helper lives.
        // An unfinished receipt here therefore belongs to an interrupted attempt.
        if (!this.deps.resuming && this.active()) await this.transition(this.operation, 'failed', 'Update was interrupted');
      }
    });
    return this.initializing;
  }
  private async latestRelease(refresh: boolean): Promise<StableRelease | null> {
    const elapsed = this.checkedAt === null ? Infinity : this.now() - this.checkedAt;
    if (elapsed < (refresh ? 30_000 : 30 * 60_000)) return this.latest;
    if (!this.fetchPending) this.fetchPending = this.deps.resolve(AbortSignal.timeout(15_000)).then(release => {
      if (!versionPattern.test(release.version)) throw new Error('Invalid release');
      this.unreachable = false;
      this.latest = release; this.checkedAt = this.now(); return release;
    }).catch(error => {
      if (!this.unreachable) console.warn(`[Bridge] Could not ask npm for a newer version: ${error instanceof Error ? error.message : String(error)}`);
      this.unreachable = true; this.latest = null; this.checkedAt = this.now(); return null; }).finally(() => { this.fetchPending = null; });
    return this.fetchPending;
  }
  private async refreshOutcome(): Promise<void> {
    // The helper writes the terminal outcome after the replacement starts.
    // Read it again so a long-lived coordinator observes that durable result.
    const receipt = await this.deps.readReceipt();
    if (receipt?.bridgeId === this.deps.bridgeId && this.operation?.id === receipt.operation.id &&
      this.operation.targetVersion === receipt.operation.targetVersion &&
      ['succeeded', 'failed'].includes(receipt.operation.phase)) this.operation = receipt.operation;
  }
  get inProgress(): boolean { return this.active() || this.deps.admission.isFrozen; }
  /** A newer version that only the service manager of this bridge can start. */
  get waiting(): string | null {
    return this.deps.managed?.() && this.deps.support() === 'unsupported_launch' && this.latest && compareVersions(this.latest.version, this.deps.currentVersion) > 0 ? this.latest.version : null;
  }
  /** A newer version that waits until others can no longer change ~/.ftown. */
  get blockedByFolder(): string | null {
    return !this.deps.support() && this.deps.folderOpen?.() && this.latest && compareVersions(this.latest.version, this.deps.currentVersion) > 0 ? this.latest.version : null;
  }
  /** The command without which an update to this version would be refused. */
  private correction(version: string): string | null { return this.deps.folderOpen?.() ? CLOSE_FOLDER : this.deps.setupRefusal(version); }
  private active(): boolean { return this.operation !== null && ['staging', 'prepared', 'restarting'].includes(this.operation.phase); }
  async snapshot(principal: VerifiedPrincipal, refresh = false): Promise<BridgeUpdateStatus> {
    await this.deps.authorize(principal, 'read');
    await this.initialize();
    await this.refreshOutcome();
    await this.deps.refreshSupport?.();
    const [latest, busy] = await Promise.all([this.latestRelease(refresh), this.deps.busy()]);
    let control = true;
    try { await this.deps.authorize(principal, 'control'); } catch { control = false; }
    const available = !!latest && compareVersions(latest.version, this.deps.currentVersion) > 0;
    const correct = !available ? null : this.deps.support() ? this.deps.setupRefusal(latest.version) : this.correction(latest.version);
    const blockedReason: BridgeUpdateBlock = !control ? 'permission_denied' : this.deps.support() ??
      (this.active() || this.deps.admission.isFrozen ? 'in_progress' : latest && !supportsNode(latest.nodeEngine, this.deps.nodeVersion ?? process.versions.node) ? 'node_incompatible' : correct ? 'setup_record' : busy ? 'busy' : !latest ? 'release_unavailable' : null);
    return { schema: 1, bridgeId: this.deps.bridgeId, currentVersion: this.deps.currentVersion,
      latestVersion: latest?.version ?? null, ...(latest ? { currentNodeVersion: this.deps.nodeVersion ?? process.versions.node, requiredNodeEngine: latest.nodeEngine } : {}), checkedAt: this.checkedAt === null ? null : new Date(this.checkedAt).toISOString(),
      availability: latest ? available ? 'available' : 'current' : 'unknown', canUpdate: available && blockedReason === null,
      blockedReason, ...(blockedReason === 'setup_record' && correct === CLOSE_FOLDER && { openFolder: true as const }), ...(blockedReason === 'unsupported_launch' && this.deps.managed?.() && { serviceManager: true as const, ...(this.deps.restartCommand?.() && { restartCommand: this.deps.restartCommand()! }) }), operation: this.operation && { ...this.operation }, manualCommand: correct ?? `npx ftown@${available ? latest.version : this.deps.currentVersion} setup` };
  }
  async request(principal: VerifiedPrincipal, targetVersion: string, operationId: string): Promise<{ accepted: BridgeUpdateAccepted; ticket: UpdateResponseTicket | null }> {
    if (!versionPattern.test(targetVersion) || !uuidPattern.test(operationId)) throw failure('invalid_update_request', 'Invalid update request');
    await this.deps.authorize(principal, 'control');
    await this.initialize();
    if (this.operation?.id === operationId) {
      if (this.operation.targetVersion !== targetVersion) throw failure('invalid_update_request', 'Operation ID already used');
      if (this.acceptance) await this.acceptance;
      return { accepted: { bridgeId: this.deps.bridgeId, operation: { ...this.operation } }, ticket: null };
    }
    if (this.active() || this.deps.admission.isFrozen) throw failure('update_in_progress', 'An update is already in progress');
    await this.deps.refreshSupport?.();
    const reason = this.deps.support();
    if (reason) throw failure('updates_disabled', 'Assisted updates are unavailable for this bridge');
    const now = new Date(this.now()).toISOString();
    this.stopRepeats();
    this.operation = { id: operationId, targetVersion, phase: 'staging', startedAt: now, updatedAt: now, error: null };
    const operation = this.operation;
    this.acceptance = (async () => {
      const release = await this.latestRelease(true);
      if (!release) throw failure('release_unavailable', 'Stable release is unavailable');
      if (!supportsNode(release.nodeEngine, this.deps.nodeVersion ?? process.versions.node)) throw failure('node_incompatible', 'This release requires a different Node version');
      const correct = this.correction(release.version);
      if (correct === CLOSE_FOLDER) throw failure('updates_disabled', `Other users of this computer can change ~/.ftown. Run: ${correct}`);
      if (correct) throw failure('updates_disabled', 'A newer version was set up on this computer; correct its setup first');
      if (await this.deps.busy()) throw failure('bridge_busy', 'Waiting for sessions to be safe to restart');
      if (release.version !== targetVersion || compareVersions(targetVersion, this.deps.currentVersion) <= 0)
        throw failure('update_target_changed', 'The selected release is no longer available');
      await this.deps.authorize(principal, 'control');
      await this.persist();
      return { bridgeId: this.deps.bridgeId, operation: { ...operation } };
    })();
    try {
      const accepted = await this.acceptance;
      const ticket = new UpdateResponseTicket(() => { void this.run(() => this.deps.authorize(principal, 'control'), operation); }, () => { void this.fail(operation, 'Update request was not delivered'); });
      return { accepted, ticket };
    } catch (error) {
      if (this.operation === operation) this.operation = null;
      throw error;
    } finally { this.acceptance = null; }
  }
  /** Asked again, because the download took its time. */
  private async assertReady(operation: BridgeUpdateOperation): Promise<void> {
    const support = this.deps.support(), correct = this.correction(operation.targetVersion);
    if (support) throw new Error(`updates are not possible any more: ${support}`);
    if (correct) throw new Error(`the setup has to be corrected first: ${correct}`);
    const busy = await this.deps.busy();
    if (busy) throw new BusyError(busy);
  }
  private async persist(): Promise<void> {
    if (this.operation) await this.deps.writeReceipt({ schema: 1, bridgeId: this.deps.bridgeId, operation: { ...this.operation } });
  }
  /** The dashboard drops the whole status when the text is longer than 500 characters. */
  private async transition(operation: BridgeUpdateOperation, phase: BridgeUpdateOperation['phase'], error: string | null = null): Promise<void> {
    if (this.operation !== operation) return;
    operation.phase = phase; operation.error = error && error.slice(0, 500); operation.updatedAt = new Date(this.now()).toISOString();
    await this.persist();
  }
  private async fail(operation: BridgeUpdateOperation, message: string): Promise<void> { await this.transition(operation, 'failed', message).catch(() => undefined); }
  async checkAutomaticUpdate(): Promise<void> {
    const unavailable = () => this.deps.support() !== null || this.active() || this.deps.admission.isFrozen;
    await this.deps.refreshSupport?.();
    // Nothing ends without a word: `waiting` tells of the version all the same.
    if (this.deps.support()) { if (this.deps.managed?.()) await this.latestRelease(true); return; }
    await this.initialize();
    await this.refreshOutcome();
    if (unavailable()) return;
    const release = await this.latestRelease(true);
    if (!release || compareVersions(release.version, this.deps.currentVersion) <= 0 ||
        !supportsNode(release.nodeEngine, this.deps.nodeVersion ?? process.versions.node)) return;
    const hindrance = this.deps.tried?.(release.version) ? 'it was tried before and did not get ready' : this.correction(release.version) ?? await this.deps.busy();
    if (hindrance) {
      if (this.skipped !== release.version + hindrance) console.log(`[Bridge] Update to ${release.version} waits: ${hindrance}`);
      this.skipped = release.version + hindrance;
      return;
    }
    if (unavailable()) return;
    this.stopRepeats();
    const now = new Date(this.now()).toISOString();
    const operation: BridgeUpdateOperation = { id: randomUUID(), targetVersion: release.version, phase: 'staging',
      startedAt: now, updatedAt: now, error: null };
    this.operation = operation;
    try {
      await this.persist();
      await this.run(async () => {
        if (this.deps.support()) throw new Error('Automatic updates unavailable');
      }, operation, true);
    } catch (error) {
      await this.fail(operation, 'Automatic update could not be started');
      throw error;
    }
  }
  /** Also for the end of the bridge. */
  stopRepeats(): void { this.callOff?.(); this.callOff = null; }
  private repeatSoon(version: string): void {
    if (this.repeats?.version !== version) this.repeats = { version, made: 0 };
    const ms = REPEATS_MS[this.repeats.made];
    if (ms === undefined || !this.deps.later) return;
    this.repeats.made++;
    this.callOff = this.deps.later(ms, () => {
      this.callOff = null;
      void this.checkAutomaticUpdate().catch(error => console.error('[Bridge] Automatic update check failed:', error));
    });
  }
  private async run(authorize: () => Promise<void>, operation: BridgeUpdateOperation, automatic = false): Promise<void> {
    const began = this.now();
    let helperStarted = false;
    let reservation: UpdateReservation | undefined;
    let prepared: PreparedRelease | undefined;
    let handoff: PreparedHandoff | undefined;
    let committed = false;
    let safeToReopen = true;
    try {
      await authorize();
      reservation = await this.deps.reserve(operation.id);
      const release = await this.deps.resolve(AbortSignal.timeout(15_000));
      if (!release || release.version !== operation.targetVersion || compareVersions(release.version, this.deps.currentVersion) <= 0) throw new Error('Release changed');
      prepared = await this.deps.prepare(release, operation.id, AbortSignal.timeout(300_000));
      // First only what waits through this computer, while everything else goes on; then all, which is usually a moment.
      this.deps.admission.holdForwards();
      await this.deps.admission.drain(FORWARDS_MS, FORWARDED);
      this.deps.admission.freeze();
      await this.deps.admission.drain(CHANGES_MS);
      await authorize();
      await this.assertReady(operation);
      helperStarted = true;
      handoff = await this.deps.prepareHandoff(prepared, this.deps.restart, AbortSignal.timeout(15_000));
      await this.transition(operation, 'prepared');
      await authorize();
      await this.assertReady(operation);
      await this.transition(operation, 'restarting');
      await authorize();
      await handoff.commit();
      // The helper is armed but remains cancellable while this process is alive.
      await authorize();
      committed = true;
      await this.deps.admission.finishDeferred(2_000).catch(() => undefined);
      await this.deps.shutdown();
    } catch (error) {
      console.warn(`[Bridge] Update to ${operation.targetVersion} ${committed ? 'did not end the old version' : 'not started'} after ${Math.round((this.now() - began) / 1000)} s: ${error instanceof Error ? error.message : String(error)}`);
      if (error && typeof error === 'object' && 'code' in error &&
        (error.code === 'handoff_uncertain' || error.code === 'update_process_uncertain')) {
        // Staging may fail before the ordinary freeze; an unproved child exit
        // can still mutate its stage and must keep every launch fenced.
        this.deps.admission.freeze();
        safeToReopen = false;
      }
      if (!committed && handoff) {
        try { await handoff.cancel(); } catch { safeToReopen = false; }
      }
      if (!committed && safeToReopen) {
        if (prepared) await this.deps.discard(prepared).catch(() => undefined);
        if (reservation) await reservation.release().catch(() => { safeToReopen = false; });
        if (safeToReopen) this.deps.admission.reopen();
      }
      if (!safeToReopen || committed) {
        await this.transition(operation, 'restarting', 'Update handoff outcome is uncertain').catch(() => undefined);
      } else {
        await this.fail(operation, sentenceFor(error, operation.targetVersion));
        if (automatic && !helperStarted && passing(error)) this.repeatSoon(operation.targetVersion);
      }
    }
  }
}
