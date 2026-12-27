import { createHash } from 'node:crypto';
import { SkillRefused } from './skill-tree.js';
import { reachSchema, type Counters, type Reach } from './skill-sync-protocol.js';
import { PER_COMPUTER_MARK as MARK, type SkillAllowed as Allowed, type SkillPerComputer } from './skills-protocol.js';

/** Harnesses with accounts of their own; their ids can be the same. */
const WITH_ACCOUNTS = ['claude', 'codex'] as const;
type Entry = Reach['on'][number];
type Numbered = Entry['set'][number];
type Choice = 'all' | string[];
export type { Reach };

export const readReach = (value: unknown): Reach | undefined => reachSchema.safeParse(value).data;

const sorted = (choice: Choice | undefined): Choice => choice === undefined || choice === 'all' ? 'all' : [...new Set(choice)].sort();
/** The same choice always looks the same: accounts of a harness that does not get the skill say nothing. */
const plain = (choice: Allowed | null) => choice && [sorted(choice.harnesses), ...WITH_ACCOUNTS.map(harness => choice.harnesses === 'all' || choice.harnesses.includes(harness) ? sorted(choice.accounts[harness]) : null)];
const same = (a: Allowed | null, b: Allowed | null) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));
/** The same choice written the same way. */
const tidy = <T extends Allowed | null>(choice: T): T => choice && { ...choice, harnesses: sorted(choice.harnesses), accounts: Object.fromEntries(WITH_ACCOUNTS.flatMap(harness => choice.accounts[harness] === undefined ? [] : [[harness, sorted(choice.accounts[harness])]])) };
const inOrder = (on: Entry[]): Entry[] => on.map(entry => ({ ...entry, for: [...entry.for].sort() })).sort((a, b) => a.for[0] < b.for[0] ? -1 : 1);

export const allowedFor = (reach: Reach, computerId: string): Allowed => reach.on.find(entry => entry.for.includes(computerId))?.choice ?? reach.rest.choice;
export const reachesAccount = ({ harnesses, accounts }: Allowed, harness: string, account?: string): boolean => {
  if (harnesses !== 'all' && !harnesses.includes(harness)) return false;
  const chosen = account !== undefined && (WITH_ACCOUNTS as readonly string[]).includes(harness) ? accounts[harness as typeof WITH_ACCOUNTS[number]] : undefined;
  return chosen === undefined || chosen === 'all' || chosen.includes(account!);
};

/** One choice for each of these homes, each named by the ids of its bridges; an entry they share with others stays whole. `null`: as the rest. */
export function setChoice(reach: Reach, homes: ReadonlyArray<readonly string[]>, choice: Allowed | null, set: Numbered): Reach {
  const whole: string[][] = [];
  for (const home of [...homes, ...reach.on.map(entry => entry.for).filter(ids => ids.some(one => homes.some(home => home.includes(one))))]) {
    const met = whole.filter(ids => ids.some(one => home.includes(one)));
    whole.splice(0, whole.length, ...whole.filter(ids => !met.includes(ids)), [...new Set([...met.flat(), ...home])]);
  }
  const left = reach.on.filter(entry => !whole.some(ids => ids.includes(entry.for[0])));
  return { ...reach, on: inOrder([...left, ...whole.map(ids => ({ for: ids, choice, set: [set] }))]) };
}
/**
 * Without the choices of computers that are no longer on the list, taken off with `set`. What is left of the entry of a home is a new one:
 * with its old number it could not be told from the whole one that others still have.
 */
export const dropComputers = (reach: Reach, ids: readonly string[], set: Numbered): Reach =>
  ({ ...reach, on: reach.on.flatMap(entry => { const left = entry.for.filter(one => !ids.includes(one)); return left.length === entry.for.length ? [entry] : left.length ? [{ ...entry, for: left, set: [set] }] : []; }) });

