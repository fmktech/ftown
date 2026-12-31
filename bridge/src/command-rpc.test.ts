import assert from 'node:assert/strict';
import { classifyCommand } from './security/bridge/permissions.js';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttentionStore } from './attention-store.js';
import { AccountSelectionError, PlanItemError } from './create-ftown-session.js';
import { WorktreeError } from './coordination/contract-b.js';
import type { Board, SessionCard, TreeEvent } from './coordination/contract.js';
import { PLAN_LIMITS, type BoardSnapshot } from './coordination/contract-c.js';
import { SESSION_BOARD_CHUNK_BYTES, type SessionBoardChunk, type SessionBoardManifest } from './session-board-protocol.js';
import type { AttentionItem } from './attention-events.js';

import type { CommandRpcDeps } from './command-rpc.js';
import { createCommandHandler } from './command-rpc.js';
import { SessionController } from './session-controller.js';
import { SessionStore } from './session-store.js';
import { CardStore } from './coordination/card-store.js';
import { createCoordination } from './coordination/wiring.js';
import { toDashboardWireSession } from './session-wire.js';
import { saveAccounts } from './accounts.js';
import type { ProcessRunner } from './claude-runner.js';
import type { CentrifugoClient } from './centrifugo-client.js';
import type { Command, CommandResponse, Session } from './types.js';
import { UpdateAdmission, UpdateResponseTicket } from './update-admission.js';
import { UpdateEffects } from './update-effects.js';
import type { BridgeUpdateCoordinator } from './bridge-update.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import { BridgeSecurityService, applicationJson } from './security/bridge/security.js';
import type { VerifiedApplication } from './security/protocol.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { encodeMessage } from './workspace/pq/session-protocol.js';
import { generateEndpoint, open } from './security/crypto.js';
import { LOCAL_RECOVERY_AUTHORITY } from './security/bridge/policy.js';
import { ATTENTION_SUMMARY_MAX_BYTES, ATTENTION_SUMMARY_TOO_LARGE } from './attention-summary-protocol.js';
import type { ModelRoutingService } from './quota/routing-service.js';
import type { ModelRoutingSnapshot, SetModelRoutingResult } from './quota/types.js';

test('human answers store provenance and route fields flow through the attention projection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-provenance-'));
  await mkdir(join(dir, 'session'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attentionStore = new AttentionStore(id => join(dir, id));
  const question = { question: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false, allowText: false };
  const responses: CommandResponse[] = [];
  const attentionChanges: string[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', attentionStore,
    publishAttentionChanged: id => { attentionChanges.push(id); },
    acceptSessionMail: async () => ({ ok: true, id: 'queued' }),
    sessionController: { get: async (id: string) => id === 'session' ? { id, bridgeId: 'owner' } : null } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); } });
  const ask = () => attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', message: 'Q' }, { prompt: { channel: 'mail', questions: [question] } });
  const attentionOf = (requestId: string): AttentionItem | null =>
    (responses.find(response => response.requestId === requestId)?.data as { attention: AttentionItem | null } | undefined)?.attention ?? null;

  const routed = (await ask())!;
  await attentionStore.setRoute('session', routed.id, { route: 'parent', routedTo: 'parent' });
  await handler({ type: 'get_session_attention', requestId: 'routed-read', payload: { bridgeId: 'owner', sessionId: 'session' } });
  const projected = attentionOf('routed-read');
  assert.equal(projected?.route, 'parent'); assert.equal(projected?.routedTo, 'parent');
  assert.equal(projected?.escalatedAt, undefined); assert.equal(projected?.escalationNote, undefined); assert.equal(projected?.answeredBy, undefined);

  // A human may answer a parent-routed item directly (no route check on this path).
  await handler({ type: 'answer_session_attention', requestId: 'human-answer', payload: { bridgeId: 'owner', sessionId: 'session', eventId: routed.id, answers: [{ selected: [1] }] } });
  assert.equal(responses.at(-1)?.success, true);
  const answered = await attentionStore.waitForItem('session', routed.id, 0);
  assert.equal(answered.resolution, 'answered');
  assert.deepEqual(attentionChanges, ['session']);
  assert.deepEqual(answered.answeredBy, { kind: 'human' });
  assert.equal(answered.route, 'parent'); assert.equal(answered.routedTo, 'parent');

  const escalated = (await ask())!;
  await attentionStore.setRoute('session', escalated.id, { route: 'human', escalatedAt: '2026-01-02T00:00:00.000Z', escalationNote: 'Parent unavailable' });
  await handler({ type: 'get_session_attention', requestId: 'escalated-read', payload: { bridgeId: 'owner', sessionId: 'session' } });
  const projectedEscalated = attentionOf('escalated-read');
  assert.equal(projectedEscalated?.id, escalated.id);
  assert.equal(projectedEscalated?.route, 'human'); assert.equal(projectedEscalated?.escalatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(projectedEscalated?.escalationNote, 'Parent unavailable'); assert.equal(projectedEscalated?.answeredBy, undefined);
});

test('get_attention_summary batches live owner sessions with unresolved explicit attention', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-summary-rpc-'));
  await mkdir(join(dir, 'one')); await mkdir(join(dir, 'two')); await mkdir(join(dir, 'stopped'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attentionStore = new AttentionStore(id => join(dir, id));
  const item = await attentionStore.record('one', 'Notification', { notification_type: 'agent_needs_input', message: 'Needs a reply' });
  await mkdir(join(dir, 'pending'));
  const pending = await attentionStore.record('pending', 'Notification', { notification_type: 'agent_needs_input', message: 'Waiting to run' });
  await attentionStore.record('two', 'Notification', { notification_type: 'elicitation_dialog', message: 'not explicit' });
  const reads: string[] = [];
  const sessions = new Map([['one', { id: 'one', bridgeId: 'owner', status: 'running' }], ['two', { id: 'two', bridgeId: 'owner', status: 'running' }], ['stopped', { id: 'stopped', bridgeId: 'owner', status: 'completed' }],
    ['pending', { id: 'pending', bridgeId: 'owner', status: 'pending' }], ['foreign', { id: 'foreign', bridgeId: 'other', status: 'running' }]]);
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', attentionStore,
    sessionController: { get: async (id: string) => { reads.push(id); return sessions.get(id); } } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); } });
  await handler({ type: 'get_attention_summary', requestId: 'summary', payload: { bridgeId: 'owner', sessionIds: ['one', 'two', 'stopped', 'pending', 'foreign', 'missing', 'one'] } } as unknown as Command);
  assert.deepEqual((responses.at(-1)?.data as { summary: unknown }).summary, { one: { attention: item, sequence: item?.sequence }, pending: { attention: pending, sequence: pending?.sequence } });
  assert.deepEqual(reads, ['one', 'two', 'stopped', 'pending', 'foreign', 'missing']);
  const before = reads.length;
  for (const payload of [null, [], {}, { bridgeId: 'owner', sessionIds: null }, { bridgeId: 'owner', sessionIds: ['__proto__'] }, { bridgeId: 'owner', sessionIds: ['a'.repeat(201)] },
    { bridgeId: 'owner', sessionIds: ['one'], sessionId: 'one' }, { bridgeId: 'owner', sessionIds: Array(501).fill('one') }]) {
    await handler({ type: 'get_attention_summary', requestId: 'invalid', payload } as Command);
    assert.deepEqual(responses.at(-1)?.data, { code: 'invalid_attention_request' });
  }
  assert.equal(reads.length, before);
});

test('get_attention_summary adds each live session\'s last activity and the bridge clock from the reads it already makes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'activity-summary-rpc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const id of ['idle', 'untouched', 'stopped']) await mkdir(join(dir, id));
  // The computer's clock can be set back at any time, so the test sets it.
  const active = Date.parse('2026-01-02T03:04:05.678Z'), answered = active - 130;
  t.mock.timers.enable({ apis: ['Date'], now: active });
  let resolved: string[] = [];
  const attentionStore = new AttentionStore(id => { resolved.push(id); return join(dir, id); });
  await attentionStore.record('idle', 'Stop', {});
  await attentionStore.record('stopped', 'Stop', {});
  await attentionStore.explicitSnapshot('untouched');
  resolved = [];
  await attentionStore.explicitSnapshot('idle'); const readsBefore = resolved.length;
  resolved = [];
  t.mock.timers.setTime(answered);
  const responses: CommandResponse[] = [];
  await createCommandHandler({ bridgeId: 'owner', attentionStore,
    sessionController: { get: async (id: string) => ({ id, bridgeId: 'owner', status: id === 'stopped' ? 'completed' : 'running' }) } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); },
  })({ type: 'get_attention_summary', requestId: 'r', payload: { bridgeId: 'owner', sessionIds: ['idle', 'untouched', 'stopped'] } } as unknown as Command);
  const data = responses.at(-1)?.data as { lastActivity: Record<string, string>; now: string };
  assert.deepEqual(data.lastActivity, { idle: new Date(active).toISOString() }, 'unknown and ended sessions are left out');
  assert.equal(data.now, new Date(answered).toISOString());
  assert.equal(resolved.length, readsBefore * 2, 'one record read for each live session, as before');
});

test('attention summaries revalidate read authority before access and after asynchronous reads', async () => {
  for (const revokeAt of ['before', 'during'] as const) {
    let allowed = revokeAt !== 'before', reads = 0, checks = 0;
    const responses: CommandResponse[] = [];
    const security = { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => {
      checks++; assert.equal(permission, 'read');
      if (!allowed) throw new BridgeSecurityError('permission_denied');
    } } } as unknown as BridgeSecurityService;
    const attentionStore = { summarySnapshot: async () => {
      reads++; await Promise.resolve(); allowed = false;
      return { attention: { id: 'notice', sequence: 1, message: 'must not be returned' }, sequence: 1 };
    } } as unknown as AttentionStore;
    await createCommandHandler({ bridgeId: 'bridge', security, attentionStore,
      sessionController: { get: async () => ({ bridgeId: 'bridge', status: 'running' }) } as unknown as SessionController,
      publishCommandResponse: async response => { responses.push(response); },
    })({ type: 'get_attention_summary', requestId: revokeAt, payload: { bridgeId: 'bridge', sessionIds: ['session'] } }, { principal: {} } as VerifiedApplication);
    assert.equal(reads, revokeAt === 'before' ? 0 : 1);
    assert.equal(checks, revokeAt === 'before' ? 1 : 2);
    assert.deepEqual(responses.at(-1)?.data, { code: 'permission_denied' });
    assert.equal(JSON.stringify(responses).includes('must not be returned'), false);
  }
});

test('summary permission checks remain bounded for a multi-session read and preserve trusted adapters', async () => {
  const checks: string[] = []; const responses: CommandResponse[] = [];
  const base = { bridgeId: 'bridge', attentionStore: { summarySnapshot: async () => ({ attention: null, sequence: 0 }) } as unknown as AttentionStore,
    sessionController: { get: async () => ({ bridgeId: 'bridge', status: 'running' }) } as unknown as SessionController,
    publishCommandResponse: async (response: CommandResponse) => { responses.push(response); } };
  const security = { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => { checks.push(permission); } } } as unknown as BridgeSecurityService;
  const command: Command = { type: 'get_attention_summary', requestId: 'batch', payload: { bridgeId: 'bridge', sessionIds: Array.from({ length: 100 }, (_, n) => `session-${n}`) } };
  await createCommandHandler({ ...base, security })(command, { principal: {} } as VerifiedApplication);
  assert.deepEqual(checks, ['read', 'read']); assert.deepEqual((responses.at(-1)?.data as { summary: unknown }).summary, {});
  await createCommandHandler(base)(command); assert.equal(responses.at(-1)?.success, true);
});

