import { useEffect, useRef, useState } from "react";
import type { useBridgeRpc } from "@/hooks/useBridgeRpc";
import { parseResources, type HostResources } from "@/lib/host-resources";
import type { MessageClient } from "@/lib/message-client";

/** Load of the computers, read every 15 seconds and only while something shows it. */
export function useHostReadings({ client, userId, sendCommand, wanted, readyBridges, connections }: {
  client: MessageClient | null; userId: string; sendCommand: ReturnType<typeof useBridgeRpc>["sendCommand"]; wanted: boolean;
  readyBridges: readonly { bridgeId: string }[]; connections: ReadonlyMap<string, number | undefined>;
}): Map<string, HostResources> {
  const [resourcesByBridge, setResourcesByBridge] = useState(new Map<string, HostResources>());
  const statsCommand = useRef(sendCommand);
  statsCommand.current = sendCommand;
  const statsTargets = JSON.stringify(wanted ? readyBridges.map(b => b.bridgeId).sort().map(id => [id, connections.get(id) ?? 0]) : []);
  const statsPollers = useRef(new Map<string, { connection: number; stop: () => void }>());
  useEffect(() => {
    const pollers = statsPollers.current;
    return () => {
      for (const { stop } of pollers.values()) stop();
      pollers.clear();
    };
  }, [client, userId]);
  useEffect(() => {
    const pollers = statsPollers.current;
    const targets = new Map<string, number>(JSON.parse(statsTargets));
    const retained = new Set([...pollers.keys()].filter(id => targets.has(id)));
    for (const [id, { connection, stop }] of pollers) if (targets.get(id) !== connection) { stop(); pollers.delete(id); }
    setResourcesByBridge(previous => new Map([...previous].filter(([id]) => retained.has(id))));
    for (const [bridgeId, connection] of targets) {
      if (pollers.has(bridgeId)) continue;
      let active = true;
      let pending = false;
      let missed = 0;
      const refresh = async () => {
        // An old reading would keep calling a computer busy.
        if (++missed > 3) setResourcesByBridge(previous => { if (!previous.has(bridgeId)) return previous; const next = new Map(previous); next.delete(bridgeId); return next; });
        if (pending) return;
        pending = true;
        try {
          const reply = await statsCommand.current({ type: "get_host_resources", requestId: crypto.randomUUID(), payload: { bridgeId } });
          const data = reply.data as { bridgeId?: string; hostResources?: unknown } | undefined;
          if (active && reply.success && data?.bridgeId === bridgeId) {
            const sample = parseResources(data.hostResources);
            if (!sample) return;
            missed = 0;
            setResourcesByBridge(previous => new Map(previous).set(bridgeId, sample));
          }
        } catch { /* Retry on the next sampling interval. */ }
        finally { pending = false; }
      };
      const timer = window.setInterval(refresh, 15_000);
      pollers.set(bridgeId, { connection, stop: () => { active = false; window.clearInterval(timer); } });
      void refresh();
    }
  }, [statsTargets, client, userId]);
  return resourcesByBridge;
}
