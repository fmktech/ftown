import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { BoundedJsonError, readBoundedJson } from '@/lib/bounded-json';
import { rateLimitKeyIp } from '@/lib/client-ip';
import { consumeRateLimit, type RateLimitConfig, type RateLimitResult } from '@/lib/login-rate-limit';
import { signWorkspaceRelayTokens } from '@/lib/relay-jwt';
import { getRequiredSecret } from '@/lib/secrets';
import {
  BROKER_TOKEN_TTL_MS, decodeSignalBytes, MAX_RENDEZVOUS_REQUEST_BYTES, parseBrokerRequest, relayPairChannel, relayUrl,
  relayLongExpiry, rendezvousNamespace, RELAY_TOKEN_TTL_MS, signalId, type BrokerRequest,
} from '../../../../../../bridge/src/workspace/rendezvous-wire';
import { authorizeRelay, enqueueSignal, getGrant, readSignals, updateGrant, type GrantIdentity } from './store';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'no-store' };
const reply = (status: number, body: object, extra?: Record<string, string>) => NextResponse.json(body, { status, headers: { ...headers, ...extra } });
const error = (status: number, code: string) => reply(status, { error: code });
/** Says when the window ends, so that the caller need not guess. */
const limited = (retryAfterMs = 60_000) => reply(429, { error: 'rate_limited' }, { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });

// A caller over its limit stays refused until its window ends. Remembering that here keeps the excess off the database.
const refused = new Map<string, number>();
async function admit(scope: string, key: string, config: RateLimitConfig): Promise<RateLimitResult> {
  const id = `${scope}\0${key}`;
  const now = Date.now();
  const until = refused.get(id) ?? 0;
  if (until > now) return { allowed: false, retryAfterMs: until - now };
  const result = await consumeRateLimit(scope, key, config);
  refused.delete(id);
  if (!result.allowed && result.retryAfterMs) {
    if (refused.size >= 1000) refused.delete(refused.keys().next().value!);
    refused.set(id, now + Math.min(result.retryAfterMs, config.lockoutMs));
  }
  return result;
}

function mac(fields: string): Buffer {
  return createHmac('sha256', getRequiredSecret('AUTH_SECRET')).update('ftown/workspace/rendezvous/token/v1\0').update(fields).digest();
}

function issueToken(grant: GrantIdentity, expiresAt: number): string {
  const fields = `${grant.namespace}.${grant.peer}.${grant.revision}.${expiresAt}`;
  return `${fields}.${mac(fields).toString('base64url')}`;
}

function readToken(request: Request): GrantIdentity | null {
  const bearer = request.headers.get('authorization');
  if (!bearer?.startsWith('Bearer ') || bearer.length > 178) return null;
  const token = bearer.slice(7);
  const parts = token.split('.');
  if (parts.length !== 5) return null;
  const [namespace, peer, version, expiry, signature] = parts;
  const revision = Number(version);
  const expiresAt = Number(expiry);
  const now = Date.now();
  const supplied = decodeSignalBytes(signature, 32);
  if (!signalId(namespace) || !signalId(peer) || !Number.isSafeInteger(revision) || revision < 1 || String(revision) !== version ||
      !Number.isSafeInteger(expiresAt) || String(expiresAt) !== expiry || expiresAt <= now || expiresAt > now + BROKER_TOKEN_TTL_MS ||
      !supplied || !timingSafeEqual(supplied, mac(parts.slice(0, 4).join('.')))) return null;
  return { namespace, peer, revision };
}

async function relay(message: Extract<BrokerRequest, { type: 'relay' }>): Promise<NextResponse> {
  const url = relayUrl(process.env.NEXT_PUBLIC_CENTRIFUGO_URL);
  if (!url) return error(503, 'unavailable');
  const grant = await authorizeRelay(message);
  if (!grant) return error(401, 'unauthorized');
  const channels = message.peers.map(peer => relayPairChannel(message.namespace, message.peer, peer));
  const minted = signWorkspaceRelayTokens({ channels, expiresAt: Math.min(message.lifetime === 'long' ? relayLongExpiry(Date.now()) : Date.now() + RELAY_TOKEN_TTL_MS, grant.expiresAt) });
  return reply(200, {
    url, token: minted.token, expiresAt: minted.expiresAt,
    channels: message.peers.map((peer, index) => ({ peer, channel: channels[index], token: minted.channels[index] })),
  });
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    let body: unknown;
    try { body = await readBoundedJson(request, MAX_RENDEZVOUS_REQUEST_BYTES); }
    catch (cause) { return error(cause instanceof BoundedJsonError ? cause.status : 400, 'invalid_request'); }
    const message = parseBrokerRequest(body);
    if (!message) return error(400, 'invalid_request');

    if (message.type === 'grant' || message.type === 'credential' || message.type === 'relay') {
      const ip = await admit('workspace-rendezvous-ip', rateLimitKeyIp(request).slice(0, 128), { maxAttempts: 180, lockoutMs: 60_000 });
      if (!ip.allowed) return limited(ip.retryAfterMs);
      if (message.type === 'grant') {
        const admin = await admit('workspace-rendezvous-admin', rendezvousNamespace(message.authority), { maxAttempts: 90, lockoutMs: 60_000 });
        if (!admin.allowed) return limited(admin.retryAfterMs);
        return await updateGrant(message) ? reply(200, { accepted: true }) : error(409, 'stale_grant');
      }
      if (message.type === 'relay') {
        const caller = await admit('workspace-rendezvous-relay', `${message.namespace}:${message.peer}`, { maxAttempts: 60, lockoutMs: 60_000 });
        if (!caller.allowed) return limited(caller.retryAfterMs);
        return await relay(message);
      }
      const grant = await getGrant(message);
      if (!grant) return error(401, 'unauthorized');
      const expiresAt = Math.min(Date.now() + BROKER_TOKEN_TTL_MS, grant.expiresAt);
      return reply(200, { token: issueToken({ ...message, revision: grant.revision }, expiresAt), expiresAt });
    }

    const grant = readToken(request);
    if (!grant) return error(401, 'unauthorized');
    const limit = await admit(`workspace-rendezvous-${message.type}`, `${grant.namespace}:${grant.peer}`, {
      maxAttempts: message.type === 'poll' ? 150 : 32, lockoutMs: 60_000,
    });
    if (!limit.allowed) return limited(limit.retryAfterMs);
    if (message.type === 'signal') {
      if (message.frame.from !== grant.peer) return error(401, 'unauthorized');
      const workspace = await admit('workspace-rendezvous-publish', grant.namespace, { maxAttempts: 120, lockoutMs: 60_000 });
      if (!workspace.allowed) return limited(workspace.retryAfterMs);
      const result = await enqueueSignal(grant, message.frame);
      if (result === 'accepted') return reply(200, { accepted: true });
      return result === 'unauthorized' ? error(401, 'unauthorized') : error(409, 'signal_unavailable');
    }
    const frames = await readSignals(grant, message);
    if (!frames) return error(401, 'unauthorized');
    return reply(200, { frames });
  } catch {
    return error(503, 'unavailable');
  }
}
