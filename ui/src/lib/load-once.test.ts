import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

/* Saving the page for offline takes what is here already, and only the right thing. The worker of public/workspace/sw.js with a host, the browser's own copies and its stores. */

const source = readFileSync(new URL('../../public/workspace/sw.js', import.meta.url), 'utf8'), origin = 'https://workspace.example';
const shell = '/workspace/connect', wasm = '/workspace/ftown-tls.wasm', icons = ['manifest.json', 'favicon.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png'].map(name => '/workspace/' + name);
const kept = '/_next/static/chunks/162-0123456789abcdef.js', changed = (build: string) => `/_next/static/chunks/app/workspace/connect/page-${build === 'one' ? '1' : '2'}111111111111111.js`, style = '/_next/static/css/0fb7d856df2f9aa8.css', plain = '/_next/static/chunks/plain.js';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
type File = { body: string; type: string; status?: number };
const typeOf = (path: string) => path.endsWith('.js') ? 'application/javascript; charset=UTF-8' : path.endsWith('.css') ? 'text/css' : path === wasm ? 'application/wasm' : 'image/png';

function device() {
  const host = new Map<string, File>(), own = new Map<string, File>(), stores = new Map<string, Map<string, { body: ArrayBuffer; type: string }>>(), line: string[] = [], found = { after: () => {} };
  const address = (value: string | Request) => new URL(typeof value === 'string' ? value : value.url, origin).href, path = (url: string) => new URL(url).pathname + new URL(url).search;
  const answer = ({ body, type, status = 200 }: File) => new Response(body, { status, headers: { 'content-type': type } });
  const fetch = async (value: Request) => {
    const name = path(address(value)), copy = own.get(name);
    if (copy && (value.cache === 'force-cache' || value.cache === 'default' && name.startsWith('/_next/static/'))) return answer(copy);
    line.push(name);
    const file = host.get(name); if (!file) throw new TypeError('Offline');
    own.set(name, file); return answer(file);
  };
  const open = (name: string) => { if (!stores.has(name)) stores.set(name, new Map()); const files = stores.get(name)!; return {
    match: async (value: string | Request) => { const file = files.get(address(value)); return file && new Response(file.body, { headers: { 'content-type': file.type } }); },
    put: async (value: string | Request, response: Response) => { files.set(address(value), { body: await response.arrayBuffer(), type: response.headers.get('content-type') ?? '' }); },
    addAll: async (all: Request[]) => { for (const one of all) { const response = await fetch(one); if (!response.ok) throw new TypeError('Not ok'); await open(name).put(one, response); } },
    keys: async () => [...files.keys()].map(url => ({ url })) }; };
  const caches = { open: async (name: string) => open(name), keys: async () => { const names = [...stores.keys()]; found.after(); return names; }, delete: async (name: string) => stores.delete(name),
    match: async (value: string, { cacheName }: { cacheName: string }) => stores.has(cacheName) ? open(cacheName).match(value) : undefined };
  /** The host has this version. */
  const release = (build: string, encryption: string, options: { query?: string; named?: boolean } = {}) => {
    const { query = '', named = true } = options; host.clear();
    const files = [kept, changed(build), style, plain], put = (name: string, body: string) => host.set(name, { body, type: typeOf(name.split('?')[0]) });
    for (const name of files) put(name + query, name === plain ? `plain ${build}` : name);
    for (const name of icons) put(name, name);
    put(wasm, encryption);
    host.set(shell, { type: 'text/html', body: `<meta name="ftown-workspace-build" content="${build}">${named ? `<meta name="ftown-workspace-encryption" content="${sha(encryption)}"/>` : ''}${files.map(name => name === style ? `<link href="${name}${query}">` : `<script src="${name}${query}"></script>`).join('')}` });
  };
  const worker = (build: string) => {
    const listeners = new Map<string, (event: unknown) => void>();
    runInNewContext(source, { self: { location: new URL(`${origin}/workspace/sw.js?build=${build}`), skipWaiting() {}, clients: { claim() {} }, addEventListener: (type: string, run: (event: unknown) => void) => listeners.set(type, run) },
      URL, Headers, Response, AbortSignal, AbortController, setTimeout, Uint8Array, btoa, crypto: webcrypto, fetch, caches, Request: class extends Request { constructor(url: string, init: RequestInit) { super(new URL(url, origin), init); } } });
    const event = (type: string) => { let work: Promise<void> | undefined; listeners.get(type)!({ waitUntil(given: Promise<void>) { work = given; } }); return work!; };
    return { install: () => event('install'), activate: () => event('activate'),
      ask: async (name: string) => { let given: Promise<Response> | undefined; listeners.get('fetch')!({ request: { method: 'GET', mode: name === shell ? 'navigate' : 'cors', url: origin + name }, respondWith(result: Promise<Response>) { given = result; } }); return (await given!).text(); } };
  };
  /** The page itself has loaded its files. */
  const load = () => { for (const [name, file] of host) if (!icons.includes(name)) own.set(name, file); };
  const save = async (build: string) => { const one = worker(build); line.length = 0; await one.install(); await one.activate(); return one; };
  const stored = (build: string, name: string) => { const file = stores.get('ftown-workspace-shell-' + build)?.get(origin + name); return file && { text: Buffer.from(file.body).toString(), type: file.type }; };
  return { host, own, stores, line, found, release, worker, load, save, stored };
}
const always = [shell, ...icons, plain].sort();

