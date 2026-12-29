import type { DirectMessage } from '../protocol/direct-transport.js';

/** A writer whose connection has ended is kept this long: longer than a page keeps input that was not confirmed. */
export const WRITER_KEPT_MS = 10 * 60_000;
/** Of one device, for all its terminals. */
export const MAX_WRITERS = 256;

export type Written = Extract<DirectMessage, { kind: 'written' }>;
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
  /**
   * The start its page was told about, by a refusal. Once the page has read that, it goes on there when it attaches again over the same
   * connection. An attach that crossed the refusal on its way looks the same, but what follows it was typed for the program before.
   */
  told?: { start: number; read: boolean };
  /** Its last answer was that it is not known. Kept as a fence: an older connection may bring its first attach only now. */
  unknown?: boolean;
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
  /** The writer that attached last, by connection and session: only its number means something to the page there. */
  private readonly latest = new WeakMap<object, Map<string, Writer>>();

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
    this.latest.get(line)?.delete(sessionId);
    if (id === undefined) { this.numbered.get(line)?.delete(sessionId); return undefined; }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(id) || sessionId.length > 200 || !whole(a, 1) || !whole(sent, 0)) return undefined;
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
    if (known && !known.unknown && (known.start === start || (known.told?.read && known.told.start === start && known.line === line))) {
      known.start = start; known.a = a; known.line = line; known.closed = false;
      this.follow(line, known);
      return { kind: 'written', sessionId, writer: id, a, n: known.n };
    }
    writers.delete(key);
    const room = this.room(writers), unknown = sent > 0;
    const writer: Writer = { sessionId, id, start, a, line: unknown ? undefined : line, n: 0, closed: unknown, unknown, left: unknown ? this.now() : 0 };
    if (room) writers.set(key, writer);
    if (unknown || !room) return { kind: 'written', sessionId, writer: id, a, n: 0, unknown: true };
    this.follow(line, writer);
    return { kind: 'written', sessionId, writer: id, a, n: 0 };
  }

  /** Call where nothing is awaited any more. Returns what the connection answers: only the first refusal is told. */
  input(line: object, device: string, { sessionId, writer: id, n, data }: Input): Written | undefined {
    if (id === undefined) {
      if (!this.numbered.get(line)?.has(sessionId)) this.deps.write(sessionId, data);
      return undefined;
    }
    const writer = this.devices.get(device)?.get(JSON.stringify([sessionId, id]));
    if (!writer || writer.line !== line || writer.closed) return undefined;
    if (n === writer.n + 1 && writer.start === this.deps.startOf(sessionId) && this.write(sessionId, data)) { writer.n = n; return undefined; }
    return this.refuse(writer);
  }

  /** A fault counts as not written: the page is told, and nothing that follows is taken. */
  private write(sessionId: string, data: string): boolean { try { return this.deps.write(sessionId, data); } catch { return false; } }

  private refuse(writer: Writer): Written {
    writer.closed = true; writer.told = { start: this.deps.startOf(writer.sessionId), read: false };
    return { kind: 'written', sessionId: writer.sessionId, writer: writer.id, a: writer.a, n: writer.n };
  }

  /**
   * Call before output goes to this connection. The page attached to a program that has ended meanwhile, and another one runs under the same
   * id: it is told once, so that only what was typed before the new screen counts for the old one.
   */
  startedAnew(line: object, sessionId: string): Written | undefined {
    const writer = this.latest.get(line)?.get(sessionId);
    if (!writer || writer.line !== line || writer.closed || writer.start === this.deps.startOf(sessionId)) return undefined;
    return this.refuse(writer);
  }

  /** Call when the page has answered a question that was sent behind this refusal. */
  refusalRead(line: object, { sessionId, writer: id, a }: Written): void {
    const writer = this.latest.get(line)?.get(sessionId);
    if (writer?.told && writer.line === line && writer.id === id && writer.a === a) writer.told.read = true;
  }

  private follow(line: object, writer: Writer): void {
    let sessions = this.latest.get(line);
    if (!sessions) this.latest.set(line, sessions = new Map());
    sessions.set(writer.sessionId, writer);
  }

  /** What output on this connection carries, read when the message is made: everything up to `n` is written. */
  writtenOn(line: object, sessionId: string): { n?: number } {
    const writer = this.latest.get(line)?.get(sessionId);
    return writer?.line === line && writer.n ? { n: writer.n } : {};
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
