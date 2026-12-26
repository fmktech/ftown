import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Counters } from './skill-sync-protocol.js';

/** Harnesses with accounts of their own; their ids can be the same. */
const WITH_ACCOUNTS = ['claude', 'codex'] as const;
const id = z.string().regex(/^[a-z0-9-]{1,32}$/), computer = z.string().min(1).max(200);
const list = z.union([z.literal('all'), z.array(id).max(200)]);
/** Where a skill goes on one computer. Of a harness that is not named under `accounts`: all accounts, also those added later. */
const allowedSchema = z.object({ harnesses: list, accounts: z.object({ claude: list.optional(), codex: list.optional() }) });
export type Allowed = z.infer<typeof allowedSchema>;
/** The number with which it was chosen; several when people made the same choice apart, so that it goes only when all of them are taken back. */
const setSchema = z.array(z.object({ key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,219}$/), n: z.number().int().positive().max(1e12) })).min(1).max(100);
const reachSchema = z.object({
  /** For every computer without a choice of its own, also one added later. */ rest: z.object({ choice: allowedSchema, set: setSchema }),
  /** `for`: more than one id when several bridges use one home. Without a choice: as the rest. */
  on: z.array(z.object({ for: z.array(computer).min(1).max(100), choice: allowedSchema.nullable(), set: setSchema })).max(1_000),
}).refine(({ on }) => { const ids = on.flatMap(entry => entry.for); return new Set(ids).size === ids.length; });
export type Reach = z.infer<typeof reachSchema>;
type Entry = Reach['on'][number];
type Numbered = z.infer<typeof setSchema>[number];
type Choice = 'all' | string[];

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

/** A choice with the version it belongs to. */
export interface ReachOf { reach: Reach; version: Counters }
const covers = (version: Counters, { key, n }: Numbered) => Object.hasOwn(version, key) && version[key] >= n;
const nameOf = ({ key, n }: Numbered) => `${key} ${n}`;
/** Each number once, in one order. */
const numbers = (...sets: Numbered[][]): Numbered[] => [...new Map(sets.flat().map(one => [nameOf(one), one]))].sort(([a], [b]) => a < b ? -1 : 1).map(([, one]) => one).slice(0, 100);
/** The numbers that the other side has as well, or has not heard of. One that it covers and no longer has was replaced or taken away there. */
const alive = (set: Numbered[], there: Numbered[], version: Counters) => { const has = new Set(there.map(nameOf)); return set.filter(one => has.has(nameOf(one)) || !covers(version, one)); };
/**
 * One choice out of two made apart, the same whichever side does it. Each computer counts for itself: the later choice for it wins, and one that
 * a version covers and no longer has was taken away. `asks`: two people chose differently for these. `homes`: ids known to be bridges on one home.
 */
export function joinReach(a: ReachOf, b: ReachOf, homes: ReadonlyArray<readonly string[]> = []): { reach: Reach } | { asks: Array<string[] | 'rest'> } {
  const asks: Array<string[] | 'rest'> = [];
  const left = (from: ReachOf, to: ReachOf) => from.reach.on.flatMap(entry => {
    const set = alive(entry.set, to.reach.on.filter(other => other.for.some(one => entry.for.includes(one))).flatMap(other => other.set), to.version);
    return set.length ? [{ ...entry, set }] : [];
  });
  const groups: Entry[][] = [];
  for (const entry of [...left(a, b), ...left(b, a)]) {
    const near = new Set([...entry.for, ...homes.filter(home => home.some(one => entry.for.includes(one))).flat()]);
    const met = groups.filter(group => group.some(other => other.for.some(one => near.has(one))));
    groups.splice(0, groups.length, ...groups.filter(group => !met.includes(group)), [...met.flat(), entry]);
  }
  const on = groups.map((group): Entry => {
    const ids = [...new Set(group.flatMap(entry => entry.for))].sort();
    if (group.some(entry => !same(entry.choice, group[0].choice))) asks.push(ids);
    return { for: ids, choice: tidy(group[0].choice), set: numbers(...group.map(entry => entry.set)) };
  });
  const [mine, theirs] = [a.reach.rest, b.reach.rest], [here, there] = [alive(mine.set, theirs.set, b.version), alive(theirs.set, mine.set, a.version)];
  if (here.length && there.length && !same(mine.choice, theirs.choice)) asks.unshift('rest');
  const rest = { choice: tidy(here.length ? mine.choice : theirs.choice), set: here.length || there.length ? numbers(here, there) : numbers(mine.set, theirs.set) };
  return asks.length ? { asks } : { reach: { rest, on: inOrder(on) } };
}

const MARK = 'chosen-per-computer-';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32 - MARK.length);
/**
 * Stands among the accounts of a version whose skill is for other accounts on each computer. An older ftown drops the choice itself, but takes this
 * for an account it does not have, and keeps it until a person there chooses other accounts. So a version always says which choice belongs to it.
 */
export const marker = ({ rest, on }: Reach): string => MARK + digest([[plain(rest.choice), numbers(rest.set).map(nameOf)], ...inOrder(on).map(entry => [entry.for, plain(entry.choice), numbers(entry.set).map(nameOf)])]);
export const markerIn = (accounts: 'all' | readonly string[]): string | undefined => accounts === 'all' ? undefined : accounts.find(account => account.startsWith(MARK));
/** What was chosen, without who chose it and when: for the mark of a counted number. */
export const reachContent = ({ rest, on }: Reach): unknown => [plain(rest.choice), ...inOrder(on).map(entry => [entry.for, plain(entry.choice)])];

/** The two lists for an ftown that knows only them: what all choices have in common, so it can get less than chosen but never more. */
export function oldChoice(reach: Reach): { harnesses: Choice; accounts: string[] } {
  const choices = [reach.rest.choice, ...reach.on.flatMap(entry => entry.choice ?? [])];
  const common = (lists: Choice[]): Choice => lists.reduce((one, two) => one === 'all' ? two : two === 'all' ? one : one.filter(item => two.includes(item)), 'all');
  const harnesses = common(choices.map(choice => choice.harnesses));
  const lists = WITH_ACCOUNTS.filter(harness => harnesses === 'all' || harnesses.includes(harness)).map(harness => common(choices.map(choice => choice.accounts[harness] ?? 'all')));
  // One list for Claude and Codex, and `default` is in both: an id counts only when it was chosen for each of them.
  const accounts = common(lists);
  return { harnesses: sorted(harnesses), accounts: [...accounts === 'all' ? [] : sorted(accounts), marker(reach)] };
}

/** `plain`: only the two lists count, for every computer. `lost`: there is a choice per computer, but it got lost on the way. */
export function choiceOfVersion({ accounts, reach }: { harnesses: Choice; accounts: Choice; reach?: Reach }): { kind: 'plain' } | { kind: 'known'; reach: Reach } | { kind: 'lost'; marker: string } {
  const found = markerIn(accounts);
  if (!found) return { kind: 'plain' };
  return reach && marker(reach) === found ? { kind: 'known', reach } : { kind: 'lost', marker: found };
}
