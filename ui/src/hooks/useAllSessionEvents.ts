"use client";

import { ClosedAttention } from "@/lib/closed-attention";
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import type { MessageClient, MessageSubscription } from "@/lib/message-client";
import { sessionChannel } from "@security/ledger/channels";
import { Session } from "@/types";
import { clearsManualInputNotice, isAskUserQuestionTool, parseLenientPrompt, hookEventToActivity, extractManualInputNotice, extractToolLabel, isDurableNotice, isWithParentNotice, type ManualInputNotice } from "@/lib/hook-events";
import type { AnswerSessionAttentionPayload, AttentionAnswerDelivery, AttentionAnswerEntry, AttentionPrompt } from "../../../bridge/src/attention-prompt-protocol";
import { validateAttentionAnswer } from "../../../bridge/src/attention-prompt";
import { eventTime, mergeActivityTime, offsetAfterEvent, readActivityReport, type LastActivity } from "@/lib/last-activity";
import { TokenUsage } from "./useSessionEvents";
import type { BridgeRpc } from "./useBridgeRpc";
import type { CommandResponse, PersistedSessionAttention, SessionAttentionResponse } from "@/types";
import { v4 as uuidv4 } from "uuid";
import { ATTENTION_SUMMARY_TOO_LARGE } from "../../../bridge/src/attention-summary-protocol";

const ANSWER_DELIVERIES: ReadonlySet<string> = new Set<AttentionAnswerDelivery>(["waiter", "mail", "mail_failed"]);

/** Global cap on concurrent get_session_attention reads. */
const READ_LIMIT = 4;
const SUMMARY_BATCH_SIZE = 500;

/** Re-parse a persisted prompt; the channel must match the item type (request: mail, question: hook). */
function persistedPrompt(value: unknown, type: string): AttentionPrompt | undefined {
  return parseLenientPrompt(value, type === "ask_user" ? "hook" : "mail");
}

/** Explicit allowlist of the PersistedSessionAttention fields the dashboard renders; anything else the bridge sent is dropped. */
function allowlistedAttention(item: Record<string, unknown>, prompt: AttentionPrompt | undefined): PersistedSessionAttention {
  const cleanString = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;
  const answeredBy = (() => {
    if (typeof item.answeredBy !== "object" || item.answeredBy === null) return undefined;
    const raw = item.answeredBy as Record<string, unknown>;
    if (raw.kind !== "human" && raw.kind !== "session") return undefined;
    const kind: "human" | "session" = raw.kind === "human" ? "human" : "session";
    return {
      kind,
      ...(cleanString(raw.sessionId) ? { sessionId: raw.sessionId as string } : {}),
      ...(cleanString(raw.name) ? { name: raw.name as string } : {}),
    };
  })();
  return {
    id: item.id as string,
    sequence: item.sequence as number,
    type: item.type === "ask_user" ? "ask_user" : "agent_needs_input",
    title: item.title as string,
    message: item.message as string,
    createdAt: item.createdAt as string,
    ...(prompt ? { prompt } : {}),
    ...(item.route === "parent" || item.route === "human" ? { route: item.route } : {}),
    ...(cleanString(item.routedTo) ? { routedTo: item.routedTo as string } : {}),
    ...(cleanString(item.escalatedAt) ? { escalatedAt: item.escalatedAt as string } : {}),
    ...(cleanString(item.escalationNote) ? { escalationNote: item.escalationNote as string } : {}),
    ...(answeredBy ? { answeredBy } : {}),
  };
}

function snapshotResponse(value: unknown, sessionId: string): SessionAttentionResponse | null {
  if (!value || typeof value !== "object") return null;
  const response = value as Record<string, unknown>;
  if (response.sessionId !== sessionId || typeof response.sequence !== "number" || !Number.isSafeInteger(response.sequence) || response.sequence < 0) return null;
  if (response.attention === null) return { sessionId, attention: null, sequence: response.sequence };
  if (!response.attention || typeof response.attention !== "object") return null;
  const item = response.attention as Record<string, unknown>;
  if ((item.type !== "agent_needs_input" && item.type !== "ask_user") || typeof item.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(item.id)
    || typeof item.sequence !== "number" || !Number.isSafeInteger(item.sequence) || item.sequence < 1
    || typeof item.title !== "string" || typeof item.message !== "string" || typeof item.createdAt !== "string"
    || !Number.isFinite(Date.parse(item.createdAt))) return null;
  if (item.sequence > response.sequence) return null;
  const prompt = item.prompt === undefined ? undefined : persistedPrompt(item.prompt, item.type);
  // A question the dashboard cannot answer has no place in the inbox. Keep the watermark.
  // An invalid prompt on a plain request is dropped; the request itself stays readable.
  if (item.type === "ask_user" && !prompt) return { sessionId, attention: null, sequence: response.sequence };
  return { sessionId, attention: allowlistedAttention(item, prompt), sequence: response.sequence };
}

function answerResponse(value: unknown, sessionId: string): { snapshot: SessionAttentionResponse; delivery: AttentionAnswerDelivery } | null {
  const snapshot = snapshotResponse(value, sessionId);
  const delivery = (value as Record<string, unknown> | null)?.delivery;
  if (!snapshot || typeof delivery !== "string" || !ANSWER_DELIVERIES.has(delivery)) return null;
  return { snapshot, delivery: delivery as AttentionAnswerDelivery };
}

/** An interrupted transport can lose a receipt after the bridge has already delivered the answer. */
async function submitAttentionAnswer(
  send: BridgeRpc["sendCommand"], payload: AnswerSessionAttentionPayload, prompt: AttentionPrompt,
  uncertain: Set<string>, key: string, sameOwner: () => boolean,
): Promise<CommandResponse> {
  const { bridgeId, sessionId, eventId } = payload;
  const requestId = uuidv4();
  const failure = (code: string, error: string): CommandResponse => ({ requestId, success: false, data: { code }, error });
  const unconfirmed = () => failure("outcome_unknown", "Your answer is saved in this form. Reconnect and submit again to check whether the computer received it.");
  async function checkReceipt(): Promise<CommandResponse> {
    if (!sameOwner()) return unconfirmed();
    const result = await send({ type: "get_session_attention_result", requestId: uuidv4(), payload: { bridgeId, sessionId, eventId } }).catch(() => null);
    if (!sameOwner()) return unconfirmed();
    if (!result?.success) {
      const code = (result?.data as { code?: string } | undefined)?.code;
      if (code === "unknown_command" || code === "unsupported_command" || result?.error === "Unknown command type: get_session_attention_result") {
        return failure("outcome_unknown", "Update ftown on the computer that runs this session, then submit again to check whether it received your answer.");
      }
      return unconfirmed();
    }
    if (!snapshotResponse(result.data, sessionId)) return unconfirmed();
    const receipt = result.data as Record<string, unknown>;
    if (receipt.bridgeId !== bridgeId || receipt.eventId !== eventId) return unconfirmed();
    if (receipt.state === "open") {
      if (receipt.answer !== undefined || receipt.answeredBy !== undefined || receipt.delivery !== undefined) return unconfirmed();
      return failure("answer_still_open", "The computer still shows this question as open. Submit your answer again.");
    }
    if (receipt.state !== "resolved") return unconfirmed();
    const answer = receipt.answer as { answers?: unknown; answeredAt?: unknown; delivery?: unknown } | undefined;
    const author = receipt.answeredBy as { kind?: unknown } | undefined;
    const resolved = () => failure("attention_already_resolved", "This question was dismissed or answered differently.");
    if (!answer || author?.kind === "session") return resolved();
    if (author?.kind !== "human" || typeof answer.answeredAt !== "string" || !Number.isFinite(Date.parse(answer.answeredAt))) return unconfirmed();
    const recorded = validateAttentionAnswer(prompt, answer.answers);
    const submitted = validateAttentionAnswer(prompt, payload.answers);
    if (!recorded.ok || !submitted.ok) return unconfirmed();
    if (JSON.stringify(recorded.value) !== JSON.stringify(submitted.value)) return resolved();
    if (receipt.delivery !== "mail" && receipt.delivery !== "waiter") return unconfirmed();
    if (answer.delivery !== undefined && answer.delivery !== receipt.delivery) return unconfirmed();
    return result;
  }
  const retainUnknown = (response: CommandResponse) => {
    if (sameOwner() && (response.data as { code?: string } | undefined)?.code !== "outcome_unknown") uncertain.delete(key);
    return response;
  };
  if (uncertain.has(key)) {
    const checked = retainUnknown(await checkReceipt());
    // A user explicitly tried again. Send only if the previous attempt is known to be open.
    if (checked.success || (checked.data as { code?: string })?.code !== "answer_still_open") return checked;
  }
  if (!sameOwner()) return unconfirmed();
  try {
    const result = await send({ type: "answer_session_attention", requestId, payload });
    if (result.success || (result.data as { code?: string } | undefined)?.code !== "outcome_unknown") return result;
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "outcome_unknown") throw error;
  }
  uncertain.add(key);
  return retainUnknown(await checkReceipt());
}

