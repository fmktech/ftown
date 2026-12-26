import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT_BUSY_STALE_MS,
  HOOKED_BUSY_STALE_MS,
  NATIVE_WAKE_LEASE_MS,
  MAIL_NUDGE_BUSY_RECHECK_MS,
  MAIL_NUDGE_DELAY_HOOKED_MS,
  MAIL_NUDGE_DELAY_MS,
  MAIL_WAKE_TEXT,
  MAX_WAKE_ATTEMPTS,
  NON_WAKING_MAIL_TYPES,
  parseNativeWakeRegistration,
  NativeWakeRegistrationError,
  MailDeliveryService,
  MAX_INBOX_RESPONSE_BYTES,
  MAX_MAIL_BODY_LENGTH,
  MAIL_CONTINUATION_TTL_MS,
  type MailDeliveryMailStore,
  type MailDeliveryRunner,
  type MailDeliverySessionStore,
  type MailTimerHandle,
} from './mail-delivery.js';
import type { MailMessage, Session } from './types.js';
import type { NativeMailWaker } from './native-mail.js';

// ---------------------------------------------------------------------------
// Fakes: a controllable clock plus in-memory store/mail/runner doubles, so the
// nudge/long-poll timing logic runs deterministically with no real timers.
// ---------------------------------------------------------------------------

/** Let promise chains kicked off by a timer callback settle. */
async function flushAsync(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface FakeTimer extends MailTimerHandle {
  id: number;
}

class FakeClock {
  private time: number;
  private wallOffset = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();

  constructor(startTime = 1_000_000_000_000) {
    this.time = startTime;
  }

  now = (): number => this.time + this.wallOffset;
  monotonicNow = (): number => this.time;
  jumpWall(ms: number): void { this.wallOffset += ms; }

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

  /** Advance fake time, firing due timers in order (including ones they schedule). */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const timer = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.time = timer.at;
      timer.fn();
      await flushAsync();
    }
    this.time = target;
    await flushAsync();
  }
}

class FakeMailStore implements MailDeliveryMailStore {
  messages: MailMessage[] = [];

  async append(msg: MailMessage): Promise<void> {
    if (msg.idempotencyKey && this.messages.some((existing) => existing.to === msg.to && existing.idempotencyKey === msg.idempotencyKey)) return;
    this.messages.push(msg);
  }

  async listUndelivered(sessionId: string): Promise<MailMessage[]> {
    return this.messages.filter((m) => m.to === sessionId && !m.deliveredAt);
  }

  async listUnnudgedWaking(sessionId: string): Promise<MailMessage[]> {
    const undelivered = await this.listUndelivered(sessionId);
    return undelivered.filter((m) => !m.nudgedAt && !NON_WAKING_MAIL_TYPES.has(m.type));
  }

  async unreadCount(sessionId: string): Promise<number> {
    return (await this.listUndelivered(sessionId)).length;
  }

  async listAll(sessionId: string, limit: number): Promise<MailMessage[]> {
    const all = this.messages.filter((m) => m.to === sessionId);
    return limit > 0 ? all.slice(-limit) : all;
  }

  async markDelivered(
    sessionId: string,
    ids: string[],
    via: NonNullable<MailMessage['deliveredVia']>,
  ): Promise<MailMessage[]> {
    const wanted = new Set(ids);
    const marked: MailMessage[] = [];
    for (const msg of this.messages) {
      if (msg.to === sessionId && wanted.has(msg.id) && !msg.deliveredAt) {
        msg.deliveredAt = new Date().toISOString();
        msg.deliveredVia = via;
        marked.push(msg);
      }
    }
    return marked;
  }

  async markNudged(sessionId: string, ids: string[], token = new Date().toISOString()): Promise<MailMessage[]> {
    const wanted = new Set(ids);
    const marked: MailMessage[] = [];
    for (const msg of this.messages) {
      if (msg.to === sessionId && wanted.has(msg.id) && !msg.nudgedAt) {
        msg.nudgedAt = token;
        marked.push(msg);
      }
    }
    return marked;
  }

  async unmarkNudged(sessionId: string, ids: string[], token: string): Promise<MailMessage[]> {
    const wanted = new Set(ids);
    const unmarked: MailMessage[] = [];
    for (const msg of this.messages) {
      if (msg.to === sessionId && wanted.has(msg.id) && msg.nudgedAt === token) {
        delete msg.nudgedAt;
        unmarked.push(msg);
      }
    }
    return unmarked;
  }
}

class FakeRunner implements MailDeliveryRunner {
  running = new Set<string>();
  writes: Array<{ sessionId: string; data: string }> = [];

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  write(sessionId: string, data: string): boolean {
    if (!this.running.has(sessionId)) return false;
    this.writes.push({ sessionId, data });
    return true;
  }

  nudgeLines(): string[] {
    return this.writes.filter((w) => w.data.includes('new mail (') || w.data.includes('You have new ftown mail') || w.data.includes(MAIL_WAKE_TEXT)).map((w) => w.data);
  }
}

class FakeSessionStore implements MailDeliverySessionStore {
  sessions = new Map<string, Session>();

  add(session: Session): void {
    this.sessions.set(session.id, session);
  }

  async loadSession(sessionId: string): Promise<Session | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async listSessions(): Promise<Session[]> {
    return [...this.sessions.values()];
  }
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    command: 'claude',
    status: 'running',
    bridgeId: 'bridge-1',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function setup(startTime?: number, nativeWake?: NativeMailWaker) {
  const clock = new FakeClock(startTime);
  const store = new FakeSessionStore();
  const mailStore = new FakeMailStore();
  const runner = new FakeRunner();
  const service = new MailDeliveryService({
    store,
    mailStore,
    runner,
    now: clock.now,
    monotonicNow: clock.monotonicNow,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    nativeWake: nativeWake ?? (async () => ({ status: 'unsupported' })),
  });
  return { clock, store, mailStore, runner, service };
}

describe('MailDeliveryService explicit acknowledgment', () => {
  it('marks only selected unread IDs with CLI delivery and serializes repeated acknowledgments', async () => {
    const { service, mailStore } = setup();
    await mailStore.append({ id: 'selected', ts: '', from: 'parent', to: 'recipient', type: 'task', body: 'selected task' });
    await mailStore.append({ id: 'unselected', ts: '', from: 'parent', to: 'recipient', type: 'task', body: 'still unread' });
    await mailStore.append({ id: 'foreign', ts: '', from: 'parent', to: 'other', type: 'task', body: 'other inbox' });
    const results = await Promise.all([
      service.acknowledgeMail('recipient', ['selected', 'foreign', 'unknown']),
      service.acknowledgeMail('recipient', ['selected']),
    ]);
    assert.deepEqual(results.flat().map(message => message.id), ['selected']);
    assert.equal(mailStore.messages[0].deliveredVia, 'cli');
    assert.deepEqual((await mailStore.listUndelivered('recipient')).map(message => message.id), ['unselected']);
    assert.equal((await mailStore.listUndelivered('other')).length, 1);
    service.stop();
  });
});

describe('MailDeliveryService bounded peek pages', () => {
  const message = (id: string, body = id): MailMessage => ({ id, ts: '', from: 'parent', to: 'recipient', type: 'fyi', body });

  it('honors limit in oldest-first order and advances unread pages only after acknowledgment', async () => {
    const { service, mailStore } = setup();
    for (const id of ['first', 'second', 'third']) await mailStore.append(message(id));
    const query = { peek: true, wait: 0, all: false, limit: 1 };
    const first = await service.readMail(makeSession('recipient'), query);
    assert.equal(first.kind, 'immediate');
    if (first.kind !== 'immediate') return;
    assert.deepEqual(first.messages.map(entry => entry.id), ['first']); assert.equal(first.moreAvailable, true);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 3);
    await service.acknowledgeMail('recipient', ['first']);
    const second = await service.readMail(makeSession('recipient'), query);
    assert.equal(second.kind, 'immediate');
    if (second.kind === 'immediate') assert.deepEqual(second.messages.map(entry => entry.id), ['second']);
    service.stop();
  });

  it('keeps delivered history traversable with stable oldest-first offsets', async () => {
    const { service, mailStore } = setup();
    for (const id of ['first', 'second', 'third']) await mailStore.append(message(id));
    await service.acknowledgeMail('recipient', ['first']);
    const page = await service.readMail(makeSession('recipient'), { peek: true, wait: 0, all: true, limit: 1 });
    assert.equal(page.kind, 'immediate');
    if (page.kind !== 'immediate') return;
    assert.deepEqual(page.messages.map(entry => entry.id), ['first']); assert.equal(page.nextOffset, 1);
    const next = await service.readMail(makeSession('recipient'), { peek: true, wait: 0, all: true, limit: 1, offset: page.nextOffset! });
    assert.equal(next.kind, 'immediate');
    if (next.kind === 'immediate') { assert.deepEqual(next.messages.map(entry => entry.id), ['second']); assert.equal(next.nextOffset, 2); }
    service.stop();
  });

  it('pages maximum-size accepted UTF-8 bodies below the encrypted response budget without dropping unread mail', async () => {
    const { service, mailStore } = setup();
    for (const id of ['first', 'second']) await mailStore.append(message(id, '中'.repeat(MAX_MAIL_BODY_LENGTH)));
    const page = await service.readMail(makeSession('recipient'), { peek: true, wait: 0, all: false, limit: 50 });
    assert.equal(page.kind, 'immediate');
    if (page.kind !== 'immediate') return;
    assert.deepEqual(page.messages, []); assert.equal(page.moreAvailable, false);
    assert.deepEqual(page.oversizedMessages?.map(entry => entry.id), ['first', 'second']);
    const { kind: _kind, ...response } = page;
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < MAX_INBOX_RESPONSE_BYTES);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 2);
    await assert.rejects(service.acknowledgeMail('recipient', ['first']), /completion token/);
    service.stop();
  });

  it('reports an individually oversized accepted message without returning a truncated body or acknowledging it', async () => {
    const { service, mailStore } = setup();
    const accepted = await service.acceptMail(makeSession('recipient'), { body: '\0'.repeat(MAX_MAIL_BODY_LENGTH), type: 'fyi' });
    assert.equal(accepted.ok, true);
    await mailStore.append(message('readable', 'normal task'));
    const page = await service.readMail(makeSession('recipient'), { peek: true, wait: 0, all: false, limit: 50 });
    assert.equal(page.kind, 'immediate');
    if (page.kind !== 'immediate') return;
    assert.deepEqual(page.messages.map(entry => entry.id), ['readable']);
    assert.equal(page.oversizedMessages?.[0].id, accepted.ok ? accepted.id : '');
    assert.ok(page.oversizedMessages![0].serializedBytes > MAX_INBOX_RESPONSE_BYTES);
    assert.equal(page.moreAvailable, false);
    const { kind: _kind, ...response } = page;
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < MAX_INBOX_RESPONSE_BYTES);
    await service.acknowledgeMail('recipient', ['readable']);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 1);
    service.stop();
  });
});

