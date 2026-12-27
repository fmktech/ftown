/** One message holds so much text, see `chunkData` of the connections. */
export const MESSAGE_CHARS = 32_000;
/** Small pieces that follow each other faster than this go together, over all terminals of the connection. */
export const APART_MS = 36;
/** So many may come at once after a pause. */
export const AT_ONCE = 10;
/** So many may go too early and are made up for by later ones: letters somebody types, and answers. */
const EARLY = 5;
/** What has waited so many turns longer than its own goes before the letters. */
const TURNS = 3;
/** Output that follows an input this soon may be the letter somebody has typed. */
const TYPED_MS = 300;

/**
 * Terminal output on its way to one page. Programs that print without a pause make many small pieces; here they become fewer, larger
 * messages, in order for each terminal. After a pause a piece goes at once.
 */
export class JoinedOutput {
  /** By terminal; the one that has waited longest comes first. */
  private readonly waiting = new Map<string, { pieces: string[]; length: number; since: number }>();
  private readonly typedUntil = new Map<string, number>();
  /** Messages that may go now. Below zero: some went too early. */
  private allowed = AT_ONCE;
  private countedAt: number;
  private stopWaiting?: () => void;
  /** A full message is on its way out: joining cannot save it, so it does not make the others wait for longer. */
  private full = false;
  private readonly now: () => number;

  /** `write` puts output on its way and reports each message with `sent`. `apart`: instead of APART_MS. The others are test seams. */
  constructor(private readonly write: (sessionId: string, data: string) => void, private readonly seams: { apart?(): number; now?(): number; later?(ms: number, run: () => void): () => void } = {}) {
    this.now = seams.now ?? (() => performance.now());
    this.countedAt = this.now();
  }

  private get apart(): number { return this.seams.apart?.() ?? APART_MS; }

  push(sessionId: string, data: string): void {
    let entry = this.waiting.get(sessionId);
    if (!entry) this.waiting.set(sessionId, entry = { pieces: [], length: 0, since: this.now() });
    entry.pieces.push(data); entry.length += data.length;
    this.goOn();
  }

  /** Call for each message that goes to the page, of any kind. */
  sent(): void {
    this.count();
    this.allowed = Math.max(Math.min(this.allowed, this.full ? 0 : -EARLY), this.allowed - 1);
  }

  typed(sessionId: string): void { this.typedUntil.set(sessionId, this.now() + TYPED_MS); }

  /**
   * Everything that waits goes now, because what follows says that it has gone. This is one message for each terminal, and only a few of
   * them are made up for: a page that asks often while very many terminals print gets more messages than otherwise.
   */
  flush(): void { while (this.waiting.size) this.send(this.waiting.keys().next().value!); }

  has(sessionId: string): boolean { return this.waiting.has(sessionId); }

  /** A new screen has all that waits, or the page has left this terminal. */
  forget(sessionId: string): void { this.waiting.delete(sessionId); }
  detach(sessionId: string): void { this.forget(sessionId); this.typedUntil.delete(sessionId); }

  stop(): void {
    this.stopWaiting?.(); this.stopWaiting = undefined;
    this.waiting.clear(); this.typedUntil.clear();
  }

  private count(): void {
    const now = this.now();
    this.allowed = Math.min(AT_ONCE, this.allowed + (now - this.countedAt) / this.apart);
    this.countedAt = now;
  }

  private next(): string | undefined {
    for (const [sessionId, { length }] of this.waiting) if (length >= MESSAGE_CHARS) return sessionId;
    this.count();
    if (!this.waiting.size || this.allowed <= 1 - EARLY) return undefined;
    const now = this.now(), [oldest, { since }] = this.waiting.entries().next().value!;
    if (this.allowed >= 1 || now - since >= (this.waiting.size + TURNS) * this.apart) return oldest;
    return [...this.waiting.keys()].find(sessionId => now <= (this.typedUntil.get(sessionId) ?? -Infinity));
  }

  private goOn(): void {
    while (this.waiting.size) {
      const next = this.next();
      if (next !== undefined) { this.send(next); continue; }
      // Whole milliseconds: a rest too small for the clock would never pass.
      this.stopWaiting ??= this.later(Math.ceil(Math.max(0.1, Math.min(1, 1 - this.allowed)) * this.apart), () => { this.stopWaiting = undefined; this.goOn(); });
      return;
    }
  }

  private later(ms: number, run: () => void): () => void {
    if (this.seams.later) return this.seams.later(ms, run);
    const timer = setTimeout(run, ms); timer.unref?.();
    return () => clearTimeout(timer);
  }

  /** One message of this terminal; what does not fit waits behind the other terminals. */
  private send(sessionId: string): void {
    const text = this.waiting.get(sessionId)!.pieces.join('');
    this.waiting.delete(sessionId);
    let end = text.length;
    if (end > MESSAGE_CHARS) {
      const last = text.charCodeAt(MESSAGE_CHARS - 1);
      end = last >= 0xd800 && last < 0xdc00 ? MESSAGE_CHARS - 1 : MESSAGE_CHARS; // not through the middle of a character
      this.waiting.set(sessionId, { pieces: [text.slice(end)], length: text.length - end, since: this.now() });
    }
    this.full = text.length >= MESSAGE_CHARS;
    try { this.write(sessionId, text.slice(0, end)); } finally { this.full = false; }
  }
}
