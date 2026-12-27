import { createHash } from 'node:crypto';
import { SkillRefused } from './skill-tree.js';
import { reachSchema, type Counters, type Reach } from './skill-sync-protocol.js';
import { PER_COMPUTER_MARK as MARK, type SkillAllowed as Allowed, type SkillPerComputer } from './skills-protocol.js';

/** Harnesses with accounts of their own; their ids can be the same. */
const WITH_ACCOUNTS = ['claude', 'codex'] as const;
type Entry = Reach['on'][number];
export type Numbered = Reach['set'][number];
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

export const allowedFor = (reach: Reach, computerId: string): Allowed => reach.on.find(entry => entry.for.includes(computerId))?.choice ?? reach.rest;
export const reachesAccount = ({ harnesses, accounts }: Allowed, harness: string, account?: string): boolean => {
  if (harnesses !== 'all' && !harnesses.includes(harness)) return false;
  const chosen = account !== undefined && (WITH_ACCOUNTS as readonly string[]).includes(harness) ? accounts[harness as typeof WITH_ACCOUNTS[number]] : undefined;
  return chosen === undefined || chosen === 'all' || chosen.includes(account!);
};

/** One choice for each of these homes, each named by the ids of its bridges; an entry they share with others stays whole. `null`: as the rest. */
export function setChoice(on: Entry[], homes: ReadonlyArray<readonly string[]>, choice: Allowed | null): Entry[] {
  const whole: string[][] = [];
  for (const home of [...homes, ...on.map(entry => entry.for).filter(ids => ids.some(one => homes.some(home => home.includes(one))))]) {
    const met = whole.filter(ids => ids.some(one => home.includes(one)));
    whole.splice(0, whole.length, ...whole.filter(ids => !met.includes(ids)), [...new Set([...met.flat(), ...home])]);
  }
  const left = on.filter(entry => !whole.some(ids => ids.includes(entry.for[0])));
  return inOrder([...left, ...choice ? whole.map(ids => ({ for: ids, choice })) : []]);
}

const nameOf = ({ key, n }: Numbered) => `${key} ${n}`;
/** Each number once, in one order. */
const numbers = (set: Numbered[]): Numbered[] => [...new Map(set.map(one => [nameOf(one), one]))].sort(([a], [b]) => a < b ? -1 : 1).map(([, one]) => one).slice(0, 100);
/** One reach for two that give every computer the same, however that was said; undefined when they do not. The same whichever side asks. */
export function sameReach(a: Reach, b: Reach): Reach | undefined {
  const ids = [...a.on, ...b.on].flatMap(entry => entry.for);
  // With a list of computers the rest says nothing when both name each of them. The same for each id is not enough: two of them can be one home,
  // named by one id here and by the other there.
  const rests = same(a.rest, b.rest), listed = a.list === 'all' ? [] : a.list;
  if (JSON.stringify(sorted(a.list)) !== JSON.stringify(sorted(b.list)) || (!rests && (a.list === 'all' || !listed.every(id => [a, b].every(one => one.on.some(entry => entry.for.includes(id)))))) || ![...ids, ...listed].every(id => same(allowedFor(a, id), allowedFor(b, id)))) return undefined;
  const on = [...a.on, ...b.on].reduce((all, entry) => setChoice(all, [entry.for], tidy(entry.choice)), [] as Entry[]);
  return { set: numbers([...a.set, ...b.set]), list: sorted(a.list), rest: tidy(JSON.stringify(plain(a.rest)) <= JSON.stringify(plain(b.rest)) ? a.rest : b.rest), ...((a.later || b.later) && { later: true as const }), on };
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
  const made = MARK + digest([reachContent(reach), numbers(reach.set).map(nameOf)]);
  markers.set(reach, made);
  return made;
}
export const markerIn = (accounts: 'all' | readonly string[]): string | undefined => accounts === 'all' ? undefined : accounts.find(account => account.startsWith(MARK));
/** What was chosen, without who chose it and when: for the mark of a counted number. */
export const reachContent = ({ list, rest, later, on }: Reach): unknown => [sorted(list), plain(rest), ...later ? ['later'] : [], ...inOrder(on).map(entry => [entry.for, plain(entry.choice)])];

/** What a page has seen of a version: whom it is for. Two versions with the same content have the same one, whoever counted them. */
export const contentMark = (version: { computers: Choice; harnesses: Choice; accounts: Choice; reach?: Reach }): string => {
  const choice = choiceOfVersion(version);
  return digest([sorted(version.computers), choice.kind, choice.kind === 'known' ? reachContent(choice.reach) : choice.kind === 'plain' ? [sorted(version.harnesses), sorted(version.accounts)] : null]);
};

