import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { reachesAccount } from './skill-reach.js';
import { networkWith, skill } from './skill-sync-network.test.js';
import type { SkillAllowed, SkillChangeRequest } from './skills-protocol.js';
import { accountChanges, skillHomeText, skillSyncPlanText, usableHarnesses } from './skills-matrix.js';
import { SKILL_CHANGED, SKILLS_PER_COMPUTER_SINCE } from './skills-protocol.js';

const ACCOUNTS = { A: ['claude:work', 'claude:private', 'codex:cx'], B: ['claude:work', 'claude:client'], C: ['claude:home'] };
const net = (t: TestContext, ...names: string[]) => networkWith(t, ACCOUNTS, ...names);
const claude = (...accounts: string[]): SkillAllowed => ({ harnesses: ['claude'], accounts: { claude: accounts } });
const none: SkillAllowed = { harnesses: [], accounts: {} };
const everybody: SkillAllowed = { harnesses: 'all', accounts: {} };
const on = (choices: Record<string, SkillAllowed | null>, rest?: SkillAllowed): Partial<SkillChangeRequest> => ({ chosen: { on: Object.entries(choices).map(([id, choice]) => ({ for: [id], choice })), ...(rest && { rest }) } });
const reachIn = async (computer: { home: string }) => JSON.parse(await readFile(join(computer.home, '.ftown/shared-skills.json'), 'utf8')).sync.pdf;
const quiet = async (...computers: Array<{ home: string; states: () => Promise<Record<string, string>> }>) => {
  for (const computer of computers) {
    for (const state of Object.values(await computer.states())) assert.equal(state, 'same');
    // What is only noted about the versions of others would say here that this computer does not know its own choice.
    assert.doesNotMatch(await readFile(join(computer.home, '.ftown/shared-skills.json'), 'utf8'), /"filled"/);
  }
};

test('each computer gets the skill in the accounts that were chosen for it, also one that only that computer has', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  await A.share(['B'], on({ A: claude('private'), B: claude('client') }, none));
  await rounds();
  assert.equal(await B.where(), 'claude:client');
  assert.equal(await A.where(), 'claude= claude:private', 'its own copy in the default account stays until somebody moves it');
  await quiet(A, B);
  assert.deepEqual((await B.sync())?.perComputer?.on, [{ for: ['A'], choice: claude('private') }, { for: ['B'], choice: claude('client') }]);
});

test('an account of the same name on another computer gets nothing unless it was chosen there', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  await A.share(['B'], on({ A: claude('work'), B: claude('client') }, none));
  await rounds();
  assert.equal(await B.where(), 'claude:client');
});

test('a computer without a chosen account has the files but no link, and follows later edits', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  await A.share(['B']);
  await rounds();
  assert.equal(await B.where(), 'agents claude claude:work claude:client');
  await A.share(undefined, { accounts: ['private'] });
  await rounds();
  assert.equal(await B.where(), '');
  assert.equal((await B.sync())?.noneHere, true);
  await A.edit('two');
  await rounds();
  assert.equal(await B.shared(), 'two');
  await quiet(A, B);
});

test('an account that was unticked loses the skill, also the default one', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  await A.share(['B']);
  await rounds();
  const plan = await A.plan({ action: 'share', accounts: ['work'] });
  assert.deepEqual(plan.steps.filter(step => step.to === 'nothing').map(step => step.path).sort(), ['~/.agents/skills/pdf', '~/.claude-private/skills/pdf', '~/.claude/skills/pdf']);
  await A.share(undefined, { accounts: ['work'] });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude:work', 'claude:work']);
});

test('the default account of Claude can be chosen without that of Codex', async t => {
  const { A } = await net(t, 'A');
  await A.share('here', { chosen: { on: [{ for: ['A'], choice: { harnesses: 'all', accounts: { claude: ['default'], codex: ['cx'] } } }] } });
  assert.equal(await A.where(), 'claude codex:cx');
  assert.equal((await A.plan({ action: 'share' })).nothing, true, 'sharing again keeps the choice');
});

test('move: ftown\'s link and an own copy go together with one yes, and the copy is in the backup', async t => {
  const { A } = await net(t, 'A');
  await A.write('.claude-work/skills/pdf/SKILL.md', skill('one'));
  const chosen = on({ A: claude('private') });
  const kept = await A.plan({ action: 'share', computers: 'here', ...chosen });
  assert.deepEqual(kept.left.map(({ path, reason }) => [path, reason]).sort(), [['~/.claude-work/skills/pdf', 'this account was not chosen'], ['~/.claude/skills/pdf', 'this account was not chosen']]);
  const plan = await A.plan({ action: 'share', computers: 'here', move: true, ...chosen });
  assert.deepEqual(plan.steps.map(({ path, to }) => [path, to]).sort(), [['~/.claude-private/skills/pdf', 'link'], ['~/.claude-work/skills/pdf', 'nothing'], ['~/.claude/skills/pdf', 'nothing'], ['~/.ftown/shared-skills/pdf', 'copy']]);
  const done = await A.share('here', { move: true, ...chosen });
  assert.equal(await A.where(), 'claude:private');
  assert.match(done.backup!, /skill-backups/);
});

test('a skill on one computer alone tells the page its exact choice when Claude and Codex differ', async t => {
  const { A } = await net(t, 'A');
  const choice: SkillAllowed = { harnesses: ['claude', 'codex'], accounts: { claude: ['private'], codex: ['cx'] } };
  await A.share('here', { move: true, ...on({ A: choice }) });
  assert.equal(await A.where(), 'claude:private codex:cx');
  const { shared } = (await A.listed()).skills.find(item => item.shared)!;
  assert.deepEqual([shared!.allowed, shared!.accounts], [choice, []]);
  await A.share('here', { harnesses: 'all', accounts: 'all' });
  assert.equal((await A.listed()).skills.find(item => item.shared)!.shared!.allowed, undefined);
});

test('choices for two computers, made apart, are not put together: a question with both of them whole, and nobody gains or loses it until the answer', async t => {
  for (const pick of ['here', 'B']) {
    const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
    await A.share('all', on({ C: claude('home') }, none));
    await rounds();
    away.add('B');
    await A.share(undefined, on({ A: claude('private') }));
    await B.share(undefined, on({ B: claude('client') }));
    const had = await Promise.all([A, B, C].map(one => one.where()));
    away.clear();
    await rounds();
    assert.deepEqual(await Promise.all([A, B, C].map(one => one.where())), had);
    const state = (await A.sync())!.states.find(state => state.id === 'B')!;
    assert.deepEqual([state.state, state.reach!.only, state.reach!.here.perComputer, state.reach!.there.perComputer], ['conflict', true,
      { rest: none, on: [{ for: ['A'], choice: claude('private') }, { for: ['C'], choice: claude('home') }] }, { rest: none, on: [{ for: ['B'], choice: claude('client') }, { for: ['C'], choice: claude('home') }] }]);
    await A.pick(pick);
    await rounds();
    await quiet(A, B, C);
    assert.deepEqual([await B.where(), await C.where()], [pick === 'here' ? '' : 'claude:client', 'claude:home']);
    assert.deepEqual([(await A.where()).includes('claude:private')], [pick === 'here']);
  }
});

test('everybody here, nobody for later there, made apart: a question, whoever says what first', async t => {
  // Joined computer by computer, B would have it by neither of the two and lose it.
  for (const [first, then] of [[{ harnesses: 'all', accounts: 'all', shows: ['A', 'B'] }, [{ chosen: { later: none, on: [] } }]],
    [{ chosen: { rest: everybody, on: [{ for: ['B'], choice: null }] } }, [{ chosen: { later: none, on: [] } }]],
    [{ chosen: { rest: everybody, on: [{ for: ['B'], choice: null }] }, twice: { chosen: { later: none, on: [] } } }, [{ chosen: { rest: none, on: [{ for: ['B'], choice: null }, { for: ['C'], choice: null }] } }]]] as const) {
    const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
    await A.share('all', on({ B: claude('client'), C: claude('home') }, everybody));
    await rounds();
    away.add('C');
    const { twice, ...one } = first as typeof first & { twice?: object };
    await A.share(undefined, one as Partial<SkillChangeRequest>);
    if (twice) await A.share(undefined, twice);
    for (const next of then) await C.share(undefined, next as Partial<SkillChangeRequest>);
    await rounds();
    const had = await Promise.all([A, B, C].map(one => one.where()));
    assert.ok(had[1]);
    away.clear();
    await rounds();
    assert.deepEqual(await Promise.all([A, B, C].map(one => one.where())), had, 'nobody gains or loses it before the answer');
    assert.equal((await C.states()).A, 'conflict');
    await C.pick('A');
    await rounds();
    await quiet(A, B, C);
    assert.deepEqual([await A.where(), await B.where()], had.slice(0, 2), 'the choice that was picked, as it was');
  }
});

test('neither of two choices but a new one: it is over both, and a computer whose two choices differ has to be on the page', async t => {
  const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all', on({}, none));
  await rounds();
  away.add('B');
  await A.share(undefined, on({ A: claude('private'), C: claude('home') }));
  await B.share(undefined, on({ B: claude('client') }));
  away.clear();
  await rounds();
  const anew = { action: 'share' as const, pick: 'here', ...on({ B: claude('work') }) };
  await assert.rejects(A.plan({ ...anew, shows: ['A', 'B'] }), /This page does not show C, so ftown cannot tell what would change there\nUse one of the two choices\nOpen ftown in a browser that shows C\n/);
  await assert.rejects(A.plan({ ...anew, pick: 'B', shows: ['A', 'B', 'C'] }), /pick here/);
  const plan = await A.plan({ ...anew, shows: ['A', 'B', 'C'] });
  assert.deepEqual(plan.goesTo, { rest: none, on: [{ for: ['A'], choice: claude('private') }, { for: ['B'], choice: claude('work') }, { for: ['C'], choice: claude('home') }] });
  await A.share(undefined, { ...anew, shows: ['A', 'B', 'C'] });
  await rounds();
  await quiet(A, B, C);
  assert.deepEqual([await B.where(), await C.where()], ['claude:work', 'claude:home']);
  // The same for one choice for everybody.
  away.add('B');
  await A.share(undefined, on({ C: none }));
  await B.share(undefined, on({ C: claude('default') }));
  away.clear();
  await rounds();
  await A.share(undefined, { pick: 'here', harnesses: 'all', accounts: 'all', shows: ['A', 'B', 'C'] });
  await rounds();
  await quiet(A, B, C);
  assert.equal(await C.where(), 'agents claude claude:home');
});

