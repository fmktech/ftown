"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";

/** What is filled in for a question. `question` says which one: another question under the same item starts empty. */
export interface AnswerDraft { question: string; entries: readonly AttentionAnswerEntry[] }
/** What a person typed for one waiting item and has not sent yet. */
export interface AttentionDraft { reply: string; answer: AnswerDraft | null }
type Change = (draft: AttentionDraft) => AttentionDraft;

const EMPTY: AttentionDraft = { reply: "", answer: null };
const Drafts = createContext<{ drafts: ReadonlyMap<string, AttentionDraft>; change: (key: string, change: Change) => void } | null>(null);

/** Holds the typed text above every place that shows an item, so it is the same in all of them and outlives each. In memory only. */
export function AttentionDraftsProvider({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, AttentionDraft>>(new Map());
  const change = useCallback((key: string, apply: Change) => setDrafts(previous => {
    const before = previous.get(key) ?? EMPTY, after = apply(before);
    if (after === before) return previous;
    const next = new Map(previous);
    if (after.reply || after.answer) next.set(key, after); else next.delete(key);
    return next;
  }), []);
  const value = useMemo(() => ({ drafts, change }), [drafts, change]);
  return <Drafts.Provider value={value}>{children}</Drafts.Provider>;
}

/** The text of one item. Without a provider the component that asks keeps it itself. */
export function useAttentionDraft(key: string): [AttentionDraft, (change: Change) => void] {
  const shared = useContext(Drafts);
  const [own, setOwn] = useState(EMPTY);
  const changeShared = shared?.change;
  const change = useCallback((apply: Change) => changeShared ? changeShared(key, apply) : setOwn(apply), [changeShared, key]);
  return [shared ? shared.drafts.get(key) ?? EMPTY : own, change];
}
