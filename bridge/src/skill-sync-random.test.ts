import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { network } from './skill-sync-network.test.js';
import type { SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

/**
 * Three computers used at random, some of the time without a network. After every step:
 * - a text is only replaced by one that was made from it, and only removed by someone who knew it;
 * - a computer that was taken out has the skill again only after a user chose it;
 * - a skill a user has just shared stays until a user ends it;
 * - whoever answers a question with keeping a version has it afterwards.
 * A backup of ftown's folder is put back now and then.
 * More runs: SKILL_SYNC_SEED=100 SKILL_SYNC_RUNS=200.
 */
const [first, count] = [Number(process.env.SKILL_SYNC_SEED ?? 1), Number(process.env.SKILL_SYNC_RUNS ?? 6)];
for (let seed = first; seed < first + count; seed++) test(`seed ${seed}`, async t => {
  let state = seed * 2654435761 >>> 0;
  const random = (n: number) => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state % n; };
  const net = await network(t, 'A', 'B', 'C') as any;
  const ids = ['A', 'B', 'C'], log: string[] = [], after = new Map<string, Set<string>>([['one', new Set()]]);
  const last: Record<string, string | null> = { A: 'one', B: null, C: null };
  /** Taken out by a user, and not chosen by one since. */ const out = new Set<string>();
  /** Shared by its user, with no end by anyone since. */ const fresh = new Set<string>();
  /** Texts that were known where the skill was removed. */ const gone = new Set<string>();
  const synced: Record<string, boolean> = { A: false, B: false, C: false };
  /** A copy of ~/.ftown, made while the skill was shared. */ const saved: Record<string, { record: string; file: string; text: string }> = {};
  /** With whom it shared when it left: sharing again goes on from there, so whoever is not chosen then is off the list. */ const before: Record<string, 'all' | string[]> = {};
  const say = (text: string) => log.push(text);
  let n = 0;
  const check = async (what: string, by?: string) => {
    for (const id of ids) {
      const now = await net[id].has();
      const before = last[id];
      if (now !== before && id !== by && before !== null && now !== null && !after.get(now)!.has(before)) assert.fail(`${what}: ${id} lost ${before} to ${now}\n${log.join('\n')}`);
      if (now === null && before !== null && id !== by && !gone.has(before)) assert.fail(`${what}: ${before} was removed from ${id}\n${log.join('\n')}`);
      last[id] = now;
      const has = await net[id].shared() !== null;
      if (has && !synced[id] && id !== by && out.has(id)) assert.fail(`${what}: ${id} was taken out and has it again\n${log.join('\n')}`);
      if (!has && synced[id] && id !== by && fresh.has(id)) assert.fail(`${what}: what ${id} had just shared is gone\n${log.join('\n')}`);
      synced[id] = has;
    }
  };
  await net.A.share('all'); say('A shares with all');
  synced.A = true; fresh.add('A');
  await net.rounds(1); await check('first share');
  for (let step = 0; step < 14; step++) {
    const id = ids[random(3)], one = net[id];
    const op = random(12);
    let what = '';
    try {
      if (op < 4) { const has = await one.has(); if (has === null) continue; const text = `t${++n}`; what = `${id} edits ${has} -> ${text}`; await one.edit(text); after.set(text, new Set([has, ...after.get(has)!])); last[id] = text; if (random(2)) await one.now().catch(() => {}); }
      else if (op === 4) { const others = ids.filter(o => o !== id && random(2)); const to = others.length ? others : 'here'; what = `${id} shares with ${to}`; const was = await one.shared() !== null, list = await one.list(); await one.share(to); for (const o of ids) if (o === id || to.includes(o)) out.delete(o); else if (list === 'all' || list.includes(o)) { out.add(o); fresh.delete(o); } else if (!was && (before[id] === 'all' || before[id]?.includes(o))) fresh.delete(o); if (!was) fresh.add(id); }
      else if (op === 5) { what = `${id} shares with all`; const was = await one.shared() !== null; await one.share('all'); out.clear(); if (!was) fresh.add(id); }
      else if (op === 6) { what = `${id} leaves`; const list = await one.list(); await one.end('unshare'); before[id] = list; fresh.delete(id); }
      else if (op === 7) { what = `${id} ends everywhere`; const action = random(2) ? 'unshare' : 'remove'; what = `${id} ends everywhere (${action})`; const has = await one.has(); await one.end(action, true); fresh.clear(); if (action === 'remove' && has !== null) for (const text of [has, ...after.get(has)!]) gone.add(text); }
      else if (op === 8) { what = `${id} away or back`; net.away.has(id) ? net.away.delete(id) : net.away.add(id); }
      else if (op === 9) { what = `${id} changes harnesses`; await one.share(undefined, { harnesses: random(2) ? ['claude'] : 'all' } as Partial<SkillChangeRequest>); }
      else if (op === 10 && random(2)) { what = `${id} loses its record`; await one.restart(async () => { await rm(join(one.home, '.ftown/shared-skills.json'), { force: true }); }); fresh.delete(id); out.delete(id); }
      else if (op === 11 && !saved[id] && await one.shared() !== null) { what = `${id} makes a backup`; const [record, file] = await Promise.all(['.ftown/shared-skills.json', '.ftown/shared-skills/pdf/SKILL.md'].map(path => readFile(join(one.home, path), 'utf8'))); saved[id] = { record, file, text: (await one.shared())! }; }
      // Numbers that were used again before any contact cannot be told from the first ones: so all are there, and meet before the next edit.
      else if (op === 11 && saved[id] && !net.away.size && (await Promise.all(ids.map(x => net[x].shared()))).every(text => text !== null)) {
        what = `${id} is restored to ${saved[id].text}`;
        await one.restart(async () => { await writeFile(join(one.home, '.ftown/shared-skills.json'), saved[id].record); await writeFile(join(one.home, '.ftown/shared-skills/pdf/SKILL.md'), saved[id].file); });
        last[id] = await one.has();
        delete saved[id]; fresh.delete(id); out.delete(id);
        say(what); await check(what, id); await net.rounds(1); say('  round'); await check('round');
        continue;
      }
      else { what = `exchange`; }
    } catch (error) { what += ` (refused: ${(error as Error).message.slice(0, 70)})`; }
    say(what);
    // What a user does on one computer may change that one.
    await check(what, id);
    // Sharing and ending begin an exchange by themselves; wait for its end.
    if (random(3) || /shares|ends|leaves|harnesses/.test(what)) { await net.rounds(1); say('  round'); await check('round'); }
  }
  net.away.clear();
  await net.rounds(3); await check('last rounds'); say('all rounds');
  // Every open question answered, one after the other, must end in peace.
  for (let guard = 0; guard < 12; guard++) {
    let asked = false;
    for (const id of ids) {
      const states = await net[id].states();
      const other = Object.keys(states).find(key => ['conflict', 'here'].includes(states[key]));
      if (!other) continue;
      asked = true;
      const pick = random(2) ? 'here' : other;
      const all = await Promise.all(ids.map(async x => [x, await net[x].has()] as const));
      fresh.clear(); out.clear();
      const had = await net[id].has(), theirs = pick === 'here' ? null : await net[pick].has();
      let done: SkillChangeAnswer | undefined;
      try { done = await net[id].pick(pick) as SkillChangeAnswer; say(`${id} picks ${pick} (${done.action})`); }
      catch (error) { say(`${id} picks ${pick}: ${(error as Error).message}`); }
      // What the user chose may replace all the others, here and there.
      const kept = await net[id].has();
      // Keeping keeps: the one here when it is there, or else the one of the other computer.
      if (done && pick === 'here' && had !== null && (done.action !== 'share' || kept !== had)) assert.fail(`${id} kept ${had}, but did ${done.action} and has ${kept}\n${log.join('\n')}`);
      if (done?.action === 'share' && pick !== 'here' && kept !== theirs) assert.fail(`${id} took ${theirs} of ${pick}, but has ${kept}\n${log.join('\n')}`);
      if (kept === null) for (const [, text] of all) if (text !== null) gone.add(text);
      if (kept !== null) for (const [, text] of all) if (text !== null && text !== kept) { after.get(kept)!.add(text); for (const older of after.get(text)!) if (older !== kept) after.get(kept)!.add(older); }
      last[id] = await net[id].has();
      await net.rounds(2); await check('after a pick');
      break;
    }
    if (!asked) {
      const viewed = await Promise.all(ids.map(id => net[id].states()));
      const views = viewed.map(Object.values) as string[][];
      const open = views.flat().filter((x: any) => !['same', 'left'].includes(x));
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
