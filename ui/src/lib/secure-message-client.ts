import { isUpdating } from "@/lib/bridge-updating";
import { DashboardEventPositions, startDashboardEvents } from "./dashboard-event-feed";
import type { Centrifuge, PublicationContext, StateContext, SubscribedContext, Subscription } from "centrifuge";
import type { ApplicationRoute, EndpointDirectory, SecureApplication, SecurityCommand, SecurityCommandResults } from "@security/protocol";
import { SecurityError } from "@security/crypto";
import { accountChannel, isDashboardEventChannel } from "@security/ledger/channels";
import { classifyCommand } from "@security/bridge/permissions";
import type { ApplicationJson } from "@security/protocol";
import { isPeerRoutedCommand, isRelayControlCommand, peerRouteChannel } from "@ftown/protocol/peer-routing";
import { RequestRouteError, startPeerRequest } from "@ftown/protocol/comms";
import { isSignalMessage } from "@ftown/protocol/direct-transport";
import { PREVIEW_MAX_WAIT_MS } from "@ftown/protocol/session-preview";
import { commandTimeoutMessage, type CommandDelivery, UNRECOVERED_SUBSCRIBED_CONTEXT, type MessageClient, type MessageEvents, type MessageSubscription, type MessagePublishOptions } from "./message-client";
import { applicationJson, SecureEndpointRuntime } from "./secure-endpoint-runtime";

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
/** Provider resume entries carry a native session ID and never establish an FTown session owner. */
function isNativeSessionSummary(value: unknown): boolean {
  return record(value) && value.id === undefined && value.bridgeId === undefined
    && typeof value.sessionId === "string" && typeof value.timestamp === "string" && typeof value.summary === "string";
}
type Listener = (context: never) => void;

class SecureSubscription implements MessageSubscription {
  private listeners = new Map<keyof MessageEvents, Set<Listener>>();
  private queue: Promise<void> = Promise.resolve();
  private streamEpoch = "";
  private receiving = (context: PublicationContext) => {
    // Capture the broker epoch before decryption yields. A reconnect can move
    // the raw subscription to another epoch while this packet is queued.
    const epoch = this.streamEpoch;
    if (Number.isSafeInteger(context.offset) && context.offset! >= 0 && epoch
      && (!this.latestStreamPosition || this.latestStreamPosition.epoch !== epoch || context.offset! > this.latestStreamPosition.offset)) {
      this.latestStreamPosition = { offset: context.offset!, epoch };
    }
    this.queue = this.queue.then(async () => {
      for (const value of await this.owner.securityRuntime.receive(context.data, this.channel)) {
        if (value.application.route.kind === "response" && record(value.application.data) && typeof value.application.data.status === "number" && value.application.data.status >= 400) {
          const body = record(value.application.data.body) ? value.application.data.body : {};
          value.application.data = applicationJson({ type: "command_response", response: { requestId: value.application.route.requestId, success: false,
            error: "Encrypted request rejected", data: { code: typeof body.code === "string" ? body.code : "permission_denied" } } });
        }
        if (!this.owner.observe(value.bridgeId, value.application, true)) continue;
        this.emit("publication", { data: value.application.data, info: { user: this.owner.userId },
          ...(context.offset === undefined ? {} : { offset: context.offset }), ...(epoch ? { epoch } : {}) });
      }
    }).catch(() => { /* Unauthenticated/plaintext packets never reach domain handlers. */ });
  };
  private latestStreamPosition: { offset: number; epoch: string } | null = null;
  private subscribed = (context: SubscribedContext) => {
    const position = context.streamPosition;
    if (position && Number.isSafeInteger(position.offset) && position.offset >= 0 && typeof position.epoch === "string" && position.epoch) {
      this.streamEpoch = position.epoch;
      this.latestStreamPosition = { offset: position.offset, epoch: position.epoch };
    }
    const subscribed: MessageEvents["subscribed"] = {
      recovered: context.recovered,
      positioned: context.positioned,
      wasRecovering: context.wasRecovering,
      ...(position ? { offset: position.offset, epoch: position.epoch } : {}),
    };
    // Domain consumers see the same order as the raw stream, even if a prior
    // publication is still being decrypted when recovery completes.
    this.queue = this.queue.then(() => { this.emit("subscribed", subscribed); }).catch(() => {});
  };
  private joined = (context: MessageEvents["join"]) => this.emit("join", context);
  private left = (context: MessageEvents["leave"]) => this.emit("leave", context);
  private localState = "unsubscribed";
  constructor(readonly channel: string, readonly raw: Subscription | null, private owner: SecureMessageClient) {
    raw?.on("publication", this.receiving);
    raw?.on("subscribed", this.subscribed);
    raw?.on("join", this.joined); raw?.on("leave", this.left);
  }
  get state(): string { return this.raw?.state ?? this.localState; }
  subscribe(): void {
    if (this.raw) { this.raw.subscribe(); return; }
    if (this.localState === "subscribed") return;
    this.localState = "subscribed";
    this.emit("subscribed", UNRECOVERED_SUBSCRIBED_CONTEXT);
    this.owner.flushRecentHooks(this.channel);
  }
  unsubscribe(): void { this.localState = "unsubscribed"; this.raw?.unsubscribe(); }
  publish(data: unknown, options?: MessagePublishOptions): Promise<unknown> { return this.owner.publish(this.channel, data, options); }
  presence() { return this.raw?.presence() ?? Promise.resolve({ clients: {} }); }
  streamPosition() { return this.latestStreamPosition ? { ...this.latestStreamPosition } : null; }
  on<E extends keyof MessageEvents>(event: E, listener: (ctx: MessageEvents[E]) => void): this {
    const listeners = this.listeners.get(event) ?? new Set<Listener>(); listeners.add(listener as Listener); this.listeners.set(event, listeners); return this;
  }
  off<E extends keyof MessageEvents>(event: E, listener: (ctx: MessageEvents[E]) => void): this { this.listeners.get(event)?.delete(listener as Listener); return this; }
  emit<E extends keyof MessageEvents>(event: E, value: MessageEvents[E]): void { for (const listener of this.listeners.get(event) ?? []) listener(value as never); }
  removeAllListeners(): void { this.listeners.clear(); }
  destroy(): void {
    this.listeners.clear(); this.raw?.off("publication", this.receiving); this.raw?.off("subscribed", this.subscribed);
    this.raw?.off("join", this.joined); this.raw?.off("leave", this.left);
  }
}

