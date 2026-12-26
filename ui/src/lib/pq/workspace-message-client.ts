import { isUpdating } from '@/lib/bridge-updating';
import type { SecurityCommand, SecurityCommandResults } from '@security/protocol';
import { SecurityError } from '@security/crypto';
import type { Command, CommandResponse } from '@/types';
import { LocalSubscriptionEvents, type LocalBrowserClient } from '../local-browser-client';
import type { MessageClient, MessagePublishOptions, MessageSubscription } from '../message-client';
import type { SecureEndpointRuntime } from '../secure-endpoint-runtime';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** What a session says to requests that were waiting when it ended (session-client.ts). */
const CLOSED = /^(?:Carrier|Session|TLS) closed$/;

class WorkspaceSubscription extends LocalSubscriptionEvents implements MessageSubscription {
  private listening = false;
  get state() { return !this.listening ? 'unsubscribed' : this.attached.size ? 'subscribed' : 'subscribing'; }
  private attached = new Map<LocalBrowserClient, MessageSubscription>();
  constructor(readonly channel: string, private owner: WorkspaceMessageClient) { super(); }

  subscribe() {
    if (this.listening) return;
    this.listening = true;
    this.owner.attach(this);
  }
  bind(child: LocalBrowserClient) {
    if (!this.listening || this.attached.has(child)) return;
    const bridgeId = child.boot.bridgeId;
    const sub = child.newSubscription(this.channel);
    this.attached.set(child, sub);
    sub.on('subscribed', ctx => this.emit('subscribed', { ...ctx, readyBridgeIds: [bridgeId] }));
    sub.on('publication', ctx => {
      const data = ctx.data;
      // RPC replies arrive through the matched request below, never the event poll.
      if (record(data) && (data.type === 'command_response' ||
        ('bridgeId' in data && data.bridgeId !== bridgeId) ||
        (data.type === 'session_update' && (!record(data.session) || data.session.bridgeId !== bridgeId)))) return;
      this.emit('publication', ctx);
    });
    sub.subscribe();
  }
  unbind(child: LocalBrowserClient) {
    const sub = this.attached.get(child);
    if (!sub) return;
    this.attached.delete(child);
    sub.removeAllListeners();
    sub.unsubscribe();
    child.removeSubscription(sub);
  }
  unsubscribe() {
    this.listening = false;
    for (const child of this.attached.keys()) this.unbind(child);
  }
  presence() { return Promise.resolve(this.owner.presence()); }
  async publish(data: unknown, options?: MessagePublishOptions) {
    if (this.channel !== `commands:rpc#${this.owner.securityRuntime.ownerId}` || this.state !== 'subscribed' ||
      !record(data) || typeof data.requestId !== 'string' || typeof data.type !== 'string' || !record(data.payload)) {
      throw new Error('Workspace RPC subscription and command required');
    }
    const targetBridgeId = data.payload.bridgeId;
    const command = data as unknown as Command;
    const broadcast = command.type === 'list_sessions' && !('bridgeId' in command.payload);
    const targets = [...this.attached.entries()].filter(([child]) => broadcast || targetBridgeId === child.boot.bridgeId);
    if (!targets.length) throw new Error('Select a connected workspace computer');
    await Promise.all(targets.map(async ([child, binding]) => {
      const bridgeId = child.boot.bridgeId;
      const requestId = broadcast ? crypto.randomUUID() : command.requestId;
      let response: CommandResponse;
      try {
        if (options?.delivery) options.delivery.phase = 'attempted';
        response = await child.command({ ...command, requestId, payload: { ...command.payload, bridgeId } }, options);
        if (response.requestId !== requestId) throw new Error('Workspace response request ID mismatch');
        const body = response.data;
        if (record(body) && (('bridgeId' in body && body.bridgeId !== bridgeId) ||
          (record(body.session) && body.session.bridgeId !== bridgeId))) throw new Error('Workspace response owner mismatch');
        // useBridgeRpc can retry bridge_starting. Reconnection only starts fresh reads. An updating computer is still connected.
        if (!response.success && record(body) && body.code === 'bridge_starting' && !isUpdating(body) && command.type !== 'list_sessions') {
          response = { ...response, data: { ...body, retryable: false } };
        }
        if (command.type === 'list_sessions' && response.success) {
          if (!record(body) || !Array.isArray(body.sessions) || body.sessions.some(row => !record(row) || row.bridgeId !== bridgeId)) {
            throw new Error('Invalid workspace session snapshot');
          }
          response = { ...response, data: { ...body, bridgeId } };
        }
      } catch (error) {
        response = error instanceof Error && CLOSED.test(error.message)
          ? { requestId, success: false, error: 'The connection to the computer was interrupted.', data: { code: 'connection_interrupted' } }
          : { requestId, success: false, error: error instanceof Error ? error.message : 'Workspace command failed',
          ...(error instanceof SecurityError ? { data: { code: error.code } } : {}) };
      }
      if (this.attached.get(child) !== binding) {
        if (!broadcast) throw new Error('Workspace connection changed. Delivery may be uncertain. Refresh before retrying.');
        return;
      }
      this.emit('publication', { data: { type: 'command_response', response: { ...response, requestId: command.requestId } }, info: { user: child.boot.userId } });
    }));
  }
}

