import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAskHook } from './ask-question-hook.js';
import { AttentionStore } from './attention-store.js';
import type { CentrifugoClient } from './centrifugo-client.js';
import type { ProcessRunner } from './claude-runner.js';
import { apiResponse } from './cli-client.js';
import { ANSWER_ALREADY_RECEIVED, queueAttentionAnswer } from './coordination/attention-routing.js';
import { LocalApiServer } from './local-api-server.js';
import { MailDeliveryService } from './mail-delivery.js';
import { MailStore } from './mail-store.js';
import { loadOrCreateIdentity } from './security/bridge/identity.js';
import { BridgeSecurityService } from './security/bridge/security.js';
import { attentionClock, runSessions } from './sessions-commands.js';
import { SessionStore } from './session-store.js';
import type { Session } from './types.js';

// The real command and the real hook against the real local API. Every order of events is set by holding a request, never by waiting.
const ID = 'asker', OWNER = '7bac2a7f-c58e-4845-856f-8283fb07ad96', LIMIT = { timeout: 60_000 };
const until = async (done: () => boolean | Promise<boolean>) => { while (!await done()) await new Promise(resolve => setImmediate(resolve)); };
const turns = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };
const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { open, opened }; };
type Route = (req: IncomingMessage, res: ServerResponse, path: string, url: URL) => Promise<void>;

