import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { scanSkills } from './skill-inventory.js';
import { createSkillSharing } from './skill-sharing.js';
import { createSkillSync, type SkillSync } from './skill-sync.js';
import type { SyncRequest } from './skill-sync-protocol.js';
import type { SkillChangeAnswer, SkillChangeRequest } from './skills-protocol.js';

export const skill = (body: string) => `---\nname: pdf\ndescription: d\n---\n${body}\n`;
export const own = '.ftown/shared-skills/pdf/SKILL.md';

/** Computers that a page shows; two on one home folder as a list. */
export interface Shows { shows?: Array<string | string[]> }
/** Any number of computers on a network a test can take apart. `D=A` is another bridge on the home folder of A. */
/** `accounts`: of each computer, as `claude:work`. */
export async function network(t: TestContext, ...names: string[]) { return networkWith(t, {}, ...names); }
export async function networkWith(t: TestContext, accounts: Record<string, string[]>, ...names: string[]) {
  const ids = names.map(name => name.split('=')[0]), homeOf = new Map(names.flatMap(name => name.includes('=') ? [name.split('=') as [string, string]] : [])), homes = new Map<string, string>();
  /** Computers whose ftown is from before the marks: nobody gets any from them, and they read none. */ const old = new Set<string>();
  /** Computers before 0.30.142: they know the marks, but no choice for each computer. */ const plainChoice = new Set<string>();
  const plain = <T>(from: string, to: string, value: T): T => [from, to].some(id => old.has(id) || plainChoice.has(id)) ? JSON.parse(JSON.stringify(value, (key, item) => (key === 'marks' && (old.has(from) || old.has(to))) || key === 'reach' || key === 'named' || key === 'chosen' || key === 'passed' || key === 'perComputer' ? undefined : item)) : value;
  /** The other side works in this process, so a look costs next to nothing; the 200 ms are for a real line. */ const limits: { exchangeMs?: number; transferMs?: number; busyMs?: number } = { busyMs: 5 };
  const syncs = new Map<string, SkillSync>();
  const away = new Set<string>();
  /** Lets a test change something between two pages of a list. */
  const hooks: { /** A list is about to be read. */ listing?: (id: string) => Promise<void>; /** A clean-up has the lock and is about to read, or has read, the open questions. */ questions?: (id: string, when: 'before' | 'after') => Promise<void>; /** A look that may write a new edit has begun. */ looking?: (id: string) => void; asked?: (from: string, body: SyncRequest, to: string) => Promise<void>; answered?: (from: string, body: SyncRequest, /** Can be changed. */ answer: any, to: string) => void; packed?: (from: string, to: string) => void; /** While a change is made. */ step?: (id: string, step: string) => void | Promise<void> } = {};
  /** Computers that are paired no more; `A C`: only A does not know C. */ const gone = new Set<string>();
  const looks = new Set<Promise<unknown>>(); let over = false;
  const make = async (id: string) => {
    const shared = homes.get(homeOf.get(id) ?? '');
    const home = shared ?? await realpath(await mkdtemp(join(tmpdir(), 'ftown-skill-net-')));
    homes.set(id, home);
    const write = async (path: string, content: string, mode = 0o644) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content, { mode }); };
    await write('bin/claude', '#!/bin/sh\n', 0o755);
    await write('bin/codex', '#!/bin/sh\n', 0o755);
    const scan = { bridgeId: id, home, env: { PATH: join(home, 'bin') }, accounts: (accounts[homeOf.get(id) ?? id] ?? []).map(name => ({ id: name.split(':')[1], harness: name.split(':')[0] as 'claude', configDir: join(home, `.${name.replace(':', '-')}`) })), systemFolders: false };
    for (const { configDir } of scan.accounts) await mkdir(configDir, { recursive: true });
    /** Every look at the list of this computer. */
    const looked = async () => {
      if (over) throw new Error('This network has ended');
      const one = (async () => { await hooks.listing?.(id); return syncs.get(id)!.annotate(await scanSkills(scan)); })();
      looks.add(one);
      try { return await one; } finally { looks.delete(one); }
    };
    const boot = () => {
      const sharing = createSkillSharing({ ...scan, settleMs: 0, /* Its rule for links is the one of 0.30.140, and its record knows nothing of a choice for each computer. */ older: () => old.has(id) || plainChoice.has(id), checkpoint: step => hooks.step?.(id, step) }), { pack } = sharing.sync;
      sharing.sync.pack = (name, hash, to) => { hooks.packed?.(id, to); return pack(name, hash, to); };
      const { clean } = sharing, { current } = sharing.sync;
      sharing.clean = (request, asked) => clean(request, async () => { await hooks.questions?.(id, 'before'); const names = await asked!(); await hooks.questions?.(id, 'after'); return names; });
      sharing.sync.current = edits => { if (edits !== 'look' && edits !== 'held') hooks.looking?.(id); return current(edits); };
      const sync = createSkillSync({ bridgeId: id, home, sharing, ...limits,
        peers: { list: () => ids.filter(other => other !== id && !gone.has(other) && !gone.has(`${id} ${other}`)).map(other => ({ bridgeId: other, label: other })), allowed: async () => async () => {},
          connect: async peer => !away.has(id) && !away.has(peer.bridgeId), linked: peer => !away.has(id) && !away.has(peer.bridgeId), turn: () => () => {},
          ask: async (peer, body) => { await hooks.asked?.(id, body, peer.bridgeId); const answer = JSON.parse(JSON.stringify(await syncs.get(peer.bridgeId)!.serve(id, plain(id, peer.bridgeId, body)))); hooks.answered?.(id, body, answer, peer.bridgeId); return { status: 200, body: plain(id, peer.bridgeId, answer) }; } } });
      syncs.set(id, sync);
    };
    boot();
    // Another bridge can still write in the same home.
    // A page can still read a list when its test is over. One who reads while the folder goes away makes a new file in it.
    t.after(async () => { over = true; await Promise.allSettled(looks); await Promise.all([...syncs.values()].map(one => one.close())); await rm(home, { recursive: true, force: true }); });
    /** `shows`: the change comes from a page that shows these computers and has just read the list of this one. */
    const seen = async <T extends Shows>({ shows, ...value }: T): Promise<Omit<T, 'shows'>> => shows ? { ...value, saw: { mark: (await looked()).skills.find(item => item.name === 'pdf' && item.shared)?.sync?.mark ?? null, shows: shows.map(one => Array.isArray(one) ? one : [one]) } } : value;
    const request = async (from: SkillChangeRequest & Shows) => { const value = await seen(from) as SkillChangeRequest; const plan = await syncs.get(id)!.request(value) as SkillChangeAnswer; assert.deepEqual(plan.conflict, []); const done = await syncs.get(id)!.request({ ...value, expect: plan.digest }) as SkillChangeAnswer; assert.equal(done.done, true); return done; };
    const read = (path: string) => readFile(join(home, path), 'utf8').then(text => text.replace(/^---[^]*---\n/, '').trim(), () => null);
    return { id, home, write, serve: (from: string, body: SyncRequest) => syncs.get(id)!.serve(from, body), plan: async (value: Omit<SkillChangeRequest, 'name'> & Shows) => await syncs.get(id)!.request({ name: 'pdf', ...await seen(value) } as SkillChangeRequest) as SkillChangeAnswer, now: () => syncs.get(id)!.now(), tick: () => syncs.get(id)!.tick(),
      share: (computers?: 'here' | 'all' | string[], more: Partial<SkillChangeRequest> & Shows = {}) => request({ action: 'share', name: 'pdf', ...(computers && { computers }), ...more }),
      end: (action: 'unshare' | 'remove', everywhere = false) => request({ action, name: 'pdf', ...(everywhere && { everywhere: true as const }) }),
      pick: (pick: string) => request({ action: 'share', name: 'pdf', pick }),
      /** An edit wherever the skill is now, shared or not. */
      edit: async (body: string) => { for (const path of await read(own) !== null ? [own] : ['.claude/skills/pdf/SKILL.md', '.agents/skills/pdf/SKILL.md']) await write(path, skill(body)); },
      /** Computers this one syncs it with. */ list: async (): Promise<'all' | string[]> => { const entry = JSON.parse(await readFile(join(home, '.ftown/shared-skills.json'), 'utf8').catch(() => '{}')).sync?.pdf; return entry?.state === 'shared' ? entry.computers : []; },
      /** The folders of harnesses and accounts that have it: `claude`, `claude:work`, `agents`; with `=` when it is a copy of its own. */
      where: async () => { const found: string[] = []; for (const name of ['agents', 'claude', 'codex', ...scan.accounts.map(account => `${account.harness}-${account.id}`)]) { const info = await lstat(join(home, `.${name}`, 'skills/pdf')).catch(() => null); if (info) found.push(name.replace('-', ':') + (info.isSymbolicLink() ? '' : '=')); } return found.join(' '); },
      sync: async () => (await looked()).skills.find(item => item.name === 'pdf' && item.sync)?.sync,
      has: () => read('.claude/skills/pdf/SKILL.md'), shared: () => read(own),
      states: async () => { const list = await looked(); /* A folder that is not part of the sharing may hold a copy of its own. */ const found = list.skills.find(item => item.name === 'pdf' && item.sync)?.sync?.states ?? list.syncQuestions?.find(item => item.name === 'pdf')?.states ?? []; return Object.fromEntries(found.map(({ id: other, state }) => [other, state])); },
      ask: (value: SkillChangeRequest) => syncs.get(id)!.request(value),
      /** What the page and the command line get. */ listed: async () => looked(),
      off: async () => (await looked()).skills.find(item => item.name === 'pdf' && item.sync?.off)?.sync?.off,
      /** What a backup of ~/.ftown holds of the skill; `only`: a part of it. Gives back a function that restores it. */
      backup: async (only: 'all' | 'record' = 'all') => { const files = await Promise.all(['.ftown/shared-skills.json', ...only === 'all' ? [own] : []].map(async path => [join(home, path), await readFile(join(home, path), 'utf8')] as const));
        return async () => { const here = ids.filter(other => homes.get(other) === home); await Promise.all(here.map(other => syncs.get(other)!.close())); for (const [path, content] of files) await writeFile(path, content); for (const other of here) await all[other].restart(async () => {}); }; },
      restart: async (change: () => Promise<void>) => { await syncs.get(id)!.close(); await change(); boot(); } };
  };
  const all: Record<string, Awaited<ReturnType<typeof make>>> = Object.fromEntries(await Promise.all(ids.filter(id => !homeOf.has(id)).map(async id => [id, await make(id)] as const)));
  for (const id of homeOf.keys()) all[id] = await make(id);
  /**
   * Ends when no computer does anything any more. One that is told of a new version answers at once and fetches it afterwards: until then its folder can be the old
   * one, or for a moment none at all, between the two renames of a change.
   */
  const idle = async (): Promise<void> => { while ((await Promise.all([...syncs.values()].map(one => one.idle()))).some(Boolean)); };
  const rounds = async (times = 3) => { for (let round = 0; round < times; round++) for (const id of ids) if (!away.has(id)) await all[id].now(); await idle(); };
  await all.A.write('.claude/skills/pdf/SKILL.md', skill('one'));
  return { ...all, away, gone, old, plainChoice, hooks, limits, idle, rounds } as unknown as { A: Awaited<ReturnType<typeof make>>; B: Awaited<ReturnType<typeof make>>; C: Awaited<ReturnType<typeof make>>; /** Only when there is one of that name. */ D: Awaited<ReturnType<typeof make>>; away: Set<string>; gone: Set<string>; old: Set<string>; plainChoice: Set<string>; limits: typeof limits; hooks: typeof hooks; idle: typeof idle; rounds: typeof rounds };
}
