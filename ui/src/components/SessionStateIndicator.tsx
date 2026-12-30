import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { StatusDot } from "@/lib/StatusDot";
import type { SessionStatus } from "@/types";
import { formatLastSeen, offlineLabel, type OfflineBridge } from "@/lib/session-reachability";

type Activity = SessionActivity["activity"];

const TERMINAL_STATE_LABELS = {
  completed: "Completed",
  disconnected: "Disconnected",
  pending: "Pending",
  error: "Error",
} satisfies Record<Exclude<SessionStatus, "running">, string>;

function sessionStateLabel(
  status: SessionStatus,
  activity?: Activity,
  needsInput = false,
): string {
  if (needsInput) return "Input needed";
  if (status === "running" && (activity === "thinking" || activity === "tool_use")) {
    return activity === "tool_use" ? "Using a tool" : "Thinking";
  }
  if (status === "running" && activity === "idle") return "Idle";
  if (status === "running") return "Running";
  return TERMINAL_STATE_LABELS[status];
}

interface SessionStateIndicatorProps {
  status: SessionStatus;
  activity?: Activity;
  needsInput?: boolean;
  /** Set when the session's computer is unreachable: replaces the live state with a grey offline badge. */
  offline?: OfflineBridge;
}

/** Grey "Offline 5m" badge for sessions whose computer cannot be reached; the full sentence is its accessible name. */
export function OfflineBadge({ bridge }: { bridge: OfflineBridge }) {
  const label = offlineLabel(bridge);
  return (
    <span role="status" aria-label={label} title={label} data-offline-badge=""
      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[var(--text-muted)]">
      <span className="inline-flex justify-center" style={{ minWidth: 14 }}><StatusDot kind="disconnected" pulse={false} /></span>
      <span aria-hidden="true">Offline{bridge.lastSeen ? ` ${formatLastSeen(bridge.lastSeen).replace(/ ago$/, "")}` : ""}</span>
    </span>
  );
}

/** Icon-only live state used by compact session rows. */
export function SessionStateIndicator({
  status,
  activity,
  needsInput = false,
  offline,
}: SessionStateIndicatorProps) {
  if (offline) return <OfflineBadge bridge={offline} />;
  const label = sessionStateLabel(status, activity, needsInput);

  if (needsInput) {
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-[var(--status-pending)]"
      >
        <svg width="100%" height="100%" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.4 3.2h11.2v7.5H8l-3.2 2.2v-2.2H2.4V3.2Z" strokeWidth="1.4" />
          <path d="M6.6 5.8c.2-.7.7-1 1.4-1 .9 0 1.5.5 1.5 1.2 0 1.1-1.3 1.1-1.3 2" strokeWidth="1.2" />
          <circle cx="8.2" cy="9.2" r=".65" fill="currentColor" stroke="none" />
        </svg>
      </span>
    );
  }

  if (status === "running" && (activity === "thinking" || activity === "tool_use")) {
    return (
      <span
        role="status"
        aria-label={label}
        title={label}
        className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[var(--accent-dim)] border-t-[var(--accent)]"
      />
    );
  }

  if (status === "running" && activity === "idle") {
    // Grey: amber is kept for sessions that need the user.
    return <StatusDot kind="disconnected" pulse={false} title={label} />;
  }

  return <StatusDot kind={status} pulse={false} title={label} />;
}
