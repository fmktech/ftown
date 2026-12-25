import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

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
  return { files, stored, fetch, navigate, install };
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