export class WorkspaceMessageClient implements MessageClient {
  readonly commandTimeoutMs = 40_000;
  private children = new Map<string, LocalBrowserClient>();
  private subscriptions = new Map<string, WorkspaceSubscription>();
  private disposed = false;
  constructor(readonly securityRuntime: SecureEndpointRuntime) {}

  add(child: LocalBrowserClient) {
    const { bridgeId, userId, ownerId, endpoint, relayUserId } = child.boot;
    if (this.disposed || !bridgeId || bridgeId !== child.device.bridgeId || ownerId !== this.securityRuntime.ownerId ||
      userId !== ownerId || relayUserId !== ownerId || endpoint.ownerId !== ownerId || child.securityRuntime !== this.securityRuntime) throw new Error('Invalid workspace computer context');
    if (this.children.get(bridgeId) === child) return;
    this.remove(bridgeId);
    this.children.set(bridgeId, child);
    for (const sub of this.subscriptions.values()) {
      sub.bind(child);
      if (sub.state === 'subscribed' && sub.channel === `bridges:presence#${userId}`) {
        const info = child.presence().clients[bridgeId];
        if (info) sub.emit('join', { info: { ...info, client: bridgeId } });
      }
    }
  }
  remove(bridgeId: string) {
    const child = this.children.get(bridgeId);
    if (!child) return;
    this.children.delete(bridgeId);
    for (const sub of this.subscriptions.values()) {
      const subscribed = sub.state === 'subscribed';
      sub.unbind(child);
      if (subscribed && sub.channel === `bridges:presence#${child.boot.userId}`) sub.emit('leave', { info: { client: bridgeId } });
    }
  }
  presence() {
    return { clients: Object.fromEntries([...this.children.values()].flatMap(child => Object.entries(child.presence().clients))) };
  }
  attach(sub: WorkspaceSubscription) { for (const child of this.children.values()) sub.bind(child); }
  newSubscription(channel: string) {
    if (this.disposed || !channel.endsWith(`#${this.securityRuntime.ownerId}`) || this.subscriptions.has(channel)) throw new Error('Invalid workspace subscription');
    const sub = new WorkspaceSubscription(channel, this);
    this.subscriptions.set(channel, sub);
    return sub;
  }
  getSubscription(channel: string) { return this.subscriptions.get(channel) ?? null; }
  removeSubscription(sub: MessageSubscription | null) {
    for (const [channel, existing] of this.subscriptions) if (existing === sub) {
      existing.unsubscribe();
      this.subscriptions.delete(channel);
    }
  }
  executeSecurity = async <C extends SecurityCommand>(command: C): Promise<SecurityCommandResults[C['type']]> => {
    const child = this.children.get(command.bridgeId);
    if (!child) throw new Error('Workspace computer unavailable');
    return child.executeSecurity(command);
  };
  dispose() {
    this.disposed = true;
    for (const sub of this.subscriptions.values()) { sub.unsubscribe(); sub.removeAllListeners(); }
    this.subscriptions.clear();
    this.children.clear();
  }
}