/** The two lists that an ftown before 0.30.141 knows: what all these choices have in common, so it can get less than chosen but never more. */
export function oldLists(choices: readonly Allowed[]): { harnesses: Choice; accounts: Choice } {
  const common = (lists: Choice[]): Choice => lists.reduce((one, two) => one === 'all' ? two : two === 'all' ? one : one.filter(item => two.includes(item)), 'all');
  const harnesses = common(choices.map(choice => choice.harnesses));
  const lists = WITH_ACCOUNTS.filter(harness => harnesses === 'all' || harnesses.includes(harness)).map(harness => common(choices.map(choice => choice.accounts[harness] ?? 'all')));
  // One list for Claude and Codex, and `default` is in both: an id counts only when it was chosen for each of them.
  const accounts = common(lists);
  return { harnesses: sorted(harnesses), accounts: sorted(accounts) };
}
export function oldChoice(reach: Reach): { harnesses: Choice; accounts: string[] } {
  const { harnesses, accounts } = oldLists([reach.rest, ...reach.on.map(entry => entry.choice)]);
  return { harnesses, accounts: [...accounts === 'all' ? [] : accounts, marker(reach)] };
}
/** What the two lists mean: an account id counts for Claude and for Codex. */
export const allowedOf = ({ harnesses, accounts }: { harnesses: Choice; accounts: Choice }): Allowed => ({ harnesses, accounts: accounts === 'all' ? {} : { claude: accounts, codex: accounts } });
export const sameAllowed = (a: Allowed, b: Allowed): boolean => same(a, b);
/** The choice for a home folder with these bridges; undefined when it was made for each of them apart, and differently: only a person can say then. */
export function allowedHere(reach: Reach, ids: readonly string[]): Allowed | undefined {
  const [first = reach.rest, ...more] = reach.on.filter(entry => entry.for.some(one => ids.includes(one))).map(entry => entry.choice);
  return more.every(choice => same(choice, first)) ? first : undefined;
}
/** The reach after a person chose, for these computers. One number stands for all of it, also when only the list is another one. `again`: it is said anew. */
export function chosenReach(from: Reach | Allowed, { rest, later, on }: { rest?: Allowed; /** `rest` is only for computers added later. */ later?: true; on: SkillPerComputer['on'] }, list: Choice, set: Numbered, again = false): Reach {
  const present: Reach | undefined = 'rest' in from ? from : undefined, listed = (ids: readonly string[]) => list === 'all' ? [...ids] : ids.filter(id => list.includes(id));
  const others = tidy(rest ?? present?.rest ?? from as Allowed), isLater = rest ? later : present?.later;
  let entries = present?.on ?? [];
  // `As the others` is said for that computer, too: when the rest is only for later ones, it stands there by name.
  for (const { for: ids, choice } of on) entries = setChoice(entries, [ids], tidy(choice ?? (isLater ? others : null)));
  const next: Reach = { set: [set], list: sorted(list), rest: others, ...(isLater && { later: true as const }), on: inOrder(entries.flatMap(entry => { const ids = listed(entry.for); return ids.length ? [{ ...entry, for: ids }] : []; })) };
  return present && !again && JSON.stringify(reachContent(present)) === JSON.stringify(reachContent(next)) ? present : next;
}
/** A choice only for computers that are added after this: every place on the list that followed the rest until now gets that as a choice of its own. */
export function withLater(from: Reach | Allowed, { rest, later, on }: { rest?: Allowed; later?: Allowed; on: SkillPerComputer['on'] }, places: readonly string[][]): Parameters<typeof chosenReach>[1] {
  if (!later) return { ...(rest && { rest }), on };
  const reach: Reach | undefined = 'rest' in from ? from : undefined, now = reach ? reach.rest : from as Allowed;
  if (same(now, later)) return { on };
  const has = (entries: ReadonlyArray<{ for: string[]; choice: Allowed | null }>, ids: readonly string[]) => entries.some(entry => entry.choice && entry.for.some(id => ids.includes(id)));
  return { rest: later, later: true, on: [...on, ...places.filter(ids => !has(on, ids) && !has(reach?.on ?? [], ids)).map(ids => ({ for: ids, choice: now }))] };
}
/** Accounts were chosen on computers that the skill does not go to. */
export class NotOnList extends SkillRefused { constructor(skill: string, readonly places: string[][], nameOf: (id: string) => string = id => id) { const names = places.map(ids => ids.map(nameOf).join(' and ')).join(', ');
  super(`${skill} does not go to ${names}, so nobody there would get it. Add ${places.length === 1 ? 'that computer' : 'those computers'} too, or leave ${places.length === 1 ? 'its' : 'their'} accounts out`); } }
/** What a page or command line shows of it. */
export const perComputer = ({ rest, on }: Reach): SkillPerComputer => ({ rest, on });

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