it('fetches nothing again that the page has just loaded', async () => {
  const d = device(); d.release('one', 'lock'); d.load(); await d.save('one');
  expect([...d.line].sort()).toEqual(always);
  for (const name of [kept, changed('one'), style]) expect(d.stored('one', name)?.text).toBe(name);
  expect(d.stored('one', wasm)).toEqual({ text: 'lock', type: 'application/wasm' });
});

it.each(['', '?dpl=two'])('an update fetches only what is new, addresses end with "%s"', async query => {
  const d = device(); d.release('one', 'lock'); d.load(); await d.save('one');
  // The browser's own copy of the large file is gone by now, the saved one is not.
  d.own.delete(wasm); d.release('two', 'lock', { query }); const page = await d.save('two');
  expect([...d.line].sort()).toEqual([shell, ...icons, plain + query, changed('two') + query, ...(query ? [kept + query, style + query] : [])].sort());
  expect(d.stored('two', wasm)?.text).toBe('lock'); expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-two']);
  d.host.clear(); expect(await page.ask(shell)).toContain('content="two"');
});

it('takes the encryption file from an older saved page only when it is the one of the page', async () => {
  const d = device(); d.release('one', 'lock'); d.load(); await d.save('one');
  d.release('two', 'new lock'); await d.save('two');
  expect(d.line).toContain(wasm); expect(d.stored('two', wasm)?.text).toBe('new lock');
});

it('saves nothing when the host has another encryption file than the page names, and saves at the next start', async () => {
  const d = device(); d.release('one', 'lock'); d.load(); const old = await d.save('one');
  d.release('two', 'new lock'); d.host.set(wasm, { body: 'newer lock', type: 'application/wasm' });
  await expect(d.save('two')).rejects.toThrow('encryption'); expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-one']);
  const full = d.host; const files = new Map(full); full.clear(); expect(await old.ask(shell)).toContain('content="one"'); expect(await old.ask(wasm)).toBe('lock');
  for (const [name, file] of files) full.set(name, file); full.set(wasm, { body: 'new lock', type: 'application/wasm' });
  await d.save('two'); expect(d.stored('two', wasm)?.text).toBe('new lock');
});

it('heals a wrong script of an older saved page with the next update', async () => {
  const d = device(); d.release('one', 'lock'); d.load(); await d.save('one');
  const files = d.stores.get('ftown-workspace-shell-one')!; files.set(origin + kept, { body: new TextEncoder().encode('wrong').buffer as ArrayBuffer, type: 'text/javascript' });
  d.release('two', 'lock'); await d.save('two'); expect(d.stored('two', kept)?.text).toBe(kept);
});

it('does not save a page of the host under the name of a script: asks anew, then gives up', async () => {
  const wrong = { body: '<html>', type: 'text/html' }, d = device(); d.release('one', 'lock'); d.load(); d.own.set(kept, wrong); d.own.set(style, wrong);
  await d.save('one'); expect(d.stored('one', kept)?.text).toBe(kept); expect(d.stored('one', style)?.text).toBe(style); expect(d.line).toEqual(expect.arrayContaining([kept, style]));
  d.release('two', 'lock'); d.own.set(kept, wrong); d.host.set(kept, wrong);
  await expect(d.save('two')).rejects.toThrow('asset'); expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-one']);
});

it.each([kept, plain, icons[2]])('saves nothing when the host answers with an error for %s', async name => {
  const d = device(); d.release('one', 'lock'); d.host.set(name, { ...d.host.get(name)!, status: 500 });
  await expect(d.save('one')).rejects.toThrow(); expect([...d.stores.keys()]).toEqual([]);
});

it('an update that breaks off leaves the older saved page whole, and the one after it is saved', async () => {
  const d = device(); d.release('one', 'lock'); d.load(); const old = await d.save('one');
  d.release('two', 'new lock'); d.host.delete(changed('two')); await expect(d.save('two')).rejects.toThrow();
  expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-one']); d.host.clear();
  expect(await old.ask(shell)).toContain('content="one"'); for (const name of [kept, changed('one'), style]) expect(await old.ask(name)).toBe(name); expect(await old.ask(wasm)).toBe('lock');
  d.release('three', 'new lock'); await d.save('three'); expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-three']); expect(d.stored('three', wasm)?.text).toBe('new lock');
});

it('an older saved page that vanishes meanwhile is not made anew, and the file comes from elsewhere', async () => {
  const d = device(); d.release('one', 'lock'); d.load(); await d.save('one'); d.own.delete(wasm); d.release('two', 'lock');
  // Between the look at the names and the look into the store.
  d.found.after = () => { d.stores.delete('ftown-workspace-shell-one'); };
  await d.worker('two').install(); expect(d.line).toContain(wasm); expect([...d.stores.keys()]).toEqual(['ftown-workspace-shell-two']);
});

it('for a page that does not name its encryption file it is fetched as before', async () => {
  const d = device(); d.release('one', 'lock', { named: false }); d.load(); await d.save('one');
  expect(d.line).toContain(wasm); expect(d.stored('one', wasm)?.text).toBe('lock');
});

it('the page names the encryption file that the build puts beside it', () => {
  const root = new URL('../../', import.meta.url), { files } = JSON.parse(readFileSync(new URL('wasm/ftown-tls/dist/manifest.json', root), 'utf8'));
  expect(createHash('sha256').update(readFileSync(new URL('wasm/ftown-tls/dist/ftown-tls.wasm', root))).digest('hex')).toBe(files['ftown-tls.wasm'].sha256);
});
