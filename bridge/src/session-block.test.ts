import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AttentionStore } from './attention-store.js';
import { SessionFailureMonitor } from './session-block.js';
import { SessionStore } from './session-store.js';
import type { Session } from './types.js';
import { AUTOMATION_REMOVED_MESSAGE } from './wire-types.js';

interface SentMail { to: string; from: string; type: string; body: string; idempotencyKey?: string }
interface Attention { sessionId: string; title: string; message: string; notificationId: string }

function session(partial: Partial<Session> & Pick<Session, 'id'>): Session {
  return {
    name: partial.id,
    command: 'muse',
    status: 'running',
    bridgeId: 'bridge',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    shellType: 'muse',
    ...partial,
  };
}

function harness() {
  const sessions = new Map<string, Session>();
  const mail: SentMail[] = [];
  const attention: Attention[] = [];
  let now = new Date('2026-01-01T12:00:00.000Z');
  let mailOk = true;
  let activity: 'thinking' | 'tool_use' | 'idle' | 'unknown' = 'unknown', activeAt: string | undefined, question = false, screen = '';
  let mailCalls = 0;
  const acceptedKeys: Array<string | undefined> = [];
  const deps = {
    loadSession: async (id) => {
      const found = sessions.get(id);
      return found ? structuredClone(found) : null;
    },
    loadActivity: async () => ({ state: activity, lastActivityAt: activeAt, waiting: question }),
    loadScreen: async () => screen,
    saveSession: async (next) => { sessions.set(next.id, structuredClone(next)); },
    publishSession: async () => {},
    withSessionWrite: async (_id, task) => { await task(); },
    listMail: async (id) => mail.filter((item) => item.to === id),
    acceptMail: async (parent, body) => {
      mailCalls += 1;
      acceptedKeys.push(body.idempotencyKey);
      if (!mailOk) return { ok: false, error: 'down' };
      if (body.idempotencyKey !== undefined && !mail.some((existing) => existing.to === parent.id && existing.idempotencyKey === body.idempotencyKey)) {
        mail.push({ to: parent.id, from: body.from, type: body.type, body: body.body, idempotencyKey: body.idempotencyKey });
      }
      return { ok: true };
    },
    recordAttention: async (sessionId, input) => {
      attention.push({ sessionId, title: input.title, message: input.message, notificationId: input.notificationId });
      return true;
    },
    now: () => now,
    debounceMs: 60_000,
  };
  const monitor = new SessionFailureMonitor(deps);
  return {
    sessions,
    mail,
    attention,
    monitor,
    deps,
    mailCalls: () => mailCalls,
    acceptedKeys,
    setNow(next: Date) { now = next; },
    setMailOk(ok: boolean) { mailOk = ok; },
    setActivity(next: typeof activity, at?: Date) { activity = next; activeAt = at?.toISOString(); },
    setScreen(next: string, asking = false) { screen = next; question = asking; },
  };
}

test('a running usage limit mails the parent once and keeps the session running', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent', shellType: 'shell', command: 'zsh' }));
  h.sessions.set('child', session({
    id: 'child',
    name: 'worker',
    parentSessionId: 'parent',
    workingDir: '/work/child',
    pullRequestUrl: 'https://github.com/owner/repo/pull/7',
    worktree: { repoRoot: '/work', path: '/work/child', branch: 'ftown/worker', base: 'main', createdByBridge: true },
  }));
  h.sessions.get('parent')!.plan = {
    seq: 2,
    items: [{ id: 'p2', title: 'Ship the limit notice', after: [], priority: 1, state: 'started', sessionId: 'child', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
  };
  h.monitor.observe('child', 'Usage limit reached\nresets at 9:00 PM\n');
  await h.monitor.flush('child');
  await h.monitor.flush('child');
  const child = h.sessions.get('child')!;
  assert.equal(child.status, 'running');
  assert.equal(child.errorReason, undefined);
  assert.equal(child.block?.reason, 'usage_limit');
  assert.ok(child.block?.resetAt);
  assert.ok(child.block?.notifiedAt);
  assert.match(child.lastError ?? '', /usage_limit/);
  assert.equal(h.mail.length, 1);
  assert.equal(h.mail[0].type, 'escalation');
  assert.equal(h.mail[0].from, 'child');
  assert.equal(h.mail[0].to, 'parent');
  assert.match(h.mail[0].body, /reason: usage_limit/);
  assert.match(h.mail[0].body, /resetAt: /);
  assert.match(h.mail[0].body, /worktree: \/work\/child/);
  assert.match(h.mail[0].body, /pullRequest: https:\/\/github.com\/owner\/repo\/pull\/7/);
  assert.match(h.mail[0].body, /planItem: p2 Ship the limit notice/);
  assert.match(h.mail[0].body, /Usage limit reached/);
  assert.equal(h.mailCalls(), 1);
  assert.equal(h.mail[0].idempotencyKey, `session-block:child:${child.block?.transitionKey}`);
});

test('a block whose mail is only queued for an unreachable manager also reaches the human', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent', bridgeId: 'elsewhere' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', parentBridgeId: 'elsewhere' }));
  let mailed = 0;
  h.deps.acceptMail = async () => { mailed++; return { ok: true, queued: true }; };
  h.monitor.observe('child', 'Usage limit reached\nresets at 9:00 PM\n');
  await h.monitor.flush('child');
  assert.equal(mailed, 1);
  assert.deepEqual(h.attention.map(item => [item.sessionId, item.title]), [['child', 'Session blocked']]);
});

