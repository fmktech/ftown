import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { network, skill } from './skill-sync-network.test.js';
import type { SkillBackupsAnswer, SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

/**
 * Three computers used at random, some of the time without a network. After every step:
 * - a text is only replaced by one that was made from it, and only removed by someone who knew it;
 * - a computer that was taken out has the skill again only after a user chose it;
 * - a skill a user has just shared stays until a user ends it;
 * - whoever answers a question with keeping a version has it afterwards, and naming a folder to keep never plans a removal.
 * A backup of ftown's folder is put back at any step, whoever is away then and whatever the others did since: what was written after the backup is
 * never replaced by work on the old copy without an answer, nor the other way round. In every third run a second bridge uses the home of A.
 * An earlier version is used again or a removed skill brought back.
 * A copy that is not shared is deleted now and then and put back: no other computer loses anything by it, and it does not come back by itself.
 * The same text can come twice that way, so what a computer has is followed by name: `one` is the first, `one#3` the one brought back third.
 * More runs: SKILL_SYNC_SEED=100 SKILL_SYNC_RUNS=200.
 */
const [first, count] = [Number(process.env.SKILL_SYNC_SEED ?? 1), Number(process.env.SKILL_SYNC_RUNS ?? 6)];
/** How often the runs did it: a run that never does proves nothing. */ const used = { earlier: 0, back: 0, deleted: 0, returned: 0, restored: 0, mate: 0 };
for (let seed = first; seed < first + count; seed++) test(`seed ${seed}`, async t => {
  let state = seed * 2654435761 >>> 0;
  const random = (n: number) => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state % n; };
  const mate = seed % 3 === 0; // Another bridge on the home of A.
  const net = await network(t, 'A', 'B', 'C', ...mate ? ['D=A'] : []) as any;
  const ids = ['A', 'B', 'C'], log: string[] = [], after = new Map<string, Set<string>>([['one', new Set()]]);
  const last: Record<string, string | null> = { A: 'one', B: null, C: null };
  /** What the text on a computer can be; exact where it was made. */ const names: Record<string, Set<string>> = { A: new Set(['one']), B: new Set(), C: new Set() };
  /** What it had last, also when nothing is there now. */ const knew: Record<string, Set<string>> = { ...names };
  const textOf = (name: string) => name.split('#')[0];
  const called = (text: string) => [...after.keys()].filter(name => textOf(name) === text);
  const olderThan = (all: Iterable<string>) => { const list = [...all]; return new Set([...list, ...list.flatMap(name => [...after.get(name)!])]); };
  const holds = (id: string, text: string | null, exact?: string[]) => {
    if (text === null) names[id] = new Set();
    // The same text may have been brought back elsewhere meanwhile, and have come here.
    else if (exact) names[id] = new Set(exact);
    else names[id] = new Set(last[id] === text ? [...names[id], ...called(text).filter(name => name.includes('#'))] : called(text).filter(name => last[id] === null || [...names[id]].some(old => after.get(name)!.has(old))));
    if (text !== null && !names[id].size) names[id] = new Set(called(text));
    if (names[id].size) knew[id] = names[id];
    last[id] = text;
  };
  /** Taken out by a user, and not chosen by one since. */ const out = new Set<string>();
  /** Shared by its user, with no end by anyone since. */ const fresh = new Set<string>();
  /** Texts that were known where the skill was removed. */ const gone = new Set<string>();
  /** Deleted by its user while no other computer offered it, and shared by nobody since. */ const deleted = new Set<string>();
  /** Lost its record and has not left since: a new computer for the others, so it gets what is shared with all. */ const unknown = new Set<string>();
  /** The text its sharing ended with. */ const endedWith: Record<string, string | null> = {};
  /**
   * A copy that no other computer has any more is shared with them again as it is: its files are those of the version with this text that ended here, and what was made
   * from that one goes on. Chosen from the backups and shared in one step it is a new choice, and keeps its own name only.
   */
  const sharedAgain = (id: string) => { if (endedWith[id] !== last[id]) return; names[id] = new Set([...names[id], ...called(last[id]!).filter(name => [...names[id]].some(mine => after.get(mine)!.has(name)))]); knew[id] = names[id]; };
  const synced: Record<string, boolean> = { A: false, B: false, C: false };
  /** A copy of ~/.ftown, made while the skill was shared. */ const saved: Record<string, { restore: () => Promise<void>; text: string; names: string[]; /** Edits until it is put back. */ left: number }> = {};
  /** With whom it shared when it left: sharing again goes on from there, so whoever is not chosen then is off the list. */ const before: Record<string, 'all' | string[]> = {};
  /**
   * Who shared with all, and who has not heard of it yet. A computer that takes another one out without knowing that somebody
   * chose it takes back only what it knew: the two choices were made apart, and being chosen counts.
   */
  const unheard: Record<string, Set<string>> = { A: new Set(), B: new Set(), C: new Set() };
  const chosenByAll = (id: string) => { out.clear(); unheard[id] = new Set(ids.filter(other => other !== id)); };
  const rounds = async (count: number) => {
    const here = ids.filter(id => !net.away.has(id));
    // Without its record a computer cannot say which text was made from which. With a copy that equals the one of another computer it joins that one, and what was made from it goes on.
    for (const id of here) if (unknown.has(id) && last[id] !== null) for (const other of here) if (other !== id && synced[other] && last[other] === last[id]) { names[id] = new Set([...names[id], ...names[other]]); knew[id] = names[id]; }
    await net.rounds(count);
    for (const by of ids) if (here.some(id => id === by || !unheard[by].has(id))) for (const id of here) unheard[by].delete(id);
  };
  const say = (text: string) => log.push(text);
  let n = 0, /** Something was just removed: often it is brought back next, by anyone. */ back = false;
  const check = async (what: string, by?: string) => {
    // Sharing and the like begin an exchange that goes on after the answer.
    await net.idle();
    for (const id of ids) {
      const now = await net[id].has();
      const before = last[id];
      if (now !== before && id !== by && before !== null && now !== null && !called(now).some(name => [...names[id]].some(old => after.get(name)!.has(old)))) assert.fail(`${what}: ${id} lost ${before} to ${now}\n${log.join('\n')}`);
      if (now === null && before !== null && id !== by && ![...names[id]].some(name => gone.has(name))) assert.fail(`${what}: ${before} was removed from ${id}\n${log.join('\n')}`);
      if (now !== null && before === null && id !== by && deleted.has(id)) assert.fail(`${what}: ${id} had deleted it and has it again\n${log.join('\n')}`);
      holds(id, now);
      const has = await net[id].shared() !== null;
      if (!has && synced[id]) endedWith[id] = now ?? before;
      if (has && !synced[id] && id !== by && out.has(id)) assert.fail(`${what}: ${id} was taken out and has it again\n${log.join('\n')}`);
      if (!has && synced[id] && id !== by && fresh.has(id)) assert.fail(`${what}: what ${id} had just shared is gone\n${log.join('\n')}`);
      synced[id] = has;
    }
  };
  await net.A.share('all'); say('A shares with all');
  synced.A = true; fresh.add('A');
  await rounds(1); await check('first share');
  /** Goes on working on an old copy. */ const redo = { id: 'A', left: 0 };
  /** Has deleted its own copy and not put it back. */ let emptied: string | undefined;
  for (let step = 0; step < 14; step++) {
    let id = ids[random(3)], op = back && random(2) ? 12 : random(17);
    // Few computers have a copy of their own: take one that has, and put it back there, sometimes at once and sometimes later.
    if (op === 14 || op === 16) for (const x of ids) if (last[x] !== null && await net[x].shared() === null) { id = x; op = 14; break; }
    if (emptied && random(2)) { id = emptied; op = 15; }
    // In every second run, as it goes in life: a backup, more edits, the backup is put back, and work goes on there while somebody is away.
    if (seed % 2) {
      const due = ids.find(x => saved[x]);
      if (due) { if (random(4)) { id = due; op = saved[due].left-- > 0 ? 0 : 11; } }
      else if (redo.left > 0) { if (random(4)) { redo.left--; id = redo.id; op = 0; } }
      else if (!random(3)) op = 11;
    }
    // Of the two bridges on that home either one can be used, and either one can be away.
    const one = mate && id === 'A' && random(2) ? (used.mate++, net.D) : net[id];
    back = false;
    let what = '', edited = false;
    try {
      if (op < 4) { const has = await one.has(); if (has === null) continue; const text = `t${++n}`; what = `${id} edits ${has} -> ${text}`; await one.edit(text); after.set(text, olderThan(names[id])); holds(id, text, [text]); /* Without a network it is counted all the same, after two looks. */ if (net.away.has(one.id) && random(4)) { const other = ids.find(x => x !== id)!; for (let look = 0; look < 2; look++) await one.serve(other, { action: 'list' }); } else if (random(2)) { await one.now().catch(() => {}); edited = true; } }
      else if (op === 4) { const others = ids.filter(o => o !== id && random(2)); /* Both bridges of a home, or none of them. */ if (mate && others.length && (id === 'A' || others.includes('A'))) others.push(one === net.D ? 'A' : 'D', ...id === 'A' ? [] : ['A']); const to = others.length ? [...new Set(others)] : 'here'; what = `${id} shares with ${to}`; const was = await one.shared() !== null, list = await one.list(); /* While a question is open, its list is only that of its own sharing: the other one may want the same computer. */ const open = Object.values(await one.states()).some(state => ['conflict', 'different', 'here'].includes(state as string)); await one.share(to); for (const o of ids) if (o === id || to.includes(o)) out.delete(o); else if (list === 'all' || list.includes(o)) { if (!open && !ids.some(by => unheard[by].has(id))) out.add(o); fresh.delete(o); } else if (!list.length && (before[id] === 'all' || before[id]?.includes(o))) fresh.delete(o); unheard[id].clear(); if (!was) fresh.add(id); if (to !== 'here' && !list.length) sharedAgain(id); }
      else if (op === 5) { what = `${id} shares with all`; const was = await one.shared() !== null; const list = await one.list(); await one.share('all'); chosenByAll(id); if (!was) fresh.add(id); if (!list.length) sharedAgain(id); }
      else if (op === 6) { what = `${id} leaves`; const list = await one.list(); await one.end('unshare'); unheard[id].clear(); before[id] = list; fresh.delete(id); /* Else it ended only the links here, and a sharing of others still finds it. */ if (list.length) unknown.delete(id); }
      else if (op === 7) { what = `${id} ends everywhere`; const action = random(2) ? 'unshare' : 'remove'; what = `${id} ends everywhere (${action})`; const has = await one.has(); await one.end(action, true); unheard[id].clear(); fresh.clear(); if (action === 'remove' && has !== null) { for (const name of olderThan(names[id])) gone.add(name); back = true; } }
      else if (op === 8) { what = `${one.id} away or back`; net.away.has(one.id) ? net.away.delete(one.id) : net.away.add(one.id); }
      else if (op === 9) { what = `${id} changes harnesses`; await one.share(undefined, { harnesses: random(2) ? ['claude'] : 'all' } as Partial<SkillChangeRequest>); }
      else if (op === 10 && random(2)) { what = `${id} loses its record`; const both = async () => { await rm(join(one.home, '.ftown/shared-skills.json'), { force: true }); }; await one.restart(both); if (mate && id === 'A') await (one === net.D ? net.A : net.D).restart(both); unheard[id].clear(); fresh.delete(id); out.delete(id); unknown.add(id); }
      else if (op === 11 && !saved[id] && await one.shared() !== null) { what = `${id} makes a backup`; saved[id] = { restore: await one.backup(), text: (await one.shared())!, names: [...names[id]], left: 1 + random(3) }; }
      else if (op === 11 && saved[id] && await one.shared() !== null) {
        what = `${id} is restored to ${saved[id].text}`;
        await saved[id].restore(); used.restored++;
        holds(id, await one.has(), saved[id].names);
        // Its old list is back as well.
        delete saved[id]; unheard[id].clear(); fresh.delete(id); out.clear(); redo.id = id; redo.left = 1 + random(4);
        if (random(2)) { const far = random(3) ? one.id : ids.filter(x => x !== id)[random(2)]; net.away.add(far); what += `, ${far} is away`; }
        say(what); await check(what, id); if (random(2)) { await rounds(1); say('  round'); await check('round'); }
        continue;
      }
      else if (op === 14 && last[id] !== null && await one.shared() === null) {
        what = `${id} deletes its own ${last[id]}`;
        const offers = (await Promise.all(ids.filter(x => x !== id).map(x => net[x].states()))).some(states => ![undefined, 'left'].includes(states[id]));
        const offered = net.away.size > 0 || unknown.has(id) || offers;
        // One took it off the list of its own sharing, and another one wants it to have a version made apart from that: without a copy here nothing is left to ask.
        if (offers) out.delete(id);
        await one.end('remove'); emptied = id; used.deleted++;
        if (await one.has() !== null) assert.fail(`${what}: it is still there`);
        if (!offered) deleted.add(id);
      }
      else if (op === 15) {
        const { versions } = await one.ask({ action: 'backups', name: 'pdf' }) as SkillBackupsAnswer, own = versions.filter(version => version.places);
        if (!own.length) continue;
        const { id: backup, path } = own[random(own.length)], text = (await readFile(join(one.home, path.slice(2), 'SKILL.md'), 'utf8')).replace(/^---[^]*---\n/, '').trim();
        what = `${id} puts back its own ${text}`;
        await one.share(undefined, { backup, back: true });
        if (await one.has() !== text || await one.shared() !== null) assert.fail(`${what}: it has ${await one.has()}`);
        // Unchanged it is the version it was, and what others made from it goes on. After a removal by a user it is a new choice.
        const same = [...knew[id]].filter(name => textOf(name) === text && !gone.has(name)), name = `${text}#${++n}`;
        if (!same.length) after.set(name, new Set([...olderThan(knew[id]), ...gone]));
        holds(id, text, same.length ? same : [name]); deleted.delete(id); emptied = undefined; used.returned++;
      }
      else if (op >= 12) {
        const { versions } = await one.ask({ action: 'backups', name: 'pdf' }) as SkillBackupsAnswer;
        if (!versions.length) continue;
        const { id: backup, path } = versions[random(versions.length)], had = await one.has(), was = await one.shared() !== null, list = await one.list();
        const text = (await readFile(join(one.home, path.slice(2), 'SKILL.md'), 'utf8')).replace(/^---[^]*---\n/, '').trim();
        const all = random(2) === 1;
        what = `${id} ${had === null ? 'brings back' : `replaces ${had} by`} the earlier ${text}, ${all ? 'shares it with all' : 'for whom it was'}`;
        await one.share(all ? 'all' : undefined, { backup });
        // Whoever brings it back knows what it had, and what was removed on purpose.
        const same = had === text ? [...names[id]] : [], name = `${text}#${++n}`;
        // The version it has is no edit: what was made from it goes on.
        if (!same.length) after.set(name, had === null ? new Set([...olderThan(knew[id]), ...gone]) : olderThan(names[id]));
        holds(id, await one.has(), same.length ? same : [name]);
        if (all) { chosenByAll(id); if (!was) fresh.add(id); if (had === text && !list.length) sharedAgain(id); } else out.delete(id);
        used[had === null ? 'back' : 'earlier']++;
      }
      else { what = `exchange`; }
    } catch (error) { what += ` (refused: ${(error as Error).message.slice(0, 70)})`; }
    say(what);
    // The edit was one step and the exchange after it another one: it can cost the text that was just written, too.
    if (edited) await check(`${what}, exchanged at once`);
    if (/shares|brings|replaces|picks|loses|restored|harnesses/.test(what)) deleted.clear();
    // What a user does on one computer may change that one.
    await check(what, id);
    // Sharing, ending and deleting begin an exchange by themselves; wait for its end, or the next step works on what arrives meanwhile.
    if (random(3) || /shares|ends|leaves|harnesses|earlier|deletes/.test(what)) { await rounds(1); say('  round'); await check('round'); }
  }
  net.away.clear();
  await rounds(3); await check('last rounds'); say('all rounds');
  // Every open question answered, one after the other, must end in peace.
  for (let guard = 0; guard < 12; guard++) {
    let asked = false;
    for (const id of ids) {
      const states = await net[id].states();
      const other = Object.keys(states).find(key => ['conflict', 'here'].includes(states[key]));
      if (!other) continue;
      asked = true;
      const pick = random(2) ? 'here' : other;
      fresh.clear(); out.clear();
      // Keeping a version shares it with those on its list, also with one that had deleted its copy.
      deleted.clear();
      // With a folder named, keeping is a share of that folder; it never confirms a removal.
      await net[id].write('mine/pdf/SKILL.md', skill('a folder of its own'));
      const named = await net[id].plan({ action: 'share', pick: 'here', from: join(net[id].home, 'mine/pdf') });
      if (named.action !== 'share') assert.fail(`${id} would ${named.action} with a folder named\n${log.join('\n')}`);
      const had = await net[id].has(), theirs = pick === 'here' ? null : await net[pick].has();
      let done: SkillChangeAnswer | undefined;
      try { done = await net[id].pick(pick) as SkillChangeAnswer; say(`${id} picks ${pick} (${done.action})`); }
      catch (error) { say(`${id} picks ${pick}: ${(error as Error).message}`); }
      // What the user chose may replace all the others, here and there.
      const kept = await net[id].has();
      // Keeping keeps: the one here when it is there, or else the one of the other computer.
      if (done && pick === 'here' && had !== null && (done.action !== 'share' || kept !== had)) assert.fail(`${id} kept ${had}, but did ${done.action} and has ${kept}\n${log.join('\n')}`);
      if (done?.action === 'share' && pick !== 'here' && kept !== theirs) assert.fail(`${id} took ${theirs} of ${pick}, but has ${kept}\n${log.join('\n')}`);
      const others = ids.flatMap(x => [...names[x]]);
      if (kept === null) for (const name of others) gone.add(name);
      if (kept !== null) {
        // The same text on both sides is one version from now on.
        const mine = called(kept);
        for (const name of mine) for (const older of olderThan(others)) if (!mine.includes(older)) after.get(name)!.add(older);
      }
      holds(id, kept, kept === null ? undefined : called(kept));
      await rounds(2); await check('after a pick');
      break;
    }
    if (!asked) {
      const viewed = await Promise.all(ids.map(id => net[id].states()));
      const views = [...viewed, ...mate ? [await net.D.states()] : []].map(Object.values) as string[][];
      const open = views.flat().filter((x: any) => !['same', 'left', 'same-folder'].includes(x));
      const texts = await Promise.all(ids.map(id => net[id].shared()));
      const lists = await Promise.all(ids.map(id => net[id].list()));
      // Those that do not sync with each other may differ.
      const apart = ids.some((id, index) => ids.some((other, at) => at > index && viewed[index][other] === 'same' && texts[index] !== null && texts[at] !== null && lists[index].length && lists[at].length && texts[index] !== texts[at]));
      if (open.length || apart) assert.fail(`no peace: ${JSON.stringify(views)} ${JSON.stringify(texts)}\n${log.join('\n')}`);
      return;
    }
  }
  assert.fail(`questions without end\n${log.join('\n')}`);
});
test('the runs did use earlier versions and bring back removed skills', { skip: count < 25 && 'too few runs to expect both' }, t => { t.diagnostic(JSON.stringify(used)); assert.ok(Object.values(used).every(Boolean), JSON.stringify(used)); });
