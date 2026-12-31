import { readRevision, saveInstructions } from './instructions.js';
import { exec } from 'node:child_process';
import { runProjectBoardCommand, type BoardCommandDeps } from './project-board-commands.js';
import { ProjectBoardChanged } from './project-board-store.js';
import { parseSecureEnvelope } from './security/crypto.js';
import { PEER_BROWSER_PACKET, PEER_ROUTE_LIMIT, peerRouteChannel } from './protocol/peer-routing.js';
import { skillsRequest, type SkillService } from './skill-inventory.js';
import { skillChangeRequest, type SkillSharing } from './skill-sharing.js';
import type { PeerControl } from './peer-control.js';
import type { ApplicationJson, DashboardEventPosition, VerifiedApplication } from './security/protocol.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import { ledgerChainPage, ledgerHeadAnswer, parseLedgerChainQuery, parseLedgerHeadQuery, type HeldLedger } from './security/bridge/ledger-rpc.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from './home.js';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { listNativeSessions } from './native-session-list.js';
import { shellEnvironment } from './update-options.js';
import { loadAccounts } from './accounts.js';
import { claudeConfigDir } from './config-dirs.js';
import type { NativeSessionHarness, NativeSessionSummary } from './native-session-list.js';

import { fitSessions, SESSION_LIST_BYTES, SESSION_LIST_MOST_BYTES } from './session-fit.js';
import { prReviewGeneration, toDashboardWireSession } from './session-wire.js';
import { normalizePullRequestUrl } from './pull-request-url.js';
import { toPage, type PullRequestStatusService } from './pull-request-status.js';
import type { PrReviewService, PrReviewRequest, PrReviewChunkRequest } from './pull-request-review-protocol.js';
import { PR_REVIEW_CHUNK_BYTES } from './pull-request-review-protocol.js';
import { InvalidShellTypeError, normalizeShellType, type ShellType } from './harness-registry.js';
import { AccountSelectionError, PlanItemError, WorkingDirMissingError } from './create-ftown-session.js';
import { WorktreeError } from './coordination/contract-b.js';
import { buildSessionBoardSnapshot, type SessionBoardSource } from './session-board-snapshot.js';
import { createSessionBoardCache, SessionBoardRequestError } from './session-board-cache.js';
import { SESSION_BOARD_CHUNK_BYTES } from './session-board-protocol.js';
export type { SessionBoardSource } from './session-board-snapshot.js';
import type { AttentionItem } from './attention-events.js';
import { AUTOMATION_REMOVED_CODE, AUTOMATION_REMOVED_MESSAGE, AutomationRemovedError, RETIRED_AUTOMATION_COMMANDS } from './retired-automation.js';
import type { SessionController } from './session-controller.js';
import type { Session } from './types.js';
import type { SessionMessageAccepted, SessionMessageErrorCode } from './session-inbox-protocol.js';
import { AttentionError, type AttentionStore } from './attention-store.js';
import { ATTENTION_SUMMARY_MAX_BYTES, ATTENTION_SUMMARY_TOO_LARGE } from './attention-summary-protocol.js';
import { queueAttentionAnswer } from './coordination/attention-routing.js';
import { BridgeUpdateError, type BridgeUpdateCoordinator } from './bridge-update.js';
import type { UpdateEffects } from './update-effects.js';
import { validFileId, validPreviewId, validRevision } from './session-preview.js';
import { PREVIEW_CHUNK_BYTES, PREVIEW_MAX_WAIT_MS } from './protocol/session-preview.js';
import type { DirectAddress } from './direct-transport/contract.js';
import type { WorkspaceVersion } from './workspace/pq/member-list-mark.js';
import { SESSION_IMAGE_MAX_PER_PASTE, SESSION_IMAGE_UNIT_BYTES, pastedImagePaths, type BridgeClipboardInfo, type CancelSessionImagePayload, type SessionImageErrorCode, type UploadSessionImagePayload } from './protocol/session-images.js';
import { SessionImageError, type SessionImages } from './session-images.js';
import type { ModelRoutingService } from './quota/routing-service.js';
import type { ModelRoutingConfig } from './quota/types.js';

import type {
  BridgeExecPayload,
  ClearTerminalPayload,
  Command,
  CommandResponse,
  CreateSessionPayload,
  GetHistoryPayload,
  HandoffSessionPayload,
  GetSessionUsagePayload,
  GetSessionsUsagePayload,
  RemoveSessionPayload,
  RenameSessionPayload,
  UpdateSessionParentPayload,
  StopSessionPayload,
} from './types.js';

const execAsync = promisify(exec);
/** Largest serialized set_model_routing payload accepted before validation. */
const MODEL_ROUTING_MAX_PAYLOAD_BYTES = 256 * 1024;

function auditBridgeExec(payload: BridgeExecPayload): void {
  try {
    const dir = join(homedir(), '.ftown', 'logs');
    mkdirSync(dir, { recursive: true });
    const entry = `${JSON.stringify({ at: new Date().toISOString(), operation: 'bridge_exec' })}\n`;
    appendFileSync(join(dir, 'exec-audit.log'), entry, { mode: 0o600 });
  } catch {
    // Auditing is best-effort and must never block execution.
  }
}

interface ExecError {
  stdout: string;
  stderr: string;
  code: number;
}

export interface CommandRpcDeps extends BoardCommandDeps {
  dashboardEventPosition?: () => DashboardEventPosition;
  dashboardEvents?: (after: number, epoch: string | null) => Promise<ApplicationJson>;
  peerControl?: Pick<PeerControl, 'list' | 'directHttp'>;
  hostResources?: ReturnType<typeof import('./host-resources.js').hostResourceSampler>;
  /** Lists and shares this computer's agent skills. */
  skills?: SkillService & { sharing: Pick<SkillSharing, 'request'> };
  sessionController: SessionController;
  pullRequestStatuses?: PullRequestStatusService;
  pullRequestReview?: PrReviewService;
  enqueueSessionMessage?: (session: Session, message: string, replyId?: string, eventId?: string) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  attentionStore?: AttentionStore;
  /** Ask every tab to re-read the attention snapshot after a command resolves it. */
  publishAttentionChanged?: (sessionId: string) => void;
  /** Durable mail path with full mail fields (threadId etc.); used for the answer_session_attention mail fallback. */
  acceptSessionMail?: (session: Session, body: Record<string, unknown>, quiet?: boolean) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  updates?: BridgeUpdateCoordinator;
  /** Where browsers can reach this bridge without signaling; null while the fixed-address listener is off. */
  directAddress?: () => DirectAddress | null;
  /** The member list this computer serves now. Null without a workspace, or when its lease is over. */
  memberListMark?: () => WorkspaceVersion | null;
  /** What the workspace page of this device needs to connect to the fixed port. */
  localTicket?: (deviceId: string) => string | null;
  loopbackPort?: number;
  updateEffects?: UpdateEffects;
  /** The bridge's long-lived model-routing service (get_model_routing / set_model_routing); resolved only when one of those commands runs. */
  modelRouting?: () => ModelRoutingService;
  /** Native harness session listing; injectable for command boundary tests. */
  listNativeSessions?: (harness: NativeSessionHarness, workingDir: string, home?: string, claudeConfigDir?: string) => Promise<NativeSessionSummary[]>;
  /** Read-only board snapshot for `get_session_board`. Absent → unavailable. */
  sessionBoard?: SessionBoardSource;
  /** Images pasted in a browser; with `hostClipboard` it is announced in the session list. */
  sessionImages?: Pick<SessionImages, 'cancel' | 'finished' | 'upload'>;
  /** Whether programs on this computer can read a clipboard here; undefined until that is known. */
  hostClipboard?: () => boolean | undefined;
  /** Types into a session's terminal; false when it has none. */
  writeTerminal?: (sessionId: string, data: string) => boolean;
  /** One-step replacement of a session in its current directory. */
  handoffSession?: (sessionId: string, request: { shellType?: ShellType; model?: string; name?: string }) => Promise<{ session: Session }>;
  publishCommandResponse: (response: CommandResponse, verified?: VerifiedApplication) => Promise<void>;
}