test('a restart after durable mail append retries with the same transition key and does not duplicate escalation', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent' }));
  h.deps.loadTerminalTail = async () => 'Usage limit reached\nresets at 9:00 PM\n';

  const save = h.deps.saveSession;
  let crashAfterSend = true;
  h.deps.saveSession = async (next) => {
    if (crashAfterSend && next.block?.notifiedAt) {
      crashAfterSend = false;
      throw new Error('simulated crash after mail append');
    }
    await save(next);
  };
  h.monitor.observe('child', 'Usage limit reached\nresets at 9:00 PM\n');
  await assert.rejects(() => h.monitor.flush('child'), /simulated crash after mail append/);
  assert.equal(h.mail.length, 1);
  assert.equal(h.sessions.get('child')?.block?.notifiedAt, undefined);

  const restarted = new SessionFailureMonitor(h.deps);
  await restarted.flush('child');
  assert.ok(h.acceptedKeys[0]);
  assert.equal(h.acceptedKeys[1], h.acceptedKeys[0]);
  assert.equal(h.mail.length, 1);
  assert.equal(h.mailCalls(), 2);
  assert.ok(h.sessions.get('child')?.block?.notifiedAt);
});

test('a tmux capability sequence before a limit phrase still blocks', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child' }));
  h.monitor.observe('child', '\x1b=\x1b(B\x1b>\x1b[?1;2c\x1b>\x1b[?qUsage limit reached\nresets at 9:00 PM\n');
  await h.monitor.flush('child');
  const child = h.sessions.get('child')!;
  assert.equal(child.block?.reason, 'usage_limit');
  assert.ok(child.block?.resetAt);
});

test('gh help and documentation auth wording do not block a running Claude session', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  h.monitor.observe('child', 'gh --help\n auth Authenticate gh and git with GitHub\ngit status\nDocs: Please run /login for auth setup\n');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block, undefined);
  assert.equal(h.attention.length, 0);
});

test('live auth output is ignored while the agent is thinking or using a tool', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  h.setActivity('thinking');
  h.monitor.observe('child', 'Invalid API key · Please run /login\n');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block, undefined);
  assert.equal(h.attention.length, 0);
  h.setActivity('idle');
  h.monitor.observe('child', 'Invalid API key · Please run /login\n');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block?.reason, 'auth');
  assert.equal(h.attention.length, 1);
});

test('a later error is a new transition and mails again', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent' }));
  h.monitor.observe('child', 'Usage limit reached\n');
  await h.monitor.flush('child');
  const running = h.sessions.get('child')!;
  running.status = 'error';
  h.sessions.set('child', running);
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1' });
  const child = h.sessions.get('child')!;
  assert.equal(h.mail.length, 2);
  assert.equal(child.exitCode, 1);
  assert.equal(child.block?.exitCode, 1);
  assert.equal(child.errorReason, child.lastError);
  assert.ok(child.errorReason);
  assert.notEqual(child.block?.transitionKey, 'usage_limit||running');
});