/** Two people said the same for later computers: it holds only for the lists of both. One who said it for all others counts before that. */
const laterOf = (rests: Array<Reach['rest']>): Pick<Reach['rest'], 'later'> => {
  const lists = rests.map(rest => rest.later);
  if (lists.some(list => list === undefined)) return {};
  return { later: sorted((lists as Choice[]).reduce((one, two) => one === 'all' ? two : two === 'all' ? one : one.filter(id => two.includes(id)))) };
};
/** A choice with the version it belongs to. */
export interface ReachOf { reach: Reach; version: Counters; /** Its list, when it is known. */ computers?: Choice }
const covers = (version: Counters, { key, n }: Numbered) => Object.hasOwn(version, key) && version[key] >= n;
const nameOf = ({ key, n }: Numbered) => `${key} ${n}`;
/** Each number once, in one order. */
const numbers = (...sets: Numbered[][]): Numbered[] => [...new Map(sets.flat().map(one => [nameOf(one), one]))].sort(([a], [b]) => a < b ? -1 : 1).map(([, one]) => one).slice(0, 100);
/** The numbers that the other side has as well, or has not heard of. One that it covers and no longer has was replaced or taken away there. */
const alive = (set: Numbered[], there: Numbered[], version: Counters) => { const has = new Set(there.map(nameOf)); return set.filter(one => has.has(nameOf(one)) || !covers(version, one)); };
/**
 * One choice out of two made apart, the same whichever side does it. Each computer counts for itself: the later choice for it wins, and one that
 * a version covers and no longer has was taken away. `asks`: two people chose differently for these. `homes`: ids known to be bridges on one home.
 * What only stayed as it was (`kept`) says nothing against a choice for that computer, but it is no answer to one for all others either; and a choice
 * for later computers says nothing of those that came onto the other list meanwhile. Then a person is asked, so that nobody loses or gets it unsaid.
 * `settle`: a person answered with the side of `a`; where the two differ its choice counts, with this number.
 */
export function joinReach(a: ReachOf, b: ReachOf, homes: ReadonlyArray<readonly string[]> = [], settle?: Numbered): { reach: Reach } | { asks: Array<string[] | 'rest'> } {
  const asks: Array<string[] | 'rest'> = [];
  const left = (from: ReachOf, to: ReachOf) => from.reach.on.flatMap(entry => {
    const set = alive(entry.set, to.reach.on.filter(other => other.for.some(one => entry.for.includes(one))).flatMap(other => other.set), to.version);
    return set.length ? [{ ...entry, set }] : [];
  });
  const groups: Entry[][] = [], own = left(a, b);
  for (const entry of [...own, ...left(b, a)]) {
    const near = new Set([...entry.for, ...homes.filter(home => home.some(one => entry.for.includes(one))).flat()]);
    const met = groups.filter(group => group.some(other => other.for.some(one => near.has(one))));
    groups.splice(0, groups.length, ...groups.filter(group => !met.includes(group)), [...met.flat(), entry]);
  }
  const [mine, theirs] = [a.reach.rest, b.reach.rest], [here, there] = [alive(mine.set, theirs.set, b.version), alive(theirs.set, mine.set, a.version)];
  const on = groups.map((all): Entry => {
    const ids = [...new Set(all.flatMap(entry => entry.for))].sort(), said = all.filter(entry => !entry.kept), group = said.length ? said : all, set = numbers(...group.map(entry => entry.set));
    if (!said.length) {
      // `other`: the choice for all others that a person made on the other side, without knowing of this.
      const isMine = all.some(entry => own.includes(entry)), both = isMine && all.some(entry => !own.includes(entry)), other = both ? undefined : isMine ? there.length && !theirs.later ? theirs.choice : undefined : here.length && !mine.later ? mine.choice : undefined;
      if (other && !same(other, all[0].choice)) {
        if (settle) return { for: ids, choice: tidy(isMine ? all[0].choice : mine.choice), set: [settle] };
        asks.push(ids);
      }
    }
    if (group.some(entry => !same(entry.choice, group[0].choice))) {
      if (settle) return { for: ids, choice: tidy((group.find(entry => own.includes(entry)) ?? group[0]).choice), set: [settle] };
      asks.push(ids);
    }
    return { for: ids, choice: tidy(group[0].choice), set, ...(!said.length && { kept: true as const }) };
  });
  const grew = (later: Choice | undefined, list: Choice | undefined) => later !== undefined && later !== 'all' && list !== undefined && (list === 'all' || list.some(id => !later.includes(id)));
  const differ = !same(mine.choice, theirs.choice) && ((here.length > 0 && there.length > 0) || (here.length > 0 && grew(mine.later, b.computers)) || (there.length > 0 && grew(theirs.later, a.computers)));
  if (differ && !settle) asks.unshift('rest');
  const rest: Reach['rest'] = differ && settle ? { choice: tidy(mine.choice), set: [settle] } : { choice: tidy(here.length ? mine.choice : theirs.choice), set: here.length || there.length ? numbers(here, there) : numbers(mine.set, theirs.set), ...laterOf(here.length && !there.length ? [mine] : there.length && !here.length ? [theirs] : [mine, theirs]) };
  return asks.length ? { asks } : { reach: { rest, on: inOrder(on) } };
}

