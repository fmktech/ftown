import { z } from 'zod';
import { plainText, SKILL_NAME_CHARS, skillAllowedSchema } from './skills-protocol.js';

/** Between two paired bridges over their own link, and from the command line of this computer (`now`, `compare`). */
export const SKILLS_SYNC_PATH = '/api/skills/sync';
/** First bridge version that syncs skills. */
export const SKILLS_SYNC_SINCE = '0.30.129';
/** Compares the versions of two computers for the dashboard. */
export const SKILLS_COMPARE_SINCE = '0.30.129';
/** Bytes of a skill in one answer: base64 twice, once here and once in the envelope, stays below its 450,000. */
export const SYNC_PIECE_BYTES = 180_000;
export const SYNC_PAGE_BYTES = 120_000;

export const bridgeIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().int().nonnegative().safe();
const name = z.string().min(1).max(SKILL_NAME_CHARS);
const text = z.string().max(1_001).transform(value => plainText(value, 500));
const choice = z.union([z.literal('all'), z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)).max(200)]);

/**
 * How often each computer changed a skill. A key is the id of the computer, a dot and random letters: a computer whose record was
 * lost, or that was taken out and begins anew, counts under a new key, so what it does then never looks like something older.
 */
const counterKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,219}$/);
export const countersSchema = z.record(counterKey, z.number().int().positive().max(1e12)).refine(value => Object.keys(value).length <= 1_000);
export type Counters = z.infer<typeof countersSchema>;
const computer = z.string().min(1).max(200);
/**
 * Who gets a skill on each computer, as it is passed on: one choice, made by one person, that is never mixed with another one. `set`: the number with
 * which it was chosen; several when people chose exactly the same apart. `list`: the computers it was chosen with, since an older ftown can change those alone.
 */
export const reachSchema = z.object({
  set: z.array(z.object({ key: counterKey, n: z.number().int().positive().max(1e12) })).min(1).max(100),
  list: z.union([z.literal('all'), z.array(computer).max(1_000)]),
  /** For every computer without a choice of its own, also one added later. */ rest: skillAllowedSchema,
  /** `rest` was only said for computers added later. The plan named all in `on`: one that has the skill and is not there was not thought of. */ later: z.literal(true).optional(),
  /** `for`: more than one id when several bridges use one home. */ on: z.array(z.object({ for: z.array(computer).min(1).max(100), choice: skillAllowedSchema })).max(1_000),
}).refine(({ on }) => { const ids = on.flatMap(entry => entry.for); return new Set(ids).size === ids.length; });
export type Reach = z.infer<typeof reachSchema>;
/** Of one version: the newest numbers of each key, and all of them together. */
export const MARKS_PER_KEY = 16, MARKS_PER_VERSION = 128;
/**
 * What a number stood for when it was counted: the start of a digest of that version. After a backup was put back a number is counted a
 * second time, for something else; the marks tell the two apart. A number has several once a user chose between them. Without marks, as
 * from an ftown before 0.30.137, only the numbers count. Broken or too many are ignored: they never cost the skill itself.
 */
const marksSchema = z.record(counterKey, z.record(z.string().regex(/^[1-9][0-9]{0,12}$/), z.array(z.string().regex(/^[a-f0-9]{8}$/)).min(1).max(50)))
  .refine(value => Object.values(value).reduce((sum, numbers) => sum + Object.keys(numbers).length, 0) <= 2 * MARKS_PER_VERSION);
export type Marks = z.infer<typeof marksSchema>;
/**
 * One version of a synced skill. `removed`: deleted everywhere. `stopped`: no longer synced, every computer keeps its copy.
 * `left`: only the computer that says so stopped. `out`: another computer took this one off the list, with `version`.
 */