test('a clean exit that already reported a result does not send exited', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent' }));
  h.monitor.observe('child', 'Usage limit reached\nresets at 9:00 PM\n');
  await h.monitor.flush('child');
  h.mail.push({ to: 'parent', from: 'child', type: 'result', body: 'done' });
  const current = h.sessions.get('child')!;
  current.status = 'completed';
  h.sessions.set('child', current);
  await h.monitor.settle('child', { kind: 'completed', message: 'Process exited with code 0' });
  assert.equal(h.mail.filter((item) => item.type === 'escalation').length, 1);
  assert.equal(h.sessions.get('child')!.block, undefined);
});

test('a completed shell is not a failure and raises no attention', async () => {
  const h = harness();
  h.sessions.set('solo', session({ id: 'solo', shellType: 'shell', command: 'zsh', status: 'completed' }));
  h.monitor.observe('solo', 'user% \n[lost tty]\n');
  await h.monitor.flush('solo');
  await h.monitor.settle('solo', { kind: 'completed', message: 'Process exited with code 0' });
  const solo = h.sessions.get('solo')!;
  assert.equal(solo.block, undefined);
  assert.equal(solo.lastError, undefined);
  assert.equal(h.attention.length, 0);
  assert.equal(h.mail.length, 0);
});

test('an exit without a result is a failure with a non-empty reason', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', status: 'completed' }));
  await h.monitor.settle('child', { kind: 'completed' });
  const child = h.sessions.get('child')!;
  assert.equal(child.block?.reason, 'exited');
  assert.equal(child.exitCode, undefined);
  assert.match(child.lastError ?? '', /without a result/);
  assert.equal(h.mail.length, 1);
  assert.match(h.mail[0].body, /reason: exited/);
});

test('an error with no exit code stores a reason instead of nulls', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', status: 'error' }));
  await h.monitor.settle('child', { kind: 'error', message: 'tmux session ended without recording an exit code' });
  const child = h.sessions.get('child')!;
  assert.equal(child.block?.reason, 'crashed');
  assert.equal(child.exitCode, undefined);
  assert.equal(child.block?.exitCode, undefined);
  assert.match(child.lastError ?? '', /exit code unavailable/);
  assert.equal(child.errorReason, child.lastError);
  assert.equal(JSON.parse(JSON.stringify(child)).exitCode, undefined);
});

test('a session with no parent raises one human attention item', async () => {
  const h = harness();
  h.sessions.set('solo', session({ id: 'solo', status: 'error' }));
  await h.monitor.settle('solo', { kind: 'error', message: 'Process exited with code 2' });
  await h.monitor.settle('solo', { kind: 'error', message: 'Process exited with code 2' });
  assert.equal(h.mail.length, 0);
  assert.equal(h.attention.length, 1);
  assert.equal(h.attention[0].title, 'Session blocked');
  assert.match(h.attention[0].notificationId, /^block:solo:crashed\|/);
  assert.ok(h.sessions.get('solo')!.block?.notifiedAt);
});

test('a failed report is retried after the backoff, not on the next tick', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', status: 'error' }));
  h.setMailOk(false);
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(h.mailCalls(), 1);
  assert.equal(h.sessions.get('child')!.block?.notifiedAt, undefined);
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(h.mailCalls(), 1);
  h.setMailOk(true);
  h.setNow(new Date('2026-01-01T12:00:06.000Z'));
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(h.mailCalls(), 2);
  assert.equal(h.mail.length, 1);
  assert.ok(h.sessions.get('child')!.block?.notifiedAt);
});

test('automation retirement is not a harness failure', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', status: 'error', errorReason: AUTOMATION_REMOVED_MESSAGE }));
  await h.monitor.settle('child', { kind: 'error', message: AUTOMATION_REMOVED_MESSAGE });
  assert.equal(h.sessions.get('child')!.block, undefined);
  assert.equal(h.mail.length, 0);
  assert.equal(h.attention.length, 0);
});


test('fresh healthy output clears a recorded auth block without rescanning old log', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  h.deps.loadTerminalTail = async () => 'Please run /login\n';
  h.monitor.observe('child', 'Please run /login\n');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block?.reason, 'auth');
  h.monitor.observe('child', 'Working on the requested task\n');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block, undefined);
  h.monitor.observe('child', 'More work\n');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block, undefined);
});

test('expired blocks are removed at startup using the injected clock', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', block: { reason: 'crashed', screenTail: '', detectedAt: '2025-12-20T00:00:00.000Z', transitionKey: 'crashed||error' } }));
  await h.monitor.expire('child');
  assert.equal(h.sessions.get('child')?.block, undefined);
});