describe('MailDeliveryService opaque mail continuations', () => {
  const large = (id = 'large', to = 'recipient'): MailMessage => ({ id, ts: '', from: 'parent', fromName: '\0'.repeat(12000),
    threadId: 'thread'.repeat(3000), to, type: 'fyi', body: '\0'.repeat(65536) });

  it('proves contiguous exact content and requires a one-time completion token bound to one ID', async () => {
    const { service, mailStore } = setup();
    const message = large(); await mailStore.append(message);
    await mailStore.append({ ...message, id: 'normal', fromName: 'parent', threadId: 'thread', body: 'normal' });
    const { body, ...metadata } = message;
    await assert.rejects(service.acknowledgeMail('recipient', ['large']), /completion token/);
    await assert.rejects(service.acknowledgeMail('recipient', ['normal', 'large']), /completion token/);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 2);
    let cursor: string | undefined; let bodyOffset = 0; let metadataOffset = 0;
    const bodies: string[] = []; const metas: string[] = []; const seen = new Set<string>();
    let completionToken = '';
    for (;;) {
      const page = await service.readMailChunk('recipient', 'large', cursor); assert.ok(page);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 100000);
      assert.equal(page.body.offset, bodyOffset); assert.equal(page.metadata.offset, metadataOffset);
      bodies.push(page.body.chunk); metas.push(page.metadata.chunk);
      bodyOffset += page.body.chunk.length; metadataOffset += page.metadata.chunk.length;
      if (page.completionToken) { completionToken = page.completionToken; assert.equal(page.nextCursor, null); break; }
      assert.ok(page.nextCursor); assert.equal(seen.has(page.nextCursor), false); seen.add(page.nextCursor);
      assert.equal(page.completionToken, null);
      cursor = page.nextCursor;
    }
    assert.equal(bodies.join(''), body); assert.equal(metas.join(''), JSON.stringify(metadata));
    await assert.rejects(service.acknowledgeMail('other', ['large'], completionToken), /completion token/);
    await assert.rejects(service.acknowledgeMail('recipient', ['normal'], completionToken), /completion token/);
    await assert.rejects(service.acknowledgeMail('recipient', ['large', 'normal'], completionToken), /completion token/);
    assert.deepEqual((await service.acknowledgeMail('recipient', ['large'], completionToken)).map(message => message.id), ['large']);
    await assert.rejects(service.acknowledgeMail('recipient', ['large'], completionToken), /completion token/);
    assert.deepEqual((await mailStore.listUndelivered('recipient')).map(message => message.id), ['normal']);
    service.stop();
  });

  it('rejects skipped, replayed, cross-message and cross-session cursors without consuming valid progress', async () => {
    const { service, mailStore } = setup();
    await mailStore.append(large()); await mailStore.append(large('other-message'));
    const first = await service.readMailChunk('recipient', 'large'); assert.ok(first?.nextCursor);
    const cursor = first.nextCursor;
    await assert.rejects(service.readMailChunk('recipient', 'large', 'forged'), /cursor/);
    await assert.rejects(service.readMailChunk('recipient', 'other-message', cursor), /cursor/);
    await assert.rejects(service.readMailChunk('other-session', 'large', cursor), /cursor/);
    const second = await service.readMailChunk('recipient', 'large', cursor); assert.ok(second);
    assert.equal(second.body.offset, 7000); assert.equal(second.metadata.offset, 7000);
    await assert.rejects(service.readMailChunk('recipient', 'large', cursor), /cursor/);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 2);
    service.stop();
  });

  it('caps progress at four tickets per session; expiry and restart leave mail unread and restart at zero', async () => {
    const { service, mailStore, clock } = setup(); await mailStore.append(large());
    const first = await service.readMailChunk('recipient', 'large'); assert.ok(first?.nextCursor);
    for (let index = 0; index < 4; index++) await service.readMailChunk('recipient', 'large');
    await assert.rejects(service.readMailChunk('recipient', 'large', first.nextCursor), /cursor/);
    const recent = await service.readMailChunk('recipient', 'large'); assert.ok(recent?.nextCursor);
    await clock.advance(MAIL_CONTINUATION_TTL_MS + 1);
    await assert.rejects(service.readMailChunk('recipient', 'large', recent.nextCursor), /cursor/);
    const restarted = await service.readMailChunk('recipient', 'large'); assert.ok(restarted?.nextCursor);
    assert.equal(restarted.body.offset, 0); assert.equal(restarted.metadata.offset, 0);
    const replacement = new MailDeliveryService({ mailStore });
    await assert.rejects(replacement.readMailChunk('recipient', 'large', restarted.nextCursor), /cursor/);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 1);
    replacement.stop(); service.stop();
  });

  it('fails closed if mail content changes during continuation', async () => {
    const { service, mailStore } = setup(); await mailStore.append(large());
    const first = await service.readMailChunk('recipient', 'large'); assert.ok(first?.nextCursor);
    mailStore.messages[0].threadId = 'changed';
    await assert.rejects(service.readMailChunk('recipient', 'large', first.nextCursor), /changed/);
    assert.equal((await mailStore.listUndelivered('recipient')).length, 1); service.stop();
  });

  it('keeps 50 maximum-size messages descriptor-only, bounded, and unacknowledged', async () => {
    const { service, mailStore } = setup();
    for (let index = 0; index < 50; index++) await mailStore.append({ ...large(`large-${index}`), fromName: 'parent', threadId: 'thread' });
    const page = await service.readMail(makeSession('recipient'), { peek: true, wait: 0, all: false, limit: 50 });
    assert.equal(page.kind, 'immediate');
    if (page.kind === 'immediate') { assert.deepEqual(page.messages, []); assert.equal(page.oversizedMessages?.length, 50);
      const { kind: _kind, ...response } = page; assert.ok(Buffer.byteLength(JSON.stringify(response)) < 32000); }
    assert.equal((await mailStore.listUndelivered('recipient')).length, 50); service.stop();
  });
});

/** A session that earns the listen window (has a parent). */
function participatingSession(id: string, overrides: Partial<Session> = {}): Session {
  return makeSession(id, { parentSessionId: 'parent-1', ...overrides });
}

describe('MailDeliveryService receiver recovery', () => {
  it('acceptMail preserves a stable idempotency key across retries', async () => {
    const { service, mailStore } = setup();
    const session = participatingSession('s1');
    const input = {
      body: 'Session blocked',
      from: 'child',
      type: 'escalation',
      idempotencyKey: 'session-block:child:usage_limit||running',
    };
    const first = await service.acceptMail(session, input);
    const retry = await service.acceptMail(session, input);
    assert.equal(first.ok, true);
    assert.deepEqual(retry, first);
    assert.equal(mailStore.messages.length, 1);
    assert.equal(mailStore.messages[0].idempotencyKey, input.idempotencyKey);
    service.stop();
  });

  it('recovers Codex pending mail after the recipient returns, respecting retry spacing', async () => {
    let attempts = 0;
    const { clock, store, runner, service, mailStore } = setup(undefined, async () => { attempts++; return { status: 'accepted' }; });
    const session = makeSession('s1', { shellType: 'codex', codexSessionId: 'native-id' });
    store.add(session);
    await service.acceptMail(session, { body: 'durable payload', from: 'alice' });
    await clock.advance(10_000);
    runner.running.add(session.id);
    await Promise.all(Array.from({ length: 10 }, () => service.recoverPendingMail(session.id)));
    await clock.advance(54_999); assert.equal(attempts, 0);
    await clock.advance(1); assert.equal(attempts, 1);
    assert.equal((await mailStore.listUndelivered(session.id)).length, 1);
    assert.equal(runner.writes.length, 0); service.stop();
  });

  it('recovers persisted unread mail in a new service, deriving the sender without delivering the payload', async () => {
    const { clock, store, runner, service, mailStore } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    await service.acceptMail(session, { body: 'private payload', from: 'alice', fromName: 'Alice' });
    service.stop();
    runner.running.add(session.id);
    const restarted = new MailDeliveryService({ store, runner, mailStore, now: clock.now, monotonicNow: clock.monotonicNow,
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    await restarted.recoverPendingMail(session.id);
    await clock.advance(6_200);
    assert.equal(runner.nudgeLines().length, 1);
    assert.match(runner.nudgeLines()[0], /\[ftown\] 1 new mail \(1 message\) — run: ftown harness mail read/);
    assert.doesNotMatch(runner.nudgeLines()[0], /private payload/);
    assert.equal((await mailStore.listUndelivered(session.id)).length, 1);
    restarted.stop();
  });

  it('ignores Pi, stopped, deleted and drained receivers without recurring work', async () => {
    const { clock, store, runner, service, mailStore } = setup();
    for (const [id, overrides] of [
      ['pi', { shellType: 'pi' }], ['stopped', { status: 'completed' }],
      ['deleted', {}], ['drained', {}],
    ] as Array<[string, Partial<Session>]>) {
      const session = makeSession(id, { shellType: 'grok', ...overrides });
      store.add(session); runner.running.add(id);
      await service.acceptMail(session, { body: 'work', from: 'alice' });
    }
    store.sessions.delete('deleted');
    mailStore.messages = mailStore.messages.filter(message => message.to !== 'drained');
    await Promise.all(['pi', 'stopped', 'deleted', 'drained'].map(id => service.recoverPendingMail(id)));
    await clock.advance(600_000);
    assert.equal(runner.writes.length, 0);
    service.stop();
  });

  it('retains plugin lease, busy and rate-limit gates when readiness repeats', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'opencode', opencodeSessionId: 'native-id' });
    store.add(session); runner.running.add(session.id);
    await service.acceptMail(session, { body: 'work', from: 'alice' });
    service.registerNativeWake(session, { adapter: 'opencode', nativeSessionId: 'native-id' });
    service.markAgentBusy(session.id);
    await service.recoverPendingMail(session.id);
    await clock.advance(31_000);
    assert.equal(runner.writes.length, 0);
    service.markAgentIdle(session.id);
    await clock.advance(60_200);
    assert.equal(runner.nudgeLines().length, 1);
    await service.recoverPendingMail(session.id);
    await clock.advance(6_200);
    assert.equal(runner.nudgeLines().length, 1, 'a ready event cannot bypass the rate limit');
    service.stop();
  });

  for (const action of ['replace', 'stop'] as const) {
    it(`fences an awaited recovery read on ${action}`, async () => {
      const { clock, store, runner, service } = setup();
      const session = makeSession('s1', { shellType: 'grok' });
      store.add(session); runner.running.add(session.id);
      await service.acceptMail(session, { body: 'work', from: 'alice' });
      let release!: (session: Session | null) => void;
      store.loadSession = () => new Promise(resolve => { release = resolve; });
      const recovery = service.recoverPendingMail(session.id);
      if (action === 'replace') service.setRunner(new FakeRunner());
      else service.stop();
      release(session);
      await recovery;
      await clock.advance(600_000);
      assert.equal(runner.writes.length, 0);
      service.stop();
    });
  }

  it('fences an in-flight wake and aborts native probing when the runner is replaced', async () => {
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    const { clock, store, runner, service } = setup(undefined, async (_session, _text, abort) => {
      signal = abort;
      await new Promise<void>(resolve => { finish = resolve; });
      return { status: 'unsupported' };
    });
    const session = makeSession('s1', { shellType: 'codex', codexSessionId: 'native-id' });
    store.add(session); runner.running.add(session.id);
    await service.acceptMail(session, { body: 'work', from: 'alice' });
    await clock.advance(5_000);
    assert.ok(signal);
    service.setRunner(new FakeRunner());
    assert.equal(signal.aborted, true);
    finish(); await flushAsync();
    await clock.advance(120_000);
    assert.equal(runner.writes.length, 0);
    service.stop();
  });
});

// ---------------------------------------------------------------------------
// (a) Long-poll waiters
// ---------------------------------------------------------------------------

