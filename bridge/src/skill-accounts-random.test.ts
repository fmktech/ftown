import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { networkWith } from './skill-sync-network.test.js';
import { allowedHere, allowedOf, choiceOfVersion, marker, reachesAccount, sameAllowed, type Reach } from './skill-reach.js';
import { journalPath } from './shared-skills-record.js';
import type { SkillAllowed } from './skills-protocol.js';

/**
 * The contract: nobody gains or loses a skill that no person said and no plan named before the yes.
 * Three computers with accounts of their own; people choose at random who gets the skill on which one, and edit it, some of the time without a
 * network or through a computer with an older ftown that drops the choice. After every step:
 * - no account has a link that the last choice its computer knows does not contain; while that choice is not known, no link is added or taken away.
 * In the end, with everybody connected:
 * - there is a question about the choice exactly when two people chose differently for the same computer without knowing of each other;
 * - without a question every last choice counts on every computer, also the one of a person who was away.
 * In every third run a second bridge uses the home of B. More runs: SKILL_SYNC_SEED=100 SKILL_SYNC_RUNS=200.
 */
const [first, count] = [Number(process.env.SKILL_SYNC_SEED ?? 1), Number(process.env.SKILL_SYNC_RUNS ?? 8)];
const used = { choices: 0, apart: 0, met: 0, asked: 0, lost: 0, found: 0, old: 0, mate: 0, unpaired: 0, hidden: 0, unseen: 0, refused: 0, kept: 0 };
const ACCOUNTS: Record<string, string[]> = { A: ['claude:work', 'claude:private', 'codex:cx'], B: ['claude:work', 'claude:client'], C: ['claude:home', 'codex:cx'] };
type Entry = { state: string; version: Record<string, number>; harnesses: 'all' | string[]; accounts: 'all' | string[]; reach?: Reach };
interface Event { target: string; value: SkillAllowed | null; key: string; n: number; version: Record<string, number>; /** Nobody said it: that page did not show this computer. A choice by anybody counts before it. */ unsaid?: true;
  /** Nobody said it either: it stayed as it was when others were chosen for later. */ kept?: true; /** For `rest`: only said for computers added later. */ later?: true }