const LIMIT = "You've hit your session limit · resets 9:00pm";

test('a turn that failed on a limit blocks the session, whatever its text says', async () => {
  for (const [error, message, reason] of [
    ['rate_limit', LIMIT, 'usage_limit'],
    ['rate_limit', 'API Error: Server is temporarily limiting requests (not your usage limit)', 'rate_limit'],
    ['rate_limit', 'Limite atingido', 'rate_limit'],
    ['billing_error', 'Something about money', 'usage_limit'],
    ['authentication_failed', 'Please log in', 'auth'],
    ['server_error', 'API Error: 529', undefined],
    ['unknown', LIMIT, 'usage_limit'],
  ] as const) {
    const h = harness();
    h.sessions.set('parent', session({ id: 'parent' }));
    h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', shellType: 'claude' }));
    h.setActivity('idle');
    await h.monitor.turnFailed('child', error, message);
    assert.equal(h.sessions.get('child')?.block?.reason, reason, message);
    assert.equal(h.mail.length, reason ? 1 : 0);
    if (reason) assert.ok(h.mail[0].body.includes(message));
  }
});

test('a usage limit stays until the agent works again, not until the prompt is redrawn', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  h.setActivity('idle');
  await h.monitor.turnFailed('child', 'rate_limit', LIMIT);
  const show = async (text: string) => { h.monitor.observe('child', text); await h.monitor.flush('child'); return h.sessions.get('child')?.block?.reason; };
  assert.equal(await show('> \n? for shortcuts\n'), 'usage_limit');
  await h.monitor.turnFailed('child', 'authentication_failed', 'Please run /login');
  assert.equal(await show('> \n'), 'auth', 'an expired login too');
  // A hook of the failed turn may arrive late.
  h.setNow(new Date('2026-01-01T12:00:00.500Z'));
  await h.monitor.agentWorks('child', 'ended');
  assert.equal(h.sessions.get('child')?.block?.reason, 'auth');
  h.setNow(new Date('2026-01-01T12:00:05.000Z'));
  await h.monitor.agentWorks('child', 'prompt');
  assert.equal(h.sessions.get('child')?.block?.reason, 'auth', 'a prompt does not prove that the login works');
  await h.monitor.agentWorks('child', 'ended');
  assert.equal(h.sessions.get('child')?.block, undefined);
  assert.equal(h.sessions.get('child')?.lastError, undefined);
});

test('failed attempts in a row give one mail, until a turn ends well or an hour has passed', async () => {
  for (const [error, message] of [['authentication_failed', 'Please run /login'], ['billing_error', 'Credit balance is too low'], ['rate_limit', 'API Error: Request rejected (429)'], ['rate_limit', LIMIT]] as const) {
    const h = harness();
    h.sessions.set('parent', session({ id: 'parent' }));
    h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', shellType: 'claude' }));
    h.setActivity('idle');
    let now = Date.parse('2026-01-01T12:00:00.000Z');
    const attempt = async (minutes: number) => {
      now += minutes * 60_000; h.setNow(new Date(now));
      await h.monitor.agentWorks('child', 'prompt');
      await h.monitor.turnFailed('child', error, message);
      assert.ok(h.sessions.get('child')?.block, 'each attempt leaves the session blocked');
      return h.mail.length;
    };
    for (let i = 0; i < 5; i++) {
      assert.equal(await attempt(0.5), 1, message);
      h.setNow(new Date(now + 500));
      await h.monitor.agentWorks('child', 'ended');
      assert.ok(h.sessions.get('child')?.block, 'a late hook of the failed turn is no turn that ended well');
    }
    now += 60_000; h.setNow(new Date(now));
    await h.monitor.agentWorks('child', 'tool');
    assert.equal(h.sessions.get('child')?.block, undefined);
    assert.equal(await attempt(0.5), 1, 'a tool that ran is no turn that ended well');
    const timed = message === LIMIT;
    now += 60_000; h.setNow(new Date(now));
    await h.monitor.agentWorks('child', 'ended');
    assert.equal(await attempt(0.5), timed ? 1 : 2, 'after a good turn it is another one, unless the time shows that it is the same');
    assert.equal(await attempt(59), timed ? 1 : 2);
    // A login block stays through every prompt, so it is still the same block.
    assert.equal(await attempt(2), timed ? 1 : error === 'authentication_failed' ? 2 : 3, 'after an hour');
  }
});

