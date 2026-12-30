"use client";
import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { PREVIEW_CHAT_AGENT_SHELLS, PREVIEW_CHAT_MAX_TURNS, PREVIEW_CHAT_PAGE_BYTES, PREVIEW_CHAT_PAGE_TURNS, PREVIEW_CHAT_POLL_MS, PREVIEW_CHAT_TEXT_BYTES, type PreviewChatTurn, type PreviewChatPage } from '@ftown/protocol/preview-chat';
import type { Session } from '@/types';
import type { MessageClient } from '@/lib/message-client';
import type { BridgeRpc } from '@/hooks/useBridgeRpc';
import type { SessionPreviewAuthoritySubscriber } from './useSessionPreview';
import { sessionAuthority } from '@/lib/session-authority';
import type { BegunReplies } from '@/lib/begun-replies';

const definiteSendRejections = new Set(['invalid', 'too_large', 'not_found', 'not_running', 'unsupported', 'conflict', 'capacity_exceeded']);
const SAVE_AFTER_MS = 500, UNCERTAIN = 'Delivery uncertain. Retry to check this message.', UNCONFIRMED = 'Delivery unconfirmed. This message may already have reached the agent.';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bytes = (text: string) => new TextEncoder().encode(text).length;
const textValid = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && bytes(value) <= PREVIEW_CHAT_TEXT_BYTES && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value);
function turn(value: unknown): PreviewChatTurn | null {
  if (!object(value) || typeof value.id !== 'string' || !uuid.test(value.id) || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || !textValid(value.text) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return null;
  if (value.role === 'user' && (value.delivery === 'queued' || value.delivery === 'unconfirmed')) return { id: value.id, sequence: Number(value.sequence), text: value.text, createdAt: value.createdAt, role: 'user', delivery: value.delivery };
  if (value.role === 'agent' && value.delivery === 'recorded') return { id: value.id, sequence: Number(value.sequence), text: value.text, createdAt: value.createdAt, role: 'agent', delivery: 'recorded' };
  return null;
}
function page(value: unknown, sessionId: string, previous?: string): PreviewChatPage | null {
  if (!object(value) || value.sessionId !== sessionId || typeof value.cursor !== 'string' || !value.cursor || value.cursor.length > 250 || typeof value.hasMore !== 'boolean' || !Array.isArray(value.turns) || value.turns.length > PREVIEW_CHAT_PAGE_TURNS) return null;
  try { if (bytes(JSON.stringify(value)) > PREVIEW_CHAT_PAGE_BYTES) return null; } catch { return null; }
  const turns = value.turns.map(turn); if (turns.some(item => !item)) return null;
  const valid = turns.filter((item): item is PreviewChatTurn => item !== null);
  if (valid.some((item, index) => index > 0 && valid[index - 1].sequence >= item.sequence) || new Set(valid.map(item => item.id)).size !== valid.length || (value.hasMore && (!valid.length || value.cursor === previous))) return null;
  return { sessionId, turns: valid, cursor: value.cursor, hasMore: value.hasMore };
}
interface Pending { id: string; text: string; revision: number; mode: 'uncertain' | 'unconfirmed' }
interface Entry { draft: string; revision: number; turns: PreviewChatTurn[]; cursor?: string; readSequence: number; fingerprint: string; epoch: number; pending?: Pending; pendingByText: Map<string, Pending>; sending: boolean; error: string | null; /** What this browser has kept was asked for. */ asked?: boolean }
/**
 * What the page knows of the messages of each session. Both halves of the window share it, so that there is one text and one state of
 * sending for each agent, wherever it is shown. It belongs to the store, which is another one for another account or connection.
 */
interface Memory { records: Map<string, Entry>; shown: Set<() => void>; unsaved: Map<Entry, () => void>; /** How often entries were dropped for want of an authority. */ losses: number; timer?: ReturnType<typeof setTimeout> }
const memories = new WeakMap<BegunReplies, Memory>();
const newMemory = (): Memory => ({ records: new Map(), shown: new Set(), unsaved: new Map(), losses: 0 });
function memoryOf(kept: BegunReplies): Memory {
  const known = memories.get(kept) ?? newMemory(); memories.set(kept, known); return known;
}
interface Options { client: MessageClient | null; userId: string; session: Session | null; sessions: Session[]; enabled: boolean; readable: boolean; sendCommand: BridgeRpc['sendCommand']; subscribeAuthority?: SessionPreviewAuthoritySubscriber; /** This browser's store: the text outlives a reload. */ kept?: BegunReplies }
export function usePreviewConversation({ client, userId, session, sessions, enabled, readable, sendCommand, subscribeAuthority, kept }: Options) {
  const [, redraw] = useState(0); const [documentVisible, setDocumentVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  const own = useRef<Memory | null>(null); const memory = kept ? memoryOf(kept) : own.current ??= newMemory(); const { records } = memory;
  const boundary = useRef({ client, runtime: client?.securityRuntime, userId, subscribeAuthority });
  const key = session ? JSON.stringify([session.bridgeId, session.id]) : '';
  if (boundary.current.client !== client || boundary.current.runtime !== client?.securityRuntime || boundary.current.userId !== userId || boundary.current.subscribeAuthority !== subscribeAuthority) {
    records.clear(); boundary.current = { client, runtime: client?.securityRuntime, userId, subscribeAuthority };
  }
  const validKeys = new Set(sessions.map(row => JSON.stringify([row.bridgeId, row.id])));
  for (const old of records.keys()) if (!validKeys.has(old)) records.delete(old);
  const selectedRef = useRef(key); selectedRef.current = key;
  const set = useCallback(() => { for (const draw of memory.shown) draw(); }, [memory]);
  /** Counts how often the authority came back after it was lost: the text is asked for again, and the conversation too. */
  const [back, setBack] = useState(0); const losses = useRef(memory.losses);
  useEffect(() => { const change = () => setDocumentVisible(document.visibilityState === 'visible'); document.addEventListener('visibilitychange', change); return () => document.removeEventListener('visibilitychange', change); }, []);
  useEffect(() => {
    if (!client?.securityRuntime) return;
    let active = true; let checking = false; let nested = false;
    const check = () => {
      if (!active) return;
      if (checking) { nested = true; return; }
      checking = true; let changed = false;
      try {
        nested = false;
        for (const [entryKey, entry] of records) {
          const [bridgeId] = JSON.parse(entryKey) as [string, string];
          let fingerprint: string | null = null;
          try { fingerprint = sessionAuthority(client, bridgeId); } catch { /* fail closed */ }
          if (!fingerprint || entry.fingerprint !== fingerprint || nested) { entry.epoch++; records.delete(entryKey); changed = true; }
        }
        if (nested) { for (const entry of records.values()) entry.epoch++; records.clear(); changed = true; }
      } finally { checking = false; }
      if (changed) memory.losses++;
      if (changed && active) set();
      if (losses.current !== memory.losses && active && selectedRef.current) {
        try { if (sessionAuthority(client, (JSON.parse(selectedRef.current) as [string, string])[0])) { losses.current = memory.losses; setBack(n => n + 1); } } catch { /* Still lost. */ }
      }
    };
    const offRuntime = client.securityRuntime.onChange(check); const offAccount = subscribeAuthority?.(check); check();
    const timer = setInterval(check, 1000);
    return () => { active = false; clearInterval(timer); offRuntime(); offAccount?.(); };
  }, [client, userId, subscribeAuthority, memory, set]);
  const entryFor = useCallback((): Entry | null => {
    if (!client || !session || !client.securityRuntime) return null;
    let fingerprint: string | null = null; try { fingerprint = sessionAuthority(client, session.bridgeId); } catch { return null; }
    if (!fingerprint) return null;
    const current = records.get(key);
    if (current && current.fingerprint === fingerprint) { records.delete(key); records.set(key, current); return current; }
    if (current) current.epoch++;
    const next: Entry = { draft: '', revision: 0, turns: [], readSequence: 0, fingerprint, epoch: 0, pendingByText: new Map(), sending: false, error: null };
    records.delete(key); records.set(key, next);
    while (records.size > 32) records.delete(records.keys().next().value!);
    return next;
  }, [client, session?.bridgeId, session?.id, key, records]);
  const merge = (entry: Entry, incoming: PreviewChatTurn[]) => {
    const byId = new Map(entry.turns.map(item => [item.id, item]));
    for (const item of incoming) {
      const prior = byId.get(item.id);
      if (prior && (prior.sequence !== item.sequence || prior.role !== item.role || prior.text !== item.text)) throw new Error('Invalid conversation history');
      if ([...byId.values()].some(other => other.sequence === item.sequence && other.id !== item.id)) throw new Error('Invalid conversation history');
      byId.set(item.id, item);
    }
    if (byId.size > PREVIEW_CHAT_MAX_TURNS) throw new Error('Invalid conversation history');
    entry.turns = [...byId.values()].sort((a, b) => a.sequence - b.sequence);
  };
  useEffect(() => {
    if (!enabled || !documentVisible || !readable || !client || !session) return;
    const entry = entryFor(); if (!entry) return;
    let active = true; let timer: ReturnType<typeof setTimeout> | undefined; const epoch = entry.epoch;
    const valid = () => {
      if (!active || records.get(key) !== entry || entry.epoch !== epoch || selectedRef.current !== key) return false;
      try { return sessionAuthority(client, session.bridgeId) === entry.fingerprint; } catch { return false; }
    };
    const poll = async () => {
      try {
        let cursor = entry.cursor; let pages = 0;
        do {
          const result = await sendCommand({ type: 'preview_chat_list', requestId: uuidv4(), payload: { bridgeId: session.bridgeId, sessionId: session.id, ...(cursor ? { cursor } : {}) } });
          if (!valid()) return;
          if (!result.success) { const code = object(result.data) ? result.data.code : undefined; entry.error = (code === 'unknown_command' || result.error === 'Unknown command type: preview_chat_list') ? 'Update ftown on the computer that runs this session to use conversation.' : 'Conversation unavailable.'; break; }
          const next = page(result.data, session.id, cursor); if (!next) throw new Error('Invalid conversation history');
          if (next.turns.length && next.turns[0].sequence <= entry.readSequence) throw new Error('Invalid conversation history');
          merge(entry, next.turns); if (next.turns.length) entry.readSequence = next.turns[next.turns.length - 1].sequence; entry.cursor = next.cursor; cursor = next.cursor; if (!entry.pending) entry.error = null;
          if (!next.hasMore) break;
          if (++pages > PREVIEW_CHAT_MAX_TURNS / PREVIEW_CHAT_PAGE_TURNS + 1) throw new Error('Invalid conversation history');
        } while (valid());
      } catch { if (valid()) entry.error = 'Conversation unavailable.'; }
      if (valid()) { set(); timer = setTimeout(() => void poll(), PREVIEW_CHAT_POLL_MS); }
    };
    void poll(); return () => { active = false; clearTimeout(timer); };
  }, [enabled, documentVisible, readable, client, userId, session?.id, session?.bridgeId, key, sendCommand, entryFor, back]);
  const flush = useCallback(() => {
    clearTimeout(memory.timer); memory.timer = undefined;
    const waiting = [...memory.unsaved.values()]; memory.unsaved.clear(); for (const write of waiting) write();
  }, [memory]);
  const sameComputer = (entry: Entry) => { try { return !!client && !!session && sessionAuthority(client, session.bridgeId) === entry.fingerprint; } catch { return false; } };
  /** `now`: before a message goes out, and when it is known what became of it. */
  const save = useCallback((entry: Entry, now = false) => {
    if (!kept || !session) return;
    const place = { bridgeId: session.bridgeId, sessionId: session.id };
    memory.unsaved.set(entry, () => {
      const sent = entry.pending?.text === entry.draft ? { id: entry.pending.id, mode: entry.pending.mode } : null;
      if (!entry.draft.trim()) kept.writeMessage(place, null);
      // Once no half is there any more the page is left, and nothing comes into the store any more: it may just have been cleared. Nor under the key of another computer.
      else if (memory.shown.size && sameComputer(entry)) kept.writeMessage(place, { text: entry.draft, sent });
    });
    if (now || !entry.draft.trim()) flush(); else memory.timer ??= setTimeout(flush, SAVE_AFTER_MS);
  }, [client, kept, session?.bridgeId, session?.id, memory, flush]);
  useEffect(() => {
    const draw = () => redraw(n => n + 1); memory.shown.add(draw);
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush); document.addEventListener('visibilitychange', hidden);
    return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', hidden); flush(); memory.shown.delete(draw); };
  }, [memory, flush]);
  useEffect(() => {
    if (!enabled || !readable || !kept || !session) return;
    const entry = entryFor(); if (!entry || entry.asked) return;
    entry.asked = true;
    flush();
    // What was typed on this page is newer.
    if (entry.revision) return;
    const begun = kept.readMessage({ bridgeId: session.bridgeId, sessionId: session.id }); if (!begun) return;
    entry.draft = begun.text; entry.revision++;
    if (begun.sent) {
      const { id, mode } = begun.sent; entry.pending = { id, mode, text: begun.text, revision: entry.revision }; entry.pendingByText.set(begun.text, entry.pending);
      entry.error = mode === 'uncertain' ? UNCERTAIN : UNCONFIRMED;
    }
    set();
  }, [enabled, readable, kept, session?.bridgeId, session?.id, entryFor, back, flush, set]);
  const setDraft = useCallback((value: string) => { const entry = entryFor(); if (!entry) return; entry.draft = value; entry.revision++; entry.pending = entry.pendingByText.get(value); entry.error = null; save(entry); set(); }, [entryFor, save]);
  const send = useCallback(async () => {
    const entry = entryFor(); if (!entry || !client || !session || !readable || session.status !== 'running' || !session.shellType || !PREVIEW_CHAT_AGENT_SHELLS.some(shell => shell === session.shellType) || !client.securityRuntime?.bridge(session.bridgeId)?.permissions.includes('control') || entry.sending || !textValid(entry.draft)) return;
    const pending = entry.pending?.mode === 'uncertain' && entry.pending.text === entry.draft ? entry.pending : { id: uuidv4(), text: entry.draft, revision: entry.revision, mode: 'uncertain' as const };
    entry.pending = pending; entry.pendingByText.set(pending.text, pending); entry.sending = true; entry.error = null; const epoch = entry.epoch; save(entry, true); set();
    const valid = () => {
      if (records.get(key) !== entry || entry.epoch !== epoch) return false;
      try { return sessionAuthority(client, session.bridgeId) === entry.fingerprint; } catch { return false; }
    };
    try {
      const result = await sendCommand({ type: 'preview_chat_send', requestId: uuidv4(), payload: { bridgeId: session.bridgeId, sessionId: session.id, id: pending.id, text: pending.text } });
      if (!valid()) return;
      if (!result.success) {
        const code = object(result.data) ? result.data.code : undefined;
        const olderBridge = result.error === 'Unknown command type: preview_chat_send';
        const definite = olderBridge || (typeof code === 'string' && definiteSendRejections.has(code));
        if (definite) {
          entry.error = olderBridge ? 'Update ftown on the computer that runs this session to use conversation.' : 'Message could not be sent.';
          if (entry.pendingByText.get(pending.text) === pending) entry.pendingByText.delete(pending.text);
          if (entry.pending === pending) entry.pending = undefined;
        } else {
          entry.pendingByText.set(pending.text, pending);
          if (entry.draft === pending.text) entry.pending = pending;
          entry.error = UNCERTAIN;
        }
      }
      else {
        const body = result.data; const item = object(body) && body.sessionId === session.id ? turn(body.turn) : null;
        if (!item || item.role !== 'user' || item.id !== pending.id || item.text !== pending.text) throw new Error('Invalid response');
        merge(entry, [item]);
        if (item.delivery === 'queued') { if (entry.revision === pending.revision && entry.draft === pending.text) { entry.draft = ''; entry.revision++; } if (entry.pendingByText.get(pending.text) === pending) entry.pendingByText.delete(pending.text); if (entry.pending === pending) entry.pending = undefined; }
        else { const uncertain: Pending = { ...pending, mode: 'unconfirmed' }; entry.pendingByText.set(pending.text, uncertain); if (entry.draft === pending.text) entry.pending = uncertain; entry.error = UNCONFIRMED; }
      }
    } catch { if (valid()) { entry.pendingByText.set(pending.text, pending); if (entry.draft === pending.text) entry.pending = pending; entry.error = UNCERTAIN; } }
    finally { if (valid()) { entry.sending = false; save(entry, true); set(); } }
  }, [client, session, readable, sendCommand, entryFor, key, save]);
  const entry = records.get(key);
  const canSend = !!client && !!session && readable && session.status === 'running' && !!session.shellType && PREVIEW_CHAT_AGENT_SHELLS.some(shell => shell === session.shellType) && !!client.securityRuntime?.bridge(session.bridgeId)?.permissions.includes('control');
  return { draft: entry?.draft ?? '', turns: entry?.turns ?? [], error: entry?.error ?? null, sending: entry?.sending ?? false, pendingMode: entry?.pending && entry.pending.text === entry.draft ? entry.pending.mode : null, draftValid: textValid(entry?.draft ?? ''), canSend, setDraft, send };
}
export type PreviewConversationView = ReturnType<typeof usePreviewConversation>;
