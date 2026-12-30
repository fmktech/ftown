import { isDashboardEventChannel } from './security/ledger/channels.js';
import { RecentSessionEvents } from './recent-session-events.js';
import { PREVIEW_MAX_INPUTS } from './session-preview-source.js';
import { applyRemoteChildPlan, CHILD_PLAN_PATH } from './remote-child-plan.js';
import { runProjectBoardCommand, type BoardCommandDeps } from './project-board-commands.js';
import { ProjectBoardChanged } from './project-board-store.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import type { TicketNotificationInbox } from './ticket-notifications.js';
import { TICKET_NOTIFICATION_WIRE, TICKET_NOTIFICATION_INBOX } from './ticket-notification-protocol.js';
import { boardCommandForPath, PROJECT_DIRECTORY, PROJECT_MOVE, type ProjectDirectoryEntry } from './project-directory-protocol.js';
import { localSyncSchema, SKILLS_SYNC_PATH } from './skill-sync-protocol.js';
import type { SkillSync } from './skill-sync.js';
import { INSTRUCTIONS_LOCAL, INSTRUCTIONS_SYNC, INSTRUCTIONS_WIRE } from './instructions-protocol.js';
import { mergeGlobal, readRevision } from './instructions.js';
import { SKILLS_CHANGE_PATH, SKILLS_PATH } from './skills-protocol.js';
import { skillsRequest, type SkillService } from './skill-inventory.js';
import { skillChangeRequest, type SkillSharing } from './skill-sharing.js';
import { peerResources, type HostResources } from './host-resources.js';
import { sessionBlocksTicket } from './project-board-store.js';
import { TransferJournal } from './folder-transfer-journal.js';
import { FolderTransfers, transferError } from './folder-transfer.js';
import { TRANSFER_LOCAL, TRANSFER_WIRE } from './folder-transfer-protocol.js';
import { ParentLookupError, sessionRequestPrincipal } from './session-parent.js';
import type { WorkspaceBrowserAccess } from './workspace/browser-access.js';
import type { WorkspaceRendezvous } from './workspace/rendezvous.js';
import type { BrowserAccess } from './browser-access.js';
import { createServer, ServerResponse as HttpServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ApplicationJson, BridgeSecurityInfo, EnrollmentPacket, DashboardEventPosition, InboundTransportContext, LocalEventPage, SecureEnvelope, VerifiedApplication } from './security/protocol.js';
import { BridgeSecurityService, applicationJson, type LedgerStatus } from './security/bridge/security.js';
import { parseSecureEnvelope } from './security/crypto.js';
import { PEER_BROWSER_PACKET, PEER_FORWARD_PATH, PEER_RENDEZVOUS_PATH, peerRouteChannel } from './protocol/peer-routing.js';
import type { PeerForwarder } from './peer-forward.js';
import type { PortForwarder } from './port-forward.js';
import { PORT_FORWARD_LOCAL, PORT_FORWARD_WIRE } from './port-forward-protocol.js';
import { executeSecurePacket } from './security/bridge/execute.js';
import type { SecureExecutionObserver } from './security/bridge/execution-observer.js';
import { observeHttpDelivery, scopedUpdateObserver } from './update-effects.js';
import { nativeWake } from './security/bridge/native-wake.js';
import { boundedMatchIndexes, GrepBusyError } from './bounded-regex.js';

import type { Server, IncomingMessage, ServerResponse } from 'node:http';

import type { SessionStore } from './session-store.js';
import type { MailStore } from './mail-store.js';
import type { PushNotice } from './push-notifier.js';
import { AttentionStore, AttentionError, type SubagentIdleSignal } from './attention-store.js';
import { progressHookActivity, sanitizeAttentionText, sanitizeProgressHook, type AttentionItem } from './attention-events.js';
import { parseAttentionPrompt } from './attention-prompt.js';
import { ATTENTION_ITEM_WAIT_MAX_SECONDS, type AttentionPrompt, type AttentionReader } from './attention-prompt-protocol.js';
import type { Session } from './types.js';
import { MailDeliveryService, parseMailInput, sanitizeMessageText, parseNativeWakeRegistration, NativeWakeRegistrationError, type AcceptMailResult } from './mail-delivery.js';
import type { ProcessRunner } from './claude-runner.js';
import type { CentrifugoClient } from './centrifugo-client.js';
import type { TerminalManager } from './terminal-manager.js';
import { AUTOMATION_REMOVED_CODE, AUTOMATION_REMOVED_MESSAGE, isRetiredAutomationSession } from './retired-automation.js';
import { SessionController } from './session-controller.js';
import {
  registerSessionConversation,
  resolveSessionIdByConversation,
  resolveSessionIdFromHookPayload,
} from './session-registry.js';
import {
  canResumeStoredSession,
  createFtownSession,
  deriveRelaunchCommand,
  InvalidShellTypeError,
  InvalidEffortError,
  parseCreateSessionBody,
  PlanItemError,
  ProviderAuthMissingError,
  AccountSelectionError,
  WorkingDirMissingError,
  type CreateFtownSessionDeps,
} from './create-ftown-session.js';
import { removeFtownSession } from './remove-ftown-session.js';
import { collectSessionUsage } from './usage-collector.js';
import { misfitSessions, peerSessionTree } from './peer-session-cache.js';
import { fitSessions } from './session-fit.js';
import { toWireSession } from './session-wire.js';
import { normalizeShellType, type ShellType } from './harness-registry.js';
import { CardValidationError, type CardPatch } from './coordination/contract.js';
import {
  PARENT_UNAVAILABLE_NOTE,
  RouteError,
  WorktreeError,
  type AttentionRoute,
  type RouteContext,
  type RouteModule,
} from './coordination/contract-b.js';
import {
  decideRoute,
  ANSWER_ALREADY_RECEIVED,
  answerMailKey,
  queueAttentionAnswer,
  formatParentQuestionMail,
  markArchivedWorktreeRetained,
  type ManagerAnswer,
} from './coordination/attention-routing.js';
import { handleBriefRoutes } from './coordination/routes-brief.js';
import { idleWorkRef } from './coordination/child-updates.js';
import { TEAM_EVENT_PATH, teamEvent } from './coordination/peer-team.js';
import { boardManagerId } from './coordination/board.js';
import { createPlanRoutes } from './coordination/routes-plan.js';
import { createWorktreeRoutes } from './coordination/routes-worktrees.js';
import { createCoordination, type Coordination } from './coordination/wiring.js';
import { GitWorktrees } from './worktrees.js';
import { PeerTargetError, type PeerControl } from './peer-control.js';
import { parseProcessRequest, type ProcessReply, type RestartOptions } from './bridge-restart.js';
import type { PeerOutbox } from './peer-outbox.js';
import { MAX_LINK_SDP_CHARS, type PeerLinks } from './peer-link.js';

export interface HookPayload {
  ftown_session_id: string;
  hook_event_name: string;
  [key: string]: unknown;
}

export interface HookEvent {
  sessionId: string;
  eventName: string;
  data: Record<string, unknown>;
  /** How the session id was attributed; 'workspace' is an untrusted directory fallback. */
  source?: string;
  /** This Stop stands for a turn that ended on an API error. */
  turnFailed?: boolean;
}

interface HookServerEvents {
  event: [HookEvent];
  /** An agent's turn ended on an API error. `error` is the harness's name for it, `message` the text it showed. */
  turnFailed: [{ sessionId: string; error: string; message: string }];
}

interface ApiError {
  error: string;
}

/** A sealed answer of the API; the command line and other computers get no larger one. */
const MAX_SEALED_ANSWER_BYTES = 300_000;

/** The list with everything that stands beside the sessions, in shorter words when it would be too large. */
function sessionListResponse(res: ServerResponse, sessions: Partial<Session>[], beside: object = {}): void {
  const room = MAX_SEALED_ANSWER_BYTES - Buffer.byteLength(JSON.stringify({ ...beside, shortened: true, sessions: [] }));
  let list: ReturnType<typeof fitSessions>;
  try { list = fitSessions(sessions, room); } catch (error) {
    console.error('[Bridge]', (error as Error).message);
    jsonResponse(res, 413, { error: (error as Error).message, code: 'response_too_large' });
    return;
  }
  jsonResponse(res, 200, { sessions: list.sessions, ...(list.shortened && { shortened: true }), ...beside });
}

