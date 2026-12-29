import { existsSync } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { AttentionItem } from '../attention-events.js';
import { formatAttentionAnswerMail } from '../attention-prompt.js';
import { quoteShellArgument } from '../session-shell.js';
import { AttentionError } from '../attention-store.js';
import type { ArchivedSession, Session } from '../types.js';
import {
  PARENT_QUESTION_PREFIX,
  PARENT_UNAVAILABLE_NOTE,
  type AttentionRoute,
  type AttentionRoutingFields,
  type AttentionRoutingStoreApi,
} from './contract-b.js';

export function decideRoute(
  child: Session,
  parent: Session | null,
  parentRunning: boolean,
  to?: 'human',
): AttentionRoute {
  if (to === 'human') return 'human';
  if (!child.parentSessionId) return 'human';
  if (!parent) return 'human';
  if (parent.id !== child.parentSessionId || parent.id === child.id) return 'human';
  if (parent.status !== 'running') return 'human';
  if (parent.shellType === 'shell') return 'human';
  if (!parentRunning) return 'human';
  return 'parent';
}

export function formatParentQuestionMail(child: Session, item: AttentionItem): string {
  const header = `${PARENT_QUESTION_PREFIX} id=${item.id} from=${child.name} (${child.id})] ${item.title}\n${item.message}\n`;
  let middle = '';
  const questions = item.prompt?.questions ?? [];
  if (questions.length === 1) {
    const opts = questions[0].options;
    if (opts.length > 0) {
      middle = `Options: ${opts.map((opt, idx) => `${idx + 1}) ${opt.label}`).join(' ')}\n`;
    }
  } else if (questions.length > 1) {
    const lines: string[] = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      lines.push(`Q${i + 1}: ${q.question}`);
      if (q.options.length > 0) {
        lines.push(`Options: ${q.options.map((opt, idx) => `${idx + 1}) ${opt.label}`).join(' ')}`);
      }
    }
    middle = `${lines.join('\n')}\n`;
  }
  const bridgeArg = child.parentBridgeId && child.parentBridgeId !== child.bridgeId ? ` --bridge ${quoteShellArgument(child.bridgeId)}` : '';
  const footer =
    `Answer: ftown attention answer ${child.id} ${item.id}${bridgeArg} --option <n> | --text "<reply>"\n` +
    `Escalate to the human: ftown attention escalate ${child.id} ${item.id}${bridgeArg} --note "<context>"`;
  return header + middle + footer;
}

interface AttentionAnswerMessage {
  child: Session;
  item: AttentionItem;
  sender: { from: string; fromName: string };
  /** A waiting command gets the answer too: see MailDeliveryService.acceptMail. */
  quiet?: boolean;
  acceptMail?: (
    session: Session,
    body: Record<string, unknown>,
    quiet?: boolean,
  ) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;
}

export const answerMailKey = (eventId: string): string => `attention-answer:${eventId}`;
/** Stands in the place of an answer that was already announced when the waiting command said it has it. */
export const ANSWER_ALREADY_RECEIVED = 'The answer to your question already reached you through the waiting command. There is nothing to do.';

export async function queueAttentionAnswer({ child, item, sender, quiet, acceptMail }: AttentionAnswerMessage): Promise<void> {
  try {
    if (!acceptMail || !item.prompt || !item.answer) throw new Error('Mail is not ready on this bridge');
    const accepted = await acceptMail(child, {
      from: sender.from,
      fromName: sender.fromName,
      type: 'message',
      threadId: `attention:${item.id}`,
      idempotencyKey: answerMailKey(item.id),
      body: formatAttentionAnswerMail({
        attentionId: item.id,
        title: item.title || undefined,
        prompt: item.prompt,
        answers: item.answer.answers,
      }),
    }, quiet);
    if (!accepted.ok) throw new Error(accepted.error);
  } catch (err) {
    console.error('[Bridge] Failed to mail attention answer:', err instanceof Error ? err.message : err);
    throw new AttentionError('attention_delivery_failed', 'Could not queue the answer for the session. Try again.', 503);
  }
}

