import jwt from 'jsonwebtoken';
import { getRequiredSecret } from '@/lib/secrets';

export const RELAY_TOKEN_AUDIENCE = 'ftown:centrifugo';

/**
 * Mint an anonymous workspace relay connection JWT and one subscription JWT per channel, all expiring at the same second.
 * An empty `sub` scopes access to channels carrying a separate subscription grant. The expiry is rounded down so no token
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
