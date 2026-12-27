import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MARKS_PER_KEY, MARKS_PER_VERSION, versionSchema, type Marks, type SkillVersion } from './skill-sync-protocol.js';
import { compareCounters, countedMarks, decide, forked, joinMarks, joinVersions, nextCounters, seenBy, isHidden } from './skill-versions.js';
import { oldChoice, type Reach } from './skill-reach.js';

/** Counts under `A` stand for keys like `A.1f2e3d4c`. */
const h = (letter: string) => letter.repeat(64);
const v = (version: Record<string, number>, more: Partial<SkillVersion> = {}): SkillVersion => ({ name: 'pdf', state: 'shared', version, hash: h('a'), content: h('a'),
  edited: version, start: { A: 1 }, computers: 'all', former: [], harnesses: 'all', accounts: 'all', by: 'A', at: 1, ...more });

test('counters tell newer from apart, for any number of computers and any name', () => {
  assert.equal(compareCounters({ A: 1 }, { A: 1 }), 'equal');
  assert.equal(compareCounters({ A: 2, B: 1 }, { A: 1 }), 'newer');
  assert.equal(compareCounters({ A: 1 }, { A: 1, C: 1 }), 'older');
  assert.equal(compareCounters({ A: 2 }, { A: 1, B: 1 }), 'apart');
  assert.equal(compareCounters({ constructor: 1 }, {}), 'newer');
  assert.deepEqual(nextCounters('C', { A: 2 }, { A: 1, B: 4 }), { A: 2, B: 4, C: 1 });
});

test('what two computers do with each pair of versions', () => {
  const edited = v({ A: 1, B: 1 }, { hash: h('b') });
  const gone = v({ A: 2 }, { state: 'removed' });
  const cases: Array<[string, SkillVersion | undefined, SkillVersion | undefined, string, string]> = [
    ['a new computer gets what is for all', undefined, v({ A: 1 }), 'take', 'behind'],
    ['and not what is for others', undefined, v({ A: 1 }, { computers: ['A', 'C'] }), 'none', 'none'],
    ['an edit travels', v({ A: 1 }), edited, 'take', 'behind'],
    ['two edits are a question on both', v({ A: 2 }, { hash: h('c') }), edited, 'conflict', 'conflict'],
    ['two equal edits are not', v({ A: 2 }, { hash: h('b') }), edited, 'join', 'join'],
    ['a removal travels', v({ A: 1 }), gone, 'take', 'behind'],
    ['a removal is not undone by an old copy', gone, v({ A: 1 }), 'behind', 'take'],
    ['a removal against an edit is a question', gone, edited, 'conflict', 'conflict'],
    ['a removal means nothing to a computer without the skill', undefined, gone, 'none', 'none'],
    ['the end of syncing loses nothing, so an edit does not hold it up', v({ A: 2 }, { state: 'stopped' }), edited, 'behind', 'take'],
    ['who left neither gives nor gets', v({ A: 1 }, { state: 'left' }), edited, 'none', 'none'],
    ['equal counters with different content are never taken for the same', v({ A: 1 }), v({ A: 1 }, { hash: h('b') }), 'conflict', 'conflict'],
  ];
  for (const [what, mine, theirs, here, there] of cases) {
    assert.equal(decide(mine, theirs, 'B', 'A'), here, what);
    assert.equal(decide(theirs, mine, 'A', 'B'), there, `${what} (seen from the other side)`);
  }
  // Taken off the list, with an edit of its own: it keeps its copy and leaves; the others do not ask about it.
  const without = v({ A: 2 }, { computers: ['A', 'C'] });
  assert.equal(decide(edited, without, 'B', 'A'), 'take');
  assert.equal(decide(without, edited, 'A', 'B'), 'none');
  // The end reached it, and then the others began again without it: that is nothing it could take.
  for (const state of ['stopped', 'removed'] as const) {
    const ended = v({ A: 2 }, { state }), again = v({ A: 3 }, { start: { A: 3 }, computers: ['A', 'C'], former: ['B'] });
    assert.equal(decide(ended, again, 'B', 'A'), 'none');
    assert.equal(decide(ended, { ...again, computers: 'all' }, 'B', 'A'), 'take', 'with it on the list');
  }
});