async function fixture(t: TestContext, shellType = 'claude') {
  const home = mkdtempSync(join(tmpdir(), 'ftown-answer-once-')), dataDir = join(home, '.ftown', 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = new SessionStore(join(home, 'sessions'));
  const session = { id: ID, name: 'Asker', command: '', status: 'running', shellType, bridgeId: 'bridge-1', createdAt: '', updatedAt: '' } as unknown as Session;
  await store.saveSession(session);
  await store.saveSession({ ...session, id: 'other', name: 'Other' });
  const runner = { isRunning: () => true, write: () => true, on: () => undefined, stop: () => false } as unknown as ProcessRunner;
  const polls = new Set<{ fn: () => void }>(), nudges = new Set<{ fn: () => void; ms: number }>();
  const server = new LocalApiServer();
  let attention!: AttentionStore, mailStore!: MailStore, mail!: MailDeliveryService;
  /** Fresh stores over the same files, as after a restart of the computer. */
  const boot = () => {
    polls.clear(); nudges.clear();
    attention = new AttentionStore(id => store.sessionDir(id), 500, undefined, { monotonicNow: () => 0,
      schedule: fn => { const timer = { fn }; polls.add(timer); return timer as unknown as NodeJS.Timeout; }, cancel: timer => { polls.delete(timer as never); } });
    mailStore = new MailStore(id => store.sessionDir(id));
    mail = new MailDeliveryService({ mailStore, store, runner,
      setTimeout: (fn, ms) => { const timer = { fn, ms }; nudges.add(timer); return timer; }, clearTimeout: timer => { nudges.delete(timer as never); } });
    (server as unknown as { mail: MailDeliveryService }).mail = mail;
    server.setAttentionStore(attention);
    server.setMailStore(mailStore);
  };
  const identity = await loadOrCreateIdentity(dataDir, OWNER, 'bridge'), client = await loadOrCreateIdentity(dataDir, OWNER, 'local-cli');
  const security = new BridgeSecurityService(identity, 'bridge-1', dataDir, { relayUserId: 'user-1' });
  await security.policy.provisionLocalEndpoint(client.endpoint);
  server.setAuthToken('token');
  server.setSecurity(security, { protocolVersion: 1, ownerId: OWNER, bridgeId: 'bridge-1', endpoint: identity.endpoint, relayUserId: 'user-1' }, async () => null);
  server.setDependencies(store, runner, { publishSessionUpdate: async () => {} } as unknown as CentrifugoClient, 'user-1');
  boot();
  const port = await server.start();
  const pointer = { port, token: 'token', dataDir, ownerId: OWNER, endpoint: identity.endpoint, bridgeId: 'bridge-1' };
  writeFileSync(join(home, '.ftown', 'bridge.json'), JSON.stringify(pointer));
  writeFileSync(join(dataDir, 'bridge.json'), JSON.stringify(pointer));

  const requests: string[] = [];
  const f = { store, session, server, boot, polls, nudges, requests, pointer,
    get attention() { return attention; }, get mailStore() { return mailStore; }, get mail() { return mail; },
    /** Stands before every request of the command; the test decides what happens before and after it. */
    route: undefined as ((what: 'poll' | 'received' | 'rest', go: (change?: (url: URL, req: IncomingMessage) => void) => Promise<void>, res: ServerResponse) => Promise<void>) | undefined,
    printed: [] as string[], notes: [] as string[], breakStdout: false,
    env(id: string) { process.env.FTOWN_SESSION_ID = id; },
    ask: (title = 'T') => attention.record(ID, 'Notification', { notification_type: 'agent_needs_input', title, message: 'Which?' },
      { prompt: { channel: 'mail', questions: [{ question: 'Which?', options: [{ label: 'Alpha' }, { label: 'Beta' }], multiSelect: false, allowText: true }] } } as never),
    /** The one open question. */
    open: async () => (await attention.explicitSnapshot(ID)).attention!.id,
    answer: async (id?: string) => attention.answer(ID, id ?? await f.open(), [{ selected: [1] }], undefined, { kind: 'human' },
      (item, quiet) => queueAttentionAnswer({ child: session, item, quiet, sender: { from: 'browser', fromName: 'You' }, acceptMail: (...args) => server.acceptSessionMail(...args) })),
    inbox: () => mailStore.listAll(ID, 0),
    unread: async () => (await mailStore.listUndelivered(ID)).map(message => message.body),
    delivery: async (id: string) => (await attention.readItem(ID, id)).answer?.delivery,
    api: (method: string, path: string, body?: unknown, caller?: string) => apiResponse(pointer, method, `/api/sessions/${ID}/attention${path}`, body, caller ? { 'x-ftown-session-id': caller } : undefined),
    wait: (...extra: string[]) => runSessions(['attention', '--message', 'Which?', '--option', 'Alpha', '--option', 'Beta', '--wait', ...extra]),
    answers: () => f.printed.filter(text => text.includes('A: Beta')).length };
  const inner = server as unknown as { handleApiRoute: Route }, original = inner.handleApiRoute.bind(server);
  inner.handleApiRoute = async (req, res, path, url) => {
    const what = path.endsWith('/received') ? 'received' as const : /\/attention\/[^/]+$/.test(path) && req.method === 'GET' ? 'poll' as const : 'rest' as const;
    requests.push(what);
    const go = (change?: (url: URL, req: IncomingMessage) => void) => { change?.(url, req); return original(req, res, path, url); };
    return f.route ? f.route(what, go, res) : go();
  };

  const before = { HOME: process.env.HOME, FTOWN_DATA_DIR: process.env.FTOWN_DATA_DIR, FTOWN_SESSION_ID: process.env.FTOWN_SESSION_ID };
  const stdout = Object.getOwnPropertyDescriptor(process, 'stdout')!, error = console.error, clock = { ...attentionClock };
  Object.assign(process.env, { HOME: home, FTOWN_DATA_DIR: dataDir, FTOWN_SESSION_ID: ID });
  attentionClock.sleep = async () => {};
  console.error = (...args: unknown[]) => { f.notes.push(args.join(' ')); };
  const sink = new Writable({ write(chunk, _encoding, done) {
    if (f.breakStdout) { done(Object.assign(new Error('EPIPE'), { code: 'EPIPE' })); return; }
    f.printed.push(String(chunk)); done();
  } });
  sink.on('error', () => undefined);
  Object.defineProperty(process, 'stdout', { configurable: true, value: sink });
  t.after(async () => {
    Object.defineProperty(process, 'stdout', stdout); console.error = error; Object.assign(attentionClock, clock);
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    attention.stopNotifications(); mail.stop(); server.getHttpServer()?.closeAllConnections(); server.stop(); await security.close();
    await mailStore.listAll(ID, 1);
    rmSync(home, { recursive: true, force: true });
  });
  return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const SAME = /also came to you as ftown mail/;
/** The answer came through the command alone. */
async function onlyTheCommand(f: Fixture) {
  assert.equal(f.answers(), 1, 'printed once');
  assert.deepEqual(await f.inbox(), [], 'no mail');
  assert.ok(!f.notes.some(note => SAME.test(note)));
}
/** Runs `then` once, before the poll with this number. */
const beforePoll = (f: Fixture, number: number, then: () => Promise<unknown>) => {
  let polls = 0;
  f.route = async (what, go) => { if (what === 'poll' && ++polls === number) await then(); await go(); };
};

test('an answer before the first poll comes through the command alone', LIMIT, async t => {
  const f = await fixture(t);
  beforePoll(f, 1, async () => { assert.equal((await f.answer()).waiterLive, false); assert.equal((await f.unread()).length, 1, 'mail is there at once'); });
  assert.equal(await f.wait(), 0);
  await onlyTheCommand(f);
});

test('an answer between two polls comes through the command alone', LIMIT, async t => {
  const f = await fixture(t);
  beforePoll(f, 2, () => f.answer());
  const done = f.wait();
  await until(async () => f.attention.hasLiveWaiter(await f.open().catch(() => '')));
  // The clock of the store stands still, so the end of a poll is an event of this test.
  (f.attention as unknown as { notificationOptions: { monotonicNow: () => number } }).notificationOptions.monotonicNow = () => 30_000;
  for (const timer of [...f.polls]) timer.fn();
  assert.equal(await done, 0);
  assert.deepEqual(f.requests.filter(what => what !== 'rest'), ['poll', 'poll', 'received']);
  await onlyTheCommand(f);
});

test('an answer during a poll comes through the command alone, also past a listener for mail', LIMIT, async t => {
  const f = await fixture(t, 'pi');
  const listener = await f.mail.readMail(f.session, { wait: 20, peek: false, all: false, limit: 50 });
  let handed = false; void Promise.resolve(listener.messages).then(() => { handed = true; });
  const done = f.wait();
  await until(async () => f.attention.hasLiveWaiter(await f.open().catch(() => '')));
  const { waiterLive, item } = await f.answer();
  assert.equal(waiterLive, true);
  assert.equal(await done, 0);
  assert.equal(handed, false, 'the listener goes on waiting');
  assert.equal(await f.delivery(item.id), undefined);
  await onlyTheCommand(f);
});

test('a command that ends in the gap leaves the mail, announced as any other', LIMIT, async t => {
  const f = await fixture(t);
  const id = (await f.ask())!.id;
  await f.answer(id);
  assert.match((await f.unread())[0]!, /Beta/);
  assert.equal(f.nudges.size, 1);
  assert.equal(await f.delivery(id), 'mail');
});

for (const shell of ['claude', 'pi']) test(`a command killed while the answer is on its way leaves the mail (${shell})`, LIMIT, async t => {
  const f = await fixture(t, shell), id = (await f.ask())!.id;
  const listener = shell === 'pi' ? await f.mail.readMail(f.session, { wait: 20, peek: false, all: false, limit: 50 }) : undefined;
  const poll = f.api('GET', `/${id}?waitSeconds=25&receipt=1`, undefined, ID);
  await until(() => f.attention.hasLiveWaiter(id));
  await f.answer(id);
  assert.equal(((await poll).body as { answerMail?: string }).answerMail, 'unread');
  assert.equal((await f.unread()).length, 1);
  const [timer] = [...f.nudges];
  assert.ok(timer, 'somebody brings it');
  if (listener) {
    timer.fn();
    assert.match((await listener.messages)[0]!.body, /Beta/, 'with the end of the wait of the listener');
  }
});

test('a computer that starts again in the gap: the command takes the answer, and without a command the mail is there', LIMIT, async t => {
  const f = await fixture(t);
  beforePoll(f, 1, async () => { await f.answer(); f.boot(); assert.equal((await f.unread()).length, 1); });
  assert.equal(await f.wait(), 0);
  await onlyTheCommand(f);
});

test('a connection cut during the answer: the next poll of the command brings it, once', LIMIT, async t => {
  const f = await fixture(t);
  let polls = 0;
  f.route = async (what, go, res) => {
    if (what !== 'poll' || ++polls > 1) return go();
    await f.answer();
    res.destroy(new Error('cut'));
  };
  assert.equal(await f.wait(), 0);
  assert.equal(polls, 2);
  await onlyTheCommand(f);
});

test('a computer that ends between the two writes keeps the mail, and hearing it again takes it back', LIMIT, async t => {
  const f = await fixture(t), id = (await f.ask())!.id;
  await f.answer(id);
  const store = f.mailStore as unknown as { replaceInbox: () => Promise<void> };
  store.replaceInbox = async () => { throw new Error('the computer ends'); };
  assert.equal(await runSessions(['attention-status', id]), 0);
  assert.equal(f.answers(), 1);
  assert.equal(await f.delivery(id), undefined, 'the question was written first');
  f.boot();
  assert.equal((await f.unread()).length, 1);
  assert.deepEqual((await f.api('POST', `/${id}/received`, {}, ID)).body, { delivery: 'waiter' });
  assert.deepEqual(await f.inbox(), []);
  assert.deepEqual((await f.api('POST', `/${id}/received`, {}, ID)).body, { delivery: 'waiter' }, 'a second time changes nothing');
});

test('a mail that was faster stays, and the command says that it is the same answer', LIMIT, async t => {
  for (const at of ['poll', 'received'] as const) await t.test(`before the ${at}`, async t => {
    const f = await fixture(t);
    f.route = async (what, go) => {
      if (what === 'poll' && at !== 'poll') await f.answer();
      if (what === at) {
        if (at === 'poll') await f.answer();
        assert.equal((await (await f.mail.readMail(f.session, { wait: 0, peek: false, all: false, limit: 50 })).messages).length, 1);
      }
      await go();
    };
    assert.equal(await f.wait(), 0);
    assert.equal(f.answers(), 1);
    assert.equal(f.notes.filter(note => SAME.test(note)).length, 1);
    assert.equal((await f.inbox()).length, 1);
    assert.equal(f.requests.includes('received'), at === 'received');
  });
});

test('a mail already announced becomes a line with the reason', LIMIT, async t => {
  const f = await fixture(t);
  beforePoll(f, 1, async () => { await f.answer(); await f.mailStore.markNudged(ID, (await f.inbox()).map(message => message.id)); });
  assert.equal(await f.wait(), 0);
  assert.deepEqual(await f.unread(), [ANSWER_ALREADY_RECEIVED]);
  assert.ok(!f.notes.some(note => SAME.test(note)));
});

test('somebody else who looks on does not take the answer away', LIMIT, async t => {
  const f = await fixture(t, 'pi'), id = (await f.ask())!.id;
  const listener = await f.mail.readMail(f.session, { wait: 20, peek: false, all: false, limit: 50 });
  f.env('other');
  const done = runSessions(['attention-status', id, '--session-id', ID, '--wait']);
  await until(() => f.polls.size > 0);
  assert.equal(f.attention.hasLiveWaiter(id), false);
  assert.equal((await f.answer(id)).waiterLive, false);
  assert.match((await listener.messages)[0]!.body, /Beta/, 'the session gets it at once');
  assert.equal(await done, 0);
  assert.equal(f.answers(), 1);
  assert.equal(await runSessions(['attention-status', id, '--session-id', ID]), 0);
  assert.ok(!f.requests.includes('received'));
  assert.equal(await f.delivery(id), 'mail');
});

test('the computer itself refuses the word of another session', LIMIT, async t => {
  const f = await fixture(t), id = (await f.ask())!.id;
  await f.answer(id);
  for (const caller of ['other', undefined]) {
    assert.equal((await f.api('POST', `/${id}/received`, {}, caller)).status, 403);
    assert.equal(((await f.api('GET', `/${id}?receipt=1`, undefined, caller)).body as { answerMail?: string }).answerMail, undefined);
  }
  assert.equal((await f.api('GET', `/${id}/received`, undefined, ID)).status, 403);
  assert.equal((await f.api('POST', '/unknown/received', {}, ID)).status, 404);
  assert.equal((await f.unread()).length, 1);
});

test('an older command: during its poll the answer comes without a mail, in the gap as mail too, as before', LIMIT, async t => {
  const f = await fixture(t), first = (await f.ask())!.id;
  const poll = f.api('GET', `/${first}?waitSeconds=25`);
  await until(() => f.attention.hasLiveWaiter(first));
  await f.answer(first);
  assert.equal(((await poll).body as { event: { resolution: string } }).event.resolution, 'answered');
  assert.deepEqual(await f.inbox(), []);
  const second = (await f.ask())!.id;
  await f.answer(second);
  const late = (await f.api('GET', `/${second}?waitSeconds=25`)).body as { event: { answer: { delivery?: string } }; answerMail?: string };
  assert.deepEqual([late.event.answer.delivery, late.answerMail, (await f.unread()).length], ['mail', undefined, 1]);
});

test('an older computer: the command prints the answer and sends nothing it would not know', LIMIT, async t => {
  const f = await fixture(t);
  let polls = 0;
  f.route = async (what, go) => {
    if (what === 'poll' && ++polls === 1) await f.answer();
    await go(what === 'poll' ? url => { url.searchParams.delete('receipt'); } : undefined);
  };
  assert.equal(await f.wait(), 0);
  assert.equal(f.answers(), 1);
  assert.ok(!f.requests.includes('received'));
});

test('two questions of one session do not hold each other up', LIMIT, async t => {
  for (const held of ['takeBack', 'append'] as const) await t.test(`held at ${held}`, async t => {
    const f = await fixture(t), one = (await f.ask())!.id, two = (await f.ask('Another'))!.id;
    await f.answer(one);
    const at = gate(), go = gate(), store = f.mailStore as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, inner = store[held]!.bind(f.mailStore);
    store[held] = async (...args) => { at.open(); await go.opened; return inner(...args); };
    const received = () => f.api('POST', `/${one}/received`, {}, ID), answer = () => f.answer(two);
    const heard = gate(), word = f.attention.received.bind(f.attention);
    f.attention.received = (...args) => { heard.open(); return word(...args); };
    const first = held === 'takeBack' ? received() : answer();
    await at.opened;
    const second = held === 'takeBack' ? answer() : received();
    // Both are at their locks now.
    await heard.opened; await turns();
    go.open();
    await Promise.all([first, second]);
    assert.deepEqual((await f.inbox()).map(message => message.threadId), [`attention:${two}`]);
  });
});

test('what was not printed is not confirmed', LIMIT, async t => {
  const f = await fixture(t);
  beforePoll(f, 1, () => f.answer());
  f.breakStdout = true;
  await f.wait();
  assert.ok(!f.requests.includes('received'));
  assert.equal((await f.unread()).length, 1);
});

test('a word that gets no reply changes neither the exit code nor the output', LIMIT, async t => {
  const f = await fixture(t), limit = new AbortController(), timeout = AbortSignal.timeout, never = gate();
  t.after(() => { AbortSignal.timeout = timeout; never.open(); });
  AbortSignal.timeout = ms => ms === 2_000 ? limit.signal : timeout.call(AbortSignal, ms);
  f.route = async (what, go) => {
    if (what === 'poll') await f.answer();
    if (what === 'received') { limit.abort(); await never.opened; return; }
    await go();
  };
  assert.equal(await f.wait(), 0);
  assert.equal(f.answers(), 1);
  assert.equal(f.printed.length, 1);
  assert.equal((await f.unread()).length, 1);
});

test('without room for a mail a waiting command still gets the answer', LIMIT, async t => {
  const f = await fixture(t);
  f.mailStore.append = async () => { throw new Error('disk full'); };
  const done = f.wait();
  await until(async () => f.attention.hasLiveWaiter(await f.open().catch(() => '')));
  await f.answer();
  assert.equal(await done, 0);
  await onlyTheCommand(f);
});

const toolInput = { questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'Alpha', description: 'a' }, { label: 'Beta', description: 'b' }] }] };
async function hook(f: Fixture, options: { took?: boolean; signal?: AbortSignal; onWrite?: () => void } = {}) {
  const out: string[] = [];
  assert.equal(await runAskHook({ env: { FTOWN_SESSION_ID: ID }, now: () => 0, monotonicNow: () => 0, sleep: async () => {}, signal: options.signal,
    readStdin: async () => JSON.stringify({ tool_name: 'AskUserQuestion', tool_use_id: 'toolu_1', tool_input: toolInput }),
    request: (method, path, body, signal) => {
      // An abort of the hook is told here without cutting the request, so that only its own check can stop the word.
      const sent = path.endsWith('/received') ? undefined : signal;
      return apiResponse(f.pointer, method, path, body, { 'x-ftown-session-id': ID }, sent);
    },
    writeStdout: async text => { out.push(text); options.onWrite?.(); return options.took ?? true; }, writeStderr: () => {} }), 0);
  return out;
}

