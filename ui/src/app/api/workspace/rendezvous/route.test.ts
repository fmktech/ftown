import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parseRelayResponse, relayPairChannel } from '../../../../../../bridge/src/workspace/rendezvous-wire';
import { POST } from './route';

const mocks = vi.hoisted(() => ({
  authorizeRelay: vi.fn(),
  getGrant: vi.fn(),
  readSignals: vi.fn(),
  consumeRateLimit: vi.fn(async (_scope: string, _key: string, _config: unknown) => ({ allowed: true })),
}));
vi.mock('./store', () => ({
  authorizeRelay: mocks.authorizeRelay, enqueueSignal: vi.fn(), getGrant: mocks.getGrant, readSignals: mocks.readSignals, updateGrant: vi.fn(),
}));
vi.mock('@/lib/login-rate-limit', () => ({ consumeRateLimit: mocks.consumeRateLimit }));

const id = () => randomBytes(32).toString('base64url');
const offer = () => ({ type: 'offer', from: id(), to: id(), id: id(), expiresAt: Date.now() + 15_000,
  sealed: randomBytes(7000).toString('base64url') });
const post = (body: object) => POST(new Request('https://broker.example/api/workspace/rendezvous', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

test('the public endpoint admits only bounded, addressed signaling before checking credentials', async () => {
  const frame = offer();
  const inputs: [object, number][] = [
    [{ type: 'signal', frame }, 401],
    [{ type: 'application', frame }, 400],
    [{ type: 'signal', frame: { ...frame, type: 'terminal' } }, 400],
    [{ type: 'signal', frame: { ...frame, projectName: 'synthetic-private-label' } }, 400],
    [{ type: 'signal', frame: { ...frame, sealed: 'v=0\r\na=candidate:1 1 UDP 1 192.0.2.13 12345 typ host\r\n' } }, 400],
    [{ type: 'signal', frame: { ...frame, sealed: 'a'.repeat(38_000) } }, 413],
    [{ type: 'poll', kind: 'answer', received: [], namespace: id() }, 400],
  ];
  for (const [input, status] of inputs) {
    const response = await post(input);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: status === 401 ? 'unauthorized' : 'invalid_request' });
  }
});

