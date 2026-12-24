import type { Centrifuge } from "centrifuge";
import { accountChannel } from "@security/ledger/channels";

export type BridgePresenceSnapshot = { clients: Record<string, { connInfo?: unknown }> };

export interface BridgePresence {
  /** Current discovery data. Concurrent readers share the initial request. */
  read(waitMs: number): Promise<BridgePresenceSnapshot>;
  /** The ledger agreement step always requests an authoritative snapshot. */
  refresh(): Promise<BridgePresenceSnapshot>;
  observe(listener: (presence: BridgePresenceSnapshot) => void): () => void;
  dispose(): void;
}

const RECONCILE_MS = 60_000;

function isBridge(connInfo: unknown): boolean {
  return !!connInfo && typeof connInfo === "object" && "bridgeId" in connInfo && typeof connInfo.bridgeId === "string" && connInfo.bridgeId.length > 0;
}

/** One account presence subscription feeds the dashboard, direct transport and ledger peer discovery. */
export function startBridgePresence(client: Centrifuge, userId: string): BridgePresence {
  const sub = client.newSubscription(accountChannel("bridges:presence", userId));
  const listeners = new Set<(presence: BridgePresenceSnapshot) => void>();
  let snapshot: BridgePresenceSnapshot = { clients: {} };
  let complete = false;
  let disposed = false;
  let lastSnapshot = Date.now();
  let lastRead = -Infinity;
  let inFlight: Promise<BridgePresenceSnapshot> | undefined;
  // Events received while a snapshot is travelling must win over the rows it contains.
  const changes = new Map<string, { connInfo?: unknown } | null>();

  function notify() { for (const listener of listeners) listener(snapshot); }
  function reset() {
    inFlight = undefined;
    lastSnapshot = Date.now();
    lastRead = -Infinity;
    changes.clear();
    complete = false;
    snapshot = { clients: {} };
    notify();
  }
  function refresh(): Promise<BridgePresenceSnapshot> {
    if (disposed || sub.state !== "subscribed") return Promise.reject(new Error("The list of computers is disconnected"));
    if (inFlight) return inFlight;
    lastRead = Date.now();
    const read = sub.presence().then(result => {
      if (read !== inFlight || sub.state !== "subscribed") throw new Error("The connection to the list of computers changed");
      const clients: BridgePresenceSnapshot["clients"] = Object.fromEntries(Object.entries(result.clients).filter(([, info]) => isBridge(info.connInfo)));
      for (const [id, info] of changes) {
        if (info) clients[id] = info;
        else delete clients[id];
      }
      snapshot = { clients };
      complete = true;
      lastSnapshot = Date.now();
      notify();
      return snapshot;
    }).catch(error => {
      // Keep the last good list through a transient error. Do not retain a relay-only bridge indefinitely.
      if (read === inFlight && Date.now() - lastSnapshot >= RECONCILE_MS * 2) reset();
      throw error;
    }).finally(() => {
      if (read === inFlight) { inFlight = undefined; changes.clear(); }
    });
    inFlight = read;
    return read;
  }
  function reconcile() { void refresh().catch(() => {}); }
  function changed(id: string, info: { connInfo?: unknown } | null) {
    if (inFlight) changes.set(id, info);
    if (!info && !Object.hasOwn(snapshot.clients, id)) return;
    const clients = { ...snapshot.clients };
    if (info) clients[id] = info;
    else delete clients[id];
    snapshot = { clients };
    notify();
  }
  sub.on("subscribing", reset);
  sub.on("unsubscribed", reset);
  sub.on("subscribed", reconcile);
  sub.on("join", ({ info }) => changed(info.client, isBridge(info.connInfo) ? { connInfo: info.connInfo } : null));
  sub.on("leave", ({ info }) => changed(info.client, null));
  sub.subscribe();

  const visible = () => typeof document === "undefined" || !document.hidden;
  const whenVisible = () => { if (visible() && sub.state === "subscribed") reconcile(); };
  const timer = setInterval(whenVisible, RECONCILE_MS);
  // A rapid tab switch commonly follows the subscribe event or a periodic check.
  const onVisibility = () => { if (Date.now() - lastRead >= 3_000) whenVisible(); };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  return {
    async read(waitMs) {
      // On cold start the ladder can ask before subscribe completes. Join the initial snapshot as soon as it is available.
      if (!disposed && sub.state === "subscribing") await sub.ready(waitMs);
      return complete && sub.state === "subscribed" ? snapshot : refresh();
    },
    refresh,
    observe(listener) { listeners.add(listener); listener(snapshot); return () => listeners.delete(listener); },
    dispose() {
      disposed = true;
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      listeners.clear();
      reset();
      sub.removeAllListeners();
      sub.unsubscribe();
      client.removeSubscription(sub);
    },
  };
}
