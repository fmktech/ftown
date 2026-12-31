import { PEER_BROWSER_PACKET, PEER_FORWARD_PATH, PEER_RENDEZVOUS_PATH } from '../../protocol/peer-routing.js';
import { TICKET_NOTIFICATION_WIRE, TICKET_NOTIFICATION_INBOX } from '../../ticket-notification-protocol.js';
import { PROJECT_MOVE, PROJECT_DIRECTORY, boardCommandForPath } from '../../project-directory-protocol.js';
import { SKILLS_CHANGE_PATH, SKILLS_PATH } from '../../skills-protocol.js';
import { SKILLS_SYNC_PATH } from '../../skill-sync-protocol.js';
import { INSTRUCTIONS_LOCAL, INSTRUCTIONS_SYNC, INSTRUCTIONS_WIRE } from '../../instructions-protocol.js';
import { TRANSFER_LOCAL, TRANSFER_WIRE } from '../../folder-transfer-protocol.js';
import { PORT_FORWARD_LOCAL, PORT_FORWARD_WIRE } from '../../port-forward-protocol.js';
import type { ApplicationJson, EndpointPermission } from '../protocol.js';
import { BridgeSecurityError } from './errors.js';
import { SESSION_BOARD_CHUNK_BYTES } from '../../session-board-protocol.js';

export interface OperationPermission { permission: EndpointPermission; mutating: boolean; operation: string; sessionId: string | null }
const session = /^[A-Za-z0-9_-]+$/;
const readCommands = new Set(['get_project_discussion', 'list_projects', 'get_project_digests', 'get_project_board', 'get_ticket_comments', 'get_instructions', 'list_skills', 'get_direct_address', 'get_member_list_mark', 'get_dashboard_events', 'get_peer_routes', 'get_pull_request_statuses', 'session_preview_status', 'session_preview_chunk', 'get_bridge_update', 'list_sessions', 'get_host_resources', 'get_history', 'get_session_usage', 'get_sessions_usage', 'get_session_attention', 'get_session_attention_result', 'get_attention_summary',
  'ledger_head', 'ledger_chain',
  'get_model_routing', 'get_accounts', 'get_session_board', 'list_native_sessions']);
const controlCommands = new Set(['mutate_project_discussion', 'mutate_project_board', 'set_instructions', 'change_skill', 'update_bridge', 'create_session', 'stop_session', 'dismiss_session_block', 'dismiss_review', 'retry_session', 'handoff_session', 'send_message', 'rename_session', 'remove_session',
  'bridge_exec', 'clear_terminal', 'update_session_parent', 'move_session_to_project', 'resolve_session_attention', 'answer_session_attention',
  'set_model_routing']);
const adminCommands = new Set(['security_devices', 'security_invite', 'security_revoke']);
const result = (permission: EndpointPermission, operation: string, sessionId: string | null = null): OperationPermission =>
  ({ permission, mutating: permission === 'control' || ['security_invite', 'security_revoke'].includes(operation), operation, sessionId });
const deny = (): never => { throw new BridgeSecurityError('permission_denied'); };
const object = (value: ApplicationJson | undefined): { [key: string]: ApplicationJson } | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
/** Every query key must be allowed and appear at most once. */
const queryAllows = (url: URL, allowed: string[]): boolean =>
  [...url.searchParams.keys()].every(key => allowed.includes(key)) && allowed.every(key => url.searchParams.getAll(key).length <= 1);

