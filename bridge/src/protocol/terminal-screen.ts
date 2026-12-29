/** Terminal screens a bridge sends to a viewer. Shared with the UI. */

/** RIS (full reset), sent in-band at the head of every screen, so that it is ordered after everything the viewer queued earlier. */
export const SCREEN_RESET = '\x1bc';
/**
 * Follows the reset if the bridge has tmux draw the terminal again after this screen. The screen lacks what the emulator
 * does not write out (hidden cursor, cursor shape, mouse format); tmux sends all of it. Without the mark, from an older
 * bridge or a session outside tmux, the viewer has to cause the redraw by changing the size. An OSC that no terminal
 * knows, so viewers of any version skip it.
 */
export const SCREEN_REDRAWN = '\x1b]7717;redrawn\x07';

/** In the head of the screen of a program that has ended: nothing that was typed for it may go to this terminal by itself. */
export const SCREEN_ENDED = '\x1b]7717;ended\x07';

/** What the head of a screen says, and what is behind it. */
export function readScreen(data: string): { ended: boolean; empty: boolean } {
  let rest = data;
  const take = (mark: string): boolean => { const there = rest.startsWith(mark); if (there) rest = rest.slice(mark.length); return there; };
  take(SCREEN_RESET); take(SCREEN_REDRAWN);
  const ended = take(SCREEN_ENDED);
  return { ended, empty: !rest };
}

/** Begins the visible screen after a part of the output that was skipped; the empty line above it is where that part is missing. */
export const OUTPUT_SKIPPED = '\x1b]7717;skipped\x07';
