import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedFor, choiceOfVersion, dropComputers, joinReach, marker, markerIn, oldChoice, readReach, reachesAccount, setChoice, type Reach, type ReachOf, chosenReach, settledReach, withLater } from './skill-reach.js';
import type { SkillAllowed as Allowed } from './skills-protocol.js';
import { versionSchema } from './skill-sync-protocol.js';
import { joinCounters } from './skill-versions.js';

const all: Allowed = { harnesses: 'all', accounts: {} }, none: Allowed = { harnesses: [], accounts: {} };
const claude = (...accounts: string[]): Allowed => ({ harnesses: ['claude'], accounts: { claude: accounts } });
const start = (rest = all): Reach => ({ rest: { choice: rest, set: [{ key: 'A.1', n: 1 }] }, on: [] });
const at = (key: string, n: number) => ({ key, n });

test('a computer has its own choice, or that of the rest', () => {
  const reach = setChoice(start(none), [['B', 'D']], claude('work'), at('A.1', 2));
  assert.deepEqual(allowedFor(reach, 'B'), claude('work'));
  assert.deepEqual(allowedFor(reach, 'D'), claude('work'), 'both bridges of a home have one choice');
  assert.deepEqual(allowedFor(reach, 'C'), none);
  assert.deepEqual(setChoice(reach, [['D']], claude('home'), at('A.1', 3)).on.map(entry => entry.for), [['B', 'D']], 'also when only one of them is named');
  assert.deepEqual(allowedFor(setChoice(reach, [['B', 'D']], null, at('A.1', 3)), 'B'), none, 'back to that of the rest');
});

test('choices for different computers, made apart, both count; it makes no difference who joins them', () => {
  const base = start(), b = setChoice(base, [['B']], claude('work'), at('A.1', 2)), c = setChoice(base, [['C']], claude('home'), at('C.1', 1));
  const one = joinReach({ reach: b, version: { 'A.1': 2 } }, { reach: c, version: { 'A.1': 1, 'C.1': 1 } });
  const two = joinReach({ reach: c, version: { 'A.1': 1, 'C.1': 1 } }, { reach: b, version: { 'A.1': 2 } });
  assert.deepEqual(one, two);
  assert.ok('reach' in one);
  assert.deepEqual([allowedFor(one.reach, 'B'), allowedFor(one.reach, 'C'), allowedFor(one.reach, 'X')], [claude('work'), claude('home'), all]);
  assert.equal(marker(one.reach), marker((two as typeof one).reach));
});

test('for the same computer the later choice counts; made apart it is a question, unless both chose the same', () => {
  const base = setChoice(start(), [['B']], claude('work'), at('A.1', 2)), later = setChoice(base, [['B']], claude('home'), at('C.1', 1)), apart = setChoice(base, [['B']], claude('work', 'home'), at('A.1', 3));
  const old = { reach: base, version: { 'A.1': 2 } }, newer = { reach: later, version: { 'A.1': 2, 'C.1': 1 } }, other = { reach: apart, version: { 'A.1': 3 } };
  for (const pair of [[old, newer], [newer, old]] as const) assert.deepEqual(joinReach(...pair), { reach: later });
  for (const pair of [[other, newer], [newer, other]] as const) assert.deepEqual(joinReach(...pair), { asks: [['B']] });
  const same = joinReach(newer, { reach: setChoice(base, [['B']], claude('home'), at('A.1', 3)), version: { 'A.1': 3 } });
  assert.ok('reach' in same && 'home' === (allowedFor(same.reach, 'B').accounts.claude as string[])[0]);
});

test('the rest is one choice as well', () => {
  const base = start(), one = { reach: { ...base, rest: { choice: none, set: [at('A.1', 2)] } }, version: { 'A.1': 2 } }, two = { reach: { ...base, rest: { choice: claude('work'), set: [at('C.1', 1)] } }, version: { 'A.1': 1, 'C.1': 1 } };
  assert.deepEqual(joinReach(one, two), { asks: ['rest'] });
  assert.deepEqual(joinReach(one, { reach: base, version: { 'A.1': 1 } }), { reach: one.reach });
});

