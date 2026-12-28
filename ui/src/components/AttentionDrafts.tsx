"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { InboxEntry } from "./SessionInbox";

/** What is filled in for a question. `question` says which one: another question under the same item starts empty. */
export interface AnswerDraft { question: string; entries: readonly AttentionAnswerEntry[] }
/** What a person typed for one waiting item and has not sent yet. */
export interface AttentionDraft { reply: string; answer: AnswerDraft | null }
type Change = (draft: AttentionDraft) => AttentionDraft;
/** `item`: what the text was typed for, as it was last seen open. */
interface Kept { draft: AttentionDraft; item?: InboxEntry }
interface Store { drafts: ReadonlyMap<string, Kept>; change: (key: string, change: Change) => void; remember: (key: string, item: InboxEntry) => void }

const EMPTY: AttentionDraft = { reply: "", answer: null };
const Drafts = createContext<Store | null>(null);
const hasText = ({ reply, answer }: AttentionDraft) => !!reply.trim() || !!answer?.entries.some(entry => entry.text?.trim());

/** Holds the typed text above every place that shows an item, so it is the same in all of them and outlives each. In memory only. */
export function AttentionDraftsProvider({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Kept>>(new Map());
  const change = useCallback((key: string, apply: Change) => setDrafts(previous => {
    const known = previous.get(key), before = known?.draft ?? EMPTY, after = apply(before);
    if (after === before) return previous;
    const next = new Map(previous);
    if (after.reply || after.answer) next.set(key, { ...known, draft: after }); else next.delete(key);
    return next;
  }), []);
  const remember = useCallback((key: string, item: InboxEntry) => setDrafts(previous => {
    const known = previous.get(key);
    return known && known.item !== item ? new Map(previous).set(key, { ...known, item }) : previous;
  }), []);
  const value = useMemo(() => ({ drafts, change, remember }), [drafts, change, remember]);
  return <Drafts.Provider value={value}>{children}</Drafts.Provider>;
}

/** The text of one item. Without a provider the component that asks keeps it itself. */
export function useAttentionDraft(key: string): [AttentionDraft, (change: Change) => void, /** Says what the text is typed for. */ (item: InboxEntry) => void] {
  const shared = useContext(Drafts);
  const [own, setOwn] = useState(EMPTY);
  const changeShared = shared?.change, rememberShared = shared?.remember;
  const change = useCallback((apply: Change) => changeShared ? changeShared(key, apply) : setOwn(apply), [changeShared, key]);
  const remember = useCallback((item: InboxEntry) => rememberShared?.(key, item), [rememberShared, key]);
  return [shared ? shared.drafts.get(key)?.draft ?? EMPTY : own, change, remember];
}

/** Every item that has typed text, wherever it was typed. Null without a provider. */
export function useTypedItems(): ReadonlyMap<string, InboxEntry> | null {
  const drafts = useContext(Drafts)?.drafts;
  return useMemo(() => drafts ? new Map([...drafts].flatMap(([key, { draft, item }]) => item && hasText(draft) ? [[key, item] as const] : [])) : null, [drafts]);
}
