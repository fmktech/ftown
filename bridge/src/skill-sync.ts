import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from './home.js';
import { join } from 'node:path';
import { z } from 'zod';
import { writeJson } from './shared-skills-record.js';
import { PACKAGE_BYTES, unpackSkill } from './skill-package.js';
import type { Picked, SkillSharing, Taken } from './skill-sharing.js';
import { allowedHere, allowedOf, choiceOfVersion, contentMark, knownReach, marker, markerIn, NotOnList, perComputer, reachesAccount, sameAllowed, withReach, type Reach } from './skill-reach.js';
import { SkillRefused, type SkillTree } from './skill-tree.js';
import { compareCounters, decide, endedApart, isFor, isHidden, isUnnamed, joinSettings, keptSettings, recordIsOld, sameSettings, seenBy, type OwnVersion } from './skill-versions.js';
import { accountChanges } from './skills-matrix.js';
import { listingSchema, pieceSchema, placeSchema, problemSchema, SKILLS_SYNC_SINCE, SYNC_PAGE_BYTES, SYNC_PIECE_BYTES, syncRequestSchema, versionSchema,
  type SkillListing, type SkillVersion, type SyncProblem, type SyncRequest, type SyncResult } from './skill-sync-protocol.js';
import { SKILL_CHANGED, SKILL_CHOOSE_SINGLE, SKILL_UNSHOWN, SKILLS_PER_COMPUTER_SINCE, type Skill, type SkillChangeAnswer, type SkillChangeRequest, type SkillBackupsAnswer, type SkillCleanAnswer, type SkillDiffAnswer, type SkillInventory, type SkillSyncState } from './skills-protocol.js';

export interface SyncPeer { bridgeId: string; label: string }
/** The paired computers and the links to them. */
export interface SyncPeers {
  list(): SyncPeer[];
  /** Fails when the computer is no longer paired or may not make changes here. The answer checks the same again later. */
  allowed(peer: SyncPeer): Promise<() => Promise<void>>;
  /** Opens a direct link if needed. */ connect(peer: SyncPeer, byUser: boolean): Promise<boolean>;
  linked(peer: SyncPeer): boolean;
  /** Null: not due over this link. Otherwise called after success. */ turn(peer: SyncPeer, needed: boolean): (() => void) | null;
  ask(peer: SyncPeer, body: SyncRequest): Promise<{ status: number; body: unknown }>;
}
type Said = Pick<SkillListing, 'run' | 'turn' | 'place' | 'problems'> & { skills: OwnVersion[] };
type Contact = 'ok' | 'waiting' | 'outdated' | 'same-folder' | 'failed';

const NOTHING = { harnesses: 'all' as const, accounts: 'all' as const };
const ROUND_MS = 30_000;
/** How long a refused version or an older ftown is not asked for again without a reason. */
const REFUSED_MS = 10 * 60_000;
/** How soon a change that failed here, for example on a full disk, is tried again. */
const FAILED_MS = 60_000;
const PACK_MS = 60_000;
/** One exchange with everything it fetches, and one skill of it. A computer that needs longer is asked again in a later round. */
const EXCHANGE_MS = 15 * 60_000, TRANSFER_MS = 10 * 60_000;
/** Between two looks at a computer that is still taking something. */ const BUSY_MS = 200;
const heardSchema = z.object({ version: z.literal(1), computers: z.record(z.string(), z.object({ contact: z.enum(['ok', 'waiting', 'outdated', 'same-folder', 'failed']), text: z.string().optional(),
  skills: z.array(versionSchema), problems: z.array(problemSchema), /** Another bridge on this home folder, as of the last contact. */ mate: z.boolean().optional(),
  /** Its folder, to find out which computers use one. */ place: placeSchema.nullable().optional(), /** Whether it knows a choice of accounts for each computer, as of its last answer. */ perComputer: z.boolean().optional() })) });
