import assert from 'node:assert/strict';
import files, { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSkillSharing, skillChangeRequest } from './skill-sharing.js';
import { createSkillSync, type SkillSync } from './skill-sync.js';
import { SYNC_PIECE_BYTES, type SyncRequest } from './skill-sync-protocol.js';
import { readRecord, writeRecord } from './shared-skills-record.js';
import { network } from './skill-sync-network.test.js';
import type { SkillBackupsAnswer, SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

const skill = (body: string) => `---\nname: pdf\ndescription: d\n---\n${body}\n`;
const own = '.ftown/shared-skills/pdf/SKILL.md';

/** Two computers without a network between them, so that a test decides when each answer arrives. */
async function two(t: TestContext) {
  const syncs = new Map<string, SkillSync>();
  /** Runs when the answer is ready but has not arrived. */
  const onAnswer = new Map<string, (body: SyncRequest) => Promise<void>>();
  const make = async (id: string, other: string) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skill-sync-')));
    const write = async (path: string, content: string, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content, { mode }); };
    await write('bin/claude', '#!/bin/sh\n', 0o755);
    const sync = createSkillSync({ bridgeId: id, home, sharing: createSkillSharing({ bridgeId: id, home, env: { PATH: join(home, 'bin') }, accounts: [], systemFolders: false }),
      peers: { list: () => [{ bridgeId: other, label: other }], allowed: async () => async () => {}, connect: async () => true, linked: () => true, turn: () => () => {},
        ask: async (_peer, body) => { const answer = JSON.parse(JSON.stringify(await syncs.get(other)!.serve(id, body))); await onAnswer.get(id)?.(body); return { status: 200, body: answer }; } } });
    syncs.set(id, sync);
    t.after(async () => { await sync.close(); await rm(home, { recursive: true, force: true }); });
    const change = async (request: SkillChangeRequest) => { const plan = await sync.request(request) as SkillChangeAnswer; await sync.request({ ...request, expect: plan.digest }); };
    return { sync, write, change, read: () => readFile(join(home, own), 'utf8').catch(() => null) };
  };
  return { a: await make('A', 'B'), b: await make('B', 'A'), onAnswer };
}

test('an answer that was overtaken by news does not hide the news', async t => {
  const { a, b, onAnswer } = await two(t);
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await a.sync.now();
  assert.equal(await b.read(), skill('one'));
  let news: Promise<unknown> | undefined;
  // The list of B is on its way to A when B is edited and tells A about it.
  onAnswer.set('A', async body => {
    if (body.action !== 'list' || news) return;
    await b.write(own, skill('two'));
    const told = Promise.withResolvers<void>();
    onAnswer.set('B', async sent => { if (sent.action === 'tell') told.resolve(); });
    news = b.sync.now();
    await told.promise;
  });
  await a.sync.tick();
  await news;
  assert.equal(await a.read(), skill('two'));
});

test('a computer that was taken out and shares its own work again is asked about, not overwritten', async t => {
  for (const again of [true, false]) {
    const { A, B, C, rounds } = await network(t, 'A', 'B', 'C');
    await A.share('all');
    await rounds();
    await C.edit('two');
    await rounds();
    await A.share(['B']);
    await rounds();
    assert.deepEqual([await C.shared(), await C.has()], [null, 'two']);
    await C.edit('work of C');
    if (again) { await A.edit('work of A'); await A.now(); await A.share('all'); }
    await C.share('all');
    await rounds();
    assert.deepEqual([await C.has(), await A.has(), await B.has()], ['work of C', again ? 'work of A' : 'two', again ? 'work of A' : 'two'], `again: ${again}`);
    assert.equal((await C.states()).A, again ? 'conflict' : 'different', 'what is not for C is not shown to it');
    assert.equal((await A.states()).C, 'conflict');
    if (!again) await assert.rejects(C.pick('A'), /does not share pdf with this computer/);
    await A.pick('C');
    await rounds();
    assert.deepEqual([await A.has(), await B.has(), await C.has()], ['work of C', 'work of C', 'work of C']);
    assert.deepEqual(await A.states(), { B: 'same', C: 'same' });
  }
});

test('a computer that was taken out gets the skill when it is put on the list again, with an edit made meanwhile', async t => {
  const { A, C, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  await A.share(['B']);
  await rounds();
  await A.edit('two');
  await rounds();
  assert.equal(await C.has(), 'one');
  await A.share('all');
  await rounds();
  assert.equal(await C.has(), 'one', 'a copy that differs is its own: it is asked about');
  assert.equal((await C.states()).A, 'here');
  await C.pick('A');
  await rounds();
  assert.deepEqual([await C.has(), (await A.states()).C], ['two', 'same']);
});

test('after its record was lost, new work is asked about, however many changes the others know of', async t => {
  for (const before of [0, 1, 2]) for (const heard of [true, false]) {
    const { A, B, rounds } = await network(t, 'A', 'B');
    await A.share('all');
    await rounds();
    for (let edit = 0; edit < before; edit++) { await A.edit(`edit ${edit}`); await rounds(); }
    await B.edit('of B');
    await rounds();
    await A.restart(async () => { await rm(join(A.home, '.ftown/shared-skills.json')); if (!heard) await rm(join(A.home, '.ftown/skill-sync'), { recursive: true }); });
    await A.write(own, skill('new work'));
    await A.share('all', { from: '~/.ftown/shared-skills/pdf' });
    await rounds();
    assert.deepEqual([await A.has(), await B.has()], ['new work', 'of B'], JSON.stringify({ before, heard }));
    assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict']);
  }
});

test('a record from an older backup never makes later work look older', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  const record = join(A.home, '.ftown/shared-skills.json');
  await A.share('all');
  await rounds();
  const old = await readFile(record, 'utf8');
  for (const body of ['two', 'three', 'four']) { await A.edit(body); await rounds(); }
  await A.restart(() => writeFile(record, old));
  await A.edit('new work');
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['new work', 'four']);
  // Both see it: the number of the new work stood for "two" before.
  assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict']);
  await A.pick('here');
  await rounds();
  assert.deepEqual([await B.has(), (await A.states()).B], ['new work', 'same']);
});