/** Routing fields are part of the item's identity: an escalate/answer keeps the id and sequence but changes these. */
function sameRouting(a: ManualInputNotice, b: ManualInputNotice): boolean {
  return a.route === b.route && a.routedTo === b.routedTo && a.escalatedAt === b.escalatedAt
    && a.escalationNote === b.escalationNote
    && a.answeredBy?.kind === b.answeredBy?.kind && a.answeredBy?.sessionId === b.answeredBy?.sessionId
    && a.answeredBy?.name === b.answeredBy?.name;
}

function sameNotice(a: ManualInputNotice | undefined, b: ManualInputNotice | undefined): boolean {
  if (!a || !b || a.type !== b.type) return false;
  if (a.attentionId || b.attentionId) {
    if (!(a.attentionId && a.attentionId === b.attentionId && a.attentionSequence === b.attentionSequence)) return false;
  } else if (a.receivedAt !== b.receivedAt || a.title !== b.title || a.message !== b.message) return false;
  return sameRouting(a, b);
}

function restoredNotice(item: PersistedSessionAttention): ManualInputNotice {
  return { type: item.type, title: item.title, message: item.message, receivedAt: Date.parse(item.createdAt),
    attentionId: item.id, attentionSequence: item.sequence, ...(item.prompt ? { prompt: item.prompt } : {}),
    ...(item.route ? { route: item.route } : {}),
    ...(item.routedTo ? { routedTo: item.routedTo } : {}),
    ...(item.escalatedAt ? { escalatedAt: item.escalatedAt } : {}),
    ...(item.escalationNote ? { escalationNote: item.escalationNote } : {}),
    ...(item.answeredBy ? { answeredBy: item.answeredBy } : {}) };
}

export interface SessionActivity {
  activity: "thinking" | "tool_use" | "idle";
  toolName?: string;
  /** Short harness status while waiting on subagents/background jobs (FtownProgress). */
  statusText?: string;
  usage?: TokenUsage;
  attention?: ManualInputNotice;
}

/** So many live events are kept to tell whether an older notice has been overtaken. */
const LIVE_BEFORE_PAST = 100;

