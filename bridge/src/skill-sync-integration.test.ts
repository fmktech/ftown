import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cut, openLan, options, trio, type Bridge } from './peer-trio-fixtures.test.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import { createSkillSharing } from './skill-sharing.js';
import { createSkillSync } from './skill-sync.js';
import { skillSyncPeers } from './skill-sync-peers.js';
import type { SyncRequest } from './skill-sync-protocol.js';
import { scanSkills } from './skill-inventory.js';
import type { SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

const skill = (body: string) => `---\nname: pdf\ndescription: About pdf\n---\n${body}\n`;
const own = '.ftown/shared-skills/pdf';

/** Computers without a network: a cut link alone may be opened again by the next round. */
const away = new Set<string>();
const leave = async (one: Bridge, ...others: Bridge[]) => { away.add(one.id); for (const other of others) if (other.links.channel(one.id)) await cut(one, other); };

/** A home of its own for one of the three real bridges, with its skills synced as bridge-runtime.ts does, but in rounds the test starts. */
async function computer(t: TestContext, bridge: Bridge, more: { home?: string; beforeAsk?: (body: SyncRequest) => Promise<void> } = {}) {
  const home = more.home ?? await realpath(await mkdtemp(join(tmpdir(), 'ftown-sync-')));
  const write = async (path: string, content: string | Buffer, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content); await chmod(join(home, path), mode); };
  await write('bin/claude', '#!/bin/sh\n', 0o755);
  const scan = { bridgeId: bridge.id, home, env: { PATH: join(home, 'bin') }, accounts: [], systemFolders: false };
  const sharing = createSkillSharing({ ...scan, settleMs: 0 });
  const peers = skillSyncPeers(bridge.security, bridge.control);
  const sync = createSkillSync({ bridgeId: bridge.id, home, sharing, peers: { ...peers,
    connect: async (peer, byUser) => ![bridge.id, peer.bridgeId].some(id => away.has(id)) && peers.connect(peer, byUser),
    linked: peer => ![bridge.id, peer.bridgeId].some(id => away.has(id)) && peers.linked(peer),
    ask: async (peer, body) => { await more.beforeAsk?.(body); assert.ok(!away.has(bridge.id) && !away.has(peer.bridgeId), 'asked without a network'); return peers.ask(peer, body); } } });
  bridge.api.setSkillSync(sync);
  t.after(async () => { await sync.close(); await rm(home, { recursive: true, force: true }); });
  const change = async (request: SkillChangeRequest) => {
    const plan = await sync.request(request) as SkillChangeAnswer;
    assert.deepEqual([plan.done, plan.conflict], [false, []]);
    const done = await sync.request({ ...request, expect: plan.digest }) as SkillChangeAnswer;
    assert.equal(done.done, true);
    return done;
  };
  const read = (path = `${own}/SKILL.md`) => readFile(join(home, path), 'utf8').then(text => text.replace(/^---[^]*---\n/, '').trim(), () => null);
  const listed = async () => sync.annotate(await scanSkills(scan));
  const states = async () => {
    const list = await listed();
    const found = list.skills.find(item => item.name === 'pdf')?.sync?.states ?? list.syncQuestions?.find(item => item.name === 'pdf')?.states ?? [];
    return Object.fromEntries(found.map(({ id, state }) => [id, state]));
  };
  /** The text of every version the backups hold. */
  const backups = async () => {
    const root = join(home, '.ftown/skill-backups/pdf');
    const found: string[] = [];
    for (const folder of await readdir(root).catch(() => [])) for (const name of await readdir(join(root, folder))) if (name !== 'backup.json') found.push((await read(`.ftown/skill-backups/pdf/${folder}/${name}/SKILL.md`))!);
    return found.sort();
  };
  return { id: bridge.id, bridge, home, write, sync, change, read, listed, states, backups, edit: (body: string) => write(`${own}/SKILL.md`, skill(body)) };
}
type Computer = Awaited<ReturnType<typeof computer>>;
/** Rounds until every computer had its say twice: an edit counts from the second look, and news may travel over a third computer. */
async function rounds(...all: Computer[]): Promise<void> { for (let round = 0; round < 3; round++) for (const one of all) await one.sync.now(); }

async function three(t: TestContext) {
  away.clear();
  const net = await trio(t);
  await openLan(net.a, net.b);
  const a = await computer(t, net.a), b = await computer(t, net.b), c = await computer(t, net.c);
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.write('.claude/skills/pdf/run.sh', 'echo one', 0o755);
  return { net, a, b, c };
}