describe('MailDeliveryService long poll', () => {
  it('resolves the waiter when mail arrives, marked delivered via poll', async () => {
    const { store, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const result = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
    if (result.kind !== 'longpoll') return;

    const accepted = await service.acceptMail(session, { body: 'hello there', from: 'p1' });
    assert.deepEqual(accepted.ok, true);

    const messages = await result.messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].body, 'hello there');
    assert.equal(messages[0].deliveredVia, 'poll');
  });

  it('times out with [] when no mail arrives within the wait', async () => {
    const { clock, store, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const result = await service.readMail(session, { wait: 5, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
    if (result.kind !== 'longpoll') return;

    await clock.advance(5_000);
    assert.deepEqual(await result.messages, []);
  });

  // Marked as delivered, but not yet with its reader: an empty answer now would lose it for good.
  for (const how of ['new mail', 'the end of the wait'] as const) it(`mail that ${how} is just handing over reaches its reader when all waits end`, async () => {
    const { clock, store, mailStore, service } = setup();
    const session = participatingSession('s1');
    store.add(session);
    const held = await service.readMail(session, { wait: 30, peek: false, all: false, limit: 50 });
    if (held.kind !== 'longpoll') return assert.fail('not waiting');
    const mark = mailStore.markDelivered.bind(mailStore);
    let go!: () => void, marking!: () => void;
    const gate = new Promise<void>(resolve => { go = resolve; }), began = new Promise<void>(resolve => { marking = resolve; });
    mailStore.markDelivered = async (...args: Parameters<typeof mark>) => { marking(); await gate; return mark(...args); };
    await mailStore.append({ id: 'm1', ts: new Date(0).toISOString(), from: 'x', to: 's1', type: 'message', body: 'kept' });
    const handedOver = how === 'new mail' ? service.notifyCommittedMail(session, 'x') : clock.advance(30_000);
    await began;
    service.setWaitGate(() => false); service.endWaits(); go();
    await handedOver;
    assert.deepEqual((await held.messages).map(message => message.body), ['kept']);
    assert.equal((await mailStore.listUndelivered('s1')).length, 0);
  });

  it('ends every wait at once while its gate is closed, without marking mail delivered', async () => {
    const { store, mailStore, service } = setup();
    const session = participatingSession('s1');
    store.add(session);
    let open = true;
    service.setWaitGate(() => open);
    const held = await service.readMail(session, { wait: 30, peek: false, all: false, limit: 50 });
    assert.equal(held.kind, 'longpoll');
    open = false; service.endWaits();
    if (held.kind === 'longpoll') assert.deepEqual(await held.messages, []);
    assert.deepEqual(await service.readMail(session, { wait: 30, peek: false, all: false, limit: 50 }), { kind: 'immediate', messages: [] });
    await mailStore.append({ id: 'm1', ts: new Date(0).toISOString(), from: 'x', to: 's1', type: 'message', body: 'kept' });
    assert.equal((await mailStore.listUndelivered('s1')).length, 1);
  });

  it('timeout sweep delivers mail that arrived without a waiter kick', async () => {
    const { clock, store, mailStore, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const result = await service.readMail(session, { wait: 5, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
    if (result.kind !== 'longpoll') return;

    // Mail appended behind the service's back (e.g. another writer).
    await mailStore.append({
      id: 'm1', ts: new Date(0).toISOString(), from: 'x', to: 's1', type: 'message', body: 'late',
    });

    await clock.advance(5_000);
    const messages = await result.messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].deliveredVia, 'poll');
  });

  it('a newer waiter resolves the previous one with []', async () => {
    const { store, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const first = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    const second = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(first.kind, 'longpoll');
    assert.equal(second.kind, 'longpoll');
    if (first.kind !== 'longpoll') return;
    assert.deepEqual(await first.messages, []);
  });

  it('an abandoned waiter never marks mail delivered', async () => {
    const { clock, store, mailStore, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const result = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
    if (result.kind !== 'longpoll') return;

    result.abandon();
    await mailStore.append({
      id: 'm1', ts: new Date(0).toISOString(), from: 'x', to: 's1', type: 'message', body: 'kept',
    });
    await clock.advance(10_000);

    const undelivered = await mailStore.listUndelivered('s1');
    assert.equal(undelivered.length, 1, 'mail must survive an abandoned long poll');
  });

  it('does not mark mail delivered to a waiter that dies while acceptMail is checking it', async () => {
    const { store, mailStore, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const result = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
    if (result.kind !== 'longpoll') return;

    // Simulate the client disconnecting in the gap between acceptMail reading
    // the undelivered list and marking those messages delivered.
    const realListUndelivered = mailStore.listUndelivered.bind(mailStore);
    mailStore.listUndelivered = async (sessionId: string) => {
      mailStore.listUndelivered = realListUndelivered;
      result.abandon();
      return realListUndelivered(sessionId);
    };

    const accepted = await service.acceptMail(session, { body: 'hello', from: 'p1' });
    assert.equal(accepted.ok, true);

    // Note: abandon() never resolves `result.messages` (the caller already gave
    // up waiting), so we assert on store state directly rather than awaiting it.
    const stillUndelivered = await mailStore.listUndelivered('s1');
    assert.equal(stillUndelivered.length, 1, 'mail must remain undelivered for the next reader, not be lost');
  });
});

// ---------------------------------------------------------------------------
// (b) Nudge debounce/coalesce + rate limit
// ---------------------------------------------------------------------------

describe('Monotonic mail gates', () => {
  for (const jump of [-600_000, 600_000]) {
    for (const [event, window] of [['PreToolUse', AGENT_BUSY_STALE_MS], ['PostToolUse', HOOKED_BUSY_STALE_MS]] as const) {
      it(`busy ${event} ignores wall jump ${jump}`, async () => {
        const { clock, service } = setup();
        const session = makeSession('busy', { shellType: 'claude' });
        service.markAgentBusy(session.id, event);
        clock.jumpWall(jump);
        await clock.advance(window - 1);
        assert.equal(service.isAgentRecentlyBusy(session.id, session), true);
        await clock.advance(1);
        assert.equal(service.isAgentRecentlyBusy(session.id, session), false);
        service.stop();
      });
    }
    it(`injection age ignores wall jump ${jump} while exposing wall time`, async () => {
      const { clock, service } = setup();
      const wall = clock.now();
      await service.notePluginHandoff('injection');
      assert.equal(service.lastPromptInjection('injection')?.at, wall);
      clock.jumpWall(jump);
      await clock.advance(14_999);
      assert.equal(service.isInjectedPrompt('injection', {}), true);
      await service.notePluginHandoff('injection-expired');
      clock.jumpWall(-jump);
      await clock.advance(15_000);
      assert.equal(service.isInjectedPrompt('injection-expired', {}), false);
      service.stop();
    });
    it(`recovery legacy deadline ignores wall jump ${jump}`, async () => {
      const { clock, store, runner, service, mailStore } = setup();
      const session = makeSession('recovery', { shellType: 'muse', museSessionId: 'native' });
      store.add(session);
      await service.acceptMail(session, { body: 'mail', from: 'alice' });
      service.stop(); runner.running.add(session.id);
      const restarted = new MailDeliveryService({ store, runner, mailStore, now: clock.now,
        monotonicNow: clock.monotonicNow, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        nativeWake: async () => ({ status: 'unsupported' }) });
      await restarted.recoverPendingMail(session.id);
      clock.jumpWall(jump);
      await clock.advance(MAIL_NUDGE_DELAY_HOOKED_MS - 1);
      assert.equal(runner.nudgeLines().length, 0);
      await clock.advance(1);
      assert.equal(runner.nudgeLines().length, 1);
      restarted.stop();
    });
    it(`native lease ignores wall jump ${jump}`, async () => {
      const { clock, store, runner, service } = setup();
      const session = makeSession('lease', { shellType: 'claude', claudeSessionId: 'native' });
      store.add(session); runner.running.add(session.id);
      await service.acceptMail(session, { body: 'mail', from: 'alice' });
      await clock.advance(50_000);
      service.registerNativeWake(session, { adapter: 'claude-mod', nativeSessionId: 'native' });
      clock.jumpWall(jump);
      await clock.advance(NATIVE_WAKE_LEASE_MS - 1);
      assert.equal(runner.nudgeLines().length, 0);
      await clock.advance(1);
      assert.equal(runner.nudgeLines().length, 1);
      service.stop();
    });
    for (const running of [true, false]) {
      it(`codex ${running ? 'rejected' : 'not running'} retry ignores wall jump ${jump}`, async () => {
        let attempts = 0;
        const { clock, store, runner, service, mailStore } = setup(undefined, async () => { attempts++; return { status: 'rejected' }; });
        const session = makeSession('codex-retry', { shellType: 'codex', codexSessionId: 'native' });
        store.add(session);
        if (running) runner.running.add(session.id);
        await service.acceptMail(session, { body: 'mail', from: 'alice' });
        await clock.advance(5_000);
        assert.equal(attempts, running ? 1 : 0);
        clock.jumpWall(jump);
        // A recovery wake fires early and must respect the original retry deadline.
        runner.running.add(session.id);
        service.setRunner({ isRunning: id => runner.isRunning(id), write: (id, data) => runner.write(id, data) });
        await service.recoverPendingMail(session.id);
        await clock.advance(0);
        assert.equal(attempts, running ? 1 : 0);
        await clock.advance(MAIL_NUDGE_BUSY_RECHECK_MS - 1);
        assert.equal(attempts, running ? 1 : 0);
        await clock.advance(1);
        assert.equal(attempts, running ? 2 : 1);
        assert.equal((await mailStore.listUnnudgedWaking(session.id)).length, 1);
        service.stop();
      });
    }
  }
});

describe('MailDeliveryService nudges', () => {
  for (const jump of [-600_000, 600_000]) {
    it(`legacy deadline ignores wall jump ${jump}`, async () => {
      const { clock, store, runner, service } = setup();
      const session = makeSession('legacy', { shellType: 'muse', museSessionId: 'native' });
      store.add(session); runner.running.add(session.id);
      await service.acceptMail(session, { body: 'first', from: 'alice' });
      clock.jumpWall(jump);
      await clock.advance(MAIL_NUDGE_DELAY_HOOKED_MS - 1);
      assert.equal(runner.nudgeLines().length, 0);
      await clock.advance(1);
      assert.equal(runner.nudgeLines().length, 1);
      service.stop();
    });

    it(`rate limit ignores wall jump ${jump}`, async () => {
      const { clock, store, runner, service } = setup();
      const session = makeSession('rate', { shellType: 'grok' });
      store.add(session); runner.running.add(session.id);
      await service.acceptMail(session, { body: 'first', from: 'alice' });
      await clock.advance(6_200);
      await service.acceptMail(session, { body: 'second', from: 'bob' });
      clock.jumpWall(jump);
      await clock.advance(29_999);
      assert.equal(runner.nudgeLines().length, 1);
      await clock.advance(1);
      assert.equal(runner.nudgeLines().length, 2);
      service.stop();
    });
  }

  it('never injects a PTY nudge for Pi when its native listener is between polls', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('pi-1', { shellType: 'pi' });
    store.add(session);
    runner.running.add(session.id);

    await service.acceptMail(session, { body: 'wake natively', from: 'planner' });
    await clock.advance(120_000);

    assert.equal(runner.writes.length, 0);
    assert.equal((await mailStore.listUndelivered(session.id)).length, 1);
  });

  it('coalesces two rapid mails into one nudge crediting the latest sender', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    await service.acceptMail(session, { body: 'first', from: 'alice' });
    await clock.advance(1_000);
    await service.acceptMail(session, { body: 'second', from: 'bob' });

    // Debounce window (5s for non-hooked agents) from the FIRST mail.
    await clock.advance(3_000);
    assert.equal(runner.nudgeLines().length, 0, 'no nudge before the debounce fires');
    await clock.advance(1_000);
    await clock.advance(600); // composer-paste settle for the submit CR

    const nudges = runner.nudgeLines();
    assert.equal(nudges.length, 1, 'rapid mails must coalesce into a single nudge');
    assert.ok(nudges[0].includes('[ftown] 2 new mail (2 message) — run: ftown harness mail read'), 'coalesced nudge counts both messages');
    // Paste-then-submit: the CR is a separate write after the settle window.
    assert.equal(runner.writes.at(-1)?.data, '\r');
  });

  it('rate-limits nudges to one per 30s, retrying when the window reopens', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    await service.acceptMail(session, { body: 'first', from: 'alice' });
    await clock.advance(5_600); // first nudge fires at t=5s
    assert.equal(runner.nudgeLines().length, 1);

    await service.acceptMail(session, { body: 'second', from: 'bob', type: 'task' });
    // Debounce fires at t≈10.6s but the 30s window (opened at t=5s) blocks it.
    await clock.advance(24_000);
    assert.equal(runner.nudgeLines().length, 1, 'second nudge is rate-limited');

    // Window reopens 30s after the first nudge; the deferred retry fires then.
    await clock.advance(10_000);
    assert.equal(runner.nudgeLines().length, 2, 'deferred nudge fires once the window reopens');
    assert.ok(runner.nudgeLines()[1].includes('[ftown] 1 new mail (1 task) — run: ftown harness mail read'));
  });

  it('does not nudge when the mail was already consumed by delivery', async () => {
    const { clock, store, runner, service } = setup();
    const session = participatingSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    await service.acceptMail(session, { body: 'first', from: 'alice' });
    // Drain the inbox before the nudge timer fires.
    await service.readMail(session, { wait: 0, peek: false, all: false, limit: 50 });
    await clock.advance(60_000);
    assert.equal(runner.nudgeLines().length, 0, 'no nudge for already-delivered mail');
  });

  it('nudges immediately even on a clock that starts near zero (never-nudged is not epoch 0)', async () => {
    // A clock near zero would make old code's `lastNudgeAt ?? 0` compute a
    // tiny `sinceLast`, incorrectly rate-limiting the very first nudge.
    const { clock, store, runner, service } = setup(500);
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    await service.acceptMail(session, { body: 'first', from: 'alice' });
    await clock.advance(5_600); // debounce (5s) + composer-paste settle (600ms)

    assert.equal(runner.nudgeLines().length, 1, 'the first-ever nudge must not be rate-limited');
  });

  it('keeps the pending nudge marker when the session is not running, for a later retry', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    // Session is not running yet — the nudge timer will fire while it's down.

    await service.acceptMail(session, { body: 'work item', from: 'alice' });
    await clock.advance(5_600);
    assert.equal(runner.nudgeLines().length, 0, 'no nudge while the session is down');

    // Actual runner readiness now has a public recovery path.
    runner.running.add('s1');
    await Promise.all([service.recoverPendingMail('s1'), service.recoverPendingMail('s1')]);
    await clock.advance(6_200);

    const nudges = runner.nudgeLines();
    assert.equal(nudges.length, 1, 'the retry must still nudge for mail that arrived while down');
    assert.ok(nudges[0].includes('[ftown] 1 new mail (1 message) — run: ftown harness mail read'));
  });

  it('nudges an idle antigravity session at the hooked delay, not the 5s unhooked one', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('ag', { shellType: 'antigravity', antigravitySessionId: '00000000-0000-4000-8000-000000000003' });
    store.add(session);
    runner.running.add('ag');

    await service.acceptMail(session, { body: 'work', from: 'alice' });
    await clock.advance(MAIL_NUDGE_DELAY_HOOKED_MS - 1);
    assert.equal(runner.nudgeLines().length, 0, 'hooked antigravity must not be nudged before the hooked delay');
    await clock.advance(1);
    assert.equal(runner.nudgeLines().length, 1, 'hooked antigravity is nudged once the hooked delay elapses');
    assert.ok(runner.nudgeLines()[0].includes('[ftown] 1 new mail (1 message) — run: ftown harness mail read'));
    service.stop();
  });

  it('nudges an idle grok session at the unhooked 5s delay', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('grok', { shellType: 'grok', grokSessionId: '00000000-0000-4000-8000-000000000004' });
    store.add(session);
    runner.running.add('grok');

    await service.acceptMail(session, { body: 'work', from: 'alice' });
    await clock.advance(MAIL_NUDGE_DELAY_MS - 1);
    assert.equal(runner.nudgeLines().length, 0, 'unhooked grok must not be nudged before 5s');
    await clock.advance(1);
    assert.equal(runner.nudgeLines().length, 1, 'unhooked grok is nudged at 5s');
    service.stop();
  });
});