const PLAN_ITEM_ID = /^p\d{1,6}$/;
// index creates an adapter per command. Scope cache lifetime to the stable,
// read-only board source, never to a transient handler or a global account key.
const boardCaches = new WeakMap<SessionBoardSource, ReturnType<typeof createSessionBoardCache>>();

function planItemFromPayload(payload: { planItem?: unknown }): string | undefined {
  return typeof payload.planItem === 'string' && PLAN_ITEM_ID.test(payload.planItem) ? payload.planItem : undefined;
}

async function revalidateAttentionRead(deps: CommandRpcDeps, verified: VerifiedApplication | undefined): Promise<void> {
  if (deps.security && verified) await deps.security.policy.revalidate(verified.principal, 'read');
}

async function handleGetSessionBoard(
  deps: CommandRpcDeps,
  command: Command,
  verified: VerifiedApplication | undefined,
): Promise<CommandResponse> {
  const payload = command.payload as Record<string, unknown> | null;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || payload.bridgeId !== deps.bridgeId
    || typeof payload.sessionId !== 'string'
    || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
    || Object.keys(payload).some((key) => !['bridgeId', 'sessionId', 'snapshotId', 'offset'].includes(key))
    || (Object.hasOwn(payload, 'snapshotId') !== Object.hasOwn(payload, 'offset'))
    || (Object.hasOwn(payload, 'snapshotId') && (typeof payload.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(payload.snapshotId)
      || typeof payload.offset !== 'number' || !Number.isSafeInteger(payload.offset) || payload.offset < 0 || payload.offset % SESSION_BOARD_CHUNK_BYTES !== 0))) {
    throw new SessionBoardRequestError('invalid_session_board_request', 400);
  }
  if (deps.security && verified) {
    await deps.security.policy.revalidate(verified.principal, 'read');
  }
  const source = deps.sessionBoard;
  if (!source) {
    return {
      requestId: command.requestId,
      success: false,
      error: 'Board is not available on this bridge',
      data: { code: 'unavailable' },
    };
  }
  const session = await deps.sessionController.get(payload.sessionId);
  if (!session || session.bridgeId !== deps.bridgeId) throw new SessionBoardRequestError('session_board_snapshot_unavailable', 404);
  let cache = boardCaches.get(source);
  if (!cache) { cache = createSessionBoardCache(); boardCaches.set(source, cache); }
  const scope = JSON.stringify([deps.bridgeId, payload.sessionId, verified?.principal.endpoint.id ?? 'local', verified?.principal.policyGeneration ?? null]);
  if (typeof payload.snapshotId === 'string') {
    return { requestId: command.requestId, success: true, data: cache.chunk(scope, payload.snapshotId, payload.offset as number) };
  }
  const snapshot = await buildSessionBoardSnapshot(source, payload.sessionId);
  if (deps.security && verified) await deps.security.policy.revalidate(verified.principal, 'read');
  const current = await deps.sessionController.get(payload.sessionId);
  if (!current || current.bridgeId !== deps.bridgeId) throw new SessionBoardRequestError('session_board_snapshot_unavailable', 404);
  return { requestId: command.requestId, success: true, data: cache.store(scope, snapshot) };
}

const UPLOAD_IMAGE_KEYS = ['bridgeId', 'dataBase64', 'offset', 'sessionId', 'sha256', 'totalBytes', 'uploadId'].join();
const CANCEL_IMAGE_KEYS = ['bridgeId', 'cancel', 'sessionId', 'uploadId'].join();
const PASTE_IMAGES_KEYS = ['bracketed', 'bridgeId', 'sessionId', 'uploadIds'].join();

/** Stores a pasted image for a session, or pastes stored images into it. Both need the permission to type into that session. */
async function handleSessionImage(deps: CommandRpcDeps, command: Command, verified: VerifiedApplication | undefined): Promise<CommandResponse> {
  if (!deps.security || !verified) throw new BridgeSecurityError('approval_required');
  await deps.security.policy.revalidate(verified.principal, 'control');
  const failure = (code: SessionImageErrorCode): CommandResponse =>
    ({ requestId: command.requestId, success: false, error: new SessionImageError(code).message, data: { code } });
  const payload = command.payload as Record<string, unknown> | null;
  const uploading = command.type === 'upload_session_image';
  const cancelling = uploading && payload?.cancel === true;
  if (!payload || typeof payload !== 'object' || Object.keys(payload).sort().join() !== (cancelling ? CANCEL_IMAGE_KEYS : uploading ? UPLOAD_IMAGE_KEYS : PASTE_IMAGES_KEYS)
    || payload.bridgeId !== deps.bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)) return failure('invalid');
  const { sessionId } = payload;
  const session = await deps.sessionController.get(sessionId);
  if (!deps.sessionImages || !session || session.bridgeId !== deps.bridgeId || session.status !== 'running') return failure('session_unavailable');
  if (uploading) {
    try {
      if (cancelling) { deps.sessionImages.cancel(payload as unknown as CancelSessionImagePayload); return { requestId: command.requestId, success: true, data: { state: 'cancelled' } }; }
      return { requestId: command.requestId, success: true, data: await deps.sessionImages.upload(payload as unknown as UploadSessionImagePayload) };
    } catch (error) {
      if (error instanceof SessionImageError) return failure(error.code);
      throw error;
    }
  }
  const { uploadIds, bracketed } = payload;
  if (!Array.isArray(uploadIds) || !uploadIds.length || uploadIds.length > SESSION_IMAGE_MAX_PER_PASTE || typeof bracketed !== 'boolean') return failure('invalid');
  const paths = deps.sessionImages.finished(sessionId, uploadIds);
  if (!paths) return failure('invalid');
  const text = pastedImagePaths(paths);
  return deps.writeTerminal?.(sessionId, bracketed ? `\x1b[200~${text}\x1b[201~` : text)
    ? { requestId: command.requestId, success: true, data: { sessionId } } : failure('session_unavailable');
}

/**
 * Centrifugo commands:rpc adapter: a thin wire-marshaling switch around the
 * transport-agnostic session controller. Commands addressed to another
 * bridge (payload.bridgeId mismatch) are ignored without a response, except
 * for answer_session_attention: an answer request always gets one typed
 * answer, because a silent drop leaves the dashboard waiting out its RPC
 * deadline and reporting a transport timeout instead of a reason.
 */
