"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AttentionAnswerEntry, AttentionPrompt } from "../../../bridge/src/attention-prompt-protocol";
import { digestOf, type BegunReplies, type Question } from "@/lib/begun-replies";
import { unconfirmedReply } from "@/lib/session-reply";
import type { InboxEntry } from "./SessionInbox";

/** What is filled in for a question. `question` says which one: another question under the same item starts empty. */
export interface AnswerDraft { question: string; entries: readonly AttentionAnswerEntry[] }
/** What a person typed for one waiting item and has not sent yet. */
export interface AttentionDraft { reply: string; answer: AnswerDraft | null }
type Change = (draft: AttentionDraft) => AttentionDraft;
/** `item`: what the text was typed for, as it was last seen open. `sent`: this text was sent before the page was loaded, and nobody knows if it arrived. */
/** `doubted`: it was read while its question was known as closed, so its agent goes on saying that it was not sent. */
interface Kept { draft: AttentionDraft; doubted?: boolean; item?: InboxEntry; sent?: { reply: string; how: "same id" | "legacy" } }
interface Store { drafts: ReadonlyMap<string, Kept>; change: (item: InboxEntry, change: Change) => void; remember: (item: InboxEntry) => void; restore: (item: InboxEntry) => void }
/** `replies`: this browser's store. `ready`: the computers that have answered this page; before that nothing is shown of what was kept. */
export interface KeepBegun { replies: BegunReplies; ready: ReadonlySet<string> }

const EMPTY: AttentionDraft = { reply: "", answer: null }, SAVE_AFTER_MS = 500;
const Drafts = createContext<Store | null>(null);
const hasText = ({ reply, answer }: AttentionDraft) => !!reply.trim() || !!answer?.entries.some(entry => entry.text?.trim());
const hasAnything = (draft: AttentionDraft) => hasText(draft) || !!draft.answer?.entries.some(entry => entry.selected.length);
const keyOf = ({ session, notice }: InboxEntry) => JSON.stringify([session.bridgeId, session.id, notice.attentionId ?? notice.receivedAt]);
/** Only a question that the computer keeps comes back after a reload. */
const questionOf = ({ session, notice }: InboxEntry): Question | null => notice.attentionId ? { bridgeId: session.bridgeId, sessionId: session.id, eventId: notice.attentionId } : null;
/** The words of the question do not go into the store. */
const markOf = (prompt: AttentionPrompt) => digestOf(JSON.stringify(prompt.questions.map(({ question, options, multiSelect, allowText }) => [question, options.map(option => option.label), !!multiSelect, !!allowText])));

/**
 * Holds the typed text above every place that shows an item, so it is the same in all of them and outlives each. With `keep` it also
 * outlives the page: it is written into this browser, and is there again once the same question is.
 */
