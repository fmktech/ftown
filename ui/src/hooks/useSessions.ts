"use client";

import { keptWorktree, type KeptWorktree } from "@/lib/kept-worktrees";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import type { MessageClient, MessageSubscription } from "@/lib/message-client";
import { v4 as uuidv4 } from "uuid";
import {
  Session,
  SessionUsage,
  ShellType,
  Command,
  CommandResponse,
  CreateSessionPayload,
  HandoffSessionPayload,
  RenameSessionPayload,
  RemoveSessionPayload,
  UpdateSessionParentPayload,
  parseSessionBlock,
} from "@/types";
import type { BridgeRpc } from "@/hooks/useBridgeRpc";
import { accountChannel } from "@security/ledger/channels";
import { buildUsagePollBatches } from "@/lib/live-usage-polling";
import { isPreviewDescriptor } from "@/lib/session-preview";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { createReviewWishes } from "@/lib/review-wishes";
import { createPlaces, createTurns, withWishes } from "@/lib/session-turns";
import { commandFailure, NO_ANSWER_IN_TIME } from "@/lib/command-failure";

// Re-exported for existing consumers (NewSessionModal, session pickers); the
// type now lives with the transport that produces it.
export type { BridgeExecResponse } from "@/hooks/useBridgeRpc";

// How long an optimistically-removed session id stays "tombstoned": a late
// status update or an in-flight list_sessions snapshot for that id is ignored
// for this window so a just-deleted row cannot reappear before the bridge's
// authoritative 'removed' broadcast arrives.
const REMOVED_TOMBSTONE_MS = 12_000;
const LIST_REPLY_WINDOW_MS = 30_000;
const MAX_LIST_REQUESTS = 64;
/** How often one computer is asked again for a list it has not given. The pauses double. */
const OWNER_LIST_RETRIES = 3;
/** After a clear failure nobody has to wait for an answer: again at once, then after these pauses. */
const REFUSED_LIST_PAUSES_MS = [0, 5_000, 20_000];
/** A computer that never gave its list is still asked now and then, once each time. */
const MISSING_LIST_AGAIN_MS = 3 * 60_000;
// The sessions channel retains 24 hours of history. The extra hour also covers
// a list request already in flight when that history expires.
const REMOVAL_MARKER_MS = 25 * 60 * 60_000;
const CACHE_SWEEP_MS = 60 * 60_000;
type StreamPosition = { offset: number; epoch: string };
function streamPosition(value: { offset?: number; epoch?: string } | null | undefined): StreamPosition | null {
  return value && Number.isSafeInteger(value.offset) && value.offset! >= 0 && typeof value.epoch === "string" && value.epoch.length > 0
    ? { offset: value.offset!, epoch: value.epoch } : null;
}

function isSessionUsage(value: unknown): value is SessionUsage {
  if (typeof value !== "object" || value === null) return false;
  const usage = value as Record<string, unknown>;
  return typeof usage.inputTokens === "number"
    && typeof usage.outputTokens === "number"
    && typeof usage.cacheReadTokens === "number"
    && typeof usage.cacheWriteTokens === "number"
    && typeof usage.totalTokens === "number"
    && Array.isArray(usage.models)
    && usage.models.every((model) => typeof model === "string")
    && typeof usage.harness === "string"
    && typeof usage.collectedAt === "string";
}

function acceptSessionRow(value: unknown): Session | null {
  if (!isSessionRow(value)) return null;
  if (value.block !== undefined) {
    const block = parseSessionBlock(value.block);
    if (block) value.block = block;
    else delete value.block;
  }
  return value;
}

function isSessionRow(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  const optionalStrings = ["projectName", "projectId", "parentBridgeId", "prompt", "model", "workingDir", "shellType", "account", "claudeSessionId", "cursorSessionId", "codexSessionId", "piSessionId", "piSessionFile", "opencodeSessionId", "museSessionId", "grokSessionId", "antigravitySessionId", "command", "parentSessionId", "loopId"];
  return (row.preview === undefined || isPreviewDescriptor(row.preview))
    && optionalStrings.every(key => row[key] === undefined || typeof row[key] === "string")
    && (row.allowedAccounts === undefined || (Array.isArray(row.allowedAccounts) && row.allowedAccounts.every(id => typeof id === "string")))
    && (row.usage === undefined || isSessionUsage(row.usage))
    && (row.runtime === undefined || row.runtime === "tmux" || row.runtime === "direct")
    && typeof row.id === "string" && row.id.length > 0
    && typeof row.bridgeId === "string" && row.bridgeId.length > 0
    && typeof row.name === "string" && typeof row.createdAt === "string"
    && typeof row.updatedAt === "string"
    && typeof row.status === "string"
    && ["pending", "running", "completed", "error", "disconnected"].includes(row.status);
}

function ownerCacheKey(client: MessageClient | null, userId: string | null, bridgeId: string, removedId?: string): string | undefined {
  const runtime = client?.securityRuntime;
  if (!userId || !runtime?.identity?.endpoint.id) return;
  const pin = runtime.bridge(bridgeId);
  if (!pin?.permissions.includes("read") || ["revoked", "key_changed"].includes(runtime.state(bridgeId).status)) return;
  const scope = removedId === undefined ? [bridgeId, pin.endpoint.id] : [bridgeId, pin.endpoint.id, removedId];
  return JSON.stringify([userId, runtime.identity.endpoint.id]) + ":" + JSON.stringify(scope);
}

// An invalid registration must not leave a previously trusted frame active.
function clearInvalidPreviews(current: Session[], incoming: unknown[]): Session[] {
  const invalid = new Set<string>();
  for (const value of incoming) {
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    if (typeof row.id === "string" && typeof row.bridgeId === "string" && row.preview !== undefined && !isPreviewDescriptor(row.preview)) invalid.add(JSON.stringify([row.bridgeId, row.id]));
  }
  if (!invalid.size) return current;
  return current.map(session => {
    if (!session.preview || !invalid.has(JSON.stringify([session.bridgeId, session.id]))) return session;
    const next = { ...session }; delete next.preview; return next;
  });
}

export function mergeSessionSnapshot(current: Session | undefined, incoming: Session): Session {
  let merged = incoming;
  const pullRequest = parsePullRequestUrl(incoming.pullRequestUrl);
  if (pullRequest) {
    if (incoming.pullRequestUrl !== pullRequest.url) merged = { ...incoming, pullRequestUrl: pullRequest.url };
  } else if (Object.hasOwn(incoming, "pullRequestUrl")) {
    merged = { ...incoming };
    delete merged.pullRequestUrl;
  }
  if (!current) return merged;
  if (
    current.usage
    && (!incoming.usage || incoming.usage.collectedAt <= current.usage.collectedAt)
  ) {
    merged = { ...merged, usage: current.usage };
  }
  if (!incoming.bridgeId && current.bridgeId) {
    merged = { ...merged, bridgeId: current.bridgeId };
  }
  return merged;
}

interface SessionUpdateMessage {
  type: 'session_update'; session: Session; timestamp: string;
}
interface SessionSnapshotRequiredMessage {
  type: 'session_snapshot_required'; bridgeId: string; timestamp: string;
}

