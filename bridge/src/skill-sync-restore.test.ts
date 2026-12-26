import assert from 'node:assert/strict';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { network, own, skill } from './skill-sync-network.test.js';

type Net = Awaited<ReturnType<typeof network>>;
const texts = ({ A, B, C }: Net) => Promise.all([A, B, ...C ? [C] : []].map(one => one.has()));
const entry = async (one: Net['A']) => JSON.parse(await readFile(join(one.home, '.ftown/shared-skills.json'), 'utf8')).sync.pdf;
const settled = async (net: Net) => { for (const one of [net.A, net.B, net.C, net.D].filter(Boolean)) for (const [id, state] of Object.entries(await one.states())) assert.ok(['same', 'same-folder'].includes(state), `${one.id} says ${state} of ${id}`); };

/** Counts an edit while nobody is reached: another computer had asked just before. */
const alone = async (one: Net['A']) => { for (let look = 0; look < 2; look++) await one.serve('B', { action: 'list' }); };

// Every round waits a moment for the other side: side by side these take a tenth of the time.
describe('after a restore', { concurrency: 8 }, () => {
for (const answer of ['here', 'there', 'by B'] as const) for (const next of ['A', 'B'] as const) test(`a number that was counted twice stays a question through edits on ${next}, and one answer ends it (${answer})`, async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, C, away, rounds } = net;
  await A.share('all'); await rounds();
  await A.edit('two'); await rounds();
  away.add('C');
  // In the backup the edit is there, but not counted yet.
  await A.edit('eight');
  const restore = await A.backup();
  await A.edit('nine'); await rounds();
  assert.equal(await B.has(), 'nine');
  await restore();
  away.clear(); away.add('B');
  await rounds();
  assert.equal(await C.has(), 'eight', 'C takes the second text of that number');
  away.clear();
  await rounds();
  assert.deepEqual([(await A.states()).B, (await B.states()).A, (await C.states()).B, (await A.states()).C], ['conflict', 'conflict', 'conflict', 'same']);
  const one = next === 'A' ? A : B;
  for (const text of ['ten', 'eleven']) { await one.edit(text); await rounds(); }
  const [ofA, ofB] = next === 'A' ? ['eleven', 'nine'] : ['eight', 'eleven'];
  assert.deepEqual(await texts(net), [ofA, ofB, ofA]);
  assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict']);
  await (answer === 'by B' ? B.pick('here') : A.pick(answer === 'here' ? 'here' : 'B'));
  await rounds();
  assert.deepEqual(await texts(net), Array(3).fill(answer === 'here' ? ofA : ofB));
  await settled(net);
  await C.edit('after it'); await rounds();
  assert.deepEqual(await texts(net), Array(3).fill('after it'));
});

for (const edits of [1, 2, 3, 4]) for (const answered of ['A', 'B'] as const) test(`restored and edited before any contact, ${edits} times with a backup that is 2 behind: a question, answered on ${answered}`, async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, away, rounds } = net;
  await A.share('all'); await rounds();
  const restore = await A.backup();
  for (const text of ['two', 'three']) { await A.edit(text); await rounds(); }
  await restore();
  away.add('A');
  for (let edit = 1; edit <= edits; edit++) { await A.edit(`new ${edit}`); await alone(A); }
  away.clear();
  await rounds();
  assert.deepEqual(await texts(net), [`new ${edits}`, 'three', 'three']);
  assert.equal((await A.states()).B, 'conflict');
  if (answered === 'A') await A.pick('here');
  else if ((await B.states()).A === 'conflict') await B.pick('here');
  else await A.pick('B');
  await rounds();
  assert.deepEqual(await texts(net), Array(3).fill(answered === 'A' ? `new ${edits}` : 'three'));
  await settled(net);
});

test('a second text under one number is no successor, also with another list or as a removal', async t => {
  for (const way of ['list', 'removal'] as const) {
    const net = await network(t, 'A', 'B');
    const { A, B, away, rounds } = net;
    await A.share('all'); await rounds();
    const restore = await A.backup();
    await A.edit('two'); await rounds();
    await restore();
    away.add('A');
    if (way === 'list') { await A.share(['B']); await A.edit('apart'); await alone(A); } else { await A.edit('apart'); await alone(A); await A.end('remove', true); }
    away.clear(); await rounds();
    assert.equal(await B.has(), 'two', way);
    assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict'], way);
    await B.pick('here'); await rounds();
    assert.deepEqual([await A.has(), await B.has()], ['two', 'two'], way);
    await settled(net);
  }
});

