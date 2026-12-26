import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedFor, choiceOfVersion, dropComputers, joinReach, marker, markerIn, oldChoice, readReach, reachesAccount, setChoice, type Allowed, type Reach } from './skill-reach.js';

const all: Allowed = { harnesses: 'all', accounts: {} }, none: Allowed = { harnesses: [], accounts: {} };
const claude = (...accounts: string[]): Allowed => ({ harnesses: ['claude'], accounts: { claude: accounts } });
const start = (rest = all): Reach => ({ rest: { choice: rest, set: { key: 'A.1', n: 1 } }, on: [] });
const at = (key: string, n: number) => ({ key, n });

test('a computer has its own choice, or that of the rest', () => {
  const reach = setChoice(start(none), [['B', 'D']], claude('work'), at('A.1', 2));
  assert.deepEqual(allowedFor(reach, 'B'), claude('work'));
  assert.deepEqual(allowedFor(reach, 'D'), claude('work'), 'both bridges of a home have one choice');
  assert.deepEqual(allowedFor(reach, 'C'), none);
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
  const base = start(), one = { reach: { ...base, rest: { choice: none, set: at('A.1', 2) } }, version: { 'A.1': 2 } }, two = { reach: { ...base, rest: { choice: claude('work'), set: at('C.1', 1) } }, version: { 'A.1': 1, 'C.1': 1 } };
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
  const now = { reach: dropComputers(away.reach, ['B']), version: { 'A.1': 3 } };
  for (const pair of [[away, now], [now, away]] as const) assert.deepEqual(joinReach(...pair), { reach: now.reach });
  const edited = { reach: setChoice(away.reach, [['C']], claude('x'), at('C.1', 1)), version: { 'A.1': 2, 'C.1': 1 } }, joined = joinReach(edited, now);
  assert.ok('reach' in joined);
  assert.deepEqual(joined.reach.on.map(entry => entry.for), [['C']]);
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
  const shuffled: Reach = { on: [...reach.on].reverse().map(entry => ({ set: { n: entry.set.n, key: entry.set.key }, choice: entry.choice, for: [...entry.for].reverse() })), rest: reach.rest };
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
});
