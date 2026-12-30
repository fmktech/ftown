"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { PREVIEW_POLL_MS, PREVIEW_WAIT_MS, type PreviewUnavailableReason, type SessionPreviewDescriptor, type SessionPreviewFile, type SessionPreviewStatus } from '@ftown/protocol/session-preview';
import type { MessageClient } from '@/lib/message-client';
import type { BridgeRpc } from '@/hooks/useBridgeRpc';
import { PREVIEW_ASK_BYTES, isPreviewDescriptor, parseChunk, parseStatus, verifyPreview } from '@/lib/session-preview';
import { sessionAuthority } from '@/lib/session-authority';

/** Nothing to show: checks start at the usual pace and slow down to this one. */
const PREVIEW_ABSENT_POLL_MS = 10_000;

export type SessionPreviewAuthoritySubscriber = (listener: () => void) => () => void;
type PreviewState =
  | { kind: 'loading' | 'offline' | 'unregistered' | 'error' }
  | { kind: 'unavailable'; reason: PreviewUnavailableReason }
  /** Not loaded: so many bytes would travel, and nobody has pressed "Load". */
  | { kind: 'large'; bytes: number }
  /** `newer`: a version of so many bytes is there and waits for "Load". */
  | { kind: 'ready'; html: string; revision: string; key: string; updating: boolean; file: SessionPreviewFile; newer?: number };
interface Target { bridgeId: string; sessionId: string; preview: SessionPreviewDescriptor; file: SessionPreviewFile }
interface Options { client: MessageClient | null; userId: string; target: Target | null; visible: boolean; readable: boolean; securityGeneration: number; sendCommand: BridgeRpc['sendCommand']; subscribeAuthority?: SessionPreviewAuthoritySubscriber }
type Complete = { html: string; revision: string; totalBytes: number; key: string; file: SessionPreviewFile };
interface Store {
  identity: string; client: MessageClient | null; runtime: MessageClient['securityRuntime']; userId: string; readable: boolean; subscriber?: SessionPreviewAuthoritySubscriber;
  visible: boolean; documentVisible: boolean; securityGeneration: number; epoch: number; nonce: number; manualRequested: number; manualApplied: number; hardEpoch: number;
  complete: Complete | null; status: PreviewState; fingerprint: string | null;
  /** The bridge said it can hold a status request until the file changes. Learned from its answers, forgotten on any failure. */
  waitable: boolean;
  /** Checks in a row that found nothing to show. */
  absent: number;
  /** The large version the person is asked about. */
  asked: { revision: string; totalBytes: number; bytes: number; /** The person keeps what is shown; "Refresh" asks again. */ away?: boolean } | null;
  /** "Load" was pressed. It holds until a version is there, also through a lost connection or a change of the file on the way. */
  allowed: boolean;
  /** The last manual refresh for which "loading" was shown. */
  loadingShown: number;
}

/** What is shown while no check is running, or null without a page and without a question. */
function shownNow({ complete, asked, allowed }: Store): PreviewState | null {
  const waiting = allowed || (complete && asked?.away) ? null : asked;
  if (complete) return { kind: 'ready', ...complete, updating: false, ...(waiting && { newer: waiting.bytes }) };
  return waiting && { kind: 'large', bytes: waiting.bytes };
}

/** The last check ended without a page, and this is what the panel says until something changes. */
const isAbsent = (state: PreviewState) => state.kind === 'unavailable' || state.kind === 'unregistered' || state.kind === 'error';
const sameAbsence = (a: PreviewState, b: PreviewState) => a.kind === b.kind && (a.kind !== 'unavailable' || b.kind !== 'unavailable' || a.reason === b.reason);

type ReadyStatus = Extract<SessionPreviewStatus, { totalBytes: number }>;
const gzipSize = (status: ReadyStatus) => typeof DecompressionStream === 'function' ? status.gzipBytes : undefined;
const transferSize = (status: ReadyStatus) => gzipSize(status) ?? status.totalBytes;

function isTransient(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'code' in value
    && (value.code === 'bridge_offline' || value.code === 'epoch_changed' || value.code === 'no_data_connection'
      || value.code === 'unsent' || value.code === 'outcome_unknown');
}
function isAuthorityDenial(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('code' in value) || typeof value.code !== 'string') return false;
  return ['permission_denied', 'endpoint_revoked', 'key_changed', 'approval_required'].includes(value.code) || value.code.startsWith('account_');
}

