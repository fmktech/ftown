import { PER_COMPUTER_MARK, SKILL_UNSHOWN, SKILLS_PER_COMPUTER_SINCE, type Skill, type SkillAllowed, type SkillHarnessInfo, type SkillPerComputer, type SkillSyncState, type SkillChange, type SkillChangeAnswer, type SkillInventory, type SkillSource, type SkillState, type SkillReach } from './skills-protocol.js';

/** Compares the skills of several computers. Used by the CLI and the dashboard; no Node imports. */
export interface SkillComputer {
  id: string; name: string;
  /** `outdated`: its ftown is too old to list skills. Only `ready` computers can be said to lack a skill. */
  status: 'loading' | 'ready' | 'offline' | 'outdated' | 'error';
  inventory?: SkillInventory; /** What it said before the connection was lost. */ last?: SkillInventory; error?: string;
}
/** `unknown`: this computer gave no complete list. `unchecked`: found, but not read completely. `single`: no other computer has a copy to compare with. */
export type SkillCellState = 'same' | 'single' | 'differs' | 'broken' | 'unchecked' | 'missing' | 'unknown';
export interface SkillCell { computerId: string; state: SkillCellState; copies: Skill[]; /** Letters of the content versions found here, when versions differ. */ versions: string[] }
export interface SkillRow {
  key: string; name: string; description: string; source: SkillSource; plugin?: string;
  differs: boolean; cells: SkillCell[];
  /** Distinct contents, most common first. `modifiedAt`: the latest file change in any copy. */ versions: Array<{ letter: string; hash: string; modifiedAt: number | null }>;
}

const BROKEN: ReadonlySet<SkillState> = new Set(['broken-link', 'link-loop', 'no-skill-file', 'bad-front-matter', 'unreadable']);
export const isBroken = (state: SkillState): boolean => BROKEN.has(state);
export const isManaged = (source: SkillSource): boolean => source === 'plugin' || source === 'claude.ai' || source === 'system';

/** ftown's own skill and the user's skills share names; a plugin's, a project's and claude.ai's are separate skills. */
function rowKey(skill: Skill): string {
  const group = skill.source === 'ftown' ? 'user' : skill.source;
  return JSON.stringify([group, skill.plugin ?? '', skill.name]);
}

const letter = (index: number): string => index < 26 ? String.fromCharCode(65 + index) : `${letter(Math.floor(index / 26) - 1)}${letter(index % 26)}`;

export function compareSkills(computers: readonly SkillComputer[]): SkillRow[] {
  const groups = new Map<string, Map<string, Skill[]>>();
  for (const computer of computers) for (const skill of computer.inventory?.skills ?? []) {
    const key = rowKey(skill);
    const group = groups.get(key) ?? new Map<string, Skill[]>();
    groups.set(key, group);
    group.set(computer.id, [...group.get(computer.id) ?? [], skill]);
  }
  return [...groups].map(([key, group]) => {
    const all = [...group.values()].flat();
    const counts = new Map<string, number>();
    for (const copies of group.values()) for (const hash of new Set(copies.map(copy => copy.hash))) if (hash) counts.set(hash, (counts.get(hash) ?? 0) + 1);
    const versions = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([hash], index) => {
      const times = all.flatMap(copy => copy.hash === hash && copy.modifiedAt !== null ? [copy.modifiedAt] : []);
      return { hash, letter: letter(index), modifiedAt: times.length ? Math.max(...times) : null };
    });
    const differs = versions.length > 1;
    const holders = [...group.values()].filter(copies => copies.some(copy => copy.hash)).length;
    const best = all.find(copy => copy.state === 'ok') ?? all.find(copy => copy.description) ?? all[0];
    const cells = computers.map(({ id, inventory }): SkillCell => {
      const copies = group.get(id) ?? [];
      const state: SkillCellState = !copies.length ? inventory && !inventory.incomplete ? 'missing' : 'unknown'
        : copies.some(copy => isBroken(copy.state)) ? 'broken'
          : copies.some(copy => !copy.hash) ? 'unchecked'
            : differs ? 'differs' : holders > 1 ? 'same' : 'single';
      return { computerId: id, state, copies, versions: differs ? versions.filter(version => copies.some(copy => copy.hash === version.hash)).map(version => version.letter) : [] };
    });
    return { key, name: best.name, description: best.description, source: best.source, ...(best.plugin && { plugin: best.plugin }), differs, versions, cells };
  }).sort((a, b) => a.name.localeCompare(b.name, 'en') || a.key.localeCompare(b.key, 'en'));
}

