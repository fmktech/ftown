interface ClosableChannel { onClosed(cb: () => void): void }

/**
 * node-datachannel (<= 0.33.7) keeps a raw pointer to every DataChannel wrapper in a static set and only removes it
 * when the channel's native close callback has run; the wrapper's destructor does not. A channel object that is
 * garbage-collected before then leaves a dangling pointer that `cleanup()` (called on bridge shutdown) dereferences,
 * crashing the process. Every channel is therefore held here, with a close listener, until that callback has fired.
 *
 * Call it as soon as a channel is created or received, even if it is closed at once. A channel has only one close
 * listener: to set another one, call this again instead of `onClosed`.
 */
const liveChannels = new Set<ClosableChannel>();

export function retainChannel(dc: ClosableChannel, onClosed: () => void = () => undefined): void {
  dc.onClosed(() => { liveChannels.delete(dc); onClosed(); });
  liveChannels.add(dc);
}

/** How many channels have not reported their end yet. */
export function heldChannels(): number { return liveChannels.size; }