test('a question answered at two places before either hears of the other: the same answer is one, two different ones are one more question', async t => {
  for (const second of ['C', 'B'] as const) {
    const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C'), { A, B, C, away, rounds } = net;
    await A.share('all', on({}, none));
    await rounds();
    away.add('B');
    await A.share(undefined, on({ C: claude('home') }));
    await rounds();
    await B.share(undefined, on({ B: claude('client') }));
    away.clear();
    await rounds();
    assert.deepEqual([(await A.states()).B, (await C.states()).B, (await A.states()).C], ['conflict', 'conflict', 'same']);
    // A and C have the same choice: `here` is one answer on these two, and the other one on B.
    for (const id of ['A', 'B', 'C']) away.add(id);
    await A.pick('here');
    await net[second].pick('here');
    away.clear();
    await rounds();
    if (second === 'B') {
      assert.deepEqual([(await A.states()).B, await B.where(), await C.where()], ['conflict', 'claude:client', 'claude:home']);
      await A.pick('B');
      await rounds();
    }
    await quiet(A, B, C);
    assert.deepEqual([await B.where(), await C.where()], second === 'B' ? ['claude:client', ''] : ['', 'claude:home']);
  }
});

test('an older ftown in the middle loses the choice: no link changes until another computer tells it, in every order', async t => {
  for (const order of [['M', 'C'], ['C', 'M']]) {
    const { A, B: M, C, away, old, rounds, only } = await net(t, 'A', 'B', 'C').then(all => ({ ...all, only: async (x: string, y: string) => { for (const id of ['A', 'B', 'C']) if (id !== x && id !== y) all.away.add(id); else all.away.delete(id); await all.rounds(1); all.away.clear(); } }));
    await A.share(['B', 'C'], { accounts: ['work'] });
    await rounds();
    away.add('C');
    await A.share(undefined, on({ C: claude('home'), A: claude('private') }, none));
    await rounds(1);
    away.clear();
    old.add('B');
    await M.edit('two');
    await only('A', 'B');
    const lost = await C.where();
    if (order[0] === 'M') {
      // C missed the choice, and hears the newer version only from the older computer.
      await only('B', 'C');
      assert.equal(await C.shared(), 'two', 'the files are taken as always');
      assert.equal(await C.where(), lost, 'nothing is added and nothing taken away');
      assert.equal((await C.sync())?.unknown, true);
      await C.edit('three');
      await only('B', 'C');
    }
    await only('A', 'C');
    await rounds();
    assert.equal(await C.where(), 'claude:home');
    assert.equal((await C.sync())?.unknown, undefined);
    assert.equal(await A.where(), 'claude= claude:private');
    assert.deepEqual((await reachIn(A)).reach, (await reachIn(C)).reach);
    assert.equal(await A.shared(), order[0] === 'M' ? 'three' : 'two');
  }
});