test('oversized attention summaries return a sealable split hint and legal smaller subsets preserve every notice', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'attention-summary-cap-'));
  const ownerId = '7bac2a7f-c58e-4845-856f-8283fb07ad96';
  const identity = await generateEndpoint(ownerId, 'bridge'), browser = await generateEndpoint(ownerId, 'browser');
  const security = new BridgeSecurityService(identity, 'bridge', directory, { relayUserId: 'owner@example.test' });
  t.after(async () => { await security.close(); await rm(directory, { recursive: true, force: true }); });
  const invite = await security.policy.createInvitation(LOCAL_RECOVERY_AUTHORITY, { label: 'dashboard' });
  await security.policy.consumeInvitation({ type: 'enroll', candidate: browser.endpoint, invitationId: invite.invitationId, invitationSecret: invite.secret, label: 'dashboard' });
  const attentionStore = new AttentionStore(id => join(directory, id));
  const sessionIds = Array.from({ length: 60 }, (_, n) => `session-${n}`);
  const expected: Record<string, { attention: AttentionItem; sequence: number }> = {};
  for (const id of sessionIds) {
    await mkdir(join(directory, id));
    const attention = await attentionStore.record(id, 'Notification', { notification_type: 'agent_needs_input', title: '界'.repeat(200), message: '界'.repeat(2000) });
    assert.ok(attention); assert.equal(attention.title.length, 200); assert.equal(attention.message.length, 2000);
    expected[id] = { attention, sequence: attention.sequence };
  }
  const principal = await security.policy.principal(browser.endpoint.id);
  const verified = { principal } as VerifiedApplication;
  const route = { transport: 'cloud' as const, channel: 'commands:rpc#owner@example.test', bridgeId: 'bridge', pairId: null };
  const sealAndOpen = async (response: CommandResponse) => {
    const packet = await security.sealTo(browser.endpoint.id, { type: 'application', route: { kind: 'response', requestId: response.requestId },
      data: applicationJson({ type: 'command_response', response }), mcp: null }, route);
    assert.ok(Buffer.byteLength(JSON.stringify(packet)) < 450_000);
    const opened = await open(browser, identity.endpoint, packet, { ownerId, bridgeId: 'bridge', channel: route.channel, recipientId: browser.endpoint.id, purpose: 'application' });
    return JSON.parse(new TextDecoder().decode(opened)).data.response as CommandResponse;
  };
  const unbounded: CommandResponse = { requestId: 'unbounded', success: true, data: { summary: expected } };
  const json = JSON.stringify({ type: 'command_response', response: unbounded });
  assert.ok(json.length < ATTENTION_SUMMARY_MAX_BYTES, 'character count would miss this legal multibyte payload');
  assert.ok(Buffer.byteLength(json, 'utf8') > ATTENTION_SUMMARY_MAX_BYTES);
  await assert.rejects(security.sealTo(browser.endpoint.id, { type: 'application', route: { kind: 'response', requestId: unbounded.requestId },
    data: applicationJson({ type: 'command_response', response: unbounded }), mcp: null }, route), { code: 'capacity_exceeded' });
  let requestNumber = 0;
  const send = async (ids: string[]) => {
    let response: CommandResponse | undefined;
    await createCommandHandler({ bridgeId: 'bridge', security, attentionStore,
      sessionController: { get: async (id: string) => ({ id, bridgeId: 'bridge', status: 'running' }) } as unknown as SessionController,
      publishCommandResponse: async value => { response = value; },
    })({ type: 'get_attention_summary', requestId: `summary-${requestNumber++}`, payload: { bridgeId: 'bridge', sessionIds: ids } }, verified);
    assert.ok(response); return sealAndOpen(response);
  };
  const oversized = await send(sessionIds);
  assert.equal(oversized.success, false); assert.deepEqual(oversized.data, { code: ATTENTION_SUMMARY_TOO_LARGE });
  const combined: typeof expected = {};
  for (const ids of [sessionIds.slice(0, 30), sessionIds.slice(30)]) {
    const response = await send(ids); assert.equal(response.success, true);
    Object.assign(combined, (response.data as { summary: typeof expected }).summary);
  }
  assert.deepEqual(combined, expected);
  const empty = await send([]); assert.equal(empty.success, true); assert.deepEqual((empty.data as { summary: unknown }).summary, {});
});

test('a page gets every session of a computer with many, in one message, also when nothing in it can be compressed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-many-sessions-'));
  const ownerId = '7bac2a7f-c58e-4845-856f-8283fb07ad96', id = '6b0c1c2e-3a37-4a0e-9d6c-0f3a5a3f8f10';
  const identity = await generateEndpoint(ownerId, 'bridge'), browser = await generateEndpoint(ownerId, 'browser');
  const security = new BridgeSecurityService(identity, id, directory, { relayUserId: 'owner@example.test' });
  t.after(async () => { await security.close(); await rm(directory, { recursive: true, force: true }); });
  const invite = await security.policy.createInvitation(LOCAL_RECOVERY_AUTHORITY, { label: 'dashboard' });
  await security.policy.consumeInvitation({ type: 'enroll', candidate: browser.endpoint, invitationId: invite.invitationId, invitationSecret: invite.secret, label: 'dashboard' });
  const principal = await security.policy.principal(browser.endpoint.id);
  const route = { transport: 'local-http' as const, channel: `local-http:${id}`, bridgeId: id, pairId: null };
  const random = (chars: number) => randomBytes(chars).toString('base64').slice(0, chars);
  const session = (n: number, more: Partial<Session>): Session => ({ id: `s${n}`, bridgeId: id, name: `Session ${n}`, command: 'claude', status: 'completed', createdAt: '', updatedAt: '', ...more });
  const cases: [string, Session[], boolean][] = [
    ['random text everywhere', Array.from({ length: 71 }, (_, n) => session(n, { name: random(200), workingDir: '/' + random(400), prompt: random(5_000), lastError: random(4_000),
      card: { state: 'working', headline: random(140), next: random(280), updatedAt: '' } })), true],
    ['long prompts', Array.from({ length: 71 }, (_, n) => session(n, { prompt: random(5_000) })), false],
    ['three very long prompts', Array.from({ length: 4 }, (_, n) => session(n, n ? { prompt: random(150_000) } : {})), false],
    ['600 sessions', Array.from({ length: 600 }, (_, n) => session(n, { prompt: random(5_000), workingDir: `/srv/project/${n}`, claudeSessionId: randomUUID() })), true],
  ];
  for (const [name, sessions, shortened] of cases) {
    let result: CommandResponse | undefined;
    await createCommandHandler({ bridgeId: id, security, sessionController: { list: async () => sessions } as unknown as SessionController,
      publishCommandResponse: async response => { result = response; } })({ type: 'list_sessions', requestId: 'list', payload: { bridgeId: id } }, { principal } as VerifiedApplication);
    assert.equal(result?.success, true, name);
    const body = await security.sealTo(browser.endpoint.id, { type: 'application', route: { kind: 'response', requestId: 'list' },
      data: applicationJson({ type: 'command_response', response: result }), mcp: null }, route);
    assert.ok(encodeMessage({ t: 'rpc', id: 1, status: 200, body }).length > 0, name); // throws when it is too large
    const data = result.data as { sessions: Session[]; shortened?: boolean };
    assert.deepEqual(data.sessions.map(row => row.id), sessions.map(row => row.id), name);
    assert.deepEqual(data.sessions.map(row => row.workingDir), sessions.map(row => row.workingDir), name);
    assert.equal(data.shortened === true, shortened, name);
  }
});

test('a maximum-plan dashboard list seals successfully while the authoritative board retains the full plan', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-session-projection-'));
  const ownerId = '7bac2a7f-c58e-4845-856f-8283fb07ad96';
  const identity = await generateEndpoint(ownerId, 'bridge'), browser = await generateEndpoint(ownerId, 'browser');
  const security = new BridgeSecurityService(identity, 'bridge', directory, { relayUserId: 'owner@example.test' });
  t.after(async () => { await security.close(); await rm(directory, { recursive: true, force: true }); });
  const invite = await security.policy.createInvitation(LOCAL_RECOVERY_AUTHORITY, { label: 'dashboard' });
  await security.policy.consumeInvitation({ type: 'enroll', candidate: browser.endpoint, invitationId: invite.invitationId, invitationSecret: invite.secret, label: 'dashboard' });
  const session: Session = { id: 'root', bridgeId: 'bridge', name: 'Manager', command: 'claude', status: 'running', createdAt: '', updatedAt: '',
    plan: { seq: PLAN_LIMITS.items, items: Array.from({ length: PLAN_LIMITS.items }, (_, n) => ({ id: `p${n + 1}`,
      title: '界'.repeat(PLAN_LIMITS.title), note: '界'.repeat(PLAN_LIMITS.note), after: [], priority: 2, state: 'todo', createdAt: '', updatedAt: '' })) } };
  const expectedPlan = structuredClone(session.plan);
  const board: Board = { rootId: 'root', cursor: 0, cards: [], rollup: { working: 0, blocked: 0, waiting_review: 0, done: 0, failed: 0, unset: 0 },
    plan: { items: session.plan!.items, ready: [] } };
  const principal = await security.policy.principal(browser.endpoint.id);
  const route = { transport: 'cloud' as const, channel: 'commands:rpc#owner@example.test', bridgeId: 'bridge', pairId: null };
  const verified = { principal } as VerifiedApplication;
  let nextId = 0;
  const source = { board: async () => board, events: { head: async () => 0, read: async () => ({ events: [], cursor: 0 }) }, openAttention: async () => [] };
  const send = async (type: 'list_sessions' | 'get_session_board', payload: Record<string, unknown>) => {
    const requestId = `projection-${nextId++}`; let result: CommandResponse | undefined;
    await createCommandHandler({ bridgeId: 'bridge', security, sessionBoard: source,
      sessionController: { list: async () => [session], get: async () => session } as unknown as SessionController,
      publishCommandResponse: async response => { result = response; },
    })({ type, requestId, payload }, verified);
    const packet = await security.sealTo(browser.endpoint.id, { type: 'application', route: { kind: 'response', requestId },
      data: applicationJson({ type: 'command_response', response: result }), mcp: null }, route);
    assert.ok(Buffer.byteLength(JSON.stringify(packet)) < 450_000);
    const opened = await open(browser, identity.endpoint, packet, { ownerId, bridgeId: 'bridge', channel: route.channel, recipientId: browser.endpoint.id, purpose: 'application' });
    return JSON.parse(new TextDecoder().decode(opened)).data.response as CommandResponse;
  };
  const list = await send('list_sessions', { bridgeId: 'bridge' });
  assert.equal(list.success, true);
  const listed = (list.data as { sessions: Session[] }).sessions;
  assert.equal(listed.length, 1); assert.equal(listed[0].id, 'root'); assert.equal('plan' in listed[0], false);
  assert.deepEqual(session.plan, expectedPlan);
  const manifest = (await send('get_session_board', { bridgeId: 'bridge', sessionId: 'root' })).data as SessionBoardManifest;
  assert.equal(manifest.type, 'session_board_chunks');
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < manifest.totalBytes; offset += SESSION_BOARD_CHUNK_BYTES) {
    const result = await send('get_session_board', { bridgeId: 'bridge', sessionId: 'root', snapshotId: manifest.snapshotId, offset });
    assert.equal(result.success, true); chunks.push(Buffer.from((result.data as SessionBoardChunk).data, 'base64'));
  }
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')).board.plan.items, expectedPlan!.items);
});