test('the hook gives an answer from the gap to the tool, and the mail goes', LIMIT, async t => {
  const f = await fixture(t);
  beforePoll(f, 1, () => f.answer());
  const out = await hook(f);
  assert.equal(out.length, 1);
  assert.match(out[0]!, /"Which\?":"Beta"/);
  assert.deepEqual(await f.inbox(), []);
});

test('the hook leaves the mail when it was handed over, not taken from it, or the hook was stopped', LIMIT, async t => {
  for (const how of ['handed over', 'not taken', 'stopped'] as const) await t.test(how, async t => {
    const f = await fixture(t), stop = new AbortController();
    beforePoll(f, 1, async () => { await f.answer(); if (how === 'handed over') await f.mailStore.markDelivered(ID, (await f.inbox()).map(message => message.id), 'poll'); });
    const out = await hook(f, { took: how !== 'not taken', signal: stop.signal, onWrite: () => { if (how === 'stopped') stop.abort(); } });
    assert.equal(out.length, how === 'handed over' ? 0 : 1);
    assert.equal((await f.inbox()).length, 1);
    assert.ok(!f.requests.includes('received'));
  });
});

/** The real program in its own process, in the session that asks. */
function program(t: TestContext, args: string[], input = '') {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./ftown-cli.ts', import.meta.url)), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { child.kill('SIGKILL'); });
  const out = { text: '', notes: '' };
  child.stdout.on('data', data => { out.text += data; });
  child.stderr.on('data', data => { out.notes += data; });
  child.stdin.end(input);
  return { child, out, done: new Promise<number | null>(resolve => { child.on('close', resolve); }) };
}
const HOOK_INPUT = JSON.stringify({ tool_name: 'AskUserQuestion', tool_use_id: 'toolu_1', tool_input: toolInput });
const WAIT = ['sessions', 'attention', '--message', 'Which?', '--option', 'Alpha', '--option', 'Beta', '--wait'];