test('two bridges on one home are one computer, also when somebody knew only one of them', () => {
  const base = start(), d = { reach: setChoice(base, [['D']], claude('work'), at('A.1', 2)), version: { 'A.1': 2 } }, e = { reach: setChoice(base, [['E']], claude('home'), at('C.1', 1)), version: { 'A.1': 1, 'C.1': 1 } };
  assert.ok('reach' in joinReach(d, e), 'nobody knows that they are one');
  assert.deepEqual(joinReach(d, e, [['D', 'E']]), { asks: [['D', 'E']] });
  const both = { reach: setChoice(base, [['D', 'E']], claude('home'), at('C.1', 1)), version: e.version };
  assert.deepEqual(joinReach(d, both), { asks: [['D', 'E']] }, 'the entry itself says so');
  const same = joinReach({ reach: setChoice(base, [['D']], claude('home'), at('A.1', 2)), version: d.version }, both);
  assert.ok('reach' in same);
  assert.deepEqual(same.reach.on.map(entry => entry.for), [['D', 'E']]);
});

test('a choice that went with its computer does not come back from one that was away', () => {
  const away = { reach: setChoice(start(), [['B']], claude('work'), at('A.1', 2)), version: { 'A.1': 2 } };
  const now = { reach: dropComputers(away.reach, ['B'], at('A.1', 3)), version: { 'A.1': 3 } };
  for (const pair of [[away, now], [now, away]] as const) assert.deepEqual(joinReach(...pair), { reach: now.reach });
  const edited = { reach: setChoice(away.reach, [['C']], claude('x'), at('C.1', 1)), version: { 'A.1': 2, 'C.1': 1 } }, joined = joinReach(edited, now);
  assert.ok('reach' in joined);
  assert.deepEqual(joined.reach.on.map(entry => entry.for), [['C']]);
});

test('two people made the same choice, and one of them takes it back: the other one still counts', () => {
  const base = start(), a = { reach: setChoice(base, [['B']], claude('work'), at('A.1', 2)), version: { 'A.1': 2 } }, c = { reach: setChoice(base, [['B']], claude('work'), at('C.1', 1)), version: { 'A.1': 1, 'C.1': 1 } };
  const back = { reach: dropComputers(a.reach, ['B'], at('A.1', 3)), version: { 'A.1': 3 } }, both = joinReach(a, c);
  assert.ok('reach' in both);
  const end = joinReach({ reach: both.reach, version: { 'A.1': 2, 'C.1': 1 } }, back);
  assert.ok('reach' in end);
  assert.deepEqual(allowedFor(end.reach, 'B'), claude('work'));
  assert.deepEqual(end, joinReach(back, c), 'whoever is met first');
});

test('one of two bridges on a home is taken off: it does not come back, and the other one keeps its choice', () => {
  const away = { reach: setChoice(start(none), [['D', 'E']], claude('work'), at('A.1', 2)), version: { 'A.1': 2 } };
  const now = { reach: dropComputers(away.reach, ['D'], at('A.1', 3)), version: { 'A.1': 3 } };
  for (const pair of [[away, now], [now, away]] as const) {
    const joined = joinReach(...pair);
    assert.ok('reach' in joined);
    assert.deepEqual([allowedFor(joined.reach, 'D'), allowedFor(joined.reach, 'E')], [none, claude('work')]);
  }
  const apart = joinReach(now, { reach: setChoice(away.reach, [['D', 'E']], claude('home'), at('C.1', 1)), version: { 'A.1': 2, 'C.1': 1 } });
  assert.deepEqual(apart, { asks: [['D', 'E']] }, 'and somebody else chose for the home meanwhile');
});

test('the answer to a question is a choice of its own: neither of the two old ones asks again', () => {
  const base = start(), here = { reach: { ...setChoice(base, [['B']], claude('work'), at('A.1', 2)), rest: { choice: none, set: [at('A.1', 2)] } }, version: { 'A.1': 2 } };
  const there = { reach: { ...setChoice(base, [['B']], claude('home'), at('C.1', 1)), rest: { choice: claude('x'), set: [at('C.1', 1)] } }, version: { 'A.1': 1, 'C.1': 1 } };
  const answered = joinReach(here, there, [], at('B.1', 1));
  assert.ok('reach' in answered);
  assert.deepEqual(answered.reach, { rest: { choice: none, set: [at('B.1', 1)] }, on: [{ for: ['B'], choice: claude('work'), set: [at('B.1', 1)] }] });
  for (const old of [here, there]) assert.deepEqual(joinReach(old, { reach: answered.reach, version: { 'A.1': 2, 'C.1': 1, 'B.1': 1 } }), answered);
});