/** The two choices for each of these that a person has to weigh; `rest` as an empty list. */
export function askedChoices(a: ReachOf, b: ReachOf): Array<{ for: string[]; here: Allowed; there: Allowed }> {
  const joined = joinReach(a, b);
  return 'asks' in joined ? joined.asks.map(ids => ids === 'rest' ? { for: [], here: a.reach.rest.choice, there: b.reach.rest.choice }
    : { for: ids, here: allowedHere(a.reach, ids) ?? a.reach.rest.choice, there: allowedHere(b.reach, ids) ?? b.reach.rest.choice }) : [];
}

/** Asked for many times in each round; a choice is never changed, only replaced. */
const markers = new WeakMap<Reach, string>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32 - MARK.length);
/**
 * Stands among the accounts of a version whose skill is for other accounts on each computer. An older ftown drops the choice itself, but takes this
 * for an account it does not have, and keeps it until a person there chooses other accounts. So a version always says which choice belongs to it.
 */
export function marker(reach: Reach): string {
  const known = markers.get(reach);
  if (known) return known;
  const { rest, on } = reach, made = MARK + digest([[plain(rest.choice), numbers(rest.set).map(nameOf), ...rest.later ? [sorted(rest.later)] : []], ...inOrder(on).map(entry => [entry.for, plain(entry.choice), numbers(entry.set).map(nameOf), ...entry.kept ? ['kept'] : []])]);
  markers.set(reach, made);
  return made;
}
export const markerIn = (accounts: 'all' | readonly string[]): string | undefined => accounts === 'all' ? undefined : accounts.find(account => account.startsWith(MARK));
/** What was chosen, without who chose it and when: for the mark of a counted number. */
export const reachContent = ({ rest, on }: Reach): unknown => [plain(rest.choice), ...inOrder(on).map(entry => [entry.for, plain(entry.choice)])];

/** What a page has seen of a version: whom it is for. Two versions with the same content have the same one, whoever counted them. */
export const contentMark = (version: { computers: Choice; harnesses: Choice; accounts: Choice; reach?: Reach }): string => {
  const choice = choiceOfVersion(version);
  return digest([sorted(version.computers), choice.kind, choice.kind === 'known' ? reachContent(choice.reach) : choice.kind === 'plain' ? [sorted(version.harnesses), sorted(version.accounts)] : null]);
};

