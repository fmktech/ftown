"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { MessageClient } from "@/lib/message-client";
import { PEER_ROUTE_LIMIT } from "@ftown/protocol/peer-routing";

interface Peer { bridgeId: string; label: string }
interface Report { peers: Peer[]; received: number }
interface PeerRoute { gateway: string; label: string }
const REFRESH_MS = 30_000;
const MAX_AGE_MS = 45_000;

function isReadable(client: MessageClient | null, id: string): boolean {
  const runtime = client?.securityRuntime;
  const status = runtime?.state(id).status;
  return (status === "offline" || status === "ready" || status === "connecting") && !!runtime?.bridge(id)?.permissions.includes("read");
}

function parseReport(value: unknown, gateway: string): Peer[] {
  if (!value || typeof value !== "object" || !("bridgeId" in value) || value.bridgeId !== gateway ||
    !("peers" in value) || !Array.isArray(value.peers) || value.peers.length > PEER_ROUTE_LIMIT) return [];
  return value.peers.filter((item): item is Peer => !!item && typeof item === "object" && typeof item.bridgeId === "string" &&
    /^[a-zA-Z0-9_-]{1,200}$/.test(item.bridgeId) && item.bridgeId !== gateway && typeof item.label === "string" && item.label.length <= 200);
}

/** A report is a short-lived hint from a directly attached gateway. Only this browser's approved pins can become destinations. */
export function usePeerRoutes(client: MessageClient | null, direct: ReadonlySet<string>, securityGeneration: number, refreshSessions: (bridgeId: string, connected?: boolean) => void) {
  const gateways = JSON.stringify([...direct].filter(id => isReadable(client, id)).sort().slice(0, PEER_ROUTE_LIMIT));
  const [state, setState] = useState<{ client: MessageClient; reports: Map<string, Report>; lastSeen: Map<string, number> }>();
  const pollers = useRef(new Map<string, () => void>());
  useEffect(() => {
    const registry = pollers.current;
    return () => { for (const stop of registry.values()) stop(); registry.clear(); };
  }, [client]);
  useEffect(() => {
    const ids = new Set<string>(JSON.parse(gateways));
    for (const [id, stop] of pollers.current) if (!ids.has(id)) { stop(); pollers.current.delete(id); }
    if (!client?.readPeerRoutes || !client.setPeerRoutes) return;
    const update = (id: string, report?: Report) => setState(previous => {
      const reports = new Map(previous?.client === client ? previous.reports : []);
      let lastSeen = previous?.client === client ? previous.lastSeen : new Map<string, number>();
      if (report) {
        reports.set(id, report);
        lastSeen = new Map(lastSeen);
        for (const peer of report.peers) lastSeen.set(peer.bridgeId, report.received);
      } else if (!reports.delete(id)) return previous;
      return { client, reports, lastSeen };
    });
    for (const id of ids) {
      if (pollers.current.has(id)) continue;
      let active = true, pending = false;
      let expires: ReturnType<typeof setTimeout>;
      const poll = async () => {
        if (pending || document.visibilityState === "hidden") return;
        pending = true;
        try {
          const value = await client.readPeerRoutes!(id);
          if (!active) return;
          const peers = parseReport(value, id).filter(peer => isReadable(client, peer.bridgeId));
          clearTimeout(expires);
          if (peers.length) {
            update(id, { peers, received: Date.now() });
            expires = setTimeout(() => update(id), MAX_AGE_MS);
          } else update(id);
        } catch { if (active) update(id); }
        finally { pending = false; }
      };
      void poll();
      const interval = setInterval(poll, REFRESH_MS);
      document.addEventListener("visibilitychange", poll);
      pollers.current.set(id, () => {
        active = false;
        clearInterval(interval);
        clearTimeout(expires);
        document.removeEventListener("visibilitychange", poll);
        update(id);
      });
    }
  }, [client, gateways]);

  const routes = useMemo(() => {
    const result = new Map<string, PeerRoute>();
    if (!state || state.client !== client) return result;
    for (const id of JSON.parse(gateways) as string[]) {
      const report = state.reports.get(id);
      if (!report || Date.now() - report.received >= MAX_AGE_MS) continue;
      for (const peer of report.peers) if (!direct.has(peer.bridgeId) && !result.has(peer.bridgeId) && isReadable(client, peer.bridgeId)) {
        result.set(peer.bridgeId, { gateway: id, label: peer.label });
        if (result.size === PEER_ROUTE_LIMIT) return result;
      }
    }
    return result;
  }, [client, direct, gateways, securityGeneration, state]);
  // The enrollment handshake can finish while list_sessions still has no data path.
  // Snapshot each direct owner when its channel opens, establishing the cursor for subsequent updates.
  const directOwners = useRef(new Set<string>());
  useEffect(() => () => { directOwners.current.clear(); }, [client]);
  useEffect(() => {
    const previous = directOwners.current;
    const next = new Set([...direct].filter(id => isReadable(client, id)));
    directOwners.current = next;
    for (const id of next) if (!previous.has(id)) refreshSessions(id, true);
  }, [client, direct, securityGeneration, refreshSessions]);
  const installed = useRef<ReadonlyMap<string, string>>(new Map());
  useEffect(() => () => { client?.setPeerRoutes?.(new Map()); installed.current = new Map(); }, [client]);
  useEffect(() => {
    if (!client?.setPeerRoutes) return;
    const next = new Map([...routes].map(([id, route]) => [id, route.gateway]));
    const previous = installed.current;
    if (next.size === previous.size && [...next].every(([id, gateway]) => previous.get(id) === gateway)) return;
    installed.current = next;
    client.setPeerRoutes(next);
    for (const [id, gateway] of next) if (previous.get(id) !== gateway) refreshSessions(id);
  }, [client, refreshSessions, routes]);
  return { routes, lastSeen: state && state.client === client ? state.lastSeen : undefined };
}