test('a computer that was taken out does not come back because another one changed something else meanwhile', async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  away.add('B');
  await A.share(['B']);
  await rounds();
  assert.equal(await C.shared(), null);
  await B.share(undefined, { harnesses: ['claude'] });
  away.clear();
  // B meets C first, and A afterwards.
  away.add('A');
  await rounds();
  assert.equal(await C.shared(), null);
  away.clear();
  await rounds();
  assert.equal(await C.shared(), null);
  assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'conflict']);
  await A.pick('here');
  await rounds();
  assert.equal(await C.shared(), null);
  assert.equal((await A.states()).B, 'same');
});

test('sharing again after leaving is never undone by a removal or an end it had not heard of', async t => {
  for (const action of ['remove', 'unshare'] as const) for (const known of [true, false]) {
    const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
    await A.share('all');
    await rounds();
    await C.end('unshare');
    await rounds();
    if (!known) away.add('C');
    await A.end(action, true);
    await rounds();
    await C.share('all');
    away.clear();
    await rounds();
    const what = JSON.stringify({ action, known });
    assert.deepEqual([await C.has(), await C.shared()], ['one', 'one'], what);
    if (action === 'unshare') assert.deepEqual([await A.shared(), await B.shared()], ['one', 'one'], what);
    else {
      assert.equal((await C.states()).A, 'conflict', what);
      await C.pick('here');
      await rounds();
      assert.deepEqual([await A.shared(), await B.shared()], ['one', 'one'], what);
    }
    // An end after everyone heard of it counts.
    await B.end(action, true);
    await rounds();
    assert.deepEqual([await A.shared(), await C.shared()], [null, null], what);
  }
});

test('an edit between two pages of a list is not hidden by the turn of the last page', async t => {
  const { A, B, hooks, rounds } = await network(t, 'A', 'B');
  const many = Array.from({ length: 700 }, (_, index) => `s${String(index).padStart(4, '0')}`);
  const file = join(B.home, '.ftown/shared-skills.json');
  await A.share('all');
  await rounds();
  // Entries that ended long ago fill the first page, before pdf.
  await B.restart(async () => {
    const record = JSON.parse(await readFile(file, 'utf8'));
    record.sync = Object.fromEntries([...Object.entries(record.sync), ...many.map(name => [name.replace('s', 'z'), { ...record.sync.pdf, state: 'removed' }])]);
    await writeFile(file, JSON.stringify(record));
  });
  await A.now();
  let news: Promise<unknown> | undefined;
  // A has the first page, with the old pdf. Before it asks for the next one, B tells it about an edit.
  hooks.asked = async (from, body) => {
    if (from !== 'A' || body.action !== 'list' || body.after === undefined || news) return;
    const told = Promise.withResolvers<void>();
    hooks.answered = (sender, sent) => { if (sender === 'B' && sent.action === 'tell' && sent.last) told.resolve(); };
    await B.edit('two');
    news = B.now();
    await told.promise;
  };
  await A.tick();
  assert.ok(news, 'the list had several pages');
  await news;
  assert.equal(await A.has(), 'two');
});

test('settings changed by a computer that was then taken out do not make its next sharing look known', async t => {
  const { A, C, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  await C.share(undefined, { harnesses: ['claude'] });
  await rounds();
  await A.share(['B']);
  await rounds();
  await C.share('all');
  await rounds();
  assert.equal(await C.shared(), 'one');
  assert.equal((await A.states()).C, 'conflict');
});

test('what a computer is told follows the list of the skill', async t => {
  const { A, B, hooks, rounds } = await network(t, 'A', 'B', 'C');
  await A.edit('text');
  await A.share(['B']);
  await rounds();
  type List = { skills: Array<{ hash: string; computers: unknown }>; problems: unknown[] };
  const full = await A.serve('B', { action: 'list' }) as List;
  assert.equal(full.skills.length, 1);
  const { hash } = full.skills[0];
  const stranger = await A.serve('C', { action: 'list' }) as List;
  assert.deepEqual([stranger.skills, stranger.problems], [[], []]);
  await assert.rejects(A.serve('C', { action: 'get', name: 'pdf', hash, offset: 0 }), /not here any more/);
  const sent: string[] = [];
  hooks.asked = async (from, body, to) => { if (from === 'A' && body.action === 'tell') sent.push(`${to} ${JSON.stringify(body)}`); };
  await A.share('here');
  // B is told so, even by a computer that only heard of it.
  const told = await A.serve('B', { action: 'list' }) as List;
  assert.deepEqual([told.skills.map(skill => [skill.computers, /^0+$/.test(skill.hash)]), JSON.stringify(told).includes(hash)], [[[[], true]], false]);
  await assert.rejects(A.serve('B', { action: 'get', name: 'pdf', hash, offset: 0 }), /not here any more/);
  await rounds();
  assert.deepEqual([await B.shared(), await B.has()], [null, 'text']);
  assert.ok(sent.some(text => text.startsWith('B ') && text.includes('pdf')));
  assert.deepEqual(sent.filter(text => text.includes(hash) || (text.startsWith('C ') && text.includes('pdf'))), []);
});

test('a computer that was taken off hears it from any other one', async t => {
  const { A, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  away.add('C');
  await A.share(['B']);
  await rounds();
  away.clear();
  away.add('A');
  await rounds();
  assert.deepEqual([await C.shared(), await C.has()], [null, 'one']);
});

test('a computer that answers slowly holds up nobody else, and is asked again', async t => {
  const { A, B, C, hooks, rounds } = await network(t, 'A', 'B', 'C');
  let stuck = 0;
  const release = Promise.withResolvers<void>();
  hooks.asked = async (from, _body, to) => { if (from === 'A' && to === 'B') { stuck++; await release.promise; } };
  await A.share('all');
  void A.tick();
  await C.now();
  assert.equal(await C.has(), 'one');
  await A.edit('two');
  void A.tick();
  await C.now();
  assert.equal(await C.has(), 'two');
  assert.equal(stuck, 1, 'one exchange with it at a time');
  hooks.asked = undefined;
  release.resolve();
  await rounds();
  assert.equal(await B.has(), 'two');
});

test('a list of computers that cannot be read for a moment does not end the bridge', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ftown-skill-sync-'))), log: string[] = [];
  let asked = 0;
  const sync = createSkillSync({ bridgeId: 'A', home, sharing: createSkillSharing({ bridgeId: 'A', home, env: {}, accounts: [] }), log: text => log.push(text),
    peers: { list: () => { asked++; throw new Error('too many open files'); } } as unknown as Parameters<typeof createSkillSync>[0]['peers'] });
  t.after(async () => { await sync.close(); await rm(home, { recursive: true, force: true }); });
  sync.start();
  while (!asked) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked, 2);
  assert.deepEqual(log, ['Skills were not synced: too many open files', 'Skills were not synced: too many open files']);
});

