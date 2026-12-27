import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { toDashboardWireSession, toWireSession } from './session-wire.js';
import { CentrifugoClient } from './centrifugo-client.js';
import type { Session } from './types.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateEndpoint, open } from './security/crypto.js';
import type { SecureEnvelope } from './security/protocol.js';
import { BridgeSecurityService } from './security/bridge/security.js';
import { LOCAL_RECOVERY_AUTHORITY } from './security/bridge/policy.js';
import { PLAN_LIMITS } from './coordination/contract-c.js';

function maximumPlan(): NonNullable<Session['plan']> {
  return { seq: PLAN_LIMITS.items, items: Array.from({ length: PLAN_LIMITS.items }, (_, index) => ({ id: `p${index + 1}`,
    title: '界'.repeat(PLAN_LIMITS.title), note: '界'.repeat(PLAN_LIMITS.note), after: [], priority: 2, state: 'todo', createdAt: '', updatedAt: '' })) };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    name: 'Demo',
    command: 'claude --resume abc',
    status: 'running',
    bridgeId: 'bridge-1',
    createdAt: '2026-06-13T00:00:00.000Z',
    updatedAt: '2026-06-13T00:00:01.000Z',
    workingDir: '/tmp/work',
    shellType: 'claude',
    model: 'opus',
    claudeSessionId: 'claude-abc',
    parentSessionId: 'parent-9',
    runtime: 'tmux',
    errorReason: 'boom',
    env: { ANTHROPIC_AUTH_TOKEN: 'sk-secret-token', PATH: '/usr/bin' },
    ...overrides,
  };
}

describe('toWireSession', () => {
  it('strips env from the returned copy', () => {
    const wire = toWireSession(makeSession());
    assert.strictEqual(wire.env, undefined);
    assert.ok(!('env' in wire));
  });

  it('preserves every other field, including errorReason', () => {
    const session = makeSession();
    const wire = toWireSession(session);
    assert.strictEqual(wire.id, session.id);
    assert.strictEqual(wire.name, session.name);
    assert.strictEqual(wire.command, session.command);
    assert.strictEqual(wire.status, session.status);
    assert.strictEqual(wire.bridgeId, session.bridgeId);
    assert.strictEqual(wire.createdAt, session.createdAt);
    assert.strictEqual(wire.updatedAt, session.updatedAt);
    assert.strictEqual(wire.workingDir, session.workingDir);
    assert.strictEqual(wire.shellType, session.shellType);
    assert.strictEqual(wire.model, session.model);
    assert.strictEqual(wire.claudeSessionId, session.claudeSessionId);
    assert.strictEqual(wire.parentSessionId, session.parentSessionId);
    assert.strictEqual(wire.runtime, session.runtime);
    assert.strictEqual(wire.errorReason, session.errorReason);
  });

  it('does not mutate the input session', () => {
    const session = makeSession();
    toWireSession(session);
    assert.deepStrictEqual(session.env, { ANTHROPIC_AUTH_TOKEN: 'sk-secret-token', PATH: '/usr/bin' });
    assert.ok('env' in session);
  });

  it('returns a valid copy when the session has no env', () => {
    const session = makeSession({ env: undefined });
    const wire = toWireSession(session);
    assert.strictEqual(wire.env, undefined);
    assert.strictEqual(wire.id, session.id);
    assert.notStrictEqual(wire, session);
  });
});

describe('toDashboardWireSession', () => {
  it('omits only plan from the ordinary projection while HTTP/store data retain the complete plan', () => {
    const session = makeSession({ plan: maximumPlan(), pullRequestUrl: 'https://github.com/owner/repo/pull/1', pullRequestLinkId: 'private-link' });
    const ordinary = toWireSession(session);
    const { plan, ...expected } = ordinary;
    assert.equal(plan, session.plan);
    assert.equal(plan?.items.length, PLAN_LIMITS.items);
    const dashboard = toDashboardWireSession(session);
    assert.deepEqual(dashboard, expected);
    assert.equal('plan' in dashboard, false);
    assert.equal(session.plan, plan);
    assert.equal(toWireSession(session).plan, plan);
  });

  it('preserves the ordinary projection when there is no plan', () => {
    const session = makeSession();
    assert.deepEqual(toDashboardWireSession(session), toWireSession(session));
    assert.equal('plan' in session, false);
  });
});

interface PublishCapture {
  state: 'connected';
  publish(channel: string, data: Record<string, unknown>): Promise<unknown>;
}

