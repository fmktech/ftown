import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedFor, choiceOfVersion, marker, markerIn, oldChoice, readReach, reachesAccount, setChoice, type Reach, chosenReach, sameReach, withLater } from './skill-reach.js';
import type { SkillAllowed as Allowed } from './skills-protocol.js';
import { versionSchema, type Counters, type SkillVersion } from './skill-sync-protocol.js';
import { chosenOf, joinSettings, joinVersions, keptSettings } from './skill-versions.js';

const all: Allowed = { harnesses: 'all', accounts: {} }, none: Allowed = { harnesses: [], accounts: {} };
const claude = (...accounts: string[]): Allowed => ({ harnesses: ['claude'], accounts: { claude: accounts } });
const at = (key: string, n: number) => ({ key, n });
const start = (rest = all): Reach => ({ set: [at('A.1', 1)], list: 'all', rest, on: [] });
const chosen = (from: Reach, on: Record<string, Allowed | null>, set = at('A.1', 2), rest?: Allowed, list: 'all' | string[] = 'all') => chosenReach(from, { ...(rest && { rest }), on: Object.entries(on).map(([ids, choice]) => ({ for: ids.split(' '), choice })) }, list, set);

interface ReachOf { reach: Reach; version: Counters }
const versionFrom = ({ reach, version }: ReachOf): SkillVersion => ({ name: 'pdf', state: 'shared', version, hash: 'a'.repeat(64), content: 'a'.repeat(64), edited: { 'A.1': 1 }, start: { 'A.1': 1 }, computers: reach.list, former: [], ...oldChoice(reach), reach, chosen: Object.fromEntries(reach.set.map(({ key, n }) => [key, n])), by: 'A', at: 1 });
const joinReach = (a: ReachOf, b: ReachOf): Reach | null => joinSettings(versionFrom(a), versionFrom(b))?.reach ?? null;

test('a computer has its own choice, or that of the rest', () => {
  const reach = chosen(start(none), { 'B D': claude('work') });
  assert.deepEqual(allowedFor(reach, 'B'), claude('work'));
  assert.deepEqual(allowedFor(reach, 'D'), claude('work'), 'both bridges of a home have one choice');
  assert.deepEqual(allowedFor(reach, 'C'), none);
  assert.deepEqual(setChoice(reach.on, [['D']], claude('home')), [{ for: ['B', 'D'], choice: claude('home') }], 'also when only one of them is named');
  assert.deepEqual(chosen(reach, { D: null }).on, [], 'back to that of the rest');
});

test('one number stands for the whole choice, with the list; the same choice gets no new one', () => {
  const reach = chosen(start(none), { 'B D': claude('work', 'home'), C: claude('x') });
  assert.equal(chosen(reach, { B: claude('home', 'work'), E: null }, at('A.1', 3), none), reach);
  for (const other of [chosen(reach, { C: null }, at('A.1', 3)), chosen(reach, {}, at('A.1', 3), all), chosen(reach, {}, at('A.1', 3), undefined, ['A', 'B', 'C', 'D'])]) assert.deepEqual(other.set, [at('A.1', 3)]);
  // What goes with its computer does not come back with it.
  const without = chosen(reach, {}, at('A.1', 3), undefined, ['A', 'B']);
  assert.deepEqual([without.list, without.on.map(entry => entry.for)], [['A', 'B'], [['B']]]);
  assert.deepEqual(chosen(without, {}, at('A.1', 4)).on.map(entry => entry.for), [['B']]);
  assert.deepEqual(chosenReach(reach, { on: [] }, 'all', at('A.1', 3), true).set, [at('A.1', 3)], 'an answer is said anew');
});

test('of two choices that one holds whose side had heard of the other one', () => {
  const old = start(none), mine = chosen(old, { B: claude('work') }, at('B.1', 1)), later = chosen(mine, { C: claude('home') }, at('C.1', 1));
  const a: ReachOf = { reach: old, version: { 'A.1': 7 } }, b: ReachOf = { reach: mine, version: { 'A.1': 1, 'B.1': 1 } }, c: ReachOf = { reach: later, version: { 'A.1': 1, 'B.1': 1, 'C.1': 1 } };
  for (const [one, two, holds] of [[a, b, mine], [b, c, later], [a, c, later], [b, b, mine]] as const) for (const pair of [[one, two], [two, one]] as const) assert.deepEqual(joinReach(...pair), holds);
});

