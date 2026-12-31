import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PlanItem } from './coordination/contract-c.js';
import type { CreateFtownSessionInput } from './create-ftown-session.js';
import { handoffScreen, buildHandoffBrief, handoffSession, pickAvailableRouting, waitForSessionHealthy, type SessionHandoffDeps } from './session-handoff.js';
import { screenTail } from './session-block.js';
import type { Session } from './types.js';

function session(partial: Partial<Session> & Pick<Session, 'id'>): Session {
  return {
    name: partial.id,
    command: 'muse',
    status: 'running',
    bridgeId: 'bridge',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    shellType: 'muse',
    model: 'old-model',
    ...partial,
  };
}

function item(sessionId: string): PlanItem {
  return {
    id: 'p2',
    title: 'Ship the handoff',
    after: [],
    priority: 1,
    state: 'started',
    sessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function harness(options: {
  git?: SessionHandoffDeps['git'];
  lookAtFolder?: SessionHandoffDeps['lookAtFolder'];
  scanStagedSecrets?: SessionHandoffDeps['scanStagedSecrets'];
  routing?: SessionHandoffDeps['routing'];
  archive?: (id: string) => Promise<void>;
  /** What others do before this one's turn in the queue of a session. */
  before?: (id: string, sessions: Map<string, Session>) => void;
  stop?: (id: string) => Promise<void>;
  healthy?: (id: string) => Promise<boolean>;
} = {}) {
  const sessions = new Map<string, Session>();
  const created: CreateFtownSessionInput[] = [];
  const archived: string[] = [];
  const events: string[] = [];
  let routingCalls = 0;
  const planItems = [item('old')];
  const deps: SessionHandoffDeps = {
    loadSession: async (id) => {
      const found = sessions.get(id);
      return found ? structuredClone(found) : null;
    },
    saveSession: async (next) => { sessions.set(next.id, structuredClone(next)); },
    publishSession: async () => {},
    withSession: async (id, task) => { events.push(`queue ${id}`); options.before?.(id, sessions); await task(); },
    createSession: async (input) => {
      events.push('create');
      created.push(input);
      const next = session({
        id: 'new-session',
        name: input.name ?? 'new',
        command: 'created',
        prompt: input.prompt,
        workingDir: input.workingDir,
        shellType: input.shellType,
        model: input.model,
        parentSessionId: input.parentSessionId,
        account: input.account,
        allowedAccounts: input.allowedAccounts,
        ...(input.requireGreenPr ? { requireGreenPr: true } : {}),
        status: 'running',
      });
      sessions.set(next.id, structuredClone(next));
      return structuredClone(next);
    },
    stopSession: async (id) => { events.push('stop'); await options.stop?.(id); },
    isSessionHealthy: async (id) => { events.push('healthy'); return options.healthy ? options.healthy(id) : sessions.get(id)?.status === 'running'; },
    archiveSession: async (id) => {
      events.push('archive');
      archived.push(id);
      if (options.archive) await options.archive(id);
      else sessions.delete(id);
    },
    scanStagedSecrets: options.scanStagedSecrets,
    plan: {
      get: async () => ({ seq: 2, items: planItems.map((entry) => structuredClone(entry)) }),
      patch: async (_parent, itemId, input) => {
        const found = planItems.find((entry) => entry.id === itemId);
        if (!found) throw new Error('missing item');
        found.sessionId = input.sessionId;
        return structuredClone(found);
      },
    },
    loadTerminalTail: async () => 'Usage limit reached\nresets at 9:00 PM\n',
    routing: options.routing ?? {
      get: async () => {
        routingCalls += 1;
        return { report: { tiers: [{ picks: [{ provider: 'grok', model: 'fast', problem: null, availability: 'available' }] }] } };
      },
    },
    git: options.git,
    lookAtFolder: options.lookAtFolder,
  };
  return { sessions, created, archived, planItems, events, deps, routingCalls: () => routingCalls };
}

test('pickAvailableRouting skips exhausted and broken providers', () => {
  const picked = pickAvailableRouting([
    { picks: [{ provider: 'claude', model: 'slow', problem: 'quota', availability: 'available' }, { provider: 'nope', model: 'x', problem: null, availability: 'available' }] },
    { picks: [{ provider: 'muse', model: '  ', problem: null, availability: 'available' }, { provider: 'agy', model: 'fast', problem: null, availability: 'exhausted' }, { provider: 'grok', model: 'fast', problem: null, availability: 'low' }] },
  ]);
  assert.deepEqual(picked, { shellType: 'grok', model: 'fast' });
});

test('handoff commits a dirty linked worktree, moves the plan and pull request, and archives the old session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-handoff-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  try {
    mkdirSync(repo);
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'add', 'a.txt']);
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'commit', '-m', 'init']);
    git(repo, ['worktree', 'add', '-b', 'feature', wt]);
    writeFileSync(join(wt, 'dirty.txt'), 'dirty\n');

    const h = harness();
    h.sessions.set('parent', session({ id: 'parent', shellType: 'shell', command: 'zsh' }));
    h.sessions.set('old', session({
      id: 'old',
      name: 'worker',
      prompt: 'original task',
      parentSessionId: 'parent',
      workingDir: wt,
      pullRequestUrl: 'https://github.com/owner/repo/pull/9',
      pullRequestLinkId: 'link-1',
      requireGreenPr: true,
      account: 'work',
      allowedAccounts: ['work', 'default'],
      worktree: { repoRoot: repo, path: wt, branch: 'feature', base: 'main', createdByBridge: true },
      block: { reason: 'usage_limit', resetAt: '2026-01-02T02:00:00.000Z', screenTail: 'Usage limit reached', detectedAt: '2026-01-01T00:00:00.000Z', transitionKey: 'usage_limit|2026-01-02T02:00:00.000Z|running' },
    }));
    const result = await handoffSession(h.deps, 'old', {});
    assert.equal(result.previousId, 'old');
    assert.equal(result.committed, true);
    assert.equal(result.session.id, 'new-session');
    assert.equal(git(wt, ['log', '-1', '--format=%s']).trim(), 'wip: handoff from old');
    assert.equal(git(wt, ['status', '--porcelain']), '');
    const input = h.created[0];
    assert.equal(input.workingDir, wt);
    assert.equal(input.shellType, 'grok');
    assert.equal(input.model, 'fast');
    assert.equal(input.parentSessionId, 'parent');
    assert.equal(input.requireGreenPr, true);
    assert.equal(input.account, undefined, 'the account belongs to the old harness');
    assert.deepEqual(input.allowedAccounts, ['work', 'default']);
    assert.deepEqual(result.session.allowedAccounts, ['work', 'default']);
    assert.equal(input.worktree, undefined);
    assert.equal(input.planItem, undefined);
    assert.match(input.prompt ?? '', /original task/);
    assert.match(input.prompt ?? '', /Usage limit reached/);
    assert.match(input.prompt ?? '', /pullRequest: https:\/\/github.com\/owner\/repo\/pull\/9/);
    assert.match(input.prompt ?? '', /p2 Ship the handoff/);
    assert.equal(h.planItems[0].sessionId, 'new-session');
    assert.equal(result.session.pullRequestUrl, 'https://github.com/owner/repo/pull/9');
    assert.equal(result.session.pullRequestLinkId, 'link-1');
    assert.equal(result.session.worktree?.path, wt);
    assert.equal(result.session.workingDir, wt);
    assert.deepEqual(h.archived, ['old']);
    assert.equal(h.sessions.has('old'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('handoff commits tracked edits and safe small untracked files only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-handoff-filter-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  const outside = join(root, 'outside.txt');
  try {
    mkdirSync(repo);
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'tracked.txt'), 'before\n');
    writeFileSync(join(repo, '.env.production'), 'baseline secret file\n');
    writeFileSync(join(repo, 'big-tracked.dat'), 'baseline large file\n');
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'add', '-A']);
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'commit', '-m', 'init']);
    git(repo, ['worktree', 'add', '-b', 'feature', wt]);
    writeFileSync(join(wt, 'tracked.txt'), 'after\n');
    writeFileSync(join(wt, '.env.production'), 'changed tracked secret\n');
    writeFileSync(join(wt, 'big-tracked.dat'), Buffer.alloc(1024 * 1024 + 1, 0x78));
    writeFileSync(join(wt, '.env'), 'not-for-commit\n');
    writeFileSync(join(wt, 'fake.key'), 'not-a-real-private-key\n');
    writeFileSync(join(wt, 'fake.pem'), 'not-a-real-certificate\n');
    writeFileSync(join(wt, 'id_test'), 'not-a-real-key\n');
    writeFileSync(join(wt, 'credentials.json'), '{}\n');
    writeFileSync(join(wt, 'bundle.p12'), 'not-a-real-container\n');
    writeFileSync(join(wt, 'large.dat'), Buffer.alloc(1024 * 1024 + 1, 0x78));
    writeFileSync(join(wt, 'safe.txt'), 'safe small handoff file\n');
    writeFileSync(outside, 'outside the worktree\n');
    symlinkSync(outside, join(wt, 'outside-link.txt'));

    const h = harness({ scanStagedSecrets: async () => ({ code: 0, stdout: '[]', stderr: '' }) });
    h.sessions.set('old', session({
      id: 'old',
      workingDir: wt,
      worktree: { repoRoot: repo, path: wt, branch: 'feature', base: 'main', createdByBridge: true },
    }));
    const result = await handoffSession(h.deps, 'old', { shellType: 'shell' });
    const committed = git(wt, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).trim().split('\n').sort();
    assert.deepEqual(committed, ['safe.txt', 'tracked.txt']);
    assert.equal(result.committed, true);
    assert.match(h.created[0].prompt ?? '', /left uncommitted:/);
    assert.match(h.created[0].prompt ?? '', /\.env \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /fake\.key \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /fake\.pem \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /id_test \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /credentials\.json \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /bundle\.p12 \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /large\.dat \(larger than 1 MiB\)/);
    assert.match(h.created[0].prompt ?? '', /\.env\.production \(secret-like name\)/);
    assert.match(h.created[0].prompt ?? '', /big-tracked\.dat \(larger than 1 MiB\)/);
    assert.match(h.created[0].prompt ?? '', /outside-link\.txt \(outside worktree\)/);
    assert.equal(git(wt, ['status', '--porcelain']).includes('large.dat'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('handoff refuses a staged-only change and preserves the caller index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-handoff-staged-only-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  try {
    mkdirSync(repo);
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'tracked.txt'), 'before\n');
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'add', '-A']);
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'commit', '-m', 'init']);
    git(repo, ['worktree', 'add', '-b', 'feature', wt]);
    writeFileSync(join(wt, 'tracked.txt'), 'staged-only content\n');
    git(wt, ['add', 'tracked.txt']);
    writeFileSync(join(wt, 'tracked.txt'), 'before\n');

    const h = harness({ scanStagedSecrets: async () => ({ code: 0, stdout: '[]', stderr: '' }) });
    h.sessions.set('old', session({
      id: 'old',
      workingDir: wt,
      worktree: { repoRoot: repo, path: wt, branch: 'feature', base: 'main', createdByBridge: true },
    }));
    const result = await handoffSession(h.deps, 'old', { shellType: 'shell' });
    assert.equal(result.committed, false);
    assert.match(h.created[0].prompt ?? '', /pre-staged changes are not auto-committed; commit or unstage them before handoff/);
    assert.equal(git(wt, ['diff', '--cached', '--name-only']).trim(), 'tracked.txt');
    assert.equal(git(wt, ['show', ':tracked.txt']), 'staged-only content\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a gitleaks finding aborts the wip commit and is listed in the handoff brief', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-handoff-gitleaks-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  try {
    mkdirSync(repo);
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'tracked.txt'), 'before\n');
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'add', '-A']);
    git(repo, ['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'commit', '-m', 'init']);
    git(repo, ['worktree', 'add', '-b', 'feature', wt]);
    writeFileSync(join(wt, 'tracked.txt'), 'changed\n');
    writeFileSync(join(wt, 'safe.txt'), 'has a leak according to the scanner\n');
    const h = harness({
      scanStagedSecrets: async () => ({ code: 1, stdout: '[{"File":"safe.txt"}]', stderr: '' }),
    });
    h.sessions.set('old', session({
      id: 'old',
      workingDir: wt,
      worktree: { repoRoot: repo, path: wt, branch: 'feature', base: 'main', createdByBridge: true },
    }));
    const result = await handoffSession(h.deps, 'old', { shellType: 'shell' });
    assert.equal(result.committed, false);
    assert.equal(git(wt, ['log', '-1', '--format=%s']).trim(), 'init');
    assert.equal(git(wt, ['diff', '--cached', '--name-only']).trim(), '');
    assert.match(h.created[0].prompt ?? '', /gitleaks flagged staged content/);
    assert.match(h.created[0].prompt ?? '', /safe\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('handoff stops the old writer before creating and waits for replacement health before archive', async () => {
  const h = harness();
  h.sessions.set('old', session({ id: 'old', workingDir: undefined }));
  await handoffSession(h.deps, 'old', { shellType: 'shell' });
  assert.deepEqual(h.events, ['stop', 'create', 'healthy', 'queue old', 'queue new-session', 'archive']);
});

test('session health waits for the asynchronous process attach after record creation', async () => {
  let reads = 0;
  const healthy = await waitForSessionHealthy(async () => {
    reads += 1;
    return { status: 'running', processActive: reads >= 3 };
  }, { timeoutMs: 100, pollIntervalMs: 1 });
  assert.equal(healthy, true);
  assert.equal(reads, 3);
});

test('session health stops waiting when the replacement becomes terminal', async () => {
  let reads = 0;
  const healthy = await waitForSessionHealthy(async () => {
    reads += 1;
    return { status: reads === 1 ? 'running' : 'error', processActive: false };
  }, { timeoutMs: 100, pollIntervalMs: 1 });
  assert.equal(healthy, false);
  assert.equal(reads, 2);
});

test('an unhealthy replacement leaves the old session unarchived', async () => {
  const h = harness({ healthy: async () => false });
  h.sessions.set('old', session({ id: 'old' }));
  await assert.rejects(() => handoffSession(h.deps, 'old', { shellType: 'shell' }), /replacement session new-session is not healthy/);
  assert.deepEqual(h.archived, []);
});

test('a subdirectory of the checkout is not committed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-handoff-repo-'));
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git(['init', '-b', 'main']);
    mkdirSync(join(root, 'bridge'));
    writeFileSync(join(root, 'bridge', 'package.json'), '{}\n');
    writeFileSync(join(root, 'readme.txt'), 'keep\n');
    git(['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'add', '-A']);
    git(['-c', 'user.email=ftown@localhost', '-c', 'user.name=ftown', 'commit', '-m', 'init']);
    const sub = join(root, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'dirty.txt'), 'nope\n');
    const calls: string[][] = [];
    const h = harness({
      git: async (cwd, args) => {
        calls.push([cwd, ...args]);
        try {
          const stdout = execFileSync('git', args, { cwd, encoding: 'utf8' });
          return { code: 0, stdout, stderr: '' };
        } catch (err) {
          const failure = err as { status?: number; stdout?: string; stderr?: string };
          return { code: failure.status ?? 1, stdout: String(failure.stdout ?? ''), stderr: String(failure.stderr ?? '') };
        }
      },
    });
    h.sessions.set('old', session({ id: 'old', workingDir: sub, prompt: 'stay' }));
    const result = await handoffSession(h.deps, 'old', { shellType: 'shell' });
    assert.equal(result.committed, false);
    assert.match(h.created[0].prompt ?? '', /no commit: working directory is not a dedicated worktree/);
    assert.equal(calls.some((args) => args.includes('commit')), false);
    assert.equal(git(['log', '-1', '--format=%s']).trim(), 'init');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a directory that is not a git repository is left uncommitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-handoff-plain-'));
  try {
    const h = harness();
    h.sessions.set('old', session({ id: 'old', workingDir: dir }));
    const result = await handoffSession(h.deps, 'old', { shellType: 'shell', model: 'plain' });
    assert.equal(result.committed, false);
    assert.match(h.created[0].prompt ?? '', /no commit: not a git repository/);
    assert.equal(h.created[0].shellType, 'shell');
    assert.equal(h.created[0].model, 'plain');
    assert.equal(h.routingCalls(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a routing failure keeps the current harness', async () => {
  const h = harness({ routing: { get: async () => { throw new Error('quota down'); } } });
  h.sessions.set('old', session({ id: 'old', shellType: 'opencode', model: 'kept' }));
  const result = await handoffSession(h.deps, 'old', {});
  assert.equal(result.session.shellType, 'opencode');
  assert.equal(result.session.model, 'kept');
  assert.match(h.created[0].prompt ?? '', /no commit: session has no working directory/);
});

const WORK = { pullRequestUrl: 'https://github.com/owner/repo/pull/9', pullRequestLinkId: 'link-1', worktree: { repoRoot: '/repo', path: '/wt', branch: 'feature', base: 'main', createdByBridge: true } };
const work = ({ pullRequestUrl, pullRequestLinkId, worktree }: Session) => ({ pullRequestUrl, pullRequestLinkId, worktree });
const NOTHING = { pullRequestUrl: undefined, pullRequestLinkId: undefined, worktree: undefined };
/** Neither git nor the folder is there. */
const noGit = { git: async () => ({ code: 0, stdout: '', stderr: '' }) as never, lookAtFolder: async () => {} };

test('the work leaves the old session before the new one gets it, and what others have changed meanwhile stays', async () => {
  const seen: unknown[] = [];
  const h = harness({ ...noGit, archive: async () => {}, before: (id, sessions) => {
    if (id === 'old') { sessions.get('old')!.pullRequestUrl = 'https://github.com/owner/repo/pull/10'; return; }
    // Now removing the old one could not take the folder away.
    seen.push(work(sessions.get('old')!));
    Object.assign(sessions.get('new-session')!, { grokSessionId: 'conversation', workingDir: '/elsewhere' });
  } });
  h.sessions.set('old', session({ id: 'old', ...WORK }));
  const result = await handoffSession(h.deps, 'old', { shellType: 'grok' });
  assert.deepEqual(h.events.slice(-3), ['queue old', 'queue new-session', 'archive']);
  assert.deepEqual(seen, [NOTHING]);
  assert.deepEqual(work(result.session), { ...WORK, pullRequestUrl: 'https://github.com/owner/repo/pull/10' });
  assert.equal(result.session.workingDir, '/wt');
  assert.equal(h.sessions.get('new-session')!.grokSessionId, 'conversation');
});

test('the old session gets its work back when the new one cannot take it, but never both have it', async () => {
  for (const [fault, old] of [['save', WORK], ['gone', WORK], ['publish', NOTHING], ['publish old', WORK]] as const) {
    const h = harness({ ...noGit, before: (id, sessions) => { if (fault === 'gone' && id === 'new-session') sessions.delete(id); } });
    h.sessions.set('old', session({ id: 'old', ...WORK }));
    const save = h.deps.saveSession;
    if (fault === 'save') h.deps.saveSession = async next => { if (next.id === 'new-session') throw new Error('disk full'); await save(next); };
    if (fault === 'publish') h.deps.publishSession = async next => { if (next.id === 'new-session') throw new Error('no line'); };
    let told = 0;
    if (fault === 'publish old') h.deps.publishSession = async next => { if (next.id === 'old' && !told++) throw new Error('no line'); };
    await assert.rejects(handoffSession(h.deps, 'old', { shellType: 'grok' }), /could not finish moving old/, fault);
    assert.deepEqual(work(h.sessions.get('old')!), old, fault);
    assert.deepEqual(h.archived, []);
  }
});

test('a pull request that the old session got meanwhile stays when its work comes back', async () => {
  const h = harness({ ...noGit, before: (id, sessions) => { if (id === 'new-session') { sessions.delete(id); sessions.get('old')!.pullRequestUrl = 'https://github.com/owner/repo/pull/11'; } } });
  h.sessions.set('old', session({ id: 'old', ...WORK }));
  await assert.rejects(handoffSession(h.deps, 'old', { shellType: 'grok' }), /could not finish moving old/);
  assert.deepEqual(work(h.sessions.get('old')!), { ...WORK, pullRequestUrl: 'https://github.com/owner/repo/pull/11' });
});

test('an archive failure names the session that was already created', async () => {
  const h = harness({ archive: async () => { throw new Error('disk full'); } });
  h.sessions.set('old', session({ id: 'old' }));
  await assert.rejects(
    () => handoffSession(h.deps, 'old', { shellType: 'shell' }),
    /Handoff created new-session but could not finish moving old: disk full/,
  );
});


test('hierarchy preflight leaves a manager running when a replacement would orphan children', async () => {
  const h = harness();
  h.sessions.set('old', session({ id: 'old' }));
  h.deps.checkHierarchy = async () => { throw new Error('Hand off the child sessions before their manager'); };
  await assert.rejects(handoffSession(h.deps, 'old'), /child sessions/);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.created, []);
});

test('without the folder of its work an agent is not handed off, and it goes on', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-handoff-')), gone = join(root, 'gone');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = (path: string) => ({ repoRoot: root, path, branch: 'feature', base: 'main', createdByBridge: true });
  // It works in its worktree. The other folder is only where it began.
  for (const [fields, there] of [[{ workingDir: gone }, false], [{ workingDir: root, worktree: worktree(gone) }, false], [{ workingDir: gone, worktree: worktree(root) }, true]] as const) {
    const h = harness({ git: noGit.git });
    h.sessions.set('old', session({ id: 'old', ...fields }));
    const handed = handoffSession(h.deps, 'old', { shellType: 'grok' });
    if (there) { await handed; assert.equal(h.created[0].workingDir, root); continue; }
    await assert.rejects(handed, { message: `Nothing was handed off: the project folder is missing: ${gone}` });
    assert.deepEqual([h.events, h.created, h.sessions.get('old')!.status], [[], [], 'running']);
  }
});

test('a handoff that an account limit forbids is refused before the old session stops', async () => {
  const run = async (fields: Partial<Session>, shellType: 'claude' | 'codex' | 'grok', check?: SessionHandoffDeps['checkAccount']) => {
    const h = harness(noGit);
    h.sessions.set('old', session({ id: 'old', shellType: 'claude', workingDir: '/work', account: 'personal', ...fields }));
    if (check) h.deps.checkAccount = check;
    const error = await handoffSession(h.deps, 'old', { shellType }).then(() => undefined, (failure: Error) => failure);
    return { error, h };
  };
  for (const shellType of ['codex', 'grok'] as const) {
    const { error, h } = await run({ allowedAccounts: ['personal'] }, shellType);
    assert.match(error?.message ?? '', /personal cannot be used with .*default account.*allowed: personal/);
    assert.deepEqual(h.events, []);
    assert.equal((await run({ allowedAccounts: ['personal', 'default'] }, shellType)).h.created[0]?.account, shellType === 'codex' ? 'default' : undefined, 'not an account of the parent');
    assert.equal((await run({}, shellType)).h.created.length, 1);
  }
  assert.equal((await run({ allowedAccounts: ['personal'] }, 'claude')).h.created[0]?.account, 'personal');
  // A session without an account must not get one of its parent, nor a default that its own list leaves out.
  for (const from of ['grok', 'codex'] as const) {
    assert.equal((await run({ shellType: from, account: undefined }, 'claude')).h.created[0]?.account, 'default');
    assert.equal((await run({ shellType: from, account: undefined, allowedAccounts: ['default'] }, 'claude')).h.created[0]?.account, 'default');
    const refused = await run({ shellType: from, account: undefined, allowedAccounts: ['personal'] }, 'claude');
    assert.match(refused.error?.message ?? '', /default account.*allowed: personal/);
    assert.deepEqual(refused.h.events, []);
  }
  // On the same harness it stays on the default account it runs on, also after a move under a parent that has an account.
  for (const shellType of ['claude', 'codex'] as const) for (const allowedAccounts of [undefined, ['default'], ['personal']]) {
    assert.equal((await run({ shellType, account: undefined, allowedAccounts, parentSessionId: 'parent' }, shellType)).h.created[0]?.account, 'default');
  }
  assert.equal((await run({ shellType: 'grok', account: undefined }, 'grok')).h.created[0]?.account, undefined);
  const asked: unknown[] = [];
  const { error, h } = await run({ parentSessionId: 'parent' }, 'codex', async input => { asked.push([input.shellType, input.account, input.parentSessionId]); throw new Error('parent says no'); });
  assert.match(error?.message ?? '', /parent says no/);
  assert.deepEqual(h.events, []);
  assert.deepEqual(asked, [['codex', 'default', 'parent']]);
});

test('the brief shows the same screen as the whole log would, and a usual log is not read whole', async () => {
  const line = (i: number) => `\x1b[38;5;12m│ step ${i}\x1b[0m did something worth a line of text ─ done\r\n`;
  const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i)).join('');
  const spinner = '\x1b[2K\x1b[1G\x1b[38;5;12m⠋\x1b[0m'.repeat(120_000);
  const logs: Record<string, { log: string; whole: boolean }> = {
    'long and full of lines': { log: lines(40_000), whole: false },
    'long, few long lines': { log: `${'w'.repeat(5000)}\n`.repeat(400), whole: false },
    // The first part ends within the 300th line from the end.
    '300 lines, the first of them cut': { log: `begin ${'\x1b[0m'.repeat(215)} end\n`.padStart(875).repeat(2000), whole: false },
    'the end is only a spinner': { log: lines(500) + spinner, whole: true },
    'one line without an end': { log: 'v'.repeat(700_000), whole: true },
    'short': { log: lines(3), whole: true },
    'empty': { log: '', whole: true },
  };
  for (const [name, { log, whole }] of Object.entries(logs)) {
    let most = 0;
    const text = await handoffScreen(async (_id, chars) => { most = Math.max(most, chars); return log.slice(-chars); }, 'old');
    assert.equal(screenTail(text, 300, 12_000), screenTail(log, 300, 12_000), name);
    if (!whole) assert.ok(most < log.length, `${name}: ${most} of ${log.length}`);
  }
});

test('the brief says that the agent before could not start', () => {
  const brief = (start?: { failed: true; why: 'disk_full' }) => buildHandoffBrief({ screen: '', commitNote: '', logText: '', diffText: '',
    session: { id: 'a', name: 'a', block: { reason: 'crashed', screenTail: '', detectedAt: '', transitionKey: 'k', ...(start && { start }) } } as Session });
  assert.match(brief({ failed: true, why: 'disk_full' }), /^reason: crashed\nstart: could not start \(the disk is full\)$/m);
  assert.doesNotMatch(brief(), /start:/);
});
