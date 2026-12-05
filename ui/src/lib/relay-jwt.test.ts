import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signWorkspaceRelayTokens } from './relay-jwt';

const SECRET = 's'.repeat(40);
beforeEach(() => { vi.stubEnv('CENTRIFUGO_TOKEN_SECRET', SECRET); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('signWorkspaceRelayTokens', () => {
  const verify = (token: string) => jwt.verify(token, SECRET, { audience: 'ftown:centrifugo', algorithms: ['HS256'] }) as jwt.JwtPayload;
  it('signs anonymous connection and channel tokens, rounding the expiry down to a second', () => {
    const expiresAt = Date.now() + 300_500;
    const minted = signWorkspaceRelayTokens({ channels: ['wsr:n.a.p', 'wsr:n.b.p'], expiresAt });
    expect(minted.expiresAt).toBe(Math.floor(expiresAt / 1000) * 1000);
    const connection = verify(minted.token);
    expect(connection).toMatchObject({ sub: '', exp: minted.expiresAt / 1000 });
    expect(connection.channel).toBeUndefined();
    expect(minted.channels.map(token => verify(token))).toMatchObject([
      { sub: '', channel: 'wsr:n.a.p', exp: minted.expiresAt / 1000 },
      { sub: '', channel: 'wsr:n.b.p', exp: minted.expiresAt / 1000 },
    ]);
  });
  it('refuses an expiry that has passed', () => {
    expect(() => signWorkspaceRelayTokens({ channels: [], expiresAt: Date.now() - 1 })).toThrow();
  });
});
