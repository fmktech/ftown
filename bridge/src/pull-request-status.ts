import { spawn } from 'node:child_process';
import { normalizePullRequestUrl } from './pull-request-url.js';
import { checksState } from './pull-request-checks.js';
import type { PullRequestState as PageState, PullRequestStatus as PageStatus, PullRequestStatusReason, PullRequestStatusesResponse } from './pull-request-status-protocol.js';

/** `cancelled`: a check was cancelled and nothing replaced it. That is not green, but nothing has failed either. */
export type PullRequestState = PageState | 'cancelled';
export type PullRequestStatus = Omit<PageStatus, 'state' | 'checks'> & { state: PullRequestState };
/** For a page, which may be older than this. */
export const toPage = ({ state, ...status }: PullRequestStatus): PageStatus => state === 'cancelled' ? { ...status, state: 'unknown', checks: 'cancelled' } : { ...status, state };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A check that stays away this long was removed, not repeated. A new head without its commit is no news any more either. */
const GONE_FOR_GOOD = 10 * MINUTE;
const CHECKS_PER_PAGE = 100;
/** A result this young counts as fresh. */
const FRESH_FOR = 15_000;
/**
 * The same for a look that took a refused request with it, and how long a request waits for the next look. Together they are
 * the minute between two looks, so trying again a minute after a refusal never fails.
 */
const FRESH_FOR_WANTED = 25_000, WAIT_FOR_LOOK = MINUTE - FRESH_FOR_WANTED;
/** A refused request stays part of the next looks this long. */
const WANTED_FOR = 2 * MINUTE;
const MAX_OUTPUT = 1024 * 1024;
type RunnerResult = { stdout: string; stderr: string; exitCode: number };
type Runner = (input: string) => Promise<RunnerResult>;
export interface PullRequestObservation extends PullRequestStatus {
  headOid?: string;
  attempt: number;
  /** GitHub's answer waits for a second look; no news yet for anyone who reports changes. */
  unsettled?: boolean;
}
/** What earlier looks at the same head commit found. */
interface History { headOid: string; checks: Set<string>; total: number; missingSince?: number; result?: { state: PullRequestState; since: number } }
type Entry = { url: string; state: PullRequestState; checkedAt: number | null; reason?: PullRequestStatusReason; headOid?: string; unsettled?: boolean; history?: History; /** GitHub names this head, but still gives the commit of the one before it. */ moved?: { headOid: string; since: number }; attempt: number; lastAttempt: number; nextAttempt: number; used: number; /** Until then the next look takes it first. */ wantedUntil?: number; /** The last look was made for a refused request. */ lookedForWanted?: boolean };

/** Run a single bounded gh process; credentials stay in gh's environment. */
export function runGh(input: string): Promise<RunnerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', ['api', 'graphql', '--hostname', 'github.com', '--include', '--input', '-'], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, settled = false;
    const finish = (error?: Error, code = 1) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) { child.kill('SIGKILL'); reject(error); }
      else resolve({ stdout, stderr, exitCode: code });
    };
    const timer = setTimeout(() => finish(new Error('timeout')), 15_000);
    const append = (chunk: Buffer, output: 'stdout' | 'stderr') => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) return finish(new Error('output limit'));
      if (output === 'stdout') stdout += chunk.toString('utf8'); else stderr += chunk.toString('utf8');
    };
    child.stdout.on('data', chunk => append(chunk, 'stdout'));
    child.stderr.on('data', chunk => append(chunk, 'stderr'));
    child.on('error', error => finish(error));
    child.on('close', code => finish(undefined, code ?? 1));
    child.stdin.on('error', () => { /* process exit is handled above */ });
    child.stdin.end(input);
  });
}