test('two choices made apart are never put together, also when they are for different computers', () => {
  const base = chosen(start(), { B: claude('client'), C: claude('home') }), make = (key: string, on: Record<string, Allowed | null>, rest?: Allowed, list?: 'all' | string[]): ReachOf => ({ reach: chosen(base, on, at(key, 1), rest, list), version: { 'A.1': 2, [key]: 1 } });
  const pairs: Array<[ReachOf, ReachOf]> = [
    [make('B.1', { B: claude('work') }), make('C.1', { C: claude('work') })],
    // One says everybody, one says nobody for later: whoever only looks at single computers takes it from B here.
    [make('B.1', { B: null }), make('C.1', {}, none)],
    [make('B.1', { B: null, C: null }, none), make('C.1', { A: claude('work') }, all)],
    [make('B.1', {}, undefined, ['A', 'B']), make('C.1', {}, none)],
  ];
  for (const [one, two] of pairs) assert.deepEqual([joinReach(one, two), joinReach(two, one)], [null, null]);
  // Exactly the same is no question, and it counts until somebody knew of both.
  const [one, two] = [make('B.1', { A: none }), make('C.1', { A: none })], both = joinReach(one, two)!;
  assert.deepEqual([both, both.set], [joinReach(two, one), [at('B.1', 1), at('C.1', 1)]]);
  const met: ReachOf = { reach: both, version: { 'A.1': 2, 'B.1': 1, 'C.1': 1 } }, back = { reach: chosen(one.reach, { A: null }, at('B.1', 2)), version: { 'A.1': 2, 'B.1': 2 } };
  assert.equal(joinReach(met, back), null, 'one of them took it back without knowing of the other one');
});

test('what comes of three choices is always one of them, in every order', () => {
  let state = 11; const random = (n: number) => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0; return state % n; };
  const ids = ['A', 'B', 'C', 'D'], choices = [claude('work'), claude('home'), all, none], gives = ({ list, rest, on }: Reach) => JSON.stringify([list, rest, ids.map(id => allowedFor({ on, rest } as Reach, id))]);
  const together = (a: ReachOf, b: ReachOf): ReachOf | null => { if (!joinReach(a, b)) return null; const { reach, version } = joinVersions(versionFrom(a), versionFrom(b)); return { reach: reach!, version }; };
  let settled = 0, asked = 0;
  for (let run = 0; run < 4_000; run++) {
    const base: ReachOf = { reach: chosen(start(), { D: claude('work') }), version: { 'A.1': 2 } }, made: ReachOf[] = [];
    // Each one changes its own copy, now and then after it has heard of the one before, or not at all.
    for (const who of ['A', 'B', 'C']) {
      let own = (made.length && random(3) && together(base, made.at(-1)!)) || base;
      for (let step = random(3); step > 0; step--) {
        const key = `${who}.1`, n = (own.version[key] ?? 0) + 1, kind = random(4);
        const reach = kind === 0 ? chosen(own.reach, {}, at(key, n), undefined, random(2) ? 'all' : ids.filter(() => random(3))) : kind === 1 ? chosen(own.reach, {}, at(key, n), choices[random(4)]) : chosen(own.reach, { [ids[random(4)]]: random(5) ? choices[random(4)] : null }, at(key, n));
        own = { reach, version: { ...own.version, [key]: n } };
      }
      made.push(own);
    }
    for (const [a, b] of [[0, 1], [1, 2], [0, 2]]) assert.deepEqual(together(made[a], made[b]), together(made[b], made[a]));
    const ends = [[0, 1, 2], [0, 2, 1], [1, 2, 0]].map(([x, y, z]) => { const two = together(made[x], made[y]); return two && together(two, made[z]); }), found = ends.filter(end => end !== null);
    for (const end of found) {
      assert.ok(made.some(one => gives(one.reach) === gives(end.reach)), 'a choice that nobody made');
      // On another way there one can know less of who said the same; the next exchange tells it, and then all are alike.
      assert.equal(gives(end.reach), gives(found[0].reach), JSON.stringify(made));
      assert.deepEqual(together(end, found[0]), together(found[0], end));
      const last = together(end, found[0])!;
      assert.deepEqual([together(last, end), together(found[0], last)], [last, last]);
    }
    if (found.length) settled++; else asked++;
  }
  assert.ok(settled > 400 && asked > 400, `${settled} settled, ${asked} asked`);
});