/** The harnesses that read any of these copies. */
export function readersOf(copies: readonly Skill[]): string[] {
  return [...new Set(copies.flatMap(copy => copy.places.flatMap(place => place.readers.map(reader => reader.harness))))];
}
/** Of those, the ones whose program is on that computer. */
export function installedReaders(copies: readonly Skill[], inventory: SkillInventory | undefined): string[] {
  const installed = new Set(inventory?.harnesses.filter(harness => harness.installed).map(harness => harness.id));
  return readersOf(copies).filter(harness => installed.has(harness));
}

export const SKILL_STATE_TEXT: Record<SkillState, string> = {
  ok: 'OK', 'broken-link': 'Broken link', 'link-loop': 'Links that point at each other', 'no-skill-file': 'No SKILL.md',
  'bad-front-matter': 'Name or description in SKILL.md cannot be read', unreadable: 'Cannot be read', 'outside-link': 'Links to files outside the skill; not compared',
  'too-large': 'Too large; not compared', 'timed-out': 'Took too long to read; not compared',
};
/** The version whose files changed last; undefined when that is not clear. */
export function newestVersion(row: SkillRow): string | undefined {
  const [first, second] = [...row.versions].sort((a, b) => (b.modifiedAt ?? -1) - (a.modifiedAt ?? -1));
  return second && first.modifiedAt !== null && first.modifiedAt !== second.modifiedAt ? first.letter : undefined;
}

export const SKILL_SOURCE_TEXT: Record<SkillSource, string> = {
  user: 'User folder', ftown: 'ftown', plugin: 'Plugin', 'claude.ai': 'claude.ai', project: 'Project', system: 'Administrator',
};

/** What a change does at one place; the same words in the CLI and on the page. */
export function skillStepText({ to, was, note }: SkillChangeAnswer['steps'][number], back = false): string {
  return `${stepText(to, was, back)}${note ? ` (${note})` : ''}`;
}
function stepText(to: SkillChangeAnswer['steps'][number]['to'], was: SkillChangeAnswer['steps'][number]['was'], back: boolean): string {
  const old = was === 'folder' || was === 'link' ? `; the ${was} there now goes to the backup` : '';
  if (to === 'nothing') return was === 'own-link' ? 'the link goes' : was === 'link' ? 'only the link goes' : 'goes to the backup';
  if (to === 'copy' && was === 'nothing' && back) return 'comes back here';
  return to === 'link' ? `link to the shared copy${old}` : was === 'own-link' ? 'its own copy instead of the link' : `the shared copy${old}`;
}
export const skillDoneText = ({ action, name, backup, sync, back, copies }: SkillChangeAnswer): string =>
  `${back ? `${name} is back where it was.` : action === 'share' ? `${name} is shared.${sync?.computers ? ' It goes to the other computers as soon as they are connected.' : ''}` : `${action === 'unshare' ? `${name} is no longer shared; every place has its own copy.` : `${name} is deleted${copies?.some(copy => !copy.chosen) ? ' from the places you chose' : ''}.`}${sync?.everywhere ? ' The other computers follow as soon as they are connected.' : ''}`}${backup ? ` Backup, kept until you delete it: ${backup}` : ''}`;