// ---------------------------------------------------------------------------
// (c) Busy re-check
// ---------------------------------------------------------------------------

describe('MailDeliveryService busy re-check', () => {
  it('defers nudging a busy session, then fires once it goes idle', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    service.markAgentBusy('s1');
    await service.acceptMail(session, { body: 'work item', from: 'boss' });

    await clock.advance(5_600);
    assert.equal(runner.nudgeLines().length, 0, 'busy session must not be nudged');

    service.markAgentIdle('s1');
    // Busy re-check interval is 60s from the deferred fire.
    await clock.advance(60_600);
    assert.equal(runner.nudgeLines().length, 1, 'nudge fires on the re-check after idle');
    assert.ok(runner.nudgeLines()[0].includes('[ftown] 1 new mail (1 message) — run: ftown harness mail read'));
  });

  it('ignores a busy marker old enough to be a crash', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    service.markAgentBusy('s1');
    await service.acceptMail(session, { body: 'ping', from: 'alice' });

    // Never goes idle: re-checks every 60s until the marker exceeds the stale
    // threshold, then the nudge finally fires.
    await clock.advance(AGENT_BUSY_STALE_MS + 60_600 + 5_600);
    assert.equal(runner.nudgeLines().length, 1, 'stale busy marker no longer blocks the nudge');
  });

  it('a hooked no-native-wake harness stops deferring 2 minutes after PostToolUse', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('agy', { shellType: 'antigravity', antigravitySessionId: 'conv-1' });
    store.add(session);
    runner.running.add('agy');

    // agy is mid-turn; the hook never posts Stop (error/timeout path).
    service.markAgentBusy('agy', 'PostToolUse');
    await clock.advance(5 * 60_000);
    await service.acceptMail(session, { body: 'needs the answer', from: 'boss' });

    // The nudge fires on its normal hooked schedule (60s), not after 30 minutes.
    await clock.advance(MAIL_NUDGE_DELAY_HOOKED_MS + 600);
    assert.equal(runner.nudgeLines().length, 1, 'the short stale window let the nudge through');
    await clock.advance(AGENT_BUSY_STALE_MS);
    assert.equal(runner.nudgeLines().length, 1, 'exactly one nudge');
    service.stop();
  });

  it('a hooked no-native-wake harness keeps the long window after PreToolUse', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('agy', { shellType: 'antigravity' });
    store.add(session);
    runner.running.add('agy');

    // One long tool call (>2 min) emits no hook events: PreToolUse then silence.
    service.markAgentBusy('agy', 'PreToolUse');
    await clock.advance(5 * 60_000);
    await service.acceptMail(session, { body: 'needs the answer', from: 'boss' });

    await clock.advance(MAIL_NUDGE_DELAY_HOOKED_MS + MAIL_NUDGE_BUSY_RECHECK_MS + 600);
    assert.equal(runner.nudgeLines().length, 0, 'a silent PreToolUse must not release the nudge after 2 minutes');
    await clock.advance(AGENT_BUSY_STALE_MS + MAIL_NUDGE_DELAY_HOOKED_MS + MAIL_NUDGE_BUSY_RECHECK_MS + 600);
    assert.equal(runner.nudgeLines().length, 1, 'only the long crash window releases the nudge');
    service.stop();
  });

  it('a hooked harness with a native wake keeps the 30 minute stale window', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'claude', claudeSessionId: 'claude-1' });
    store.add(session);
    runner.running.add('s1');

    service.markAgentBusy('s1');
    await clock.advance(5 * 60_000);
    await service.acceptMail(session, { body: 'needs the answer', from: 'boss' });

    await clock.advance(MAIL_NUDGE_DELAY_HOOKED_MS + MAIL_NUDGE_BUSY_RECHECK_MS + 600);
    assert.equal(runner.nudgeLines().length, 0, 'five minutes of busy still defers the wake');
    await clock.advance(AGENT_BUSY_STALE_MS + MAIL_NUDGE_DELAY_HOOKED_MS + MAIL_NUDGE_BUSY_RECHECK_MS + 600);
    assert.equal(runner.nudgeLines().length, 1, 'only the long crash window releases the nudge');
    service.stop();
  });

  it('a drained Stop clears the busy marker so the recheck fires for a hooked no-native-wake harness', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('agy', { shellType: 'antigravity' });
    store.add(session);
    runner.running.add('agy');

    service.markAgentBusy('agy');
    await service.acceptMail(session, { body: 'work item', from: 'boss' });
    await clock.advance(5_600);
    assert.equal(runner.nudgeLines().length, 0);

    service.markAgentIdle('agy');
    await clock.advance(MAIL_NUDGE_BUSY_RECHECK_MS + 600);
    assert.equal(runner.nudgeLines().length, 1, 'the posted Stop unblocked the nudge');
    service.stop();
  });
});

// ---------------------------------------------------------------------------
// (d) participatesInMail gating
// ---------------------------------------------------------------------------

describe('MailDeliveryService participatesInMail gating', () => {
  it('a session with no mail relationships gets an instant drain instead of a long poll', async () => {
    const { store, service } = setup();
    const session = makeSession('loner');
    store.add(session);

    assert.equal(await service.participatesInMail(session), false);
    const result = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'immediate', 'ungated wait must collapse to an instant stop');
    if (result.kind === 'immediate') assert.deepEqual(result.messages, []);
  });

  it('a parent, a child, or mail history earns the window; obsolete role env is inert', async () => {
    const { store, mailStore, service } = setup();

    const withParent = makeSession('a', { parentSessionId: 'p' });
    assert.equal(await service.participatesInMail(withParent), true);

    const orchestrator = makeSession('b', { env: { FTOWN_ORCHESTRATOR: '1' } });
    assert.equal(await service.participatesInMail(orchestrator), false);

    const parent = makeSession('c');
    store.add(parent);
    store.add(makeSession('c-child', { parentSessionId: 'c' }));
    assert.equal(await service.participatesInMail(parent), true);

    const veteran = makeSession('d');
    store.add(veteran);
    await mailStore.append({
      id: 'm1', ts: new Date(0).toISOString(), from: 'x', to: 'd', type: 'message',
      body: 'old', deliveredAt: new Date(0).toISOString(), deliveredVia: 'poll',
    });
    assert.equal(await service.participatesInMail(veteran), true);

    const loner = makeSession('e');
    store.add(loner);
    assert.equal(await service.participatesInMail(loner), false);
  });

  it('a participating session holds the long poll open', async () => {
    const { store, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const result = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
  });

  it('a standalone Pi session holds the long poll open for its native mail listener', async () => {
    const { store, service } = setup();
    const session = makeSession('pi-loner', { shellType: 'pi' });
    store.add(session);

    assert.equal(await service.participatesInMail(session), true);
    const result = await service.readMail(session, { wait: 30, peek: false, all: false, limit: 50 });
    assert.equal(result.kind, 'longpoll');
  });
});

// ---------------------------------------------------------------------------
// injectPtyLine composer-paste timing
// ---------------------------------------------------------------------------

