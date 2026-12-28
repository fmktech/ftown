import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../../public/workspace/sw.js', import.meta.url), 'utf8');
const origin = 'https://workspace.example';
const shell = '/workspace/connect';
const wasm = '/workspace/ftown-tls.wasm';
const css = '/_next/static/css/styles.css';
const js = '/_next/static/chunks/dashboard.js?dpl=current';
const font = '/_next/static/media/interface.woff2';
const inlineFont = '/_next/static/media/inline.woff2';
const branding = ['manifest.json', 'favicon.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png']
  .map(path => '/workspace/' + path);
/** Styles in the page itself carry the names of their files, which are no addresses. */
const html = `<meta name="ftown-workspace-build" content="fixture"><script src="${js}"></script>
<link rel="stylesheet" href="${css}"><style data-href="/_next/static/css/a.css /_next/static/css/b.css">@font-face{src:url(${inlineFont})}</style><a href="/dashboard">Account</a><img src="/api/private-session">`;
function worker() {
  const files = new Map([[wasm, 'wasm'], [shell, html], [css, `@font-face{src:url(${font})}`], [js, 'dashboard'], [font, 'font'], [inlineFont, 'font'], ...branding.map(path => [path, path] as const)]);
  const stored = new Map<string,Response>();
  const address = (v: string | Request) => new URL(typeof v === 'string' ? v : v.url, origin).href;
  const fetch = vi.fn(async (v: Request, _init?: RequestInit) => {
    const { pathname, search } = new URL(address(v));
    const data = files.get(pathname + search);
    if (!data) throw new Error('Offline');
    return new Response(data, { headers: { 'content-type': pathname === shell ? 'text/html' : 'application/octet-stream' } });
  });
  const listeners = new Map<string, (event: unknown) => void>();
  const cache = {
    match: async (v: string | Request) => stored.get(address(v))?.clone(),
    put: async (v: string | Request, response: Response) => { stored.set(address(v), response.clone()); },
    addAll: async (inputs: Request[]) => { for (const req of inputs) stored.set(address(req), await fetch(req)); },
  };
  runInNewContext(source, { self: { location: new URL(origin + '/workspace/sw.js?build=fixture'), skipWaiting() {}, clients: { claim() {} },
    addEventListener(type: string, cb: (event: unknown) => void) { listeners.set(type, cb); } },
    URL, Headers, Request: class extends Request { constructor(url: string, init: RequestInit) { super(address(url), init); } },
    AbortSignal, Response, fetch, caches: { open: async () => cache, delete: async () => stored.clear() } });
  function navigate(path: string, method = 'GET', mode = 'navigate'): Promise<Response> | undefined {
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: { method, mode, url: address(path) }, respondWith(result: Promise<Response>) { answer = result; } });
    return answer;
  }
  async function install() {
    let work: Promise<void> | undefined;
    listeners.get('install')!({ waitUntil(p: Promise<void>) { work = p; } });
    await work;
  }
  async function save(names: unknown, from = origin + shell) {
    let work: Promise<void> | undefined;
    listeners.get('message')!({ data: { type: 'ftown-save-files', files: names }, source: { url: from }, waitUntil(p: Promise<void>) { work = p; } });
    await work;
  }
  return { files, stored, fetch, navigate, install, save };
}

it('saves anonymous shell assets from one build and restores them with the host offline', async () => {
  const w = worker();
  await w.install();
  expect([...w.stored.keys()].map(url => url.slice(origin.length)).sort()).toEqual([wasm, shell, css, js, font, inlineFont, ...branding].sort());
  expect(w.fetch.mock.calls.every(([req]) => req.credentials === 'omit')).toBe(true);
  w.files.clear();
  expect(await (await w.navigate(shell))?.text()).toBe(html);
  expect(await (await w.navigate(shell + '?gateway=1'))?.text()).toBe(html);
  expect(await (await w.navigate(js, 'GET', 'cors'))?.text()).toBe('dashboard');
  expect(await (await w.navigate(wasm, 'GET', 'cors'))?.text()).toBe('wasm');
  for (const path of branding) expect(await (await w.navigate(path, 'GET', 'cors'))?.text()).toBe(path);
  for (const path of ['/dashboard', '/login', shell + '?invite=other', '/api/security/info', '/api/workspace/browser']) expect(w.navigate(path)).toBeUndefined();
  expect(w.navigate('https://gateway.example/api/security/envelope', 'POST', 'cors')).toBeUndefined();
});

it('keeps partial offline installs unavailable when a referenced asset cannot be fetched', async () => {
  const w = worker();
  w.files.delete(js);
  await expect(w.install()).rejects.toThrow();
  expect(w.stored.size).toBe(0);
});

