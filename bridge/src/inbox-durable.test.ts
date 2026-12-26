import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalApiServer } from './local-api-server.js';
import type { HookEvent } from './local-api-server.js';
import { SessionStore } from './session-store.js';
import { MailStore } from './mail-store.js';
import { MailDeliveryService, MAIL_NUDGE_DELAY_MS, MAIL_WAKE_TEXT, OPENCODE_MAIL_WAKE_TEXT, type MailDeliveryOptions, type MailTimerHandle } from './mail-delivery.js';
import { AttentionStore } from './attention-store.js';
import type { Session } from './types.js';
import type { ProcessRunner } from './claude-runner.js';
import type { CentrifugoClient } from './centrifugo-client.js';
import { createCommandHandler } from './command-rpc.js';
import type { Command, CommandResponse } from './types.js';
import type { BridgeSecurityService } from './security/bridge/security.js';
import type { VerifiedApplication } from './security/protocol.js';
import type { SessionController } from './session-controller.js';

interface FakeTimer extends MailTimerHandle { id: number; }
class FakeClock {
  private time: number;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  constructor(startTime = 1_000_000_000_000) { this.time = startTime; }
  now = (): number => this.time;
  setTimeout = (fn: () => void, ms: number): MailTimerHandle => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.time + ms, fn });
    const handle: FakeTimer = { id, unref: () => undefined };
    return handle;
  };
  clearTimeout = (handle: MailTimerHandle): void => {
    const id = (handle as FakeTimer).id;
    if (typeof id === 'number') this.timers.delete(id);
  };
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < nextAt) { nextAt = timer.at; nextId = id; }
      }
      if (nextId === null) break;
      const timer = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.time = timer.at;
      timer.fn();
      await Promise.resolve();
    }
    this.time = target;
  }
}

class FakeRunner extends EventEmitter {
  running = new Set<string>();
  isRunning(sessionId: string): boolean { return this.running.has(sessionId); }
  write(sessionId: string, data: string): boolean {
    if (!this.running.has(sessionId)) return false;
    this.emit('write', data);
    return true;
  }

}