export interface CreateSessionOptions {
  name?: string;
  model?: string;
  workingDir?: string;
  bridgeId?: string;
  shellType?: ShellType;
  account?: string;
  allowedAccounts?: string[];
  projectName?: string;
  parentBridgeId?: string;
  parentSessionId?: string;
  claudeSessionId?: string;
  cursorSessionId?: string;
  codexSessionId?: string;
  museSessionId?: string;
  grokSessionId?: string;
  antigravitySessionId?: string;
  piSessionId?: string;
  piSessionFile?: string;
  opencodeSessionId?: string;
  env?: Record<string, string>;
  createMissingWorkingDir?: boolean;
}

export class CreateSessionBridgeError extends Error {
  readonly code?: string;
  readonly workingDir?: string;
  readonly canCreate?: boolean;

  constructor(message: string, data?: unknown) {
    super(message);
    this.name = "CreateSessionBridgeError";
    const payload = data as { code?: unknown; workingDir?: unknown; canCreate?: unknown } | undefined;
    this.code = typeof payload?.code === "string" ? payload.code : undefined;
    this.workingDir = typeof payload?.workingDir === "string" ? payload.workingDir : undefined;
    this.canCreate = payload?.canCreate === true;
  }
}

interface UseSessionsResult {
  sessions: Session[];
  createSession: (prompt: string, options?: CreateSessionOptions) => Promise<Session>;
  stopSession: (sessionId: string) => void;
  retrySession: (sessionId: string) => void;
  dismissSessionBlock: (session: Session) => Promise<void>;
  /** Puts the review an agent waits for away on its computer, or back. Only for a computer that gives reviews an id. */
  dismissReview: (session: Session, dismissed: boolean) => Promise<void>;
  handoffSession: (sessionId: string, options?: { shellType?: string; model?: string; name?: string }) => Promise<Session>;
  /** Moves the session with all its agents. */
  moveSessionToProject: (session: Session, projectName: string, detach?: boolean, projectId?: string) => Promise<void>;
  renameSession: (sessionId: string, name: string) => void;
  setSessionParent: (sessionId: string, parentSessionId: string | null) => Promise<void>;
  /** Why the last Stop, Rerun or new name did not work or was not sent; empty: nothing to say. */
  actionError: string;
  clearActionError: () => void;
  /** Worktrees that stay although this page removed their agents. */
  keptWorktrees: readonly KeptWorktree[];
  forgetKeptWorktrees: () => void;
  /** Agents whose Rerun waits until their computer has answered Stop. */
  waitsForStop: ReadonlySet<string>;
  removeSession: (sessionId: string, onlyIfFinished?: boolean, ownerOnline?: boolean) => void;
  /** `connected`: the computer has just connected; a question asked for that same reason, still open, is enough. */
  refreshSessions: (bridgeId?: string, connected?: boolean) => void;
  /** "waiting" until a computer has answered with its sessions or refused to: before that an empty list means nothing. "silent" after two requests without any answer. */
  listing: "waiting" | "done" | "silent";
  /** Computers that have been asked for their sessions and have never given them: still awaited, or given up. */
  missingLists: ReadonlyMap<string, "loading" | "failed">;
}

/**
 * Session domain state: owns the `sessions:updates#{userId}` subscription and
 * the session CRUD commands. All RPC (create/stop/rename/remove/list) goes
 * through the injected BridgeRpc transport (from useBridgeRpc), which owns the
 * shared `commands:rpc#{userId}` channel — this hook never subscribes to it.
 */