export const SKILL_UNFINISHED_TEXT = 'Some old folders are not in the backup yet. They are kept beside the new ones; ftown tries again when it starts, when you open the list of skills, and with the next change.';
export const skillRecoveredText = ({ action, name, result, kept }: NonNullable<SkillChangeAnswer['recovered']>): string =>
  `An interrupted change was ${result}: ${action} ${name}.${kept ? ` What was edited meanwhile is in ${kept}.` : ''}`;
/** The copy that was changed last, when that is known for certain. */
export function newestCopy<T extends { modifiedAt: number | null }>(copies: readonly T[]): T | undefined {
  if (copies.length < 2 || copies.some(copy => copy.modifiedAt === null)) return undefined;
  const [first, second] = [...copies].sort((a, b) => b.modifiedAt! - a.modifiedAt!);
  return first.modifiedAt === second.modifiedAt ? undefined : first;
}

type NameOf = (id: string) => string;
type Homes = ReadonlyArray<readonly string[]>;
/** The names of these computers. Bridges on one home folder are one computer with both names. */
export function skillPlaceNames(ids: readonly string[], nameOf: NameOf, homes: Homes = []): string[] {
  const left = new Set(ids);
  return ids.flatMap(id => {
    if (!left.has(id)) return [];
    const place = homes.find(home => home.includes(id))?.filter(one => left.has(one)) ?? [id];
    for (const one of place) left.delete(one);
    return [place.map(nameOf).join(' and ')];
  });
}
/** What a computer that is added later gets when nobody was chosen for it. */
export const SKILL_LATER_NOBODY = 'nobody, until you choose there';
const laterGetNothing = (choice: SkillPerComputer | undefined): boolean => !!choice && skillAllowedText(choice.rest) === 'nobody';
/** `choice`: who gets it on each computer, because ones that are added later can get nothing. */
export const skillComputersText = (computers: 'all' | readonly string[], nameOf: NameOf, homes?: Homes, choice?: SkillPerComputer): string =>
  computers === 'all' ? laterGetNothing(choice) ? 'all your computers' : 'all your computers, also ones you add later' : skillPlaceNames(computers, nameOf, homes).join(', ');
/** Bridges that are on the list only because another one of their home folder is. */
export const skillHomeText = (sync: SkillChangeAnswer['sync'], nameOf: NameOf): string[] => (sync?.homes ?? []).flatMap(({ for: home, added }) => {
  if (!added.length) return [];
  const before = sync!.before, names = (ids: readonly string[]) => ids.map(nameOf).join(' and '), stays = added.filter(id => before === 'all' || before?.includes(id)), comes = added.filter(id => !stays.includes(id));
  const same = (ids: string[]) => `${ids.length === 1 ? 'it uses' : 'they use'} the same home folder as ${names(home.filter(id => !added.includes(id)))}, so they count as one computer`;
  return [...stays.length ? [`Nothing changes for ${names(stays)}: ${same(stays)}. To take it off the list, leave out ${names(home)}.`] : [], ...comes.length ? [`${names(comes)} ${comes.length === 1 ? 'gets' : 'get'} it too: ${same(comes)}.`] : []];
});
/** The choice for each computer got lost on the way to the one that holds it: nobody can agree to it. */
export const isUnknownReach = ({ accounts, perComputer }: SkillReach): boolean => !perComputer && accounts !== 'all' && accounts.some(id => id.startsWith(PER_COMPUTER_MARK));
/** Whom a skill is for on one of two computers that differ in it. Harnesses and accounts are named only when they differ. */
export function skillReachText(reach: SkillReach, other: SkillReach, nameOf: NameOf, harnessOf: NameOf = id => id): string {
  const differs = (a: 'all' | readonly string[], b: 'all' | readonly string[]) => a === 'all' || b === 'all' ? a !== b : [...a].sort().join() !== [...b].sort().join();
  const { computers, harnesses, accounts } = reach;
  if (isUnknownReach(reach)) return `for ${skillComputersText(computers, nameOf)}; it is not known who gets it by this choice`;
  return [`for ${skillComputersText(computers, nameOf)}`,
    ...differs(harnesses, other.harnesses) ? [harnesses === 'all' ? 'in all harnesses' : `only in ${harnesses.map(harnessOf).join(', ')}`] : [],
    ...differs(accounts, other.accounts) ? [accounts === 'all' ? 'with all accounts' : accounts.some(id => id.startsWith(PER_COMPUTER_MARK)) ? 'with a choice for each computer' : `only with the accounts ${accounts.join(', ')}`] : []].join('; ');
}
/** Names for one computer. `infoOf`: its harnesses and accounts, when they are known. */
export interface SkillNames { nameOf: NameOf; harnessOf?: NameOf; infoOf?: (id: string) => readonly SkillHarnessInfo[] | undefined }
export const skillAccountName = ({ id, label }: { id: string; label?: string }): string => label ?? (id === 'default' ? 'Default' : id);
const HARNESS_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
/** The harnesses that can get a skill on this computer. */
export const usableHarnesses = (info: readonly SkillHarnessInfo[]): SkillHarnessInfo[] => info.filter(harness => harness.known && (harness.installed || (harness.accounts?.length ?? 0) > 1));
const accountsIn = ({ harnesses, accounts }: SkillAllowed, harness: string): 'all' | readonly string[] =>
  harnesses !== 'all' && !harnesses.includes(harness) ? [] : harness === 'claude' || harness === 'codex' ? accounts[harness] ?? 'all' : 'all';