/**
 * Account mode: a computer the trusted ledger lists may not have applied the newest ledger yet (a just-enrolled browser is unknown to
 * it, and it cannot even answer an unknown endpoint), so a failed handshake is retried: after 0.5 s, 1 s, 2 s, 4 s, then every 5 s,
 * for 60 s in all; every ledger change and every reconnect starts a fresh window. After the window the computer stays offline
 * (needs attention). A revocation or key change is never retried.
 */
export interface ReadyRetryPolicy { delaysMs: number[]; everyMs: number; windowMs: number; helloTimeoutMs: number }
export const READY_RETRY: ReadyRetryPolicy = { delaysMs: [500, 1000, 2000, 4000], everyMs: 5000, windowMs: 60_000, helloTimeoutMs: 5000 };
const NEVER_RETRY = ["endpoint_revoked", "account_bridge_revoked", "account_device_revoked", "device_revoked", "key_changed", "wrong_context"];
interface ReadyRetry { started: number; attempts: number; timer: ReturnType<typeof setTimeout> | null; exhausted: boolean }

/**
 * Sends one dashboard command to a bridge over its direct channel, connecting first if needed. Resolves once the command has left,
 * with a handle on the answer, or null when the bridge cannot be reached directly. `timeoutMs` bounds the
 * wait for the answer.
 */
export type DirectCommandSender = (bridgeId: string, route: Extract<ApplicationRoute, { kind: "command" }>, data: unknown, timeoutMs: number, attachedOnly?: boolean, beforeSend?: () => void)
  => Promise<{ answer: Promise<ApplicationJson> } | null>;
/** Connection setup and terminal watch commands always use the relay: they are how a direct channel comes to exist. */
const RELAY_ONLY = new Set(["terminal_watch", "terminal_unwatch", "webrtc_offer", "webrtc_answer", "webrtc_ice", "webrtc_close"]);
/** How long to wait for a directly connected bridge to answer a read. */
export const DIRECT_READ_TIMEOUT_MS = 8_000;
/**
 * Which commands go to a bridge's direct channel: every dashboard command the bridge knows, except connection setup and the
 * security commands (pairing, devices, revocation), which stay on the relay with the rest of trust setup.
 */
export function isDirectCommand(command: string, payload: unknown): boolean {
  if (RELAY_ONLY.has(command) || command.startsWith("security_")) return false;
  try { classifyCommand(command, applicationJson(payload)); return true; } catch { return false; }
}
/** Only reads may try another path after an unconfirmed delivery. */
export function isDirectRead(command: string, payload: unknown): boolean {
  if (!isDirectCommand(command, payload)) return false;
  const operation = classifyCommand(command, applicationJson(payload));
  return operation.permission === "read" && !operation.mutating;
}

/**
 * How long a read asks its bridge to hold the answer (a preview status waiting for the file to change), or 0. The direct answer
 * is given that much longer to accommodate the requested wait.
 */
export function heldReadMs(command: string, payload: unknown): number {
  const wait = command === "session_preview_status" && record(payload) ? payload.waitMs : 0;
  return typeof wait === "number" && Number.isInteger(wait) && wait > 0 && wait <= PREVIEW_MAX_WAIT_MS ? wait : 0;
}

/** The computer in between refused to pass a packet on, because it is about to restart for its update. */
class GatewayUpdatingError extends Error {}

