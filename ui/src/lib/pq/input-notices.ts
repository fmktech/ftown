import type { TerminalInputNotice } from '../direct-transport/contract';

/** Later input is often confirmed at once, for example over a new and faster connection. The line stays long enough to be read. */
export const NOTICE_MIN_MS = 5_000;

interface Entry {
  notice: TerminalInputNotice;
  /** Later input was confirmed: the line goes as soon as it was shown long enough. */
  confirmed: boolean;
  seen: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** What each session's person still has to be told about their input. Kept while another session is shown and across reconnects. */
export class InputNotices {
  private readonly entries = new Map<string, Entry>();
  private readonly shown = new Set<string>();

  /** `cleared` is called when a confirmation ends a line, not when the person closes it. */
  constructor(private readonly cleared: (sessionId: string) => void) {}

  get(id: string): TerminalInputNotice | null { return this.entries.get(id)?.notice ?? null; }

  set(id: string, notice: TerminalInputNotice): void {
    this.dismiss(id);
    this.entries.set(id, { notice, confirmed: false, seen: false });
    if (this.shown.has(id)) this.count(id);
  }

  confirm(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.confirmed = true;
    if (entry.seen) this.clear(id);
  }

  /** The session's terminal is on the page. */
  show(id: string): void { this.shown.add(id); this.count(id); }

  hide(id: string): void {
    this.shown.delete(id);
    clearTimeout(this.entries.get(id)?.timer);
  }

  dismiss(id: string): void {
    clearTimeout(this.entries.get(id)?.timer);
    this.entries.delete(id);
  }

  dispose(): void { for (const id of [...this.entries.keys()]) this.dismiss(id); }

  private count(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.seen) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { entry.seen = true; if (entry.confirmed) this.clear(id); }, NOTICE_MIN_MS);
  }

  private clear(id: string): void { this.dismiss(id); this.cleared(id); }
}
