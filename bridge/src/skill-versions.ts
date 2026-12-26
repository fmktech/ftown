import { createHash } from 'node:crypto';
import { choiceOfVersion, joinReach, knownReach, marker, markerIn, oldChoice, reachContent, readReach } from './skill-reach.js';
import { MARKS_PER_KEY, MARKS_PER_VERSION, type Counters, type Marks, type SkillVersion } from './skill-sync-protocol.js';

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
const own = <T>(value: Record<string, T> | undefined, key: string): T | undefined => value && Object.hasOwn(value, key) ? value[key] : undefined;
/** All that is known of the numbers of `version`, or of the newest ones when there are many. The order of `all` makes no difference. */
export function joinMarks(version: Counters, ...all: Array<Marks | undefined>): Marks | undefined {
  const found = new Map<string, Map<number, Set<string>>>();
  for (const marks of all) for (const [key, numbers] of Object.entries(marks ?? {})) for (const [number, list] of Object.entries(numbers)) {
    if (Number(number) > at(version, key)) continue;
    if (!found.has(key)) found.set(key, new Map());
    const known = found.get(key)!;
    known.set(Number(number), new Set([...known.get(Number(number)) ?? [], ...list]));
  }
  const kept = [...found].sort(([a], [b]) => a < b ? -1 : 1).map(([key, numbers]) => [key, [...numbers].sort(([a], [b]) => b - a).slice(0, MARKS_PER_KEY)] as const);
  // Of the longest first: every key keeps its newest number as long as there is room for that.
  for (let left = kept.reduce((sum, [, numbers]) => sum + numbers.length, 0); left > MARKS_PER_VERSION; left--) kept.reduce((most, one) => one[1].length > most[1].length ? one : most)[1].pop();
  const rest = kept.filter(([, numbers]) => numbers.length);
  return rest.length ? Object.fromEntries(rest.map(([key, numbers]) => [key, Object.fromEntries(numbers.map(([number, list]) => [number, [...list].sort().slice(0, 50)]))])) : undefined;
}
/** The marks of a version that was just counted under `key`, made over `over`. From its content: the same change made twice is no contradiction. */
export function countedMarks(key: string, entry: Pick<SkillVersion, 'state' | 'version' | 'hash' | 'computers' | 'harnesses' | 'accounts' | 'reach' | 'marks'>, ...over: Array<Marks | undefined>): Marks | undefined {
  const list = (choice: 'all' | readonly string[]) => choice === 'all' ? choice : [...choice].sort();
  const reach = knownReach(entry);
  const mark = createHash('sha256').update(JSON.stringify([entry.state, entry.hash, list(entry.computers), ...reach ? [reachContent(reach)] : [list(entry.harnesses), list(entry.accounts)]])).digest('hex').slice(0, 8);
  return joinMarks(entry.version, entry.marks, ...over, { [key]: { [at(entry.version, key)]: [mark] } });
}
/** Whether a number that both have stood for something in `b` that `a` does not know of. */
const lacks = (a: SkillVersion, b: SkillVersion): boolean => Object.keys(b.marks ?? {}).some(key => {
  const number = String(Math.min(at(a.version, key), at(b.version, key)));
  const mine = own(own(a.marks, key), number), theirs = own(own(b.marks, key), number);
  return !!mine && !!theirs && theirs.some(mark => !mine.includes(mark));
});
/**
 * Whether a number was counted twice, so that the numbers do not say which version came later. The one that is newer as a whole must know
 * what the other one was made of; after an answer it does, and the other one need not.
 */
export function forked(a: SkillVersion, b: SkillVersion): boolean {
  const order = compareCounters(a.version, b.version);
  return (order !== 'older' && lacks(a, b)) || (order !== 'newer' && lacks(b, a));
}

/** Whether the user chose between `mine` and what else its number stood for, and `theirs` came of that: then an old record has nothing left to ask. */
const answers = (theirs: SkillVersion, mine: SkillVersion): boolean => Object.keys(mine.marks ?? {}).some(key => {
  const number = String(at(mine.version, key)), here = own(own(mine.marks, key), number), there = own(own(theirs.marks, key), number);
  return !!here && !!there && there.length > here.length && here.every(mark => there.includes(mark));
});

