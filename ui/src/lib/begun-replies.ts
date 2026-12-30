import { v5 as uuidv5 } from "uuid";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { MessageClient } from "./message-client";

/*
 * What a person began to type for a question, kept in this browser for a reload. One entry for each question of one session on one computer,
 * as readable as the boards that are kept too, and for a day at most. The words of the agent are not in it.
 */
const PREFIX = "ftown:begun:v1:", INTENTS = "ftown:session-reply:";
export const BEGUN_KEPT_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 50, MAX_CHARACTERS = 262_144;

export interface Question { bridgeId: string; sessionId: string; eventId: string }
/** `question`: a digest of the question that the answer was filled in for. */
export interface Begun { reply: string; answer: { question: string; entries: readonly AttentionAnswerEntry[] } | null }
interface Stored extends Begun { at: number }

export const digestOf = (text: string): string => uuidv5(text, uuidv5.URL);
/** A device corrects its clock now and then: what was written just before then seems to come from the future. */
const CLOCK_BACK_MS = 5 * 60_000;
const fresh = (at: unknown): boolean => typeof at === "number" && at - Date.now() <= CLOCK_BACK_MS && Date.now() - at < BEGUN_KEPT_MS;
const each = (prefix: string): string[] => { try { return Object.keys(localStorage).filter(key => key.startsWith(prefix)); } catch { return []; } };
const remove = (key: string): void => { try { localStorage.removeItem(key); } catch { /* It goes by its age. */ } };

function isEntry(value: unknown): value is AttentionAnswerEntry {
  const entry = value as AttentionAnswerEntry | null;
  return !!entry && typeof entry === "object" && Array.isArray(entry.selected) && entry.selected.every(Number.isSafeInteger) && (entry.text === undefined || typeof entry.text === "string");
}
function parse(raw: string | null): Stored | null {
  try {
    const value = JSON.parse(raw ?? "null") as Stored | null;
    if (!value || typeof value.reply !== "string" || !fresh(value.at)) return null;
    const { answer } = value;
    if (answer !== null && (typeof answer?.question !== "string" || !Array.isArray(answer.entries) || !answer.entries.every(isEntry))) return null;
    return value;
  } catch { return null; }
}

/** At every start of the page, for all accounts: what is too old goes, also what nobody opens any more. A time far in the future counts as old. */
export function sweepBegun(): void {
  for (const key of each(PREFIX)) if (!parse(localStorage.getItem(key))) remove(key);
  for (const key of each(INTENTS)) if (!fresh(Number(localStorage.getItem(key)?.split("|")[1] ?? NaN))) remove(key);
}
if (typeof window !== "undefined") sweepBegun();

/** The entries of one account in this browser, as one page sees them. */
/** What this page has last read or written for an entry. Another tab may have typed on since: then it is not this page's to remove. */
const seenHere = new Map<string, string>();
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
  private get own(): string { return `${PREFIX}${this.account}:`; }
  private key({ bridgeId, sessionId, eventId }: Question): string | null {
    const computer = this.computer(bridgeId);
    return computer && computer !== "gone" ? this.own + JSON.stringify([this.client!.securityRuntime!.identity.endpoint.id, bridgeId, computer.endpoint, sessionId, eventId]) : null;
  }

  read(question: Question): Begun | null {
    const key = this.key(question);
    if (!key) return null;
    try {
      const raw = localStorage.getItem(key), stored = parse(raw);
      if (!stored) { if (raw !== null) remove(key); return null; }
      this.known.set(key, raw!);
      return { reply: stored.reply, answer: stored.answer };
    } catch { return null; }
  }
  /** Null: nothing is typed any more. */
  write(question: Question, begun: Begun | null): void {
    const key = this.key(question);
    if (!key) return;
    if (!begun) {
      try { const raw = localStorage.getItem(key); if (raw === null || raw === this.known.get(key)) remove(key); } catch { /* It goes by its age. */ }
      this.known.delete(key);
      return;
    }
    const raw = JSON.stringify({ ...begun, at: Date.now() } satisfies Stored);
    // An older text must not stand there as if it were the newest.
    try { localStorage.setItem(key, raw); this.known.set(key, raw); } catch { remove(key); this.known.delete(key); }
    this.limit(key);
  }
  /** The question is not open any more. */
  drop(question: Question): void { const key = this.key(question); if (key) { remove(key); this.known.delete(key); } }

  private limit(newest: string): void {
    const all = each(PREFIX).map(key => { const raw = localStorage.getItem(key); return { key, size: raw?.length ?? 0, at: key === newest ? Infinity : parse(raw)?.at ?? 0 }; }).sort((a, b) => b.at - a.at);
    let characters = 0;
    all.forEach(({ key, size }, place) => { characters += size; if (place && (place >= MAX_ENTRIES || characters > MAX_CHARACTERS)) remove(key); });
  }

  /** The questions this account has text for. Text for a computer that is gone goes with it. */
  questions(): Question[] {
    sweepBegun();
    return each(this.own).flatMap(key => {
      try {
        const [browser, bridgeId, endpoint, sessionId, eventId] = JSON.parse(key.slice(this.own.length)) as string[];
        const computer = this.computer(bridgeId);
        if (computer === "gone" || (computer && computer.endpoint !== endpoint)) { remove(key); return []; }
        return computer && browser === this.client?.securityRuntime?.identity.endpoint.id ? [{ bridgeId, sessionId, eventId }] : [];
      } catch { remove(key); return []; }
    });
  }
}