/**
 * Whether a manager on another bridge can answer. `unreachable`: its bridge was asked and did not say. `held`: a recent failure held the
 * attempt back, so nobody was asked.
 */
export type ManagerAnswer = boolean | 'unreachable' | 'held';

/** Managers not reached since `since`, and how many checks asked in vain, by manager key. */
export type ManagerFailures = Map<string, { since: number; asked: number }>;

/** Identifies the manager of a child on another bridge. */
export const managerKey = (child: Session): string => JSON.stringify([child.parentBridgeId, child.parentSessionId]);

export interface EscalateParentChildrenDeps {
  listSessions(): Promise<Session[]>;
  remoteParentRunning?: (child: Session) => Promise<ManagerAnswer>;
  attention: {
    listRouted: AttentionRoutingStoreApi['listRouted'];
    setRoute(
      sessionId: string,
      eventId: string,
      fields: AttentionRoutingFields,
      expectRoute?: AttentionRoute,
    ): Promise<AttentionItem | undefined>;
  };
  now?: () => number;
  onEscalated?: (childId: string, item: AttentionItem) => void;
}

export async function escalateParentChildren(
  parentSessionId: string,
  deps: EscalateParentChildrenDeps,
): Promise<Array<{ sessionId: string; item: AttentionItem }>> {
  const sessions = await deps.listSessions();
  const children = sessions.filter(
    (s) => s.parentSessionId === parentSessionId && s.id !== parentSessionId && (!s.parentBridgeId || s.parentBridgeId === s.bridgeId),
  );
  if (children.length === 0) return [];
  const results: Array<{ sessionId: string; item: AttentionItem }> = [];
  for (const child of children) {
    results.push(...await escalateChildItems(child.id, await deps.attention.listRouted(child.id), deps));
  }
  return results;
}

async function escalateChildItems(childId: string, items: AttentionItem[], deps: EscalateParentChildrenDeps) {
  const escalatedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const results: Array<{ sessionId: string; item: AttentionItem }> = [];
  for (const item of items) {
    const updated = await deps.attention.setRoute(childId, item.id, {
      route: 'human', escalatedAt, escalationNote: PARENT_UNAVAILABLE_NOTE,
    }, 'parent');
    if (updated?.route !== 'human') continue;
    results.push({ sessionId: childId, item: updated });
    try { deps.onEscalated?.(childId, updated); } catch { /* Continue delivering the other items. */ }
  }
  return results;
}

export interface EscalateOrphanedParentItemsDeps extends EscalateParentChildrenDeps {
  /** Extra liveness probe; when supplied, a stored 'running' parent must also pass it. */
  isParentRunning?: (parent: Session) => boolean;
  /** Kept by the caller between sweeps and updated here. */
  failures?: ManagerFailures;
}

/** Managers on other bridges asked at once. */
const MAX_ASKED = 4;
/** A waiting question is given to the human once its manager has not been reached for this long, asked or not. */
const MAX_UNREACHED_MS = 3 * 60_000;

/** The checks decideRoute applies to a parent, except that one that is starting keeps the questions it has. */
function parentCanAnswer(parent: Session | undefined, deps: EscalateOrphanedParentItemsDeps): boolean {
  if (!parent) return false;
  if (parent.status !== 'running' && parent.status !== 'pending') return false;
  if (parent.shellType === 'shell') return false;
  if (deps.isParentRunning && !deps.isParentRunning(parent)) return false;
  return true;
}

/**
 * Escalate every open parent-routed item whose parent cannot answer it (missing,
 * no longer running, or a shell). Parents that died while the bridge was down
 * never pass through the live exit path, so without this pass their children
 * wait on the parent indefinitely. Idempotent: escalation is compare-and-set on
 * route 'parent', so a second pass escalates nothing.
 *
 * Local parents come first. With `remote`, managers on other bridges are asked
 * side by side. One its bridge reports gone is escalated at once. One that is not
 * reached is escalated when a second sweep has asked in vain, or after
 * MAX_UNREACHED_MS; a sweep that was held back only lets that time run.
 */