/** Deliberately semantic: GET inbox consumes mail unless explicitly non-consuming. */
export function classifyHttp(method: string, path: string): OperationPermission {
  if (path.length > 16_384 || !path.startsWith('/api/') || path.includes('#') || path.includes('\\') || path.split('?')[0].includes('%')) return deny();
  const url = new URL(path, 'http://bridge.invalid');
  if (url.origin !== 'http://bridge.invalid' || url.pathname.split('/').some(part => part === '.' || part === '..')
    || path.split('?')[0] !== url.pathname) return deny();
  if (url.pathname === PEER_BROWSER_PACKET) return method === 'POST' && !url.search
    ? { ...result('read', 'peer_browser_wire'), mutating: true } : deny();
  const boardCommand = boardCommandForPath(url.pathname);
  if (boardCommand) return method === 'POST' && !url.search ? classifyCommand(boardCommand) : deny();
  if (url.pathname === TICKET_NOTIFICATION_WIRE) return method === 'POST' && !url.search ? result('control', 'ticket_notify') : deny();
  if (url.pathname === TICKET_NOTIFICATION_INBOX) return method === 'GET' && queryAllows(url, ['after', 'limit']) ? result('read', 'ticket_inbox') : deny();
  if (url.pathname === PROJECT_MOVE) return method === 'POST' && !url.search ? result('control', 'project_move') : deny();
  if (url.pathname === PROJECT_DIRECTORY) return method === 'POST' && !url.search ? result('read', 'project_directory') : deny();
  if (url.pathname === INSTRUCTIONS_SYNC) return method === 'POST' && !url.search ? result('control', 'instructions_sync') : deny();
  if (url.pathname === INSTRUCTIONS_LOCAL || url.pathname === INSTRUCTIONS_WIRE) {
    return method === 'POST' && !url.search ? result(url.pathname === INSTRUCTIONS_LOCAL ? 'control' : 'read', url.pathname === INSTRUCTIONS_LOCAL ? 'instructions_local' : 'instructions_wire') : deny();
  }
  if (url.pathname === TRANSFER_LOCAL || url.pathname === TRANSFER_WIRE) {
    return method === 'POST' && !url.search ? result('control', url.pathname === TRANSFER_LOCAL ? 'transfer_local' : 'transfer_wire') : deny();
  }
  if (url.pathname === PORT_FORWARD_LOCAL || url.pathname === PORT_FORWARD_WIRE) {
    return method === 'POST' && !url.search ? result('control', url.pathname === PORT_FORWARD_LOCAL ? 'port_forward_local' : 'port_forward_wire') : deny();
  }
  if (url.pathname === '/api/team-questions') return method === 'GET' && queryAllows(url, ['parent']) ? result('read', 'team_questions') : deny();
  if (url.pathname === '/api/team-event') return method === 'POST' && !url.search ? result('control', 'team_event') : deny();
  if (url.pathname === '/api/child-plan') return method === 'POST' && !url.search ? result('control', 'child_plan') : deny();
  if (url.pathname === '/api/sessions') {
    if (method === 'GET') return result('read', 'sessions_list');
    if (method === 'POST') return result('control', 'sessions_create');
    return deny();
  }
  // Cross-bridge control (the local API server additionally limits both to the OS-local CLI).
  if (url.pathname === SKILLS_CHANGE_PATH) return method === 'POST' && !url.search ? result('control', 'change_skill') : deny();
  if (url.pathname === SKILLS_SYNC_PATH) return method === 'POST' && !url.search ? result('control', 'skills_sync') : deny();
  if (url.pathname === SKILLS_PATH) return method === 'POST' && !url.search ? result('read', 'list_skills') : deny();
  if (url.pathname === '/api/host-resources') return method === 'GET' && !url.search ? result('read', 'get_host_resources') : deny();
  if (url.pathname === '/api/peers') return method === 'GET' && queryAllows(url, ['probe', 'resources']) ? result('read', 'peers_list') : deny();
  if (url.pathname === '/api/peers/sessions') return method === 'GET' && !url.search ? result('read', 'remembered_sessions') : deny();
  if (url.pathname === '/api/peers/http') return method === 'POST' && !url.search ? result('control', 'peers_http') : deny();
  if (url.pathname === PEER_RENDEZVOUS_PATH) return method === 'POST' && !url.search ? result('read', 'peer_rendezvous') : deny();
  // Tunnel setup between bridges; the security service accepts it only on a pinned bridge link of its own.
  if (url.pathname === PEER_FORWARD_PATH) return method === 'POST' && !url.search ? result('read', 'peer_forward') : deny();
  // Direct link setup between two bridges of the account (the local API server limits it to peer bridges).
  if (url.pathname === '/api/peers/link') return method === 'POST' && !url.search ? result('control', 'peers_link') : deny();
  if (method === 'GET' && url.pathname === '/api/archive') return result('read', 'archive_list');
  if (method === 'GET' && url.pathname === '/api/inbox/resolve') return result('read', 'inbox_resolve');
  if (method === 'GET' && url.pathname === '/api/browser/events') return result('read', 'local_events');
  const chat = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/preview-chat(?:\/(send|reply))?$/.exec(url.pathname);
  if (chat) {
    if (!chat[2] && method === 'GET' && [...url.searchParams.keys()].every(key => key === 'cursor') && url.searchParams.getAll('cursor').length <= 1) return result('read', 'preview_chat_list', chat[1]);
    if (chat[2] && method === 'POST' && !url.search) return result('control', `preview_chat_${chat[2]}`, chat[1]);
    return deny();
  }
  const preview = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/preview$/.exec(url.pathname);
  if (preview) return !url.search && (method === 'PUT' || method === 'DELETE') ? result('control', 'session_preview_register', preview[1]) : deny();
  const card = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/card$/.exec(url.pathname);
  if (card) {
    if (url.search) return deny();
    if (method === 'GET') return result('read', 'card_get', card[1]);
    if (method === 'PUT') return result('control', 'card_set', card[1]);
    if (method === 'DELETE') return result('control', 'card_clear', card[1]);
    return deny();
  }
  const board = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/board$/.exec(url.pathname);
  if (board) return method === 'GET' && queryAllows(url, ['since', 'ready', 'all']) ? result('read', 'board_get', board[1]) : deny();
  const events = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/events$/.exec(url.pathname);
  if (events) return method === 'GET' && queryAllows(url, ['since', 'limit', 'waitSeconds']) ? result('read', 'events_get', events[1]) : deny();
  const planItem = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/plan\/(p\d{1,6})$/.exec(url.pathname);
  if (planItem) {
    if (url.search) return deny();
    if (method === 'PATCH') return result('control', 'plan_patch', planItem[1]);
    if (method === 'DELETE') return result('control', 'plan_remove', planItem[1]);
    return deny();
  }
  const plan = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/plan$/.exec(url.pathname);
  if (plan) {
    if (url.search) return deny();
    if (method === 'GET') return result('read', 'plan_get', plan[1]);
    if (method === 'POST') return result('control', 'plan_add', plan[1]);
    return deny();
  }
  if (url.pathname === '/api/loops' || /^\/api\/loops\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?$/.test(url.pathname)) {
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) return deny();
    return { permission: method === 'GET' ? 'read' : 'control', mutating: false, operation: 'automation_removed', sessionId: null };
  }
  const brief = /^\/api\/sessions\/([A-Za-z0-9_-]{1,200})\/brief(?:\/(notes))?$/.exec(url.pathname);
  if (brief) {
    if (url.search) return deny();
    if (!brief[2]) {
      if (method === 'GET') return result('read', 'brief_get', brief[1]);
      if (method === 'PUT') return result('control', 'brief_set', brief[1]);
      if (method === 'DELETE') return result('control', 'brief_clear', brief[1]);
      return deny();
    }
    return method === 'POST' ? result('control', 'brief_note', brief[1]) : deny();
  }
  if (url.pathname === '/api/worktrees')
    return method === 'GET' && !url.search ? result('read', 'worktrees_list') : deny();
  if (url.pathname === '/api/worktrees/prune')
    return method === 'POST' && !url.search ? result('control', 'worktrees_prune') : deny();
  if (url.pathname === '/api/worktrees/remove')
    return method === 'POST' && !url.search ? result('control', 'worktrees_remove') : deny();
  const inboxAck = /^\/api\/sessions\/([A-Za-z0-9_-]+)\/inbox\/ack$/.exec(url.pathname);
  if (inboxAck) return method === 'POST' && !url.search ? result('control', 'messages_ack', inboxAck[1]) : deny();
  const inboxChunk = /^\/api\/sessions\/([A-Za-z0-9_-]+)\/inbox\/([A-Za-z0-9_-]+)\/chunk$/.exec(url.pathname);
  if (inboxChunk) return method === 'GET' && queryAllows(url, ['cursor']) ? result('read', 'messages_peek', inboxChunk[1]) : deny();
  const match = /^\/api\/sessions\/([A-Za-z0-9_-]+)(?:\/(screen|grep|keys|message|inbox|resize|usage|running|revive|stop|retry|handoff|attention)(?:\/(ack|resolve|ask)|\/([A-Za-z0-9_-]{1,100})(?:\/(answer|escalate|received))?)?)?$/.exec(url.pathname);
  if (!match) return deny();
  const [, id, suffix, attentionAction, eventId, attentionVerb] = match;
  if ((attentionAction || eventId || attentionVerb) && suffix !== 'attention') return deny();
  if (!suffix) {
    if (method === 'GET') return result('read', 'sessions_get', id);
    if (method === 'PATCH') return result('control', 'sessions_update', id);
    if (method === 'DELETE') {
      if (!queryAllows(url, ['worktree'])) return deny();
      const worktree = url.searchParams.get('worktree');
      if (worktree !== null && worktree !== 'keep' && worktree !== 'force') return deny();
      return result('control', 'sessions_remove', id);
    }
    return deny();
  }
  if (suffix === 'attention' && eventId === 'routed')
    return method === 'GET' && !url.search ? result('read', 'attention_routed', id) : deny();
  // Parent answer/escalate act on an open item, received on an answered one; only POST is allowed.
  if (attentionVerb)
    return method === 'POST' && !url.search ? result('control', `attention_${attentionVerb}`, id) : deny();
  // Single attention item read (long-poll). ack/resolve/ask are matched above and never reach here.
  if (eventId) return method === 'GET' ? result('read', 'attention_get', id) : deny();
  if (suffix === 'inbox' && method === 'GET') {
    // Native wake registration mutates the delivery target even when peek=1.
    const peek = url.searchParams.getAll('peek');
    const readOnly = peek.length === 1 && peek[0] === '1'
      && !url.searchParams.has('adapter') && !url.searchParams.has('nativeSessionId');
    return result(readOnly ? 'read' : 'control', readOnly ? 'messages_peek' : 'messages_read', id);
  }
  if (method === 'GET' && ['screen', 'usage', 'running', 'attention'].includes(suffix) && !attentionAction) return result('read', `${suffix}_get`, id);
  if (method === 'POST' && suffix === 'grep' && !attentionAction) return result('read', 'history_search', id);
  if (method === 'POST' && ['keys', 'message', 'inbox', 'resize', 'revive', 'stop', 'retry', 'handoff', 'attention'].includes(suffix)) {
    return result('control', attentionAction ? `attention_${attentionAction}` : `${suffix}_send`, id);
  }
  if (method === 'DELETE' && suffix === 'screen') return result('control', 'screen_clear', id);
  return deny();
}