interface HookEventMessage {
  type: "hook_event";
  eventName: string;
  data: Record<string, unknown>;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

interface AttentionSubscription {
  client: MessageClient; user: string; bridgeId: string; sub: MessageSubscription;
  summaryRead?: number;
  initialHydration: boolean; queued: boolean; inFlight: boolean; dirty: boolean;
  dirtyResolving: boolean; pendingResolving: boolean;
}
interface LegacyAttentionProbe {
  sessionId: string; owner: AttentionSubscription; observation: number; read: number; snapshot: SessionAttentionResponse;
}
interface AttentionSummaryBatch {
  batch: Session[]; response: CommandResponse; legacyEligible: boolean;
}
interface AttentionReadiness {
  client: MessageClient | null; user: string; promise: Promise<boolean>; resolve: (ready: boolean) => void;
}

export interface AllSessionEvents {
  sessionActivity: Map<string, SessionActivity>;
  /** When each agent last did something. A session is missing while that is not known. */
  lastActivity: ReadonlyMap<string, LastActivity>;
  /** Optimistically clear a session's activity (e.g. on a local ESC interrupt). */
  markSessionIdle: (sessionId: string) => void;
  clearSessionAttention: (sessionId: string, expected?: ManualInputNotice) => Promise<void>;
  answerSessionAttention: (sessionId: string, expected: ManualInputNotice, answers: AttentionAnswerEntry[]) => Promise<AnswerSessionAttentionResult>;
  /** Answer one durable item by id, even when it is not the session's displayed slot item (a manager answering for a child). Same answer RPC. */
  answerAttentionItem: (sessionId: string, expected: ManualInputNotice, answers: AttentionAnswerEntry[]) => Promise<AnswerSessionAttentionResult>;
  /** Dismiss one durable item by id, even when it is not the displayed slot item. Same resolve RPC. */
  dismissAttentionItem: (sessionId: string, eventId: string) => Promise<void>;
  /** Re-read a session's durable attention snapshot (after a reply resolved it). */
  refreshSessionAttention: (sessionId: string) => Promise<void>;
}

export type AnswerSessionAttentionResult =
  | { ok: true; delivery: AttentionAnswerDelivery }
  | { ok: false; code: string; message: string };

/**
 * Opt-in diagnostics for attention reads (ids, counters and reasons only, never message content). A reply or dismissal relies on a
 * follow-up read to clear the item; when a read is discarded the item stays on screen with no trace of why. Enable in a browser with
 * `localStorage.setItem("ftown:debug-attention", "1")`.
 */
let attentionDebugEnabled: boolean | null = null;
function attentionDebug(...details: unknown[]): void {
  if (attentionDebugEnabled === null) {
    try { attentionDebugEnabled = typeof window !== "undefined" && window.localStorage.getItem("ftown:debug-attention") === "1"; }
    catch { attentionDebugEnabled = false; }
  }
  if (attentionDebugEnabled) console.debug("[attention]", ...details);
}

export function useAllSessionEvents(
  client: MessageClient | null,
  sessions: Session[],
  userId: string,
  rpc?: Pick<BridgeRpc, "sendCommand" | "onSubscribed">,
  directOnlyBridgeIds?: ReadonlySet<string>,
): AllSessionEvents {
  const [activityMap, setActivityMap] = useState<Map<string, SessionActivity>>(new Map());
  const [activityTimes, setActivityTimes] = useState<ReadonlyMap<string, { at: number; bridgeId: string }>>(new Map());
  // Per computer, not per session: it also places the events of sessions that no summary has covered.
  const [clockOffsets, setClockOffsets] = useState<ReadonlyMap<string, number>>(new Map());
  const lastActivity = useMemo(() => new Map([...activityTimes].map(([id, { at, bridgeId }]): [string, LastActivity] =>
    [id, { at, offset: clockOffsets.get(bridgeId) }])), [activityTimes, clockOffsets]);
  const subsRef = useRef(new Map<string, AttentionSubscription>());
  /** News from before this moment are not new, whatever the clock of their computer says. */
  const mountedAt = useRef(Date.now());
  const clientRef = useRef(client);
  const userIdRef = useRef(userId);
  const rpcRef = useRef(rpc);
  const sessionsRef = useRef(sessions);
  const directOnly = useRef(directOnlyBridgeIds);
  directOnly.current = directOnlyBridgeIds;
  const directOwners = useRef(new Set<AttentionSubscription>());
  const activityRef = useRef(activityMap);
  const activityOwner = useRef({ client, user: userId });
  const observations = useRef(new Map<string, number>());
  const reads = useRef(new Map<string, number>());
  const closedItems = useRef(new ClosedAttention());
  const markClosed = (sessionId: string, notice: ManualInputNotice): void => {
    if (notice.attentionId) closedItems.current.close(sessionId, { id: notice.attentionId, sequence: notice.attentionSequence ?? 0 });
  };
  const isClosedEvent = (sessionId: string, notice: ManualInputNotice): boolean => !!notice.attentionId && closedItems.current.refusesEvent(
    sessionId, { id: notice.attentionId, sequence: notice.attentionSequence ?? 0 }, canonical.current.get(sessionId)?.activeId);
  const retries = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const retried = useRef(new Set<string>());
  const uncertainAnswers = useRef(new Set<string>());
  const canonical = useRef(new Map<string, { sequence: number; activeId: string | null }>());
  /** With-parent snapshot items yielded to a displayed item that needs the human (per session). */
  const yieldedItems = useRef(new Map<string, Set<string>>());
  /** Forget a yielded item only on proof from a snapshot: the slot now shows it
   * (it is the open item), or the snapshot reports no open items at all. */
  const pruneYielded = (sessionId: string, snapshotItem: { id: string } | null, appliedId: string | undefined): void => {
    const yielded = yieldedItems.current.get(sessionId);
    if (!yielded) return;
    if (!snapshotItem) { yieldedItems.current.delete(sessionId); return; }
    if (appliedId !== undefined && yielded.delete(appliedId) && !yielded.size) yieldedItems.current.delete(sessionId);
  };
  /** Trailing debounce for reconciliation reads a stamped publication asked for. */
  const stampedDebounce = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const readsInFlight = useRef(0);
  const readWaiters = useRef<Array<() => void>>([]);
  const summaryStarted = useRef(new Set<string>());
  const summaryAttempts = useRef(new Map<string, Promise<boolean>>());
  const attentionHydration = useRef(new Map<string, Promise<void>>());
  const unsupportedSummaryBridges = useRef(new Set<string>());
  const summaryRetried = useRef(new Set<string>());
  const summaryRetries = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const legacySummaryProbes = useRef(new Map<string, Promise<LegacyAttentionProbe | null>>());
  const legacySnapshots = useRef(new Map<string, LegacyAttentionProbe>());
  const subscriptionReadiness = useRef(new Map<string, AttentionReadiness>());
  function ownedBridgeSessions(bridgeId: string, ownerClient: MessageClient | null, ownerUser: string): Session[] {
    return [...new Map(sessionsRef.current.filter(row => {
      const owner = subsRef.current.get(row.id);
      return row.bridgeId === bridgeId && row.status === "running" && owner?.bridgeId === bridgeId
        && owner.client === ownerClient && owner.user === ownerUser;
    }).map(row => [row.id, row])).values()];
  }
  function subscriptionsReady(bridgeId: string, ownerClient: MessageClient | null, ownerUser: string): boolean {
    const rows = ownedBridgeSessions(bridgeId, ownerClient, ownerUser);
    return rows.length > 0 && rows.every(row => {
      const owner = subsRef.current.get(row.id)!;
      return owner.initialHydration && !owner.queued && owner.sub.state === "subscribed";
    });
  }
  function waitForSubscriptions(bridgeId: string, ownerClient: MessageClient | null, ownerUser: string): Promise<boolean> | null {
    if (subscriptionsReady(bridgeId, ownerClient, ownerUser)) return null;
    const existing = subscriptionReadiness.current.get(bridgeId);
    if (existing?.client === ownerClient && existing.user === ownerUser) return existing.promise;
    existing?.resolve(false);
    let resolve!: AttentionReadiness["resolve"];
    const promise = new Promise<boolean>(done => { resolve = done; });
    subscriptionReadiness.current.set(bridgeId, { client: ownerClient, user: ownerUser, promise, resolve });
    return promise;
  }
  function notifySubscriptions(bridgeId: string): void {
    const waiting = subscriptionReadiness.current.get(bridgeId);
    if (!waiting) return;
    // A subscribed callback queues its initial read. Admit that read before
    // capturing the shared snapshot's counters, even when raw state is ready.
    void Promise.resolve().then(() => {
      if (subscriptionReadiness.current.get(bridgeId) !== waiting || !subscriptionsReady(bridgeId, waiting.client, waiting.user)) return;
      subscriptionReadiness.current.delete(bridgeId); waiting.resolve(true);
    });
  }
  const releaseRead = (): void => {
    const next = readWaiters.current.shift();
    if (next) next(); else readsInFlight.current -= 1;
  };
  const acquireRead = (): Promise<() => void> => {
    if (readsInFlight.current < READ_LIMIT) { readsInFlight.current += 1; return Promise.resolve(releaseRead); }
    return new Promise(resolve => readWaiters.current.push(() => resolve(releaseRead)));
  };
  const hydrateBridge = useCallback((bridgeId: string, resolving = false): Promise<void> => {
    let sessionsForBridge = ownedBridgeSessions(bridgeId, clientRef.current, userIdRef.current);
    if (!sessionsForBridge.length || !rpcRef.current || unsupportedSummaryBridges.current.has(bridgeId)) return Promise.resolve();
    const existing = attentionHydration.current.get(bridgeId);
    if (existing) return existing;
    const send = rpcRef.current.sendCommand;
    const user = userIdRef.current;
    const activeClient = clientRef.current;
    const legacyLoopbackRejection = (response: CommandResponse): boolean => !response.success
      && activeClient?.sessionSnapshotBridgeId === bridgeId && response.error === "Encrypted request rejected"
      && (response.data as { code?: unknown } | undefined)?.code === "invalid_command";
    const retrySummaryOnce = () => {
      if (summaryRetried.current.has(bridgeId) || !sessionsForBridge.some(session => {
        const attention = activityRef.current.get(session.id)?.attention;
        return attention?.type === "ask_user" && isDurableNotice(attention);
      })) return;
      summaryRetried.current.add(bridgeId);
      summaryRetries.current.set(bridgeId, setTimeout(() => {
        summaryRetries.current.delete(bridgeId);
        if (clientRef.current === activeClient && userIdRef.current === user && rpcRef.current?.sendCommand === send) {
          void hydrateBridge(bridgeId, true).catch(() => {});
        }
      }, 2000));
    };
    let readBySession = new Map<string, { read: number; observation: number }>();
    const isCurrent = (): boolean => userIdRef.current === user && clientRef.current === activeClient && rpcRef.current?.sendCommand === send
      && attentionHydration.current.get(bridgeId) === request;
    async function readBatch(batch: Session[], adaptive = false): Promise<AttentionSummaryBatch | null> {
      // Initial calls start before `request` is assigned; every child runs after
      // an await and must still belong to this exact hydration cycle.
      if (adaptive && !isCurrent()) return null;
      const response = await send({ type: "get_attention_summary", requestId: uuidv4(), payload: { bridgeId, sessionIds: batch.map(session => session.id) } });
      if (!isCurrent()) return null;
      if (!response.success && (response.data as { code?: unknown } | undefined)?.code === ATTENTION_SUMMARY_TOO_LARGE) {
        if (batch.length === 1) return { batch, response, legacyEligible: false };
        const middle = Math.ceil(batch.length / 2);
        const left = await readBatch(batch.slice(0, middle), true);
        if (!left || !left.response.success) return left ? { ...left, legacyEligible: false } : null;
        const right = await readBatch(batch.slice(middle), true);
        if (!right || !right.response.success) return right ? { ...right, legacyEligible: false } : null;
        const leftSummary = (left.response.data as { summary: Record<string, unknown> }).summary;
        const rightSummary = (right.response.data as { summary: Record<string, unknown> }).summary;
        return { batch, legacyEligible: false, response: { requestId: "split-summary", success: true,
          data: { summary: { ...leftSummary, ...rightSummary } } } };
      }
      if (response.success) {
        const data = response.data as { bridgeId?: unknown; summary?: unknown } | undefined;
        if (!data || (data.bridgeId !== undefined && data.bridgeId !== bridgeId) || !data.summary
          || typeof data.summary !== "object" || Array.isArray(data.summary)) return null;
        const requested = new Set(batch.map(session => session.id));
        const report = readActivityReport(data, requested, Date.now());
        if (report) {
          setClockOffsets(prev => prev.get(bridgeId) === report.offset ? prev : new Map(prev).set(bridgeId, report.offset));
          setActivityTimes(prev => {
            const next = new Map(prev);
            for (const [id, at] of report.times) next.set(id, { at: mergeActivityTime(prev.get(id)?.at, at, report.now), bridgeId });
            return next;
          });
        }
        for (const [id, value] of Object.entries(data.summary)) {
          if (!requested.has(id) || !value || typeof value !== "object" || Array.isArray(value)) return null;
          const row = value as Record<string, unknown>;
          if (!snapshotResponse({ sessionId: id, attention: row.attention, sequence: row.sequence }, id)) return null;
        }
      }
      return { batch, response, legacyEligible: !adaptive };
    }
    const startBatches = (): Promise<Array<AttentionSummaryBatch | null>> => {
      sessionsForBridge = ownedBridgeSessions(bridgeId, activeClient, user);
      readBySession = new Map(sessionsForBridge.map(session => {
        const read = reads.current.get(session.id) ?? 0;
        subsRef.current.get(session.id)!.summaryRead = read;
        return [session.id, { read, observation: observations.current.get(session.id) ?? 0 }];
      }));
      const batches: Session[][] = [];
      for (let offset = 0; offset < sessionsForBridge.length; offset += SUMMARY_BATCH_SIZE) batches.push(sessionsForBridge.slice(offset, offset + SUMMARY_BATCH_SIZE));
      return Promise.all(batches.map(batch => readBatch(batch)));
    };
    // A direct command can read the durable snapshot even while the relay event subscriptions cannot open.
    // Direct subscriptions queue their initial reads in this render. Capture those
    // read generations together after the queue drains.
    const readiness = directOnly.current?.has(bridgeId) ? Promise.resolve(true) : waitForSubscriptions(bridgeId, activeClient, user);
    const request: Promise<void> = (readiness ? readiness.then(ready => ready && isCurrent() ? startBatches() : null) : startBatches()).then(async pending => {
      if (userIdRef.current !== user || clientRef.current !== activeClient || rpcRef.current?.sendCommand !== send
        || attentionHydration.current.get(bridgeId) !== request) return;
      if (!pending) return;
      if (pending.some(result => result === null)) return;
      const results = pending.filter((result): result is AttentionSummaryBatch => result !== null);
      const failed = results.find(result => !result.response.success);
      let response: CommandResponse;
      if (failed) {
        // A successful batch proves summary support. A failed sibling must not
        // be reinterpreted as permission for legacy fanout or partial state.
        if (results.some(result => result.response.success || !result.legacyEligible)) return;
        const compatibility = (result: CommandResponse): "denied" | "unsupported" | null => {
          const code = (result.data as { code?: unknown } | undefined)?.code;
          if (code === "permission_denied" || legacyLoopbackRejection(result)) return "denied";
          return code === "unknown_command" || code === "unsupported_command" || result.error === "Unknown command type: get_attention_summary" ? "unsupported" : null;
        };
        const kind = compatibility(failed.response);
        if (kind && results.some(result => compatibility(result.response) !== kind)) return;
        response = failed.response;
      } else {
        const summary: Record<string, unknown> = Object.create(null);
        for (const { batch, response: result } of results) {
          const data = result.data as { bridgeId?: unknown; summary?: unknown } | undefined;
          if (!data || data.bridgeId !== undefined && data.bridgeId !== bridgeId || !data.summary
            || typeof data.summary !== "object" || Array.isArray(data.summary)) return;
          const requested = new Set(batch.map(session => session.id));
          for (const [id, value] of Object.entries(data.summary)) {
            if (!requested.has(id)) return;
            summary[id] = value;
          }
        }
        response = { requestId: "summary-batches", success: true, data: { summary } };
      }
      const summary = (response.data as { summary?: unknown } | undefined)?.summary;
      if (!response.success || !summary || typeof summary !== "object" || Array.isArray(summary)) {
        const code = (response.data as { code?: unknown } | undefined)?.code;
        // Older encrypted bridges reject unknown commands at their permission
        // allowlist. Verify one known read before enabling legacy hydration.
        if (!response.success && (code === "permission_denied" || legacyLoopbackRejection(response))) {
          let probe = legacySummaryProbes.current.get(bridgeId);
          if (!probe) {
            const session = sessionsForBridge.find(row => {
              const owner = subsRef.current.get(row.id);
              return owner?.client === activeClient && owner.user === user && owner.bridgeId === bridgeId;
            });
            const owner = session ? subsRef.current.get(session.id) : undefined;
            if (!session || !owner) return;
            const observation = observations.current.get(session.id) ?? 0;
            const read = reads.current.get(session.id) ?? 0;
            probe = Promise.resolve().then(async (): Promise<LegacyAttentionProbe | null> => {
              const release = await acquireRead();
              try {
                if (userIdRef.current !== user || clientRef.current !== activeClient || rpcRef.current?.sendCommand !== send
                  || subsRef.current.get(session.id) !== owner) return null;
                const result = await send({ type: "get_session_attention", requestId: uuidv4(), payload: { bridgeId, sessionId: session.id } });
                const data = result.data as { bridgeId?: unknown } | undefined;
                const snapshot = result.success && (data?.bridgeId === undefined || data.bridgeId === bridgeId)
                  ? snapshotResponse(result.data, session.id) : null;
                return snapshot ? { sessionId: session.id, owner, observation, read, snapshot } : null;
              } catch { return null; } finally { release(); }
            });
            legacySummaryProbes.current.set(bridgeId, probe);
          }
          const result = await probe;
          if (!result || userIdRef.current !== user || clientRef.current !== activeClient || rpcRef.current?.sendCommand !== send
            || attentionHydration.current.get(bridgeId) !== request || subsRef.current.get(result.sessionId) !== result.owner) return;
          unsupportedSummaryBridges.current.add(bridgeId);
          if ((observations.current.get(result.sessionId) ?? 0) === result.observation && reads.current.get(result.sessionId) === result.read) {
            legacySnapshots.current.set(result.sessionId, result);
          }
          for (const session of sessionsForBridge) void hydrate(session.id, resolving);
          return;
        }
        // Unavailable or malformed responses never authorize a fanout.
        if (!response.success && (response.error === "Unknown command type: get_attention_summary"
          || code === "unknown_command" || code === "unsupported_command")) {
          unsupportedSummaryBridges.current.add(bridgeId);
          for (const session of sessionsForBridge) void hydrate(session.id, resolving);
        } else if (!response.success) retrySummaryOnce();
        return;
      }
      const responseBridge = (response.data as { bridgeId?: unknown }).bridgeId;
      if (responseBridge !== undefined && responseBridge !== bridgeId) return;
      const requested = new Set(sessionsForBridge.map(session => session.id));
      const parsed = new Map<string, SessionAttentionResponse>();
      for (const [sessionId, value] of Object.entries(summary)) {
        if (!requested.has(sessionId) || !value || typeof value !== "object" || Array.isArray(value)) return;
        const raw = value as Record<string, unknown>;
        const snapshot = snapshotResponse({ sessionId, attention: raw.attention, sequence: raw.sequence }, sessionId);
        if (!snapshot) return;
        parsed.set(sessionId, snapshot);
      }
      summaryRetried.current.delete(bridgeId);
      for (const session of sessionsForBridge) {
        const owner = subsRef.current.get(session.id);
        const stamps = readBySession.get(session.id);
        if (!Object.prototype.hasOwnProperty.call(summary, session.id)) {
          if (owner && owner.client === activeClient && owner.user === user && stamps
            && reads.current.get(session.id) === stamps.read && (observations.current.get(session.id) ?? 0) === stamps.observation) {
            const knownSequence = Math.max(canonical.current.get(session.id)?.sequence ?? 0,
              activityRef.current.get(session.id)?.attention?.attentionSequence ?? 0);
            canonical.current.set(session.id, { sequence: knownSequence, activeId: null });
            setActivityMap(prev => {
              if (userIdRef.current !== user || clientRef.current !== activeClient || subsRef.current.get(session.id) !== owner || reads.current.get(session.id) !== stamps.read
                || (observations.current.get(session.id) ?? 0) !== stamps.observation) return prev;
              const current = prev.get(session.id) ?? { activity: "idle" as const };
              if (current.attention && !isDurableNotice(current.attention)) return prev;
              return new Map(prev).set(session.id, { ...current, attention: undefined });
            });
          }
          continue;
        }
        const snapshot = parsed.get(session.id);
        if (!owner || owner.client !== activeClient || owner.user !== user || !stamps || !snapshot
          || reads.current.get(session.id) !== stamps.read || (observations.current.get(session.id) ?? 0) !== stamps.observation
          || !sessionsRef.current.some(row => row.id === session.id && row.bridgeId === bridgeId && row.status === "running")) continue;
        const known = canonical.current.get(session.id);
        if ((known?.sequence ?? 0) > snapshot.sequence
          || (activityRef.current.get(session.id)?.attention?.attentionSequence ?? 0) > snapshot.sequence) continue;
        const incoming = snapshot.attention && !closedItems.current.refusesSnapshot(session.id, snapshot.attention.id)
          ? restoredNotice(snapshot.attention) : undefined;
        canonical.current.set(session.id, { sequence: snapshot.sequence, activeId: snapshot.attention?.id ?? null });
        setActivityMap(prev => {
          if (userIdRef.current !== user || clientRef.current !== activeClient || subsRef.current.get(session.id) !== owner
            || reads.current.get(session.id) !== stamps.read || (observations.current.get(session.id) ?? 0) !== stamps.observation) return prev;
          const current = prev.get(session.id) ?? { activity: "idle" as const };
          if (current.attention && !isDurableNotice(current.attention)) return prev;
          if ((current.attention?.attentionSequence ?? 0) > snapshot.sequence) return prev;
          let attention = incoming;
          let kept = false;
          if (!resolving && incoming?.attentionId && current.attention && isDurableNotice(current.attention)
            && incoming.attentionId !== current.attention.attentionId && !isWithParentNotice(current.attention) && isWithParentNotice(incoming)) {
            attention = current.attention; kept = true;
            const yielded = yieldedItems.current.get(session.id) ?? new Set<string>();
            yielded.add(incoming.attentionId); yieldedItems.current.set(session.id, yielded);
          }
          pruneYielded(session.id, snapshot.attention, kept ? undefined : incoming?.attentionId);
          return new Map(prev).set(session.id, { ...current, attention });
        });
      }
    }).catch(() => {
      if (userIdRef.current === user && clientRef.current === activeClient && rpcRef.current?.sendCommand === send
        && attentionHydration.current.get(bridgeId) === request) retrySummaryOnce();
    }).finally(() => { if (attentionHydration.current.get(bridgeId) === request) attentionHydration.current.delete(bridgeId); });
    attentionHydration.current.set(bridgeId, request);
    return request;
  }, []);
  clientRef.current = client;
  userIdRef.current = userId;
  rpcRef.current = rpc;
  sessionsRef.current = sessions;
  activityRef.current = activityMap;

  const readSnapshot = useCallback(async (sessionId: string, resolving: boolean) => {
    const owner = subsRef.current.get(sessionId);
    const user = owner?.user;
    const session = sessionsRef.current.find(row => row.id === sessionId && row.status === "running");
    if (!owner || owner.client !== clientRef.current || owner.user !== userIdRef.current || !session || !rpcRef.current) { attentionDebug("read skipped", sessionId, { owner: !!owner, session: !!session, rpc: !!rpcRef.current }); return; }
    const observation = observations.current.get(sessionId) ?? 0;
    const read = (reads.current.get(sessionId) ?? 0) + 1;
    reads.current.set(sessionId, read);
    // A failed read while a durable question is on screen is retried once, so the
    // inbox does not keep a question the bridge has already resolved.
    const retryOnce = () => {
      const shown = activityRef.current.get(sessionId)?.attention;
      if (shown?.type !== "ask_user" || !isDurableNotice(shown) || retried.current.has(sessionId)) return;
      retried.current.add(sessionId);
      retries.current.set(sessionId, setTimeout(() => { retries.current.delete(sessionId); hydrate(sessionId, true); }, 2000));
    };
    try {
      const summaryKey = `${session.bridgeId}:${owner.user}`;
      if (!unsupportedSummaryBridges.current.has(session.bridgeId) && !summaryStarted.current.has(summaryKey)) {
        summaryStarted.current.add(summaryKey);
        const attempt = Promise.resolve().then(async () => {
          await hydrateBridge(session.bridgeId, resolving);
          return true;
        });
        summaryAttempts.current.set(summaryKey, attempt);
        void attempt.finally(() => { if (summaryAttempts.current.get(summaryKey) === attempt) summaryAttempts.current.delete(summaryKey); }).catch(() => {});
        if (await attempt && owner.summaryRead === read) return;
      } else if (!unsupportedSummaryBridges.current.has(session.bridgeId)) {
        // A read already in flight may have started before the change this read is meant to show (a reply, a dismissal). It is
        // waited for, so answers are not applied out of order, but a resolving read then reads again instead of trusting it.
        const attempt = summaryAttempts.current.get(summaryKey);
        if (attempt && await attempt && !resolving && owner.summaryRead === read) return;
        const inFlight = attentionHydration.current.get(session.bridgeId);
        if (inFlight) {
          await inFlight;
          if (!resolving && owner.summaryRead === read) return;
        }
      }
      const release = await acquireRead();
      try {
        if (userIdRef.current !== user || clientRef.current !== owner.client || subsRef.current.get(sessionId) !== owner
          || reads.current.get(sessionId) !== read || !rpcRef.current) return;
        const seeded = legacySnapshots.current.get(sessionId);
        legacySnapshots.current.delete(sessionId);
        const response: CommandResponse = seeded?.owner === owner && seeded.observation === observation
          ? { requestId: "legacy-probe", success: true, data: seeded.snapshot }
          : await rpcRef.current.sendCommand({ type: "get_session_attention", requestId: uuidv4(), payload: { bridgeId: session.bridgeId, sessionId } });
        if (!response.success) { attentionDebug("read failed", sessionId, read, response.error ?? null); retryOnce(); return; }
        retried.current.delete(sessionId);
        if (userIdRef.current !== user || clientRef.current !== owner.client
          || subsRef.current.get(sessionId) !== owner || reads.current.get(sessionId) !== read
          || (observations.current.get(sessionId) ?? 0) !== observation
          || !sessionsRef.current.some(row => row.id === sessionId && row.bridgeId === session.bridgeId && row.status === "running")) {
          attentionDebug("read fenced", sessionId, { read, latest: reads.current.get(sessionId), observation, nowObservation: observations.current.get(sessionId) ?? 0,
            owner: subsRef.current.get(sessionId) === owner, running: sessionsRef.current.some(row => row.id === sessionId && row.status === "running") }); return; }
        const snapshot = snapshotResponse(response.data, sessionId);
        if (!snapshot) { attentionDebug("bad snapshot", sessionId, read); return; }
        const known = canonical.current.get(sessionId);
        if (known && known.sequence > snapshot.sequence) { attentionDebug("older snapshot", sessionId, known, snapshot.sequence); return; }
        attentionDebug("read ok", sessionId, { read, resolving, sequence: snapshot.sequence, item: snapshot.attention?.id ?? null });
        const incoming = snapshot.attention && !closedItems.current.refusesSnapshot(sessionId, snapshot.attention.id)
          ? restoredNotice(snapshot.attention) : undefined;
        canonical.current.set(sessionId, { sequence: snapshot.sequence, activeId: snapshot.attention?.id ?? null });
        setActivityMap(prev => {
          if (userIdRef.current !== user || clientRef.current !== owner.client || subsRef.current.get(sessionId) !== owner
            || (observations.current.get(sessionId) ?? 0) !== observation || reads.current.get(sessionId) !== read) return prev;
          const current = prev.get(sessionId) ?? { activity: "idle" as const };
          if (current.attention && !isDurableNotice(current.attention)) { attentionDebug("apply skipped: non-durable shown", sessionId); return prev; }
          if ((current.attention?.attentionSequence ?? 0) > snapshot.sequence) { attentionDebug("apply skipped: shown newer", sessionId, current.attention?.attentionSequence, snapshot.sequence); return prev; }
          let attention = incoming;
          let kept = false;
          // A with-parent item never takes the slot from a displayed item that
          // needs the human; the snapshot supplies it again once nothing does.
          // Resolving reads apply the truth: they follow a resolution the display
          // cannot see (cross-tab commands, the ask tool finishing).
          if (!resolving && incoming?.attentionId && current.attention && isDurableNotice(current.attention)
            && incoming.attentionId !== current.attention.attentionId
            && !isWithParentNotice(current.attention) && isWithParentNotice(incoming)) {
            attention = current.attention; kept = true;
            const yielded = yieldedItems.current.get(sessionId) ?? new Set<string>();
            yielded.add(incoming.attentionId);
            yieldedItems.current.set(sessionId, yielded);
          }
          pruneYielded(sessionId, snapshot.attention, kept ? undefined : incoming?.attentionId);
          return new Map(prev).set(sessionId, { ...current, attention });
        });
      } finally { release(); }
    } catch (error) { attentionDebug("read threw", sessionId, error instanceof Error ? error.message : String(error)); retryOnce(); /* Older/offline bridges retain the existing live-only dashboard. */ }
  }, [hydrateBridge]);

  const hydrate: (sessionId: string, resolving?: boolean) => void = useCallback((sessionId: string, resolving = false) => {
    const pendingStamp = stampedDebounce.current.get(sessionId);
    if (pendingStamp) { clearTimeout(pendingStamp); stampedDebounce.current.delete(sessionId); }
    const owner = subsRef.current.get(sessionId);
    if (!owner || owner.client !== clientRef.current || owner.user !== userIdRef.current) return;
    if (owner.inFlight) {
      // A later trigger requires a new snapshot; fence the old response now.
      reads.current.set(sessionId, (reads.current.get(sessionId) ?? 0) + 1);
      owner.dirty = true;
      owner.dirtyResolving = owner.dirtyResolving || resolving;
      return;
    }
    if (owner.queued) {
      owner.pendingResolving = owner.pendingResolving || resolving;
      return;
    }
    owner.queued = true;
    owner.pendingResolving = resolving;
    queueMicrotask(() => {
      if (subsRef.current.get(sessionId) !== owner || owner.client !== clientRef.current || owner.user !== userIdRef.current) return;
      owner.queued = false;
      owner.inFlight = true;
      const read = owner.pendingResolving;
      owner.pendingResolving = false;
      notifySubscriptions(owner.bridgeId);
      void readSnapshot(sessionId, read).finally(() => {
        if (subsRef.current.get(sessionId) !== owner || owner.client !== clientRef.current || owner.user !== userIdRef.current) return;
        owner.inFlight = false;
        if (owner.dirty) {
          owner.dirty = false;
          const dirtyResolving = owner.dirtyResolving;
          owner.dirtyResolving = false;
          hydrate(sessionId, dirtyResolving);
        }
      });
    });
  }, [readSnapshot]);

  const subscribe = useCallback((sessionId: string) => {
    const c = clientRef.current;
    const u = userIdRef.current;
    const bridgeId = sessionsRef.current.find(row => row.id === sessionId)?.bridgeId;
    if (!c || !u || !bridgeId) return;
    if (subsRef.current.has(sessionId)) return;

    let channel: string;
    // A session id that cannot name a channel is never subscribed.
    try { channel = sessionChannel("events", sessionId, u); } catch { return; }

    /** What came live since the subscription: an older event says nothing about it. */
    const live = { activity: false, events: [] as HookEventMessage[] };
    /** Notices this subscription has from older news. */
    const past = new WeakSet<ManualInputNotice>();
    /** The page was opened after this event. It fills in what is not known, and touches nothing that came later or that the attention store holds. */
    const onPast = (msg: HookEventMessage): void => {
      const at = eventTime(msg);
      if (at === null) return; // it could not be told from a new one
      const activity = live.activity ? null : hookEventToActivity(msg.eventName, msg.data);
      const found = extractManualInputNotice(msg.eventName, msg.data, Math.min(at, mountedAt.current - 1));
      const later = !!found && (live.events.length >= LIVE_BEFORE_PAST || live.events.some(event => !!extractManualInputNotice(event.eventName, event.data) || clearsManualInputNotice(event.eventName, event.data, found)));
      const notice = found && !found.attentionId && !later ? found : null;
      if (hookEventToActivity(msg.eventName, msg.data)) setActivityTimes(prev => {
        const known = prev.get(sessionId)?.at, merged = mergeActivityTime(known, at);
        return merged === known ? prev : new Map(prev).set(sessionId, { at: merged, bridgeId });
      });
      if (notice) { past.add(notice); observations.current.set(sessionId, (observations.current.get(sessionId) ?? 0) + 1); }
      setActivityMap(prev => {
        if (clientRef.current !== c || userIdRef.current !== u || subsRef.current.get(sessionId)?.sub !== sub) return prev;
        const current = prev.get(sessionId);
        // A notice of the store, and one that came live, are not for this event to replace or to end.
        const shown = current?.attention, mine = !shown || past.has(shown);
        const ends = !!shown && mine && (!!found || clearsManualInputNotice(msg.eventName, msg.data, shown));
        const attention = notice && mine ? notice : ends ? undefined : shown;
        if (!activity && attention === shown) return prev;
        const toolName = activity === "tool_use" ? extractToolLabel(msg.eventName, msg.data) : undefined;
        return new Map(prev).set(sessionId, { ...(current ?? { activity: "idle" as const }),
          ...(activity ? { activity, toolName: msg.eventName === "FtownProgress" ? undefined : toolName, statusText: msg.eventName === "FtownProgress" ? toolName : undefined } : {}),
          attention });
      });
    };
    const onPublication = (ctx: { data: unknown; past?: boolean }): void => {
      if (clientRef.current !== c || userIdRef.current !== u || subsRef.current.get(sessionId)?.sub !== sub) return;
      const msg = ctx.data as HookEventMessage;
      if (msg.type !== "hook_event") return;
      attentionDebug(ctx.past ? "past event" : "event", sessionId, msg.eventName);
      if (ctx.past) { onPast(msg); return; }

      const attention = extractManualInputNotice(msg.eventName, msg.data);
      const activity = hookEventToActivity(msg.eventName, msg.data);
      if (activity) live.activity = true;
      // The older ones are asked for once, soon after the start.
      if (live.events.length < LIVE_BEFORE_PAST) live.events.push(msg);
      const at = activity ? eventTime(msg) : null;
      if (at !== null) {
        const receivedAt = Date.now();
        setClockOffsets(prev => {
          const offset = offsetAfterEvent(prev.get(bridgeId), at, receivedAt);
          return offset === undefined || offset === prev.get(bridgeId) ? prev : new Map(prev).set(bridgeId, offset);
        });
        setActivityTimes(prev => {
          const known = prev.get(sessionId)?.at;
          const merged = mergeActivityTime(known, at);
          return merged === known ? prev : new Map(prev).set(sessionId, { at: merged, bridgeId });
        });
      }
      if ((attention && !attention.attentionId) || msg.eventName === "UserPromptSubmit" || msg.eventName === "beforeSubmitPrompt") {
        observations.current.set(sessionId, (observations.current.get(sessionId) ?? 0) + 1);
      }
      setActivityMap((prev) => {
        if (clientRef.current !== c || userIdRef.current !== u || subsRef.current.get(sessionId)?.sub !== sub) return prev;
        const current = prev.get(sessionId) ?? { activity: "idle" as const };
        // C1: prompts never clear explicit notices (clearsManualInputNotice
        // returns false for them), so no local guard is needed here; only the
        // committed snapshot may clear them.
        const clearsAttention = clearsManualInputNotice(msg.eventName, msg.data, current.attention);
        if (!activity && !attention && !clearsAttention) return prev;
        const toolName =
          activity === "tool_use"
            ? extractToolLabel(msg.eventName, msg.data)
            : undefined;

        const incomingSequence = attention?.attentionSequence;
        const known = canonical.current.get(sessionId);
        const olderExplicit = !!attention && incomingSequence !== undefined && (isClosedEvent(sessionId, attention)
          || (known !== undefined && incomingSequence <= known.sequence && attention?.attentionId !== known.activeId)
          || (isDurableNotice(current.attention) && incomingSequence < (current.attention?.attentionSequence ?? 0)));
        // A yielded with-parent item waits with the parent: its unstamped replays
        // must not steal the slot from the displayed item that needs the human.
        const yieldFenced = !olderExplicit && !!attention?.attentionId
          && current.attention?.attentionId !== attention.attentionId
          && yieldedItems.current.get(sessionId)?.has(attention.attentionId) === true;
        // The republished stamped payload never carries routing fields; keep the
        // displayed routing (greyed/escalated) until the snapshot reconciles it.
        const dropsRouting = !!attention?.attentionId && !!current.attention && isDurableNotice(current.attention)
          && attention.attentionId === current.attention.attentionId
          && (current.attention.route !== undefined || current.attention.escalatedAt !== undefined
            || current.attention.escalationNote !== undefined || current.attention.answeredBy !== undefined)
          && attention.route === undefined && attention.escalatedAt === undefined
          && attention.escalationNote === undefined && attention.answeredBy === undefined;
        const updated: SessionActivity = {
          ...current,
          ...(activity
            ? {
                activity,
                toolName: activity === "tool_use" && msg.eventName !== "FtownProgress" ? toolName : undefined,
                statusText: activity === "tool_use" && msg.eventName === "FtownProgress" ? toolName : undefined,
              }
            : {}),
          ...(attention && !olderExplicit && !yieldFenced && !dropsRouting ? { attention } : {}),
          ...(clearsAttention ? { attention: undefined } : {}),
          ...(activity === "idle" && msg.usage
            ? {
                usage: {
                  inputTokens: msg.usage.inputTokens,
                  outputTokens: msg.usage.outputTokens,
                },
              }
            : {}),
        };

        const next = new Map(prev);
        next.set(sessionId, updated);
        return next;
      });
      // A local clear emptied the slot: a yielded with-parent item may be the
      // open item now, so surface it immediately instead of waiting for the
      // next scheduled read.
      if (clearsManualInputNotice(msg.eventName, msg.data, activityRef.current.get(sessionId)?.attention)
        && yieldedItems.current.get(sessionId)?.size) void hydrate(sessionId, true);
      // Prompt hooks have already resolved the ledger. Learn its watermark
      // even if the first read was pending and no displayed ID was known yet.
      // A finished AskUserQuestion was resolved by the bridge; learn that from a snapshot.
      // AttentionSnapshot is the cross-tab signal for command resolutions
      // (dismiss/reply); it only triggers a re-read, with no activity/clear.
      // Resolving reads follow an event that may have resolved the displayed
      // item; every other read keeps an item that needs the human in the slot.
      const shown = activityRef.current.get(sessionId)?.attention;
      if (msg.eventName === "AttentionSnapshot") void hydrate(sessionId, true);
      else if ((msg.eventName === "PostToolUse" || msg.eventName === "postToolUse" || msg.eventName === "postToolUseFailure")
        && isAskUserQuestionTool(extractToolLabel(msg.eventName, msg.data))
        && shown !== undefined && isDurableNotice(shown) && shown.type === "ask_user") void hydrate(sessionId, true);
      else if (msg.eventName === "UserPromptSubmit" || msg.eventName === "beforeSubmitPrompt") void hydrate(sessionId, false);
      // A stamped publication the bridge re-issued (creation, repeat, parent
      // escalation) carries no routing fields; reconcile route, escalatedAt and
      // escalationNote from the durable snapshot so escalation applies live.
      // An identical republish of the displayed item carries nothing new, and
      // the reads are debounced and globally capped.
      if (attention?.attentionId && !(shown !== undefined && sameNotice(attention, shown))) {
        const stampedSequence = attention.attentionSequence ?? 0;
        const knownStamp = canonical.current.get(sessionId);
        const replay = isClosedEvent(sessionId, attention)
          || (knownStamp !== undefined && stampedSequence <= knownStamp.sequence && attention.attentionId !== knownStamp.activeId)
          || (isDurableNotice(shown) && stampedSequence < (shown?.attentionSequence ?? 0));
        if (!replay) {
          const pending = stampedDebounce.current.get(sessionId);
          if (pending) clearTimeout(pending);
          stampedDebounce.current.set(sessionId, setTimeout(() => {
            stampedDebounce.current.delete(sessionId);
            hydrate(sessionId, false);
          }, 200));
        }
      }
    };

    const existing = c.getSubscription(channel);
    if (existing) {
      existing.removeAllListeners();
      existing.unsubscribe();
      c.removeSubscription(existing);
    }

    const sub = c.newSubscription(channel, {
      since: { offset: 0, epoch: "" },
    });

    sub.on("publication", onPublication);
    const hydrateInitially = () => {
      const owner = subsRef.current.get(sessionId);
      if (clientRef.current !== c || userIdRef.current !== u || owner?.sub !== sub) return;
      if (!owner.initialHydration) { owner.initialHydration = true; void hydrate(sessionId); }
      notifySubscriptions(owner.bridgeId);
    };
    sub.on("subscribed", hydrateInitially);
    subsRef.current.set(sessionId, { client: c, user: u, bridgeId, sub, initialHydration: false, queued: false, inFlight: false, dirty: false, dirtyResolving: false, pendingResolving: false });
    sub.subscribe();
    if (sub.state === "subscribed") hydrateInitially();
  }, [hydrate]);

  const unsubscribe = useCallback((sessionId: string) => {
    const owned = subsRef.current.get(sessionId);
    if (owned) {
      const { client: owner, sub } = owned;
      sub.removeAllListeners();
      sub.unsubscribe();
      owner.removeSubscription(sub);
    }
    subsRef.current.delete(sessionId);
    legacySnapshots.current.delete(sessionId);
    if (owned && ![...subsRef.current.values()].some(owner => owner.bridgeId === owned.bridgeId)) {
      const summaryKey = `${owned.bridgeId}:${owned.user}`;
      summaryStarted.current.delete(summaryKey); summaryAttempts.current.delete(summaryKey);
      attentionHydration.current.delete(owned.bridgeId);
      legacySummaryProbes.current.delete(owned.bridgeId);
      const retry = summaryRetries.current.get(owned.bridgeId);
      if (retry) clearTimeout(retry);
      summaryRetries.current.delete(owned.bridgeId); summaryRetried.current.delete(owned.bridgeId);
      const waiting = subscriptionReadiness.current.get(owned.bridgeId);
      subscriptionReadiness.current.delete(owned.bridgeId); waiting?.resolve(false);
    } else if (owned) {
      notifySubscriptions(owned.bridgeId);
    }
  }, []);

  // A subscription belongs to the Centrifuge client and user that created it.
  // Drop all old ownership before the session effect binds to a replacement.
  useEffect(() => {
    for (const sessionId of Array.from(subsRef.current.keys())) {
      unsubscribe(sessionId);
    }
    for (const timer of retries.current.values()) clearTimeout(timer);
    retries.current.clear(); retried.current.clear();
    for (const timer of stampedDebounce.current.values()) clearTimeout(timer);
    stampedDebounce.current.clear();
    observations.current.clear(); reads.current.clear(); closedItems.current.clear(); canonical.current.clear(); yieldedItems.current.clear();
    summaryStarted.current.clear(); summaryAttempts.current.clear(); attentionHydration.current.clear(); unsupportedSummaryBridges.current.clear();
    for (const timer of summaryRetries.current.values()) clearTimeout(timer);
    summaryRetries.current.clear(); summaryRetried.current.clear();
    legacySummaryProbes.current.clear(); legacySnapshots.current.clear();
    for (const waiting of subscriptionReadiness.current.values()) waiting.resolve(false);
    subscriptionReadiness.current.clear();
    activityOwner.current = { client, user: userId };
    setActivityMap(new Map());
    setActivityTimes(new Map());
    setClockOffsets(new Map());
  }, [client, userId, unsubscribe]);

  const reconcileBridge = useCallback((bridgeId: string) => {
    const owned = ownedBridgeSessions(bridgeId, client, userId);
    if (!owned.length) return;
    if (unsupportedSummaryBridges.current.has(bridgeId)) {
      for (const session of owned) hydrate(session.id, true);
      return;
    }
    for (const session of owned) reads.current.set(session.id, (reads.current.get(session.id) ?? 0) + 1);
    attentionHydration.current.delete(bridgeId);
    const waiting = subscriptionReadiness.current.get(bridgeId);
    if (waiting) { subscriptionReadiness.current.delete(bridgeId); waiting.resolve(false); }
    summaryStarted.current.add(`${bridgeId}:${userId}`);
    void hydrateBridge(bridgeId, true).catch(() => {});
  }, [client, userId, hydrate, hydrateBridge]);

  useEffect(() => rpc?.onSubscribed(readyBridgeIds => {
    if (clientRef.current !== client || userIdRef.current !== userId) return;
    const bridgeIds = readyBridgeIds ?? new Set(Array.from(subsRef.current.values(), owner => owner.bridgeId));
    for (const bridgeId of bridgeIds) {
      // A synthetic command subscription for a direct-only bridge may arrive on either side of the route change render.
      // Its direct route effect below also covers sessions discovered after that notification.
      if (client?.securityRuntime?.accountManaged || !directOnly.current?.has(bridgeId)) reconcileBridge(bridgeId);
    }
  }), [rpc?.onSubscribed, client, userId, reconcileBridge]);

  useEffect(() => {
    if (!client || !userId) return;

    const runningIds = new Set(
      sessions.filter((s) => s.status === "running").map((s) => s.id)
    );

    for (const sessionId of subsRef.current.keys()) {
      if (!runningIds.has(sessionId) || sessions.find(row => row.id === sessionId)?.bridgeId !== subsRef.current.get(sessionId)?.bridgeId) {
        unsubscribe(sessionId);
      }
    }

    setActivityMap((prev) => {
      const next = new Map(prev);
      let changed = false;
      for (const sessionId of next.keys()) {
        if (!runningIds.has(sessionId)) {
          next.delete(sessionId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    for (const id of runningIds) {
      subscribe(id);
    }
  }, [client, userId, sessions, subscribe, unsubscribe]);

  useEffect(() => {
    const current = new Set<AttentionSubscription>();
    const changed = new Set<string>();
    for (const owner of subsRef.current.values()) {
      if (!directOnlyBridgeIds?.has(owner.bridgeId)) continue;
      current.add(owner);
      if (!directOwners.current.has(owner)) changed.add(owner.bridgeId);
    }
    directOwners.current = current;
    for (const bridgeId of changed) reconcileBridge(bridgeId);
  }, [client, userId, sessions, directOnlyBridgeIds, reconcileBridge]);

  useEffect(() => {
    return () => {
      for (const sessionId of subsRef.current.keys()) {
        unsubscribe(sessionId);
      }
      for (const timer of stampedDebounce.current.values()) clearTimeout(timer);
      stampedDebounce.current.clear();
      setActivityMap(new Map());
    };
  }, [unsubscribe]);

  const markSessionIdle = useCallback((sessionId: string) => {
    setActivityMap((prev) => {
      const current = prev.get(sessionId);
      if (!current || current.activity === "idle") return prev;
      const next = new Map(prev);
      next.set(sessionId, { ...current, activity: "idle", toolName: undefined });
      return next;
    });
  }, []);

  const clearSessionAttention = useCallback(async (sessionId: string, expected?: ManualInputNotice) => {
    const currentNotice = activityRef.current.get(sessionId)?.attention;
    if (expected && !sameNotice(currentNotice, expected)) throw new Error("This message has changed. Review the latest notice.");
    const captured = expected ?? currentNotice;
    if (!captured) return;
    const session = sessionsRef.current.find(row => row.id === sessionId);
    const owner = subsRef.current.get(sessionId);
    const user = userIdRef.current;
    const activeClient = clientRef.current;
    if (activityOwner.current.client !== activeClient || activityOwner.current.user !== user
      || owner && (owner.client !== activeClient || owner.user !== user)) throw new Error("The session changed before dismissal could start.");
    if (isDurableNotice(captured)) {
      if (!session || !owner || !rpcRef.current) throw new Error("The session is unavailable. Reconnect and try again.");
      observations.current.set(sessionId, (observations.current.get(sessionId) ?? 0) + 1);
      const observation = observations.current.get(sessionId);
      let response;
      try { response = await rpcRef.current.sendCommand({ type: "resolve_session_attention", requestId: uuidv4(),
        payload: { bridgeId: session.bridgeId, sessionId, eventId: captured.attentionId } }); }
      catch { throw new Error("Could not dismiss this message. Reconnect and try again."); }
      if (!response.success) throw new Error("Could not dismiss this message. Try again.");
      if (userIdRef.current !== user || clientRef.current !== owner.client || subsRef.current.get(sessionId) !== owner
        || !sessionsRef.current.some(row => row.id === sessionId && row.bridgeId === session.bridgeId)) throw new Error("The session changed before dismissal completed.");
      const snapshot = snapshotResponse(response.data, sessionId);
      if (!snapshot) throw new Error("Could not confirm dismissal. Try again.");
      markClosed(sessionId, captured);
      if (observations.current.get(sessionId) !== observation) return;
      const known = canonical.current.get(sessionId);
      if (!known || snapshot.sequence >= known.sequence) canonical.current.set(sessionId, { sequence: snapshot.sequence, activeId: snapshot.attention?.id ?? null });
      observations.current.set(sessionId, (observations.current.get(sessionId) ?? 0) + 1);
      setActivityMap(prev => {
        if (userIdRef.current !== user || clientRef.current !== owner.client || subsRef.current.get(sessionId) !== owner) return prev;
        const current = prev.get(sessionId);
        if (!current || !sameNotice(current.attention, captured)) return prev;
        const attention = snapshot.attention ? restoredNotice(snapshot.attention) : undefined;
        pruneYielded(sessionId, snapshot.attention, attention?.attentionId);
        return new Map(prev).set(sessionId, { ...current, attention });
      });
      return;
    }
    observations.current.set(sessionId, (observations.current.get(sessionId) ?? 0) + 1);
    setActivityMap(prev => {
      if (userIdRef.current !== user || clientRef.current !== activeClient || activityOwner.current.user !== user || activityOwner.current.client !== activeClient
        || subsRef.current.get(sessionId) !== owner) return prev;
      const current = prev.get(sessionId);
      if (!current || !sameNotice(current.attention, captured)) return prev;
      return new Map(prev).set(sessionId, { ...current, attention: undefined });
    });
  }, []);

  const answerAttention = useCallback(async (
    sessionId: string, expected: ManualInputNotice, answers: AttentionAnswerEntry[], displayed: boolean,
  ): Promise<AnswerSessionAttentionResult> => {
    const fail = (code: string, message: string): AnswerSessionAttentionResult => ({ ok: false, code, message });
    if (!expected.attentionId || !expected.prompt) return fail("attention_not_answerable", "This question cannot be answered here.");
    const currentNotice = activityRef.current.get(sessionId)?.attention;
    if (displayed && !sameNotice(currentNotice, expected)) return fail("attention_changed", "This message has changed. Review the latest notice.");
    const session = sessionsRef.current.find(row => row.id === sessionId);
    const owner = subsRef.current.get(sessionId);
    const user = userIdRef.current;
    const activeClient = clientRef.current;
    const activeRpc = rpcRef.current;
    if (!session || !activeRpc || (displayed && (!owner || owner.client !== activeClient || owner.user !== user
      || activityOwner.current.client !== activeClient || activityOwner.current.user !== user))) {
      return fail("session_unavailable", "The session is unavailable. Reconnect and try again.");
    }
    const eventId = expected.attentionId;
    observations.current.set(sessionId, (observations.current.get(sessionId) ?? 0) + 1);
    const observation = observations.current.get(sessionId);
    const payload: AnswerSessionAttentionPayload = { bridgeId: session.bridgeId, sessionId, eventId, answers };
    const sameOwner = () => userIdRef.current === user && clientRef.current === activeClient
      && sessionsRef.current.some(row => row.id === sessionId && row.bridgeId === session.bridgeId);
    const key = JSON.stringify([user, session.bridgeId, sessionId, eventId]);
    let response: CommandResponse;
    try { response = await submitAttentionAnswer(activeRpc.sendCommand, payload, expected.prompt, uncertainAnswers.current, key, sameOwner); }
    catch (error) {
      if (sameOwner()) hydrate(sessionId, true);
      return fail("rpc_failed", error instanceof Error ? error.message : "Could not send the answer. Reconnect and try again.");
    }
    if (!sameOwner() || subsRef.current.get(sessionId) !== owner) {
      if (!response.success) return fail("session_unavailable", "The session changed while checking your answer.");
      const delivered = answerResponse(response.data, sessionId);
      if (delivered && sameOwner() && displayed) markClosed(sessionId, expected);
      return delivered ? { ok: true, delivery: delivered.delivery } : fail("invalid_response", "Could not confirm the answer. Try again.");
    }
    if (!response.success) {
      const data = response.data && typeof response.data === "object" ? response.data as Record<string, unknown> : {};
      const code = typeof data.code === "string" ? data.code : "command_failed";
      const bridgeMessage = response.error || "Could not send the answer. Try again.";
      if (code === "outcome_unknown" || code === "answer_still_open" || code === "no_data_connection") return fail(code, bridgeMessage);
      if (code === "unknown_command" || code === "unsupported_command" || response.error === "Unknown command type: answer_session_attention") {
        hydrate(sessionId, true);
        return fail(code === "command_failed" ? "unsupported_command" : code, "Update ftown on the computer that runs this session to answer questions.");
      }
      if (displayed && (code === "attention_already_resolved" || code === "attention_not_found")) {
        markClosed(sessionId, expected);
      }
      // The observation bump fenced any in-flight snapshot; read a fresh one.
      hydrate(sessionId, true);
      return fail(code, bridgeMessage);
    }
    const parsed = answerResponse(response.data, sessionId);
    if (!parsed) { hydrate(sessionId, true); return fail("invalid_response", "Could not confirm the answer. Try again."); }
    const { snapshot, delivery } = parsed;
    if (displayed) markClosed(sessionId, expected);
    if (observations.current.get(sessionId) !== observation) return { ok: true, delivery };
    const known = canonical.current.get(sessionId);
    if (known && snapshot.sequence < known.sequence) return { ok: true, delivery };
    canonical.current.set(sessionId, { sequence: snapshot.sequence, activeId: snapshot.attention?.id ?? null });
    const appliedObservation = (observation ?? 0) + 1;
    observations.current.set(sessionId, appliedObservation);
    setActivityMap(prev => {
      if (!sameOwner() || subsRef.current.get(sessionId) !== owner || observations.current.get(sessionId) !== appliedObservation) return prev;
      const current = prev.get(sessionId) ?? { activity: "idle" as const };
      if (displayed && !sameNotice(current.attention, expected)) return prev;
      if (!displayed && current.attention && (!isDurableNotice(current.attention) || (current.attention.attentionSequence ?? 0) > snapshot.sequence)) return prev;
      const attention = snapshot.attention ? restoredNotice(snapshot.attention) : undefined;
      pruneYielded(sessionId, snapshot.attention, attention?.attentionId);
      return new Map(prev).set(sessionId, { ...current, attention });
    });
    return { ok: true, delivery };
  }, [hydrate]);

  const answerSessionAttention = useCallback((sessionId: string, expected: ManualInputNotice, answers: AttentionAnswerEntry[]) =>
    answerAttention(sessionId, expected, answers, true), [answerAttention]);

  const answerAttentionItem = useCallback((sessionId: string, expected: ManualInputNotice, answers: AttentionAnswerEntry[]) =>
    answerAttention(sessionId, expected, answers, false), [answerAttention]);

  // Status guard at the source: activity is only meaningful for live sessions.
  // A session that completed/errored/stopped keeps its last hook activity in
  // activityMap, but that state is stale — drop it so every consumer reads
  // idle/absent for anything that is not running/pending.
  const sessionActivity = useMemo(() => {
    const liveStatus = new Map(sessions.map((s) => [s.id, s.status]));
    const effective = new Map<string, SessionActivity>();
    for (const [sessionId, activity] of activityMap) {
      const status = liveStatus.get(sessionId);
      if (status === "running" || status === "pending") {
        effective.set(sessionId, activity);
      }
    }
    return effective;
  }, [activityMap, sessions]);

  const dismissAttentionItem = useCallback(async (sessionId: string, eventId: string) => {
    const session = sessionsRef.current.find(row => row.id === sessionId);
    if (!session || !rpcRef.current) throw new Error("The session is unavailable. Reconnect and try again.");
    let response;
    try { response = await rpcRef.current.sendCommand({ type: "resolve_session_attention", requestId: uuidv4(),
      payload: { bridgeId: session.bridgeId, sessionId, eventId } }); }
    catch { throw new Error("Could not dismiss this message. Reconnect and try again."); }
    if (!response.success) throw new Error("Could not dismiss this message. Try again.");
    const snapshot = snapshotResponse(response.data, sessionId);
    if (!snapshot) throw new Error("Could not confirm dismissal. Try again.");
    await readSnapshot(sessionId, true);
  }, [readSnapshot]);

  const refreshSessionAttention = useCallback(async (sessionId: string) => {
    await readSnapshot(sessionId, true);
  }, [readSnapshot]);

  return { sessionActivity, lastActivity, markSessionIdle, clearSessionAttention, answerSessionAttention, answerAttentionItem, dismissAttentionItem, refreshSessionAttention };
}