test('nothing is asked when only the record was put back, or the same edit is made again', async t => {
  for (const only of ['record', 'all'] as const) {
    const net = await network(t, 'A', 'B', 'C');
    const { A, away, rounds } = net;
    await A.share('all'); await rounds();
    const restore = await A.backup(only);
    await A.edit('two'); await rounds();
    await restore();
    away.add('A');
    if (only === 'all') await A.edit('two');
    await alone(A);
    away.clear(); await rounds();
    await settled(net);
    await A.edit('three'); await rounds();
    assert.deepEqual(await texts(net), ['three', 'three', 'three'], only);
    await settled(net);
  }
});

for (const first of ['A', 'D'] as const) for (const counted of [true, false]) for (const old of [false, true]) test(`two bridges on one home: ${first} meets first, the new text was counted ${counted ? 'by the other one before' : 'by nobody yet'}, B is ${old ? 'an older ftown' : 'up to date'}`, async t => {
  const net = await network(t, 'A', 'B', 'D=A');
  const { A, B, D, away, rounds } = net;
  if (old) net.old.add('B');
  await A.share('all'); await rounds();
  const restore = await A.backup();
  for (const text of ['two', 'three', 'four']) { await A.edit(text); await rounds(); }
  await restore();
  away.add('B');
  await A.edit('new work');
  if (counted) { await alone(first === 'A' ? D : A); away.delete('B'); away.add(first === 'A' ? 'D' : 'A'); }
  else { away.delete('B'); away.add(first === 'A' ? 'D' : 'A'); }
  await (first === 'A' ? A : D).now();
  assert.equal(await A.has(), 'new work', 'after the first contact');
  away.clear(); await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['new work', 'four']);
  assert.deepEqual([(await A.states()).B, (await D.states()).B], ['conflict', 'conflict']);
  // One answer, given by either of them or on the other computer, closes it for all.
  if (!old && (await B.states()).A === 'conflict') await B.pick('here'); else await D.pick('B');
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['four', 'four']);
  await settled(net);
  await D.edit('goes on'); await rounds();
  assert.equal(await B.has(), 'goes on');
  await settled(net);
});

test('an old record without an edit is a question for both bridges of the home', async t => {
  const net = await network(t, 'A', 'B', 'D=A');
  const { A, D, rounds } = net;
  await A.share('all'); await rounds();
  const restore = await A.backup();
  for (const text of ['two', 'three']) { await A.edit(text); await rounds(); }
  await restore();
  await rounds();
  assert.equal(await A.has(), 'one');
  assert.deepEqual([(await A.states()).B, (await D.states()).B], ['conflict', 'conflict']);
  await D.pick('here'); await rounds();
  assert.equal(await net.B.has(), 'one');
  await settled(net);
});

test('a home that was copied to another computer gets the edits of the first one without a question', async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, C, rounds, away } = net;
  away.add('C');
  await A.share('all'); await rounds();
  await A.edit('two'); await rounds();
  await C.restart(async () => { await rm(C.home, { recursive: true }); await cp(A.home, C.home, { recursive: true, verbatimSymlinks: true });
    const record = join(C.home, '.ftown/shared-skills.json'); await writeFile(record, (await readFile(record, 'utf8')).replaceAll(A.home, C.home)); });
  away.clear();
  await rounds();
  for (const text of ['three', 'four']) { await A.edit(text); await rounds(); assert.equal(await C.shared(), text); await settled(net); }
  await C.edit('five'); await rounds();
  assert.deepEqual([await A.has(), await net.B.has()], ['five', 'five']);
  await settled(net);
});