test('sharing again is a later wish than an end or a list that did not know of it', () => {
  const again = v({ A: 1, B: 1 }, { edited: { A: 1 }, start: { A: 1, B: 1 } });
  const cases: Array<[string, SkillVersion, SkillVersion, string, string]> = [
    ['an end it had not heard of', again, v({ A: 2 }, { state: 'stopped' }), 'behind', 'take'],
    ['a removal it had not heard of', again, v({ A: 2 }, { state: 'removed' }), 'conflict', 'conflict'],
    ['an end that knew', again, v({ A: 2, B: 1 }, { state: 'stopped' }), 'take', 'behind'],
    ['an edit made meanwhile, with its own files unchanged', again, v({ A: 2 }, { hash: h('b') }), 'join', 'join'],
    ['an edit on both sides', { ...again, edited: again.version, hash: h('c') }, v({ A: 2 }, { hash: h('b') }), 'conflict', 'conflict'],
    ['a sharing of others does not end its own', v({ A: 1, B: 1 }, { computers: ['B', 'D'] }), v({ A: 1, C: 1 }, { start: { A: 1, C: 1 }, computers: ['A', 'C'] }), 'none', 'none'],
    ['and is a question when one of them means the other', v({ A: 1, B: 1 }), v({ A: 1, C: 1 }, { start: { A: 1, C: 1 }, computers: ['C'] }), 'conflict', 'conflict'],
    ['a list without it', again, v({ A: 2 }, { computers: ['A', 'C'] }), 'conflict', 'conflict'],
  ];
  for (const [what, mine, theirs, here, there] of cases) {
    assert.equal(decide(mine, theirs, 'B', 'A'), here, what);
    assert.equal(decide(theirs, mine, 'A', 'B'), there, `${what} (seen from the other side)`);
    if (here === 'join') assert.deepEqual(joinVersions(mine, theirs), joinVersions(theirs, mine), what);
  }
  assert.equal(joinVersions(again, cases[3][2]).hash, h('b'));
});

test('a computer that was taken out comes back only when somebody who knew puts it on the list', () => {
  const out = v({ A: 2 }, { state: 'out' });
  const cases: Array<[string, SkillVersion, string]> = [
    ['one that had not heard of it', v({ A: 1, C: 1 }), 'none'],
    ['on the list again', v({ A: 3 }), 'take'],
    ['still not on it', v({ A: 3 }, { computers: ['A', 'C'] }), 'none'],
    ['another skill of that name, shared by itself', v({ C: 1 }, { start: { C: 1 } }), 'take'],
  ];
  for (const [what, theirs, expected] of cases) {
    assert.equal(decide(out, theirs, 'B', 'C'), expected, what);
    assert.equal(decide(theirs, out, 'C', 'B'), expected === 'take' ? 'behind' : 'none', `${what} (seen from the other side)`);
  }
});

test('a record that is older than what the others know of its computer gives nothing away', () => {
  const mine = v({ 'B.x': 1 }), theirs = v({ 'B.x': 3 }, { hash: h('b') });
  assert.equal(decide(mine, theirs, 'B', 'A'), 'conflict');
  assert.equal(decide(mine, { ...theirs, hash: mine.hash }, 'B', 'A'), 'take', 'the same files: nothing to lose');
  assert.equal(decide(mine, v({ 'B.x': 1, 'A.y': 1 }, { hash: h('b') }), 'B', 'A'), 'take');
});

test('two versions that join become the same one on both computers, and never reach more computers or harnesses', () => {
  const a = v({ A: 2 }, { hash: h('b'), at: 5 });
  const b = v({ A: 1, B: 1 }, { hash: h('b'), by: 'B', at: 5 });
  assert.equal(decide(a, b, 'A', 'B'), 'join');
  assert.deepEqual(joinVersions(a, b), joinVersions(b, a));
  assert.deepEqual(joinVersions(a, b), { ...b, version: { A: 2, B: 1 }, chosen: { A: 2, B: 1 }, reach: undefined, named: undefined });
  for (const more of [{ computers: ['A', 'B'] }, { harnesses: ['claude'] }, { accounts: ['work'] }]) assert.equal(decide({ ...a, ...more }, b, 'A', 'B'), 'conflict', JSON.stringify(more));
});

