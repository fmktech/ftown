/** What the checks of one commit say together, when only the newest run of each counts. GitHub's own word counts every run. */
export type ChecksState = 'failed' | 'in_progress' | 'cancelled' | 'passed';

const GOOD = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
type Kind = 'good' | 'running' | 'cancelled' | 'failed';
interface Check {
  kind: Kind;
  /** It runs, or it came to a result by running. */
  ran: boolean;
  /** Name, workflow and event; undefined for a check that belongs to no workflow run. */
  key?: string;
  run: number;
  start: number;
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function read(node: unknown): Check | undefined {
  const check = record(node);
  if (!check) return undefined;
  const status = check.context !== undefined;
  const word = status ? check.state : check.conclusion;
  const running = status ? word === 'PENDING' || word === 'EXPECTED' : !word && typeof check.status === 'string' && check.status !== 'COMPLETED';
  if (!running && (typeof word !== 'string' || !word)) return undefined;
  const kind: Kind = running ? 'running' : GOOD.includes(String(word)) ? 'good' : word === 'CANCELLED' ? 'cancelled' : 'failed';
  const run = record(record(check.checkSuite)?.workflowRun), workflow = record(run?.workflow)?.databaseId;
  const known = typeof run?.runNumber === 'number' && typeof workflow === 'number' && typeof check.name === 'string';
  return {
    kind, ran: running || word === 'SUCCESS' || kind === 'failed',
    ...(known ? { key: JSON.stringify([check.name, workflow, run.event]) } : {}),
    run: known ? run.runNumber as number : 0,
    start: typeof check.startedAt === 'string' ? Date.parse(check.startedAt) : NaN,
  };
}

/**
 * A cancelled check gives way to any newer one that is not cancelled itself. Its run number or its start may tell which is newer: a job that is
 * cancelled while it waits bears the time of that, and an older run that somebody repeats keeps its number. A failed one gives way only to one
 * that started later and runs or has run: a check that was skipped or cancelled says nothing about the failure.
 */
function replaced(old: Check, by: Check): boolean {
  if (old.key === undefined || by.key !== old.key || by.run === old.run) return false;
  if (old.kind === 'cancelled') return by.kind !== 'cancelled' && (by.run > old.run || by.start > old.start);
  return old.kind === 'failed' && by.ran && by.start > old.start;
}

/** Undefined when the answer is not complete or not understood; then GitHub's word has to do. */
export function checksState(nodes: unknown, total: number): ChecksState | undefined {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length !== total) return undefined;
  const all = nodes.map(read);
  if (!all.every((check): check is Check => !!check)) return undefined;
  const kinds = new Set(all.filter(old => !all.some(by => replaced(old, by))).map(check => check.kind));
  return kinds.has('failed') ? 'failed' : kinds.has('running') ? 'in_progress' : kinds.has('cancelled') ? 'cancelled' : 'passed';
}

/** Behind "PR" in a line for an agent. Without "checks" it would read as if somebody had given up the pull request. */
export const prWords = (state: string): string => state === 'cancelled' ? 'checks cancelled' : state;