test('an exchange and a transfer have an end', async t => {
  const { A, B, hooks, limits, rounds } = await network(t, 'A', 'B');
  limits.exchangeMs = 60;
  await A.restart(async () => {});
  await A.share('here');
  hooks.asked = async from => { if (from === 'A') await new Promise(() => {}); };
  await A.tick();
  hooks.asked = undefined;
  delete limits.exchangeMs;
  limits.transferMs = 0;
  await B.restart(async () => {});
  await A.share('all');
  await rounds();
  assert.deepEqual([await B.has(), (await A.states()).B], [null, 'refused']);
  delete limits.transferMs;
  await B.restart(async () => {});
  await rounds();
  assert.equal(await B.has(), 'one');
});

test('the list can be changed while a computer on it is not paired any more', async t => {
  const { A, B, gone, rounds } = await network(t, 'A', 'B', 'C', 'D');
  await A.share(['B', 'C']);
  await rounds();
  gone.add('C');
  assert.deepEqual((await A.plan({ action: 'share', computers: ['B', 'C', 'D'] })).sync!.computers, ['A', 'B', 'C', 'D']);
  await assert.rejects(A.plan({ action: 'share', computers: ['B', 'E'] }), /No paired computer/);
  await A.share(['B', 'D']);
  assert.deepEqual((await A.plan({ action: 'share', computers: ['B', 'D'] })).nothing, true);
  await assert.rejects(A.plan({ action: 'share', computers: ['B', 'C'] }), /No paired computer/, 'once off, it is gone');
  await rounds();
  assert.equal(await B.has(), 'one');
});

test('a computer that left says so to everyone who wants it to have the skill', async t => {
  const { A, C, rounds } = await network(t, 'A', 'B', 'C');
  await A.share(['B']);
  await rounds();
  await A.end('unshare');
  await C.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await C.share('all');
  await rounds();
  assert.deepEqual([await A.shared(), await C.states()], [null, { A: 'left', B: 'different' }]);
});

test('the end of a sharing does not make a later one claim edits it never had', async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  // A edits while B ends it: everyone keeps its files. C hears of the end before it meets A; the other way round it would get the edit first.
  away.add('A');
  await A.edit('of A');
  await A.now();
  await B.end('unshare', true);
  await rounds();
  away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await C.has()], ['of A', 'one', 'one']);
  await A.share('all');
  await rounds();
  await B.restart(() => rm(join(B.home, '.ftown/shared-skills.json')));
  await B.edit('of B');
  await B.share('all');
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['of A', 'of B']);
  assert.equal((await A.states()).B, 'conflict');
});

test('an edit that a computer hears of before the end of the sharing stays there, and later work is still asked about', async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  away.add('A');
  await A.edit('of A');
  await A.now();
  // B ends it while it reaches nobody. C meets A first, and gets its edit.
  away.add('B');
  await B.end('unshare', true);
  away.delete('A');
  await rounds();
  assert.deepEqual([await C.has(), await C.shared()], ['of A', 'of A']);
  away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await C.has()], ['of A', 'one', 'of A']);
  assert.deepEqual([await A.shared(), await B.shared(), await C.shared()], [null, null, null]);
  await A.share('all');
  await rounds();
  await B.restart(() => rm(join(B.home, '.ftown/shared-skills.json')));
  await B.edit('of B');
  await B.share('all');
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await C.has()], ['of A', 'of B', 'of A']);
  assert.equal((await A.states()).B, 'conflict');
});

test('sharing again after an end does not claim an edit that never came here', async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  // C gets the end only, not the edit before it.
  away.add('C');
  await A.edit('of A');
  await rounds();
  await A.end('unshare', true);
  await rounds();
  away.clear();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await C.has()], ['of A', 'of A', 'one']);
  // Both share again before they hear of each other.
  away.add('C');
  await A.share('all');
  await rounds();
  await C.share('all');
  away.clear();
  await rounds();
  // C has no edit of its own: it gets the one of A, and its earlier text replaces nothing.
  assert.deepEqual([await A.has(), await B.has(), await C.has()], ['of A', 'of A', 'of A']);
  assert.deepEqual([await A.states(), await C.states()], [{ B: 'same', C: 'same' }, { A: 'same', B: 'same' }]);
});