test('a number that stood for two versions is a question, and only that', () => {
  const m = (numbers: Record<number, string[]>, more: Marks = {}): { marks: Marks } => ({ marks: { A: numbers, ...more } });
  const one = v({ A: 5 }, { hash: h('b'), ...m({ 4: ['4'], 5: ['x'] }) });
  const cases: Array<[string, SkillVersion, SkillVersion, string, string]> = [
    ['a later edit of the other text', one, v({ A: 6 }, { hash: h('c'), ...m({ 5: ['y'], 6: ['6'] }) }), 'conflict', 'conflict'],
    ['a later edit of this text', one, v({ A: 6 }, { hash: h('c'), ...m({ 5: ['x'], 6: ['6'] }) }), 'take', 'behind'],
    ['an answer, counted under the same key', one, v({ A: 6 }, { hash: h('c'), ...m({ 5: ['x', 'y'], 6: ['6'] }) }), 'take', 'behind'],
    ['an answer on another computer, with the number unchanged', one, v({ A: 5, C: 1 }, { hash: h('c'), ...m({ 5: ['x', 'y'] }, { C: { 1: ['1'] } }) }), 'take', 'behind'],
    ['an edit elsewhere of the other text', one, v({ A: 5, C: 1 }, { hash: h('c'), ...m({ 5: ['y'] }) }), 'conflict', 'conflict'],
    ['without marks there', one, v({ A: 6 }, { hash: h('c') }), 'take', 'behind'],
    ['marks that do not reach back so far', one, v({ A: 9 }, { hash: h('c'), ...m({ 8: ['8'], 9: ['9'] }) }), 'take', 'behind'],
    ['the same files and choices after all', one, v({ A: 6 }, { hash: h('b'), ...m({ 5: ['y'], 6: ['6'] }) }), 'take', 'behind'],
    ['the same files for others', one, v({ A: 6 }, { hash: h('b'), computers: ['A', 'B'], ...m({ 5: ['y'], 6: ['6'] }) }), 'conflict', 'conflict'],
    ['a removal of the other text', one, v({ A: 6 }, { state: 'removed', ...m({ 5: ['y'], 6: ['6'] }) }), 'conflict', 'conflict'],
    ['the end of syncing, which costs nobody a file', one, v({ A: 6 }, { state: 'stopped', ...m({ 5: ['y'], 6: ['6'] }) }), 'take', 'behind'],
    ['one that only looks like a change of something else', v({ A: 6 }, { edited: { A: 5 }, hash: h('b'), ...m({ 5: ['x'], 6: ['6'] }) }), v({ A: 5, C: 1 }, { edited: { A: 5, C: 1 }, hash: h('c'), ...m({ 5: ['y'] }) }), 'conflict', 'conflict'],
  ];
  for (const [what, mine, theirs, here, there] of cases) {
    assert.equal(decide(mine, theirs, 'B', 'A'), here, what);
    assert.equal(decide(theirs, mine, 'A', 'B'), there, `${what} (seen from the other side)`);
  }
  // A key can have the name of something every object has.
  const odd = v({ constructor: 2, toString: 1 }, m({}));
  assert.equal(forked(odd, { ...odd, version: { constructor: 1 }, marks: { constructor: { 1: ['x'] } } }), false);
  // Once the user has chosen, an old record has nothing left to ask either.
  const old = v({ 'B.x': 1 }, { marks: { 'B.x': { 1: ['x'] } } });
  assert.equal(decide(old, v({ 'B.x': 3 }, { hash: h('b'), marks: { 'B.x': { 1: ['x'], 3: ['3'] } } }), 'B', 'A'), 'conflict');
  assert.equal(decide(old, v({ 'B.x': 3 }, { hash: h('b'), marks: { 'B.x': { 1: ['x', 'y'], 3: ['3'] } } }), 'B', 'A'), 'take');
});

