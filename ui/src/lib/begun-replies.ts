import { v5 as uuidv5 } from "uuid";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import { stillKept } from "./kept-for-a-day";
import type { MessageClient } from "./message-client";

/*
 * What a person began to type for a question, or as a message to an agent beside its preview, kept in this browser for a reload. One entry for
 * each question or message field of one session on one computer, as readable as the boards that are kept too, and for a day at most. The words of the agent are not in it.
 */
/** Each kind has a prefix of its own: a page only knows how its own kinds look, and removes what looks different. */
const PREFIX = "ftown:begun:v1:", MESSAGES = "ftown:begun-message:v1:", INTENTS = "ftown:session-reply:";
const MAX_ENTRIES = 50, MAX_CHARACTERS = 262_144;

type Session = Pick<Question, "bridgeId" | "sessionId">;
export interface Question { bridgeId: string; sessionId: string; eventId: string }
/** `question`: a digest of the question that the answer was filled in for. */
export interface Begun { reply: string; answer: { question: string; entries: readonly AttentionAnswerEntry[] } | null }
/** `sent`: this very text went out with this id, and nobody knows if it arrived. */
export interface BegunMessage { text: string; sent: { id: string; mode: "uncertain" | "unconfirmed" } | null }
/** `closed`: the question is not open any more; "maybe": the reply went out, and nobody knows if it arrived before that. */
export type Closed = "unsent" | "maybe";
type Stored<T> = T & { at: number };
type StoredReply = Stored<Begun> & { closed?: Closed };
/** `text`: what the person typed, each answer on a line of its own. */
export interface ClosedReply { question: Question; how: Closed; text: string }

export const digestOf = (text: string): string => uuidv5(text, uuidv5.URL);
const fresh = (at: unknown): boolean => typeof at === "number" && stillKept(at);
const each = (prefix: string): string[] => { try { return Object.keys(localStorage).filter(key => key.startsWith(prefix)); } catch { return []; } };
const remove = (key: string): void => { try { localStorage.removeItem(key); } catch { /* It goes by its age. */ } };

function isEntry(value: unknown): value is AttentionAnswerEntry {
  const entry = value as AttentionAnswerEntry | null;
  return !!entry && typeof entry === "object" && Array.isArray(entry.selected) && entry.selected.every(Number.isSafeInteger) && (entry.text === undefined || typeof entry.text === "string");
}
function parse(raw: string | null): StoredReply | null {
  try {
    const value = JSON.parse(raw ?? "null") as StoredReply | null;
    if (!value || typeof value.reply !== "string" || !fresh(value.at)) return null;
    const { answer, closed } = value;
    if (closed !== undefined && closed !== "unsent" && closed !== "maybe") return null;
    if (answer !== null && (typeof answer?.question !== "string" || !Array.isArray(answer.entries) || !answer.entries.every(isEntry))) return null;
    return value;
  } catch { return null; }
}

function parseMessage(raw: string | null): Stored<BegunMessage> | null {
  try {
    const value = JSON.parse(raw ?? "null") as Stored<BegunMessage> | null;
    if (!value || typeof value.text !== "string" || !fresh(value.at)) return null;
    const { sent } = value;
    return sent === null || (typeof sent?.id === "string" && ["uncertain", "unconfirmed"].includes(sent.mode)) ? value : null;
  } catch { return null; }
}
const KINDS = [[PREFIX, parse], [MESSAGES, parseMessage]] as const;

/** At every start of the page, for all accounts: what is too old goes, also what nobody opens any more. A time far in the future counts as old. */
export function sweepBegun(): void {
  for (const [prefix, read] of KINDS) for (const key of each(prefix)) if (!read(localStorage.getItem(key))) remove(key);
  for (const key of each(INTENTS)) if (!fresh(Number(localStorage.getItem(key)?.split("|")[1] ?? NaN))) remove(key);
}
if (typeof window !== "undefined") sweepBegun();

/** The entries of one account in this browser, as one page sees them. */
/** What this page has last read or written for an entry. Another tab may have typed on since: then it is not this page's to remove. */
const seenHere = new Map<string, string>();
/** Who shows the texts of closed questions hears when one may have come or gone, also by another tab. */
const watchers = new Set<() => void>();
const tell = () => { for (const watcher of [...watchers]) watcher(); };
export function watchClosed(watcher: () => void): () => void {
  watchers.add(watcher); window.addEventListener("storage", watcher);
  return () => { watchers.delete(watcher); window.removeEventListener("storage", watcher); };
}
const wordsOf = ({ reply, answer }: Begun): string => [reply, ...(answer?.entries ?? []).map(entry => entry.text ?? "")].filter(text => text.trim()).join("\n");
export class BegunReplies {
  constructor(private readonly client: MessageClient | null, readonly account: string, private readonly known = seenHere) {}