export function useSessions(
  client: MessageClient | null,
  userId: string | null,
  rpc: BridgeRpc,
  usageViewSessionId: string | null = null,
): UseSessionsResult {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [listing, setListing] = useState<UseSessionsResult["listing"]>("waiting");
  const [missingLists, setMissingLists] = useState<UseSessionsResult["missingLists"]>(new Map());
  const sessionsSubRef = useRef<MessageSubscription | null>(null);
  const sessionsRef = useRef<Session[]>([]);
  const usageRequestsRef = useRef(new Map<string, { dirty: boolean }>());
  const usageRefreshRef = useRef<() => Promise<void>>(async () => {});
  const usageGenerationRef = useRef(0);
  const confirmedRemovedRef = useRef(new Set<string>());
  const isRemoved = useCallback((id: string, bridgeId: string) => {
    const key = ownerCacheKey(client, userId, bridgeId, id);
    if (confirmedRemovedRef.current.has(key ?? JSON.stringify([bridgeId, id]))) return true;
    // A different tab can confirm removal while this one has a snapshot in flight.
    try { return key !== undefined && localStorage.getItem(key) !== null; } catch { return false; }
  }, [client, userId]);
  const optimisticRef = useRef(new Map<string, { expiry: number; bridgeId?: string }>());
  const observationsRef = useRef(new Map<string, number>());
  const mutationRef = useRef(0);
  const sessionPositionRef = useRef<StreamPosition>({ offset: 0, epoch: "" });
  const sessionNeedsSnapshotRef = useRef(true);
  const readinessRevisionRef = useRef(0);
  const identityRef = useRef({ client, userId });
  if (identityRef.current.client !== client || identityRef.current.userId !== userId) identityRef.current = { client, userId };
  const requestListRef = useRef<(coalesce?: boolean, bridgeId?: string) => void>(() => {});
  const connectedListRef = useRef<(bridgeId: string) => void>(() => {});
  /** Computers that refused their list. Asked again when the encryption to them is ready. */
  const refusedOwnersRef = useRef(new Set<string>());
  const removeRef = useRef<(id: string, optimistic: boolean, onlyIfFinished?: boolean) => void>(() => {});
  const { publishCommand, sendCommand, onResponse, onSubscribed } = rpc;

  // Update the synchronous view before React schedules a render. Request
  // cutoffs and tombstones must reflect all callbacks delivered in one batch.
  const reviewWishesRef = useRef<ReturnType<typeof createReviewWishes> | null>(null);
  const updateSessions = useCallback((update: (prev: Session[]) => Session[]) => {
    const next = update(sessionsRef.current), shown = reviewWishesRef.current?.quiet(next) ?? next;
    sessionsRef.current = shown;
    setSessions(shown);
  }, []);

  // Fast presses: one command on the way for each thing, then only the last wish. The rows above stay what the computers say.
  const [wishes, setWishes] = useState(0);
  const [actionError, setActionError] = useState("");
  const [waitsForStop, setWaitsForStop] = useState<ReadonlySet<string>>(new Set());
  const clearActionError = useCallback(() => setActionError(""), []);
  const [keptWorktrees, setKeptWorktrees] = useState<readonly KeptWorktree[]>([]);
  const forgetKeptWorktrees = useCallback(() => setKeptWorktrees([]), []);
  const turns = useMemo(() => {
    const changed = () => setWishes(n => n + 1);
    /** Sends a change of one session and takes the computer's answer into the list: its report may take another way and come later. */
    const change = async (command: Command, otherwise: string) => {
      const response = await sendCommand(command).catch((error: unknown) => {
        throw new Error(error instanceof Error && error.message === NO_ANSWER_IN_TIME ? NO_ANSWER_IN_TIME : commandFailure(error).error);
      });
      if (!response.success) throw new Error(response.error || otherwise);
      const { sessionId, bridgeId } = command.payload as { sessionId: string; bridgeId: string };
      const updated = acceptSessionRow((response.data as { session?: unknown } | undefined)?.session);
      const current = sessionsRef.current.find(row => row.id === sessionId && row.bridgeId === bridgeId);
      if (!updated || updated.id !== sessionId || updated.bridgeId !== bridgeId || !current || current.updatedAt > updated.updatedAt) return updated;
      observationsRef.current.set(updated.id, ++mutationRef.current);
      updateSessions(prev => prev.map(row => row === current ? mergeSessionSnapshot(row, updated) : row));
      return updated;
    };
    return {
      client, userId, change, stopping: new Map<string, Promise<void>>(), starting: new Map<string, Promise<void>>(), names: createTurns<string>({ changed }),
      places: createPlaces({ rows: () => sessionsRef.current, changed,
        under: async ({ id, bridgeId }, manager) => {
          const payload: UpdateSessionParentPayload = { sessionId: id, bridgeId, parentSessionId: manager?.id ?? null, parentBridgeId: manager?.bridgeId };
          await change({ type: "update_session_parent", requestId: uuidv4(), payload }, "Could not move session.");
        },
        toProject: async ({ id, bridgeId }, { project, projectId }, detach) => {
          const updated = await change({ type: "move_session_to_project", requestId: uuidv4(),
            payload: { sessionId: id, bridgeId, projectName: project || null, ...(project && projectId ? { projectId } : {}), ...(detach ? { detach } : {}) } }, "Could not move session");
          if (!updated || (updated.projectName || "") !== project) throw new Error("Computer returned an invalid project assignment");
        } }),
    };
  }, [client, userId, sendCommand, updateSessions]);
  const turnsRef = useRef(turns); turnsRef.current = turns;
  const shown = useMemo(() => { void wishes; return withWishes(sessions, turns.names.wanted(), turns.places.wanted()); }, [sessions, turns, wishes]);
  /** Says why something did not work, unless the account has changed since. */
  const sayFailed = useCallback((from: typeof turns, sessionId: string, what: string) => (error: unknown) => {
    const row = sessionsRef.current.find(({ id }) => id === sessionId);
    if (turnsRef.current === from && row) setActionError(`“${from.names.wanted().get(sessionId) || row.name || row.prompt?.slice(0, 36) || "Session"}” could not be ${what}. ${error instanceof Error ? error.message : String(error)}`);
  }, []);

  useEffect(() => {
    const runtime = client?.securityRuntime;
    if (!runtime) return;
    const identity = identityRef.current;
    let active = true;
    readinessRevisionRef.current = 0;
    let ready = new Set(runtime.snapshot().filter(state => state.status === "ready").map(state => state.bridgeId));
    const unsubscribe = runtime.onChange(() => {
      if (!active || identityRef.current !== identity) return;
      const next = new Set(runtime.snapshot().filter(state => state.status === "ready").map(state => state.bridgeId));
      const newlyReady = [...next].filter(bridgeId => !ready.has(bridgeId));
      ready = next;
      updateSessions(previous => previous.filter(session => !["revoked", "key_changed"].includes(runtime.state(session.bridgeId).status)));
      if (!newlyReady.length) return;
      readinessRevisionRef.current += 1;
      if (sessionNeedsSnapshotRef.current && document.visibilityState !== "hidden") {
        sessionNeedsSnapshotRef.current = false;
        requestListRef.current(true);
      } else if (document.visibilityState !== "hidden") {
        for (const bridgeId of newlyReady) if (refusedOwnersRef.current.has(bridgeId)) requestListRef.current(true, bridgeId);
      }
    });
    return () => { active = false; unsubscribe(); };
  }, [client, userId, updateSessions]);

  useEffect(() => {
    confirmedRemovedRef.current.clear();
    optimisticRef.current.clear();
    observationsRef.current.clear();
    mutationRef.current = 0;
    usageGenerationRef.current += 1;
    usageRequestsRef.current.clear();
    sessionPositionRef.current = { offset: 0, epoch: "" };
    sessionNeedsSnapshotRef.current = true;
    setListing("waiting");
    setActionError(""); setKeptWorktrees([]); setWaitsForStop(new Set());
    updateSessions(() => []);
    const runtime = client?.securityRuntime;
    if (!userId || !runtime?.identity?.endpoint.id || !runtime.pinnedBridges) return;
    const prefix = JSON.stringify([userId, runtime.identity.endpoint.id]);
    const loaded = new Map<string, string>();
    let nextSweep = 0;
    function restore() {
      if (!runtime) return;
      const pins = runtime.pinnedBridges().filter(pin => pin.permissions.includes("read") && !["revoked", "key_changed"].includes(runtime.state(pin.bridgeId).status));
      const keys = new Map(pins.map(pin => [pin.bridgeId, prefix + ":" + JSON.stringify([pin.bridgeId, pin.endpoint.id])]));
      const now = Date.now();
      if (now < nextSweep && loaded.size === keys.size && [...keys].every(([owner, key]) => loaded.get(owner) === key)) return;
      nextSweep = now + CACHE_SWEEP_MS;
      const rows: Session[] = [];
      try {
        const expired = new Map<string, Map<string, string>>();
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(prefix + ":")) continue;
          const [owner, endpoint, id] = JSON.parse(key.slice(prefix.length + 1));
          const cacheKey = prefix + ":" + JSON.stringify([owner, endpoint]);
          const replacement = keys.get(owner);
          if ((replacement && replacement !== cacheKey) || ["revoked", "key_changed"].includes(runtime.state(owner).status)) {
            localStorage.removeItem(key);
          } else if (typeof id === "string" && Number(localStorage.getItem(key)) <= now) {
            const markers = expired.get(cacheKey) ?? new Map<string, string>();
            markers.set(id, key);
            expired.set(cacheKey, markers);
          }
        }
        for (const [key, markers] of expired) {
          // A background tab may have last written the aggregate. Scrub its copy
          // before releasing the deletion evidence, including when reopening offline.
          const stored = JSON.parse(localStorage.getItem(key) ?? "[]");
          if (Array.isArray(stored)) {
            const keep = stored.filter(row => !markers.has(row?.id));
            if (keep.length !== stored.length) localStorage.setItem(key, JSON.stringify(keep));
          }
          for (const marker of markers.values()) localStorage.removeItem(marker);
        }
        for (const [owner, key] of keys) {
          if (loaded.get(owner) === key) continue;
          const stored = JSON.parse(localStorage.getItem(key) || "[]");
          if (Array.isArray(stored)) rows.push(...stored.filter((row): row is Session => isSessionRow(row) && row.bridgeId === owner && !isRemoved(row.id, owner)).map(row => ({ ...row, lastKnownOnly: true as const })));
        }
      } catch { /* Storage may be unavailable. */ }
      updateSessions(previous => {
        const current = previous.filter(row => keys.has(row.bridgeId) && (!loaded.has(row.bridgeId) || loaded.get(row.bridgeId) === keys.get(row.bridgeId)));
        const ids = new Set(current.map(row => row.id));
        return [...current, ...rows.filter(row => !ids.has(row.id))];
      });
      loaded.clear();
      for (const [owner, key] of keys) loaded.set(owner, key);
    }
    restore();
    const unsubscribe = runtime.onChange(restore);
    const onRemoval = (event: StorageEvent) => {
      if (!event.key?.startsWith(prefix + ":") || event.newValue === null) return;
      try {
        const [bridgeId, , id] = JSON.parse(event.key.slice(prefix.length + 1));
        if (typeof id === "string" && event.key === ownerCacheKey(client, userId, bridgeId, id)) {
          confirmedRemovedRef.current.add(event.key);
          updateSessions(previous => previous.filter(row => row.id !== id || row.bridgeId !== bridgeId));
        }
      } catch { /* Other storage entries are unrelated. */ }
    };
    window.addEventListener("storage", onRemoval);
    const sweep = window.setInterval(restore, CACHE_SWEEP_MS);
    return () => { unsubscribe(); window.clearInterval(sweep); window.removeEventListener("storage", onRemoval); };
  }, [client, userId, updateSessions, isRemoved]);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    let generation = 0;
    // Keep correlation alive for the same budget the transport allows its replies.
    const commandTimeoutMs = client?.commandTimeoutMs;
    const listReplyWindowMs = typeof commandTimeoutMs === "number" && Number.isFinite(commandTimeoutMs) && commandTimeoutMs > 0
      ? commandTimeoutMs : LIST_REPLY_WINDOW_MS;
    const contextGeneration = usageGenerationRef.current;
    /** Questions of this very turn, by computer; "" for one to all. */
    const thisTurn = new Map<string, ReturnType<typeof setTimeout>>();
    /** The newest question to each computer; "" for one to all. */
    const newest = new Map<string, number>();
    let rpcReadyObserved = false;
    let sessionsSubscribedOnce = false;
    const requests = new Map<string, { bridgeId?: string; generation: number; contextGeneration: number; cutoff: number; expiry: number; applied: Set<string>; position: StreamPosition | null; failed: boolean; connected: boolean; retry: number; readinessRevision: number }>();
    const appliedByBridge = new Map<string, number>();
    const snapshotPositions = new Map<string, StreamPosition>();
    const removals = new Map<string, { id: string; timer: ReturnType<typeof setTimeout> }>();
    const pruneRequests = () => {
      for (const [id, request] of requests) {
        if (request.expiry <= Date.now()) requests.delete(id);
      }
    };
    const retryTimers = new Set<ReturnType<typeof setTimeout>>();
    // Each computer is asked, and asked again, for itself: an answer of one says nothing about the others.
    const unanswered = (request: { bridgeId?: string; generation: number; applied: Set<string> }) =>
      request.generation === newest.get(request.bridgeId ?? "") && request.applied.size === 0
      && !(request.bridgeId && (appliedByBridge.get(request.bridgeId) ?? 0) > request.generation);
    const missing = (bridgeId: string, state: "loading" | "failed" | null) => setMissingLists(previous => {
      if ((previous.get(bridgeId) ?? null) === state) return previous;
      const next = new Map(previous);
      if (state) next.set(bridgeId, state); else next.delete(bridgeId);
      return next;
    });
    const giveUp = (bridgeId: string) => {
      if (appliedByBridge.has(bridgeId)) return;
      missing(bridgeId, "failed");
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        if (!active || appliedByBridge.has(bridgeId) || newest.get(bridgeId) !== given) return;
        // Coming back to the page asks all. If that brings nothing from here, this goes on.
        if (document.visibilityState === "hidden") giveUp(bridgeId); else requestList(false, bridgeId, OWNER_LIST_RETRIES);
      }, MISSING_LIST_AGAIN_MS);
      const given = newest.get(bridgeId);
      retryTimers.add(timer);
    };
    const requestList = (coalesce = false, bridgeId?: string, retry = 0, connected = false) => {
      if (!active) return;
      pruneRequests();
      const asked = bridgeId ?? "";
      // Recovery callbacks delivered in the same turn share an unanswered
      // question. Manual refresh and rollback always issue a new cutoff.
      if (coalesce && thisTurn.has(asked)
        && [...requests.values()].some(r => r.bridgeId === bridgeId && !r.failed && unanswered(r))) return;
      const requestId = uuidv4();
      const request = { bridgeId, generation: ++generation, contextGeneration, cutoff: mutationRef.current,
        expiry: Date.now() + listReplyWindowMs, applied: new Set<string>(), failed: false, connected, retry, readinessRevision: readinessRevisionRef.current,
        position: sessionsSubRef.current?.streamPosition?.() ?? streamPosition(sessionPositionRef.current) };
      requests.set(requestId, request);
      newest.set(asked, request.generation);
      if (bridgeId) { refusedOwnersRef.current.delete(bridgeId); if (!appliedByBridge.has(bridgeId) && retry < OWNER_LIST_RETRIES) missing(bridgeId, "loading"); }
      if (!appliedByBridge.size) setListing("waiting");
      // A reply lost across a mobile suspension or on a weak line leaves the list empty or old until something else asks.
      // Ask all once more when the reply window lapses unanswered, and one computer a few times, each time after a longer pause.
      const last = retry >= (bridgeId ? OWNER_LIST_RETRIES : 1);
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        if (!active || !unanswered(request)) return;
        if (retry) setListing(current => current === "waiting" ? "silent" : current);
        if (request.failed) return;
        if (last) { if (bridgeId) giveUp(bridgeId); return; }
        if (document.visibilityState === "hidden") { sessionNeedsSnapshotRef.current = true; return; }
        requestList(false, bridgeId, retry + 1);
      }, listReplyWindowMs * (last ? 1 : 2 ** retry));
      retryTimers.add(timer);
      while (requests.size > MAX_LIST_REQUESTS) requests.delete(requests.keys().next().value!);
      clearTimeout(thisTurn.get(asked));
      thisTurn.set(asked, setTimeout(() => { thisTurn.delete(asked); }, 0));
      // Registration precedes publish, including synchronous subscribe/replies.
      publishCommand({ type: "list_sessions", payload: bridgeId ? { bridgeId } : {}, requestId });
    };
    requestListRef.current = requestList;
    connectedListRef.current = bridgeId => {
      pruneRequests();
      // A transport that names the computers has asked this one for its list as soon as it was connected, and does so after each gap.
      if (![...requests.values()].some(r => r.connected && r.bridgeId === bridgeId && !r.failed)) requestList(false, bridgeId);
    };
    /** `ready`: the computers that have connected, when the transport names them. Without names all are asked. */
    const requestReady = (ready: Iterable<string> | undefined, coalesce: boolean) => {
      const ids = ready && [...ready];
      if (!ids?.length) return requestList(coalesce);
      for (const id of ids) requestList(true, id, 0, true);
    };
    const blocked = (id: string, bridgeId: string) => isRemoved(id, bridgeId)
      || (optimisticRef.current.get(id)?.expiry ?? 0) > Date.now();
    const confirm = (id: string, bridgeId: string) => {
      const key = ownerCacheKey(client, userId, bridgeId, id);
      confirmedRemovedRef.current.add(key ?? JSON.stringify([bridgeId, id]));
      // One marker per removed ID lets independent tabs record deletions atomically.
      if (key) try { localStorage.setItem(key, String(Date.now() + REMOVAL_MARKER_MS)); } catch { /* Retain the in-memory confirmation. */ }
      optimisticRef.current.delete(id);
      observationsRef.current.delete(id);
      for (const [requestId, removal] of removals) {
        if (removal.id === id) { clearTimeout(removal.timer); removals.delete(requestId); }
      }
    };
    const observe = (id: string) => observationsRef.current.set(id, ++mutationRef.current);
    const rollback = (requestId: string) => {
      const removal = removals.get(requestId);
      if (!removal) return;
      clearTimeout(removal.timer);
      removals.delete(requestId);
      // Another remove of the same ID may have superseded this request.
      if (![...removals.values()].some(r => r.id === removal.id)) optimisticRef.current.delete(removal.id);
      requestList();
    };
    removeRef.current = (id, optimistic, onlyIfFinished) => {
      if (!active) return;
      const row = sessionsRef.current.find(s => s.id === id), bridgeId = row?.bridgeId ?? optimisticRef.current.get(id)?.bridgeId;
      if (bridgeId && isRemoved(id, bridgeId)) return;
      const target = bridgeId && ownerCacheKey(client, userId, bridgeId);
      const payload: RemoveSessionPayload = { sessionId: id, onlyIfFinished, ...(bridgeId ? { bridgeId } : {}) };
      const command: Command = { type: "remove_session", payload, requestId: uuidv4() };
      if (optimistic) {
        optimisticRef.current.set(id, { expiry: Date.now() + REMOVED_TOMBSTONE_MS, bridgeId });
        updateSessions(prev => prev.filter(s => s.id !== id));
        const timer = setTimeout(() => { if (active) rollback(command.requestId); }, REMOVED_TOMBSTONE_MS);
        removals.set(command.requestId, { id, timer });
      }
      void sendCommand(command).then(response => {
        if (!active) return;
        if (!response.success) { rollback(command.requestId); return; }
        const kept = keptWorktree(id, row?.name || row?.prompt?.slice(0, 36) || "Session", response.data);
        if (kept) setKeptWorktrees(now => [...now.filter(before => before.id !== id), kept]);
        if (bridgeId && target === ownerCacheKey(client, userId, bridgeId) && (response.data as { removed?: unknown } | undefined)?.removed === true) {
          // Guarded bulk clears can succeed without a session-update publication.
          // Only a confirmed removal from our requested owner changes its cache.
          confirm(id, bridgeId);
          updateSessions(prev => prev.filter(row => row.id !== id || row.bridgeId !== bridgeId));
          rememberOwner(bridgeId, sessionsRef.current, id);
        }
      }).catch(() => { if (active) rollback(command.requestId); });
    };

    function rememberOwner(bridgeId: string, next: Session[], changedId?: string) {
      const key = ownerCacheKey(client, userId, bridgeId);
      if (key) {
        const summaries = next.filter(row => row.bridgeId === bridgeId && (!changedId || row.id === changedId)).map(({ id, name, bridgeId, status, projectName, projectId, parentSessionId, parentBridgeId, createdAt, updatedAt }) =>
          ({ id, name, bridgeId, status, projectName, ...(projectId ? { projectId } : {}), parentSessionId, parentBridgeId, createdAt, updatedAt }));
        try {
          // Only an owner snapshot replaces the complete cache. A publication can
          // arrive in a tab whose other sessions predate a deletion in another tab.
          const stored = changedId ? JSON.parse(localStorage.getItem(key) ?? "[]") : [];
          const unchanged = Array.isArray(stored) ? stored.filter(row => isSessionRow(row) && row.bridgeId === bridgeId && row.id !== changedId) : [];
          localStorage.setItem(key, JSON.stringify([...unchanged, ...summaries]));
        } catch { /* Storage may be unavailable. */ }
      }
    }
    const unregisterResponse = onResponse((response: CommandResponse) => {
      if (!active) return;
      pruneRequests();
      if (!response.success) {
        const request = requests.get(response.requestId);
        if (request && request.generation === newest.get(request.bridgeId ?? "") && !request.failed) {
          request.failed = true;
          if (request.bridgeId) refusedOwnersRef.current.add(request.bridgeId); else sessionNeedsSnapshotRef.current = true;
          // A ready event can precede this asynchronous publish rejection.
          // Consume it once; a new request captures the current revision, so a
          // persistent denial cannot create a retry loop.
          if (request.readinessRevision < readinessRevisionRef.current && document.visibilityState !== "hidden") {
            if (!request.bridgeId) sessionNeedsSnapshotRef.current = false;
            requestList(true, request.bridgeId);
          } else {
            setListing("done");
            // One computer that refused is asked again: no later question to another one does it.
            const { bridgeId, retry } = request;
            if (bridgeId && retry < OWNER_LIST_RETRIES) {
              const timer = setTimeout(() => {
                retryTimers.delete(timer);
                if (!active || !unanswered(request)) return;
                if (document.visibilityState === "hidden") { sessionNeedsSnapshotRef.current = true; return; }
                requestList(false, bridgeId, retry + 1);
              }, REFUSED_LIST_PAUSES_MS[retry]);
              retryTimers.add(timer);
            } else if (bridgeId) giveUp(bridgeId);
          }
        }
        return;
      }
      if (!response.data || typeof response.data !== "object") return;
      const data = response.data as { sessions?: unknown; bridgeId?: unknown };
      if (!Array.isArray(data.sessions)) return;
      const snapshotRows = data.sessions;
      const rows = snapshotRows.map(acceptSessionRow).filter((row): row is Session => row !== null);
      const candidate = requests.get(response.requestId);
      const request = candidate?.contextGeneration === usageGenerationRef.current ? candidate : undefined;
      const bridgeId = typeof data.bridgeId === "string" && data.bridgeId.length > 0 ? data.bridgeId : (request ? client?.sessionSnapshotBridgeId : undefined);
      if (request?.bridgeId && (request.bridgeId !== bridgeId || rows.some(row => row.bridgeId !== bridgeId))) return;
      // Owner-tagged full lists need an active cutoff; expired/evicted/unknown
      // requests must not fall through to a merge over newer observations.
      if (bridgeId && !request) return;
      const authoritative = request && bridgeId && rows.length === data.sessions.length
        && rows.every(s => s.bridgeId === bridgeId);
      if (authoritative) {
        if (request.applied.has(bridgeId) || (appliedByBridge.get(bridgeId) ?? 0) > request.generation) return;
        request.applied.add(bridgeId);
        appliedByBridge.set(bridgeId, request.generation);
        missing(bridgeId, null);
        if (request.position) snapshotPositions.set(bridgeId, request.position);
      }
      setListing("done");
      const cutoff = request?.cutoff;
      const newer = (id: string) => cutoff !== undefined && (observationsRef.current.get(id) ?? 0) > cutoff;
      updateSessions(prev => {
        const merged = new Map(clearInvalidPreviews(prev, snapshotRows.filter(value => {
          if (!value || typeof value !== "object") return false;
          const id = (value as Record<string, unknown>).id;
          return typeof id === "string" && !newer(id);
        })).map(s => [s.id, s]));
        if (authoritative) {
          const present = new Set(rows.map(s => s.id));
          for (const current of prev) {
            if (current.bridgeId === bridgeId && !present.has(current.id) && !newer(current.id)) {
              confirm(current.id, bridgeId); merged.delete(current.id);
            }
          }
          // Optimistically hidden rows also need durable confirmation when
          // this complete owner snapshot proves their absence.
          for (const [id, optimistic] of optimisticRef.current) {
            if (optimistic.bridgeId === bridgeId && !present.has(id) && !newer(id)) confirm(id, bridgeId);
          }
        }
        for (const row of rows) {
          if (blocked(row.id, row.bridgeId)) { merged.delete(row.id); continue; }
          if (newer(row.id)) continue;
          merged.set(row.id, mergeSessionSnapshot(merged.get(row.id), row));
          observe(row.id);
        }
        const next = [...merged.values()];
        if (authoritative) {
          rememberOwner(bridgeId, next);
        }
        return next;
      });
    });
    // The first command-ready signal may follow security enrollment. Later
    // command resubscriptions defer to positioned sessions recovery.
    const unregisterSubscribed = onSubscribed(readyBridgeIds => {
      const firstReady = !rpcReadyObserved;
      rpcReadyObserved = true;
      if (active && document.visibilityState !== "hidden" && (firstReady || sessionNeedsSnapshotRef.current)) {
        sessionNeedsSnapshotRef.current = false;
        requestReady(readyBridgeIds, true);
      }
    });
    let sessionsSub: MessageSubscription | null = null;
    if (client) {
      const channel = accountChannel("sessions:updates", userId);
      const existing = client.getSubscription(channel);
      if (existing) { existing.removeAllListeners(); existing.unsubscribe(); client.removeSubscription(existing); }
      const since = streamPosition(sessionPositionRef.current);
      sessionsSub = client.newSubscription(channel, { ...(since ? { since } : {}), recoverable: true, positioned: true });
      sessionsSub.on("publication", ctx => {
        if (!active) return;
        const nextPosition = streamPosition({ offset: ctx.offset, epoch: ctx.epoch ?? sessionPositionRef.current.epoch });
        const previousPosition = streamPosition(sessionPositionRef.current);
        if (nextPosition && (!previousPosition || nextPosition.epoch !== previousPosition.epoch || nextPosition.offset > previousPosition.offset)) sessionPositionRef.current = nextPosition;
        const data = ctx.data as SessionUpdateMessage | SessionSnapshotRequiredMessage;
        if (data?.type === "session_snapshot_required") {
          if (typeof data.bridgeId !== "string" || !data.bridgeId || typeof data.timestamp !== "string") return;
          sessionNeedsSnapshotRef.current = true;
          if (document.visibilityState !== "hidden") {
            sessionNeedsSnapshotRef.current = false;
            requestList(true);
          }
          return;
        }
        if (data?.type !== "session_update" || !data.session || typeof data.session.id !== "string") return;
        const authoritative = snapshotPositions.get(data.session.bridgeId);
        if (nextPosition && authoritative && nextPosition.epoch === authoritative.epoch && nextPosition.offset <= authoritative.offset) return;
        if ((data.session.status as string) === "removed") {
          if (typeof data.session.bridgeId !== "string" || !data.session.bridgeId) return;
          confirm(data.session.id, data.session.bridgeId);
          updateSessions(prev => prev.filter(s => s.id !== data.session.id || s.bridgeId !== data.session.bridgeId));
          rememberOwner(data.session.bridgeId, sessionsRef.current, data.session.id);
        } else if (!acceptSessionRow(data.session)) {
          updateSessions(prev => clearInvalidPreviews(prev, [data.session]));
        } else if (!blocked(data.session.id, data.session.bridgeId)) {
          const accepted = data.session;
          observe(accepted.id);
          updateSessions(prev => {
            const current = prev.find(s => s.id === accepted.id);
            const incoming = mergeSessionSnapshot(current, accepted);
            return current ? prev.map(s => s.id === incoming.id ? incoming : s) : [incoming, ...prev];
          });
          rememberOwner(data.session.bridgeId, sessionsRef.current, data.session.id);
        }
      });
      sessionsSub.on("subscribed", context => {
        if (!active) return;
        const initialSubscribe = !sessionsSubscribedOnce;
        sessionsSubscribedOnce = true;
        const nextPosition = streamPosition(context);
        const previousPosition = streamPosition(sessionPositionRef.current);
        const recovered = context?.recovered === true && context.positioned !== false && !!nextPosition && !!previousPosition
          && nextPosition.epoch === previousPosition.epoch && nextPosition.offset >= previousPosition.offset;
        sessionPositionRef.current = nextPosition ?? { offset: 0, epoch: "" };
        if (document.visibilityState === "hidden") {
          sessionNeedsSnapshotRef.current = true;
        } else if (sessionNeedsSnapshotRef.current || !recovered) {
          sessionNeedsSnapshotRef.current = false;
          requestReady(context?.readyBridgeIds, initialSubscribe);
        }
      });
      sessionsSubRef.current = sessionsSub;
      sessionsSub.subscribe();
    }
    const visible = () => {
      if (document.visibilityState !== "visible") { sessionNeedsSnapshotRef.current = true; return; }
      requestList(false);
      sessionNeedsSnapshotRef.current = false;
    };
    const resumed = (event: Event) => {
      if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
      if (document.visibilityState === "hidden") { sessionNeedsSnapshotRef.current = true; return; }
      requestList(true);
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", resumed);
    window.addEventListener("online", resumed);
    return () => {
      window.removeEventListener("pageshow", resumed);
      window.removeEventListener("online", resumed);
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
      active = false;
      usageGenerationRef.current += 1;
      unregisterResponse(); unregisterSubscribed();
      for (const timer of thisTurn.values()) clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
      for (const removal of removals.values()) clearTimeout(removal.timer);
      removals.clear(); requests.clear();
      requestListRef.current = () => {};
      connectedListRef.current = () => {};
      setMissingLists(new Map());
      refusedOwnersRef.current.clear();
      removeRef.current = () => {};
      if (sessionsSub) { sessionsSub.removeAllListeners(); sessionsSub.unsubscribe(); client!.removeSubscription(sessionsSub); }
      sessionsSubRef.current = null;
    };
  }, [client, userId, onResponse, onSubscribed, publishCommand, sendCommand, updateSessions, isRemoved]);

  const refreshLiveUsage = useCallback(async () => {
    if (!userId || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
    const selected = sessionsRef.current.filter(session => session.id === usageViewSessionId && session.status === "running");
    const batches = buildUsagePollBatches(selected);
    await Promise.all(batches.map(async (batch) => {
      const requestKey = `${batch.bridgeId}:${batch.sessionIds.join("|")}`;
      const pending = usageRequestsRef.current.get(requestKey);
      if (pending) { pending.dirty = true; return; }
      const entry = { dirty: false };
      usageRequestsRef.current.set(requestKey, entry);
      const requestGeneration = usageGenerationRef.current;
      try {
        const response = await sendCommand({
          type: "get_sessions_usage",
          payload: { sessionIds: batch.sessionIds, bridgeId: batch.bridgeId },
          requestId: uuidv4(),
        });
        if (!response.success) return;
        const usages = (response.data as { usages?: unknown } | undefined)?.usages;
        if (typeof usages !== "object" || usages === null || requestGeneration !== usageGenerationRef.current) return;
        const usageBySession = usages as Record<string, unknown>;
        updateSessions((prev) => prev.map((current) => {
          const usage = usageBySession[current.id];
          if (batch.sessionIds.includes(current.id) && current.status === "running" && current.bridgeId === batch.bridgeId && isSessionUsage(usage)) {
            observationsRef.current.set(current.id, ++mutationRef.current);
            return mergeSessionSnapshot(current, { ...current, usage });
          }
          return current;
        }));
      } catch {
        // Usage is best-effort; entry, visibility and session updates can retry.
      } finally {
        if (usageRequestsRef.current.get(requestKey) === entry) {
          usageRequestsRef.current.delete(requestKey);
          if (entry.dirty && requestGeneration === usageGenerationRef.current) void Promise.resolve().then(() => usageRefreshRef.current());
        }
      }
    }));
  }, [userId, sendCommand, updateSessions, usageViewSessionId]);
  usageRefreshRef.current = refreshLiveUsage;

  const usageTarget = sessions.find(session => session.id === usageViewSessionId);
  // Usage replies only change `usage`: they must never schedule another read.
  const usageUpdateKey = usageTarget ? JSON.stringify([usageTarget.id, usageTarget.bridgeId, usageTarget.status, usageTarget.updatedAt,
    usageTarget.shellType, usageTarget.workingDir, usageTarget.codexSessionId, usageTarget.claudeSessionId, usageTarget.museSessionId, usageTarget.piSessionFile]) : "";
  useEffect(() => {
    if (!userId || usageViewSessionId === null) return;
    if (usageTarget?.status !== "running") return;
    let active = true;
    void Promise.resolve().then(() => { if (active) void refreshLiveUsage(); });
    return () => { active = false; };
  }, [userId, refreshLiveUsage, usageViewSessionId, usageUpdateKey, usageTarget?.status]);

  useEffect(() => {
    if (!userId) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible" && usageViewSessionId !== null) void refreshLiveUsage();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => document.removeEventListener("visibilitychange", refreshWhenVisible);
  }, [userId, refreshLiveUsage, usageViewSessionId]);

  const createSession = useCallback(
    (prompt: string, options?: CreateSessionOptions): Promise<Session> => {
      if (!userId) {
        return Promise.reject(new Error("Not connected"));
      }

      const shellType = options?.shellType ?? "claude";
      const payload: CreateSessionPayload = {
        prompt,
        name: options?.name,
        model: options?.model,
        workingDir: options?.workingDir,
        bridgeId: options?.bridgeId,
        shellType,
        ...(options?.account !== undefined ? { account: options.account } : {}),
        ...(options?.allowedAccounts !== undefined ? { allowedAccounts: options.allowedAccounts } : {}),
        projectName: options?.projectName,
        parentBridgeId: options?.parentBridgeId,
        ...(options?.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
        claudeSessionId: options?.claudeSessionId,
        cursorSessionId: options?.cursorSessionId,
        codexSessionId: options?.codexSessionId,
        museSessionId: options?.museSessionId,
        grokSessionId: options?.grokSessionId,
        antigravitySessionId: options?.antigravitySessionId,
        piSessionId: options?.piSessionId,
        piSessionFile: options?.piSessionFile,
        opencodeSessionId: options?.opencodeSessionId,
        env: options?.env,
        ...(options?.createMissingWorkingDir ? { createMissingWorkingDir: true } : {}),
      };

      const command: Command = {
        type: "create_session",
        payload,
        requestId: uuidv4(),
      };

      const requestGeneration = usageGenerationRef.current;
      const requestCutoff = mutationRef.current;
      // sendCommand rejects after 30s without an answer.
      return sendCommand(command).then((resp) => {
        if (!resp.success) {
          throw new CreateSessionBridgeError(resp.error ?? "create_session failed", resp.data);
        }
        if (requestGeneration !== usageGenerationRef.current) {
          throw new Error("Session creation context changed; refresh before retrying.");
        }
        const created = acceptSessionRow((resp.data as { session?: unknown } | undefined)?.session);
        if (!created || (options?.bridgeId && created.bridgeId !== options.bridgeId)) {
          throw new Error("Computer returned an invalid created session; refresh before retrying.");
        }
        if (isRemoved(created.id, created.bridgeId)
          || (optimisticRef.current.get(created.id)?.expiry ?? 0) > Date.now()) {
          throw new Error("Created session is no longer available.");
        }
        let reconciled = created;
        updateSessions(prev => {
          const current = prev.find(row => row.id === created.id);
          // A publication received while create was in flight is newer evidence.
          reconciled = current && (observationsRef.current.get(created.id) ?? 0) > requestCutoff
            ? current : mergeSessionSnapshot(current, created);
          return current ? prev.map(row => row.id === created.id ? reconciled : row) : [reconciled, ...prev];
        });
        observationsRef.current.set(created.id, ++mutationRef.current);
        return reconciled;
      });
    },
    [userId, sendCommand, updateSessions, isRemoved]
  );

  const observedOwner = useCallback((sessionId: string) =>
    sessionsRef.current.find(row => row.id === sessionId && !row.lastKnownOnly)?.bridgeId, []);

  /** The first press has no answer yet, and this is another one: it is not sent, and says why. The words go with the answer. */
  const sayUnanswered = useCallback((sessionId: string, what: string, answer: Promise<unknown>) => {
    const row = sessionsRef.current.find(({ id }) => id === sessionId); if (!row) return;
    const words = `“${turns.names.wanted().get(sessionId) || row.name || row.prompt?.slice(0, 36) || "Session"}” was told to ${what}. Its computer has not answered yet.`;
    setActionError(words); void answer.then(() => setActionError(now => now === words ? "" : now));
  }, [turns]);

  /** Goes at once, whatever else of this agent is on the way. A second one while the first has no answer could come after a Rerun and end the new program. */
  const stopSession = useCallback((sessionId: string) => {
    const bridgeId = observedOwner(sessionId);
    if (!userId || !bridgeId) return;
    const first = turns.stopping.get(sessionId); if (first) return sayUnanswered(sessionId, "stop", first);
    setActionError("");
    const done = turns.change({ type: "stop_session", payload: { sessionId, bridgeId }, requestId: uuidv4() }, "The computer refused.")
      .then(() => {}, sayFailed(turns, sessionId, "stopped")).finally(() => { turns.stopping.delete(sessionId); });
    turns.stopping.set(sessionId, done);
  }, [userId, turns, observedOwner, sayFailed, sayUnanswered]);

  const handoffSession = useCallback(
    (sessionId: string, options?: { shellType?: string; model?: string; name?: string }): Promise<Session> => {
      if (!userId) return Promise.reject(new Error("Not connected"));
      const bridgeId = observedOwner(sessionId);
      if (!bridgeId) return Promise.reject(new Error("Session owner unavailable"));
      const payload: HandoffSessionPayload = { sessionId, bridgeId };
      if (options?.shellType) payload.shellType = options.shellType as ShellType;
      if (options?.model) payload.model = options.model;
      if (options?.name) payload.name = options.name;
      const command: Command = { type: "handoff_session", payload, requestId: uuidv4() };
      const requestGeneration = usageGenerationRef.current;
      return sendCommand(command).then((resp) => {
        if (!resp.success) throw new Error(resp.error ?? "handoff_session failed");
        if (requestGeneration !== usageGenerationRef.current) throw new Error("Session handoff context changed.");
        const created = acceptSessionRow((resp.data as { session?: unknown } | undefined)?.session);
        if (!created || created.bridgeId !== bridgeId) throw new Error("Computer returned an invalid session");
        if (isRemoved(created.id, created.bridgeId) || (optimisticRef.current.get(created.id)?.expiry ?? 0) > Date.now()) {
          throw new Error("Handoff session is no longer available.");
        }
        updateSessions(prev => {
          const current = prev.find(row => row.id === created.id);
          const reconciled = mergeSessionSnapshot(current, created);
          return current ? prev.map(row => row.id === created.id ? reconciled : row) : [reconciled, ...prev];
        });
        return created;
      });
    },
    [userId, sendCommand, updateSessions, isRemoved],
  );

  const retrySession = useCallback((sessionId: string) => {
    if (!userId || !observedOwner(sessionId)) return;
    const first = turns.starting.get(sessionId); if (first) return sayUnanswered(sessionId, "start again", first);
    setActionError("");
    const waits = (on: boolean) => { if (turnsRef.current === turns) setWaitsForStop(before => { const next = new Set(before); if (on) next.add(sessionId); else next.delete(sessionId); return next; }); };
    const done = (async () => {
      const stop = turns.stopping.get(sessionId);
      if (stop) { waits(true); await stop; waits(false); }
      const bridgeId = observedOwner(sessionId);
      if (bridgeId && turnsRef.current === turns) await turns.change({ type: "retry_session", payload: { sessionId, bridgeId }, requestId: uuidv4() }, "The computer refused.");
    })().catch(sayFailed(turns, sessionId, "started again")).finally(() => { turns.starting.delete(sessionId); });
    turns.starting.set(sessionId, done);
  }, [userId, turns, observedOwner, sayFailed, sayUnanswered]);

  const dismissSessionBlock = useCallback(async (session: Session) => {
    if (!session.block) return;
    const response = await sendCommand({ type: 'dismiss_session_block', requestId: uuidv4(), payload: {
      sessionId: session.id, bridgeId: session.bridgeId,
      transitionKey: session.block.transitionKey, detectedAt: session.block.detectedAt,
    } });
    if (!response.success) throw new Error(response.error ?? 'Could not dismiss session block');
    const updated = acceptSessionRow((response.data as { session?: unknown } | undefined)?.session);
    if (updated) updateSessions(prev => prev.map(row => {
      if (row.id !== updated.id || row.block?.transitionKey !== session.block?.transitionKey || row.block?.detectedAt !== session.block?.detectedAt) return row;
      return mergeSessionSnapshot(row, updated);
    }));
  }, [sendCommand, updateSessions]);

  const dismissReview = useCallback((session: Session, dismissed: boolean) => {
    reviewWishesRef.current ??= createReviewWishes(updateSessions);
    const reviewId = session.card?.reviewId;
    return reviewWishesRef.current.ask(session, dismissed, async wanted => {
      const response = await sendCommand({ type: 'dismiss_review', requestId: uuidv4(), payload: { sessionId: session.id, bridgeId: session.bridgeId, reviewId, dismissed: wanted } });
      if (!response.success) throw new Error(response.error ?? 'Could not dismiss the review');
      // The agent may have come to a newer card before this answer.
      const card = acceptSessionRow((response.data as { session?: unknown } | undefined)?.session)?.card;
      return card && card.reviewId === reviewId ? { kept: card.reviewDismissed } : undefined;
    });
  }, [sendCommand, updateSessions]);

  const moveSessionToProject = useCallback((session: Session, projectName: string, detach = false, projectId?: string) =>
    turns.places.ask(session.id, { project: projectName, detach, ...(projectName && projectId ? { projectId } : {}) }), [turns]);

  const renameSession = useCallback((sessionId: string, name: string) => {
    if (!userId || !observedOwner(sessionId)) return;
    setActionError("");
    void turns.names.ask(sessionId, name, async wanted => {
      const bridgeId = observedOwner(sessionId);
      if (bridgeId) await turns.change({ type: "rename_session", payload: { sessionId, name: wanted, bridgeId }, requestId: uuidv4() }, "The computer refused.");
    }).catch(sayFailed(turns, sessionId, "renamed"));
  }, [userId, turns, observedOwner, sayFailed]);

  const setSessionParent = useCallback(async (sessionId: string, parentSessionId: string | null) => {
    if (!userId) throw Error("Not connected");
    const parent = sessionsRef.current.find(row => row.id === parentSessionId);
    if (!sessionsRef.current.some(row => row.id === sessionId) || parentSessionId && !parent) throw Error("Session unavailable.");
    await turns.places.ask(sessionId, { under: parent ? { id: parent.id, bridgeId: parent.bridgeId } : null });
  }, [userId, turns]);

  const removeSession = useCallback(
    (sessionId: string, onlyIfFinished?: boolean, ownerOnline: boolean = true) => {
      if (!userId) return;
      removeRef.current(sessionId, !onlyIfFinished && ownerOnline, onlyIfFinished);
    }, [userId]
  );

  const refreshSessions = useCallback((bridgeId?: string, connected = false) => {
    if (!userId) return;
    if (bridgeId && connected) connectedListRef.current(bridgeId); else requestListRef.current(false, bridgeId);
  }, [userId]);

  return {
    sessions: shown,
    actionError,
    clearActionError,
    keptWorktrees,
    forgetKeptWorktrees,
    waitsForStop,
    createSession,
    stopSession,
    retrySession,
    dismissSessionBlock,
    dismissReview,
    handoffSession,
    moveSessionToProject,
    renameSession,
    setSessionParent,
    removeSession,
    refreshSessions,
    listing,
    missingLists,
  };
}
