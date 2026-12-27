interface ClosableChannel {
  onClosed(cb: () => void): void;
  isOpen(): boolean;
  close(): void;
  getId?(): number;
}

/** What `getId` says of a channel that has no stream on a connection yet: -1 in 16 bits without a sign. */
const NO_STREAM = 65_535;
const hasStream = (dc: ClosableChannel) => { const id = dc.getId?.() ?? NO_STREAM; return id >= 0 && id !== NO_STREAM; };

/**
 * node-datachannel (<= 0.33.7) keeps a raw pointer to every DataChannel wrapper in a static set and only removes it
 * when the channel's native close callback has run; the wrapper's destructor does not. A channel object that is
 * garbage-collected before then leaves a dangling pointer that `cleanup()` (called on bridge shutdown) dereferences,
 * crashing the process. Every channel is therefore held here, with a close listener, until that callback has fired.
 *
 * The library tells the end of a channel once, to the listener of that moment, and does not repeat it. It is lost when
 * - the channel closes before it is handed over: then nothing can bring it back;
 * - another listener is set while it is on its way: so the native listener is set once, and only ours changes;
 * - `close()` is called while the library is closing the channel on its own thread, because that drops the listeners
 *   first: so channels are closed with `closeChannel`.
 */
const liveChannels = new Map<ClosableChannel, () => void>();
/** Channels whose end was lost. The library keeps its pointer until `cleanup()`, so they are held until then as well. */
const lostChannels = new Set<ClosableChannel>();

/**
 * Call it as soon as a channel is created or received, even if it is closed at once. A channel has only one close
 * listener: to set another one, call this again instead of `onClosed`.
 */
export function retainChannel(dc: ClosableChannel, onClosed: () => void = () => undefined): void {
  if (!liveChannels.has(dc)) dc.onClosed(() => { lostChannels.delete(dc); ended(dc); });
  liveChannels.set(dc, onClosed);
}

/** `retainChannel` for a channel that the other side opened. It is open when it is handed over, or closed already. */
export function retainReceivedChannel(dc: ClosableChannel, onClosed?: () => void): void {
  retainChannel(dc, onClosed);
  if (hasStream(dc) && !dc.isOpen()) setImmediate(() => { if (liveChannels.has(dc)) closeNow(dc); });
}

/** Closes a channel that is held here. Its connection has to be closed too, unless the channel is open. */
export function closeChannel(dc: ClosableChannel): void {
  try {
    // It is closing already, or its connection will close it. Either way its end is told, if nobody interferes.
    if (!dc.isOpen() && hasStream(dc)) return;
  } catch { return; /* It has ended. */ }
  closeNow(dc);
}

function closeNow(dc: ClosableChannel): void {
  try { dc.close(); } catch { /* It has ended. */ }
  // From here on the library calls nothing new. What it has called is delivered by the next turn of the event loop, and the second
  // of these surely comes after a whole one.
  setImmediate(() => setImmediate(() => {
    if (!liveChannels.has(dc)) return;
    lostChannels.add(dc);
    ended(dc);
  }));
}

function ended(dc: ClosableChannel): void {
  const onClosed = liveChannels.get(dc);
  liveChannels.delete(dc);
  onClosed?.();
}

/** How many channels have not reported their end yet, but still can. */
export function heldChannels(): number { return liveChannels.size; }
/** How many channels are held until the process ends, because their end was lost. */
export function lostChannelCount(): number { return lostChannels.size; }