export function createCommandHandler(deps: CommandRpcDeps): (command: Command, verified?: VerifiedApplication) => Promise<void> {
  const { bridgeId, sessionController } = deps;

  return async function handleCommand(command: Command, verified?: VerifiedApplication): Promise<void> {
    if (command.type !== 'get_dashboard_events' && command.type !== 'upload_session_image') console.log(`[Bridge] Received command: ${command.type} (requestId: ${command.requestId})`);

    const payloadBridgeId = command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
      ? (command.payload as Record<string, unknown>).bridgeId as string | undefined : undefined;
    if (payloadBridgeId && payloadBridgeId !== bridgeId) {
      if (command.type === 'answer_session_attention') {
        try {
          await deps.publishCommandResponse({ requestId: command.requestId, success: false,
            error: 'This attention item belongs to another computer.', data: { code: 'wrong_bridge' } }, verified);
        } catch (err) {
          console.error('[Bridge] Failed to publish the wrong-bridge answer:', err instanceof Error ? err.message : err);
        }
      }
      return;
    }

    let response: CommandResponse;

    try {
      if (RETIRED_AUTOMATION_COMMANDS.has(command.type)) throw new AutomationRemovedError();
      if (deps.security && !verified) throw new Error('approval_required');
      if (deps.security && verified) await deps.security.revalidate(verified.principal);
      switch (command.type) {
        case 'get_session_board': {
          response = await handleGetSessionBoard(deps, command, verified);
          break;
        }
        case 'preview_chat_list':
        case 'preview_chat_send':
        case 'preview_chat_reply': {
          const payload: Record<string, unknown> = { ...command.payload };
          const allowed = command.type === 'preview_chat_list' ? ['bridgeId', 'sessionId', 'cursor'] : ['bridgeId', 'sessionId', 'id', 'text'];
          if (Object.keys(payload).some(key => !allowed.includes(key)) || payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string'
            || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
            || (command.type === 'preview_chat_list' ? payload.cursor !== undefined && typeof payload.cursor !== 'string' : typeof payload.id !== 'string' || typeof payload.text !== 'string')) {
            response = { requestId: command.requestId, success: false, error: 'Invalid conversation request', data: { code: 'invalid' } }; break;
          }
          const result = command.type === 'preview_chat_list'
            ? await sessionController.listPreviewChat(payload.sessionId, typeof payload.cursor === 'string' ? payload.cursor : undefined)
            : command.type === 'preview_chat_send'
              ? await sessionController.sendPreviewChat(payload.sessionId, { id: String(payload.id), text: String(payload.text) })
              : await sessionController.replyPreviewChat(payload.sessionId, { id: String(payload.id), text: String(payload.text) });
          response = result.ok ? { requestId: command.requestId, success: true, data: 'page' in result ? result.page : result.result }
            : { requestId: command.requestId, success: false, error: result.message, data: { code: result.code } };
          break;
        }
        case 'upload_session_image':
        case 'paste_session_images': {
          response = await handleSessionImage(deps, command, verified);
          break;
        }
        case 'send_message': {
          if (!deps.security || !verified) throw new BridgeSecurityError('approval_required');
          await deps.security.policy.revalidate(verified.principal, 'control');
          const payload = command.payload as Record<string, unknown>;
          const failure = (code: SessionMessageErrorCode, error: string): CommandResponse =>
            ({ requestId: command.requestId, success: false, error, data: { code } });
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !['bridgeId', 'eventId', 'message', 'replyId', 'sessionId'].includes(key))
            || (payload.replyId !== undefined && (typeof payload.replyId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.replyId)))
            || payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
            || typeof payload.message !== 'string' || !payload.message.trim() || payload.message.length > 65_536
            || (payload.eventId !== undefined && (typeof payload.eventId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(payload.eventId)))) {
            response = failure('invalid_request', 'Invalid reply request.'); break;
          }
          let session: Session | null;
          try { session = await sessionController.get(payload.sessionId); } catch { session = null; }
          const replyId = typeof payload.replyId === 'string' ? payload.replyId : undefined;
          if (!session || session.bridgeId !== bridgeId || (!replyId && session.status !== 'running')) {
            response = failure('session_unavailable', 'The session is unavailable or not running.'); break;
          }
          if (!deps.enqueueSessionMessage) { response = failure('mail_not_ready', 'Mail is not ready on this bridge.'); break; }
          try {
            // The reply itself can wake the session, which closes notices before the reply is recorded.
            if (typeof payload.eventId === 'string') deps.attentionStore?.replyStarted(payload.eventId);
            const result = await deps.enqueueSessionMessage(session, payload.message, replyId, payload.eventId as string | undefined);
            if (result.ok && typeof result.id === 'string' && result.id.length > 0) {
              if (typeof payload.eventId === 'string' && deps.attentionStore) {
                try {
                  await deps.attentionStore.resolveReplied(payload.sessionId, payload.eventId);
                  try { deps.publishAttentionChanged?.(payload.sessionId); } catch (err) { console.warn('[Bridge] Could not publish replied attention:', err instanceof Error ? err.message : err); }
                } catch (err) { console.warn('[Bridge] Could not resolve replied attention:', err instanceof Error ? err.message : err); }
              }
              response = { requestId: command.requestId, success: true, data: { sessionId: session.id, messageId: result.id, status: 'queued', ...(replyId && { replyId }) } satisfies SessionMessageAccepted };
            } else if (!result.ok && result.error === 'Reply ID conflict') {
              response = failure('reply_conflict', 'This reply ID already belongs to a different reply.');
            } else if (!result.ok && result.error === 'Session unavailable') {
              response = failure('session_unavailable', 'The session is unavailable or not running.');
            } else {
              response = !result.ok && result.error === 'Mail store not ready'
                ? failure('mail_not_ready', 'Mail is not ready on this bridge.')
                : failure('enqueue_failed', 'Reply may have been queued; check before sending again.');
            }
          } catch {
            response = failure('enqueue_failed', 'Reply may have been queued; check before sending again.');
          }
          break;
        }

        case 'get_pull_request_review':
        case 'get_pull_request_review_chunk': {
          if (!deps.security || !verified || !deps.pullRequestReview || verified.principal.endpoint.kind !== 'browser') throw new BridgeSecurityError('permission_denied');
          await deps.security.policy.revalidate(verified.principal, 'read');
          const payload = command.payload as Record<string, unknown>;
          const chunk = command.type === 'get_pull_request_review_chunk';
          const expected = chunk ? 'bridgeId,linkGeneration,offset,revision,sessionId' : 'bridgeId,linkGeneration,sessionId';
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).sort().join(',') !== expected
            || payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
            || typeof payload.linkGeneration !== 'string' || !/^[a-f0-9]{64}$/.test(payload.linkGeneration)
            || (chunk && (typeof payload.revision !== 'string' || !/^[a-f0-9]{64}$/.test(payload.revision)
              || typeof payload.offset !== 'number' || !Number.isSafeInteger(payload.offset) || payload.offset < 0 || payload.offset % PR_REVIEW_CHUNK_BYTES !== 0))) {
            response = { requestId: command.requestId, success: false, error: 'Invalid review request', data: { code: 'invalid' } }; break;
          }
          const result = chunk ? await deps.pullRequestReview.chunk(verified.principal, payload as unknown as PrReviewChunkRequest)
            : await deps.pullRequestReview.get(verified.principal, payload as unknown as PrReviewRequest);
          await deps.security.policy.revalidate(verified.principal, 'read');
          const current = await sessionController.get(payload.sessionId as string).catch(() => null);
          await deps.security.policy.revalidate(verified.principal, 'read');
          const validLink = current?.bridgeId === bridgeId && !!current.pullRequestUrl && !!current.pullRequestLinkId
            && prReviewGeneration(current.pullRequestLinkId) === payload.linkGeneration;
          response = { requestId: command.requestId, success: true, data: validLink || (result.state !== 'ready' && result.state !== 'chunk') ? result : { state: 'unavailable', reason: 'stale' } };
          break;
        }

        case 'get_pull_request_statuses': {
          if (!deps.security || !verified || payloadBridgeId !== bridgeId || !deps.pullRequestStatuses) throw new Error('approval_required');
          const payload = command.payload as Record<string, unknown>;
          const ids = payload.sessionIds;
          if (Object.keys(payload).sort().join(',') !== 'bridgeId,sessionIds' || !Array.isArray(ids) || ids.length < 1 || ids.length > 100
            || ids.some(id => typeof id !== 'string' || id.length > 200 || !/^[A-Za-z0-9_-]+$/.test(id)) || new Set(ids).size !== ids.length) throw new Error('Invalid status request');
          const urls: string[] = [];
          for (const id of ids as string[]) {
            const session = await sessionController.get(id);
            if (session?.bridgeId !== bridgeId || !session.pullRequestUrl) continue;
            try { urls.push(normalizePullRequestUrl(session.pullRequestUrl)); } catch { /* Ignore invalid persisted URLs. */ }
          }
          const result = await deps.pullRequestStatuses.get(urls);
          response = { requestId: command.requestId, success: true, data: { bridgeId, ...result, statuses: result.statuses.map(toPage) } };
          break;
        }

        case 'session_preview_status':
        case 'session_preview_chunk': {
          const payload = command.payload;
          const keys = Object.keys(payload);
          const common = ['bridgeId', 'sessionId', 'previewId', 'fileId'];
          const allowed = command.type === 'session_preview_status' ? [...common, 'knownRevision', 'waitMs'] : [...common, 'revision', 'offset', 'encoding'];
          if (keys.some(key => !allowed.includes(key)) || !('bridgeId' in payload) || payload.bridgeId !== bridgeId
            || !('sessionId' in payload) || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
            || !('previewId' in payload) || !validPreviewId(payload.previewId)
            || !('fileId' in payload) || !validFileId(payload.fileId)
            || (command.type === 'session_preview_status' && 'knownRevision' in payload && !validRevision(payload.knownRevision))
            // Waiting only makes sense against a revision the caller already holds.
            || (command.type === 'session_preview_status' && 'waitMs' in payload && (!('knownRevision' in payload) || typeof payload.waitMs !== 'number'
              || !Number.isInteger(payload.waitMs) || payload.waitMs < 1 || payload.waitMs > PREVIEW_MAX_WAIT_MS))
            || (command.type === 'session_preview_chunk' && (!('revision' in payload) || !validRevision(payload.revision)
              || ('encoding' in payload && payload.encoding !== 'gzip')
              || !('offset' in payload) || typeof payload.offset !== 'number' || !Number.isSafeInteger(payload.offset)
              || payload.offset < 0 || payload.offset % PREVIEW_CHUNK_BYTES !== 0))) {
            response = { requestId: command.requestId, success: false, error: 'Invalid preview request', data: { code: 'invalid' } };
            break;
          }
          const result = command.type === 'session_preview_status'
            ? await sessionController.getPreviewStatus(payload.sessionId, payload.previewId, payload.fileId, 'knownRevision' in payload && typeof payload.knownRevision === 'string' ? payload.knownRevision : undefined,
              'waitMs' in payload && typeof payload.waitMs === 'number' ? payload.waitMs : 0)
            : await sessionController.getPreviewChunk(payload.sessionId, payload.previewId, payload.fileId, 'revision' in payload && typeof payload.revision === 'string' ? payload.revision : '', 'offset' in payload && typeof payload.offset === 'number' ? payload.offset : -1,
              'encoding' in payload && payload.encoding === 'gzip' ? 'gzip' : undefined);
          response = result.ok ? { requestId: command.requestId, success: true, data: result.preview }
            : { requestId: command.requestId, success: false, error: result.message, data: { code: result.code } };
          break;
        }
        case 'get_project_discussion':
        case 'mutate_project_discussion':
        case 'list_projects':
        case 'get_project_digests':
        case 'get_project_board':
        case 'get_ticket_comments':
        case 'mutate_project_board': {
          const data = await runProjectBoardCommand(deps, command.type, command.payload as Record<string, unknown>, verified?.principal);
          response = { requestId: command.requestId, success: true, data };
          break;
        }
        case 'get_instructions':
        case 'set_instructions': {
          if (!verified || !deps.security || payloadBridgeId !== bridgeId) throw new BridgeSecurityError('approval_required');
          const writing = command.type === 'set_instructions';
          await deps.security.policy.revalidate(verified.principal, writing ? 'control' : 'read');
          const { scope, text } = command.payload as Record<string, unknown>;
          if (scope !== 'bridge' && scope !== 'global') throw new Error('Invalid instruction scope');
          if (writing && typeof text !== 'string') throw new Error('Expected Markdown text');
          const data = writing ? saveInstructions(scope, text as string) : readRevision(scope);
          response = { requestId: command.requestId, success: true, data };
          break;
        }
        case 'change_skill': {
          if (!verified || !deps.security || payloadBridgeId !== bridgeId) throw new BridgeSecurityError('approval_required');
          await deps.security.policy.revalidate(verified.principal, 'control');
          if (!deps.skills) throw new Error('Skills unavailable');
          const { bridgeId: _target, ...request } = command.payload as Record<string, unknown>;
          response = { requestId: command.requestId, success: true, data: await deps.skills.sharing.request(skillChangeRequest(request)) };
          break;
        }
        case 'list_skills': {
          if (!verified || !deps.security || payloadBridgeId !== bridgeId) throw new BridgeSecurityError('approval_required');
          await deps.security.policy.revalidate(verified.principal, 'read');
          if (!deps.skills) throw new Error('Skills unavailable');
          const { bridgeId: _target, ...query } = command.payload as Record<string, unknown>;
          const data = await deps.skills.page(skillsRequest(query));
          await deps.security.policy.revalidate(verified.principal, 'read');
          response = { requestId: command.requestId, success: true, data };
          break;
        }
        case 'get_dashboard_events': {
          const { after, epoch } = command.payload as Record<string, unknown>;
          if (!verified || verified.principal.endpoint.kind !== 'browser' || !deps.dashboardEvents
            || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0
            || !(epoch === null || typeof epoch === 'string' && epoch.length <= 100)) throw new Error('Invalid event cursor');
          const data = await deps.dashboardEvents(after, epoch);
          await revalidateAttentionRead(deps, verified);
          response = { requestId: command.requestId, success: true, data };
          break;
        }
        case 'get_peer_routes': {
          if (!verified || verified.principal.endpoint.kind !== 'browser' || !deps.peerControl) throw new BridgeSecurityError('permission_denied');
          const peers = (await deps.peerControl.list()).filter(peer => peer.direct).slice(0, PEER_ROUTE_LIMIT).map(({ bridgeId, label }) => ({ bridgeId, label }));
          response = { requestId: command.requestId, success: true, data: { bridgeId, peers } };
          break;
        }
        case 'forward_peer_packet': {
          if (!verified || verified.principal.endpoint.kind !== 'browser' || !deps.peerControl) throw new BridgeSecurityError('permission_denied');
          const payload = command.payload as Record<string, unknown>;
          const packet = parseSecureEnvelope(payload.packet);
          const target = payload.targetBridgeId;
          if (typeof target !== 'string' || target === bridgeId || packet.bridgeId !== target
            || packet.senderId !== verified.principal.endpoint.id || packet.ownerId !== verified.principal.endpoint.ownerId
            || packet.channel !== peerRouteChannel(bridgeId, target) || !['hello', 'application'].includes(packet.purpose)) {
            throw new BridgeSecurityError('wrong_context');
          }
          const reply = await deps.peerControl.directHttp(target, PEER_BROWSER_PACKET, { packet });
          if (reply.status !== 200) throw new Error('Peer did not confirm a response');
          response = { requestId: command.requestId, success: true, data: reply.body };
          break;
        }
        case 'get_direct_address': {
          const payload = command.payload as Record<string, unknown>;
          if (!verified || payloadBridgeId !== bridgeId || Object.keys(payload).some(key => key !== 'bridgeId')) throw new Error('approval_required');
          const address = deps.directAddress?.() ?? null;
          const localTicket = address && verified.principal.endpoint ? deps.localTicket?.(verified.principal.endpoint.id) : null;
          response = { requestId: command.requestId, success: true, data: { bridgeId, address, ...(deps.loopbackPort && { localPort: deps.loopbackPort }), ...(localTicket && { localTicket }) } };
          break;
        }
        case 'get_member_list_mark': {
          const payload = command.payload as Record<string, unknown>;
          if (!verified || payloadBridgeId !== bridgeId || Object.keys(payload).some(key => key !== 'bridgeId')) throw new Error('approval_required');
          const mark = deps.memberListMark?.() ?? null;
          response = mark ? { requestId: command.requestId, success: true, data: { bridgeId, mark } } : { requestId: command.requestId, success: false, error: 'No member list' };
          break;
        }
        case 'get_bridge_update':
        case 'update_bridge': {
          if (!verified || !deps.security || !deps.updates || !deps.updateEffects || payloadBridgeId !== bridgeId) throw new BridgeUpdateError('invalid_update_request', 'Update request unavailable');
          const payload = command.payload as Record<string, unknown>;
          if (command.type === 'get_bridge_update') {
            if (Object.keys(payload).some(key => key !== 'bridgeId' && key !== 'refresh') || (payload.refresh !== undefined && typeof payload.refresh !== 'boolean')) throw new BridgeUpdateError('invalid_update_request', 'Invalid update request');
            const status = await deps.updates.snapshot(verified.principal, payload.refresh === true);
            response = { requestId: command.requestId, success: true, data: status as unknown as Record<string, unknown> };
          } else {
            if (Object.keys(payload).sort().join(',') !== 'bridgeId,operationId,targetVersion' || typeof payload.targetVersion !== 'string' || typeof payload.operationId !== 'string') throw new BridgeUpdateError('invalid_update_request', 'Invalid update request');
            const result = await deps.updates.request(verified.principal, payload.targetVersion, payload.operationId);
            if (result.ticket) deps.updateEffects.attachTicket(verified, result.ticket);
            response = { requestId: command.requestId, success: true, data: result.accepted as unknown as Record<string, unknown> };
          }
          break;
        }
        case 'get_accounts': {
          if (!deps.security || !verified) throw new BridgeSecurityError('approval_required');
          await deps.security.policy.revalidate(verified.principal, 'read');
          const payload = command.payload as Record<string, unknown> | null;
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)
            || payload.bridgeId !== bridgeId || Object.keys(payload).some(key => key !== 'bridgeId')) {
            response = { requestId: command.requestId, success: false, error: 'Invalid accounts request', data: { code: 'invalid' } };
            break;
          }
          let registered;
          try { registered = loadAccounts().accounts; }
          catch { throw new Error('Could not read accounts on this bridge'); }
          const accounts = [
            { id: 'default', harness: 'claude', isDefault: true },
            { id: 'default', harness: 'codex', isDefault: true },
            ...registered.map(({ id, harness, label }) => ({
              id, harness, ...(label === undefined ? {} : { label }), isDefault: false,
            })),
          ];
          response = { requestId: command.requestId, success: true, data: { accounts } };
          break;
        }
        case 'get_model_routing':
        case 'set_model_routing': {
          if (deps.security && verified) await deps.security.policy.revalidate(verified.principal, command.type === 'get_model_routing' ? 'read' : 'control');
          const payload = command.payload as Record<string, unknown>;
          const invalid = (): CommandResponse => ({ requestId: command.requestId, success: false, error: 'Invalid model routing request', data: { code: 'invalid' } });
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.bridgeId !== bridgeId) { response = invalid(); break; }
          const modelRouting = deps.modelRouting?.();
          if (!modelRouting) { response = { requestId: command.requestId, success: false, error: 'Model routing is not available on this bridge', data: { code: 'unavailable' } }; break; }
          if (command.type === 'get_model_routing') {
            if (Object.keys(payload).some(key => key !== 'bridgeId' && key !== 'refresh') || (payload.refresh !== undefined && typeof payload.refresh !== 'boolean')) { response = invalid(); break; }
            const snapshot = await modelRouting.get(payload.refresh === undefined ? {} : { refresh: payload.refresh });
            response = { requestId: command.requestId, success: true, data: snapshot };
          } else {
            if (Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8') > MODEL_ROUTING_MAX_PAYLOAD_BYTES) {
              response = { requestId: command.requestId, success: false, error: 'routing config is too large', data: { code: 'too_large' } }; break;
            }
            if (Object.keys(payload).some(key => key !== 'bridgeId' && key !== 'config' && key !== 'overwriteInvalid') || payload.config === undefined) { response = invalid(); break; }
            // Only a strict boolean true confirms replacing an invalid file; any other value counts as absent.
            const config = payload.config as ModelRoutingConfig;
            const result = await modelRouting.set(payload.overwriteInvalid === true ? { config, overwriteInvalid: true } : { config });
            response = { requestId: command.requestId, success: true, data: result };
          }
          break;
        }
        case 'security_devices':
        case 'security_invite':
        case 'security_revoke': {
          // Account membership changes only through the passkey ledger: in account mode the policy refuses invitations and the
          // removal of ledger devices with account_managed.
          if (!deps.security || !verified || payloadBridgeId !== bridgeId) throw new Error('approval_required');
          const payload = command.payload as Record<string, unknown>;
          let result: unknown;
          if (command.type === 'security_devices') result = { devices: await deps.security.listDevices(verified.principal) };
          else if (command.type === 'security_invite') result = await deps.security.createInvitation(verified.principal, { label: typeof payload.label === 'string' ? payload.label : '' });
          else {
            if (typeof payload.endpointId !== 'string') throw new Error('invalid_envelope');
            await deps.security.revokeEndpoint(verified.principal, payload.endpointId); result = { endpointId: payload.endpointId, revoked: true };
          }
          response = { requestId: command.requestId, success: true, data: result as Record<string, unknown> };
          break;
        }
        case 'ledger_head':
        case 'ledger_chain': {
          // Read-only, account mode: only a browser of this bridge's trusted checkpoint may read its chain (memberLedger refuses anyone
          // else, before the arguments are looked at). No side effects.
          if (!deps.security || !verified || payloadBridgeId !== bridgeId) throw new BridgeSecurityError('permission_denied');
          // ledger_head answers the tip without touching the chain; ledger_chain copies only the records of its page.
          const held = command.type === 'ledger_head' ? await deps.security.memberHead(verified.principal) : await deps.security.memberLedger(verified.principal);
          const query = command.type === 'ledger_head' ? parseLedgerHeadQuery(command.payload, bridgeId) : parseLedgerChainQuery(command.payload, bridgeId);
          if (query === false || query === null) {
            response = { requestId: command.requestId, success: false, error: 'Invalid ledger request', data: { code: 'invalid' } };
            break;
          }
          const data = query === true ? ledgerHeadAnswer(held) : ledgerChainPage(held as HeldLedger, query);
          response = { requestId: command.requestId, success: true, data };
          break;
        }
        case 'get_session_attention':
        case 'get_session_attention_result':
        case 'resolve_session_attention': {
          const payload = command.payload as Record<string, unknown>;
          const allowed = command.type !== 'get_session_attention' ? ['bridgeId', 'sessionId', 'eventId'] : ['bridgeId', 'sessionId'];
          if (payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(payload.sessionId)
            || Object.keys(payload).some(key => !allowed.includes(key))) throw new AttentionError('invalid_attention_request', 'Invalid attention target', 400);
          if (command.type !== 'get_session_attention' && (typeof payload.eventId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(payload.eventId))) throw new AttentionError('invalid_attention_request', 'Invalid attention eventId', 400);
          const session = await sessionController.get(payload.sessionId);
          if (!session || session.bridgeId !== bridgeId) throw new AttentionError('session_unavailable', 'This session is no longer available', 404);
          if (!deps.attentionStore) throw new AttentionError('attention_not_ready', 'Attention store is not ready', 503);
          if (command.type === 'get_session_attention_result') {
            const item = await deps.attentionStore.readItem(payload.sessionId, payload.eventId as string);
            const snapshot = await deps.attentionStore.explicitSnapshot(payload.sessionId);
            await revalidateAttentionRead(deps, verified);
            response = { requestId: command.requestId, success: true, data: {
              bridgeId, sessionId: payload.sessionId, eventId: item.id, state: item.resolvedAt ? 'resolved' : 'open',
              ...(item.answer && { answer: item.answer, answeredBy: item.answeredBy, delivery: item.answer.delivery ?? 'waiter' }),
              ...snapshot,
            } };
            break;
          }
          const snapshot = command.type === 'get_session_attention'
            ? await deps.attentionStore.explicitSnapshot(payload.sessionId)
            : await deps.attentionStore.resolveExplicitThrough(payload.sessionId, payload.eventId as string);
          if (command.type === 'resolve_session_attention') {
            try { deps.publishAttentionChanged?.(payload.sessionId); } catch (err) { console.warn('[Bridge] Could not publish dismissed attention:', err instanceof Error ? err.message : err); }
          }
          response = { requestId: command.requestId, success: true, data: { sessionId: payload.sessionId, ...snapshot } };
          break;
        }
        case 'get_attention_summary': {
          const payload = command.payload as Record<string, unknown>;
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)
            || payload.bridgeId !== bridgeId || !Array.isArray(payload.sessionIds) || payload.sessionIds.length > 500
            || payload.sessionIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)
              || ['__proto__', 'constructor', 'prototype'].includes(id))
            || Object.keys(payload).some(key => !['bridgeId', 'sessionIds'].includes(key)))
            throw new AttentionError('invalid_attention_request', 'Invalid attention summary target', 400);
          if (!deps.attentionStore) throw new AttentionError('attention_not_ready', 'Attention store is not ready', 503);
          await revalidateAttentionRead(deps, verified);
          const summary: Record<string, { attention: AttentionItem; sequence: number }> = {};
          const lastActivity: Record<string, string> = {};
          for (const sessionId of Array.from(new Set(payload.sessionIds as string[]))) {
            const session = await sessionController.get(sessionId);
            if (!session || session.bridgeId !== bridgeId) continue;
            if (session.status !== 'running' && session.status !== 'pending') continue;
            const snapshot = await deps.attentionStore.summarySnapshot(sessionId);
            if (snapshot.lastActivityAt) lastActivity[sessionId] = snapshot.lastActivityAt;
            if (snapshot.attention) summary[sessionId] = { attention: snapshot.attention, sequence: snapshot.sequence };
          }
          await revalidateAttentionRead(deps, verified);
          response = { requestId: command.requestId, success: true, // `now` lets a reader place these times without trusting that the two clocks agree.
            data: { summary, lastActivity, now: new Date().toISOString() } };
          if (Buffer.byteLength(JSON.stringify({ type: 'command_response', response }), 'utf8') > ATTENTION_SUMMARY_MAX_BYTES) {
            throw new AttentionError(ATTENTION_SUMMARY_TOO_LARGE, 'Attention summary is too large; request fewer sessions.', 413);
          }
          break;
        }
        case 'answer_session_attention': {
          const payload = command.payload as Record<string, unknown>;
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).sort().join(',') !== 'answers,bridgeId,eventId,sessionId'
            || payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(payload.sessionId)
            || typeof payload.eventId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(payload.eventId) || !Array.isArray(payload.answers)) throw new AttentionError('invalid_attention_request', 'Invalid attention answer', 400);
          const session = await sessionController.get(payload.sessionId);
          if (!session || session.bridgeId !== bridgeId) throw new AttentionError('session_unavailable', 'This session is no longer available', 404);
          if (!deps.attentionStore) throw new AttentionError('attention_not_ready', 'Attention store is not ready', 503);
          const { snapshot, waiterLive } = await deps.attentionStore.answer(payload.sessionId, payload.eventId, payload.answers, undefined, { kind: 'human' },
            (item, quiet) => queueAttentionAnswer({ child: session, item, quiet, sender: { from: 'browser', fromName: 'You' }, acceptMail: deps.acceptSessionMail }));
          try { deps.publishAttentionChanged?.(payload.sessionId); } catch (err) { console.warn('[Bridge] Could not publish answered attention:', err instanceof Error ? err.message : err); }
          const delivery = waiterLive ? 'waiter' : 'mail';
          response = { requestId: command.requestId, success: true, data: { sessionId: payload.sessionId, ...snapshot, delivery } };
          break;
        }
        case 'create_session': {
          const payload = command.payload as CreateSessionPayload;
          const shellType = payload.shellType !== undefined ? normalizeShellType(payload.shellType) : undefined;
          const session = await sessionController.create(
            {
              command: payload.command,
              prompt: payload.prompt,
              name: payload.name,
              workingDir: payload.workingDir,
              shellType,
              model: payload.model,
              account: payload.account,
              allowedAccounts: payload.allowedAccounts,
              claudeSessionId: payload.claudeSessionId,
              cursorSessionId: payload.cursorSessionId,
              codexSessionId: payload.codexSessionId,
              piSessionId: payload.piSessionId,
              piSessionFile: payload.piSessionFile,
              opencodeSessionId: payload.opencodeSessionId,
              museSessionId: payload.museSessionId,
              grokSessionId: payload.grokSessionId,
              antigravitySessionId: payload.antigravitySessionId,
              env: payload.env,
              projectName: payload.projectName,
              projectId: payload.projectId,
              parentBridgeId: payload.parentBridgeId,
              parentSessionId: payload.parentSessionId,
              initialInput: payload.initialInput,
              initialInputDelay: payload.initialInputDelay,
              suppressBriefing: payload.suppressBriefing,
              createMissingWorkingDir: payload.createMissingWorkingDir,
              planItem: planItemFromPayload(payload as { planItem?: unknown }),
              ...(payload.requireGreenPr === true ? { requireGreenPr: true } : {}),
            },
          );
          response = { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(session) } };
          break;
        }

        case 'stop_session': {
          const payload = command.payload as StopSessionPayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }

          const { stopped, error } = await sessionController.stop(payload.sessionId);
          response = error ? { requestId: command.requestId, success: false, error } : { requestId: command.requestId, success: true, data: { stopped } };
          break;
        }

        case 'get_host_resources': {
          if (!deps.hostResources || (command.payload as { bridgeId?: string })?.bridgeId !== bridgeId) throw new Error('Host resources unavailable');
          response = { requestId: command.requestId, success: true, data: { bridgeId, hostResources: await deps.hostResources() } };
          break;
        }
        case 'list_sessions': {
          // Capture before starting the snapshot so live changes during/after the read remain replayable.
          const eventPosition = deps.dashboardEventPosition?.();
          // Only this bridge's own sessions: a data dir can still hold records of another bridge identity (a shared dir, or one left
          // from before an identity reset), and browsers reject a whole list that names any other bridge.
          const sessions = (await sessionController.list()).filter(session => session.bridgeId === bridgeId);
          const { sessions: rows, shortened } = fitSessions(sessions.map(toDashboardWireSession), SESSION_LIST_BYTES, SESSION_LIST_MOST_BYTES);
          const fitted = { sessions: rows, ...(shortened && { shortened }) };
          const host = deps.hostClipboard?.();
          const clipboard: BridgeClipboardInfo | undefined = deps.sessionImages && deps.hostClipboard ? { images: true, unitBytes: SESSION_IMAGE_UNIT_BYTES, ...(host !== undefined && { host }) } : undefined;
          response = { requestId: command.requestId, success: true, data: { bridgeId, ...fitted, ...(clipboard && { clipboard }), ...(eventPosition && { eventPosition }) } };
          break;
        }

        case 'get_history': {
          const payload = command.payload as GetHistoryPayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }

          const session = await sessionController.get(payload.sessionId);
          response = { requestId: command.requestId, success: true, data: { session: session ? toDashboardWireSession(session) : session } };
          break;
        }

        case 'dismiss_session_block': {
          const payload = command.payload as Record<string, unknown>;
          if (!payload || payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
            || typeof payload.transitionKey !== 'string' || payload.transitionKey.length > 512 || typeof payload.detectedAt !== 'string' || payload.detectedAt.length > 64
            || Object.keys(payload).sort().join(',') !== 'bridgeId,detectedAt,sessionId,transitionKey') throw new Error('Invalid block dismissal');
          const result = await sessionController.dismissBlock(payload.sessionId, bridgeId, payload.transitionKey, payload.detectedAt);
          response = result.ok ? { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } }
            : { requestId: command.requestId, success: false, error: result.message };
          break;
        }

        case 'dismiss_review': {
          const payload = command.payload as Record<string, unknown>;
          if (!payload || payload.bridgeId !== bridgeId || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(payload.sessionId)
            || typeof payload.reviewId !== 'string' || !payload.reviewId || payload.reviewId.length > 64 || typeof payload.dismissed !== 'boolean'
            || Object.keys(payload).sort().join(',') !== 'bridgeId,dismissed,reviewId,sessionId') throw new Error('Invalid review dismissal');
          const result = await sessionController.dismissReview(payload.sessionId, bridgeId, payload.reviewId, payload.dismissed);
          response = result.ok ? { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } }
            : { requestId: command.requestId, success: false, error: result.message };
          break;
        }

        case 'retry_session': {
          const payload = command.payload as StopSessionPayload;

          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }

          const result = await sessionController.retry(payload.sessionId);
          response = result.ok
            ? { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } }
            : { requestId: command.requestId, success: false, error: result.message, ...(result.code === AUTOMATION_REMOVED_CODE ? { data: { code: AUTOMATION_REMOVED_CODE } } : {}) };
          break;
        }

        case 'update_session_parent': {
          const payload = command.payload as UpdateSessionParentPayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }
          const hasParentField = Object.prototype.hasOwnProperty.call(
            command.payload,
            'parentSessionId',
          );
          if (
            !hasParentField ||
            (payload.parentSessionId !== null && typeof payload.parentSessionId !== 'string')
          ) {
            response = {
              requestId: command.requestId,
              success: false,
              error: 'Missing or invalid parentSessionId',
            };
            break;
          }

          const result = await sessionController.update(payload.sessionId, {
            parent: { value: payload.parentSessionId, bridgeId: payload.parentBridgeId },
          });
          response = result.ok
            ? { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } }
            : { requestId: command.requestId, success: false, error: result.message };
          break;
        }

        case 'move_session_to_project': {
          const payload = command.payload as { sessionId?: unknown; projectName?: unknown; projectId?: unknown; detach?: boolean } | undefined;
          if (typeof payload?.sessionId !== 'string' || !payload.sessionId || (payload.projectName !== null && typeof payload.projectName !== 'string')) {
            response = { requestId: command.requestId, success: false, error: 'Missing or invalid sessionId or projectName' };
            break;
          }

          const result = await sessionController.update(payload.sessionId, { projectName: payload.projectName, ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {}), ...(payload.detach === true ? { parent: { value: null } } : {}) });
          response = result.ok
            ? { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } }
            : { requestId: command.requestId, success: false, error: result.message };
          break;
        }

        case 'rename_session': {
          const payload = command.payload as RenameSessionPayload;
          if (!payload.sessionId || !payload.name) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId or name' };
            break;
          }

          const result = await sessionController.update(payload.sessionId, { name: payload.name });
          response = result.ok
            ? { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } }
            : { requestId: command.requestId, success: false, error: result.message };
          break;
        }

        case 'remove_session': {
          const payload = command.payload as RemoveSessionPayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }

          const { removed, error, worktreeOutcome } = await sessionController.remove(payload.sessionId, {
            onlyIfFinished: payload.onlyIfFinished,
          });

          response = error ? { requestId: command.requestId, success: false, error } : { requestId: command.requestId, success: true, data: { removed, ...(worktreeOutcome && { worktreeOutcome }) } };
          break;
        }

        case 'bridge_exec': {
          const payload = command.payload as BridgeExecPayload;

          if (process.env.FTOWN_DISABLE_BRIDGE_EXEC === '1') {
            response = {
              requestId: command.requestId,
              success: false,
              error: 'bridge_exec disabled (FTOWN_DISABLE_BRIDGE_EXEC=1)',
            };
            break;
          }

          auditBridgeExec(payload);

          try {
            const { stdout, stderr } = await execAsync(payload.command, {
              env: shellEnvironment(process.env),
              cwd: payload.workingDir ?? process.cwd(),
              timeout: payload.timeout ?? 30000,
              maxBuffer: 1024 * 1024,
            });
            response = { requestId: command.requestId, success: true, data: { stdout, stderr, exitCode: 0 } };
          } catch (err) {
            const execErr = err as ExecError;
            response = { requestId: command.requestId, success: true, data: { stdout: execErr.stdout, stderr: execErr.stderr, exitCode: execErr.code } };
          }
          break;
        }

        case 'list_native_sessions': {
          const payload = command.payload as Record<string, unknown>;
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)
            || Object.keys(payload).some(key => !['bridgeId', 'workingDir', 'harness', 'account'].includes(key))
            || payload.bridgeId !== bridgeId || typeof payload.workingDir !== 'string' || !payload.workingDir.trim()
            || (payload.harness !== 'claude' && payload.harness !== 'cursor')
            || (payload.account !== undefined && (typeof payload.account !== 'string' || !/^[a-z0-9-]{1,32}$/.test(payload.account)))
            || (payload.harness === 'cursor' && payload.account !== undefined)) {
            response = { requestId: command.requestId, success: false, error: 'Invalid native session list request', data: { code: 'invalid' } };
            break;
          }
          let accountConfigDir: string | undefined;
          if (payload.harness === 'claude') {
            const accountId = typeof payload.account === 'string' ? payload.account : 'default';
            accountConfigDir = claudeConfigDir(homedir(), {});
            if (accountId !== 'default') {
              const account = loadAccounts().accounts.find(candidate => candidate.id === accountId);
              if (!account) throw new AccountSelectionError('unknown_account', `Unknown account: ${accountId}`);
              if (account.harness !== 'claude') throw new AccountSelectionError('account_harness_mismatch', `Account ${accountId} is for ${account.harness}, not claude`);
              accountConfigDir = account.configDir;
            }
          }
          const list = deps.listNativeSessions ?? listNativeSessions;
          const sessions = await list(payload.harness, payload.workingDir, homedir(), accountConfigDir);
          response = { requestId: command.requestId, success: true, data: { sessions } };
          break;
        }

        case 'clear_terminal': {
          const payload = command.payload as ClearTerminalPayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }

          const { cleared } = await sessionController.clearTerminal(payload.sessionId);
          response = { requestId: command.requestId, success: true, data: { cleared } };
          break;
        }

        case 'get_session_usage': {
          const payload = command.payload as GetSessionUsagePayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }

          const result = await sessionController.usage(payload.sessionId);
          response = result.ok
            ? { requestId: command.requestId, success: true, data: { usage: result.usage } }
            : { requestId: command.requestId, success: false, error: result.message };
          break;
        }

        case 'handoff_session': {
          const payload = command.payload as HandoffSessionPayload;
          if (!payload.sessionId) {
            response = { requestId: command.requestId, success: false, error: 'Missing sessionId' };
            break;
          }
          if (!deps.handoffSession) {
            response = { requestId: command.requestId, success: false, error: 'Handoff is not available' };
            break;
          }
          const shellType = payload.shellType !== undefined ? normalizeShellType(payload.shellType) : undefined;
          const result = await deps.handoffSession(payload.sessionId, {
            ...(shellType ? { shellType } : {}),
            ...(typeof payload.model === 'string' ? { model: payload.model } : {}),
            ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
          });
          response = { requestId: command.requestId, success: true, data: { session: toDashboardWireSession(result.session) } };
          break;
        }

        case 'get_sessions_usage': {
          const payload = command.payload as GetSessionsUsagePayload;
          if (
            !Array.isArray(payload.sessionIds)
            || payload.sessionIds.length === 0
            || payload.sessionIds.length > 200
            || payload.sessionIds.some((id) => typeof id !== 'string' || !id)
          ) {
            response = { requestId: command.requestId, success: false, error: 'Missing or invalid sessionIds' };
            break;
          }

          const usages = await sessionController.usages(payload.sessionIds);
          response = { requestId: command.requestId, success: true, data: { usages } };
          break;
        }

        default: {
          response = {
            requestId: command.requestId,
            success: false,
            error: `Unknown command type: ${command.type}`,
          };
        }
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      response = err instanceof ProjectBoardChanged
        ? { requestId: command.requestId, success: false, error: err.message, data: { code: 'project_board_changed' } }
        : err instanceof SessionBoardRequestError
        ? { requestId: command.requestId, success: false, error: errorMessage, data: { code: err.code } }
        : err instanceof AttentionError
        ? { requestId: command.requestId, success: false, error: errorMessage, data: { code: err.code } }
        : err instanceof BridgeUpdateError
        ? { requestId: command.requestId, success: false, error: 'Bridge update request could not be completed.', data: { code: err.code } }
        : err instanceof AutomationRemovedError
        ? { requestId: command.requestId, success: false, error: AUTOMATION_REMOVED_MESSAGE, data: { code: AUTOMATION_REMOVED_CODE } }
        : err instanceof WorktreeError
        ? { requestId: command.requestId, success: false, error: errorMessage, data: { code: err.code } }
        : err instanceof PlanItemError
        ? { requestId: command.requestId, success: false, error: errorMessage }
        : err instanceof AccountSelectionError
        ? { requestId: command.requestId, success: false, error: errorMessage, data: { code: err.code } }
        : err instanceof InvalidShellTypeError
        ? { requestId: command.requestId, success: false, error: errorMessage, data: { code: err.code } }
        : err instanceof BridgeSecurityError
        ? { requestId: command.requestId, success: false, error: err.message, data: { code: err.code } }
        : err instanceof WorkingDirMissingError
        ? {
            requestId: command.requestId,
            success: false,
            error: errorMessage,
            data: {
              code: err.code,
              workingDir: err.workingDir,
              canCreate: true,
            },
          }
        : { requestId: command.requestId, success: false, error: errorMessage };
    }

    try {
      await deps.publishCommandResponse(response, verified);
    } catch (err) {
      console.error(`[Bridge] Failed to publish command response:`, err);
    }
  };
}
