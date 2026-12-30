import type { Session, SessionCard } from "@/types";
import { createTurns } from "./session-turns";

type Kept = SessionCard["reviewDismissed"];
/** `card` is the one shown while a wish is on its way, `kept` what the computer said of it. */
interface Wish { card?: SessionCard; kept?: Kept }
const keyOf = ({ id, card }: Session) => card?.reviewId ? JSON.stringify([id, card.reviewId]) : "";

/** Dismiss and Undo of a review: only the last press counts (session-turns.ts). It belongs to the list of agents: closing the map ends no wish. */
export function createReviewWishes(update: (change: (rows: Session[]) => Session[]) => void) {
  const open = new Map<string, Wish>(), turns = createTurns<boolean>();
  /** While a wish is on its way, a row says nothing about it: an answer to an earlier press must not be taken for one to the last. */
  const quiet = (rows: Session[]): Session[] => !open.size ? rows : rows.map(row => {
    const wish = open.get(keyOf(row));
    if (!wish || row.card === wish.card) return row;
    wish.kept = row.card!.reviewDismissed; wish.card = { ...row.card!, reviewDismissed: undefined };
    return { ...row, card: wish.card };
  });
  const ask = (session: Session, dismissed: boolean, send: (dismissed: boolean) => Promise<{ kept: Kept } | undefined>): Promise<void> => {
    const key = keyOf(session); if (!key) return Promise.resolve();
    if (!open.has(key)) { open.set(key, {}); update(rows => rows); }
    const wish = open.get(key)!;
    return turns.ask(key, dismissed, async wanted => { const answer = await send(wanted); if (answer) wish.kept = answer.kept; }, () => {
      open.delete(key);
      update(rows => rows.map(row => wish.card && row.card === wish.card ? { ...row, card: { ...row.card, reviewDismissed: wish.kept } } : row));
    });
  };
  return { ask, quiet };
}
