import { useEffect, useMemo, useState } from "react";
import { usePeerRoutes } from "@/hooks/usePeerRoutes";
import { useBridgeIdentities } from "@/hooks/useBridgeIdentities";
import { useBridges } from "@/hooks/useBridges";
import type { ConnectionStatus } from "@/hooks/useCentrifugo";
import type { useSessions } from "@/hooks/useSessions";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";
import type { MessageClient } from "@/lib/message-client";
import type { WorkspaceComputer } from "@/lib/pq/workspace-dashboard";
import type { SecurityBridge } from "@/lib/security-presentation";
import { deriveOfflineBridges, reachableBridgeIds } from "@/lib/session-reachability";
import type { Session } from "@/types";

/** Only validated same-machine paths identify the browser's current computer. */
export function deriveCurrentComputerIds({ localMode, connectionStatus, localBridgeId, sessions, transport, bridges }: {
  localMode: boolean; connectionStatus: ConnectionStatus; localBridgeId?: string;
  sessions: readonly Pick<Session, "id" | "bridgeId">[]; transport: Pick<TerminalTransportApi, "getMode"> | null;
  bridges: readonly SecurityBridge[];
}): ReadonlySet<string> {
  const current = new Set<string>();
  if (connectionStatus !== "connected") return current;
  const ready = new Set(bridges.filter(bridge => bridge.security.status === "ready").map(bridge => bridge.bridgeId));
  if (localMode && localBridgeId && ready.has(localBridgeId)) current.add(localBridgeId);
  for (const session of sessions) if (ready.has(session.bridgeId) && transport?.getMode(session.id) === "local") current.add(session.bridgeId);
  return current;
}

/** Which computers this browser reaches without the relay, as the terminal transport reports it. */
export function useReachability(transport: TerminalTransportApi | null) {
  const [localityGeneration, setLocalityGeneration] = useState(0);
  const [directlyReachableBridgeIds, setDirectlyReachableBridgeIds] = useState<Set<string>>(
    () => new Set()
  );
  const [directCommandBridgeIds, setDirectCommandBridgeIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!transport) {
      setDirectlyReachableBridgeIds(new Set());
      setDirectCommandBridgeIds(new Set());
      return;
    }

    const unsubscribe = transport.onBridgeReachabilityChange((bridgeId, reachable) => {
      setLocalityGeneration(value => value + 1);
      setDirectlyReachableBridgeIds((current) => {
        const next = new Set(current);
        if (reachable) next.add(bridgeId);
        else next.delete(bridgeId);
        return next;
      });
    });
    setDirectlyReachableBridgeIds(new Set(transport.getDirectlyReachableBridgeIds()));
    const unsubscribeMode = transport.onModeChange(() => setLocalityGeneration(value => value + 1));
    const unsubscribeCommands = transport.onDirectCommandBridgesChange(ids => setDirectCommandBridgeIds(new Set(ids)));
    return () => { unsubscribe(); unsubscribeMode(); unsubscribeCommands(); };
  }, [transport]);

  return { localityGeneration, directlyReachableBridgeIds, directCommandBridgeIds };
}
type Reachability = ReturnType<typeof useReachability>;

/** The computers of this account and which of them take commands now. */
export function useComputers({ client, userId, accountId, transport, connectionStatus, workspaceComputers, refreshSessions, reachability }: {
  client: MessageClient | null; userId: string; accountId: string | null; transport: TerminalTransportApi | null;
  connectionStatus: ConnectionStatus; workspaceComputers?: readonly WorkspaceComputer[];
  refreshSessions: ReturnType<typeof useSessions>["refreshSessions"]; reachability: Reachability;
}) {
  const { directCommandBridgeIds } = reachability;
  const [securityGeneration, setSecurityGeneration] = useState(0);
  const { bridges, presenceLoaded, lastSeen: bridgeLastSeen } = useBridges(client, userId, transport);
  const securityRuntime = client?.securityRuntime;
  useEffect(() => securityRuntime?.onChange(() => setSecurityGeneration(value => value + 1)), [securityRuntime]);
  const { routes: peerRoutes, lastSeen: peerLastSeen } = usePeerRoutes(client, directCommandBridgeIds, securityGeneration, refreshSessions);
  const workspaceById = useMemo(() => workspaceComputers && new Map(workspaceComputers.map(b => [b.bridgeId, b])), [workspaceComputers]);
  const readyBridges = useMemo(() => {
    if (workspaceById) return bridges.filter(b => workspaceById.get(b.bridgeId)?.online && securityRuntime?.state(b.bridgeId).status === "ready");
    const ready = bridges.filter(({ bridgeId, directOnly }) => {
      const status = securityRuntime?.state(bridgeId).status;
      if (!accountId && connectionStatus === "connected" && !directOnly && status === "ready") return true;
      return (directCommandBridgeIds.has(bridgeId) || peerRoutes.has(bridgeId)) && !!securityRuntime?.bridge(bridgeId) &&
        (status === "ready" || status === "connecting" || status === "offline");
    });
    const present = new Set(ready.map(bridge => bridge.bridgeId));
    for (const [bridgeId, route] of peerRoutes) if (!present.has(bridgeId)) {
      ready.push({ bridgeId, clientId: bridgeId, hostname: route.label, connectedAt: "", directOnly: true });
    }
    return ready;
  }, [workspaceById, accountId, bridges, securityRuntime, securityGeneration, connectionStatus, directCommandBridgeIds, peerRoutes]);
  const commandReadyIds = useMemo(() => new Set(readyBridges.map(bridge => bridge.bridgeId)), [readyBridges]);
  const directOnlyCommandIds = useMemo(() => new Set(readyBridges.filter(bridge =>
    accountId || connectionStatus !== "connected" || bridge.directOnly || peerRoutes.has(bridge.bridgeId)).map(bridge => bridge.bridgeId)
  ), [accountId, readyBridges, connectionStatus, peerRoutes]);
  // A new connection to a computer: what was asked over the old one may never be answered.
  const connections = useMemo(() => new Map(workspaceComputers?.map(computer => [computer.bridgeId, computer.terminalGeneration])), [workspaceComputers]);
  const activeBridgeIds = useMemo(() => new Set(bridges.map((b) => b.bridgeId)), [bridges]);

  return { bridges, activeBridgeIds, presenceLoaded, bridgeLastSeen, securityRuntime, securityGeneration, peerRoutes, peerLastSeen, workspaceById,
    readyBridges, commandReadyIds, directOnlyCommandIds, connections };
}
type Computers = ReturnType<typeof useComputers>;

