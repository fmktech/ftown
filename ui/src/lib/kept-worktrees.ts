/** A worktree that stays although its agent was removed, because something in it would be lost. */
export interface KeptWorktree { id: string; name: string; path: string; reason: string }

/** Another computer wrote it: nothing in it may turn the text of the line around. */
const plain = (text: string, most: number) => { const clean = [...text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")]; return clean.length > most ? `${clean.slice(0, most - 1).join("")}…` : clean.join(""); };

/** What the answer to Remove says about it. Null: nothing stays, or an ftown before 0.30.162, which does not say. */
export function keptWorktree(id: string, name: string, answer: unknown): KeptWorktree | null {
  const outcome = (answer as { worktreeOutcome?: { action?: unknown; reason?: unknown; path?: unknown } | null } | null | undefined)?.worktreeOutcome;
  if (outcome?.action !== "retained" || typeof outcome.path !== "string" || typeof outcome.reason !== "string" || outcome.reason === "worktree missing") return null;
  return { id, name, path: plain(outcome.path, 1_000), reason: plain(outcome.reason, 600) };
}
