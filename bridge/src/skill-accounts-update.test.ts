import assert from 'node:assert/strict';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { networkWith } from './skill-sync-network.test.js';
import type { SkillAllowed, SkillChangeAnswer } from './skills-protocol.js';
import { skillSyncPlanText } from './skills-matrix.js';

/**
 * ftown 0.30.140 kept the link of an account that was not chosen, and its plan said so. These are records it wrote itself, on two computers with
 * a second Claude account: a skill for all, then only for "work". The names are the ones of its trial: narrowed on the first computer, on the second,
 * and one that was only for "work" from the start.
 */
type Records = Record<string, Record<'studio' | 'laptop', { skills: Record<string, { links: Array<{ path: string }> }>; sync: Record<string, unknown> }>>;
const written = JSON.parse(await readFile(new URL('./fixtures/shared-skills-0.30.140.json', import.meta.url), 'utf8')) as Records;
const WORK = { A: ['claude:work'], B: ['claude:work'], C: ['claude:work'] };
const ALL = 'agents claude claude:work';
type Net = Awaited<ReturnType<typeof networkWith>>;
type Computer = Net['A'];
/** Puts what 0.30.140 left behind on a computer: its record and its links. The files are the ones of this test, so their digests are, too. */
async function left(computer: Computer, name: string, of: 'studio' | 'laptop'): Promise<void> {
  await computer.restart(async () => {
    const path = join(computer.home, '.ftown/shared-skills.json'), now = JSON.parse(await readFile(path, 'utf8'));
    const text = JSON.stringify({ skill: written['2-narrowed'][of].skills[name], sync: written['2-narrowed'][of].sync[name] })
      .replaceAll('/home/user/acc/work', join(computer.home, '.claude-work')).replaceAll('/home/user', computer.home).replaceAll('../../../.ftown', '../../.ftown').replaceAll('bridge-studio', 'A').replaceAll('bridge-laptop', 'B').replaceAll(`/${name}"`, '/pdf"');
    const then = JSON.parse(text);
    now.skills.pdf = { ...then.skill, hash: now.skills.pdf.hash };
    now.sync.pdf = { ...then.sync, hash: now.sync.pdf.hash, content: now.sync.pdf.content };
    await writeFile(path, JSON.stringify(now));
    for (const link of now.skills.pdf.links.length < 3 ? ['.agents', '.claude', '.claude-work'] : []) await rm(join(computer.home, link, 'skills/pdf'), { force: true });
    for (const link of then.skill.links as Array<{ path: string; target: string }>) { await mkdir(dirname(link.path), { recursive: true }); await symlink(link.target, link.path).catch(async () => assert.equal(await readlink(link.path), link.target)); }
  });
}
/** A and B as 0.30.140 left them, with only these updated. */
async function after(t: TestContext, name: string, updated: string[]): Promise<Net> {
  const net = await networkWith(t, WORK, 'A', 'B');
  net.plainChoice.add('A'); net.plainChoice.add('B');
  await net.A.share('all');
  await net.rounds();
  await left(net.A, name, 'studio'); await left(net.B, name, 'laptop');
  for (const id of updated) net.plainChoice.delete(id);
  await net.rounds();
  return net;
}
const at = (net: Net, id: string) => net[id as 'A'];

for (const name of ['narrowed-here', 'narrowed-there']) for (const updated of [[], ['A'], ['B'], ['A', 'B']]) test(`records of 0.30.140 (${name}), updated: ${updated.join(' and ') || 'none'}: an edit takes no link, wherever it is made`, async t => {
  const net = await after(t, name, updated), { A, B, rounds } = net;
  assert.deepEqual([await A.where(), await B.where()], [ALL, ALL], 'as 0.30.140 left them');
  for (const [n, computer] of [A, B, A].entries()) {
    await computer.edit(`edit ${n}`);
    await rounds();
    assert.deepEqual([await A.where(), await B.where(), await A.shared(), await B.shared()], [ALL, ALL, `edit ${n}`, `edit ${n}`]);
  }
  for (const id of updated) assert.deepEqual((await at(net, id).sync())?.kept, ['Claude Default', 'Codex'], 'the details say who has it still');
});

test('one that was only for that account from the start: nobody else has it, and nothing is said', async t => {
  const net = await after(t, 'only-work', ['A', 'B']);
  await net.B.edit('two');
  await net.rounds();
  for (const computer of [net.A, net.B]) assert.deepEqual([await computer.where(), await computer.shared(), (await computer.sync())?.kept], ['claude:work', 'two', undefined]);
});

