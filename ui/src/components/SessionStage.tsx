"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import type { TerminalFrame } from "@/hooks/dashboard/useMapView";
import type { Place } from "@/hooks/dashboard/sides";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { ArrivalVoice } from "./ArrivalVoice";
import { MobileControlBar } from "./MobileControlBar";
import { SelectedSessionActions } from "./SelectedSessionActions";
import { SessionBarMenu } from "./SessionHeaderActions";
import { SessionWorkspace } from "./SessionWorkspace";
import { StatusDot } from "@/lib/StatusDot";
import { Terminal } from "./Terminal";
import { UnsentReplyStrip } from "./UnsentReplyStrip";
import { offlineLabel } from "@/lib/session-reachability";
import { sessionRowStatus } from "./SessionRowStatus";

/** The open agent: its terminal and what stands beside it. Stays at one place on the page, or the terminal would be built anew. */
/** `place`: the left or the right one of two. */
export function SessionStage({ c: page, hidden = false, frame, place = 0 }: { c: DashboardController; /** The map lies over it. */ hidden?: boolean; frame?: TerminalFrame; place?: Place }) {
  const { sides, pair } = page, active = sides.active === place, shown = active || pair, c = { ...page, ...page.both[place] };
  const {
    answerChildAttention, answerInbox, attentionShown, bridgeIdentities, clearSessionAttention, client, closeReview, commandReadyIds, describeClosed,
    dismissChildAttention, handleHandoff, handleHostPaste, handleMobilePaste, handleMobileSelectText, handleMobileTabFallback, handleOpenAttentionChange,
    handleSelectSession, handleTerminalInterrupt, hideAttention, hostPasteAvailable, idleSince, inbox, isDesktop, mobileControlRef, mobileTab, onHurryComputer,
    onWaitingDraft, openAttention, openAttentionBySession, openAttentionId, openBoard, paneEntry, previewOpen, refitTerminal, replyChildAttention, replyToInbox,
    reviewActivation, reviewOpen, rpc, securityGeneration, selectedComputer, selectedOffline, selectedOfflineBridge, selectedOfflineNotice, selectedSession,
    selectedSessionId, sessionActionProps, sessionActivation, sessionActivity, sessionClipboard, sessions, setOpenAttentionFront, setOpenAttentionPane, setPreviewOpen,
    setUsageViewSessionId, showAttention, terminalRef, transport, userId, workspaceFocusRef, workspacePath,
  } = c;
  // In a half and on a phone a page may stand in front of the terminal. The bar with name, cross and the way back stays above both.
  const [top, setTop] = useState<HTMLElement | null>(null), drawBar = frame?.bar[place], above = pair || (!!frame && !page.isDesktop);
  const bar = drawBar && ((now: Parameters<typeof drawBar>[0]) => above && top ? createPortal(drawBar(now), top) : drawBar(now));
  // A finger or a pen counts only when it taps: scrolling the other terminal is no wish to write there.
  const pressed = (at: EventTarget) => { if (at instanceof Element) c.focusSide(place, at, true); };
  // The panel of the map lies over the terminal, today's inbox page takes its place.
  const inboxOpen = c.inboxOpen && !frame;
  const phoneSessionBar = !isDesktop && selectedSession && sessionActionProps ? {
    // The name needs the room: only the dot here, the word stands behind the name.
    status: selectedOfflineBridge ? <StatusDot kind="disconnected" pulse={false} title={offlineLabel(selectedOfflineBridge)} />
      : sessionRowStatus(selectedSession, sessionActivity.get(selectedSession.id)).icon,
    menu: (details: string[]) => <SessionBarMenu key={selectedSession.id} {...sessionActionProps}
      details={selectedSession.account && selectedSession.account !== "default" ? [...details, `Account: ${selectedSession.account}`] : details} />,
  } : undefined;

  return (
    <div ref={workspaceFocusRef} role="region" aria-label={`Session workspace: ${selectedSession?.name || selectedSession?.prompt?.slice(0, 48) || "Session"}`} tabIndex={-1} {...(pair && { "data-side": active ? "keys" : "other" })} onFocusCapture={event => c.focusSide(place, event.target)} onPointerDownCapture={event => { if (event.pointerType === "mouse") pressed(event.target); }} onClickCapture={event => pressed(event.target)} className="relative min-h-0 min-w-0 flex-1 flex-col focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]" style={{ display: inboxOpen || openBoard || !shown ? "none" : "flex" }} aria-hidden={inboxOpen || !!openBoard || !shown}>
    {above && <div ref={setTop} className="shrink-0" />}
    <ArrivalVoice session={selectedSession} known={!!selectedSessionId && sessionActivity.has(selectedSessionId)} entries={inbox} />
    <SessionWorkspace agentPart={frame?.agent} keptText={c.keepBegun.replies} computerName={selectedSession ? bridgeIdentities.get(selectedSession.bridgeId)?.name : undefined} half={pair} previewActivation={c.previewActivation} attentionActivation={c.attentionActivation} overviewClosed={c.overviewClosed} overviewActivation={c.overviewActivation} onCloseOverview={c.closeOverview} onOverviewAway={c.setOverviewAway} onFocusTerminal={c.focusAfterMove} previewNew={c.previewNew} onPreviewSeen={c.onPreviewSeen} visible={shown && !hidden && !openBoard && !inboxOpen && (isDesktop || mobileTab !== "sessions")} onUsageVisibilityChange={setUsageViewSessionId} session={selectedSession} sessions={sessions} activity={selectedSessionId ? sessionActivity.get(selectedSessionId) : undefined} activityBySession={sessionActivity} openAttentionBySession={openAttentionBySession} idleSince={idleSince} client={client} userId={userId} readable={!!selectedSession && !selectedOffline && commandReadyIds.has(selectedSession.bridgeId)} offlineNotice={selectedOfflineNotice} securityGeneration={securityGeneration} sendCommand={rpc.sendCommand} open={previewOpen} onClose={() => setPreviewOpen(false)} isDesktop={isDesktop} mobileTab={mobileTab} onMobileTab={handleMobileTabFallback} sessionActivation={sessionActivation} onRefit={refitTerminal} reviewOpen={reviewOpen} reviewActivation={reviewActivation} onCloseReview={closeReview} onHandoff={handleHandoff} attentionEntries={inbox} openAttentionId={openAttentionId} openAttentionFront={openAttention?.front ?? true} onOpenAttentionChange={handleOpenAttentionChange} onOpenAttentionFront={setOpenAttentionFront} onOpenAttentionPane={setOpenAttentionPane} onDismissAttention={dismissChildAttention} onReplyAttention={replyChildAttention} onAnswerAttention={answerChildAttention} onOpenSessionById={handleSelectSession} describeClosed={describeClosed} attention={paneEntry ? { entry: paneEntry, onDraft: onWaitingDraft, shown: attentionShown, onShow: showAttention, onHide: hideAttention, onDismiss: entry => clearSessionAttention(entry.session.id, entry.notice), onReply: replyToInbox, onAnswer: answerInbox } : undefined}>
    {place === 1 && !c.rightStarted ? <>{bar?.({ connection: null, problem: null, tokens: null })}{frame?.wait}</> : <Terminal
      key={selectedComputer?.bridgeId}
      connection={selectedComputer?.terminalGeneration}
      workspacePath={workspacePath}
      ref={terminalRef}
      transport={transport}
      sessionId={selectedSessionId}
      bridgeId={selectedSession?.bridgeId ?? null}
      isRunning={selectedSession?.status === "running" && !selectedOffline}
      offlineNotice={selectedOfflineNotice}
      waiting={selectedComputer?.waiting}
      onHurry={onHurryComputer && selectedComputer ? () => onHurryComputer(selectedComputer.bridgeId) : undefined}
      bridgeIdentity={selectedSession ? bridgeIdentities.get(selectedSession.bridgeId) : undefined}
      headerActions={sessionActionProps && <SelectedSessionActions c={c} />}
      phoneBar={phoneSessionBar}
      strip={selectedSession ? (lastUse, copy) => <UnsentReplyStrip key={`${selectedSession.bridgeId}:${selectedSession.id}`} replies={c.keepBegun.replies} answered={c.keepBegun.answered.has(selectedSession.bridgeId)} session={{ bridgeId: selectedSession.bridgeId, sessionId: selectedSession.id }} lastUse={lastUse} onCopy={copy} /> : undefined}
      bar={bar}
      sessionName={selectedSession?.name ?? selectedSession?.prompt?.slice(0, 48) ?? null}
      pullRequestUrl={selectedSession?.pullRequestUrl}
      usage={selectedSessionId ? sessionActivity.get(selectedSessionId)?.usage : undefined}
      persistedUsage={selectedSession?.usage}
      onMobileTap={() => mobileControlRef.current?.focusInput()}
      shellType={selectedSession?.shellType}
      onInterrupt={handleTerminalInterrupt}
      clipboard={sessionClipboard}
    />}
    {selectedSessionId && frame?.band[place]}
    {selectedSessionId && (
      <MobileControlBar ref={mobileControlRef} onSendInput={(data) => terminalRef.current?.sendInput(data)} onKey={(event) => terminalRef.current?.pressKey(event) ?? false} onPaste={handleMobilePaste} onHostPaste={hostPasteAvailable ? handleHostPaste : undefined} onSelectText={handleMobileSelectText} />
    )}
    </SessionWorkspace>
    </div>
  );
}
