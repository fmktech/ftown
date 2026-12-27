import { z } from 'zod';

/** Shared by the bridge, the CLI and the dashboard. No Node imports: the dashboard bundles this file. */
export const SKILLS_PATH = '/api/skills';
/** First bridge version that answers a skills request. */
export const SKILLS_SINCE = '0.30.121';
/** Serialized bytes of the skills in one answer; the encrypted envelope and local API allow about twice that. */
export const SKILLS_PAGE_BYTES = 120_000;
export const SKILL_NAME_CHARS = 100;
export const SKILL_DESCRIPTION_CHARS = 1_024;
export const SKILL_PATH_CHARS = 1_024;
export const SKILLS_MAX_PAGES = 200;

/** Control characters, direction overrides and invisible characters never reach a terminal or page from a file or another computer. */
export function plainText(value: string, limit: number, /** Persian, Indic scripts and emoji need the two joiners in running text. */ joiners = false): string {
  const clean = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(joiners ? /(?![\u200c\u200d])\p{Cf}/gu : /\p{Cf}+/gu, '').trim();
  const points = Array.from(clean.slice(0, limit * 2));
  return points.length > limit || clean.length > limit * 2 ? points.slice(0, limit - 1).join('') + '…' : clean;
}
const text = (limit: number, joiners = false) => z.string().max(limit * 2 + 1).transform(value => plainText(value, limit, joiners));
const count = z.number().int().nonnegative().safe();
const id = z.string().regex(/^[a-z0-9-]{1,32}$/);

/** `system`: installed for every user of the computer by its administrator. */
export const SKILL_SOURCES = ['user', 'ftown', 'plugin', 'claude.ai', 'project', 'system'] as const;
export type SkillSource = typeof SKILL_SOURCES[number];

/**
 * ok; the skill cannot work as it is (broken-link, link-loop, no-skill-file, bad-front-matter, unreadable);
 * or it was not read completely and is not compared (outside-link, too-large, timed-out).
 */
export const SKILL_STATES = ['ok', 'broken-link', 'link-loop', 'no-skill-file', 'bad-front-matter', 'unreadable', 'outside-link', 'too-large', 'timed-out'] as const;
export type SkillState = typeof SKILL_STATES[number];

/** What a change means for computers that the page does not show. `keeps`: what it has; `later`: what is chosen for computers added later; `gets`: every harness and account. */
export const SKILL_UNSHOWN = ['keeps', 'follows', 'later', 'gets', 'stops', 'deleted', 'version'] as const;
export const SKILL_CHANGES = ['share', 'unshare', 'remove'] as const;
export type SkillChange = typeof SKILL_CHANGES[number];

const computerId = z.string().min(1).max(200);
/**
 * How a synced skill stands on another computer. `sending`/`receiving`: one of the two fetches it at the next contact; `conflict`: both changed it;
 * `different`: another skill of that name is there; `here`: another one is on this computer; `left`: that computer stopped syncing it.
 */
export const SKILL_SYNC_STATES = ['same', 'sending', 'receiving', 'waiting', 'conflict', 'different', 'here', 'left', 'refused', 'outdated', 'same-folder'] as const;
export type SkillSyncState = typeof SKILL_SYNC_STATES[number];
/** Which harnesses or accounts a shared skill is for. */
const choice = z.union([z.literal('all'), z.array(id).max(200)]);
export type SkillChoice = z.infer<typeof choice>;
/**
 * Where a skill goes on one computer. Claude and Codex have accounts of their own, and their ids can be the same: of one that is not named
 * under `accounts`, all accounts, also those added later.
 */