for (const [name, args, input] of [['hook', ['harness', 'ask-hook'], HOOK_INPUT], ['command', WAIT, '']] as const) {
  for (const when of ['in the gap', 'during the poll'] as const) test(`the real ${name} gets an answer ${when}, and no mail is left`, LIMIT, async t => {
    const f = await fixture(t);
    if (when === 'in the gap') beforePoll(f, 1, () => f.answer());
    const { out, done } = program(t, [...args], input);
    if (when === 'during the poll') {
      await until(async () => f.attention.hasLiveWaiter(await f.open().catch(() => '')));
      await f.answer();
    }
    assert.equal(await done, 0, out.notes);
    assert.match(out.text, /Beta/, out.notes);
    assert.deepEqual(await f.inbox(), []);
  });
}

test('the real command killed before it reads the answer leaves the mail', LIMIT, async t => {
  const f = await fixture(t), { child, out, done } = program(t, WAIT);
  let id = '';
  await until(async () => { id = await f.open().catch(() => ''); return f.attention.hasLiveWaiter(id); });
  child.kill('SIGSTOP');
  await f.answer(id);
  child.kill('SIGKILL');
  await done;
  assert.doesNotMatch(out.text, /Beta/);
  assert.equal((await f.unread()).length, 1);
  assert.equal(f.nudges.size, 1);
});