export function classifyCommand(command: string, payload?: ApplicationJson): OperationPermission {
  const body = object(payload);
  const sessionId = typeof body?.sessionId === 'string' && session.test(body.sessionId) ? body.sessionId : null;
  // An opaque packet may contain a change. The destination determines the browser's required permission.
  if (command === 'forward_peer_packet') return { ...result('read', command), mutating: true };
  if (command === 'get_attention_summary') {
    if (!body || typeof body.bridgeId !== 'string' || !body.bridgeId || !Array.isArray(body.sessionIds)
      || body.sessionIds.length > 500 || Object.keys(body).some(key => !['bridgeId', 'sessionIds'].includes(key))
      || body.sessionIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)
        || ['__proto__', 'constructor', 'prototype'].includes(id))) return deny();
    return result('read', command);
  }
  if (command === 'get_session_board') {
    if (!body || typeof body.bridgeId !== 'string' || !body.bridgeId || !sessionId || sessionId.length > 200
      || Object.keys(body).some(key => !['bridgeId', 'sessionId', 'snapshotId', 'offset'].includes(key))
      || Object.hasOwn(body, 'snapshotId') !== Object.hasOwn(body, 'offset')
      || (Object.hasOwn(body, 'snapshotId') && (typeof body.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(body.snapshotId)
        || typeof body.offset !== 'number' || !Number.isSafeInteger(body.offset) || body.offset < 0 || body.offset % SESSION_BOARD_CHUNK_BYTES !== 0))) return deny();
    return result('read', command, sessionId);
  }
  if (command === 'get_pull_request_review' || command === 'get_pull_request_review_chunk') return sessionId && sessionId.length <= 200 ? result('read', command, sessionId) : deny();
  if (command === 'session_preview_status' || command === 'session_preview_chunk') return sessionId && sessionId.length <= 200 ? result('read', command, sessionId) : deny();
  if (command === 'preview_chat_list' || command === 'preview_chat_send' || command === 'preview_chat_reply') return sessionId && sessionId.length <= 200 ? result(command === 'preview_chat_list' ? 'read' : 'control', command, sessionId) : deny();
  // The same permission as terminal input: both put text into the session.
  if (command === 'upload_session_image' || command === 'paste_session_images') return sessionId && sessionId.length <= 200 ? result('control', command, sessionId) : deny();
  if (readCommands.has(command)) return result('read', command, sessionId);
  if (controlCommands.has(command)) return result('control', command, sessionId);
  if (adminCommands.has(command)) return result('admin', command, sessionId);
  if (command === 'terminal_watch' || command === 'terminal_unwatch' || command === 'webrtc_offer'
    || command === 'webrtc_answer' || command === 'webrtc_ice' || command === 'webrtc_close') return result('read', command, sessionId);
  // Unknown commands are denied by default.
  return deny();
}

export function classifyTerminal(frameType: string): OperationPermission {
  if (['attach', 'detach', 'init', 'ping', 'pong', 'settle', 'hello'].includes(frameType)) return result('read', `terminal_${frameType}`);
  if (frameType === 'input' || frameType === 'resize') return result('control', `terminal_${frameType}`);
  return deny();
}