for (const removed of [false, true]) test(`a computer that was taken off is not told that the others still share${removed ? ', after they removed it' : ''}`, async t => {
  const { A, B, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  await A.share(['C']);
  await rounds();
  if (removed) { await A.end('remove', true); await rounds(); }
  await B.edit('of B');
  await B.share('all');
  await rounds();
  const said = JSON.stringify([(await B.listed()).skills.map(skill => skill.sync), await A.serve('B', { action: 'list' })]);
  assert.doesNotMatch(said, /shared there/);
  assert.match(said, /This computer is not on the list there/);
});

for (const everywhere of [false, true]) test(`a computer that was away hears that a sharing begun again after ${everywhere ? 'its end' : 'leaving'} is not for it`, async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  away.add('C');
  await A.end('unshare', everywhere);
  await rounds();
  await A.share(['B']);
  await rounds();
  away.clear();
  await rounds();
  assert.deepEqual([await A.shared(), await B.shared(), await C.shared(), await C.has()], ['one', 'one', null, 'one']);
  assert.deepEqual([await A.states(), await C.states()], [{ B: 'same' }, {}]);
  const { by, at } = (await C.off())!;
  assert.ok(by === 'A' && Math.abs(Date.now() - at) < 60_000);
  // Chosen again, it is synced like before.
  await A.share(['B', 'C']);
  await rounds();
  assert.deepEqual([await C.shared(), await C.off()], ['one', undefined]);
});

test('a question about the skill of one computer stays when another one answers later', async t => {
  const { A, B, C, hooks, rounds } = await network(t, 'A', 'B', 'C');
  await B.write('.claude/skills/pdf/SKILL.md', skill('own'));
  await A.share('all');
  await rounds();
  await C.end('unshare');
  await rounds();
  assert.equal((await B.states()).A, 'here');
  // C, which left, answers only when everything with A is done.
  const told = Promise.withResolvers<void>();
  hooks.asked = async (from, body, to) => { if (from === 'B' && to === 'C' && body.action === 'list') await told.promise; };
  hooks.answered = (from, body) => { if (from === 'B' && body.action === 'tell') told.resolve(); };
  await B.now();
  assert.equal((await B.states()).A, 'here');
});

test('pieces and pages of an exchange have a measure', async t => {
  const { A, B, hooks, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  let pieces = 0, pages = 0, first: object | undefined;
  hooks.answered = (from, body, answer) => {
    if (from !== 'B' || body.action !== 'get') return;
    pieces++;
    answer.data = Buffer.from(answer.data, 'base64').subarray(0, 1).toString('base64');
  };
  await B.now();
  assert.equal(await B.has(), null);
  assert.ok(pieces > 0 && pieces < 5, `${pieces} pieces`);
  hooks.answered = (from, body, answer) => {
    if (from !== 'B' || body.action !== 'list') return;
    first ??= answer.skills[0];
    const name = (index: number) => `x${String(pages * 500 + index).padStart(8, '0')}`;
    answer.skills = Array.from({ length: 500 }, (_, index) => ({ ...first, name: name(index) }));
    answer.next = name(499);
    pages++;
  };
  await B.now();
  assert.ok(pages > 1 && pages <= 11, `${pages} pages`);
  hooks.answered = undefined;
  await rounds();
  assert.equal(await B.has(), 'one');
});

test('a computer with very many synced skills takes no more, and says so', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  const { sync, ...record } = JSON.parse(await readFile(join(A.home, '.ftown/shared-skills.json'), 'utf8'));
  const many = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`x${index}`, { ...sync.pdf, state: 'left' }]));
  await B.restart(async () => { await mkdir(join(B.home, '.ftown'), { recursive: true }); await writeFile(join(B.home, '.ftown/shared-skills.json'), JSON.stringify({ ...record, skills: {}, sync: many })); });
  await rounds();
  assert.deepEqual([await B.has(), await A.states()], [null, { B: 'refused' }]);
});

// The backup is two edits behind: as many edits after it, and more.
for (const [edits, pick] of [[2, 'A'], [2, 'B'], [4, 'A'], [4, 'B']] as const) test(`a question about a restored record stays open after ${edits} edits, until ${pick} is picked`, async t => {
  const { A, B, C, rounds } = await network(t, 'A', 'B', 'C');
  const record = join(A.home, '.ftown/shared-skills.json'), file = join(A.home, own);
  await A.share('all');
  await rounds();
  const old = await Promise.all([record, file].map(path => readFile(path, 'utf8')));
  for (const body of ['two', 'newest']) { await A.edit(body); await rounds(); }
  await A.restart(async () => { await writeFile(record, old[0]); await writeFile(file, old[1]); });
  await rounds();
  for (let edit = 1; edit <= edits; edit++) {
    assert.ok(['conflict', 'different', 'here'].includes((await A.states()).B), `before edit ${edit}`);
    await A.edit(`later ${edit}`);
    await rounds();
    assert.deepEqual([await A.has(), await B.has(), await C.has()], [`later ${edit}`, 'newest', 'newest']);
  }
  await B.edit('of B');
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await C.has()], [`later ${edits}`, 'of B', 'of B']);
  assert.equal((await B.states()).A, 'conflict');
  // The answer counts everywhere, whichever computer gives it.
  await B.pick(pick === 'B' ? 'here' : 'A');
  await rounds();
  const kept = pick === 'B' ? 'of B' : `later ${edits}`;
  assert.deepEqual([await A.has(), await B.has(), await C.has()], [kept, kept, kept]);
  assert.deepEqual([await A.states(), await B.states(), await C.states()], [{ B: 'same', C: 'same' }, { A: 'same', C: 'same' }, { A: 'same', B: 'same' }]);
  await A.edit('after it');
  await rounds();
  assert.equal(await C.has(), 'after it');
});

test('an end by a computer that shared only with itself leaves no question behind that nobody can answer', async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  await C.end('unshare');
  away.add('B');
  await A.edit('of A');
  await A.now();
  await B.edit('of B');
  await B.now();
  // A sharing that B has not heard of joins that of A, so a list of A cannot take B out. B stays away until then: met first, it would join too.
  await C.share('all');
  await rounds();
  away.clear();
  await rounds();
  await A.share('here');
  await rounds();
  assert.deepEqual([(await A.states()).B, (await B.states()).A], ['conflict', 'different']);
  await A.end('unshare', true);
  await rounds();
  assert.deepEqual([await A.states(), await B.states()], [{}, { A: 'left', C: 'left' }]);
  assert.deepEqual([await A.has(), await B.shared()], ['of A', 'of B']);
  // Shared again, it is a question that both can answer.
  await A.share('all');
  await rounds();
  assert.equal((await B.states()).A, 'conflict');
  await B.pick('A');
  await rounds();
  assert.deepEqual([await A.shared(), await B.shared(), (await A.states()).B], ['of A', 'of A', 'same']);
});