export const skillAllowedSchema = z.object({ harnesses: choice, accounts: z.object({ claude: choice.optional(), codex: choice.optional() }) });
export type SkillAllowed = z.infer<typeof skillAllowedSchema>;
/** A choice for each computer. `rest`: for every other one, also added later. `for`: several ids when these bridges use one home folder. Without a choice: as the rest. */
export const skillPerComputerSchema = z.object({ rest: skillAllowedSchema, on: z.array(z.object({ for: z.array(computerId).min(1).max(100), choice: skillAllowedSchema.nullable() })).max(1_000) });
/** Among the account ids of a skill with a choice for each computer: an older ftown takes it for an account it does not have. */
/** A way out of a refusal that a page can offer as a button. */
export const SKILL_CHOOSE_SINGLE = 'Choose single computers instead of all';
export const PER_COMPUTER_MARK = 'chosen-per-computer-';
export type SkillPerComputer = z.infer<typeof skillPerComputerSchema>;
const reachSchema = z.object({ computers: z.union([z.literal('all'), z.array(computerId).max(1_000)]), harnesses: choice, accounts: choice, /** Who gets it on each computer, when one of the two sides was chosen for each one. */ perComputer: skillPerComputerSchema.optional() });
/** For whom a shared skill is. */
export type SkillReach = z.infer<typeof reachSchema>;
const syncStates = z.array(z.object({ id: computerId, state: z.enum(SKILL_SYNC_STATES).catch('waiting'), text: text(500).optional(), /** Digest of its list and choice, when a person can pick it. */ mark: z.string().max(64).optional(),
  /** With `conflict`: one of the two removed the skill while the other changed it. */ removed: z.enum(['here', 'there']).optional(),
  /** With `conflict`: it is not for the same computers, harnesses or accounts on the two. */ reach: z.object({ here: reachSchema, there: reachSchema, /** Nothing else differs. */ only: z.boolean() }).optional() })).max(1_000);
const readerSchema = z.object({ harness: id, accounts: z.array(id).max(200).optional() });
/** One path a skill was found at. `link` is the folder a link leads to; absent for a real folder. */
const placeSchema = z.object({ path: text(SKILL_PATH_CHARS), link: text(SKILL_PATH_CHARS).optional(), readers: z.array(readerSchema).max(50) });
/** One folder with content. Links to the same folder are places of one skill, not copies. */
const skillSchema = z.object({
  name: text(SKILL_NAME_CHARS), description: text(SKILL_DESCRIPTION_CHARS, true),
  source: z.enum(SKILL_SOURCES), plugin: text(SKILL_NAME_CHARS * 2).optional(),
  // A state added later is still a skill that was not compared.
  state: z.enum(SKILL_STATES).catch('unreadable'),
  hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(), files: count, bytes: count, modifiedAt: count.nullable(),
  places: z.array(placeSchema).min(1).max(500),
  /** Kept once by ftown and linked. `changed`: places whose link was changed or removed by someone else. */
  shared: z.object({ harnesses: choice, accounts: choice, /** The exact choice, when the two lists cannot say it. */ allowed: skillAllowedSchema.optional(), changed: z.array(text(SKILL_PATH_CHARS)).max(500) }).optional(),
  /** Set for a skill that several computers sync. `computers` null: others do, this computer does not. `brought`: scripts its last version added or changed. */
  sync: z.object({ /** Digest of its list and choice, without any numbers: a page sends it back with a change. */ mark: z.string().max(64).optional(), computers: z.union([z.literal('all'), z.array(computerId).max(1_000)]).nullable(), by: computerId.optional(), at: count.optional(),
    brought: z.array(text(SKILL_PATH_CHARS)).max(20), more: count, states: syncStates, /** Taken off the list: `by` shares it without this computer. */ off: z.object({ by: computerId, at: count }).optional(),
    /** Who gets it on each computer, when that was chosen for each one. */ perComputer: skillPerComputerSchema.optional(), /** It was, but the choice got lost on the way and no computer has told it yet: the links stay as they are. */ unknown: z.boolean().optional(),
    /** The bridges of this home folder: they have one choice. */ home: z.array(computerId).max(100).optional(), /** None of the chosen harnesses and accounts is on this computer. */ noneHere: z.boolean().optional(), /** These have it without being chosen: their links were kept when others were chosen. */ kept: z.array(text(200)).max(500).optional(), problem: text(500).optional() }).optional(),
});
const harnessSchema = z.object({
  id, /** False: ftown could not confirm which folders this harness reads. */ known: z.boolean(),
  /** Whether its program was found on the bridge's PATH. */ installed: z.boolean(),
  accounts: z.array(z.object({ id, label: text(SKILL_NAME_CHARS).optional() })).max(200).optional(),
});
export const skillsPageSchema = z.object({
  bridgeId: z.string().max(200), takenAt: count, harnesses: z.array(harnessSchema).max(50),
  /** True when a limit stopped the scan, so an absent skill may exist. */
  incomplete: z.boolean(),
  /** What this computer knows of the others. `perComputer`: whether their ftown knows a choice for each computer; absent when nothing was heard of them. `home`: all bridges on the same home folder. */
  computers: z.array(z.object({ id: computerId, perComputer: z.boolean().optional(), home: z.array(computerId).max(100).optional() })).max(1_000).optional(),
  issues: z.array(z.object({ path: text(SKILL_PATH_CHARS), problem: z.enum(['unreadable', 'too-many', 'timed-out']).catch('unreadable') })).max(50),
  /** A change of a shared skill that did not end; the start of the bridge or the next change finishes or undoes it. */
  interrupted: z.object({ action: z.enum(SKILL_CHANGES), name: text(SKILL_NAME_CHARS), at: count }).optional(),
  /** How the last interrupted change ended. */ recovered: z.object({ action: z.enum(SKILL_CHANGES), name: text(SKILL_NAME_CHARS), result: z.enum(['finished', 'undone']), at: count, kept: text(SKILL_PATH_CHARS).optional() }).optional(),
  /** Old folders of a made change that wait for the backup, because it could not be written. */ unfinished: z.array(text(SKILL_PATH_CHARS)).max(500).optional(),
  /** Folder with what changes replaced, when there is one. ftown empties it only when a person asks. */ backups: text(SKILL_PATH_CHARS).optional(),
  /** ftown's record of shared skills cannot be read. */ sharedUnreadable: z.boolean().optional(),
  /** Removed here, but changed on another computer meanwhile: the user picks. */ syncQuestions: z.array(z.object({ name: text(SKILL_NAME_CHARS), states: syncStates })).max(50).optional(),
  total: count, skills: z.array(skillSchema).max(5_000), nextCursor: z.string().max(100).nullable(),
});

