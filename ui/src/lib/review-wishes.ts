import type { Session, SessionCard } from "@/types";

type Kept = SessionCard["reviewDismissed"];
/** What the person wants of one review last. `card` is the one shown meanwhile, `kept` what the computer said of it. */
interface Wish { dismissed: boolean; presses: number; card?: SessionCard; kept?: Kept; done: Promise<void> }
const keyOf = ({ id, card }: Session) => card?.reviewId ? JSON.stringify([id, card.reviewId]) : "";

/**
 * Dismiss, Undo and Dismiss pressed quickly are three commands, and commands may overtake each other on the way. So one review has one command
 * on the way at a time, and after its answer only the person's last wish is sent. It belongs to the list of agents: closing the map ends no wish.
 */
export function createReviewWishes(update: (change: (rows: Session[]) => Session[]) => void) {
  const open = new Map<string, Wish>();
  /** While a wish is on its way, a row says nothing about it: an answer to an earlier press must not be taken for one to the last. */
  const quiet = (rows: Session[]): Session[] => !open.size ? rows : rows.map(row => {
    const wish = open.get(keyOf(row));
    if (!wish || row.card === wish.card) return row;
    wish.kept = row.card!.reviewDismissed; wish.card = { ...row.card!, reviewDismissed: undefined };
    return { ...row, card: wish.card };
  });
  const run = async (key: string, wish: Wish, send: (dismissed: boolean) => Promise<{ kept: Kept } | undefined>) => {
    try {
      for (;;) {
        const { dismissed, presses } = wish;
        try { const answer = await send(dismissed); if (answer) wish.kept = answer.kept; if (wish.dismissed === dismissed) return; }
        // Without an answer nobody knows what the computer has kept, so a later press is sent even if it wants the same.
        catch (error) { if (wish.presses === presses) throw error; }
      }
    } finally {
      open.delete(key);
      update(rows => rows.map(row => wish.card && row.card === wish.card ? { ...row, card: { ...row.card, reviewDismissed: wish.kept } } : row));
    }
  };
  /** Fails only for the last press: nobody waits for what an earlier one wanted. */
  const ask = (session: Session, dismissed: boolean, send: Parameters<typeof run>[2]): Promise<void> => {
    const key = keyOf(session); if (!key) return Promise.resolve();
    let wish = open.get(key);
    if (wish) { wish.dismissed = dismissed; wish.presses++; }
    else { wish = { dismissed, presses: 1, done: Promise.resolve() }; open.set(key, wish); update(rows => rows); wish.done = run(key, wish, send); }
    const mine = wish, press = wish.presses;
    return mine.done.catch(error => { if (mine.presses === press) throw error; });
  };
  return { ask, quiet };
}