  /** `gone`: this browser may not use that computer any more, or it has another key. */
  private computer(bridgeId: string): { endpoint: string } | "gone" | null {
    const runtime = this.client?.securityRuntime;
    if (!runtime?.identity?.endpoint.id) return null;
    if (["revoked", "key_changed"].includes(runtime.state(bridgeId).status)) return "gone";
    const pin = runtime.bridge(bridgeId);
    return pin?.permissions.includes("read") && pin.endpoint?.id ? { endpoint: pin.endpoint.id } : null;
  }
  private key(prefix: string, { bridgeId, sessionId }: Session, eventId?: string): string | null {
    const computer = this.computer(bridgeId);
    return computer && computer !== "gone" ? `${prefix}${this.account}:` + JSON.stringify([this.client!.securityRuntime!.identity.endpoint.id, bridgeId, computer.endpoint, sessionId, ...(eventId === undefined ? [] : [eventId])]) : null;
  }
  private get<T>(key: string | null, parsed: (raw: string | null) => T | null): T | null {
    if (!key) return null;
    try {
      const raw = localStorage.getItem(key), stored = parsed(raw);
      if (stored) this.known.set(key, raw!); else if (raw !== null) remove(key);
      return stored;
    } catch { return null; }
  }
  private put(key: string | null, value: Begun | BegunMessage | null): void {
    if (!key) return;
    if (!value) {
      try { const raw = localStorage.getItem(key); if (raw === null || raw === this.known.get(key)) remove(key); } catch { /* It goes by its age. */ }
      this.known.delete(key);
      return;
    }
    const raw = JSON.stringify({ ...value, at: Date.now() });
    // An older text must not stand there as if it were the newest.
    try { localStorage.setItem(key, raw); this.known.set(key, raw); } catch { remove(key); this.known.delete(key); }
    this.limit(key);
  }
  private forget(key: string | null): void { if (key) { remove(key); this.known.delete(key); } }

  read(question: Question): Begun | null {
    const stored = this.get(this.key(PREFIX, question, question.eventId), parse);
    return stored && { reply: stored.reply, answer: stored.answer };
  }
  /** Null: nothing is typed any more. The mark of a closed question stays. */
  write(question: Question, begun: Begun | null): void {
    const key = this.key(PREFIX, question, question.eventId), closed = begun && key ? this.stored(key)?.closed : undefined;
    this.put(key, begun && { ...begun, ...(closed && { closed }) }); tell();
  }
  drop(question: Question): void { this.forget(this.key(PREFIX, question, question.eventId)); tell(); }
  /** The question is not open any more: the text stays in its place, as old as it is, and its agent says so. */
  close(question: Question, how: Closed): void { this.mark(question, how); }
  /** It is open (again). */
  open(question: Question): void { this.mark(question, undefined); }
  /** Only to look: the text of another tab does not become this page's own to remove. */
  look(question: Question): Begun | null { const key = this.key(PREFIX, question, question.eventId); return key ? this.stored(key) : null; }
  isClosed(question: Question): boolean { const key = this.key(PREFIX, question, question.eventId); return !!key && !!this.stored(key)?.closed; }
  private stored(key: string): StoredReply | null { try { return parse(localStorage.getItem(key)); } catch { return null; } }
  private mark(question: Question, closed: Closed | undefined): void {
    const key = this.key(PREFIX, question, question.eventId), stored = key && this.stored(key);
    if (!key || !stored || stored.closed === closed) return;
    if (closed && !wordsOf(stored)) { this.drop(question); return; }
    try {
      const mine = localStorage.getItem(key) === this.known.get(key), raw = JSON.stringify({ ...stored, closed });
      localStorage.setItem(key, raw); if (mine) this.known.set(key, raw);
    } catch { /* No room: it stays as it was. */ }
    tell();
  }
  /** The texts of this agent whose question was closed before they were sent for sure, the newest first. */
  closed(session: Session): ClosedReply[] {
    const some = this.key(PREFIX, session, "");
    if (!some) return [];
    return each(some.slice(0, -'""]'.length)).flatMap(key => {
      const stored = this.stored(key);
      try { return stored?.closed ? [{ at: stored.at, question: { bridgeId: session.bridgeId, sessionId: session.sessionId, eventId: String((JSON.parse(key.slice(key.indexOf("["))) as string[])[4]) }, how: stored.closed, text: wordsOf(stored) }] : []; } catch { return []; }
    }).sort((a, b) => b.at - a.at).map(({ question, how, text }) => ({ question, how, text }));
  }

  readMessage(session: Session): BegunMessage | null {
    const stored = this.get(this.key(MESSAGES, session), parseMessage);
    return stored && { text: stored.text, sent: stored.sent };
  }
  writeMessage(session: Session, message: BegunMessage | null): void { this.put(this.key(MESSAGES, session), message); }
  dropMessage(session: Session): void { this.forget(this.key(MESSAGES, session)); }

  private limit(newest: string): void {
    const all = KINDS.flatMap(([prefix, read]) => each(prefix).map(key => { const raw = localStorage.getItem(key); return { key, size: raw?.length ?? 0, at: key === newest ? Infinity : read(raw)?.at ?? 0 }; })).sort((a, b) => b.at - a.at);
    let characters = 0;
    all.forEach(({ key, size }, place) => { characters += size; if (place && (place >= MAX_ENTRIES || characters > MAX_CHARACTERS)) remove(key); });
  }

  /** The questions this account has text for and that may still be open. Text for a computer that is gone goes with it, a message too. */
  questions(): Question[] {
    sweepBegun();
    return KINDS.flatMap(([prefix]) => each(`${prefix}${this.account}:`).flatMap(key => {
      try {
        const [browser, bridgeId, endpoint, sessionId, eventId] = JSON.parse(key.slice(`${prefix}${this.account}:`.length)) as string[];
        const computer = this.computer(bridgeId);
        if (computer === "gone" || (computer && computer.endpoint !== endpoint)) { remove(key); return []; }
        return prefix === PREFIX && computer && !this.stored(key)?.closed && browser === this.client?.securityRuntime?.identity.endpoint.id ? [{ bridgeId, sessionId, eventId }] : [];
      } catch { remove(key); return []; }
    }));
  }
}
