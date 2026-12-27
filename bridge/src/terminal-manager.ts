import xtermHeadless, { type Terminal as TerminalType } from '@xterm/headless';
import serializeAddon from '@xterm/addon-serialize';

import { isTerminalSize } from './terminal-size.js';
import { betweenSequences, catchUpScreen, cutLongLines, storedScreen } from './stored-screen.js';
import { SCREEN_RESET } from './protocol/terminal-screen.js';
import { FTOWN_XTERM_THEME } from './xterm-theme.js';

const { Terminal } = xtermHeadless;
const { SerializeAddon } = serializeAddon;

export interface ScreenData {
  lines: string[];
  totalLines: number;
  offset: number;
  limit: number;
}

export interface GrepMatch {
  lineNumber: number;
  text: string;
  before?: string[];
  after?: string[];
}

export interface GrepResult {
  matches: GrepMatch[];
  totalMatches: number;
  offset: number;
  limit: number;
}

interface ManagedTerminal {
  terminal: TerminalType;
  serializer: InstanceType<typeof SerializeAddon>;
  /** Callers waiting for the emulator to catch up; settled on parse or destroy. */
  parseWaiters: Set<() => void>;
  /** Writes that xterm has not read yet. */
  unread: number;
  /** A size that was said while output was unread. It takes effect behind that, because the program made it for the size before. */
  next?: { cols: number; rows: number };
}

function setSize({ terminal }: ManagedTerminal, { cols, rows }: { cols: number; rows: number }): void {
  terminal.resize(cols, rows);
  cutLongLines(terminal);
}

/**
 * Replay a raw pty log through a headless terminal and return the rendered,
 * human-readable text (scrollback + final screen). Unlike regex ANSI stripping,
 * this interprets cursor movement and repaints, so TUI output comes out as the
 * final screen content instead of duplicated frames or control-code residue.
 * Runs of blank lines are collapsed to one; leading/trailing blanks dropped.
 */
export async function renderRawLogToText(raw: string, cols = 120, rows = 40, scrollback = 50000): Promise<string> {
  if (!raw) return '';
  const terminal = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write(raw, resolve));
    const buffer = terminal.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      lines.push(buffer.getLine(i)?.translateToString(true).trimEnd() ?? '');
    }
    const collapsed: string[] = [];
    for (const line of lines) {
      if (line === '' && (collapsed.length === 0 || collapsed[collapsed.length - 1] === '')) continue;
      collapsed.push(line);
    }
    while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') collapsed.pop();
    return collapsed.join('\n');
  } finally {
    terminal.dispose();
  }
}

export class TerminalManager {
  private readonly terminals: Map<string, ManagedTerminal> = new Map();
  /** Fitted dimensions may precede the first PTY bytes; metadata never creates a terminal. */
  private readonly pendingSizes = new Map<string, { cols: number; rows: number }>();
  private readonly scrollback: number;
  private readonly cols: number;
  /** Asked before a screen is let go of. Returns who still needs its catch-up text. */
  onEnding?: (sessionId: string) => ((screen: string) => void) | undefined;

  constructor(scrollback = 50000, cols = 120) {
    this.scrollback = scrollback;
    this.cols = cols;
  }

  private ensureTerminal(sessionId: string): ManagedTerminal {
    let managed = this.terminals.get(sessionId);
    if (!managed) {
      const size = this.pendingSizes.get(sessionId);
      this.pendingSizes.delete(sessionId);
      const terminal = new Terminal({
        cols: size?.cols ?? this.cols,
        rows: size?.rows ?? 40,
        scrollback: this.scrollback,
        allowProposedApi: true,
        theme: FTOWN_XTERM_THEME,
      });
      const serializer = new SerializeAddon();
      terminal.loadAddon(serializer);
      managed = { terminal, serializer, parseWaiters: new Set(), unread: 0 };
      this.terminals.set(sessionId, managed);
    }
    return managed;
  }

  write(sessionId: string, data: string): void { this.feed(this.ensureTerminal(sessionId), data); }

  private feed(managed: ManagedTerminal, data: string, read?: () => void): void {
    managed.unread++;
    managed.terminal.write(data, () => { managed.unread--; read?.(); });
  }