describe('relay tokens', () => {
  const SECRET = 'c'.repeat(48);
  const namespace = id();
  const peer = id();
  beforeEach(() => {
    vi.stubEnv('CENTRIFUGO_TOKEN_SECRET', SECRET);
    vi.stubEnv('NEXT_PUBLIC_CENTRIFUGO_URL', 'wss://relay.example/connection/websocket');
    mocks.authorizeRelay.mockReset();
    mocks.consumeRateLimit.mockReset().mockResolvedValue({ allowed: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  test('an authorized caller receives one subscription token per requested pair channel', async () => {
    const peers = [id(), id()];
    const grantExpiry = Date.now() + 120_000;
    mocks.authorizeRelay.mockResolvedValue({ expiresAt: grantExpiry });
    const request = { type: 'relay', namespace, peer, secret: id(), peers };
    const response = await post(request);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mocks.authorizeRelay).toHaveBeenCalledWith(request);
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith('workspace-rendezvous-relay', `${namespace}:${peer}`, expect.anything());
    const body = parseRelayResponse(await response.json(), request);
    expect(body).not.toBeNull();
    expect(body!.expiresAt).toBe(Math.floor(grantExpiry / 1000) * 1000);
    const verify = (token: string) => jwt.verify(token, SECRET, { audience: 'ftown:centrifugo', algorithms: ['HS256'] }) as jwt.JwtPayload;
    const connection = verify(body!.token);
    expect(connection.sub).toBe('');
    expect(connection.exp! * 1000).toBe(body!.expiresAt);
    expect(connection.channel).toBeUndefined();
    body!.channels.forEach((entry, index) => {
      const claims = verify(entry.token);
      expect(claims).toMatchObject({ sub: '', channel: relayPairChannel(namespace, peer, peers[index]), exp: connection.exp });
    });
  });

  test('long lifetimes expire together, at most four hours away, still capped by the grant', async () => {
    mocks.authorizeRelay.mockResolvedValue({ expiresAt: Date.now() + 24 * 3_600_000 });
    const long = async () => (await (await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()], lifetime: 'long' })).json() as { expiresAt: number });
    let body = await long();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const period = 3.5 * 3_600_000;
      const boundary = Math.ceil(Date.now() / period) * period;
      const at = async (ms: number) => { vi.setSystemTime(boundary + ms); return (await long()).expiresAt - boundary; };
      expect(await at(1)).toBe(period);
      expect(await at(period - 30 * 60_000)).toBe(period);
      // Renewed just before the shared expiry: the next one, still within four hours.
      expect(await at(period - 30 * 60_000 + 1)).toBe(2 * period);
      expect(await at(period - 10_000)).toBe(2 * period);
    } finally { vi.useRealTimers(); }
    const grantExpiry = Date.now() + 600_000;
    mocks.authorizeRelay.mockResolvedValue({ expiresAt: grantExpiry });
    body = await (await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()], lifetime: 'long' })).json() as { expiresAt: number };
    expect(body.expiresAt).toBe(Math.floor(grantExpiry / 1000) * 1000);
    expect((await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()], lifetime: 'day' })).status).toBe(400);
  });

  test('a caller over its limit is refused without the database until its window ends', async () => {
    const caller = { type: 'relay', namespace, peer: id(), secret: id(), peers: [id()] };
    mocks.authorizeRelay.mockResolvedValue({ expiresAt: Date.now() + 3_600_000 });
    mocks.consumeRateLimit.mockImplementation(async (scope: string) =>
      scope === 'workspace-rendezvous-relay' ? { allowed: false, retryAfterMs: 20_000 } : { allowed: true });
    const queries = () => mocks.consumeRateLimit.mock.calls.filter(([scope]) => scope === 'workspace-rendezvous-relay').length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const first = await post(caller);
      expect([first.status, first.headers.get('Retry-After')]).toEqual([429, '20']);
      vi.setSystemTime(Date.now() + 5_000);
      const second = await post(caller);
      expect([second.status, second.headers.get('Retry-After')]).toEqual([429, '15']);
      expect(queries()).toBe(1);
      mocks.consumeRateLimit.mockResolvedValue({ allowed: true });
      vi.setSystemTime(Date.now() + 15_001);
      expect((await post(caller)).status).toBe(200);
      expect(queries()).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  test('token lifetime is capped at five minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-02T03:04:05Z') }); // tokens end on a full second
    try {
      mocks.authorizeRelay.mockResolvedValue({ expiresAt: Date.now() + 3_600_000 });
      const response = await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()] });
      const { expiresAt } = await response.json() as { expiresAt: number };
      expect(expiresAt).toBe(Date.now() + 300_000);
    } finally { vi.useRealTimers(); }
  });

  test('a refused authorization reveals nothing about which condition failed', async () => {
    mocks.authorizeRelay.mockResolvedValue(null);
    const response = await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()] });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });

  test('malformed requests are refused before the store is consulted', async () => {
    const other = id();
    const inputs = [
      { type: 'relay', namespace, peer, secret: id(), peers: [] },
      { type: 'relay', namespace, peer, secret: id(), peers: Array.from({ length: 33 }, id) },
      { type: 'relay', namespace, peer, secret: id(), peers: [other, other] },
      { type: 'relay', namespace, peer, secret: id(), peers: [peer] },
      { type: 'relay', namespace, peer, secret: id(), peers: ['not-an-address'] },
      { type: 'relay', namespace, peer, secret: id(), peers: [`${other.slice(0, 42)}B`] },
      { type: 'relay', namespace, peer, secret: id(), peers: [`${other}#`] },
      { type: 'relay', namespace: `${namespace.slice(0, 42)}B`, peer, secret: id(), peers: [other] },
      { type: 'relay', namespace, peer: peer.slice(0, 42), secret: id(), peers: [other] },
      { type: 'relay', namespace, peer, secret: id(), peers: [other], extra: true },
    ];
    for (const input of inputs) {
      const response = await post(input);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(mocks.authorizeRelay).not.toHaveBeenCalled();
  });

  test('32 peers are accepted', async () => {
    mocks.authorizeRelay.mockResolvedValue({ expiresAt: Date.now() + 60_000 });
    const response = await post({ type: 'relay', namespace, peer, secret: id(), peers: Array.from({ length: 32 }, id) });
    expect(response.status).toBe(200);
  });

  test('rate limits apply per address and per IP', async () => {
    mocks.consumeRateLimit.mockImplementation(async (scope: string) => ({ allowed: scope !== 'workspace-rendezvous-relay' }));
    expect((await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()] })).status).toBe(429);
    mocks.consumeRateLimit.mockImplementation(async (scope: string) => ({ allowed: scope !== 'workspace-rendezvous-ip' }));
    expect((await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()] })).status).toBe(429);
    expect(mocks.authorizeRelay).not.toHaveBeenCalled();
  });

  test('an unusable relay URL is a server error, not a token', async () => {
    vi.stubEnv('NEXT_PUBLIC_CENTRIFUGO_URL', 'ws://relay.example/connection/websocket');
    mocks.authorizeRelay.mockResolvedValue({ expiresAt: Date.now() + 60_000 });
    expect((await post({ type: 'relay', namespace, peer, secret: id(), peers: [id()] })).status).toBe(503);
  });

  test('a grant may carry a scope that is a different address', async () => {
    const authority = id();
    const base = { type: 'grant', authority, peer, revision: 1, grant: { digest: id(), expiresAt: Date.now() + 60_000 } };
    const { parseBrokerRequest } = await import('../../../../../../bridge/src/workspace/rendezvous-wire');
    expect(parseBrokerRequest({ ...base, grant: { ...base.grant, only: id() } })).not.toBeNull();
    expect(parseBrokerRequest({ ...base, grant: { ...base.grant, only: peer } })).toBeNull();
    expect(parseBrokerRequest({ ...base, grant: { ...base.grant, only: 'x' } })).toBeNull();
    expect(parseBrokerRequest(base)).toEqual(base);
  });
});