describe('MailDeliveryService injectPtyLine', () => {
  it('submits two separate CRs after successive 600ms settle windows for agents', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    const done = service.injectPtyLine(session, 'alice', 'hi there');
    let completed = false;
    void done.then(() => { completed = true; });
    await flushAsync();
    assert.equal(runner.writes.length, 1, 'only the message line before the settle window');
    assert.equal(runner.writes[0].data, '[ftown msg from alice] hi there');

    await clock.advance(599);
    assert.equal(runner.writes.length, 1);
    await clock.advance(1);
    assert.equal(runner.writes.length, 2);
    assert.equal(runner.writes[1].data, '\r');
    assert.equal(completed, false);

    await clock.advance(599);
    assert.equal(runner.writes.length, 2, 'no second CR before its settle window');
    assert.equal(completed, false);
    await clock.advance(1);
    assert.equal(await done, true);
    assert.deepEqual(runner.writes.map((write) => write.data), [
      '[ftown msg from alice] hi there', '\r', '\r',
    ]);
  });

  it('wraps plain-shell messages in a quoted no-op', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'shell' });
    store.add(session);
    runner.running.add('s1');

    const done = service.injectPtyLine(session, 'alice', "don't run this");
    await clock.advance(600);
    assert.equal(await done, true);
    assert.equal(runner.writes[0].data, ": '[ftown msg from alice] dont run this'");
    await clock.advance(600);
    assert.deepEqual(runner.writes.map((write) => write.data), [
      ": '[ftown msg from alice] dont run this'", '\r',
    ]);
  });

  it('preserves the quoted no-op and single CR when shellType is undefined', async () => {
    const { clock, runner, service } = setup();
    runner.running.add('s1');
    const done = service.injectPtyLine(makeSession('s1'), 'alice', "don't run this");
    await clock.advance(600);
    assert.equal(await done, true);
    await clock.advance(600);
    assert.deepEqual(runner.writes.map((write) => write.data), [
      ": '[ftown msg from alice] dont run this'", '\r',
    ]);
  });

  it('returns false without a runner or when the initial line is rejected', async () => {
    const session = makeSession('s1', { shellType: 'codex' });
    assert.equal(await new MailDeliveryService().injectPtyLine(session, 'alice', 'hello'), false);

    const { clock, runner, service } = setup();
    assert.equal(await service.injectPtyLine(session, 'alice', 'hello'), false);
    runner.running.add('s1');
    await clock.advance(1_200);
    assert.deepEqual(runner.writes, [], 'a rejected initial line schedules no submits');
  });

  it('returns false after a rejected first submit without attempting a late second submit', async () => {
    const { clock, runner, service } = setup();
    const attempts: string[] = [];
    const write = runner.write.bind(runner);
    runner.write = (sessionId, data) => {
      attempts.push(data);
      return write(sessionId, data);
    };
    runner.running.add('s1');
    const done = service.injectPtyLine(makeSession('s1', { shellType: 'claude' }), 'alice', 'hello');
    runner.running.delete('s1');
    await clock.advance(600);
    assert.equal(await done, false);
    runner.running.add('s1');
    await clock.advance(1_200);
    assert.deepEqual(attempts, ['[ftown msg from alice] hello', '\r']);
  });

  it('returns false when the second submit is rejected', async () => {
    const { clock, runner, service } = setup();
    const attempts: string[] = [];
    const write = runner.write.bind(runner);
    runner.write = (sessionId, data) => {
      attempts.push(data);
      return write(sessionId, data);
    };
    runner.running.add('s1');
    const done = service.injectPtyLine(makeSession('s1', { shellType: 'codex' }), 'alice', 'hello');
    await clock.advance(600);
    runner.running.delete('s1');
    await clock.advance(600);
    assert.equal(await done, false);
    assert.deepEqual(attempts, ['[ftown msg from alice] hello', '\r', '\r']);
    assert.equal(runner.writes.length, 2, 'only the line and first CR succeeded');
  });

  it('strips quotes and newlines from the sender label (shell-quote breakout)', async () => {
    const { clock, store, runner, service } = setup();
    const shellSession = makeSession('s1', { shellType: 'shell' });
    store.add(shellSession);
    runner.running.add('s1');

    const evilSender = "'; touch /tmp/pwned; '";
    const done = service.injectPtyLine(shellSession, evilSender, 'hello');
    await clock.advance(600);
    assert.equal(await done, true);
    assert.equal(runner.writes[0].data, ": '[ftown msg from ; touch /tmp/pwned; ] hello'");

    const agentSession = makeSession('s2', { shellType: 'claude' });
    store.add(agentSession);
    runner.running.add('s2');

    const doneAgent = service.injectPtyLine(agentSession, "a'\nb", 'hello');
    await flushAsync();
    assert.equal((runner.writes.at(-1) as { data: string }).data, '[ftown msg from ab] hello');
    await clock.advance(1_200);
    assert.equal(await doneAgent, true);
    assert.deepEqual(runner.writes.slice(-2).map((write) => write.data), ['\r', '\r']);
  });
});


const nativeSession = (id = 'native') => makeSession(id, { shellType: 'codex', codexSessionId: '00000000-0000-4000-8000-000000000001' });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

describe('MailDeliveryService Codex body delivery', () => {
  it('explicitly reads queued mail while a Codex wake is in flight', async () => {
    const wake = deferred<{ status: 'accepted' }>();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const f = setup(undefined, async () => { entered(); return wake.promise; });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    try {
      await f.service.acceptMail(session, { body: 'queued during wake' });
      await f.clock.advance(5_000); await started;
      const read = await f.service.readMail(session, { peek: false, wait: 0, all: false, limit: 50 });
      assert.equal(read.kind, 'immediate');
      if (read.kind === 'immediate') assert.deepEqual(read.messages.map(message => message.body), ['queued during wake']);
    } finally {
      wake.resolve({ status: 'accepted' }); await flushAsync(); f.service.stop();
    }
  });

  it('keeps queued mail undelivered after Codex accepts a wake until explicit read', async () => {
    const f = setup(undefined, async () => ({ status: 'accepted' }));
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    try {
      await f.service.acceptMail(session, { body: 'queued after acceptance' });
      await f.clock.advance(5_000);
      assert.equal(f.mailStore.messages[0].deliveredAt, undefined);
      const read = await f.service.readMail(session, { peek: false, wait: 0, all: false, limit: 50 });
      assert.equal(read.kind, 'immediate');
      if (read.kind === 'immediate') assert.deepEqual(read.messages.map(message => message.body), ['queued after acceptance']);
    } finally { f.service.stop(); }
  });

  it('queues a pointer while busy and leaves the body in the inbox', async () => {
    const calls: string[] = [];
    const f = setup(undefined, async (_session, text, _signal, current) => {
      assert.equal(await current?.(), true); calls.push(text); return { status: 'accepted' };
    });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id); f.service.markAgentBusy(session.id);
    const body = 'private mail body';
    await f.service.acceptMail(session, { body, type: 'task' }); await f.clock.advance(5_000);
    assert.equal(calls.length, 1); assert.match(calls[0], /ftown harness mail read/);
    assert.ok(!calls[0].includes(body));
    assert.equal((await f.mailStore.listUndelivered(session.id)).length, 1);
    assert.equal(f.mailStore.messages[0].deliveredAt, undefined); assert.deepEqual(f.runner.writes, []);
    await f.clock.advance(120_000); assert.equal(calls.length, 1); f.service.stop();
  });

  it('allows an explicit read during an in-flight Codex claim', async () => {
    const pending = deferred<{ status: 'accepted' }>(); let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const f = setup(undefined, async () => { entered(); return pending.promise; });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    await f.service.acceptMail(session, { body: 'claimed' }); await f.clock.advance(5_000); await started;
    const read = await f.service.readMail(session, { peek: false, wait: 0, all: false, limit: 50 });
    assert.equal(read.kind, 'immediate'); if (read.kind === 'immediate') assert.equal(read.messages[0].body, 'claimed');
    pending.resolve({ status: 'accepted' }); await flushAsync();
    assert.equal(f.mailStore.messages[0].deliveredVia, 'drain'); f.service.stop();
  });

  it('batches simultaneous arrivals and dispatches a subsequent batch for mail arriving mid-flight', async () => {
    const first = deferred<{ status: 'accepted' }>(); const calls: string[] = [];
    const f = setup(undefined, async (_session, text) => { calls.push(text); return calls.length === 1 ? first.promise : { status: 'accepted' }; });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    await Promise.all([f.service.acceptMail(session, { body: 'one' }), f.service.acceptMail(session, { body: 'two' })]);
    await f.clock.advance(5_000); assert.equal(calls.length, 1);
    assert.match(calls[0], /ftown harness mail read/);
    await f.service.acceptMail(session, { body: 'three' }); await f.clock.advance(5_000); assert.equal(calls.length, 1);
    first.resolve({ status: 'accepted' }); await flushAsync(); await f.clock.advance(10_000);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /ftown harness mail read/);
    assert.deepEqual(f.mailStore.messages.map(m => m.deliveredVia), [undefined, undefined, undefined]);
    assert.ok(f.mailStore.messages.every(m => Boolean(m.nudgedAt)));
    f.service.stop();
  });

  it('retains failures and ambiguous receipts, resets attempt count when batch changes, and stamps after MAX_WAKE_ATTEMPTS', async () => {
    for (const status of ['unsupported', 'rejected', 'unknown'] as const) {
      const calls: string[] = []; const f = setup(undefined, async (_s, text) => { calls.push(text); return { status }; });
      const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
      await f.service.acceptMail(session, { body: 'first' }); await f.clock.advance(5_000);
      await f.service.acceptMail(session, { body: 'second' }); await f.clock.advance(59_999);
      assert.equal(calls.length, 1, status); assert.equal((await f.mailStore.listUndelivered(session.id)).length, 2);
      await f.clock.advance(1); assert.equal(calls.length, 2);
      assert.match(calls[1], /ftown harness mail read/);
      // Batch changed from [first] to [first, second], resetting attempts for the new batch (attempt 1 of 3)
      await f.clock.advance(60_000); assert.equal(calls.length, 3);
      assert.ok(f.mailStore.messages.every(m => !m.nudgedAt), 'not yet stamped before MAX_WAKE_ATTEMPTS for new batch');
      await f.clock.advance(60_000); assert.equal(calls.length, 4);
      assert.ok(f.mailStore.messages.every(m => Boolean(m.nudgedAt)), 'stamped after MAX_WAKE_ATTEMPTS for new batch');
      await f.clock.advance(600_000); assert.equal(calls.length, 4, 'no further retry timers');
      assert.deepEqual(f.runner.writes, []); f.service.stop();
    }
  });

  it('revalidates identity and aborts on replacement or shutdown without marking the old store', async () => {
    const gate = deferred<void>(); let entered!: () => void; let allowed: boolean | undefined; let signal: AbortSignal | undefined;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const f = setup(undefined, async (_s, _text, abort, current) => { signal = abort; entered(); await gate.promise; allowed = await current?.(); return { status: 'accepted' }; });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    await f.service.acceptMail(session, { body: 'one' }); await f.clock.advance(5_000); await started;
    f.store.add({ ...session, codexSessionId: '00000000-0000-4000-8000-000000000002' });
    f.service.setMailStore(new FakeMailStore()); assert.equal(signal?.aborted, true);
    gate.resolve(); await flushAsync(); assert.equal(allowed, false);
    assert.equal((await f.mailStore.listUndelivered(session.id)).length, 1); await f.clock.advance(120_000);
    assert.equal(f.runner.writes.length, 0); f.service.stop();
  });

  it('long-poll timeout can consume a claim during a wake', async () => {
    const gate = deferred<{ status: 'unknown' }>(); let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const f = setup(undefined, async () => { entered(); return gate.promise; });
    const session = { ...nativeSession(), parentSessionId: 'parent' }; f.store.add(session); f.runner.running.add(session.id);
    const poll = await f.service.readMail(session, { peek: false, wait: 10, all: false, limit: 50 });
    assert.equal(poll.kind, 'longpoll');
    // Insert as a durable recovery record without a waiter kick.
    f.mailStore.messages.push({ id: 'persisted', ts: new Date().toISOString(), from: 'external', to: session.id, type: 'message', body: 'claimed' });
    await f.service.recoverPendingMail(session.id); await f.clock.advance(5_000); await started;
    await f.clock.advance(5_000); if (poll.kind === 'longpoll') assert.deepEqual((await poll.messages).map(m => m.id), ['persisted']);
    gate.resolve({ status: 'unknown' }); await flushAsync();
    const read = await f.service.readMail(session, { peek: false, wait: 0, all: false, limit: 50 });
    assert.equal(read.kind, 'immediate'); if (read.kind === 'immediate') assert.deepEqual(read.messages.map(m => m.id), []);
    assert.equal(f.mailStore.messages[0].deliveredVia, 'poll'); f.service.stop();
  });

  it('fences a changed native identity after the probe, then retries with the current identity', async () => {
    const gate = deferred<void>(); let entered!: () => void; const started = new Promise<void>(r => { entered = r; });
    const identities: Array<string | undefined> = [];
    const f = setup(undefined, async (session, _text, _signal, current) => {
      identities.push(session.codexSessionId); if (identities.length === 1) { entered(); await gate.promise; }
      return { status: await current?.() ? 'accepted' : 'rejected' };
    });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    await f.service.acceptMail(session, { body: 'identity test' }); await f.clock.advance(5_000); await started;
    const newId = '00000000-0000-4000-8000-000000000002'; f.store.add({ ...session, codexSessionId: newId });
    gate.resolve(); await flushAsync(); assert.equal((await f.mailStore.listUndelivered(session.id)).length, 1);
    await f.clock.advance(60_000); assert.deepEqual(identities, [session.codexSessionId, newId]);
    assert.equal(f.mailStore.messages[0].deliveredVia, undefined); f.service.stop();
  });

  it('stops an in-flight wake and leaves mail pending without scheduling a retry', async () => {
    const gate = deferred<{ status: 'accepted' }>(); let signal: AbortSignal | undefined; let count = 0;
    const f = setup(undefined, async (_s, _text, abort) => { count++; signal = abort; return gate.promise; });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    await f.service.acceptMail(session, { body: 'pending' }); await f.clock.advance(5_000);
    f.service.stop(); assert.equal(signal?.aborted, true); gate.resolve({ status: 'accepted' }); await flushAsync();
    await f.clock.advance(120_000); assert.equal(count, 1); assert.equal((await f.mailStore.listUndelivered(session.id)).length, 1);
  });

  it('does not hot-loop if acknowledgment persistence fails', async () => {
    let calls = 0; const f = setup(undefined, async () => { calls++; return { status: 'accepted' }; });
    const session = nativeSession(); f.store.add(session); f.runner.running.add(session.id);
    const mark = f.mailStore.markNudged.bind(f.mailStore); let fail = true;
    f.mailStore.markNudged = async (...args) => { if (fail) { fail = false; throw new Error('disk'); } return mark(...args); };
    await f.service.acceptMail(session, { body: 'durable' }); await f.clock.advance(5_000);
    assert.equal((await f.mailStore.listUndelivered(session.id)).length, 1); await f.clock.advance(59_999); assert.equal(calls, 1);
    await f.clock.advance(1); assert.equal(calls, 2); assert.equal(f.mailStore.messages[0].deliveredVia, undefined); f.service.stop();
  });

  it('leaves missing native ID available and prevents Codex PTY fallback while preserving other fallback', async () => {
    const f = setup(); const codex = makeSession('codex', { shellType: 'codex' }); const other = makeSession('other', { shellType: 'grok' });
    f.store.add(codex); f.store.add(other); f.runner.running.add(codex.id); f.runner.running.add(other.id);
    await f.service.acceptMail(codex, { body: 'private codex body' }); await f.service.acceptMail(other, { body: 'private grok body', from: 'bob' });
    await f.clock.advance(61_200); assert.equal(f.runner.nudgeLines().length, 1);
    assert.match(f.runner.nudgeLines()[0], /\[ftown\] 1 new mail \(1 message\) — run: ftown harness mail read/);
    assert.equal((await f.mailStore.listUndelivered(codex.id)).length, 1); f.service.stop();
  });
});