test('targeted update commands validate payloads and bind an accepted ticket to verified dispatch', async () => {
  const responses: CommandResponse[] = []; let requests = 0, starts = 0;
  const effects = new UpdateEffects(new UpdateAdmission());
  const updates = { snapshot: async () => ({ bridgeId: 'bridge' }), request: async () => {
    requests++; return { accepted: { bridgeId: 'bridge', operation: { id: 'op', targetVersion: '1.2.3' } }, ticket: new UpdateResponseTicket(() => { starts++; }, () => {}) };
  } } as unknown as BridgeUpdateCoordinator;
  const security = { revalidate: async () => {} } as unknown as BridgeSecurityService;
  const handler = createCommandHandler({ bridgeId: 'bridge', updates, updateEffects: effects, security,
    sessionController: {} as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  const message = (requestId: string, command: string, payload: Record<string, unknown>) => ({ envelope: { messageId: requestId }, principal: {}, application: { route: { kind: 'command', requestId, command, sessionId: null }, data: { type: command, requestId, payload } } }) as unknown as VerifiedApplication;
  const payload = { bridgeId: 'bridge', targetVersion: '1.2.3', operationId: 'op' };
  const verified = message('r', 'update_bridge', payload); effects.admitted(verified);
  await handler({ type: 'update_bridge', requestId: 'r', payload }, verified);
  assert.equal(responses.at(-1)?.success, true); assert.equal(requests, 1);
  effects.sealed(verified, { type: 'command_response', response: responses.at(-1)! as unknown as import('./security/protocol.js').ApplicationJson });
  assert.equal(starts, 0); effects.delivered('r'); await new Promise(resolve => setImmediate(resolve)); assert.equal(starts, 1);
  const before = responses.length;
  await handler({ type: 'update_bridge', requestId: 'foreign', payload: { ...payload, bridgeId: 'other' } }, message('foreign', 'update_bridge', payload));
  assert.equal(responses.length, before);
  await handler({ type: 'get_bridge_update', requestId: 'invalid', payload: { bridgeId: 'bridge', refresh: 'yes' } }, message('invalid', 'get_bridge_update', {}));
  assert.equal(responses.at(-1)?.success, false); assert.equal((responses.at(-1)?.data as { code: string }).code, 'invalid_update_request');
  await handler({ type: 'update_bridge', requestId: 'unauthenticated', payload }); assert.equal(responses.at(-1)?.success, false); assert.equal(requests, 1);
});

test('get_direct_address answers an authenticated request for this bridge with where it listens, or null when it does not', async () => {
  const responses: CommandResponse[] = [];
  let address: { port: number; fingerprint: string; addresses: string[] } | null = { port: 47001, fingerprint: 'AA:BB', addresses: ['192.168.1.20'] };
  const handler = createCommandHandler({ bridgeId: 'bridge', directAddress: () => address, loopbackPort: 41800,
    sessionController: {} as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  const verified = (requestId: string, payload: Record<string, unknown>) => ({ envelope: { messageId: requestId }, principal: {},
    application: { route: { kind: 'command', requestId, command: 'get_direct_address', sessionId: null }, data: { payload } } }) as unknown as Parameters<typeof handler>[1];
  await handler({ type: 'get_direct_address', requestId: 'r1', payload: { bridgeId: 'bridge' } }, verified('r1', { bridgeId: 'bridge' }));
  assert.deepEqual(responses.at(-1), { requestId: 'r1', success: true, data: { bridgeId: 'bridge', localPort: 41800, address: { port: 47001, fingerprint: 'AA:BB', addresses: ['192.168.1.20'] } } });
  address = null;
  await handler({ type: 'get_direct_address', requestId: 'r2', payload: { bridgeId: 'bridge' } }, verified('r2', { bridgeId: 'bridge' }));
  assert.deepEqual(responses.at(-1), { requestId: 'r2', success: true, data: { bridgeId: 'bridge', localPort: 41800, address: null } });
  // Never without authenticated dispatch, never with extra fields, never for another bridge.
  address = { port: 47001, fingerprint: 'AA:BB', addresses: [] };
  await handler({ type: 'get_direct_address', requestId: 'r3', payload: { bridgeId: 'bridge' } });
  assert.equal(responses.at(-1)?.requestId, 'r3'); assert.equal(responses.at(-1)?.success, false);
  await handler({ type: 'get_direct_address', requestId: 'r4', payload: { bridgeId: 'bridge', extra: 1 } }, verified('r4', { bridgeId: 'bridge', extra: 1 }));
  assert.equal(responses.at(-1)?.requestId, 'r4'); assert.equal(responses.at(-1)?.success, false);
  const before = responses.length;
  await handler({ type: 'get_direct_address', requestId: 'r5', payload: { bridgeId: 'other' } }, verified('r5', { bridgeId: 'other' }));
  assert.equal(responses.length, before);
  assert.equal(classifyCommand('get_direct_address', { bridgeId: 'bridge' }).permission, 'read');
});

test('get_member_list_mark names the list of this computer to an authenticated request, and refuses without one', async () => {
  const responses: CommandResponse[] = [];
  let mark: { generation: number; revision: number; head: string; leaseUntil: number; leaseOrder?: number } | null = { generation: 1, revision: 4, head: 'h'.repeat(43), leaseUntil: 9, leaseOrder: 7 };
  const handler = createCommandHandler({ bridgeId: 'bridge', memberListMark: () => mark,
    sessionController: {} as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  const ask = async (payload: Record<string, unknown>, verified = true) => {
    await handler({ type: 'get_member_list_mark', requestId: 'r', payload } as never, verified ? { envelope: { messageId: 'r' }, principal: {},
      application: { route: { kind: 'command', requestId: 'r', command: 'get_member_list_mark', sessionId: null }, data: { payload } } } as unknown as VerifiedApplication : undefined);
    return responses.splice(0);
  };
  assert.deepEqual(await ask({ bridgeId: 'bridge' }), [{ requestId: 'r', success: true, data: { bridgeId: 'bridge', mark } }]);
  mark = { ...mark, revision: 5 };
  assert.deepEqual((await ask({ bridgeId: 'bridge' }))[0].data, { bridgeId: 'bridge', mark });
  assert.equal((await ask({ bridgeId: 'bridge' }, false))[0].success, false);
  assert.equal((await ask({ bridgeId: 'bridge', extra: 1 }))[0].success, false);
  assert.deepEqual(await ask({ bridgeId: 'other' }), []);
  mark = null;
  assert.deepEqual(await ask({ bridgeId: 'bridge' }), [{ requestId: 'r', success: false, error: 'No member list' }]);
});

test('get_direct_address gives the ticket for the fixed port to the device that asks, and none without a port or a ticket', async () => {
  const responses: CommandResponse[] = [], asked: string[] = [];
  let address: { port: number; fingerprint: string; addresses: string[] } | null = { port: 47001, fingerprint: 'AA:BB', addresses: [] };
  let ticket: string | null = 'ticket';
  const handler = createCommandHandler({ bridgeId: 'bridge', directAddress: () => address, localTicket: id => { asked.push(id); return ticket; },
    sessionController: {} as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  const ask = async () => {
    const payload = { bridgeId: 'bridge' };
    await handler({ type: 'get_direct_address', requestId: 'r', payload }, { envelope: { messageId: 'r' }, principal: { endpoint: { id: 'device' } },
      application: { route: { kind: 'command', requestId: 'r', command: 'get_direct_address', sessionId: null }, data: { payload } } } as unknown as VerifiedApplication);
    return responses.at(-1)?.data as { localTicket?: string };
  };
  assert.equal((await ask()).localTicket, 'ticket');
  assert.deepEqual(asked, ['device']);
  ticket = null; assert.equal('localTicket' in await ask(), false);
  ticket = 'ticket'; address = null; assert.equal('localTicket' in await ask(), false);
});

test('list_native_sessions requires authenticated dispatch, validates input, returns summaries, and reports read errors', async () => {
  const responses: CommandResponse[] = [];
  const security = { revalidate: async () => {} } as unknown as BridgeSecurityService;
  const verified = { envelope: { messageId: 'list-ok' }, principal: {}, application: { route: { kind: 'command', requestId: 'list-ok', command: 'list_native_sessions', sessionId: null }, data: {} } } as unknown as VerifiedApplication;
  let fail = false;
  const handler = createCommandHandler({ bridgeId: 'bridge', security, sessionController: {} as SessionController,
    listNativeSessions: async (harness, workingDir) => {
      if (fail) throw new Error('storage unavailable');
      return [{ sessionId: `${harness}-1`, timestamp: '2026-01-01T00:00:00Z', summary: workingDir }];
    }, publishCommandResponse: async response => { responses.push(response); } });
  const payload = { bridgeId: 'bridge', workingDir: '/work', harness: 'claude' };
  await handler({ type: 'list_native_sessions', requestId: 'unauthenticated', payload });
  assert.equal(responses.at(-1)?.success, false); assert.equal(responses.at(-1)?.error, 'approval_required');
  await handler({ type: 'list_native_sessions', requestId: 'invalid', payload: { ...payload, harness: 'unknown' } }, verified);
  assert.deepEqual(responses.at(-1), { requestId: 'invalid', success: false, error: 'Invalid native session list request', data: { code: 'invalid' } });
  await handler({ type: 'list_native_sessions', requestId: 'ok', payload }, verified);
  assert.deepEqual(responses.at(-1), { requestId: 'ok', success: true, data: { sessions: [{ sessionId: 'claude-1', timestamp: '2026-01-01T00:00:00Z', summary: '/work' }] } });
  fail = true;
  await handler({ type: 'list_native_sessions', requestId: 'error', payload }, verified);
  assert.equal(responses.at(-1)?.success, false); assert.match(responses.at(-1)?.error ?? '', /storage unavailable/);
});

test('list_native_sessions resolves the selected Claude account config directory', async t => {
  const home = await mkdtemp(join(tmpdir(), 'native-session-account-rpc-'));
  const previousHome = process.env.HOME;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const configDir = join(home, '.claude-vitalsigns');
  saveAccounts({ version: 1, accounts: [{ id: 'vitalsigns', harness: 'claude', configDir }] });
  const responses: CommandResponse[] = [];
  const calls: Array<{ harness: string; workingDir: string; configDir?: string }> = [];
  const security = { revalidate: async () => {} } as unknown as BridgeSecurityService;
  const verified = { envelope: { messageId: 'account-list' }, principal: {}, application: { route: { kind: 'command', requestId: 'account-list', command: 'list_native_sessions', sessionId: null }, data: {} } } as unknown as VerifiedApplication;
  const handler = createCommandHandler({ bridgeId: 'bridge', security, sessionController: {} as SessionController,
    listNativeSessions: async (harness, workingDir, _home, selectedConfigDir) => {
      calls.push({ harness, workingDir, configDir: selectedConfigDir }); return [];
    }, publishCommandResponse: async response => { responses.push(response); } });
  await handler({ type: 'list_native_sessions', requestId: 'account-list', payload: { bridgeId: 'bridge', workingDir: '/work', harness: 'claude', account: 'vitalsigns' } }, verified);
  assert.deepEqual(calls, [{ harness: 'claude', workingDir: '/work', configDir }]);
  assert.deepEqual(responses.at(-1), { requestId: 'account-list', success: true, data: { sessions: [] } });
});

test('attention RPC requires owner targeting and persists read/resolve results', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-rpc-'));
  await mkdir(join(dir, 'session'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attentionStore = new AttentionStore(id => join(dir, id));
  const event = (await attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', message: 'Review' }))!;
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', attentionStore,
    sessionController: { get: async (id: string) => id === 'session' ? { id, bridgeId: 'owner' } : null } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); } });
  for (const payload of [{ sessionId: 'session' }, { bridgeId: 'owner', sessionId: 'missing' }, { bridgeId: 'owner', sessionId: '../session' }]) {
    await handler({ type: 'get_session_attention', requestId: 'invalid', payload });
    assert.equal(responses.at(-1)?.success, false);
  }
  const count = responses.length;
  await handler({ type: 'get_session_attention', requestId: 'foreign', payload: { bridgeId: 'foreign', sessionId: 'session' } });
  assert.equal(responses.length, count);
  await handler({ type: 'get_session_attention', requestId: 'read', payload: { bridgeId: 'owner', sessionId: 'session' } });
  assert.deepEqual(responses.at(-1)?.data, { sessionId: 'session', attention: event, sequence: event.sequence });
  await handler({ type: 'resolve_session_attention', requestId: 'resolve', payload: { bridgeId: 'owner', sessionId: 'session', eventId: event.id } });
  assert.equal(responses.at(-1)?.success, true);
  assert.equal((await new AttentionStore(id => join(dir, id)).explicitSnapshot('session')).attention, null);
});

test('answer_session_attention delivers via waiter, hook, or mail and maps errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-answer-rpc-'));
  await mkdir(join(dir, 'session'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attentionStore = new AttentionStore(id => join(dir, id));
  const question = { question: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false, allowText: false };
  const ask = async (channel: 'mail' | 'hook') => (await attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', message: 'Q' }, { prompt: { channel, questions: [question] } }))!;
  const responses: CommandResponse[] = [];
  const mails: Record<string, unknown>[] = [];
  let mailMode: 'ok' | 'fail' | 'throw' = 'ok';
  const make = (extra: Partial<CommandRpcDeps> = {}) => createCommandHandler({ bridgeId: 'owner', attentionStore,
    acceptSessionMail: async (_s, body) => { if (mailMode === 'throw') throw new Error('boom'); if (mailMode === 'fail') return { ok: false, error: 'nope' }; mails.push(body); return { ok: true, id: 'm1' }; },
    sessionController: { get: async (id: string) => id === 'session' ? { id, bridgeId: 'owner' } : null } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); }, ...extra });
  const handler = make();
  const send = (eventId: string, extra: Record<string, unknown> = {}) => handler({ type: 'answer_session_attention', requestId: 'r', payload: { bridgeId: 'owner', sessionId: 'session', eventId, answers: [{ selected: [1] }], ...extra } });
  const code = () => (responses.at(-1)?.data as { code?: string }).code;

  const mailEvent = await ask('mail');
  await send(mailEvent.id);
  assert.equal(responses.at(-1)?.success, true);
  assert.equal((responses.at(-1)?.data as { delivery: string }).delivery, 'mail');
  assert.equal(mails.length, 1);
  assert.equal(mails[0]?.from, 'browser'); assert.equal(mails[0]?.fromName, 'You'); assert.equal(mails[0]?.type, 'message');
  assert.equal(mails[0]?.threadId, `attention:${mailEvent.id}`); assert.match(String(mails[0]?.body), /B/);

  await send(mailEvent.id); assert.equal(responses.at(-1)?.success, false); assert.equal(code(), 'attention_already_resolved');

  const goneEvent = await ask('hook');
  await send(goneEvent.id);
  assert.equal((responses.at(-1)?.data as { delivery: string }).delivery, 'mail');
  assert.equal(mails.at(-1)?.threadId, `attention:${goneEvent.id}`);
  assert.match(String(mails.at(-1)?.body), /Pick[\s\S]*B/);

  const hookEvent = await ask('hook');
  const waiting = attentionStore.waitForItem('session', hookEvent.id, 5000);
  await send(hookEvent.id);
  assert.equal((await waiting).resolution, 'answered');
  assert.equal((responses.at(-1)?.data as { delivery: string }).delivery, 'waiter');
  assert.equal(mails.length, 2);

  mailMode = 'fail';
  const failEvent = await ask('mail');
  await send(failEvent.id);
  assert.equal(code(), 'attention_delivery_failed');
  mailMode = 'throw';
  await send(failEvent.id);
  assert.equal(code(), 'attention_delivery_failed');
  assert.equal((await attentionStore.explicitSnapshot('session')).attention?.id, failEvent.id);
  mailMode = 'ok';
  await send(failEvent.id);
  assert.equal((responses.at(-1)?.data as { delivery: string }).delivery, 'mail');
  assert.equal(mails.filter(mail => mail.threadId === `attention:${failEvent.id}`).length, 1);

  const invalidEvent = await ask('mail');
  await send(invalidEvent.id, { answers: [{ selected: [9] }] }); assert.equal(responses.at(-1)?.success, false); assert.equal(code(), 'invalid_answer');
  await send('missing'); assert.equal(code(), 'attention_not_found');
  const plain = (await attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', message: 'plain' }))!;
  await send(plain.id); assert.equal(code(), 'attention_not_answerable');

  const before = responses.length;
  await handler({ type: 'answer_session_attention', requestId: 'foreign', payload: { bridgeId: 'foreign', sessionId: 'session', eventId: 'x', answers: [] } });
  assert.equal(responses.length, before + 1); assert.equal(code(), 'wrong_bridge');
  for (const bad of [{ extra: 1 }, { answers: 'x' }, { eventId: '../x' }, { sessionId: 'missing' }]) {
    await send(invalidEvent.id, bad); assert.equal(responses.at(-1)?.success, false);
  }
});

test('answer_session_attention always answers with exactly one typed error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-answer-typed-'));
  await mkdir(join(dir, 'session'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attentionStore = new AttentionStore(id => join(dir, id));
  const question = { question: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false, allowText: false };
  const notice = (await attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', title: 'Work complete', message: 'Review the result and checks.' }))!;
  const asked = (await attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', message: 'Q' }, { prompt: { channel: 'mail', questions: [question] } }))!;
  const responses: CommandResponse[] = [];
  const live = new Set(['session']);
  const handler = createCommandHandler({ bridgeId: 'owner', attentionStore,
    sessionController: { get: async (id: string) => live.has(id) ? { id, bridgeId: 'owner' } : null } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); } });
  const send = async (payload: Record<string, unknown>): Promise<CommandResponse[]> => {
    responses.length = 0;
    await handler({ type: 'answer_session_attention', requestId: 'r', payload });
    return responses;
  };
  const code = (list: CommandResponse[]): string | undefined => (list[0]?.data as { code?: string } | undefined)?.code;

  // A notice with no question: one typed error, never silence.
  let answers = await send({ bridgeId: 'owner', sessionId: 'session', eventId: notice.id, answers: [{ selected: [0] }] });
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.success, false);
  assert.equal(code(answers), 'attention_not_answerable');

  // A retired child: one typed error, never silence and never a bare string.
  live.delete('session');
  answers = await send({ bridgeId: 'owner', sessionId: 'session', eventId: asked.id, answers: [{ selected: [0] }] });
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.success, false);
  assert.equal(code(answers), 'session_unavailable');
  live.add('session');

  // A command addressed to another bridge still gets one typed answer.
  answers = await send({ bridgeId: 'other', sessionId: 'session', eventId: asked.id, answers: [{ selected: [0] }] });
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.success, false);
  assert.equal(code(answers), 'wrong_bridge');

  // A malformed request gets one typed error.
  answers = await send({ bridgeId: 'owner', sessionId: 'session', eventId: asked.id, answers: [], extra: 1 });
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.success, false);
  assert.equal(code(answers), 'invalid_attention_request');

  // Other commands keep the silent drop: a bridge must not answer for another bridge.
  responses.length = 0;
  await handler({ type: 'get_session_attention', requestId: 'foreign', payload: { bridgeId: 'other', sessionId: 'session' } });
  assert.equal(responses.length, 0);
});

