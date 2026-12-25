/**
 * The tool calls of one session that go on, and for each open permission question those that went on when it came. Claude does not say
 * which call it asks for, so a question is settled once all of them have finished. In doubt a question stays open until the turn ends.
 */
export class OpenCalls {
  private readonly open = new Map<string, string | undefined>();
  /** Hooks run beside each other: a quick call can report its end before its start. */
  private readonly finishedFirst = new Set<string>();
  private readonly turns: string[] = [];
  private readonly asking = new Map<string, Set<string>>();

  /** `complete`: no call goes on yet. Otherwise the calls are known only after the end of a turn. */
  constructor(private complete: boolean, private readonly max = 500) {}

  /** Turns in their order, from the hooks of the main conversation. */
  turnSeen(turn: string | undefined): void {
    if (turn === undefined || this.turns.includes(turn)) return;
    this.turns.push(turn);
    if (this.turns.length > 50) this.turns.shift();
  }

  started(call: string, turn: string | undefined): void {
    if (this.finishedFirst.delete(call)) return;
    if (this.open.size >= this.max) { this.complete = false; this.open.clear(); this.asking.clear(); }
    this.open.set(call, turn);
  }

  /** Returns the questions that this settles. */
  finished(call: string): string[] {
    if (!this.open.delete(call)) {
      if (this.finishedFirst.size >= this.max) this.finishedFirst.clear();
      this.finishedFirst.add(call);
    }
    const settled = [...this.asking].filter(([, calls]) => calls.delete(call) && !calls.size).map(([question]) => question);
    for (const question of settled) this.asking.delete(question);
    return settled;
  }

  asked(question: string): void {
    if (this.complete && this.open.size) this.asking.set(question, new Set(this.open.keys()));
    else this.asking.delete(question);
  }

  /**
   * The turn is over and nothing goes on. False if a newer turn has begun: hooks can come late, and then only the calls of the older
   * turn are gone, while a question may belong to the newer one.
   */
  ended(turn: string | undefined): boolean {
    const last = turn === undefined ? -1 : this.turns.indexOf(turn);
    if (last >= 0 && last < this.turns.length - 1) {
      const over = this.turns.slice(0, last + 1);
      for (const [call, of] of this.open) if (of !== undefined && over.includes(of)) {
        this.open.delete(call);
        for (const calls of this.asking.values()) calls.delete(call);
      }
      return false;
    }
    this.open.clear();
    this.asking.clear();
    return this.complete = true;
  }
}
