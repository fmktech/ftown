import type { Activity, AttentionItem } from '../attention-events.js';
import type { PullRequestState } from '../pull-request-status.js';
import type { MailMessage, Session } from '../types.js';
import { escalateOrphanedParentItems as sweepOrphanedParentItems, escalateParentChildren, managerKey, type EscalateOrphanedParentItemsDeps, type ManagerAnswer, type ManagerFailures } from './attention-routing.js';
import { BoardService } from './board.js';
import { CardStore } from './card-store.js';
import type { AttentionRoute, AttentionRoutingFields } from './contract-b.js';
import type {
  BoardDeps,
  BoardServiceApi,
  CardBlockedOn,
  CardStoreApi,
  CardStoreDeps,
  DigestProvider,
  MailEventSink,
  SessionCardDeclared,
  TreeEventKind,
  TreeEventInput,
  TreeEventLogApi,
  TreeEventLogDeps,
} from './contract.js';
import { ChildUpdateNotifier } from './child-updates.js';
import { PlanStore } from './plan.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TreeEventLog } from './tree-events.js';

export interface CoordinationSessionStore {
  loadSession(id: string): Promise<Session | null>;
  saveSession(session: Session): Promise<void>;
  listSessions(): Promise<Session[]>;
  /** Archive tombstones, same source the worktree routes read. */
  listArchived?(): Promise<Session[]>;
  sessionDir(id: string): string;
}

export interface CoordinationAttentionStore {
  list(id: string): Promise<{ activity: Activity; openCount: number; waitingCount?: number }>;
  listRouted?(childId: string): Promise<AttentionItem[]>;
  setRoute?(
    sessionId: string,
    eventId: string,
    fields: AttentionRoutingFields,
    expectRoute?: AttentionRoute,
  ): Promise<AttentionItem | undefined>;
}

export interface CoordinationPrStatusResult {
  state: PullRequestState;
  stale: boolean;
  checkedAt: string | null;
}

export interface CoordinationMailStore {
  unreadCount(id: string): Promise<number>;
}