const contains = (a: Counters, b: Counters) => ['equal', 'newer'].includes(compareCounters(a, b));
/** A version of this computer. `retired`: keys it counted under before; what others count under them says nothing about its record any more. */
export type OwnVersion = SkillVersion & { /** Choices for each computer that it had before. */ before?: SkillVersion['reach'][]; retired?: readonly string[]; /** Such keys while nothing was counted since they were given up: this record is an old one, whichever bridge of this home found out. */ stale?: readonly string[]; /** Taken off the list: since when, and who made the last change of the version that says so. */ off?: { by: string; at: number } };
/** Whether they know of changes of this computer that its own record does not: it was put back from a backup. */
export const recordIsOld = (me: string, { version, retired = [], stale = [] }: Pick<OwnVersion, 'version' | 'retired' | 'stale'>, theirs: Counters): boolean =>
  Object.keys(theirs).some(key => (stale.includes(key) || (key.slice(0, key.lastIndexOf('.')) === me && !retired.includes(key))) && theirs[key] > at(version, key));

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
  return listed || former || (away && asks) ? { ...version, state: away ? version.state : 'shared', hash: HIDDEN, content: HIDDEN, computers: [], former: [], harnesses: 'all', accounts: 'all', marks: undefined, reach: undefined } : null;
}
/** Whether it is for the same computers, harnesses and accounts. */
export const sameSettings = (a: SkillVersion, b: SkillVersion) => sameChoice(a.computers, b.computers) && sameChoice(a.harnesses, b.harnesses) && sameChoice(a.accounts, b.accounts);

/** For whom the two together are, when nobody has to be asked: choices for different computers both count. `reach` only with a choice for each computer. */
export function joinSettings(a: SkillVersion, b: SkillVersion): Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach'> | null {
  if (sameSettings(a, b)) { const { harnesses, accounts } = a; return { harnesses, accounts, reach: knownReach(a) ?? knownReach(b) }; }
  const mine = knownReach(a), theirs = knownReach(b);
  if (!mine || !theirs || !sameChoice(a.computers, b.computers)) return null;
  const joined = joinReach({ reach: mine, version: a.version, computers: a.computers }, { reach: theirs, version: b.version, computers: b.computers });
  return 'reach' in joined && readReach(joined.reach) ? { ...oldChoice(joined.reach), reach: joined.reach } : null;
}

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
  // Not for the end of syncing: every computer keeps its files then. And two that are the same in every way have nothing to ask.
  const twice = ![mine.state, theirs.state].includes('stopped') && !(same && sameSettings(mine, theirs)) && forked(mine, theirs);
  if (order === 'older') {
    if (mine.state !== 'shared' && theirs.state === 'shared' && !isFor(theirs, me)) return 'none';
    if (twice && isFor(theirs, me)) return 'conflict';
    return mine.state === 'shared' && isFor(theirs, me) && !same && recordIsOld(me, mine, theirs.version) && !answers(theirs, mine) ? 'conflict' : 'take';
  }
  const gives = mine.state !== 'shared' || isFor(mine, them), gets = theirs.state !== 'shared' || isFor(theirs, me);
  if (order === 'newer') return !gives || !(gets || mine.state === 'shared') ? 'none' : twice && isFor(mine, them) ? 'conflict' : 'behind';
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
  const settings = joinSettings(mine, theirs);
  // The choice of this computer got lost on the way, so only the other one can join the two, or ask.
  if (!settings) return sameChoice(mine.computers, theirs.computers) && choiceOfVersion(mine).kind === 'lost' && knownReach(theirs) ? 'behind' : 'conflict';
  if (same && order === 'equal') return sameSettings(mine, theirs) ? 'same' : settings.reach && marker(settings.reach) === markerIn(mine.accounts) ? 'behind' : 'join';
  if (same) return 'join';
  return !twice && laterFiles(mine, theirs) ? 'join' : 'conflict';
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
  const version = joinCounters(a.version, b.version), marks = joinMarks(version, a.marks, b.marks), start = joinCounters(a.start, b.start), former = union(a.former, b.former);
  const settings = joinSettings(a, b);
  if (a.state === 'shared' && b.state === 'shared') return { ...(a.hash === b.hash ? last : laterFiles(a, b) ?? last), ...(settings?.reach && settings), version, start, former, ...(marks && { marks }) };
  return { ...last, state: a.state === b.state ? a.state : 'stopped', version, start, former, ...(marks && { marks }) };
}