export function AttentionDraftsProvider({ children, keep }: { children: ReactNode; keep?: KeepBegun }) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Kept>>(new Map());
  const now = useRef(drafts), store = useRef(keep?.replies), left = useRef(false);
  store.current = keep?.replies;
  /** Typed in or read from the store on this page: the store is not asked again. */
  const known = useRef(new Set<string>()), unsaved = useRef(new Map<string, InboxEntry>()), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const set = useCallback((key: string, kept: Kept | null) => {
    const next = new Map(now.current);
    if (kept) next.set(key, kept); else next.delete(key);
    now.current = next; setDrafts(next);
  }, []);
  const save = useCallback(() => {
    clearTimeout(timer.current); timer.current = undefined;
    for (const [key, item] of unsaved.current) {
      const question = questionOf(item), draft = now.current.get(key)?.draft, prompt = item.notice.prompt;
      if (!question) continue;
      if (!draft || !hasAnything(draft)) store.current?.write(question, null);
      // Once the page is left nothing comes into the store any more: it may just have been cleared.
      else if (!left.current) store.current?.write(question, { reply: draft.reply, answer: draft.answer && prompt && draft.answer.question === JSON.stringify(prompt) ? { question: markOf(prompt), entries: draft.answer.entries } : null });
    }
    unsaved.current.clear();
  }, []);
  const change = useCallback((item: InboxEntry, apply: Change) => {
    const key = keyOf(item), before = now.current.get(key), draft = before?.draft ?? EMPTY, after = apply(draft);
    if (after === draft) return;
    known.current.add(key);
    set(key, after.reply || after.answer ? { ...before, draft: after } : null);
    // For a closed question only what is kept already is renewed: its agent shows it after a reload.
    const question = questionOf(item);
    if (item.closed && hasAnything(after) && !unsaved.current.has(key) && !(question && store.current?.look(question))) return;
    unsaved.current.set(key, item);
    if (!hasAnything(after)) save(); else timer.current ??= setTimeout(save, SAVE_AFTER_MS);
  }, [set, save]);
  const remember = useCallback((item: InboxEntry) => {
    const key = keyOf(item), before = now.current.get(key);
    if (before && before.item !== item) set(key, { ...before, item });
  }, [set]);
  const restore = useCallback((item: InboxEntry) => {
    const key = keyOf(item), question = questionOf(item);
    if (!question || !store.current || known.current.has(key)) return;
    known.current.add(key);
    const begun = store.current.read(question), prompt = item.notice.prompt;
    if (!begun) return;
    const draft = { reply: begun.reply, answer: begun.answer && prompt && begun.answer.question === markOf(prompt) ? { question: JSON.stringify(prompt), entries: begun.answer.entries } : null };
    if (!hasAnything(draft)) return;
    const how = unconfirmedReply(store.current.account, item, draft.reply);
    set(key, { draft, item, ...(store.current.isClosed(question) && { doubted: true }), ...(how && { sent: { reply: draft.reply, how } }) });
  }, [set]);
  useEffect(() => {
    left.current = false;
    const hidden = () => { if (document.visibilityState === "hidden") save(); };
    window.addEventListener("pagehide", save); document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", save); document.removeEventListener("visibilitychange", hidden); save(); left.current = true; };
  }, [save]);
  const ready = keep?.ready;
  // A new function when another computer has answered: the places then ask for their text again.
  const restoreReady = useCallback((item: InboxEntry) => { if (!item.closed && ready?.has(item.session.bridgeId)) restore(item); }, [ready, restore]);
  const value = useMemo(() => ({ drafts, change, remember, restore: restoreReady }), [drafts, change, remember, restoreReady]);
  return <Drafts.Provider value={value}>{children}</Drafts.Provider>;
}

export interface ItemDraft {
  draft: AttentionDraft; change: (change: Change) => void;
  /** Says what the text is typed for. */
  remember: (item: InboxEntry) => void;
  /** This very reply was sent before the page was loaded, and may have arrived. */
  maybeSent: "same id" | "legacy" | null;
}
/** The text of one item. Without a provider the component that asks keeps it itself. */
export function useAttentionDraft(item: InboxEntry): ItemDraft {
  const shared = useContext(Drafts), key = keyOf(item), latest = useMemo(() => ({ current: item }), [key]);
  // One holder for each item: what comes late, as the end of a dismissal, changes the item it was begun for, also when this place shows another by then.
  latest.current = item;
  const [own, setOwn] = useState(EMPTY);
  const changeShared = shared?.change, rememberShared = shared?.remember, restore = shared?.restore, closed = !!item.closed;
  useLayoutEffect(() => { restore?.(latest.current); }, [restore, latest, closed]);
  const change = useCallback((apply: Change) => changeShared ? changeShared(latest.current, apply) : setOwn(apply), [changeShared, latest]);
  const remember = useCallback((item: InboxEntry) => rememberShared?.(item), [rememberShared]);
  const kept = shared?.drafts.get(key), draft = shared ? kept?.draft ?? EMPTY : own;
  return { draft, change, remember, maybeSent: kept?.sent?.reply === draft.reply ? kept.sent.how : null };
}

/** Is this text still in a field of this page? `question` as a name that can be compared. */
export function useStillTyped(): (question: Question) => boolean {
  const drafts = useContext(Drafts)?.drafts;
  return useCallback(({ bridgeId, sessionId, eventId }: Question) => { const kept = drafts?.get(JSON.stringify([bridgeId, sessionId, eventId])); return !!kept && !kept.doubted && hasText(kept.draft); }, [drafts]);
}

/** Every item that has typed text, wherever it was typed. Null without a provider. */
export function useTypedItems(): readonly InboxEntry[] | null {
  const drafts = useContext(Drafts)?.drafts;
  return useMemo(() => drafts ? [...drafts.values()].flatMap(({ draft, item }) => item && hasText(draft) ? [item] : []) : null, [drafts]);
}
