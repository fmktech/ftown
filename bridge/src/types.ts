import type { ForwardPeerPacketPayload } from './protocol/peer-routing.js';
import type { SessionCardDeclared } from './coordination/contract.js';
import type { SessionBrief, SessionWorktree } from './coordination/contract-b.js';
import type { SessionPlan } from './coordination/contract-c.js';
// Derived from the harness registry (single source of truth for supported
// harnesses); re-exported here so existing `from './types.js'` imports keep working.
// Type-only, so this adds no runtime dependency on harness-registry.js.
export type { ShellType } from './harness-registry.js';
import type { ShellType } from './harness-registry.js';
import type { GetBridgeUpdatePayload, UpdateBridgePayload } from './update-protocol.js';
import type { GetPullRequestStatusesPayload } from './pull-request-status-protocol.js';
import type { SendSessionMessagePayload } from './session-inbox-protocol.js';
import type { SessionPreviewDescriptor, SessionPreviewStatusRequest, SessionPreviewChunkRequest } from './protocol/session-preview.js';
import type { SessionPreviewSource } from './session-preview-source.js';

export type SessionRuntime = 'tmux' | 'direct';

/** Per-model token breakdown within a session. */
export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Per-session token usage, extracted from harness-native session files. */
export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;           // sum of the four
  models: string[];              // distinct, first-appearance order (always present)
  perModel?: ModelUsage[];       // per-model breakdown when attributable (claude); absent for codex totals
  harness: string;               // which extractor produced it
  collectedAt: string;           // ISO
}

export interface Session {
  id: string;
  name: string;
  command: string;
  prompt?: string;
  status: SessionStatus;
  bridgeId: string;
  createdAt: string;
  updatedAt: string;
  workingDir?: string;
  shellType?: ShellType;
  model?: string;
  /** Reasoning effort the session was launched with (`ftown sessions create --effort`); replayed on relaunch. */
  effort?: string;
  account?: string;
  allowedAccounts?: string[];
  claudeSessionId?: string;
  cursorSessionId?: string;
  codexSessionId?: string;
  piSessionId?: string;
  piSessionFile?: string;
  opencodeSessionId?: string;
  museSessionId?: string;
  grokSessionId?: string;
  antigravitySessionId?: string;
  env?: Record<string, string>;
  projectName?: string;
  /** Stable project-board ID when the project has one; optional for legacy sessions and older peers. */
  projectId?: string;
  parentBridgeId?: string;
  parentSessionId?: string;
  requireGreenPr?: boolean;
  pullRequestUrl?: string;
  /** Private incarnation fencing for linked PR notifications. */
  pullRequestLinkId?: string;
  /** Derived wire-only generation; never stored. */
  pullRequestReviewGeneration?: string;
  preview?: SessionPreviewDescriptor;
  previewSource?: SessionPreviewSource;
  runtime?: SessionRuntime;
  errorReason?: string;
  /** Non-empty failure text recorded when the session blocks or ends without a result. */
  lastError?: string;
  /** Process exit code when the harness reported one. Omitted when unknown. */
  exitCode?: number;
  /** Bridge-detected blocked sub-state. Distinct from an agent-declared card state. */
  block?: SessionBlock;
  loopId?: string; // Historical provenance only; retired automation can never be relaunched
  usage?: SessionUsage;
  /** Agent-declared status card (coordination contract). */
  card?: SessionCardDeclared;
  /** Manager brief (coordination phase B). */
  brief?: SessionBrief;
  /** Plan list on a parent session (coordination phase C). */
  plan?: SessionPlan;
  /** Bridge-owned git worktree (coordination phase B). */
  worktree?: SessionWorktree;
}

export type SessionStatus = 'pending' | 'running' | 'completed' | 'error';

export type BlockReason = 'usage_limit' | 'rate_limit' | 'auth' | 'crashed' | 'exited';

/** Why a program could not be started, as far as ftown knows it. Codes only: what tmux or the system said can hold a command or a path. */
export type StartFault = 'disk_full' | 'no_tmux' | 'no_permission' | 'folder_missing';