export async function escalateOrphanedParentItems(
  deps: EscalateOrphanedParentItemsDeps,
  { remote = true }: { remote?: boolean } = {},
): Promise<Array<{ sessionId: string; item: AttentionItem }>> {
  const sessions = await deps.listSessions();
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const results: Array<{ sessionId: string; item: AttentionItem }> = [];
  const managers = new Map<string, { child: Session; items: AttentionItem[] }[]>();
  for (const child of sessions) {
    const parentId = child.parentSessionId;
    const routed = await deps.attention.listRouted(child.id);
    if (!routed.length) continue;
    // A question mailed before a reparent must not remain in the former manager's queue.
    const orphaned = routed.filter(item => !parentId || (item.routedTo !== undefined && item.routedTo !== parentId));
    if (orphaned.length) results.push(...await escalateChildItems(child.id, orphaned, deps));
    const items = routed.filter(item => !orphaned.includes(item));
    if (!items.length || !parentId || parentId === child.id) continue;
    if (child.parentBridgeId && child.parentBridgeId !== child.bridgeId) {
      const key = managerKey(child);
      const waiting = managers.get(key);
      if (waiting) waiting.push({ child, items });
      else managers.set(key, [{ child, items }]);
    } else if (!parentCanAnswer(byId.get(parentId), deps)) results.push(...await escalateChildItems(child.id, items, deps));
  }
  if (!remote) return results;

  const { failures = new Map() as ManagerFailures, now = Date.now } = deps;
  for (const key of failures.keys()) if (!managers.has(key)) failures.delete(key);
  const next = managers.entries();
  await Promise.all(Array.from({ length: MAX_ASKED }, async () => {
    // The workers share one iterator, so each manager is asked once.
    for (const [key, waiting] of next) {
      const running = await deps.remoteParentRunning?.(waiting[0].child).catch(() => 'unreachable' as const);
      if (running === 'unreachable' || running === 'held') {
        // Read only now: the manager may have been reached for another question meanwhile.
        const failure = failures.get(key) ?? { since: now(), asked: 0 };
        if (running === 'unreachable') failure.asked++;
        failures.set(key, failure);
        if (failure.asked < 2 && now() - failure.since < MAX_UNREACHED_MS) continue;
      } else failures.delete(key);
      if (running === true) continue;
      for (const { child, items } of waiting) results.push(...await escalateChildItems(child.id, items, deps));
    }
  }));
  return results;
}

export async function markArchivedWorktreeRetained(
  sessionDir: (sessionId: string) => string,
  sessionId: string,
  reason: string,
  now: () => number = Date.now,
): Promise<void> {
  const dataDir = dirname(dirname(sessionDir('probe')));
  const archivePath = join(dataDir, 'archive.jsonl');
  if (!existsSync(archivePath)) return;
  const raw = await readFile(archivePath, 'utf-8');
  const lines = raw.split('\n');
  let targetIndex = -1;
  const parsed: Array<{ raw: string; record?: ArchivedSession }> = lines.map((line, index) => {
    if (!line.trim()) return { raw: line };
    try {
      const record = JSON.parse(line) as ArchivedSession;
      if (record && typeof record.id === 'string' && record.id === sessionId && record.worktree) {
        targetIndex = index;
      }
      return { raw: line, record };
    } catch {
      return { raw: line };
    }
  });
  if (targetIndex < 0) return;
  const target = parsed[targetIndex].record!;
  target.worktree = {
    ...target.worktree!,
    retained: { reason, at: new Date(now()).toISOString() },
  };
  parsed[targetIndex].raw = JSON.stringify(target);
  const nextText = parsed.map((entry) => entry.raw).join('\n');
  const tmpPath = `${archivePath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmpPath, 'w', 0o600);
    try {
      await handle.writeFile(nextText, 'utf-8');
    } finally {
      await handle.close();
    }
    await rename(tmpPath, archivePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