test('after a number that was counted twice, only what differs is chosen anew', () => {
  const same = setChoice(start(), [['B']], claude('work'), at('A.1', 2)), mine = setChoice(same, [['C']], claude('home'), at('A.1', 3)), theirs = setChoice(same, [['C']], claude('x'), at('A.1', 3));
  assert.deepEqual(settledReach(mine, theirs, at('B.1', 1)), { ...mine, on: [mine.on[0], { ...mine.on[1], set: [at('B.1', 1)] }] });
  const rest = { ...mine, rest: { choice: none, set: [at('A.1', 4)] } };
  assert.deepEqual(settledReach(rest, theirs, at('B.1', 1)).rest, { choice: none, set: [at('B.1', 1)] });
});

test('choosing what is already chosen changes nothing, so it does not stand against a choice made elsewhere', () => {
  const reach = setChoice(start(none), [['B', 'D']], claude('work', 'home'), at('A.1', 2));
  assert.deepEqual(chosenReach(reach, { rest: none, on: [{ for: ['B'], choice: claude('home', 'work') }, { for: ['C'], choice: null }] }, at('A.1', 3)), reach);
  assert.deepEqual(chosenReach(reach, { on: [{ for: ['B', 'D'], choice: null }] }, at('A.1', 3)).on, [{ for: ['B', 'D'], choice: null, set: [at('A.1', 3)] }]);
});

test('three computers come to the same choice in every order', () => {
  let state = 11; const random = (n: number) => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0; return state % n; };
  const ids = ['A', 'B', 'C', 'D', 'E'], homes = [['D', 'E']], choices = [claude('work'), claude('home'), all, none];
  const together = (a: ReachOf, b: ReachOf): ReachOf | null => { const joined = joinReach(a, b, homes); return 'reach' in joined ? { reach: joined.reach, version: joinCounters(a.version, b.version) } : null; };
  let settled = 0, asked = 0;
  for (let run = 0; run < 4_000; run++) {
    const base: ReachOf = { reach: setChoice(start(), [['D', 'E']], claude('work'), at('A.1', 2)), version: { 'A.1': 2 } };
    // Each one changes its own copy, now and then after it has heard of the one before.
    const made: ReachOf[] = [];
    for (const who of ['A', 'B', 'C']) {
      let own = (made.length && !random(3) && together(base, made.at(-1)!)) || base;
      for (let step = random(3); step >= 0; step--) {
        const key = `${who}.1`, n = (own.version[key] ?? 0) + 1, set = at(key, n), one = ids[random(ids.length)], home = random(4) ? homes.find(ids => ids.includes(one)) ?? [one] : [one];
        const reach = random(5) === 0 ? dropComputers(own.reach, home, set) : random(6) === 0 ? { ...own.reach, rest: { choice: choices[random(4)], set: [set] } } : setChoice(own.reach, [home], random(5) ? choices[random(4)] : null, set);
        own = { reach, version: { ...own.version, [key]: n } };
      }
      made.push(own);
    }
    const ends = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map(([x, y, z]) => { const two = together(made[x], made[y]); return two && together(two, made[z]); });
    const found = ends.filter(end => end !== null);
    for (const end of found) assert.deepEqual(end, found[0], JSON.stringify(made));
    // Who meets first makes a difference only when a third one had heard of a choice already.
    if (found.length) settled++; else asked++;
    for (const [a, b] of [[0, 1], [1, 2], [0, 2]]) assert.equal(!together(made[a], made[b]), !together(made[b], made[a]));
  }
  assert.ok(settled > 400 && asked > 400, `${settled} settled, ${asked} asked`);
});