test('an idle Claude that writes about a limit is not blocked', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  h.setActivity('idle');
  h.monitor.observe('child', `  ${LIMIT}\n`);
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block, undefined);
});

test('a session that waits for its model but fell silent under a limit is blocked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const silent = async (shellType: 'codex' | 'claude' | 'grok', screen: string, options: { asking?: boolean; later?: string; tool?: boolean } = {}) => {
    const h = harness();
    h.sessions.set('child', session({ id: 'child', shellType }));
    h.setActivity(options.tool ? 'tool_use' : 'thinking');
    h.setScreen(screen, options.asking);
    h.monitor.observe('child', 'x');
    await h.monitor.flush('child');
    t.mock.timers.tick(14_999); await settle();
    assert.equal(h.sessions.get('child')?.block, undefined);
    if (options.later) h.monitor.observe('child', options.later);
    t.mock.timers.tick(1); await settle();
    return h.sessions.get('child')?.block?.reason;
  };
  const prompt = '\n\n› Ask anything\n\n  gpt · 80% context left\n';
  const limit = "■ You've hit your usage limit. Visit the settings page or try\n  again at 3:05 PM.";
  assert.equal(await silent('codex', 'done' + '\n\n' + limit + prompt), 'usage_limit');
  assert.equal(await silent('claude', `❯ go on\n  ⎿  ${LIMIT}\n     /upgrade to increase your usage limit\n\n────────\n❯ \n────────\n  ? for shortcuts`), 'usage_limit');
  assert.equal(await silent('codex', limit + prompt, { later: 'spinner' }), undefined, 'it still works');
  assert.equal(await silent('codex', limit + prompt, { asking: true }), undefined, 'it waits for an answer');
  assert.equal(await silent('codex', limit + prompt, { tool: true }), undefined, 'a silent command is no limit');
  assert.equal(await silent('codex', limit + '\n\nmore output' + prompt), undefined, 'the limit is not the last output');
  assert.equal(await silent('grok', 'log line 1\nUsage limit reached' + prompt), undefined, 'the last line of a longer output');
  assert.equal(await silent('codex', limit), undefined, 'no prompt');
  assert.equal(await silent('codex', 'running a long build' + prompt), undefined);
});

test('an idle agent of another harness is blocked only by a line marked as an error', async () => {
  const show = async (shellType: 'codex' | 'grok' | 'muse', text: string, screen = `${text}\n› \n`) => {
    const h = harness();
    h.setScreen(screen);
    h.sessions.set('child', session({ id: 'child', shellType }));
    h.setActivity('idle');
    h.monitor.observe('child', text);
    await h.monitor.flush('child');
    return h.sessions.get('child')?.block?.reason;
  };
  for (const shell of ['codex', 'grok', 'muse'] as const) for (const text of ['Usage limit reached', '  usage limit reached.', 'Error: rate limit exceeded', "You've hit your usage limit."]) {
    assert.equal(await show(shell, `${text}\n`), undefined, `${shell}: ${text}`);
  }
  const limit = "■ You've hit your usage limit. Try again at 3:05 PM.";
  assert.equal(await show('codex', `${limit}\n`), 'usage_limit');
  assert.equal(await show('codex', `${limit}\n`, `${limit}\n\n› go on\n\n• All done.\n\n› \n`), undefined, 'a redraw shows the limit of an earlier turn');
});