test('a shared skill and every later edit reach all three computers, with who changed it and which script is new', options, async t => {
  const { a, b, c } = await three(t);
  await a.change({ action: 'share', name: 'pdf' });
  await rounds(a, b, c);
  assert.deepEqual([await b.read(), await c.read()], [null, null], 'shared here only: nothing travels');

  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await rounds(a, b, c);
  for (const other of [b, c]) {
    assert.equal(await other.read('.claude/skills/pdf/SKILL.md'), 'one');
    assert.equal((await lstat(join(other.home, own, 'run.sh'))).mode & 0o100, 0o100);
  }
  await b.edit('two');
  await b.write(`${own}/new.sh`, 'echo new', 0o755);
  await rounds(b, a, c);
  assert.deepEqual([await a.read(), await b.read(), await c.read()], ['two', 'two', 'two']);
  const { sync } = (await c.listed()).skills.find(item => item.name === 'pdf')!;
  assert.deepEqual([sync!.computers, sync!.by, sync!.brought], ['all', b.id, ['new.sh']]);
  for (const one of [a, b, c]) assert.deepEqual(new Set(Object.values(await one.states())), new Set(['same']));
  assert.deepEqual(await a.backups(), ['one', 'one'], 'its folder before sharing, and the version the edit replaced');

  // One computer leaves and keeps its copy; the others go on.
  await c.change({ action: 'unshare', name: 'pdf' });
  await a.edit('three');
  await rounds(a, b, c);
  assert.deepEqual([await b.read(), await c.read('.claude/skills/pdf/SKILL.md'), await c.read()], ['three', 'two', null]);
  assert.equal((await a.states())[c.id], 'left');
  // It comes back: what happened meanwhile is newer.
  await c.change({ action: 'share', name: 'pdf', computers: 'all' });
  await rounds(c, a);
  assert.equal(await c.read(), 'three');
});

test('changed on both sides while apart: nothing is replaced until one is picked, and the other goes to the backup', options, async t => {
  const { net, a, b, c } = await three(t);
  await a.change({ action: 'share', name: 'pdf', computers: [b.id] });
  await rounds(a, b, c);
  assert.equal(await c.read(), null, 'not one of the chosen computers');
  await leave(net.b, net.a, net.c);
  await a.edit('from a');
  await b.edit('from b');
  await rounds(a, b);
  assert.equal((await a.states())[b.id], 'waiting');
  away.clear();
  await rounds(a, b);
  assert.deepEqual([await a.read(), await b.read()], ['from a', 'from b']);
  assert.deepEqual([(await a.states())[b.id], (await b.states())[a.id]], ['conflict', 'conflict']);
  const compared = await b.sync.compare('pdf', a.id);
  assert.match(compared.comparisons[0].files[0].text!, /-from b\n\+from a/);
  assert.deepEqual(await b.sync.request({ action: 'diff', name: 'pdf', against: a.id }), compared, 'the dashboard asks the same');

  const done = await b.change({ action: 'share', name: 'pdf', pick: a.id });
  assert.equal(done.sync!.picked, 'there');
  await rounds(b, a);
  assert.deepEqual([await a.read(), await b.read()], ['from a', 'from a']);
  assert.deepEqual([(await a.states())[b.id], (await b.states())[a.id]], ['same', 'same']);
  assert.ok((await b.backups()).includes('from b'));
});

test('a removal reaches a computer that was offline, but never deletes what was edited there without an answer', options, async t => {
  const { net, a, b, c } = await three(t);
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await rounds(a, b, c);
  await leave(net.b, net.a, net.c);
  await b.edit('edited while away');
  await a.change({ action: 'remove', name: 'pdf', everywhere: true });
  await rounds(a, c);
  assert.deepEqual([await a.read(), await c.read(), await c.read('.claude/skills/pdf/SKILL.md')], [null, null, null]);
  assert.deepEqual(await c.backups(), ['one']);

  away.clear();
  await rounds(a, b);
  assert.equal(await b.read(), 'edited while away');
  assert.deepEqual([(await a.states())[b.id], (await b.states())[a.id]], ['conflict', 'conflict']);
  await b.change({ action: 'share', name: 'pdf', pick: 'here' });
  await rounds(b, a);
  assert.equal(await a.read(), 'edited while away', 'kept, so it is back');

  await leave(net.b, net.a, net.c);
  await a.change({ action: 'remove', name: 'pdf', everywhere: true });
  await rounds(a);
  assert.equal(await b.read(), 'edited while away');
  away.clear();
  await rounds(b, a);
  assert.deepEqual([await b.read(), await a.read()], [null, null], 'an old copy does not bring it back');
  assert.ok((await b.backups()).includes('edited while away'));
});