test('an edit from an older computer that knows only an earlier choice joins the later one without a question', async t => {
  const { A, B, C, away, old, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B', 'C'], on({ C: claude('home') }, none));
  await rounds();
  // B is set back to an older ftown while nobody sees it, and somebody edits the skill there.
  away.add('B');
  await B.restart(async () => { const file = join(B.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); });
  await B.edit('two');
  await B.serve('A', { action: 'list' }); await B.serve('A', { action: 'list' });
  await A.share(undefined, on({ A: claude('private') }));
  old.add('B');
  // Only its own record still tells A what it chose before: what others said is gone.
  await A.restart(() => rm(join(A.home, '.ftown/skill-sync'), { recursive: true, force: true }));
  away.clear(); away.add('C');
  await rounds();
  assert.deepEqual([await A.shared(), await B.shared()], ['two', 'two']);
  assert.equal((await A.sync())?.unknown, undefined);
  assert.deepEqual((await reachIn(A)).reach.on.map((entry: { for: string[] }) => entry.for), [['A'], ['C']]);
  old.clear(); away.clear();
  await rounds();
  await quiet(A, B);
  assert.deepEqual((await reachIn(B)).reach, (await reachIn(A)).reach);
});

test('an earlier choice that only one computer still knows is told to the others: nobody is asked about it', async t => {
  const { A, B, C, away, old, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B', 'C'], on({ C: claude('home') }, none));
  await rounds();
  // C never sees this choice, only the one after it.
  away.add('C');
  await A.share(undefined, on({ A: claude('private') }));
  await rounds();
  away.add('B'); old.add('B');
  await B.restart(async () => { const file = join(B.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); });
  await B.edit('by B'); await B.serve('A', { action: 'list' }); await B.serve('A', { action: 'list' });
  await A.share(undefined, on({ B: claude('client') }));
  await A.edit('by A'); await A.serve('B', { action: 'list' }); await A.serve('B', { action: 'list' });
  away.delete('C');
  await rounds();
  away.clear();
  await rounds();
  const asked = async (one: typeof A, id: string) => (await one.sync())?.states?.filter(state => state.id === id).map(({ state, reach }) => [state, reach]);
  // The files were changed twice, so there is a question, but the accounts are no part of it.
  assert.deepEqual([await asked(A, 'B'), await asked(C, 'B')], [[['conflict', undefined]], [['conflict', undefined]]]);
  // After its update B finds its choice again, too.
  old.clear();
  await rounds();
  assert.equal((await reachIn(B)).reach.on.length, 2);
  assert.deepEqual(await asked(B, 'C'), [['conflict', undefined]]);
});

test('a choice is sent once to each computer, and again to one that lost it', async t => {
  const { A, B, hooks, rounds } = await net(t, 'A', 'B');
  let sent = 0;
  hooks.asked = async (_from, body) => { sent += JSON.stringify(body).split('"rest"').length - 1; };
  hooks.answered = (_from, _body, answer) => { sent += JSON.stringify(answer).split('"rest"').length - 1; };
  await A.share(['B'], on({ A: claude('default'), B: claude('client') }, none));
  await rounds();
  assert.ok(sent > 0);
  assert.equal(await B.where(), 'claude:client');
  await rounds(1);
  sent = 0;
  await rounds();
  assert.equal(sent, 0, 'both have it, so a mark is enough');
  await A.edit('two');
  await rounds();
  assert.deepEqual([await B.shared(), sent], ['two', 0], 'an edit does not change it');
  await A.share(undefined, on({ B: claude('work') }));
  await rounds();
  assert.equal(await B.where(), 'claude:work');
  assert.ok(sent > 0);
  await B.restart(async () => { const file = join(B.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); await rm(join(B.home, '.ftown/skill-sync'), { recursive: true, force: true }); });
  assert.equal((await B.sync())?.unknown, true);
  await rounds();
  assert.equal((await B.sync())?.unknown, undefined);
  assert.deepEqual((await reachIn(B)).reach, (await reachIn(A)).reach);
  await quiet(A, B);
});

test('when nobody can tell the lost choice, a person makes it again', async t => {
  const { A, C, away, old, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B', 'C']);
  await rounds();
  away.add('C');
  await A.share(undefined, on({ C: claude('home') }, none));
  old.add('B');
  await rounds(1);
  away.clear(); away.add('A');
  await rounds();
  assert.equal((await C.sync())?.unknown, true);
  const { links } = JSON.parse(await readFile(join(C.home, '.ftown/shared-skills.json'), 'utf8')).skills.pdf;
  assert.equal(links.length > 0, await C.where() !== '', 'the record still says which links are of ftown');
  assert.notEqual(await C.where(), '');
  old.clear();
  await C.now();
  await assert.rejects(C.share(undefined, on({ C: claude('default') })), /not known who gets/);
  await assert.rejects(C.share(undefined, on({ C: claude('default') }, none)), /Choose for every computer, also for A, B$/);
  await C.share(undefined, on({ A: none, B: none, C: claude('default') }, none));
  assert.equal(await C.where(), 'claude');
  assert.equal((await C.sync())?.unknown, undefined);
});

test('a choice for each computer waits for the update of an older one on the list', async t => {
  const { A, B, old, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B', 'C']);
  old.add('B');
  await rounds();
  await assert.rejects(A.plan({ action: 'share', ...on({ B: claude('client') }) }), (error: Error) => error.message.startsWith(`B has an ftown before ${SKILLS_PER_COMPUTER_SINCE}, `) && error.message.endsWith('Update B first, or leave it out'));
  away.add('B');
  await A.restart(async () => {});
  await assert.rejects(A.plan({ action: 'share', ...on({ B: claude('client') }) }), /Update B first, or leave it out/, 'off, and known from before');
  await A.share(['C'], on({ C: claude('home') }, none));
  await assert.rejects(A.plan({ action: 'share', computers: ['B', 'C'] }), /Update B first/, 'nor is it added later by hand');
  away.clear(); old.clear();
  await B.now(); await A.now();
  await A.share(['B', 'C'], on({ B: claude('client') }));
  await rounds();
  assert.equal(await B.where(), 'agents= claude= claude:work= claude:client', 'what it kept as its own when it was taken off stays');
});

test('two bridges on one home are one place: one choice, both on the list, both taken off', async t => {
  const { A, B, D, rounds } = await net(t, 'A', 'B', 'C', 'D=B');
  await A.share(['B']);
  await rounds();
  await A.share(['B', 'C'], on({ B: claude('client') }, none));
  await A.share(['A', 'B']);
  assert.deepEqual(await A.list(), ['A', 'B', 'D']);
  await A.share(undefined, on({ B: claude('work', 'client') }));
  assert.deepEqual((await reachIn(A)).reach.on.map((entry: { for: string[] }) => entry.for), [['B', 'D']], 'one choice for the home, whichever of the two was named');
  await A.share(undefined, on({ D: claude('client') }));
  await rounds();
  assert.deepEqual([await B.where(), await D.where()], ['claude:client', 'claude:client']);
  await A.edit('two');
  await rounds();
  assert.equal(await B.shared(), 'two');
  assert.deepEqual((await B.sync())?.home, ['B', 'D']);
  await A.share(['A']);
  assert.deepEqual(await A.list(), ['A']);
  await rounds();
  assert.deepEqual([await B.list(), await D.list()], [[], []]);
});

test('leaving out one of two bridges on a home says that nothing changes there, and naming one brings both', async t => {
  const { A, rounds } = await net(t, 'A', 'B', 'C', 'D=B');
  const nameOf = (id: string) => ({ A: 'Laptop', B: 'Studio', C: 'Office', D: 'Studio 2' })[id] ?? id;
  // Whether two bridges use one home is known once something was shared there.
  await A.share(['B', 'C']); await rounds();
  await A.share(['C']); await rounds();
  const first = await A.share(['C', 'B']);
  assert.deepEqual(first.sync?.homes, [{ for: ['B', 'D'], added: ['D'] }]);
  const text = skillSyncPlanText(first, nameOf);
  assert.ok(text.includes('Studio 2 gets it too: it uses the same home folder as Studio, so they count as one computer.'), text.join('\n'));
  assert.ok(text.includes('Computers: Laptop, Studio and Studio 2, Office.'), text.join('\n'));
  await rounds();
  const second = await A.plan({ action: 'share', computers: ['C', 'D'] });
  assert.equal(second.nothing, true);
  assert.deepEqual(skillHomeText(second.sync, nameOf), ['Nothing changes for Studio: it uses the same home folder as Studio 2, so they count as one computer. To take it off the list, leave out Studio and Studio 2.']);
  assert.deepEqual(await A.list(), ['A', 'B', 'C', 'D']);
  const off = await A.share(['C']);
  assert.ok(skillSyncPlanText(off, nameOf).includes('No longer synced, and keeps its copy: Studio and Studio 2.'), skillSyncPlanText(off, nameOf).join('\n'));
  assert.deepEqual(skillHomeText(off.sync, nameOf), []);
});

test('a list with only one of two bridges on a home does not end the skill there', async t => {
  const { A, B, D, away, rounds } = await net(t, 'A', 'B', 'D=B');
  away.add('D');
  await A.share(['B']);
  await rounds();
  assert.deepEqual(await A.list(), ['A', 'B']);
  away.clear();
  await D.now(); await D.now();
  await A.edit('two');
  await rounds();
  assert.equal(await D.shared(), 'two');
  assert.equal(await B.where(), 'agents claude claude:work claude:client');
  await quiet(A);
});

test('a home that turns out to have a second bridge follows the choice made for that one', async t => {
  const { A, B, D, away, rounds } = await net(t, 'A', 'B', 'D=B');
  away.add('D');
  await A.share(['B', 'D'], on({ D: claude('client') }, none));
  await rounds();
  assert.equal(await B.where(), '', 'nobody knows yet that it is the same home');
  away.clear();
  await rounds();
  assert.deepEqual([await B.where(), await D.where()], ['claude:client', 'claude:client']);
  await quiet(A);
});

test('moving leaves a copy alone in a folder that somebody who was chosen reads, too', async t => {
  const { A } = await net(t, 'A');
  await A.write('.agents/skills/pdf/SKILL.md', skill('one'));
  const change = { action: 'share', computers: 'here', move: true, chosen: { on: [{ for: ['A'], choice: { harnesses: ['codex'], accounts: { codex: ['cx'] } } }] } } as const;
  const plan = await A.plan(change as never);
  assert.deepEqual(plan.left.map(({ path, reason }) => [path, reason]), [['~/.agents/skills/pdf', 'not everybody who reads this folder was chosen']]);
  await A.share('here', { move: true, chosen: change.chosen as never });
  assert.equal(await A.where(), 'agents= codex:cx');
});

test('a folder that two harnesses read gets no link when only one of them was chosen', async t => {
  const { A } = await net(t, 'A');
  await A.write('bin/opencode', '#!/bin/sh\n', 0o755);
  // OpenCode reads the folder of Claude, too.
  const plan = await A.plan({ action: 'share', computers: 'here', chosen: { on: [{ for: ['A'], choice: { harnesses: ['opencode'], accounts: {} } }] } });
  assert.deepEqual(plan.steps.filter(step => step.path.startsWith('~/.claude')), []);
  assert.deepEqual(plan.left.map(({ path, reason }) => [path, reason]), [['~/.claude/skills/pdf', 'not everybody who reads this folder was chosen']]);
});

test('two different choices for the bridges of one home: that home asks and changes nothing', async t => {
  const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C', 'D=B');
  away.add('D'); away.add('C');
  await rounds();
  await A.share(['B', 'C', 'D'], on({ B: claude('client'), D: claude('work') }, none));
  await rounds();
  away.clear();
  await rounds();
  const before = await B.where();
  assert.equal((await B.sync())?.unknown, true);
  await rounds();
  assert.equal(await B.where(), before);
  await B.share(undefined, on({ B: claude('work') }));
  await rounds();
  assert.equal(await B.where(), 'claude:work');
  await quiet(A, C);
});

test('a computer that was taken off the list and comes back does not get its old accounts again', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B', 'C'], on({ B: claude('client'), C: claude('home') }, none));
  await rounds();
  await A.share(['C']);
  await rounds();
  assert.deepEqual((await reachIn(A)).reach.on.map((entry: { for: string[] }) => entry.for), [['C']]);
  await A.share(['B', 'C']);
  await rounds();
  assert.equal((await A.sync())!.perComputer!.on.some(entry => entry.for.includes('B')), false);
  assert.equal(await B.shared(), 'one');
});

test('the same choice made twice apart is no question, and the next one is over both', async t => {
  const { A, B, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all', on({}, none));
  await rounds();
  away.add('B');
  await A.share(undefined, on({ C: claude('home') }));
  await B.share(undefined, on({ C: claude('home') }));
  away.clear();
  await rounds();
  await quiet(A, B);
  assert.equal((await reachIn(A)).reach.set.length, 2);
  await A.share(undefined, on({ C: null }));
  await rounds();
  await quiet(A, B);
  assert.deepEqual([(await reachIn(B)).reach.set.length, (await reachIn(B)).reach.on], [1, []]);
});

test('an edit and a choice made apart are joined', async t => {
  const { A, B, away, rounds } = await net(t, 'A', 'B');
  await A.share(['B'], on({}, claude('default')));
  await rounds();
  away.add('B');
  await B.edit('two');
  await A.share(undefined, on({ B: claude('client') }));
  await B.now();
  away.clear();
  await rounds();
  await quiet(A, B);
  assert.deepEqual([await A.shared(), await B.where()], ['two', 'claude:client']);
});

test('a choice per computer meets a backup that was put back: one question, one answer', async t => {
  const { A, B, away, rounds } = await net(t, 'A', 'B');
  await A.share(['B'], on({}, none));
  await rounds();
  const restore = await A.backup();
  await A.share(undefined, on({ B: claude('client') }));
  await rounds();
  away.add('A');
  await restore();
  await A.share(undefined, on({ B: claude('work') }));
  away.clear();
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  assert.equal(await B.where(), 'claude:client');
  await A.pick('here');
  await rounds();
  await quiet(A, B);
  assert.equal(await B.where(), 'claude:work');
});

test('a person who chooses the same for all computers replaces the choice for each one', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  await A.share(['B'], on({ B: claude('client') }, none));
  await rounds();
  await assert.rejects(A.plan({ action: 'share', accounts: ['work'] }), /choice of its own for each computer/);
  await A.share(undefined, { harnesses: 'all', accounts: 'all' });
  await rounds();
  assert.equal(await B.where(), 'agents claude claude:work claude:client');
  assert.equal((await B.sync())?.perComputer, undefined);
});

test('a new choice for computers added later leaves those on the list as they are, also one that followed the rest', async t => {
  const { A, B, C, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all', on({ A: claude('private') }, claude('work', 'home')));
  await rounds();
  assert.deepEqual([await B.where(), await C.where()], ['claude:work', 'claude:home']);
  await C.share(undefined, on({ B: claude('client') }));
  await rounds();
  await A.share(undefined, { chosen: { later: none, on: [] } });
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where()], ['claude= claude:private', 'claude:client', 'claude:home']);
  const { rest, on: own } = (await A.sync())!.perComputer!;
  assert.deepEqual([rest, own.map(entry => entry.for)], [none, [['A'], ['B'], ['C']]]);
  await quiet(A, B, C);
});

test('a choice for one computer keeps what the others had when it was one list for all', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  await A.share(['B'], { accounts: ['work'] });
  await rounds();
  await A.share(undefined, { chosen: { later: none, on: [{ for: ['A'], choice: claude('work', 'private') }] } });
  await rounds();
  assert.deepEqual([await A.where(), await B.where()], ['claude= claude:work claude:private', 'claude:work']);
});

test('a choice for a computer that the skill does not go to is refused by name, not dropped', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B', 'C');
  const plan = (more: Partial<SkillChangeRequest>) => A.plan({ action: 'share', ...more });
  const text = /pdf does not go to B, so nobody there would get it\. Add that computer too, or leave its accounts out/;
  await assert.rejects(plan(on({ B: claude('client') })), text);
  await assert.rejects(plan({ computers: ['C'], ...on({ B: claude('client') }) }), text);
  await assert.rejects(plan({ computers: 'here', ...on({ A: claude('work'), B: claude('client') }) }), text);
  await A.share(['C']);
  await assert.rejects(plan(on({ B: claude('client') })), text);
  await A.share(['B', 'C'], on({ B: claude('client') }));
  await rounds();
  assert.equal(await B.where(), 'claude:client');
});

