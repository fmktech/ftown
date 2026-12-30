import { createHash, webcrypto } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { buildFiles, mapFiles } from './build-files';

/* After an update the scripts that stayed the same come from the saved page of the version before, although their addresses end differently. The worker of public/workspace/sw.js. */

const source = readFileSync(new URL('../../public/workspace/sw.js', import.meta.url), 'utf8'), origin = 'https://workspace.example', shell = '/workspace/connect';
const js = (name: string) => `/_next/static/chunks/${name}.js`;
const same = js('162-0123456789abcdef'), map = js('485.b14425fe9015a1f6'), page = (build: string) => js(`app/workspace/connect/page-${createHash('md5').update(build).digest('hex').slice(0, 16)}`);
const sum = (text: string) => createHash('sha256').update(text).digest('base64');
type Kept = { body: ArrayBuffer; type: string };

/** A browser with its stores and its own copies, and a host that keeps the files of every version under the ending of that version, as the hosted one does. */
function device() {
  const host = new Map<string, { body: string; type: string }>(), own = new Map<string, { body: string; type: string }>(), stores = new Map<string, Map<string, Kept>>(), line: string[] = [], fault = { put: '', hangs: '', half: false }, limit = { reached: () => {} };
  /** The worker's limits end when the test says so. */
  const limits = { timeout: () => { const control = new AbortController(); limit.reached = () => control.abort(); return control.signal; } };
  const address = (value: string | Request) => new URL(typeof value === 'string' ? value : value.url, origin).href;
  const answer = ({ body, type }: { body: string; type: string }) => new Response(body, { headers: { 'content-type': type } });
  const fetch = async (value: Request, init?: { signal?: AbortSignal }) => {
    const url = new URL(address(value)), name = url.pathname + url.search, copy = own.get(name);
    if (copy && (value.cache === 'force-cache' || value.cache === 'default' && name.startsWith('/_next/'))) return answer(copy);
    line.push(name); if (fault.hangs && name.includes(fault.hangs) && fault.half) return new Response(new ReadableStream({ start(body) { body.enqueue(new Uint8Array(3)); init?.signal?.addEventListener('abort', () => body.error(new Error('Too slow'))); } }), { headers: { 'content-type': 'application/javascript' } });
    if (fault.hangs && name.includes(fault.hangs)) return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('Too slow')))); const file = host.get(name); if (!file) throw new TypeError('Offline');
    if (name.startsWith('/_next/')) own.set(name, file);
    return answer(file);
  };
  const find = (store: string, url: string, ignoreSearch = false) => { const files = stores.get(store), key = ignoreSearch ? [...files?.keys() ?? []].find(name => name.split('?')[0] === url.split('?')[0]) : url, file = key && files?.get(key);
    return file ? new Response(file.body, { headers: { 'content-type': file.type } }) : undefined; };
  const caches = { keys: async () => [...stores.keys()], delete: async (name: string) => stores.delete(name),
    match: async (value: string, { cacheName, ignoreSearch }: { cacheName: string; ignoreSearch?: boolean }) => find(cacheName, address(value), ignoreSearch),
    open: async (name: string) => { if (!stores.has(name)) stores.set(name, new Map()); const files = stores.get(name)!; return { match: async (value: string | Request) => find(name, address(value)), addAll: async () => {},
      put: async (value: string | Request, response: Response) => { if (fault.put && address(value).includes(fault.put)) throw new Error('Quota'); files.set(address(value), { body: await response.arrayBuffer(), type: response.headers.get('content-type') ?? '' }); } }; } };
  /** The host has this version now. `bytes`: what its files hold when it is not their name. */
  const release = (build: string, { bytes = {}, named = true, extra = false, ending = `?dpl=${build}` }: { bytes?: Record<string, string>; named?: boolean; extra?: boolean; ending?: string } = {}) => {
    const files = [same, page(build), map], text = (name: string) => bytes[name] ?? name;
    for (const name of files) host.set(name + ending, { body: text(name), type: 'application/javascript' });
    for (const name of ['manifest.json', 'favicon.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'ftown-tls.wasm']) host.set('/workspace/' + name, { body: 'the same', type: 'image/png' });
    host.set(shell, { type: 'text/html', body: `<meta name="ftown-workspace-build" content="${build}"/>${named ? `<meta name="ftown-workspace-files" content="${files.map(name => `${name.replace('/_next/static/', '')} ${sum(text(name))}`).join(' ')}"/>` : ''}`
      + (extra ? `<meta name="ftown-workspace-map" content="${map.replace('/_next/static/', '')}"/>` : '') + [same, page(build)].map(name => `<script src="${name}${ending}"></script>`).join('') });
  };
  const worker = (build: string) => {
    const listeners = new Map<string, (event: unknown) => void>();
    runInNewContext(source, { self: { location: new URL(`${origin}/workspace/sw.js?build=${build}`), skipWaiting() {}, clients: { claim() {} }, addEventListener: (type: string, run: (event: unknown) => void) => listeners.set(type, run) },
      URL, Headers, Response, AbortSignal: limits, AbortController, setTimeout, Uint8Array, btoa, crypto: webcrypto, fetch, caches, Request: class extends Request { constructor(url: string, init: RequestInit) { super(new URL(url, origin), init); } } });
    const work = async (type: string, more = {}) => { let done: Promise<void> | undefined; listeners.get(type)!({ ...more, waitUntil(given: Promise<void>) { done = given; } }); await done; };
    const ask = async (name: string) => { let given: Promise<Response> | undefined;
      listeners.get('fetch')!({ request: { method: 'GET', mode: name === shell ? 'navigate' : 'cors', url: origin + name }, respondWith(result: Promise<Response>) { given = result; } }); return (await given!).text(); };
    return { ask, async save() { await work('install'); await work('activate'); }, later: (...files: string[]) => work('message', { data: { type: 'ftown-save-files', files }, source: { url: origin + shell } }) };
  };
  const text = (build: string, name: string) => { const file = stores.get('ftown-workspace-shell-' + build)?.get(origin + name); return file && Buffer.from(file.body).toString(); };
  const damage = (build: string, name: string) => stores.get('ftown-workspace-shell-' + build)!.set(origin + name, { body: new TextEncoder().encode('wrong').buffer as ArrayBuffer, type: 'application/javascript' });
  /** The first version is saved with the map, and nothing of it is among the browser's own copies any more. */
  const first = async () => { release('one'); const one = worker('one'); await one.save(); await one.later(map + '?dpl=one'); own.clear(); line.length = 0; return one; };
  return { host, own, stores, line, fault, limit, release, worker, text, damage, first };
}
/** As a browser does it: the page, its scripts, the map. */
const open = async (one: { ask(name: string): Promise<string> }, build: string) => { await one.ask(shell); return Promise.all([same, page(build), map].map(name => one.ask(`${name}?dpl=${build}`))); };

it('after an update only the changed script goes over the line, for the page and for saving it', async () => {
  const d = device(), old = await d.first(); d.release('two');
  expect(await open(old, 'two')).toEqual([same, page('two'), map]); expect(d.line).toEqual([shell, page('two') + '?dpl=two']);
  d.line.length = 0; const next = d.worker('two'); await next.save();
  expect(d.line.filter(name => name.startsWith('/_next/'))).toEqual([]);
  for (const name of [same, page('two'), map]) expect(d.text('two', name + '?dpl=two')).toBe(name);
  await next.later(map + '?dpl=two'); expect(d.line.filter(name => name.startsWith('/_next/'))).toEqual([]);
  d.host.clear(); expect(await open(next, 'two')).toEqual([same, page('two'), map]);
});

it('a damaged saved file is asked anew and not carried on', async () => {
  const d = device(), old = await d.first(); d.damage('one', same + '?dpl=one'); d.damage('one', map + '?dpl=one'); d.release('two');
  await old.ask(shell); expect(await old.ask(same + '?dpl=two')).toBe(same); expect(d.line).toContain(same + '?dpl=two');
  await d.worker('two').save(); expect(d.text('two', same + '?dpl=two')).toBe(same); expect(d.text('two', map + '?dpl=two')).toBeUndefined();
});

it('an open page of the older version gets its own part from the host, never the one of the newer version', async () => {
  const d = device(); await d.first(); d.release('two', { bytes: { [map]: 'new map' } }); const next = d.worker('two');
  await next.ask(shell); await next.save(); await next.ask(shell); await next.later(map + '?dpl=two'); expect(d.text('two', map + '?dpl=two')).toBe('new map');
  d.line.length = 0; expect(await next.ask(map + '?dpl=one')).toBe(map); expect(d.line).toEqual([map + '?dpl=one']);
});

it('two newer versions, opened one after the other, each get only what is theirs', async () => {
  const d = device(), old = await d.first(); d.release('two', { bytes: { [same]: 'other' } }); await old.ask(shell); d.release('three'); await old.ask(shell); d.line.length = 0;
  expect(await old.ask(same + '?dpl=two')).toBe('other'); expect(await old.ask(same + '?dpl=three')).toBe(same); expect(d.line).toEqual([same + '?dpl=two']);
  for (const build of ['two', 'three']) expect(await old.ask(`${map}?dpl=${build}`)).toBe(map); expect(d.line).toHaveLength(1);
});

it.each([['a page without a list', true, false], ['a worker that was ended after the page', false, true]])('as before with %s: from the host', async (_what, asked, named) => {
  const d = device(), old = await d.first(); d.release('two', { named }); if (asked) await old.ask(shell); d.line.length = 0;
  expect(await old.ask(same + '?dpl=two')).toBe(same); expect(d.line).toEqual([same + '?dpl=two']);
});

it('without internet the saved page and its files open, also after a look for a newer one', async () => {
  const d = device(), old = await d.first(); d.host.clear(); expect(await open(old, 'one')).toEqual([same, page('one'), map]);
});

it('a copy of the browser with other content is asked anew, a file of the host with other content is saved as before', async () => {
  const d = device(); d.release('one'); d.own.set(same + '?dpl=one', { body: 'wrong', type: 'text/javascript' }); await d.worker('one').save(); expect(d.text('one', same + '?dpl=one')).toBe(same);
  d.release('two'); d.host.set(page('two') + '?dpl=two', { body: 'rewritten by a proxy', type: 'text/javascript' }); await d.worker('two').save(); expect(d.text('two', page('two') + '?dpl=two')).toBe('rewritten by a proxy');
});

it('the page is saved although a later part cannot be taken over', async () => {
  const d = device(); await d.first(); d.release('two'); d.fault.put = map; await d.worker('two').save();
  expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-two']); expect(d.text('two', shell)).toContain('content="two"'); expect(d.text('two', map + '?dpl=two')).toBeUndefined();
});

it('an update that breaks off leaves the older saved page whole', async () => {
  const d = device(), old = await d.first(); d.release('two'); d.host.delete(page('two') + '?dpl=two'); await expect(d.worker('two').save()).rejects.toThrow();
  expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-one']); d.host.clear(); expect(await open(old, 'one')).toEqual([same, page('one'), map]);
});

let folder = '';
afterEach(() => { vi.unstubAllEnvs(); if (folder) rmSync(folder, { recursive: true }); folder = ''; });
it('the build lists what the page can load, with the hash of each, and nothing of other pages; outside of a build nothing', () => {
  folder = mkdtempSync(join(tmpdir(), 'build-')); const hash = '0123456789abcdef';
  const ours = [`chunks/1-${hash}.js`, `chunks/2.${hash}.js`, `chunks/app/layout-${hash}.js`, `chunks/app/workspace/connect/page-${hash}.js`, `chunks/main-app-${hash}.js`, `css/${hash}.css`];
  for (const name of [...ours, `chunks/app/local/page-${hash}.js`, `chunks/pages/_app-${hash}.js`, `chunks/framework-${hash}.js`, `chunks/main-${hash}.js`, 'chunks/plain.js']) { mkdirSync(join(folder, name, '..'), { recursive: true }); writeFileSync(join(folder, name), name); }
  expect(buildFiles(folder)).toBe(''); vi.stubEnv('NEXT_PHASE', 'phase-production-build');
  expect(buildFiles(folder)).toBe(ours.map(name => `${name} ${sum(name)}`).join(' '));
});

/* The map is the first page, also for who has never had it: it is saved with the version. */
const SAVED = 'ftown-workspace-shell-two';
it('the map is saved with a new version although no older one has it, and opens without internet', async () => {
  const d = device(); d.release('one'); await d.worker('one').save(); expect(d.text('one', map + '?dpl=one')).toBeUndefined();
  d.release('two', { extra: true }); const two = d.worker('two'); await two.save(); d.host.clear();
  expect(await open(two, 'two')).toEqual([same, page('two'), map]);
});

it.each(['before its first byte', 'in its middle'])('a map that hangs %s holds up the new version only until the limit', async where => {
  const d = device(); d.release('two', { extra: true }); d.fault.hangs = map; d.fault.half = where === 'in its middle'; const saving = d.worker('two').save();
  await vi.waitFor(() => expect(d.line).toContain(map + '?dpl=two')); expect(d.text('two', shell)).toContain('content="two"');
  let saved = false; void saving.then(() => { saved = true; }); d.limit.reached(); await new Promise(done => setImmediate(done)); expect(saved).toBe(true); for (const name of [same, page('two')]) expect(d.text('two', name + '?dpl=two')).toBe(name); expect([...d.stores.get(SAVED)!.keys()].some(name => name.includes(map))).toBe(false);
});

it.each(['other content', 'no file', 'no room'])('with %s for the map the page is saved without it, and the page itself can bring it later', async what => {
  const d = device(); d.release('two', { extra: true }); const good = d.host.get(map + '?dpl=two')!;
  if (what === 'other content') d.host.set(map + '?dpl=two', { ...good, body: 'wrong' }); else if (what === 'no file') d.host.delete(map + '?dpl=two'); else d.fault.put = map;
  const two = d.worker('two'); await two.save(); expect(d.text('two', shell)).toContain('content="two"'); expect(d.text('two', map + '?dpl=two')).toBeUndefined();
  d.host.set(map + '?dpl=two', good); d.own.clear(); d.fault.put = ''; await two.later(map + '?dpl=two'); expect(d.text('two', map + '?dpl=two')).toBe(map);
});

it('the map is not loaded again when an older version has the same one', async () => {
  const d = device(); await d.first(); d.release('two', { extra: true }); await d.worker('two').save();
  expect(d.text('two', map + '?dpl=two')).toBe(map); expect(d.line).not.toContain(map + '?dpl=two');
});

it('the build names what the import of the map loads, and nothing of other late parts; outside of a build nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-map-')), noted = join(dir, 'react-loadable-manifest.json');
  try {
    writeFileSync(noted, JSON.stringify({ 'lib/map-loader.ts -> @/components/map': { id: 1, files: ['static/css/5d0fe2d6faa2c8f4.css', 'static/chunks/815.efcaa3fca2bee07e.js'] }, 'lib/management-loader.ts -> @/components/management': { id: 2, files: ['static/chunks/558.069d877d667f9d38.js'] } }));
    expect(mapFiles(noted)).toBe(''); vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    expect(mapFiles(noted)).toBe('chunks/815.efcaa3fca2bee07e.js css/5d0fe2d6faa2c8f4.css'); expect(mapFiles(join(dir, 'none'))).toBe('');
  } finally { rmSync(dir, { recursive: true }); }
});