test('answer_session_attention: live waiter on mail channel skips mail; missing mail dep leaves the question open', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-answer-rpc2-'));
  await mkdir(join(dir, 'session'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attentionStore = new AttentionStore(id => join(dir, id));
  const question = { question: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false, allowText: false };
  const ask = async () => (await attentionStore.record('session', 'Notification', { notification_type: 'agent_needs_input', message: 'Q' }, { prompt: { channel: 'mail', questions: [question] } }))!;
  const responses: CommandResponse[] = [];
  const mails: Record<string, unknown>[] = [];
  const sessionController = { get: async (id: string) => id === 'session' ? { id, bridgeId: 'owner' } : null } as unknown as SessionController;
  const withMail = createCommandHandler({ bridgeId: 'owner', attentionStore, sessionController,
    acceptSessionMail: async (_s, body) => { mails.push(body); return { ok: true, id: 'm' }; }, publishCommandResponse: async r => { responses.push(r); } });
  const noMail = createCommandHandler({ bridgeId: 'owner', attentionStore, sessionController, publishCommandResponse: async r => { responses.push(r); } });
  const send = (h: typeof withMail, eventId: string) => h({ type: 'answer_session_attention', requestId: 'r', payload: { bridgeId: 'owner', sessionId: 'session', eventId, answers: [{ selected: [0] }] } });

  const live = await ask();
  const waiting = attentionStore.waitForItem('session', live.id, 5000);
  await send(withMail, live.id);
  assert.equal(responses.at(-1)?.success, true);
  assert.equal((responses.at(-1)?.data as { delivery: string }).delivery, 'waiter');
  assert.equal(mails.length, 0);
  assert.equal((await waiting).resolution, 'answered');
  const check = (eventId: string) => withMail({ type: 'get_session_attention_result', requestId: 'verify',
    payload: { bridgeId: 'owner', sessionId: 'session', eventId } });
  await check(live.id);
  assert.deepEqual(responses.at(-1)?.data, { bridgeId: 'owner', sessionId: 'session', eventId: live.id,
    state: 'resolved', answer: (await waiting).answer, answeredBy: { kind: 'human' }, delivery: 'waiter',
    ...await attentionStore.explicitSnapshot('session') });

  const orphan = await ask();
  await send(noMail, orphan.id);
  assert.equal(responses.at(-1)?.success, false);
  assert.equal((responses.at(-1)?.data as { code: string }).code, 'attention_delivery_failed');
  await check(orphan.id);
  assert.deepEqual(responses.at(-1)?.data, { bridgeId: 'owner', sessionId: 'session', eventId: orphan.id,
    state: 'open', ...await attentionStore.explicitSnapshot('session') });
  await send(withMail, orphan.id);
  await check(orphan.id);
  assert.equal((responses.at(-1)?.data as { delivery: string }).delivery, 'mail');
  assert.equal(mails.length, 1);
});

test('move_session_to_project routes to the owning bridge and returns the updated session', async () => {
  const updates: unknown[] = [];
  const responses: CommandResponse[] = [];
  const sessionController = {
    update: async (id: string, input: { projectName: string }) => {
      updates.push([id, input]);
      return { ok: true, session: { id, bridgeId: 'owner', projectName: input.projectName } };
    },
  } as unknown as SessionController;
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController,
    publishCommandResponse: async response => { responses.push(response); } });

  await handler({ type: 'move_session_to_project', requestId: 'other-bridge',
    payload: { sessionId: 'session', bridgeId: 'elsewhere', projectName: 'Launch' } });
  await handler({ type: 'move_session_to_project', requestId: 'missing-project',
    payload: { sessionId: 'session', bridgeId: 'owner' } });
  await handler({ type: 'move_session_to_project', requestId: 'move',
    payload: { sessionId: 'session', bridgeId: 'owner', projectName: 'Launch' } });

  assert.deepEqual(updates, [['session', { projectName: 'Launch' }]]);
  assert.deepEqual(responses.map(response => [response.requestId, response.success]),
    [['missing-project', false], ['move', true]]);
  assert.equal((responses[1].data as { session: Session }).session.projectName, 'Launch');
});

test('update_session_parent rejects a missing or invalid parentSessionId', async () => {
  const responses: CommandResponse[] = [];
  const session = {
    id: 'child',
    name: 'child',
    command: 'claude',
    status: 'running',
    bridgeId: 'bridge-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as Session;
  const sessionController = {
    update: async () => ({ ok: true, session }) as const,
  } as unknown as SessionController;
  const handler = createCommandHandler({
    bridgeId: 'bridge-1',
    sessionController,
    publishCommandResponse: async (response) => {
      responses.push(response);
    },
  });

  await handler({
    type: 'update_session_parent',
    payload: { sessionId: 'child' },
    requestId: 'request-1',
  } as unknown as Command);
  await handler({
    type: 'update_session_parent',
    payload: { sessionId: 'child', parentSessionId: 42 },
    requestId: 'request-2',
  } as unknown as Command);

  assert.deepEqual(responses, [
    {
      requestId: 'request-1',
      success: false,
      error: 'Missing or invalid parentSessionId',
    },
    {
      requestId: 'request-2',
      success: false,
      error: 'Missing or invalid parentSessionId',
    },
  ]);
});

test('get_sessions_usage returns one id-keyed response for a session batch', async () => {
  const responses: CommandResponse[] = [];
  const calls: string[][] = [];
  const usage = {
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    totalTokens: 10,
    models: ['claude-sonnet-5'],
    harness: 'claude',
    collectedAt: '2026-08-07T00:00:00.000Z',
  };
  const sessionController = {
    usages: async (sessionIds: string[]) => {
      calls.push(sessionIds);
      return { 'session-1': usage };
    },
  } as unknown as SessionController;
  const handler = createCommandHandler({
    bridgeId: 'bridge-1',
    sessionController,
    publishCommandResponse: async (response) => { responses.push(response); },
  });

  await handler({
    type: 'get_sessions_usage',
    payload: { bridgeId: 'bridge-1', sessionIds: ['session-1', 'session-2'] },
    requestId: 'usage-batch-1',
  } as unknown as Command);

  assert.deepEqual(calls, [['session-1', 'session-2']]);
  assert.deepEqual(responses, [{
    requestId: 'usage-batch-1',
    success: true,
    data: { usages: { 'session-1': usage } },
  }]);
});

for (const populated of [false, true]) {
  test(`list_sessions supplies bridge identity (${populated ? 'nonempty' : 'empty'}) and strips env`, async () => {
    const session = { id: 'scratch', bridgeId: 'owner', status: 'completed', env: { SECRET: 'scratch' } } as unknown as Session;
    const responses: CommandResponse[] = [];
    const handler = createCommandHandler({ bridgeId: 'owner', sessionController: { list: async () => populated ? [session] : [] }, publishCommandResponse: async r => { responses.push(r); } } as unknown as CommandRpcDeps);
    await handler({ type: 'list_sessions', requestId: 'broadcast', payload: {} });
    assert.equal(responses[0].success, true);
    const data = responses[0].data as { bridgeId: string; sessions: Session[] };
    assert.equal(data.bridgeId, 'owner'); assert.equal(data.sessions.length, Number(populated));
    if (populated) { assert.equal('env' in data.sessions[0], false); assert.deepEqual(session.env, { SECRET: 'scratch' }); }
    await handler({ type: 'list_sessions', requestId: 'foreign', payload: { bridgeId: 'other' } });
    assert.equal(responses.length, 1);
  });
}
test('list_sessions answers only this bridge\'s sessions, never records of another bridge identity in the same data dir', async () => {
  const own = { id: 'mine', bridgeId: 'owner', status: 'running' } as unknown as Session;
  const stale = { id: 'stale', bridgeId: 'previous-identity', status: 'error' } as unknown as Session;
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: { list: async () => [stale, own] }, publishCommandResponse: async r => { responses.push(r); } } as unknown as CommandRpcDeps);
  await handler({ type: 'list_sessions', requestId: 'list', payload: {} });
  const data = responses[0].data as { bridgeId: string; sessions: Session[] };
  assert.deepEqual(data.sessions.map(session => session.id), ['mine']);
  assert.ok(data.sessions.every(session => session.bridgeId === data.bridgeId));
});
test('create_session maps WorktreeError to a 400-class code without leaking git details', async () => {
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: {
    create: async () => { throw new WorktreeError('exists', 'worktree path already exists'); },
  } as unknown as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  await handler({ type: 'create_session', requestId: 'wt', payload: { prompt: 'p', name: 'job', worktree: true } } as unknown as Command);
  assert.deepEqual(responses.at(-1), { requestId: 'wt', success: false, error: 'worktree path already exists', data: { code: 'exists' } });
});