test('the same choice said again is a new one: its plan says that the links go, and they go on every updated computer', async t => {
  const net = await after(t, 'narrowed-here', ['A', 'B']), { A, B, rounds } = net;
  assert.equal((await A.plan({ action: 'share' })).nothing, true, 'nothing was said about who gets it');
  const plan = await A.plan({ action: 'share', harnesses: 'all', accounts: ['work'] }) as SkillChangeAnswer;
  assert.deepEqual([plan.nothing, plan.sync?.kept, plan.steps.map(step => [step.path, step.to])], [false, true, [['~/.claude/skills/pdf', 'nothing'], ['~/.agents/skills/pdf', 'nothing']]]);
  assert.match(skillSyncPlanText(plan, id => id).join('\n'), /Whoever is not chosen loses it on every computer/);
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude:work', 'claude:work']);
  assert.deepEqual([(await A.sync())?.kept, (await B.sync())?.kept], [undefined, undefined]);
  assert.equal((await A.plan({ action: 'share', harnesses: 'all', accounts: ['work'] })).nothing, true, 'now it was said');
  await B.edit('later');
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await A.shared()], ['claude:work', 'claude:work', 'later']);
});

test('said again while the other one still has 0.30.140: that one keeps its links until its update, and then follows', async t => {
  const net = await after(t, 'narrowed-here', ['A']), { A, B, plainChoice, rounds } = net;
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude:work', ALL]);
  await B.restart(async () => { plainChoice.delete('B'); });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude:work', 'claude:work']);
});

for (const [what, chosen] of [
  ['for the two on the page', { on: ['A', 'B'].map(id => ({ for: [id], choice: { harnesses: ['claude'], accounts: { claude: ['work'] } } })) }],
  ['for one of them', { on: [{ for: ['A'], choice: { harnesses: ['claude'], accounts: { claude: ['work'] } } }] }],
  ['for nobody who is added later', { later: { harnesses: [], accounts: {} }, on: [] }],
] as const) for (const hearsay of [false, true]) test(`a computer that the page does not show loses kept links by a choice ${what}, and the plan says so${hearsay ? ', also when it is only heard of' : ''}`, async t => {
  const net = await networkWith(t, WORK, 'A', 'B', 'C'), { A, C, plainChoice, gone, rounds } = net;
  for (const id of ['A', 'B', 'C']) plainChoice.add(id);
  await A.share('all');
  await rounds();
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  plainChoice.clear();
  await rounds();
  if (hearsay) { await C.edit('of C'); await rounds(); gone.add('A C'); gone.add('C A'); }
  assert.equal(await C.where(), ALL);
  const request = { action: 'share' as const, chosen: chosen as never, shows: ['A', 'B'] }, text = skillSyncPlanText(await A.plan(request), id => id).join('\n');
  assert.doesNotMatch(text, /what (it has|they have)/);
  assert.match(text, hearsay ? /Not on this page: .*loses? it/ : /Not on this page: C\. It keeps its choice, and whoever is not chosen there loses it\./);
  await A.share(undefined, { chosen: chosen as never, shows: ['A', 'B'] });
  await rounds();
  assert.equal(await C.where(), 'claude:work');
  // Said once, the next choice takes nothing there.
  const next = await A.plan({ ...request, chosen: { on: [{ for: ['A'], choice: { harnesses: [], accounts: {} } }] } });
  if (!hearsay) assert.match(skillSyncPlanText(next, id => id).join('\n'), /Not on this page: C\. It keeps what it has\./);
});

const THREE = { A: ['claude:work', 'claude:private'], B: ['claude:work', 'claude:private'], C: ['claude:work', 'claude:private'] }, EVERY = 'agents claude claude:work claude:private';
for (const [what, updated] of [['none is updated', []], ['the other one is updated', ['A']], ['the other two are updated', ['A', 'C']]] as const) test(`a choice made on 0.30.140 is followed as that one says it: its private account loses it everywhere, the default ones keep it; ${what}`, async t => {
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), { A, B, C, plainChoice, rounds } = net;
  for (const id of ['A', 'B', 'C']) if (!updated.some(one => one === id)) plainChoice.add(id);
  await A.share('all');
  await rounds();
  const plan = await B.plan({ action: 'share', harnesses: 'all', accounts: ['work'] });
  assert.deepEqual(plan.steps.map(step => [step.path, step.to]), [['~/.claude-private/skills/pdf', 'nothing']]);
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  for (const computer of [A, B, C]) assert.equal(await computer.where(), ALL, computer.id);
  for (const computer of [A, B, C]) { await computer.edit(`by ${computer.id}`); await rounds(); }
  await B.restart(async () => { plainChoice.clear(); });
  await rounds();
  for (const computer of [A, B, C]) assert.deepEqual([await computer.where(), await computer.shared()], [ALL, 'by C'], computer.id);
});

