import { commandFailure, markNeverSent } from './command-failure';
import { workspaceGatewayOrigin } from '../../../bridge/src/workspace/browser-invitation';
import type { Command, CommandResponse } from '@/types';
import { UNRECOVERED_SUBSCRIBED_CONTEXT, type MessageClient, type MessageEvents, type MessageSubscription, type MessagePublishOptions } from './message-client';
import type { BridgeSecurityInfo, LocalEventPage, SecurityCommand, SecurityCommandResults } from '@security/protocol';
import { SecurityError } from '@security/crypto';
import { isEpochChangedReply, SecureEndpointRuntime } from './secure-endpoint-runtime';

export interface BrowserBootstrap extends BridgeSecurityInfo {
  version: 1; userId: string; hostname: string; localPort: number;
  /** Legacy structural compatibility; no authorization value. */
  localNonce?: string;
}
export interface LocalDevice { port: number; bridgeId: string; credential?: string; gatewayOrigin?: string }
export interface Pairing { id: string; code: string; pollToken: string; expiresAt: string }
export class LocalAccessError extends Error {
  constructor(message: string, readonly status: number, readonly code?: 'invalid_command') { super(message); }
}
export function localOrigin(port: string | number): string {
  if (!/^\d{1,5}$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error('Enter the local port.');
  return `http://127.0.0.1:${Number(port)}`;
}
export function browserBridgeOrigin(address: Pick<LocalDevice, 'port' | 'gatewayOrigin'>): string {
  return address.gatewayOrigin === undefined ? localOrigin(address.port) : workspaceGatewayOrigin(address.gatewayOrigin);
}
export async function localRequest<T>(address: number | Pick<LocalDevice, 'port' | 'gatewayOrigin'>, path: string, _credential?: string, body?: unknown, signal?: AbortSignal, timeoutMs = 40_000): Promise<T> {
  if (!path.startsWith('/api/security/')) throw new LocalAccessError('Upgrade required: plaintext browser commands are disabled.', 426);
  const target = typeof address === 'number' ? localOrigin(address) : browserBridgeOrigin(address);
  const response = await fetch(`${target}${path}`, { method: body === undefined ? 'GET' : 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    let code: 'invalid_command' | undefined;
    if (response.status === 400) try {
      const body: unknown = await response.json();
      if (body && typeof body === 'object' && !Array.isArray(body) && 'code' in body && body.code === 'invalid_command') code = 'invalid_command';
    } catch { /* A malformed rejection remains a transport failure. */ }
    throw new LocalAccessError('The encrypted request to this computer failed.', response.status, code);
  }
  return await response.json() as T;
}
export async function bootstrapLocal(device: LocalDevice, signal?: AbortSignal): Promise<BrowserBootstrap> {
  const info = await localRequest<BridgeSecurityInfo>(device, '/api/security/info', undefined, undefined, signal);
  if (info.protocolVersion !== 1 || !info.bridgeId || !info.ownerId || !info.relayUserId || info.endpoint?.kind !== 'bridge') throw new LocalAccessError('Upgrade ftown on this computer for encrypted access.', 426);
  if (device.bridgeId && device.bridgeId !== info.bridgeId) throw new LocalAccessError('A different computer is using this port. Verify a fresh invitation.', 401);
  return { ...info, version: 1, userId: info.relayUserId, hostname: info.bridgeId, localPort: device.port };
}
const SELECTED = 'ftown:local:port';
const key = (port: number) => `ftown:local:device:${port}`;
export function rememberDevice(device: LocalDevice, remember: boolean): void {
  localOrigin(device.port); forgetDevice(device.port);
  const storage = remember ? localStorage : sessionStorage;
  storage.setItem(key(device.port), JSON.stringify({ port: device.port, bridgeId: device.bridgeId })); storage.setItem(SELECTED, String(device.port));
}
export function readDevice(selectedPort?: number): LocalDevice | null {
  for (const storage of [sessionStorage, localStorage]) try {
    const port = selectedPort === undefined ? storage.getItem(SELECTED) : String(selectedPort);
    if (!port) continue; localOrigin(port);
    const data = JSON.parse(storage.getItem(key(Number(port))) ?? 'null') as LocalDevice | null;
    if (data?.port === Number(port) && typeof data.bridgeId === 'string' && data.bridgeId) return { port: data.port, bridgeId: data.bridgeId };
  } catch { /* Discovery metadata is optional and never grants authorization. */ }
  return null;
}
export function forgetDevice(port: number): void {
  for (const storage of [sessionStorage, localStorage]) { storage.removeItem(key(port)); if (storage.getItem(SELECTED) === String(port)) storage.removeItem(SELECTED); }
}

export class LocalSubscriptionEvents {
  private listeners = new Map<keyof MessageEvents, Set<(ctx: never) => void>>();
  on<E extends keyof MessageEvents>(event: E, listener: (ctx: MessageEvents[E]) => void): this {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener as (ctx: never) => void); this.listeners.set(event, set); return this;
  }
  off<E extends keyof MessageEvents>(event: E, listener: (ctx: MessageEvents[E]) => void): this {
    this.listeners.get(event)?.delete(listener as (ctx: never) => void); return this;
  }
  emit<E extends keyof MessageEvents>(event: E, data: MessageEvents[E]): void {
    for (const cb of this.listeners.get(event) ?? []) cb(data as never);
  }
  removeAllListeners(): void { this.listeners.clear(); }
}

class LocalSubscription extends LocalSubscriptionEvents implements MessageSubscription {
  state = 'unsubscribed';
  constructor(readonly channel: string, private owner: LocalBrowserClient) { super(); }
  subscribe(): void {
    if (this.state === 'subscribed') return;
    this.state = 'subscribed'; queueMicrotask(() => { if (this.state === 'subscribed') this.emit('subscribed', UNRECOVERED_SUBSCRIBED_CONTEXT); });
  }
  unsubscribe(): void { this.state = 'unsubscribed'; }
  presence() { return Promise.resolve(this.owner.presence()); }
  async publish(data: unknown, options?: MessagePublishOptions): Promise<void> {
    if (this.channel !== `commands:rpc#${this.owner.boot.userId}`) throw new Error('Local terminals require a direct connection.');
    const command = data as Command;
    let response: CommandResponse;
    try {
      response = await this.owner.command(command, options);
    } catch (error) {
      // Resolve the shared RPC immediately with an explicit failure, never retry
      // a mutation whose request might already have reached the controller.
      console.debug('Command failed', command.type, error);
      response = { requestId: command.requestId, success: false, ...commandFailure(error) };
    }
    this.owner.deliver(this.channel, { type: 'command_response', response });
  }
}

/** A workspace connection to one computer. `heardAt`: when something proven last came from this very computer, over any of its connections. */
export interface ComputerLink { readonly open: boolean; readonly heardAt: number }
/** Nothing at all from the computer for this long: it does not answer. */
const SILENT_MS = 30_000;
/** Only news are missing: the dashboard would show old states as if they were new. */
const NO_NEWS_MS = 90_000;
/** Until then an answer can still arrive on a slow line. The encryption drops it after 120 s. */
const NEWS_MS = 110_000;
const WATCH_MS = 1_000;

/** Encrypted local commands/events adapted to the shared dashboard hooks. */
export class LocalBrowserClient implements MessageClient {
  readonly commandTimeoutMs = 40_000;
  private subscriptions = new Map<string, LocalSubscription>();
  private abort = new AbortController();
  private cursor = 0;
  private online = false;
  private running = false;
  private handshake: Promise<void> | null = null;
  constructor(readonly device: LocalDevice, readonly boot: BrowserBootstrap,
    private status: (connected: boolean, error?: string) => void,
    private unauthorized: () => void,
    private bootstrapChanged?: () => void,
    readonly securityRuntime?: SecureEndpointRuntime,
    private sessionRequest?: (path: string, packet: unknown, signal?: AbortSignal) => Promise<unknown>,
    private link?: ComputerLink) {}
  get sessionSnapshotBridgeId(): string { return this.boot.bridgeId; }
  newSubscription(channel: string): LocalSubscription {
    if (this.subscriptions.has(channel)) throw new Error(`Duplicate subscription: ${channel}`);
    const sub = new LocalSubscription(channel, this); this.subscriptions.set(channel, sub); return sub;
  }
  getSubscription(channel: string): LocalSubscription | null { return this.subscriptions.get(channel) ?? null; }
  removeSubscription(sub: { subscribe(): void } | null): void { for (const [channel, existing] of this.subscriptions) if (existing === sub) this.subscriptions.delete(channel); }
  presence() { return { clients: this.online ? { [this.boot.bridgeId]: { connInfo: { bridgeId: this.boot.bridgeId, hostname: this.boot.hostname, connectedAt: '', localPort: this.device.port } } } : {} }; }
  deliver(channel: string, data: unknown): void {
    if (this.abort.signal.aborted || !channel.endsWith(`#${this.boot.userId}`)) return;
    const sub = this.subscriptions.get(channel);
    if (sub?.state === 'subscribed') sub.emit('publication', { data, info: { user: this.boot.userId } });
  }
  private transmit = (channel: string, path: string, options?: MessagePublishOptions) => async (packet: import('@security/protocol').SecureEnvelope | import('@security/protocol').EnrollmentPacket): Promise<void> => {
    this.admit(options);
    const remaining = (options?.deadline ?? Date.now() + this.commandTimeoutMs) - Date.now();
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(Math.max(1, remaining)), ...(options?.signal ? [options.signal] : [])]);
    const reply = this.sessionRequest ? await this.sessionRequest(path, packet, signal) : await localRequest<unknown>(this.device, path, undefined, packet, signal, options ? Math.max(1, remaining) : undefined);
    await this.securityRuntime!.receive(reply, channel);
  };
  private admit(options?: MessagePublishOptions): void {
    if (this.abort.signal.aborted || options?.signal?.aborted || (options?.deadline !== undefined && (!Number.isFinite(options.deadline) || Date.now() >= options.deadline))) {
      throw new SecurityError('expired', 'Encrypted request expired or was cancelled before publication');
    }
  }
  private ensureReady(): Promise<void> {
    if (!this.securityRuntime) return Promise.reject(new SecurityError('upgrade_required', 'Encrypted browser identity is required'));
    if (this.securityRuntime.state(this.boot.bridgeId).status === 'ready') return Promise.resolve();
    if (!this.handshake) this.handshake = this.securityRuntime.handshake(this.boot.bridgeId, `local-http:${this.boot.bridgeId}`,
      this.transmit(`local-http:${this.boot.bridgeId}`, '/api/security/envelope')).finally(() => { this.handshake = null; });
    return this.handshake;
  }
  async command(command: Command, options: MessagePublishOptions = { deadline: Date.now() + this.commandTimeoutMs }): Promise<CommandResponse> {
    const legacySummary = command.type === 'get_attention_summary' && 'bridgeId' in command.payload && command.payload.bridgeId === this.boot.bridgeId;
    const unsupportedSummary = (): CommandResponse => ({ requestId: command.requestId, success: false,
      error: 'Encrypted request rejected', data: { code: 'invalid_command' } });
    let sent = false;
    try {
      this.admit(options);
      await this.ensureReady();
      this.admit(options);
      sent = true;
      const channel = `local-http:${this.boot.bridgeId}`;
      const reply = await this.securityRuntime!.request(this.boot.bridgeId, channel,
        { kind: 'command', requestId: command.requestId, command: command.type, sessionId: 'sessionId' in command.payload ? String(command.payload.sessionId) : null },
        { ...command, payload: { ...command.payload, bridgeId: this.boot.bridgeId } }, this.transmit(channel, '/api/security/envelope', options),
        Math.max(1, (options.deadline ?? Date.now() + this.commandTimeoutMs) - Date.now()));
      if (reply && typeof reply === 'object' && !Array.isArray(reply) && reply.type === 'command_response' && reply.response) return reply.response as unknown as CommandResponse;
      if (legacySummary && reply && typeof reply === 'object' && !Array.isArray(reply) && reply.status === 400
        && reply.body && typeof reply.body === 'object' && !Array.isArray(reply.body) && reply.body.code === 'invalid_command') return unsupportedSummary();
      if (isEpochChangedReply(reply)) throw new SecurityError('epoch_changed', 'ftown restarted; refresh encrypted state before trying a new action');
      const refusal = reply && typeof reply === 'object' && !Array.isArray(reply) && reply.body && typeof reply.body === 'object' && !Array.isArray(reply.body) ? reply.body : null;
      if (refusal?.outcomeUnknown === true || refusal?.code === 'outcome_unknown') throw new SecurityError('outcome_unknown', 'The computer failed after it had begun');
      throw new SecurityError('permission_denied', 'Encrypted local command was rejected');
    } catch (error) {
      if (!sent) markNeverSent(error);
      if (legacySummary && error instanceof LocalAccessError && error.status === 400 && error.code === 'invalid_command') return unsupportedSummary();
      // The event poll owns connection health. A single rejected, cancelled or
      // timed-out command must not disconnect the bridge and replay dashboard reads.
      if (this.lostAuthority(error) || (error instanceof SecurityError && error.code === 'epoch_changed'
        && this.securityRuntime?.state(this.boot.bridgeId).status === 'offline')) {
        this.handleError(error);
      }
      throw error;
    }
  }
  executeSecurity = <C extends SecurityCommand>(command: C): Promise<SecurityCommandResults[C['type']]> => this.securityRuntime!.command(command, value => this.command(value as Command));
  private lostAuthority(error: unknown): boolean {
    return error instanceof SecurityError && ['endpoint_revoked', 'key_changed', 'approval_required'].includes(error.code);
  }
  private handleError(error: unknown): void {
    if (this.abort.signal.aborted) return;
    this.online = false; this.securityRuntime?.disconnected(this.boot.bridgeId); this.status(false, 'The encrypted connection to this computer is unavailable.');
    if (this.lostAuthority(error)) { this.close(); this.unauthorized(); }
  }
  start(): void { if (!this.running) { this.running = true; void this.poll(); } }
  /**
   * Says that the computer does not answer, without giving up the question: a second one would only wait behind the first answer.
   * Returns what ends the watch.
   */
  private watchNews(): () => void {
    const { link } = this;
    if (!link) return () => undefined;
    let since = Date.now(), last = since, silentFrom = since;
    const timer = setInterval(() => {
      const now = Date.now(), slept = now - last - WATCH_MS; last = now;
      if (slept > 4 * WATCH_MS) { since += slept; silentFrom = now; } // the page stood still, not the computer
      if (now - Math.max(silentFrom, link.heardAt) < SILENT_MS && now - since < NO_NEWS_MS) return;
      clearInterval(timer); this.online = false; this.status(false, 'This computer does not answer.');
    }, WATCH_MS);
    return () => clearInterval(timer);
  }
  private async poll(): Promise<void> {
    let askedAnew = false;
    while (!this.abort.signal.aborted) {
      let endWatch = () => {};
      try {
        await this.ensureReady();
        const recovered = !this.online; this.online = true;
        if (recovered) for (const sub of this.subscriptions.values()) if (sub.state === 'subscribed') sub.emit('subscribed', UNRECOVERED_SUBSCRIBED_CONTEXT);
        this.status(true);
        const channel = `local-events:${this.boot.bridgeId}`;
        endWatch = this.watchNews();
        const result = await this.securityRuntime!.request(this.boot.bridgeId, channel,
          { kind: 'http', requestId: crypto.randomUUID(), method: 'GET', path: `/api/browser/events?after=${this.cursor}` }, {},
          this.transmit(channel, '/api/security/events', this.link && { deadline: Date.now() + NEWS_MS }), this.link && NEWS_MS) as unknown as LocalEventPage;
        if (this.abort.signal.aborted) return;
        // A concurrent command may already have recovered the bridge while this old poll was in flight.
        if (isEpochChangedReply(result) && this.securityRuntime!.state(this.boot.bridgeId).status === 'ready') continue;
        if (!Array.isArray(result.events) || !Number.isSafeInteger(result.cursor)) throw new Error('Invalid local event page');
        askedAnew = false;
        this.cursor = result.cursor;
        for (const event of result.events) this.deliver(event.channel, event.data);
        if (result.reset) for (const sub of this.subscriptions.values()) if (sub.state === 'subscribed') sub.emit('subscribed', UNRECOVERED_SUBSCRIBED_CONTEXT);
      } catch (error) {
        // The connection it was asked on ended, or the page slept through the answer, and another connection stands: ask there. Once, until news arrive.
        if (this.link?.open && this.online && !this.lostAuthority(error) && !askedAnew) { askedAnew = true; continue; }
        askedAnew = false;
        this.handleError(error);
        if (this.abort.signal.aborted) return;
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); this.abort.signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, 2000); this.abort.signal.addEventListener('abort', done, { once: true });
        });
      } finally { endWatch(); }
    }
  }
  close(): void { this.abort.abort(); this.subscriptions.clear(); }
}
