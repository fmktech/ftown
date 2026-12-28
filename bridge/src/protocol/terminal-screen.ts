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

/** Begins the visible screen after a part of the output that was skipped; the empty line above it is where that part is missing. */
export const OUTPUT_SKIPPED = '\x1b]7717;skipped\x07';