test('marks come from what was counted, travel only to who may know the version, and do not grow without end', () => {
  const entry = v({ A: 2 }, { computers: ['B', 'A'], marks: { A: { 1: ['00000001'] } } });
  const marks = countedMarks('A', entry)!;
  assert.deepEqual(countedMarks('A', { ...entry, computers: ['A', 'B'], at: 9, by: 'C' } as SkillVersion), marks, 'the same change made twice');
  for (const other of [{ hash: h('c') }, { state: 'removed' as const }, { computers: 'all' as const }, { harnesses: ['claude'] }, { accounts: ['x'] }]) assert.notDeepEqual(countedMarks('A', { ...entry, ...other }), marks, JSON.stringify(other));
  assert.deepEqual(Object.keys(marks.A), ['1', '2']);
  assert.equal(seenBy(entry, 'C', true), null);
  assert.equal(seenBy({ ...entry, marks, former: ['C'] }, 'C')?.marks, undefined);
  assert.deepEqual(seenBy({ ...entry, marks }, 'B')?.marks, marks);
  // Of numbers the version does not have, nothing is kept.
  assert.deepEqual(joinMarks({ A: 1 }, { A: { 1: ['a'], 2: ['b'] }, C: { 1: ['c'] } }), { A: { 1: ['a'] } });
  assert.equal(joinMarks({ A: 1 }, undefined, {}), undefined);
  const all = (key: string, count: number): Marks => ({ [key]: Object.fromEntries(Array.from({ length: count }, (_, index) => [index + 1, ['0123abcd']])) });
  assert.deepEqual(Object.keys(joinMarks({ A: 500 }, all('A', 500))!.A).map(Number), Array.from({ length: MARKS_PER_KEY }, (_, index) => 500 - MARKS_PER_KEY + 1 + index));
  const keys = Array.from({ length: 60 }, (_, index) => `K${index}`), counters = Object.fromEntries(keys.map(key => [key, 40]));
  const many = joinMarks(counters, ...keys.map(key => all(key, 40)))!;
  assert.equal(Object.values(many).reduce((sum, numbers) => sum + Object.keys(numbers).length, 0), MARKS_PER_VERSION);
  assert.ok(keys.every(key => many[key][40]), 'each key keeps its newest number');
  assert.deepEqual(joinMarks(counters, ...keys.map(key => all(key, 40)).reverse()), many);
  assert.deepEqual(versionSchema.parse({ ...v(counters), hash: h('a'), marks: many }).marks, many, 'what is written can be read');
});

test('a choice for each computer in a version: its mark, who may know it, and who joins when it got lost', () => {
  const claude = (account: string) => ({ harnesses: ['claude'], accounts: { claude: [account] } });
  const chosen = (key: string, n: number, account = 'work'): Reach => ({ set: [{ key, n }], list: 'all', rest: { harnesses: 'all', accounts: {} }, on: [{ for: ['B'], choice: claude(account) }] });
  const version = (counted: Record<string, number>, reach: Reach) => v(counted, { reach, ...oldChoice(reach) });
  // Made again after a record was put back, the same choice is the same thing, whatever number it got.
  const mark = (reach: Reach) => countedMarks('A.1', version({ 'A.1': 3 }, reach));
  assert.deepEqual(mark(chosen('A.1', 2)), mark(chosen('A.1', 3)));
  assert.notDeepEqual(mark(chosen('A.1', 3)), mark(chosen('A.1', 3, 'home')));
  // One that was taken off the list hears nothing of the choice.
  const hidden = seenBy({ ...version({ 'A.1': 3 }, chosen('A.1', 3)), computers: ['A'], former: ['B'] }, 'B');
  assert.ok(hidden && isHidden(hidden));
  assert.equal(hidden.reach, undefined);
  assert.doesNotMatch(JSON.stringify(hidden), /work|chosen-per-computer/);
  // Only the side that knows its choice can tell whether there is something to ask.
  const mine = version({ 'A.1': 3 }, chosen('A.1', 3)), theirs = version({ 'A.1': 1, 'B.1': 1 }, chosen('B.1', 1, 'home')), lost = { ...mine, reach: undefined };
  assert.deepEqual([decide(lost, theirs, 'A', 'B'), decide(theirs, lost, 'B', 'A')], ['conflict', 'conflict'], 'nobody may know it any more: both show the question');
  assert.equal(decide(lost, { ...theirs, reach: undefined }, 'A', 'B'), 'conflict');
});
