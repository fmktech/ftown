import { NextResponse } from 'next/server';
import { BoundedJsonError, readBoundedJson } from '@/lib/bounded-json';
import { rateLimitKeyIp } from '@/lib/client-ip';
import { consumeRateLimit } from '@/lib/login-rate-limit';
import { MAX_RENDEZVOUS_REQUEST_BYTES, rendezvousNamespace } from '../../../../../../../bridge/src/workspace/rendezvous-wire';
import { parseRemoteInviteSignal } from '../../../../../../../bridge/src/workspace/remote-enrollment-signal';
import { openSlot, useSlot } from './store';

export const runtime = 'nodejs';
const reply = (status: number, body: object) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request): Promise<NextResponse> {
  try {
    let body: unknown;
    try { body = await readBoundedJson(request, MAX_RENDEZVOUS_REQUEST_BYTES); }
    catch (cause) { return reply(cause instanceof BoundedJsonError ? cause.status : 400, { error: 'invalid_request' }); }
    const message = parseRemoteInviteSignal(body);
    if (!message) return reply(400, { error: 'invalid_request' });
    const opening = message.type === 'open';
    const ip = await consumeRateLimit(opening ? 'remote-invite-open' : 'remote-invite-ip', rateLimitKeyIp(request).slice(0, 128), {
      maxAttempts: opening ? 12 : 360, lockoutMs: 60_000,
    });
    if (!ip.allowed) return reply(429, { error: 'rate_limited' });
    const slot = await consumeRateLimit('remote-invite-slot', opening ? rendezvousNamespace(message.key) : message.slot, {
      maxAttempts: 150, lockoutMs: 60_000,
    });
    if (!slot.allowed) return reply(429, { error: 'rate_limited' });
    const result = opening ? (await openSlot(message) ? { accepted: true } : null) : await useSlot(message);
    return result ? reply(200, result) : reply(409, { error: 'signal_unavailable' });
  } catch {
    return reply(503, { error: 'unavailable' });
  }
}