async function hook(port: number, token: string, body: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/hook`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

const makeSession = (id: string, overrides: Partial<Session> = {}): Session => ({
  id, name: id, command: 'claude', status: 'running', bridgeId: 'machine-a',
  createdAt: '2026-10-26T00:00:00Z', updatedAt: '2026-10-26T00:00:00Z', shellType: 'cursor', ...overrides,
});

async function fixture(t: TestContext, nativeWake: MailDeliveryOptions['nativeWake'] = async () => ({ status: 'unsupported' })) {
  const home = mkdtempSync(join(tmpdir(), 'ftown-inbox-durable-'));
  const store = new SessionStore(join(home, 'data'));
  const session = makeSession('s1');
  await store.saveSession(session);
  const mailStore = new MailStore((id) => store.sessionDir(id));
  const clock = new FakeClock();
  const attention = new AttentionStore((id) => store.sessionDir(id), 500, undefined, {
    monotonicNow: clock.now,
    schedule: (fn, ms) => clock.setTimeout(fn, ms) as NodeJS.Timeout,
    cancel: clock.clearTimeout,
  });
  const runner = new FakeRunner();
  runner.running.add('s1');
  const mail = new MailDeliveryService({ now: clock.now, monotonicNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, nativeWake });
  const server = new LocalApiServer();
  (server as unknown as { mail: MailDeliveryService }).mail = mail;
  const token = 'inbox-durable-token';
  server.setAuthToken(token);
  server.setDependencies(store, runner as unknown as ProcessRunner, { publishSessionUpdate: async () => {} } as unknown as CentrifugoClient, 'user-a');
  server.setAttentionStore(attention);
  // Wire mailStore after dependencies so the replaced service sees it.
  (server as unknown as { setMailStore: (m: MailStore) => void }).setMailStore(mailStore);
  const events: HookEvent[] = [];
  server.on('event', (event: HookEvent) => { events.push(event); });
  const port = await server.start();
  t.after(async () => {
    attention.stopNotifications();
    mail.stop();
    server.getHttpServer()?.closeAllConnections();
    server.stop();
    // Native delivery can still be reading the inbox after its receipt is committed.
    // The store serializes reads and writes for the session. Drain them before removing its files.
    await mailStore.listAll(session.id, 1);
    rmSync(home, { recursive: true, force: true });
  });
  async function receiveNudge(): Promise<string> {
    const written = once(runner, 'write', { signal: AbortSignal.timeout(10_000) });
    await clock.advance(MAIL_NUDGE_DELAY_MS);
    const [line] = await written;
    assert.match(line, /^\[ftown msg from ftown-mail\]/);
    // Finish both composer submits now that the text has reached the PTY.
    await clock.advance(2_000);
    return line.trim();
  }
  return { home, store, mailStore, attention, clock, runner, mail, server, token, port, events, session, receiveNudge };
}

const askInput = { questions: [{ question: 'Pick one', header: 'Choice', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] };

async function openTwo(f: { attention: AttentionStore }) {
  const req = await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'Need you', message: 'Please review' });
  assert.ok(req);
  const q = await f.attention.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q1', tool_input: askInput });
  assert.ok(q);
  assert.equal((await f.attention.list('s1')).events.length, 2);
  return { req: req!, q: q! };
}

describe('mail nudge vs open attention (real handleHook + store)', () => {
  it('injected mail-nudge UserPromptSubmit resolves nothing and publishes injected:true', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    // Agent-to-agent mail is nudged: bridge types the pointer into the PTY.
    await f.mail.acceptMail(f.session, { body: 'hello from agent', from: 'agent-2', fromName: 'Agent 2' });
    const injectedLine = await f.receiveNudge();
    // The harness fires UserPromptSubmit with the submitted prompt text.
    const res = await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: injectedLine });
    assert.equal(res.status, 200);
    // Root cause: items must stay open.
    const page = await f.attention.list('s1');
    assert.equal(page.events.length, 2, `expected 2 open items, got ${page.events.length}: ${JSON.stringify(page.events.map((e) => [e.id, e.resolvedAt, e.resolution]))}`);
    const published = f.events.find((e) => e.eventName === 'UserPromptSubmit');
    assert.ok(published, 'hook event should be published');
    assert.equal(published.data.injected, true, 'published hook event should carry injected:true');
  });

  it('a promptless UserPromptSubmit following a PTY mail nudge leaves attention open', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    await f.mail.acceptMail(f.session, { body: 'hi', from: 'agent-2' });
    await f.receiveNudge();
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2);
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
  });

  it('human UserPromptSubmit resolves only non-explicit items; explicit stays open', async (t) => {
    const f = await fixture(t);
    const { req } = await openTwo(f);
    await f.attention.record('s1', 'Notification', { notification_type: 'permission_prompt', message: 'Approve?' });
    assert.equal((await f.attention.list('s1')).events.length, 3);
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: 'human typed' });
    const page = await f.attention.list('s1');
    assert.equal(page.events.length, 2, `expected explicit items to remain, got ${page.events.length}`);
    assert.deepEqual(page.events.map((e) => e.id).sort(), [req.id, page.events.find((e) => e.type === 'ask_user')!.id].sort());
    const resolved = await f.attention.list('s1', { includeResolved: true });
    assert.equal(resolved.events.filter((e) => e.resolvedAt && e.resolution === 'user_prompt').length, 1);
    assert.equal(resolved.events.find((e) => e.id === req.id)?.resolution, undefined, 'agent_needs_input must stay open');
  });

  it('the end of one background agent leaves the question of another one open', async (t) => {
    const f = await fixture(t);
    const send = (hook_event_name: string, data: Record<string, unknown>) =>
      hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name, ...data });
    const call = (event: string, id: string, agent_id: string) => send(event, { tool_name: 'Bash', tool_use_id: id, agent_id });
    const last = () => f.events.at(-1)!.data;
    const open = async () => (await f.attention.list('s1')).events.length;
    // As recorded from Claude Code 2.1.358: y asks, then x finishes and Claude starts a turn by itself.
    await call('PreToolUse', 'call-x', 'x');
    await call('PreToolUse', 'call-y', 'y');
    await send('Stop', { background_tasks: [{ id: 'x', type: 'subagent', status: 'running' }, { id: 'y', type: 'subagent', status: 'running' }] });
    await send('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    await call('PostToolUse', 'call-x', 'x');
    assert.equal(last().questionsSettled, false);
    await send('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>' });
    assert.equal(await open(), 1);
    assert.equal(last().injected, true, 'the dashboard keeps it as well');
    await send('Stop', { background_tasks: [{ id: 'y', type: 'subagent', status: 'running' }], questionsSettled: true });
    assert.equal(await open(), 1);
    assert.equal(last().questionsSettled, undefined, 'only the bridge says so');
    await call('PostToolUse', 'call-y', 'y');
    assert.equal(await open(), 0);
    assert.equal(last().questionsSettled, true);
  });

  it('the bridge says that a question is still open only when another agent may wait for the answer', async (t) => {
    const f = await fixture(t);
    let turn = 'one';
    const send = async (hook_event_name: string, data: Record<string, unknown> = {}) => {
      await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name, prompt_id: turn, ...data });
      return f.events.at(-1)!;
    };
    const tool = async (event: string, id: string, extra = {}) => (await send(event, { tool_name: 'Bash', tool_use_id: id, ...extra })).data.questionsSettled;
    const asks = () => send('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    const open = async () => (await f.attention.list('s1')).events.length;

    await tool('PreToolUse', 'fails');
    await asks();
    const failed = await send('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 'fails', error: 'exit 1' });
    assert.equal(failed.eventName, 'PostToolUse', 'viewers know the event as the end of a tool');
    assert.equal(failed.data.questionsSettled, true);

    // Claude reports nothing after a call that a rule refuses. The entry stays, but nothing keeps the notice on the dashboard.
    await tool('PreToolUse', 'refused by a rule');
    await tool('PreToolUse', 'approved');
    await asks();
    assert.equal(await tool('PostToolUse', 'approved'), undefined);
    assert.equal(await open(), 1);
    // Nor after Esc. A new turn has none of the calls of the one before.
    turn = 'two';
    await send('UserPromptSubmit', { prompt: 'go on' });
    await tool('PreToolUse', 'approved in two');
    await asks();
    assert.equal(await tool('PostToolUse', 'approved in two'), true);

    // The call that runs an agent goes on as long as the agent, and is not what waits.
    await tool('PreToolUse', 'runs x', { tool_name: 'Agent' });
    await tool('PreToolUse', 'of x', { agent_id: 'x' });
    await asks();
    assert.equal(await tool('PostToolUse', 'of x', { agent_id: 'x' }), undefined);
    assert.equal(await tool('PostToolUse', 'runs x', { tool_name: 'Agent' }), true);

    // The main conversation waits while an agent works, and the other way round.
    await tool('PreToolUse', 'main');
    await tool('PreToolUse', 'of y', { agent_id: 'y' });
    await asks();
    assert.equal(await tool('PostToolUse', 'of y', { agent_id: 'y' }), false);
    assert.equal(await tool('PostToolUse', 'main'), true);

    // The call of a new agent can come before the end of a turn whose list does not have the agent yet.
    const agents = (...ids: string[]) => ({ background_tasks: ids.map(id => ({ id, type: 'subagent', status: 'running' })) });
    await tool('PreToolUse', 'of z', { agent_id: 'z' });
    await tool('PreToolUse', 'of y, long', { agent_id: 'y' });
    await send('Stop', agents('y'));
    await asks();
    assert.equal(await tool('PostToolUse', 'of y, long', { agent_id: 'y' }), false, 'z may wait');
    await send('UserPromptSubmit', { prompt: 'yes' });

    // z was refused and is gone: a later list no longer names it.
    await send('Stop', agents('y', 'z'));
    await tool('PreToolUse', 'of y again', { agent_id: 'y' });
    await send('Stop', agents('y'));
    await asks();
    assert.equal(await tool('PostToolUse', 'of y again', { agent_id: 'y' }), true);
  });

  // Recorded from Claude Code 2.1.358: neither a call refused by a rule nor one that Esc ends reports an end.
  const pre = (turn: string, id: string) => ['PreToolUse', turn, { tool_name: 'Bash', tool_use_id: id }] as const;
  const post = (turn: string, id: string) => ['PostToolUse', turn, { tool_name: 'Bash', tool_use_id: id }] as const;
  const says = (turn: string, prompt: string) => ['UserPromptSubmit', turn, { prompt }] as const;
  const needs = (turn: string) => ['Notification', turn, { message: 'Claude needs your permission', notification_type: 'permission_prompt' }] as const;
  const stops = (turn: string) => ['Stop', turn, { stop_hook_active: false, background_tasks: [], session_crons: [] }] as const;
  for (const { name, hooks, approved, answer, inbox } of [
    { name: 'a call refused by a rule', approved: 'toolu_ask', answer: undefined, inbox: 1,
      hooks: [says('b8b3', 'GO-DENY'), pre('b8b3', 'toolu_deny'), pre('b8b3', 'toolu_ask'), needs('b8b3'), post('b8b3', 'toolu_ask'), pre('b8b3', 'toolu_l1'), post('b8b3', 'toolu_l1'), stops('b8b3')] },
    { name: 'Esc on a question', approved: 'toolu_n', answer: true, inbox: 0,
      hooks: [says('1493', 'GO-ESC'), pre('1493', 'toolu_esc'), needs('1493'), says('02fd', 'GO-NEXT'), pre('02fd', 'toolu_n'), needs('02fd'), post('02fd', 'toolu_n'), pre('02fd', 'toolu_n2'), post('02fd', 'toolu_n2'), stops('02fd')] },
  ]) it(`after ${name} the dashboard is not told that the next, approved question still waits`, async (t) => {
    const f = await fixture(t);
    const open = async () => (await f.attention.list('s1')).events.length;
    for (const [hook_event_name, prompt_id, data] of hooks) {
      await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name, prompt_id, ...data });
      const said = f.events.at(-1)!.data.questionsSettled;
      assert.notEqual(said, false);
      if (hook_event_name === 'PostToolUse' && data.tool_use_id === approved) { assert.equal(said, answer); assert.equal(await open(), inbox); }
    }
    assert.equal(await open(), 0);
  });

  it('preview-conversation mail and child-idle style mail nudge as injected (resolve nothing)', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    // Preview-conversation path: LocalApiServer.enqueuePreviewChat -> acceptMail -> nudge.
    await f.server.enqueuePreviewChat(f.session, 'preview hello');
    const line = await f.receiveNudge();
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: line });
    assert.equal((await f.attention.list('s1')).events.length, 2, 'preview mail injected prompt must not resolve');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    // Child-idle style: same durable path with a threadId; behavior identical.
    const f2 = await fixture(t);
    await openTwo(f2);
    await f2.mail.acceptMail(f2.session, { body: 'Child session c has been idle for 120 seconds.', from: 'child-1', fromName: 'Child', threadId: 'cycle-1' });
    const line2 = await f2.receiveNudge();
    await hook(f2.port, f2.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: line2 });
    assert.equal((await f2.attention.list('s1')).events.length, 2, 'child-idle injected prompt must not resolve');
  });

  it('attention-status waiter survives an injected prompt', async (t) => {
    const f = await fixture(t);
    const { q } = await openTwo(f);
    await f.mail.acceptMail(f.session, { body: 'hi', from: 'agent-2' });
    const line = await f.receiveNudge();
    const poll = f.attention.waitForItem('s1', q.id, 200);
    await t.waitFor(() => assert.ok(f.attention.hasLiveWaiter(q.id)), { timeout: 10_000 });
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: line });
    assert.ok(f.attention.hasLiveWaiter(q.id));
    await f.clock.advance(200);
    const item = await poll;
    assert.equal(item.resolvedAt, undefined, 'waiter must survive injected prompt');
    assert.equal(f.attention.hasLiveWaiter(q.id), false, 'the poll finished at its deadline');
  });
});

function replyHandler(f: { session: Session; attention: AttentionStore }, enqueue: NonNullable<import('./command-rpc.js').CommandRpcDeps['enqueueSessionMessage']>) {
  const responses: CommandResponse[] = [];
  const publishes: string[] = [];
  const security = { revalidate: async () => {}, policy: { revalidate: async () => {} } } as unknown as BridgeSecurityService;
  const verified = { principal: {} } as VerifiedApplication;
  const sessionController = { get: async (id: string) => (id === f.session.id ? f.session : null) } as unknown as SessionController;
  const handler = createCommandHandler({
    bridgeId: 'machine-a', security, sessionController, enqueueSessionMessage: enqueue,
    attentionStore: f.attention, publishAttentionChanged: (sessionId: string) => { publishes.push(sessionId); }, publishCommandResponse: async (response: CommandResponse) => { responses.push(response); },
  });
  return { handler, verified, responses, publishes };
}

describe('inbox reply resolves exactly its item', () => {
  it('reply with eventId resolves that item with replied and leaves a second open item', async (t) => {
    const f = await fixture(t);
    const first = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'One', message: 'First' }))!;
    const second = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'Two', message: 'Second' }))!;
    assert.equal((await f.attention.list('s1')).events.length, 2);
    const { handler, verified, responses, publishes } = replyHandler(f, async (session, message) => ({ ok: true, id: 'mail-1' }));
    const command: Command = { type: 'send_message', requestId: 'r1', payload: { bridgeId: 'machine-a', sessionId: 's1', message: 'my reply', eventId: first.id } } as Command;
    await handler(command, verified);
    assert.equal(responses.at(-1)?.success, true);
    assert.deepEqual(publishes, ['s1'], 'replied must publish the attention-changed signal');
    const open = await f.attention.list('s1');
    assert.equal(open.events.length, 1);
    assert.equal(open.events[0].id, second.id, 'second item must remain');
    const all = await f.attention.list('s1', { includeResolved: true });
    assert.equal(all.events.find((e) => e.id === first.id)?.resolution, 'replied');
  });

  it('a notice of a block stays open while its reply is on its way, also when that reply fails', async (t) => {
    const f = await fixture(t);
    const notice = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'Session blocked', message: 'Session blocked' }, { blockNotice: true }))!;
    let ok = false;
    // The queued reply wakes the session, and its turn ends well before the reply is recorded.
    const { handler, verified } = replyHandler(f, async () => { await f.attention.closeBlockNotices('s1'); return ok ? { ok: true, id: 'mail-1' } : { ok: false, error: 'unknown' }; });
    const command: Command = { type: 'send_message', requestId: 'r1', payload: { bridgeId: 'machine-a', sessionId: 's1', message: 'my reply', eventId: notice.id } } as Command;
    await handler(command, verified);
    assert.equal((await f.attention.readItem('s1', notice.id)).resolvedAt, undefined, 'the person can send it again');
    ok = true;
    await handler(command, verified);
    assert.equal((await f.attention.readItem('s1', notice.id)).resolution, 'replied');
  });

  it('replays a browser reply receipt across concurrent requests, inbox compaction and owner restart', async (t) => {
    const f = await fixture(t);
    const { req, q } = await openTwo(f);
    const accepted: string[] = [];
    f.mail.setEventSink({ onAccepted: message => { accepted.push(message.id); } });
    const { handler, verified, responses } = replyHandler(f, (...args) => f.server.enqueueSessionMessage(...args));
    const replyId = '83d79736-a9b2-4e9e-88c6-2cebebbb3640';
    const payload = { bridgeId: 'machine-a', sessionId: 's1', replyId, eventId: req.id, message: 'f' };
    const send = (fields = payload) => handler({ type: 'send_message', requestId: crypto.randomUUID(), payload: fields }, verified);

    await Promise.all([send(), send()]);
    assert.equal(responses[0]?.success, true, JSON.stringify(responses[0]));
    const receipt = responses[0].data as { messageId: string; replyId: string };
    assert.equal(receipt.replyId, replyId);
    assert.deepEqual(responses[1]?.data, receipt);
    assert.deepEqual(accepted, [receipt.messageId]);
    assert.deepEqual((await f.mailStore.listUndelivered('s1')).map(m => m.body), ['f']);

    await f.mailStore.markDelivered('s1', [receipt.messageId], 'cli');
    // Force the delivered reply past the inbox retention limit.
    const more = Array.from({ length: 500 }, (_, i) => JSON.stringify({ id: 'other-' + i, body: 'pending' }));
    await appendFile(join(f.store.sessionDir('s1'), 'inbox.jsonl'), more.join('\n') + '\n');
    await f.mailStore.markNudged('s1', ['other-0']);
    f.server.setMailStore(new MailStore(id => f.store.sessionDir(id)));
    assert.equal((await f.mailStore.listAll('s1', 0)).length, 500);
    f.session.status = 'completed';
    await send();
    assert.deepEqual(responses.at(-1)?.data, receipt);
    for (const other of [{ ...payload, message: 'edited' }, { ...payload, eventId: q.id }]) {
      await send(other);
      assert.deepEqual(responses.at(-1)?.data, { code: 'reply_conflict' });
    }
    await send({ ...payload, replyId: crypto.randomUUID() });
    assert.deepEqual(responses.at(-1)?.data, { code: 'session_unavailable' });
    assert.deepEqual(accepted, [receipt.messageId]);
    assert.deepEqual((await f.attention.list('s1')).events.map(e => e.id), [q.id]);
  });

  it('dismiss (resolve_session_attention) publishes the attention-changed signal', async (t) => {
    const f = await fixture(t);
    const first = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'One', message: 'First' }))!;
    const { handler, verified, responses, publishes } = replyHandler(f, async (session, message) => ({ ok: true, id: 'mail-1' }));
    const command: Command = { type: 'resolve_session_attention', requestId: 'r3', payload: { bridgeId: 'machine-a', sessionId: 's1', eventId: first.id } } as Command;
    await handler(command, verified);
    assert.equal(responses.at(-1)?.success, true);
    assert.deepEqual(publishes, ['s1'], 'dismiss must publish the attention-changed signal');
  });

  it('index wiring shape emits AttentionSnapshot for reply/dismiss', async (t) => {
    const f = await fixture(t);
    const emitted: Array<{ sessionId: string; eventName: string; data: unknown }> = [];
    f.server.on('event', (event: HookEvent) => { emitted.push({ sessionId: event.sessionId, eventName: event.eventName, data: event.data }); });
    const first = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'One', message: 'First' }))!;
    // Mirror of bridge/src/index.ts publishAttentionChanged wiring.
    const handler = createCommandHandler({
      bridgeId: 'machine-a', security: { revalidate: async () => {}, policy: { revalidate: async () => {} } } as unknown as BridgeSecurityService,
      sessionController: { get: async (id: string) => (id === f.session.id ? f.session : null) } as unknown as SessionController,
      enqueueSessionMessage: async () => ({ ok: true, id: 'mail-1' }),
      attentionStore: f.attention,
      publishAttentionChanged: (sessionId) => { f.server.emit('event', { sessionId, eventName: 'AttentionSnapshot', data: {} }); },
      publishCommandResponse: async () => {}, 
    });
    const verified = { principal: {} } as VerifiedApplication;
    await handler({ type: 'send_message', requestId: 'r4', payload: { bridgeId: 'machine-a', sessionId: 's1', message: 'hi', eventId: first.id } } as Command, verified);
    assert.deepEqual(emitted, [{ sessionId: 's1', eventName: 'AttentionSnapshot', data: {} }], 'reply must emit AttentionSnapshot');
    emitted.length = 0;
    const second = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'Two', message: 'Second' }))!;
    await handler({ type: 'resolve_session_attention', requestId: 'r5', payload: { bridgeId: 'machine-a', sessionId: 's1', eventId: second.id } } as Command, verified);
    assert.deepEqual(emitted, [{ sessionId: 's1', eventName: 'AttentionSnapshot', data: {} }], 'dismiss must emit AttentionSnapshot');
  });

  it('reply whose mail is rejected resolves nothing', async (t) => {
    const f = await fixture(t);
    const first = (await f.attention.record('s1', 'Notification', { notification_type: 'agent_needs_input', title: 'One', message: 'First' }))!;
    const { handler, verified, responses, publishes } = replyHandler(f, async () => ({ ok: false, error: 'Mail store not ready' }));
    const command: Command = { type: 'send_message', requestId: 'r2', payload: { bridgeId: 'machine-a', sessionId: 's1', message: 'my reply', eventId: first.id } } as Command;
    await handler(command, verified);
    assert.equal(responses.at(-1)?.success, false);
    assert.deepEqual(publishes, [], 'rejected mail must not publish');
    assert.equal((await f.attention.list('s1')).events.length, 1, 'rejected mail must not resolve');
  });
});

describe('injected prefix sources (plugin self-submits)', () => {
  const cases: Array<[string, string]> = [
    ['pty nudge', '[ftown msg from ftown-mail] You have new ftown mail from bob — run `ftown harness mail read` to read it.'],
    ['codex native wake', '[ftown mail] id="m1" from="bob" type="message"\n\nBody text'],
    ['muse native wake', MAIL_WAKE_TEXT],
    ['claude-mod WAKE', MAIL_WAKE_TEXT],
    ['opencode effective wake', OPENCODE_MAIL_WAKE_TEXT],
    ['pi deliverMail', '[ftown mail]\n[2026-01-01T00:00:00Z] bob (message): hello'],
  ];
  for (const [name, prompt] of cases) {
    it(`${name} is injected and resolves nothing`, async (t) => {
      const f = await fixture(t);
      await openTwo(f);
      assert.equal(f.mail.isInjectedPrompt('s1', { prompt }), true, `${name} prefix`);
      await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt });
      assert.equal((await f.attention.list('s1')).events.length, 2, `${name} must resolve nothing`);
      assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    });
  }

  it('codex native wake generation is captured as injected', async (t) => {
    const captured: string[] = [];
    const f = await fixture(t, async (_session, text) => { captured.push(text); return { status: 'accepted' }; });
    await openTwo(f);
    const nativeId = '12345678-1234-4234-8234-123456789abc';
    await f.store.saveSession(makeSession('s1', { shellType: 'codex', codexSessionId: nativeId }));
    await f.mail.acceptMail(makeSession('s1', { shellType: 'codex', codexSessionId: nativeId }), { body: 'codex body', from: 'agent-2' });
    await f.clock.advance(MAIL_NUDGE_DELAY_MS);
    await t.waitFor(async () => assert.ok((await f.mailStore.listAll('s1', 1))[0]?.nudgedAt), { timeout: 10_000 });
    assert.equal(captured.length, 1, `expected one codex wake, got ${captured.length}`);
    assert.ok(captured[0].startsWith('[ftown mail]'), `codex wake: ${captured[0].slice(0, 60)}`);
    assert.equal(f.mail.isInjectedPrompt('s1', { prompt: captured[0] }), true);
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: captured[0] });
    assert.equal((await f.attention.list('s1')).events.length, 2);
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
  });

  it('a human prompt merely containing a marker mid-text stays human', async (t) => {
    const f = await fixture(t);
    const { req } = await openTwo(f);
    const perm = (await f.attention.record('s1', 'Notification', { notification_type: 'permission_prompt', message: 'Approve?' }))!;
    const midMarkers = [
      'please check [ftown msg from ftown-mail] this for me',
      'here is the wake: FTown mail may be available. If this prompt',
      'saw [ftown mail] in the log, what next?',
    ];
    for (const prompt of midMarkers) {
      assert.equal(f.mail.isInjectedPrompt('s1', { prompt }), false, prompt);
    }
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: midMarkers[0] });
    const page = await f.attention.list('s1');
    assert.equal(page.events.length, 2, 'mid-text marker must stay human (resolves only non-explicit)');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, undefined);
    const all = await f.attention.list('s1', { includeResolved: true });
    assert.equal(all.events.find((e) => e.id === perm.id)?.resolution, 'user_prompt');
    assert.equal(all.events.find((e) => e.id === req.id)?.resolution, undefined);
  });

  it('opencode bridge-side handoff applies the no-prompt 15s rule', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    await f.mail.notePluginHandoff('s1');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2, 'no-prompt within 15s of handoff must not resolve');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    // The first prompt consumed the prior handoff. Age a fresh, unconsumed one.
    await f.mail.notePluginHandoff('s1');
    await f.clock.advance(16_000);
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2, 'no-prompt 16s after handoff is human and leaves explicit open');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, undefined);
  });

  it('injected prompt resolves no non-explicit item either', async (t) => {
    const f = await fixture(t);
    const perm = (await f.attention.record('s1', 'Notification', { notification_type: 'permission_prompt', message: 'Approve?' }))!;
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: '[ftown msg from ftown-mail] hi' });
    assert.equal((await f.attention.list('s1')).events.length, 1, 'injected prompt must leave even non-explicit items open');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    const all = await f.attention.list('s1', { includeResolved: true });
    assert.equal(all.events.find((e) => e.id === perm.id)?.resolution, undefined);
  });

  it('mid-injection (before injectPtyLine resolves) is injected', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    const pending = f.mail.injectPtyLine(f.session, 'ftown-mail', 'You have new ftown mail from bob — run `ftown harness mail read` to read it.');
    // Hook arrives before the settle delays finish (inject not yet resolved).
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2, 'mid-injection no-prompt hook must not resolve');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    await f.clock.advance(2_000);
    assert.equal(await pending, true);
  });

  it('mid native-wake (before nativeWake resolves) is injected', { timeout: 15_000 }, async (t) => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<{ status: 'accepted' }>();
    const f = await fixture(t, async () => { entered.resolve(); return gate.promise; });
    await openTwo(f);
    const nativeId = '12345678-1234-4234-8234-123456789abc';
    await f.store.saveSession(makeSession('s1', { shellType: 'codex', codexSessionId: nativeId }));
    await f.mail.acceptMail(makeSession('s1', { shellType: 'codex', codexSessionId: nativeId }), { body: 'codex body', from: 'agent-2' });
    await f.clock.advance(MAIL_NUDGE_DELAY_MS);
    await entered.promise;
    // Hook arrives before nativeWake resolves.
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2, 'mid-wake no-prompt hook must not resolve');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    gate.resolve({ status: 'accepted' });
    await t.waitFor(async () => assert.ok((await f.mailStore.listAll('s1', 1))[0]?.nudgedAt), { timeout: 10_000 });
  });

  it('no-prompt 15s rule is one-shot; text rule is not consumed', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    await f.mail.notePluginHandoff('s1');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
    await f.clock.advance(2_000);
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2, 'second no-prompt hook 2s later is human (explicit stays)');
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, undefined);
    // Text rule not consumed: two prefixed prompts are both injected.
    const f2 = await fixture(t);
    await openTwo(f2);
    for (let i = 0; i < 2; i++) {
      await hook(f2.port, f2.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit', prompt: '[ftown mail] id="x" from="b" type="message"' });
      assert.equal(f2.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
      await f2.clock.advance(1_000);
    }
    assert.equal((await f2.attention.list('s1')).events.length, 2);
  });

  it('SessionEnd deletes the injection record', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    await f.mail.notePluginHandoff('s1');
    assert.ok(f.mail.lastPromptInjection('s1'), 'record exists');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'SessionEnd' });
    assert.equal(f.mail.lastPromptInjection('s1'), undefined, 'SessionEnd must delete the record');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, undefined);
  });

  it('record, Stop, no-text UserPromptSubmit stays injected', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    await f.mail.notePluginHandoff('s1');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'Stop' });
    assert.ok(f.mail.lastPromptInjection('s1'), 'Stop must keep the record');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2);
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
  });

  it('FtownWakeSubmitted records without forwarding or attention', async (t) => {
    const f = await fixture(t);
    await openTwo(f);
    const before = (await f.attention.list('s1')).events.length;
    const res = await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'FtownWakeSubmitted' });
    assert.equal(res.status, 200);
    assert.equal(f.events.some((e) => e.eventName === 'FtownWakeSubmitted'), false, 'must not forward to the dashboard');
    assert.equal((await f.attention.list('s1')).events.length, before, 'must not record attention');
    assert.ok(f.mail.lastPromptInjection('s1'), 'must record the injection');
    await hook(f.port, f.token, { ftown_session_id: 's1', ftown_session_source: 'env', hook_event_name: 'UserPromptSubmit' });
    assert.equal((await f.attention.list('s1')).events.length, 2);
    assert.equal(f.events.filter((e) => e.eventName === 'UserPromptSubmit').at(-1)?.data.injected, true);
  });
});