/** A page whose first part arrives at once and the rest never, until the limit of the worker cuts it. */
function halfPage(signal?: AbortSignal | null): Response {
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('<!DOCTYPE html><head>'));
    signal?.addEventListener('abort', () => controller.error(signal.reason));
  } }), { headers: { 'content-type': 'text/html' } });
}

it('opens the saved page when the rest of the live page does not arrive in time', async () => {
  const w = worker();
  await w.install();
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  try {
    w.fetch.mockImplementation(async (_request: Request, init?: RequestInit) => halfPage(init?.signal));
    const answer = w.navigate(shell)!;
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(2500));
    limit.abort(new DOMException('late', 'TimeoutError'));
    expect(await (await answer).text()).toBe(html);
  } finally { timeout.mockRestore(); }
});

it('sets no limit when there is no saved page to fall back to', async () => {
  const w = worker();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    expect(await (await w.navigate(shell))?.text()).toBe(html);
    expect(timeout).not.toHaveBeenCalled();
  } finally { timeout.mockRestore(); }
});

it('answers with a sentence and a button when neither the host nor a saved page is there', async () => {
  const w = worker();
  w.files.clear();
  const page = await w.navigate(shell);
  expect(page?.headers.get('content-type')).toContain('text/html');
  expect(await page?.text()).toMatch(/ftown could not be opened.*Reload<\/button>/);
});

it('opens the saved page also for the link of a notification', async () => {
  const w = worker();
  await w.install();
  w.files.clear();
  for (const query of ['?session=worker_1', '?session=worker_1&attention=evt-2', '?gateway=1&session=worker_1']) {
    expect(await (await w.navigate(shell + query))?.text(), query).toBe(html);
  }
  for (const query of ['?session=..%2Fbad', '?session=a&session=b', '?gateway=2']) expect(w.navigate(shell + query), query).toBeUndefined();
});

it('takes a newer version of the worker for a saved page whose build is gone from the host', async () => {
  const w = worker();
  await w.install();
  w.files.set(shell, html.replace('fixture', 'next'));
  w.files.delete(js);
  await w.install();
  w.files.clear();
  expect(await (await w.navigate(shell))?.text()).toBe(html);
});

it('saves files the page loaded later, and only those of the page itself', async () => {
  const w = worker(), map = '/_next/static/chunks/map.js', style = '/_next/static/css/map.css';
  w.files.set(map, 'map'); w.files.set(style, 'map style'); w.files.set('/api/private', 'secret');
  await w.save([map]);
  expect(w.stored.size).toBe(0); // Without a saved page there is nothing to add to.
  await w.install();
  const before = w.stored.size;
  await w.save([origin + map, style, '/api/private', 'https://other.example/_next/static/chunks/map.js', shell, 7, null]);
  await w.save([map], 'https://other.example/');
  await w.save('no list');
  expect(w.stored.size).toBe(before + 2);
  w.files.clear();
  expect(await (await w.navigate(map, 'GET', 'cors'))?.text()).toBe('map');
});

it('keeps the saved page when a later file cannot be fetched', async () => {
  const w = worker();
  await w.install();
  const before = [...w.stored.keys()];
  w.files.set('/_next/static/chunks/there.js', 'there');
  await w.save(['/_next/static/chunks/gone.js', '/_next/static/chunks/there.js']);
  expect([...w.stored.keys()]).toEqual([...before, origin + '/_next/static/chunks/there.js']);
  w.files.clear();
  expect(await (await w.navigate(shell))?.text()).toBe(html);
});

it('takes later files from the browser\'s own store, the page itself always fresh', async () => {
  const w = worker(), map = '/_next/static/chunks/map.js';
  await w.install();
  expect(w.fetch.mock.calls.every(([req]) => req.cache === 'reload')).toBe(true);
  w.files.set(map, 'map'); w.fetch.mockClear();
  await w.save([map, js]);
  // `js` is saved with the page already.
  expect(w.fetch.mock.calls.map(([req]) => [new URL(req.url).pathname, req.cache])).toEqual([[map, 'default']]);
});

it('stores no answer that is an error, and takes at most 60 files', async () => {
  const w = worker(), many = Array.from({ length: 70 }, (_, i) => `/_next/static/chunks/more-${i}.js`);
  await w.install();
  const before = w.stored.size;
  w.fetch.mockImplementation(async () => new Response('gone', { status: 404 }));
  await w.save(['/_next/static/chunks/map.js']);
  expect(w.stored.size).toBe(before);
  w.fetch.mockImplementation(async () => new Response('there'));
  await w.save(many);
  expect(w.stored.size).toBe(before + 60);
});

