"use client";

import { useRef } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { TabMark, TabWords } from "./TabMark";

/** The tabs on a phone. With the map as the page its bar leads back, so they are there only when the agent has more than a terminal. */
export function PhoneTabs({ c, map = false, count }: { c: DashboardController; map?: boolean; /** What waits, as the page counts it. */ count?: number | null }) {
  const {
    attentionShown, handleMobileTabSwitch, mobileTab, openAttentionId, openAttentionPane, openBoard, paneItemId, previewNew, previewOpen, reviewOpen, selectedHasChildren,
    setOpenAttention, setOpenAttentionFront, sidePaneOpen, selectedSessionId, typing,
  } = c;
  const waitingCount = count ?? c.waitingCount;
  // The row neither comes nor goes while somebody types into the terminal: its size would change.
  const needed = !map || mobileTab !== "terminal" || selectedHasChildren || sidePaneOpen || reviewOpen, before = useRef({ id: selectedSessionId, row: needed });
  if (!typing || mobileTab !== "terminal" || before.current.id !== selectedSessionId) before.current = { id: selectedSessionId, row: needed };
  if (!before.current.row) return null;
  const waits = attentionShown || openAttentionPane === "shown" || !previewOpen;
  const mark = mobileTab === "preview" ? null : waits ? { count: 1, words: "1 waiting" } : previewNew ? { words: "New preview" } : null;
  return !openBoard && <div
      className={`flex md:hidden shrink-0 ${map ? "" : "classic-type"}`} role="tablist" aria-label="Workspace navigation" onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (Math.max(0, index) + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
        event.preventDefault(); tabs[next]?.focus(); tabs[next]?.click();
      }}
      style={{
        borderBottom: "1px solid var(--border-muted)",
        background: "var(--bg-surface)",
      }}
    >
      <button
        className={`mobile-tab ${mobileTab === "sessions" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "sessions" ? 0 : -1} aria-selected={mobileTab === "sessions"}
        aria-describedby={waitingCount > 0 && mobileTab !== "sessions" ? "mobile-tab-inbox-waiting" : undefined}
        onClick={() => handleMobileTabSwitch("sessions")}
      >
        {map ? "Map" : "Workspace"}{waitingCount > 0 && mobileTab !== "sessions" ? <span aria-hidden="true" className="mobile-tab-inbox-badge">{waitingCount}</span> : null}
      </button>
      {waitingCount > 0 && mobileTab !== "sessions" ? <span id="mobile-tab-inbox-waiting" className="inbox-visually-hidden">{waitingCount} waiting</span> : null}
      {selectedHasChildren && <button
        className={`mobile-tab ${mobileTab === "overview" ? "mobile-tab-active" : ""}`}
        role="tab" tabIndex={mobileTab === "overview" ? 0 : -1} aria-selected={mobileTab === "overview"} aria-controls="session-overview-panel"
        onClick={() => handleMobileTabSwitch("overview")}
      >
        Overview
      </button>}
      <button
        className={`mobile-tab ${mobileTab === "terminal" ? "mobile-tab-active" : ""}`}
        role="tab" tabIndex={mobileTab === "terminal" ? 0 : -1} aria-selected={mobileTab === "terminal"} aria-controls="session-terminal-panel"
        onClick={() => handleMobileTabSwitch("terminal")}
      >
        Terminal
      </button>
      {sidePaneOpen && <button className={`mobile-tab ${mobileTab === "preview" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "preview" ? 0 : -1} aria-selected={mobileTab === "preview"} aria-controls="session-preview-panel" aria-describedby={mark ? "mobile-tab-mark" : undefined}
        onClick={() => { if (!previewOpen && !attentionShown) { if (openAttentionId) setOpenAttentionFront(true); else if (paneItemId) setOpenAttention({ id: paneItemId, front: true }); } handleMobileTabSwitch("preview"); }}>
        {waits ? "Waiting" : "Preview"}{mark && <TabMark count={mark.count} />}
      </button>}
      {sidePaneOpen && mark && <TabWords id="mobile-tab-mark" words={mark.words} />}
      {reviewOpen && <button className={`mobile-tab ${mobileTab === "review" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "review" ? 0 : -1} aria-selected={mobileTab === "review"} aria-controls="session-review-panel" onClick={() => handleMobileTabSwitch("review")}>PR review</button>}
    </div>;
}