test('a computer whose version was never heard is asked before a choice for each computer, whoever chooses', async t => {
  for (const [chooser, other] of [['A', 'B'], ['B', 'A']] as const) {
    const all = await net(t, 'A', 'B');
    await all[chooser].write('.claude/skills/pdf/SKILL.md', skill('one'));
    all.old.add(other);
    for (let round = 0; round < 4; round++) { await all.A.tick(); await all.B.tick(); }
    const plan = () => all[chooser].plan({ action: 'share', computers: [other], ...on({ [chooser]: claude('work'), [other]: claude('work') }, none) });
    await assert.rejects(plan(), new RegExp(`${other} has an ftown before`), `${chooser} chooses`);
    all.old.clear();
    assert.equal((await plan()).nothing, false, 'after its update');
    all.away.add(other);
    assert.equal((await plan()).nothing, false, 'one that is off counts by what it last said');
  }
});

test('a home with two bridges goes on the list as a whole, also when one of them shares', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B', 'C', 'D=B');
  // Whether two bridges use one home is known once something was shared there.
  await A.share(['B', 'C']); await rounds();
  await B.share(['A', 'C']);
  assert.deepEqual(await B.list(), ['A', 'B', 'C', 'D']);
  await B.write('.claude/skills/other/SKILL.md', skill('x').replace('name: pdf', 'name: other'));
  const answer = await B.ask({ action: 'share', name: 'other', computers: ['A', 'C'] }) as import('./skills-protocol.js').SkillChangeAnswer;
  assert.deepEqual([...answer.sync!.computers as string[]].sort(), ['A', 'B', 'C', 'D']);
});

test('a choice for computers added later leaves alone one on the list that is paired only with another computer', async t => {
  for (const list of [['A', 'B', 'C'], 'all'] as const) {
    const { A, B, C, gone, rounds } = await net(t, 'A', 'B', 'C');
    gone.add('A C').add('C A');
    await B.write('.claude/skills/pdf/SKILL.md', skill('one'));
    await B.share(list as 'all' | string[]);
    await rounds();
    const had = await C.where();
    assert.equal(had, 'agents claude claude:home');
    // With a list the engine knows by itself who is on it; with all of them the page names those it sees.
    await A.share(undefined, { chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }] }, ...(list === 'all' && { shows: ['A', 'B', 'C'] }) });
    await rounds();
    assert.deepEqual([await A.where(), await C.where()], ['claude:work', had], String(list));
    await A.share(undefined, { chosen: { on: [{ for: ['C'], choice: claude('home') }] }, ...(list === 'all' && { shows: ['A', 'C'] }) });
    await rounds();
    assert.equal(await C.where(), 'claude:home', 'and it can be chosen for from there');
    await quiet(A, B, C);
  }
});

test('a lost choice is asked for on every computer the skill goes to, also one that is paired only with another', async t => {
  for (const list of [['A', 'B', 'C'], 'all'] as const) for (const known of list === 'all' ? [true, false] : [false]) {
    const { A, B, C, gone, away, rounds } = await net(t, 'A', 'B', 'C');
    gone.add('A C').add('C A');
    await B.write('.claude/skills/pdf/SKILL.md', skill('one'));
    await B.share(list as 'all' | string[], on({ A: claude('work'), B: claude('client') }, none));
    await C.now(); await rounds();
    await C.share(undefined, on({ C: claude('home') }));
    await rounds();
    away.add('B').add('C');
    await A.restart(async () => { const file = join(A.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); await rm(join(A.home, '.ftown/skill-sync'), { recursive: true, force: true }); });
    // Without what the page sees, the numbers of the version still tell that C changed this skill.
    const choose = (choices: Record<string, SkillAllowed>) => ({ chosen: { later: none, on: Object.entries(choices).map(([id, choice]) => ({ for: [id], choice })) }, ...(known && { shows: ['A', 'B', 'C'] }) });
    const text = `${list} ${known}`;
    await assert.rejects(A.plan({ action: 'share', ...choose({ A: claude('work'), B: claude('client') }) }), /Choose for every computer, also for C/, text);
    away.clear();
    await A.share(undefined, choose({ A: claude('work'), B: claude('client'), C: claude('home') }));
    await rounds();
    assert.equal(await C.where(), 'claude:home', text);
  }
});

test('says when it is not known whether a computer can take a choice of accounts', async t => {
  const { A, B, gone, rounds } = await net(t, 'A', 'B', 'C');
  gone.add('A C').add('C A');
  await B.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await B.share(['A', 'C']);
  await rounds();
  const plan = await A.plan({ action: 'share', ...on({ A: claude('work') }) });
  assert.deepEqual(plan.sync?.unsure, ['C']);
  assert.ok(skillSyncPlanText(plan, id => id === 'C' ? 'Office' : id).includes('Not known whether Office can take this choice. An ftown before ' + SKILLS_PER_COMPUTER_SINCE + ' gives the skill to fewer accounts, never to more.'));
  assert.equal((await A.plan({ action: 'share', harnesses: ['claude'], accounts: 'all' })).sync?.unsure, undefined);
});

test('from all computers to chosen ones, also when one of them is paired only with another', async t => {
  const { A, B, C, gone, rounds } = await net(t, 'A', 'B', 'C');
  gone.add('A C').add('C A');
  await B.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await B.share('all');
  await C.now(); await rounds(); await C.edit('two'); await rounds();
  await A.share(['B', 'C']);
  await rounds();
  assert.deepEqual(await C.list(), ['A', 'B', 'C']);
  await quiet(A, B, C);
});

test('from a list to all computers, one that was taken off and that nobody sees here gets only what is chosen for computers added later', async t => {
  const { A, B, C, gone, rounds } = await net(t, 'A', 'B', 'C');
  gone.add('A C').add('C A');
  await B.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await B.share(['A', 'C']);
  await C.now(); await rounds(); await C.edit('two'); await rounds();
  await B.share(['A']);
  await rounds();
  for (const path of ['.claude/skills/pdf', '.claude-home/skills/pdf', '.agents/skills/pdf']) await rm(join(C.home, path), { recursive: true, force: true });
  await rounds();
  assert.equal(await C.where(), '');
  await A.share('all', { chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }] }, shows: ['A', 'B'] });
  await rounds();
  assert.deepEqual([await A.where(), await C.where()], ['claude:work', '']);
  await quiet(A, B, C);
});

test('a lost choice: the plan tells of a computer that had the skill and that the page does not show', async t => {
  const { A, B, C, gone, away, rounds } = await net(t, 'A', 'B', 'C');
  gone.add('A C').add('C A');
  await B.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await B.share('all', on({ A: claude('work'), B: claude('client') }, none));
  await C.now(); await rounds();
  await C.share(undefined, on({ C: claude('home') }));
  await rounds();
  const choice = { action: 'share' as const, chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }, { for: ['B'], choice: claude('client') }] }, shows: ['A', 'B'] };
  const line = 'Not on this page: one more computer that may have it. It gets what you choose for computers added later.';
  // As long as the choice is known, that computer keeps its own.
  const kept = await A.plan({ action: 'share', chosen: { ...choice.chosen, later: claude('work') }, shows: ['A', 'B'] });
  assert.deepEqual(kept.sync?.unshown, [{ names: [], more: 1, what: 'keeps' }]);
  away.add('B').add('C');
  await A.restart(async () => { const file = join(A.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); await rm(join(A.home, '.ftown/skill-sync'), { recursive: true, force: true }); });
  const plan = await A.plan(choice);
  assert.deepEqual(plan.sync?.unshown, [{ names: [], more: 1, what: 'later' }]);
  assert.ok(skillSyncPlanText(plan, id => id).includes(line));
});

test('from a list to all computers, with a paired one that the page does not show and that is not on the list', async t => {
  const { A, B, C, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B']);
  await rounds();
  // It may have the skill from elsewhere, and nothing is stored for a computer that nobody spoke of.
  const each = { chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }] } };
  await assert.rejects(A.plan({ action: 'share', computers: 'all', ...each, shows: ['A', 'B'] }), /This page does not show C, so ftown cannot tell what would change there\n/);
  assert.equal(await C.where(), '');
  const plan = await A.plan({ action: 'share', computers: 'all', harnesses: 'all', accounts: 'all', shows: ['A', 'B'] });
  assert.ok(skillSyncPlanText(plan, id => id).includes('Not on this page: C. It gets it too, in all its harnesses and accounts.'));
  await A.share('all', { ...each, shows: ['A', 'B', 'C'] });
  await rounds();
  assert.deepEqual([await A.where(), await C.where()], ['claude:work', '']);
  await quiet(A, B, C);
});

test('a lost choice, said for every computer by name: nobody is reported as not shown, and a page that misses one is told so', async t => {
  const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await A.share('all', on({ A: claude('work'), B: claude('client'), C: claude('home') }, none));
  await rounds();
  await C.edit('two'); await rounds();
  away.add('B').add('C');
  await A.restart(async () => { const file = join(A.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); await rm(join(A.home, '.ftown/skill-sync'), { recursive: true, force: true }); });
  await assert.rejects(A.plan({ action: 'share', chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }, { for: ['B'], choice: claude('client') }] }, shows: ['A', 'B'] }), /This page does not show C, .*\nC is gone for good: take it off the list, or end its pairing$/s);
  const plan = await A.plan({ action: 'share', ...on({ A: claude('work'), B: claude('client'), C: claude('home') }, none) });
  assert.equal(plan.sync?.unshown, undefined);
});

test('a computer that is known only from the history: chosen by name it is not reported as not shown, by a page or the command line', async t => {
  for (const lost of [true, false]) {
    const { A, B, C, gone, away, rounds } = await net(t, 'A', 'B', 'C');
    gone.add('A C').add('C A');
    await A.share('all', on({ A: claude('default') }, everybody));
    await rounds();
    await C.edit('two');
    await rounds();
    if (lost) {
      away.add('B').add('C');
      await A.restart(async () => { const file = join(A.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); await rm(join(A.home, '.ftown/skill-sync'), { recursive: true, force: true }); });
    }
    const named = { action: 'share' as const, ...on({ A: claude('default', 'work'), B: claude('client'), C: claude('home') }, none) };
    assert.equal(await unshown(A, { ...named, shows: ['A', 'B'] }), undefined, 'chosen by name on the page');
    assert.equal(await unshown(A, named), undefined, 'on the command line');
    assert.equal((await unshown(A, { action: 'share', chosen: { later: none, on: named.chosen!.on.slice(0, 2) }, shows: ['A', 'B'] }) as Array<{ more: number }>)[0].more, 1, 'not chosen: told');
  }
});