test('a version says which choice belongs to it, also when an older ftown lost the choice itself', () => {
  const reach = setChoice(start(none), [['B']], claude('work'), at('A.1', 2)), old = oldChoice(reach);
  assert.match(marker(reach), /^[a-z0-9-]{1,32}$/, 'an older ftown takes it for an account');
  assert.deepEqual(choiceOfVersion({ ...old, reach }), { kind: 'known', reach });
  assert.deepEqual(choiceOfVersion(old), { kind: 'lost', marker: marker(reach) });
  assert.deepEqual(choiceOfVersion({ ...old, reach: start() }), { kind: 'lost', marker: marker(reach) }, 'that of another version');
  assert.deepEqual(choiceOfVersion({ harnesses: ['claude'], accounts: ['work'], reach }), { kind: 'plain' }, 'a person chose for all computers on an older ftown');
  assert.equal(markerIn('all'), undefined);
  assert.notEqual(marker(reach), marker(setChoice(reach, [['B']], claude('work'), at('C.1', 9))), 'the same choice made by another one');
  const shuffled: Reach = { on: [...reach.on].reverse().map(entry => ({ set: entry.set.map(({ key, n }) => ({ n, key })), choice: entry.choice, for: [...entry.for].reverse() })), rest: reach.rest };
  assert.equal(marker(reach), marker(shuffled), 'order makes no difference');
});

test('an older computer never gets the skill where it was not chosen', () => {
  // The default account of Claude and that of Codex have the same id, and the old list has no place to tell them apart.
  const split = oldChoice({ ...start({ harnesses: ['claude', 'codex'], accounts: { claude: ['default'], codex: ['cx'] } }) });
  assert.ok(split.accounts !== 'all' && !split.accounts.includes('default') && !split.accounts.includes('cx'));
  let state = 7; const random = (n: number) => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0; return state % n; };
  const some = (list: string[]) => random(4) ? list.filter(() => random(3) > 0) : 'all' as const;
  const allowed = (): Allowed => { const accounts: Allowed['accounts'] = {}; if (random(3)) accounts.claude = some(['default', 'work', 'home']); if (random(3)) accounts.codex = some(['default', 'work', 'cx']); return { harnesses: some(['claude', 'codex', 'opencode', 'grok']), accounts }; };
  let given = 0;
  for (let run = 0; run < 5_000; run++) {
    let reach = start(allowed());
    for (const id of ['B', 'C']) if (random(2)) reach = setChoice(reach, [[id]], random(6) ? allowed() : null, at('A.1', run + 2));
    const old = oldChoice(reach);
    assert.ok(markerIn(old.accounts));
    for (const id of ['B', 'C', 'new']) for (const harness of ['claude', 'codex', 'opencode', 'grok']) for (const account of harness === 'claude' || harness === 'codex' ? ['default', 'work', 'home', 'cx'] : [undefined]) {
      // As an older ftown reads the two lists.
      if ((old.harnesses !== 'all' && !old.harnesses.includes(harness)) || (account !== undefined && old.accounts !== 'all' && !old.accounts.includes(account))) continue;
      given++;
      assert.ok(reachesAccount(allowedFor(reach, id), harness, account), JSON.stringify({ reach, old, id, harness, account }));
    }
  }
  assert.ok(given > 1_000, 'it gives something now and then');
});

test('a broken choice is not read', () => {
  const reach = setChoice(start(), [['B']], claude('work'), at('A.1', 2));
  assert.deepEqual(readReach(JSON.parse(JSON.stringify(reach))), reach);
  for (const bad of [null, 1, {}, { ...reach, rest: undefined }, { ...reach, on: [{ ...reach.on[0], for: [] }] }, { ...reach, on: [reach.on[0], reach.on[0]] }, { ...reach, on: [{ ...reach.on[0], choice: { harnesses: ['../x'], accounts: {} } }] }]) assert.equal(readReach(bad), undefined, JSON.stringify(bad));
  // It costs only the choice, which others can tell again, never the skill.
  const version = { name: 'pdf', state: 'shared', version: { 'A.1': 2 }, hash: 'a'.repeat(64), content: 'a'.repeat(64), edited: { 'A.1': 2 }, start: { 'A.1': 1 }, computers: 'all', former: [], ...oldChoice(reach), by: 'A', at: 1 };
  assert.deepEqual(choiceOfVersion(versionSchema.parse({ ...version, reach })).kind, 'known');
  assert.deepEqual(choiceOfVersion(versionSchema.parse({ ...version, reach: { rest: 'x' } })).kind, 'lost');
});

