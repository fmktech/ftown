import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { networkWith } from './skill-sync-network.test.js';
import { allowedHere, allowedOf, choiceOfVersion, marker, reachesAccount, sameAllowed, type Reach } from './skill-reach.js';
import { journalPath } from './shared-skills-record.js';
import type { SkillAllowed, SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

/**
 * The contract: nobody gains or loses a skill that no person said and no plan named before the yes.
 * Three computers with accounts of their own; people choose at random who gets the skill on which one, take computers off the list and edit it,
 * some of the time without a network, in a ring in which two do not reach each other, or through a computer with an older ftown that drops the
 * choice. After every step:
 * - every computer has one of the choices that people made, whole, and never what comes of two of them; its links are those of that choice;
 * - what a computer gets has changed only by a choice whose plan named it, that was said for everybody, or that was said there;
 * - while a computer does not know the choice, no link is added or taken away.
 * In the end, with everybody connected, there is a question about the choice between two computers exactly when their people chose differently without
 * knowing of each other, or when a choice for later computers meets one that it did not name. Answers can be given at two places at once.
 * A computer can begin with 0.30.140, which knows no choice for each computer, and be updated in the middle of the run.
 * The first time that questions are open when all have met, every button of every one is tried on every computer that shows it: it ends the question,
 * and who gains or loses a link by it was named in the plan.
 * In every fourth run the two sides of a question about the choice both lose theirs while the third computer is away: none of the two can be picked.
 * In every third run a second bridge uses the home of B. More runs: SKILL_SYNC_SEED=100 SKILL_SYNC_RUNS=200.
 */
const [first, count] = [Number(process.env.SKILL_SYNC_SEED ?? 1), Number(process.env.SKILL_SYNC_RUNS ?? 8)];
const used = { choices: 0, apart: 0, asked: 0, unnamed: 0, lost: 0, found: 0, old: 0, mate: 0, unpaired: 0, hidden: 0, refused: 0, list: 0, everybody: 0, twice: 0, anew: 0, updated: 0, kept: 0, buttons: 0, pressed: 0, both: 0 };
const ACCOUNTS: Record<string, string[]> = { A: ['claude:work', 'claude:private', 'codex:cx'], B: ['claude:work', 'claude:client'], C: ['claude:home', 'codex:cx'] };
type Counters = Record<string, number>;
type Entry = { state: string; version: Counters; computers: 'all' | string[]; harnesses: 'all' | string[]; accounts: 'all' | string[]; reach?: Reach; before?: Reach[] };
/** Who gets it, as the people see it. `on`: with a choice of its own. */
interface Choice { list: 'all' | string[]; rest: SkillAllowed; on: Record<string, SkillAllowed>; later?: true }
interface Event extends Choice { key: string; n: number; version: Counters; /** The places that the plan told of. */ named: string[] }
const everybody: SkillAllowed = { harnesses: 'all', accounts: {} }, nobody: SkillAllowed = { harnesses: [], accounts: {} };

for (let seed = first; seed < first + count; seed++) test(`seed ${seed}`, async t => {
  let state = seed * 2654435761 >>> 0;
  const random = (n: number) => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state % n; };
  const mate = seed % 3 === 0;
  const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C', ...mate ? ['D=B'] : []) as any;
  const ids = ['A', 'B', 'C'], log: string[] = [], shown = (id: string) => id === 'B' && mate ? ['B', 'D'] : [id], place = (id: string) => id === 'D' ? 'B' : id;
  // Two of them hear of each other only through the third one; a page can show all of them.
  const pair = seed % 2 === 1 ? [['A', 'C'], ['A', 'B'], ['B', 'C']][mate ? 0 : seed % 5 % 3] : undefined;
  if (pair) { net.gone.add(pair.join(' ')).add([...pair].reverse().join(' ')); used.unpaired++; log.push(`${pair.join(' and ')} are not paired`); }
  const met = (a: string, b: string) => !(pair?.includes(a) && pair.includes(b));
  const fail = (text: string) => assert.fail(`${text}\n${log.join('\n')}`);
  const file = (id: string) => join(net[id].home, '.ftown/shared-skills.json');
  const entry = async (id: string): Promise<Entry | undefined> => { const record = JSON.parse(await readFile(file(id), 'utf8').catch(() => '{}')); if (record.sync?.pdf?.filled) fail(`${id} notes of its own choice that it was filled in`); return record.sync?.pdf?.state === 'shared' ? record.sync.pdf : undefined; };
  /** Undefined: that computer does not know. */
  const allowed = (id: string, one: Entry): SkillAllowed | undefined => { const choice = choiceOfVersion(one); return choice.kind === 'plain' ? allowedOf(one) : choice.kind === 'known' ? allowedHere(choice.reach, shown(id)) : undefined; };
  /** Its record and its links when no change is under way: one that a choice began goes on by itself. */
  const settled = async (id: string): Promise<{ one: Entry | undefined; where: string }> => {
    const changing = () => readFile(journalPath(net[id].home)).then(() => true, () => false);
    for (;;) {
      if (await changing()) { await new Promise(resolve => setImmediate(resolve)); continue; }
      const before = await readFile(file(id), 'utf8').catch(() => ''), one = await entry(id), where: string = await net[id].where();
      if (!await changing() && await readFile(file(id), 'utf8').catch(() => '') === before) return { one, where };
    }
  };
  const events: Event[] = [];
  const covers = (version: Counters, { key, n }: { key: string; n: number }) => (version[key] ?? 0) >= n;
  const onList = ({ list }: Choice, id: string) => list === 'all' || list.includes(id), gives = (one: Choice, id: string) => !onList(one, id) ? null : one.on[id] ?? one.rest;
  const alike = (a: SkillAllowed | null, b: SkillAllowed | null) => !a || !b ? a === b : sameAllowed(a, b);
  const same = (a: Choice, b: Choice) => (a.list === 'all') === (b.list === 'all') && alike(a.rest, b.rest) && ids.every(id => alike(gives(a, id), gives(b, id)));
  /** The choice in a version: the last one of those it knows. Two that did not know of each other must be the same. */
  const choiceIn = (version: Counters, what: string): Event => {
    const all = events.filter(event => covers(version, event)), last = all.filter(event => !all.some(other => other !== event && covers(other.version, event)));
    if (!last.length || last.some(event => !same(event, last[0]))) fail(`${what}: a version contains ${last.length} different choices and no answer: ${JSON.stringify(last)}`);
    return last.length > 1 ? { ...last[0], named: ids.filter(id => last.some(event => event.named.includes(id))), later: last.some(event => event.later) || undefined, on: Object.assign({}, ...last.map(event => event.on)) } : last[0];
  };
  const places: Record<string, string> = {}, had: Record<string, SkillAllowed | null | undefined> = {};
  /** Computers that did not know the choice when they were looked at last. */ const unknown = new Set<string>();
  // One of them can be new: only one of the others has ever heard of it.
  const isNew = pair && seed % 4 === 1 ? pair[1] : undefined;
  let updated = false;
  const linksOf = (where: string) => where.split(' ').filter(name => name && !name.endsWith('='));
  const check = async (what: string) => {
    for (const id of ids) {
      const { one, where } = await settled(id);
      if (!one) { places[id] = where; had[id] = null; continue; }
      const known = allowed(id, one), links = linksOf(where), choice = choiceIn(one.version, `${what}: ${id}`), gets = gives(choice, id);
      if (!known) { used.lost++; unknown.add(id); if (updated && id === isNew && had[id]) used.kept++; if (links.join() !== linksOf(places[id] ?? '').join()) fail(`${what}: ${id} does not know the choice, and its links went from "${places[id]}" to "${where}"`); continue; }
      if (!gets || !sameAllowed(known, gets)) fail(`${what}: ${JSON.stringify(gets)} was chosen for ${id}, and it has ${JSON.stringify(known)}`);
      for (const link of links) {
        const [harness, account = 'default'] = link.split(':');
        // The folder most harnesses share: every account of Codex reads it.
        const accounts = link === 'agents' ? ['default', ...ACCOUNTS[id].flatMap(name => name.startsWith('codex:') ? [name.slice(6)] : [])] : [account];
        for (const account of accounts) if (!reachesAccount(known, link === 'agents' ? 'codex' : harness, account)) fail(`${what}: ${link} of ${id} has it, and ${JSON.stringify(known)} was chosen`);
      }
      // One that did not have the skill before takes what is chosen for later ones.
      // Without any link that comes or goes nobody has lost or gained anything.
      if (had[id] && !sameAllowed(had[id]!, known) && !(unknown.has(id) && links.join() === linksOf(places[id] ?? '').join()) && choice.later && !choice.named.includes(id)) fail(`${what}: ${id} had ${JSON.stringify(had[id])} and has ${JSON.stringify(known)}, by a choice for later computers whose plan did not name it`);
      places[id] = where; had[id] = known; unknown.delete(id);
    }
  };
  /** What each bridge counted last, read before anything else can change it. */
  const counted: Record<string, { key: string; n: number; version: Counters }> = {};
  net.hooks.step = async (id: string, step: string) => {
    if (step !== 'committed') return;
    const one = await entry(place(id)) as (Entry & { keys?: Record<string, string> }) | undefined, key = one?.keys?.[id];
    if (one && key && (one.version[key] ?? 0) > (counted[id]?.key === key ? counted[id].n : 0)) counted[id] = { key, n: one.version[key], version: one.version };
  };
  /** Plan and yes. What the plan tells is what counts as named. */
  const change = async (id: string, request: Omit<SkillChangeRequest, 'name'> & { shows?: string[][] }, next: (base: Choice, plan: SkillChangeAnswer) => Choice): Promise<void> => {
    const before = counted[id], held = request.pick === undefined ? undefined : choiceIn((await entry(place(id)))!.version, id), now = held && { list: held.list, rest: held.rest, on: { ...held.on }, ...(held.later && { later: true as const }) };
    const plan: SkillChangeAnswer = await net[id].plan(request);
    if (plan.nothing) return;
    const told = [...plan.goesTo?.on.flatMap(entry => entry.for) ?? [], ...plan.sync?.unshown?.flatMap(({ names }) => names.flatMap(name => name.split(' and '))) ?? [], ...plan.sync?.unshown?.some(({ more }) => more) ? ids : []].map(place);
    if (request.pick !== undefined && !request.chosen && !request.harnesses) await net[id].pick(request.pick);
    else try { await net[id].share(undefined, request); } catch (error) {
      // Between the plan and the yes it can hear that somebody else chose the same: then nothing is left to do.
      if (error instanceof assert.AssertionError && error.actual === false && (await net[id].plan(request)).nothing) return;
      throw error;
    }
    used.choices++;
    if (counted[id] === before) return;
    // What it knew at that moment: it can have heard of another choice since somebody looked.
    const { key, n, version } = counted[id], mine = now ?? choiceIn({ ...version, [key]: n - 1 }, id);
    events.push({ ...next({ list: mine.list, rest: mine.rest, on: { ...mine.on }, ...(mine.later && { later: true }) }, plan), ...counted[id], named: ids.filter(one => told.includes(one)) });
  };
  const choiceFor = (id: string): SkillAllowed => {
    if (!random(5)) return nobody;
    const pick = (harness: string) => ['default', ...ACCOUNTS[id === 'rest' ? 'A' : id].flatMap(name => name.startsWith(`${harness}:`) ? [name.slice(harness.length + 1)] : [])].filter(() => random(2));
    return { harnesses: random(3) ? ['claude'] : 'all', accounts: { claude: random(5) ? pick('claude') : 'all', ...(random(2) && { codex: pick('codex') }) } };
  };
  const wish = (on: Record<string, SkillAllowed | null>) => Object.entries(on).map(([id, choice]) => ({ for: shown(id), choice }));
  /** One person changes something at computer `id`, knowing what that one knows. `anew`: over both sides of a question. */
  const choose = async (id: string, one: string, kind: number, anew = false, unseen?: string): Promise<string> => {
    const now = (await entry(id))!, mine = choiceIn(now.version, id), pick = anew ? { pick: 'here' } : {};
    if (choiceOfVersion(now).kind === 'lost') {
      // Without knowing what was chosen, a person says it for everybody, or not at all.
      await assert.rejects(net[one].share(undefined, { ...pick, chosen: { rest: choiceFor('rest'), on: [] } }), /Choose for every computer|do not agree on who gets/);
      const values = Object.fromEntries(ids.filter(id => onList(mine, id)).map(id => [id, choiceFor(id)])), rest = choiceFor('rest');
      await change(one, { ...pick, action: 'share', chosen: { rest, on: wish(values) } }, ({ list }) => ({ list, rest, on: values }));
      return `${one} does not know it and chooses for all`;
    }
    const others = ids.filter(other => other !== id), hides = unseen ?? (random(3) ? undefined : others[random(2)]), shows = ids.filter(id => id !== hides).map(shown), what = hides ? `, and the page does not show ${hides}` : '';
    if (hides) used.hidden++;
    const seen = ids.filter(id => id !== hides && onList(mine, id));
    if (kind < 4) {
      const target = seen[random(seen.length)], value = random(5) ? choiceFor(target) : null;
      await change(one, { ...pick, action: 'share', chosen: { on: wish({ [target]: value }) }, shows }, base => { if (value) base.on[target] = value; else if (base.later) base.on[target] = base.rest; else delete base.on[target]; return base; });
      return `${one} chooses ${JSON.stringify(value)} for ${target}${what}`;
    }
    if (kind < 7) {
      const value = choiceFor('rest');
      await change(one, { ...pick, action: 'share', chosen: { later: value, on: [] }, shows }, (base, plan) => {
        if (sameAllowed(value, base.rest)) return base;
        // Whoever followed the others until now stays as it is: that is what the plan shows.
        for (const id of plan.goesTo!.on.flatMap(entry => entry.for).map(place)) base.on[id] ??= base.rest;
        return { ...base, rest: value, later: true };
      });
      return `${one} chooses ${JSON.stringify(value)} for later${what}`;
    }
    if (kind === 7) {
      const rest = choiceFor('rest');
      await change(one, { ...pick, action: 'share', chosen: { rest, on: [] } }, base => ({ ...base, rest, later: undefined }));
      return `${one} chooses ${JSON.stringify(rest)} for all others`;
    }
    if (kind === 8) {
      used.everybody++;
      await change(one, { ...pick, action: 'share', harnesses: 'all', accounts: 'all', shows }, (base, plan) => {
        const keeps = plan.sync?.unshown?.filter(({ what }) => what === 'keeps').flatMap(({ names }) => names.flatMap(name => name.split(' and '))).map(place) ?? [];
        return { list: base.list, rest: everybody, on: Object.fromEntries(Object.entries(base.on).filter(([id]) => keeps.includes(id))) };
      });
      return `${one} chooses everybody${what}`;
    }
    const list = random(2) ? 'all' as const : [id, ...others.filter(other => met(id, other) && random(2))];
    used.list++;
    await change(one, { ...pick, action: 'share', computers: list === 'all' ? list : list.flatMap(shown), shows }, base => ({ ...base, list, on: Object.fromEntries(Object.entries(base.on).filter(([id]) => onList({ ...base, list }, id))) }));
    return `${one} shares with ${list}${what}`;
  };
  const refusal = /does not show|differ there|ha(s|ve) an ftown before|not paired|No paired computer is called|not here any more|changed since|not known|nobody there would get it|already|No harness was found|There is nothing to pick|does not share|ftown skills pick/;
  const attempt = async (run: () => Promise<string>) => { try { log.push(await run()); } catch (error) { const text = (error as Error).message; if (!refusal.test(text)) fail(`refused: ${(error as Error).stack}`); used.refused++; log.push(`refused: ${text.slice(0, 110)}`); } };

  await net.A.share('all');
  events.push({ list: 'all', rest: everybody, on: {}, named: ids, ...counted.A });
  // It can have an older ftown, too, until later.
  if (isNew && seed % 8 === 1) for (const id of shown(isNew)) net.plainChoice.add(id);
  if (isNew) for (const id of shown(isNew)) net.away.add(id);
  await net.rounds(2);
  if (isNew) { net.away.clear(); for (const id of shown(pair![0])) net.away.add(id); await net.rounds(2); log.push(`${isNew} is new, and ${pair![0]} does not know it`); }
  await check('start');
  if (isNew) await attempt(() => choose(pair![0], pair![0], 4, false, isNew));
  if (isNew && net.plainChoice.size) {
    net.away.clear(); await net.rounds(2); await check(`${isNew} has 0.30.140`);
    for (const id of shown(isNew)) await net[id].restart(async () => { net.plainChoice.delete(id); });
    updated = true; used.updated++; log.push(`${isNew} is updated`);
    await net.rounds(2); await check('after the update');
  }
  let n = 0, lostBoth = false;
  for (let step = 0; step < (isNew ? 2 : 12); step++) {
    const id = ids[random(3)], op = random(12), one = mate && id === 'B' && random(2) ? (used.mate++, 'D') : id;
    const now = await entry(id);
    // An older ftown knows no choice for each computer: nobody can make one there.
    if (op < 6 && net.old.has(id)) log.push(`${id} cannot choose with its older ftown`);
    else if (op < 6) { if (now) { if (net.away.has(id)) used.apart++; await attempt(() => choose(id, one, random(10))); } }
    else if (op === 6) { if (now) { await net[one].edit(`t${++n}`); await net[one].serve(ids.find(other => met(id, other) && other !== id), { action: 'list' }); await net[one].serve(ids.find(other => met(id, other) && other !== id), { action: 'list' }); log.push(`${one} edits`); } }
    else if (op < 10) { for (const bridge of shown(id)) net.away.has(bridge) ? net.away.delete(bridge) : net.away.add(bridge); log.push(`${id} away or back`); }
    else if (now?.reach && !mate) {
      // Somebody else has to know what is lost: else it is gone for good, and there is nobody to ask.
      const others = await Promise.all(ids.filter(other => other !== id && met(id, other)).map(async other => { const one = await entry(other); return [one?.reach, ...one?.before ?? []]; }));
      if (!others.flat().some(reach => reach && marker(reach) === marker(now.reach!))) continue;
      if (op === 10) {
        if (net.old.has(id)) { log.push(`${id} is updated`); net.old.delete(id); continue; }
        used.old++; net.old.add(id); log.push(`${id} gets an older ftown`);
      } else { net.away.add(id); log.push(`${id} loses the choice, and hears nobody`); }
      await net[id].restart(async () => { const record = JSON.parse(await readFile(file(id), 'utf8')); for (const key of ['reach', 'before', ...op === 10 || random(2) ? ['chosen'] : []]) delete record.sync.pdf[key]; await writeFile(file(id), JSON.stringify(record)); await rm(join(net[id].home, '.ftown/skill-sync'), { recursive: true, force: true }); });
      if (op === 11) await attempt(() => choose(id, id, 0));
    }
    await check(log.at(-1)!);
    if (seed % 4 === 3 && !lostBoth) for (const [a, b, c] of [['A', 'B', 'C'], ['B', 'C', 'A'], ['A', 'C', 'B']]) {
      if (lostBoth || [a, b].some(id => net.away.has(id)) || !met(a, b) || (await net[a].sync())?.states.find((one: any) => one.id === b && one.state === 'conflict' && one.reach) === undefined) continue;
      if (!(await entry(a))?.reach || !(await entry(b))?.reach || net.old.size) continue;
      for (const id of shown(c)) net.away.add(id);
      for (const id of [...shown(a), ...shown(b)]) await net[id].restart(async () => { const record = JSON.parse(await readFile(file(id), 'utf8')); for (const key of ['reach', 'before']) delete record.sync.pdf[key]; await writeFile(file(id), JSON.stringify(record)); await rm(join(net[id].home, '.ftown/skill-sync'), { recursive: true, force: true }); });
      await net.rounds(2);
      lostBoth = true; used.both++; log.push(`${a} and ${b} lose their choices, and ${c} is away`);
      await check('both lost');
      if ((await net[a].states())[b] === 'conflict') for (const [at, pick] of [[a, 'here'], [a, b], [b, 'here'], [b, a]]) await assert.rejects(net[at].plan({ action: 'share', pick }), /It is not known who gets/, log.join('\n'));
    }
    if (random(2)) { await net.rounds(1); log.push('  round'); await check('round'); }
  }
  /** Runs `act` while no bridge runs. */
  const stopped = (act: () => Promise<void>, left: string[] = ids.flatMap(shown)): Promise<void> => left.length ? net[left[0]].restart(() => stopped(act, left.slice(1))) : act();
  const everyButton = async (open: Array<{ at: string; other: string; reach?: unknown }>): Promise<void> => {
    const kept = await mkdtemp(join(tmpdir(), 'ftown-skill-net-kept-')), numbersThen = { ...counted }, copy = (from: string, to: string) => cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    t.after(() => rm(kept, { recursive: true, force: true }));
    await stopped(async () => { for (const id of ids) await copy(net[id].home, join(kept, id)); });
    // A copy of its own, as after the end of the syncing, is no loss.
    const links = async () => Object.fromEntries(await Promise.all(ids.map(async id => [id, (await settled(id)).where.replaceAll('=', '')] as const))), then = await links();
    for (const { at, other, reach } of open) {
      let works = 0;
      for (const button of ['here', other, ...reach ? ['anew'] : []]) {
        const mine = (await entry(at))!, heardOf = !(await net[at].plan({ action: 'share', pick: 'here', chosen: { rest: nobody, on: ids.map(id => ({ for: shown(id), choice: nobody })) } }).then(() => '', (error: Error) => error.message)).startsWith('No paired computer is called'), on = ids.filter(id => (id === at || met(at, id) || heardOf) && (mine.computers === 'all' || mine.computers.includes(id))).map(id => ({ for: shown(id), choice: { harnesses: ['claude'], accounts: { claude: ['default'] } } })), what = `the button ${button} for ${other} at ${at}`;
        const request: SkillChangeRequest = { action: 'share', name: 'pdf', ...button === 'anew' ? { pick: 'here', chosen: { rest: nobody, on } } : { pick: button } };
        const plan = await net[at].plan(request).catch((error: Error) => { if (!/^It is not known who gets/.test(error.message)) fail(`${what}: ${error.stack}`); }) as SkillChangeAnswer | undefined;
        used.buttons++;
        if (!plan) continue;
        works++;
        // Which of its own copies counts is another question, before this one.
        if (plan.conflict.length) continue;
        await net[at].ask({ ...request, expect: plan.digest });
        await net.rounds(3);
        used.pressed++;
        for (const [one, two] of [[at, other], [other, at]]) { const state = (await net[one].states())[two]; if (['conflict', 'different', 'here', 'sending', 'receiving'].includes(state)) fail(`${what} does not end the question: ${one} says ${state} of ${two}`); }
        const now = await links(), after = await entry(at), told = [...plan.goesTo?.on.flatMap(entry => entry.for) ?? [], ...plan.sync?.unshown?.flatMap(({ names }) => names) ?? [], ...plan.steps.length ? [at] : []].map(place);
        // Said for everybody: the plan tells what all the others get.
        const forAll = !after?.reach?.later;
        for (const id of ids) if (now[id] !== then[id] && !told.includes(id) && !forAll) fail(`${what}: the links of ${id} went from "${then[id]}" to "${now[id]}", and the plan does not name it: ${JSON.stringify([plan.goesTo, plan.sync])}`);
        await stopped(async () => { for (const id of ids) { for (const name of await readdir(net[id].home)) await rm(join(net[id].home, name), { recursive: true, force: true }); await copy(join(kept, id), net[id].home); } });
        for (const id of Object.keys(counted)) delete counted[id];
        Object.assign(counted, numbersThen);
      }
      if (!works) fail(`${at} asks about ${other}, and no button can be used`);
    }
    await net.rounds(1);
  };
  let tried = false;
  // Without the numbers of a choice a person is asked too often.
  const careful = log.some(line => /older ftown|loses? the(ir)? choices?|is updated/.test(line));
  net.away.clear(); net.old.clear();
  for (let guard = 0; guard < 12; guard++) {
    await net.rounds(3); log.push('all rounds'); await check('all rounds');
    const all = await Promise.all(ids.map(entry)), states = await Promise.all(ids.map(async id => (await net[id].sync())?.states ?? []));
    let questions = 0;
    for (const [index, list] of states.entries()) for (const one of list as any[]) {
      const [a, b] = [all[index], all[ids.indexOf(one.id)]];
      if (!a || !b || one.id === 'D' || one.state === 'same-folder') continue;
      const [mine, theirs] = [choiceIn(a.version, ids[index]), choiceIn(b.version, one.id)], knew = [covers(a.version, theirs), covers(b.version, mine)];
      const unnamed = (next: Event, now: Event, id: string) => !!next.later && !next.named.includes(id) && next.on[id] === undefined && !alike(gives(next, id), gives(now, id)) && onList(next, id);
      const missed = !same(mine, theirs) && knew[0] !== knew[1] && (knew[0] ? unnamed(mine, theirs, one.id) : unnamed(theirs, mine, ids[index])), expected = !same(mine, theirs) && ((!knew[0] && !knew[1]) || missed);
      if (missed) used.unnamed++;
      const asks = one.state === 'conflict' && !!one.reach;
      if (expected && !['conflict', 'different', 'refused'].includes(one.state)) fail(`${ids[index]} and ${one.id} have two choices made apart, and there is no question: ${JSON.stringify([one, mine, theirs])}`);
      if (asks && !expected && !careful) fail(`${ids[index]} asks about the choice of ${one.id}, and nobody chose apart: ${JSON.stringify([one, mine, theirs])}`);
      if (asks) questions++;
    }
    const open = states.flatMap((list, index) => (list as any[]).filter(({ state, id }) => state === 'conflict' && id !== 'D').map(({ id, reach }) => ({ at: ids[index], other: id as string, reach })));
    if (!open.length) {
      const holders = all.flatMap((one, index) => one ? [{ id: ids[index], one }] : []), last = holders.map(({ id, one }) => choiceIn(one.version, id));
      for (const [index, choice] of last.entries()) {
        if (choiceOfVersion(holders[index].one).kind === 'lost' && !careful) fail(`${holders[index].id} does not know the choice in the end`);
        // Two that do not meet, with nobody on the list between them, can go on apart.
        for (const [other, there] of last.entries()) if (met(holders[index].id, holders[other].id) && onList(choice, holders[other].id) && onList(there, holders[index].id) && !same(choice, there)) fail(`${holders[index].id} and ${holders[other].id} have different choices in the end`);
      }
      used.found++;
      return;
    }
    if (questions) used.asked++;
    if (!tried) { tried = true; await everyButton(open); }
    const { at, other } = open[random(open.length)];
    // What the one who answers knows of the other: with two answers at once, not that it has answered, too.
    const looked = Object.fromEntries(await Promise.all(ids.map(async id => [id, await entry(id)] as const)));
    const answer = async (at: string, other: string) => {
      const here = await entry(at), there = looked[other];
      if (!here || !there) return `${at} has nothing to answer`;
      const isLost = (one: Entry) => choiceOfVersion(one).kind === 'lost';
      if ((!random(3) && here.reach) || (isLost(here) && isLost(there))) { used.anew++; return `anew: ${await choose(at, at, random(9), true)}`; }
      const pick = random(2) ? 'here' : other, kept = choiceIn((pick === 'here' ? here : there).version, `${at} picks ${pick}`), plan: SkillChangeAnswer = await net[at].plan({ action: 'share', pick });
      // A later choice that knew of the one that was picked stays: the plan tells which one it is.
      const own = plan.goesTo, [first, second] = pick === 'here' ? [kept, choiceIn(there.version, other)] : [kept, choiceIn(here.version, at)];
      const goes = own && ids.every(id => { const got = own.on.find(entry => entry.for.includes(id))?.choice ?? own.rest; return !onList(first, id) || alike(got, gives(first, id)); }) && alike(own.rest, first.rest) ? first : own ? second : first;
      // An answer keeps every computer by its name, as the plan says.
      const named = Object.fromEntries(own?.on.flatMap(entry => entry.for.map(id => [place(id), entry.choice] as const)).filter(([id]) => ids.includes(id)) ?? []);
      await change(at, { action: 'share', pick }, () => ({ list: goes.list, rest: goes.rest, on: { ...goes.on, ...named }, ...(goes.later && { later: true }) }));
      return `${at} picks ${pick}`;
    };
    if (!random(4) && met(at, other)) {
      used.twice++;
      // Neither of them hears of the answer of the other one before its own.
      for (const id of ids.flatMap(shown)) net.away.add(id);
      await attempt(() => answer(at, 'here' === other ? at : other)); await attempt(() => answer(other, at));
      net.away.clear();
    } else await attempt(() => answer(at, other));
    await check('answer');
  }
  fail('questions without end');
});
// What is rare in eight runs is asked for only in a longer one.
test('the runs met everything they are for', { skip: count < 40 && 'too few runs to expect all' }, t => { t.diagnostic(JSON.stringify(used)); for (const [what, times] of Object.entries(used)) assert.ok(times, `never happened: ${what}`); });
