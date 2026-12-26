import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateEndpoint, open, seal, SecurityError } from '@security/crypto';
import type { SecureEnvelope } from '@security/protocol';
import { SecureEndpointRuntime } from './secure-endpoint-runtime';
import { bootstrapLocal, localOrigin, localRequest, LocalBrowserClient, type BrowserBootstrap } from './local-browser-client';
const ownerId = '00000000-0000-4000-8000-000000000001';
const json = (data: unknown) => new Response(JSON.stringify(data));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('encrypted local browser control', () => {
  it.each(['raw', 'authenticated'] as const)('normalizes an exact legacy %s loopback summary rejection after encrypted publication', async mode => {
    const browser = await generateEndpoint(ownerId, 'browser'); const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const runtime = new SecureEndpointRuntime(browser, [{ bridgeId: boot.bridgeId, endpoint: bridge.endpoint, permissions: ['read'] }]);
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const envelope = JSON.parse(String(init.body)) as SecureEnvelope;
      const plain = JSON.parse(new TextDecoder().decode(await open(bridge, browser.endpoint, envelope,
        { ownerId, bridgeId: boot.bridgeId, channel: `local-http:${boot.bridgeId}`, recipientId: bridge.endpoint.id, purpose: envelope.purpose })));
      const body = { error: 'Invalid command envelope', code: 'invalid_command', requestId: null };
      if (envelope.purpose !== 'hello' && mode === 'raw') return new Response(JSON.stringify(body), { status: 400 });
      const value = envelope.purpose === 'hello' ? { type: 'welcome', challenge: plain.challenge, receiverEpoch: 'boot-one' }
        : { type: 'application', route: { kind: 'response', requestId: plain.route.requestId }, data: { status: 400, body }, mcp: null };
      return json(await seal(bridge, browser.endpoint, { ...envelope, senderId: bridge.endpoint.id, recipientId: browser.endpoint.id,
        purpose: envelope.purpose === 'hello' ? 'welcome' : 'application' }, new TextEncoder().encode(JSON.stringify(value))));
    });
    vi.stubGlobal('fetch', fetcher);
    const connection = vi.fn();
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, connection, vi.fn(), undefined, runtime);
    try {
      await expect(client.command({ type: 'get_attention_summary', requestId: 'summary', payload: { bridgeId: boot.bridgeId, sessionIds: ['session-one'] } }))
        .resolves.toEqual({ requestId: 'summary', success: false, error: 'Encrypted request rejected', data: { code: 'invalid_command' } });
      await expect(client.command({ type: 'list_projects', requestId: 'projects', payload: { bridgeId: boot.bridgeId } })).rejects.toThrow();
      expect(runtime.state(boot.bridgeId).status).toBe('ready');
      expect(connection).not.toHaveBeenCalledWith(false, expect.anything());
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(fetcher.mock.calls.every(([url]) => url === 'http://127.0.0.1:43127/api/security/envelope')).toBe(true);
    } finally { client.close(); runtime.dispose(); }
  });

  it.each([
    { status: 400, body: { code: 'invalid_envelope' } },
    { status: 403, body: { code: 'invalid_command' } },
    { status: 400, body: {} },
  ])('does not classify a generic raw loopback failure as legacy summary support: %o', async failure => {
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const runtime = { state: () => ({ status: 'ready' }), request: async (_bridge: string, _channel: string, _route: unknown, _data: unknown, transmit: (packet: never) => Promise<void>) => transmit({} as never), disconnected: vi.fn() };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(failure.body), { status: failure.status })));
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, vi.fn(), vi.fn(), undefined, runtime as unknown as SecureEndpointRuntime);
    try { await expect(client.command({ type: 'get_attention_summary', requestId: 'summary', payload: { bridgeId: boot.bridgeId, sessionIds: ['session-one'] } })).rejects.toMatchObject({ status: failure.status }); }
    finally { client.close(); }
  });

  it.each([
    { type: 'list_sessions' as const, payload: {} },
    { type: 'get_attention_summary' as const, payload: { bridgeId: 'other-bridge', sessionIds: ['session-one'] } },
  ])('does not downgrade a raw invalid_command for another command or target: %o', async command => {
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const runtime = { state: () => ({ status: 'ready' }), request: async (_bridge: string, _channel: string, _route: unknown, _data: unknown, transmit: (packet: never) => Promise<void>) => transmit({} as never), disconnected: vi.fn() };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'invalid_command' }), { status: 400 })));
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, vi.fn(), vi.fn(), undefined, runtime as unknown as SecureEndpointRuntime);
    try { await expect(client.command({ ...command, requestId: 'other' })).rejects.toMatchObject({ status: 400 }); }
    finally { client.close(); }
  });

  it('preserves a security code in a delivered command failure', async () => {
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, vi.fn(), vi.fn());
    vi.spyOn(client, 'command').mockRejectedValue(new SecurityError('permission_denied', 'Encrypted local command was rejected'));
    const subscription = client.newSubscription('commands:rpc#local-owner');
    const delivered = vi.fn(); subscription.on('publication', delivered); subscription.subscribe();
    await subscription.publish({ type: 'list_native_sessions', requestId: 'picker', payload: { bridgeId: 'bridge-a', workingDir: '/work', harness: 'claude' } });
    expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'command_response', response: expect.objectContaining({ requestId: 'picker', success: false, data: { code: 'permission_denied' } }) }) }));
    client.close();
  });
  it.each([
    ['fails before it is sent', { ready: async () => { throw new Error('Carrier closed'); } }, 'unsent'],
    ['fails on the way', { request: async () => { throw new Error('Carrier closed'); } }, 'outcome_unknown'],
    ['fails in the computer after it has begun', { request: async () => ({ status: 500, body: { error: 'outcome_unknown', code: 'outcome_unknown', outcomeUnknown: true } }) }, 'outcome_unknown'],
    ['is refused', { request: async () => ({ status: 403, body: { error: 'permission_denied', code: 'permission_denied', outcomeUnknown: false } }) }, 'permission_denied'],
  ] as [string, { ready?: () => Promise<void>; request?: () => Promise<unknown> }, string][])('says whether a command that %s may have run', async (_name, { ready, request }, code) => {
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const runtime = { state: () => ({ status: ready ? 'offline' : 'ready' }), handshake: ready, request, disconnected: vi.fn() };
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, vi.fn(), vi.fn(), undefined, runtime as unknown as SecureEndpointRuntime);
    const subscription = client.newSubscription('commands:rpc#local-owner');
    const delivered = vi.fn(); subscription.on('publication', delivered); subscription.subscribe();
    await subscription.publish({ type: 'list_projects', requestId: 'one', payload: { bridgeId: 'bridge-a' } });
    expect(delivered.mock.calls[0][0].data.response).toMatchObject({ success: false, data: { code } });
    client.close();
  });
  it('keeps a recovered local bridge online when pending command and event reads report the old boot', async () => {
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const rejection = { status: 403, body: { code: 'epoch_changed' } };
    let finishPoll!: (outcome: string) => void;
    const outcome = new Promise<string>(resolve => { finishPoll = resolve; });
    const runtime = {
      state: () => ({ status: 'ready' }),
      disconnected: vi.fn(),
      request: vi.fn().mockResolvedValueOnce(rejection).mockResolvedValueOnce(rejection)
        .mockImplementation(() => { finishPoll('next poll'); return new Promise(() => {}); }),
    };
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot,
      connected => { if (!connected) finishPoll('went offline'); }, vi.fn(), undefined, runtime as unknown as SecureEndpointRuntime);
    try {
      await expect(client.command({ type: 'list_projects', requestId: 'old-read', payload: { bridgeId: boot.bridgeId } }))
        .rejects.toMatchObject({ code: 'epoch_changed' });
      client.start();
      expect(await outcome).toBe('next poll');
      expect(runtime.disconnected).not.toHaveBeenCalled();
    } finally { client.close(); }
  });
  it('limits discovery to numeric loopback and never sends cookies or legacy bearer credentials', async () => {
    for (const bad of ['0', '65536', 'localhost:123', '123/path', '1@evil.test', '-1', '1.5']) expect(() => localOrigin(bad)).toThrow();
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const info = { protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner' };
    const fetcher = vi.fn().mockResolvedValue(json(info)); vi.stubGlobal('fetch', fetcher);
    await expect(bootstrapLocal({ port: 43127, bridgeId: 'bridge-a', credential: 'old-token' })).resolves.toMatchObject(info);
    expect(fetcher.mock.calls[0]).toEqual(['http://127.0.0.1:43127/api/security/info', expect.objectContaining({ credentials: 'omit', redirect: 'error', cache: 'no-store', method: 'GET', headers: {} })]);
    expect(JSON.stringify(fetcher.mock.calls)).not.toContain('old-token');
  });
  it('rejects plaintext command paths before making a network request', async () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    await expect(localRequest(43127, '/api/browser/commands', 'legacy-secret', {})).rejects.toMatchObject({ status: 426 });
    await expect(localRequest(43127, 'https://example.com/', 'legacy-secret')).rejects.toMatchObject({ status: 426 });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('cancels a queued local mutation when its caller aborts during handshake', async () => {
    const browser = await generateEndpoint(ownerId, 'browser'); const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const runtime = new SecureEndpointRuntime(browser, [{ bridgeId: boot.bridgeId, endpoint: bridge.endpoint, permissions: ['read', 'control', 'admin'] }]);
    let release!: () => void;
    vi.spyOn(runtime, 'handshake').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, vi.fn(), vi.fn(), undefined, runtime);
    const cancellation = new AbortController();
    const pending = client.command({ type: 'stop_session', requestId: 'cancelled-local', payload: { sessionId: 'session-one' } }, { deadline: Date.now() + 1000, signal: cancellation.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'expired' }); cancellation.abort(); release(); await rejected;
    expect(fetcher).not.toHaveBeenCalled(); client.close(); runtime.dispose();
  });
  it('authenticates local commands with the pinned browser identity and opaque payloads', async () => {
    const browser = await generateEndpoint(ownerId, 'browser'); const bridge = await generateEndpoint(ownerId, 'bridge');
    const boot: BrowserBootstrap = { version: 1, protocolVersion: 1, ownerId, bridgeId: 'bridge-a', endpoint: bridge.endpoint, relayUserId: 'local-owner', userId: 'local-owner', hostname: 'laptop', localPort: 43127 };
    const runtime = new SecureEndpointRuntime(browser, [{ bridgeId: boot.bridgeId, endpoint: bridge.endpoint, permissions: ['read', 'control', 'admin'] }]);
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const envelope = JSON.parse(String(init.body)) as SecureEnvelope;
      const plain = JSON.parse(new TextDecoder().decode(await open(bridge, browser.endpoint, envelope,
        { ownerId, bridgeId: boot.bridgeId, channel: `local-http:${boot.bridgeId}`, recipientId: bridge.endpoint.id, purpose: envelope.purpose })));
      const value = envelope.purpose === 'hello' ? { type: 'welcome', challenge: plain.challenge, receiverEpoch: 'boot-one' }
        : { type: 'application', route: { kind: 'response', requestId: plain.route.requestId }, data: { type: 'command_response', response: { requestId: plain.route.requestId, success: true, data: { ok: true } } }, mcp: null };
      const reply = await seal(bridge, browser.endpoint, { ...envelope, senderId: bridge.endpoint.id, recipientId: browser.endpoint.id, purpose: envelope.purpose === 'hello' ? 'welcome' : 'application' }, new TextEncoder().encode(JSON.stringify(value)));
      return json(reply);
    });
    vi.stubGlobal('fetch', fetcher);
    const client = new LocalBrowserClient({ port: 43127, bridgeId: boot.bridgeId }, boot, vi.fn(), vi.fn(), undefined, runtime);
    await expect(client.command({ type: 'rename_session', requestId: 'rename-one', payload: { sessionId: 'session-one', name: 'PRIVATE-SESSION' } })).resolves.toMatchObject({ success: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fetcher.mock.calls)).not.toContain('PRIVATE-SESSION'); client.close(); runtime.dispose();
  });
});