/** Plans, makes and compares; every action shows skill files or changes them, so it needs the permission to control. */
export const SKILLS_CHANGE_PATH = '/api/skills/change';
/** First bridge version that answers a change request. */
export const SKILLS_CHANGE_SINCE = '0.30.125';
/** First bridge version that lists earlier versions and compares with one. */
export const SKILLS_BACKUPS_SINCE = '0.30.133';
/** First bridge version that deletes skills it does not share, and puts them back. */
export const SKILLS_DELETE_SINCE = '0.30.134';
/** First bridge version that shares a skill with other accounts on each computer. */
/** A page sent a change for something that it had not shown: nothing was planned or changed. */
export const SKILL_CHANGED = 'This has changed since you looked';
export const SKILLS_PER_COMPUTER_SINCE = '0.30.142';
/** First bridge version that deletes earlier versions when a person asks for it. */
export const SKILLS_CLEAN_SINCE = '0.30.138';
const place = text(SKILL_PATH_CHARS);
const computers = z.union([z.literal('all'), z.array(computerId).max(1_000)]);
const recovered = z.object({ action: z.enum(SKILL_CHANGES), name: text(SKILL_NAME_CHARS), result: z.enum(['finished', 'undone']),
  /** Where an edit made meanwhile was put. */ kept: place.optional() }).optional();