test('create_session forwards account policy and returns typed account selection errors', async () => {
  const responses: CommandResponse[] = []; let received: Record<string, unknown> | undefined;
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: {
    create: async (input: Record<string, unknown>) => { received = input; throw new AccountSelectionError('account_not_allowed', 'Account other is not allowed'); },
  } as unknown as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  await handler({ type: 'create_session', requestId: 'account-policy', payload: { prompt: 'p', account: 'other', allowedAccounts: ['personal'] } } as unknown as Command);
  assert.equal(received?.account, 'other'); assert.deepEqual(received?.allowedAccounts, ['personal']);
  assert.equal(responses.at(-1)?.data?.code, 'account_not_allowed');
});

test('create_session enforces account inheritance and policy through the real controller', async () => {
  const home = await mkdtemp(join(tmpdir(), 'account-rpc-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    saveAccounts({ version: 1, accounts: [
      { id: 'personal', harness: 'claude', configDir: join(home, 'personal') },
      { id: 'other', harness: 'claude', configDir: join(home, 'other') },
    ] });
    const store = new SessionStore(join(home, 'data'));
    const launches: Array<Record<string, string> | undefined> = [];
    const runner = { getPreferredRuntime: () => 'direct', run: (_id: string, _command: string, opts: { env?: Record<string, string> }) => launches.push(opts.env), stop: () => false } as unknown as ProcessRunner;
    const centrifugo = { publishSessionUpdate: async () => {} } as unknown as CentrifugoClient;
    const sessionFactory = { store, runner, centrifugo, userId: 'user', bridgeId: 'owner', hookPort: 1, hookToken: 'token', notifyScriptPath: '/tmp/notify.sh', wireTerminalInput: () => {} };
    const controller = new SessionController({ store, runner, sessionFactory, publishSessionUpdate: async () => {}, removeSession: async () => null });
    await store.saveSession({ id: 'parent', name: 'parent', command: 'claude', shellType: 'claude', status: 'running', bridgeId: 'owner', createdAt: '', updatedAt: '', account: 'personal', allowedAccounts: ['personal', 'default'] });
    const responses: CommandResponse[] = [];
    const handler = createCommandHandler({ bridgeId: 'owner', sessionController: controller, publishCommandResponse: async response => { responses.push(response); } });
    const send = async (requestId: string, payload: Record<string, unknown>) => {
      await handler({ type: 'create_session', requestId, payload: { projectName: "Test project", workingDir: home, ...payload } } as unknown as Command);
      return responses.at(-1)!;
    };
    const inherited = await send('inherited', { parentSessionId: 'parent', allowedAccounts: ['personal', 'other'] });
    assert.equal(inherited.success, true);
    const child = inherited.data!.session as Session;
    assert.equal(child.account, 'personal');
    assert.deepEqual(child.allowedAccounts, ['personal']);
    assert.deepEqual(launches.at(-1), { CLAUDE_CONFIG_DIR: join(home, 'personal') });
    assert.deepEqual((await store.loadSession(child.id))?.allowedAccounts, ['personal']);
    const explicit = await send('explicit', { shellType: 'claude', account: 'other' });
    assert.equal(explicit.success, true);
    const explicitSession = explicit.data!.session as Session;
    assert.equal(explicitSession.account, 'other');
    assert.equal((await store.loadSession(explicitSession.id))?.account, 'other');
    assert.deepEqual(launches.at(-1), { CLAUDE_CONFIG_DIR: join(home, 'other') });
    const narrowedDenied = await send('narrowed-denied', { parentSessionId: child.id, account: 'default' });
    assert.equal(narrowedDenied.success, false); assert.equal(narrowedDenied.data?.code, 'account_not_allowed');
    const defaultAccount = await send('default', { parentSessionId: 'parent', account: 'default' });
    assert.equal(defaultAccount.success, true);
    assert.equal((defaultAccount.data!.session as Session).account, 'default');
    assert.equal(launches.at(-1), undefined);
    const denied = await send('denied', { parentSessionId: 'parent', account: 'other' });
    assert.equal(denied.success, false); assert.equal(denied.data?.code, 'account_not_allowed');
    const unknown = await send('unknown', { account: 'missing', shellType: 'claude' });
    assert.equal(unknown.success, false); assert.equal(unknown.data?.code, 'unknown_account');
    assert.equal(launches.length, 3);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test('create_session forwards the grok and antigravity native session ids to the controller', async () => {
  const responses: CommandResponse[] = []; const inputs: Record<string, unknown>[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: {
    create: async (input: Record<string, unknown>) => { inputs.push(input); return { id: 'created', bridgeId: 'owner', status: 'running', ...input }; },
  } as unknown as SessionController, publishCommandResponse: async (response) => { responses.push(response); } });
  for (const payload of [
    { shellType: 'grok', grokSessionId: 'grok-abc' },
    { shellType: 'antigravity', antigravitySessionId: 'conv-abc' },
  ]) {
    await handler({ type: 'create_session', requestId: payload.shellType, payload } as unknown as Command);
    assert.equal(responses.at(-1)?.success, true);
  }
  assert.equal(inputs[0].grokSessionId, 'grok-abc'); assert.equal(inputs[0].antigravitySessionId, undefined);
  assert.equal(inputs[1].antigravitySessionId, 'conv-abc'); assert.equal(inputs[1].grokSessionId, undefined);
});

test('create_session resolves shellType alias agy to canonical antigravity', async () => {
  const responses: CommandResponse[] = []; const inputs: Record<string, unknown>[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: {
    create: async (input: Record<string, unknown>) => { inputs.push(input); return { id: 'created', bridgeId: 'owner', status: 'running', ...input }; },
  } as unknown as SessionController, publishCommandResponse: async (response) => { responses.push(response); } });

  await handler({ type: 'create_session', requestId: 'req-agy', payload: { shellType: 'agy', model: 'gemini-4-hydrogen-medium' } } as unknown as Command);
  assert.equal(responses.at(-1)?.success, true);
  assert.equal(inputs[0].shellType, 'antigravity');
});

test('create_session rejects unknown shellType with client error listing valid values', async () => {
  const responses: CommandResponse[] = []; const inputs: Record<string, unknown>[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: {
    create: async (input: Record<string, unknown>) => { inputs.push(input); return { id: 'created', bridgeId: 'owner', status: 'running', ...input }; },
  } as unknown as SessionController, publishCommandResponse: async (response) => { responses.push(response); } });

  await handler({ type: 'create_session', requestId: 'req-bad', payload: { shellType: 'bogus' } } as unknown as Command);
  assert.equal(responses.at(-1)?.success, false);
  assert.match(responses.at(-1)?.error ?? '', /Invalid shellType "bogus"/);
  assert.match(responses.at(-1)?.error ?? '', /Valid values:/);
  assert.deepEqual(responses.at(-1)?.data, { code: 'invalid_shell_type' });
  assert.equal(inputs.length, 0);
});

test('retired RPC commands reject without dependencies, preserving routing and correlation', async () => {
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: new Proxy({}, {
    get() { throw new Error('Retired commands must not touch sessions'); },
  }) as SessionController, publishCommandResponse: async (response) => { responses.push(response); } });
  const retired = ['create_loop', 'list_loops', 'update_loop', 'delete_loop', 'run_loop_now', 'get_loop_runs'];
  for (const type of retired) {
    await handler({ type, requestId: type, payload: { bridgeId: 'owner' } } as unknown as Command);
    assert.deepEqual(responses.at(-1), { requestId: type, success: false,
      error: 'Recurring loops and factory automation have been removed', data: { code: 'automation_removed' } });
    const count = responses.length;
    await handler({ type, requestId: 'foreign', payload: { bridgeId: 'other' } } as unknown as Command);
    assert.equal(responses.length, count);
  }
});

test('legacy automation retry preserves retirement code in RPC response', async () => {
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'owner', sessionController: {
    retry: async () => ({ ok: false, code: 'automation_removed', message: 'Recurring loops and factory automation have been removed' }),
  } as unknown as SessionController, publishCommandResponse: async (response) => { responses.push(response); } });
  await handler({ type: 'retry_session', requestId: 'retry', payload: { sessionId: 'legacy' } });
  assert.deepEqual(responses, [{ requestId: 'retry', success: false,
    error: 'Recurring loops and factory automation have been removed', data: { code: 'automation_removed' } }]);
});

test('PR status RPC tells a page a cancelled check in words that an older page can read', async () => {
  const responses: CommandResponse[] = [], url = 'https://github.com/a/b/pull/1', at = '2026-01-01T00:00:00.000Z';
  const service = { get: async () => ({ statuses: [{ url, state: 'cancelled', checkedAt: at, stale: false }], nextRefreshAt: at }) } as unknown as import('./pull-request-status.js').PullRequestStatusService;
  const handle = createCommandHandler({ bridgeId: 'owner', security: { revalidate: async () => {} } as unknown as BridgeSecurityService, sessionController: { get: async () => ({ bridgeId: 'owner', pullRequestUrl: url }) } as unknown as SessionController,
    pullRequestStatuses: service, publishCommandResponse: async response => { responses.push(response); } });
  await handle({ type: 'get_pull_request_statuses', requestId: 'one', payload: { bridgeId: 'owner', sessionIds: ['good'] } }, { principal: {} } as VerifiedApplication);
  assert.deepEqual(responses[0].data, { bridgeId: 'owner', statuses: [{ url, state: 'unknown', checks: 'cancelled', checkedAt: at, stale: false }], nextRefreshAt: at });
});

test('PR status RPC requires verified security and targets only validated local session URLs', async () => {
  const responses: CommandResponse[] = []; let lookups = 0; let requested: readonly string[] = [];
  const security = { revalidate: async () => {} } as unknown as BridgeSecurityService;
  const service = { get: async (urls: readonly string[]) => { requested = urls; return { statuses: [], nextRefreshAt: '2026-01-01T00:00:00.000Z' }; } } as unknown as import('./pull-request-status.js').PullRequestStatusService;
  const sessionController = { get: async (id: string) => { lookups++; return id === 'good' ? { bridgeId: 'owner', pullRequestUrl: 'https://github.com/a/b/pull/1' } : id === 'foreign' ? { bridgeId: 'other', pullRequestUrl: 'https://github.com/a/b/pull/2' } : null; } } as unknown as SessionController;
  const payload = { bridgeId: 'owner', sessionIds: ['good', 'foreign', 'missing'] };
  const command: Command = { type: 'get_pull_request_statuses', requestId: 'one', payload };
  const verified = { principal: {} } as VerifiedApplication;
  const make = (configured?: BridgeSecurityService) => createCommandHandler({ bridgeId: 'owner', security: configured, sessionController, pullRequestStatuses: service, publishCommandResponse: async response => { responses.push(response); } });
  await make()(command, verified); assert.equal(responses.at(-1)?.success, false);
  await make(security)(command); assert.equal(responses.at(-1)?.success, false); assert.equal(lookups, 0);
  await make(security)(command, verified); assert.equal(responses.at(-1)?.success, true); assert.deepEqual(requested, ['https://github.com/a/b/pull/1']);
  for (const bad of [{ bridgeId: 'owner', sessionIds: [] }, { bridgeId: 'owner', sessionIds: ['good', 'good'] }, { bridgeId: 'owner', sessionIds: ['../bad'] }, { bridgeId: 'owner', sessionIds: ['good'], url: 'https://evil' }, { sessionIds: ['good'] }]) {
    await make(security)({ ...command, payload: bad }, verified); assert.equal(responses.at(-1)?.success, false);
  }
});

