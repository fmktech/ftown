import { createHash } from 'node:crypto';
import { allowedHere, allowedOf, choiceOfVersion, knownReach, marker, markerIn, oldChoice, reachContent, readReach, sameAllowed, sameReach } from './skill-reach.js';
import { MARKS_PER_KEY, MARKS_PER_VERSION, type Counters, type Marks, type Reach, type SkillVersion } from './skill-sync-protocol.js';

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

export const contains = (a: Counters, b: Counters) => ['equal', 'newer'].includes(compareCounters(a, b));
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
  return listed || former || (away && asks) ? { ...version, state: away ? version.state : 'shared', hash: HIDDEN, content: HIDDEN, computers: [], former: [], harnesses: 'all', accounts: 'all', marks: undefined, reach: undefined, named: undefined } : null;
}
/** Whether it is for the same computers, harnesses and accounts. */
export const sameSettings = (a: SkillVersion, b: SkillVersion) => sameChoice(a.computers, b.computers) && sameChoice(a.harnesses, b.harnesses) && sameChoice(a.accounts, b.accounts);

/** The harnesses and accounts that a person named; see `named` in a version. */
export const namedAs = (set: Counters, { harnesses, accounts }: Pick<SkillVersion, 'harnesses' | 'accounts'>): NonNullable<SkillVersion['named']> => {
  const list = (choice: 'all' | readonly string[]) => choice === 'all' ? choice : [...choice].sort();
  return { set, of: createHash('sha256').update(JSON.stringify([list(harnesses), list(accounts)])).digest('hex').slice(0, 16) };
};
/** When a person said who gets it with a plan that names every link that goes; undefined when nobody did, or when that is not known. */
export function namedIn(version: Pick<SkillVersion, 'harnesses' | 'accounts' | 'reach' | 'named'>): Counters | undefined {
  const reach = knownReach(version);
  if (reach) return joinCounters(...reach.set.map(({ key, n }) => ({ [key]: n })));
  // One for each computer that got lost: once it is known again the links still have to follow it.
  if (choiceOfVersion(version).kind !== 'plain') return undefined;
  return version.named && version.named.of === namedAs({}, version).of ? version.named.set : undefined;
}
/** Whether links of somebody who was not chosen can still be there, because nobody said this choice with a plan that names what goes. */
export const isUnnamed = (version: Pick<SkillVersion, 'state' | 'harnesses' | 'accounts' | 'reach' | 'named'>): boolean =>
  version.state === 'shared' && !(version.harnesses === 'all' && version.accounts === 'all') && choiceOfVersion(version).kind === 'plain' && !namedIn(version);
/** For whom it is: the computers, who gets it there, and since when. */
export type Settings = Pick<SkillVersion, 'computers' | 'harnesses' | 'accounts' | 'reach' | 'chosen' | 'named'>;
/** When it was chosen for whom it is. When an older ftown has dropped that, the whole version: then a person is asked too often, and never too seldom. */
export function chosenOf(version: SkillVersion): Counters {
  if (version.chosen) return version.chosen;
  // An older ftown can change the list alone, and leaves the choice for each computer then.
  const reach = knownReach(version);
  return reach && sameChoice(version.computers, reach.list) ? joinCounters(...reach.set.map(({ key, n }) => ({ [key]: n }))) : version.version;
}
const settingsOf = (version: SkillVersion): Settings => { const { computers, harnesses, accounts, named } = version; return { computers, harnesses, accounts, reach: knownReach(version), chosen: chosenOf(version), named }; };
/** What this version gives a computer; undefined when that is not known. */
const givenTo = (version: SkillVersion, id: string) => { const choice = choiceOfVersion(version); return choice.kind === 'plain' ? allowedOf(version) : choice.kind === 'known' ? allowedHere(choice.reach, [id]) : undefined; };
/** Whether computer `id`, which has the skill with `now`, would get something else by a choice that was only for later computers and did not name it. */
export function unnamedIn(next: SkillVersion, now: SkillVersion, id: string): boolean {
  const reach = knownReach(next), has = now.filled ? undefined : givenTo(now, id);
  // The same choice, also when one of them does not know it: nothing new was said, and an edit asks nobody who gets the skill.
  return !!reach?.later && !sameSettings(next, now) && now.state === 'shared' && next.state === 'shared' && isFor(now, id) && isFor(next, id) && !reach.on.some(entry => entry.for.includes(id)) && !(has && sameAllowed(has, reach.rest));
}
/**
 * For whom the two are when nobody has to be asked: the choice of the side that knew the other one. Two that were made apart are never put together:
 * what came of that would be a choice that nobody made. `ids`: the computers with `a` and with `b`; what these have does not change unsaid either.
 */