export interface CoordinationDeps {
  store: CoordinationSessionStore;
  remoteResultSender?: (id: string, manager: Session) => Promise<Session | null>;
  remoteEvent?: (child: Session, event: TreeEventInput) => void;
  remotePlanLifecycle?: (child: Session, action: 'complete' | 'release') => Promise<void>;
  remoteParentRunning?: (child: Session) => Promise<ManagerAnswer>;
  remoteChildren?: BoardDeps['remoteChildren'];
  attention: CoordinationAttentionStore;
  prStatus: (url: string) => Promise<CoordinationPrStatusResult | null>;
  /** Gate-time status that must be fresh (see PullRequestStatusService.getFresh). */
  prStatusFresh?: (url: string, signal?: AbortSignal) => Promise<{ status: CoordinationPrStatusResult; fresh: boolean } | null>;
  mail: CoordinationMailStore;
  publishSession: (s: Session) => void;
  /** One change of a session at a time, across everything that writes it. */
  withSessionWrite: (id: string, task: () => Promise<void>) => Promise<void>;
  now: () => number;
  onBoardChanged?: (rootId: string) => void;
  onAttentionEscalated?: (sessionId: string, item: AttentionItem) => void;
  /** Queues mail into a local parent's inbox. Without it children's card changes are not pushed. */
  mailParent?: (parent: Session, body: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>;
  /** Whether the program of a manager on this computer runs or is being started. Its saved status alone can be out of date. */
  parentAlive?: (parent: Session) => boolean;
  /** Timer seams for the child update batch window (tests). */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
  /** Optional factory seams for unit tests using *Api fakes. */
  createCards?: (deps: CardStoreDeps) => CardStoreApi;
  createEvents?: (deps: TreeEventLogDeps) => TreeEventLogApi;
  createBoard?: (deps: BoardDeps) => BoardServiceApi;
  createPlan?: (deps: ConstructorParameters<typeof PlanStore>[0]) => PlanStore;
}

export interface Coordination {
  cards: CardStoreApi;
  events: TreeEventLogApi;
  board: BoardServiceApi;
  /** Same instance handed to session create (`--plan-item`) and the plan routes. */
  plan: PlanStore;
  digest: DigestProvider;
  mailSink: MailEventSink;
  /** The queue of everything that changes this session. */
  withSession(id: string, task: () => Promise<void>): Promise<void>;
  prStatus(url: string): Promise<CoordinationPrStatusResult | null>;
  /** `signal` ends a wait at once; the status is then not fresh. */
  prStatusFresh(url: string, signal?: AbortSignal): Promise<{ status: CoordinationPrStatusResult; fresh: boolean } | null>;
  emit(session: Session, kind: TreeEventKind, summary: string, ref?: string): Promise<void>;
  /**
   * `snapshot`, when passed, is the session as it existed before the record was
   * deleted. Callers that already hold it (stop, remove/archive) must pass it:
   * reloading after delete returns null and skips escalation.
   */
  onSessionExit(sessionId: string, snapshot?: Session): Promise<void>;
  onSessionStart(sessionId: string): void;
  /**
   * Escalate open parent-routed items whose parent is not running. Runs after
   * session resurrection, for parents that died before this bridge started and
   * so never hit onSessionExit or resurrection, then periodically, which also
   * asks managers on other bridges; `remote: false` leaves those out.
   * Idempotent; never re-notifies an item the live exit path already escalated.
   */
  escalateOrphanedParentItems(options?: { remote?: boolean }): Promise<Array<{ sessionId: string; item: AttentionItem }>>;
  /** The child's manager was just reached, which ends what earlier checks held against it. */
  managerReached(child: Session): void;
  /** Pushes children's card changes to their parent as mail; undefined without mailParent. */
  childUpdates?: ChildUpdateNotifier;
}

const CHILD_UPDATES_FILE = 'child-updates.json';

export function rootOf(session: Pick<Session, 'id' | 'parentSessionId'>): string {
  return session.parentSessionId ?? session.id;
}

function sameBlockedOn(a: CardBlockedOn | undefined, b: CardBlockedOn | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.kind === b.kind && a.text === b.text && a.ref === b.ref;
}

function statusChanged(current: SessionCardDeclared, previous: SessionCardDeclared | null): boolean {
  if (!previous) return true;
  if (current.state !== previous.state) return true;
  if (current.headline !== previous.headline) return true;
  return !sameBlockedOn(current.blockedOn, previous.blockedOn);
}

function formatStatusSummary(card: SessionCardDeclared): string {
  const base = `${card.state}: ${card.headline}`;
  if (card.state === 'blocked' && card.blockedOn) {
    return `${base} — blocked on ${card.blockedOn.kind}: ${card.blockedOn.text}`;
  }
  return base;
}

/** Archive records keep env for revive. The board must not hold those secrets. */
function boardArchivedSession(record: Session): Session {
  const sanitized: Session = { ...record };
  delete sanitized.env;
  delete sanitized.previewSource;
  return sanitized;
}

export function createCoordination(deps: CoordinationDeps): Coordination {
  let childUpdates: ChildUpdateNotifier | undefined;
  const events: TreeEventLogApi = (deps.createEvents ?? ((d) => new TreeEventLog(d)))({
    sessionDir: (id) => deps.store.sessionDir(id),
    now: deps.now,
    // Every append (local emit, remote child event, result mail) reaches the child update notifier.
    onAppend: (rootId, event) => { void childUpdates?.observe(rootId, event); },
  });

  const exitedSessions = new Set<string>();

  function onSessionStart(sessionId: string): void {
    exitedSessions.delete(sessionId);
  }

  async function emit(session: Session, kind: TreeEventKind, summary: string, ref?: string): Promise<void> {
    // exit and removed each fire once per incarnation. onSessionStart clears the slot.
    if (kind === 'exit' || kind === 'removed') {
      if (exitedSessions.has(session.id)) return;
      exitedSessions.add(session.id);
    }
    try {
      const rootId = kind === 'plan' ? session.id : rootOf(session);
      const event: TreeEventInput = {
        sessionId: session.id,
        sessionName: session.name,
        kind,
        summary,
        ...(ref !== undefined ? { ref } : {}),
      };
      if (kind !== 'plan' && session.parentBridgeId && session.parentBridgeId !== session.bridgeId) {
        deps.remoteEvent?.(session, event);
      } else await events.append(rootId, event);
    } catch (error) {
      console.warn(
        '[Coordination] Failed to emit tree event:',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      deps.onBoardChanged?.(kind === 'plan' ? session.id : rootOf(session));
    }
  }

  const plan: PlanStore = (deps.createPlan ?? ((d) => new PlanStore(d)))({
    loadSession: (id) => deps.store.loadSession(id),
    saveSession: (session) => deps.store.saveSession(session),
    publishSession: (session) => deps.publishSession(session),
    emit: (parent, summary) => emit(parent, 'plan', summary),
    withSession: deps.withSessionWrite,
    now: deps.now,
  });

  function routingDeps(): EscalateOrphanedParentItemsDeps | undefined {
    if (!deps.attention.listRouted || !deps.attention.setRoute) return undefined;
    return {
      listSessions: () => deps.store.listSessions(),
      remoteParentRunning: deps.remoteParentRunning,
      isParentRunning: deps.parentAlive,
      attention: {
        listRouted: (id) => deps.attention.listRouted!(id),
        setRoute: (id, eventId, fields, expectRoute) => deps.attention.setRoute!(id, eventId, fields, expectRoute),
      },
      now: deps.now,
      onEscalated: deps.onAttentionEscalated,
    };
  }

  async function escalateExitingParent(sessionId: string): Promise<void> {
    const routing = routingDeps();
    if (!routing) return;
    await escalateParentChildren(sessionId, routing);
  }

  const failures: ManagerFailures = new Map();

  async function escalateOrphanedParentItems(options?: { remote?: boolean }): Promise<Array<{ sessionId: string; item: AttentionItem }>> {
    const routing = routingDeps();
    if (!routing) return [];
    try {
      return await sweepOrphanedParentItems({ ...routing, failures }, options);
    } catch (error) {
      console.warn(
        '[Coordination] Failed to escalate orphaned parent-routed attention:',
        error instanceof Error ? error.message : String(error),
      );
      return [];
    }
  }

  async function onSessionExit(sessionId: string, snapshot?: Session): Promise<void> {
    if (exitedSessions.has(sessionId)) return;
    try {
      // A caller-supplied snapshot is authoritative. loadSession after remove/archive
      // returns null, which used to skip escalateParentChildren entirely.
      const session = snapshot !== undefined ? snapshot : await deps.store.loadSession(sessionId);
      const terminal = !!session && (session.status === 'completed' || session.status === 'error');
      if (terminal && session) {
        await emit(session, 'exit', `exited: ${session.status}`);
      }
      // Running snapshot: stop/remove is ending the session before its status
      // write is visible. Null load: the record was deleted before this ran.
      // A live non-terminal session with no snapshot is not an exit.
      if (terminal || snapshot !== undefined || !session) {
        await escalateExitingParent(sessionId);
      }
      // Remove/archive passes the pre-delete snapshot. A child that has not
      // already exited (terminal status, or an exit already emitted) gets one
      // `removed` event. Stop passes a completed snapshot and stays an exit.
      if (session && snapshot !== undefined && !terminal && session.parentSessionId) {
        await emit(session, 'removed', 'removed');
        // A started plan item was bound to this child. Put it back on the list.
        try {
          if (session.parentBridgeId && session.parentBridgeId !== session.bridgeId) {
            await deps.remotePlanLifecycle?.(session, 'release');
          } else await plan.releaseForChild(session.parentSessionId, session.id);
        } catch (error) {
          console.warn(
            '[Coordination] Failed to release plan item for removed child:',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    } catch (error) {
      console.warn(
        '[Coordination] Failed to load session on exit:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const cards: CardStoreApi = (deps.createCards ?? ((d) => new CardStore(d)))({
    loadSession: (id) => deps.store.loadSession(id),
    saveSession: (session) => deps.store.saveSession(session),
    withSession: deps.withSessionWrite,
    now: deps.now,
    onChange: async (saved, previous) => {
      deps.onBoardChanged?.(rootOf(saved));
      try {
        deps.publishSession(saved);
      } catch (error) {
        console.warn(
          '[Coordination] Failed to publish session update:',
          error instanceof Error ? error.message : String(error),
        );
      }
      if (saved.card && statusChanged(saved.card, previous)) {
        await emit(saved, 'status', formatStatusSummary(saved.card));
      }
      // A child card that becomes done completes the parent's started plan item.
      // 'failed' stays 'started' — the manager decides. A plan failure must not
      // undo the card write.
      if (saved.card?.state === 'done' && previous?.state !== 'done' && saved.parentSessionId) {
        try {
          if (saved.parentBridgeId && saved.parentBridgeId !== saved.bridgeId) {
            await deps.remotePlanLifecycle?.(saved, 'complete');
          } else await plan.completeForChild(saved.parentSessionId, saved.id);
        } catch (error) {
          console.warn(
            '[Coordination] Failed to complete plan item for child:',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    },
  });

  const board: BoardServiceApi = (deps.createBoard ?? ((d) => new BoardService(d)))({
    ...(deps.store.listArchived
      ? {
          listArchived: async () => {
            const records = await deps.store.listArchived!();
            return records.map(boardArchivedSession);
          },
        }
      : {}),
    loadSession: (id) => deps.store.loadSession(id),
    listSessions: () => deps.store.listSessions(),
    remoteChildren: deps.remoteChildren,
    attention: async (id) => {
      const page = await deps.attention.list(id);
      return { activity: page.activity, openCount: page.waitingCount ?? page.openCount };
    },
    prStatus: (url) => deps.prStatus(url),
    unreadMail: (id) => deps.mail.unreadCount(id),
    events,
    now: deps.now,
  });

  if (deps.mailParent) {
    const mailParent = deps.mailParent;
    const cursorFile = (id: string) => join(deps.store.sessionDir(id), CHILD_UPDATES_FILE);
    childUpdates = new ChildUpdateNotifier({
      events,
      loadSession: (id) => deps.store.loadSession(id),
      card: (id) => board.card(id),
      remoteChildren: deps.remoteChildren,
      parentAlive: deps.parentAlive,
      send: mailParent,
      async loadCursor(id) {
        let content: string;
        try { content = await readFile(cursorFile(id), 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error; // A transient read failure must not reset the position.
        }
        const seq = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
        try {
          const { cursor, quiet } = JSON.parse(content) as { cursor?: unknown; quiet?: unknown };
          return seq(cursor) ? { cursor, ...(seq(quiet) ? { quiet } : {}) } : null;
        } catch { return null; }
      },
      async saveCursor(id, position) {
        const file = cursorFile(id);
        await mkdir(deps.store.sessionDir(id), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.${position.cursor}.tmp`;
        await writeFile(tmp, JSON.stringify(position), { mode: 0o600 });
        await rename(tmp, file);
      },
      now: deps.now,
      schedule: deps.schedule,
      cancel: deps.cancel,
    });
  }

  // Children's changes now reach the parent as their own mail (ChildUpdateNotifier),
  // so mail nudges no longer piggyback a board digest.
  const digest: DigestProvider = { digestFor: async () => null };

  const mailSink: MailEventSink = {
    async onAccepted(message: MailMessage, recipient: Session): Promise<void> {
      try {
        if (message.type !== 'result') return;
        const sender = await deps.store.loadSession(message.from) ?? await deps.remoteResultSender?.(message.from, recipient);
        if (!sender || rootOf(sender) !== recipient.id || (sender.parentBridgeId ?? sender.bridgeId) !== recipient.bridgeId) return;
        const firstLine = (message.body.split(/\r?\n/, 1)[0] ?? '').slice(0, 200);
        if (sender.bridgeId === recipient.bridgeId) await emit(sender, 'result', firstLine);
        else {
          await events.append(recipient.id, {sessionId: sender.id, sessionName: sender.name, kind: 'result', summary: firstLine, deliveryId: message.id});
          deps.onBoardChanged?.(recipient.id);
        }
      } catch (error) {
        console.warn(
          '[Coordination] Failed to handle accepted mail event:',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };

  return {
    cards,
    events,
    board,
    plan,
    digest,
    mailSink,
    withSession: deps.withSessionWrite,
    prStatus: (url) => deps.prStatus(url),
    prStatusFresh: async (url, signal) => {
      if (deps.prStatusFresh) return deps.prStatusFresh(url, signal);
      const status = await deps.prStatus(url);
      return status ? { status, fresh: true } : null;
    },
    emit,
    onSessionExit,
    onSessionStart,
    escalateOrphanedParentItems,
    managerReached: child => { failures.delete(managerKey(child)); },
    ...(childUpdates ? { childUpdates } : {}),
  };
}
