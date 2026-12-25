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
/** A version that is newer than each of these, counted under `key`. */
export const nextCounters = (key: string, ...all: Counters[]): Counters => {
  const joined = joinCounters(...all);
  return joinCounters(joined, { [key]: at(joined, key) + 1 });
};
const contains = (a: Counters, b: Counters) => ['equal', 'newer'].includes(compareCounters(a, b));
/** A version of this computer. `retired`: keys it counted under before; what others count under them says nothing about its record any more. */
export type OwnVersion = SkillVersion & { retired?: readonly string[]; /** Taken off the list: since when, and who made the last change of the version that says so. */ off?: { by: string; at: number } };
/** Whether they know of changes of this computer that its own record does not: it was put back from a backup. */
export const recordIsOld = (me: string, { version, retired = [] }: Pick<OwnVersion, 'version' | 'retired'>, theirs: Counters): boolean =>
  Object.keys(theirs).some(key => key.slice(0, key.lastIndexOf('.')) === me && !retired.includes(key) && theirs[key] > at(version, key));

export const isFor = ({ computers }: Pick<SkillVersion, 'computers'>, id: string): boolean => computers === 'all' || computers.includes(id);
export const sameChoice = (a: 'all' | readonly string[], b: 'all' | readonly string[]): boolean =>
  a === 'all' || b === 'all' ? a === b : JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
export const union = (...lists: Array<'all' | readonly string[]>): 'all' | string[] => lists.includes('all') ? 'all' : [...new Set((lists as string[][]).flat())].sort();
/** In place of the hash, for a computer the skill is not for. */
const HIDDEN = '0'.repeat(64);
export const isHidden = ({ hash }: Pick<SkillVersion, 'hash'>): boolean => hash === HIDDEN;
/** What a computer may know of a version: nothing when it was never on the list, and only that when it was taken off. `asks`: it wants this computer to have the skill. */
export function seenBy(version: SkillVersion, id: string, asks = false): SkillVersion | null {
  const listed = isFor(version, id), former = isFor({ computers: version.former }, id);
  const away = version.state === 'left' || version.state === 'out';
  if (listed && !away) return version;
  return listed || former || (away && asks) ? { ...version, state: away ? version.state : 'shared', hash: HIDDEN, content: HIDDEN, computers: [], former: [], harnesses: 'all', accounts: 'all' } : null;
}
/** Whether it is for the same computers, harnesses and accounts. */
export const sameSettings = (a: SkillVersion, b: SkillVersion) => sameChoice(a.computers, b.computers) && sameChoice(a.harnesses, b.harnesses) && sameChoice(a.accounts, b.accounts);

/** Whether the end in `mine` has nothing to do with `theirs`: that computer was not on the list any more, and changed the skill apart from it. */
export const endedApart = (mine: SkillVersion, theirs: SkillVersion, them: string): boolean =>
  mine.state === 'stopped' && theirs.state === 'shared' && !isFor(mine, them) && compareCounters(mine.version, theirs.version) === 'apart' && contains(mine.version, theirs.start);
/** Whether a computer that was taken off the list with `out` is on it again, and not only in the eyes of one that has not heard of it. */
const isBack = (out: SkillVersion, shared: SkillVersion) => compareCounters(shared.version, out.version) === 'newer' || !contains(out.version, shared.start);

/**
 * `take`: theirs replaces mine. `join`: nothing would be lost, so the two become one. `behind`: they take mine.
 * `conflict`: only the user can say.
 */
export type SyncDecision = 'none' | 'same' | 'take' | 'join' | 'behind' | 'conflict';
export function decide(mine: OwnVersion | undefined, theirs: SkillVersion | undefined, me: string, them: string): SyncDecision {
  if (mine?.state === 'left' || theirs?.state === 'left') return 'none';
  if (!mine || mine.state === 'out') return theirs?.state === 'shared' && isFor(theirs, me) && (!mine || isBack(mine, theirs)) ? 'take' : 'none';
  if (!theirs || theirs.state === 'out') return mine.state === 'shared' && isFor(mine, them) && (!theirs || isBack(theirs, mine)) ? 'behind' : 'none';
  if (endedApart(mine, theirs, them)) return 'none';
  const order = compareCounters(mine.version, theirs.version);
  const same = mine.state === theirs.state && mine.hash === theirs.hash;
  if (order === 'older') {
    if (mine.state !== 'shared' && theirs.state === 'shared' && !isFor(theirs, me)) return 'none';
    return mine.state === 'shared' && isFor(theirs, me) && !same && recordIsOld(me, mine, theirs.version) ? 'conflict' : 'take';
  }
  const gives = mine.state !== 'shared' || isFor(mine, them), gets = theirs.state !== 'shared' || isFor(theirs, me);
  if (order === 'newer') return gives && (gets || mine.state === 'shared') ? 'behind' : 'none';
  if (!gives || !gets) {
    if ((!gives && !gets) || mine.state !== 'shared' || theirs.state !== 'shared') return 'none';
    // A list takes a computer out only of the sharing it belongs to, not of one that a user began apart from it.
    if (contains(mine.version, theirs.start) && contains(theirs.version, mine.start)) return gives ? 'take' : 'none';
    return 'conflict';
  }
  if (mine.state !== 'shared' || theirs.state !== 'shared') {
    if (order === 'equal' && same) return 'same';
    if (mine.state !== 'shared' && theirs.state !== 'shared') return 'join';
    if (mine.state === 'removed' || theirs.state === 'removed') return 'conflict';
    // Every computer keeps its files when syncing stops, so an edit made meanwhile is safe. But an end that did not know of this sharing
    // does not end it. The two are never joined: their files were not, and the version would claim edits it does not have.
    const [shared, end] = mine.state === 'shared' ? [mine, theirs] : [theirs, mine];
    return (contains(end.version, shared.start) ? end : shared) === theirs ? 'take' : 'behind';
  }
  // Two choices of whom it is for: neither is widened or narrowed without an answer.
  if (!sameSettings(mine, theirs)) return 'conflict';
  if (same) return order === 'equal' ? 'same' : 'join';
  return laterFiles(mine, theirs) ? 'join' : 'conflict';
}
/** The one of two whose files came after those of the other; the other one changed something else. */
function laterFiles(a: SkillVersion, b: SkillVersion): SkillVersion | null {
  const first = contains(b.version, a.edited), second = contains(a.version, b.edited);
  return first === second ? null : first ? b : a;
}

/** One version out of two that `join`; the same on both computers, whichever does it. */
export function joinVersions(a: SkillVersion, b: SkillVersion): SkillVersion {
  const rank = (one: SkillVersion, other: SkillVersion) => one.at - other.at || (one.by < other.by ? -1 : one.by > other.by ? 1 : one.hash < other.hash ? -1 : 1);
  const last = rank(a, b) >= 0 ? a : b;
  const version = joinCounters(a.version, b.version), start = joinCounters(a.start, b.start), former = union(a.former, b.former);
  if (a.state === 'shared' && b.state === 'shared') return { ...(a.hash === b.hash ? last : laterFiles(a, b) ?? last), version, start, former };
  return { ...last, state: a.state === b.state ? a.state : 'stopped', version, start, former };
}