test('that choice comes later than an edit, or over an updated computer, and is followed all the same', async t => {
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), { A, B, C, plainChoice, away, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  away.add('C');
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  await A.edit('two');
  await rounds();
  // C missed the choice, and hears of it together with an edit of an updated computer.
  away.add('B'); away.delete('C');
  await rounds();
  assert.deepEqual([await A.where(), await C.where(), await C.shared()], [ALL, ALL, 'two']);
});

for (const [what, older, newer] of [['narrower', ['work'], 'all'], ['wider', 'all', ['work']]] as const) for (const updated of [true, false]) test(`a computer with 0.30.140 that was off brings an older, ${what} choice with a newer edit${updated ? '' : ', and the newer choice is from 0.30.140, too'}: that is a question, and nobody loses anything`, async t => {
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), { A, B, C, plainChoice, away, rounds } = net;
  for (const id of ['A', 'B', 'C']) plainChoice.add(id);
  await A.share('all', { harnesses: 'all', accounts: older as never });
  await rounds();
  if (updated) for (const id of ['A', 'C']) plainChoice.delete(id);
  away.add('B');
  await rounds();
  await A.share(undefined, { harnesses: 'all', accounts: newer as never });
  await rounds();
  await B.edit('a newer edit');
  const had = [await A.where(), await B.where(), await C.where()];
  away.clear();
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where()], had);
  assert.equal((await A.states()).B, 'conflict');
  await A.edit('of A');
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where()], had);
});

test('the plan says that a harness which was not chosen gets it on another computer by reading the folder of a chosen account', async t => {
  const net = await networkWith(t, WORK, 'A', 'B', 'C'), { A, B, rounds } = net, sentence = /On the other computers, a harness that was not chosen but reads the folder of a chosen account gets it too/;
  await B.write('bin/cursor-agent', '#!/bin/sh\n', 0o755);
  const said = async (request: Parameters<typeof A.plan>[0]) => sentence.test(skillSyncPlanText(await A.plan(request), id => id).join('\n'));
  const only: SkillAllowed = { harnesses: ['claude'], accounts: { claude: ['default'] } }, all: SkillAllowed = { harnesses: 'all', accounts: {} }, on = (choices: Record<string, SkillAllowed>) => ({ on: Object.entries(choices).map(([id, choice]) => ({ for: [id], choice })) });
  const share = { action: 'share' as const, computers: 'all' as const };
  assert.equal(await said({ ...share }), false, 'everybody gets it');
  assert.equal(await said({ ...share, chosen: { rest: all, ...on({ A: only }) } }), false, 'somebody is left out only here');
  assert.equal(await said({ ...share, chosen: { rest: all, ...on({ C: only }) } }), true, 'somebody is left out on one of the others');
  assert.equal(await said({ ...share, chosen: { rest: { harnesses: [], accounts: {} }, ...on({ A: only }) } }), false, 'nobody gets it there');
  assert.equal(await said({ action: 'share', harnesses: ['claude'], accounts: ['default'] }), false, 'only this computer');
  assert.equal(await said({ ...share, harnesses: ['claude'], accounts: ['default'] }), true, 'the same for all');
  assert.equal(await said({ ...share, chosen: { rest: all, ...on({ B: only }) }, shows: ['A', 'B'] }), true);
  await A.share('all', { chosen: { rest: all, ...on({ B: only }) } });
  await rounds();
  assert.equal(await B.where(), 'claude');
  assert.ok((await B.listed()).skills.some(({ name, places }) => name === 'pdf' && places.some(({ readers }) => readers.some(({ harness }) => harness === 'cursor'))), 'Cursor on B reads it');
  assert.equal(await said({ action: 'share', ...{ chosen: on({ A: all }) }, shows: ['A'] }), true, 'also when only a computer off the page is concerned');
});

