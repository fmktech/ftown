import type { ReactNode } from "react";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { isWithParentNotice } from "@/lib/hook-events";
import type { OfflineBridge } from "@/lib/session-reachability";
import type { Session, SessionCard } from "@/types";
import { blockResetClock, blockReasonLabel } from "./SessionBlockBadge";
import { cardStateLabel, cardStateStyle } from "./SessionCardChip";
import { SessionStateIndicator } from "./SessionStateIndicator";

const AMBER = "var(--status-pending)";
const RED = "var(--status-error)";
const MUTED = "var(--text-muted)";
const BLOCK_TEXT = { usage_limit: "Usage limit", rate_limit: "Rate limit", auth: "Login expired", crashed: "Crashed", exited: "Exited" } as const;

interface RowStatus {
  icon: ReactNode;
  text: string;
  color: string;
  /** The icon already says the same words, so the text is not read out twice. */
  spoken?: boolean;
  /** Longer wording for the tooltip. */
  title?: string;
  /** The session waits for the user: its row is marked at the left edge. */
  waits?: boolean;
}

function Glyph({ label, children }: { label: string; children: ReactNode }) {
  return <span role="img" aria-label={label} title={label}>{children}</span>;
}

function cardProgress(card?: SessionCard): string {
  return card?.progress && card.progress.total > 0 && card.state !== "done" ? `${card.progress.done}/${card.progress.total}` : "";
}

/** The one thing to know about a session, most urgent first. */
export function sessionRowStatus(session: Session, activity?: SessionActivity, offline?: OfflineBridge): RowStatus {
  const { block, card, status } = session;
  const live = <SessionStateIndicator status={status} activity={activity?.activity} />;
  if (offline) return { icon: <SessionStateIndicator status={status} offline={offline} />, text: "", color: MUTED };

  const notice = activity?.attention;
  const withParent = notice !== undefined && isWithParentNotice(notice);
  if (notice && !withParent) {
    return { icon: <SessionStateIndicator status={status} needsInput />, text: notice.title, color: AMBER, waits: true };
  }
  if (block) {
    const reset = blockResetClock(block);
    return { icon: <Glyph label={`Blocked: ${blockReasonLabel(block.reason)}`}>!</Glyph>, color: AMBER, waits: true,
      // The reset time matters most and a narrow sidebar has about 17 characters; the icon names the kind of limit.
      text: reset ? `Limit until ${reset}` : BLOCK_TEXT[block.reason] };
  }
  if (status === "error") return { icon: live, text: card?.state === "failed" ? card.headline : "Error", color: RED, spoken: card?.state !== "failed", waits: true };

  const declared = card && (() => {
    const progress = cardProgress(card);
    const label = [cardStateLabel(card.state), progress].filter(Boolean).join(" ");
    const { icon, color } = cardStateStyle(card.state);
    const headline = card.headline || (card.state === "blocked" ? card.blockedOn?.text : "") || label;
    return { icon: <Glyph label={label}>{icon}</Glyph>, text: headline, color, title: `${label}: ${headline}` };
  })();
  if (declared && card.state === "failed") return { ...declared, waits: true };
  if (status === "completed") return declared ? { ...declared, icon: live, color: MUTED } : { icon: live, text: "Completed", color: MUTED, spoken: true };
  if (withParent) return { icon: live, text: "With parent", color: MUTED, title: `With parent: ${notice.title}` };
  if (activity?.activity === "thinking" || activity?.activity === "tool_use") {
    return { ...declared, icon: live, text: declared?.text ?? "Working", color: "var(--text-secondary)" };
  }
  if (declared && card.state !== "working") return declared;
  if (activity?.activity === "idle") return { icon: live, text: declared ? `Idle · ${declared.text}` : "Idle", color: MUTED, spoken: !declared, title: declared?.title };
  if (declared) return { ...declared, icon: live, color: "var(--text-secondary)" };
  return { icon: live, text: { running: "Running", pending: "Starting", disconnected: "Disconnected" }[status], color: MUTED, spoken: true };
}

/** Status half of a session row's second line: icon and one short text. */
export function SessionRowStatus({ status, progress }: { status: RowStatus; progress?: SessionCard }) {
  const done = cardProgress(progress);
  return <span data-row-status="" title={status.title ?? (status.text || undefined)} className="flex min-w-0 items-center gap-1.5" style={{ color: status.color }}>
    <span className="inline-flex shrink-0 items-center justify-center" style={{ minWidth: 14 }}>{status.icon}</span>
    {status.text && <span className="truncate" aria-hidden={status.spoken || undefined}>{status.text}</span>}
    {done && <span className="sr-only">{done} done</span>}
  </span>;
}
