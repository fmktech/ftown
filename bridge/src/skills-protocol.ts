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

/**
 * Control characters, direction overrides and invisible characters never reach a terminal or page from a file or another computer.
 * The joiners U+200C and U+200D stay between other characters: Persian, Indic scripts and many emoji need them.
 */
export function plainText(value: string, limit: number): string {
  const clean = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/(?:(?![\u200C\u200D])\p{Cf})+/gu, '').replace(/^[\s\u200C\u200D]+|[\s\u200C\u200D]+$/gu, '');
  const points = Array.from(clean.slice(0, limit * 2));
  return points.length > limit || clean.length > limit * 2 ? points.slice(0, limit - 1).join('') + '…' : clean;
}
const text = (limit: number) => z.string().max(limit * 2 + 1).transform(value => plainText(value, limit));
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

const readerSchema = z.object({ harness: id, accounts: z.array(id).max(200).optional() });
/** One path a skill was found at. `link` is the folder a link leads to; absent for a real folder. */
const placeSchema = z.object({ path: text(SKILL_PATH_CHARS), link: text(SKILL_PATH_CHARS).optional(), readers: z.array(readerSchema).max(50) });
/** One folder with content. Links to the same folder are places of one skill, not copies. */
const skillSchema = z.object({
  name: text(SKILL_NAME_CHARS), description: text(SKILL_DESCRIPTION_CHARS),
  source: z.enum(SKILL_SOURCES), plugin: text(SKILL_NAME_CHARS * 2).optional(),
  // A state added later is still a skill that was not compared.
  state: z.enum(SKILL_STATES).catch('unreadable'),
  hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(), files: count, bytes: count, modifiedAt: count.nullable(),
  places: z.array(placeSchema).min(1).max(500),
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
  issues: z.array(z.object({ path: text(SKILL_PATH_CHARS), problem: z.enum(['unreadable', 'too-many', 'timed-out']).catch('unreadable') })).max(50),
  total: count, skills: z.array(skillSchema).max(5_000), nextCursor: z.string().max(100).nullable(),
});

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