/** C syncs with A and B; both lose their records; A shares its own version with B alone and removes that everywhere. */
async function removedApart(t: Parameters<typeof network>[0]) {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, C, rounds } = net;
  await C.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await C.share(['A', 'B']); await rounds();
  for (const one of [A, B]) await one.restart(async () => { await rm(join(one.home, '.ftown/shared-skills.json')); });
  for (const path of [own, '.claude/skills/pdf/SKILL.md']) await A.write(path, skill('of A'));
  await A.share(['B'], { from: '~/.ftown/shared-skills/pdf' });
  await A.end('remove', true);
  await rounds();
  assert.equal((await A.states()).C, 'conflict');
  return net;
}
/** C keeps the skill as its own, and nobody waits for anything. */
async function apart({ A, B, C }: Net, text: string) {
  assert.deepEqual([await A.has(), await C.has()], [null, text]);
  for (const one of [A, B, C]) for (const state of Object.values(await one.states())) assert.ok(['same', 'left'].includes(state), `${one.id}: ${state}`);
  assert.deepEqual(await C.list(), [], 'not synced any more');
  assert.equal((await C.off())?.by, 'A');
}
for (const edited of [false, true]) test(`a removal that is an answer tells a computer that was never on its list, ${edited ? 'also with an edit it had not told of' : 'and nobody waits for ever'}`, async t => {
  const net = await removedApart(t);
  const { A, C, away, rounds } = net;
  if (edited) { away.add('C'); await C.edit('later'); for (let look = 0; look < 2; look++) await C.serve('A', { action: 'list' }); }
  const plan = await A.plan({ action: 'share', pick: 'here' });
  assert.deepEqual([plan.action, plan.sync?.keeps], ['remove', ['C']], 'the plan says who keeps it');
  await A.pick('here');
  away.clear(); await rounds();
  if (edited) {
    assert.equal((await A.states()).C, 'conflict');
    await A.pick('here'); await rounds();
  }
  await apart(net, edited ? 'later' : 'one');
});

test('whoever confirms a removal tells all others in the question, too', async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, C, away, rounds } = net;
  await C.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await C.share(['A', 'B']); await rounds();
  away.add('A').add('B').add('C');
  for (const one of [A, B]) {
    await one.restart(async () => { await rm(join(one.home, '.ftown/shared-skills.json')); });
    for (const path of [own, '.claude/skills/pdf/SKILL.md']) await one.write(path, skill(`of ${one.id}`));
    await one.share([one === A ? 'B' : 'A'], { from: '~/.ftown/shared-skills/pdf' });
  }
  await A.end('remove', true);
  away.clear(); await rounds();
  assert.deepEqual([(await B.states()).A, (await B.states()).C], ['conflict', 'conflict']);
  const plan = await B.plan({ action: 'share', pick: 'A' });
  assert.deepEqual([plan.action, plan.sync?.keeps], ['remove', ['C']]);
  await B.pick('A'); await rounds();
  assert.equal(await B.has(), null);
  assert.equal(await C.has(), 'one');
  for (const one of [A, B, C]) for (const [id, state] of Object.entries(await one.states())) assert.ok(['same', 'left'].includes(state), `${one.id} says ${state} of ${id}`);
  assert.deepEqual(await C.list(), []);
});

test('a computer that has the skill and confirms a removal of another list says so, too', async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, C, away, rounds } = net;
  // B shares with all; A shares another one with B alone and removes it. B confirms: C had the one of B.
  away.add('A');
  await B.write('.claude/skills/pdf/SKILL.md', skill('of B')); await B.share('all'); await rounds();
  await A.share(['B']); await A.end('remove', true);
  away.clear(); await rounds();
  const plan = await B.plan({ action: 'share', pick: 'A' });
  assert.equal(plan.action, 'remove');
  await B.pick('A'); await rounds();
  assert.equal(await B.has(), null);
  for (const one of [A, B, C]) for (const [id, state] of Object.entries(await one.states())) assert.ok(['same', 'left'].includes(state), `${one.id} says ${state} of ${id}`);
  // The list of B named C, so it is removed there.
  assert.deepEqual([plan.sync?.keeps, await C.has()], [undefined, null]);
});

test('shared again with the number that took it off the list elsewhere: settled, and a question with the next edit', async t => {
  const net = await network(t, 'A', 'B');
  const { A, B, rounds } = net;
  await A.share('all'); await rounds();
  const restore = await A.backup();
  await A.share('here'); await rounds();
  assert.deepEqual(await B.list(), []);
  await restore();
  await A.edit('two'); await rounds();
  // The same number, so B still counts as taken off: A says so and waits for nothing.
  assert.deepEqual([await A.states(), await B.states(), await B.has()], [{ B: 'left' }, {}, 'one']);
  await A.edit('three'); await rounds();
  assert.deepEqual([await A.states(), await B.states(), await B.has()], [{ B: 'different' }, { A: 'here' }, 'one']);
  await B.pick('A'); await rounds();
  assert.equal(await B.has(), 'three');
  await settled(net);
});