export const skillChangeSchema = z.object({
  bridgeId: z.string().max(200), action: z.enum(SKILL_CHANGES), name: text(SKILL_NAME_CHARS),
  /** Names exactly this plan. A change is made only for a digest that still fits. */ digest: z.string().regex(/^[a-f0-9]{64}$/),
  done: z.boolean(), /** Everything is already as asked. */ nothing: z.boolean(),
  /** Copies with different content: nothing happens until one is picked with `from`. */
  conflict: z.array(z.object({ paths: z.array(place).max(500), files: count, bytes: count, modifiedAt: count.nullable(), readable: z.boolean(),
    /** Installed harnesses and accounts that use this copy now. */ readers: z.array(readerSchema).max(50) })).max(500),
  files: z.array(z.object({ path: place, bytes: count, script: z.boolean() })).max(500), fileCount: count, bytes: count,
  steps: z.array(z.object({ path: place, to: z.enum(['link', 'copy', 'nothing']), was: z.enum(['nothing', 'folder', 'link', 'own-link']), /** What to know about it before saying yes. */ note: text(200).optional() })).max(1_000),
  /** Scripts that are new or changed against the shared copy that this replaces. */ brought: z.array(place).max(500).optional(),
  /** Files of that copy which the new version does not have. */ gone: z.array(place).max(500).optional(),
  /** Deleting a skill that ftown does not share: every place it is at, with the ones that were chosen. `link`: where a link leads. */
  copies: z.array(z.object({ path: place, link: place.optional(), chosen: z.boolean() })).max(500).optional(),
  /** Puts a deleted skill back where it was, without sharing it. */ back: z.boolean().optional(),
  /** Places that stay as they are, and why. */ left: z.array(z.object({ path: place, reason: text(500) })).max(1_000),
  /** Harnesses that were not chosen but read one of the folders. */ alsoRead: z.array(id).max(50),
  /** Installed harnesses whose folder nobody confirmed; they get nothing. */ unknown: z.array(id).max(50),
  /** Which computers sync it after this change and before; null: this computer alone. `everywhere`: the end applies to all of them. */
  /** With `share`: the harnesses and accounts on each computer. Absent when the choice is not known here. */ goesTo: skillPerComputerSchema.optional(), /** None of the chosen harnesses and accounts is on this computer. */ noneHere: z.boolean().optional(),
  sync: z.object({ computers: computers.nullable(), before: computers.nullable(), everywhere: z.boolean(),
    /** Bridges that use one home folder count as one computer. `added`: on the list although the user did not name them, because of another one of that home. */
    homes: z.array(z.object({ for: z.array(computerId).min(2).max(100), added: z.array(computerId).max(100) })).max(100).optional(), /** After a choice of accounts: this computer cannot tell whether these know such a choice. */ unsure: z.array(computerId).max(1_000).optional(), /** Computers that the page does not show, and what happens to them. `names`: those this computer knows; `more`: how many it has only heard of. */ unshown: z.array(z.object({ names: z.array(text(200)).max(1_000), more: count, what: z.enum(SKILL_UNSHOWN) })).max(10).optional(), /** Not on the list of a skill that is deleted, so each keeps its copy as its own. */ keeps: z.array(computerId).max(1_000).optional(), /** Links that an earlier ftown left to somebody who was not chosen go with this change. */ kept: z.literal(true).optional(), /** The version of this computer replaces the ones it differs from, or the other way round. */ picked: z.enum(['here', 'there']).optional() }).optional(),
  backup: place.nullable(), /** The change is made, but moving old folders to the backup did not end. */ unfinished: z.boolean().optional(), recovered,
});
export type SkillChangeAnswer = z.infer<typeof skillChangeSchema>;
const diffText = z.string().max(200_000).transform(value => value.replace(/[^\P{Cc}\n\t]/gu, '\ufffd').replace(/(?![\u200c\u200d])\p{Cf}/gu, '\ufffd'));
export const skillDiffSchema = z.object({
  bridgeId: z.string().max(200), name: text(SKILL_NAME_CHARS),
  versions: z.array(z.object({ letter: z.string().max(4), paths: z.array(place).max(500), shared: z.boolean(), files: count, modifiedAt: count.nullable() })).max(100),
  comparisons: z.array(z.object({ from: z.string().max(4), to: z.string().max(4), more: z.boolean(),
    files: z.array(z.object({ path: place, status: z.enum(['added', 'removed', 'changed']), text: diffText.optional(), note: text(200).optional() })).max(500) })).max(100),
  /** Copies that cannot be read or compared. */ unreadable: z.array(place).max(500),
});
export type SkillDiffAnswer = z.infer<typeof skillDiffSchema>;
/** Versions of a skill that changes replaced on this computer. */
export const skillBackupsSchema = z.object({
  bridgeId: z.string().max(200), /** Empty: asked for `skills` instead. */ name: text(SKILL_NAME_CHARS),
  /** Every name with a backup. `here`: this computer has a skill of that name now. */ skills: z.array(z.object({ name: text(SKILL_NAME_CHARS), count, at: count, here: z.boolean() })).max(1_000),
  /** Newest first. `action`: the change that replaced it; `by`: the computer whose version came instead. Both can be unknown. */
  /** Size of all kept versions of every skill; only without a name. */ bytes: count,
  versions: z.array(z.object({ /** Names it in a request. */ id: z.string().max(400), path: place, hash: z.string().regex(/^[a-f0-9]{64}$/), at: count, action: z.enum(SKILL_CHANGES).optional(), by: computerId.optional(), files: count, bytes: count,
    /** Deleted where it was, without being shared: these places can have it back. */ places: z.array(place).max(500).optional(),
    /** Same files as the one in use. */ current: z.boolean() })).max(50), more: count,
  /** Deleted links: they had no files of their own. */ links: z.array(z.object({ path: place, link: place, at: count })).max(200).optional(),
  /** Kept folders without a readable SKILL.md: ftown cannot bring them back. */ folders: z.array(z.object({ path: place, at: count, bytes: count })).max(50).optional(),
});
export type SkillBackupsAnswer = z.infer<typeof skillBackupsSchema>;
/** `older`: from before a time; `previous`: all but the newest version of each skill. */
export const SKILL_CLEAN_CHOICES = ['older', 'previous', 'all'] as const;
export type SkillCleanChoice = typeof SKILL_CLEAN_CHOICES[number];
/** Why something stays. `change`: an unfinished or undone change needs it; `question`: the user still has to choose between two versions; `linked`: a skill here is a link into it. */
export const SKILL_CLEAN_REASONS = ['change', 'question', 'linked', 'newest', 'recent'] as const;
export type SkillCleanReason = typeof SKILL_CLEAN_REASONS[number];
const amount = z.object({ /** Backups of one change each. */ count, bytes: count });
const ofSkill = amount.extend({ name: text(SKILL_NAME_CHARS) });
/**
 * Deleting earlier versions, planned or done. Everything in the folder is in exactly one part:
 * `total` = `goes` + the `last` that are not chosen + `kept` + `rest` + `other`.
 */