test('browser session mail requires control authority and queues only valid local running targets', async () => {
  const { BridgeSecurityError } = await import('./security/bridge/errors.js');
  const responses: CommandResponse[] = []; let sessionReads = 0; let enqueues = 0; let authorized = true;
  const running = { id: 'session', bridgeId: 'bridge', status: 'running' } as Session;
  const calls: Array<{ session: Session; message: string }> = [];
  const security = { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => {
    assert.equal(permission, 'control'); if (!authorized) throw new BridgeSecurityError('permission_denied');
  } } } as unknown as BridgeSecurityService;
  const verified = { principal: {} } as VerifiedApplication;
  const sessionController = { get: async (id: string) => { sessionReads++; return id === 'session' ? running : id === 'stopped' ? { ...running, id, status: 'completed' } : id === 'foreign' ? { ...running, id, bridgeId: 'other' } : null; } } as unknown as SessionController;
  const enqueueSessionMessage: NonNullable<CommandRpcDeps['enqueueSessionMessage']> = async (session, message) => { enqueues++; calls.push({ session, message }); return { ok: true, id: 'mail-1' }; };
  const attentionStore = new Proxy({}, { get() { throw new Error('Reply must not resolve attention'); } }) as unknown as NonNullable<CommandRpcDeps['attentionStore']>;
  const make = (override: Partial<CommandRpcDeps> = {}) => createCommandHandler({ bridgeId: 'bridge', security, sessionController, enqueueSessionMessage, attentionStore,
    publishCommandResponse: async response => { responses.push(response); }, ...override });
  const command = (payload: unknown): Command => ({ type: 'send_message', requestId: 'request', payload } as Command);
  const payload = { bridgeId: 'bridge', sessionId: 'session', message: 'line one\nline two' };
  await make({ security: undefined })(command(payload), verified); assert.equal(responses.at(-1)?.success, false);
  await make()(command(payload)); assert.equal(responses.at(-1)?.success, false);
  authorized = false; await make()(command(payload), verified); assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'permission_denied');
  assert.equal(sessionReads, 0); assert.equal(enqueues, 0); authorized = true;
  for (const invalid of [null, {}, { ...payload, message: '  ' }, { ...payload, message: 'x'.repeat(65_537) }, { ...payload, sessionId: '../x' }, { ...payload, sessionId: 'a'.repeat(201) }, { ...payload, from: 'spoof' }]) {
    await make()(command(invalid), verified); assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'invalid_request');
  }
  assert.equal(sessionReads, 0); assert.equal(enqueues, 0);
  for (const sessionId of ['missing', 'stopped', 'foreign']) {
    await make()(command({ ...payload, sessionId }), verified); assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'session_unavailable');
  }
  const previous = responses.length; await make()(command({ ...payload, bridgeId: 'other' }), verified);
  assert.equal(responses.length, previous); assert.equal(enqueues, 0);
  await make()(command(payload), verified);
  assert.deepEqual(responses.at(-1), { requestId: 'request', success: true, data: { sessionId: 'session', messageId: 'mail-1', status: 'queued' } });
  assert.deepEqual(calls, [{ session: running, message: payload.message }]);
  await make()(command({ ...payload, message: 'x'.repeat(65_536) }), verified);
  assert.equal(responses.at(-1)?.success, true); assert.equal(calls[1].message.length, 65_536);
});

test('browser session mail reports readiness and uncertain enqueue failures without leaking errors', async () => {
  const responses: CommandResponse[] = []; let calls = 0;
  const session = { id: 'session', bridgeId: 'bridge', status: 'running' } as Session;
  const security = { revalidate: async () => {}, policy: { revalidate: async () => {} } } as unknown as BridgeSecurityService;
  const verified = { principal: {} } as VerifiedApplication;
  const deps = { bridgeId: 'bridge', security, sessionController: { get: async () => session } as unknown as SessionController,
    publishCommandResponse: async (response: CommandResponse) => { responses.push(response); } };
  const command: Command = { type: 'send_message', requestId: 'r', payload: { bridgeId: 'bridge', sessionId: 'session', message: 'reply' } };
  await createCommandHandler(deps)(command, verified); assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'mail_not_ready');
  await createCommandHandler({ ...deps, enqueueSessionMessage: async () => ({ ok: false, error: 'Mail store not ready' }) })(command, verified);
  assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'mail_not_ready');
  await createCommandHandler({ ...deps, enqueueSessionMessage: async () => { calls++; throw new Error('private error after append'); } })(command, verified);
  assert.equal(calls, 1); assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'enqueue_failed');
  assert.match(responses.at(-1)?.error ?? '', /may have been queued/); assert.doesNotMatch(JSON.stringify(responses.at(-1)), /private error/);
  await createCommandHandler({ ...deps, enqueueSessionMessage: async () => ({ ok: true, id: '' }) })(command, verified);
  assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'enqueue_failed');
});

test('account listing requires read permission and returns only public account metadata', async () => {
  const home = await mkdtemp(join(tmpdir(), 'account-list-rpc-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    saveAccounts({ version: 1, accounts: [
      { id: 'personal', harness: 'claude', label: 'Personal', configDir: join(home, 'personal'), ...{ privateNote: 'not public' } },
      { id: 'work', harness: 'codex', configDir: join(home, 'work') },
    ] });
    const responses: CommandResponse[] = [];
    const permissions: string[] = [];
    let deny = false;
    const security = { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => {
      permissions.push(permission);
      if (deny) throw new BridgeSecurityError('permission_denied');
    } } } as unknown as BridgeSecurityService;
    const verified = { principal: {} } as VerifiedApplication;
    const handler = createCommandHandler({ bridgeId: 'bridge', security, sessionController: {} as SessionController,
      publishCommandResponse: async response => { responses.push(response); } });
    const send = async (requestId: string, payload: Record<string, unknown>, principal = verified) => {
      await handler({ type: 'get_accounts', requestId, payload }, principal);
      return responses.at(-1)!;
    };
    assert.deepEqual(await send('list', { bridgeId: 'bridge' }), {
      requestId: 'list', success: true, data: { accounts: [
        { id: 'default', harness: 'claude', isDefault: true },
        { id: 'default', harness: 'codex', isDefault: true },
        { id: 'personal', harness: 'claude', label: 'Personal', isDefault: false },
        { id: 'work', harness: 'codex', isDefault: false },
      ] },
    });
    assert.deepEqual(permissions, ['read']);
    for (const payload of [{}, { bridgeId: 'bridge', extra: true }]) {
      const response = await send('invalid', payload);
      assert.equal(response.success, false);
      assert.deepEqual(response.data, { code: 'invalid' });
    }
    const count = responses.length;
    await send('foreign', { bridgeId: 'another' });
    assert.equal(responses.length, count);
    deny = true;
    const denied = await send('denied', { bridgeId: 'bridge' });
    assert.equal(denied.success, false);
    assert.deepEqual(denied.data, { code: 'permission_denied' });
    await handler({ type: 'get_accounts', requestId: 'anonymous', payload: { bridgeId: 'bridge' } });
    assert.equal(responses.at(-1)?.success, false);
    const bare = createCommandHandler({ bridgeId: 'bridge', sessionController: {} as SessionController,
      publishCommandResponse: async response => { responses.push(response); } });
    await bare({ type: 'get_accounts', requestId: 'no-security', payload: { bridgeId: 'bridge' } }, verified);
    assert.equal(responses.at(-1)?.success, false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test('model routing RPC validates payloads and dispatches to the injected service', async () => {
  const responses: CommandResponse[] = [];
  const gets: unknown[] = []; const sets: unknown[] = [];
  let fail = false;
  const modelRouting = {
    get: async (payload: unknown) => { gets.push(payload); if (fail) throw new Error('quota could not be collected: offline'); return { schema: 1, cached: true } as unknown as ModelRoutingSnapshot; },
    set: async (payload: unknown) => { sets.push(payload); if (fail) throw new Error('quota could not be collected: offline'); return { schema: 1, saved: true, errors: [] } as SetModelRoutingResult; },
  } as ModelRoutingService;
  const handler = createCommandHandler({ bridgeId: 'bridge', modelRouting: () => modelRouting, sessionController: {} as SessionController,
    publishCommandResponse: async response => { responses.push(response); } });
  const send = async (type: string, payload: Record<string, unknown>) => {
    await handler({ type: type as Command['type'], requestId: type, payload }); return responses.at(-1)!;
  };

  assert.deepEqual(await send('get_model_routing', { bridgeId: 'bridge' }), { requestId: 'get_model_routing', success: true, data: { schema: 1, cached: true } });
  await send('get_model_routing', { bridgeId: 'bridge', refresh: true });
  assert.deepEqual(gets, [{}, { refresh: true }]);
  const config = { version: 1, tiers: [], steering: '' };
  assert.deepEqual(await send('set_model_routing', { bridgeId: 'bridge', config }), { requestId: 'set_model_routing', success: true, data: { schema: 1, saved: true, errors: [] } });
  assert.deepEqual(sets, [{ config }]);
  for (const overwriteInvalid of [true, false, 'true', 1, null]) {
    const response = await send('set_model_routing', { bridgeId: 'bridge', config, overwriteInvalid });
    assert.equal(response.success, true, JSON.stringify(overwriteInvalid));
  }
  assert.deepEqual(sets, [{ config }, { config, overwriteInvalid: true }, { config }, { config }, { config }, { config }]);
  sets.length = 1;

  for (const [type, payload] of [
    ['get_model_routing', { bridgeId: 'bridge', refresh: 'yes' }],
    ['get_model_routing', { bridgeId: 'bridge', extra: 1 }],
    ['get_model_routing', {}],
    ['set_model_routing', { bridgeId: 'bridge' }],
    ['set_model_routing', { bridgeId: 'bridge', config, extra: true }],
  ] as const) {
    const response = await send(type, payload);
    assert.equal(response.success, false, JSON.stringify(payload));
    assert.deepEqual(response.data, { code: 'invalid' });
  }
  const huge = await send('set_model_routing', { bridgeId: 'bridge', config: { ...config, steering: 'x'.repeat(256 * 1024) } });
  assert.equal(huge.success, false); assert.equal(huge.error, 'routing config is too large');
  assert.equal(gets.length, 2); assert.equal(sets.length, 1);

  const before = responses.length;
  await handler({ type: 'get_model_routing', requestId: 'foreign', payload: { bridgeId: 'other' } });
  assert.equal(responses.length, before);

  fail = true;
  for (const [type, payload] of [['get_model_routing', { bridgeId: 'bridge' }], ['set_model_routing', { bridgeId: 'bridge', config }]] as const) {
    const response = await send(type, payload);
    assert.equal(response.success, false); assert.equal(response.error, 'quota could not be collected: offline');
  }

  const bare = createCommandHandler({ bridgeId: 'bridge', sessionController: {} as SessionController, publishCommandResponse: async response => { responses.push(response); } });
  await bare({ type: 'get_model_routing', requestId: 'bare', payload: { bridgeId: 'bridge' } });
  assert.equal(responses.at(-1)?.success, false); assert.deepEqual(responses.at(-1)?.data, { code: 'unavailable' });
});

test('model routing RPC revalidates before any service call and writes nothing when that fails', async () => {
  const responses: CommandResponse[] = [];
  const levels: string[] = [];
  let touched = false;
  const modelRouting = { get: async () => { touched = true; throw new Error('get must not run'); }, set: async () => { touched = true; throw new Error('set must not run'); } } as ModelRoutingService;
  const security = { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => {
    levels.push(permission); throw new BridgeSecurityError('permission_denied');
  } } } as unknown as BridgeSecurityService;
  const verified = { principal: {} } as VerifiedApplication;
  const handler = createCommandHandler({ bridgeId: 'bridge', security, modelRouting: () => { touched = true; return modelRouting; }, sessionController: {} as SessionController,
    publishCommandResponse: async response => { responses.push(response); } });
  const config = { version: 1, tiers: [], steering: '' };
  await handler({ type: 'get_model_routing', requestId: 'get', payload: { bridgeId: 'bridge', refresh: true } }, verified);
  await handler({ type: 'set_model_routing', requestId: 'set', payload: { bridgeId: 'bridge', config, overwriteInvalid: true } }, verified);
  assert.deepEqual(levels, ['read', 'control']);
  assert.equal(touched, false);
  assert.deepEqual(responses.map(response => response.success), [false, false]);
  assert.deepEqual(responses.map(response => (response.data as { code?: string }).code), ['permission_denied', 'permission_denied']);
});

function boardCard(sessionId: string, archived = false): SessionCard {
  return {
    sessionId,
    name: sessionId,
    declared: null,
    derived: { status: 'running', activity: 'idle', openAttention: 1, unreadMail: 0, previews: [] },
    stale: false,
    ...(archived ? { archived: true } : {}),
  };
}