test('a version says which choice belongs to it, also when an older ftown lost the choice itself', () => {
  const reach = chosen(start(none), { B: claude('work') }), old = oldChoice(reach);
  assert.match(marker(reach), /^[a-z0-9-]{1,32}$/, 'an older ftown takes it for an account');
  assert.deepEqual(choiceOfVersion({ ...old, reach }), { kind: 'known', reach });
  assert.deepEqual(choiceOfVersion(old), { kind: 'lost', marker: marker(reach) });
  assert.deepEqual(choiceOfVersion({ ...old, reach: start() }), { kind: 'lost', marker: marker(reach) }, 'that of another version');
  assert.deepEqual(choiceOfVersion({ harnesses: ['claude'], accounts: ['work'], reach }), { kind: 'plain' }, 'a person chose for all computers on an older ftown');
  assert.equal(markerIn('all'), undefined);
  assert.notEqual(marker(reach), marker({ ...reach, set: [at('C.1', 9)] }), 'the same choice made by another one');
  assert.notEqual(marker(reach), marker({ ...reach, list: ['A', 'B'] }), 'for other computers');
  const shuffled: Reach = { on: [...reach.on].reverse().map(entry => ({ choice: entry.choice, for: [...entry.for].reverse() })), rest: reach.rest, list: reach.list, set: reach.set.map(({ key, n }) => ({ n, key })) };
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
    for (const id of ['B', 'C']) if (random(2)) reach = chosen(reach, { [id]: random(6) ? allowed() : null }, at('A.1', run + 2));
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
  const reach = chosen(start(), { B: claude('work') });
  assert.deepEqual(readReach(JSON.parse(JSON.stringify(reach))), reach);
  for (const bad of [null, 1, {}, { ...reach, rest: undefined }, { ...reach, list: undefined }, { ...reach, set: [] }, { ...reach, on: [{ ...reach.on[0], for: [] }] }, { ...reach, on: [reach.on[0], reach.on[0]] }, { ...reach, on: [{ ...reach.on[0], choice: { harnesses: ['../x'], accounts: {} } }] }]) assert.equal(readReach(bad), undefined, JSON.stringify(bad));
  // It costs only the choice, which others can tell again, never the skill.
  const version = { name: 'pdf', state: 'shared', version: { 'A.1': 2 }, hash: 'a'.repeat(64), content: 'a'.repeat(64), edited: { 'A.1': 2 }, start: { 'A.1': 1 }, computers: 'all', former: [], ...oldChoice(reach), by: 'A', at: 1 };
  assert.deepEqual(choiceOfVersion(versionSchema.parse({ ...version, reach })).kind, 'known');
  assert.deepEqual(choiceOfVersion(versionSchema.parse({ ...version, reach: { rest: 'x' } })).kind, 'lost');
});

test('for later computers only: whoever is on the list keeps what it has', () => {
  const reach = chosen(start(), { B: claude('client') }), wish = withLater(reach, { later: none, on: [{ for: ['C'], choice: claude('home') }] }, [['A'], ['B'], ['C'], ['D', 'E']]);
  assert.deepEqual(wish, { rest: none, later: true, on: [{ for: ['C'], choice: claude('home') }, { for: ['A'], choice: all }, { for: ['D', 'E'], choice: all }] });
  assert.deepEqual(withLater(reach, { later: all, on: [] }, [['A']]), { on: [] }, 'as it is already');
  const next = chosenReach(reach, wish, 'all', at('A.1', 3));
  assert.deepEqual(chosen(next, { B: null }, at('A.1', 4)).on.find(entry => entry.for.includes('B')), { for: ['B'], choice: none }, 'as the others, said by name');
});