/** When to look again: a push can come at any time, and then the result of the old head must not stay. */
function lookAgain(state: PullRequestState): number {
  return state === 'merged' ? Infinity : state === 'closed' ? HOUR : MINUTE;
}
/** How long a result counts as up to date. Longer than the time to the next look, because many pull requests take turns. */
function goodFor(state: PullRequestState): number {
  return state === 'passed' || state === 'failed' || state === 'cancelled' ? 5 * MINUTE : lookAgain(state);
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
type Reading = { state: PullRequestState; reason?: PullRequestStatusReason; headOid?: string; checks?: string[]; total?: number; onlyCancelled?: boolean; /** The commit is not the one of this head. */ behind?: boolean };
/** Checks can share a name, for example one workflow for pushes and pull requests. A repeated check keeps its suite. */
function checkKeys(nodes: unknown): string[] {
  return (Array.isArray(nodes) ? nodes : []).map(node => {
    const check = record(node);
    return JSON.stringify([check?.name ?? check?.context, record(check?.checkSuite)?.databaseId]);
  });
}
/** Whether every check that did not succeed was cancelled, as GitHub does when it finds no machine for a job. */
function onlyCancelled(nodes: unknown, total: number): boolean {
  if (!Array.isArray(nodes) || nodes.length < total) return false;
  const bad = nodes.map(record).map(check => check?.conclusion ?? check?.state)
    .filter(result => result && !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'PENDING', 'EXPECTED'].includes(String(result)));
  return bad.length > 0 && bad.every(result => result === 'CANCELLED');
}
/** `runs`: GitHub told which run each check belongs to. */
function stateOf(value: unknown, runs: boolean): Reading {
  const pr = record(value);
  if (!pr) return { state: 'unknown', reason: 'unavailable' };
  if (pr.merged === true || pr.state === 'MERGED') return pr.merged === true && pr.state === 'MERGED' ? { state: 'merged' } : { state: 'unknown', reason: 'unavailable' };
  if (pr.merged !== false) return { state: 'unknown', reason: 'unavailable' };
  if (pr.state === 'CLOSED') return { state: 'closed' };
  if (pr.state !== 'OPEN' || typeof pr.headRefOid !== 'string' || !pr.headRefOid) return { state: 'unknown', reason: 'unavailable' };
  const nodes = record(pr.commits)?.nodes;
  const commit = Array.isArray(nodes) ? record(record(nodes[0])?.commit) : undefined;
  if (!commit) return { state: 'unknown', reason: 'unavailable' };
  if (commit.oid !== pr.headRefOid) return { state: 'unknown', reason: 'unavailable', headOid: pr.headRefOid, behind: true };
  const rollup = record(commit.statusCheckRollup);
  if (!rollup) return { state: 'unknown', reason: 'no_checks' };
  const contexts = record(rollup.contexts), count = contexts?.totalCount;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return { state: 'unknown', reason: 'unavailable' };
  if (count === 0) return { state: 'unknown', reason: 'no_checks' };
  const found = { headOid: pr.headRefOid, checks: checkKeys(contexts?.nodes), total: count };
  switch (rollup.state) {
    case 'FAILURE': case 'ERROR': {
      const state = runs ? checksState(contexts?.nodes, count) : undefined;
      return state ? { state, ...found } : { state: 'failed', ...found, onlyCancelled: onlyCancelled(contexts?.nodes, count) };
    }
    case 'PENDING': case 'EXPECTED': return { state: 'in_progress', ...found };
    case 'SUCCESS': return { state: 'passed', ...found };
    default: return { state: 'unknown', reason: 'unavailable' };
  }
}
/**
 * While GitHub repeats a check, that check is cancelled first and then missing for a moment, and the rollup of the others says
 * SUCCESS. So `passed`, `cancelled`, and `failed` because of nothing but cancelled checks, count only when no check that was there
 * before is missing and a second look says the same; until then the checks are in progress. Any other failure counts at once.
 */