describe('MailDeliveryService native wakes', () => {
  it('healthy native plugin lease suppresses already scheduled PTY and expiry restores fallback', async () => {
    const f = setup(); const session = makeSession('claude', { shellType: 'claude', claudeSessionId: 'native-id' });
    f.store.add(session); f.runner.running.add(session.id);
    await f.service.acceptMail(session, { body: 'task' });
    await f.clock.advance(59_000);
    f.service.registerNativeWake(session, { adapter: 'claude-mod', nativeSessionId: 'native-id' });
    await f.clock.advance(30_000); await f.clock.advance(1_200);
    assert.equal(f.runner.nudgeLines().length, 1, 'lease expiry, not original timer, permits PTY');
    f.service.stop();
  });

  it('lease refreshes while native prompt is pending; stale native IDs and stopped processes cannot suppress fallback', async () => {
    const f = setup(); const session = makeSession('claude', { shellType: 'fireworks', claudeSessionId: 'native-id' });
    f.store.add(session); f.runner.running.add(session.id);
    await f.service.acceptMail(session, { body: 'task' });
    for (let i = 0; i < 15; i++) { f.service.registerNativeWake(session, { adapter: 'claude-mod', nativeSessionId: 'native-id' }); await f.clock.advance(5_000); }
    assert.equal(f.runner.writes.length, 0);
    f.store.add({ ...session, claudeSessionId: 'changed' });
    await f.clock.advance(31_200); assert.equal(f.runner.nudgeLines().length, 1);
    assert.throws(() => f.service.registerNativeWake(session, { adapter: 'claude-mod', nativeSessionId: 'wrong' }), (error: unknown) => error instanceof NativeWakeRegistrationError && error.status === 409);
    f.runner.running.delete(session.id);
    assert.throws(() => f.service.registerNativeWake(session, { adapter: 'claude-mod', nativeSessionId: 'native-id' }), /running process/);
    f.service.stop();
  });

  it('shutdown fences PTY submits already awaiting paste settle', async () => {
    const f = setup(); const session = makeSession('s', { shellType: 'grok' }); f.runner.running.add(session.id);
    const done = f.service.injectPtyLine(session, 'sender', 'pointer'); await flushAsync();
    f.service.stop(); await f.clock.advance(1_200); assert.equal(await done, false);
    assert.equal(f.runner.writes.length, 1, 'no delayed carriage return after stop');
  });
});

describe('native heartbeat parsing', () => {
  it('keeps ordinary peeks unchanged and rejects partial, malformed or destructive registrations', () => {
    assert.equal(parseNativeWakeRegistration(new URLSearchParams('peek=1')), undefined);
    const valid = 'peek=1&wait=0&adapter=claude-mod&nativeSessionId=native-id';
    assert.deepEqual(parseNativeWakeRegistration(new URLSearchParams(valid)), { adapter: 'claude-mod', nativeSessionId: 'native-id' });
    for (const query of ['adapter=claude-mod', 'nativeSessionId=native-id', valid.replace('peek=1', 'peek=0'), valid.replace('wait=0', 'wait=1'), valid.replace('claude-mod', 'unknown'), valid + '&adapter=opencode', valid.replace('native-id', 'unsafe/id')]) {
      assert.throws(() => parseNativeWakeRegistration(new URLSearchParams(query)), (error: unknown) => error instanceof NativeWakeRegistrationError && error.status === 400, query);
    }
  });
});


describe('late mail wake revalidation', () => {
    it('selects Muse identity by harness even when an unrelated Codex ID is present', async () => {
      const gate = deferred<void>(); let current: (() => Promise<boolean>) | undefined; let allowed: boolean | undefined;
      const f = setup(undefined, async (_session, _text, _signal, check) => { current = check; await gate.promise; allowed = await check?.(); return { status: 'unknown' }; });
      const session = makeSession('muse', { shellType: 'muse', museSessionId: '00000000-0000-4000-8000-000000000001', codexSessionId: 'stale-unrelated' });
      f.store.add(session); f.runner.running.add(session.id);
      await f.service.acceptMail(session, { body: 'task' }); await f.clock.advance(5_000); assert.ok(current);
      f.store.add({ ...session, museSessionId: '00000000-0000-4000-8000-000000000002' });
      gate.resolve(); await flushAsync(); assert.equal(allowed, false); assert.equal(f.runner.writes.length, 0); f.service.stop();
    });
    it('does not write a legacy pointer when the recipient becomes Codex mid-wake', async () => {
      const calls: string[] = []; const f = setup(undefined, async (_s, text) => { calls.push(text); return { status: 'accepted' }; });
      const session = makeSession('switch', { shellType: 'grok' }); f.store.add(session); f.runner.running.add(session.id);
      const read = f.mailStore.listUndelivered.bind(f.mailStore); let reads = 0;
      f.mailStore.listUndelivered = async id => { const messages = await read(id); if (++reads === 2) f.store.add({ ...session, shellType: 'codex', codexSessionId: '00000000-0000-4000-8000-000000000001' }); return messages; };
      await f.service.acceptMail(session, { body: 'body' }); await f.clock.advance(10_000);
      assert.deepEqual(f.runner.writes, []); assert.equal(calls.length, 1); assert.match(calls[0], /ftown harness mail read/); f.service.stop();
    });
    it('rechecks resumed activity during the final awaited mail scan before PTY input', async () => {
      const f = setup(); const session = makeSession('grok', { shellType: 'grok' }); f.store.add(session); f.runner.running.add(session.id);
      const read = f.mailStore.listUndelivered.bind(f.mailStore); let reads = 0;
      f.mailStore.listUndelivered = async id => { const messages = await read(id); if (++reads === 2) f.service.markAgentBusy(id); return messages; };
      await f.service.acceptMail(session, { body: 'task' }); await f.clock.advance(6_200);
      assert.equal(f.runner.writes.length, 0); f.service.stop();
    });
  });

it('post-commit notification drains a live waiter but fences a stopped recipient', async () => {
  const { store, runner, mailStore, service } = setup();
  const session = participatingSession('pr'); store.add(session); runner.running.add(session.id);
  const wait = await service.readMail(session, { wait: 20, peek: false, all: false, limit: 10 });
  assert.equal(wait.kind, 'longpoll'); if (wait.kind !== 'longpoll') throw new Error('expected waiter');
  await mailStore.append({ id: 'pr-event', ts: new Date().toISOString(), from: 'external', to: session.id, type: 'message', body: 'result' });
  store.add({ ...session, status: 'completed' }); runner.running.delete(session.id);
  await service.notifyCommittedMail(session, 'FTown PR updates', true);
  assert.equal((await mailStore.listUndelivered(session.id)).length, 1);
  store.add(session); runner.running.add(session.id);
  await service.notifyCommittedMail(session, 'FTown PR updates', true);
  assert.deepEqual((await wait.messages).map(message => message.id), ['pr-event']);
  assert.equal((await mailStore.listUndelivered(session.id)).length, 0);
  service.stop();
});

// ---------------------------------------------------------------------------
// Coordination phase A1: Nudge-once + fyi + digest + event sink
// ---------------------------------------------------------------------------