test('a finished note does not hide a silent limit, an open question does, in both orders', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-silent-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const finished = { title: 'Work complete', message: 'All the files are in the shared folder.' };
  const question = { title: 'Input needed', message: 'Which colour do you want?' };
  const cases = [{ open: [finished], blocked: true }, { open: [finished, question], blocked: false }, { open: [question, finished], blocked: false }, { open: [question], blocked: false }];
  for (const [index, { open, blocked }] of cases.entries()) {
    const id = `child${index}`;
    mkdirSync(join(root, id));
    const store = new AttentionStore(name => join(root, name));
    t.after(() => store.stopNotifications());
    for (const [i, notice] of open.entries()) await store.record(id, 'Notification', { notification_type: 'agent_needs_input', notification_id: `n${i}`, ...notice });
    // Mail starts a turn: it answers nothing.
    await store.record(id, 'UserPromptSubmit', { prompt: '[ftown mail] go on' }, { promptOrigin: 'injected' });
    const h = harness();
    const activity = await store.waitingActivity(id);
    assert.equal(activity.state, 'thinking');
    assert.equal((await store.list(id, { actionableOnly: true })).events.length, open.length);
    h.deps.loadActivity = async () => activity;
    h.sessions.set('parent', session({ id: 'parent' }));
    h.sessions.set(id, session({ id, parentSessionId: 'parent', shellType: 'codex' }));
    h.setScreen("■ You've hit your usage limit. Try again at 3:05 PM.\n\n› Ask anything\n");
    t.mock.timers.enable({ apis: ['setTimeout'] });
    h.monitor.observe(id, 'x');
    await h.monitor.flush(id);
    t.mock.timers.tick(15_000);
    for (let i = 0; i < 40; i++) await Promise.resolve();
    t.mock.timers.reset();
    const name = open.map(notice => notice.title).join(', ');
    assert.equal(h.sessions.get(id)?.block?.reason, blocked ? 'usage_limit' : undefined, name);
    assert.equal(h.mail.length, blocked ? 1 : 0, name);
  }
});

test('the notice of a block closes when a turn ends well, and never hides the next limit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-block-notice-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'solo'));
  const pushed: string[] = [];
  const store = new AttentionStore(name => join(root, name), 500, (_id, notice) => { pushed.push(notice.title); });
  t.after(() => store.stopNotifications());
  const h = harness();
  h.deps.loadActivity = id => store.waitingActivity(id);
  h.deps.recordAttention = async (id, input) => !!await store.record(id, 'Notification',
    { notification_type: 'agent_needs_input', title: input.title, message: input.message, notification_id: input.notificationId }, { blockNotice: true });
  h.deps.closeBlockNotices = async (id) => { await store.closeBlockNotices(id); };
  h.sessions.set('solo', session({ id: 'solo', shellType: 'codex' }));
  const open = async () => (await store.list('solo', { actionableOnly: true })).events;
  const blocked = () => h.sessions.get('solo')?.block?.reason;
  let now = Date.parse('2026-01-01T12:00:00.000Z');
  const later = () => { now += 60_000; h.setNow(new Date(now)); };
  const prompt = async () => { later(); await store.record('solo', 'UserPromptSubmit', { prompt: 'go on' }); await h.monitor.agentWorks('solo', 'prompt'); };
  const endsWell = async () => { later(); await store.record('solo', 'Stop', {}); await h.monitor.agentWorks('solo', 'ended'); };
  const silentLimit = async () => {
    await prompt();
    h.setScreen("■ You've hit your usage limit.\n\n› Ask anything\n");
    assert.equal(blocked(), undefined, 'new work lifts the mark');
    // The silent check reads files, so it is awaited itself instead of a mocked timer.
    await (h.monitor as unknown as { checkSilent(id: string): Promise<void> }).checkSilent('solo');
    assert.equal(blocked(), 'usage_limit');
  };
  await silentLimit();
  const [first] = await open();
  assert.equal(first.title, 'Session blocked');
  // A hook of the failed turn that comes in late, half a second after the block, ends neither the block nor its notice.
  h.setNow(new Date(now + 500));
  await h.monitor.agentWorks('solo', 'ended');
  assert.equal(blocked(), 'usage_limit');
  assert.deepEqual((await open()).map(item => item.id), [first.id]);
  await silentLimit();
  assert.deepEqual((await open()).map(item => item.id), [first.id], 'the person still sees the notice after a second failure');
  assert.equal(pushed.length, 1);

  await prompt(); await endsWell();
  assert.deepEqual(await open(), []);
  await silentLimit();
  const [second] = await open();
  assert.notEqual(second.id, first.id);
  assert.equal(pushed.length, 2);

  // An agent may use the same title: its request stays, and a session that waits for an answer is not blocked by silence.
  const own = (await store.record('solo', 'Notification', { notification_type: 'agent_needs_input', title: 'Session blocked', message: 'Which key should I use?' }))!;
  store.replyStarted(second.id);
  await prompt(); await endsWell();
  assert.deepEqual((await open()).map(item => item.id), [second.id, own.id], 'a notice with a pending reply stays');
  await prompt();
  assert.equal((await store.waitingActivity('solo')).waiting, true);
  await store.resolveReplied('solo', second.id);
  assert.equal((await store.readItem('solo', second.id)).resolution, 'replied');
});