test('the same for every computer is the same choice, however it was said', () => {
  const base = chosen(start(), { B: none }), make = (key: string, on: Record<string, Allowed | null>): ReachOf => ({ reach: chosen(base, on, at(key, 1)), version: { 'A.1': 2, [key]: 1 } });
  const [one, two] = [make('B.1', { A: all, C: none }), make('C.1', { C: none })], both = joinReach(one, two)!;
  assert.deepEqual([both, both.on.map(entry => entry.for)], [joinReach(two, one), [['A'], ['B'], ['C']]]);
});

test('without the numbers of the choice, after an older ftown, the whole version counts: asked too often, never too seldom', () => {
  const plain = (version: Counters, accounts: string[], chosen?: Counters): SkillVersion => ({ ...versionFrom({ reach: start(), version }), harnesses: 'all', accounts, reach: undefined, chosen });
  // An edit there, a choice here: known apart only with the numbers.
  const edited = { 'A.1': 1, 'B.1': 1 }, made = plain({ 'A.1': 2 }, ['work'], { 'A.1': 2 });
  assert.deepEqual(joinSettings(plain(edited, ['home'], { 'A.1': 1 }), made)?.accounts, ['work']);
  assert.equal(joinSettings(plain(edited, ['home']), made), null);
  assert.deepEqual(chosenOf(plain(edited, ['home'])), edited);
  // The choice itself is lost, its numbers are not.
  const lost = { ...versionFrom({ reach: chosen(start(), { B: none }), version: edited }), reach: undefined, chosen: { 'A.1': 1 } };
  assert.deepEqual(joinSettings(lost, made)?.accounts, ['work']);
  // An older ftown changed the list alone.
  const list = { ...versionFrom({ reach: start(), version: edited }), computers: ['A', 'B'], chosen: undefined };
  assert.deepEqual(chosenOf(list), edited);
});

test('a choice only for later computers, over one that has the skill and that it does not name: asked, and the answer names it', () => {
  const old = versionFrom({ reach: start(), version: { 'A.1': 1 } }), wish = withLater(start(), { later: none, on: [] }, [['A'], ['B']]);
  const next = versionFrom({ reach: chosenReach(start(), wish, 'all', at('A.1', 2)), version: { 'A.1': 2 } });
  assert.equal(joinSettings(next, old, ['A', 'C']), null);
  assert.equal(joinSettings(old, next, ['C', 'A']), null);
  assert.ok(joinSettings(next, old, ['A', 'B']), 'named');
  assert.ok(joinSettings(next, { ...old, state: 'out' }, ['A', 'C']), 'does not have it');
  const said = versionFrom({ reach: chosenReach(start(), { rest: none, on: [] }, 'all', at('A.1', 2)), version: { 'A.1': 2 } });
  assert.ok(joinSettings(said, old, ['A', 'C']), 'said for everybody');
  assert.deepEqual([keptSettings({ version: old, id: 'C' }, [{ version: next, id: 'A' }]).answers, keptSettings({ version: next, id: 'A' }, [{ version: old, id: 'B' }]).answers], [true, false]);
});

test('two choices with a list are the same only when both name every computer on it: two of them can be one home', () => {
  const claude = (...accounts: string[]) => ({ harnesses: ['claude'], accounts: { claude: accounts } }), set = (key: string) => [{ key, n: 1 }], list = ['A', 'B', 'D'];
  const a = { for: ['A'], choice: claude('a') }, b = { for: ['B'], choice: claude('work') }, d = { for: ['D'], choice: claude('client') };
  // B and D have one home. It gets `work` by the first choice and `client` by the second, although each id gets the same by both.
  const [one, two]: Reach[] = [{ set: set('X'), list, rest: claude('client'), on: [a, b] }, { set: set('Y'), list, rest: claude('work'), on: [a, d] }];
  assert.equal(sameReach(one, two), undefined);
  assert.equal(sameReach(two, one), undefined);
  assert.ok(sameReach({ ...one, on: [a, b, d] }, { ...two, on: [a, b, d] }), 'the rest says nothing when all are named');
});