function attentionItem(id: string, route: 'parent' | 'human', resolved = false): AttentionItem {
  return {
    id,
    sequence: 1,
    type: 'agent_needs_input',
    title: id,
    message: id,
    createdAt: '2026-11-13T10:00:00.000Z',
    lastSeenAt: '2026-11-13T10:00:00.000Z',
    occurrences: 1,
    route,
    ...(resolved ? { resolvedAt: '2026-11-13T11:00:00.000Z' } : {}),
  };
}

test('a refused Stop or Remove is a failure with its reason', async () => {
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'bridge', publishCommandResponse: async response => { responses.push(response); },
    sessionController: { get: async () => null, stop: async () => ({ stopped: false, error: 'out of reach' }), remove: async () => ({ removed: false, error: 'out of reach' }) } as unknown as SessionController });
  for (const type of ['stop_session', 'remove_session'] as const) {
    await handler({ type, requestId: type, payload: { sessionId: 's' } } as Command);
    assert.deepEqual(responses.at(-1), { requestId: type, success: false, error: 'out of reach' });
  }
});

test('Remove tells the page what became of the worktree', async () => {
  const responses: CommandResponse[] = [], worktreeOutcome = { action: 'retained', reason: '1 file that git ignores: .env', path: '/repo/w' };
  for (const outcome of [worktreeOutcome, undefined]) {
    const handler = createCommandHandler({ bridgeId: 'bridge', publishCommandResponse: async response => { responses.push(response); }, sessionController: { remove: async () => ({ removed: true, ...(outcome && { worktreeOutcome: outcome }) }) } as unknown as SessionController });
    await handler({ type: 'remove_session', requestId: 'r', payload: { sessionId: 's' } } as Command);
  }
  assert.deepEqual(responses.map(response => response.data), [{ removed: true, worktreeOutcome }, { removed: true }]);
});

test('get_session_board returns a read-only snapshot and rejects a bad payload', async () => {
  const responses: CommandResponse[] = [];
  const queries: unknown[] = [];
  const attentionCalls: string[] = [];
  const mutations: string[] = [];
  const events: TreeEvent[] = Array.from({ length: 55 }, (_, index) => ({
    seq: index + 1,
    ts: '2026-11-13T12:00:00.000Z',
    sessionId: index % 2 === 0 ? 'child-a' : 'child-b',
    sessionName: 'Worker',
    kind: 'status',
    summary: `event ${index + 1}`,
  }));
  const board: Board = {
    rootId: 'root',
    cursor: 55,
    plan: { items: [], ready: [] },
    cards: [boardCard('child-a'), boardCard('child-b'), boardCard('old', true)],
    rollup: { working: 0, blocked: 0, waiting_review: 0, done: 0, failed: 0, unset: 2 },
  };
  const sessionController = {
    get: async (id: string) => id === 'root' || id === 'other-bridge'
      ? { id, bridgeId: id === 'other-bridge' ? 'elsewhere' : 'bridge', name: id, command: 'claude', status: 'running', createdAt: '', updatedAt: '' }
      : null,
    create: async () => { mutations.push('create'); throw new Error('must not create'); },
    remove: async () => { mutations.push('remove'); throw new Error('must not remove'); },
    stop: async () => { mutations.push('stop'); throw new Error('must not stop'); },
  } as unknown as SessionController;
  const handler = createCommandHandler({
    bridgeId: 'bridge',
    sessionController,
    sessionBoard: {
      board: async (query) => { queries.push(query); return board; },
      events: {
        head: async () => events.length,
        read: async (_rootId, opts) => {
          const since = opts?.since ?? 0;
          const limit = opts?.limit ?? 100;
          const page = events.filter((event) => event.seq > since).slice(0, limit);
          return { events: page, cursor: page.at(-1)?.seq ?? since };
        },
      },
      openAttention: async (sessionId) => {
        attentionCalls.push(sessionId);
        if (sessionId === 'child-b') throw new Error('ledger missing');
        return [attentionItem('parent-q', 'parent'), attentionItem('human-q', 'human'), attentionItem('done-q', 'parent', true)];
      },
    },
    publishCommandResponse: async (response) => { responses.push(response); },
  });
  const send = async (requestId: string, payload: Record<string, unknown>) => {
    await handler({ type: 'get_session_board' as Command['type'], requestId, payload });
    return responses.at(-1);
  };

  const ok = await send('ok', { bridgeId: 'bridge', sessionId: 'root' });
  assert.equal(ok?.success, true);
  const data = ok?.data as { board: Board; events: TreeEvent[]; attention: Array<{ sessionId: string; event: AttentionItem }> };
  assert.equal(data.board.rootId, 'root');
  assert.deepEqual(queries, [{ sessionId: 'root', all: true }]);
  assert.equal(data.events.length, 50);
  assert.equal(data.events[0].seq, 6);
  assert.equal(data.events.at(-1)?.seq, 55);
  assert.deepEqual(data.events.map((event) => event.seq), data.events.map((event) => event.seq).sort((a, b) => a - b));
  assert.deepEqual(attentionCalls, ['child-a', 'child-b']);
  assert.deepEqual(data.attention.map((item) => ({ sessionId: item.sessionId, id: item.event.id, route: item.event.route })), [
    { sessionId: 'child-a', id: 'parent-q', route: 'parent' },
    { sessionId: 'child-a', id: 'human-q', route: 'human' },
  ]);
  assert.deepEqual(mutations, []);

  for (const payload of [
    { bridgeId: 'bridge', sessionId: 'root', extra: true },
    { bridgeId: 'bridge' },
    { sessionId: 'root' },
    { bridgeId: 'bridge', sessionId: '../root' },
    null,
  ]) {
    const response = await send(`bad-${JSON.stringify(payload)}`, payload as Record<string, unknown>);
    assert.equal(response?.success, false);
    assert.equal(response?.error, 'Invalid board request');
  }
  assert.equal(queries.length, 1);

  const missing = await send('missing', { bridgeId: 'bridge', sessionId: 'nope' });
  assert.equal(missing?.success, false);
  assert.deepEqual(missing?.data, { code: 'session_board_snapshot_unavailable' });
  const foreignSession = await send('foreign-session', { bridgeId: 'bridge', sessionId: 'other-bridge' });
  assert.equal(foreignSession?.success, false);
  assert.deepEqual(foreignSession?.data, { code: 'session_board_snapshot_unavailable' });

  const before = responses.length;
  await handler({ type: 'get_session_board' as Command['type'], requestId: 'foreign', payload: { bridgeId: 'other', sessionId: 'root' } });
  assert.equal(responses.length, before);

  const bare = createCommandHandler({
    bridgeId: 'bridge',
    sessionController,
    publishCommandResponse: async (response) => { responses.push(response); },
  });
  await bare({ type: 'get_session_board' as Command['type'], requestId: 'bare', payload: { bridgeId: 'bridge', sessionId: 'root' } });
  assert.equal(responses.at(-1)?.success, false);
  assert.deepEqual(responses.at(-1)?.data, { code: 'unavailable' });

  let read = false;
  const security = {
    revalidate: async () => {},
    policy: { revalidate: async () => { throw new BridgeSecurityError('permission_denied'); } },
  } as unknown as BridgeSecurityService;
  const denied = createCommandHandler({
    bridgeId: 'bridge',
    security,
    sessionController,
    sessionBoard: {
      board: async () => { read = true; return board; },
      events: { head: async () => 0, read: async () => { read = true; return { events: [], cursor: 0 }; } },
      openAttention: async () => { read = true; return []; },
    },
    publishCommandResponse: async (response) => { responses.push(response); },
  });
  await denied(
    { type: 'get_session_board' as Command['type'], requestId: 'denied', payload: { bridgeId: 'bridge', sessionId: 'root' } },
    { principal: {} } as VerifiedApplication,
  );
  assert.equal(read, false);
  assert.equal(responses.at(-1)?.success, false);
  assert.equal((responses.at(-1)?.data as { code?: string } | undefined)?.code, 'permission_denied');
});

test('get_session_board chunks a maximum plan across per-command handlers and enforces live owner/read scope', async () => {
  const responses: CommandResponse[] = []; let builds = 0, live = true, permitted = true, readChecks = 0;
  const board: Board = { rootId: 'root', cursor: 0, cards: [], rollup: { working: 0, blocked: 0, waiting_review: 0, done: 0, failed: 0, unset: 0 },
    plan: { ready: [], items: Array.from({ length: PLAN_LIMITS.items }, (_, n) => ({ id: `p${n + 1}`, title: '界'.repeat(PLAN_LIMITS.title), note: '界'.repeat(PLAN_LIMITS.note),
      after: [], priority: 2, state: 'todo', createdAt: '', updatedAt: '' })) } };
  const source = { board: async () => { builds++; return structuredClone(board); }, events: { head: async () => 0, read: async () => ({ events: [], cursor: 0 }) }, openAttention: async () => [] };
  const security = { revalidate: async () => {}, policy: { revalidate: async () => { readChecks++; if (!permitted) throw new BridgeSecurityError('permission_denied'); } } } as unknown as BridgeSecurityService;
  const deps: CommandRpcDeps = { bridgeId: 'bridge', security, sessionBoard: source,
    sessionController: { get: async (id: string) => live ? { id, bridgeId: id === 'foreign-session' ? 'other' : 'bridge' } : null } as unknown as SessionController,
    publishCommandResponse: async response => { responses.push(response); } };
  let nextId = 0;
  const send = async (payload: Record<string, unknown>, principal = 'browser') => {
    const verified = { principal: { endpoint: { id: principal }, policyGeneration: 1 } } as VerifiedApplication;
    await createCommandHandler(deps)({ type: 'get_session_board', requestId: `board-${nextId++}`, payload }, verified);
    return responses.at(-1)!;
  };
  const initial = await send({ bridgeId: 'bridge', sessionId: 'root' });
  assert.equal(initial.success, true);
  const manifest = initial.data as SessionBoardManifest;
  assert.equal(manifest.type, 'session_board_chunks'); assert.ok(manifest.totalBytes > 300_000);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < manifest.totalBytes; offset += SESSION_BOARD_CHUNK_BYTES) {
    const response = await send({ bridgeId: 'bridge', sessionId: 'root', snapshotId: manifest.snapshotId, offset });
    assert.equal(response.success, true);
    chunks.push(Buffer.from((response.data as SessionBoardChunk).data, 'base64'));
  }
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), { board, events: [], attention: [] } satisfies BoardSnapshot);
  assert.equal(builds, 1); assert.ok(readChecks > chunks.length);
  const request = { bridgeId: 'bridge', sessionId: 'root', snapshotId: manifest.snapshotId, offset: 0 };
  for (const response of [await send(request, 'other-browser'), await send({ ...request, sessionId: 'child' }), await send({ ...request, sessionId: 'foreign-session' })]) {
    assert.equal(response.success, false); assert.deepEqual(response.data, { code: 'session_board_snapshot_unavailable' });
  }
  for (const bad of [{ ...request, snapshotId: undefined }, { ...request, offset: -1 }, { ...request, offset: 1 }, { ...request, offset: 0.5 },
    { ...request, snapshotId: 'A'.repeat(64) }, { ...request, extra: 1 }, { bridgeId: 'bridge', sessionId: 'root', snapshotId: manifest.snapshotId }]) {
    const response = await send(bad); assert.deepEqual(response.data, { code: 'invalid_session_board_request' });
  }
  permitted = false; assert.deepEqual((await send(request)).data, { code: 'permission_denied' });
  permitted = true; live = false; assert.deepEqual((await send(request)).data, { code: 'session_board_snapshot_unavailable' });
});

test('create_session forwards planItem and maps PlanItemError to a client error', async () => {
  const responses: CommandResponse[] = [];
  const inputs: Array<{ planItem?: string }> = [];
  const handler = createCommandHandler({
    bridgeId: 'bridge',
    sessionController: {
      create: async (input: { planItem?: string }) => {
        inputs.push(input);
        if (input.planItem === 'p2') throw new PlanItemError('Plan item p2 is started, not todo');
        return { id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: '', updatedAt: '' };
      },
    } as unknown as SessionController,
    publishCommandResponse: async (response) => { responses.push(response); },
  });
  const send = async (requestId: string, payload: Record<string, unknown>) => {
    await handler({ type: 'create_session', requestId, payload });
    return responses.at(-1);
  };

  const created = await send('ok', { command: 'claude', bridgeId: 'bridge', parentSessionId: 'parent', planItem: 'p1' });
  assert.equal(created?.success, true);
  assert.equal(inputs[0]?.planItem, 'p1');

  const rejected = await send('bad', { command: 'claude', bridgeId: 'bridge', parentSessionId: 'parent', planItem: 'p2' });
  assert.equal(rejected?.success, false);
  assert.equal(rejected?.error, 'Plan item p2 is started, not todo');

  await send('drop', { command: 'claude', bridgeId: 'bridge', planItem: 'not-an-id' });
  assert.equal(inputs.at(-1)?.planItem, undefined);
});