test('put on the list again by 0.30.140, an updated computer keeps what it shared itself, and an edit there takes nothing', async t => {
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), { A, B, C, plainChoice, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  await B.share(['A', 'B']);
  await rounds();
  await C.share(undefined, { harnesses: 'all', accounts: 'all' });
  assert.equal(await C.where(), EVERY);
  await B.share(['A', 'B', 'C']);
  await rounds();
  if ((await B.states()).C === 'conflict') await B.pick('here');
  await rounds();
  for (const text of ['two', 'three']) { await B.edit(text); await rounds(); assert.deepEqual([await C.where(), await C.shared()], [EVERY, text]); }
});

test('a choice made on 0.30.140 takes no default link on an updated computer', async t => {
  const net = await networkWith(t, WORK, 'A', 'B'), { A, B, plainChoice, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], [ALL, ALL]);
  await A.edit('two');
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], [ALL, ALL]);
});

test('through a computer with 0.30.140 the mark is lost, and the third one keeps its links until it meets the first', async t => {
  const net = await networkWith(t, WORK, 'A', 'B', 'C'), { A, C, gone, plainChoice, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  gone.add('A C'); gone.add('C A');
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  assert.deepEqual([await A.where(), await C.where(), (await C.sync())?.kept], ['claude:work', ALL, ['Claude Default', 'Codex']]);
  gone.clear();
  await rounds();
  assert.deepEqual([await C.where(), (await C.sync())?.kept], ['claude:work', undefined]);
});

for (const [what, on] of [['on the third one', 'C'], ['on the one in the middle', 'B']] as const) test(`the same with an edit ${what} before the two meet: nobody can tell surely that it is the same choice, so the links stay, the details say so, and saying it again takes them`, async t => {
  const net = await networkWith(t, WORK, 'A', 'B', 'C'), { A, C, gone, plainChoice, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  gone.add('A C'); gone.add('C A');
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  await at(net, on).edit('two');
  await rounds();
  gone.clear();
  await rounds();
  assert.deepEqual([await A.where(), await C.where(), await C.shared(), (await C.sync())?.kept], ['claude:work', ALL, 'two', ['Claude Default', 'Codex']]);
  const plan = await C.plan({ action: 'share', harnesses: 'all', accounts: ['work'] });
  assert.match(skillSyncPlanText(plan, id => id).join('\n'), /does that after its update, unless the skill is changed there before; its details then name who still has it/);
  await C.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  assert.deepEqual([await C.where(), (await C.sync())?.kept], ['claude:work', undefined]);
});

test('the same choice said again on 0.30.140, after another one, is followed also by one that hears of it through a computer which only knew the first', async t => {
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), { A, B, C, away, plainChoice, rounds } = net;
  const work = { harnesses: 'all', accounts: ['work'] } as const, everybody = { harnesses: 'all', accounts: 'all' } as const;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  await B.share(undefined, { ...work, accounts: [...work.accounts] });
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where()], [ALL, ALL, ALL]);
  away.add('C');
  await B.share(undefined, everybody);
  await rounds();
  assert.equal(await A.where(), EVERY);
  away.add('A');
  await B.share(undefined, { ...work, accounts: [...work.accounts] });
  away.delete('C');
  await rounds();
  away.add('B'); away.delete('A');
  await rounds();
  away.clear();
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where(), await A.states()], [ALL, ALL, ALL, { B: 'same', C: 'same' }]);
});

test('a later choice of the same accounts, made on 0.30.140 with its promise, is not taken for the earlier one', async t => {
  const net = await networkWith(t, WORK, 'A', 'B', 'C'), { A, B, C, away, gone, plainChoice, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  gone.add('A C'); gone.add('C A');
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  away.add('A'); away.add('C');
  await B.share(undefined, { harnesses: 'all', accounts: 'all' });
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  away.delete('C');
  await rounds();
  await C.edit('two');
  await rounds();
  away.clear(); gone.clear();
  await rounds();
  assert.deepEqual([await B.where(), await C.where(), await C.shared(), await A.shared()], [ALL, ALL, 'two', 'two']);
});

test('a version of 0.30.140 that is picked takes what that one takes, and the plan names it', async t => {
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), { A, B, away, plainChoice, rounds } = net;
  plainChoice.add('B');
  await A.share('all');
  await rounds();
  away.add('A');
  await A.edit('of A');
  await A.now();
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await B.edit('of B');
  await B.now();
  away.clear();
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  const plan = await A.plan({ action: 'share', pick: 'B' });
  assert.ok(plan.steps.some(step => step.path === '~/.claude-private/skills/pdf' && step.to === 'nothing'), JSON.stringify(plan.steps));
  assert.ok(!plan.steps.some(step => step.path === '~/.claude/skills/pdf' && step.to === 'nothing'), 'the default ones keep it, as that one says');
  await A.pick('B');
  await rounds();
  assert.deepEqual([await A.shared(), await A.where(), await net.C.where()], ['of B', ALL, ALL]);
});