describe('the page asks its worker to save what it loaded later', () => {
  type Listener = () => void;
  /** `active`: the version of the worker that is there. `arrive` lets the one that was registered take over. */
  async function page({ active, enabled = true }: { active: string; enabled?: boolean }) {
    vi.resetModules();
    const told: Array<{ build: string; files: string[] }> = [];
    const made = (build: string, state: string) => {
      const listeners = new Set<Listener>();
      return { state, listeners, scriptURL: `https://x.example/workspace/sw.js?build=${build}`, postMessage: ({ files }: { files: string[] }) => { told.push({ build, files }); },
        addEventListener: (_: string, run: Listener) => { listeners.add(run); }, removeEventListener: (_: string, run: Listener) => { listeners.delete(run); } };
    };
    const registration: { active: ReturnType<typeof made>; waiting: null; installing: ReturnType<typeof made> | null } = { active: made(active, 'activated'), waiting: null, installing: null };
    const store = new Map(enabled ? [['ftown.workspace.shell.enabled', '1']] : []);
    vi.stubEnv('FTOWN_UI_BUILD_ID', 'B');
    vi.stubGlobal('window', { isSecureContext: true });
    vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } });
    vi.stubGlobal('performance', { getEntriesByType: () => ['/_next/static/chunks/map.js', '/_next/static/css/map.css?dpl=x', '/_next/static/chunks/map.js', '/api/private', '/workspace/icon-192.png'].map(path => ({ name: 'https://x.example' + path })) });
    vi.stubGlobal('navigator', { serviceWorker: { get ready() { return Promise.resolve(registration); }, register: async (url: string) => {
      if (url.endsWith('=' + active)) return registration;
      registration.installing = made(url.split('=')[1], 'installing');
      return registration;
    } } });
    const arrive = () => { const next = registration.installing!; next.state = 'activated'; registration.active = next; registration.installing = null; next.listeners.forEach(run => run()); };
    return { told, arrive, registration, ...await import('./workspace-offline') };
  }
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const files = ['https://x.example/_next/static/chunks/map.js', 'https://x.example/_next/static/css/map.css?dpl=x'];

  it('names each script and style once, and nothing else', async () => {
    const p = await page({ active: 'B' });
    await p.saveLoadedFiles();
    expect(p.told).toEqual([{ build: 'B', files }]);
  });
  it('at the first start after an update waits for the worker of this version', async () => {
    const p = await page({ active: 'A' });
    const saved = p.saveLoadedFiles(), enabled = p.enableWorkspaceShell();
    await saved;
    expect(p.told).toEqual([]);
    await vi.waitFor(() => expect(p.registration.installing?.listeners.size).toBe(1));
    p.arrive();
    await enabled;
    expect(p.told).toEqual([{ build: 'B', files }]);
  });
  it('asks for nothing where offline use is not wanted, or nothing was loaded later', async () => {
    const off = await page({ active: 'B', enabled: false });
    await off.saveLoadedFiles();
    expect(off.told).toEqual([]);
    const plain = await page({ active: 'B' });
    await plain.enableWorkspaceShell();
    expect(plain.told).toEqual([]);
  });
  it('names a file that came after the browser\'s list was full', async () => {
    let tell = (_: { getEntries(): { name: string }[] }) => {}; const waiting = [{ name: 'https://x.example/_next/static/chunks/last.js' }, { name: 'https://x.example/api/private' }];
    vi.stubGlobal('PerformanceObserver', class { constructor(listener: typeof tell) { tell = listener; } observe() {} takeRecords() { return waiting; } });
    const p = await page({ active: 'B' });
    tell({ getEntries: () => [{ name: 'https://x.example/_next/static/chunks/late.js' }] });
    await p.saveLoadedFiles();
    expect(p.told[0].files).toEqual(['https://x.example/_next/static/chunks/late.js', ...files, 'https://x.example/_next/static/chunks/last.js']);
  });
  it.each(['the kind of listener', 'listeners at all'])('starts and still names the files of the list in a browser that does not know %s', async what => {
    vi.stubGlobal('PerformanceObserver', what === 'listeners at all' ? undefined : class { observe() { throw new TypeError('entryTypes is missing'); } takeRecords() { return []; } });
    const p = await page({ active: 'B' });
    await p.saveLoadedFiles();
    expect(p.told).toEqual([{ build: 'B', files }]);
  });
  it('does not put its files to a newer version that is only prepared', async () => {
    const p = await page({ active: 'B' });
    await p.saveLoadedFiles(); p.told.length = 0;
    const enabled = p.enableWorkspaceShell('C');
    await vi.waitFor(() => expect(p.registration.installing?.listeners.size).toBe(1));
    p.arrive();
    await enabled;
    expect(p.told).toEqual([]);
  });
});