  /**
   * xterm parses writes asynchronously: `serialize`/`getScreen` in the same turn
   * as a `write` do not contain it yet. `done` runs once the emulator holds
   * exactly the bytes written before this call — synchronously inside xterm's
   * write loop, before any later write is parsed — or immediately when the
   * session has no emulator, or when it is destroyed while waiting.
   */
  whenParsed(sessionId: string, done: () => void): void {
    const managed = this.terminals.get(sessionId);
    if (!managed) {
      done();
      return;
    }
    const settle = (): void => {
      if (managed.parseWaiters.delete(settle)) done();
    };
    managed.parseWaiters.add(settle);
    managed.terminal.write('', settle);
  }

  serialize(sessionId: string, scrollback?: number): string {
    const managed = this.terminals.get(sessionId);
    if (!managed) return '';
    return storedScreen(managed.terminal, managed.serializer, scrollback);
  }

  /**
   * Output that brings a page which missed a part to the screen of now, see `catchUpScreen`. Null while the program is in the middle
   * of a control sequence; empty without an emulator.
   */
  catchUp(sessionId: string): string | null {
    const managed = this.terminals.get(sessionId);
    if (!managed) return '';
    return betweenSequences(managed.terminal) ? catchUpScreen(managed.terminal, managed.serializer) : null;
  }

  getScreen(sessionId: string, offset = 0, limit = 1000): ScreenData {
    const managed = this.terminals.get(sessionId);
    if (!managed) {
      return { lines: [], totalLines: 0, offset, limit };
    }

    const totalLines = managed.terminal.buffer.active.length;
    const allLines: string[] = [];

    for (let i = 0; i < totalLines; i++) {
      const line = managed.terminal.buffer.active.getLine(i);
      if (line) {
        allLines.push(line.translateToString(true));
      }
    }

    const lines = allLines.slice(offset, offset + limit);
    return { lines, totalLines, offset, limit };
  }

  /**
   * All buffered terminal lines, top to bottom. Callers match under a bounded
   * regex budget (see bounded-regex.ts) rather than running a pattern here.
   */
  allLines(sessionId: string): string[] {
    const managed = this.terminals.get(sessionId);
    if (!managed) return [];
    const totalLines = managed.terminal.buffer.active.length;
    const lines: string[] = [];
    for (let i = 0; i < totalLines; i++) {
      const line = managed.terminal.buffer.active.getLine(i);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines;
  }

  replay(sessionId: string, rawLog: string): void {
    const managed = this.ensureTerminal(sessionId);
    managed.terminal.reset();
    this.feed(managed, rawLog);
  }

  /** The size said last, also while output from before it is still being read. */
  getSize(sessionId: string): { cols: number; rows: number } | undefined {
    const managed = this.terminals.get(sessionId);
    if (!managed) return undefined;
    return managed.next ? { ...managed.next } : { cols: managed.terminal.cols, rows: managed.terminal.rows };
  }

  resize(sessionId: string, cols: number, rows: number): void {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId) || !isTerminalSize(cols, rows)) return;
    const managed = this.terminals.get(sessionId);
    if (managed) {
      const size = managed.next = { cols, rows };
      const apply = (): void => {
        if (this.terminals.get(sessionId) !== managed) return;
        setSize(managed, size);
        if (managed.next === size) managed.next = undefined;
      };
      if (managed.unread) this.feed(managed, '', apply); else apply();
    } else {
      this.pendingSizes.delete(sessionId);
      this.pendingSizes.set(sessionId, { cols, rows });
      // Sessions that never produce output need only a small, bounded tuple;
      // keep recent requests without allocating emulator buffers for them.
      if (this.pendingSizes.size > 256) this.pendingSizes.delete(this.pendingSizes.keys().next().value!);
    }
  }

  destroy(sessionId: string): void {
    this.pendingSizes.delete(sessionId);
    const managed = this.terminals.get(sessionId);
    if (managed) {
      const deliver = this.onEnding?.(sessionId);
      this.terminals.delete(sessionId);
      // The last output may not be in the emulator yet.
      if (deliver) managed.terminal.write('', () => {
        try {
          deliver(betweenSequences(managed.terminal) ? catchUpScreen(managed.terminal, managed.serializer)
            : SCREEN_RESET + storedScreen(managed.terminal, managed.serializer, 0));
        } finally { managed.terminal.dispose(); }
      });
      else managed.terminal.dispose();
      for (const settle of [...managed.parseWaiters]) settle();
    }
  }

  has(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }
}
