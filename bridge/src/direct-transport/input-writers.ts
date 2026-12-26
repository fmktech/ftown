import type { DirectMessage } from '../protocol/direct-transport.js';

/** A writer whose connection has ended is kept this long: longer than a page keeps input that was not confirmed. */
export const WRITER_KEPT_MS = 10 * 60_000;
/** Of one device, for all its terminals. */
export const MAX_WRITERS = 256;

type Written = Extract<DirectMessage, { kind: 'written' }>;
type Attach = Omit<Extract<DirectMessage, { kind: 'attach' }>, 'kind'>;
type Input = Omit<Extract<DirectMessage, { kind: 'input' }>, 'kind'>;

interface Writer {
  sessionId: string;
  id: string;
  /** Which start of the session's terminal it wrote to. */
  start: number;
  /** The newest attach, and the connection it came over: the only one input is taken from. */
  a: number;
  line: object | undefined;
  /** The last input that was handed to the terminal. */
  n: number;
  /** Input was refused: nothing more until the next attach, because everything on its way has a wrong number. */
  closed: boolean;
  /** When its connection ended. */
  left: number;
}

const whole = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;

/**
 * Each terminal on a page numbers its input. The computer writes each number once and in order, and answers every attach with the last
 * one it wrote. An attach is also a fence: what an older connection still delivers is written nowhere, so the answer is final and the
 * page can send the rest again. One for all kinds of direct connections, because a terminal changes between them. In memory only.
 */
export class InputWriters {
  private readonly devices = new Map<string, Map<string, Writer>>();
  /** Sessions a connection numbers input for. Without a number it can only be input from before a fence. */
  private readonly numbered = new WeakMap<object, Set<string>>();

  constructor(private readonly deps: {
    /** False: nothing was written. */
    write(sessionId: string, data: string): boolean;
    /** Another number when a new terminal was started under the same id. */
    startOf(sessionId: string): number;
    now?(): number;
  }) {}

  private now(): number { return this.deps.now?.() ?? performance.now(); }

  /** Returns what the connection answers at once, before the screen. */
  attach(line: object, device: string, { sessionId, writer: id, a, sent }: Attach): Written | undefined {
    if (id === undefined) { this.numbered.get(line)?.delete(sessionId); return undefined; }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(id) || !whole(a, 1) || !whole(sent, 0)) return undefined;
    let sessions = this.numbered.get(line);
    if (!sessions) this.numbered.set(line, sessions = new Set());
    sessions.add(sessionId);
    const key = JSON.stringify([sessionId, id]), start = this.deps.startOf(sessionId);
    let writers = this.devices.get(device);
    if (!writers) this.devices.set(device, writers = new Map());
    this.forget(writers);
    const known = writers.get(key);
    // It was sent before the attach that is answered already.
    if (known && a <= known.a) return undefined;
    if (known && known.start === start) {
      known.a = a; known.line = line; known.closed = false;
      return { kind: 'written', sessionId, writer: id, a, n: known.n };
    }
    writers.delete(key);
    if (sent > 0 || !this.room(writers)) return { kind: 'written', sessionId, writer: id, a, n: 0, unknown: true };
    writers.set(key, { sessionId, id, start, a, line, n: 0, closed: false, left: 0 });
    return { kind: 'written', sessionId, writer: id, a, n: 0 };
  }

  /** Call where nothing is awaited any more. Returns what the connection answers: only the first refusal is told. */
  input(line: object, device: string, { sessionId, writer: id, n, data }: Input): Written | undefined {
    if (id === undefined) {
      if (!this.numbered.get(line)?.has(sessionId)) this.deps.write(sessionId, data);
      return undefined;
    }
    const writer = this.devices.get(device)?.get(JSON.stringify([sessionId, id]));
    if (!writer) return typeof id === 'string' ? { kind: 'written', sessionId, writer: id, a: 0, n: 0, unknown: true } : undefined;
    if (writer.line !== line || writer.closed) return undefined;
    if (n === writer.n + 1 && writer.start === this.deps.startOf(sessionId) && this.deps.write(sessionId, data)) { writer.n = n; return undefined; }
    writer.closed = true;
    return { kind: 'written', sessionId, writer: id, a: writer.a, n: writer.n };
  }

  /** The page left the terminal. */
  detach(line: object, sessionId: string): void { this.release(line, sessionId); }

  /** The connection ended. */
  end(line: object): void { this.release(line); }

  private release(line: object, sessionId?: string): void {
    for (const writers of this.devices.values()) for (const writer of writers.values()) {
      if (writer.line === line && (sessionId === undefined || writer.sessionId === sessionId)) { writer.line = undefined; writer.left = this.now(); }
    }
  }

  private forget(writers: Map<string, Writer>): void {
    for (const [key, writer] of writers) if (!writer.line && this.now() - writer.left >= WRITER_KEPT_MS) writers.delete(key);
  }

  private room(writers: Map<string, Writer>): boolean {
    if (writers.size < MAX_WRITERS) return true;
    const [oldest] = [...writers].filter(([, writer]) => !writer.line).sort(([, a], [, b]) => a.left - b.left);
    if (oldest) writers.delete(oldest[0]);
    return !!oldest;
  }
}