describe('MailDeliveryService nudge-once + fyi + digest', () => {
  it('five mails before a nudge fires → exactly one injection, all five stamped', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    const types = ['message', 'task', 'result', 'escalation', 'task'] as const;
    for (let i = 0; i < types.length; i++) {
      const res = await service.acceptMail(session, { body: `msg-${i}`, from: `sender-${i}`, type: types[i] });
      assert.equal(res.ok, true);
    }

    await clock.advance(6_200);
    const nudges = runner.nudgeLines();
    assert.equal(nudges.length, 1, 'all five mails coalesce into one injection');
    assert.ok(
      nudges[0].includes('[ftown] 5 new mail (2 task, 1 escalation, 1 result, 1 message) — run: ftown harness mail read'),
      `unexpected nudge text: ${nudges[0]}`,
    );
    assert.equal(mailStore.messages.length, 5);
    assert.ok(mailStore.messages.every((m) => Boolean(m.nudgedAt)), 'all five messages must be stamped with nudgedAt');
    assert.ok(mailStore.messages.every((m) => !m.deliveredAt), 'nudge does not mark messages delivered');

    await clock.advance(300_000);
    assert.equal(runner.nudgeLines().length, 1, 'never re-fires for stamped mail');
    service.stop();
  });

  it('new mail after a fired nudge while earlier mail unread → one more nudge covering only the new mail; then nothing more', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    await service.acceptMail(session, { body: 'first task', from: 'a', type: 'task' });
    await service.acceptMail(session, { body: 'first msg', from: 'b', type: 'message' });
    await clock.advance(6_200);

    assert.equal(runner.nudgeLines().length, 1);
    assert.ok(runner.nudgeLines()[0].includes('[ftown] 2 new mail (1 task, 1 message) — run: ftown harness mail read'));
    assert.equal(await mailStore.unreadCount('s1'), 2, 'earlier mail remains unread');

    // Advance past rate-limit window and send one new mail while earlier two are still unread
    await clock.advance(30_000);
    await service.acceptMail(session, { body: 'new result', from: 'c', type: 'result' });
    await clock.advance(6_200);

    assert.equal(runner.nudgeLines().length, 2, 'second nudge fires for the new mail');
    assert.ok(
      runner.nudgeLines()[1].includes('[ftown] 1 new mail (1 result) — run: ftown harness mail read'),
      `second nudge should count only the new mail, got: ${runner.nudgeLines()[1]}`,
    );
    assert.equal(await mailStore.unreadCount('s1'), 3);
    assert.ok(mailStore.messages.every((m) => Boolean(m.nudgedAt)));

    // Nothing more fires afterwards even if recovery is called or time passes
    await service.recoverPendingMail('s1');
    await clock.advance(300_000);
    assert.equal(runner.nudgeLines().length, 2);
    service.stop();
  });

  it('fyi alone → zero injections; fyi + task → one nudge counting only the task', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    const r1 = await service.acceptMail(session, { body: 'status note', from: 'a', type: 'fyi' });
    assert.equal(r1.ok, true);
    await clock.advance(120_000);
    assert.equal(runner.nudgeLines().length, 0, 'fyi alone never nudges');
    assert.equal(runner.writes.length, 0);
    assert.equal(await mailStore.unreadCount('s1'), 1);

    await service.acceptMail(session, { body: 'another fyi', from: 'a', type: 'fyi' });
    await service.acceptMail(session, { body: 'real work', from: 'a', type: 'task' });
    await clock.advance(6_200);

    assert.equal(runner.nudgeLines().length, 1);
    assert.ok(
      runner.nudgeLines()[0].includes('[ftown] 1 new mail (1 task) — run: ftown harness mail read'),
      `expected only task counted, got: ${runner.nudgeLines()[0]}`,
    );
    assert.equal(await mailStore.unreadCount('s1'), 3);

    // Next drain collects all three (both fyi + task)
    const drained = await service.readMail(session, { wait: 0, peek: false, all: false, limit: 50 });
    assert.equal(drained.kind, 'immediate');
    if (drained.kind === 'immediate') assert.equal(drained.messages.length, 3);
    assert.equal(await mailStore.unreadCount('s1'), 0);
    service.stop();
  });

  it('live long-poll waiter still receives fyi mail on arrival', async () => {
    const { store, service } = setup();
    const session = participatingSession('s1');
    store.add(session);

    const poll = await service.readMail(session, { wait: 10, peek: false, all: false, limit: 50 });
    assert.equal(poll.kind, 'longpoll');
    if (poll.kind !== 'longpoll') return;

    await service.acceptMail(session, { body: 'fyi payload', from: 'child', type: 'fyi' });
    const delivered = await poll.messages;
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].type, 'fyi');
    service.stop();
  });

  it('codex unaccepted wake → ≤ MAX_WAKE_ATTEMPTS attempts, then stamped, no further timers', async () => {
    let attempts = 0;
    const { clock, store, mailStore, runner, service } = setup(undefined, async () => {
      attempts++;
      return { status: 'rejected' };
    });
    const session = nativeSession();
    store.add(session);
    runner.running.add(session.id);

    await service.acceptMail(session, { body: 'task 1', from: 'a', type: 'task' });
    await service.acceptMail(session, { body: 'task 2', from: 'b', type: 'task' });

    await clock.advance(5_000);
    assert.equal(attempts, 1);
    await clock.advance(60_000);
    assert.equal(attempts, 2);
    await clock.advance(60_000);
    assert.equal(attempts, MAX_WAKE_ATTEMPTS);
    assert.equal(MAX_WAKE_ATTEMPTS, 3);

    // Both messages are now stamped with nudgedAt and still undelivered
    assert.equal(mailStore.messages.length, 2);
    assert.ok(mailStore.messages.every((m) => Boolean(m.nudgedAt)));
    assert.ok(mailStore.messages.every((m) => !m.deliveredAt));

    // No further timers fire even after a long time or recovery
    await service.recoverPendingMail(session.id);
    await clock.advance(600_000);
    assert.equal(attempts, MAX_WAKE_ATTEMPTS);
    service.stop();
  });

  it('recovery with all-stamped mail → no nudge', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    await mailStore.append({
      id: 'stamped-1',
      ts: new Date(0).toISOString(),
      from: 'a',
      to: 's1',
      type: 'task',
      body: 'already nudged',
      nudgedAt: new Date(0).toISOString(),
    });
    await mailStore.append({
      id: 'fyi-1',
      ts: new Date(0).toISOString(),
      from: 'a',
      to: 's1',
      type: 'fyi',
      body: 'non-waking',
    });

    await service.recoverPendingMail('s1');
    await clock.advance(120_000);
    assert.equal(runner.nudgeLines().length, 0);
    assert.equal(runner.writes.length, 0);
    service.stop();
  });

  it('nudge text includes digest when provider returns a line; omits when null/throws', async () => {
    const { clock, store, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    // 1. Provider returns a digest line
    service.setDigestProvider({
      digestFor: async (id) => (id === 's1' ? '[ftown] since 14:20: w1 working "auth"' : null),
    });
    await service.acceptMail(session, { body: 'm1', from: 'a', type: 'task' });
    await clock.advance(6_200);
    assert.equal(runner.nudgeLines().length, 1);
    assert.ok(
      runner.nudgeLines()[0].includes(
        '[ftown] 1 new mail (1 task) — run: ftown harness mail read | [ftown] since 14:20: w1 working "auth"',
      ),
      `expected digest appended, got: ${runner.nudgeLines()[0]}`,
    );

    // 2. Provider returns null
    await clock.advance(30_000);
    service.setDigestProvider({ digestFor: async () => null });
    await service.acceptMail(session, { body: 'm2', from: 'a', type: 'escalation' });
    await clock.advance(6_200);
    assert.equal(runner.nudgeLines().length, 2);
    assert.ok(runner.nudgeLines()[1].endsWith('[ftown] 1 new mail (1 escalation) — run: ftown harness mail read'));

    // 3. Provider throws
    await clock.advance(30_000);
    service.setDigestProvider({
      digestFor: async () => {
        throw new Error('digest failed');
      },
    });
    await service.acceptMail(session, { body: 'm3', from: 'a', type: 'result' });
    await clock.advance(6_200);
    assert.equal(runner.nudgeLines().length, 3);
    assert.ok(runner.nudgeLines()[2].endsWith('[ftown] 1 new mail (1 result) — run: ftown harness mail read'));
    service.stop();
  });

  it('setEventSink notifies onAccepted and swallows sink errors', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { store, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);

    const accepted: Array<{ id: string; to: string; type: string }> = [];
    service.setEventSink({
      onAccepted: async (msg, recipient) => {
        accepted.push({ id: msg.id, to: recipient.id, type: msg.type });
        throw new Error('sink error');
      },
    });

    const res = await service.acceptMail(session, { body: 'done', from: 'child', type: 'result' });
    assert.equal(res.ok, true);
    await flushAsync();
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].to, 's1');
    assert.equal(accepted[0].type, 'result');
    service.stop();
  });

  it('Muse stamps batch on accepted/unknown native wake and falls through to PTY once on rejected', async () => {
    let mode: 'accepted' | 'rejected' = 'accepted';
    let nativeCalls = 0;
    const { clock, store, mailStore, runner, service } = setup(undefined, async () => {
      nativeCalls++;
      return { status: mode };
    });
    const session = makeSession('muse', { shellType: 'muse', museSessionId: '00000000-0000-4000-8000-000000000001' });
    store.add(session);
    runner.running.add(session.id);

    // Accepted native wake stamps the batch and never falls through to PTY
    await service.acceptMail(session, { body: 'first', from: 'a', type: 'task' });
    await clock.advance(6_200);
    assert.equal(nativeCalls, 1);
    assert.equal(runner.nudgeLines().length, 0);
    assert.ok(mailStore.messages[0].nudgedAt);

    // Recovery does not re-fire for the stamped message
    await service.recoverPendingMail(session.id);
    await clock.advance(60_000);
    assert.equal(nativeCalls, 1);
    assert.equal(runner.nudgeLines().length, 0);

    // Rejected native wake is tried at most once for the batch and falls through to PTY once (after hooked legacy delay)
    mode = 'rejected';
    await service.acceptMail(session, { body: 'second', from: 'a', type: 'escalation' });
    await clock.advance(61_200);
    assert.equal(nativeCalls, 2);
    assert.equal(runner.nudgeLines().length, 1);
    assert.ok(runner.nudgeLines()[0].includes('[ftown] 1 new mail (1 escalation) — run: ftown harness mail read'));
    assert.ok(mailStore.messages[1].nudgedAt);

    await service.recoverPendingMail(session.id);
    await clock.advance(60_000);
    assert.equal(nativeCalls, 2);
    assert.equal(runner.nudgeLines().length, 1);
    service.stop();
  });

  it('PTY runner.write failure unstamps the batch and retries later to nudge exactly once', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    const realWrite = runner.write.bind(runner);
    let failFirstWrite = true;
    runner.write = (sessionId, data) => {
      if (failFirstWrite) {
        failFirstWrite = false;
        return false;
      }
      return realWrite(sessionId, data);
    };

    await service.acceptMail(session, { body: 'important task', from: 'a', type: 'task' });
    await clock.advance(5_000);
    // First attempt failed on runner.write -> batch must be unstamped
    assert.equal(runner.nudgeLines().length, 0);
    assert.equal(mailStore.messages[0].nudgedAt, undefined, 'failed PTY write must unstamp nudgedAt');

    // Scheduled retry fires and succeeds once
    await clock.advance(6_200);
    assert.equal(runner.nudgeLines().length, 1);
    assert.ok(mailStore.messages[0].nudgedAt, 'retry stamps nudgedAt on success');

    // Never fires again for the stamped batch
    await clock.advance(120_000);
    assert.equal(runner.nudgeLines().length, 1);
    service.stop();
  });

  it('Muse stamps batch BEFORE wake call, reuses stamp on PTY fall-through without second markNudged, and unstamps if neither fires', async () => {
    let stampedDuringWake = false;
    let mode: 'accepted' | 'rejected' = 'rejected';
    const { clock, store, mailStore, runner, service } = setup(undefined, async () => {
      stampedDuringWake = Boolean(mailStore.messages.at(-1)?.nudgedAt);
      return { status: mode };
    });
    const session = makeSession('muse', { shellType: 'muse', museSessionId: '00000000-0000-4000-8000-000000000001' });
    store.add(session);
    runner.running.add(session.id);

    let markNudgedCalls = 0;
    const origMarkNudged = mailStore.markNudged.bind(mailStore);
    mailStore.markNudged = async (id, ids, token) => {
      markNudgedCalls++;
      return origMarkNudged(id, ids, token);
    };

    // Case 1: Wake rejected when legacyReadyAt is already reached -> reuses Muse stamp on PTY fall-through without second markNudged
    await service.acceptMail(session, { body: 'm1', from: 'a', type: 'task' });
    await clock.advance(5_000);
    assert.equal(stampedDuringWake, true, 'batch must be stamped before nativeWake executes');
    assert.equal(mailStore.messages[0].nudgedAt, undefined, 'unstamped while deferring for legacyWait');
    await clock.advance(56_200);
    assert.equal(runner.nudgeLines().length, 1);
    assert.ok(mailStore.messages[0].nudgedAt);

    // Next mail with legacyReadyAt satisfied in the same turn when rejected (or tested via second mail after hooked delay):
    // Case 2: Wake rejected AND PTY fails -> batch is unstamped so it is not stranded, and retry uses PTY only
    await clock.advance(30_000);
    const realWrite = runner.write.bind(runner);
    let failWrite = true;
    runner.write = (sid, data) => {
      if (failWrite) {
        failWrite = false;
        return false;
      }
      return realWrite(sid, data);
    };
    await service.acceptMail(session, { body: 'm2', from: 'a', type: 'escalation' });
    await clock.advance(60_000);
    assert.equal(mailStore.messages[1].nudgedAt, undefined, 'unstamped when both Muse wake and PTY fall-through fail');

    // Retry uses PTY only and stamps when write succeeds
    await clock.advance(6_200);
    assert.ok(mailStore.messages[1].nudgedAt, 'stamped when PTY retry succeeds');
    assert.equal(runner.nudgeLines().length, 2);
    service.stop();
  });

  it('Codex not-running re-arms with busy re-check delay counted against MAX_WAKE_ATTEMPTS, then stamps and stops', async () => {
    let wakeCalls = 0;
    const { clock, store, mailStore, service } = setup(undefined, async () => {
      wakeCalls++;
      return { status: 'accepted' };
    });
    const session = nativeSession();
    store.add(session);
    // Runner is NOT running

    await service.acceptMail(session, { body: 'offline codex work', from: 'a', type: 'task' });
    // Attempt 1 at t=5s (not running)
    await clock.advance(5_000);
    assert.equal(mailStore.messages[0].nudgedAt, undefined);
    // Attempt 2 at t=65s (not running)
    await clock.advance(60_000);
    assert.equal(mailStore.messages[0].nudgedAt, undefined);
    // Attempt 3 at t=125s (not running -> hits MAX_WAKE_ATTEMPTS = 3, stamps and stops)
    await clock.advance(60_000);
    assert.equal(wakeCalls, 0);
    assert.ok(mailStore.messages[0].nudgedAt, 'stamped after MAX_WAKE_ATTEMPTS not-running checks');

    // No further timers fire
    await clock.advance(600_000);
    assert.equal(wakeCalls, 0);
    service.stop();
  });

  it('notePluginHandoff captures batch ids at handoff time, stamps those awaited, and logs errors', async (t) => {
    const errLog = t.mock.method(console, 'error', () => {});
    const { store, mailStore, service } = setup();
    const session = makeSession('s1', { shellType: 'opencode', opencodeSessionId: 'native-id' });
    store.add(session);

    await service.acceptMail(session, { body: 'm1', from: 'a', type: 'task' });
    await service.acceptMail(session, { body: 'm2', from: 'a', type: 'fyi' });
    assert.equal(mailStore.messages[0].nudgedAt, undefined);

    await service.notePluginHandoff('s1');
    assert.ok(mailStore.messages[0].nudgedAt, 'waking mail present at handoff time is stamped');
    assert.equal(mailStore.messages[1].nudgedAt, undefined, 'fyi mail is not stamped');

    // Error during markNudged is caught and logged
    await service.acceptMail(session, { body: 'm3', from: 'a', type: 'message' });
    mailStore.markNudged = async () => {
      throw new Error('disk full');
    };
    await service.notePluginHandoff('s1');
    assert.ok(errLog.mock.calls.length >= 1, 'handoff stamp error is logged');
    service.stop();
  });

  it('accepted muse wake + busy afterwards → stays stamped, no second nudge', async () => {
    let nativeCalls = 0;
    const { clock, store, mailStore, runner, service } = setup(undefined, async (session) => {
      nativeCalls++;
      // Agent becomes busy during/right after nativeWake before wakeSession finishes
      service.markAgentBusy(session.id);
      return { status: 'accepted' };
    });
    const session = makeSession('muse', { shellType: 'muse', museSessionId: '00000000-0000-4000-8000-000000000001' });
    store.add(session);
    runner.running.add(session.id);

    await service.acceptMail(session, { body: 'wake once', from: 'a', type: 'task' });
    await clock.advance(5_000);

    assert.equal(nativeCalls, 1);
    const stampAfterAccept = mailStore.messages[0].nudgedAt;
    assert.ok(stampAfterAccept, 'message must stay stamped after accepted muse wake even if agent is now busy');

    // Agent later goes idle and time advances past hooked + busy recheck intervals
    service.markAgentIdle(session.id);
    await service.recoverPendingMail(session.id);
    await clock.advance(180_000);

    assert.equal(nativeCalls, 1, 'no second native wake');
    assert.equal(runner.nudgeLines().length, 0, 'no fallback PTY nudge');
    assert.equal(mailStore.messages[0].nudgedAt, stampAfterAccept);
    service.stop();
  });

  it('PTY write failing forever → exactly MAX_WAKE_ATTEMPTS attempts then stamped and no timers', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'grok' });
    store.add(session);
    runner.running.add('s1');

    let writeAttempts = 0;
    runner.write = () => {
      writeAttempts++;
      return false;
    };

    await service.acceptMail(session, { body: 'persistent failure', from: 'a', type: 'task' });

    // Attempt 1 at t=5s -> fails, unstamped
    await clock.advance(5_000);
    assert.equal(writeAttempts, 1);
    assert.equal(mailStore.messages[0].nudgedAt, undefined);

    // Attempt 2 at t=10s -> fails, unstamped
    await clock.advance(5_000);
    assert.equal(writeAttempts, 2);
    assert.equal(mailStore.messages[0].nudgedAt, undefined);

    // Attempt 3 (MAX_WAKE_ATTEMPTS) at t=15s -> fails, stays stamped and schedules no more timers
    await clock.advance(5_000);
    assert.equal(writeAttempts, MAX_WAKE_ATTEMPTS);
    assert.ok(mailStore.messages[0].nudgedAt, 'batch stays stamped after MAX_WAKE_ATTEMPTS failures');

    // Advance far into the future -> no more attempts or timers
    await clock.advance(600_000);
    assert.equal(writeAttempts, MAX_WAKE_ATTEMPTS);
    assert.ok(mailStore.messages[0].nudgedAt);
    service.stop();
  });

  it('token mismatch → unmark no-op', async () => {
    const { mailStore } = setup();
    await mailStore.append({
      id: 'm1',
      ts: new Date(0).toISOString(),
      from: 'a',
      to: 's1',
      type: 'task',
      body: 'token test',
    });

    const tokenA = '2026-01-01T00:00:00.000Z#aaaaaa';
    const tokenB = '2026-01-01T00:00:01.000Z#bbbbbb';

    const stamped = await mailStore.markNudged('s1', ['m1'], tokenA);
    assert.equal(stamped.length, 1);
    assert.equal(mailStore.messages[0].nudgedAt, tokenA);

    // Mismatched token cannot clear tokenA
    const unmarkedWrong = await mailStore.unmarkNudged('s1', ['m1'], tokenB);
    assert.deepEqual(unmarkedWrong, []);
    assert.equal(mailStore.messages[0].nudgedAt, tokenA);

    // Matching token clears tokenA
    const unmarkedRight = await mailStore.unmarkNudged('s1', ['m1'], tokenA);
    assert.equal(unmarkedRight.length, 1);
    assert.equal(mailStore.messages[0].nudgedAt, undefined);
  });

  it('handoff vs PTY race → no re-nudge', async () => {
    const { clock, store, mailStore, runner, service } = setup();
    const session = makeSession('s1', { shellType: 'opencode', opencodeSessionId: 'native-id' });
    store.add(session);
    runner.running.add('s1');

    // Pause wakeSession right before its final markNudged/injectPtyLine so notePluginHandoff races it,
    // and make the racing PTY write fail so wakeSession tries to unstamp its own token.
    const realLoadSession = store.loadSession.bind(store);
    let loadCalls = 0;
    let handoffPromise: Promise<void> | undefined;
    store.loadSession = async (id) => {
      loadCalls++;
      const res = await realLoadSession(id);
      if (loadCalls === 2) {
        handoffPromise = service.notePluginHandoff(id);
        await handoffPromise;
      }
      return res;
    };

    const realWrite = runner.write.bind(runner);
    let failFirstWrite = true;
    runner.write = (sid, data) => {
      if (failFirstWrite) {
        failFirstWrite = false;
        return false;
      }
      return realWrite(sid, data);
    };

    await service.acceptMail(session, { body: 'race mail', from: 'a', type: 'task' });
    // Advance past hooked delay so wakeSession runs and races with notePluginHandoff
    await clock.advance(60_000);
    if (handoffPromise) await handoffPromise;

    assert.ok(mailStore.messages[0].nudgedAt, 'message stays stamped with handoff token despite racing PTY path');
    assert.equal(runner.nudgeLines().length, 0, 'no PTY nudge during handoff race');

    // Advance clock well past retry windows -> no re-nudge fires
    await clock.advance(300_000);
    assert.equal(runner.nudgeLines().length, 0, 'no re-nudge after handoff vs PTY race');
    assert.ok(mailStore.messages[0].nudgedAt);
    service.stop();
  });

  it('rejected muse wake + busy afterwards → unstamps, schedules busy recheck, and later fires exactly one PTY nudge', async () => {
    let nativeCalls = 0;
    const { clock, store, mailStore, runner, service } = setup(undefined, async (session) => {
      nativeCalls++;
      // Agent becomes busy during nativeWake, which then rejects
      service.markAgentBusy(session.id);
      return { status: 'rejected' };
    });
    const session = makeSession('muse', { shellType: 'muse', museSessionId: '00000000-0000-4000-8000-000000000001' });
    store.add(session);
    runner.running.add(session.id);

    await service.acceptMail(session, { body: 'fallback after busy', from: 'a', type: 'task' });
    await clock.advance(5_000);

    assert.equal(nativeCalls, 1);
    assert.equal(mailStore.messages[0].nudgedAt, undefined, 'rejected muse wake while busy must unstamp');
    assert.equal(runner.nudgeLines().length, 0);

    // Agent finishes turn and goes idle; scheduled busy re-check fires at +60s and uses PTY path
    service.markAgentIdle(session.id);
    await clock.advance(61_200);

    assert.equal(nativeCalls, 1, 'Muse native wake is not retried for the same batch');
    assert.equal(runner.nudgeLines().length, 1, 'later fires exactly one PTY nudge');
    assert.ok(runner.nudgeLines()[0].includes('[ftown] 1 new mail (1 task) — run: ftown harness mail read'));
    assert.ok(mailStore.messages[0].nudgedAt, 'batch is stamped after PTY nudge');

    // No further nudges fire
    await clock.advance(300_000);
    assert.equal(nativeCalls, 1);
    assert.equal(runner.nudgeLines().length, 1);
    service.stop();
  });
});