test('one that was away during the first edit after the update keeps its links, too', async t => {
  const net = await networkWith(t, WORK, 'A', 'B', 'C'), { A, B, C, away, plainChoice, rounds } = net;
  for (const id of ['A', 'B', 'C']) plainChoice.add(id);
  await A.share('all');
  await rounds();
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  plainChoice.clear(); away.add('C');
  await B.edit('two');
  await rounds();
  away.clear();
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where(), await C.shared()], [ALL, ALL, ALL, 'two']);
});

test('a new choice whose links could not be put right at once is tried again, and an edit afterwards takes nothing more', async t => {
  const net = await networkWith(t, WORK, 'A', 'B'), { A, B, hooks, rounds } = net;
  await A.share('all');
  await rounds();
  let fail = true;
  hooks.step = id => { if (id === 'B' && fail) throw new Error('the disk is full'); };
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude:work', ALL]);
  fail = false;
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude:work', 'claude:work']);
});

test('a link that was kept because no program was found stays with an edit, also when the program is back, and can be taken away', async t => {
  const { A, B, rounds } = await networkWith(t, WORK, 'A', 'B');
  await A.share('all');
  await rounds();
  const programs = ['bin/claude', 'bin/codex'];
  for (const path of programs) await rm(join(B.home, path));
  await A.share(undefined, { harnesses: 'all', accounts: ['work'] });
  await rounds();
  const had = await B.where();
  assert.equal(had, 'agents claude:work', 'nobody who reads the folder for all harnesses was found');
  for (const path of programs) await B.write(path, '#!/bin/sh\n', 0o755);
  await A.edit('two');
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await B.shared(), (await B.sync())?.kept], ['claude:work', had, 'two', ['Codex']]);
  await B.share(undefined, { harnesses: 'all', accounts: ['work'] });
  assert.deepEqual([await B.where(), (await B.sync())?.kept], ['claude:work', undefined]);
});

/**
 * Three computers with 0.30.140 that are updated one after another while people edit, choose and are away. An updated computer loses a link only when the
 * last choice that it knows was said on an updated one, whose plan names what goes, and only once for that choice. By one that was said on 0.30.140 it loses
 * what that one takes: the account that was not chosen, never the default ones. More runs: SKILL_SYNC_SEED=100 SKILL_SYNC_RUNS=200.
 */
