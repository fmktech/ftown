"use client";

import type { KeptWorktree } from "@/lib/kept-worktrees";

/** The answer to the person's own Remove, so it may take a line; it opens nothing and leaves the keyboard where it is. */
export function KeptWorktreesNotice({ list, onClose, map }: { list: readonly KeptWorktree[]; onClose: () => void; map: boolean }) {
  if (!list.length) return null;
  const where = ({ path, reason }: KeptWorktree) => <><span className="select-text">{path}</span> ({reason})</>;
  return (
    <div role="status" data-testid="kept-worktrees" className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2 text-sm"
      style={map ? undefined : { paddingTop: "max(8px, var(--safe-top))" }}>
      <div className="max-h-28 min-w-0 self-center overflow-y-auto" style={{ overflowWrap: "anywhere" }}>
        {list.length === 1 ? <p>“{list[0].name}” was removed. Its worktree stays: {where(list[0])}</p>
          : <><p>{list.length} agents were removed. Their worktrees stay:</p><ul>{list.map(kept => <li key={kept.id}>“{kept.name}”: {where(kept)}</li>)}</ul></>}
        <p className="text-xs text-[var(--text-muted)]">To remove {list.length === 1 ? "it" : "one"} all the same: “ftown worktrees remove” with this path, on its computer.</p>
      </div>
      <button type="button" className="btn-ghost min-h-11 shrink-0 px-3" onMouseDown={event => event.preventDefault()} onClick={onClose}>Dismiss</button>
    </div>
  );
}