/** Who gets a skill on one computer. With `info` the accounts are named, also where all of them get it. */
export function skillAllowedText(allowed: SkillAllowed, info?: readonly SkillHarnessInfo[], harnessOf: NameOf = id => HARNESS_NAMES[id] ?? id): string {
  if (info) {
    const parts = usableHarnesses(info).flatMap(harness => {
      const chosen = accountsIn(allowed, harness.id), all = harness.accounts ?? [];
      const names = all.filter(({ id }) => chosen === 'all' || chosen.includes(id)).map(skillAccountName);
      return all.length > 1 ? names.length ? [`${harnessOf(harness.id)}: ${names.join(', ')}`] : [] : chosen === 'all' || names.length ? [harnessOf(harness.id)] : [];
    });
    return parts.join(' · ') || 'nobody';
  }
  const { harnesses, accounts } = allowed;
  const part = (harness: 'claude' | 'codex') => { const chosen = accountsIn(allowed, harness); return chosen === 'all' ? [`${harnessOf(harness)}: all accounts`] : chosen.length ? [`${harnessOf(harness)}: ${chosen.join(', ')}`] : []; };
  const named = [accounts.claude, accounts.codex].some(list => list !== undefined && list !== 'all');
  if (harnesses === 'all' && !named) return 'all harnesses and accounts';
  // An account named without a harness counts for both, and which one has it is not known here.
  const both = named && accounts.claude?.length && String(accounts.claude) === String(accounts.codex) && accountsIn(allowed, 'claude').length && accountsIn(allowed, 'codex').length ? [`accounts ${(accounts.claude as readonly string[]).join(', ')}`] : undefined;
  return [...both ?? [...part('claude'), ...part('codex')], ...harnesses === 'all' ? ['all other harnesses'] : harnesses.filter(id => id !== 'claude' && id !== 'codex').map(harnessOf)].join(' · ') || 'nobody';
}
export const skillAllowedOn = ({ rest, on }: SkillPerComputer, id: string): SkillAllowed => on.find(entry => entry.for.includes(id))?.choice ?? rest;
/** One line for each computer that gets the skill: who gets it there. Two bridges on one home folder are one place. */
export function skillGoesToLines({ bridgeId, goesTo, sync }: Pick<SkillChangeAnswer, 'bridgeId' | 'goesTo' | 'sync'>, { nameOf, harnessOf, infoOf }: SkillNames, known: readonly string[] = []): Array<{ name: string; text: string }> {
  if (!goesTo) return [];
  const computers = sync?.computers ?? [bridgeId], ids = [...new Set([bridgeId, ...computers === 'all' ? [...goesTo.on.flatMap(entry => entry.for), ...known] : computers])], seen = new Set<string>();
  const lines = ids.flatMap(id => {
    if (seen.has(id)) return [];
    const home = (goesTo.on.find(entry => entry.for.includes(id)) ?? sync?.homes?.find(home => home.for.includes(id)))?.for.filter(one => ids.includes(one)) ?? [id];
    for (const one of home) seen.add(one);
    return [{ name: home.map(nameOf).join(' and '), text: skillAllowedText(skillAllowedOn(goesTo, id), infoOf?.(id), harnessOf) }];
  });
  return computers === 'all' ? [...lines, { name: 'Computers added later', text: laterGetNothing(goesTo) ? SKILL_LATER_NOBODY : skillAllowedText(goesTo.rest, undefined, harnessOf) }] : lines;
}
export type WithAccounts = 'claude' | 'codex';
export const hasAccounts = (harness: SkillHarnessInfo): harness is SkillHarnessInfo & { id: WithAccounts } => (harness.id === 'claude' || harness.id === 'codex') && !!harness.accounts?.length;