test('when B hears first of the sharing that A joins, a shorter list of A takes B out, and no question is left', async t => {
  const { A, B, C, away, hooks, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  await C.end('unshare');
  await rounds();
  away.add('B');
  await A.edit('of A');
  await A.now();
  await B.edit('of B');
  await B.now();
  away.clear();
  // C takes no files until both others have joined its sharing.
  const joined = Promise.withResolvers<void>();
  hooks.asked = async (from, body) => { if (from === 'C' && body.action === 'get') await joined.promise; };
  await C.share('all');
  await Promise.all([A.tick(), B.tick()]);
  joined.resolve();
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  await A.share('here');
  await rounds();
  assert.deepEqual([await A.states(), await B.shared()], [{}, null]);
  assert.deepEqual(Object.values(await B.states()).filter(state => state !== 'left'), []);
  assert.deepEqual([await A.has(), await B.has()], ['of A', 'of B']);
});

for (const edited of [false, true]) test(`a version that a crash left half taken is no edit of this computer${edited ? ', and an edit made on top of it is in the backup' : ''}`, async t => {
  const { A, B, hooks, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  // The home as a power failure leaves it: the new files are in place, the record is not written.
  const crashed = await mkdtemp(join(tmpdir(), 'ftown-skill-crash-'));
  t.after(() => rm(crashed, { recursive: true, force: true }));
  let copied = false;
  hooks.step = async (id, step) => { if (id === 'A' && step === 'switched' && !copied) { copied = true; await cp(A.home, crashed, { recursive: true, verbatimSymlinks: true }); } };
  await B.edit('newer');
  await rounds();
  assert.ok(copied);
  hooks.step = undefined;
  await A.restart(async () => { await rm(A.home, { recursive: true }); await cp(crashed, A.home, { recursive: true, verbatimSymlinks: true }); });
  assert.equal(await A.shared(), 'newer');
  if (edited) await A.edit('after the crash');
  await A.now();
  await rounds();
  assert.deepEqual([await A.has(), await B.has(), await A.states(), await B.states()], ['newer', 'newer', { B: 'same' }, { A: 'same' }]);
  const backups = join(A.home, '.ftown/skill-backups');
  const texts = await Promise.all((await readdir(backups, { recursive: true })).filter(path => path.endsWith('SKILL.md')).map(path => readFile(join(backups, path), 'utf8')));
  assert.equal(texts.some(text => text.includes('after the crash')), edited);
});

for (const way of ['a computer that only received it', 'the same backup twice'] as const) test(`one answer is enough after a restore: ${way}`, async t => {
  const { A, B, C, rounds } = await network(t, 'A', 'B', 'C');
  const [one, other] = way === 'the same backup twice' ? [A, B] : [B, A];
  const files = ['.ftown/shared-skills.json', own].map(path => join(one.home, path));
  await A.share('all');
  await rounds();
  const old = await Promise.all(files.map(path => readFile(path, 'utf8')));
  const restore = () => one.restart(async () => { for (const [index, path] of files.entries()) await writeFile(path, old[index]); });
  for (let time = 0; time < (one === A ? 2 : 1); time++) {
    for (const body of ['two', 'three']) { await one.edit(`${body} ${time}`); await rounds(); }
    await restore();
    await rounds();
    await one.edit(`new ${time}`);
    await rounds();
    assert.notEqual(await one.has(), await other.has());
    await other.pick('here');
    await rounds();
    assert.deepEqual([await A.has(), await B.has(), await C.has()], Array(3).fill(`three ${time}`));
    assert.deepEqual([await A.states(), await B.states(), await C.states()], [{ B: 'same', C: 'same' }, { A: 'same', C: 'same' }, { A: 'same', B: 'same' }]);
  }
});

test('a record that lacks numbers of a later key of its own is an old one', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  const record = join(A.home, '.ftown/shared-skills.json');
  await A.share('all');
  await rounds();
  const old = await Promise.all([record, join(A.home, own)].map(path => readFile(path, 'utf8')));
  // Ended and shared again: from here on it counts under another key.
  await A.end('unshare', true);
  await rounds();
  await A.share('all');
  await rounds();
  await A.edit('newest');
  await rounds();
  await A.restart(async () => { await writeFile(record, old[0]); await writeFile(join(A.home, own), old[1]); });
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['one', 'newest']);
  assert.equal((await A.states()).B, 'conflict');
});

test('the files for one computer stay ready while another one fetches', async t => {
  const { A, hooks, rounds } = await network(t, 'A', 'B', 'C');
  await A.write('.claude/skills/pdf/big.bin', 'x'.repeat(SYNC_PIECE_BYTES * 2));
  await A.share('all');
  await rounds();
  const { skills: [{ hash }] } = await A.serve('B', { action: 'list' }) as { skills: Array<{ hash: string }> };
  const packed: string[] = [];
  hooks.packed = (_from, to) => { packed.push(to); };
  await A.restart(async () => {});
  for (const offset of [0, SYNC_PIECE_BYTES]) for (const to of ['B', 'C']) await A.serve(to, { action: 'get', name: 'pdf', hash, offset });
  assert.deepEqual(packed, ['B', 'C']);
});