test('what only stayed as it was: a question against a choice for all others, nothing against one for that computer', () => {
  const base = start(all), kept = (n: number) => chosenReach(base, withLater(base, { later: none, on: [] }, [['A'], ['C']], 'all'), at('A.1', n));
  const mine: ReachOf = { reach: kept(2), version: { 'A.1': 2 }, computers: 'all' };
  assert.deepEqual(mine.reach.on.map(({ choice, kept }) => [choice, kept]), [[all, true], [all, true]]);
  assert.notEqual(marker(mine.reach), marker({ ...mine.reach, on: mine.reach.on.map(({ kept: _, ...entry }) => entry) }), 'the sign is part of what was chosen');
  const others: ReachOf = { reach: chosenReach(base, { rest: none, on: [] }, at('B.1', 1)), version: { 'A.1': 1, 'B.1': 1 }, computers: 'all' };
  for (const pair of [[mine, others], [others, mine]] as const) assert.deepEqual(joinReach(...pair), { asks: [['A'], ['C']] });
  // Two people chose for later only: nobody said anything of C.
  const alsoLater: ReachOf = { reach: chosenReach(base, withLater(base, { later: none, on: [] }, [['A']], 'all'), at('B.1', 1)), version: { 'A.1': 1, 'B.1': 1 }, computers: 'all' };
  assert.ok('reach' in joinReach(mine, alsoLater));
  const named: ReachOf = { reach: setChoice(base, [['C']], claude('home'), at('B.1', 1)), version: { 'A.1': 1, 'B.1': 1 }, computers: 'all' };
  for (const pair of [[mine, named], [named, mine]] as const) {
    const joined = joinReach(...pair);
    assert.ok('reach' in joined);
    // Only the number of the choice counts: with the other one a later choice would be asked about again.
    assert.deepEqual(joined.reach.on.find(entry => entry.for[0] === 'C'), { for: ['C'], choice: claude('home'), set: [at('B.1', 1)] });
  }
  for (const [one, two, wanted] of [[mine, others, all], [others, mine, none]] as const) {
    const answered = joinReach(one, two, [], at('X.1', 1));
    assert.ok('reach' in answered);
    assert.deepEqual(answered.reach.on.map(({ choice, kept, set }) => [choice, kept, set]), [[wanted, undefined, [at('X.1', 1)]], [wanted, undefined, [at('X.1', 1)]]]);
  }
  // Said for all others with the pins in view: they are no choice, so it counts there too. And a choice by name takes the sign away.
  assert.deepEqual(chosenReach(mine.reach, { rest: claude('work'), on: [] }, at('A.1', 3)).on.map(entry => entry.choice), [null, null]);
  assert.equal(chosenReach(mine.reach, { on: [{ for: ['C'], choice: all }] }, at('A.1', 3)).on[1].kept, undefined);
  // "The same as the others" was a choice of a person, also after the pin.
  const said = setChoice(base, [['C']], null, at('A.1', 2));
  assert.deepEqual(chosenReach(said, withLater(said, { later: none, on: [] }, [['C']], 'all'), at('A.1', 3)).on, [{ for: ['C'], choice: all, set: [at('A.1', 3)] }]);
});

test('a choice for later computers says nothing of those on a list that grew meanwhile', () => {
  const base = start(all), later = (list: string[] | 'all'): ReachOf => ({ reach: chosenReach(base, withLater(base, { later: none, on: [] }, [['A'], ['B']], list), at('A.1', 2)), version: { 'A.1': 2 }, computers: 'all' });
  const other = (computers: string[] | 'all'): ReachOf => ({ reach: base, version: { 'A.1': 1, 'B.1': 1 }, computers });
  for (const pair of [[later(['A', 'B']), other('all')], [other('all'), later(['A', 'B'])], [later(['A', 'B']), other(['A', 'B', 'C'])]] as const) assert.deepEqual(joinReach(...pair), { asks: ['rest'] });
  for (const pair of [[later('all'), other('all')], [later(['A', 'B']), other(['A', 'B'])]] as const) assert.ok('reach' in joinReach(...pair));
});
