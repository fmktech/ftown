import { LEGACY_BROWSER_UNLOCK_MS } from '../browser-unlock-lifetime.js';
/**
 * Wire protocol of the authenticated browser session, carried inside TLS 1.3 between a browser device and a bridge.
 * Shared by both ends; no platform imports.
 */
import { fromBase64Url, fromUtf8, toBase64Url, utf8, uint32, type Bytes } from './bytes.js';
import { ledgerChallenge, type LedgerHooks } from './ledger-core.js';

export const SESSION_VERSION = 1;
export const MAX_MESSAGE_BYTES = 262_144;
export const ROSTER_CHUNK_CHARS = 131_072;
export const MAX_ROSTER_CHARS = 32 * 1024 * 1024;
export const MAX_RPC_IN_FLIGHT = 16;
export const MAX_SOCKETS = 4;
export const MAX_PAIR_IN_FLIGHT = 4;
export const MAX_OFFERS_IN_FLIGHT = 1;
export const MAX_WS_DATA_CHARS = 200_000;
export const MAX_SDP_BYTES = 20_000;
export const MAX_UNLOCK_REFUSALS = 5;
export const EXPORTER_LENGTH = 32;
// Encoded into ordinary v1 nonces so legacy clients can still complete their bridge-local unlock.
export const WORKSPACE_UNLOCK_NONCE_PREFIX = 'ftwu01';
export const EXTENDED_UNLOCK_NONCE_MARKER = 'ftwu02';
export const COMPATIBLE_UNLOCK_NONCE_MARKER = 'ftwu03';
const encodedUnlockNoncePrefix = toBase64Url(utf8(WORKSPACE_UNLOCK_NONCE_PREFIX));
export const DEVICE_AUTH_LABEL = 'EXPERIMENTAL ftown workspace device auth v1';
export const ACCOUNT_UNLOCK_LABEL = 'EXPERIMENTAL ftown workspace account unlock v1';
export const TLS_PROFILE = { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384', group: 'SecP384r1MLKEM1024' } as const;

// Field limits.
const LEDGER_ID = /^[\w-]{43}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const SOCKET_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CREDENTIAL_ID = /^[\w-]{1,2048}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const ML_DSA_87_SIGNATURE_CHARS = 6170;
const MAX_AUTHENTICATOR_DATA_CHARS = 5462;
const MAX_CLIENT_DATA_CHARS = 5462;
const MAX_DER_SIGNATURE_CHARS = 96;
const MAX_ID = 0x7fffffff;

export function exporterContext(workspaceId: string, bridgeMemberId: string): Bytes {
  return utf8(workspaceId + '\n' + bridgeMemberId);
}

/** The 32 bytes the device signs with ML-DSA-87 to prove itself on this TLS session. */
export function deviceAuthChallenge(hooks: Pick<LedgerHooks, 'sha256'>, input: {
  workspaceId: string; bridge: string; member: string; binding: Uint8Array;
}): Bytes {
  if (input.binding.length !== EXPORTER_LENGTH) throw new Error('Invalid session binding');
  return ledgerChallenge(hooks, 'pq-browser-auth', {
    workspaceId: input.workspaceId, bridge: input.bridge, member: input.member, binding: toBase64Url(input.binding),
  });
}

/** Only send the extension to bridges advertising it for this ledger generation. */
export function supportsWorkspaceUnlock(nonce: string, generation: number): boolean {
  if (!nonce.startsWith(encodedUnlockNoncePrefix)) return false;
  const bytes = fromBase64Url(nonce, 32);
  return new DataView(bytes.buffer).getUint32(12) === generation;
}

function advertisesUnlockMarker(nonce: string, generation: number, marker: string): boolean {
  return supportsWorkspaceUnlock(nonce, generation) &&
    toBase64Url(fromBase64Url(nonce, 32).subarray(16, 22)) === toBase64Url(utf8(marker));
}

export function supportsCompatibleWorkspaceUnlock(nonce: string, generation: number): boolean {
  return advertisesUnlockMarker(nonce, generation, COMPATIBLE_UNLOCK_NONCE_MARKER);
}

export function supportsExtendedWorkspaceUnlock(nonce: string, generation: number): boolean {
  return supportsCompatibleWorkspaceUnlock(nonce, generation) ||
    advertisesUnlockMarker(nonce, generation, EXTENDED_UNLOCK_NONCE_MARKER);
}

export function receiptUsesLegacyLifetime(receipt: WorkspaceUnlockReceipt): boolean {
  try {
    const timestamp = new DataView(fromBase64Url(receipt.body.nonce, 32).buffer);
    const issuedAt = timestamp.getUint16(6) * 2 ** 32 + timestamp.getUint32(8);
    return receipt.body.expiresAt <= issuedAt + LEGACY_BROWSER_UNLOCK_MS;
  } catch { return false; }
}

/** The WebAuthn challenge that unlocks a device's account on this bridge for this TLS session. */
export function accountUnlockChallenge(hooks: Pick<LedgerHooks, 'sha256'>, input: {
  workspaceId: string; bridge: string; member: string; account: string; binding: Uint8Array; nonce: string;
}): Bytes {
  if (input.binding.length !== EXPORTER_LENGTH || !NONCE.test(input.nonce)) throw new Error('Invalid unlock binding');
  return ledgerChallenge(hooks, 'account-unlock', {
    workspaceId: input.workspaceId, bridge: input.bridge, member: input.member, account: input.account,
    binding: toBase64Url(input.binding), nonce: input.nonce,
  });
}

// ---- Framing ----

/** 4-byte big-endian length followed by a UTF-8 JSON object. Throws on an oversized message. */
export const encodeMessage = (message: object): Bytes => encodeText(JSON.stringify(message));
export function encodeText(text: string): Bytes {
  const body = utf8(text);
  if (body.length > MAX_MESSAGE_BYTES) throw new Error('Session message too large');
  const frame = new Uint8Array(4 + body.length);
  frame.set(uint32(body.length), 0);
  frame.set(body, 4);
  return frame;
}

/** Incremental decoder. Throws on oversize, malformed UTF-8 or JSON, or a value that is not a plain object. */
export class FrameDecoder {
  #header = new Uint8Array(4);
  #headerUsed = 0;
  #body: Uint8Array | null = null;
  #bodyUsed = 0;
  #failed = false;

  push(data: Uint8Array): Record<string, unknown>[] {
    if (this.#failed) throw new Error('Session framing failed');
    const out: Record<string, unknown>[] = [];
    try {
      let offset = 0;
      while (offset < data.length) {
        if (!this.#body) {
          const take = Math.min(4 - this.#headerUsed, data.length - offset);
          this.#header.set(data.subarray(offset, offset + take), this.#headerUsed);
          this.#headerUsed += take;
          offset += take;
          if (this.#headerUsed < 4) break;
          const length = new DataView(this.#header.buffer).getUint32(0);
          if (length < 2 || length > MAX_MESSAGE_BYTES) throw new Error('Invalid session message length');
          this.#body = new Uint8Array(length);
          this.#bodyUsed = 0;
        }
        const take = Math.min(this.#body.length - this.#bodyUsed, data.length - offset);
        this.#body.set(data.subarray(offset, offset + take), this.#bodyUsed);
        this.#bodyUsed += take;
        offset += take;
        if (this.#bodyUsed < this.#body.length) break;
        const body = this.#body;
        this.#body = null;
        this.#headerUsed = 0;
        const value: unknown = JSON.parse(fromUtf8(body));
        if (!isPlainObject(value)) throw new Error('Session message is not an object');
        out.push(value);
      }
    } catch (error) {
      this.#failed = true;
      this.#body = null;
      throw error instanceof Error ? error : new Error('Session framing failed');
    }
    return out;
  }

  /** True when no partial message is buffered. */
  get idle(): boolean { return this.#headerUsed === 0 && this.#body === null; }
}

// ---- Message types ----

export interface View { generation: number; revision: number; head: string }
export interface PasskeyAssertion { authenticatorData: string; clientDataJSON: string; signature: string }
export interface WorkspaceUnlockReceipt {
  body: {
    workspace: string; issuer: string; member: string; account: string; credentialId: string;
    generation: number; nonce: string; binding: string; expiresAt: number; assertion: PasskeyAssertion;
  };
  signature: string;
}
export type RpcPath = 'envelope' | 'events' | 'enrollment';
export function isRpcPath(value: unknown): value is RpcPath {
  return value === 'envelope' || value === 'events' || value === 'enrollment';
}
export type PairOp = 'begin' | 'proof' | 'receipt';

export type HelloSession = { t: 'hello'; v: 1; mode: 'session'; workspace: string; member: string; proof: string; view: View };
export type HelloPair = { t: 'hello'; v: 1; mode: 'pair'; workspace: string; invite: string };
export type Hello = HelloSession | HelloPair;

/** Application messages a client may send in session mode after welcome. */
export type ClientApp =
  | { t: 'rpc'; id: number; path: RpcPath; packet: unknown }
  | { t: 'ws-open'; id: string }
  | { t: 'ws'; id: string; data: string }
  | { t: 'ws-close'; id: string }
  | { t: 'rtc-offer'; id: string; sdp: string; hostOnly?: true }
  | { t: 'ping'; id: string }
  | { t: 'pong'; id: string };
export type ClientSession =
  | { t: 'roster' }
  | { t: 'unlock'; credentialId: string; assertion: PasskeyAssertion; workspaceReceipt?: true; extendedUnlock?: true; compatibleUnlock?: true }
  | { t: 'resume-unlock'; receipt: WorkspaceUnlockReceipt }
  | ClientApp;
export type ClientPair = { t: 'pair'; id: number; op: PairOp; body: unknown };

export type Welcome =
  | { t: 'welcome'; v: 1; mode: 'session'; view: View & { leaseUntil: number }; unlock: { until: number } | { nonce: string } }
  | { t: 'welcome'; v: 1; mode: 'pair' };
export type Refused = { t: 'refused'; reason: 'unknown' | 'expired' };
export type RosterChunk = { t: 'roster'; seq: number; last: boolean; data: string };
/** A page asks this by an ordinary call on a direct session once it is unlocked; a computer that does not know it refuses the call and nothing changes. */
export const ANSWER_PARTS_REQUEST = { type: 'workspace-answer-parts', version: 1 } as const;
export const ANSWER_PART_CHARS = 8_000;
/** A piece of the text of one large 'rpc' message. */
export type AnswerPart = { t: 'rpc-part'; id: number; seq: number; last: boolean; data: string };
export function isAnswerPartsRequest(value: unknown): boolean {
  return isPlainObject(value) && keys(value, ['type', 'version']) && value.type === ANSWER_PARTS_REQUEST.type && value.version === ANSWER_PARTS_REQUEST.version;
}
/** The text of an 'rpc' message as it is, or cut into parts if it is large. */
export function answerParts(id: number, text: string): string[] {
  if (text.length <= 2 * ANSWER_PART_CHARS) return [text];
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += ANSWER_PART_CHARS) {
    parts.push(JSON.stringify({ t: 'rpc-part', id, seq: parts.length, last: at + ANSWER_PART_CHARS >= text.length, data: text.slice(at, at + ANSWER_PART_CHARS) } satisfies AnswerPart));
  }
  return parts;
}
export type ServerSession =
  | AnswerPart
  | RosterChunk
  | { t: 'unlocked'; until: number; receipt?: WorkspaceUnlockReceipt; legacyReceipt?: WorkspaceUnlockReceipt }
  | { t: 'unlock-refused'; nonce: string }
  | { t: 'locked'; nonce: string }
  | { t: 'rpc'; id: number; status: number; body?: unknown }
  | { t: 'ws-opened'; id: string }
  | { t: 'ws-closed'; id: string }
  | { t: 'ws'; id: string; data: string }
  | { t: 'ws-close'; id: string }
  | { t: 'rtc-answer'; id: string; sdp: string }
  | { t: 'rtc-refused'; id: string }
  | { t: 'ping'; id: string }
  | { t: 'pong'; id: string }
  | { t: 'error'; id?: number | string; code: 'locked' };
export type ServerPair = { t: 'pair'; id: number; ok: true; result: unknown } | { t: 'pair'; id: number; ok: false } | RosterChunk;

// ---- Validators (exact key sets, bounded values) ----

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  for (const key of required) if (!Object.hasOwn(value, key)) return false;
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) return false;
  return true;
}
const str = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);
const stamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const msgId = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_ID;
const boundedB64 = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && B64URL.test(value);
function sdpOk(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SDP_BYTES && utf8(value).length <= MAX_SDP_BYTES;
}
function view(value: unknown): value is View {
  return isPlainObject(value) && keys(value, ['generation', 'revision', 'head']) &&
    stamp(value.generation) && stamp(value.revision) && str(value.head, LEDGER_ID);
}
function assertion(value: unknown): value is PasskeyAssertion {
  return isPlainObject(value) && keys(value, ['authenticatorData', 'clientDataJSON', 'signature']) &&
    boundedB64(value.authenticatorData, MAX_AUTHENTICATOR_DATA_CHARS) && boundedB64(value.clientDataJSON, MAX_CLIENT_DATA_CHARS) &&
    boundedB64(value.signature, MAX_DER_SIGNATURE_CHARS);
}
export function isWorkspaceUnlockReceipt(value: unknown): value is WorkspaceUnlockReceipt {
  if (!isPlainObject(value) || !keys(value, ['body', 'signature']) || typeof value.signature !== 'string' ||
      value.signature.length !== ML_DSA_87_SIGNATURE_CHARS || !B64URL.test(value.signature)) return false;
  const body = value.body;
  return isPlainObject(body) && keys(body, ['workspace', 'issuer', 'member', 'account', 'credentialId',
    'generation', 'nonce', 'binding', 'expiresAt', 'assertion']) &&
    str(body.workspace, LEDGER_ID) && str(body.issuer, LEDGER_ID) && str(body.member, LEDGER_ID) && str(body.account, LEDGER_ID) &&
    str(body.credentialId, CREDENTIAL_ID) && stamp(body.generation) && str(body.nonce, NONCE) && str(body.binding, NONCE) &&
    stamp(body.expiresAt) && assertion(body.assertion);
}

const fail = (): never => { throw new Error('Invalid session message'); };

export function parseHello(value: Record<string, unknown>): Hello {
  if (value.t !== 'hello' || value.v !== SESSION_VERSION) return fail();
  if (value.mode === 'session' && keys(value, ['t', 'v', 'mode', 'workspace', 'member', 'proof', 'view']) &&
      str(value.workspace, LEDGER_ID) && str(value.member, LEDGER_ID) && view(value.view) &&
      typeof value.proof === 'string' && value.proof.length === ML_DSA_87_SIGNATURE_CHARS && B64URL.test(value.proof)) {
    return value as unknown as HelloSession;
  }
  if (value.mode === 'pair' && keys(value, ['t', 'v', 'mode', 'workspace', 'invite']) &&
      str(value.workspace, LEDGER_ID) && str(value.invite, UUID)) {
    return value as unknown as HelloPair;
  }
  return fail();
}

/** Messages after hello; anything else (including a second hello or a pairing message) throws. */
export function parseClientSession(value: Record<string, unknown>): ClientSession {
  const ok = (() => {
    switch (value.t) {
      case 'roster': return keys(value, ['t']);
      case 'unlock': return keys(value, ['t', 'credentialId', 'assertion'], ['workspaceReceipt', 'extendedUnlock', 'compatibleUnlock']) &&
        (value.compatibleUnlock === undefined || (value.compatibleUnlock === true && value.extendedUnlock === true)) &&
        (value.extendedUnlock === undefined || (value.extendedUnlock === true && value.workspaceReceipt === true)) &&
        (value.workspaceReceipt === undefined || value.workspaceReceipt === true) && str(value.credentialId, CREDENTIAL_ID) && assertion(value.assertion);
      case 'resume-unlock': return keys(value, ['t', 'receipt']) && isWorkspaceUnlockReceipt(value.receipt);
      case 'rpc': return keys(value, ['t', 'id', 'path', 'packet']) && msgId(value.id) && isRpcPath(value.path);
      case 'ws-open': case 'ws-close': case 'ping': case 'pong': return keys(value, ['t', 'id']) && str(value.id, SOCKET_ID);
      case 'ws': return keys(value, ['t', 'id', 'data']) && str(value.id, SOCKET_ID) && typeof value.data === 'string' && value.data.length <= MAX_WS_DATA_CHARS;
      case 'rtc-offer': return keys(value, ['t', 'id', 'sdp'], ['hostOnly']) && (value.hostOnly === undefined || value.hostOnly === true) && str(value.id, SOCKET_ID) && sdpOk(value.sdp);
      default: return false;
    }
  })();
  return ok ? value as unknown as ClientSession : fail();
}

export function parseClientPair(value: Record<string, unknown>): ClientPair {
  if (value.t === 'pair' && keys(value, ['t', 'id', 'op', 'body']) && msgId(value.id) &&
      (value.op === 'begin' || value.op === 'proof' || value.op === 'receipt')) return value as unknown as ClientPair;
  return fail();
}

/** The first server message: welcome for the requested mode, or refused. */
export function parseServerOpening(value: Record<string, unknown>, mode: 'session' | 'pair'): Welcome | Refused {
  if (value.t === 'refused' && keys(value, ['t', 'reason']) && (value.reason === 'unknown' || (mode === 'session' && value.reason === 'expired'))) {
    return value as unknown as Refused;
  }
  if (value.t !== 'welcome' || value.v !== SESSION_VERSION || value.mode !== mode) return fail();
  if (mode === 'pair') return keys(value, ['t', 'v', 'mode']) ? value as unknown as Welcome : fail();
  if (!keys(value, ['t', 'v', 'mode', 'view', 'unlock']) || !isPlainObject(value.view) || !isPlainObject(value.unlock)) return fail();
  const { leaseUntil, ...rest } = value.view;
  if (!stamp(leaseUntil) || !view(rest)) return fail();
  const unlock = value.unlock;
  if (!((keys(unlock, ['until']) && stamp(unlock.until)) || (keys(unlock, ['nonce']) && str(unlock.nonce, NONCE)))) return fail();
  return value as unknown as Welcome;
}

function rosterChunk(value: Record<string, unknown>): boolean {
  return keys(value, ['t', 'seq', 'last', 'data']) && stamp(value.seq) && typeof value.last === 'boolean' &&
    typeof value.data === 'string' && value.data.length <= ROSTER_CHUNK_CHARS;
}

export function parseServerSession(value: Record<string, unknown>): ServerSession {
  const ok = (() => {
    switch (value.t) {
      case 'roster': return rosterChunk(value);
      case 'unlocked': return keys(value, ['t', 'until'], ['receipt', 'legacyReceipt']) && stamp(value.until) &&
        (value.legacyReceipt === undefined || (isWorkspaceUnlockReceipt(value.receipt) && isWorkspaceUnlockReceipt(value.legacyReceipt))) &&
        (value.receipt === undefined || isWorkspaceUnlockReceipt(value.receipt));
      case 'unlock-refused': case 'locked': return keys(value, ['t', 'nonce']) && str(value.nonce, NONCE);
      case 'rpc': return keys(value, ['t', 'id', 'status'], ['body']) && msgId(value.id) &&
        Number.isInteger(value.status) && (value.status as number) >= 100 && (value.status as number) <= 599;
      case 'rpc-part': return keys(value, ['t', 'id', 'seq', 'last', 'data']) && msgId(value.id) && stamp(value.seq) && typeof value.last === 'boolean' &&
        typeof value.data === 'string' && value.data.length > 0 && value.data.length <= ANSWER_PART_CHARS;
      case 'ws-opened': case 'ws-closed': case 'ws-close': case 'rtc-refused': case 'ping': case 'pong':
        return keys(value, ['t', 'id']) && str(value.id, SOCKET_ID);
      case 'ws': return keys(value, ['t', 'id', 'data']) && str(value.id, SOCKET_ID) && typeof value.data === 'string' && value.data.length <= MAX_WS_DATA_CHARS;
      case 'rtc-answer': return keys(value, ['t', 'id', 'sdp']) && str(value.id, SOCKET_ID) && sdpOk(value.sdp);
      case 'error': return keys(value, ['t', 'code'], ['id']) && value.code === 'locked' &&
        (value.id === undefined || msgId(value.id) || str(value.id, SOCKET_ID));
      default: return false;
    }
  })();
  return ok ? value as unknown as ServerSession : fail();
}

export function parseServerPair(value: Record<string, unknown>): ServerPair {
  if (value.t === 'roster' && rosterChunk(value)) return value as unknown as RosterChunk;
  if (value.t === 'pair' && msgId(value.id)) {
    if (value.ok === true && keys(value, ['t', 'id', 'ok', 'result'])) return value as unknown as ServerPair;
    if (value.ok === false && keys(value, ['t', 'id', 'ok'])) return value as unknown as ServerPair;
  }
  return fail();
}

/** A receipt result that reports approval is followed by the signed bundle in roster chunks. Both ends use this rule. */
export function pairReceiptApproved(op: PairOp, result: unknown): boolean {
  return op === 'receipt' && isPlainObject(result) && result.status === 'approved';
}

/**
 * Split JSON text into roster chunks of at most ROSTER_CHUNK_CHARS characters whose encoded message fits the frame limit.
 * Never splits a surrogate pair.
 */
export function rosterChunks(text: string): RosterChunk[] {
  if (text.length > MAX_ROSTER_CHARS) throw new Error('Roster too large');
  const chunks: RosterChunk[] = [];
  let offset = 0;
  do {
    let length = Math.min(ROSTER_CHUNK_CHARS, text.length - offset);
    for (;;) {
      let end = offset + length;
      if (end < text.length && end > offset && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
      const data = text.slice(offset, end);
      const chunk: RosterChunk = { t: 'roster', seq: chunks.length, last: end >= text.length, data };
      if (utf8(JSON.stringify(chunk)).length <= MAX_MESSAGE_BYTES && (data.length > 0 || text.length === 0)) {
        chunks.push(chunk);
        offset = end;
        break;
      }
      if (length <= 1) throw new Error('Roster cannot be chunked');
      length = Math.ceil(length / 2);
    }
  } while (offset < text.length);
  return chunks;
}

/** Reassembles roster chunks; throws on out-of-order sequence or an oversized total. */
export class RosterAssembler {
  #parts: string[] = [];
  #total = 0;
  #done = false;

  /** Returns the parsed JSON when the last chunk arrived, otherwise null. */
  push(chunk: RosterChunk): { value: unknown } | null {
    if (this.#done || chunk.seq !== this.#parts.length) throw new Error('Unexpected roster chunk');
    this.#total += chunk.data.length;
    if (this.#total > MAX_ROSTER_CHARS) throw new Error('Roster too large');
    this.#parts.push(chunk.data);
    if (!chunk.last) return null;
    this.#done = true;
    const text = this.#parts.join('');
    this.#parts = [];
    return { value: JSON.parse(text) as unknown };
  }
}