function settle(entry: Entry, { state, headOid, checks = [], total = 0, onlyCancelled }: Reading, now: number): { state: PullRequestState; unsettled?: boolean } {
  if (!headOid) { entry.history = undefined; return { state }; }
  if (entry.history?.headOid !== headOid) entry.history = { headOid, checks: new Set(), total: 0 };
  const history = entry.history;
  // Beyond one page the names are not complete, but the number is.
  const missing = total < history.total || (total <= CHECKS_PER_PAGE && [...history.checks].some(check => !checks.includes(check)));
  if (!missing || (history.missingSince !== undefined && now - history.missingSince >= GONE_FOR_GOOD)) {
    history.checks = new Set(checks); history.total = total; history.missingSince = undefined;
  } else history.missingSince ??= now;
  if (state !== 'passed' && state !== 'cancelled' && !onlyCancelled) { history.result = undefined; return { state }; }
  if (history.missingSince !== undefined) { history.result = undefined; return { state: 'in_progress', unsettled: true }; }
  if (history.result?.state !== state) history.result = { state, since: now };
  return now - history.result.since >= MINUTE ? { state } : { state: 'in_progress', unsettled: true };
}
function parseGh(raw: string): { headers: string; body: Record<string, unknown> | undefined; status: number | undefined } {
  // gh --include emits HTTP headers followed by JSON. Some test runners return JSON directly.
  const split = raw.search(/\r?\n\r?\n/);
  const headers = raw.startsWith('HTTP/') && split >= 0 ? raw.slice(0, split) : '';
  const bodyText = headers ? raw.slice(split).trim() : raw.trim();
  let body: Record<string, unknown> | undefined;
  try { body = record(JSON.parse(bodyText)); } catch { /* bounded unavailable */ }
  const status = headers ? Number(/^HTTP\/\S+\s+(\d+)/.exec(headers)?.[1]) : undefined;
  return { headers, body, status };
}
function header(headers: string, name: string): string | undefined {
  return headers.split(/\r?\n/).find(line => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).trim();
}
function futureReset(headers: string, body: Record<string, unknown> | undefined, now: number): number {
  const retry = header(headers, 'retry-after');
  const retryMs = retry ? (/^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry)) : NaN;
  const resetHeader = Number(header(headers, 'x-ratelimit-reset')) * 1000;
  const rate = record(record(body?.data)?.rateLimit);
  const resetBody = typeof rate?.resetAt === 'string' ? Date.parse(rate.resetAt) : NaN;
  const values = [retryMs, resetHeader, resetBody].filter(n => Number.isFinite(n) && n > now);
  // JS timers overflow beyond 2^31-1 ms. Recheck unusually distant resets later.
  return Math.min(now + 2_000_000_000, Math.max(now + MINUTE, ...(values.length ? values : [now + 15 * MINUTE])));
}
function query(entries: Entry[]): string {
  const fields = entries.map((entry, index) => {
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(entry.url)!;
    return `r${index}: repository(owner: ${JSON.stringify(match[1])}, name: ${JSON.stringify(match[2])}) { pullRequest(number: ${match[3]}) { state merged headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: ${CHECKS_PER_PAGE}) { totalCount nodes { ... on CheckRun { name status conclusion startedAt checkSuite { databaseId workflowRun { event runNumber workflow { databaseId } } } } ... on StatusContext { context state } } } } } } } } }`;
  });
  return JSON.stringify({ query: `query { ${fields.join(' ')} rateLimit { cost remaining resetAt } }` });
}

const publicStatus = ({ headOid: _headOid, attempt: _attempt, unsettled: _unsettled, ...status }: PullRequestObservation): PullRequestStatus => status;