test('two lists grow apart: a choice for later computers does not take the skill from one that only the other one knows', async t => {
  const { A, B, C, gone, away, rounds } = await net(t, 'A', 'B', 'C');
  gone.add('A C').add('C A');
  await A.share(['B'], on({}, everybody));
  await rounds();
  away.add('A');
  await B.share('all');
  await rounds();
  const had = await C.where();
  assert.equal(had, 'agents claude claude:home');
  away.clear(); away.add('B');
  await A.share('all', { chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }] }, shows: ['A', 'B'] });
  away.clear();
  await rounds();
  assert.equal(await C.where(), had);
  assert.ok([...Object.values(await A.states()), ...Object.values(await B.states())].includes('conflict'), 'a person is asked');
  await B.pick('here');
  await rounds();
  assert.equal(await C.where(), had);
  await quiet(A, B, C);
});

test('for later here, for all others there, made apart: a question, and the answer is what was picked', async t => {
  for (const pick of ['here', 'A']) {
    const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
    await A.share('all', on({ A: claude('work') }, everybody));
    await rounds();
    away.add('A');
    await B.share(undefined, { chosen: { rest: none, on: [] } });
    await rounds();
    assert.equal(await C.where(), '');
    away.clear(); away.add('B').add('C');
    await A.share(undefined, { chosen: { later: none, on: [] }, shows: ['A', 'B', 'C'] });
    away.clear();
    await rounds();
    assert.equal(await C.where(), '', 'nobody gave it back');
    assert.equal((await B.states()).A, 'conflict');
    await B.pick(pick);
    await rounds();
    assert.equal(await C.where(), pick === 'here' ? '' : 'agents claude claude:home');
    await quiet(A, B, C);
  }
});

const unshown = async (computer: { plan(value: any): Promise<{ sync?: { unshown?: unknown } }> }, value: object) => (await computer.plan(value)).sync?.unshown;

test('a page that is behind changes nothing and gets no plan, whatever it asks for', async t => {
  const { A, B, rounds } = await net(t, 'A', 'B');
  const mark = async () => (await A.sync())?.mark;
  await A.share('all', on({ B: claude('client') }, everybody));
  await rounds();
  const old = await mark(), saw = { mark: old!, shows: [['A'], ['B']] };
  assert.ok(old);
  await A.edit('two');
  assert.equal(await mark(), old, 'an edit of a file is no other choice');
  await rounds();
  await B.share(undefined, on({ B: claude('work') }));
  await rounds();
  assert.notEqual(await mark(), old);
  for (const change of [{ action: 'share', ...on({ A: none }) }, { action: 'share', harnesses: 'all', accounts: 'all' }, { action: 'share', computers: ['B'] }, { action: 'unshare' }, { action: 'unshare', everywhere: true }, { action: 'remove', everywhere: true }] as Array<Omit<SkillChangeRequest, 'name'>>) {
    await assert.rejects(A.ask({ name: 'pdf', ...change, saw }), { message: SKILL_CHANGED });
    await assert.rejects(A.ask({ name: 'pdf', ...change, saw: { ...saw, mark: null } }), { message: SKILL_CHANGED });
  }
  assert.deepEqual([await A.where(), await B.where()], ['agents claude claude:work claude:private', 'claude:work']);
  // The same choice again is the same mark: nothing is behind.
  await B.share(undefined, on({ B: claude('client') }));
  await rounds();
  assert.equal(await mark(), old);
  await A.ask({ name: 'pdf', action: 'share', ...on({ A: none }), saw });
});

test('a pick: the other version has changed since the page read it', async t => {
  const { A, B, away, rounds } = await net(t, 'A', 'B');
  await A.share('all');
  await rounds();
  away.add('B');
  await A.share(undefined, on({ B: claude('work') }));
  await B.share(undefined, on({ B: claude('client') }));
  away.clear();
  await rounds();
  const sync = (await A.sync())!, other = sync.states.find(state => state.id === 'B')!.mark!, saw = { mark: sync.mark!, other, shows: [['A'], ['B']] };
  assert.ok(other);
  await A.ask({ name: 'pdf', action: 'share', pick: 'B', saw });
  await B.share(undefined, on({ B: none }));
  await rounds();
  await assert.rejects(A.ask({ name: 'pdf', action: 'share', pick: 'B', saw }), { message: SKILL_CHANGED });
  assert.equal((await A.states()).B, 'conflict');
});

test('a choice made between the plan and the yes: the yes changes nothing, also when the other bridge of the home made it', async t => {
  for (const by of ['A', 'D'] as const) {
    const all = await net(t, 'A', 'B', 'D=A'), { A, B, rounds } = all;
    await A.share('all');
    await rounds();
    const change = { name: 'pdf', action: 'share', ...on({ B: none }), saw: { mark: (await A.sync())!.mark!, shows: [['A', 'D'], ['B']] } } as SkillChangeRequest;
    const plan = await A.ask(change) as { digest: string };
    await all[by].share(undefined, on({ B: claude('client') }));
    const answer = await A.ask({ ...change, expect: plan.digest }).then(done => (done as { done?: boolean }).done, (error: Error) => error.message);
    assert.equal(answer, SKILL_CHANGED);
    // Without what a page saw, as on the command line, the plan itself is compared.
    const { saw: _, ...line } = change;
    assert.notEqual(await A.ask({ ...line, expect: plan.digest }).then(done => (done as { done?: boolean }).done, () => false), true);
    await rounds();
    assert.equal(await B.where(), 'claude:client');
  }
});

test('a computer that is hidden from the page and paired between the plan and the yes: the yes changes nothing', async t => {
  const { A, C, gone, rounds } = await net(t, 'A', 'B', 'C');
  gone.add('A C').add('C A').add('B C').add('C B');
  const change = { name: 'pdf', action: 'share', computers: 'all', saw: { mark: null, shows: [['A'], ['B']] } } as SkillChangeRequest;
  const plan = await A.ask(change) as { digest: string };
  gone.clear();
  assert.notEqual(await A.ask({ ...change, expect: plan.digest }).then(done => (done as { done?: boolean }).done, () => false), true);
  await rounds();
  assert.deepEqual([await A.list(), await C.where()], [[], '']);
  assert.deepEqual((await A.ask(change) as { sync?: { unshown?: unknown } }).sync?.unshown, [{ names: ['C'], more: 0, what: 'gets' }]);
});

test('one more line about a computer that the page does not show, between the plan and the yes: the yes is not for that', async t => {
  const changes: Array<[Omit<SkillChangeRequest, 'name'>, string]> = [[{ action: 'remove', everywhere: true }, 'deleted'], [{ action: 'unshare', everywhere: true }, 'stops'], [{ action: 'share', computers: ['A', 'B'] }, 'stops'], [{ action: 'share', harnesses: ['claude'], accounts: 'all' }, 'later']];
  for (const [change, what] of changes) {
    const { A, C, gone, rounds } = await net(t, 'A', 'B', 'C');
    await A.share('all');
    await rounds();
    const had = await C.where();
    for (const id of ['A', 'B']) gone.add(`${id} C`).add(`C ${id}`);
    const request = { name: 'pdf', ...change, saw: { mark: (await A.sync())!.mark!, shows: [['A'], ['B']] } } as SkillChangeRequest;
    const plan = await A.ask(request) as { digest: string; sync?: { unshown?: unknown } };
    assert.deepEqual(plan.sync?.unshown, [{ names: [], more: 1, what }], 'only heard of');
    gone.clear();
    assert.notEqual(await A.ask({ ...request, expect: plan.digest }).then(done => (done as { done?: boolean }).done, () => false), true, `${change.action}: ${what}`);
    await rounds();
    assert.equal(await C.where(), had);
    assert.deepEqual((await A.ask(request) as { sync?: { unshown?: unknown } }).sync?.unshown, [{ names: ['C'], more: 0, what }]);
  }
});

test('everybody, from a page that does not show one: its own choice stays, without one it is named and gets it', async t => {
  const { A, B, C, rounds } = await net(t, 'A', 'B', 'C');
  const all = { action: 'share', harnesses: 'all', accounts: 'all' } as const, shows = ['A', 'B'];
  await A.share('all', on({ A: claude('work'), C: none }, claude('work')));
  await rounds();
  assert.deepEqual(await unshown(A, { ...all, shows }), [{ names: ['C'], more: 0, what: 'keeps' }]);
  await A.share(undefined, { harnesses: 'all', accounts: 'all', shows });
  await rounds();
  assert.deepEqual([await A.where(), await B.where(), await C.where()], ['agents claude claude:work claude:private', 'agents claude claude:work claude:client', '']);
  // Shown: it is reset, and nobody is reported as not shown.
  assert.equal(await unshown(A, { ...all, shows: ['A', 'B', 'C'] }), undefined);
  await A.share(undefined, { harnesses: 'all', accounts: 'all', shows: ['A', 'B', 'C'] });
  await rounds();
  assert.equal(await C.where(), 'agents claude claude:home');
  await A.share('all', on({ A: claude('work'), C: null }, none));
  await rounds();
  assert.equal(await C.where(), '');
  assert.deepEqual(await unshown(A, { ...all, shows }), [{ names: ['C'], more: 0, what: 'gets' }]);
  await quiet(A, B, C);
});