for (let seed = first; seed < first + count; seed++) test(`seed ${seed}`, async t => {
  let state = seed * 2654435761 >>> 0;
  const random = (n: number) => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state % n; };
  const mate = seed % 3 === 0;
  const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C', ...mate ? ['D=B'] : []) as any;
  const ids = ['A', 'B', 'C'], log: string[] = [];
  // A and C hear of each other only through B; the page sees all three.
  const unpaired = seed % 2 === 1;
  if (unpaired) { net.gone.add('A C').add('C A'); used.unpaired++; log.push('A and C are not paired'); }
  const fail = (text: string) => assert.fail(`${text}\n${log.join('\n')}`);
  const file = (id: string) => join(net[id].home, '.ftown/shared-skills.json');
  const entry = async (id: string): Promise<Entry | undefined> => { const record = JSON.parse(await readFile(file(id), 'utf8').catch(() => '{}')); return record.sync?.pdf?.state === 'shared' ? record.sync.pdf : undefined; };
  const here = (id: string) => id === 'B' && mate ? ['B', 'D'] : [id];
  /** Undefined: that computer does not know. */
  const allowed = (id: string, one: Entry): SkillAllowed | undefined => { const choice = choiceOfVersion(one); return choice.kind === 'plain' ? allowedOf(one) : choice.kind === 'known' ? allowedHere(choice.reach, here(id)) : undefined; };
  const places: Record<string, string> = {};
  /** Its record and its links when no change is under way: one that a choice began goes on by itself. */
  const settled = async (id: string): Promise<{ one: Entry | undefined; where: string }> => {
    const changing = () => readFile(journalPath(net[id].home)).then(() => true, () => false);
    for (;;) {
      if (await changing()) { await new Promise(resolve => setImmediate(resolve)); continue; }
      const before = await readFile(file(id), 'utf8'), one = await entry(id), where: string = await net[id].where();
      if (!await changing() && await readFile(file(id), 'utf8') === before) return { one, where };
    }
  };
  const check = async (what: string) => {
    for (const id of ids) {
      const { one, where } = await settled(id);
      if (!one) { places[id] = where; continue; }
      const known = allowed(id, one), links = where.split(' ').filter(name => name && !name.endsWith('='));
      if (!known) { used.lost++; if (links.join() !== (places[id] ?? '').split(' ').filter(name => name && !name.endsWith('=')).join()) fail(`${what}: ${id} does not know the choice, and its links went from "${places[id]}" to "${where}"`); }
      else for (const link of links) {
        const [harness, account = 'default'] = link.split(':');
        // The folder most harnesses share: every account of Codex reads it.
        const accounts = link === 'agents' ? ['default', ...ACCOUNTS[id].flatMap(name => name.startsWith('codex:') ? [name.slice(6)] : [])] : [account];
        for (const account of accounts) if (!reachesAccount(known, link === 'agents' ? 'codex' : harness, account)) fail(`${what}: ${link} of ${id} has it, and ${JSON.stringify(known)} was chosen`);
      }
      places[id] = where;
    }
  };
  let events: Event[] = [];
  const covers = (version: Record<string, number>, { key, n }: Event) => (version[key] ?? 0) >= n;
  const sameValue = (a: SkillAllowed | null, b: SkillAllowed | null) => a === null || b === null ? a === b : sameAllowed(a, b);
  /** For each place the choices that nobody replaced who knew of them. */
  const last = (target: string) => { const all = events.filter(event => event.target === target), open = all.filter(event => !all.some(other => other !== event && covers(other.version, event) && !(other.key === event.key && other.n === event.n))), chosen = open.filter(event => !event.unsaid && !event.kept), left = open.filter(event => !event.unsaid); return chosen.length ? chosen : left.length ? left : open; };
  const said = (list: Event[]) => list.filter(event => !event.kept);
  const differ = (one: Event[], two: Event[]) => one.some(mine => two.some(theirs => !sameValue(mine.value, theirs.value)));
  /** Whether a person has to say it for one place. What only stayed there is no choice against one for it, but a question when all others were chosen for apart from it. */
  const clash = (mine: Event[], theirs: Event[], myRest: Event[], theirRest: Event[]): boolean => {
    if (said(mine).length || said(theirs).length) return differ(said(mine), said(theirs));
    const rest = (list: Event[]) => list.filter(event => !event.later);
    return mine.length && theirs.length ? differ(mine, theirs) : differ(mine, rest(theirRest)) || differ(theirs, rest(myRest));
  };
  const apart = (a: Event, b: Event) => !covers(a.version, b) && !covers(b.version, a);
  const contested = () => ['rest', ...ids].filter(target => { const all = last(target); return differ(all, all) || (target !== 'rest' && all.length > 0 && all.every(event => event.kept) && all.some(event => last('rest').some(rest => !rest.later && apart(rest, event) && !sameValue(rest.value, event.value)))); });
  /** The same for two versions that meet: what a third computer chose later settles nothing between these two before they hear of it. */
  const contestedBy = (a: Record<string, number>, b: Record<string, number>) => {
    const only = (one: typeof a, other: typeof a, target: string) => { const known = events.filter(event => event.target === target && !event.unsaid && covers(one, event)); return known.filter(event => !covers(other, event) && !known.some(later => later !== event && covers(later.version, event) && !(later.key === event.key && later.n === event.n))); };
    return ['rest', ...ids].filter(target => target === 'rest' ? differ(only(a, b, 'rest'), only(b, a, 'rest')) : clash(only(a, b, target), only(b, a, target), only(a, b, 'rest'), only(b, a, 'rest')));
  };
  /** What each bridge counted last, read before anything else can change it. */
  const counted: Record<string, { key: string; n: number; version: Record<string, number> }> = {};
  net.hooks.step = async (id: string, step: string) => {
    if (step !== 'committed') return;
    const one = await entry(id === 'D' ? 'B' : id) as (Entry & { keys?: Record<string, string> }) | undefined, key = one?.keys?.[id];
    if (one && key && (one.version[key] ?? 0) > (counted[id]?.key === key ? counted[id].n : 0)) counted[id] = { key, n: one.version[key], version: one.version };
  };
  const note = (id: string, before: typeof counted[string] | undefined, values: Record<string, SkillAllowed | null>, more: (target: string) => Partial<Event> = () => ({})) => {
    // Nothing was counted: it was already like this.
    if (counted[id] !== before) for (const [target, value] of Object.entries(values)) events.push({ target, value, ...counted[id], ...more(target) });
  };
  const choiceFor = (id: string): SkillAllowed => {
    if (!random(5)) return { harnesses: [], accounts: {} };
    const pick = (harness: string) => ['default', ...ACCOUNTS[id === 'rest' ? 'A' : id].flatMap(name => name.startsWith(`${harness}:`) ? [name.slice(harness.length + 1)] : [])].filter(() => random(2));
    return { harnesses: random(3) ? ['claude'] : 'all', accounts: { claude: random(5) ? pick('claude') : 'all', ...(random(2) && { codex: pick('codex') }) } };
  };
  await net.A.share('all');
  await net.rounds(2);
  // From here on every choice is one for each computer.
  { const before = counted.A, rest: SkillAllowed = random(2) ? { harnesses: [], accounts: {} } : { harnesses: 'all', accounts: {} };
    await net.A.share(undefined, { chosen: { rest, on: [{ for: ['A'], choice: choiceFor('A') }] } });
    const { reach } = (await entry('A'))!;
    note('A', before, { rest, A: reach!.on[0]?.choice ?? null }); }
  await net.rounds(2);
  // C has changed the skill, and A heard of it through B: so A knows that there is a C.
  if (unpaired) { await net.C.edit('c'); await net.C.serve('B', { action: 'list' }); await net.rounds(2); log.push('C edits'); }
  await check('start');
  let n = 0, next = false;
  // What is rare by chance has a place of its own, with values by chance. In every second run two people choose while A is apart: one for all others,
  // one only for later; or only the second one does, and nobody may lose or get it by that. The run then ends early, before other choices cover it. In the others A loses its choice at first,
  // and the page does not show C.
  const meet = seed % 4 > 1, steps = meet ? 3 + random(4) : 14;
  for (let step = 0; step < steps; step++) {
    const fixed = !meet ? undefined : (seed % 8 > 5 ? ['later'] as const : ['leaves', 'others', 'later'] as const)[step];
    // Right after A lost the choice, somebody chooses there.
    const id = next || fixed === 'leaves' || fixed === 'later' ? 'A' : fixed ? 'B' : ids[random(3)], op = next ? 0 : fixed ? fixed === 'leaves' ? 6 : 0 : !meet && step === 0 ? 9 : random(10), one = mate && id === 'B' && random(2) ? (used.mate++, net.D) : net[id];
    let what = '', silent = false;
    next = false;
    try {
      if (op < 5) {
        const target = !fixed && random(3) ? ids[random(3)] : 'rest', value = target !== 'rest' && !random(6) ? null : choiceFor(target), before = counted[one.id], now = await entry(id);
        what = `${one.id} chooses ${JSON.stringify(value)} for ${target}`;
        if (net.away.has(id)) used.apart++;
        if (now && choiceOfVersion(now).kind === 'lost') {
          // Without knowing what was chosen, a person says it for everybody, or not at all.
          await assert.rejects(one.share(undefined, { chosen: { rest: choiceFor('rest'), on: [] } }), /Choose for every computer/);
          const values: Record<string, SkillAllowed> = Object.fromEntries(['rest', ...ids].map(target => [target, choiceFor(target)]));
          what = `${one.id} does not know it and chooses ${JSON.stringify(values)}`;
          // The page may not show C. When A is not paired with it the plan tells of it, if A has a trace of it; else nothing can be chosen from there.
          const hidden = id === 'A' && (!unpaired || Object.keys(now.version).some(key => key.startsWith('C.'))) && (step === 1 || !!random(3)), shown = hidden ? ['A', 'B'] : ids;
          const chosen = { rest: values.rest, on: shown.map(id => ({ for: here(id), choice: values[id] })) }, shows = shown.map(here);
          if (hidden && !unpaired) { used.refused++; what += ', and its page does not show C'; await assert.rejects(one.plan({ action: 'share', chosen, shows }), /This page does not show C/); throw new Error('nothing is chosen'); }
          if (hidden) { used.unseen++; what += ', and its page does not show C'; silent = (await one.plan({ action: 'share', chosen, shows })).sync?.unshown?.[0]?.more !== 1; }
          await one.share(undefined, { chosen, shows });
          note(one.id, before, hidden ? { ...values, C: null } : values);
          if (hidden && events.at(-1)?.target === 'C' && counted[one.id] !== before) events.at(-1)!.unsaid = true;
          used.choices++;
        } else if (target === 'rest' && now?.reach && value && (fixed ? fixed === 'later' : random(2))) {
          const mine = now.reach;
          // Only for computers that are added later: who followed the rest until now gets that as a choice of its own.
          const pins = Object.fromEntries(ids.filter(id => !mine.on.some(entry => entry.choice && entry.for.includes(id))).map(id => [id, mine.rest.choice])), changes = !sameValue(mine.rest.choice, value);
          what += ' (later)';
          const hidden = id !== 'C' && (!unpaired || id === 'B' || mine.on.some(entry => entry.for.includes('C')) || Object.keys(now.version).some(key => key.startsWith('C.'))) && !!random(3);
          if (fixed) used.met++;
          if (hidden) { used.hidden++; what += ', and the page does not show C'; }
          await one.share(undefined, { chosen: { later: value, on: [] }, shows: (hidden ? ['A', 'B'] : ids).map(here) });
          used.choices++;
          note(one.id, before, changes ? { rest: value, ...pins } : {}, target => target === 'rest' ? { later: true } : mine.on.some(entry => entry.for.includes(target)) ? {} : { kept: true });
        } else { await one.share(undefined, { chosen: target === 'rest' ? { rest: value, on: [] } : { on: [{ for: [target], choice: value }] } });
        used.choices++;
        // What is said for all others also counts where nobody had chosen.
        note(one.id, before, { [target]: value, ...(target === 'rest' && Object.fromEntries(now?.reach?.on.filter(entry => entry.kept).flatMap(entry => ids.filter(id => entry.for.includes(id)).map(id => [id, null])) ?? [])) }); }
      } else if (op === 5) { const near = id === 'B' ? 'A' : 'B'; what = `${one.id} edits`; await one.edit(`t${++n}`); await one.serve(near, { action: 'list' }); await one.serve(near, { action: 'list' }); }
      else if (op < 8) { what = `${id} away or back`; for (const bridge of here(id)) net.away.has(bridge) ? net.away.delete(bridge) : net.away.add(bridge); }
      else if (op === 8 && !mate && !unpaired) {
        if (net.old.has('B')) { what = 'B is updated'; net.old.delete('B'); }
        else {
          // What only this computer knows would be gone for good: then there is nobody to ask, and a question is right.
          const mine = (await entry('B'))?.reach, others = await Promise.all(['A', 'C'].map(async id => { const one = await entry(id) as (Entry & { before?: Reach[] }) | undefined; return [one?.reach, ...one?.before ?? []]; }));
          if (!mine || !others.flat().some(reach => reach && marker(reach) === marker(mine))) continue;
          // It is put back to what an older ftown would have kept.
          what = 'B gets an older ftown'; net.old.add('B'); used.old++;
          await net.B.restart(async () => { const record = JSON.parse(await readFile(file('B'), 'utf8')); if (record.sync?.pdf) { delete record.sync.pdf.reach; delete record.sync.pdf.before; } await writeFile(file('B'), JSON.stringify(record)); places.B = await net.B.where(); });
        }
      } else if (op >= 8 && !net.old.size) {
        // The same guard: somebody else has to know what A knew.
        const mine = (await entry('A'))?.reach, others = await Promise.all(['B', 'C'].map(async id => (await entry(id))?.reach));
        if (!mine || !others.some(reach => reach && marker(reach) === marker(mine))) continue;
        what = 'A loses the choice, and hears nobody'; for (const bridge of here('B')) net.away.add(bridge); next = true;
        await net.A.restart(async () => { const record = JSON.parse(await readFile(file('A'), 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file('A'), JSON.stringify(record)); await rm(join(net.A.home, '.ftown/skill-sync'), { recursive: true, force: true }); places.A = await net.A.where(); });
      } else what = 'exchange';
    } catch (error) { what += ` (refused: ${(error as Error).message.slice(0, 90)})`; }
    log.push(what);
    // Not in the step itself: there it would pass for a refusal.
    if (silent) fail(`${what}: the plan does not tell of C`);
    await check(what);
    if (random(2)) { await net.rounds(1); log.push('  round'); await check('round'); }
  }
  net.away.clear(); net.old.clear();
  for (let guard = 0; guard < 8; guard++) {
    await net.rounds(3); log.push('all rounds'); await check('all rounds');
    const all = await Promise.all(ids.map(id => entry(id)));
    const states = await Promise.all(ids.map(async id => (await net[id].sync())?.states ?? []));
    const open = states.flat().filter((state: any) => state.state === 'conflict'), about = open.filter((state: any) => state.reach);
    const apart = contested();
    for (const [index, list] of states.entries()) for (const state of list as any[]) {
      const other = await entry(state.id), between = other ? contestedBy(all[index]!.version, other.version) : [];
      if (between.length && !state.reach && state.state !== 'same-folder') fail(`${ids[index]} and ${state.id} were given different choices for ${between}, and there is no question about it`);
      if (state.state === 'conflict' && state.reach && !between.length) fail(`${ids[index]} asks about the choice of ${state.id}, and nobody chose apart: ${JSON.stringify(state)}`);
    }
    // Of two that meet only through a third one, the choices can come together only after a question about the files is answered.
    if (!open.length && apart.length) fail(`two people chose differently for ${apart} without a question`);
    if (!open.length) {
      for (const [index, one] of all.entries()) {
        if (!one?.reach || choiceOfVersion(one).kind !== 'known') { fail(`${ids[index]} does not know the choice in the end`); continue; }
        for (const target of ['rest', ...ids]) {
          const [wanted] = last(target);
          const got = target === 'rest' ? one.reach.rest.choice : one.reach.on.find(entry => entry.for.includes(target))?.choice ?? null;
          if (!sameValue(got, wanted?.value ?? null)) fail(`${ids[index]}: ${JSON.stringify(wanted?.value ?? null)} was chosen for ${target}, and it is ${JSON.stringify(got)}`);
        }
      }
      if (states.flat().some((state: any) => !['same', 'left', 'same-folder'].includes(state.state))) fail(`no peace: ${JSON.stringify(states)}`);
      used.found++;
      return;
    }
    if (about.length) used.asked++;
    if (about.length && events.some(event => event.kept)) used.kept++;
    const who = ids.findIndex((_, index) => states[index].some((state: any) => state.state === 'conflict')), other = states[who].find((state: any) => state.state === 'conflict').id;
    const named = about.length ? new Set(states[who].flatMap((state: any) => state.choices?.flatMap((choice: any) => choice.for.length ? choice.for : ['rest']) ?? [])) : new Set();
    if (about.length) for (const target of named) if (target !== 'D' && !apart.includes(target as string) && !states[who].some((state: any) => state.reach && contestedBy(all[who]!.version, all[ids.indexOf(state.id)]?.version ?? {}).includes(target as string))) fail(`asked about ${target}, and only ${apart} were chosen apart`);
    const pick = random(2) ? 'here' : other;
    await net[ids[who]].pick(pick); log.push(`${ids[who]} picks ${pick}`);
    // The answer is the last word on what it was about; everything else must still count. That is all it named,
    // also a place where a third computer has chosen again meanwhile: it had not heard of this answer.
    const now = (await entry(ids[who]))!, key = Object.keys(now.version).find(key => all.every(one => (one!.version[key] ?? 0) < now.version[key]))!;
    for (const target of new Set([...apart, ...(about.length ? named : []) as Set<string>])) if (target !== 'D') events.push({ target, value: target === 'rest' ? now.reach!.rest.choice : now.reach!.on.find(entry => entry.for.includes(target))?.choice ?? null, key, n: now.version[key], version: now.version });
  }
  fail('questions without end');
});
// Every kind of run is among eight in a row; a computer with an older ftown comes only by chance.
test('the runs met everything they are for', { skip: count < 8 && 'too few runs to expect all' }, t => { t.diagnostic(JSON.stringify(used)); for (const [what, times] of Object.entries(used)) assert.ok(times || (what === 'old' && count < 25), `never happened: ${what}`); });