/** Why a session can no longer make progress, plus the screen evidence. */
export interface SessionBlock {
  reason: BlockReason;
  /** ISO time the limit resets, when the screen stated one. */
  resetAt?: string;
  screenTail: string;
  exitCode?: number;
  /** There was no program at all. The reason stays `crashed`: pages before 0.30.160 drop a block with a reason that they do not know. */
  start?: { failed: true; why?: StartFault };
  detectedAt: string;
  /** `${reason}|${resetAt ?? ''}|${status}` so one transition notifies once. */
  transitionKey: string;
  /** Set only after durable mail or a human attention item is stored. */
  notifiedAt?: string;
}

/** Tombstone written to <dataDir>/archive.jsonl when a session is removed. */
export interface ArchivedSession extends Session {
  removedAt: string;
}

/** Inter-agent mail stored in <dataDir>/sessions/<id>/inbox.jsonl. */
export interface MailMessage {
  id: string;            // `${Date.now().toString(36)}-${random6}`
  ts: string;            // ISO timestamp
  from: string;          // sender ftown session id, or 'external'
  fromName?: string;     // friendly sender name
  to: string;            // recipient ftown session id
  type: 'message' | 'task' | 'result' | 'escalation' | 'fyi';
  threadId?: string;
  discussion?: import('./project-discussion-protocol.js').DiscussionMailContext;
  /** Stable producer key used to deduplicate retries after a lost response. */
  idempotencyKey?: string;
  body: string;          // plain text, capped at 64KB
  deliveredAt?: string;  // ISO, set when handed to the session (not for peek)
  nudgedAt?: string;     // ISO, set once when a nudge/wake covered this message (nudge-once)
  deliveredVia?: 'poll' | 'drain' | 'nudge' | 'cli';
}

export interface SessionMessage {
  sessionId: string;
  type: SessionMessageType;
  content: string;
  timestamp: string;
  toolName?: string;
  raw?: ClaudeStreamEvent;
}

export type SessionMessageType = 'assistant' | 'user' | 'system' | 'tool_use' | 'tool_result';

export interface Command {
  type: CommandType;
  payload: CommandPayload;
  requestId: string;
}

export type CommandType = 'get_pull_request_review' | 'get_pull_request_review_chunk' | 'preview_chat_list' | 'preview_chat_send' | 'preview_chat_reply' | 'get_pull_request_statuses' | 'session_preview_status' | 'session_preview_chunk' | 'list_projects' | 'get_project_digests' | 'get_project_board' | 'get_project_discussion' | 'mutate_project_discussion' | 'get_ticket_comments' | 'mutate_project_board' | 'get_instructions' | 'list_skills' | 'change_skill' | 'set_instructions' | 'get_bridge_update' | 'get_direct_address' | 'get_member_list_mark' | 'get_dashboard_events' | 'get_peer_routes' | 'forward_peer_packet' | 'update_bridge' | 'security_devices' | 'security_invite' | 'security_revoke' | 'ledger_head' | 'ledger_chain' | 'create_session' | 'stop_session' | 'list_sessions' | 'get_host_resources' | 'get_history' | 'dismiss_session_block' | 'dismiss_review' | 'retry_session' | 'send_message' | 'rename_session' | 'remove_session' | 'bridge_exec' | 'clear_terminal' | 'update_session_parent' | 'move_session_to_project' | 'get_session_usage' | 'get_sessions_usage' | 'get_session_attention' | 'get_session_attention_result' | 'get_attention_summary' | 'resolve_session_attention' | 'answer_session_attention' | 'get_session_board'
  | 'get_model_routing' | 'set_model_routing' | 'get_accounts' | 'handoff_session' | 'list_native_sessions'
  | 'upload_session_image' | 'paste_session_images';

export interface GetSessionAttentionPayload { bridgeId: string; sessionId: string }
export interface GetAttentionSummaryPayload { bridgeId: string; sessionIds: string[] }
export interface ResolveSessionAttentionPayload extends GetSessionAttentionPayload { eventId: string }
export type { AnswerSessionAttentionPayload } from './attention-prompt-protocol.js';
import type { AnswerSessionAttentionPayload } from './attention-prompt-protocol.js';