test('the rounds of one computer do not wait for each other', async t => {
  const { A, C, hooks } = await network(t, 'A', 'B', 'C');
  const release = Promise.withResolvers<void>();
  hooks.asked = async (from, _body, to) => { if (from === 'A' && to === 'B') await release.promise; };
  try {
    await A.share('all');
    void A.tick();
    await C.now();
    await A.edit('two');
    // Only A begins here, while its exchange with B hangs.
    void A.tick();
    for (const until = Date.now() + 20_000; await C.has() !== 'two';) { assert.ok(Date.now() < until, 'C never got it'); await new Promise(resolve => setImmediate(resolve)); }
  // Before the network ends: that waits for the exchange, and what goes on afterwards would make the deleted folder anew.
  } finally { release.resolve(); }
});

test('a record that could not be read again is not written', async t => {
  const { A } = await network(t, 'A', 'B');
  await A.share('all');
  const path = join(A.home, '.ftown/shared-skills.json'), before = await readFile(path, 'utf8');
  const record = await readRecord(A.home);
  await assert.rejects(writeRecord(A.home, { ...record, sync: { pdf: { ...record.sync!.pdf, version: { 'A.x': 1e13 } } } }), /nothing was changed/);
  assert.equal(await readFile(path, 'utf8'), before);
});

// It goes back to the first text, and then takes the second one again, which the others have or had.
for (const meets of ['C, which still has that text', 'B, which has changed it'] as const) test(`after a lost record an earlier version is chosen, and the first it meets is ${meets}`, async t => {
  const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
  const earlier = async (text: string) => {
    const { versions } = await A.ask({ action: 'backups', name: 'pdf' }) as SkillBackupsAnswer;
    for (const { id, path } of versions) if ((await readFile(join(A.home, path.slice(2), 'SKILL.md'), 'utf8')) === skill(text)) return A.share(undefined, { backup: id });
    assert.fail(`no backup of ${text}`);
  };
  await A.share('all'); await rounds();
  await A.edit('two'); await rounds();
  await A.restart(() => rm(join(A.home, '.ftown/shared-skills.json')));
  await earlier('one'); await rounds();
  assert.deepEqual([await A.has(), await B.has(), await C.has()], ['one', 'two', 'two']);
  const still = meets.startsWith('C');
  away.add(still ? 'B' : 'A'); await B.edit('three'); await rounds();
  away.clear(); away.add(still ? 'B' : 'C');
  await earlier('two'); await rounds();
  // Equal copies leave nothing to ask: it shares again, and a later edit comes like to anyone who has that text.
  assert.deepEqual([await A.has(), (await A.states())[still ? 'C' : 'B']], ['two', still ? 'same' : 'here']);
  away.clear(); await rounds();
  assert.equal(await A.has(), still ? 'three' : 'two');
  if (!still) return;
  const { versions } = await A.ask({ action: 'backups', name: 'pdf' }) as SkillBackupsAnswer;
  assert.ok((await Promise.all(versions.map(({ path }) => readFile(join(A.home, path.slice(2), 'SKILL.md'), 'utf8')))).includes(skill('two')), 'the copy before is in the backups');
});

test('one answer is enough after a lost record', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  for (const body of ['two', 'three']) { await B.edit(body); await rounds(); }
  await B.restart(() => rm(join(B.home, '.ftown/shared-skills.json')));
  await B.edit('new');
  await B.share('all');
  await rounds();
  assert.equal((await A.states()).B, 'conflict');
  await A.pick('here');
  await rounds();
  assert.deepEqual([await B.has(), await A.states(), await B.states()], ['three', { B: 'same' }, { A: 'same' }]);
});

// After an end for everyone, a computer can have a new skill of that name. It is weighed like any other, and "keep" keeps it.
for (const how of ['shared', 'folder'] as const) for (const meanwhile of ['made', 'changed'] as const) for (const keep of ['here', 'A'] as const)
  test(`a new ${how === 'shared' ? 'shared skill' : 'folder'} after a removal is not taken for the removal: A ${meanwhile} its own, B keeps ${keep === 'here' ? 'its own' : 'that of A'}`, async t => {
    const { A, B, C, away, rounds } = await network(t, 'A', 'B', 'C');
    await A.share('all');
    await rounds();
    if (meanwhile === 'changed') { away.add('A'); await A.edit('of A'); await A.now(); }
    await B.end('remove', true);
    await rounds();
    await B.write('.claude/skills/pdf/SKILL.md', skill('of B'));
    if (how === 'shared') await B.share();
    await rounds();
    if (meanwhile === 'made') { await A.write('.claude/skills/pdf/SKILL.md', skill('of A')); await A.share('all'); }
    away.clear();
    await rounds();
    assert.deepEqual([await A.has(), await B.has()], ['of A', 'of B']);
    assert.equal((await B.states()).A, 'here');
    const found = (await B.listed()).skills.find(item => item.name === 'pdf' && item.sync)!.sync!.states.find(item => item.id === 'A')!;
    assert.equal(found.removed, undefined);
    const plan = await B.plan({ action: 'share', pick: keep });
    assert.deepEqual([plan.action, plan.sync?.picked, plan.sync?.computers], ['share', keep === 'here' ? 'here' : 'there', 'all']);
    await B.pick(keep);
    await rounds();
    const kept = keep === 'here' ? 'of B' : 'of A';
    assert.deepEqual([await A.has(), await B.has(), await C.has()], [kept, kept, kept]);
    assert.deepEqual([await A.states(), await B.states(), await C.states()], [{ B: 'same', C: 'same' }, { A: 'same', C: 'same' }, { A: 'same', B: 'same' }]);
  });