/** The two lists that an ftown before 0.30.140 knows: what all these choices have in common, so it can get less than chosen but never more. */
export function oldLists(choices: readonly Allowed[]): { harnesses: Choice; accounts: Choice } {
  const common = (lists: Choice[]): Choice => lists.reduce((one, two) => one === 'all' ? two : two === 'all' ? one : one.filter(item => two.includes(item)), 'all');
  const harnesses = common(choices.map(choice => choice.harnesses));
  const lists = WITH_ACCOUNTS.filter(harness => harnesses === 'all' || harnesses.includes(harness)).map(harness => common(choices.map(choice => choice.accounts[harness] ?? 'all')));
  // One list for Claude and Codex, and `default` is in both: an id counts only when it was chosen for each of them.
  const accounts = common(lists);
  return { harnesses: sorted(harnesses), accounts: sorted(accounts) };
}
export function oldChoice(reach: Reach): { harnesses: Choice; accounts: string[] } {
  const { harnesses, accounts } = oldLists([reach.rest.choice, ...reach.on.flatMap(entry => entry.choice ?? [])]);
  return { harnesses, accounts: [...accounts === 'all' ? [] : accounts, marker(reach)] };
}
/** What the two lists mean: an account id counts for Claude and for Codex. */
export const allowedOf = ({ harnesses, accounts }: { harnesses: Choice; accounts: Choice }): Allowed => ({ harnesses, accounts: accounts === 'all' ? {} : { claude: accounts, codex: accounts } });
export const sameAllowed = (a: Allowed, b: Allowed): boolean => same(a, b);
/** The choice for a home folder with these bridges; undefined when it was made for each of them apart, and differently: only a person can say then. */
export function allowedHere(reach: Reach, ids: readonly string[]): Allowed | undefined {
  const [first = reach.rest.choice, ...more] = reach.on.filter(entry => entry.for.some(one => ids.includes(one))).map(entry => entry.choice ?? reach.rest.choice);
  return more.every(choice => same(choice, first)) ? first : undefined;
}
/** What is chosen. `later`: `rest` is only for computers added after this list. `kept`: nobody chose it, it stays as it was. */
export interface Wish { rest?: Allowed; later?: Choice; on: Array<SkillPerComputer['on'][number] & { kept?: true }> }
/** The reach after a person chose: only what is different gets the new number. `from`: the present one, or what counted for all computers until now. */
export function chosenReach(from: Reach | Allowed, { rest, later, on }: Wish, set: Numbered): Reach {
  let reach: Reach = 'rest' in from ? from : { rest: { choice: tidy(from), set: [set] }, on: [] };
  // What a person says for all others also holds where nobody had chosen, and for later computers only until now.
  if (rest && !later) for (const entry of reach.on.filter(entry => entry.kept && !on.some(other => other.for.some(id => entry.for.includes(id))))) reach = setChoice(reach, [entry.for], null, set);
  if (rest && (!same(rest, reach.rest.choice) || (reach.rest.later && !later))) reach = { ...reach, rest: { choice: tidy(rest), set: [set], ...(later && { later: sorted(later) }) } };
  for (const { for: ids, choice, kept } of on) {
    const entry = reach.on.find(entry => ids.some(one => entry.for.includes(one)));
    if (entry ? same(entry.choice, choice) && !(entry.kept && !kept) && ids.every(one => entry.for.includes(one)) : choice === null) continue;
    reach = setChoice(reach, [ids], tidy(choice), set);
    if (kept) reach = { ...reach, on: reach.on.map(entry => entry.for.includes(ids[0]) ? { ...entry, kept } : entry) };
  }
  return reach;
}
/** A choice only for computers that are added after this: every place on the list that followed the rest until now gets that as a choice of its own. */
export function withLater(from: Reach | Allowed, { rest, later, on }: { rest?: Allowed; later?: Allowed; on: SkillPerComputer['on'] }, places: readonly string[][], before: Choice = 'all'): Wish {
  if (!later) return { ...(rest && { rest }), on };
  const reach: Reach | undefined = 'rest' in from ? from : undefined, now = reach ? reach.rest.choice : from as Allowed;
  if (same(now, later)) return { on };
  const has = (entries: ReadonlyArray<{ for: string[]; choice: Allowed | null }>, ids: readonly string[]) => entries.some(entry => entry.choice && entry.for.some(id => ids.includes(id)));
  return { rest: later, later: before, on: [...on, ...places.filter(ids => !has(on, ids) && !has(reach?.on ?? [], ids)).map(ids => ({ for: ids, choice: now, /* Somebody said that it gets the same as the others: that is a choice. */ ...(!reach?.on.some(entry => entry.for.some(id => ids.includes(id))) && { kept: true as const }) }))] };
}
/** Accounts were chosen on computers that the skill does not go to. */
export class NotOnList extends SkillRefused { constructor(skill: string, readonly places: string[][], nameOf: (id: string) => string = id => id) { const names = places.map(ids => ids.map(nameOf).join(' and ')).join(', ');
  super(`${skill} does not go to ${names}, so nobody there would get it. Add ${places.length === 1 ? 'that computer' : 'those computers'} too, or leave ${places.length === 1 ? 'its' : 'their'} accounts out`); } }
/** What a person's answer makes of two choices of which a number was counted twice: that of `a`, new wherever the other one differs. */
export function settledReach(a: Reach, b: Reach, set: Numbered): Reach {
  const there = (entry: Entry) => b.on.find(other => other.for.join() === entry.for.join());
  return { rest: same(a.rest.choice, b.rest.choice) ? a.rest : { choice: a.rest.choice, set: [set] }, on: a.on.map(entry => { const other = there(entry); return other && same(other.choice, entry.choice) ? entry : { for: entry.for, choice: entry.choice, set: [set] }; }) };
}
/** What a page or command line shows of it. */
export const perComputer = ({ rest, on }: Reach): SkillPerComputer => ({ rest: rest.choice, on: on.map(({ for: ids, choice }) => ({ for: ids, choice })) });

/** `plain`: only the two lists count, for every computer. `lost`: there is a choice per computer, but it got lost on the way. */
export function choiceOfVersion({ accounts, reach }: { harnesses: Choice; accounts: Choice; reach?: Reach }): { kind: 'plain' } | { kind: 'known'; reach: Reach } | { kind: 'lost'; marker: string } {
  const found = markerIn(accounts);
  if (!found) return { kind: 'plain' };
  return reach && marker(reach) === found ? { kind: 'known', reach } : { kind: 'lost', marker: found };
}
export const knownReach = (version: Parameters<typeof choiceOfVersion>[0]): Reach | undefined => { const choice = choiceOfVersion(version); return choice.kind === 'known' ? choice.reach : undefined; };
/** With the choice that got lost on the way, when one of these is it; without one that does not belong to the version. */
export function withReach<T extends Parameters<typeof choiceOfVersion>[0]>(version: T, known: Iterable<Reach | undefined>): T {
  const choice = choiceOfVersion(version);
  if (choice.kind === 'known') return version;
  if (choice.kind === 'lost') for (const reach of known) if (reach && marker(reach) === choice.marker) return { ...version, reach };
  return version.reach ? { ...version, reach: undefined } : version;
}