describe('mailbox credentials', () => {
  beforeEach(() => {
    vi.stubEnv('AUTH_SECRET', 'a'.repeat(48));
    mocks.consumeRateLimit.mockReset().mockResolvedValue({ allowed: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  test('a credential lasts an hour, capped by its grant, and each poll still re-checks the grant', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    const [namespace, peer] = [id(), id()];
    mocks.getGrant.mockResolvedValue({ revision: 3, expiresAt: Date.now() + 86_400_000 });
    const issued = await post({ type: 'credential', namespace, peer, secret: id() });
    expect(issued.status).toBe(200);
    const { token, expiresAt } = await issued.json() as { token: string; expiresAt: number };
    expect(expiresAt).toBe(Date.now() + 3_600_000);
    expect(token.length).toBeLessThanOrEqual(170);
    const poll = (bearer: string) => POST(new Request('https://broker.example/api/workspace/rendezvous', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ type: 'poll', kind: 'offer', received: [] }),
    }));
    mocks.readSignals.mockResolvedValueOnce([]).mockResolvedValueOnce(null);
    vi.setSystemTime(Date.now() + 50 * 60_000);
    expect((await poll(token)).status).toBe(200);
    expect(mocks.readSignals.mock.calls[0][0]).toEqual({ namespace, peer, revision: 3 });
    // A revoked or replaced grant refuses the still-unexpired credential.
    expect((await poll(token)).status).toBe(401);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await poll(token)).status).toBe(401);

    mocks.getGrant.mockResolvedValue({ revision: 3, expiresAt: Date.now() + 60_000 });
    const short = await (await post({ type: 'credential', namespace, peer, secret: id() })).json() as { expiresAt: number };
    expect(short.expiresAt).toBe(Date.now() + 60_000);
  });
});