test('first share, off the list, end and delete everywhere, pick: the plan names one that the page does not show', async t => {
  const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
  const shows = ['A', 'B'], named = (what: string) => [{ names: ['C'], more: 0, what }];
  assert.deepEqual(await unshown(A, { action: 'share', computers: 'all', shows }), named('gets'));
  assert.deepEqual(await unshown(A, { action: 'share', computers: 'all', harnesses: ['claude'], accounts: 'all', shows }), named('later'), 'not all of its harnesses');
  await A.share(['B']);
  await rounds();
  assert.deepEqual(await unshown(A, { action: 'share', computers: 'all', shows }), named('gets'));
  await A.share('all');
  await rounds();
  assert.deepEqual(await unshown(A, { action: 'share', computers: ['A', 'B'], shows }), named('stops'));
  assert.deepEqual(await unshown(A, { action: 'unshare', everywhere: true, shows }), named('stops'));
  assert.deepEqual(await unshown(A, { action: 'remove', everywhere: true, shows }), named('deleted'));
  // Only here: nothing happens elsewhere, so there is nobody to name.
  assert.equal(await unshown(A, { action: 'unshare', shows }), undefined);
  away.add('B');
  await A.edit('a');
  await B.edit('b');
  away.clear();
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  assert.deepEqual(await unshown(A, { action: 'share', pick: 'here', shows }), named('version'));
  for (const more of [{ action: 'share', computers: 'all' }, { action: 'remove', everywhere: true }]) assert.equal(await unshown(A, { ...more, shows: ['A', 'B', 'C'] }), undefined);
  await quiet();
  assert.ok(await C.has());
});

test('a computer that the page shows was given another choice there, and nobody has heard of it: a question, nobody loses it unasked', async t => {
  const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
  const shows = ['A', 'B', 'C'];
  await A.share('all', on({ C: none }, everybody));
  await rounds();
  assert.equal(await C.where(), '');
  away.add('C');
  await C.share(undefined, { ...on({ C: claude('home') }), shows });
  const had = await C.where();
  assert.equal(had, 'claude:home');
  await A.share(undefined, { ...on({ C: claude() }), shows });
  await A.share(undefined, { ...on({ C: claude('default') }), shows });
  await rounds();
  away.clear();
  await rounds();
  assert.equal(await C.where(), had);
  assert.equal((await C.states()).A, 'conflict');
  await C.pick('here');
  await rounds();
  assert.equal(await C.where(), had);
  await quiet(A, B, C);
});