export const versionFields = {
  state: z.enum(['shared', 'removed', 'stopped', 'left', 'out']), version: countersSchema,
  /** The version in which the files last changed: who has it, has these files or later ones. */ edited: countersSchema,
  /** The version with which a user shared it, the last time it was not shared: an end that does not contain it was made without knowing. */ start: countersSchema,
  /** Files, their content and which of them are programs. */ hash,
  /** The hash of the skills list, which ignores the last. */ content: hash,
  computers: z.union([z.literal('all'), z.array(bridgeIdSchema).max(1_000)]),
  /** Computers it was for before: they are told that they are not on the list any more. */ former: z.union([z.literal('all'), z.array(bridgeIdSchema).max(1_000)]),
  harnesses: choice, accounts: choice,
  /** The numbers with which the list, harnesses and accounts were last chosen: who has them knew that choice. Missing after an ftown before 0.30.142. */ chosen: countersSchema.optional().catch(undefined),
  /**
   * The numbers with which a person said who gets it, with an ftown whose plan names every link that goes, and the choice that was meant (its
   * digest: an older ftown can change that and leave this). Missing after an ftown before 0.30.142. That one kept links of accounts that were not
   * chosen, and its plan said so: they go only when it is said again. A choice for each computer has its numbers in `reach`.
   */ named: z.object({ set: countersSchema, of: z.string().regex(/^[a-f0-9]{16}$/) }).optional().catch(undefined),
  by: bridgeIdSchema, at: time,
  marks: marksSchema.optional().catch(undefined),
  /** The choice for each computer; `accounts` then names its digest. One that is broken, or that an ftown before 0.30.142 dropped, is asked for again. */ reach: reachSchema.optional().catch(undefined),
};
export const versionSchema = z.object({ name, ...versionFields, /** Only in what is kept here of another computer: it does not know this choice itself, and may go by another one. */ filled: z.literal(true).optional().catch(undefined), /** The choice for each computer that belongs to it is left out: whoever reads this said that it has it. */ reachKnown: z.literal(true).optional().catch(undefined),
  /** Choices that belong to versions of other computers which could not send them themselves. */ passed: z.array(reachSchema).max(20).optional().catch(undefined) });
export type SkillVersion = z.infer<typeof versionSchema>;

/** Why a computer does not have the newest version. `different`: another skill of that name is there and stays until someone picks. */
export const problemSchema = z.object({ name, kind: z.enum(['different', 'refused', 'editing']).catch('refused'), text });
export type SyncProblem = z.infer<typeof problemSchema>;
/** Names the folder on disk. Two computers that both appear in `seen` of one id use the same one. */
export const placeSchema = z.object({ id: z.string().max(100), seen: z.array(bridgeIdSchema).max(100) });
/** Orders what one computer says: an answer can arrive after later news. `run` changes when its bridge restarts. */
const order = { run: z.string().min(1).max(100), turn: z.number().int().nonnegative().safe() };
const page = { ...order, place: placeSchema.nullable(), skills: z.array(versionSchema).max(5_000), problems: z.array(problemSchema).max(200) };
export const listingSchema = z.object({ ...page, /** Still fetching after what it was told. */ busy: z.boolean(), next: name.nullable(), /** It knows a choice of accounts for each computer. */ perComputer: z.boolean().optional().catch(undefined) });
export type SkillListing = z.infer<typeof listingSchema>;
export const pieceSchema = z.object({ total: z.number().int().positive().safe(), data: z.string().max(Math.ceil(SYNC_PIECE_BYTES / 3) * 4) });

/** What another computer may ask. */
export const syncRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), after: name.optional() }).strict(),
  z.object({ action: z.literal('tell'), first: z.boolean(), last: z.boolean(), ...page }).strict(),
  z.object({ action: z.literal('get'), name, hash, offset: z.number().int().nonnegative().safe() }).strict(),
]);
export type SyncRequest = z.input<typeof syncRequestSchema>;
/** What the command line of this computer may ask. */
export const localSyncSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('now') }).strict(),
  z.object({ action: z.literal('compare'), name, with: z.string().min(1).max(200) }).strict(),
]);
export const syncResultSchema = z.object({ computers: z.array(z.object({ id: bridgeIdSchema, name: text, state: z.string().max(40), text: text.optional(), took: z.array(name).max(5_000) })).max(1_000) });
export type SyncResult = z.infer<typeof syncResultSchema>;
