/**
 * The tool calls of one session that go on, and for each open permission question those that went on when it came. Claude does not say
 * which call it asks for, so a question is settled once all of them have finished. In doubt a question stays open until the turn ends.
 *
 * Claude reports no end of a call that a rule refuses or that Esc ends. Such a call seems to go on until its turn or its agent is over.
 */
export interface OpenCall { turn?: string; agent?: string; /** Runs an agent, and goes on as long as that. */ runsAgent?: boolean }

export class OpenCalls {
  private readonly open = new Map<string, OpenCall>();
  /** Hooks run beside each other: a quick call can report its end before its start. */
  private readonly finishedFirst = new Set<string>();
  private readonly turns: string[] = [];
  private readonly asking = new Map<string, Set<string>>();
  /** The agents that the last end of a turn named. */
  private background: string[] = [];

  /** `complete`: no call goes on yet. Otherwise the calls are known only after the end of a turn. */
  constructor(private complete: boolean, private readonly max = 500) {}

  /** Turns in their order, from the hooks of the main conversation. A message sent into a turn does not begin a new one. */
  turnSeen(turn: string | undefined): void {
    if (turn === undefined || this.turns.includes(turn)) return;
    this.turns.push(turn);
    if (this.turns.length > 50) this.turns.shift();
    this.drop(call => call.agent === undefined && call.turn !== undefined && call.turn !== turn);
  }

  started(call: string, from: OpenCall): void {
    if (this.finishedFirst.delete(call)) return;
    if (this.open.size >= this.max) { this.complete = false; this.open.clear(); this.asking.clear(); }
    this.open.set(call, from);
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

  /** Whether the question may be that of another agent (or of the main conversation) than this one. */
  mayBeOfOther(question: string, agent: string | undefined): boolean {
    return [...this.asking.get(question) ?? []].some(call => { const from = this.open.get(call); return !!from && !from.runsAgent && from.agent !== agent; });
  }

  /**
   * The turn is over, and only these tasks go on in the background. True if that settles every question. Hooks can come late: if a newer
   * turn has begun, only the calls of the main conversation in the older one are gone.
   */
  ended(turn: string | undefined, background: string[]): boolean {
    const last = turn === undefined ? -1 : this.turns.indexOf(turn);
    if (last >= 0 && last < this.turns.length - 1) {
      const over = this.turns.slice(0, last + 1);
      this.drop(call => call.turn !== undefined && over.includes(call.turn) && call.agent === undefined);
      return false;
    }
    // An agent is gone once the list no longer names it. One that was never named may have just begun.
    this.drop(({ agent }) => agent === undefined || !background.length || (this.background.includes(agent) && !background.includes(agent)));
    this.background = background;
    if (background.length) return false;
    this.asking.clear();
    return this.complete = true;
  }

  /** Forgets calls that are over. That alone settles no question. */
  private drop(over: (call: OpenCall) => boolean): void {
    for (const [id, call] of this.open) if (over(call)) {
      this.open.delete(id);
      for (const calls of this.asking.values()) calls.delete(id);
    }
  }
}