/** The raw broker is private to this adapter, including signaling and terminal I/O. */
export class SecureMessageClient implements MessageClient {
  bridgePresence?: import("./bridge-presence").BridgePresence;
  readonly commandTimeoutMs = 40_000;
  private subscriptions = new Map<string, SecureSubscription>();
  private sessionOwners = new Map<string, string>();
  private handshakes = new Map<string, Promise<void>>();
  private outbound = new Map<string, Promise<unknown>>();
  private abort = new AbortController();
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  private expectations = new Map<string, { bridgeIds: Set<string>; command: string; expiresAt: number }>();
  private generation = 0;
  private closed = false;
  private recovering = new Map<string, object>();
  private stopTrustObserver: () => void;
  private stopLedgerObserver: (() => void) | undefined;
  private retries = new Map<string, ReadyRetry>();
  private readonly retry: ReadyRetryPolicy;
  private direct: DirectCommandSender | null = null;
  /** Dashboard commands go to a bridge over this sender (its direct channel); a gateway may carry them if the owner is unreachable. */
  private onGatewayAvailable?: (target: string) => void;
  setDirectCommands(sender: DirectCommandSender | null, onGatewayAvailable?: (target: string) => void): void {
    this.direct = sender;
    this.onGatewayAvailable = onGatewayAvailable;
  }
  private directCommandBridges = new Set<string>();
  setDirectCommandBridges(ids: readonly string[]): void {
    const previous = this.directCommandBridges;
    this.directCommandBridges = new Set(ids);
    if (this.securityRuntime.accountManaged && this.raw.state !== "connected") {
      for (const id of previous) if (!this.directCommandBridges.has(id) && this.securityRuntime.state(id).status === "ready") {
        this.securityRuntime.disconnected(id);
      }
    }
  }
  private peerRoutes = new Map<string, string>();
  hasPeerRoute(bridgeId: string): boolean { return this.peerRoutes.has(bridgeId); }
  setPeerRoutes(routes: ReadonlyMap<string, string>): void {
    const next = new Map<string, string>();
    for (const [target, gateway] of routes) {
      if (target === gateway || !this.securityRuntime.bridge(target) || !this.securityRuntime.bridge(gateway)) continue;
      next.set(target, gateway);
    }
    const previous = this.peerRoutes;
    this.peerRoutes = next;
    for (const [target, gateway] of next) if (previous.get(target) !== gateway) this.onGatewayAvailable?.(target);
  }
  /** Both gateway operations require an existing direct channel. No signaling or relay fallback here. */
  private async gatewayCommand(gateway: string, command: "get_peer_routes" | "forward_peer_packet", payload: Record<string, unknown>, timeoutMs: number, beforeSend?: () => void) {
    this.securityRuntime.assertCanSend(gateway);
    const requestId = crypto.randomUUID();
    const handle = await this.direct?.(gateway, { kind: "command", command, sessionId: null, requestId },
      { type: command, payload: { ...payload, bridgeId: gateway }, requestId }, timeoutMs, true, beforeSend);
    if (!handle) throw new Error("No direct command connection to gateway");
    return { answer: handle.answer.then(reply => {
      if (!record(reply) || reply.type !== "command_response" || !record(reply.response) ||
          reply.response.requestId !== requestId || reply.response.success !== true) {
        if (record(reply) && record(reply.response) && isUpdating(reply.response.data)) throw new GatewayUpdatingError();
        throw new Error("Gateway did not confirm forwarding");
      }
      return reply.response.data;
    }) };
  }
  async readPeerRoutes(gateway: string): Promise<unknown> {
    return (await this.gatewayCommand(gateway, "get_peer_routes", {}, DIRECT_READ_TIMEOUT_MS)).answer;
  }
  /** The gateway only sees the destination and ciphertext. Only a response opened as the destination can complete a command. */
  private async peerCommand(target: string, gateway: string, route: Extract<ApplicationRoute, { kind: "command" }>,
    data: unknown, timeoutMs: number, admit: () => void, beforeSend: () => void) {
    const channel = peerRouteChannel(gateway, target);
    const deadline = Date.now() + timeoutMs;
    const checkRoute = () => {
      admit();
      if (this.peerRoutes.get(target) !== gateway || Date.now() >= deadline) throw new Error("Peer route expired");
      this.securityRuntime.assertCanSend(target);
    };
    const exchange = (packet: unknown, check: () => void) => {
      checkRoute();
      return this.gatewayCommand(gateway, "forward_peer_packet", { targetBridgeId: target, packet }, deadline - Date.now(),
        () => { checkRoute(); check(); });
    };
    const receive = async (outerData: unknown, purpose: "welcome" | "application") => {
      if (!record(outerData) || !record(outerData.packet) || outerData.packet.bridgeId !== target ||
          outerData.packet.purpose !== purpose) throw new Error("Missing destination reply");
      return this.securityRuntime.receive(outerData.packet, channel);
    };
    const handshake = async () => {
      admit();
      await this.securityRuntime.handshake(target, channel, async packet => {
        const handle = await exchange(packet, admit);
        await receive(await handle.answer, "welcome");
      }, Math.max(1, Math.min(deadline - Date.now(), DIRECT_READ_TIMEOUT_MS)));
    };
    const forward = async (id: string) => {
      if (!record(data)) throw new Error("Invalid command");
      const packet = await this.securityRuntime.sealApplication(target, channel, { type: "application", route: { ...route, requestId: id },
        data: applicationJson({ ...data, requestId: id }), mcp: null });
      const handle = await exchange(packet, beforeSend);
      return { answer: handle.answer.then(async outerData => {
        const messages = await receive(outerData, "application");
        const reply = messages.find(({ bridgeId, application }) => bridgeId === target &&
          application.route.kind === "response" && application.route.requestId === id);
        if (!reply) throw new Error("Destination did not confirm delivery");
        const value = reply.application.data;
        if (!record(value) || value.type !== "command_response") return value;
        if (!record(value.response) || value.response.requestId !== id) throw new Error("Invalid destination response");
        return applicationJson({ ...value, response: { ...value.response, requestId: route.requestId } });
      }, (error: unknown) => {
        if (error instanceof GatewayUpdatingError || (error instanceof Error && error.name === "DirectUnsentError")) throw error;
        // The gateway already accepted the packet. A later transport failure cannot prove whether the owner executed it.
        throw new Error("Destination did not confirm delivery");
      }) };
    };
    if (this.securityRuntime.state(target).status !== "ready") await handshake();
    const first = await forward(route.requestId);
    return { answer: first.answer.then(async value => {
      // An authenticated pre-dispatch refusal after a restart permits exactly one retry with a fresh epoch and replay ID.
      if (!record(value) || value.status !== 403 || !record(value.body) ||
          value.body.code !== "epoch_changed" || value.body.outcomeUnknown !== false || Date.now() >= deadline) return value;
      await handshake();
      return (await forward(crypto.randomUUID())).answer;
    }) };
  }
  /** Hands an answer that arrived on a direct channel to the commands subscribers, under the caller's request id. */
  private deliverDirect(bridgeId: string, requestId: string, response: Record<string, unknown>): boolean {
    const application: SecureApplication = { type: "application", route: { kind: "response", requestId },
      data: applicationJson({ type: "command_response", response: { ...response, requestId } }), mcp: null };
    if (this.closed || !this.observe(bridgeId, application)) return false;
    this.getSubscription(accountChannel("commands:rpc", this.userId))?.emit("publication", { data: application.data, info: { user: this.userId } });
    return true;
  }
  private async routeCommand(bridgeId: string, route: Extract<ApplicationRoute, { kind: "command" }>, data: Record<string, unknown>,
    deadline: number, admit: () => void, beforeSend: () => void, broker?: () => Promise<void>): Promise<void> {
    const payload = record(data.payload) ? data.payload : data;
    const readOnly = isDirectRead(route.command, payload);
    const timeout = readOnly ? DIRECT_READ_TIMEOUT_MS + heldReadMs(route.command, payload) : this.commandTimeoutMs;
    const direct = this.direct;
    const canForward = isPeerRoutedCommand(route.command);
    let gatewayUpdating = false;
    const send = async (path: "attached" | "gateway" | "owner", remaining: number) => {
      if (!direct) return null;
      const gateway = path === "gateway" ? this.peerRoutes.get(bridgeId) : undefined;
      if (path === "gateway" && !gateway) return null;
      const id = crypto.randomUUID(); // A fresh replay ID per attempt. The subscriber keeps its original ID.
      let attempted = false;
      const seen = (error: unknown) => { if (error instanceof GatewayUpdatingError) gatewayUpdating = true; };
      let handle: Awaited<ReturnType<DirectCommandSender>>;
      try {
        const mark = () => { beforeSend(); attempted = true; };
        const request = { ...route, requestId: id };
        const body = { ...data, requestId: id };
        const ms = Math.min(remaining, timeout);
        handle = gateway
          ? await this.peerCommand(bridgeId, gateway, request, body, ms, admit, mark)
          : await direct(bridgeId, request, body, ms, path === "attached", mark);
      } catch (error) {
        seen(error);
        if (!attempted && error instanceof SecurityError && !error.retryable) throw error;
        throw new RequestRouteError(attempted ? "unconfirmed" : "unsent", "The connection to the computer was lost before it answered.");
      }
      if (!handle) {
        if (attempted) throw new RequestRouteError("unconfirmed", "The computer did not confirm this action.");
        return null;
      }
      return { answer: handle.answer.then(reply => {
        if (record(reply) && reply.type === "command_response" && record(reply.response) && reply.response.requestId === id
            && this.deliverDirect(bridgeId, route.requestId, reply.response)) return;
        const body = record(reply) && record(reply.body) ? reply.body : {};
        if (record(reply) && reply.status === 403 && body.outcomeUnknown !== true && typeof body.code === "string") {
          this.deliverDirect(bridgeId, route.requestId, { success: false, error: "Encrypted request rejected", data: { code: body.code } });
          return;
        }
        throw new RequestRouteError("unconfirmed", "The computer did not confirm this action.");
      }, (error: unknown) => {
        seen(error);
        const unsent = error instanceof Error && error.name === "DirectUnsentError";
        throw new RequestRouteError(unsent ? "unsent" : "unconfirmed", "The connection to the computer was lost before it answered.");
      }) };
    };

    const routes: Array<(remaining: number) => Promise<{ answer: Promise<void> } | null>> = [];
    const hasGateway = canForward && this.peerRoutes.has(bridgeId);
    if (direct) {
      routes.push(remaining => send(hasGateway ? "attached" : "owner", remaining));
      // Look up the gateway when the attempt starts. Its reachability may change while the owner connects.
      if (canForward) routes.push(remaining => send("gateway", remaining));
      if (hasGateway) routes.push(remaining => send("owner", remaining));
    }
    if (broker) routes.push(async () => {
      await broker(); // Broker replies arrive separately on the authenticated command subscription.
      return { answer: Promise.resolve() };
    });

    const reportRouteFailure = (error: RequestRouteError) => {
      const unknown = !readOnly && error.delivery === "unconfirmed";
      // Only the destination can prove that a change has not run. A read, or what never left this page, may simply be sent again.
      if (gatewayUpdating && !unknown) {
        this.deliverDirect(bridgeId, route.requestId, { success: false, error: "Bridge is starting", data: { code: "bridge_starting", retryable: true, reason: "updating" } });
        return;
      }
      this.deliverDirect(bridgeId, route.requestId, {
        success: false,
        error: unknown ? (gatewayUpdating ? "The computer that connects this one is updating ftown." : error.message) + " Delivery may be uncertain; refresh before retrying." : "No data connection to the computer. Reconnect a direct link and try again.",
        data: { code: unknown ? "outcome_unknown" : "no_data_connection" },
      });
    };
    try {
      const handle = await startPeerRequest({ readOnly, remainingMs: () => { admit(); return deadline - Date.now(); }, routes });
      // Publish releases the per-owner send queue after acceptance. The eventual reply settles the original request.
      void handle.answer.catch(error => {
        if (error instanceof RequestRouteError) reportRouteFailure(error);
        else if (!this.closed) this.deliverDirect(bridgeId, route.requestId, { success: false,
          error: error instanceof Error ? error.message : "Request failed", data: { code: error instanceof SecurityError ? error.code : "request_failed" } });
      });
    } catch (error) {
      if (!(error instanceof RequestRouteError)) throw error;
      reportRouteFailure(error);
    }
  }
  private readonly eventPositions: DashboardEventPositions;
  constructor(private raw: Centrifuge, readonly userId: string, readonly securityRuntime: SecureEndpointRuntime, options: { retry?: ReadyRetryPolicy } = {}) {
    this.eventPositions = new DashboardEventPositions(securityRuntime.ownerId);
    this.retry = options.retry ?? READY_RETRY;
    const commands = this.newSubscription(accountChannel("commands:rpc", userId));
    commands.subscribe();
    raw.on("connected", this.connected);
    raw.on("disconnected", this.disconnected);
    raw.on("state", this.onRelayState);
    this.stopTrustObserver = securityRuntime.onChange(() => {
      if (this.closed) return;
      const becameReady = this.noteReadyBridges();
      if (this.raw.state !== "connected") {
        // A bridge can become ready over its direct channel while the relay is down. The dashboard loads its data on the command
        // channel's "subscribed" signal, which the relay cannot send then, so it is raised here.
        if (becameReady.length) this.signalReady(becameReady);
        return;
      }
      for (const pin of securityRuntime.pinnedBridges()) if (securityRuntime.state(pin.bridgeId).status === "offline" && !this.retries.has(pin.bridgeId) && !this.peerRoutes.has(pin.bridgeId)) {
        this.recoverBridge(pin.bridgeId);
      }
    });
    // Account mode: a ledger change may be exactly what a waiting computer needed; re-evaluate now with a fresh window.
    this.stopLedgerObserver = securityRuntime.onLedgerChange?.(() => {
      if (this.closed || this.raw.state !== "connected") return;
      for (const pin of securityRuntime.pinnedBridges()) {
        if (securityRuntime.state(pin.bridgeId).status === "ready") continue;
        this.resetRetry(pin.bridgeId);
        this.recoverBridge(pin.bridgeId);
      }
    });
  }
  private resetRetry(bridgeId?: string): void {
    for (const [id, entry] of this.retries) if (bridgeId === undefined || id === bridgeId) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      this.retries.delete(id);
    }
  }
  /** Account mode: schedules the next handshake for a still-trusted computer after a transient failure (see READY_RETRY). */
  private retryLater(bridgeId: string, error: unknown): void {
    if (this.closed || !this.securityRuntime.accountManaged) return;
    const code = record(error) && typeof error.code === "string" ? error.code : error instanceof Error ? error.message : "";
    if (NEVER_RETRY.includes(code) || !this.securityRuntime.bridge(bridgeId)) { this.resetRetry(bridgeId); return; }
    if (this.raw.state !== "connected") return; // The next connection retries owners that still need a handshake.
    const now = Date.now();
    const entry = this.retries.get(bridgeId) ?? { started: now, attempts: 0, timer: null, exhausted: false };
    this.retries.set(bridgeId, entry);
    if (entry.timer !== null || entry.exhausted) return;
    const left = entry.started + this.retry.windowMs - now;
    if (left <= 0) { entry.exhausted = true; return; }
    const delay = Math.min(entry.attempts < this.retry.delaysMs.length ? this.retry.delaysMs[entry.attempts] : this.retry.everyMs, left);
    entry.attempts++;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.closed || this.retries.get(bridgeId) !== entry || this.raw.state !== "connected") return;
      this.recoverBridge(bridgeId);
    }, delay);
  }
  private connected = () => {
    this.resetRetry();
    for (const { bridgeId } of this.securityRuntime.pinnedBridges()) {
      // Local and WebRTC peers have already exchanged a signed hello with this owner.
      if (this.securityRuntime.accountManaged && this.directCommandBridges.has(bridgeId) && this.securityRuntime.state(bridgeId).status === "ready") continue;
      void this.ensureReady(bridgeId, true).catch(() => {});
    }
    void fetch("/api/security/endpoints", { credentials: "include", cache: "no-store", signal: this.abort.signal })
      .then(async response => {
        if (!response.ok) return;
        const directory = await response.json() as EndpointDirectory;
        if (directory.ownerId !== this.securityRuntime.ownerId) return;
        for (const entry of directory.endpoints) if (entry.bridgeId && entry.endpoint.kind === "bridge") this.securityRuntime.discover(entry.bridgeId, entry.endpoint);
      }).catch(() => {});
  };
  private onRelayState = ({ oldState, newState }: StateContext) => {
    // Centrifuge enters connecting immediately when an established socket drops.
    if (this.securityRuntime.accountManaged && oldState === "connected" && newState === "connecting") this.disconnected();
  };
  private disconnected = () => {
    this.generation++;
    this.handshakes.clear();
    this.recovering.clear();
    if (!this.securityRuntime.accountManaged) { this.securityRuntime.disconnected(); return; }
    for (const { bridgeId } of this.securityRuntime.pinnedBridges()) {
      if (!this.directCommandBridges.has(bridgeId)) this.securityRuntime.disconnected(bridgeId);
    }
  };
  // Session rows and their React subscriptions can be installed one render after their first hook.
  private recentHooks: { channel: string; data: ApplicationJson; bridgeId: string; epoch: string; at: number; sequence: number }[] = [];
  private resumeCursor(owner: string, epoch: string, cursor: number): number {
    const cutoff = Date.now() - 15_000;
    for (const hook of this.recentHooks) {
      if (hook.bridgeId === owner && hook.epoch === epoch && hook.at >= cutoff) cursor = Math.min(cursor, hook.sequence - 1);
    }
    return cursor;
  }
  flushRecentHooks(channel: string): void {
    if (!channel.startsWith("events:") || !this.recentHooks.length) return;
    const sub = this.getSubscription(channel);
    const owner = this.sessionOwners.get(channel.slice(7, channel.indexOf("#")));
    const position = owner && this.eventPositions.get(owner);
    const epoch = position && position.epoch;
    if (owner) {
      try { this.securityRuntime.assertCanSend(owner); }
      catch { this.recentHooks = this.recentHooks.filter(hook => hook.bridgeId !== owner); return; }
    }
    const cutoff = Date.now() - 15_000;
    const count = this.recentHooks.length;
    this.recentHooks = this.recentHooks.filter(hook => {
      if (hook.at < cutoff) return false;
      if (hook.channel !== channel || !epoch || sub?.state !== "subscribed") return true;
      if (hook.bridgeId === owner && hook.epoch === epoch) sub.emit("publication", { data: hook.data, info: { user: this.userId } });
      return false;
    });
    if (owner && position && count !== this.recentHooks.length) {
      this.eventPositions.save(owner, position, this.resumeCursor(owner, position.epoch, position.cursor));
    }
  }

  dashboardEvents(): () => void {
    return startDashboardEvents(this.userId, this.eventPositions, () => {
      for (const sub of this.subscriptions.values()) {
        if (sub.state === "subscribed" && isDashboardEventChannel(sub.channel, this.userId)) {
          return new Set([...this.directCommandBridges, ...this.peerRoutes.keys()]);
        }
      }
      return new Set();
    },
      (bridgeId, after, epoch) => this.request({ type: "get_dashboard_events", requestId: crypto.randomUUID(), payload: { bridgeId, after, epoch } }),
      (id, channel, data, epoch, sequence) => {
        const sub = this.getSubscription(channel);
        if (channel.startsWith("events:")) {
          const owner = this.sessionOwners.get(channel.slice(7, channel.indexOf("#")));
          if (owner && owner !== id) return;
          if (!owner || sub?.state !== "subscribed") {
            this.recentHooks.push({ bridgeId: id, channel, data, epoch, sequence, at: Date.now() });
            if (this.recentHooks.length > 64) this.recentHooks.shift();
            return;
          }
        }
        if (sub?.state !== "subscribed") return;
        if (this.observe(id, { type: "application", route: { kind: "publication" }, data, mcp: null })) {
          sub.emit("publication", { data, info: { user: this.userId } });
        }
      },
      id => {
        this.signalReady([id]);
        for (const sub of this.subscriptions.values()) {
          if (sub.state !== "subscribed" || !isDashboardEventChannel(sub.channel, this.userId)) continue;
          if (sub.channel.startsWith("events:") && this.sessionOwners.get(sub.channel.slice(7, sub.channel.indexOf("#"))) !== id) continue;
          sub.emit("subscribed", { ...UNRECOVERED_SUBSCRIBED_CONTEXT, readyBridgeIds: [id] });
        }
      }, (owner, epoch, cursor) => this.resumeCursor(owner, epoch, cursor));
  }
  newSubscription(channel: string, options?: { since?: { offset: number; epoch: string }; recoverable?: boolean; positioned?: boolean }): SecureSubscription {
    if (this.subscriptions.has(channel)) throw new Error(`Duplicate subscription: ${channel}`);
    const directFeed = this.securityRuntime.accountManaged && isDashboardEventChannel(channel, this.userId);
    const raw = directFeed ? null : this.raw.getSubscription(channel) ?? this.raw.newSubscription(channel, options);
    const sub = new SecureSubscription(channel, raw, this); this.subscriptions.set(channel, sub); return sub;
  }
  getSubscription(channel: string): SecureSubscription | null { return this.subscriptions.get(channel) ?? null; }
  removeSubscription(sub: MessageSubscription | null): void {
    for (const [channel, existing] of this.subscriptions) if (existing === sub) {
      existing.destroy(); if (existing.raw) this.raw.removeSubscription(existing.raw); this.subscriptions.delete(channel);
    }
  }
  async ensureReady(bridgeId: string, force = false): Promise<void> {
    if (!force && this.securityRuntime.state(bridgeId).status === "ready") return;
    let pending = this.handshakes.get(bridgeId);
    if (!pending) {
      const generation = this.generation;
      const commands = accountChannel("commands:rpc", this.userId);
      pending = this.securityRuntime.handshake(bridgeId, commands, async packet => {
        if (this.closed || generation !== this.generation) throw new SecurityError("bridge_offline", "Encrypted connection changed");
        this.securityRuntime.assertCanSend(bridgeId);
        await this.raw.publish(commands, packet);
      }, this.securityRuntime.accountManaged ? this.retry.helloTimeoutMs : undefined).then(() => {
        if (generation !== this.generation) throw new SecurityError("bridge_offline", "Connection changed during handshake");
        this.resetRetry(bridgeId);
      }, (error: unknown) => { this.retryLater(bridgeId, error); throw error; }).finally(() => { if (this.handshakes.get(bridgeId) === pending) this.handshakes.delete(bridgeId); });
      this.handshakes.set(bridgeId, pending);
    }
    return pending;
  }
  private targets(value: unknown, channel: string): string[] {
    if (!record(value)) throw new SecurityError("invalid_envelope", "Invalid application command");
    const payload = record(value.payload) ? value.payload : value;
    const explicit = typeof payload.bridgeId === "string" ? payload.bridgeId : typeof value.bridgeId === "string" ? value.bridgeId : null;
    if (explicit) return [explicit];
    const terminal = /^(?:terminal|terminal-input|events|stream):([^#]+)#/.exec(channel);
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : terminal?.[1];
    if (sessionId) {
      const bridgeId = this.sessionOwners.get(sessionId);
      if (!bridgeId) throw new SecurityError("approval_required", "Refresh the authoritative session list before targeting this session");
      return [bridgeId];
    }
    if (value.type === "list_sessions") return this.securityRuntime.pinnedBridges().filter(pin => !["revoked", "key_changed"].includes(this.securityRuntime.state(pin.bridgeId).status)).map(pin => pin.bridgeId);
    throw new SecurityError("wrong_context", "Select an approved computer before issuing this command");
  }
  publish(channel: string, input: unknown, options: MessagePublishOptions = {}): Promise<unknown> {
    try {
      if (options.delivery) options.delivery.phase = "queued";
      const value = applicationJson(input);
      const targets = this.targets(value, channel);
      if (!targets.length) throw new SecurityError("approval_required", "No approved computer is available");
      // Relay reconnection invalidates queued relay work, while established direct links have a separate lifetime.
      const relayBound = !this.securityRuntime.accountManaged || (record(value) && typeof value.type === "string" && isRelayControlCommand(value.type));
      const generation = this.generation;
      const deadline = Math.min(options.deadline ?? Date.now() + this.commandTimeoutMs, Date.now() + this.commandTimeoutMs);
      const admit = () => {
        if (this.closed || (relayBound && generation !== this.generation) || options.signal?.aborted || !Number.isFinite(deadline) || Date.now() >= deadline) {
          throw new SecurityError("expired", "Encrypted request expired or was cancelled before publication");
        }
      };
      const beforeSend = () => {
        admit();
        if (options.delivery) options.delivery.phase = "attempted";
      };
      admit();
      for (const [id, expected] of this.expectations) if (expected.expiresAt <= Date.now()) this.expectations.delete(id);
      if (record(value) && typeof value.requestId === "string" && typeof value.type === "string") {
        this.expectations.set(value.requestId, { bridgeIds: new Set(targets), command: value.type, expiresAt: deadline });
      }
      return Promise.all(targets.map(bridgeId => {
        // Connection setup has its own queue: a command waiting for the direct channel must never hold up the offer that opens it.
        const setup = record(value) && typeof value.type === "string" && RELAY_ONLY.has(value.type);
        const lane = setup ? ":setup" : record(value) && value.type === "get_dashboard_events" ? ":events" : "";
        const key = `${bridgeId}:${channel}${lane}`;
        const before = this.outbound.get(key) ?? Promise.resolve();
        const next = before.catch(() => {}).then(async () => {
        admit();
        const packet = record(value) ? value : {};
        const payload = record(packet.payload) ? packet.payload : packet;
        const terminal = channel.startsWith("terminal-input:");
        const route: ApplicationRoute = terminal
          ? { kind: "terminal", sessionId: /:([^#]+)#/.exec(channel)?.[1] ?? "", frameType: String(packet.type ?? ""), pairId: null }
          : { kind: "command", requestId: typeof packet.requestId === "string" ? packet.requestId : crypto.randomUUID(), command: String(packet.type ?? ""), sessionId: typeof payload.sessionId === "string" ? payload.sessionId : null };
        const { type, ...frame } = packet;
        const data = terminal ? { ...frame, kind: type, sessionId: route.kind === "terminal" ? route.sessionId : "" }
          : record(packet.payload) ? { ...packet, payload: { ...packet.payload, bridgeId } } : { ...packet, bridgeId };
        const canUseBroker = !this.securityRuntime.accountManaged || (route.kind === "command" && isRelayControlCommand(route.command)
          && channel === accountChannel("commands:rpc", this.userId));
        const publishBroker = async () => {
          admit();
          await this.ensureReady(bridgeId);
          admit();
          const encrypted = await this.securityRuntime.sealApplication(bridgeId, channel, { type: "application", route, data: applicationJson(data), mcp: null });
          admit();
          this.securityRuntime.assertCanSend(bridgeId);
          beforeSend();
          await this.raw.publish(channel, encrypted);
        };
        if (route.kind === "command" && typeof packet.requestId === "string" && isDirectCommand(route.command, payload)) {
          await this.routeCommand(bridgeId, route, data, deadline, admit, beforeSend, canUseBroker ? publishBroker : undefined);
        } else if (canUseBroker) {
          await publishBroker();
        } else {
          const message = "No data connection to the computer. Reconnect a direct link and try again.";
          if (route.kind !== "command" || typeof packet.requestId !== "string") throw new Error(message);
          this.deliverDirect(bridgeId, route.requestId, { success: false, error: message, data: { code: "no_data_connection" } });
        }
        });
        this.outbound.set(key, next);
        void next.finally(() => { if (this.outbound.get(key) === next) this.outbound.delete(key); }).catch(() => {});
        return next;
      }));
    } catch (error) { return Promise.reject(error); }
  }
  /** The bridges seen ready at the last trust change, to tell a bridge that just became ready from one that already was. */
  private readonly readyBridges = new Set<string>();
  private signalReady(readyBridgeIds: string[]): void {
    this.getSubscription(accountChannel("commands:rpc", this.userId))?.emit("subscribed", {
      ...UNRECOVERED_SUBSCRIBED_CONTEXT, readyBridgeIds,
    });
  }
  private noteReadyBridges(): string[] {
    const becameReady: string[] = [];
    for (const pin of this.securityRuntime.pinnedBridges()) {
      if (this.securityRuntime.state(pin.bridgeId).status !== "ready") this.readyBridges.delete(pin.bridgeId);
      else if (!this.readyBridges.has(pin.bridgeId)) {
        this.resetRetry(pin.bridgeId);
        this.readyBridges.add(pin.bridgeId);
        becameReady.push(pin.bridgeId);
      }
    }
    return becameReady;
  }
  private recoverBridge(bridgeId: string): void {
    if (this.closed || this.recovering.has(bridgeId)) return;
    const cycle = {};
    const generation = this.generation;
    this.recovering.set(bridgeId, cycle);
    void this.ensureReady(bridgeId).then(() => {
      if (!this.closed && this.generation === generation && this.recovering.get(bridgeId) === cycle
        && this.securityRuntime.state(bridgeId).status === "ready") {
        this.signalReady([bridgeId]);
      }
    }).catch(() => {}).finally(() => {
      if (this.recovering.get(bridgeId) === cycle) this.recovering.delete(bridgeId);
    });
  }
  observe(bridgeId: string, application: SecureApplication, fromRelay = false): boolean {
    const value = application.data;
    if (fromRelay && this.securityRuntime.accountManaged) {
      if (application.route.kind === "response") {
        const expected = this.expectations.get(application.route.requestId);
        if (!expected || expected.expiresAt <= Date.now() || !expected.bridgeIds.has(bridgeId) || !isRelayControlCommand(expected.command)
          || !record(value) || value.type !== "command_response" || !record(value.response)
          || value.response.requestId !== application.route.requestId) return false;
      } else if (application.route.kind !== "publication" || !record(value)
        || typeof value.type !== "string" || !isSignalMessage({ type: value.type }) || value.bridgeId !== bridgeId) return false;
    }
    if (!record(value)) return true;
    const register = (session: unknown) => {
      if (record(session) && session.bridgeId === bridgeId && typeof session.id === "string") {
        this.sessionOwners.set(session.id, bridgeId);
        this.flushRecentHooks(`events:${session.id}#${this.userId}`);
      }
    };
    if (value.type === "session_update") {
      if (!record(value.session) || value.session.bridgeId !== bridgeId) return false;
      register(value.session);
    }
    if (value.type === "session_board_snapshot" || value.type === "session_board_changed" || value.type === "session_snapshot_required") {
      if (value.bridgeId !== bridgeId) return false;
    }
    if (value.type === "command_response" && record(value.response)) {
      const response = value.response;
      if (application.route.kind !== "response" || response.requestId !== application.route.requestId || typeof response.requestId !== "string") return false;
      const expected = this.expectations.get(response.requestId);
      if (!expected || expected.expiresAt <= Date.now() || !expected.bridgeIds.has(bridgeId)) return false;
      if (record(response.data)) {
        if (typeof response.data.bridgeId === "string" && response.data.bridgeId !== bridgeId) return false;
        if (record(response.data.session) && response.data.session.bridgeId !== bridgeId) return false;
        if (Array.isArray(response.data.sessions)) {
          if (expected.command === "list_native_sessions") {
            if (!response.data.sessions.every(isNativeSessionSummary)) return false;
          } else {
            if (response.data.sessions.some(session => !record(session) || session.bridgeId !== bridgeId)) return false;
            if (expected.command === "list_sessions") this.eventPositions.snapshot(bridgeId, response.data.eventPosition);
            for (const session of response.data.sessions) register(session);
          }
        }
        register(response.data.session);
      }
      const pending = typeof response.requestId === "string" ? this.pending.get(response.requestId) : null;
      if (pending) { clearTimeout(pending.timer); this.pending.delete(String(response.requestId)); pending.resolve(response); }
    }
    return true;
  }
  request(command: unknown): Promise<unknown> {
    if (!record(command) || typeof command.requestId !== "string") return Promise.reject(new SecurityError("invalid_envelope", "A request ID is required"));
    const requestId = command.requestId;
    return new Promise((resolve, reject) => {
      const cancellation = new AbortController(); const deadline = Date.now() + this.commandTimeoutMs;
      const delivery: CommandDelivery = {};
      const timer = setTimeout(() => {
        cancellation.abort(); this.pending.delete(requestId);
        reject(new SecurityError(delivery.phase === "queued" ? "expired" : "outcome_unknown", commandTimeoutMessage(String(command.type), delivery)));
      }, this.commandTimeoutMs);
      this.pending.set(requestId, { resolve: value => { cancellation.abort(); resolve(value); }, reject: error => { cancellation.abort(); reject(error); }, timer });
      void this.publish(accountChannel("commands:rpc", this.userId), command, { deadline, signal: cancellation.signal, delivery }).catch(error => {
        clearTimeout(timer); cancellation.abort(); this.pending.delete(requestId); reject(error);
      });
    });
  }
  executeSecurity = <C extends SecurityCommand>(command: C): Promise<SecurityCommandResults[C["type"]]> => this.securityRuntime.command(command, value => this.request(value));
  dispose(): void {
    this.recentHooks = []; this.closed = true; this.abort.abort(); this.generation++; this.recovering.clear(); this.resetRetry();
    this.stopTrustObserver(); this.stopLedgerObserver?.();
    this.raw.off("state", this.onRelayState);
    this.raw.off("connected", this.connected); this.raw.off("disconnected", this.disconnected);
    for (const subscription of this.subscriptions.values()) subscription.destroy();
    this.subscriptions.clear(); this.outbound.clear(); this.handshakes.clear(); this.sessionOwners.clear();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new SecurityError("endpoint_revoked", "Encrypted connection closed")); }
    this.pending.clear(); this.expectations.clear();
  }
}
