import jwt from 'jsonwebtoken';
import { getRequiredSecret } from '@/lib/secrets';

/** Lifetime of bridge and dashboard Centrifugo connection tokens: 12 hours. */
export const RELAY_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
export const RELAY_TOKEN_AUDIENCE = 'ftown:centrifugo';

/** Mint a Centrifugo connection JWT for an account: HS256, sub = accountId, exactly 12 h. Throws if the secret is unusable. */
export function signRelayToken(input: { accountId: string; info?: Record<string, unknown> }): { token: string; expiresAt: number } {
  const secret = getRequiredSecret('CENTRIFUGO_TOKEN_SECRET');
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + RELAY_TOKEN_LIFETIME_SECONDS;
  const claims: Record<string, unknown> = { sub: input.accountId, iat, exp };
  if (input.info !== undefined) claims.info = input.info;
  const token = jwt.sign(claims, secret, { algorithm: 'HS256', audience: RELAY_TOKEN_AUDIENCE });
  return { token, expiresAt: exp * 1000 };
}

/**
 * Mint an anonymous workspace relay connection JWT and one subscription JWT per channel, all expiring at the same second.
 * An empty `sub` keeps the connection anonymous, which legacy namespaces refuse. The expiry is rounded down so no token
 * outlives `expiresAt`. Throws if the secret is unusable or the expiry has passed.
 */
export function signWorkspaceRelayTokens(input: { channels: readonly string[]; expiresAt: number }): {
  token: string; expiresAt: number; channels: string[];
} {
  const secret = getRequiredSecret('CENTRIFUGO_TOKEN_SECRET');
  const iat = Math.floor(Date.now() / 1000);
  const exp = Math.floor(input.expiresAt / 1000);
  if (!Number.isSafeInteger(exp) || exp <= iat) throw new Error('Workspace relay tokens need an expiry in the future');
  const sign = (claims: Record<string, unknown>) =>
    jwt.sign({ ...claims, sub: '', iat, exp }, secret, { algorithm: 'HS256', audience: RELAY_TOKEN_AUDIENCE });
  return { token: sign({}), expiresAt: exp * 1000, channels: input.channels.map(channel => sign({ channel })) };
}