function jsonResponse(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/** For the answer of a request that runs in this process: whether the outer transport brought it to the client. */
const answerReceipts = new WeakMap<object, Promise<boolean>>();
/** Taken before the answer is written: the client can go away at any time. */
function answerReceipt(res: ServerResponse): Promise<boolean> | undefined {
  return answerReceipts.get(res) ?? (res instanceof HttpServerResponse ? new Promise(resolve => {
    if (res.destroyed) resolve(false);
    res.once('finish', () => resolve(res.statusCode < 400));
    res.once('close', () => resolve(false));
  }) : undefined);
}

class BadRequestError extends Error {}

/** PLAN_ROUTES paths: /api/sessions/:id/plan and /api/sessions/:id/plan/:itemId. */
function isPlanRoutePath(path: string): boolean {
  return /^\/api\/sessions\/[^/]+\/plan(?:\/[^/]+)?$/.test(path);
}

/**
 * A blocked provider create/revive (mapped flavor with no machine token anywhere)
 * is a client-fixable 422, not a 500. The body carries the provider, the
 * KEY-bearing error message, and the `ftown env set` fix — NEVER a token value.
 */
export function providerAuthMissingResponse(
  err: ProviderAuthMissingError,
): { status: 422; body: { error: string; provider: string; fix: string } } {
  return {
    status: 422,
    body: { error: err.message, provider: err.provider, fix: err.fix },
  };
}

export function workingDirMissingResponse(
  err: WorkingDirMissingError,
): { status: 422; body: { error: string; code: string; workingDir: string; canCreate: boolean } } {
  return {
    status: 422,
    body: {
      error: err.message,
      code: err.code,
      workingDir: err.workingDir,
      canCreate: true,
    },
  };
}

export function archivedSessionWasResumed(
  session: Pick<
    Session,
    | 'shellType'
    | 'claudeSessionId'
    | 'piSessionId'
    | 'cursorSessionId'
    | 'codexSessionId'
    | 'opencodeSessionId'
    | 'museSessionId'
    | 'grokSessionId'
    | 'antigravitySessionId'
  >,
  isCustomCommand: boolean,
): boolean {
  return !isCustomCommand && canResumeStoredSession(session);
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BadRequestError('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

async function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req);
  if (!body) return {};
  try { return JSON.parse(body) as Record<string, unknown>; }
  catch { throw new BadRequestError('Invalid JSON body'); }
}

/** What `ftown stop` and `ftown restart` control through the local token. */
export interface BridgeLifecycle {
  version: string;
  ready(): boolean;
  stop(): boolean;
  restart(options: RestartOptions): Promise<ProcessReply>;
}

/** The longest wait for the state of a pull request. A request through another computer ends after 40 s. */
const CARD_WAIT_MS = 37_000;

function constantTimeEq(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isLoopbackHost(hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return false;
  const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/.exec(hostHeader);
  return !!match && (!match[2] || Number(match[2]) === expectedPort);
}

function extractBearer(req: IncomingMessage): string | null {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const header = req.headers['x-bridge-token'];
  if (typeof header === 'string' && header) return header.trim();
  return null;
}

const MAX_MESSAGE_LENGTH = 2000;
function getQueryInt(url: URL, name: string, defaultValue: number): number {
  const val = url.searchParams.get(name);
  if (!val) return defaultValue;
  const parsed = parseInt(val, 10);
  return Number.isNaN(parsed) ? defaultValue : Math.max(0, parsed);
}

/** LAN and the delay before forwarding take up to 4 s each, setting up a tunnel up to 5 s more. */
const MANAGER_CONNECT_MS = 15_000;
/** Read by other bridges, older ones included: do not change the text. */
const RESTORING = 'Sessions are still being restored';
/** Longest time after a restart in which a manager check is told that sessions are still being restored. */
const RESTORE_MAX_MS = 120_000;

export class LocalApiServer extends EventEmitter<HookServerEvents> {
  private server: Server | null = null;
  private browserAccess: BrowserAccess | null = null;
  private store: SessionStore | null = null;
  private runner: ProcessRunner | null = null;
  private centrifugo: CentrifugoClient | null = null;
  private terminalManager: TerminalManager | null = null;
  private sessionDeps: CreateFtownSessionDeps | null = null;
  private mail: MailDeliveryService = new MailDeliveryService();
  private attention: AttentionStore | null = null;
  private userId: string = '';
  private authToken: string = '';
  private workspaceBrowserAccess?: WorkspaceBrowserAccess;
  private security: BridgeSecurityService | null = null;
  private securityInfo: BridgeSecurityInfo | null = null;
  private secureCommand: ((message: VerifiedApplication) => Promise<ApplicationJson>) | null = null;
  private secureObserver?: SecureExecutionObserver;
  private saidMisfits = '';
  private localEventSequence = 0;
  private localEvents: LocalEventPage['events'] = [];
  private readonly recentSessionEvents = new RecentSessionEvents();
  private localEventBytes = 0;
  private readonly localEventWaiters = new Set<() => void>();

  private ticketInbox?: TicketNotificationInbox;
  setTicketInbox(inbox: TicketNotificationInbox): void { this.ticketInbox = inbox; }

  private boardCommands?: BoardCommandDeps & { ready(): boolean; deliverProject(id: string): Promise<void> };
  setBoardCommands(commands: NonNullable<LocalApiServer['boardCommands']>): void { this.boardCommands = commands; }

  private localProjects?: () => readonly ProjectDirectoryEntry[];

  setLocalProjects(list: () => readonly ProjectDirectoryEntry[]): void {
    this.localProjects = list;
  }

  private peerOutbox?: Pick<PeerOutbox, 'sendMail'>;
  /** Durable delivery of session mail to other bridges. */
  setPeerOutbox(outbox: Pick<PeerOutbox, 'sendMail'>): void { this.peerOutbox = outbox; }

  private peerControl: PeerControl | null = null;
  /** Cross-bridge control: forwards the local CLI's requests to other bridges of this account. */
  private skills?: SkillService & { sharing: Pick<SkillSharing, 'request'> };
  private hostResources?: () => Promise<HostResources>;
  private rememberedPeerSessions?: () => Promise<unknown[]>;
  private peerLinks: PeerLinks | null = null;
  private rendezvous?: WorkspaceRendezvous;
  private transfers: FolderTransfers | null = null;
  private peerForwarder?: Pick<PeerForwarder, 'handle'>;
  private portForwarder?: Pick<PortForwarder, 'local' | 'handle'>;

  setPeerControl(peers: PeerControl, links?: PeerLinks, transferStateDir?: string, remembered?: () => Promise<unknown[]>, hostResources?: () => Promise<HostResources>, skills?: SkillService & { sharing: Pick<SkillSharing, 'request'> }): void {
    this.skills = skills;
    this.hostResources = hostResources;
    this.rememberedPeerSessions = remembered;
    this.peerControl = peers;
    this.peerLinks = links ?? null;
    this.transfers = new FolderTransfers(peers, transferStateDir ? new TransferJournal(transferStateDir) : undefined);
    links?.setBinaryHandler((endpoint, channel, frame) => this.transfers?.binary(endpoint, channel, frame));
  }

  async closeTransfers(): Promise<void> { await this.transfers?.close(); }

  setWorkspaceRendezvous(rendezvous: WorkspaceRendezvous): void { this.rendezvous = rendezvous; }

  /** Answers tunnel setup from other bridges; the security service admits it only on a pinned bridge link of its own. */
  setPeerForwarder(forwarder: Pick<PeerForwarder, 'handle'>): void { this.peerForwarder = forwarder; }

  /** Serves `ftown forward` of this computer, and open requests of other bridges. */
  setPortForwarder(forwarder: Pick<PortForwarder, 'local' | 'handle'>): void { this.portForwarder = forwarder; }

  private skillSync?: Pick<SkillSync, 'serve' | 'now' | 'compare'>;
  setSkillSync(sync: Pick<SkillSync, 'serve' | 'now' | 'compare'>): void { this.skillSync = sync; }

  private instructionTimer?: NodeJS.Timeout;

  startInstructionSync(ownBridgeId: string): void {
    if (this.instructionTimer) return;
    let running = false;
    const tick = async () => {
      if (running || !this.peerControl) return;
      running = true;
      try {
        const peers = await this.peerControl.list();
        // One initiator per pair avoids simultaneous offers. Either side can supply the winning file.
        await Promise.allSettled(peers.filter(peer => ownBridgeId < peer.bridgeId).map(peer => this.syncInstructions(peer.bridgeId, true)));
      } finally { running = false; }
    };
    this.instructionTimer = setInterval(() => { void tick().catch(() => undefined); }, 30_000);
    this.instructionTimer.unref();
  }

  private async syncInstructions(target: string, periodic = false) {
    const peers = this.peerControl;
    if (!peers || !await peers.connectDirect(target, periodic ? 'timer' : 'user')) throw new Error('Direct bridge link unavailable');
    const done = periodic ? peers.periodicTurn(target, 'instructions') : () => {};
    if (!done) throw new Error('Not due over this forwarded link');
    const result = await peers.directHttp(target, INSTRUCTIONS_SYNC, readRevision('global'));
    if (result.status !== 200) return result;
    const body = mergeGlobal(result.body);
    done();
    return { status: 200, body };
  }

  private async dispatchInstructions(message: VerifiedApplication, path: string): Promise<ApplicationJson> {
    const wire = path !== INSTRUCTIONS_LOCAL;
    const { endpoint } = message.principal;
    if (wire ? endpoint.kind !== 'bridge' || !this.security!.peerBridges().some(peer => peer.endpoint.id === endpoint.id)
      : endpoint.kind !== 'local-cli') return { status: 403, body: { error: 'permission_denied' } };
    await this.security!.revalidate(message.principal);
    const body = (message.application.data as { body?: { scope?: unknown; bridge?: unknown; action?: unknown } } | null)?.body;
    try {
      if (path === INSTRUCTIONS_SYNC) return { status: 200, body: mergeGlobal(body) };
      if (body?.scope !== 'global' && body?.scope !== 'bridge') return { status: 400, body: { error: 'Invalid scope' } };
      if (wire) return { status: 200, body: readRevision(body.scope) };
      if (typeof body.bridge !== 'string') return { status: 400, body: { error: 'Missing peer' } };
      if (body.action === 'sync') {
        if (body.scope !== 'global') throw new Error('Only global instructions are shared');
        return await this.syncInstructions(body.bridge);
      }
      if (!await this.peerControl?.connectDirect(body.bridge, 'user')) return { status: 503, body: { error: 'Direct bridge link unavailable' } };
      return await this.peerControl!.directHttp(body.bridge, INSTRUCTIONS_WIRE, { scope: body.scope });
    } catch (error) { return { status: 400, body: { error: error instanceof Error ? error.message : 'Instruction request failed' } }; }
  }

  /** Paired bridges exchange versions and files here; the command line of this computer asks for a round or a comparison. */
  private async dispatchSkillSync(message: VerifiedApplication): Promise<ApplicationJson> {
    const { principal } = message;
    const peer = principal.endpoint.kind === 'bridge' ? this.security!.peerBridges().find(item => item.endpoint.id === principal.endpoint.id) : undefined;
    if (!peer && principal.endpoint.kind !== 'local-cli') return { status: 403, body: { error: 'permission_denied' } };
    await this.security!.policy.revalidate(principal, 'control');
    if (!this.skillSync) return { status: 503, body: { error: 'Skills are not synced here' } };
    const body = (message.application.data as { body?: unknown } | null)?.body;
    let answer: { status: number; body: ApplicationJson };
    try {
      let result: unknown;
      if (peer) result = await this.skillSync.serve(peer.bridgeId, body);
      else {
        const request = localSyncSchema.safeParse(body);
        if (!request.success) throw new Error('Invalid skills request');
        result = request.data.action === 'now' ? await this.skillSync.now() : await this.skillSync.compare(request.data.name, request.data.with);
      }
      answer = { status: 200, body: applicationJson(result) };
    } catch (error) { answer = { status: 400, body: { error: error instanceof Error ? error.message : 'Skills could not be synced' } }; }
    // The files must not leave after the computer lost its permission meanwhile.
    await this.security!.policy.revalidate(principal, 'control');
    return answer;
  }

  private async dispatchTransfer(message: VerifiedApplication, path: string): Promise<ApplicationJson> {
    const { endpoint } = message.principal;
    const wire = path === TRANSFER_WIRE;
    if (wire
      ? endpoint.kind !== 'bridge' || !this.security!.peerBridges().some(peer => peer.endpoint.id === endpoint.id)
      : endpoint.kind !== 'local-cli') {
      return { status: 403, body: { error: 'permission_denied' } };
    }
    if (!this.transfers) return { status: 503, body: { error: 'Paired bridge transfers unavailable' } };
    await this.security!.revalidate(message.principal);
    const body = (message.application.data as { body?: ApplicationJson } | null)?.body;
    try {
      const result = wire ? await this.transfers.wire(endpoint.id, body, message.envelope.channel) : await this.transfers.local(body);
      return { status: 200, body: applicationJson(result) };
    } catch (error) {
      return { status: 400, body: { error: transferError(error) } };
    }
  }

  private async dispatchPortForward(message: VerifiedApplication, path: string): Promise<ApplicationJson> {
    const { endpoint } = message.principal;
    const wire = path === PORT_FORWARD_WIRE;
    if (wire
      ? endpoint.kind !== 'bridge' || !this.security!.peerBridges().some(peer => peer.endpoint.id === endpoint.id)
      : endpoint.kind !== 'local-cli') {
      return { status: 403, body: { error: 'permission_denied' } };
    }
    if (!this.portForwarder) return { status: 503, body: { error: 'Port forwarding is starting' } };
    await this.security!.revalidate(message.principal);
    const body = (message.application.data as { body?: ApplicationJson } | null)?.body;
    if (!wire) {
      const reply = await this.portForwarder.local(body);
      return { status: reply.status, body: applicationJson(reply.body) };
    }
    // The stream is bound to the link this request arrived on: its inbound channel.
    const { status } = await this.portForwarder.handle(endpoint.id, message.envelope.channel, body);
    return { status, body: status === 200 ? { ok: true } : { error: 'port_forward_refused' } };
  }

  /** GET /api/peers and POST /api/peers/http, for the OS-local CLI only (a browser or a peer bridge never relays through this bridge). */
  private async dispatchPeers(message: VerifiedApplication, method: string, path: string): Promise<ApplicationJson> {
    const url = new URL(path, 'http://localhost');
    if (url.pathname === '/api/peers/link') return this.dispatchPeerLink(message, method);
    if (path === PEER_RENDEZVOUS_PATH && method === 'POST') {
      if (!this.rendezvous || !this.security || message.principal.endpoint.kind !== 'bridge')
        return { status: 403, body: { error: 'permission_denied' } };
      await this.security.revalidate(message.principal);
      const wire = (message.application.data as { body?: ApplicationJson } | null)?.body;
      const answer = await this.rendezvous.receiveIntroduction(message.principal.endpoint.id, wire);
      return answer ? { status: 200, body: applicationJson(answer) } : { status: 409, body: { error: 'signal_unavailable' } };
    }
    if (url.pathname === PEER_FORWARD_PATH) {
      if (method !== 'POST' || url.search || !this.peerForwarder || !this.security || message.principal.endpoint.kind !== 'bridge')
        return { status: 403, body: { error: 'permission_denied' } };
      await this.security.revalidate(message.principal);
      const body = (message.application.data as { body?: ApplicationJson } | null)?.body;
      // The tunnel leg is bound to the link this request arrived on: its inbound channel.
      const answer = await this.peerForwarder.handle(message.principal.endpoint.id, message.envelope.channel, body);
      return answer.status === 200 ? { status: 200, body: { ok: true } } : { status: answer.status, body: { error: 'forward_refused' } };
    }
    if (message.principal.endpoint.kind !== 'local-cli') return { status: 403, body: { error: 'permission_denied', code: 'permission_denied' } };
    if (!this.peerControl || !this.security) return { status: 503, body: { error: 'Cross-bridge control is starting', code: 'peers_starting' } };
    await this.security.revalidate(message.principal);
    try {
      if (url.pathname === '/api/peers/sessions' && method === 'GET') {
        return { status: 200, body: applicationJson({ sessions: await this.rememberedPeerSessions?.() ?? [] }) };
      }
      if (url.pathname === '/api/peers' && method === 'GET') {
        const control = this.peerControl;
        const peers = await control.list(url.searchParams.get('probe') === '1');
        if (url.searchParams.get('resources') === '1') {
          const [resources, reports] = await Promise.all([
            this.hostResources?.() ?? null,
            Promise.all(peers.map(async peer => ({ ...peer, resources: await peerResources(control, peer.bridgeId) }))),
          ]);
          await this.security.revalidate(message.principal);
          const approved = new Set((await control.list()).map(peer => peer.endpointId));
          return { status: 200, body: applicationJson({ bridgeId: this.security.bridgeId, resources, peers: reports.filter(peer => approved.has(peer.endpointId)) }) };
        }
        return { status: 200, body: applicationJson({ bridgeId: this.security.bridgeId, peers }) };
      }
      if (url.pathname === '/api/peers/http' && method === 'POST') {
        const input = (message.application.data as { body?: ApplicationJson } | null)?.body;
        const request = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
        const timeoutMs = request.timeoutMs === undefined ? undefined : request.timeoutMs;
        if (typeof request.bridge !== 'string' || typeof request.method !== 'string' || typeof request.path !== 'string'
          || (timeoutMs !== undefined && typeof timeoutMs !== 'number')) {
          return { status: 400, body: { error: 'Expected { bridge, method, path, body?, timeoutMs? }' } };
        }
        if (request.path.split('?')[0] === CHILD_PLAN_PATH) return { status: 403, body: { error: 'Bridge plan updates are internal' } };
        const inbox = request.method === 'POST' && /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/inbox$/.exec(request.path);
        if (inbox && this.peerOutbox) return await this.sendPeerMail(this.peerOutbox, request.bridge, inbox[1], request.body);
        return await this.peerControl.http(request.bridge, request.method, request.path, request.body, timeoutMs as number | undefined, 'user');
      }
    } catch (error) {
      if (error instanceof PeerTargetError) return { status: error.status, body: { error: error.message } };
      console.warn('[Peers] Cross-bridge request failed:', error instanceof Error ? error.message : String(error));
      return { status: 502, body: { error: 'Cross-bridge request failed', code: 'peer_failed', outcomeUnknown: method !== 'GET' } };
    }
    return { status: 404, body: { error: 'Not found' } };
  }

  /** 201: the peer stored the mail. 202: this bridge keeps it and retries. Otherwise the peer's own refusal. */
  private async sendPeerMail(outbox: Pick<PeerOutbox, 'sendMail'>, target: string, sessionId: string, body: ApplicationJson | undefined): Promise<ApplicationJson> {
    const parsed = parseMailInput(body && typeof body === 'object' && !Array.isArray(body) ? body : {});
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    const result = await outbox.sendMail(target, sessionId, parsed.mail);
    if (result.state === 'failed') return { status: result.status, body: { error: result.error } };
    return { status: result.state === 'delivered' ? 201 : 202, body: { id: result.id, delivery: result.state,
      ...(result.state === 'queued' ? { reason: result.reason } : {}), bridge: result.bridge } };
  }

  /** POST /api/peers/link: another bridge of this account offers a direct link. Only a ledger-listed peer bridge may ask. */
  private async dispatchPeerLink(message: VerifiedApplication, method: string): Promise<ApplicationJson> {
    const denied = { status: 403, body: { error: 'permission_denied', code: 'permission_denied' } };
    if (method !== 'POST' || message.principal.endpoint.kind !== 'bridge') return denied;
    if (!this.peerLinks || !this.security) return { status: 503, body: { error: 'Cross-bridge control is starting', code: 'peers_starting' } };
    await this.security.revalidate(message.principal);
    const peer = this.security.peerBridges().find(item => item.endpoint.id === message.principal.endpoint.id);
    if (!peer) return denied;
    const input = (message.application.data as { body?: ApplicationJson } | null)?.body;
    const offer = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (Object.keys(offer).some(key => key !== 'pairId' && key !== 'sdp') || typeof offer.pairId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(offer.pairId)
      || typeof offer.sdp !== 'string' || !offer.sdp || offer.sdp.length > MAX_LINK_SDP_CHARS) {
      return { status: 400, body: { error: 'Expected { pairId, sdp }' } };
    }
    try { return { status: 200, body: applicationJson(await this.peerLinks.accept(peer, offer.pairId, offer.sdp)) }; }
    catch { return { status: 503, body: { error: 'Direct link unavailable', code: 'link_unavailable' } }; }
  }

  setWorkspaceBrowserAccess(access?: WorkspaceBrowserAccess): void { this.workspaceBrowserAccess = access; }

  setSecurity(security: BridgeSecurityService, info: BridgeSecurityInfo,
    command: (message: VerifiedApplication) => Promise<ApplicationJson>, observer?: SecureExecutionObserver): void {
    this.security = security; this.securityInfo = info; this.secureCommand = command;
    this.secureObserver = observer;
  }
  /** GET /api/security/info: the static info, plus in account mode `ledger: { divergence, serverBehind, removedOnOtherHistory }` (CONTRACT §5: a computer
   *  holding a different account history is shown with a warning). */
  private securityInfoPayload(): BridgeSecurityInfo | (BridgeSecurityInfo & { ledger: Pick<LedgerStatus, 'divergence' | 'serverBehind' | 'removedOnOtherHistory'> }) {
    const info = this.securityInfo!;
    if (!this.security?.options.ledger) return info;
    const status = this.security.ledgerStatus();
    return { ...info, ledger: { divergence: status.divergence, serverBehind: status.serverBehind, removedOnOtherHistory: status.removedOnOtherHistory } };
  }
  recordPublication(channel: string, data: unknown): void {
    const item = { channel, data: applicationJson(data), cursor: ++this.localEventSequence };
    this.recentSessionEvents.add(item);
    this.localEvents.push(item); this.localEventBytes += Buffer.byteLength(JSON.stringify(item));
    while (this.localEvents.length > 1000 || this.localEventBytes > 2_000_000) {
      const removed = this.localEvents.shift(); if (!removed) break;
      this.localEventBytes -= Buffer.byteLength(JSON.stringify(removed));
    }
    for (const wake of this.localEventWaiters) wake();
  }

  /** Bounded replay for a local long poll or an authenticated dashboard event request. */
  private async readEventPage(after: number, waitMs: number, userId?: string): Promise<LocalEventPage> {
    if (after === this.localEventSequence) await new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); this.localEventWaiters.delete(wake); resolve(); };
      const timer = setTimeout(wake, waitMs); this.localEventWaiters.add(wake);
    });
    let reset = after > this.localEventSequence || after < (this.localEvents[0]?.cursor ?? this.localEventSequence + 1) - 1;
    const events: LocalEventPage['events'] = [];
    let bytes = 0;
    let cursor = reset ? 0 : after;
    // Leave room for the encrypted owner reply nested inside a gateway reply.
    const limit = userId ? 112_000 : 250_000;
    for (const event of this.localEvents) {
      if (event.cursor <= cursor) continue;
      if (userId && !isDashboardEventChannel(event.channel, userId)) { cursor = event.cursor; continue; }
      const size = Buffer.byteLength(JSON.stringify(event));
      if (size > limit) { cursor = event.cursor; reset = true; continue; }
      if (bytes + size > limit) break;
      events.push(event); bytes += size; cursor = event.cursor;
    }
    return { events, cursor: this.localEvents.length ? cursor : this.localEventSequence, reset };
  }

  dashboardEventPosition(): DashboardEventPosition {
    if (!this.security) throw new Error('Security is starting');
    return { cursor: this.localEventSequence, epoch: this.security.receiverEpoch };
  }

  async dashboardEvents(after: number, epoch: string | null): Promise<ApplicationJson> {
    const security = this.security;
    if (!security) throw new Error('Security is starting');
    if (epoch !== security.receiverEpoch) return { events: [], cursor: this.localEventSequence, reset: true, epoch: security.receiverEpoch };
    const page = await this.readEventPage(after, 4000, security.options.relayUserId);
    return applicationJson({ ...page, epoch });
  }

  /**
   * Runs one sealed packet from POST /api/security/envelope or /events. Shared by the HTTP route and the authenticated browser-device
   * session; only the session passes `authenticatedEndpointId`, which the workspace policy then requires to match the sender.
   */
  private async executeSecureRequest(security: BridgeSecurityService, kind: 'envelope' | 'events', body: unknown, options: {
    authenticatedEndpointId?: string; signal: AbortSignal;
    observe: (observer: SecureExecutionObserver | undefined, messageId: string) => (executionSucceeded: boolean) => void;
  }): Promise<SecureEnvelope> {
    if (Buffer.byteLength(JSON.stringify(body)) > 450000) throw new Error('Packet too large');
    const events = kind === 'events';
    const packet = body as unknown as SecureEnvelope | EnrollmentPacket;
    const updates = scopedUpdateObserver(this.secureObserver);
    let report!: (received: boolean) => void;
    const receipt = new Promise<boolean>(resolve => { report = resolve; });
    // The first report counts: an answer that failed before it was sealed is replaced by a refusal, which does arrive.
    const observer: SecureExecutionObserver = {
      admitted: message => updates?.admitted(message),
      sealed: (message, data) => updates?.sealed(message, data),
      delivered: id => { report(true); updates?.delivered(id); },
      failed: id => { report(false); updates?.failed(id); },
    };
    const envelope = packet.type === 'ftown_enrollment' ? packet.envelope : packet;
    const delivery = options.observe(observer, envelope?.messageId ?? '');
    const transport = events ? 'local-events' : 'local-http';
    const route: InboundTransportContext = { transport, channel: `${transport}:${security.bridgeId}`, bridgeId: security.bridgeId, pairId: null };
    if (options.authenticatedEndpointId !== undefined) route.authenticatedEndpointId = options.authenticatedEndpointId;
    let result: SecureEnvelope;
    try { result = await executeSecurePacket(security, packet, route, async message => {
      if (events && (message.application.route.kind !== 'http' || message.application.route.method !== 'GET'
        || !message.application.route.path.startsWith('/api/browser/events?'))) throw new Error('Invalid event route');
      return this.dispatchSecure(message, options.signal, receipt);
    }, undefined, observer); } catch (error) { delivery(false); throw error; }
    delivery(true);
    return result;
  }

  /** The browser-device session's equivalent of POST /api/security/{envelope,events}; same responses as the HTTP route. */
  async secureSessionRpc(kind: 'envelope' | 'events', body: unknown, authenticatedEndpointId: string, signal: AbortSignal): Promise<{ status: number; body: unknown }> {
    const security = this.security;
    if (!security || !this.securityInfo) return { status: 503, body: { error: 'security_setup_required', code: 'security_setup_required' } };
    const invalid = { status: 400, body: { error: 'invalid_envelope', code: 'invalid_envelope' } };
    if (typeof authenticatedEndpointId !== 'string' || !authenticatedEndpointId || signal.aborted) return invalid;
    let onAbort: (() => void) | undefined;
    // The inner events wait is not cancellable, so an aborted call answers at once and its eventual result is dropped.
    const aborted = new Promise<never>((_resolve, reject) => { onAbort = () => reject(new Error('Aborted')); signal.addEventListener('abort', onAbort, { once: true }); });
    aborted.catch(() => undefined);
    try {
      const running = this.executeSecureRequest(security, kind, body, { authenticatedEndpointId, signal,
        // The session writes the answer onto its own TLS stream; a request aborted meanwhile counts as undelivered.
        observe: (observer, messageId) => succeeded => {
          if (succeeded && !signal.aborted) observer?.delivered(messageId); else observer?.failed(messageId);
        } });
      running.catch(() => undefined);
      return { status: 200, body: await Promise.race([running, aborted]) };
    } catch {
      return invalid;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /** `receipt`: whether the answer reached the client, for a transport that can tell. */
  async dispatchSecure(message: VerifiedApplication, clientGone?: AbortSignal, receipt?: Promise<boolean>): Promise<ApplicationJson> {
    return sessionRequestPrincipal.run(message.principal, () => this.dispatchAuthorized(message, clientGone, receipt));
  }

  private async dispatchAuthorized(message: VerifiedApplication, clientGone?: AbortSignal, receipt?: Promise<boolean>): Promise<ApplicationJson> {
    if (!this.security) throw new Error('Security is starting');
    const route = message.application.route;
    if (route.kind === 'command') {
      if (!this.secureCommand) throw new Error('Commands are starting');
      return this.secureCommand(message);
    }
    if (route.kind !== 'http') throw new Error('Invalid application route');
    const routePath = route.path.split('?')[0];
    if (routePath === PEER_BROWSER_PACKET) {
      const gateway = message.principal.endpoint.kind === 'bridge' &&
        this.security.peerBridges().find(peer => peer.endpoint.id === message.principal.endpoint.id);
      if (!gateway || route.method !== 'POST') return { status: 403, body: { error: 'permission_denied' } };
      const body = (message.application.data as { body?: { packet?: unknown } } | null)?.body;
      const packet = parseSecureEnvelope(body?.packet);
      if (packet.purpose !== 'hello' && packet.purpose !== 'application') return { status: 400, body: { error: 'invalid_packet' } };
      const bridgeId = this.security.bridgeId;
      const context = { transport: 'peer-hop' as const, bridgeId, pairId: gateway.bridgeId, channel: peerRouteChannel(gateway.bridgeId, bridgeId) };
      const answer = await executeSecurePacket(this.security, packet, context, inner => this.dispatchSecure(inner), undefined, this.secureObserver?.inner);
      return { status: 200, body: applicationJson({ packet: answer }) };
    }
    if (routePath === '/api/team-questions') {
      const owner = message.principal.endpoint.kind === 'bridge'
        && this.security.peerBridges().find(peer => peer.endpoint.id === message.principal.endpoint.id)?.bridgeId;
      if (!owner) return { status: 403, body: {error: 'permission_denied'} };
      if (!this.store || !this.attention) return {status: 503, body: {error: 'Attention unavailable'}};
      const parentId = new URL(route.path, 'http://localhost').searchParams.get('parent');
      if (!parentId || !/^[A-Za-z0-9_-]{1,200}$/.test(parentId)) return {status: 400, body: {error: 'Invalid parent'}};
      await this.security.revalidate(message.principal);
      const children = (await this.store.listSessions()).filter(s => s.parentBridgeId === owner && s.parentSessionId === parentId);
      const items = await Promise.all(children.map(async child => (await this.attention!.listRouted(child.id))
        .filter(item => item.routedTo === parentId).map(event => ({sessionId: child.id, sessionName: child.name, bridgeId: child.bridgeId, event}))));
      return {status: 200, body: applicationJson({items: items.flat()})};
    }
    if (routePath === TEAM_EVENT_PATH) {
      const peer = message.principal.endpoint.kind === 'bridge'
        && this.security.peerBridges().find(row => row.endpoint.id === message.principal.endpoint.id);
      if (!peer) return { status: 403, body: { error: 'permission_denied' } };
      const parsed = teamEvent.safeParse((message.application.data as {body?: unknown} | null)?.body);
      if (!parsed.success) return { status: 400, body: { error: 'Invalid team event' } };
      const {manager, deliveryId, event} = parsed.data;
      const coordination = this.getCoordination();
      if (!this.store || !this.peerControl || !coordination) return {status: 503, body: {error: 'Coordination unavailable'}};
      const parent = await this.store.loadSession(manager);
      if (!parent || parent.bridgeId !== this.security.bridgeId) return {status: 410, body: {error: 'Manager retired'}};
      const response = await this.peerControl.http(peer.bridgeId, 'GET', '/api/sessions/' + event.sessionId, undefined, 6_000);
      let child = (response.body as {session?: Session} | null)?.session;
      if (response.status === 404) {
        const archived = await this.peerControl.http(peer.bridgeId, 'GET', '/api/archive?sessionId=' + event.sessionId, undefined, 6_000);
        if (archived.status !== 200) return {status: 503, body: {error: 'Child archive unavailable'}};
        child = (archived.body as {archived?: Session[]} | null)?.archived?.filter(row => row.id === event.sessionId).at(-1);
      } else if (response.status !== 200) return {status: 503, body: {error: 'Child unavailable'}};
      if (child?.id !== event.sessionId || child.bridgeId !== peer.bridgeId
        || child.parentSessionId !== manager || child.parentBridgeId !== parent.bridgeId) return {status: 410, body: {error: 'Relationship changed'}};
      await this.security.revalidate(message.principal);
      await coordination.events.append(manager, {...event, sessionName: child.name, deliveryId});
      this.onTeamChanged?.(manager);
      return {status: 200, body: {ok: true}};
    }
    if (routePath === CHILD_PLAN_PATH) {
      await this.security.revalidate(message.principal);
      const peer = message.principal.endpoint.kind === 'bridge'
        && this.security.peerBridges().find(peer => peer.endpoint.id === message.principal.endpoint.id);
      if (!peer) return { status: 403, body: { error: 'permission_denied' } };
      const plans = this.getCoordination()?.plan;
      if (!plans || !this.peerControl) return { status: 503, body: { error: 'Plan tracking unavailable' } };
      const data = message.application.data as { body?: unknown } | null;
      try {
        return { status: 200, body: applicationJson(await applyRemoteChildPlan(this.peerControl, plans, this.security.bridgeId,
          peer.bridgeId, data?.body, () => this.security!.revalidate(message.principal))) };
      } catch (error) {
        if (error instanceof BridgeSecurityError) throw error;
        return { status: 400, body: { error: 'Invalid child plan operation' } };
      }
    }
    const boardCommand = boardCommandForPath(route.path);
    if (route.method === 'POST' && boardCommand) {
      const endpoint = message.principal.endpoint;
      if (endpoint.kind !== 'local-cli' && endpoint.kind !== 'bridge') return { status: 403, body: { error: 'permission_denied' } };
      if (!this.boardCommands?.ready()) return { status: 503, body: { error: 'Project boards unavailable' } };
      const body = (message.application.data as { body?: ApplicationJson } | null)?.body ?? {};
      if (typeof body !== 'object' || Array.isArray(body) || 'bridgeId' in body) return { status: 400, body: { error: 'Invalid project board payload' } };
      try {
        const data = await runProjectBoardCommand(this.boardCommands, boardCommand, { ...body, bridgeId: this.security.bridgeId }, message.principal);
        if ((boardCommand === 'mutate_project_board' || boardCommand === 'get_project_board' || boardCommand === 'mutate_project_discussion') && body.action !== 'move_project' && typeof body.projectId === 'string') {
          void this.boardCommands.deliverProject(body.projectId);
        }
        return { status: 200, body: applicationJson(data) };
      } catch (error) {
        if (error instanceof BridgeSecurityError) throw error;
        if (error instanceof ProjectBoardChanged) return { status: 409, body: { error: error.message, code: 'project_board_changed' } };
        return { status: 400, body: { error: error instanceof Error ? error.message : 'Invalid project board request' } };
      }
    }
    if (routePath === TICKET_NOTIFICATION_INBOX || routePath === TICKET_NOTIFICATION_WIRE) {
      await this.security.revalidate(message.principal);
      if (!this.ticketInbox) return { status: 503, body: { error: 'Ticket inbox unavailable' } };
      const endpoint = message.principal.endpoint;
      if (routePath === TICKET_NOTIFICATION_INBOX) {
        if (endpoint.kind !== 'local-cli' && endpoint.kind !== 'bridge') return { status: 403, body: { error: 'permission_denied' } };
        const query = new URL(route.path, 'http://localhost').searchParams;
        const after = query.get('after') ?? '0', limit = query.get('limit') ?? '50';
        if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)) ||
            !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)
          return { status: 400, body: { error: 'Invalid notification cursor or limit' } };
        return { status: 200, body: applicationJson(this.ticketInbox.list(Number(after), Number(limit))) };
      }
      const home = this.security.peerBridges().find(peer => peer.endpoint.id === endpoint.id);
      if (endpoint.kind !== 'bridge' || !home) return { status: 403, body: { error: 'permission_denied' } };
      const body = (message.application.data as { body?: unknown } | null)?.body;
      try {
        return { status: 200, body: { id: this.ticketInbox.receive(home.bridgeId, body) } };
      } catch {
        return { status: 400, body: { error: 'Could not store ticket notification' } };
      }
    }
    if (routePath === PROJECT_MOVE) {
      const peer = this.security.peerBridges().find(p => p.endpoint.id === message.principal.endpoint.id);
      if (!peer || message.principal.endpoint.kind !== 'bridge') return {status:403,body:{error:'permission_denied'}};
      if (!this.boardCommands?.ready() || !this.boardCommands.storageMoves) return {status:503,body:{error:'Storage moves unavailable'}};
      await this.security.revalidate(message.principal);
      try {
        const body = (message.application.data as {body?:unknown}).body;
        return {status:200,body:this.boardCommands.storageMoves.receive(peer.bridgeId,body)};
      } catch (error) {
        return {status:409,body:{error:error instanceof Error ? error.message.slice(0,300) : 'Project move failed'}};
      }
    }
    if (routePath === PROJECT_DIRECTORY) {
      const { endpoint } = message.principal;
      if (endpoint.kind !== 'bridge' || !this.security.peerBridges().some(peer => peer.endpoint.id === endpoint.id))
        return { status: 403, body: { error: 'permission_denied' } };
      await this.security.revalidate(message.principal);
      if (!this.localProjects) return { status: 503, body: { error: 'Project directory unavailable' } };
      const projects = this.localProjects().map(({ id, bridgeId, name, homeRevision }) => ({ id, bridgeId, name, ...(homeRevision ? {homeRevision} : {}) }));
      return { status: 200, body: applicationJson({ projects }) };
    }
    if (routePath === INSTRUCTIONS_LOCAL || routePath === INSTRUCTIONS_WIRE || routePath === INSTRUCTIONS_SYNC) return this.dispatchInstructions(message, routePath);
    if (routePath === '/api/host-resources' && route.method === 'GET') {
      await this.security.revalidate(message.principal);
      if (!this.hostResources) return { status: 503, body: { error: 'Host resources unavailable' } };
      return { status: 200, body: applicationJson({ bridgeId: this.security.bridgeId, nestedSessions: true, resources: await this.hostResources() }) };
    }
    if (routePath === SKILLS_CHANGE_PATH && route.method === 'POST') {
      await this.security.revalidate(message.principal);
      if (!this.skills) return { status: 500, body: { error: 'Skills unavailable' } };
      let answer: { status: number; body: ApplicationJson };
      try { answer = { status: 200, body: applicationJson(await this.skills.sharing.request(skillChangeRequest((message.application.data as { body?: unknown } | null)?.body))) }; }
      catch (error) { answer = { status: 400, body: { error: error instanceof Error ? error.message : 'Skills unavailable' } }; }
      await this.security.revalidate(message.principal);
      return answer;
    }
    if (routePath === SKILLS_SYNC_PATH) return this.dispatchSkillSync(message);
    if (routePath === SKILLS_PATH && route.method === 'POST') {
      await this.security.revalidate(message.principal);
      if (!this.skills) return { status: 500, body: { error: 'Skills unavailable' } };
      let answer: { status: number; body: ApplicationJson };
      try { answer = { status: 200, body: applicationJson(await this.skills.page(skillsRequest((message.application.data as { body?: unknown } | null)?.body))) }; }
      catch (error) { answer = { status: 400, body: { error: error instanceof Error ? error.message : 'Skills unavailable' } }; }
      await this.security.revalidate(message.principal);
      return answer;
    }
    if (routePath === TRANSFER_LOCAL || routePath === TRANSFER_WIRE) return this.dispatchTransfer(message, routePath);
    if (routePath === PORT_FORWARD_LOCAL || routePath === PORT_FORWARD_WIRE) return this.dispatchPortForward(message, routePath);
    if (routePath === '/api/peers' || routePath.startsWith('/api/peers/')) return this.dispatchPeers(message, route.method, route.path);
    if ((route.method === 'PUT' || route.method === 'DELETE') && /^\/api\/sessions\/[A-Za-z0-9_-]{1,200}\/preview$/.test(route.path.split('?')[0])
      && message.principal.endpoint.kind !== 'local-cli') return { status: 403, body: { error: 'permission_denied', code: 'permission_denied' } };
    if (route.method === 'GET' && route.path.startsWith('/api/browser/events')) {
      const url = new URL(route.path, 'http://localhost');
      const raw = url.searchParams.get('after') ?? '0';
      if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('Invalid event cursor');
      const after = Number(raw);
      // A dashboard that has just been opened wants the last state of each session, not all the news that led there.
      const page = url.searchParams.get('recent') === '1'
        ? { events: this.recentSessionEvents.list(100_000), cursor: this.localEventSequence, reset: false }
        : await this.readEventPage(after, 20000);
      await this.security.revalidate(message.principal);
      return applicationJson(page);
    }
    const input = message.application.data as { body?: ApplicationJson; callerSessionId?: string };
    const request = Readable.from([Buffer.from(JSON.stringify(input.body ?? {}), 'utf8')]) as unknown as IncomingMessage;
    request.method = route.method; request.url = route.path; request.headers = {};
    if (input.callerSessionId && message.principal.endpoint.kind === 'local-cli') request.headers['x-ftown-session-id'] = input.callerSessionId;
    // This response adapter is in-process only. It never creates a socket or exports a bearer capability.
    const response = new EventEmitter() as EventEmitter & { statusCode: number; destroyed: boolean; headersSent: boolean;
      writeHead: (status: number) => void; setHeader: () => void; end: (body?: string) => void };
    response.statusCode = 200; response.destroyed = false; response.headersSent = false;
    if (receipt) answerReceipts.set(response, receipt);
    // When the outer transport goes away before the inner response completes, surface it like a real socket close (once).
    let responseEnded = false;
    const onClientGone = () => {
      if (responseEnded || response.destroyed) return;
      response.destroyed = true; response.emit('close');
    };
    if (clientGone) { if (clientGone.aborted) onClientGone(); else clientGone.addEventListener('abort', onClientGone, { once: true }); }
    let endWithoutAnswer = () => {};
    const completed = new Promise<ApplicationJson>((resolve, reject) => {
      endWithoutAnswer = () => reject(new Error('The client is gone'));
      response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
      response.setHeader = () => undefined;
      response.end = text => {
        responseEnded = true; clientGone?.removeEventListener('abort', onClientGone);
        try {
          const body: ApplicationJson = text ? JSON.parse(text) as ApplicationJson : null;
          if (Buffer.byteLength(text ?? '') > MAX_SEALED_ANSWER_BYTES) resolve({ status: 413, body: { error: 'response_too_large', code: 'response_too_large', outcomeUnknown: route.method !== 'GET' } });
          else resolve({ status: response.statusCode, body });
        } catch { reject(new Error('Invalid internal response')); }
      };
    });
    await this.security.revalidate(message.principal);
    void this.handleApiRoute(request, response as unknown as ServerResponse, new URL(route.path, 'http://localhost').pathname,
      new URL(route.path, 'http://localhost')).catch(error => {
        if (error instanceof BadRequestError || error instanceof WorktreeError || error instanceof PlanItemError || error instanceof InvalidShellTypeError || error instanceof InvalidEffortError) jsonResponse(response as unknown as ServerResponse, 400, { error: error.message });
        else if (error instanceof RouteError) jsonResponse(response as unknown as ServerResponse, error.status, { error: error.message });
        else if (error instanceof AttentionError) jsonResponse(response as unknown as ServerResponse, error.status, { error: error.message, code: error.code });
        else jsonResponse(response as unknown as ServerResponse, 500, { error: 'bridge_error', code: 'bridge_error' });
      }).then(() => { if (response.destroyed && !responseEnded) endWithoutAnswer(); });
    return completed;
  }
  private port: number = 0;
  private sessionController: SessionController | null = null;
  private lifecycleController: SessionController | null = null;
  private handoffSession: ((sessionId: string, request: { shellType?: ShellType; model?: string; name?: string }) => Promise<{ session: Session }>) | null = null;
  private coordination: Coordination | null = null;
  private defaultCoordination: Coordination | null = null;
  private mailStore: MailStore | null = null;
  private attentionPushHandler?: (sessionId: string, notice: PushNotice) => void;
  /** In-flight parent-routed creates. Pushes are held, then dropped only for that item id. */
  private parentPushAttempt = 0;
  private readonly parentPushAttempts = new Map<string, Set<number>>();
  private readonly heldAttentionPushes: Array<{
    sessionId: string;
    notice: PushNotice;
    owners: Set<number>;
    dropped: boolean;
  }> = [];
  private recoveryEpoch = 0;
  private recoveryStartedAt = -1;
  private recoveryStopped = false;
  private runnerReadyListener: ((sessionId: string) => void) | null = null;
  private readonly worktreeRoutes: RouteModule = createWorktreeRoutes({
    listLive: async () => (this.store ? this.store.listSessions() : []),
    listArchived: async () =>
      this.store
        ? (await this.store.listArchived()).map((record) => {
            const sanitized = { ...record };
            delete sanitized.env;
            delete sanitized.previewSource;
            return sanitized;
          })
        : [],
    worktrees: new GitWorktrees(),
    markRetained: async (sessionId, reason) => {
      if (!this.store) return;
      await markArchivedWorktreeRetained((id) => this.store!.sessionDir(id), sessionId, reason);
    },
  });

  setBrowserAccess(access: BrowserAccess): void {
    this.browserAccess = access;
  }

  setAuthToken(token: string): void {
    this.authToken = token;
  }

  setAttentionStore(store: AttentionStore): void {
    this.attention = store;
    this.defaultCoordination = null;
    // onNotification is a private constructor parameter. It is still an own
    // instance property at runtime; the cast is the only way to wrap it.
    const internal = store as unknown as {
      onNotification?: (sessionId: string, notice: PushNotice) => void;
    };
    const original = internal.onNotification;
    this.attentionPushHandler = original;
    if (original) {
      internal.onNotification = (sessionId: string, notice: PushNotice) => {
        const attempts = this.parentPushAttempts.get(sessionId);
        if (attempts && attempts.size > 0) {
          this.heldAttentionPushes.push({
            sessionId,
            notice,
            owners: new Set(attempts),
            dropped: false,
          });
          return;
        }
        original(sessionId, notice);
      };
    }
  }

  /** Dashboard notice + push for an item that is reaching the human now. */
  publishHumanAttention(sessionId: string, item: AttentionItem): void {
    if (item.type === 'ask_user' || item.prompt?.channel === 'hook') {
      this.emit('event', {
        sessionId,
        eventName: 'PreToolUse',
        source: 'api',
        data: {
          hook_event_name: 'PreToolUse',
          attentionId: item.id,
          attentionSequence: item.sequence,
          attentionCreatedAt: item.createdAt,
          ...(item.prompt ? { attentionPrompt: item.prompt } : {}),
        },
      });
    } else {
      this.emit('event', {
        sessionId,
        eventName: 'Notification',
        source: 'api',
        data: {
          notification_type: 'agent_needs_input',
          title: item.title,
          message: item.message,
          notification_id: item.id,
          attentionId: item.id,
          attentionSequence: item.sequence,
          attentionCreatedAt: item.createdAt,
          ...(item.prompt ? { attentionPrompt: item.prompt } : {}),
        },
      });
    }
    try {
      this.attentionPushHandler?.(sessionId, {
        kind: 'question',
        eventKey: `question:${item.id}`,
        title: item.title,
        message: item.message,
        occurredAt: item.escalatedAt ?? item.createdAt,
      });
    } catch {
      // Optional push delivery cannot fail escalation.
    }
  }

  private readCallerSessionId(req: IncomingMessage): string | undefined {
    const callerHeader = req.headers['x-ftown-session-id'];
    return typeof callerHeader === 'string' && callerHeader.trim()
      ? callerHeader.trim()
      : undefined;
  }

  private readAttentionTarget(body: Record<string, unknown>): 'human' | undefined {
    if (!Object.prototype.hasOwnProperty.call(body, 'to')) return undefined;
    if (body.to === 'human') return 'human';
    throw new BadRequestError("Invalid attention target");
  }

  async remoteResultSender(id: string, manager: Session): Promise<Session | null> {
    const principal = sessionRequestPrincipal.getStore();
    if (!principal || principal.endpoint.kind !== 'bridge' || !this.peerControl || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) return null;
    const owner = this.security?.peerBridges().find(peer => peer.endpoint.id === principal.endpoint.id)?.bridgeId;
    if (!owner) return null;
    const result = await this.peerControl.http(owner, 'GET', '/api/sessions/' + id, undefined, 6_000);
    const child = (result.body as {session?: Session} | null)?.session;
    await this.security!.revalidate(principal);
    return result.status === 200 && child?.id === id && child.bridgeId === owner
      && child.parentSessionId === manager.id && child.parentBridgeId === manager.bridgeId ? child : null;
  }

  /** Look up the current manager at the owner explicitly named by the child. */
  async loadManager(child: Session): Promise<Session | null> {
    const parent = await this.askForManager(child);
    return parent === 'unreachable' ? null : parent;
  }

  /** `unreachable`: the manager's bridge did not say whether it has that manager. */
  private async askForManager(child: Session): Promise<Session | null | 'unreachable'> {
    if (!child.parentSessionId || !this.store) return null;
    const owner = child.parentBridgeId ?? child.bridgeId;
    if (owner === child.bridgeId) {
      const parent = await this.store.loadSession(child.parentSessionId);
      return parent?.bridgeId === owner ? parent : null;
    }
    const actor = sessionRequestPrincipal.getStore();
    if (!this.peerControl || (actor && !this.security?.permitsPeerLookup(actor))) return null;
    try {
      const reply = await this.peerControl.http(owner, 'GET', '/api/sessions/' + encodeURIComponent(child.parentSessionId), undefined, 6_000);
      if (actor) await this.security!.revalidate(actor);
      const parent = (reply.body as { session?: Session } | null)?.session;
      if (reply.status !== 200) return reply.status === 404 ? null : 'unreachable';
      return parent?.id === child.parentSessionId && parent.bridgeId === owner && typeof parent.name === 'string' ? parent : null;
    } catch { return 'unreachable'; }
  }

  /** `queued`: the manager's bridge is unreachable, so this bridge delivers the mail later. The manager cannot act on it yet. */
  async mailManager(parent: Session, body: Record<string, unknown>): Promise<{ ok: boolean; queued?: boolean; error?: string }> {
    if (!this.securityInfo || parent.bridgeId === this.securityInfo.bridgeId) return this.acceptSessionMail(parent, body);
    if (!this.peerOutbox) return { ok: false, error: 'Manager bridge unavailable' };
    const parsed = parseMailInput(body);
    if (!parsed.ok) return parsed;
    try {
      const result = await this.peerOutbox.sendMail(parent.bridgeId, parent.id, parsed.mail);
      return result.state === 'failed' ? { ok: false, error: 'Manager inbox unavailable' } : { ok: true, queued: result.state === 'queued' };
    } catch { return { ok: false, error: 'Manager bridge unavailable' }; }
  }

  private restoring?: symbol;

  /** Its program runs, or is being started: mail to it waits in its inbox, and it is told when it is ready. */
  canReceive(sessionId: string): boolean {
    return !!this.runner && (this.runner.isRunning(sessionId) || !!this.runner.isStarting?.(sessionId));
  }

  /** Whether questions and news can stay with this manager on this computer. */
  managerAlive(manager: Session): boolean { return this.canReceive(manager.id) || this.mayBeRestored(manager); }

  /** The session has no process yet, but this bridge may still bring it back after a restart. */
  mayBeRestored(session: Pick<Session, 'id' | 'status'>): boolean {
    return !!this.restoring && !this.runner?.isRunning(session.id) && (session.status === 'running' || session.status === 'pending');
  }

  /**
   * After a restart, a manager that is not running yet may still be restored. Until then its questions stay with it, and another
   * bridge's check gets "not known yet" instead of "not running". This ends when `restored` settles either way, and after RESTORE_MAX_MS even if it never does.
   */
  restoringSessions(restored: Promise<unknown>): void {
    const mine = this.restoring = Symbol();
    const end = () => { clearTimeout(timer); if (this.restoring === mine) this.restoring = undefined; };
    const timer = setTimeout(end, RESTORE_MAX_MS);
    timer.unref();
    restored.then(end, end);
  }

  async managerCanAnswer(child: Session): Promise<boolean> {
    return (await this.resolveAttentionRouting(child)).route === 'parent';
  }

  /**
   * managerCanAnswer for the periodic sweep, which asks only while a question waits. Somebody is waiting then, so unlike other timers
   * it may open a forwarded link, and it gets the time that takes: a busy manager must not look unavailable because a tunnel closed.
   */
  async managerStillAnswers(child: Session): Promise<ManagerAnswer> {
    const peers = this.peerControl, owner = child.parentBridgeId;
    if (peers && owner && owner !== child.bridgeId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Read before the attempt, which starts a new backoff when it fails.
        const held = peers.forwardingHeld(owner);
        const connected = await Promise.race([peers.connectDirect(owner),
          new Promise<false>(resolve => { timer = setTimeout(resolve, MANAGER_CONNECT_MS, false); })]);
        if (!connected) return held ? 'held' : 'unreachable';
      } catch { return 'unreachable'; } // The manager's bridge was removed, or the roster cannot be read now.
      finally { clearTimeout(timer); }
    }
    const { route, unreachable, restoring } = await this.resolveAttentionRouting(child);
    // Its bridge answered: it is starting. That is no failed attempt, but the time without an answer runs.
    return restoring ? 'held' : unreachable ? 'unreachable' : route === 'parent';
  }

  async remoteResultReported(child: Session): Promise<boolean> {
    if (!child.parentBridgeId || !child.parentSessionId || !this.peerControl) return false;
    const result = await this.peerControl.http(child.parentBridgeId, 'GET',
      '/api/sessions/' + encodeURIComponent(child.parentSessionId) + '/inbox?peek=1&resultFrom=' + encodeURIComponent(child.id));
    return result.status === 200 && (result.body as { reported?: boolean } | null)?.reported === true;
  }

  private async resolveAttentionRouting(
    child: Session,
    to?: 'human',
  ): Promise<{ route: AttentionRoute; parent: Session | null; unreachable?: boolean; restoring?: boolean }> {
    if (to === 'human') return {route: 'human', parent: null};
    const manager = await this.askForManager(child);
    let unreachable = manager === 'unreachable';
    const parent = manager === 'unreachable' ? null : manager;
    if (parent && parent.bridgeId === child.bridgeId && this.mayBeRestored(parent)) {
      // The mail waits in the manager's inbox. If the manager does not come back, the sweep after the restore tells the human.
      return { route: decideRoute(child, { ...parent, status: 'running' }, true, to), parent, restoring: true };
    }
    let parentRunning = !!parent && parent.status === 'running';
    if (parent && (parentRunning || (parent.status === 'pending' && parent.bridgeId !== child.bridgeId))) {
      if (parent.bridgeId === child.bridgeId) {
        if (typeof this.runner?.isRunning === 'function') parentRunning = this.canReceive(parent.id);
      } else {
        try {
          const reply = await this.peerControl!.http(parent.bridgeId, 'GET', '/api/sessions/' + encodeURIComponent(parent.id) + '/running?for=manager-check', undefined, 6_000);
          parentRunning = reply.status === 200 && (reply.body as { running?: boolean } | null)?.running === true;
          if (reply.status === 503 && (reply.body as { error?: string } | null)?.error === RESTORING) {
            return { route: decideRoute(child, { ...parent, status: 'running' }, true, to), parent, restoring: true };
          }
          unreachable = reply.status !== 200 && reply.status !== 404;
        } catch { parentRunning = false; unreachable = true; }
      }
    }
    return { route: decideRoute(child, parent, parentRunning, to), parent, unreachable };
  }

  /** Hold pushes for this session until the created item id is known. */
  private beginParentPushHold(sessionId: string): number {
    const attempt = ++this.parentPushAttempt;
    let attempts = this.parentPushAttempts.get(sessionId);
    if (!attempts) {
      attempts = new Set();
      this.parentPushAttempts.set(sessionId, attempts);
    }
    attempts.add(attempt);
    return attempt;
  }

  /** Drop only `question:<suppressItemId>`. Every other held notice is delivered. */
  private finishParentPushHold(sessionId: string, attempt: number, suppressItemId?: string): void {
    const attempts = this.parentPushAttempts.get(sessionId);
    attempts?.delete(attempt);
    if (attempts && attempts.size === 0) this.parentPushAttempts.delete(sessionId);
    const suppressKey = suppressItemId ? `question:${suppressItemId}` : undefined;
    for (let index = this.heldAttentionPushes.length - 1; index >= 0; index--) {
      const held = this.heldAttentionPushes[index];
      if (!held.owners.has(attempt)) continue;
      held.owners.delete(attempt);
      if (suppressKey && held.notice.eventKey === suppressKey) held.dropped = true;
      if (held.owners.size === 0) {
        this.heldAttentionPushes.splice(index, 1);
        if (!held.dropped) {
          try { this.attentionPushHandler?.(held.sessionId, held.notice); } catch { /* Optional push delivery cannot fail the request. */ }
        }
      }
    }
  }

  /** Apply a parent route only when the item was just created. Repeats keep their stored route. */
  private async applyParentRoute(
    session: Session,
    item: AttentionItem,
    created: boolean,
    route: AttentionRoute,
    parent: Session | null,
  ): Promise<{ item: AttentionItem; skipNotice: boolean; suppressPushId?: string }> {
    if (created && route === 'parent' && parent && this.attention) {
      const routed = await this.attention.setRoute(session.id, item.id, {
        route: 'parent',
        routedTo: parent.id,
      });
      if (!routed) return { item, skipNotice: false };
      this.getCoordination()?.managerReached(session);
      const fallback = await this.sendParentQuestionMail(session, parent, routed);
      // The create push is the parent's to swallow. A mail failure publishes its own.
      return { item: fallback ?? routed, skipNotice: true, suppressPushId: item.id };
    }
    if (!created && item.route === 'parent') return { item, skipNotice: true };
    return { item, skipNotice: false };
  }

  /** Mail the parent. On failure, route the item to the human and publish now. Returns that item. */
  private async sendParentQuestionMail(
    child: Session,
    parent: Session,
    item: AttentionItem,
  ): Promise<AttentionItem | undefined> {
    let failed = false;
    try {
      const accepted = await this.mailManager(parent, {
        from: child.id,
        fromName: child.name,
        type: 'escalation',
        threadId: item.id,
        idempotencyKey: 'parent-question:' + child.id + ':' + item.id,
        body: formatParentQuestionMail(child, item),
      });
      if (!accepted.ok) {
        console.error('[Bridge] Failed to mail parent question:', accepted.error);
        failed = true;
      }
      // The child is waiting now: the human gets the question, and the parent still receives the mail when its bridge returns.
      if (accepted.queued) failed = true;
    } catch (err) {
      console.error(
        '[Bridge] Failed to mail parent question:',
        err instanceof Error ? err.message : err,
      );
      failed = true;
    }
    if (!failed || !this.attention) return undefined;
    const updated = await this.attention.setRoute(child.id, item.id, {
      route: 'human',
      escalatedAt: new Date().toISOString(),
      escalationNote: PARENT_UNAVAILABLE_NOTE,
    }, 'parent');
    if (updated && !updated.resolvedAt && updated.route === 'human') {
      this.publishHumanAttention(child.id, updated);
      return updated;
    }
    try {
      return await this.attention.waitForItem(child.id, item.id, 0);
    } catch {
      return item;
    }
  }

  private peerParent(child: Session, claimed: unknown): string | undefined {
    const actor = sessionRequestPrincipal.getStore();
    if (actor?.endpoint.kind !== 'bridge' || !child.parentSessionId || child.parentSessionId !== claimed) return undefined;
    const owner = this.security?.peerBridges().find(peer => peer.endpoint.id === actor.endpoint.id)?.bridgeId;
    return owner && owner === child.parentBridgeId && owner !== child.bridgeId ? child.parentSessionId : undefined;
  }

  /** Caller must be the child's parent. Returns the parent session, or null after writing 403. */
  private async loadParentCaller(
    req: IncomingMessage,
    res: ServerResponse,
    child: Session,
    claimed: unknown,
  ): Promise<Pick<Session, 'id' | 'name'> | null> {
    const actor = sessionRequestPrincipal.getStore();
    if (actor?.endpoint.kind === 'bridge') {
      const id = this.peerParent(child, claimed);
      if (id) return { id, name: id };
      jsonResponse(res, 403, { error: 'Only the parent session can do this', code: 'forbidden' });
      return null;
    }
    const caller = this.readCallerSessionId(req);
    if (!this.store || !child.parentSessionId || caller !== child.parentSessionId) {
      jsonResponse(res, 403, { error: 'Only the parent session can do this', code: 'forbidden' });
      return null;
    }
    const parent = await this.store.loadSession(child.parentSessionId);
    if (!parent || parent.id !== child.parentSessionId || parent.bridgeId !== (child.parentBridgeId ?? child.bridgeId)) {
      jsonResponse(res, 403, { error: 'Only the parent session can do this', code: 'forbidden' });
      return null;
    }
    return parent;
  }

  private async dispatchCoordinationRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    if (!this.store) return false;
    const store = this.store;
    let responded = false;
    const ctx: RouteContext = {
      req,
      res,
      method: req.method ?? 'GET',
      path,
      query: url.searchParams,
      callerSessionId: this.readCallerSessionId(req),
      parseBody: () => parseBody(req),
      json: (status, body) => {
        responded = true;
        jsonResponse(res, status, body);
      },
      loadSession: (id) => store.loadSession(id),
      saveSession: (session) => store.saveSession(session),
      withSession: (id, task) => this.getCoordination()?.withSession(id, task) ?? task(),
      publishSession: (session) => {
        if (this.centrifugo && this.userId) {
          void this.centrifugo.publishSessionUpdate(this.userId, session);
        }
      },
    };
    try {
      if (await handleBriefRoutes(ctx)) return true;
      if (isPlanRoutePath(path)) {
        const plan = this.getCoordination()?.plan;
        if (plan && await createPlanRoutes(plan)(ctx)) return true;
      }
      if (await this.worktreeRoutes(ctx)) return true;
      return false;
    } catch (error) {
      if (error instanceof RouteError) {
        if (!responded && !res.headersSent) ctx.json(error.status, { error: error.message });
        return true;
      }
      throw error;
    }
  }

  private async handleParentAttentionAction(
    req: IncomingMessage,
    res: ServerResponse,
    childId: string,
    eventId: string,
    action: 'answer' | 'escalate',
  ): Promise<void> {
    if (req.method !== 'POST') {
      jsonResponse(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (!this.store) {
      jsonResponse(res, 503, { error: 'Server not ready' });
      return;
    }
    const child = await this.store.loadSession(childId);
    if (!child) {
      jsonResponse(res, 404, { error: 'Session not found', code: 'unknown_session' });
      return;
    }
    if (!this.attention) {
      jsonResponse(res, 503, { error: 'Attention store not ready', code: 'attention_not_ready' });
      return;
    }
    const body = await parseBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestError('Invalid parent action');
    const parent = await this.loadParentCaller(req, res, child, body.parentSessionId);
    if (!parent) return;
    if (sessionRequestPrincipal.getStore()?.endpoint.kind === 'bridge') delete body.parentSessionId;
    if (action === 'answer') {
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => key !== 'answers')) {
        throw new BadRequestError('Invalid attention answer');
      }
      const { item } = await this.attention.answer(
        child.id,
        eventId,
        body.answers,
        undefined,
        { kind: 'session', sessionId: parent.id, name: parent.name },
        (item, quiet) => queueAttentionAnswer({
          child, item, quiet, sender: { from: parent.id, fromName: parent.name },
          acceptMail: (session, mailBody, quietly) => this.acceptSessionMail(session, mailBody, quietly),
        }),
      );
      jsonResponse(res, 200, { event: item });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => key !== 'note')) {
      throw new BadRequestError('Invalid escalation');
    }
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500)) {
      throw new BadRequestError('Invalid escalation note');
    }
    const current = await this.attention.waitForItem(child.id, eventId, 0);
    if (current.resolvedAt || current.route !== 'parent') {
      jsonResponse(res, 409, { error: 'Attention request is already with the human', code: 'attention_conflict' });
      return;
    }
    const updated = await this.attention.setRoute(child.id, eventId, {
      route: 'human',
      escalatedAt: new Date().toISOString(),
      ...(typeof body.note === 'string' ? { escalationNote: body.note } : {}),
    }, 'parent');
    if (!updated || updated.resolvedAt || updated.route !== 'human') {
      jsonResponse(res, 409, { error: 'Attention request is already with the human', code: 'attention_conflict' });
      return;
    }
    this.publishHumanAttention(child.id, updated);
    jsonResponse(res, 200, { event: updated });
  }

  private onTeamChanged?: (manager: string) => void;

  setCoordination(coordination: Coordination, onTeamChanged?: (manager: string) => void): void {
    this.onTeamChanged = onTeamChanged;
    this.coordination = coordination;
    this.defaultCoordination = null;
    if (typeof this.mail.setDigestProvider === 'function') {
      this.mail.setDigestProvider(coordination.digest);
    }
    if (typeof this.mail.setEventSink === 'function') {
      this.mail.setEventSink(coordination.mailSink);
    }
  }

  private getCoordination(): Coordination | null {
    if (this.coordination) return this.coordination;
    if (this.defaultCoordination) return this.defaultCoordination;
    const store = this.store;
    if (!store) return null;
    this.defaultCoordination = createCoordination({
      store,
      attention: {
        list: async (id) =>
          this.attention
            ? this.attention.list(id)
            : { activity: { state: 'unknown' }, openCount: 0 },
        listRouted: async (childId) =>
          this.attention ? this.attention.listRouted(childId) : [],
        setRoute: async (sessionId, eventId, fields, expectRoute) =>
          this.attention ? this.attention.setRoute(sessionId, eventId, fields, expectRoute) : undefined,
      },
      prStatus: async () => null,
      mail: {
        unreadCount: async (id) => {
          const ms = this.mailStore;
          if (!ms) return 0;
          if (typeof ms.unreadCount === 'function') return ms.unreadCount(id);
          return (await ms.listUndelivered(id)).length;
        },
      },
      publishSession: (session) => {
        if (this.centrifugo && this.userId) {
          void this.centrifugo.publishSessionUpdate(this.userId, session);
        }
      },
      // Only until the bridge has set its own, which shares one queue with everything that writes a session.
      withSessionWrite: (_id, task) => task(),
      now: Date.now,
      onAttentionEscalated: (sessionId, item) => {
        this.publishHumanAttention(sessionId, item);
      },
    });
    return this.defaultCoordination;
  }

  /** Internal producer hook for mail already committed to the inbox. */
  async notifyCommittedMail(session: Session, sender: string, requireRunning = false): Promise<void> {
    await this.mail.notifyCommittedMail(session, sender, requireRunning);
  }

  /** Whoever waits for mail gets an answer at once and may ask again, so that an update need not wait. */
  setMailWaitGate(open: () => boolean): void { this.mail.setWaitGate(open); }
  endMailWaits(): void { this.mail.endWaits(); }
  /** Cards that wait for the state of their pull request. They hold up an update, so they end as mail waits do. */
  private readonly cardWaits = new Set<AbortController>();
  private cardWaitOpen: () => boolean = () => true;
  /** While this says no, a card does not begin to wait. */
  setCardWaitGate(open: () => boolean): void { this.cardWaitOpen = open; }
  endCardWaits(): void { for (const wait of this.cardWaits) wait.abort(); }
  /** First what is on its way to a reader, then the end. */
  async close(): Promise<void> { await this.mail.finish(); this.stop(); }
  setMailStore(mailStore: MailStore): void {
    if (this.mailStore !== mailStore) this.recoveryEpoch++;
    this.mailStore = mailStore;
    this.defaultCoordination = null;
    this.mail.setMailStore(mailStore);
    this.startMailRecovery();
  }

  enqueuePreviewChat(session: Session, text: string) {
    return this.mail.acceptMail(session, { body: text, from: 'preview', fromName: 'Preview conversation' });
  }

  setDependencies(
    store: SessionStore,
    runner: ProcessRunner,
    centrifugo: CentrifugoClient,
    userId: string,
    terminalManager?: TerminalManager,
  ): void {
    const changed = this.store !== store || this.runner !== runner;
    if (this.runnerReadyListener) this.runner?.off?.('ready', this.runnerReadyListener);
    if (changed) this.recoveryEpoch++;
    this.store = store;
    this.runner = runner;
    this.centrifugo = centrifugo;
    this.userId = userId;
    this.terminalManager = terminalManager ?? null;
    this.mail.setStore(store);
    this.mail.setRunner(runner);
    this.bindMailRecovery();
    this.startMailRecovery();
    this.invalidateControllers();
  }

  private bindMailRecovery(): void {
    if (this.recoveryStopped || !this.runner) return;
    const runner = this.runner;
    // Read the current epoch at dispatch: setting the mail store also changes it.
    this.runnerReadyListener = (id) => {
      const epoch = this.recoveryEpoch;
      if (this.recoveryStopped || this.runner !== runner || !this.mailStore) return;
      void this.recoverMail(id, epoch);
    };
    runner.on?.('ready', this.runnerReadyListener);
  }

  private async recoverMail(id: string, epoch: number): Promise<void> {
    if (this.recoveryStopped || this.recoveryEpoch !== epoch) return;
    try { await this.mail.recoverPendingMail(id); }
    catch (error) {
      console.error('[LocalApiServer] Mail recovery failed:', error instanceof Error ? error.message : String(error));
    }
  }

  private startMailRecovery(): void {
    const { store, runner, recoveryEpoch: epoch } = this;
    if (this.recoveryStopped || !store || !runner || !this.mailStore || this.recoveryStartedAt === epoch) return;
    this.recoveryStartedAt = epoch;
    void (async () => {
      const sessions = await store.listSessions();
      for (const session of sessions) {
        if (this.recoveryStopped || this.recoveryEpoch !== epoch) return;
        if (session.status === 'running' && runner.isRunning(session.id)) await this.recoverMail(session.id, epoch);
      }
    })().catch((error) => {
      console.error('[LocalApiServer] Initial mail recovery failed:', error instanceof Error ? error.message : String(error));
    });
  }

  setSessionFactory(deps: CreateFtownSessionDeps): void {
    this.sessionDeps = deps;
    this.invalidateControllers();
  }

  /** Controllers are lazy snapshots of the injected deps; rebuild on re-wiring. */
  private invalidateControllers(): void {
    this.sessionController = null;
    this.lifecycleController = null;
    this.defaultCoordination = null;
  }

  /** Transport-agnostic session operations (shared with the RPC switch). */
  setSessionController(controller: SessionController): void {
    this.sessionController = controller;
    this.lifecycleController = controller;
  }

  setHandoff(fn: (sessionId: string, request: { shellType?: ShellType; model?: string; name?: string }) => Promise<{ session: Session }>): void {
    this.handoffSession = fn;
  }

  private getSessionController(): SessionController | null {
    if (this.sessionController) return this.sessionController;
    const { store, runner, centrifugo, userId } = this;
    if (!store || !runner || !centrifugo || !userId) return null;
    this.sessionController = new SessionController({
      store,
      runner,
      publishSessionUpdate: (session) => centrifugo.publishSessionUpdate(userId, session),
      removeSession: (id, options) =>
        removeFtownSession({ store, runner, centrifugo, userId, terminals: this.terminalManager ?? undefined }, id, options),
      collectUsage: (session) => collectSessionUsage(session),
      onSessionEnding: async (session) => {
        const coordination = this.getCoordination();
        if (coordination) await coordination.onSessionExit(session.id, session);
      },
      ...(this.sessionDeps ? { sessionFactory: this.sessionDeps } : {}),
    });
    return this.sessionController;
  }

  async start(preferredPort = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handleRequest(req, res);
      });

      server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && preferredPort !== 0 && !this.server) {
          preferredPort = 0;
          server.listen(0, '127.0.0.1');
          return;
        }
        reject(err);
      });

      server.once('listening', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Failed to get server address'));
          return;
        }
        this.server = server;
        this.port = address.port;
        console.log(`[LocalApiServer] Listening on port ${address.port}`);
        resolve(address.port);
      });
      server.listen(preferredPort, '127.0.0.1');
    });
  }

  /**
   * The underlying loopback http.Server, for attaching a WebSocket upgrade
   * handler (loopback WS rung). Null until `start()` resolves. The HTTP request
   * handler keeps its own loopback-only guard; upgrade guarding is the caller's.
   */
  getHttpServer(): Server | null {
    return this.server;
  }

  stop(): void {
    clearInterval(this.instructionTimer);
    this.instructionTimer = undefined;
    for (const wake of this.localEventWaiters) wake();
    this.recoveryStopped = true;
    this.recoveryEpoch++;
    if (this.runnerReadyListener) this.runner?.off?.('ready', this.runnerReadyListener);
    this.runnerReadyListener = null;
    this.browserAccess?.close();
    this.mail.stop();
    this.endCardWaits();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  private lifecycle?: BridgeLifecycle;
  setLifecycle(lifecycle: BridgeLifecycle) { this.lifecycle = lifecycle; }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!isLoopbackHost(req.headers.host, this.port)) {
      jsonResponse(res, 421, { error: 'Misdirected request' });
      return;
    }

    let url: URL;
    try { url = new URL(req.url ?? '/', `http://${req.headers.host}`); }
    catch { jsonResponse(res, 400, { error: 'Invalid request URL' }); return; }
    const path = url.pathname;
    const securityOrigin = req.headers.origin;
    if (path === '/api/workspace/browser') {
      const access = this.workspaceBrowserAccess;
      if (!access || !securityOrigin || securityOrigin !== access.origin) { jsonResponse(res, 403, { error: 'Forbidden' }); return; }
      res.setHeader('Access-Control-Allow-Origin', securityOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
        res.writeHead(204); res.end(); return;
      }
      if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        jsonResponse(res, 400, { error: 'Invalid request' }); return;
      }
      void parseBody(req).then(body => access.handle(securityOrigin, body))
        .then(reply => jsonResponse(res, 200, reply)).catch(() => jsonResponse(res, 403, { error: 'Forbidden' }));
      return;
    }
    if (path.startsWith('/api/security/')) {
      if (securityOrigin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(securityOrigin)
        && securityOrigin !== this.security?.options.browserOrigin) { jsonResponse(res, 403, { error: 'Forbidden origin' }); return; }
      if (securityOrigin) {
        res.setHeader('Access-Control-Allow-Origin', securityOrigin); res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (!this.security || !this.securityInfo) { jsonResponse(res, 503, { error: 'security_setup_required', code: 'security_setup_required' }); return; }
      if (path === '/api/security/info' && req.method === 'GET') { jsonResponse(res, 200, this.securityInfoPayload()); return; }
      if (req.method === 'POST' && (path === '/api/security/envelope' || path === '/api/security/events')) {
        const security = this.security;
        void parseBody(req).then(async body => {
          const clientGone = new AbortController();
          const result = await this.executeSecureRequest(security, path === '/api/security/events' ? 'events' : 'envelope', body, {
            signal: clientGone.signal, observe: (observer, messageId) => {
              const delivery = observeHttpDelivery(res, observer, messageId);
              // Propagate a mid-request client disconnect to the inner in-process request (long-polls must stop being "live").
              res.once('close', () => { if (!res.writableEnded) clientGone.abort(); });
              return delivery;
            } });
          if (!res.destroyed) jsonResponse(res, 200, result);
        }).catch(() => { if (!res.headersSent) jsonResponse(res, 400, { error: 'invalid_envelope', code: 'invalid_envelope' }); });
        return;
      }
      jsonResponse(res, 404, { error: 'Not found' }); return;
    }
    if (path === '/api/bridge/process' && this.lifecycle && (req.method === 'GET' || req.method === 'POST')) {
      const presented = extractBearer(req);
      if (!presented || !this.authToken || !constantTimeEq(presented, this.authToken) || securityOrigin) {
        jsonResponse(res, 401, { error: 'Unauthorized' }); return;
      }
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET') {
        const { version, ready } = this.lifecycle;
        jsonResponse(res, 200, { pid: process.pid, ready: ready(), version, restart: true }); return;
      }
      const lifecycle = this.lifecycle;
      void readBody(req).then(async raw => {
        const request = parseProcessRequest(raw);
        const reply = !request ? { status: 400, body: { error: 'Invalid request' } }
          : request.action === 'restart' ? await lifecycle.restart(request) : { status: lifecycle.stop() ? 202 : 409, body: {} };
        jsonResponse(res, reply.status, reply.body);
      }).catch(error => {
        console.error('[Bridge] Stop or restart request failed:', error);
        if (!res.headersSent && !res.destroyed) jsonResponse(res, error instanceof BadRequestError ? 400 : 500, { error: 'The request failed. The bridge keeps running.' });
      });
      return;
    }
    if (path === '/hook' && req.method === 'POST') {
      const presented = extractBearer(req);
      if (!presented || !this.authToken || !constantTimeEq(presented, this.authToken) || securityOrigin) {
        jsonResponse(res, 401, { error: 'Unauthorized' }); return;
      }
      void this.handleHook(req, res); return;
    }
    // Raw bearer application/browser APIs are retired, including old local pairing capabilities.
    jsonResponse(res, 426, { error: 'upgrade_required', code: 'upgrade_required' }); return;
  }

  private async handleApiRoute(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<void> {
    if (path === '/api/loops' || path.startsWith('/api/loops/')) {
      jsonResponse(res, 410, { code: AUTOMATION_REMOVED_CODE, error: AUTOMATION_REMOVED_MESSAGE });
      return;
    }

    if (!this.store) {
      jsonResponse(res, 503, { error: 'Server not ready' });
      return;
    }

    // GET /api/sessions
    if (path === '/api/sessions' && req.method === 'GET') {
      const pendingParents = this.sessionDeps?.hierarchyWrites?.pendingParents() ?? [];
      const sessions = await (this.getSessionController()?.list() ?? this.store.listSessions());
      if (url.searchParams.get('boardAttention') === '1' && this.attention) {
        const rows = [];
        for (const session of sessions) {
          let boardBlocked: boolean | undefined;
          try { boardBlocked = await sessionBlocksTicket(session, this.attention); } catch { /* Leave last known blocker intact. */ }
          rows.push({ ...toWireSession(session), boardBlocked });
        }
        let tree: ReturnType<typeof peerSessionTree> | undefined;
        // A session that does not fit the short form is no reason to give none.
        if (url.searchParams.get('tree') === '1') {
          try { tree = peerSessionTree(rows, url.searchParams.get('mark')); } catch { /* whole sessions */ }
          const misfits = tree ? '' : misfitSessions(rows);
          // Asked for every few seconds: said once, until it changes.
          if (misfits && misfits !== this.saidMisfits) console.error(`Not in the short list for other computers, which get whole sessions: ${misfits}`);
          this.saidMisfits = misfits;
        }
        if (tree) jsonResponse(res, 200, tree); else sessionListResponse(res, rows);
      } else sessionListResponse(res, sessions.map(toWireSession), pendingParents.length ? { pendingParents } : {});
      return;
    }

    // POST /api/sessions — create a new agent session (same as UI create_session)
    if (path === '/api/sessions' && req.method === 'POST') {
      if (!this.sessionDeps) {
        jsonResponse(res, 503, { error: 'Session factory not ready' });
        return;
      }

      const body = await parseBody(req);
      const callerHeader = req.headers['x-ftown-session-id'];
      const callerSessionId =
        typeof callerHeader === 'string' && callerHeader.trim()
          ? callerHeader.trim()
          : undefined;

      const useCallerAsParent = body.parentSessionId === true || body.parentSessionId === 'caller';
      if (useCallerAsParent) {
        delete body.parentSessionId;
      }

      // Harness selection and parent assignment are intentionally independent.
      // Any in-session client may omit shellType to inherit its own harness,
      // while an explicit shellType (or custom command) always wins.
      if (!body.shellType && !body.command && callerSessionId) {
        const caller = await this.store.loadSession(callerSessionId);
        if (caller?.shellType) body.shellType = caller.shellType;
      }

      let input: ReturnType<typeof parseCreateSessionBody>;
      try {
        input = parseCreateSessionBody(
          body,
          useCallerAsParent ? callerSessionId : undefined,
        );
      } catch (err) {
        if (err instanceof WorktreeError || err instanceof PlanItemError || err instanceof InvalidShellTypeError || err instanceof AccountSelectionError) {
          jsonResponse(res, 400, { error: err.message, ...(err instanceof AccountSelectionError ? { code: err.code } : {}) });
          return;
        }
        throw err;
      }

      if (!input.command && !input.shellType && !input.prompt) {
        jsonResponse(res, 400, {
          error: 'Provide shellType, prompt, and/or command',
        });
        return;
      }

      const controller = this.getSessionController();
      if (!controller) {
        jsonResponse(res, 503, { error: 'Session factory not ready' });
        return;
      }

      try {
        const session = await controller.create(input);
        jsonResponse(res, 201, { session: toWireSession(session) });
      } catch (err) {
        if (err instanceof WorktreeError || err instanceof PlanItemError || err instanceof InvalidShellTypeError || err instanceof AccountSelectionError) {
          jsonResponse(res, 400, { error: err.message, ...(err instanceof AccountSelectionError ? { code: err.code } : {}) });
          return;
        }
        if (err instanceof ProviderAuthMissingError) {
          const r = providerAuthMissingResponse(err);
          jsonResponse(res, r.status, r.body);
          return;
        }
        if (err instanceof WorkingDirMissingError) {
          const r = workingDirMissingResponse(err);
          jsonResponse(res, r.status, r.body);
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const status = (err instanceof ParentLookupError || ['Parent session not found', 'Project name is required', 'Project name exceeds 256 characters'].includes(message)) ? 400 : 500;
        jsonResponse(res, status, { error: message });
      }
      return;
    }

    // GET /api/archive — tombstones of removed sessions, newest last.
    // env is stripped: it can carry API keys and only revive (server-side)
    // needs it.
    if (path === '/api/archive' && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      if (sessionId && !/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) throw new BadRequestError('Invalid session ID');
      const records = await this.store.listArchived();
      const archived = (sessionId ? records.filter(row => row.id === sessionId).slice(-1) : records).map((record) => {
        const sanitized = { ...record };
        delete sanitized.env;
        delete sanitized.previewSource;
        return sanitized;
      });
      jsonResponse(res, 200, { archived });
      return;
    }

    // GET /api/inbox/resolve?conversation=<id> — ftown session id for an agent
    // conversation id (fallback for hooks missing FTOWN_SESSION_ID).
    if (path === '/api/inbox/resolve' && req.method === 'GET') {
      const conversation = url.searchParams.get('conversation');
      if (!conversation) {
        jsonResponse(res, 400, { error: 'Missing conversation' });
        return;
      }
      const sessionId = resolveSessionIdByConversation(conversation);
      if (!sessionId) {
        jsonResponse(res, 404, { error: 'Unknown conversation' });
        return;
      }
      jsonResponse(res, 200, { sessionId });
      return;
    }

    if (await this.dispatchCoordinationRoutes(req, res, path, url)) return;

    const parentAttentionMatch = path.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/attention\/([A-Za-z0-9_-]{1,100})\/(answer|escalate)$/);
    if (parentAttentionMatch) {
      await this.handleParentAttentionAction(
        req,
        res,
        parentAttentionMatch[1],
        parentAttentionMatch[2],
        parentAttentionMatch[3] as 'answer' | 'escalate',
      );
      return;
    }

    const receivedMatch = path.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/attention\/([A-Za-z0-9_-]{1,100})\/received$/);
    if (receivedMatch) {
      const [, id, eventId] = receivedMatch;
      if (req.method !== 'POST') { jsonResponse(res, 405, { error: 'Method not allowed' }); return; }
      if (this.readCallerSessionId(req) !== id) { jsonResponse(res, 403, { error: 'Only the session itself can do this', code: 'forbidden' }); return; }
      if (!await this.store.loadSession(id)) { jsonResponse(res, 404, { error: 'Session not found', code: 'unknown_session' }); return; }
      if (!this.attention) { jsonResponse(res, 503, { error: 'Attention store not ready', code: 'attention_not_ready' }); return; }
      jsonResponse(res, 200, { delivery: await this.attention.received(id, eventId,
        commit => this.mail.takeBackMail(id, answerMailKey(eventId), ANSWER_ALREADY_RECEIVED, commit)) });
      return;
    }
    const attentionMatch = path.match(/^\/api\/sessions\/([a-zA-Z0-9_-]+)\/attention(?:\/([A-Za-z0-9_-]+))?$/);
    if (attentionMatch) {
      const id = attentionMatch[1];
      const session = await this.store.loadSession(id);
      if (!session) { jsonResponse(res, 404, { error: 'Session not found', code: 'unknown_session' }); return; }
      if (!this.attention) { jsonResponse(res, 503, { error: 'Attention store not ready', code: 'attention_not_ready' }); return; }
      const attentionSub = attentionMatch[2];
      const attentionAction = attentionSub === 'ack' || attentionSub === 'resolve' ? attentionSub : undefined;
      if (attentionSub === 'routed') {
        if (req.method !== 'GET') { jsonResponse(res, 405, { error: 'Method not allowed' }); return; }
        const caller = this.readCallerSessionId(req);
        if (caller !== id) {
          jsonResponse(res, 403, { error: 'Only the parent session can do this', code: 'forbidden' });
          return;
        }
        const sessions = await this.store.listSessions();
        const items: Array<{ sessionId: string; sessionName: string; event: AttentionItem }> = [];
        for (const child of sessions) {
          if (child.parentSessionId !== id || child.id === id) continue;
          const routed = await this.attention.listRouted(child.id);
          for (const event of routed) items.push({ sessionId: child.id, sessionName: child.name, event });
        }
        const principal = sessionRequestPrincipal.getStore();
        const unavailable: string[] = [];
        if (principal?.endpoint.kind === 'local-cli' && this.peerControl) {
          const peers = await this.peerControl.list();
          await Promise.all(peers.map(async peer => {
            try {
              const result = await this.peerControl!.http(peer.bridgeId, 'GET', '/api/team-questions?parent=' + encodeURIComponent(id), undefined, 6_000);
              const body = result.body as {items?: typeof items} | null;
              if (result.status !== 200 || !Array.isArray(body?.items)) throw new Error();
              items.push(...body.items.filter(row => row.event?.routedTo === id && row.event.route === 'parent'));
            } catch { unavailable.push(peer.bridgeId); }
          }));
        }
        jsonResponse(res, 200, { items, ...(unavailable.length ? {unavailable} : {}) });
        return;
      }
      if (attentionSub === 'ask') {
        if (req.method !== 'POST') { jsonResponse(res, 405, { error: 'Method not allowed' }); return; }
        if (session.status !== 'running' && session.status !== 'pending') {
          jsonResponse(res, 409, { error: 'Session is not active', code: 'session_not_active' }); return;
        }
        const body = await parseBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).some((key) => !['toolName', 'toolUseId', 'toolInput', 'to'].includes(key))) throw new BadRequestError('Invalid ask arguments');
        if (typeof body.toolName !== 'string' || !body.toolName.trim() || body.toolName.length > 200) throw new BadRequestError('Invalid toolName');
        if (typeof body.toolUseId !== 'string' || !body.toolUseId.trim() || body.toolUseId.length > 200) throw new BadRequestError('Invalid toolUseId');
        const to = this.readAttentionTarget(body);
        const { route, parent } = await this.resolveAttentionRouting(session, to);
        const toolData = { tool_name: body.toolName, tool_use_id: body.toolUseId, tool_input: body.toolInput };
        const hold = route === 'parent' ? this.beginParentPushHold(id) : undefined;
        let suppressItemId: string | undefined;
        try {
          const { item, created } = await this.attention!.recordDetailed(id, 'PreToolUse', toolData);
          // When ftown's ordinary (async) PreToolUse hook is missing or late, this is the only signal the UI gets.
          // Same stamped payload as /hook; deduped asks publish nothing, and the agent is not marked busy.
          // Only a newly created parent-routed item skips that notice and the push.
          let responseItem = item;
          if (item && created) {
            const applied = await this.applyParentRoute(session, item, created, route, parent);
            responseItem = applied.item;
            suppressItemId = applied.suppressPushId;
            if (!applied.skipNotice) {
              this.emit('event', { sessionId: id, eventName: 'PreToolUse', source: 'api', data: {
                hook_event_name: 'PreToolUse', ...toolData,
                attentionId: applied.item.id, attentionSequence: applied.item.sequence, attentionCreatedAt: applied.item.createdAt,
              } } as HookEvent);
            }
            if (session.parentSessionId) {
              await this.getCoordination()?.emit(session, 'attention', applied.item.title, applied.item.id);
            }
          }
          jsonResponse(res, 200, { event: responseItem && responseItem.prompt ? responseItem : null });
        } finally {
          if (hold !== undefined) this.finishParentPushHold(id, hold, suppressItemId);
        }
        return;
      }
      if (attentionSub && !attentionAction) {
        if (req.method !== 'GET') { jsonResponse(res, 405, { error: 'Method not allowed' }); return; }
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(attentionSub)) throw new BadRequestError('Invalid attention id');
        const raw = url.searchParams.get('waitSeconds');
        if (raw !== null && (!/^\d+$/.test(raw) || Number(raw) > ATTENTION_ITEM_WAIT_MAX_SECONDS)) throw new BadRequestError('Invalid waitSeconds');
        const waitSeconds = raw === null ? 0 : Number(raw);
        // Only the session itself can say that the answer reached it.
        const reader: AttentionReader = !url.searchParams.has('receipt') ? 'older'
          : url.searchParams.get('receipt') === '1' && this.readCallerSessionId(req) === id ? 'session' : 'onlooker';
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.on('close', cancel);
        if (res.destroyed) controller.abort();
        try {
          const item = await this.attention.waitForItem(id, attentionSub, waitSeconds * 1000, controller.signal, reader);
          const answerMail = reader === 'session' && item.answer?.delivery === 'mail' ? await this.mailStore?.stateOf(id, answerMailKey(attentionSub)) ?? 'handed_over' : undefined;
          if (!res.destroyed) jsonResponse(res, 200, { event: item, ...(answerMail && { answerMail }) });
        } finally { res.off('close', cancel); }
        return;
      }
      if (!attentionSub && req.method === 'POST') {
        if (session.status !== 'running' && session.status !== 'pending') {
          jsonResponse(res, 409, { error: 'Session is not active', code: 'session_not_active' }); return;
        }
        const body = await parseBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).some((key) => !['title', 'message', 'questions', 'to'].includes(key))) throw new BadRequestError('Invalid attention arguments');
        if (typeof body.message !== 'string' || !body.message.trim() || body.message.trim().length > 2000) throw new BadRequestError('Invalid attention message');
        if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200)) throw new BadRequestError('Invalid attention title');
        const to = this.readAttentionTarget(body);
        const title = sanitizeAttentionText(typeof body.title === 'string' ? body.title : 'Session needs your input', 200);
        const message = sanitizeAttentionText(body.message, 2000);
        if (!title || !message) throw new BadRequestError('Attention text must not be empty');
        let prompt: AttentionPrompt | undefined;
        if (body.questions !== undefined) {
          const parsed = parseAttentionPrompt(body.questions, 'mail');
          if (!parsed.ok) { jsonResponse(res, 400, { error: parsed.error, code: 'invalid_prompt' }); return; }
          prompt = parsed.value;
        }
        const { route, parent } = await this.resolveAttentionRouting(session, to);
        const hold = route === 'parent' ? this.beginParentPushHold(id) : undefined;
        let suppressItemId: string | undefined;
        try {
          const event = await this.attention!.record(id, 'Notification', { notification_type: 'agent_needs_input', title, message }, prompt ? { prompt } : undefined);
          if (!event) throw new AttentionError('attention_storage_error', 'Attention history could not be persisted', 500);
          // record() only reports the item. A newly created row starts at one occurrence;
          // a repeat increments it and must keep the route it already has.
          const applied = await this.applyParentRoute(session, event, event.occurrences === 1, route, parent);
          suppressItemId = applied.suppressPushId;
          // Durable commit precedes publication; the live stream carries only
          // the sanitized request and its exact committed record identifier.
          // A new parent-routed item skips the dashboard notice. A repeat keeps
          // its stored route, so a human-routed repeat still publishes.
          if (!applied.skipNotice) {
            this.emit('event', { sessionId: id, eventName: 'Notification', source: 'api', data: {
              notification_type: 'agent_needs_input', title: applied.item.title, message: applied.item.message, notification_id: applied.item.id,
              attentionId: applied.item.id, attentionSequence: applied.item.sequence, attentionCreatedAt: applied.item.createdAt,
              ...(applied.item.prompt ? { attentionPrompt: applied.item.prompt } : {}),
            } });
          }
          if (session.parentSessionId) {
            await this.getCoordination()?.emit(session, 'attention', applied.item.title, applied.item.id);
          }
          jsonResponse(res, 200, { event: applied.item });
        } finally {
          if (hold !== undefined) this.finishParentPushHold(id, hold, suppressItemId);
        }
        return;
      }
      if (!attentionSub && req.method === 'GET') {
        const integer = (name: string, fallback: number, maximum: number) => {
          const raw = url.searchParams.get(name);
          if (raw === null) return fallback;
          if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > maximum) throw new BadRequestError(`Invalid ${name}`);
          return Number(raw);
        };
        const limit = integer('limit', 50, 100);
        if (limit < 1) throw new BadRequestError('Invalid limit');
        const waitSeconds = integer('waitSeconds', 0, 25);
        const includeResolved = url.searchParams.get('includeResolved');
        const actionableOnly = url.searchParams.get('actionableOnly');
        if ((includeResolved !== null && !['true', 'false'].includes(includeResolved)) || (actionableOnly !== null && !['true', 'false'].includes(actionableOnly))) throw new BadRequestError('Invalid attention filter');
        const options = { cursor: url.searchParams.get('cursor') ?? undefined, limit, includeResolved: includeResolved === 'true', actionableOnly: actionableOnly === 'true' };
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.on('close', cancel);
        if (res.destroyed) controller.abort();
        try {
          const page = waitSeconds ? await this.attention.wait(id, options, waitSeconds, controller.signal) : await this.attention.list(id, options);
          if (!res.destroyed) {
            // Removal during a wait is an unknown session, never an empty recovered inbox.
            if (!await this.store.loadSession(id)) { jsonResponse(res, 404, { error: 'Session not found', code: 'unknown_session' }); return; }
            jsonResponse(res, 200, page);
          }
        } finally { res.off('close', cancel); }
        return;
      }
      if (attentionAction && req.method === 'POST') {
        const body = await parseBody(req);
        const ids = body.eventIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id))) throw new BadRequestError('Invalid attention IDs');
        if (Object.keys(body).some((key) => !['eventIds', ...(attentionAction === 'resolve' ? ['reason'] : [])].includes(key))) throw new BadRequestError('Unknown attention argument');
        if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500)) throw new BadRequestError('Invalid resolution reason');
        jsonResponse(res, 200, { events: await this.attention.mutate(id, ids as string[], attentionAction, body.reason as string | undefined) });
        return;
      }
      jsonResponse(res, 405, { error: 'Method not allowed' }); return;
    }

    const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
    const sessionReviveMatch = path.match(/^\/api\/sessions\/([^/]+)\/revive$/);
    const sessionScreenMatch = path.match(/^\/api\/sessions\/([^/]+)\/screen$/);
    const sessionGrepMatch = path.match(/^\/api\/sessions\/([^/]+)\/grep$/);
    const sessionKeysMatch = path.match(/^\/api\/sessions\/([^/]+)\/keys$/);
    const sessionMessageMatch = path.match(/^\/api\/sessions\/([^/]+)\/message$/);
    const sessionInboxMatch = path.match(/^\/api\/sessions\/([^/]+)\/inbox$/);
    const sessionInboxAckMatch = path.match(/^\/api\/sessions\/([^/]+)\/inbox\/ack$/);
    const sessionInboxChunkMatch = path.match(/^\/api\/sessions\/([^/]+)\/inbox\/([^/]+)\/chunk$/);
    const sessionResizeMatch = path.match(/^\/api\/sessions\/([^/]+)\/resize$/);
    const sessionRunningMatch = path.match(/^\/api\/sessions\/([^/]+)\/running$/);
    const sessionUsageMatch = path.match(/^\/api\/sessions\/([^/]+)\/usage$/);
    const sessionPreviewMatch = path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/preview$/);
    const sessionChatMatch = path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/preview-chat(?:\/(send|reply))?$/);
    const sessionCardMatch = path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/card$/);
    const sessionBoardMatch = path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/board$/);
    const sessionEventsMatch = path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/events$/);

    if (sessionCardMatch) {
      const coordination = this.getCoordination();
      if (!coordination) { jsonResponse(res, 503, { error: 'Server not ready' }); return; }
      const id = sessionCardMatch[1];
      if ([...url.searchParams.keys()].length > 0) throw new BadRequestError('Unknown query parameter');
      if (req.method === 'GET') {
        const card = await coordination.board.card(id);
        if (!card) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
        jsonResponse(res, 200, card);
        return;
      }
      if (req.method === 'PUT') {
        const body = await parseBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new BadRequestError('Card update must be an object');
        }
        const rawBody = body as Record<string, unknown>;
        const peer = sessionRequestPrincipal.getStore()?.endpoint.kind === 'bridge';
        const claimed = rawBody.parentSessionId;
        if (peer) delete rawBody.parentSessionId;
        const keys = Object.keys(rawBody);
        if (keys.length === 0) throw new BadRequestError('Empty card update');
        for (const key of keys) {
          if (!['state', 'headline', 'progress', 'blockedOn', 'next', 'force'].includes(key)) {
            throw new BadRequestError(`Unknown card field: ${key}`);
          }
        }
        if ('force' in rawBody && typeof rawBody.force !== 'boolean') {
          throw new BadRequestError('force must be a boolean');
        }
        const force = rawBody.force === true;
        const patch = { ...rawBody };
        delete patch.force;
        if (Object.keys(patch).length === 0) {
          throw new BadRequestError('Empty card update');
        }
        const targetSession = await this.store?.loadSession(id);
        if (!targetSession) {
          jsonResponse(res, 404, { error: 'Session not found' });
          return;
        }
        const callerId = peer ? this.peerParent(targetSession, claimed)
          : !targetSession.parentBridgeId || targetSession.parentBridgeId === targetSession.bridgeId ? this.readCallerSessionId(req) : undefined;
        const forcedByParent =
          force &&
          Boolean(callerId && targetSession.parentSessionId && callerId === targetSession.parentSessionId);
        if (targetSession.requireGreenPr && patch.state === 'done' && !forcedByParent) {
          if (!targetSession.pullRequestUrl) {
            jsonResponse(res, 409, { error: 'Cannot mark card done: linked PR required' });
            return;
          }
          let pr: { status: { state: string }; fresh: boolean } | null = null;
          const cardBefore = JSON.stringify(targetSession.card);
          // It ends when the caller has gone, and before a caller on another computer gives up.
          const wait = new AbortController(), end = () => wait.abort(), limit = setTimeout(end, CARD_WAIT_MS);
          this.cardWaits.add(wait);
          // An update can have begun while the session was loaded.
          if (!this.cardWaitOpen()) end();
          res.once('close', end);
          try {
            pr = await coordination.prStatusFresh(targetSession.pullRequestUrl, wait.signal);
          } catch {
            pr = null;
          } finally {
            clearTimeout(limit);
            res.off('close', end);
            this.cardWaits.delete(wait);
          }
          if (wait.signal.aborted && pr) pr.fresh = false;
          if (pr && !pr.fresh) {
            jsonResponse(res, 409, { error: 'Checking PR status, retry in ~1 min' });
            return;
          }
          const prState = pr?.status.state ?? 'unknown';
          if (prState !== 'passed' && prState !== 'merged') {
            jsonResponse(res, 409, { error: `PR checks are ${prState}; wait for green` });
            return;
          }
          // The answer can take a while. It is for the pull request and the card of that moment only.
          const current = await this.store?.loadSession(id);
          if (!current) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
          if (current.pullRequestUrl !== targetSession.pullRequestUrl || (JSON.stringify(current.card) !== cardBefore && current.card?.state !== 'done')) {
            jsonResponse(res, 409, { error: 'The card or its pull request changed meanwhile; look at it and try again' });
            return;
          }
        }
        try {
          await coordination.cards.set(id, patch as CardPatch);
        } catch (err) {
          if (err instanceof CardValidationError) {
            jsonResponse(res, 400, { error: err.message });
            return;
          }
          if (err instanceof Error && err.message === 'Session not found') {
            jsonResponse(res, 404, { error: 'Session not found' });
            return;
          }
          throw err;
        }
        if (targetSession.requireGreenPr && patch.state === 'done' && forcedByParent) {
          await coordination.emit(targetSession, 'status', `done forced by parent (${callerId})`);
        }
        const card = await coordination.board.card(id);
        if (!card) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
        jsonResponse(res, 200, card);
        return;
      }
      if (req.method === 'DELETE') {
        const body = await parseBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
          throw new BadRequestError('Unexpected request body');
        }
        const session = await this.store.loadSession(id);
        if (!session) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
        await coordination.cards.clear(id);
        jsonResponse(res, 200, { ok: true });
        return;
      }
      jsonResponse(res, 405, { error: 'Method not allowed' });
      return;
    }

    if (sessionBoardMatch) {
      const coordination = this.getCoordination();
      if (!coordination) { jsonResponse(res, 503, { error: 'Server not ready' }); return; }
      if (req.method !== 'GET') { jsonResponse(res, 405, { error: 'Method not allowed' }); return; }
      const id = sessionBoardMatch[1];
      for (const key of url.searchParams.keys()) {
        if (key !== 'since' && key !== 'ready' && key !== 'all') {
          throw new BadRequestError(`Unknown query parameter: ${key}`);
        }
        if (url.searchParams.getAll(key).length > 1) {
          throw new BadRequestError(`Duplicate query parameter: ${key}`);
        }
      }
      let since: number | undefined;
      const rawSince = url.searchParams.get('since');
      if (rawSince !== null) {
        if (!/^\d{1,12}$/.test(rawSince) || !Number.isSafeInteger(Number(rawSince))) {
          throw new BadRequestError('Invalid since');
        }
        since = Number(rawSince);
      }
      let ready: boolean | undefined;
      const rawReady = url.searchParams.get('ready');
      if (rawReady !== null) {
        if (!['1', '0', 'true', 'false'].includes(rawReady)) {
          throw new BadRequestError('Invalid ready');
        }
        ready = rawReady === '1' || rawReady === 'true';
      }
      let all: boolean | undefined;
      const rawAll = url.searchParams.get('all');
      if (rawAll !== null) {
        if (!['1', '0', 'true', 'false'].includes(rawAll)) {
          throw new BadRequestError('Invalid all');
        }
        all = rawAll === '1' || rawAll === 'true';
      }
      try {
        const board = await coordination.board.board({
          sessionId: id,
          ...(since !== undefined ? { since } : {}),
          ...(ready !== undefined ? { ready } : {}),
          ...(all !== undefined ? { all } : {}),
        });
        jsonResponse(res, 200, board);
      } catch (err) {
        if (err instanceof Error && err.message === 'Session not found') {
          jsonResponse(res, 404, { error: 'Session not found' });
          return;
        }
        throw err;
      }
      return;
    }

    if (sessionEventsMatch) {
      const coordination = this.getCoordination();
      if (!coordination) { jsonResponse(res, 503, { error: 'Server not ready' }); return; }
      if (req.method !== 'GET') { jsonResponse(res, 405, { error: 'Method not allowed' }); return; }
      const id = sessionEventsMatch[1];
      for (const key of url.searchParams.keys()) {
        if (key !== 'since' && key !== 'limit' && key !== 'waitSeconds') {
          throw new BadRequestError(`Unknown query parameter: ${key}`);
        }
        if (url.searchParams.getAll(key).length > 1) {
          throw new BadRequestError(`Duplicate query parameter: ${key}`);
        }
      }
      let since: number | undefined;
      const rawSince = url.searchParams.get('since');
      if (rawSince !== null) {
        if (!/^\d{1,12}$/.test(rawSince) || !Number.isSafeInteger(Number(rawSince))) {
          throw new BadRequestError('Invalid since');
        }
        since = Number(rawSince);
      }
      let limit: number | undefined;
      const rawLimit = url.searchParams.get('limit');
      if (rawLimit !== null) {
        if (!/^\d{1,12}$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit))) {
          throw new BadRequestError('Invalid limit');
        }
        limit = Number(rawLimit);
        if (limit < 1 || limit > 500) {
          throw new BadRequestError('Invalid limit');
        }
      }
      let waitSeconds: number | undefined;
      const rawWait = url.searchParams.get('waitSeconds');
      if (rawWait !== null) {
        if (!/^\d{1,12}$/.test(rawWait) || !Number.isSafeInteger(Number(rawWait))) {
          throw new BadRequestError('Invalid waitSeconds');
        }
        waitSeconds = Number(rawWait);
        if (waitSeconds > 300) {
          throw new BadRequestError('Invalid waitSeconds');
        }
      }
      const session = await this.store.loadSession(id);
      if (!session) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
      const known = await this.rememberedPeerSessions?.() as Session[] | undefined;
      const rootId = boardManagerId(session, await this.store.listSessions(), known?.some(s => s.parentSessionId === session.id && s.parentBridgeId === session.bridgeId));
      if (waitSeconds && waitSeconds > 0) {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.on('close', cancel);
        if (res.destroyed) controller.abort();
        try {
          let page = await coordination.events.wait(rootId, since ?? 0, waitSeconds * 1000, controller.signal);
          if (limit !== undefined && page.events.length > limit) {
            const sliced = page.events.slice(0, limit);
            page = { ...page, events: sliced, cursor: sliced[sliced.length - 1].seq };
          }
          jsonResponse(res, 200, page);
        } finally {
          res.off('close', cancel);
        }
        return;
      }
      const page = await coordination.events.read(rootId, {
        ...(since !== undefined ? { since } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      jsonResponse(res, 200, page);
      return;
    }

    if (sessionChatMatch) {
      const controller = this.getSessionController();
      if (!controller) { jsonResponse(res, 503, { error: 'Conversation unavailable', code: 'unavailable' }); return; }
      const [, sessionId, action] = sessionChatMatch;
      let result;
      if (!action && req.method === 'GET') {
        if ([...url.searchParams.keys()].some(key => key !== 'cursor') || url.searchParams.getAll('cursor').length > 1) { jsonResponse(res, 400, { error: 'Invalid conversation request', code: 'invalid' }); return; }
        result = await controller.listPreviewChat(sessionId, url.searchParams.get('cursor') ?? undefined);
      } else if (action && req.method === 'POST' && !url.search) {
        const body = await parseBody(req);
        if (Object.keys(body).sort().join(',') !== 'id,text' || typeof body.id !== 'string' || typeof body.text !== 'string') { jsonResponse(res, 400, { error: 'Invalid conversation request', code: 'invalid' }); return; }
        result = action === 'send' ? await controller.sendPreviewChat(sessionId, { id: body.id, text: body.text }) : await controller.replyPreviewChat(sessionId, { id: body.id, text: body.text });
      } else { jsonResponse(res, 400, { error: 'Invalid conversation request', code: 'invalid' }); return; }
      if (result.ok) { jsonResponse(res, 200, 'page' in result ? result.page : result.result); return; }
      const status = { invalid: 400, too_large: 413, not_found: 404, not_running: 409, unsupported: 409, conflict: 409, capacity_exceeded: 429, unavailable: 503 }[result.code];
      jsonResponse(res, status, { error: result.message, code: result.code }); return;
    }

    if (sessionPreviewMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      const controller = this.getSessionController();
      if (!controller) { jsonResponse(res, 503, { error: 'Server not ready' }); return; }
      const body = await parseBody(req);
      if (req.method === 'PUT') {
        if (Object.keys(body).some((key) => key !== 'paths' && key !== 'mode') || !('paths' in body) || !Array.isArray(body.paths) || body.paths.length < 1 || body.paths.length > PREVIEW_MAX_INPUTS || body.paths.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
          jsonResponse(res, 400, { error: 'Invalid preview request' }); return;
        }
        const mode = body.mode;
        if (mode !== undefined && mode !== 'replace' && mode !== 'add') {
          jsonResponse(res, 400, { error: 'Invalid preview request' }); return;
        }
        const result = mode === 'add' ? await controller.addPreview(sessionPreviewMatch[1], body.paths) : await controller.setPreview(sessionPreviewMatch[1], body.paths);
        if (!result.ok) { jsonResponse(res, result.code === 'not_found' ? 404 : result.code === 'too_large' ? 413 : 400, { error: result.message }); return; }
        jsonResponse(res, 200, { session: toWireSession(result.session), ...(result.note && { note: result.note }) }); return;
      }
      if (Object.keys(body).some((key) => key !== 'names')) {
        jsonResponse(res, 400, { error: 'Invalid preview request' }); return;
      }
      if (body.names === undefined || (Array.isArray(body.names) && body.names.length === 0)) {
        const result = await controller.clearPreview(sessionPreviewMatch[1]);
        if (!result.ok) { jsonResponse(res, result.code === 'not_found' ? 404 : 400, { error: result.message }); return; }
        jsonResponse(res, 200, { session: toWireSession(result.session) }); return;
      }
      if (!Array.isArray(body.names) || body.names.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
        jsonResponse(res, 400, { error: 'Invalid preview request' }); return;
      }
      const result = await controller.removePreview(sessionPreviewMatch[1], body.names);
      if (!result.ok) { jsonResponse(res, result.code === 'not_found' ? 404 : result.code === 'too_large' ? 413 : 400, { error: result.message }); return; }
      jsonResponse(res, 200, { session: toWireSession(result.session) }); return;
    }

    const handoffMatch = path.match(/^\/api\/sessions\/([^/]+)\/handoff$/);
    if (handoffMatch && req.method === 'POST') {
      if (!this.handoffSession) { jsonResponse(res, 503, { error: 'Server not ready' }); return; }
      const body = await parseBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        jsonResponse(res, 400, { error: 'Invalid handoff request' });
        return;
      }
      for (const key of Object.keys(body)) {
        if (key !== 'shellType' && key !== 'model' && key !== 'name') {
          jsonResponse(res, 400, { error: `Unknown field: ${key}` });
          return;
        }
      }
      if (body.model !== undefined && typeof body.model !== 'string') { jsonResponse(res, 400, { error: 'Invalid model' }); return; }
      if (body.name !== undefined && typeof body.name !== 'string') { jsonResponse(res, 400, { error: 'Invalid name' }); return; }
      const shellType = body.shellType === undefined ? undefined : normalizeShellType(body.shellType);
      const id = handoffMatch[1];
      const existing = await (this.getSessionController()?.get(id) ?? this.store?.loadSession(id) ?? null);
      if (!existing) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
      try {
        const result = await this.handoffSession(id, {
          ...(shellType ? { shellType } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
        });
        jsonResponse(res, 200, { session: toWireSession(result.session) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        jsonResponse(res, message.startsWith('Session not found') ? 404 : 500, { error: message });
      }
      return;
    }

    // Lifecycle routes use the same controller as dashboard RPC.
    const lifecycleMatch = path.match(/^\/api\/sessions\/([^/]+)\/(stop|retry)$/);
    if (lifecycleMatch && req.method === 'POST') {
      const controller = lifecycleMatch[2] === 'stop' ? this.lifecycleController : this.getSessionController();
      if (!controller) { jsonResponse(res, 503, { error: 'Server not ready' }); return; }
      const id = lifecycleMatch[1];
      if (!await controller.get(id)) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
      if (lifecycleMatch[2] === 'stop') {
        const result = await controller.stop(id);
        jsonResponse(res, result.error ? 409 : 200, result);
      } else {
        const result = await controller.retry(id);
        if (result.ok) jsonResponse(res, 200, { session: toWireSession(result.session) });
        else jsonResponse(res, result.code === AUTOMATION_REMOVED_CODE ? 410 : result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400, { error: result.message, ...(result.code === AUTOMATION_REMOVED_CODE ? { code: AUTOMATION_REMOVED_CODE } : {}) });
      }
      return;
    }

    // GET /api/sessions/:id
    if (sessionMatch && req.method === 'GET') {
      const sessionId = sessionMatch[1];
      const moving = this.sessionDeps?.hierarchyWrites?.isMoving(sessionId);
      const session = await (this.getSessionController()?.get(sessionId) ?? this.store.loadSession(sessionId));
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }
      jsonResponse(res, 200, { session: toWireSession(session), ...(moving || this.sessionDeps?.hierarchyWrites?.isMoving(sessionId) ? { hierarchyChanging: true } : {}), capabilities: {
        ...(this.attention ? { attention: { version: 1, request: true, prompt: true } } : {}),
        sessionMetadata: { pullRequest: true, preview: true },
      } });
      return;
    }

    // DELETE /api/sessions/:id — remove the session (archived as a tombstone)
    if (sessionMatch && req.method === 'DELETE') {
      const sessionId = sessionMatch[1];

      const controller = this.getSessionController();
      if (!controller) {
        jsonResponse(res, 503, { error: 'Server not ready' });
        return;
      }

      const session = await controller.get(sessionId);
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }

      const worktreeValues = url.searchParams.getAll('worktree');
      if (worktreeValues.length > 1) throw new BadRequestError('Invalid worktree mode');
      let worktreeMode: 'auto' | 'keep' | 'force' = 'auto';
      if (worktreeValues.length === 1) {
        const mode = worktreeValues[0];
        if (mode !== 'keep' && mode !== 'force') throw new BadRequestError('Invalid worktree mode');
        worktreeMode = mode;
      }

      const removed = await controller.remove(sessionId, undefined, worktreeMode);
      if (removed.error) { jsonResponse(res, 409, { error: removed.error }); return; }
      this.mail.markSessionEnded(sessionId);

      jsonResponse(res, 200, {
        removed: true,
        sessionId,
        ...(removed.worktreeOutcome ? { worktreeOutcome: removed.worktreeOutcome } : {}),
      });
      return;
    }

    // POST /api/sessions/:id/revive — recreate a removed session from its tombstone
    if (sessionReviveMatch && req.method === 'POST') {
      const sessionId = sessionReviveMatch[1];

      if (!this.sessionDeps) {
        jsonResponse(res, 503, { error: 'Session factory not ready' });
        return;
      }

      const archived = await this.store.listArchived();
      // Newest tombstone wins when a session was removed and revived repeatedly.
      const tombstone = archived.filter((record) => record.id === sessionId).pop();
      if (!tombstone) {
        jsonResponse(res, 404, { error: 'Archived session not found' });
        return;
      }

      if (isRetiredAutomationSession(tombstone)) {
        jsonResponse(res, 410, { code: AUTOMATION_REMOVED_CODE, error: AUTOMATION_REMOVED_MESSAGE });
        return;
      }

      const sessions = await this.store.listSessions();
      // Revive can mint several store sessions sharing one agent id over time,
      // so every match must be checked, not just the first. isRunning only
      // reflects attached PTYs; a live tmux session the bridge has not (yet)
      // reattached — restart window, failed reattach — counts as running too,
      // as does a store record still marked running before resurrection runs.
      const isLive = (s: Session): boolean =>
        this.runner
          ? this.runner.isRunning(s.id) || this.runner.hasTmuxSession(s.id) || s.status === 'running'
          : s.status === 'running';
      const conflict = sessions.find(
        (s) =>
          ((tombstone.claudeSessionId && s.claudeSessionId === tombstone.claudeSessionId) ||
            (tombstone.cursorSessionId && s.cursorSessionId === tombstone.cursorSessionId) ||
            (tombstone.codexSessionId && s.codexSessionId === tombstone.codexSessionId) ||
            (tombstone.piSessionId && s.shellType === tombstone.shellType && s.piSessionId === tombstone.piSessionId) ||
            (tombstone.opencodeSessionId &&
              s.opencodeSessionId === tombstone.opencodeSessionId) ||
            (tombstone.museSessionId &&
              s.museSessionId === tombstone.museSessionId) ||
            (tombstone.grokSessionId &&
              s.grokSessionId === tombstone.grokSessionId) ||
            (tombstone.antigravitySessionId &&
              s.antigravitySessionId === tombstone.antigravitySessionId)) &&
          isLive(s),
      );
      if (conflict) {
        jsonResponse(res, 409, {
          error: `Session ${conflict.id} is already running with the same agent session id`,
        });
        return;
      }

      let parentSessionId = tombstone.parentSessionId;
      const remoteParent = tombstone.parentBridgeId && tombstone.parentBridgeId !== tombstone.bridgeId;
      if (parentSessionId && !remoteParent && !await this.store.loadSession(parentSessionId)) parentSessionId = undefined;

      // Custom-command tombstones (command override at create time) must rerun
      // their command verbatim — the builder would silently swap in a stock
      // claude session. Builder-generated commands are rebuilt by
      // createFtownSession instead, so the tombstone's agent session id is
      // injected as --resume. The classification lives in the session module.
      const { isCustom: isCustomCommand } = deriveRelaunchCommand(tombstone);

      try {
        const session = await createFtownSession(this.sessionDeps, {
          command: isCustomCommand ? tombstone.command : undefined,
          parentBridgeId: tombstone.parentBridgeId,
          projectName: tombstone.projectName || "Unassigned",
          name: tombstone.name,
          workingDir: tombstone.workingDir,
          env: tombstone.env,
          shellType: tombstone.shellType,
          model: tombstone.model,
          effort: tombstone.effort,
          account: tombstone.account,
          allowedAccounts: tombstone.allowedAccounts,
          claudeSessionId: tombstone.claudeSessionId,
          cursorSessionId: tombstone.cursorSessionId,
          codexSessionId: tombstone.codexSessionId,
          piSessionId: tombstone.piSessionId,
          piSessionFile: tombstone.piSessionFile,
          opencodeSessionId: tombstone.opencodeSessionId,
          museSessionId: tombstone.museSessionId,
          grokSessionId: tombstone.grokSessionId,
          antigravitySessionId: tombstone.antigravitySessionId,
          parentSessionId,
        });
        // A builder-managed resumable harness preserves conversation context;
        // custom commands are rerun verbatim and cannot make that guarantee.
        const resumed = archivedSessionWasResumed(tombstone, isCustomCommand);
        jsonResponse(res, 201, { session: toWireSession(session), resumed });
      } catch (err) {
          if (err instanceof ProviderAuthMissingError) {
            const r = providerAuthMissingResponse(err);
            jsonResponse(res, r.status, r.body);
            return;
          }
          if (err instanceof WorkingDirMissingError) {
            const r = workingDirMissingResponse(err);
            jsonResponse(res, r.status, r.body);
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          jsonResponse(res, 500, { error: message });
        }
      return;
    }

    // PATCH /api/sessions/:id — update session metadata
    if (sessionMatch && req.method === 'PATCH') {
      const sessionId = sessionMatch[1];
      const body = await parseBody(req);
      const name = body.name as string | undefined;
      const hasParentField = Object.prototype.hasOwnProperty.call(body, 'parentSessionId');
      const hasPullRequestField = Object.prototype.hasOwnProperty.call(body, 'pullRequestUrl');

      const hasProjectField = Object.prototype.hasOwnProperty.call(body, 'projectName');

      if (name === undefined && !hasParentField && !hasPullRequestField && !hasProjectField) {
        jsonResponse(res, 400, { error: 'Nothing to update' });
        return;
      }

      const controller = this.getSessionController();
      if (!controller) {
        jsonResponse(res, 503, { error: 'Server not ready' });
        return;
      }

      const result = await controller.update(sessionId, {
        ...(name === undefined ? {} : { name }),
        ...(hasParentField ? { parent: { value: body.parentSessionId, bridgeId: typeof body.parentBridgeId === "string" ? body.parentBridgeId : undefined } } : {}),
        ...(hasPullRequestField ? { pullRequestUrl: body.pullRequestUrl as string | null } : {}),
        ...(hasProjectField ? { projectName: body.projectName, ...(body.projectId !== undefined ? { projectId: body.projectId } : {}) } : {}),
      });
      if (!result.ok) {
        jsonResponse(res, result.code === 'not_found' ? 404 : 400, { error: result.message });
        return;
      }

      jsonResponse(res, 200, { session: toWireSession(result.session) });
      return;
    }

    // GET /api/sessions/:id/screen
    if (sessionScreenMatch && req.method === 'GET') {
      const sessionId = sessionScreenMatch[1];
      const session = await this.store.loadSession(sessionId);
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }

      const offset = getQueryInt(url, 'offset', 0);
      const limit = getQueryInt(url, 'limit', 1000);

      if (this.terminalManager && this.terminalManager.has(sessionId)) {
        const screen = this.terminalManager.getScreen(sessionId, offset, limit);
        jsonResponse(res, 200, screen);
        return;
      }

      const log = await this.store.loadTerminalLog(sessionId);
      if (!log || log.length === 0) {
        jsonResponse(res, 200, { lines: [], totalLines: 0, offset, limit });
        return;
      }

      const allLines = log.split('\n');
      const totalLines = allLines.length;
      const lines = allLines.slice(offset, offset + limit);

      jsonResponse(res, 200, { lines, totalLines, offset, limit });
      return;
    }

    // DELETE /api/sessions/:id/screen
    if (sessionScreenMatch && req.method === 'DELETE') {
      const sessionId = sessionScreenMatch[1];
      const session = await this.store.loadSession(sessionId);
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }

      await this.store.clearTerminalLog(sessionId);
      this.terminalManager?.destroy(sessionId);

      jsonResponse(res, 200, { cleared: true });
      return;
    }

    // POST /api/sessions/:id/grep
    if (sessionGrepMatch && req.method === 'POST') {
      const sessionId = sessionGrepMatch[1];
      const session = await this.store.loadSession(sessionId);
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }

      const body = await parseBody(req);
      const pattern = body.pattern as string | undefined;
      if (!pattern) {
        jsonResponse(res, 400, { error: 'Missing pattern' });
        return;
      }

      const offset = typeof body.offset === 'number' ? Math.max(0, body.offset) : 0;
      const limit = typeof body.limit === 'number' ? Math.max(0, body.limit) : 1000;
      const contextLines =
        typeof body.context === 'number' ? Math.max(0, Math.min(10, body.context)) : 0;

      if (pattern.length > 256) {
        jsonResponse(res, 400, { error: 'Pattern too long' });
        return;
      }

      const allLines = this.terminalManager && this.terminalManager.has(sessionId)
        ? this.terminalManager.allLines(sessionId)
        : (await this.store.loadTerminalLog(sessionId)).split('\n');

      let result: Awaited<ReturnType<typeof boundedMatchIndexes>>;
      try {
        result = await boundedMatchIndexes(pattern, allLines);
      } catch (error) {
        if (error instanceof GrepBusyError) {
          jsonResponse(res, 429, { error: 'Too many concurrent searches' });
          return;
        }
        jsonResponse(res, 400, { error: 'Invalid regex pattern' });
        return;
      }
      if (result.status === 'timeout' && result.phase === 'match') {
        jsonResponse(res, 400, { error: 'Pattern too complex' });
        return;
      }
      if (result.status !== 'completed') {
        jsonResponse(res, 503, { error: 'Search worker unavailable' });
        return;
      }

      const matches: { lineNumber: number; text: string; before?: string[]; after?: string[] }[] = [];
      for (const i of result.indexes) {
        const entry: { lineNumber: number; text: string; before?: string[]; after?: string[] } = {
          lineNumber: i + 1,
          text: allLines[i],
        };
        if (contextLines > 0) {
          entry.before = allLines.slice(Math.max(0, i - contextLines), i);
          entry.after = allLines.slice(i + 1, Math.min(allLines.length, i + 1 + contextLines));
        }
        matches.push(entry);
      }

      const totalMatches = matches.length;
      const paginatedMatches = matches.slice(offset, offset + limit);

      jsonResponse(res, 200, { matches: paginatedMatches, totalMatches, offset, limit });
      return;
    }

    // POST /api/sessions/:id/keys
    if (sessionKeysMatch && req.method === 'POST') {
      const sessionId = sessionKeysMatch[1];
      const body = await parseBody(req);
      const keys = body.keys as string | undefined;

      if (!keys) {
        jsonResponse(res, 400, { error: 'Missing keys' });
        return;
      }

      if (!this.runner) {
        jsonResponse(res, 503, { error: 'Runner not available' });
        return;
      }

      const sent = this.runner.write(sessionId, keys);
      if (!sent) {
        jsonResponse(res, 409, { error: 'Session not running' });
        return;
      }

      jsonResponse(res, 200, { sent: true });
      return;
    }

    // POST /api/sessions/:id/message — deliver a short text line into another session's PTY
    if (sessionMessageMatch && req.method === 'POST') {
      const sessionId = sessionMessageMatch[1];
      const body = await parseBody(req);
      const rawText = body.text;

      if (typeof rawText !== 'string' || !rawText.trim()) {
        jsonResponse(res, 400, { error: 'Missing text' });
        return;
      }
      if (rawText.length > MAX_MESSAGE_LENGTH) {
        jsonResponse(res, 400, { error: `Message too long (max ${MAX_MESSAGE_LENGTH} chars)` });
        return;
      }

      const text = sanitizeMessageText(rawText);
      if (!text) {
        jsonResponse(res, 400, { error: 'Message empty after sanitization' });
        return;
      }

      const session = await this.store.loadSession(sessionId);
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }

      if (!this.runner) {
        jsonResponse(res, 503, { error: 'Runner not available' });
        return;
      }
      if (!this.runner.isRunning(sessionId)) {
        jsonResponse(res, 409, { error: 'Session not running' });
        return;
      }

      let sender = 'unknown';
      const from = typeof body.from === 'string' ? body.from.trim() : '';
      if (from) {
        const fromSession = await this.store.loadSession(from);
        if (fromSession) sender = fromSession.name || from.slice(0, 8);
      }

      const wrote = await this.mail.injectPtyLine(session, sender, text);
      if (!wrote) {
        jsonResponse(res, 409, { error: 'Session not running' });
        return;
      }

      jsonResponse(res, 200, { delivered: true, sessionId, from: sender });
      return;
    }

    // GET /api/sessions/:id/inbox/:mailId/chunk — bounded, non-consuming body retrieval.
    if (sessionInboxChunkMatch && req.method === 'GET') {
      await this.handleInboxChunk(res, sessionInboxChunkMatch[1], sessionInboxChunkMatch[2], url);
      return;
    }

    // POST /api/sessions/:id/inbox/ack — acknowledge IDs after consumer output.
    if (sessionInboxAckMatch && req.method === 'POST') {
      await this.handleInboxAck(req, res, sessionInboxAckMatch[1]);
      return;
    }

    // POST /api/sessions/:id/inbox — store mail for a session (long-poll kick or nudge)
    if (sessionInboxMatch && req.method === 'POST') {
      await this.handleInboxPost(req, res, sessionInboxMatch[1]);
      return;
    }

    // GET /api/sessions/:id/inbox — read mail (peek, drain, or long poll)
    if (sessionInboxMatch && req.method === 'GET') {
      await this.handleInboxGet(res, sessionInboxMatch[1], url);
      return;
    }

    // POST /api/sessions/:id/resize
    if (sessionResizeMatch && req.method === 'POST') {
      const sessionId = sessionResizeMatch[1];
      const body = await parseBody(req);
      const cols = typeof body.cols === 'number' ? body.cols : NaN;
      const rows = typeof body.rows === 'number' ? body.rows : NaN;

      if (Number.isNaN(cols) || Number.isNaN(rows)) {
        jsonResponse(res, 400, { error: 'Missing or invalid cols/rows' });
        return;
      }

      if (!this.runner) {
        jsonResponse(res, 503, { error: 'Runner not available' });
        return;
      }

      const resized = this.runner.resize(sessionId, cols, rows);
      if (!resized) {
        jsonResponse(res, 409, { error: 'Session not running' });
        return;
      }

      jsonResponse(res, 200, { resized: true });
      return;
    }

    // GET /api/sessions/:id/usage — per-session token/cost usage
    if (sessionUsageMatch && req.method === 'GET') {
      const controller = this.getSessionController();
      if (!controller) {
        jsonResponse(res, 503, { error: 'Server not ready' });
        return;
      }
      const result = await controller.usage(sessionUsageMatch[1]);
      if (!result.ok) {
        jsonResponse(res, 404, { error: result.message });
        return;
      }
      jsonResponse(res, 200, { usage: result.usage });
      return;
    }

    // GET /api/sessions/:id/running
    if (sessionRunningMatch && req.method === 'GET') {
      const sessionId = sessionRunningMatch[1];
      const session = await this.store.loadSession(sessionId);
      if (!session) {
        jsonResponse(res, 404, { error: 'Session not found' });
        return;
      }

      const managerCheck = url.searchParams.get('for') === 'manager-check';
      const running = managerCheck ? this.canReceive(sessionId) : this.runner ? this.runner.isRunning(sessionId) : false;
      if (managerCheck && this.mayBeRestored(session)) {
        jsonResponse(res, 503, { error: RESTORING });
        return;
      }
      jsonResponse(res, 200, { sessionId, running });
      return;
    }

    jsonResponse(res, 404, { error: 'Not found' });
  }

  /** Queue browser mail using the same durable delivery path as local inbox POST. */
  async enqueueSessionMessage(session: Session, message: string, replyId?: string, eventId?: string): Promise<AcceptMailResult> {
    if (!this.mail.isReady() || !this.mailStore) return { ok: false, error: 'Mail store not ready' };
    if (!replyId) return this.mail.acceptMail(session, { from: 'browser', fromName: 'You', type: 'message', body: message });
    const result = await this.mailStore.appendBrowserReply(session, replyId, message, eventId);
    if (result.ok && result.appended) await this.mail.notifyAccepted(session, result.appended);
    return result;
  }

  /** Queue arbitrary mail (e.g. an attention answer with a threadId) through the durable delivery path. */
  async acceptSessionMail(session: Session, body: Record<string, unknown>, quiet = false): Promise<AcceptMailResult> {
    if (!this.mail.isReady()) return { ok: false, error: 'Mail store not ready' };
    return this.mail.acceptMail(session, body, quiet);
  }

  /** Best-effort child-idle tree event emission. */
  async notifyIdleParent(signal: SubagentIdleSignal, isCurrent: () => boolean): Promise<void> {
    const store = this.store; const runner = this.runner; const bridgeId = this.securityInfo?.bridgeId;
    if (!store || !runner || !bridgeId || !/^[A-Za-z0-9_-]{1,200}$/.test(signal.sessionId) || !isCurrent()) return;
    const child = await store.loadSession(signal.sessionId);
    if (!child || child.id !== signal.sessionId || child.bridgeId !== bridgeId || child.status !== 'running' || child.shellType === 'shell'
      || !child.parentSessionId || child.parentSessionId === child.id || !/^[A-Za-z0-9_-]{1,200}$/.test(child.parentSessionId)) return;
    const parentId = child.parentSessionId;
    if (child.parentBridgeId && child.parentBridgeId !== bridgeId) {
      if (!await this.managerCanAnswer(child)) return;
      const current = await store.loadSession(child.id);
      if (!isCurrent() || current?.status !== 'running' || current.parentSessionId !== parentId
        || current.parentBridgeId !== child.parentBridgeId || !runner.isRunning(current.id)) return;
      await this.getCoordination()?.emit(current, 'idle', (sanitizeAttentionText(current.name, 200) || 'Session') + ' idle for 3m',
        idleWorkRef(signal.workStartedAt, Date.now()));
      return;
    }
    const parent = await store.loadSession(parentId);
    if (!parent || parent.id !== parentId || parent.bridgeId !== bridgeId || parent.status !== 'running' || parent.shellType === 'shell') return;
    const currentParent = await store.loadSession(parentId);
    const currentChild = await store.loadSession(signal.sessionId);
    if (!isCurrent() || !currentChild || currentChild.id !== signal.sessionId || currentChild.bridgeId !== bridgeId || currentChild.status !== 'running'
      || currentChild.shellType === 'shell' || currentChild.parentSessionId !== parentId
      || !currentParent || currentParent.id !== parentId || currentParent.bridgeId !== bridgeId || currentParent.status !== 'running' || currentParent.shellType === 'shell'
      || !runner.isRunning(currentChild.id) || !runner.isRunning(currentParent.id)) return;
    const name = sanitizeAttentionText(currentChild.name, 200) || 'Session';
    if (!isCurrent()) return;
    await this.getCoordination()?.emit(currentChild, 'idle', `${name} idle for 3m`, idleWorkRef(signal.workStartedAt, Date.now()));
  }

  private async handleInboxPost(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    if (!this.store || !this.mail.isReady()) {
      jsonResponse(res, 503, { error: 'Mail store not ready' });
      return;
    }

    const session = await this.store.loadSession(sessionId);
    if (!session) {
      jsonResponse(res, 404, { error: 'Session not found' });
      return;
    }

    const body = await parseBody(req);
    if (body.discussionProject !== undefined && session.projectName !== body.discussionProject) {
      jsonResponse(res, 409, { error: 'Recipient moved out of the project' });
      return;
    }
    const result = await this.mail.acceptMail(session, body);
    if (!result.ok) {
      jsonResponse(res, 400, { error: result.error });
      return;
    }

    jsonResponse(res, 201, { id: result.id });
  }

  private async handleInboxAck(req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
    if (!this.store || !this.mail.isReady()) {
      jsonResponse(res, 503, { error: 'Mail store not ready' });
      return;
    }
    if (!await this.store.loadSession(sessionId)) {
      jsonResponse(res, 404, { error: 'Session not found' });
      return;
    }
    const body = await parseBody(req);
    const rawIds = body && !Array.isArray(body) ? body.ids : undefined;
    const ids = Array.isArray(rawIds)
      ? rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
    if (!body || Array.isArray(body) || Object.keys(body).some(key => key !== 'ids' && key !== 'completionToken') || !Array.isArray(rawIds)
      || ids.length !== rawIds.length || !ids.length || ids.length > 500 || new Set(ids).size !== ids.length) {
      jsonResponse(res, 400, { error: 'Invalid mail IDs (expected 1 to 500 unique nonempty strings)' });
      return;
    }
    if (body.completionToken !== undefined && (typeof body.completionToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.completionToken))) {
      jsonResponse(res, 400, { error: 'Invalid mail completion token' }); return;
    }
    try {
      const acknowledged = await this.mail.acknowledgeMail(sessionId, ids, body.completionToken as string | undefined);
      jsonResponse(res, 200, { acknowledgedIds: acknowledged.map(message => message.id) });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      jsonResponse(res, 400, { error: error.message });
    }
  }

  private async handleInboxChunk(res: ServerResponse, sessionId: string, mailId: string, url: URL): Promise<void> {
    if (!this.store || !this.mail.isReady()) { jsonResponse(res, 503, { error: 'Mail store not ready' }); return; }
    if (!await this.store.loadSession(sessionId)) { jsonResponse(res, 404, { error: 'Session not found' }); return; }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    if ((cursor !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(cursor)) || url.searchParams.getAll('cursor').length > 1
      || [...url.searchParams.keys()].some(key => key !== 'cursor')) {
      jsonResponse(res, 400, { error: 'Invalid mail cursor request' }); return;
    }
    try {
      const chunk = await this.mail.readMailChunk(sessionId, mailId, cursor);
      if (!chunk) { jsonResponse(res, 404, { error: 'Mail not found' }); return; }
      jsonResponse(res, 200, chunk);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      jsonResponse(res, 400, { error: error.message });
    }
  }

  private async handleInboxGet(res: ServerResponse, sessionId: string, url: URL): Promise<void> {
    if (!this.store || !this.mail.isReady()) {
      jsonResponse(res, 503, { error: 'Mail store not ready' });
      return;
    }

    const session = await this.store.loadSession(sessionId);
    if (!session) {
      jsonResponse(res, 404, { error: 'Session not found' });
      return;
    }

    const resultFrom = url.searchParams.get('resultFrom');
    if (resultFrom !== null) {
      if (url.searchParams.get('peek') !== '1' || !/^[A-Za-z0-9_-]{1,200}$/.test(resultFrom)) throw new BadRequestError('Invalid result query');
      jsonResponse(res, 200, { reported: await this.mail.hasResultFrom(sessionId, resultFrom) });
      return;
    }

    try {
      const registration = parseNativeWakeRegistration(url.searchParams);
      if (registration) this.mail.registerNativeWake(session, registration);
    } catch (error) {
      if (!(error instanceof NativeWakeRegistrationError)) throw error;
      jsonResponse(res, error.status, { error: error.message });
      return;
    }

    const peek = getQueryInt(url, 'peek', 0) === 1;
    const all = url.searchParams.get('all') === '1';
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (peek && (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0)) {
      jsonResponse(res, 400, { error: 'Invalid inbox page (positive limit and nonnegative offset required)' });
      return;
    }
    const result = await this.mail.readMail(session, {
      wait: getQueryInt(url, 'wait', 0),
      peek,
      all,
      limit,
      offset,
    }, peek ? undefined : answerReceipt(res));

    if (result.kind === 'immediate') {
      jsonResponse(res, 200, { messages: result.messages, ...(peek ? { moreAvailable: result.moreAvailable ?? false,
        nextOffset: result.nextOffset ?? null, oversizedMessages: result.oversizedMessages ?? [] } : {}) });
      return;
    }

    // Long poll: the promise resolves when mail arrives or the wait elapses.
    // On client disconnect abandon the waiter — the promise then never resolves
    // and no response is written, but the request has to end: an update waits for it.
    const gone = new Promise<null>(end => { res.on('close', () => { result.abandon(); end(null); }); });
    if (res.destroyed) { result.abandon(); return; }
    const messages = await Promise.race([result.messages, gone]);
    if (messages) jsonResponse(res, 200, { messages });
  }

  private async handleHook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const payload = await parseBody(req);
      if (payload.hook_event_name === 'FtownNativeWake') {
        if (!this.store || !this.mailStore) { jsonResponse(res, 503, { error: 'not_ready' }); return; }
        try {
          const result = await nativeWake(payload, { getSession: id => this.store!.loadSession(id),
            register: (session, registration) => this.mail.registerNativeWake(session, registration),
            unread: id => this.mailStore!.listUndelivered(id),
            busy: id => this.mail.isAgentRecentlyBusy(id) });
          jsonResponse(res, 200, result);
        } catch { jsonResponse(res, 409, { error: 'invalid_native_target' }); }
        return;
      }
      if (payload.hook_event_name === 'FtownWakeSubmitted') {
        // Opencode announces the wake before submitting it (same 200 either way).
        // Record only: never forwarded to the dashboard, never attention.
        const submittedId = typeof payload.ftown_session_id === 'string' ? payload.ftown_session_id : undefined;
        const submittedSource = typeof payload.ftown_session_source === 'string' ? payload.ftown_session_source : undefined;
        if (submittedId && submittedSource !== 'workspace' && /^[a-zA-Z0-9_-]+$/.test(submittedId)
          && await this.store?.loadSession(submittedId)) {
          try {
            await this.mail.notePluginHandoff(submittedId);
          } catch (error) {
            console.warn(
              `[LocalApiServer] Failed to note plugin handoff for ${submittedId}:`,
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        jsonResponse(res, 200, { ok: true });
        return;
      }
      // Claude runs StopFailure instead of Stop when a turn ends on an API error. The agent is idle either way.
      const turnFailed = payload.hook_event_name === 'StopFailure';
      if (turnFailed) payload.hook_event_name = 'Stop';
      // Likewise for a tool call that fails: it has finished.
      if (payload.hook_event_name === 'PostToolUseFailure') payload.hook_event_name = 'PostToolUse';
      const hookEventName = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : undefined;
      let ftownSessionId = typeof payload.ftown_session_id === 'string' ? payload.ftown_session_id : undefined;
      let source = typeof payload.ftown_session_source === 'string' ? payload.ftown_session_source : undefined;
      if (!ftownSessionId) {
        const resolved = resolveSessionIdFromHookPayload(payload);
        ftownSessionId = resolved?.sessionId;
        source = resolved?.source;
      }
      if (!ftownSessionId || !hookEventName) { jsonResponse(res, 200, { ok: true }); return; }
      const { ftown_session_id: _, ftown_session_source: __, attentionId: _attentionId,
        attentionSequence: _attentionSequence, attentionCreatedAt: _attentionCreatedAt, ...restWithInjected } = payload;
      // Never trust harness-supplied flags of the bridge.
      const { injected: _incomingInjected, questionsSettled: _incomingSettled, ...rawRest } = restWithInjected;
      // Progress heartbeats carry counts and a short status only.
      const rest = hookEventName === 'FtownProgress' ? sanitizeProgressHook(rawRest) : rawRest;
      const isPromptSubmit = hookEventName === 'UserPromptSubmit' || hookEventName === 'beforeSubmitPrompt';
      const injected = isPromptSubmit && this.mail.isInjectedPrompt(ftownSessionId, rest);
      let committedAttention: AttentionItem | undefined;
      let questionsSettled: boolean | undefined;
      // Workspace fallback can identify a foreign agent in the same directory.
      // Only known explicit/native-attributed sessions may produce authoritative records.
      if (this.attention && source !== 'workspace' && /^[a-zA-Z0-9_-]+$/.test(ftownSessionId) && await this.store?.loadSession(ftownSessionId)) {
        ({ item: committedAttention, questionsSettled } = await this.attention.recordDetailed(ftownSessionId, hookEventName, rest,
          isPromptSubmit ? { promptOrigin: injected ? 'injected' : 'human' } : undefined));
        if (turnFailed) this.emit('turnFailed', { sessionId: ftownSessionId, error: String(payload.error ?? ''), message: String(payload.last_assistant_message ?? '').slice(0, 2000) });
      }
      if (hookEventName === 'UserPromptSubmit' || hookEventName === 'PreToolUse' || hookEventName === 'PostToolUse') this.mail.markAgentBusy(ftownSessionId, hookEventName);
      // A tool waiting on subagents is mid-turn; background jobs leave the agent free for mail.
      else if (hookEventName === 'FtownProgress' && (rest.progress as { kind?: unknown } | undefined)?.kind === 'subagents'
        && progressHookActivity(rest) === 'tool_use') this.mail.markAgentBusy(ftownSessionId, 'PreToolUse');
      else if (hookEventName === 'Stop') this.mail.markAgentIdle(ftownSessionId);
      else if (hookEventName === 'SessionEnd') { this.mail.markAgentIdle(ftownSessionId); this.mail.markSessionEnded(ftownSessionId); }
      const conversationId = payload.conversation_id;
      if (typeof conversationId === 'string' && conversationId && source !== 'workspace') registerSessionConversation(ftownSessionId, conversationId);
      const hookEvent: HookEvent = { sessionId: ftownSessionId, eventName: hookEventName, data: {
        ...rest,
        ...(injected ? { injected: true } : {}),
        ...(questionsSettled === undefined ? {} : { questionsSettled }),
        ...(committedAttention ? { attentionId: committedAttention.id, attentionSequence: committedAttention.sequence, attentionCreatedAt: committedAttention.createdAt } : {}),
      }, source, ...(turnFailed ? { turnFailed } : {}) };
      // Persistence is complete before listeners can publish and before HTTP success.
      this.emit('event', hookEvent);
      jsonResponse(res, 200, { ok: true });
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof AttentionError) jsonResponse(res, error.status, { error: error.message, code: error.code });
      else if (error instanceof BadRequestError) jsonResponse(res, 400, { error: error.message });
      else jsonResponse(res, 500, { error: 'Hook handling failed' });
    }
  }
}