/** Accounts chosen in one harness of this computer; `null`: the harness has none, and gets it or not. */
export function chosenIn(allowed: SkillAllowed, harness: SkillHarnessInfo): string[] | null | undefined {
  if (allowed.harnesses !== 'all' && !allowed.harnesses.includes(harness.id)) return undefined;
  if (!hasAccounts(harness)) return null;
  const list = allowed.accounts[harness.id], ids = harness.accounts!.map(account => account.id);
  const found = list === undefined || list === 'all' ? ids : ids.filter(id => list.includes(id));
  return found.length ? found : undefined;
}
/** Who gets the skill at one place with this choice and did not have it, and who has it and does not get it any more. */
export function accountChanges({ info, copies }: { info?: readonly SkillHarnessInfo[]; copies: readonly Skill[] }, allowed: SkillAllowed | undefined, harnessOf: NameOf = id => HARNESS_NAMES[id] ?? id): { gets: string[]; loses: string[]; /** Has a copy of its own there, which another computer cannot take away. */ keeps: string[] } {
  const gets: string[] = [], loses: string[] = [], keeps: string[] = [];
  if (!allowed) return { gets, loses, keeps };
  /** A harness that is not on that computer keeps no link for the others. */ const usable = usableHarnesses(info ?? []);
  const chosenReader = (which: 'some' | 'every') => ({ harness, accounts }: { harness: string; accounts?: string[] }) => { const known = usable.find(one => one.id === harness), chosen = known && chosenIn(allowed, known); return chosen === null || (!!chosen && (!accounts || accounts[which](id => chosen.includes(id)))); };
  /**
   * Whether this place still has it afterwards; then everybody who reads it keeps the skill. A copy of its own stays for anybody chosen. A link stays only
   * where a chosen harness gets its link: in the folder for all harnesses when all of them were chosen, in the folder of an account for that account.
   * One that can read the folder of an account, too, gets a link in its own folder.
   */
  const stays = (shared: boolean, { path, readers }: Skill['places'][number]) => {
    const here = readers.filter(({ harness }) => usable.some(one => one.id === harness)), owners = here.filter(({ accounts }) => accounts);
    return !shared ? here.some(chosenReader('some')) : path.includes('/.agents/') ? here.every(chosenReader('every')) : (owners.length ? owners : here).some(chosenReader('some'));
  };
  for (const harness of usable) {
    const chosen = chosenIn(allowed, harness);
    const all = hasAccounts(harness) ? harness.accounts! : [undefined];
    for (const account of all) {
      const read = copies.flatMap(copy => copy.places.filter(place => !place.path.includes('/.ftown/') && place.readers.some(reader => reader.harness === harness.id && (!account || !reader.accounts || reader.accounts.includes(account.id)))).map(place => ({ copy, place })));
      const name = account && all.length > 1 ? `${harnessOf(harness.id)} ${skillAccountName(account)}` : harnessOf(harness.id);
      const wanted = chosen === null || (!!chosen && !!account && chosen.includes(account.id));
      if (wanted && !read.length) gets.push(name);
      else if (!wanted && read.length && !read.some(({ copy, place }) => stays(!!copy.shared, place))) (read.some(({ copy }) => copy.shared) ? loses : keeps).push(name);
    }
  }
  return { gets, loses, keeps };
}
/** What one of two choices gives a place. `gets` and `loses`: against the other choice, when the accounts there are known. */
export interface SkillSide { text: string; gets: string[]; loses: string[] }
/** What is recorded, in one form: a harness without an account is one that does not get it. */
const recorded = (allowed: SkillAllowed | null): string => {
  if (!allowed) return '';
  const [claude, codex] = (['claude', 'codex'] as const).map(harness => { const chosen = accountsIn(allowed, harness); return chosen === 'all' ? chosen : [...chosen].sort(); });
  return JSON.stringify([allowed.harnesses === 'all' ? 'all' : allowed.harnesses.filter(id => id === 'claude' ? claude.length : id === 'codex' ? codex.length : true).sort(), claude, codex]);
};
/** Two choices whole, one line for each place. `ids` is empty for computers added later. Undefined when one of the two is not known. */
export function skillSides({ here, there }: { here: SkillReach; there: SkillReach }, { nameOf, harnessOf = id => HARNESS_NAMES[id] ?? id, infoOf }: SkillNames, ends: readonly string[] = []): Array<{ ids: string[]; name: string; differs: boolean; here: SkillSide; there: SkillSide }> | undefined {
  const [a, b] = [here.perComputer, there.perComputer];
  if (!a || !b) return undefined;
  const lists = [here.computers, there.computers], entries = [...a.on, ...b.on].map(entry => entry.for);
  const ids = [...new Set([...ends, ...lists.flatMap(list => list === 'all' ? entries.flat() : list)])], homes: string[][] = [];
  for (const id of ids) if (!homes.some(home => home.includes(id))) homes.push([...new Set([id, ...entries.filter(entry => entry.includes(id)).flat().filter(one => ids.includes(one))])]);
  const names = (allowed: SkillAllowed | null, info: readonly SkillHarnessInfo[]) => usableHarnesses(info).flatMap(harness => {
    const chosen = allowed ? accountsIn(allowed, harness.id) : [], all = harness.accounts ?? [];
    return all.length > 1 ? all.filter(({ id }) => chosen === 'all' || chosen.includes(id)).map(account => `${harnessOf(harness.id)}: ${skillAccountName(account)}`) : chosen === 'all' || all.some(({ id }) => chosen.includes(id)) ? [harnessOf(harness.id)] : [];
  });
  const line = (ids: string[], name: string, text: (side: SkillReach, choice: SkillPerComputer) => string, allowed: (side: SkillReach, choice: SkillPerComputer) => SkillAllowed | null) => {
    const info = ids.length ? infoOf?.(ids[0]) : undefined, [one, two] = [names(allowed(here, a), info ?? []), names(allowed(there, b), info ?? [])], texts = [text(here, a), text(there, b)], [mine, theirs] = [allowed(here, a), allowed(there, b)];
    // The accounts of today can be the same while only one of the two counts for later ones: then what is recorded says more.
    const differs = texts[0] !== texts[1] || recorded(mine) !== recorded(theirs);
    if (differs && texts[0] === texts[1] && mine && theirs) texts.splice(0, 2, skillAllowedText(mine, undefined, harnessOf), skillAllowedText(theirs, undefined, harnessOf));
    const side = (text: string, mine: string[], other: string[]): SkillSide => ({ text, gets: mine.filter(name => !other.includes(name)), loses: other.filter(name => !mine.includes(name)) });
    return { ids, name, differs, here: side(texts[0], one, two), there: side(texts[1], two, one) };
  };
  const of = (home: string[]) => ({ computers }: SkillReach, choice: SkillPerComputer) => computers !== 'all' && !home.some(id => computers.includes(id)) ? null : skillAllowedOn(choice, home.find(id => choice.on.some(entry => entry.for.includes(id))) ?? home[0]);
  return [...homes.map(home => line(home, home.map(nameOf).join(' and '), (side, choice) => { const allowed = of(home)(side, choice); return allowed ? skillAllowedText(allowed, infoOf?.(home[0]), harnessOf) : 'not on the list'; }, of(home))),
    ...lists.includes('all') ? [line([], 'Computers added later', ({ computers }, choice) => computers !== 'all' ? 'not on the list' : laterGetNothing(choice) ? SKILL_LATER_NOBODY : skillAllowedText(choice.rest, undefined, harnessOf), () => null)] : []];
}
const UNSHOWN_TEXT: Record<typeof SKILL_UNSHOWN[number], [one: string, more: string]> = {
  keeps: ['keeps what it has', 'keep what they have'], follows: ['keeps its choice, and whoever is not chosen there loses it', 'keep their choice, and whoever is not chosen there loses it'],
  later: ['gets what you choose for computers added later', 'get what you choose for computers added later'],
  gets: ['gets it too, in all its harnesses and accounts', 'get it too, in all their harnesses and accounts'], stops: ['stops syncing it and keeps its copy', 'stop syncing it and keep their copies'],
  deleted: ['deletes it too', 'delete it too'], version: ['gets this version too', 'get this version too'],
};
/** Who is not on the page, and what the change means there: a person agrees to that, too. */
export const skillUnshownText = ({ unshown = [] }: Pick<NonNullable<SkillChangeAnswer['sync']>, 'unshown'>): string[] => unshown.map(({ names, more, what }) => {
  const who = [...names, ...more ? [more === 1 ? 'one more computer that may have it' : `${more} more computers that may have it`] : []], text = who.length > 1 ? `${who.slice(0, -1).join(', ')} and ${who.at(-1)}` : who[0];
  return `Not on this page: ${text}. ${names.length + more === 1 ? 'It' : 'They'} ${UNSHOWN_TEXT[what][names.length + more === 1 ? 0 : 1]}.`;
});
/** Who has a skill without being chosen: an ftown before 0.30.142 left such links, and later ones do when the program of a chosen harness is not found. */
export const skillKeptText = (names: readonly string[]): string => `${names.join(', ')} still ${names.length === 1 ? 'has' : 'have'} it without being chosen. An edit does not change that`;
/** Somebody is left out on another computer: who reads the folder of a chosen account there gets it all the same, and only that computer knows who does. Cursor and Grok read `~/.claude/skills`; see `SKILL_FOLDERS`. */
const SKILL_ALSO_THERE = 'On the other computers, a harness that was not chosen but reads the folder of a chosen account gets it too, for example Cursor or Grok, which read the one of Claude Default.';
function leavesOutElsewhere({ bridgeId, goesTo, sync }: Pick<SkillChangeAnswer, 'bridgeId' | 'goesTo' | 'sync'>): boolean {
  if (!goesTo || !sync?.computers) return false;
  const { computers, homes = [] } = sync, own = [bridgeId, ...homes.find(home => home.for.includes(bridgeId))?.for ?? []], some = (allowed: SkillAllowed) => skillAllowedText(allowed) !== 'nobody' && !(allowed.harnesses === 'all' && (['claude', 'codex'] as const).every(harness => accountsIn(allowed, harness) === 'all'));
  const others = computers === 'all' ? goesTo.on.filter(entry => !entry.for.some(id => own.includes(id))).map(entry => skillAllowedOn(goesTo, entry.for[0])) : computers.filter(id => !own.includes(id)).map(id => skillAllowedOn(goesTo, id));
  return others.some(some) || (computers === 'all' && some(goesTo.rest));
}
const SKILL_KEPT_GO = `Whoever is not chosen loses it on every computer, also where an earlier ftown left the link. A computer with an ftown before ${SKILLS_PER_COMPUTER_SINCE} does that after its update, unless the skill is changed there before; its details then name who still has it.`;
/** What a change means for other computers, before the user says yes. */
/** `ends` names both computers where nothing is "here", as on the dashboard. */
export function skillSyncPlanText(answer: SkillChangeAnswer, nameOf: NameOf, ends?: { here: string; there?: string }): string[] {
  const { action, sync, name, goesTo } = answer;
  if (!sync) return [];
  const { computers, before, everywhere, picked, keeps } = sync, homes = sync.homes?.map(home => home.for);
  const here = ends ? `the one of ${ends.here}` : 'the one here', there = ends?.there ?? 'the other computer';
  if (computers) return [
    ...picked === 'there' ? [`The version of ${there} replaces ${here}, on every computer that syncs it. ${here[0].toUpperCase()}${here.slice(1)} goes to the backup.`]
      : picked === 'here' ? [`The version ${ends ? `of ${ends.here}` : 'here'} replaces the others, on every computer that syncs it. Each of them keeps its own in the backup.`] : [],
    `Computers: ${skillComputersText(computers, nameOf, homes, goesTo)}.`,
    ...skillHomeText(sync, nameOf),
    ...sync.unsure?.length ? [`Not known whether ${skillPlaceNames(sync.unsure, nameOf, homes).join(', ')} can take this choice. An ftown before ${SKILLS_PER_COMPUTER_SINCE} gives the skill to fewer accounts, never to more.`] : [],
    ...sync.kept ? [SKILL_KEPT_GO] : [],
    ...leavesOutElsewhere(answer) ? [SKILL_ALSO_THERE] : [],
    ...skillUnshownText(sync),
    ...before && before !== 'all' && computers !== 'all' && before.some(id => !computers.includes(id)) ? [`No longer synced, and keeps its copy: ${skillPlaceNames(before.filter(id => !computers.includes(id)), nameOf, homes).join(', ')}.`]
      : before === 'all' && computers !== 'all' ? ['Every other computer stops syncing it and keeps its copy.'] : [],
    'An edit on any of these computers reaches the others later without a question, new and changed scripts too. The version it replaces stays in the backup of each computer.',
  ];
  if (everywhere) return [...skillUnshownText(sync), action === 'remove' ? `This deletes ${name} on every computer that syncs it (${skillComputersText(before ?? 'all', nameOf)}). Each keeps a backup; a computer that is off now follows when it is back.`
    : `Every computer stops syncing it and keeps its copy (${skillComputersText(before ?? 'all', nameOf)}).`,
    ...action === 'remove' && keeps?.length ? [`${keeps.map(nameOf).join(', ')} ${keeps.length === 1 ? 'keeps its copy as its own: it is' : 'keep their copies as their own: they are'} not on the list of this skill.`] : []];
  return [`Only ${ends?.here ?? 'this computer'} stops syncing it; the others go on.`];
}
export const SKILL_SYNC_TEXT: Record<SkillSyncState, string> = {
  same: 'in sync', sending: 'gets this version at the next contact', receiving: 'has a newer version, on its way here', waiting: 'waiting for a direct connection',
  conflict: 'changed on both sides', different: 'has another skill of that name', here: 'shares another skill of that name', left: 'stopped syncing it',
  refused: 'refused', outdated: 'update needed', 'same-folder': 'uses the same home folder',
};
/** Whether the user has to choose between two versions. */
export const needsPick = (state: SkillSyncState): boolean => state === 'conflict' || state === 'different' || state === 'here';

/** Why an earlier version is not in use any more. `by`: name of the computer whose version came instead. */
export const SKILL_BACKUP_TEXT = (action: SkillChange | undefined, by: string | undefined): string => {
  const what = action === 'remove' ? 'deleted' : action === 'unshare' ? 'replaced when sharing ended' : by ? 'replaced' : action === 'share' ? 'replaced when it was shared here' : 'replaced';
  return !by ? what : action === 'share' ? `replaced by the version of ${by}` : `${what} by ${by}`;
};
