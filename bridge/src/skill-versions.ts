import type { Counters, SkillVersion } from './skill-sync-protocol.js';

/**
 * Which of two versions of a skill is newer, without clocks: each computer counts its own changes. A version whose counters are all
 * at least as high contains the other one; when neither does, both computers changed the skill while apart.
 */
const ids = (a: Counters, b: Counters) => new Set([...Object.keys(a), ...Object.keys(b)]);
const at = (counters: Counters, id: string) => Object.hasOwn(counters, id) ? counters[id] : 0;

export function compareCounters(a: Counters, b: Counters): 'equal' | 'newer' | 'older' | 'apart' {
  let more = false, less = false;
  for (const id of ids(a, b)) { more ||= at(a, id) > at(b, id); less ||= at(a, id) < at(b, id); }
  return more && less ? 'apart' : more ? 'newer' : less ? 'older' : 'equal';
}
export const joinCounters = (...all: Counters[]): Counters =>
  Object.fromEntries([...new Set(all.flatMap(Object.keys))].sort().map(id => [id, Math.max(...all.map(counters => at(counters, id)))]));
/** A version that is newer than each of these. */
export const nextCounters = (me: string, ...all: Counters[]): Counters => {
  const joined = joinCounters(...all);
  return joinCounters(joined, { [me]: at(joined, me) + 1 });
};

export const isFor = ({ computers }: Pick<SkillVersion, 'computers'>, id: string): boolean => computers === 'all' || computers.includes(id);
export const sameChoice = (a: 'all' | readonly string[], b: 'all' | readonly string[]): boolean =>
  a === 'all' || b === 'all' ? a === b : JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const both = <T extends string>(a: 'all' | T[], b: 'all' | T[]): 'all' | T[] => a === 'all' || b === 'all' ? 'all' : [...new Set([...a, ...b])].sort();
const sameSettings = (a: SkillVersion, b: SkillVersion) => sameChoice(a.computers, b.computers) && sameChoice(a.harnesses, b.harnesses) && sameChoice(a.accounts, b.accounts);

/**
 * `take`: theirs replaces mine. `join`: nothing would be lost, so the two become one. `behind`: they take mine.
 * `conflict`: only the user can say.
 */
export type SyncDecision = 'none' | 'same' | 'take' | 'join' | 'behind' | 'conflict';
export function decide(mine: SkillVersion | undefined, theirs: SkillVersion | undefined, me: string, them: string): SyncDecision {
  if (mine?.state === 'left' || theirs?.state === 'left') return 'none';
  if (!mine) return theirs?.state === 'shared' && isFor(theirs, me) ? 'take' : 'none';
  if (!theirs) return mine.state === 'shared' && isFor(mine, them) ? 'behind' : 'none';
  const order = compareCounters(mine.version, theirs.version);
  if (order === 'older') return mine.state !== 'shared' && theirs.state === 'shared' && !isFor(theirs, me) ? 'none' : 'take';
  if (mine.state === 'shared' && !isFor(mine, them)) return 'none';
  if (order === 'newer') return 'behind';
  if (theirs.state === 'shared' && !isFor(theirs, me)) return mine.state === 'shared' ? 'take' : 'none';
  const ended = mine.state !== 'shared' && theirs.state !== 'shared';
  // Every computer keeps its files when syncing stops, so an edit made meanwhile is safe.
  const harmless = mine.state === 'stopped' || theirs.state === 'stopped' || ended || (mine.state === theirs.state && mine.hash === theirs.hash);
  if (order === 'equal' && mine.state === theirs.state && mine.hash === theirs.hash && sameSettings(mine, theirs)) return 'same';
  return harmless ? 'join' : 'conflict';
}

/** One version out of two that `join`; the same on both computers, whichever does it. */
export function joinVersions(a: SkillVersion, b: SkillVersion): SkillVersion {
  const rank = (one: SkillVersion, other: SkillVersion) => one.at - other.at || (one.by < other.by ? -1 : one.by > other.by ? 1 : one.hash < other.hash ? -1 : 1);
  const lead = rank(a, b) >= 0 ? a : b;
  return { ...lead, state: a.state === 'stopped' || b.state === 'stopped' ? 'stopped' : a.state, version: joinCounters(a.version, b.version),
    computers: both(a.computers, b.computers), harnesses: both(a.harnesses, b.harnesses), accounts: both(a.accounts, b.accounts) };
}