/** Names, counts and security of the computers, and which of them this browser runs on. */
export function useComputerList({ client, accountId, userId, transport, connectionStatus, workspaceComputers, localMode, listing, rawSessions, computers, reachability }: {
  client: MessageClient | null; accountId: string | null; userId: string; transport: TerminalTransportApi | null; connectionStatus: ConnectionStatus;
  workspaceComputers?: readonly WorkspaceComputer[]; localMode: boolean; listing: ReturnType<typeof useSessions>["listing"];
  rawSessions: Session[]; computers: Computers; reachability: Reachability;
}) {
  const { bridges, presenceLoaded, securityRuntime, securityGeneration, peerRoutes, readyBridges } = computers;
  const { localityGeneration } = reachability;
  const hasBridges = readyBridges.length > 0;
  // Until the computers are known and one has listed its sessions, an empty list does not mean that there are none.
  const connecting = hasBridges ? listing === "waiting" : workspaceComputers
    ? workspaceComputers.some(computer => computer.connecting || computer.path === "Reconnecting")
    : connectionStatus === "connecting" || (connectionStatus === "connected" && !presenceLoaded) || bridges.some(bridge => securityRuntime?.state(bridge.bridgeId).status === "connecting");
  const computerCount = workspaceComputers?.length ?? bridges.length;
  const onlineComputers = workspaceComputers ? workspaceComputers.filter(computer => computer.online).length : computerCount;
  const securityBridges = useMemo(() => {
    if (workspaceComputers) return workspaceComputers.map(({ bridgeId, label }) => ({ bridgeId, label,
      security: securityRuntime?.state(bridgeId) ?? { bridgeId, status: "offline" as const, endpoint: null } }));
    const known = new Map(bridges.map(bridge => [bridge.bridgeId, { bridgeId: bridge.bridgeId, label: bridge.hostname,
      security: securityRuntime?.state(bridge.bridgeId) ?? { bridgeId: bridge.bridgeId, status: "unpaired" as const, endpoint: null } }]));
    for (const state of securityRuntime?.snapshot() ?? []) if (!known.has(state.bridgeId)) known.set(state.bridgeId, { bridgeId: state.bridgeId, label: peerRoutes.get(state.bridgeId)?.label || state.bridgeId, security: state });
    return [...known.values()];
  }, [workspaceComputers, bridges, securityRuntime, securityGeneration, peerRoutes]);
  const bridgeIdentities = useBridgeIdentities(accountId ?? userId, securityBridges, rawSessions);
  const currentComputerIds = useMemo(() => workspaceComputers ? new Set<string>() : deriveCurrentComputerIds({ localMode, connectionStatus,
    localBridgeId: client?.sessionSnapshotBridgeId, sessions: rawSessions, transport, bridges: securityBridges }),
  [localMode, workspaceComputers, connectionStatus, client, rawSessions, transport, securityBridges, localityGeneration]);
  return { hasBridges, connecting, computerCount, onlineComputers, securityBridges, bridgeIdentities, currentComputerIds };
}

/** Computers with sessions that cannot be reached now, and since when. */
export function useOfflineComputers({ rawSessions, workspaceComputers, computers, reachability }: {
  rawSessions: Session[]; workspaceComputers?: readonly WorkspaceComputer[]; computers: Computers; reachability: Reachability;
}) {
  const { activeBridgeIds, peerRoutes, bridgeLastSeen, peerLastSeen, presenceLoaded } = computers;
  const { directlyReachableBridgeIds } = reachability;
  // Reachability is display-only: a session's real status is untouched so it is right again the moment its computer returns.
  // Any path counts: relay presence (incl. directly attached bridges), a direct attachment, a gateway peer route, or the local workspace.
  return useMemo(() => {
    const reachable = reachableBridgeIds(activeBridgeIds, directlyReachableBridgeIds, peerRoutes.keys(),
      (workspaceComputers ?? []).filter(computer => computer.online).map(computer => computer.bridgeId));
    const lastSeen = new Map(bridgeLastSeen);
    for (const [bridgeId, at] of peerLastSeen ?? []) if (at > (lastSeen.get(bridgeId) ?? 0)) lastSeen.set(bridgeId, at);
    return deriveOfflineBridges(rawSessions.map(session => session.bridgeId), { presenceLoaded, reachableBridgeIds: reachable }, lastSeen);
  }, [activeBridgeIds, directlyReachableBridgeIds, peerRoutes, workspaceComputers, bridgeLastSeen, peerLastSeen, rawSessions, presenceLoaded]);
}