export const skillCleanSchema = z.object({
  bridgeId: z.string().max(200), action: z.literal('clean'), what: z.enum(SKILL_CLEAN_CHOICES), /** With `older`: the time that counts. */ before: count.optional(),
  /** Names exactly what goes. */ digest: z.string().regex(/^[a-f0-9]{64}$/), done: z.boolean(),
  total: count, goes: amount, /** What each choice alone would delete. */ choices: z.object({ older: amount, previous: amount, all: amount }),
  /** What goes, largest first, and what this list leaves out. */ skills: z.array(ofSkill).max(1_000), more: amount,
  /** Skills that are not on this computer any more: what is left of them, largest first. It goes only when it is `chosen`. */
  last: z.array(ofSkill.extend({ at: count, /** ftown can bring it back. */ skill: z.boolean(), /** Kept when a change was undone. */ undone: z.boolean().optional(), chosen: z.boolean() })).max(1_000),
  lastTotal: amount, /** Of these, the ones that stay. */ lastKept: amount,
  kept: z.array(amount.extend({ reason: z.enum(SKILL_CLEAN_REASONS), skills: z.array(ofSkill.extend({ /** The link that leads into it. */ path: place.optional() })).max(50) })).max(SKILL_CLEAN_REASONS.length),
  /** Left by a clean-up that was interrupted; every clean-up takes it. */ rest: amount, /** Bytes that ftown did not put there. */ other: count,
  /** Done, but the room is not free yet. */ freeing: z.boolean().optional(),
  failed: z.array(z.object({ path: place, text: text(500) })).max(50).optional(),
});
export type SkillCleanAnswer = z.infer<typeof skillCleanSchema>;
export interface SkillChangeRequest {
  /** For `clean`, which has an empty name. `last`: skills whose last versions go too. */ what?: SkillCleanChoice; before?: number; last?: 'all' | string[];
  /** `backups` with an empty name: all names with a backup. */
  action: SkillChange | 'diff' | 'backups' | 'clean'; name: string; from?: string;
  /** Id of an earlier version of this skill: with `share` it comes into use again, with `diff` it is compared with the one here. */ backup?: string; harnesses?: SkillChoice; accounts?: SkillChoice;
  /** With `share` and `backup`: put it back where it was deleted, instead of sharing it. */ back?: true;
  /** With `remove`, for a skill that ftown does not share: only these places. */ copies?: string[];
  /**
   * In place of `harnesses` and `accounts`: other ones on each computer. A computer that is not named keeps what it has. `for` can be the
   * name of a computer. `rest`: every other computer, also added later.
   */ chosen?: { rest?: SkillAllowed; /** In place of `rest`: only for computers that are added after this. Those on the list keep what they have. */ later?: SkillAllowed; on: SkillPerComputer['on'] };
  /**
   * With every change from a page: what it showed when the person decided. `mark`: of the skill in the list of this computer, null when it was not
   * shared here; `other`: with `pick`, of the version of that computer. `shows`: all computers of the page, by home folder.
   */ saw?: { mark: string | null; other?: string; shows: string[][] };
  /** Set by the bridge itself: the computers whose choice stays when others are chosen for later, by home folder. */ places?: string[][];
  /** Set by the bridge itself: what the plan says beside the change here. The yes counts only for the same. */ bound?: unknown;
  /** With `share`: copies of its own at places that were not chosen go to the backup. */ move?: true;
  /** Computers that sync it: this one alone, all, or these and this one. */ computers?: 'here' | 'all' | string[];
  /** For `diff`: another computer whose synced version is compared with the one here. */ against?: string;
  /** End it on every computer that syncs it, not only here. */ everywhere?: true;
  /** After changes on both sides: the version that stays, `here` or the id of the computer that has it. */ pick?: string;
  /** Digest of the plan to carry out; without it only the plan is made. */ expect?: string;
}

