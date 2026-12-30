"use client";

import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { TabMark, TabWords } from "./TabMark";

/** Brings what waits, or the preview, to the front of a phone. The item of a child or of a link is opened with it. */
export function showPane(c: DashboardController) {
  if (!c.previewOpen && !c.attentionShown) { if (c.openAttentionId) c.setOpenAttentionFront(true); else if (c.paneItemId) c.setOpenAttention({ id: c.paneItemId, front: true }); }
  c.handleMobileTabSwitch("preview");
}

/** The tabs of today's page on a phone. The map has them in its one bar (map/StageBar.tsx). */
export function PhoneTabs({ c }: { c: DashboardController }) {
  const { attentionShown, handleMobileTabSwitch, mobileTab, openAttentionPane, openBoard, previewNew, previewOpen, reviewOpen, selectedHasChildren, sidePaneOpen, waitingCount } = c;
  const waits = attentionShown || openAttentionPane === "shown" || !previewOpen;
  const mark = mobileTab === "preview" ? null : waits ? { count: 1, words: "1 waiting" } : previewNew ? { words: "New preview" } : null;
  return !openBoard && <div
      className="flex md:hidden shrink-0 classic-type" role="tablist" aria-label="Workspace navigation" onKeyDown={event => {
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
        Workspace{waitingCount > 0 && mobileTab !== "sessions" ? <span aria-hidden="true" className="mobile-tab-inbox-badge">{waitingCount}</span> : null}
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
        onClick={() => showPane(c)}>
        {waits ? "Waiting" : "Preview"}{mark && <TabMark count={mark.count} />}
      </button>}
      {sidePaneOpen && mark && <TabWords id="mobile-tab-mark" words={mark.words} />}
      {reviewOpen && <button className={`mobile-tab ${mobileTab === "review" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "review" ? 0 : -1} aria-selected={mobileTab === "review"} aria-controls="session-review-panel" onClick={() => handleMobileTabSwitch("review")}>PR review</button>}
    </div>;
}
