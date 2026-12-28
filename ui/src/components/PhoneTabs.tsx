"use client";

import type { DashboardController } from "@/hooks/dashboard/useDashboardController";

/** The tabs on a phone. With the map as the page its bar leads back, so they are there only when the agent has more than a terminal. */
export function PhoneTabs({ c, map = false, count }: { c: DashboardController; map?: boolean; /** What waits, as the page counts it. */ count?: number | null }) {
  const {
    attentionShown, handleMobileTabSwitch, mobileTab, openAttentionId, openAttentionPane, openBoard, paneItemId, previewOpen, reviewOpen, selectedHasChildren,
    setOpenAttention, setOpenAttentionFront, sidePaneOpen,
  } = c;
  const waitingCount = count ?? c.waitingCount;
  if (map && mobileTab === "terminal" && !selectedHasChildren && !sidePaneOpen && !reviewOpen) return null;
  return !openBoard && <div
      className="flex md:hidden shrink-0" role="tablist" aria-label="Workspace navigation" onKeyDown={event => {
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
      {sidePaneOpen && <button className={`mobile-tab ${mobileTab === "preview" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "preview" ? 0 : -1} aria-selected={mobileTab === "preview"} aria-controls="session-preview-panel" onClick={() => { if (!previewOpen && !attentionShown) { if (openAttentionId) setOpenAttentionFront(true); else if (paneItemId) setOpenAttention({ id: paneItemId, front: true }); } handleMobileTabSwitch("preview"); }}>{attentionShown || openAttentionPane === "shown" || !previewOpen ? "Waiting" : "Preview"}</button>}
      {reviewOpen && <button className={`mobile-tab ${mobileTab === "review" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "review" ? 0 : -1} aria-selected={mobileTab === "review"} aria-controls="session-review-panel" onClick={() => handleMobileTabSwitch("review")}>PR review</button>}
    </div>;
}