export type SkillReader = z.infer<typeof readerSchema>;
export type SkillPlace = z.infer<typeof placeSchema>;
export type Skill = z.infer<typeof skillSchema>;
export type SkillHarnessInfo = z.infer<typeof harnessSchema>;
export type SkillsPage = z.infer<typeof skillsPageSchema>;
export type SkillInventory = Omit<SkillsPage, 'nextCursor' | 'total'>;

/** Reads every page of one computer. `ask` returns the next page's raw answer. */
export async function collectSkills(ask: (cursor: string | undefined) => Promise<unknown>, bridgeId?: string): Promise<SkillInventory> {
  let first: SkillsPage | undefined;
  const skills: Skill[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SKILLS_MAX_PAGES; page++) {
    const parsed = skillsPageSchema.safeParse(await ask(cursor));
    if (!parsed.success || (bridgeId !== undefined && parsed.data.bridgeId !== bridgeId)
      || (first && (parsed.data.bridgeId !== first.bridgeId || parsed.data.takenAt !== first.takenAt))) throw new Error('Invalid skills answer');
    first ??= parsed.data;
    skills.push(...parsed.data.skills);
    if (parsed.data.nextCursor === null) {
      const { nextCursor: _next, total: _total, ...inventory } = first;
      return { ...inventory, skills };
    }
    cursor = parsed.data.nextCursor;
  }
  throw new Error('Too many skills pages');
}