test('new output is judged without reading the terminal log', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  let reads = 0;
  h.deps.loadTerminalTail = async () => { reads++; return ''; };
  for (let i = 0; i < 5; i++) {
    h.monitor.observe('child', `step ${i}\n`);
    await h.monitor.flush('child');
  }
  h.monitor.observe('child', 'Please run /login\n');
  await h.monitor.flush('child');
  await h.monitor.flush('child');
  assert.equal(h.sessions.get('child')?.block?.reason, 'auth');
  assert.equal(reads, 0);
});

test('an end is judged by the end of a long log exactly as by the whole log', async () => {
  const limit = 'Usage limit reached\nresets at 9:00 PM\n', size = 16_384;
  // Colour codes alone, as from a program that redraws: they fill the log, and the last words stay the last words.
  const filler = (n: number) => '\x1b[0m'.repeat(Math.ceil(n / 4)).slice(-n);
  const logs: Record<string, string> = {
    'at the very end': filler(50_000) + limit,
    'just inside': filler(50_000) + limit + filler(size - limit.length),
    'cut in its line': filler(50_000) + limit + filler(size - limit.length + 7),
    'just outside': filler(50_000) + limit + filler(size),
    'colour code across the cut': `${filler(50_000)}\x1b[38;5;12m${limit}${filler(size - limit.length - 4)}`,
    'shorter than the part': `one line\n${limit}`,
    'login near the end': `${filler(50_000)}\n\x1b[31mPlease run /login\x1b[0m\n`,
    'nothing to see': '│ work ─ done\n'.repeat(4000),
  };
  const dir = mkdtempSync(join(tmpdir(), 'ftown-block-tail-'));
  try {
    const store = new SessionStore(dir);
    const judge = async (log: string, load: (id: string, chars: number) => Promise<string>, kind: 'completed' | 'error') => {
      const h = harness();
      h.sessions.set('child', session({ id: 'child', shellType: 'claude', status: kind }));
      h.deps.loadTerminalTail = load;
      await h.monitor.settle('child', { kind, message: 'Process exited with code 1' });
      return { child: h.sessions.get('child'), attention: h.attention };
    };
    const seen = new Set<string | undefined>();
    for (const [name, log] of Object.entries(logs)) {
      await store.clearTerminalLog('child');
      await store.appendTerminalData('child', log);
      for (const kind of ['completed', 'error'] as const) {
        const expected = await judge(log, async () => log, kind);
        assert.deepEqual(await judge(log, (id, chars) => store.loadTerminalTail(id, chars), kind), expected, `${name}, ${kind}`);
        seen.add(expected.child?.block?.reason);
      }
    }
    const last = async (log: string) => (await judge(log, async () => log, 'error')).child?.block?.reason;
    assert.deepEqual([await last(logs['just inside']), await last(logs['just outside'])], ['usage_limit', 'crashed'], 'the place of the cut decides');
    assert.ok(seen.has('usage_limit') && seen.has('auth') && seen.size >= 3, `the logs differ in what they show: ${[...seen]}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an end after output that was already judged reads the log', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude' }));
  h.deps.loadTerminalTail = async () => 'Usage limit reached\nresets at 9:00 PM\n';
  h.monitor.observe('child', 'work\n');
  await h.monitor.flush('child');
  h.sessions.get('child')!.status = 'error';
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(h.sessions.get('child')?.block?.reason, 'usage_limit');
});

test('output that arrives while the log is read at an end is judged too', async () => {
  const h = harness();
  h.sessions.set('child', session({ id: 'child', shellType: 'claude', status: 'error' }));
  h.deps.loadTerminalTail = async () => { h.monitor.observe('child', 'Usage limit reached\nresets at 9:00 PM\n'); return 'work\n'; };
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(h.sessions.get('child')?.block?.reason, 'usage_limit');
});

test('an end whose program runs again leaves no mark on the new run and mails nobody', async () => {
  const h = harness();
  h.sessions.set('parent', session({ id: 'parent' }));
  h.sessions.set('child', session({ id: 'child', parentSessionId: 'parent', status: 'error' }));
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1', current: () => false });
  assert.equal(h.sessions.get('child')?.block, undefined); assert.equal(h.mail.length, 0);
  await h.monitor.settle('child', { kind: 'error', message: 'Process exited with code 1', current: () => true });
  assert.ok(h.sessions.get('child')?.block); assert.equal(h.mail.length, 1);
});
