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

/** Lines above the last screen of an ended program that are kept with it. */
const LAST_LINES = 1000;
/** Limits for these screens, in bytes as they are sent: of one, of all together, and their number. */
export const LAST_BYTES = 256 * 1024, LAST_BYTES_ALL = 2 * 1024 * 1024, LAST_SCREENS = 32;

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

/** A long history gives way to the screen alone. */
function lastText({ terminal, serializer }: ManagedTerminal): string {
  for (const lines of [LAST_LINES, 0]) {
    const text = storedScreen(terminal, serializer, lines);
    if (Buffer.byteLength(text) <= LAST_BYTES) return text;
  }
  return '';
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
  /** Said before the first output, or left by a program that has ended: the next one begins with it. Never creates a terminal. */
  private readonly pendingSizes = new Map<string, { cols: number; rows: number }>();
  /** Programs that have ended, until their last output is read, and then their last screens, the oldest first. Only in memory. */
  private readonly ending = new Map<string, ManagedTerminal>();
  private readonly last = new Map<string, { screen: string; bytes: number }>();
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
      this.forgetLast(sessionId);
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
    const managed = this.terminals.get(sessionId) ?? this.ending.get(sessionId);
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

  /** The size said last, also while output from before it is still being read, and also without a program: the next one is started with it. */
  getSize(sessionId: string): { cols: number; rows: number } | undefined {
    const managed = this.terminals.get(sessionId), pending = this.pendingSizes.get(sessionId);
    if (!managed) return pending && { ...pending };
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
    } else this.keepSize(sessionId, { cols, rows });
  }

  /** A page that stays says its size only when that changes. */
  private withSize(sessionId: string, change: () => void): void {
    const size = this.getSize(sessionId);
    change();
    if (size) this.keepSize(sessionId, size);
  }

  private keepSize(sessionId: string, size: { cols: number; rows: number }): void {
    this.pendingSizes.delete(sessionId);
    this.pendingSizes.set(sessionId, size);
    // Sessions that never produce output need only a small, bounded tuple;
    // keep recent requests without allocating emulator buffers for them.
    if (this.pendingSizes.size > 256) this.pendingSizes.delete(this.pendingSizes.keys().next().value!);
  }

  /** The program has ended: its emulator goes, its last screen stays for pages that come later, and its size for the next program. */
  end(sessionId: string): void { this.withSize(sessionId, () => this.letGo(sessionId, true)); }

  /** Its text goes, and its program can go on. */
  clear(sessionId: string): void { this.withSize(sessionId, () => this.letGo(sessionId, false)); }

  /** Nothing of it stays. */
  destroy(sessionId: string): void { this.letGo(sessionId, false); }

  private letGo(sessionId: string, keep: boolean): void {
    this.pendingSizes.delete(sessionId);
    const managed = this.terminals.get(sessionId);
    if (managed || !keep) this.forgetLast(sessionId);
    if (!managed) return;
    const deliver = this.onEnding?.(sessionId);
    this.terminals.delete(sessionId);
    if (keep) this.ending.set(sessionId, managed);
    const settleAll = (): void => { for (const settle of [...managed.parseWaiters]) settle(); };
    // The last output may not be in the emulator yet.
    if (deliver || keep) managed.terminal.write('', () => {
      try {
        deliver?.(betweenSequences(managed.terminal) ? catchUpScreen(managed.terminal, managed.serializer)
          : SCREEN_RESET + storedScreen(managed.terminal, managed.serializer, 0));
      } finally {
        if (this.ending.get(sessionId) === managed) { this.ending.delete(sessionId); this.keepLast(sessionId, lastText(managed)); }
        managed.terminal.dispose();
        settleAll();
      }
    });
    else managed.terminal.dispose();
    // Who waits for an ending program waits until its last output is read.
    if (!keep) settleAll();
  }

  private keepLast(sessionId: string, screen: string): void {
    if (!screen) return;
    this.last.set(sessionId, { screen, bytes: Buffer.byteLength(screen) });
    let all = 0;
    for (const { bytes } of this.last.values()) all += bytes;
    for (const [oldest, { bytes }] of this.last) {
      if (all <= LAST_BYTES_ALL && this.last.size <= LAST_SCREENS) break;
      this.last.delete(oldest); all -= bytes;
    }
  }

  /** The screen a program had when it ended; empty when it is not kept. */
  lastScreen(sessionId: string): string {
    const managed = this.ending.get(sessionId);
    return managed ? lastText(managed) : this.last.get(sessionId)?.screen ?? '';
  }

  forgetLast(sessionId: string): void { this.ending.delete(sessionId); this.last.delete(sessionId); }

  has(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }
}
