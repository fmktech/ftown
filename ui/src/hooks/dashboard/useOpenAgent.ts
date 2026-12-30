import { useCallback, useEffect, useRef } from "react";
import type { SessionHeaderActionsProps } from "@/components/SessionHeaderActions";
import { useSide, type useSideState } from "@/hooks/dashboard/useSide";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";
import { acts } from "@/lib/person";
import { offlineNotice, type OfflineBridge } from "@/lib/session-reachability";
import type { Session, ShellType } from "@/types";

type SideInput = Parameters<typeof useSide>[0];
interface Known<Computer extends { path?: string }> extends Omit<SideInput, "side" | "session" | "sessionId"> {
  side: ReturnType<typeof useSideState>;
  selectedSessionId: string | null;
  offlineBridges: ReadonlyMap<string, OfflineBridge>;
  bridgeIdentities: ReadonlyMap<string, { name: string }>;
  workspaceById: ReadonlyMap<string, Computer> | undefined;
  transport: TerminalTransportApi | null;
  requestStop: (sessionId: string) => void;
  retrySession: (sessionId: string) => void;
  waitsForStop: ReadonlySet<string>;
  markInterruptIdle: (sessionId: string | null, shellType?: ShellType) => void;
}

/**
 * Everything the page knows and can do for one open agent, under the names that the parts around its terminal use.
 * Nothing in here may look at the whole page: two of them can stand side by side.
 */
export function useOpenAgent<Computer extends { path?: string }>({ side, selectedSessionId, offlineBridges, bridgeIdentities, workspaceById, transport, requestStop, retrySession, waitsForStop, markInterruptIdle, ...shared }: Known<Computer>) {
  const { sessions, inboxOpen } = shared, { setOpenAttention, setMobileTab, scheduleTerminalRenderAdjustment, terminalRef } = side;
  const selectedSession = sessions.find((s) => s.id === selectedSessionId) ?? null;
  const selectedOfflineBridge = selectedSession ? offlineBridges.get(selectedSession.bridgeId) : undefined;
  const selectedOffline = !!selectedOfflineBridge;
  const selectedOfflineNotice = selectedSession && selectedOfflineBridge
    ? offlineNotice(bridgeIdentities.get(selectedSession.bridgeId)?.name || selectedSession.bridgeId, selectedOfflineBridge) : null;
  const selectedComputer = selectedSession ? workspaceById?.get(selectedSession.bridgeId) : undefined;
  const beside = useSide({ side, sessionId: selectedSessionId, session: selectedSession, ...shared });
  const { selectedPreviewDescriptor, previewOpen, setPreviewOpen, sessionRelaunchLabel, setOpenAttentionFront, attentionShown, hideAttention, showAttention, attentionMarker, reviewIdentity, openReview } = beside;

  const handleStopSession = useCallback(() => {
    if (selectedSessionId) requestStop(selectedSessionId);
  }, [selectedSessionId, requestStop]);
  /** The agent that was started again here, and how often the person had done something by then. */
  const relaunched = useRef<{ id: string; at: number } | null>(null);
  const handleRelaunchSession = useCallback(() => {
    if (!selectedSessionId) return;
    relaunched.current = { id: selectedSessionId, at: acts() };
    retrySession(selectedSessionId);
  }, [selectedSessionId, retrySession]);
  // Its button is gone once it runs, and the keyboard with it. It goes to the terminal, unless the person has done something since. A click into an agent's page counts for nothing here, but the focus is there then. On a phone that would raise the keys.
  const status = selectedSession?.status, { isDesktop } = shared;
  useEffect(() => {
    const asked = relaunched.current;
    if (!asked || (asked.id === selectedSessionId && status !== "running")) return;
    relaunched.current = null;
    if (asked.id === selectedSessionId && asked.at === acts() && isDesktop && !document.activeElement?.closest('iframe, dialog, [role="dialog"]')) terminalRef.current?.focus();
  }, [selectedSessionId, status, isDesktop, terminalRef]);
  const selectedTransportMode = selectedSessionId ? transport?.getMode(selectedSessionId) ?? "connecting" : null;
  const sessionActionProps: SessionHeaderActionsProps | null = selectedSession && { hasPreview: Boolean(selectedPreviewDescriptor), previewOpen,
    running: selectedSession.status === "running", relaunchLabel: sessionRelaunchLabel ?? null, relaunchWaits: waitsForStop.has(selectedSession.id),
    onPreview: () => { setPreviewOpen(true); setOpenAttentionFront(false); if (attentionShown) hideAttention(false); }, onStop: handleStopSession, onRelaunch: handleRelaunchSession, hasReview: !!reviewIdentity, onReview: openReview, hasWaiting: attentionMarker !== null && !inboxOpen && !attentionShown, onWaiting: () => { setOpenAttentionFront(false); showAttention(); }, offline: selectedOffline };
  const handleTerminalInterrupt = useCallback(() => {
    markInterruptIdle(selectedSessionId, selectedSession?.shellType);
  }, [selectedSessionId, selectedSession?.shellType, markInterruptIdle]);
  const handleOpenAttentionChange = useCallback((id: string | null) => {
    setOpenAttention(id ? { id, front: true } : null);
  }, [setOpenAttention]);
  // A tab SessionWorkspace moves to because its view went away, or because a child item opened or closed. The owner tapped nothing, so the Inbox page stays open.
  const handleMobileTabFallback = useCallback((tab: "terminal" | "overview" | "preview" | "review") => {
    setMobileTab(tab);
    if (tab === "terminal") scheduleTerminalRenderAdjustment();
  }, [setMobileTab, scheduleTerminalRenderAdjustment]);

  return { ...side, ...beside, selectedSessionId, selectedSession: selectedSession as Session | null, selectedOffline, selectedOfflineBridge, selectedOfflineNotice, selectedComputer, workspacePath: selectedComputer?.path as Computer["path"] | undefined,
    selectedTransportMode, sessionActionProps, handleTerminalInterrupt, handleOpenAttentionChange, handleMobileTabFallback };
}
