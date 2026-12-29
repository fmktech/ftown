/**
 * All terminals of a page are on one connection: a fault of one of them must not end it. Each terminal's fault is logged once, and
 * never with what was typed or shown.
 */
export class TerminalFaults {
  private readonly told = new Set<string>();

  run<T>(what: string, sessionId: string, call: () => T): T | undefined {
    try { return call(); } catch (error) {
      if (!this.told.has(sessionId)) console.error(`[Bridge] ${what} failed for the terminal of ${sessionId}: ${kindOf(error)}`);
      this.told.add(sessionId);
      return undefined;
    }
  }

  forget(sessionId: string): void { this.told.delete(sessionId); }
}

function kindOf(error: unknown): string { return error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.name : typeof error; }