test('a computer that joins later gets what is for all; its own skill of that name stays until someone picks', options, async t => {
  const net = await trio(t);
  await openLan(net.a, net.b);
  const a = await computer(t, net.a), b = await computer(t, net.b);
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await rounds(a, b);
  const c = await computer(t, net.c);
  await c.write('.claude/skills/pdf/SKILL.md', skill('its own'));
  await rounds(a, b, c);
  assert.equal(await c.read('.claude/skills/pdf/SKILL.md'), 'its own');
  assert.equal(await c.read(), null);
  assert.equal((await c.states())[a.id], 'here');
  assert.equal((await a.states())[c.id], 'different');
  await c.change({ action: 'share', name: 'pdf', pick: a.id });
  await rounds(c, a);
  assert.deepEqual([await c.read('.claude/skills/pdf/SKILL.md'), await c.backups()], ['one', ['its own']]);
  assert.equal((await a.states())[c.id], 'same');
});

test('an older ftown in between is named and skipped, and the others go on', options, async t => {
  const { net, a, b, c } = await three(t);
  // What a bridge answers to a path it does not know.
  t.mock.method(net.c.api as unknown as { dispatchSkillSync(): Promise<unknown> }, 'dispatchSkillSync', async () => ({ status: 403, body: { error: 'permission_denied' } }));
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await rounds(a, b);
  assert.deepEqual([await b.read(), await c.read()], ['one', null]);
  assert.deepEqual(await a.states(), { [b.id]: 'same', [c.id]: 'outdated' });
});

test('a connection that breaks while files travel changes nothing, and the next round begins again', options, async t => {
  const net = await trio(t);
  await openLan(net.a, net.b);
  let breaks = 1;
  const a = await computer(t, net.a);
  const b = await computer(t, net.b, { beforeAsk: async body => { if (body.action === 'get' && body.offset > 0 && breaks-- > 0) await cut(net.a, net.b); } });
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.write('.claude/skills/pdf/large.bin', randomBytes(1_000_000));
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  await b.sync.now();
  assert.equal(breaks, 0);
  assert.equal(await b.read(), null);
  assert.deepEqual(await readdir(join(b.home, '.ftown')).then(names => names.filter(name => name === 'shared-skills.json')), []);
  assert.equal((await a.states())[b.id] === 'same', false);
  await openLan(net.a, net.b);
  await rounds(b, a);
  assert.equal(await b.read(), 'one');
  assert.deepEqual(await readFile(join(b.home, own, 'large.bin')), await readFile(join(a.home, own, 'large.bin')));
});

test('a computer without permission neither gives nor gets, checked again when the files have come', options, async t => {
  const net = await trio(t);
  away.clear();
  await openLan(net.a, net.b);
  let allowed = true, fetched = 0;
  const a = await computer(t, net.a);
  const b = await computer(t, net.b, { beforeAsk: async body => { if (body.action === 'get') { fetched++; allowed = false; } } });
  await a.write('.claude/skills/pdf/SKILL.md', skill('one'));
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  const revalidate = net.b.security.policy.revalidate.bind(net.b.security.policy);
  const guard = t.mock.method(net.b.security.policy, 'revalidate', async (...args: Parameters<typeof revalidate>) => {
    if (args[0].endpoint.id === net.a.endpoint && args[1] === 'control' && !allowed) throw new BridgeSecurityError('permission_denied');
    return revalidate(...args);
  });
  await b.sync.now();
  assert.deepEqual([fetched, await b.read()], [1, null], 'it lost the permission while the files travelled');
  await a.sync.now();
  await b.sync.now();
  assert.deepEqual([fetched, await b.read()], [1, null], 'and nothing is asked for afterwards');
  assert.equal((await a.states())[b.id], 'outdated');
  guard.mock.restore();
  allowed = true;
  await rounds(b, a);
  assert.equal((await a.states())[b.id], 'same');
});

test('two bridges on one home folder notice it and do not sync with each other', options, async t => {
  const { net, a, c } = await three(t);
  await a.change({ action: 'share', name: 'pdf', computers: 'all' });
  const b = await computer(t, net.b, { home: a.home });
  await rounds(a, b, c);
  await c.edit('two');
  await rounds(c, a, b);
  assert.equal(await a.read(), 'two');
  assert.equal((await a.states())[b.id], 'same-folder');
  const version = async () => JSON.parse(await readFile(join(a.home, '.ftown/shared-skills.json'), 'utf8')).sync.pdf.version;
  const before = await version();
  await rounds(a, b, c);
  assert.deepEqual(await version(), before);
});