test('create_session forwards requireGreenPr only when strictly true', async () => {
  const responses: CommandResponse[] = [];
  const inputs: Array<{ requireGreenPr?: boolean }> = [];
  const handler = createCommandHandler({
    bridgeId: 'bridge',
    sessionController: {
      create: async (input: { requireGreenPr?: boolean }) => {
        inputs.push(input);
        return { id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: '', updatedAt: '' };
      },
    } as unknown as SessionController,
    publishCommandResponse: async (response) => { responses.push(response); },
  });
  await handler({ type: 'create_session', requestId: 'rgp-1', payload: { command: 'claude', bridgeId: 'bridge', requireGreenPr: true } });
  assert.equal(responses.at(-1)?.success, true);
  assert.equal(inputs[0]?.requireGreenPr, true);

  await handler({ type: 'create_session', requestId: 'rgp-2', payload: { command: 'claude', bridgeId: 'bridge', requireGreenPr: false } });
  assert.equal(inputs[1]?.requireGreenPr, undefined);
});


test('dismiss_session_block persists only the incident identified by the caller', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'block-dismiss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SessionStore(dir);
  const block = { reason: 'auth' as const, screenTail: 'Not logged in', detectedAt: '2026-01-01T00:00:00Z', transitionKey: 'auth||running' };
  const session: Session = { id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: block.detectedAt, updatedAt: block.detectedAt, block, lastError: 'auth: Not logged in' };
  await store.saveSession(session);
  const published: Session[] = [];
  const controller = new SessionController({ store, runner: { stop: () => false }, removeSession: async () => null, publishSessionUpdate: async item => { published.push(item); } });
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({ bridgeId: 'bridge', sessionController: controller, publishCommandResponse: async response => { responses.push(response); } });
  const payload = { bridgeId: 'bridge', sessionId: 'child', transitionKey: block.transitionKey, detectedAt: block.detectedAt };
  await handler({ type: 'dismiss_session_block', requestId: 'stale', payload: { ...payload, detectedAt: '2025-01-01T00:00:00Z' } });
  assert.ok((await store.loadSession('child'))?.block);
  assert.equal(published.length, 0);
  await handler({ type: 'dismiss_session_block', requestId: 'current', payload });
  assert.equal(responses.at(-1)?.success, true);
  assert.equal((await store.loadSession('child'))?.block, undefined);
  assert.equal((await store.loadSession('child'))?.lastError, undefined);
  assert.equal(published.length, 1);
});

test('a question on a card is put away like a review, and another question comes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'question-dismiss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = '2026-01-01T00:00:00Z', store = new SessionStore(dir), human = (text: string) => ({ state: 'blocked' as const, headline: 'Waits', blockedOn: { kind: 'human' as const, text } });
  await store.saveSession({ id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: at, updatedAt: at });
  const controller = new SessionController({ store, runner: { stop: () => false }, removeSession: async () => null, publishSessionUpdate: async () => {} });
  const cards = new CardStore({ loadSession: id => store.loadSession(id), saveSession: session => store.saveSession(session), now: () => Date.parse(at) });
  const card = async () => (await store.loadSession('child'))!.card!;
  const away = async () => { const id = (await card()).reviewId!; assert.equal((await controller.dismissReview('child', 'bridge', id, true)).ok, true); assert.equal((await card()).reviewDismissed, true); return id; };

  await cards.set('child', human('Which colour?'));
  const first = await away();
  await cards.set('child', { ...human('Which colour?'), progress: { done: 1, total: 2 }, next: 'Paint' });
  assert.deepEqual([(await card()).reviewId, (await card()).reviewDismissed], [first, true]);
  // Another question, with the state or without it, and the same one under another headline.
  await cards.set('child', { blockedOn: { kind: 'human', text: 'Which size?' } });
  assert.notEqual((await card()).reviewId, first);
  assert.equal((await card()).reviewDismissed, undefined);
  const second = await away();
  await cards.set('child', { ...human('Which size?'), headline: 'The next door waits' });
  assert.notEqual((await card()).reviewId, second);
  assert.equal((await card()).reviewDismissed, undefined);
  const third = await away();
  // Nobody had put this one away. A press on the way was for it, and not for the question that came meanwhile.
  await cards.set('child', { blockedOn: { kind: 'human', text: 'Which door?' } });
  const shown = (await card()).reviewId!;
  assert.notEqual(shown, third);
  await cards.set('child', { blockedOn: { kind: 'human', text: 'Which window?' } });
  await controller.dismissReview('child', 'bridge', shown, true);
  assert.equal((await card()).reviewDismissed, undefined);
  // More about the same question keeps it.
  const window = (await card()).reviewId!;
  await cards.set('child', { state: 'blocked', headline: 'Still waits', next: 'Paint' });
  assert.equal((await card()).reviewId, window);
  await away();
  // A review is no question, and what waits for somebody else wants nothing from the person.
  await cards.set('child', { state: 'waiting_review' });
  assert.notEqual((await card()).reviewId, third);
  assert.equal((await card()).reviewDismissed, undefined);
  await away();
  await cards.set('child', human('Which size?'));
  assert.equal((await card()).reviewDismissed, undefined);
  await cards.set('child', { blockedOn: { kind: 'parent', text: 'The manager' } });
  assert.deepEqual([(await card()).reviewId, (await card()).reviewDismissed], [undefined, undefined]);
});

test('dismiss_review puts away the review that is named, on disk, and never a newer one', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-dismiss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = '2026-01-01T00:00:00Z', store = new SessionStore(dir), published: Session[] = [], responses: CommandResponse[] = [];
  await store.saveSession({ id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: at, updatedAt: at });
  const controller = new SessionController({ store, runner: { stop: () => false }, removeSession: async () => null, publishSessionUpdate: async item => { published.push(item); } });
  const handler = createCommandHandler({ bridgeId: 'bridge', sessionController: controller, publishCommandResponse: async response => { responses.push(response); } });
  const cards = new CardStore({ loadSession: id => store.loadSession(id), saveSession: session => store.saveSession(session), now: () => Date.parse(at) });
  const card = async () => (await new SessionStore(dir).loadSession('child'))!.card!;
  const send = async (payload: object) => { await handler({ type: 'dismiss_review', requestId: 'r', payload: { bridgeId: 'bridge', sessionId: 'child', dismissed: true, ...payload } as never }); return responses.at(-1)!; };

  const first = (await cards.set('child', { state: 'waiting_review', headline: 'Three pages' })).reviewId!;
  assert.equal((await send({ reviewId: 'other' })).success, true);
  assert.equal((await card()).reviewDismissed, undefined);
  assert.equal(published.length, 0);
  await send({ reviewId: first });
  assert.equal((await card()).reviewDismissed, true);
  assert.equal((await card()).updatedAt, new Date(at).toISOString());
  assert.equal(published.length, 1);
  // It holds while the agent only says more about the same review.
  await cards.set('child', { state: 'waiting_review', headline: 'Three pages', progress: { done: 3, total: 3 }, next: 'Merge' });
  await cards.set('child', { headline: 'Three pages, all of them' });
  assert.deepEqual([(await card()).reviewId, (await card()).reviewDismissed], [first, true]);
  await send({ reviewId: first, dismissed: false });
  assert.equal((await card()).reviewDismissed, undefined);
  await send({ reviewId: first });
  // Asked anew: another review, which the late word for the old one does not touch.
  await cards.set('child', { state: 'working' });
  assert.deepEqual([(await card()).reviewId, (await card()).reviewDismissed], [undefined, undefined]);
  const second = (await cards.set('child', { state: 'waiting_review' })).reviewId!;
  assert.notEqual(second, first);
  await send({ reviewId: first });
  assert.equal((await card()).reviewDismissed, undefined);
  await send({ reviewId: second });
  assert.equal((await card()).reviewDismissed, true);
  // The next task ends in a review too, without a word in between: that is a new one.
  await cards.set('child', { state: 'waiting_review', headline: 'Another task' });
  const third = (await card()).reviewId!;
  assert.notEqual(third, second);
  assert.equal((await card()).reviewDismissed, undefined);
  // One that nobody has dismissed stays the same with a better headline, so a press on the way still counts.
  await cards.set('child', { state: 'waiting_review', headline: 'Another task, now with tests' });
  assert.equal((await card()).reviewId, third);
  await send({ reviewId: third, bridgeId: 'bridge', sessionId: 'child' });
  assert.equal((await card()).reviewDismissed, true);
  assert.equal((await controller.dismissReview('child', 'other', third, false)).ok, false);
  assert.equal((await card()).reviewDismissed, true);
  for (const wrong of [{ reviewId: '' }, { reviewId: 'x'.repeat(65) }, { reviewId: second, dismissed: 'yes' }, { reviewId: second, more: 1 }, { reviewId: second, bridgeId: 'other' }]) assert.equal((await send(wrong)).success, false);
});

test('a review from before reviews had an id is known by its time, and keeps that', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-old-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = '2026-01-01T00:00:00.000Z', store = new SessionStore(dir);
  await store.saveSession({ id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: at, updatedAt: at, card: { state: 'waiting_review', headline: 'Three pages', updatedAt: at } });
  const saved = (await store.loadSession('child'))!, wire = toDashboardWireSession(saved);
  assert.equal(wire.card?.reviewId, at);
  assert.equal(saved.card?.reviewId, undefined);
  const controller = new SessionController({ store, runner: { stop: () => false }, removeSession: async () => null, publishSessionUpdate: async () => {} });
  await controller.dismissReview('child', 'bridge', at, true);
  const cards = new CardStore({ loadSession: id => store.loadSession(id), saveSession: session => store.saveSession(session), now: Date.now });
  const card = await cards.set('child', { headline: 'Four pages' });
  assert.deepEqual([card.reviewId, card.reviewDismissed], [at, true]);
});

test('an agent that writes its card while the person puts the review away: neither is lost', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-both-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = '2026-01-01T00:00:00.000Z', store = new SessionStore(dir);
  await store.saveSession({ id: 'child', name: 'child', command: 'claude', status: 'running', bridgeId: 'bridge', createdAt: at, updatedAt: at, card: { state: 'waiting_review', headline: 'Old', updatedAt: at, reviewId: 'one' } });
  let last = Promise.resolve();
  const withSessionWrite = (_id: string, task: () => Promise<void>) => (last = last.then(task));
  let read = () => {}, go = () => {};
  const reading = new Promise<void>(resolve => { read = resolve; }), held = new Promise<void>(resolve => { go = resolve; });
  // The dismissal has read the session and is held there.
  const controller = new SessionController({ store: Object.assign(Object.create(store) as SessionStore, { loadSession: async (id: string) => { const session = await store.loadSession(id); read(); await held; return session; } }),
    withSessionWrite, runner: { stop: () => false }, removeSession: async () => null, publishSessionUpdate: async () => {} });
  // By the way the bridge makes it, so that the queue really arrives.
  const { cards } = createCoordination({ store, attention: { list: async () => ({ activity: { state: 'idle' }, openCount: 0 }) }, prStatus: async () => null, mail: { unreadCount: async () => 0 }, publishSession: () => {}, withSessionWrite, now: Date.now });
  const dismissed = controller.dismissReview('child', 'bridge', 'one', true);
  await reading;
  const written = cards.set('child', { headline: 'New' });
  go();
  await Promise.all([dismissed, written]);
  const { card } = (await store.loadSession('child'))!;
  assert.deepEqual([card?.headline, card?.reviewDismissed], ['New', true]);
});

test('a command run on the bridge does not see that the bridge runs in the background', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-exec-env-'));
  const before = { HOME: process.env.HOME, FTOWN_BACKGROUND_BRIDGE: process.env.FTOWN_BACKGROUND_BRIDGE };
  Object.assign(process.env, { HOME: home, FTOWN_BACKGROUND_BRIDGE: '1' });
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(home, { recursive: true, force: true });
  });
  const responses: CommandResponse[] = [];
  await createCommandHandler({ bridgeId: 'bridge', publishCommandResponse: async (response: CommandResponse) => { responses.push(response); } } as unknown as CommandRpcDeps)(
    { type: 'bridge_exec', requestId: 'exec', payload: { bridgeId: 'bridge', command: 'echo "$HOME [$FTOWN_BACKGROUND_BRIDGE]"' } } as unknown as Command);
  assert.equal((responses[0]?.data as { stdout: string } | undefined)?.stdout, `${home} []\n`);
});
