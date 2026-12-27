"use client";

import { useVisibleSeconds } from "./StartGuard";

/** Computers that are connected while their sessions are not known. Without it the list looks as if they had none. */
export function MissingLists({ names, loading, onRetry }: { names: string[]; loading: boolean; onRetry(): void }) {
  const slow = useVisibleSeconds(1); // on a good line the sessions are there before anybody could read this
  if (loading && !slow) return null;
  const who = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  return <div className="flex flex-wrap items-center justify-between gap-x-3 px-3 py-2 text-xs text-[var(--text-muted)]">
    <p role="status">{loading ? `Sessions on ${who} are still loading…` : `The sessions on ${who} could not be loaded.`}</p>
    {!loading && <button type="button" className="btn-ghost min-h-11" onClick={onRetry}>Try again</button>}
  </div>;
}