test('a version that came through an older ftown asks nothing, and the marks here stay', async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, C, away, rounds, old } = net;
  old.add('C');
  await A.share('all'); await rounds();
  await A.edit('two'); await rounds();
  const marks = (await entry(B)).marks;
  assert.ok(marks);
  assert.equal((await entry(C)).version && Object.keys((await entry(C)).marks ?? {}).length, 0, 'none came to C');
  await rounds();
  assert.deepEqual((await entry(B)).marks, marks, 'the same version without marks takes none away');
  // An edit that B gets only through C.
  away.add('B'); await A.edit('three'); await rounds(); away.clear(); away.add('A');
  await rounds();
  assert.deepEqual(await texts(net), ['three', 'three', 'three']);
  assert.equal((await entry(B)).marks, undefined, 'the marks of "two" are not those of this version');
  // Then from A itself: the same version, and its marks.
  away.clear(); await rounds();
  assert.deepEqual((await entry(B)).marks, (await entry(A)).marks);
  await C.edit('of the old one'); await rounds(); await B.edit('of B'); await rounds();
  assert.deepEqual(await texts(net), ['of B', 'of B', 'of B']);
  await settled(net);
});

test('an older ftown between two computers does not carry the second text of a number past the question', async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, B, C, away, rounds, old } = net;
  old.add('C');
  await A.share('all'); await rounds();
  const restore = await A.backup();
  await A.edit('two'); await rounds();
  await restore();
  away.add('A');
  for (const text of ['apart', 'apart, longer']) { await A.edit(text); await alone(A); }
  away.clear(); away.add('C');
  await rounds();
  assert.equal((await B.states()).A, 'conflict');
  away.clear();
  await rounds();
  // C cannot see it and takes the higher number, as before. B has heard of that version from A itself.
  assert.deepEqual(await texts(net), ['apart, longer', 'two', 'apart, longer']);
  await A.pick('B'); await rounds();
  assert.deepEqual(await texts(net), ['two', 'two', 'two']);
  await settled(net);
  assert.deepEqual(await C.has(), 'two');
});

test('marks from outside that are broken or too many are ignored, and every skill still arrives', async t => {
  const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [String(index + 1), ['0123abcd']]));
  for (const marks of ['x', 5, [], { A: 1 }, { A: { 1: 'x' } }, { A: { x: ['0123abcd'] } }, { 'A b': { 1: ['0123abcd'] } }, { A: { 1: ['not hex!'] } }, { A: many }]) {
    const net = await network(t, 'A', 'B');
    const { A, B, hooks, rounds } = net;
    await A.write('.claude/skills/other/SKILL.md', skill('other').replace('name: pdf', 'name: other'));
    hooks.answered = (_from, body, answer) => { if (body.action === 'list') for (const item of answer.skills) item.marks = marks; };
    hooks.asked = async (_from, body) => { if (body.action === 'tell') for (const item of body.skills) (item as { marks?: unknown }).marks = marks; };
    await A.share('all'); await rounds(1);
    await A.edit('two'); await rounds(1);
    assert.equal(await B.has(), 'two', JSON.stringify(marks).slice(0, 60));
    await settled(net);
  }
});

test('whoever is not on the list gets no marks', async t => {
  const net = await network(t, 'A', 'B', 'C');
  const { A, rounds, hooks } = net;
  await A.share('all'); await rounds();
  await A.share(['B']);
  const seen: unknown[] = [];
  hooks.answered = (from, body, answer) => { if (from === 'C' && body.action === 'list') seen.push(...answer.skills.map((item: { marks?: unknown }) => item.marks)); };
  await rounds();
  assert.ok(seen.length);
  assert.ok(seen.every(marks => marks === undefined), JSON.stringify(seen));
});

test('a record of 0.30.136 is read, counted on and protected from then on', async t => {
  const net = await network(t, 'A', 'B');
  const { A, B, away, rounds } = net;
  await A.share('all'); await rounds();
  // As that version wrote it.
  for (const one of [A, B]) await one.restart(async () => { const path = '.ftown/shared-skills.json', record = JSON.parse(await readFile(join(one.home, path), 'utf8')); delete record.sync.pdf.marks; record.later = { kept: true }; await one.write(path, JSON.stringify(record)); });
  await rounds(); await settled(net);
  const restore = await A.backup();
  await A.edit('two'); await rounds();
  assert.equal(await B.has(), 'two');
  await restore();
  away.add('A'); await A.edit('apart'); await alone(A); await A.edit('apart, longer'); await alone(A); away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), (await A.states()).B], ['apart, longer', 'two', 'conflict']);
  assert.deepEqual(JSON.parse(await readFile(join(A.home, '.ftown/shared-skills.json'), 'utf8')).later, { kept: true });
});
});
