"use client";

import { useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { BlockReason, SessionBlock, ShellType, StartFault } from "@/types";

const SHELLS: ShellType[] = [
  "claude", "cursor", "codex", "grok", "muse", "antigravity", "opencode", "pi", "omp", "kimi-code", "shell",
  "zai", "kimi", "deepseek", "fireworks",
];

const REASONS: Record<BlockReason, string> = {
  usage_limit: "usage limit",
  rate_limit: "rate limit",
  auth: "auth expired",
  crashed: "crashed",
  exited: "exited",
};

const START_FAULT: Record<StartFault, string> = { disk_full: "the disk is full", no_tmux: "tmux is missing", no_permission: "no permission", folder_missing: "the project folder is missing" };

/** In few words, for a narrow place. */
export function blockLabel(block: SessionBlock): string {
  return block.start ? "could not start" : REASONS[block.reason];
}

/** The same with the reason of a start that failed, where it is known. */
export function blockText(block: SessionBlock): string {
  return `${blockLabel(block)}${block.start?.why ? `: ${START_FAULT[block.start.why]}` : ""}`;
}

function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Local clock time at which the block ends, or an empty string when it is not known. */
export function blockResetClock(block: SessionBlock): string {
  return block.resetAt ? clock(block.resetAt) : "";
}

export function SessionBlockBadge({ block }: { block: SessionBlock }) {
  const label = blockLabel(block);
  const reset = blockResetClock(block);
  const text = reset ? `${label} · resets ${reset}` : label;
  return (
    <span
      aria-label={`Blocked: ${blockText(block)}`}
      title={block.resetAt ? `${text} (${block.resetAt})` : blockText(block)}
      style={{
        flexShrink: 0,
        fontSize: 12,
        lineHeight: 1.3,
        fontWeight: 600,
        letterSpacing: 0.2,
        color: "var(--status-pending)",
        border: "1px solid var(--status-pending)",
        borderRadius: 999,
        padding: "1px 6px",
        whiteSpace: "nowrap",
      }}
    >
      {text}
    </span>
  );
}

export interface HandoffInput {
  shellType?: string;
  model?: string;
  name?: string;
}

export function HandoffDialog({
  sessionName,
  onClose,
  onSubmit,
}: {
  sessionName: string;
  onClose: () => void;
  onSubmit: (input: HandoffInput) => Promise<void>;
}) {
  const [shell, setShell] = useState("");
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      await onSubmit({
        ...(shell ? { shellType: shell } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  };

  return createPortal(
    <div
      role="presentation"
      onMouseDown={onClose}
      style={{ position: "fixed", inset: 0, zIndex: 80, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: "max(12px, var(--safe-top)) max(12px, var(--safe-right)) max(12px, var(--safe-bottom)) max(12px, var(--safe-left))" }}
    >
      <form
        role="dialog"
        className="window"
        aria-modal="true"
        aria-label="Hand off session"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => { void submit(event); }}
        style={{ width: "min(28rem, calc(100vw - 24px))", maxHeight: "min(100vh - 24px, var(--free-height))", overflow: "auto", background: "var(--bg-base)", color: "var(--text-primary)", padding: 16, display: "flex", flexDirection: "column", gap: 12 }}
      >
        <div style={{ fontSize: 14, fontWeight: 600 }}>Hand off {sessionName}</div>
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
          Blank harness and model use the next routing pick that still has quota.
        </p>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
          Harness
          <select aria-label="Harness" value={shell} onChange={(event) => setShell(event.target.value)} style={{ minHeight: 36, fontSize: 14 }}>
            <option value="">Next available</option>
            {SHELLS.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
          </select>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
          Model
          <input aria-label="Model" value={model} onChange={(event) => setModel(event.target.value)} placeholder="Next available" style={{ minHeight: 36, fontSize: 14 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
          Name
          <input aria-label="Name" value={name} onChange={(event) => setName(event.target.value)} placeholder={`${sessionName} handoff`} style={{ minHeight: 36, fontSize: 14 }} />
        </label>
        {error && <p role="alert" style={{ margin: 0, color: "var(--status-error)", fontSize: 12 }}>{error}</p>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button type="button" onClick={onClose} style={{ minHeight: 36 }}>Cancel</button>
          <button type="submit" disabled={pending} style={{ minHeight: 36 }}>{pending ? "Handing off…" : "Hand off"}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