describe('CentrifugoClient.publishSessionUpdate — token never crosses the wire', () => {
  it('a session that is too large even in its shortest form does not fail the change; the page is told to ask for the list', async () => {
    const client = new CentrifugoClient('ws://127.0.0.1:0/connection/websocket', 'tok', async () => 'tok'), asked: unknown[][] = [];
    (client as unknown as { requireSessionReconciliation(...args: unknown[]): void }).requireSessionReconciliation = (...args) => { asked.push(args.slice(0, 2)); };
    await client.publishSessionUpdate('user-1', makeSession({ workingDir: '/' + 'x'.repeat(400_000) }));
    await new Promise(resolve => { setImmediate(resolve); });
    assert.deepEqual(asked, [['user-1', makeSession().bridgeId]]);
  });

  it('seals a session with a maximum legal plan after stripping env and dashboard-only plan data', async t => {
    const client = new CentrifugoClient('ws://127.0.0.1:0/connection/websocket', 'tok', async () => 'tok');
    const ownerId = '7bac2a7f-c58e-4845-856f-8283fb07ad96';
    const dir = await mkdtemp(join(tmpdir(), 'ftown-session-wire-'));
    const bridge = await generateEndpoint(ownerId, 'bridge');
    const browser = await generateEndpoint(ownerId, 'browser');
    const security = new BridgeSecurityService(bridge, 'bridge-1', dir, { relayUserId: 'user-1' });
    // Relay publications are sealed to enrolled browsers only: the local CLI reads the local events ring, never the relay.
    const invitation = await security.policy.createInvitation(LOCAL_RECOVERY_AUTHORITY, { label: 'browser' });
    await security.policy.consumeInvitation({ type: 'enroll', candidate: browser.endpoint, invitationId: invitation.invitationId,
      invitationSecret: invitation.secret, label: 'browser' });
    client.setSecurity(security);
    t.after(async () => { await security.close(); await rm(dir, { recursive: true, force: true }); });

    const captured: { channel?: string; data?: Record<string, unknown> } = {};
    let delivered!: () => void;
    const delivery = new Promise<void>(resolve => { delivered = resolve; });
    (client as unknown as { client: PublishCapture }).client = {
      state: 'connected',
      publish: async (channel: string, data: Record<string, unknown>) => {
        captured.channel = channel;
        captured.data = data;
        delivered();
        return {};
      },
    };

    const session = makeSession({ plan: maximumPlan(), prompt: 'p'.repeat(5_000), lastError: 'e'.repeat(600_000) });
    assert.ok(Buffer.byteLength(JSON.stringify(toWireSession(session))) > 300_000, 'fixture must exceed inline encrypted publication capacity');
    await client.publishSessionUpdate('user-1', session);
    await delivery;

    const envelope = captured.data as unknown as SecureEnvelope;
    assert.equal(envelope.type, 'ftown_encrypted');
    assert.ok(Buffer.byteLength(JSON.stringify(envelope)) < 450_000);
    const decrypted = JSON.parse(new TextDecoder().decode(await open(browser, bridge.endpoint, envelope,
      { ownerId, bridgeId: 'bridge-1', channel: 'sessions:updates#user-1', recipientId: browser.endpoint.id, purpose: 'application' }))) as { data: { type: string; session: Session } };
    const publishedSession = decrypted.data.session;
    assert.strictEqual(publishedSession.env, undefined);
    assert.ok(!('env' in publishedSession));
    assert.equal('plan' in publishedSession, false);
    // The full payload must contain no token value anywhere.
    assert.ok(!JSON.stringify(captured.data).includes('sk-secret-token'));
    assert.ok(!JSON.stringify(captured.data).includes(session.command));
    assert.ok(!JSON.stringify(decrypted).includes('sk-secret-token'));
    // Sanity: the rest of the session is intact on the wire.
    assert.strictEqual(publishedSession.id, session.id);
    assert.strictEqual(decrypted.data.type, 'session_update');
    // The original session keeps its env for server-side spawn/resume.
    assert.deepStrictEqual(session.env, { ANTHROPIC_AUTH_TOKEN: 'sk-secret-token', PATH: '/usr/bin' });
    assert.equal(session.plan?.items.length, PLAN_LIMITS.items);
    assert.deepEqual(toWireSession(session).plan, maximumPlan());
  });
});

it('keeps PR link incarnation private on the wire', () => {
  const session = makeSession({ pullRequestUrl: 'https://github.com/owner/repo/pull/1', pullRequestLinkId: 'private-link' });
  const wire = toWireSession(session);
  assert.equal(wire.pullRequestUrl, session.pullRequestUrl);
  assert.equal('pullRequestLinkId' in wire, false);
  assert.equal(session.pullRequestLinkId, 'private-link');
});
