import { useEffect, useState } from "react";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";
import type { useOpenAgent } from "@/hooks/dashboard/useOpenAgent";

const LOOK_MS = 100, AT_LATEST_MS = 3_000;

/**
 * Whether the terminal at the right may be on the page. One that waits there would hold up the list, everything that waits for a quiet line, and
 * the way back of a lost one. So the left one gets its first screen before, if it can. Once there, the right one is never held back again.
 */
export function useSecondStart(id: string | null, { selectedSessionId, selectedSession, selectedOffline }: Pick<ReturnType<typeof useOpenAgent>, "selectedSessionId" | "selectedSession" | "selectedOffline">, transport: TerminalTransportApi | null): boolean {
  const [started, setStarted] = useState(false), open = id !== null;
  const never = !selectedSessionId || selectedOffline || selectedSession?.status !== "running";
  useEffect(() => {
    if (!open) { setStarted(false); return; }
    if (started) return;
    const stands = () => never || !transport || (!["connecting", "unavailable"].includes(transport.getMode(selectedSessionId)) && !transport.isOpening?.());
    if (stands()) { setStarted(true); return; }
    const since = performance.now(), timer = window.setInterval(() => { if (stands() || performance.now() - since >= AT_LATEST_MS) setStarted(true); }, LOOK_MS);
    return () => window.clearInterval(timer);
  }, [open, started, never, selectedSessionId, transport]);
  return started && open;
}