for (const keep of ['here', 'B'] as const) test(`asked on the computer that changed it: ${keep === 'here' ? 'keep it' : 'remove it'}, while the one that removed it has a new one`, async t => {
  const { A, B, away, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  away.add('A');
  await A.edit('of A');
  await A.now();
  await B.end('remove', true);
  await B.write('.claude/skills/pdf/SKILL.md', skill('of B'));
  away.clear();
  await rounds();
  const plan = await A.plan({ action: 'share', pick: keep });
  assert.equal(plan.action, keep === 'here' ? 'share' : 'remove');
  await A.pick(keep);
  await rounds();
  // The new one of B is nobody else's to decide.
  assert.deepEqual([await A.has(), await B.has()], [keep === 'here' ? 'of A' : null, 'of B']);
});

test('keeping the one here also works with two different copies here: the answer names the copy', async t => {
  const { A, B, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  await B.end('remove', true);
  await rounds();
  await B.write('.claude/skills/pdf/SKILL.md', skill('of B'));
  await B.write('.codex/skills/pdf/SKILL.md', skill('other of B'));
  await A.write('.claude/skills/pdf/SKILL.md', skill('of A'));
  await A.share('all');
  await rounds();
  const asked = await B.plan({ action: 'share', pick: 'here' });
  assert.equal(asked.conflict.length, 2);
  const from = asked.conflict.flatMap(copy => copy.paths).find(path => path.includes('.codex'))!;
  // What the page and the command line send is checked first.
  const request = { action: 'share', name: 'pdf', pick: 'here', from };
  assert.deepEqual(skillChangeRequest(request), request);
  assert.throws(() => skillChangeRequest({ ...request, pick: 'A' }), /Invalid skills request/);
  // A new choice over both sides is made here; a picked version of another computer brings its own.
  const { from: _from, ...anew } = request, each = { chosen: { on: [{ for: ['B'], choice: { harnesses: ['claude'], accounts: {} } }] } };
  for (const more of [each, { ...each, computers: 'all' }, { computers: ['A'] }, { harnesses: 'all', accounts: 'all' }]) {
    for (const move of [{}, { move: true }]) assert.deepEqual(skillChangeRequest({ ...anew, ...more, ...move }), { ...anew, ...more, ...move });
    assert.throws(() => skillChangeRequest({ ...anew, ...more, pick: 'A' }), /Invalid skills request/);
  }
  assert.throws(() => skillChangeRequest({ ...anew, move: true }), /Invalid skills request/);
  assert.throws(() => skillChangeRequest({ ...anew, ...each, harnesses: 'all', accounts: 'all' }), /Invalid skills request/);
  assert.equal((await B.plan({ action: 'share', pick: 'A' })).conflict.length, 0);
  const plan = await B.plan({ action: 'share', pick: 'here', from });
  assert.deepEqual([plan.action, plan.conflict.length, plan.sync?.picked, plan.sync?.computers], ['share', 0, 'here', 'all']);
  await B.ask({ action: 'share', name: 'pdf', pick: 'here', from, expect: plan.digest });
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['other of B', 'other of B']);
});

test('keeping a named folder never confirms the removal: a computer without the skill shares that folder', async t => {
  const { A, B, away, rounds } = await network(t, 'A', 'B');
  await A.share('all');
  await rounds();
  away.add('A');
  await A.edit('of A');
  await B.end('remove', true);
  away.clear();
  await rounds();
  await B.write('mine/pdf/SKILL.md', skill('of B'));
  const plan = await B.plan({ action: 'share', pick: 'here', from: join(B.home, 'mine/pdf') });
  assert.deepEqual([plan.action, plan.sync?.picked, plan.sync?.computers], ['share', 'here', 'all']);
  await assert.rejects(B.plan({ action: 'share', pick: 'here', from: join(B.home, 'nothing') }));
  await B.ask({ action: 'share', name: 'pdf', pick: 'here', from: join(B.home, 'mine/pdf'), expect: plan.digest });
  await rounds();
  assert.deepEqual([await A.has(), await B.has()], ['of B', 'of B']);
});

test('a version chosen after the end is not replaced by an older one that others shared again meanwhile', async t => {
  const { A, B, C, rounds } = await network(t, 'A', 'B', 'C');
  const earlier = async (one: typeof A, text: string) => {
    const { versions } = await one.ask({ action: 'backups', name: 'pdf' }) as SkillBackupsAnswer;
    for (const { id, path } of versions) if ((await readFile(join(one.home, path.slice(2), 'SKILL.md'), 'utf8')).includes(text)) return one.share(undefined, { backup: id });
    assert.fail(`no backup with ${text}`);
  };
  await A.share('all'); await rounds();
  await A.edit('newer text'); await rounds();
  await earlier(C, 'one'); await rounds();
  await A.end('unshare', true); await rounds();
  await earlier(B, 'newer text'); await rounds();
  await A.restart(async () => { await rm(join(A.home, '.ftown/shared-skills.json'), { force: true }); });
  await C.share('all'); await rounds();
  await B.share('all'); await rounds();
  assert.equal(await B.has(), 'newer text');
});

test('closing waits for a change that is being made, takes nothing new, and nothing is written afterwards', async t => {
  const { A, B, hooks, rounds } = await network(t, 'A', 'B');
  let told: SyncRequest | undefined;
  hooks.asked = async (from, body) => { if (from === 'A' && body.action === 'tell') told = body; };
  await A.share('all');
  await rounds();
  await A.edit('two');
  await rounds();
  assert.ok(told, 'A has told B something');
  const folder = join(B.home, '.ftown/skill-sync'), order: string[] = [];
  // A change by the user on B is held in the middle, where it may still write.
  let held!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { held = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  hooks.step = async id => { if (id === 'B') { held(); await gate; } };
  const change = B.share(undefined, { harnesses: ['claude'], accounts: 'all' }).then(() => order.push('changed'), () => order.push('refused'));
  await reached;
  const closing = B.restart(async () => {
    order.push('closed');
    await rm(folder, { recursive: true, force: true });
    await assert.rejects(B.serve('A', told!), /stopping/);
    await assert.rejects(readdir(folder), { code: 'ENOENT' });
  });
  await assert.rejects(B.serve('A', told!), /stopping/, 'closing has begun');
  assert.deepEqual(order, []);
  release();
  await Promise.all([change, closing]);
  assert.deepEqual(order, ['changed', 'closed']);
  hooks.step = undefined;
  await rounds();
  assert.equal(await B.shared(), 'two');
});

test('what two computers say at the same time is kept in the order it was heard: the older note is not written last', async t => {
  const { A, B, C, rounds } = await network(t, 'A', 'B', 'C');
  await A.share('all');
  await rounds();
  const notes = join(A.home, '.ftown/skill-sync/computers-'), kept = async (path: string) => JSON.parse(await readFile(path, 'utf8')).computers as Record<string, { skills: Array<{ version: unknown }> }>;
  const real = files.rename, writes: Array<Record<string, { skills: Array<{ version: unknown }> }>> = [];
  let release = () => {}, reached = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; }), first = new Promise<void>(resolve => { reached = resolve; });
  // The first of the notes is slow on its way to the disk.
  const mock = t.mock.method(files, 'rename', async (from: string, to: string) => {
    if (!to.startsWith(notes)) return real(from, to);
    const note = await kept(from);
    if (writes.push(note) === 1) { reached(); await gate; }
    await real(from, to);
    done.push(note);
  });
  const done: typeof writes = [];
  syncBuiltinESMExports();
  try {
    await B.edit('of B'); const one = B.now(); await first;
    await C.edit('of C'); const two = C.now();
    // A has heard C. A second write that does not wait for the first one ends now.
    while (['same', undefined].includes((await A.states()).C)) await new Promise(resolve => setImmediate(resolve));
    for (let turn = 0; turn < 300 && done.length < 1; turn++) await new Promise(resolve => setImmediate(resolve));
    release();
    await Promise.all([one, two]);
  } finally { release(); mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(done.length > 1);
  assert.deepEqual(done, writes, 'one after the other');
  await rounds();
});

/** A is held where its old folder is aside and the new one not yet there, and `ask` is what somebody asks it meanwhile. Gives back what A had then. */
async function whileItSwitches(t: TestContext, reading: boolean, ask: (net: Awaited<ReturnType<typeof network>>, round: Promise<unknown>) => Promise<unknown>): Promise<{ net: Awaited<ReturnType<typeof network>>; done: Promise<unknown>; go: () => void }> {
  const net = await network(t, 'A', 'B', 'C'), { A, C, hooks, rounds } = net, own = join(A.home, '.ftown/shared-skills/pdf');
  await A.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await A.share('all');
  await rounds();
  const point = () => { let reached!: () => void; const at = new Promise<void>(resolve => { reached = resolve; }); return { at, reached }; };
  const switching = point(), looking = point(), aside = point(), gate = point(), real = files.readdir;
  let armed = false;
  // A look at the skill has begun when the folder goes.
  const mock = t.mock.method(files, 'readdir', async (...args: Parameters<typeof real>) => { if (armed && String(args[0]) === own) { armed = false; looking.reached(); await aside.at; } return real(...args); });
  syncBuiltinESMExports();
  t.after(() => { gate.reached(); aside.reached(); mock.mock.restore(); syncBuiltinESMExports(); });
  hooks.step = async (id, step) => {
    if (id !== 'A') return;
    if (step === 'switching') { switching.reached(); if (reading) { armed = true; await looking.at; } }
    if (step === 'aside') { aside.reached(); await gate.at; }
  };
  await C.edit('two');
  const round = C.now();
  await (reading ? switching : aside).at;
  const done = ask(net, round);
  await aside.at;
  assert.equal(await A.has(), null);
  return { net, done: Promise.all([done, round]).then(([answer]) => answer), go: gate.reached };
}
/** `waits` when it has not ended while a lot of other work got its turn. */
const early = (done: Promise<unknown>) => Promise.race([done.then(answer => JSON.stringify(answer), error => `failed: ${error.message}`), new Promise(resolve => { let turns = 0; const next = () => { if (++turns < 20_000) setImmediate(next); else resolve('waits'); }; next(); })]);
for (const reading of [true, false]) test(`asked for its list while ftown itself puts a new version there, a computer waits for that instead of missing the folder (${reading ? 'while it reads it' : 'before it reads it'})`, async t => {
  const { net, done, go } = await whileItSwitches(t, reading, ({ A }) => A.serve('C', { action: 'list' }));
  const then = await early(done);
  go();
  assert.equal(then, 'waits');
  assert.deepEqual((await done as { problems: unknown[] }).problems, []);
  assert.equal(await net.A.has(), 'two');
});
test('a round does not end while another computer still puts there what it was told of', async t => {
  const { net, done, go } = await whileItSwitches(t, true, (_net, round) => round);
  const then = await early(done);
  go();
  assert.equal(then, 'waits');
  await done;
  assert.equal(await net.A.has(), 'two');
});

/** One who reads while the folder goes away takes that for a change by ftown, and waits for its end with the lock: that is a new file in a folder that is being deleted. */
test('the computers of a test go away only when nobody reads their lists any more', async () => {
  const ends: Array<() => unknown> = [];
  const net = await network({ after: (end: () => unknown) => { ends.push(end); } } as unknown as TestContext, 'A', 'B');
  await net.A.share('all');
  await net.rounds(1);
  let begun!: () => void, go!: () => void;
  const reading = new Promise<void>(resolve => { begun = resolve; }), goOn = new Promise<void>(resolve => { go = resolve; });
  net.hooks.listing = async () => { begun(); await goOn; };
  const order: string[] = [];
  const list = net.A.listed().then(({ skills }) => { order.push(`read ${skills.filter(item => item.name === 'pdf').length > 0}`); }, error => { order.push(`failed: ${error.message}`); });
  await reading;
  const ended = (async () => { for (const end of ends.reverse()) await end(); order.push('gone'); })();
  // Long enough for a network that does not wait: it is gone by then, and this ends early.
  for (let turn = 0; turn < 500 && !order.length; turn++) await readdir(net.B.home).catch(() => undefined);
  go();
  await Promise.all([list, ended]);
  assert.deepEqual(order, ['read true', 'gone']);
  await assert.rejects(net.A.listed(), /has ended/);
  await assert.rejects(readdir(net.A.home), { code: 'ENOENT' });
});