export function useSessionPreview({ client, userId, target: requestedTarget, visible, readable, securityGeneration, sendCommand, subscribeAuthority }: Options) {
  // Old bridges send the pre-multi-file shape ({ id, fileName } with no files
  // array) and a stale selection may name a file outside the current set: both
  // are treated as no preview, never fetched and never thrown on.
  const target = requestedTarget && isPreviewDescriptor(requestedTarget.preview) && requestedTarget.file && requestedTarget.preview.files.some(entry => entry.id === requestedTarget.file.id) ? requestedTarget : null;
  const identity = target ? JSON.stringify([target.bridgeId, target.sessionId, target.preview.id, target.file.id]) : '';
  const [documentVisible, setDocumentVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  const [, redraw] = useState(0);
  const refreshRef = useRef<() => void>(() => {});
  const loadRef = useRef<() => void>(() => {});
  const authorityCheckRef = useRef<() => void>(() => {});
  const storeRef = useRef<Store>({ identity, client, runtime: client?.securityRuntime, userId, readable, subscriber: subscribeAuthority, visible, documentVisible, securityGeneration,
    epoch: 0, nonce: 0, manualRequested: 0, manualApplied: 0, hardEpoch: 0, complete: null, status: { kind: 'loading' }, fingerprint: null, waitable: false, absent: 0, asked: null, allowed: false, loadingShown: 0 });
  const store = storeRef.current;
  const clear = () => { store.hardEpoch++; store.epoch++; store.manualApplied = store.manualRequested; store.complete = null; store.asked = null; store.allowed = false; store.fingerprint = null; store.status = { kind: 'loading' }; store.waitable = false; store.absent = 0; };
  if (store.identity !== identity || store.client !== client || store.runtime !== client?.securityRuntime || store.userId !== userId || store.subscriber !== subscribeAuthority) {
    clear(); store.identity = identity; store.client = client; store.runtime = client?.securityRuntime; store.userId = userId; store.subscriber = subscribeAuthority;
  }
  if (store.readable !== readable) {
    store.readable = readable;
    if (!client?.securityRuntime) clear();
    else { store.epoch++; store.status = shownNow(store) ?? store.status; }
  }
  if (store.visible !== visible || store.documentVisible !== documentVisible) {
    store.epoch++; store.visible = visible; store.documentVisible = documentVisible;
    store.status = shownNow(store) ?? store.status;
  }
  if (store.securityGeneration !== securityGeneration) {
    store.securityGeneration = securityGeneration;
    // Unobservable clients cannot prove that authority survived the notification.
    if (!client?.securityRuntime) clear();
    else {
      store.epoch++;
      store.status = shownNow(store) ?? store.status;
    }
  }
  const epoch = store.epoch;
  useEffect(() => {
    const change = () => {
      const next = document.visibilityState === 'visible';
      if (store.documentVisible !== next) { store.epoch++; store.documentVisible = next; }
      if (next) authorityCheckRef.current();
      setDocumentVisible(next);
    };
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, [store]);
  useEffect(() => {
    if (!target || !client) return;
    const runtime = client.securityRuntime;
    if (!runtime && !subscribeAuthority) return;
    let active = true; let checking = false; let recheck = false;
    const check = (notification: boolean) => {
      if (!active || store.identity !== identity || store.client !== client || store.runtime !== runtime || store.userId !== userId || store.subscriber !== subscribeAuthority) return;
      if (checking) { recheck = true; return; }
      checking = true;
      let invalidated = false;
      try {
        recheck = false;
        let fingerprint: string | null = null;
        try { fingerprint = sessionAuthority(client, target.bridgeId); } catch { fingerprint = null; }
        // A nested authority update means the snapshot was not stable. Fail closed.
        if (recheck) fingerprint = null;
        const changed = !fingerprint || (store.fingerprint !== null && store.fingerprint !== fingerprint);
        if (changed) {
          invalidated = true;
          store.hardEpoch++; store.epoch++; store.manualApplied = store.manualRequested; store.complete = null; store.asked = null; store.allowed = false; store.status = { kind: 'offline' }; store.fingerprint = fingerprint;
        } else {
          store.fingerprint = fingerprint;
          if (notification) {
            store.epoch++;
            store.status = shownNow(store) ?? store.status;
          }
        }
      } finally { checking = false; }
      if (active && (notification || invalidated)) redraw(value => value + 1);
    };
    const onChange = () => check(true);
    const offRuntime = runtime?.onChange(onChange);
    const offAccount = subscribeAuthority?.(onChange);
    authorityCheckRef.current = () => check(false);
    check(false);
    const timer = setInterval(() => check(false), PREVIEW_POLL_MS);
    return () => { active = false; clearInterval(timer); authorityCheckRef.current = () => {}; offRuntime?.(); offAccount?.(); };
  }, [client, client?.securityRuntime, userId, identity, target?.bridgeId, subscribeAuthority, store]);
  useEffect(() => {
    if (!target || !visible || !client || !readable || !documentVisible || (client.securityRuntime && (!store.fingerprint || client.securityRuntime.state(target.bridgeId).status !== 'ready'))) return;
    let active = true; let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Set while a status request is held open by the bridge: calling it abandons that request so a manual refresh runs at once.
    let abandonWait: (() => void) | null = null;
    const ABANDONED = Symbol('abandoned');
    const isActive = () => active && store.epoch === epoch;
    const mayCommit = () => {
      if (!isActive()) return false;
      if (!client.securityRuntime) return true;
      let authorized = false;
      try { authorized = !!store.fingerprint && sessionAuthority(client, target.bridgeId) === store.fingerprint; } catch { authorized = false; }
      if (!isActive()) return false;
      if (!authorized) {
        store.hardEpoch++; store.epoch++; store.manualApplied = store.manualRequested; store.complete = null; store.asked = null; store.allowed = false; store.fingerprint = null; store.status = { kind: 'offline' };
        redraw(value => value + 1); return false;
      }
      return true;
    };
    const render = () => { if (isActive()) redraw(value => value + 1); };
    const schedule = () => { if (isActive()) timer = setTimeout(() => void poll(), Math.min(PREVIEW_POLL_MS * 2 ** Math.max(0, store.absent - 1), PREVIEW_ABSENT_POLL_MS)); };
    /** Nothing to show. The same answer again leaves everything as it is, so the panel stands still. */
    const settle = (status: PreviewState) => {
      store.absent++;
      if (!store.complete && sameAbsence(store.status, status)) return;
      store.hardEpoch++; store.complete = null; store.asked = null; store.status = status;
    };
    const command = async (type: 'session_preview_status' | 'session_preview_chunk', payload: Record<string, unknown>) => {
      const response = await sendCommand({ type, payload, requestId: uuidv4() });
      if (!response.success) {
        if (typeof response.data === 'object' && response.data !== null && 'code' in response.data) throw response.data;
        throw new Error('Preview request failed');
      }
      return response.data;
    };
    const poll = async () => {
      if (!isActive() || busy) return;
      busy = true;
      const manualVersion = store.manualRequested;
      const manual = manualVersion > store.manualApplied;
      const allowed = store.allowed;
      let shown = store.status;
      try {
        let complete = store.complete;
        if (complete && (manual || allowed)) { store.status = { kind: 'ready', ...complete, updating: true }; render(); }
        else if (!complete && (allowed || store.status.kind !== 'large') && (!isAbsent(store.status) || manualVersion > store.loadingShown)) { store.loadingShown = manualVersion; store.status = { kind: 'loading' }; render(); }
        shown = store.status;
        const base = { bridgeId: target.bridgeId, sessionId: target.sessionId, previewId: target.preview.id, fileId: target.file.id };
        // With content already shown and a bridge that can wait, the request stays open until the file changes (or the wait ends):
        // an idle preview then costs one request per wait instead of one per second.
        // A large version that waits for the person is known too, so an idle question costs no more than an idle preview.
        const known = (allowed ? null : store.asked) ?? complete;
        const wait = !!known && !manual && !allowed && store.waitable;
        const request = command('session_preview_status', { ...base, ...(known ? { knownRevision: known.revision } : {}), ...(wait ? { waitMs: PREVIEW_WAIT_MS } : {}) });
        let raw: unknown;
        if (wait) {
          raw = await Promise.race([request, new Promise<typeof ABANDONED>(resolve => { abandonWait = () => resolve(ABANDONED); })]);
          abandonWait = null;
          if (raw === ABANDONED) { request.catch(() => {}); return; }
        } else raw = await request;
        if (!mayCommit()) return;
        const status = parseStatus(raw, target.preview.id, target.file.id);
        store.waitable = (status.state === 'ready' || status.state === 'unchanged') && status.wait === true;
        if (status.state === 'unregistered' || status.state === 'unavailable') {
          if (status.state === 'unregistered') store.manualApplied = manualVersion;
          settle(status.state === 'unregistered' ? { kind: 'unregistered' } : { kind: 'unavailable', reason: status.reason });
        } else if (status.state === 'unchanged') {
          if (!known || known.revision !== status.revision || known.totalBytes !== status.totalBytes) throw new Error('Invalid unchanged response');
          // The person allowed a version that is gone again: the next large one asks anew.
          if (known === complete) { store.asked = null; store.allowed = false; }
          if (manual) store.manualApplied = manualVersion;
          if (manual && complete) complete = { ...complete, key: `${identity}:${status.revision}:${++store.nonce}` };
          store.complete = complete; store.status = shownNow(store) ?? { kind: 'loading' };
        } else if (complete && store.asked && status.revision === complete.revision) {
          // The file is again what is shown: nothing to load.
          store.asked = null; store.allowed = false; store.manualApplied = manualVersion; store.status = shownNow(store)!;
        } else if (!store.allowed && transferSize(status) > PREVIEW_ASK_BYTES) {
          store.absent = 0; store.manualApplied = manualVersion;
          store.asked = { revision: status.revision, totalBytes: status.totalBytes, bytes: transferSize(status) };
          store.status = shownNow(store)!;
        } else {
          if (complete) { store.status = { kind: 'ready', ...complete, updating: true }; render(); }
          const gzipBytes = gzipSize(status);
          const transferBytes = transferSize(status);
          const encoding = gzipBytes === undefined ? undefined : 'gzip';
          const bytes = new Uint8Array(transferBytes);
          let offset = 0; let abandoned = false;
          do {
            const rawChunk = await command('session_preview_chunk', { ...base, revision: status.revision, offset, ...(encoding && { encoding }) });
            if (!mayCommit()) return;
            const chunk = parseChunk(rawChunk, target.preview.id, target.file.id, status.revision, transferBytes, offset, encoding);
            if (chunk.state === 'stale_revision') { store.absent = 0; abandoned = true; break; }
            if (chunk.state === 'unavailable') { settle({ kind: 'unavailable', reason: chunk.reason }); abandoned = true; break; }
            bytes.set(chunk.bytes, offset); offset += chunk.bytes.length;
            if (chunk.done) break;
          } while (offset < transferBytes);
          if (!abandoned) {
            const html = await verifyPreview(bytes, status.revision, encoding ? status.totalBytes : undefined);
            if (!mayCommit()) return;
            complete = { html, revision: status.revision, totalBytes: status.totalBytes, key: `${identity}:${status.revision}:${++store.nonce}`, file: target.file };
            if (manual) store.manualApplied = manualVersion;
            store.absent = 0; store.complete = complete; store.asked = null; store.allowed = false; store.status = shownNow(store)!;
          } else store.status = shownNow(store) ?? store.status;
        }
        if (store.status !== shown) render();
      } catch (error) {
        abandonWait = null;
        // An older bridge refuses the wait field; ask plainly until a bridge offers it again.
        store.waitable = false;
        if (isActive()) {
          let retain = false;
          const browserOffline = typeof navigator !== 'undefined' && !navigator.onLine;
          if (!isAuthorityDenial(error) && (isTransient(error) || browserOffline) && store.complete && client.securityRuntime && store.fingerprint) {
            try { retain = sessionAuthority(client, target.bridgeId) === store.fingerprint; } catch { retain = false; }
          }
          if (!isActive()) return;
          if (retain && store.complete) store.status = shownNow(store)!;
          else {
            if (isAuthorityDenial(error)) store.manualApplied = store.manualRequested;
            settle({ kind: 'error' });
          }
          if (store.status !== shown) render();
        }
      } finally {
        busy = false;
        if (isActive()) { if (store.manualRequested > manualVersion || (store.allowed && !allowed)) void poll(); else schedule(); }
      }
    };
    refreshRef.current = () => {
      store.manualRequested++; store.absent = 0; if (store.asked) store.asked.away = false;
      // A quiet check may still be open: the answer to the click must not wait for it.
      if (busy && !store.complete && isAbsent(store.status)) { store.loadingShown = store.manualRequested; store.status = { kind: 'loading' }; render(); }
      if (timer) clearTimeout(timer); if (!busy) void poll(); else abandonWait?.();
    };
    loadRef.current = () => {
      if (!store.asked || store.allowed) return;
      store.allowed = true; store.absent = 0;
      store.status = store.complete ? { kind: 'ready', ...store.complete, updating: true } : { kind: 'loading' }; render();
      if (timer) clearTimeout(timer); if (!busy) void poll(); else abandonWait?.();
    };
    void poll();
    return () => { active = false; abandonWait = null; clearTimeout(timer); refreshRef.current = () => {}; loadRef.current = () => {}; };
  }, [client, userId, identity, target?.bridgeId, target?.sessionId, target?.preview.id, target?.file.id, visible, readable, documentVisible, sendCommand, epoch, store]);
  const refresh = useCallback(() => refreshRef.current(), []);
  const load = useCallback(() => loadRef.current(), []);
  const state: PreviewState = !target ? { kind: 'unregistered' } : !client || (!readable && !store.complete) ? { kind: 'offline' } : store.status;
  const putAway = useCallback(() => {
    const store = storeRef.current;
    if (!store.asked || !store.complete || store.allowed) return;
    store.asked.away = true; store.status = shownNow(store)!; redraw(value => value + 1);
  }, []);
  const getHardEpoch = useCallback(() => storeRef.current.hardEpoch, []);
  return { state, refresh, load, putAway, getHardEpoch };
}
export type SessionPreviewView = ReturnType<typeof useSessionPreview>;