export function joinSettings(a: SkillVersion, b: SkillVersion, ids?: readonly [string, string]): Settings | null {
  const mine = contains(a.version, chosenOf(b)), theirs = contains(b.version, chosenOf(a)), known = [knownReach(a), knownReach(b)];
  const holds = mine === theirs ? undefined : mine ? a : b, other = holds === a ? b : a;
  if (sameSettings(a, b)) {
    // Said by one side alone it counts only when that one knew the other: between the two an older ftown may have promised that a link stays.
    const [one, two] = [namedIn(a), namedIn(b)], set = one && two ? joinCounters(one, two) : holds && namedIn(holds);
    return { ...settingsOf(a), reach: known[0] ?? known[1], chosen: holds ? chosenOf(holds) : joinCounters(chosenOf(a), chosenOf(b)), named: set && namedAs(set, a) };
  }
  if (forked(a, b)) return null;
  if (holds) return ids && unnamedIn(holds, other, ids[holds === a ? 1 : 0]) ? null : settingsOf(holds);
  // Said for everybody, or for each computer: what counts is what every computer gets by it.
  const [one, two] = [a, b].map((version, index): Reach | undefined => known[index] ?? (choiceOfVersion(version).kind === 'plain' ? { set: [], list: version.computers, rest: allowedOf(version), on: [] } : undefined));
  const reach = (known[0] || known[1]) && one && two && sameChoice(a.computers, b.computers) ? sameReach(one, two) : undefined;
  return reach && readReach(reach) ? { computers: a.computers, ...oldChoice(reach), reach, chosen: joinCounters(chosenOf(a), chosenOf(b)), named: undefined } : null;
}
/** A version, and the computer that has it. */
export interface HeldVersion { version: SkillVersion; id: string }
/** For whom it is after a person kept `one` of these: a later choice that knew of it stays; with any other one, the choice that belongs to it is the answer. */
export function keptSettings(one: HeldVersion, others: readonly HeldVersion[]): { settings: Settings; /** It was an answer, so it is chosen anew. */ answers: boolean } {
  let kept: SkillVersion = one.version;
  for (const other of others) {
    if (other.version.state !== 'shared' || isHidden(other.version)) continue;
    const settings = joinSettings(kept, other.version, [one.id, other.id]);
    if (!settings) return { settings: settingsOf(one.version), answers: true };
    kept = { ...kept, ...settings, version: joinCounters(kept.version, other.version.version), marks: undefined };
  }
  return { settings: settingsOf(kept), answers: false };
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
    if ((twice && isFor(theirs, me)) || unnamedIn(theirs, mine, me)) return 'conflict';
    return mine.state === 'shared' && isFor(theirs, me) && !same && recordIsOld(me, mine, theirs.version) && !answers(theirs, mine) ? 'conflict' : 'take';
  }
  const gives = mine.state !== 'shared' || isFor(mine, them), gets = theirs.state !== 'shared' || isFor(theirs, me);
  if (order === 'newer') return !gives || !(gets || mine.state === 'shared') ? 'none' : (twice && isFor(mine, them)) || unnamedIn(mine, theirs, them) ? 'conflict' : 'behind';
  if (!gives || !gets) {
    if ((!gives && !gets) || mine.state !== 'shared' || theirs.state !== 'shared') return 'none';
    // A list takes a computer out only of the sharing it belongs to, not of one that a user began apart from it.
    // And not over a choice that a person made apart from that list.
    const apart = mine.chosen && theirs.chosen && !contains(mine.version, theirs.chosen) && !contains(theirs.version, mine.chosen);
    if (!apart && contains(mine.version, theirs.start) && contains(theirs.version, mine.start)) return gives ? 'take' : 'none';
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
  const settings = joinSettings(mine, theirs, [me, them]);
  // Also when this computer lost its choice: should the other one know it, it says so and joins the two. If nobody does, both have to show the question.
  if (!settings) return 'conflict';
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
  if (a.state === 'shared' && b.state === 'shared') return { ...(a.hash === b.hash ? last : laterFiles(a, b) ?? last), ...settings, version, start, former, ...(marks && { marks }) };
  return { ...last, state: a.state === b.state ? a.state : 'stopped', version, start, former, ...(marks && { marks }) };
}