type Heard = z.infer<typeof heardSchema>['computers'][string];
const SAME_FOLDER = { contact: 'same-folder' as const, text: 'It uses the same home folder as this computer, so there is nothing to sync', mate: true };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Exchanges lists of versions with every paired computer. Whichever is behind fetches; nothing is ever pushed. */
export function createSkillSync({ bridgeId, sharing, peers, home = homedir(), now = Date.now, exchangeMs = EXCHANGE_MS, transferMs = TRANSFER_MS, busyMs = BUSY_MS, onChange = () => {}, log = () => {} }: {
  bridgeId: string; sharing: SkillSharing; peers: SyncPeers; home?: string; now?: () => number; exchangeMs?: number; transferMs?: number; busyMs?: number; onChange?: () => void; log?: (text: string) => void;
}) {
  const folder = join(home, '.ftown', 'skill-sync');
  // Two bridges can use one home; each hears for itself.
  const file = join(folder, `computers-${createHash('sha256').update(bridgeId).digest('hex').slice(0, 16)}.json`);
  const incoming = join(folder, `incoming-${createHash('sha256').update(bridgeId).digest('hex').slice(0, 16)}`);
  let heard: Map<string, Heard> | undefined;
  const queues = new Map<string, Promise<unknown>>();
  /** Digest of what each computer last heard of this one, by asking or by being told. */
  const told = new Map<string, string>();
  const busy = new Map<string, number>();
  const refused = new Map<string, { until: number; problem: SyncProblem }>();
  const oldUntil = new Map<string, number>();
  const parts = new Map<string, Said>();
  const packs = new Map<string, { data: Promise<Buffer>; timer: NodeJS.Timeout }>();
  let closed = false;
  /** What is being done for others or for the user. Closing waits for it: the next ftown may use this folder right afterwards. */
  const running = new Set<Promise<unknown>>();
  const during = async <T>(work: () => Promise<T>): Promise<T> => {
    if (closed) throw new Error('ftown is stopping on this computer');
    const one = work();
    running.add(one);
    try { return await one; } finally { running.delete(one); }
  };
  const said = new Map<string, string>();
  /** Once, not with every round. */
  const complain = (peer: SyncPeer, error: unknown) => {
    const text = message(error);
    if (said.get(peer.bridgeId) !== text) log(`Skills were not synced with ${peer.label}: ${text}`);
    said.set(peer.bridgeId, text);
  };

  async function known(): Promise<Map<string, Heard>> {
    if (heard) return heard;
    const read = await readFile(file, 'utf8').then(text => heardSchema.safeParse(JSON.parse(text)), () => null).catch(() => null);
    // Only what was heard last: the next contact tells it again.
    return heard ??= new Map(read?.success ? Object.entries(read.data.computers) : []);
  }
  /**
   * Names of the skills whose version the user still has to choose; null when that cannot be said. Takes no lock and waits for no round:
   * a clean-up asks while it holds the lock, and a round may be waiting for that.
   */
  async function asked(): Promise<Set<string> | null> {
    const own = await sharing.sync.current('held');
    const heardOf = [...(await known()).entries()];
    // Also what another bridge of this home heard.
    const files = await readdir(folder).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]; throw error; });
    for (const name of files.filter(name => /^computers-[0-9a-f]{16}\.json$/.test(name))) {
      const read = await readFile(join(folder, name), 'utf8').then(text => heardSchema.safeParse(JSON.parse(text))).catch(() => null);
      if (!read?.success) return null;
      heardOf.push(...Object.entries(read.data.computers));
    }
    if (!heardOf.length && own.skills.some(({ state }) => state === 'shared')) return null;
    const names = new Set<string>();
    for (const [id, { skills, problems }] of heardOf) {
      for (const theirs of skills) if (decide(own.skills.find(({ name }) => name === theirs.name), theirs, bridgeId, id) === 'conflict') names.add(theirs.name);
      for (const { name, kind } of problems) if (kind === 'different') names.add(name);
    }
    for (const { name, kind } of [...own.problems, ...[...refused.values()].map(({ problem }) => problem)]) if (kind === 'different') names.add(name);
    return names;
  }
  async function hear(peer: SyncPeer, value: Partial<Heard> & { contact: Contact }): Promise<void> {
    const all = await known();
    const before = all.get(peer.bridgeId);
    const next: Heard = { skills: before?.skills ?? [], problems: before?.problems ?? [], ...(before?.mate && { mate: true }), ...(before?.place && { place: before.place }), ...(before?.perComputer !== undefined && { perComputer: before.perComputer }), ...value };
    if (JSON.stringify(before) === JSON.stringify(next) || (!before && !next.skills.length && !next.problems.length && next.perComputer === undefined && value.contact === 'ok')) return;
    all.set(peer.bridgeId, next);
    onChange();
    if ([...all.values()].some(item => item.skills.length)) await remember();
  }
  let saving: Promise<void> = Promise.resolve();
  function remember(): Promise<void> {
    return saving = saving.then(async () => {
      const all = await known();
      if (all.size) await writeJson(file, { version: 1, computers: Object.fromEntries(all) }).catch(error => log(`What other computers said could not be saved: ${message(error)}`));
    });
  }
  const run = randomUUID();
  let turn = 0;
  /** The latest statement heard of each computer. */
  const latest = new Map<string, Pick<Said, 'run' | 'turn'>>();
  /** An ftown before 0.30.137 passes a version on without its marks. When another computer has told of the very same version, they are known. */
  const withMarks = (skills: OwnVersion[], heard: SkillVersion[]): OwnVersion[] => skills.map(skill => {
    const same = skill.marks || isHidden(skill) ? undefined : heard.find(other => other.marks && other.name === skill.name && other.state === skill.state && other.hash === skill.hash && compareCounters(other.version, skill.version) === 'equal' && sameSettings(other, skill));
    return same ? { ...skill, marks: same.marks } : skill;
  });
  /** The bridges of each home folder, as far as this one can tell: the same folder, and both have seen the other one there. A copied home is not the same one. */
  async function homes(): Promise<string[][]> {
    const all = [...await known()], found: string[][] = [[bridgeId, ...all.flatMap(([id, { mate }]) => mate ? [id] : [])]];
    for (const [id, { place }] of all) {
      if (found.some(home => home.includes(id))) continue;
      found.push([id, ...place ? all.flatMap(([other, { place: theirs }]) => other !== id && theirs?.id === place.id && place.seen.includes(other) && theirs.seen.includes(id) ? [other] : []) : []]);
    }
    return found.map(home => home.sort());
  }
  const mates = async (): Promise<string[]> => [...await known()].flatMap(([id, { mate }]) => mate ? [id] : []);
  const tellHome = async () => { const all = [...await known()]; await sharing.sync.home(await mates(), all.flatMap(([id, { mate, contact }]) => !mate && contact === 'ok' ? [id] : [])); };
  /** Of a home with several bridges only one may be on the list. What the others are told, that it is not for them, does not end it for the home. */
  const forMate = (own: SkillVersion | undefined, theirs: SkillVersion | undefined, here: readonly string[]) => own?.state === 'shared' && theirs?.state === 'shared' && isHidden(theirs) && !isFor(own, bridgeId) && here.some(id => isFor(own, id));
  /** Which choice for each computer another one said it has, by skill. In doubt it is sent. */
  const has = new Map<string, Map<string, string>>();
  /** Without the choices that this computer has already: with many computers they are most of a list. */
  const lighter = (id: string, skills: SkillVersion[]): SkillVersion[] => skills.map(skill => {
    const { reach, ...rest } = skill;
    return knownReach(skill) && has.get(id)?.get(skill.name) === markerIn(skill.accounts) ? { ...rest, reachKnown: true } : skill;
  });
  /** The choices that each computer passed on for others, by skill. */
  const passed = new Map<string, Map<string, Reach[]>>();
  /** Choices of versions whose own computer could not send them: whoever is told may never have seen them, and would ask about them. */
  const toPass = async (name: string, mark: string | undefined): Promise<Reach[]> => {
    const found = [...await known()].flatMap(([id, { skills }]) => { const reach = skills.filter(skill => skill.name === name).map(knownReach)[0]; return reach && marker(reach) !== mark && has.get(id)?.get(name) !== marker(reach) ? [[marker(reach), reach] as const] : []; });
    return [...new Map(found).values()].slice(0, 20);
  };
  const filled = (skill: OwnVersion, known: Array<Reach | undefined>): OwnVersion => { const more = withReach(skill, known); return choiceOfVersion(skill).kind === 'lost' && knownReach(more) ? { ...more, filled: true } : more; };
  /** What a computer says about itself, unless it has said something newer. */
  async function believe(peer: SyncPeer, statement: Said): Promise<void> {
    const before = latest.get(peer.bridgeId);
    if (before?.run === statement.run && before.turn > statement.turn) return;
    has.set(peer.bridgeId, new Map(statement.skills.flatMap(skill => { const mark = skill.reachKnown || knownReach(skill) ? markerIn(skill.accounts) : undefined; return mark ? [[skill.name, mark] as const] : []; })));
    const said = { ...statement, skills: statement.skills.map(({ reachKnown: _known, passed: _passed, filled: _filled, ...skill }): OwnVersion => skill) };
    passed.set(peer.bridgeId, new Map(statement.skills.flatMap(({ name, passed }) => passed ? [[name, passed] as const] : [])));
    const brought = (name: string) => [...passed.values()].flatMap(skills => skills.get(name) ?? []);
    const others = [...(await known()).values()].flatMap(other => other.skills), own = said.skills.some(skill => choiceOfVersion(skill).kind === 'lost') ? (await sharing.sync.current('look')).skills : [];
    // The same for a choice for each computer, which an ftown before 0.30.142 drops.
    const skills = withMarks(said.skills, others).map(skill => filled(skill, [...others, ...own].filter(other => other.name === skill.name).flatMap(other => [knownReach(other), ...(other as OwnVersion).before ?? []]).concat(brought(skill.name))));
    await sharing.sync.heard(skills, await mates(), new Map(skills.map(({ name }) => [name, brought(name)])));
    latest.set(peer.bridgeId, { run: said.run, turn: said.turn });
    await hear(peer, { contact: 'ok', text: undefined, mate: undefined, skills, problems: said.problems, place: said.place });
    await tellHome();
  }
  /** One exchange with a computer at a time, whoever began it. */
  function inTurn<T>(id: string, run: () => Promise<T>): Promise<T> {
    busy.set(id, (busy.get(id) ?? 0) + 1);
    const result = (queues.get(id) ?? Promise.resolve()).then(run).finally(() => { busy.set(id, busy.get(id)! - 1); });
    queues.set(id, result.catch(() => undefined));
    return result;
  }

  /** What to say about this computer, including what it could not take. */
  let looking: Promise<unknown> = Promise.resolve();
  async function mine(edits: 'settled' | 'now' | 'look' = 'settled'): Promise<Said> {
    // One look after the other, so that a higher turn never holds an older state.
    const look = looking.then(async () => ({ ...await sharing.sync.current(edits), run, turn: ++turn }));
    looking = look.catch(() => undefined);
    const own = await look;
    const problems = new Map(own.problems.map(problem => [problem.name, problem]));
    // The other computer cannot see that this record is an old one: it would only wait for its version to be taken.
    for (const { skills } of (await known()).values()) for (const theirs of skills) {
      const here = own.skills.find(skill => skill.name === theirs.name);
      if (here?.state === 'shared' && decide(here, theirs, bridgeId, theirs.by) === 'conflict' && compareCounters(here.version, theirs.version) === 'older' && recordIsOld(bridgeId, here, theirs.version)) problems.set(theirs.name, { name: theirs.name, kind: 'different', text: 'The record of this computer is older than what the others know of it, so its version is not replaced' });
    }
    for (const { problem } of refused.values()) if (!problems.has(problem.name)) problems.set(problem.name, problem);
    return { ...own, problems: [...problems.values()].slice(0, 200) };
  }
  /** What one computer is told: nothing of a skill that is not for it, except that it was taken off the list. */
  async function saidTo(id: string, own: Said): Promise<Said> {
    const theirs = (await known()).get(id)?.skills ?? [];
    const visible = own.skills.flatMap(({ before: _before, retired: _retired, stale: _stale, off: _off, ...skill }) => seenBy(theirs.some(other => other.name === skill.name && endedApart(skill, other, id)) ? { ...skill, state: 'left' } : skill, id, theirs.some(other => other.name === skill.name && other.state === 'shared' && isFor(other, bridgeId))) ?? []);
    const skills = await Promise.all(visible.map(async (skill): Promise<SkillVersion> => { const more = skill.state === 'shared' && !isHidden(skill) ? await toPass(skill.name, markerIn(skill.accounts)) : []; return more.length ? { ...skill, passed: more } : skill; }));
    const names = new Set([...skills, ...theirs].map(skill => skill.name));
    const problems = own.problems.filter(problem => names.has(problem.name));
    // It would wait for a version of its own to be taken here.
    for (const version of theirs) {
      const here = own.skills.find(skill => skill.name === version.name);
      if (here && !isFor(here, id) && decide(here, version, bridgeId, id) === 'conflict' && !problems.some(problem => problem.name === version.name))
        problems.push({ name: version.name, kind: 'different', text: 'This computer is not on the list there' });
    }
    return { ...own, skills, problems: problems.slice(0, 200) };
  }
  const digest = ({ place, skills, problems }: Said) => createHash('sha256').update(JSON.stringify([place, skills, problems])).digest('hex');

  function pageAfter(skills: SkillVersion[], after: string | undefined): { skills: SkillVersion[]; next: string | null } {
    const rest = after === undefined ? skills : skills.filter(skill => skill.name > after);
    let size = 0, end = 0;
    while (end < rest.length && (end === 0 || size + Buffer.byteLength(JSON.stringify(rest[end])) < SYNC_PAGE_BYTES)) size += Buffer.byteLength(JSON.stringify(rest[end++]));
    return { skills: rest.slice(0, end), next: end < rest.length ? rest[end - 1].name : null };
  }

  class Outdated extends Error {}
  class Late extends Error {}
  /** Until when the exchange that runs with a computer may take. */
  const deadlines = new Map<string, number>();
  async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Late(what)), Math.max(0, ms)); timer.unref(); })]); }
    finally { clearTimeout(timer); }
  }
  async function ask(peer: SyncPeer, body: SyncRequest, until = deadlines.get(peer.bridgeId) ?? Infinity): Promise<unknown> {
    const left = until - performance.now();
    const what = 'It answers too slowly; ftown tries again later';
    if (left <= 0) throw new Late(what);
    const asked = peers.ask(peer, body);
    const answer = await (left === Infinity ? asked : within(left, asked, what));
    if (answer.status === 403) throw new Outdated(`Its ftown is older than ${SKILLS_SYNC_SINCE}, or it does not let this computer make changes`);
    if (answer.status !== 200) {
      const text = (answer.body as { error?: unknown } | null)?.error;
      throw new Error(typeof text === 'string' ? text : `HTTP ${answer.status}`);
    }
    return answer.body;
  }
  const byName = (skills: SkillVersion[]) => [...skills].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

  async function listOf(peer: SyncPeer): Promise<SkillListing> {
    let all: SkillListing | undefined;
    for (let page = 0, after: string | undefined; page < 1_000; page++) {
      const answer = listingSchema.parse(await ask(peer, { action: 'list', ...(after !== undefined && { after }) }));
      if (answer.next !== null && !(answer.next > (after ?? ''))) break;
      if ((all?.skills.length ?? 0) + answer.skills.length > 5_000) break;
      // Of several pages the first says how old the list is: news can come between two of them.
      all = all ? { ...all, skills: [...all.skills, ...answer.skills], busy: answer.busy, next: answer.next } : answer;
      if (answer.next === null) return all;
      after = answer.next;
    }
    throw new Error('Invalid answer');
  }
  async function tell(peer: SyncPeer, all: Said): Promise<void> {
    const own = await saidTo(peer.bridgeId, all);
    const skills = lighter(peer.bridgeId, byName(own.skills));
    for (let after: string | undefined, first = true; ; first = false) {
      const page = pageAfter(skills, after);
      await ask(peer, { action: 'tell', first, last: page.next === null, run: own.run, turn: own.turn, place: own.place, skills: page.skills, problems: first ? own.problems : [] });
      if (page.next === null) break;
      after = page.next;
    }
    told.set(peer.bridgeId, digest(own));
  }

  async function fetchFiles<T>(peer: SyncPeer, { name, hash, content }: SkillVersion, use: (tree: SkillTree) => Promise<T>): Promise<T> {
    const pieces: Buffer[] = [];
    let total = 0, offset = 0;
    const until = Math.min(performance.now() + transferMs, deadlines.get(peer.bridgeId) ?? Infinity);
    do {
      const piece = pieceSchema.parse(await ask(peer, { action: 'get', name, hash, offset }, until).catch(error => {
        // Only this skill has to wait; the others of that computer go on.
        if (error instanceof Late) throw new SkillRefused('Its files came too slowly; ftown tries again later');
        throw error;
      }));
      const data = Buffer.from(piece.data, 'base64');
      if (!data.length || piece.total > PACKAGE_BYTES || (offset && piece.total !== total) || data.length !== Math.min(SYNC_PIECE_BYTES, piece.total - offset)) throw new Error('Invalid answer');
      total = piece.total;
      offset += data.length;
      pieces.push(data);
    } while (offset < total);
    const work = join(incoming, randomUUID());
    try { return await use(await unpackSkill(Buffer.concat(pieces), join(work, name), { hash, content })); }
    finally { await rm(work, { recursive: true, force: true }); }
  }

  /** Two bridges on one home, or a home that a network disk or another program keeps equal: there is only one copy to change. */
  const isSameFolder = (own: SkillListing['place'], theirs: SkillListing['place'], peer: SyncPeer) =>
    !!own && own.id === theirs?.id && own.seen.includes(peer.bridgeId) && theirs.seen.includes(bridgeId);

  /** Takes every newer version the computer told of. Returns the names of what changed here. */
  async function catchUp(peer: SyncPeer, check: () => Promise<void>): Promise<string[]> {
    const changed: string[] = [];
    const own = new Map((await sharing.sync.current()).skills.map(skill => [skill.name, skill]));
    const here = await mates();
    for (const theirs of (await known()).get(peer.bridgeId)?.skills ?? []) {
      if (closed) break;
      if (forMate(own.get(theirs.name), theirs, here)) continue;
      if (!['take', 'join'].includes(decide(own.get(theirs.name), theirs, bridgeId, peer.bridgeId))) continue;
      const key = `${theirs.name}\n${theirs.hash}`;
      const before = refused.get(key);
      if (before && before.until > now()) continue;
      let failed = false;
      // Of one skill: the others go on.
      const take = (files: SkillTree | null): Promise<Taken> => sharing.sync.take(peer.bridgeId, theirs, files)
        .catch(error => { failed = true; return { name: theirs.name, kind: 'refused', text: message(error) }; });
      await check();
      let taken = await take(null);
      if (taken === 'files') {
        try {
          taken = await fetchFiles(peer, theirs, async tree => { await check(); return take(tree); });
        } catch (error) {
          if (!(error instanceof SkillRefused)) throw error;
          taken = { name: theirs.name, kind: 'refused', text: message(error) };
        }
      }
      if (typeof taken === 'object') {
        if (taken.kind !== 'editing') {
          for (const [other, { problem }] of refused) if (problem.name === theirs.name) refused.delete(other);
          // Another skill in its place costs nothing to look at again; a refused one would be fetched again.
          refused.set(key, { until: taken.kind === 'different' ? 0 : now() + (failed ? FAILED_MS : REFUSED_MS), problem: taken });
        }
      } else {
        for (const [other, { problem }] of refused) if (problem.name === theirs.name) refused.delete(other);
        if (taken === 'done') { changed.push(theirs.name); log(`Skill ${theirs.name}: took the version of ${peer.label}`); }
      }
    }
    if (changed.length) onChange();
    return changed;
  }

  function exchange(peer: SyncPeer, byUser: boolean): Promise<{ contact: Contact; text?: string; took: string[] }> {
    return inTurn(peer.bridgeId, async () => {
      deadlines.set(peer.bridgeId, performance.now() + exchangeMs);
      const took: string[] = [];
      const end = async (contact: Contact, text?: string) => { await hear(peer, { contact, text }); return { contact, ...(text && { text }), took }; };
      try {
        const check = await peers.allowed(peer);
        if (!byUser && (oldUntil.get(peer.bridgeId) ?? 0) > now()) return { contact: 'outdated', took };
        if (!await peers.connect(peer, byUser)) return await end('waiting', 'There is no direct connection to it now');
        const own = await mine(byUser ? 'now' : 'settled');
        const done = byUser ? () => {} : peers.turn(peer, told.get(peer.bridgeId) !== digest(await saidTo(peer.bridgeId, own)));
        if (!done) return { contact: 'ok', took };
        const theirs = await listOf(peer);
        oldUntil.delete(peer.bridgeId);
        await check();
        // Read again: the other bridge may have put its name into the same file just now.
        if (isSameFolder((await mine()).place, theirs.place, peer)) { await hear(peer, { ...SAME_FOLDER, place: theirs.place, perComputer: theirs.perComputer === true }); await tellHome(); return { contact: 'same-folder', text: SAME_FOLDER.text, took }; }
        await believe(peer, theirs);
        await hear(peer, { contact: 'ok', place: theirs.place, perComputer: theirs.perComputer === true });
        if (byUser) for (const key of refused.keys()) if (theirs.skills.some(skill => key === `${skill.name}\n${skill.hash}`)) refused.delete(key);
        took.push(...await catchUp(peer, check));
        const after = await mine(), forIt = await saidTo(peer.bridgeId, after);
        // Nothing to say to a computer while the two sync nothing.
        if (forIt.skills.length || forIt.problems.length || told.has(peer.bridgeId)) await tell(peer, after);
        done();
        said.delete(peer.bridgeId);
        return { contact: 'ok', took };
      } catch (error) {
        if (error instanceof Outdated) { oldUntil.set(peer.bridgeId, now() + REFUSED_MS); return end('outdated', error.message); }
        complain(peer, error);
        return end('failed', message(error));
      }
    });
  }

  /** After another computer told what it has. */
  const answering = new Set<string>();
  const answerTell = async (peer: SyncPeer): Promise<void> => {
    // One that waits for its turn sees everything that was told until then.
    if (answering.has(peer.bridgeId)) return;
    answering.add(peer.bridgeId);
    return inTurn(peer.bridgeId, () => { answering.delete(peer.bridgeId); return afterTell(peer); });
  };
  const afterTell = async (peer: SyncPeer): Promise<void> => {
    deadlines.set(peer.bridgeId, performance.now() + exchangeMs);
    try {
      const check = await peers.allowed(peer);
      const own = await mine();
      if (isSameFolder(own.place, places.get(peer.bridgeId) ?? null, peer)) { await hear(peer, SAME_FOLDER); await tellHome(); return; }
      await catchUp(peer, check);
      const after = await mine();
      // Only news, so that two computers do not answer each other forever.
      if (digest(await saidTo(peer.bridgeId, after)) !== told.get(peer.bridgeId) && !closed) await tell(peer, after);
    } catch (error) { complain(peer, error); }
  };
  const places = new Map<string, SkillListing['place']>();

  /** Answers another computer. The caller has checked that it is paired and may make changes here. */
  async function serve(from: string, value: unknown): Promise<unknown> {
    const peer = peers.list().find(item => item.bridgeId === from);
    const parsed = syncRequestSchema.safeParse(value);
    if (!peer || !parsed.success) throw new Error('Invalid skills request');
    const request = parsed.data;
    if (request.action === 'list') {
      const own = await saidTo(from, await mine());
      if (request.after === undefined) told.set(from, digest(own));
      const page = pageAfter(lighter(from, byName(own.skills)), request.after);
      return { run: own.run, turn: own.turn, place: own.place, problems: request.after === undefined ? own.problems : [], ...page, busy: (busy.get(from) ?? 0) > 0, perComputer: true } satisfies SkillListing;
    }
    if (request.action === 'tell') {
      const part = request.first ? { run: request.run, turn: request.turn, place: request.place, skills: [], problems: request.problems } : parts.get(from);
      if (!part || part.skills.length + request.skills.length > 5_000) throw new Error('Invalid skills request');
      part.skills.push(...request.skills);
      if (!request.last) { parts.set(from, part); return { ok: true }; }
      parts.delete(from);
      places.set(from, part.place);
      oldUntil.delete(from);
      await believe(peer, part);
      void during(() => answerTell(peer)).catch(() => undefined);
      return { ok: true };
    }
    const key = `${from}\n${request.name}\n${request.hash}`;
    let pack = packs.get(key);
    if (!pack) {
      // One for each computer.
      for (const [other, { timer: end }] of packs) if (other.startsWith(`${from}\n`)) { clearTimeout(end); packs.delete(other); }
      if (packs.size >= 4) throw new Error('Busy; try again shortly');
      pack = { data: sharing.sync.pack(request.name, request.hash, from), timer: setTimeout(() => undefined, 0) };
      packs.set(key, pack);
      pack.data.catch(() => { packs.delete(key); });
    }
    clearTimeout(pack.timer);
    pack.timer = setTimeout(() => packs.delete(key), PACK_MS);
    pack.timer.unref();
    const data = await pack.data;
    if (request.offset >= data.length) throw new Error('Invalid skills request');
    if (request.offset + SYNC_PIECE_BYTES >= data.length) { clearTimeout(pack.timer); packs.delete(key); }
    return { total: data.length, data: data.subarray(request.offset, request.offset + SYNC_PIECE_BYTES).toString('base64') };
  }

  /** Of each pair the computer with the lower id begins, the other one only when it has news and a link is open. */
  async function isDue(peer: SyncPeer): Promise<boolean> {
    if (bridgeId < peer.bridgeId) return true;
    if (!peers.linked(peer)) return false;
    const own = await saidTo(peer.bridgeId, await mine());
    return told.get(peer.bridgeId) !== digest(own) && (own.skills.length > 0 || own.problems.length > 0 || told.has(peer.bridgeId));
  }
  const visits = new Map<string, Promise<void>>();
  const again = new Set<string>();
  /** For where nobody waits for it. The list of computers is read from the disk, and that can fail. */
  const round = () => tick().catch(error => log(`Skills were not synced: ${message(error)}`));
  /** One round. A computer whose last exchange still runs gets the next one after it, and no other computer waits for that. */
  async function tick(): Promise<void> {
    if (closed) return;
    await Promise.all(peers.list().map(peer => {
      const id = peer.bridgeId;
      again.add(id);
      const visit = visits.get(id) ?? (async () => {
        try { while (again.delete(id) && !closed) if (await isDue(peer)) await exchange(peer, false); }
        catch (error) { log(`Skills were not synced: ${message(error)}`); }
        // In the same step as the last look at `again`.
        finally { visits.delete(id); }
      })();
      if (!visits.has(id)) visits.set(id, visit);
      return visit;
    }));
  }
  let timer: NodeJS.Timeout | undefined;

  /**
   * Every computer that a skill concerns, also one that is not paired with this one: the skill reaches it through another. `named`: those that
   * are paired, on a list, or shown by the page. `heard`: also those that the versions of this skill tell of, some of which can be long gone.
   */
  const concerned = ({ name, saw }: SkillChangeRequest, own: SkillVersion | undefined, computers: SkillChangeRequest['computers'], all: ReadonlyMap<string, Heard>): { named: string[]; heard: string[] } => {
    const versions = [...own ? [own] : [], ...[...all.values()].flatMap(({ skills }) => skills.filter(skill => skill.name === name))];
    const list = (value: SkillChangeRequest['computers']) => Array.isArray(value) ? value : [];
    const named = [bridgeId, ...peers.list().map(peer => peer.bridgeId), ...list(own?.computers), ...list(computers), ...saw?.shows.flat() ?? []];
    // The key of a counter begins with the id of the computer that counted.
    const heard = versions.flatMap(version => [version.by, ...list(version.computers), ...Object.keys(version.version).map(key => key.slice(0, key.lastIndexOf('.'))), ...knownReach(version)?.on.flatMap(entry => entry.for) ?? []]);
    return { named: [...new Set(named)], heard: [...new Set([...named, ...all.keys(), ...heard])].filter(Boolean) };
  };
  const markOf = (version: SkillVersion | undefined): string | null => version?.state === 'shared' ? contentMark(version) : null;
  /** The home folders that this computer knows, and those that the page knows. */
  const joinHomes = (...all: ReadonlyArray<readonly string[]>): string[][] => all.reduce<string[][]>((homes, home) => { const met = homes.filter(other => other.some(id => home.includes(id))); return [...homes.filter(other => !met.includes(other)), [...new Set([...met.flat(), ...home])].sort()]; }, []);
  const nameOf = (id: string) => peers.list().find(peer => peer.bridgeId === id)?.label || id;
  function find(target: string): SyncPeer {
    const all = peers.list();
    const wanted = target.trim().toLowerCase();
    const exact = all.find(peer => peer.bridgeId === target);
    const found = exact ? [exact] : all.filter(peer => peer.label.toLowerCase() === wanted);
    const matches = found.length ? found : wanted.length >= 4 ? all.filter(peer => peer.bridgeId.toLowerCase().startsWith(wanted)) : [];
    if (matches.length > 1) throw new SkillRefused(`Several computers are called ${target}; use the id from ftown bridges`);
    if (!matches.length) throw new SkillRefused(target === bridgeId ? 'That is this computer' : /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(target) ? `${target} is not paired with this computer, so it cannot be added from here. Pair the two, or share it from a computer that is paired with it` : `No paired computer is called ${target}; see ftown bridges`);
    return matches[0];
  }

  /** Asks the computers whose ftown may be too old what they know now. One that does not answer soon counts by what it said before. */
  async function askVersion(all: readonly SyncPeer[]): Promise<void> {
    const until = performance.now() + 5_000;
    await Promise.all(all.map(peer => within(5_000, (async () => {
      await peers.allowed(peer);
      if (!await peers.connect(peer, true)) return;
      const answer = listingSchema.parse(await ask(peer, { action: 'list' }, until));
      await hear(peer, { contact: (await known()).get(peer.bridgeId)?.contact ?? 'waiting', perComputer: answer.perComputer === true });
    })(), '').catch(async error => { if (error instanceof Outdated) await hear(peer, { contact: 'outdated', text: message(error) }); })));
  }
  /** As of its last answer. One that never answered is not known to be older. */
  const isOlder = (one: Heard | undefined): boolean => !!one && one.perComputer !== true && (one.perComputer === false || one.contact === 'ok' || one.contact === 'outdated' || one.skills.length > 0);
  /** An ftown before 0.30.142 cannot pass on a choice for each computer, and knows only what all of them have in common. */
  async function refuseOlder(request: SkillChangeRequest, own: SkillVersion | undefined, computers: SkillChangeRequest['computers']): Promise<void> {
    const present = own?.state === 'shared' ? own.computers : 'here', wanted = computers ?? present;
    const stays = own?.state === 'shared' && choiceOfVersion(own).kind !== 'plain' && request.harnesses === undefined && request.accounts === undefined;
    if (wanted === 'here' || (!request.chosen && !(stays && computers !== undefined))) return;
    const heard = await known();
    const added = peers.list().filter(({ bridgeId: id }) => (wanted === 'all' || wanted.includes(id)) && (request.chosen || present === 'here' || !(present === 'all' || present.includes(id))));
    await askVersion(added.filter(({ bridgeId: id }) => heard.get(id)?.perComputer !== true));
    const all = await known(), older = added.filter(({ bridgeId: id }) => isOlder(all.get(id)));
    if (older.length) throw new SkillRefused(`${older.map(peer => peer.label).join(', ')} ${older.length === 1 ? 'has' : 'have'} an ftown before ${SKILLS_PER_COMPUTER_SINCE}, which does not know a choice for each computer. Update ${older.map(peer => peer.label).join(' and ')} first, or leave ${older.length === 1 ? 'it' : 'them'} out`);
  }

  /** Versions on other computers that stand against the one here. */
  async function against(name: string): Promise<Array<{ peer: SyncPeer; version: SkillVersion }>> {
    const own = (await sharing.sync.current()).skills.find(skill => skill.name === name);
    const all = await known(), here = await mates();
    return peers.list().flatMap(peer => {
      const version = all.get(peer.bridgeId)?.skills.find(skill => skill.name === name);
      if (!version) return [];
      if (forMate(own, version, here)) return [];
      const decision = decide(own, version, bridgeId, peer.bridgeId);
      return decision === 'conflict' || (decision === 'take' && version.state === 'shared' && (!own || own.state !== 'shared')) ? [{ peer, version }] : [];
    });
  }

  async function pick(request: SkillChangeRequest): Promise<SkillChangeAnswer> {
    const { pick: choice, name, from, expect, bound, computers, chosen: said, harnesses, accounts, places, move } = request;
    // `here` twice, for a computer that carries this name.
    const chosen = choice === 'here' || choice === bridgeId ? null : find(choice!);
    if (chosen) await exchange(chosen, true);
    const others = await against(name);
    if (!others.length) throw new SkillRefused(`There is nothing to pick for ${name}: no other computer has a version that stands against the one here`);
    const over = others.map(other => other.version), on = others.map(other => other.peer.bridgeId);
    const change: SkillChangeRequest = { action: 'share', name, /* Which copy, when several here differ. */ ...(!chosen && from !== undefined && { from }), ...(expect !== undefined && { expect }), ...(bound !== undefined && { bound }),
      /* Neither of the two, but a choice said anew. */ ...(!chosen && { computers, chosen: said, harnesses, accounts, places, move }) };
    if (!chosen) return sharing.sync.pick(change, { over, on });
    const theirs = others.find(other => other.peer.bridgeId === chosen.bridgeId)?.version;
    if (!theirs) throw new SkillRefused(`${chosen.label} has no version of ${name} to pick`);
    const picked = (more: Partial<Picked>) => sharing.sync.pick(change, { over, on, theirs, ...more });
    if (theirs.state === 'removed') return picked({});
    if (isHidden(theirs)) throw new SkillRefused(`${chosen.label} does not share ${name} with this computer. Choose there: ftown skills pick ${name} here --on ${chosen.label}`);
    const check = await peers.allowed(chosen);
    return fetchFiles(chosen, theirs, async tree => { await check(); return picked({ tree }); });
  }

  async function compare(name: string, target: string): Promise<SkillDiffAnswer> {
    const peer = find(target);
    const check = await peers.allowed(peer);
    if (!await peers.connect(peer, true)) throw new SkillRefused(`There is no direct connection to ${peer.label} now`);
    const theirs = (await listOf(peer)).skills.find(skill => skill.name === name && skill.state === 'shared' && !isHidden(skill));
    if (!theirs) throw new SkillRefused(`${peer.label} does not sync ${name}. To compare the copies that computer has: ftown skills diff ${name} --on ${peer.label}`);
    return fetchFiles(peer, theirs, async tree => { await check(); return sharing.sync.compare(name, tree, `on ${peer.label}`); });
  }

  /** The view of one skill for the list. */
  /** `present`: a skill of that name is in a folder here, also when the synced one was removed. */
  function statesOf(name: string, own: OwnVersion | undefined, ownProblem: SyncProblem | undefined, all: Map<string, Heard>, present: boolean): NonNullable<Skill['sync']>['states'] {
    return peers.list().flatMap(peer => {
      const other = all.get(peer.bridgeId);
      const version = other?.skills.find(skill => skill.name === name);
      const is = (state: SkillSyncState, text?: string) => [{ id: peer.bridgeId, state, ...(text && { text }) }];
      const meant = own?.state === 'shared' && isFor(own, peer.bridgeId);
      if (!meant && !version) return [];
      if (other?.contact === 'outdated' || other?.contact === 'same-folder') return meant ? is(other.contact, other.text) : [];
      if (version?.state === 'left') return meant ? is('left') : [];
      if (own && version && own.state !== 'shared' && version.state !== 'shared') return [];
      if (forMate(own, version, [...all].flatMap(([id, { mate }]) => mate ? [id] : []))) return [];
      const decision = decide(own, version, bridgeId, peer.bridgeId);
      if (decision === 'none') return meant && version?.state === 'out' ? is('left') : [];
      if (decision === 'same') return is('same');
      if (decision === 'conflict') {
        // It was removed, and a new one made since: that is another skill, not a removal.
        if (own!.state === 'removed' && present) return is('here');
        const removed = own!.state === 'removed' ? 'here' as const : version!.state === 'removed' ? 'there' as const : undefined;
        if (isHidden(version!)) return is('different', 'This computer is not on the list there; choose there');
        // Both whole, and told in the same way.
        const reachOf = (one: SkillVersion) => { const { computers, harnesses, accounts } = one, reach = one.filled ? undefined : knownReach(one); return { computers, harnesses, accounts, ...(reach ? { perComputer: perComputer(reach) } : choiceOfVersion(one).kind === 'plain' && { perComputer: { rest: allowedOf(one), on: [] } }) }; };
        const reach = !removed && !joinSettings(own!, version!, [bridgeId, peer.bridgeId]) ? { here: reachOf(own!), there: reachOf(version!), only: own!.hash === version!.hash } : undefined;
        return [{ id: peer.bridgeId, state: 'conflict' as const, ...(version!.state === 'shared' && { mark: contentMark(version!) }), ...(reach && { reach }), ...(removed && { removed, text: removed === 'here' ? 'removed here, changed there' : 'changed here, removed there' }) }];
      }
      const problem = decision === 'behind' ? other?.problems.find(item => item.name === name) : ownProblem;
      if (problem?.kind === 'different') return is(decision === 'behind' ? 'different' : 'here');
      if (problem?.kind === 'refused') return is('refused', problem.text);
      if (!other || other.contact !== 'ok') return is('waiting', other?.text);
      return is(decision === 'behind' ? 'sending' : 'receiving', problem?.text);
    });
  }

  /** Ends when nothing is being done any more, for others or for the user. Gives back whether there was anything. */
  async function idle(): Promise<boolean> {
    let any = false;
    // One of them can still begin another one.
    for (let all; (all = [...running, ...visits.values()]).length; any = true) await Promise.allSettled(all);
    await Promise.allSettled(queues.values());
    return any;
  }

  return {
    idle,
    serve: (from: string, value: unknown) => during(() => serve(from, value)), tick,
    start(): void {
      if (timer || closed) return;
      void rm(incoming, { recursive: true, force: true }).catch(() => undefined).then(round);
      timer = setInterval(() => { void round(); }, ROUND_MS);
      timer.unref();
    },
    async close(): Promise<void> {
      closed = true;
      clearInterval(timer);
      for (const { timer: end } of packs.values()) clearTimeout(end);
      packs.clear();
      // A change that is cut off here is finished or undone at the next start.
      let end: NodeJS.Timeout | undefined;
      await Promise.race([idle(), new Promise(resolve => { end = setTimeout(resolve, 3_000); })]);
      clearTimeout(end);
    },
    /** Every change by the user goes through here: names become ids, and the other computers hear of it at once. */
    request: (request: SkillChangeRequest): Promise<SkillChangeAnswer | SkillDiffAnswer | SkillBackupsAnswer | SkillCleanAnswer> => during(async () => {
      if (request.action === 'clean') return sharing.clean(request, asked);
      if (request.action === 'backups') return sharing.request(request);
      if (request.action === 'diff') return request.against === undefined ? sharing.request(request) : compare(request.name, request.against);
      const own = (await sharing.sync.current('look')).skills.find(skill => skill.name === request.name), listed = own?.computers, { saw } = request;
      // `here` with another choice is neither of the two versions: it is said anew, over both.
      const anew = request.pick !== undefined && [request.computers, request.chosen, request.harnesses, request.accounts].some(value => value !== undefined), picking = request.pick !== undefined && !anew;
      if (anew && request.pick !== 'here' && request.pick !== bridgeId) throw new SkillRefused('A new choice is made with the files of this computer: pick here');
      const everyone = await known();
      if (saw && (saw.mark !== markOf(own) || (saw.other !== undefined && request.pick !== undefined && !(request.pick === 'here' ? [...everyone.values()] : [everyone.get(find(request.pick).bridgeId)]).some(heard => saw.other === markOf(heard?.skills.find(skill => skill.name === request.name)))))) throw new SkillRefused(SKILL_CHANGED);
      // One that is not paired any more can stay on the list, so that the others can still be changed.
      const there = concerned({ ...request, computers: undefined }, own, undefined, everyone);
      const ids = Array.isArray(request.computers) ? request.computers.map(target => target === bridgeId || (Array.isArray(listed) && listed.includes(target)) || (own?.state === 'shared' && listed === 'all' && there.heard.includes(target)) ? target : find(target).bridgeId) : request.computers;
      const all = joinHomes(...await homes(), ...saw?.shows ?? []), whole = (list: readonly string[]) => [...new Set(list.flatMap(id => all.find(home => home.includes(id)) ?? [id]))];
      const shared = own?.state === 'shared', before = shared ? own.computers : [];
      // One home is one place: all its bridges are on the list, or none.
      const computers = Array.isArray(ids) ? whole([...ids, bridgeId]) : ids, now: 'all' | readonly string[] = computers === 'here' ? [bridgeId] : computers ?? before;
      let chosen = request.chosen && { ...request.chosen, on: request.chosen.on.map(({ for: names, choice }) => ({ for: whole(names.map(name => name === 'here' ? bridgeId : there.heard.includes(name) ? name : find(name).bridgeId)), choice })) };
      const concern = concerned(request, own, computers, everyone), placesOf = (list: readonly string[]) => joinHomes(...list.map(id => whole([id])));
      const isOn = (list: 'all' | readonly string[], home: readonly string[]) => list === 'all' || home.some(id => list.includes(id));
      // Neither on the page nor chosen by name. Without a page, a person has said it for everybody whom they did not name.
      const seen = saw ? whole([bridgeId, ...saw.shows.flat(), ...chosen?.on.flatMap(entry => entry.for) ?? []]) : [];
      const near = saw ? placesOf(concern.named).filter(home => !home.some(id => seen.includes(id))) : [], far = saw ? placesOf(concern.heard).filter(home => !home.some(id => concern.named.includes(id) || seen.includes(id))) : [];
      // First what is wrong, then a way out on each line.
      const unseen = (homes: string[][], first?: string, isListed = false) => {
        const names = homes.map(home => home.map(id => peers.list().some(peer => peer.bridgeId === id) ? nameOf(id) : 'a computer that is not paired with this one').join(' and ')).join(', '), one = homes.length === 1;
        return new SkillRefused([`This page does not show ${names}, so ftown cannot tell what would change there`, ...first ? [first] : [], `Open ftown in a browser that shows ${names}`, 'On the command line: ftown skills share', `${names} ${one ? 'is' : 'are'} gone for good: ${isListed ? 'take it off the list, or ' : ''}end ${one ? 'its' : 'their'} pairing`].join('\n'));
      };
      const lost = shared && choiceOfVersion(own).kind === 'lost', plain = request.action === 'share' && (request.harnesses !== undefined || request.accounts !== undefined);
      // Said here alone, it would be a third choice beside the two: the question would stay.
      if (lost && request.action === 'share' && !picking && !anew && !request.back && (await against(request.name)).some(({ version }) => version.state === 'shared' && !isHidden(version) && (version.filled || choiceOfVersion(version).kind === 'lost') && !sameSettings(own, version))) throw new SkillRefused(`Your computers do not agree on who gets ${request.name}, and it is not known what was chosen. Choose anew who gets it, where they ask about it`);
      if (chosen && lost) {
        // Others may still know it: whoever chooses without knowing it says it for all of them.
        const missing = concern[saw ? 'named' : 'heard'].filter(id => (id === bridgeId || isOn(now, [id])) && !chosen!.on.some(entry => entry.for.includes(id))), names = missing.map(id => id === bridgeId ? 'this one' : nameOf(id)).join(', ');
        const why = `It is not known who gets ${request.name}. Choose for every computer${missing.length ? `, also for ${names}` : ' and for the ones added later'}`, hidden = near.filter(home => home.some(id => missing.includes(id)));
        if (hidden.length) throw unseen(hidden, undefined, true);
        if (!(chosen.rest ?? chosen.later) || missing.length) throw new SkillRefused(why);
      }
      const hiddenOn = near.filter(home => isOn(now, home));
      if (plain && lost && hiddenOn.length) throw unseen(hiddenOn, undefined, true);
      // It may have come there from another computer meanwhile, with a choice that this one has not heard of.
      const added = shared && before !== 'all' && now === 'all' ? near.filter(home => !isOn(before, home)) : [];
      const reach = shared ? knownReach(own) : undefined;
      if ((chosen || (shared && !plain && choiceOfVersion(own).kind !== 'plain')) && request.action === 'share' && !picking && added.length) throw unseen(added, SKILL_CHOOSE_SINGLE);
      const rivals = request.pick === undefined ? [] : (await against(request.name)).map(({ peer, version }) => ({ version, id: peer.bridgeId })).filter(({ version }) => version.state === 'shared' && !isHidden(version));
      if (anew && saw && own) {
        // What such a computer has is one of the two choices, and the new one would replace that without anybody seeing it.
        const has = (version: SkillVersion, home: string[]) => { const choice = choiceOfVersion(version); return !isOn(version.computers, home) ? null : choice.kind === 'plain' ? allowedOf(version) : choice.kind === 'known' ? allowedHere(choice.reach, home) : undefined; };
        const open = [...near, ...far].filter(home => { const [mine, ...theirs] = [own, ...rivals.map(({ version }) => version)].map(version => has(version, home)); return theirs.some(one => !one || !mine ? one !== mine || one === undefined : !sameAllowed(one, mine)); });
        if (open.length) throw unseen(open, 'Use one of the two choices');
      }
      // Said for everybody, but a person who saw that computer made a choice for it.
      const keeps = plain && saw && reach ? reach.on.filter(entry => isOn(before, entry.for) && isOn(now, entry.for) && !entry.for.some(id => seen.includes(id))) : [];
      const choice = keeps.length ? allowedOf({ harnesses: request.harnesses ?? 'all', accounts: request.accounts ?? 'all' }) : undefined;
      if (choice) chosen = { rest: choice, on: reach!.on.filter(entry => !keeps.includes(entry)).map(entry => ({ for: entry.for, choice: null })) };
      if (request.action === 'share' && !picking && !request.back) await refuseOlder(chosen ? { ...request, chosen } : request, own, computers);
      const later = await known(), here = whole([bridgeId]);
      // One that is paired only with another computer cannot be asked from here, and one that was never on has not said it yet.
      const unsure = chosen && !picking ? concern.named.filter(id => !here.includes(id) && isOn(now, [id]) && later.get(id)?.perComputer === undefined) : [];
      // Everybody: said now, or nobody ever chose anything else.
      const said = plain ? allowedOf({ harnesses: request.harnesses ?? 'all', accounts: request.accounts ?? 'all' }) : chosen || lost ? undefined : reach ? reach.rest : allowedOf(shared ? own : { harnesses: 'all', accounts: 'all' });
      const forAll = said !== undefined && sameAllowed(said, allowedOf({ harnesses: 'all', accounts: 'all' }));
      const picked = !picking ? undefined : request.pick === 'here' ? own : everyone.get(find(request.pick!).bridgeId)?.skills.find(skill => skill.name === request.name);
      // A later choice that knew of the picked one stays, with its list.
      const goes = picked?.state === 'shared' ? keptSettings({ version: picked, id: request.pick === 'here' ? bridgeId : find(request.pick!).bridgeId }, [...own?.state === 'shared' ? [{ version: own, id: bridgeId }] : [], ...rivals].filter(({ version }) => version !== picked)).settings.computers : [];
      const what = (home: string[], isFar: boolean): typeof SKILL_UNSHOWN[number] | undefined => {
        const had = isOn(before, home);
        if (request.back) return undefined;
        if (picking) {
          if (isOn(goes, home)) return 'version';
          return had || rivals.some(({ version }) => isOn(version.computers, home)) ? picked?.state === 'removed' ? 'deleted' : 'stops' : undefined;
        }
        if (request.action !== 'share') return request.everywhere && had ? request.action === 'remove' ? 'deleted' : 'stops' : undefined;
        if (!isOn(now, home)) return had ? 'stops' : undefined;
        if (keeps.some(entry => entry.for.some(id => home.includes(id)))) return 'keeps';
        // An earlier version: it keeps its accounts, and its files are replaced.
        if (request.backup !== undefined && had) return 'version';
        if (forAll && (plain || !had)) return 'gets';
        if (plain) return 'later';
        // With this change an earlier choice is said anew: links that were kept until now go there, too.
        if (chosen && had && own && isUnnamed(own)) return 'follows';
        // One that is only heard of is told of when something is chosen, not with every look.
        if (chosen) return had && !lost ? isFar && !chosen.later ? undefined : 'keeps' : 'later';
        return had ? isFar ? undefined : 'keeps' : 'later';
      };
      const unshown = SKILL_UNSHOWN.flatMap(kind => { const names = near.filter(home => what(home, false) === kind).map(home => home.map(nameOf).join(' and ')).sort(), more = far.filter(home => what(home, true) === kind).length; return names.length || more ? [{ names, more, what: kind }] : []; });
      const { harnesses: _harnesses, accounts: _accounts, saw: _saw, ...rest } = request, wanted: SkillChangeRequest = { ...choice ? rest : request, ...(computers !== undefined && { computers }), ...((unshown.length > 0 || unsure.length > 0) && { bound: [unshown, unsure] }),
        // One that is only known from the versions had the skill if it went to all computers; else it was taken off, and has nothing to keep.
        ...(chosen && { chosen, places: placesOf(before === 'all' ? concern.heard : [bridgeId, ...before, ...saw ? [] : concern.named]) }) };
      const answer = request.pick !== undefined ? await pick(wanted) : await sharing.request(wanted).catch(error => { throw error instanceof NotOnList ? new NotOnList(request.name, error.places, id => id === bridgeId ? 'this computer' : nameOf(id)) : error; }) as SkillChangeAnswer;
      if (answer.sync) {
        // Also those that leave the list, so that a home is named as one place there too.
        const now = answer.sync.computers, named = Array.isArray(ids) ? new Set([bridgeId, ...ids]) : null, met = (home: string[]) => now === 'all' || [now, answer.sync!.before].some(list => list === 'all' || home.some(id => list?.includes(id)));
        const several = all.filter(home => home.length > 1 && met(home)).map(home => ({ for: home, added: named && Array.isArray(now) ? home.filter(id => now.includes(id) && !named.has(id)) : [] }));
        if (several.length) answer.sync.homes = several;
        if (unsure.length) answer.sync.unsure = unsure;
        if (unshown.length) answer.sync.unshown = unshown;
      }
      if (answer.done && answer.sync?.computers) { await tellHome(); await remember(); }
      if (answer.done) { for (const [key, { problem }] of refused) if (problem.name === request.name) refused.delete(key); void round(); }
      return answer;
    }),
    /** A round now with every computer, that also waits until the others took what is new here. */
    async now(waitMs = 60_000): Promise<SyncResult> {
      const until = performance.now() + waitMs;
      return { computers: await Promise.all(peers.list().map(async peer => {
        const { contact, text, took } = await within(waitMs, exchange(peer, true), '').catch(error => {
          if (!(error instanceof Late)) throw error;
          return { contact: 'waiting' as const, text: 'It is still exchanging skills; this goes on by itself', took: [] };
        });
        if (contact === 'ok') try {
          for (let theirs = await listOf(peer); ; theirs = await listOf(peer)) {
            await believe(peer, theirs);
            if (!theirs.busy || performance.now() > until) break;
            await new Promise(resolve => setTimeout(resolve, busyMs));
          }
        } catch (error) { complain(peer, error); }
        return { id: peer.bridgeId, name: nameOf(peer.bridgeId), state: contact, ...(text && { text }), took };
      })) };
    },
    compare,
    /** Adds to a list of this computer how each synced skill stands on the others. */
    async annotate(inventory: SkillInventory): Promise<SkillInventory> {
      // A record that cannot be read is shown by the list itself.
      const own = await mine('look').catch(() => null);
      if (!own) return inventory;
      const all = await known(), folders = await homes();
      const computers = [...all].flatMap(([id, { perComputer: can }]) => { const home = folders.find(ids => ids.includes(id))!; return can === undefined && home.length < 2 ? [] : [{ id, ...(can !== undefined && { perComputer: can }), ...(home.length > 1 && { home }) }]; });
      if (computers.length) inventory = { ...inventory, computers };
      const names = new Set([...own.skills.map(skill => skill.name), ...[...all.values()].flatMap(other => other.skills.map(skill => skill.name))]);
      if (!names.size) return inventory;
      const details = await sharing.sync.details(), here = [bridgeId, ...await mates()].sort();
      const done = new Set<string>();
      const skills = inventory.skills.map(skill => {
        if (skill.source !== 'user' || !names.has(skill.name)) return skill;
        const version = own.skills.find(item => item.name === skill.name);
        const active = version?.state === 'shared';
        if (active && !skill.shared) return skill;
        done.add(skill.name);
        const problem = own.problems.find(item => item.name === skill.name);
        const states = statesOf(skill.name, version, problem, all, true);
        if (!active && !states.length && !version?.off) return skill;
        const { brought = [], links = [] } = details.get(skill.name) ?? {};
        const reach = active ? knownReach(version) : undefined, choice = reach ? allowedHere(reach, here) : undefined;
        const unknown = active && (reach ? !choice : choiceOfVersion(version).kind === 'lost');
        const gone = (id: string, of?: string) => !inventory.harnesses.some(harness => (of === undefined || harness.id === of) && harness.accounts?.some(account => account.id === id));
        const accounts = choice ? (['claude', 'codex'] as const).flatMap(harness => { const list = choice.accounts[harness]; return !list || list === 'all' || !reachesAccount(choice, harness) ? [] : list.filter(id => gone(id, harness)); })
          : active && !unknown && version.accounts !== 'all' ? version.accounts.filter(id => gone(id)) : [];
        const allowed = choice ?? (active && !unknown ? allowedOf(version) : undefined);
        const noneHere = allowed && !inventory.harnesses.some(harness => harness.known && (harness.installed || (harness.accounts?.length ?? 0) > 1) && (harness.accounts ? harness.accounts.some(account => reachesAccount(allowed, harness.id, account.id)) : reachesAccount(allowed, harness.id)));
        const copies = inventory.skills.filter(one => one.name === skill.name && one.source === 'user'), losing = (of: typeof copies) => accountChanges({ info: inventory.harnesses, copies: of }, allowed).loses;
        // Only by a link of ftown: one that the user made is not taken away by a choice.
        const byLink = copies.map(copy => ({ ...copy, places: copy.places.filter(({ path }) => links.includes(path)) })).filter(({ places }) => places.length), kept = allowed && skill.shared && losing(byLink).length ? losing(copies).filter(name => losing(byLink).includes(name)) : [];
        const text = active && problem ? problem.text : unknown ? 'It is not known who gets it here. The links stay as they are until it is chosen again, or another computer tells it' : accounts.length ? `These accounts do not exist on this computer: ${[...new Set(accounts)].join(', ')}` : undefined;
        return { ...skill, sync: { ...(active && { mark: contentMark(version) }), computers: active ? version.computers : null, ...(version && { by: version.by, at: version.at }), ...(version?.off && { off: version.off }), brought: active ? brought.slice(0, 20) : [], more: active ? Math.max(0, brought.length - 20) : 0,
          states, ...(reach && { perComputer: perComputer(reach) }), ...(unknown && { unknown }), ...(here.length > 1 && { home: here }), ...(noneHere && { noneHere }), ...(kept.length && { kept }), ...(text && { problem: text }) } };
      });
      const questions = [...names].filter(name => !done.has(name)).map(name => ({ name, states: statesOf(name, own.skills.find(skill => skill.name === name), own.problems.find(item => item.name === name), all, false)
        .filter(({ state }) => state === 'conflict' || state === 'refused') })).filter(({ states }) => states.length).slice(0, 50);
      return { ...inventory, skills, ...(questions.length && { syncQuestions: questions }) };
    },
  };
}
export type SkillSync = ReturnType<typeof createSkillSync>;
