import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSkillSharing } from './skill-sharing.js';
import { createSkillSync, type SkillSync } from './skill-sync.js';
import type { SyncRequest } from './skill-sync-protocol.js';
import type { SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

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
