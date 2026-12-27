import { NO_ANSWER_IN_TIME, NOT_SENT } from "./command-failure";
import type { SecurityCommand, SecurityCommandResults } from "@security/protocol";
import type { SecureEndpointRuntime } from "./secure-endpoint-runtime";

/** Shared authenticated message transport used by cloud and local dashboards. */
export interface CommandDelivery { phase?: "queued" | "attempted" }
export interface MessagePublishOptions { deadline?: number; signal?: AbortSignal; delivery?: CommandDelivery }

export function commandTimeoutMessage(command: string, delivery: CommandDelivery): string {
  console.debug("Command timed out", command, delivery.phase);
  return delivery.phase === "queued" ? NOT_SENT : NO_ANSWER_IN_TIME;
}
export function commandTimeoutError(command: string, delivery: CommandDelivery): Error {
  const error = new Error(commandTimeoutMessage(command, delivery));
  if (delivery.phase === "queued") return Object.assign(error, { code: "unsent" });
  return delivery.phase === "attempted" ? Object.assign(error, { code: "outcome_unknown" }) : error;
}

export interface MessageEvents {
  /** `past`: from before this page was opened. It fills in what is not known, and is never shown as something new. */
  publication: { data: unknown; info?: { user?: string }; offset?: number; epoch?: string; past?: boolean };
  /** Synthetic command-ready signals identify the bridges that recovered. Broker resubscriptions cover all bridges. */
  subscribed: { readyBridgeIds?: readonly string[]; recovered?: boolean; positioned?: boolean; wasRecovering?: boolean; offset?: number; epoch?: string };
  join: { info: { client: string; connInfo?: unknown } };
  leave: { info: { client: string } };
}
/** Synthetic/local subscriptions have no Centrifugo position and must request an authoritative snapshot. */
export const UNRECOVERED_SUBSCRIBED_CONTEXT: MessageEvents["subscribed"] = Object.freeze({
  recovered: false,
  positioned: false,
  wasRecovering: false,
  offset: 0,
  epoch: "",
});
export interface MessageSubscription {
  state: string;
  subscribe(): void;
  unsubscribe(): void;
  publish(data: unknown, options?: MessagePublishOptions): Promise<unknown>;
  on(event: "publication", listener: (ctx: MessageEvents["publication"]) => void): unknown;
  on(event: "subscribed", listener: (ctx: MessageEvents["subscribed"]) => void): unknown;
  on(event: "join", listener: (ctx: MessageEvents["join"]) => void): unknown;
  on(event: "leave", listener: (ctx: MessageEvents["leave"]) => void): unknown;
  off(event: "publication", listener: (ctx: MessageEvents["publication"]) => void): unknown;
  off(event: "subscribed", listener: (ctx: MessageEvents["subscribed"]) => void): unknown;
  off(event: "join", listener: (ctx: MessageEvents["join"]) => void): unknown;
  off(event: "leave", listener: (ctx: MessageEvents["leave"]) => void): unknown;
  removeAllListeners(): unknown;
  presence(): Promise<{ clients: Record<string, { connInfo?: unknown }> }>;
  /** Latest raw broker position, including publications still awaiting E2EE decryption. */
  streamPosition?(): { offset: number; epoch: string } | null;
}
export interface MessageClient {
  readonly bridgePresence?: import("./bridge-presence").BridgePresence;
  readonly securityRuntime?: SecureEndpointRuntime;
  readonly executeSecurity?: <C extends SecurityCommand>(command: C) => Promise<SecurityCommandResults[C["type"]]>;
  readonly commandTimeoutMs?: number;
  /** Ask an attached gateway for its own direct links. */
  readPeerRoutes?(gatewayId: string): Promise<unknown>;
  /** Fresh, single-hop routes between already approved computers (destination → gateway). */
  setPeerRoutes?(routes: ReadonlyMap<string, string>): void;
  /** A local controller snapshot is authoritative for this single bridge. */
  readonly sessionSnapshotBridgeId?: string;
  newSubscription(channel: string, options?: { since?: { offset: number; epoch: string }; recoverable?: boolean; positioned?: boolean }): MessageSubscription;
  getSubscription(channel: string): MessageSubscription | null;
  removeSubscription(sub: MessageSubscription | null): void;
}