const [first, count] = [Number(process.env.SKILL_SYNC_SEED ?? 1), Number(process.env.SKILL_SYNC_RUNS ?? 6)];
const used = { held: 0, taken: 0, older: 0, again: 0, edits: 0, between: 0, asked: 0 };
for (let seed = first; seed < first + count; seed++) test(`updated in the middle, seed ${seed}`, async t => {
  let state = seed * 2654435761 >>> 0;
  const random = (n: number) => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state % n; };
  const net = await networkWith(t, THREE, 'A', 'B', 'C'), ids = ['A', 'B', 'C'], log: string[] = [];
  for (const id of ids) net.plainChoice.add(id);
  if (seed % 2) { net.gone.add('A C').add('C A'); log.push('A and C are not paired'); }
  interface Said { key: string; n: number; version: Record<string, number>; updated: boolean; narrow: boolean }
  const said: Said[] = [], links: Record<string, string[]> = {}, followed: Record<string, Said | undefined> = {};
  const entry = async (id: string) => JSON.parse(await readFile(join(at(net, id).home, '.ftown/shared-skills.json'), 'utf8')).sync.pdf as { version: Record<string, number>; keys?: Record<string, string> };
  const covers = (version: Record<string, number>, { key, n }: Said) => (version[key] ?? 0) >= n;
  const lastIn = (version: Record<string, number>) => { const known = said.filter(one => covers(version, one)); return known.filter(one => !known.some(other => other !== one && covers(other.version, one))); };
  const check = async () => {
    for (const id of ids) {
      const now = (await at(net, id).where()).split(' ').filter(Boolean), lost = (links[id] ?? []).filter(name => !now.includes(name)), last = lastIn((await entry(id)).version);
      const text = `${id} lost ${lost.join(' and ')}\n${log.join('\n')}`;
      if (!net.plainChoice.has(id)) {
        if (lost.length) {
          const named = last.some(one => one.updated), only = lost.join() === 'claude:private';
          used[named ? 'taken' : 'older']++;
          assert.ok(last.some(one => one.narrow && one !== followed[id]) && (named || only), text);
          // Through one with 0.30.140 it comes without its mark first, and takes only the private account; the default ones go when the mark is known.
          if (!named || !only) followed[id] = last.find(one => one.updated === named);
        }
        else if (last.length && last.every(one => !one.updated && one.narrow) && now.length > 1) used.held++;
      }
      links[id] = now;
    }
  };
  const say = async (id: string, narrow: boolean) => {
    const before = (await entry(id)).version, choice = narrow ? { harnesses: 'all' as const, accounts: ['work'] } : { harnesses: 'all' as const, accounts: 'all' as const };
    if (narrow && !net.plainChoice.has(id) && lastIn(before).every(one => one.narrow && !one.updated)) used.again++;
    if ((await at(net, id).plan({ action: 'share', ...choice })).nothing) return;
    await at(net, id).share(undefined, choice);
    const { version, keys } = await entry(id), key = keys?.[id];
    if (key && (version[key] ?? 0) > (before[key] ?? 0)) said.push({ key, n: version[key], version, updated: !net.plainChoice.has(id), narrow });
    log.push(`${id} chooses ${narrow ? 'work' : 'everybody'}`);
  };
  await net.A.share('all');
  { const { version, keys } = await entry('A'); said.push({ key: keys!.A, n: version[keys!.A], version, updated: false, narrow: false }); }
  await net.rounds();
  await check();
  await say(ids[random(3)], true);
  await net.rounds();
  await check();
  for (let step = 0; step < 14; step++) {
    const id = ids[random(3)], op = random(10);
    if (op < 4) { await at(net, id).edit(`t${step}`); used.edits++; if (net.plainChoice.size && net.plainChoice.size < 3) used.between++; log.push(`${id} edits`); }
    else if (op < 6 && net.plainChoice.has(id)) { await at(net, id).restart(async () => { net.plainChoice.delete(id); }); log.push(`${id} is updated`); }
    else if (op < 7) { if (net.away.has(id)) net.away.delete(id); else net.away.add(id); log.push(`${id} away or back`); }
    else if (op < 9) await say(id, random(4) > 0);
    await net.rounds(1 + random(2));
    await check();
  }
  net.away.clear();
  for (const id of ids) if (net.plainChoice.has(id)) await at(net, id).restart(async () => { net.plainChoice.delete(id); });
  log.push('all are updated');
  await net.rounds(); await check();
  // Two choices made apart are a question, and somebody answers it.
  for (let guard = 0; guard < 6; guard++) {
    const open = (await Promise.all(ids.map(async id => Object.values(await at(net, id).states()).includes('conflict') ? id : []))).flat();
    if (!open.length) break;
    used.asked++;
    await say(open[0], true).catch(() => {});
    const other = Object.entries(await at(net, open[0]).states()).find(([, state]) => state === 'conflict');
    if (other) { const plan = await at(net, open[0]).plan({ action: 'share', pick: 'here' }); if (!plan.conflict.length) await at(net, open[0]).pick('here'); const { version, keys } = await entry(open[0]); said.push({ key: keys![open[0]], n: version[keys![open[0]]], version, updated: true, narrow: true }); log.push(`${open[0]} keeps its own`); }
    await net.rounds(); await check();
  }
  // Now a person says it on an updated computer: then nobody else has it, anywhere.
  await say('B', false); await net.rounds(); await check();
  await say('B', true); await net.rounds(); await check();
  for (const id of ids) assert.deepEqual([await at(net, id).where(), (await at(net, id).sync())?.kept], ['claude:work', undefined], `${id}\n${log.join('\n')}`);
});
test('what the random runs came across', () => {
  console.log(JSON.stringify(used));
  if (count >= 40) for (const [what, times] of Object.entries(used)) assert.ok(times, `${what} never happened`);
});