/** Process-wide, demand-driven PR status cache and quota gate. */
export class PullRequestStatusService {
  private readonly cache = new Map<string, Entry>();
  private launches: number[] = [];
  private cooldown = 0;
  private flight: Promise<void> | undefined;
  private sequence = 0;
  private attemptSequence = 0;
  private background = new Set<string>();
  private inFlight = new Set<string>();
  constructor(private readonly now: () => number = Date.now, private readonly runner: Runner = runGh,
    private readonly wait = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
      const end = () => { clearTimeout(timer); signal?.removeEventListener('abort', end); resolve(); };
      const timer = setTimeout(end, ms);
      signal?.addEventListener('abort', end, { once: true });
    })) {}

  /** When the next look at GitHub is allowed, for all sessions together. */
  private nextLook(now: number): number {
    this.launches = this.launches.filter(time => time > now - HOUR);
    return Math.max(this.cooldown, (this.launches.at(-1) ?? -Infinity) + MINUTE, this.launches.length >= 60 ? this.launches[0] + HOUR : 0);
  }

  private entry(value: string): string | undefined {
    let url: string;
    try { url = normalizePullRequestUrl(value); } catch { return undefined; }
    if (Number(url.slice(url.lastIndexOf('/') + 1)) > 2_147_483_647) return undefined;
    const key = url.toLowerCase();
    let entry = this.cache.get(key);
    if (!entry) { entry = { url, state: 'unknown', checkedAt: null, attempt: 0, lastAttempt: 0, nextAttempt: 0, used: 0 }; this.cache.set(key, entry); }
    entry.used = ++this.sequence;
    return key;
  }

  private evict(): void {
    while (this.cache.size > 500) {
      const oldest = [...this.cache.entries()].filter(([key]) => !this.background.has(key) && !this.inFlight.has(key)).sort((a, b) => a[1].used - b[1].used)[0];
      if (!oldest) break;
      this.cache.delete(oldest[0]);
    }
  }

  setBackgroundUrls(urls: readonly string[]): void {
    this.background.clear();
    for (const url of urls) {
      if (this.background.size >= 20) break;
      const key = this.entry(url); if (key) this.background.add(key);
    }
    this.evict();
  }

  async get(urls: readonly string[]): Promise<Pick<PullRequestStatusesResponse, 'nextRefreshAt'> & { statuses: PullRequestStatus[] }> {
    const { observations, nextRefreshAt } = await this.read(urls, true);
    return { statuses: observations.map(publicStatus), nextRefreshAt };
  }

  async getObservations(urls: readonly string[]): Promise<{ observations: PullRequestObservation[]; nextRefreshAt: string }> {
    return this.read(urls, false);
  }

  /**
   * Gate-time read: the cached entry is used only when it is young (merged is final); otherwise one refresh bypasses the TTL.
   * It waits for the next look when that is near. When it is not, `fresh` is false, also after a failure, so callers must not
   * trust the state; the next look then takes this pull request first, whoever starts it, and trying again a minute later works.
   * `signal` ends the call at once, as not fresh.
   */
  async getFresh(url: string, signal?: AbortSignal): Promise<{ status: PullRequestStatus; fresh: boolean } | null> {
    if (!signal) return this.lookFresh(url);
    let end = () => {};
    const ended = new Promise<'ended'>(resolve => { end = () => resolve('ended'); });
    if (signal.aborted) end(); else signal.addEventListener('abort', end, { once: true });
    try {
      const result = signal.aborted ? 'ended' : await Promise.race([this.lookFresh(url, signal), ended]);
      if (result !== 'ended') return result;
      const entry = this.cache.get(this.entry(url) ?? '');
      return entry ? { status: { url: entry.url, state: entry.state, checkedAt: null, stale: true }, fresh: false } : null;
    } finally { signal.removeEventListener('abort', end); }
  }

  private async lookFresh(url: string, signal?: AbortSignal): Promise<{ status: PullRequestStatus; fresh: boolean } | null> {
    let last: PullRequestObservation | undefined;
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
      const started = this.now();
      const { observations } = await this.read([url], true, true);
      last = observations[0];
      if (!last) return null;
      const entry = this.cache.get(last.url.toLowerCase()), maxAge = entry?.lookedForWanted ? FRESH_FOR_WANTED : FRESH_FOR;
      if (last.state === 'merged' || (last.checkedAt !== null && Date.parse(last.checkedAt) >= started - maxAge && !(last.reason && last.reason !== 'no_checks'))) {
        return { status: publicStatus(last), fresh: true };
      }
      if (entry) entry.wantedUntil = this.now() + WANTED_FOR;
      // A timer can end a little early, and somebody else can start the look.
      for (let ms: number; attempt === 0 && !signal?.aborted && (ms = this.nextLook(this.now()) - this.now()) > 0 && ms <= WAIT_FOR_LOOK;) await this.wait(ms, signal);
    }
    return last ? { status: publicStatus(last), fresh: false } : null;
  }

  private async read(urls: readonly string[], foreground: boolean, forceFresh = false): Promise<{ observations: PullRequestObservation[]; nextRefreshAt: string }> {
    const keys: string[] = [];
    for (const value of urls) {
      const key = this.entry(value);
      if (key && !keys.includes(key)) keys.push(key);
    }
    this.evict();
    if (this.flight) await this.flight;
    else {
      const now = this.now();
      const allowed = this.nextLook(now);
      const due = (key: string) => { const e = this.cache.get(key); return !!e && e.state !== 'merged' && (forceFresh && keys.includes(key) ? true : now >= e.nextAttempt) && (forceFresh && keys.includes(key) ? e.checkedAt === null || now > e.checkedAt + 15_000 : e.checkedAt === null || now >= e.checkedAt + lookAgain(e.state)); };
      const sort = (a: Entry, b: Entry) => a.lastAttempt - b.lastAttempt || a.used - b.used;
      const foregroundDue = (foreground ? keys : []).filter(due).map(key => this.cache.get(key)!).sort(sort);
      const backgroundDue = [...this.background].filter(due).map(key => this.cache.get(key)!).sort(sort);
      const selected: Entry[] = [];
      const add = (entry: Entry | undefined) => { if (entry && !selected.includes(entry) && selected.length < 20) selected.push(entry); };
      for (const entry of this.cache.values()) if (entry.wantedUntil !== undefined && entry.wantedUntil > now && entry.state !== 'merged') add(entry);
      if (foregroundDue.length && backgroundDue.length) { add(foregroundDue[0]); add(backgroundDue[0]); }
      for (const entry of [...new Set([...foregroundDue, ...backgroundDue])].sort(sort)) add(entry);
      if (selected.length && now >= allowed) {
        this.launches.push(now);
        for (const entry of selected) { entry.lastAttempt = now || 1; entry.attempt = ++this.attemptSequence; this.inFlight.add(entry.url.toLowerCase()); }
        this.flight = this.refresh(selected, now).finally(() => { this.inFlight.clear(); this.flight = undefined; this.evict(); });
        await this.flight;
      }
    }
    const now = this.now();
    const entries = keys.map(key => this.cache.get(key)).filter((entry): entry is Entry => !!entry);
    const observations: PullRequestObservation[] = entries.map(entry => ({ url: entry.url, state: entry.state, checkedAt: entry.checkedAt === null ? null : new Date(entry.checkedAt).toISOString(), stale: entry.checkedAt === null || now >= entry.checkedAt + goodFor(entry.state) || (entry.reason !== undefined && entry.reason !== 'no_checks'), ...(entry.reason ? { reason: entry.reason } : {}), ...(entry.headOid ? { headOid: entry.headOid } : {}), ...(entry.unsettled ? { unsettled: true } : {}), attempt: entry.attempt }));
    const nextDue = entries.filter(entry => entry.state !== 'merged').map(entry => Math.max(entry.nextAttempt, entry.checkedAt === null ? 0 : entry.checkedAt + lookAgain(entry.state)));
    const next = nextDue.length ? Math.max(now + MINUTE, this.cooldown, (this.launches.at(-1) ?? -Infinity) + MINUTE, Math.min(...nextDue), this.launches.length >= 60 ? this.launches[0] + HOUR : 0) : now + HOUR;
    return { observations, nextRefreshAt: new Date(next).toISOString() };
  }

  private async refresh(entries: Entry[], now: number): Promise<void> {
    const fail = (reason: PullRequestStatusReason, until: number) => {
      for (const entry of entries) { entry.reason = reason; entry.nextAttempt = until; }
    };
    const seen = (entry: Entry) => { entry.checkedAt = now; entry.lookedForWanted = (entry.wantedUntil ?? 0) > now; entry.wantedUntil = undefined; };
    try {
      const result = await this.runner(query(entries));
      const { headers, body, status } = parseGh(result.stdout);
      const errors = Array.isArray(body?.errors) ? body.errors : [];
      const errorText = [body?.message, ...errors.map(error => record(error)?.message)].filter(value => typeof value === 'string').join(' ').toLowerCase();
      const headerRemaining = header(headers, 'x-ratelimit-remaining');
      const rateLimited = status === 429 || (status === 403 && headerRemaining === '0') || /rate.?limit|secondary rate|abuse detection/.test(errorText) || /rate.?limit|secondary rate|abuse detection/i.test(result.stderr);
      const rate = record(record(body?.data)?.rateLimit);
      if (rateLimited || (typeof rate?.remaining === 'number' && rate.remaining <= 100)) this.cooldown = Math.max(this.cooldown, futureReset(headers, body, now));
      if (rateLimited) { fail('rate_limited', this.cooldown); return; }
      const authenticationFailure = status === 401 || /authentication|not logged|gh auth login|requires authentication/i.test(result.stderr);
      // gh can exit nonzero for GraphQL errors even when data contains useful
      // partial results. HTTP failures and malformed responses still fail globally.
      if (authenticationFailure || (result.exitCode !== 0 && errors.length === 0) || (status !== undefined && status >= 400) || !body || !record(body.data)) {
        const reason = authenticationFailure ? 'unauthenticated' : 'unavailable';
        this.cooldown = Math.max(this.cooldown, now + 5 * MINUTE); fail(reason, this.cooldown); return;
      }
      const data = record(body.data)!;
      const failedAliases = new Set<string>();
      const withoutRuns = new Set<string>();
      let unscopedError = false;
      for (const error of errors) {
        const path = record(error)?.path;
        if (!Array.isArray(path) || typeof path[0] !== 'string') { unscopedError = true; continue; }
        if (path[0] === 'rateLimit') continue;
        // Not every token may read the runs of the workflows. The rest of the answer is as good as without them.
        if (path.includes('workflowRun')) { withoutRuns.add(path[0]); continue; }
        if (/^r(?:0|[1-9]\d*)$/.test(path[0]) && Number(path[0].slice(1)) < entries.length) failedAliases.add(path[0]);
        else unscopedError = true;
      }
      entries.forEach((entry, index) => {
        if (unscopedError || failedAliases.has(`r${index}`)) {
          entry.reason = 'unavailable'; entry.nextAttempt = now + 5 * MINUTE; return;
        }
        const repository = record(data[`r${index}`]);
        const mapped = stateOf(repository?.pullRequest, !withoutRuns.has(`r${index}`));
        if (mapped.behind && entry.headOid !== undefined && entry.headOid !== mapped.headOid) entry.moved = { headOid: mapped.headOid!, since: now };
        else if (!mapped.behind || entry.moved?.headOid !== mapped.headOid) entry.moved = undefined;
        if (entry.moved) {
          // The result that was there belongs to the head before the push.
          const waits = now - entry.moved.since < GONE_FOR_GOOD;
          entry.state = waits ? 'in_progress' : 'unknown'; entry.unsettled = waits || undefined; entry.reason = waits ? undefined : 'unavailable';
          entry.headOid = mapped.headOid; entry.history = undefined; seen(entry); entry.nextAttempt = now + (waits ? MINUTE : 5 * MINUTE);
        } else if (mapped.reason === 'unavailable') {
          entry.reason = 'unavailable'; entry.nextAttempt = now + 5 * MINUTE;
        } else {
          const { state, unsettled } = settle(entry, mapped, now);
          entry.state = state; entry.unsettled = unsettled; entry.reason = mapped.reason; entry.headOid = mapped.headOid; seen(entry); entry.nextAttempt = now + lookAgain(state);
        }
      });
    } catch {
      this.cooldown = Math.max(this.cooldown, now + 5 * MINUTE); fail('unavailable', this.cooldown);
    }
  }
}