test('a choice only for later, passed on by a computer with 0.30.138: nobody loses it', async t => {
  const { A, B, C, away, gone, plainChoice, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  const had = await C.where();
  gone.add('A C').add('C A');
  plainChoice.add('B');
  // Nobody can choose for each computer while B is on the list, so it was chosen before B got the older version.
  plainChoice.clear(); away.add('B').add('C');
  await A.share(undefined, { chosen: { later: none, on: [] }, shows: ['A', 'B', 'C'] });
  plainChoice.add('B'); away.clear();
  await rounds();
  await B.edit('two');
  await rounds();
  assert.equal(await C.where(), had, 'C cannot know the choice yet, and changes no link');
  assert.equal(await C.shared(), 'two');
  gone.clear();
  await rounds();
  assert.equal(await C.where(), had);
  plainChoice.clear();
  await rounds();
  for (const one of [A, B, C]) assert.deepEqual((await reachIn(one)).reach.on.map((entry: { for: string[] }) => entry.for), [['A'], ['B'], ['C']]);
  await quiet(A, B, C);
});

test('two bridges on one home that this computer is paired with neither of: a page that knows the home chooses for it as a whole', async t => {
  const { A, B, C, D, gone, rounds } = await net(t, 'A', 'B', 'C', 'D=C');
  for (const id of ['C', 'D']) gone.add(`A ${id}`).add(`${id} A`);
  await A.share('all');
  await rounds();
  assert.equal(await C.where(), 'agents claude claude:home');
  await A.share(undefined, { chosen: { later: none, on: [{ for: ['D'], choice: claude('home') }] }, shows: ['A', 'B', ['C', 'D']] });
  assert.deepEqual((await reachIn(A)).reach.on.find((entry: { for: string[] }) => entry.for.includes('D')).for, ['C', 'D']);
  await rounds();
  assert.deepEqual([await C.where(), await D.where()], ['claude:home', 'claude:home']);
  for (const one of [C, D]) assert.equal((await one.sync())?.unknown, undefined);
  await quiet(A, B);
  for (const one of [C, D]) assert.ok(!Object.values(await one.states()).includes('conflict'));
});

test('only the list goes to all computers: refused, too, when there is a choice for each one and the page does not show a paired one', async t => {
  const { A, B, C, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B'], on({ A: claude('work'), B: claude('client') }, none));
  await rounds();
  await assert.rejects(A.plan({ action: 'share', computers: 'all', shows: ['A', 'B'] }), /This page does not show C, .*\nChoose single computers instead of all\n.*\nC is gone for good: end its pairing$/s);
  // Said for everybody, or by a page that shows it, or with the same list: nothing is unknown.
  assert.deepEqual(await unshown(A, { action: 'share', computers: 'all', harnesses: 'all', accounts: 'all', shows: ['A', 'B'] }), [{ names: ['C'], more: 0, what: 'gets' }]);
  assert.equal(await unshown(A, { action: 'share', computers: ['A', 'B'], shows: ['A', 'B'] }), undefined);
  await A.share('all', { shows: ['A', 'B', 'C'] });
  await rounds();
  assert.equal(await C.where(), '');
  await quiet(A, B, C);
});

test('a pick: what a computer gets that the page does not show follows the list of the picked version', async t => {
  const { A, B, C, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  away.add('B');
  await A.edit('a');
  await B.edit('b');
  await A.share(undefined, { harnesses: ['claude'], accounts: 'all' });
  await B.share(['A', 'B']);
  away.clear();
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  const shows = ['A', 'B'];
  assert.deepEqual(await unshown(A, { action: 'share', pick: 'B', shows }), [{ names: ['C'], more: 0, what: 'stops' }]);
  assert.deepEqual(await unshown(A, { action: 'share', pick: 'here', shows }), [{ names: ['C'], more: 0, what: 'version' }]);
  await C.serve('A', { action: 'list' });
});

test('everybody, with a hidden computer that keeps its own choice, is a choice for each computer: an older one that comes onto the list is refused', async t => {
  const { A, B, C, D, plainChoice, rounds } = await net(t, 'A', 'B', 'C', 'D');
  await A.share(['B', 'C'], on({ C: claude('home') }, everybody));
  await rounds();
  plainChoice.add('D');
  for (const id of ['A', 'B', 'C'] as const) await ({ A, B, C })[id].now();
  const all = { action: 'share', computers: ['B', 'C', 'D'], harnesses: 'all', accounts: 'all' } as const;
  await assert.rejects(A.plan({ ...all, computers: [...all.computers], shows: ['A', 'B', 'D'] }), /^SkillRefused: D has an ftown before|^D has an ftown before|D has an ftown before/);
  // With C on the page it is one choice for all, which D knows.
  assert.ok((await A.plan({ ...all, computers: [...all.computers], shows: ['A', 'B', 'C', 'D'] })).sync);
  assert.equal(await D.where(), '');
});

test('later: nobody, said on a computer that has never heard of a third one with the skill: that one keeps it and is asked', async t => {
  for (const [who, pick] of [['C', 'here'], ['C', 'B'], ['B', 'here'], ['B', 'C']] as const) {
    const { A, B, C, gone, away, rounds } = await net(t, 'A', 'B', 'C');
    gone.add('A C').add('C A'); away.add('C');
    await A.share('all');
    await rounds();
    away.clear(); away.add('A');
    await rounds();
    const had = await C.where();
    assert.equal(had, 'agents claude claude:home');
    const plan = await A.plan({ action: 'share', chosen: { later: none, on: [] }, shows: ['A', 'B'] });
    assert.deepEqual([plan.goesTo!.on.flatMap(entry => entry.for), plan.sync?.unshown], [['A', 'B'], undefined]);
    await A.share(undefined, { chosen: { later: none, on: [] }, shows: ['A', 'B'] });
    away.clear();
    await rounds();
    assert.equal(await C.where(), had, 'nobody said it, and no plan named it');
    assert.equal((await C.states()).B, 'conflict');
    const one = who === 'C' ? C : B;
    await one.pick(pick);
    await rounds();
    await quiet(A, B, C);
    const keeps = (who === 'C') === (pick === 'here');
    assert.equal(await C.where(), keeps ? had : '');
    assert.equal(await B.where(), 'agents claude claude:work claude:client', 'the others have the same with both');
  }
});

test('two of three have an open question, and the third one knows only one of the choices', async t => {
  const { A, B, C, gone, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all', on({}, none));
  await rounds();
  gone.add('B C').add('C B'); away.add('B');
  await A.share(undefined, on({ C: claude('home') }));
  await rounds();
  await B.share(undefined, on({ B: claude('client') }));
  away.clear();
  await rounds();
  assert.deepEqual([(await A.states()).B, (await C.states()).A, await B.where(), await C.where()], ['conflict', 'same', 'claude:client', 'claude:home']);
  await C.share(undefined, on({ A: claude('work') }));
  await rounds();
  assert.deepEqual([(await A.states()).B, await A.where()], ['conflict', 'claude= claude:work'], 'what came of the one is still against the other');
  await A.pick('B');
  await rounds();
  await quiet(A, B, C);
  assert.deepEqual([await A.where(), await B.where(), await C.where()], ['claude=', 'claude:client', '']);
});

test('off the list here, another choice there, made apart: a question', async t => {
  const { A, B, away, rounds } = await net(t, 'A', 'B', 'C');
  await A.share('all', on({}, none));
  await rounds();
  away.add('B');
  await A.share(['C']);
  await B.share(undefined, on({ B: claude('client') }));
  away.clear();
  await rounds();
  assert.equal(await B.where(), 'claude:client');
  assert.equal((await A.states()).B, 'conflict');
  await A.pick('B');
  await rounds();
  await quiet(A, B);
  assert.equal((await A.sync())!.computers, 'all');
});

test('a lost choice and only another list: refused for a hidden computer; an earlier version replaces its files, and the plan says so', async t => {
  const { A, B, C, rounds } = await net(t, 'A', 'B', 'C');
  await A.share(['B'], on({ B: claude('client') }, everybody));
  await rounds();
  await B.now();
  const file = join(A.home, '.ftown/shared-skills.json');
  await A.restart(async () => { const record = JSON.parse(await readFile(file, 'utf8')); delete record.sync.pdf.reach; delete record.sync.pdf.before; await writeFile(file, JSON.stringify(record)); await rm(join(A.home, '.ftown/skill-sync'), { recursive: true, force: true }); });
  await assert.rejects(A.plan({ action: 'share', computers: 'all', shows: ['A', 'B'] }), /This page does not show C/);
  await rounds();
  await A.share('all');
  await rounds();
  // A copy of the version before goes to the backup when that of another computer takes its place.
  await B.edit('two');
  await B.now();
  await rounds();
  const backup = (await A.plan({ action: 'backups' }) as unknown as { versions: Array<{ id: string }> }).versions[0].id;
  assert.deepEqual(await unshown(A, { action: 'share', backup, shows: ['A', 'B'] }), [{ names: ['C'], more: 0, what: 'version' }]);
  assert.ok(await C.has());
});

test('an edit and one choice for all computers, made apart, are joined as well', async t => {
  for (const first of ['A', 'B'] as const) {
    const net = await networkWith(t, ACCOUNTS, 'A', 'B'), { A, B, away, rounds } = net;
    await A.share('all');
    await rounds();
    away.add('B');
    await net[first].edit('two');
    await net[first === 'A' ? 'B' : 'A'].share(undefined, { harnesses: ['claude'], accounts: ['default'] });
    await net[first].now();
    away.clear();
    await rounds();
    await quiet(A, B);
    assert.deepEqual([await A.where(), await B.where(), await A.shared(), await B.shared()], ['claude', 'claude', 'two', 'two']);
  }
});

/** Who is paired with whom: only neighbours in this row. */
const inRow = (net: { gone: Set<string> }, ...row: string[]) => { net.gone.clear(); for (const [i, a] of row.entries()) for (const [k, b] of row.entries()) if (Math.abs(i - k) > 1) net.gone.add(`${a} ${b}`); };
for (const edit of [false, true]) test(`a choice only for later computers comes through an older ftown${edit ? ' that edits it' : ''}, and its content later: who had the skill and was not named keeps it`, async t => {
  const net = await networkWith(t, { ...ACCOUNTS, D: [] }, 'A', 'B', 'C', 'D'), { A, B, C, D, plainChoice, rounds } = net;
  inRow(net, 'A', 'B', 'D', 'C'); plainChoice.add('D');
  await A.share('all');
  await rounds();
  const had = await C.where();
  assert.equal(had, 'agents claude claude:home');
  await A.share(undefined, { chosen: { later: none, on: [] }, shows: ['A', 'B'] });
  await rounds();
  if (edit) { await D.edit('two'); await rounds(); }
  assert.deepEqual([await C.where(), (await C.sync())?.unknown], [had, true]);
  net.gone.delete('B C'); net.gone.delete('C B');
  await rounds();
  assert.deepEqual([await C.where(), (await C.sync())?.unknown], [had, true], 'nobody said it, and no plan named it');
  // It stays so: also after a start, and with the next edit.
  await C.restart(async () => {});
  await B.edit('three');
  await rounds();
  assert.equal(await C.where(), had);
  // Somebody names it: that counts.
  plainChoice.clear(); net.gone.clear();
  await rounds();
  await A.share(undefined, { ...on({ C: claude('home') }), shows: ['A', 'B', 'C', 'D'] });
  await rounds();
  // D has the skill, too, and is still not named: both sides say so, and either can answer.
  assert.deepEqual([(await A.states()).D, (await D.states()).A, await D.where()], ['conflict', 'conflict', 'agents claude']);
  await (edit ? D : A).pick(edit ? 'A' : 'here');
  await rounds();
  await quiet(A, B, C, D);
  assert.equal(await D.where(), '');
  assert.deepEqual([await C.where(), (await C.sync())?.unknown], ['claude:home', undefined]);
});

test('an update to this ftown takes the skill from nobody who was not named, and a person there can choose', async t => {
  const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C'), { A, B, C, plainChoice, rounds } = net;
  inRow(net, 'A', 'B', 'C'); plainChoice.add('C');
  await A.share('all');
  await rounds();
  const had = await C.where();
  await A.share(undefined, { chosen: { later: none, on: [] }, shows: ['A', 'B'] });
  await rounds();
  await C.restart(async () => { plainChoice.clear(); });
  await rounds();
  assert.deepEqual([await C.where(), (await C.sync())?.unknown], [had, true]);
  await C.share(undefined, { chosen: { later: none, on: [{ for: ['A'], choice: claude('work') }, { for: ['B'], choice: claude('client') }, { for: ['C'], choice: claude('home') }] } });
  await rounds();
  await quiet(A, B, C);
  assert.deepEqual([await A.where(), await B.where(), await C.where()], ['claude:work', 'claude:client', 'claude:home']);
});

test('content that comes later counts at once: for a first arrival, for a choice said for everybody, and when no link changes', async t => {
  const later = claude('default'), same: SkillAllowed = { harnesses: 'all', accounts: { claude: ['default', 'home'] } };
  for (const [what, chosen, first, where] of [['first arrival', { later, on: [] }, true, ''], ['everybody', { rest: later, on: [] }, false, 'claude'], ['no link changes', { later: same, on: [] }, false, 'agents claude claude:home']] as const) {
    const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C'), { A, B, C, away, plainChoice, rounds } = net;
    inRow(net, 'A', 'B', 'C'); plainChoice.add('C');
    if (first) away.add('C');
    await A.share('all');
    await rounds();
    await A.share(undefined, { chosen: chosen as never, shows: ['A', 'B'] });
    away.clear();
    await rounds();
    assert.equal((await C.sync())?.unknown, true, what);
    plainChoice.clear();
    await rounds();
    // An older ftown does not note that the skill was new there: a person says it then.
    assert.deepEqual([await C.where(), (await C.sync())?.unknown], [where, first || undefined], what);
    await quiet(A, B, C);
  }
});
test('a first arrival through an older ftown: what was chosen for later computers counts as soon as its content is there', async t => {
  const net = await networkWith(t, { ...ACCOUNTS, D: [] }, 'A', 'B', 'C', 'D'), { A, B, C, D, away, plainChoice, rounds } = net;
  inRow(net, 'A', 'B', 'D', 'C'); plainChoice.add('D'); away.add('C');
  await A.share('all');
  await rounds();
  await A.share(undefined, { chosen: { later: claude('default'), on: [] }, shows: ['A', 'B'] });
  away.clear();
  await rounds();
  assert.deepEqual([await C.where(), (await C.sync())?.unknown], ['', true]);
  net.gone.delete('B C'); net.gone.delete('C B');
  await rounds();
  assert.deepEqual([await C.where(), (await C.sync())?.unknown], ['claude', undefined]);
  await quiet(A, B, C);
});

test('the same for everybody, said plainly here and for each computer there, is no question', async t => {
  const { A, B, away, rounds } = await net(t, 'A', 'B');
  await A.share('all');
  await rounds();
  away.add('B');
  await A.share(undefined, { harnesses: ['claude'], accounts: 'all' });
  await B.share(undefined, on({ A: { harnesses: ['claude'], accounts: {} }, B: { harnesses: ['claude'], accounts: {} } }, { harnesses: ['claude'], accounts: {} }));
  away.clear();
  await rounds();
  await quiet(A, B);
  assert.deepEqual([(await A.states()).B, await A.where(), await B.where()], ['same', 'claude claude:work claude:private', 'claude claude:work claude:client']);
});

test('a choice that is not known cannot be picked: with other files the known one counts, and the plan names everybody', async t => {
  for (const files of [false, true]) {
    const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C'), { A, B, C, plainChoice, away, rounds } = net;
    inRow(net, 'A', 'B', 'C'); plainChoice.add('C');
    await A.share('all');
    await rounds();
    await A.share(undefined, { chosen: { later: none, on: [] }, shows: ['A', 'B'] });
    await rounds();
    plainChoice.clear();
    await rounds();
    away.add('C');
    await B.share(undefined, { ...on({ B: claude('client') }), shows: ['A', 'B'] });
    if (files) { await B.edit('of B'); await C.edit('of C'); }
    away.clear();
    await rounds();
    assert.deepEqual([(await C.states()).B, (await B.states()).C, await C.where()], ['conflict', 'conflict', 'agents claude claude:home']);
    if (files) {
      const plan = await C.plan({ action: 'share', pick: 'here' });
      assert.deepEqual(Object.fromEntries(plan.goesTo!.on.map(entry => [entry.for[0], entry.choice])).B, claude('client'));
      assert.deepEqual([...plan.goesTo!.on.flatMap(entry => entry.for)].sort(), ['A', 'B', 'C']);
      await C.pick('here');
    } else {
      await assert.rejects(C.plan({ action: 'share', pick: 'here' }), /It is not known who gets pdf by the choice of this computer/);
      await assert.rejects(B.plan({ action: 'share', pick: 'C' }), /It is not known who gets pdf by the choice of that computer/);
      await C.pick('B');
    }
    await rounds();
    await quiet(A, B, C);
    assert.deepEqual([await B.where(), await C.where(), await A.shared()], ['claude:client', '', files ? 'of C' : 'one']);
  }
});

/** C had the skill, was updated, and nobody ever said who gets it there. */
const unsaidAtC = async (t: TestContext, later: SkillAllowed) => {
  const net = await networkWith(t, ACCOUNTS, 'A', 'B', 'C'), { A, C, plainChoice, rounds } = net;
  inRow(net, 'A', 'B', 'C'); plainChoice.add('C');
  await A.share('all');
  await rounds();
  await A.share(undefined, { chosen: { later, on: [] }, shows: ['A', 'B'] });
  await rounds();
  plainChoice.clear();
  await rounds();
  assert.equal((await C.sync())?.unknown, true);
  return net;
};
const ALL_OF_C = 'agents claude claude:home';
for (const later of [none, claude('home')]) test(`an edit asks nothing of a computer whose choice nobody said (later: ${later.harnesses.length ? 'one account' : 'nobody'}): it gets the files, and keeps its links`, async t => {
  const { A, B, C, rounds } = await unsaidAtC(t, later);
  for (const [one, text] of [[B, 'of B'], [C, 'of C'], [A, 'of A']] as const) {
    await one.edit(text);
    await rounds();
    await quiet(A, B, C);
    assert.deepEqual([await A.shared(), await B.shared(), await C.shared(), await C.where(), (await C.sync())?.unknown], [text, text, text, ALL_OF_C, true]);
  }
});

for (const [who, pick, text] of [['B', 'here', 'of B'], ['B', 'C', 'of C'], ['C', 'here', 'of C'], ['C', 'B', 'of B']] as const) test(`edits on both sides, one of them where nobody said who gets it: ${who} picks ${pick}, that ends it, and no link goes unsaid`, async t => {
  const net = await unsaidAtC(t, none), { A, B, C, away, rounds } = net;
  away.add('C');
  await B.edit('of B'); await C.edit('of C');
  await rounds();
  away.clear();
  await rounds();
  assert.deepEqual([(await B.states()).C, (await C.states()).B], ['conflict', 'conflict']);
  for (const one of [B, C]) assert.ok((await one.sync())!.states.every(state => !state.reach), 'only the files are in question');
  const plan = await net[who].plan({ action: 'share', pick });
  assert.ok(!plan.steps.some(step => step.to === 'nothing'), JSON.stringify(plan.steps));
  await net[who].pick(pick);
  await rounds();
  await quiet(A, B, C);
  assert.deepEqual([await A.shared(), await B.shared(), await C.shared(), await C.where(), (await C.sync())?.unknown], [text, text, text, ALL_OF_C, true], `${who} picks ${pick}`);
});

for (const [who, pick] of [['B', 'here'], ['C', 'B']] as const) for (const edit of [false, true]) test(`another choice${edit ? ' and an edit meet' : ' meets'} a computer where nobody said who gets it: both sides ask, ${who} picks ${pick}, and the plan names that computer`, async t => {
  const net = await unsaidAtC(t, none), { A, B, C, rounds } = net;
  await B.share(undefined, { ...on({ B: claude('client') }), shows: ['A', 'B'] });
  if (edit) await B.edit('of B');
  await rounds();
  assert.deepEqual([(await B.states()).C, (await C.states()).B, await C.where()], ['conflict', 'conflict', ALL_OF_C]);
  for (const [one, other] of [[B, 'C'], [C, 'B']] as const) assert.ok((await one.sync())!.states.find(state => state.id === other)!.reach, 'it says that the choice is in question');
  const plan = await net[who].plan({ action: 'share', pick });
  assert.ok(plan.goesTo!.on.some(entry => entry.for.includes('C')), JSON.stringify(plan.goesTo));
  await net[who].pick(pick);
  await rounds();
  await quiet(A, B, C);
  assert.deepEqual([await B.where(), await C.where(), (await C.sync())?.unknown, await C.shared()], ['claude:client', '', undefined, edit ? 'of B' : 'one']);
});

/** A and B chose without knowing of each other, and both lost what they chose. C heard only of A, D only of B. */
const bothLost = async (t: TestContext, files: boolean) => {
  const net = await networkWith(t, { A: ['claude:work'], B: ['claude:client', 'claude:work'], C: ['claude:home'], D: ['claude:home'] }, 'A', 'B', 'C', 'D'), { A, B, away, rounds } = net;
  await A.share('all');
  await rounds();
  for (const id of ['B', 'D']) away.add(id);
  await A.share(undefined, on({ A: claude('work'), B: claude('work'), C: claude('home'), D: claude('home') }, none));
  if (files) await A.edit('of A');
  await rounds();
  away.clear(); for (const id of ['A', 'C']) away.add(id);
  await B.share(undefined, on({ A: claude('work'), B: claude('client'), C: claude('home'), D: claude('work') }, none));
  if (files) await B.edit('of B');
  await rounds();
  away.clear(); for (const id of ['C', 'D']) away.add(id);
  for (const one of [A, B]) await one.restart(async () => {
    const path = join(one.home, '.ftown/shared-skills.json'), record = JSON.parse(await readFile(path, 'utf8'));
    delete record.sync.pdf.reach; delete record.sync.pdf.before;
    await writeFile(path, JSON.stringify(record));
    await rm(join(one.home, '.ftown/skill-sync'), { recursive: true, force: true });
  });
  await rounds();
  return net;
};
for (const files of [false, true]) test(`neither side of a question knows its choice (${files ? 'other' : 'the same'} files): none of the two can be picked, and one that is made anew ends it`, async t => {
  const net = await bothLost(t, files), { A, B, C, D, away, rounds } = net, all = [A, B, C, D];
  assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict']);
  const then = await Promise.all(all.map(one => one.where()));
  for (const [one, pick] of [[A, 'here'], [A, 'B'], [B, 'here'], [B, 'A']] as const) await assert.rejects(one.plan({ action: 'share', pick }), /It is not known who gets pdf by either choice/);
  // A change that is not said over both would leave the question.
  await assert.rejects(A.share(undefined, on({ A: none, B: none, C: none, D: none }, none)), /choose anew/i);
  await assert.rejects(A.share(undefined, { harnesses: 'all', accounts: 'all' }), /choose anew/i);
  assert.deepEqual(await Promise.all(all.map(one => one.where())), then);
  await A.share(undefined, { pick: 'here', ...on({ A: claude('work'), B: claude('client'), C: claude('home'), D: claude('home') }, none) });
  await rounds();
  away.clear();
  await rounds();
  await quiet(...all);
  assert.deepEqual(await Promise.all(all.map(one => one.where())), ['claude:work', 'claude:client', 'claude:home', 'claude:home']);
  assert.deepEqual(await Promise.all(all.map(one => one.shared())), Array(4).fill(files ? 'of A' : 'one'));
});

for (const [what, chosen, gets] of [['by name', { on: [{ for: ['A'], choice: none }] }, ''], ['for everybody', { rest: none, on: [] }, '']] as const) test(`a computer that was off the list and shares the skill by itself comes back with a choice said ${what}: its links follow it`, async t => {
  const { A, B, C, rounds } = await networkWith(t, ACCOUNTS, 'A', 'B', 'C');
  await A.share('all', on({ A: claude('work') }));
  await rounds();
  await C.share(['B']);
  await rounds();
  await A.share(undefined, { harnesses: 'all', accounts: 'all' });
  assert.match(await A.where(), /claude:work/);
  await C.share('all', { chosen: { ...chosen, on: [...chosen.on] } as never });
  await rounds();
  await quiet(A, B, C);
  assert.deepEqual([await A.where(), await A.shared()], [gets, 'one']);
});

test('who gets and who loses it, as the window says before the yes, is what happens: with any harnesses on the computer and any choice', async t => {
  const PROGRAMS = ['claude', 'codex', 'opencode', 'cursor-agent', 'grok'], sets = [['claude', 'codex', 'opencode'], ['claude', 'opencode'], ['claude', 'codex', 'cursor-agent', 'grok'], ['claude'], ['codex', 'opencode']];
  const choices: SkillAllowed[] = [{ harnesses: 'all', accounts: { claude: ['work'] } }, { harnesses: 'all', accounts: { claude: ['default'], codex: ['cx'] } }, { harnesses: 'all', accounts: { claude: ['work'], codex: ['default'] } },
    { harnesses: ['claude', 'opencode'], accounts: { claude: ['work'] } }, { harnesses: ['claude', 'opencode'], accounts: { claude: ['default'] } }, claude('work'), { harnesses: ['opencode'], accounts: {} }, { harnesses: ['codex'], accounts: { codex: ['default'] } }];
  for (const programs of sets) {
    const { A } = await networkWith(t, ACCOUNTS, 'A');
    for (const name of PROGRAMS) if (programs.includes(name)) await A.write(`bin/${name}`, '#!/bin/sh\n', 0o755); else await rm(join(A.home, 'bin', name), { force: true });
    await A.share('here', { harnesses: 'all', accounts: 'all' });
    for (const choice of [...choices, everybody, ...choices.toReversed()]) {
      const holders = async () => { const list = await A.listed(), copies = list.skills.filter(skill => skill.name === 'pdf'); return { info: list.harnesses, copies, names: usableHarnesses(list.harnesses).flatMap(({ id, accounts }) => (accounts?.length ? accounts : [undefined]).filter(account => copies.some(copy => copy.places.some(place => !place.path.includes('/.ftown/') && place.readers.some(reader => reader.harness === id && (!account || !reader.accounts || reader.accounts.includes(account.id)))))).map(account => `${id} ${account?.id ?? ''}`)) }; };
      const before = await holders(), said = accountChanges(before, choice, id => id), plan = await A.plan({ action: 'share', chosen: { on: [{ for: ['A'], choice }] } });
      if (!plan.nothing) await A.share(undefined, { chosen: { on: [{ for: ['A'], choice }] } });
      const after = await holders(), short = (names: string[]) => names.map(name => name.toLowerCase().trim()).sort(), many = (id: string) => (before.info.find(harness => harness.id === id)?.accounts?.length ?? 0) > 1;
      // One that was not chosen and reads a folder that gets a link: the plan says that apart, where the change is made.
      const also = (name: string) => { const [harness, account] = name.split(' '), reads = plan.alsoRead.includes(harness) && !reachesAccount(choice, harness, account || undefined); return reads; };
      const named = (list: string[]) => short(list.map(name => many(name.split(' ')[0]) ? name : name.split(' ')[0]));
      assert.deepEqual({ gets: short(said.gets), loses: short(said.loses) }, { gets: named(after.names.filter(name => !before.names.includes(name) && !also(name))), loses: named(before.names.filter(name => !after.names.includes(name))) }, `${programs.join()} ${JSON.stringify(choice)}`);
    }
  }
});