export interface CreateSessionPayload {
  command: string;
  prompt?: string;
  name?: string;
  workingDir?: string;
  bridgeId?: string;
  env?: Record<string, string>;
  initialInput?: string;
  initialInputDelay?: number;
  shellType?: ShellType;
  model?: string;
  account?: string;
  allowedAccounts?: string[];
  claudeSessionId?: string;
  cursorSessionId?: string;
  codexSessionId?: string;
  piSessionId?: string;
  piSessionFile?: string;
  opencodeSessionId?: string;
  museSessionId?: string;
  grokSessionId?: string;
  antigravitySessionId?: string;
  projectName?: string;
  /** Stable project-board ID when the project has one; optional for legacy sessions and older peers. */
  projectId?: string;
  parentBridgeId?: string;
  parentSessionId?: string;
  requireGreenPr?: boolean;
  /** @deprecated Ignored compatibility input. Ordinary sessions use task + parent. */
  orchestrator?: boolean;
  suppressBriefing?: boolean;
  createMissingWorkingDir?: boolean;
}

export interface BridgeExecPayload {
  command: string;
  workingDir?: string;
  timeout?: number;
  bridgeId?: string;
}

export interface StopSessionPayload {
  sessionId: string;
  bridgeId?: string;
}

export interface HandoffSessionPayload {
  sessionId: string;
  shellType?: ShellType;
  model?: string;
  name?: string;
}

export interface GetHistoryPayload {
  sessionId: string;
}

export interface RenameSessionPayload {
  sessionId: string;
  name: string;
}

export interface UpdateSessionParentPayload {
  sessionId: string;
  parentBridgeId?: string;
  parentSessionId: string | null;
}

export interface RemoveSessionPayload {
  sessionId: string;
  /** Only remove if the session is completed/error (bulk-clear race guard). */
  onlyIfFinished?: boolean;
}

export interface ClearTerminalPayload {
  sessionId: string;
}

export interface GetSessionUsagePayload {
  sessionId: string;
  bridgeId?: string;
}

export interface GetSessionsUsagePayload {
  sessionIds: string[];
  bridgeId?: string;
}

export type CommandPayload = ForwardPeerPacketPayload | SendSessionMessagePayload | GetPullRequestStatusesPayload | SessionPreviewStatusRequest | SessionPreviewChunkRequest | GetBridgeUpdatePayload | UpdateBridgePayload | GetSessionAttentionPayload | GetAttentionSummaryPayload | ResolveSessionAttentionPayload | AnswerSessionAttentionPayload | CreateSessionPayload | StopSessionPayload | HandoffSessionPayload | GetHistoryPayload | RenameSessionPayload | RemoveSessionPayload | BridgeExecPayload | ClearTerminalPayload | UpdateSessionParentPayload | GetSessionUsagePayload | GetSessionsUsagePayload | Record<string, unknown>
  | import('./quota/types.js').GetModelRoutingPayload | import('./quota/types.js').SetModelRoutingPayload;

export interface CommandResponse {
  requestId: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface ClaudeStreamEvent {
  type: string;
  subtype?: string;
  content_block?: {
    type: string;
    text?: string;
    name?: string;
    id?: string;
    input?: Record<string, unknown>;
  };
  delta?: {
    type: string;
    text?: string;
    partial_json?: string;
  };
  index?: number;
  message?: {
    id: string;
    role: string;
    model: string;
    stop_reason?: string;
  };
  tool_name?: string;
  result?: string;
  duration_ms?: number;
  duration_api_ms?: number;
  is_error?: boolean;
  num_turns?: number;
  session_id?: string;
  cost_usd?: number;
}

export interface BridgeConfig {
  token: string;
  centrifugoUrl: string;
  dataDir: string;
  bridgeId: string;
  userId: string;
}

export interface BridgePresenceInfo {
  bridgeId: string;
  hostname: string;
  connectedAt: string;
}
