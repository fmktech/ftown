/* Offline access is explicitly enabled after browser enrollment. Each build installs its public shell as one unit. */
const origin = self.location.origin;
const shell = '/workspace/connect';
const wasm = '/workspace/ftown-tls.wasm';
const build = new URL(self.location.href).searchParams.get('build');
const stores = 'ftown-workspace-shell-';
const cacheName = stores + build;
const assetPath = /^\/_next\/static\/[a-zA-Z0-9_./%()~-]+\.(?:js|css|woff2?)$/;
const workspaceAssets = [
  '/workspace/manifest.json',
  '/workspace/favicon.png',
  '/workspace/apple-touch-icon.png',
  '/workspace/icon-192.png',
  '/workspace/icon-512.png',
];
function asset(value, base) {
  const url = new URL(value, base);
  const deployment = !url.search || /^\?dpl=[a-zA-Z0-9_-]{1,100}$/.test(url.search);
  return url.origin === origin && deployment && (assetPath.test(url.pathname) || url.pathname === wasm || workspaceAssets.includes(url.pathname)) ? url.href : null;
}
function request(url, cache = 'reload') {
  return new Request(url, { credentials: 'omit', redirect: 'error', cache, referrerPolicy: 'no-referrer' });
}
/** Scripts and styles whose name carries their content: the last part ends in 16 hex digits. */
const named = /^\/_next\/static\/(?:chunks|css)\/(?:[^/]+\/)*(?:[^/]*[-.])?[0-9a-f]{16}\.(js|css)$/;
const types = { js: /^(?:text|application)\/(?:x-)?javascript\b/, css: /^text\/css\b/ };
const statics = '/_next/static/';
/** For each page of a version that is opened here: its scripts and styles with the SHA-256 of each, under the ending that their addresses have in that page. */
const lists = new Map();
function listOf(html) {
  const words = (/<meta name="ftown-workspace-files" content="([^"]*)"/.exec(html)?.[1] ?? '').split(' '), files = new Map();
  for (let i = 0; i + 1 < words.length; i += 2) if (named.test(statics + words[i]) && /^[A-Za-z0-9+/]{43}=$/.test(words[i + 1])) files.set(statics + words[i], words[i + 1]);
  return { files, ending: /["']\/_next\/static\/[^"'?\s]+(\?dpl=[a-zA-Z0-9_-]{1,100})["']/.exec(html)?.[1] ?? '' };
}
async function sumOf(bytes) { return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))); }
async function olderStores() {
  try { return (await caches.keys()).filter(name => name.startsWith(stores) && name !== cacheName); } catch { return []; }
}
/** The file of this name from saved pages, whatever its address ends with, and only with the right content: a wrong one must not go on from version to version. */
async function unchanged(url, sum, from) {
  for (const name of sum ? from : []) {
    try {
      const response = await caches.match(url, { cacheName: name, ignoreSearch: true });
      if (!response?.ok) continue;
      const bytes = await response.arrayBuffer();
      if (await sumOf(bytes) === sum) return new Response(bytes, { headers: { 'content-type': response.headers.get('content-type') ?? '' } });
    } catch { /* The next one, or the host. */ }
  }
  return undefined;
}
/** From an older saved page, then the browser's own copy, since the page has just loaded most of its files, then the host. */
async function file(url, sum, from = []) {
  const kind = named.exec(new URL(url).pathname)?.[1];
  const good = response => response.ok && (!kind || types[kind].test(response.headers.get('content-type') ?? ''));
  const older = await unchanged(url, sum, from);
  if (older) return older;
  let response = await fetch(request(url, kind ? 'default' : 'reload'));
  if (kind && !(good(response) && (!sum || await sumOf(await response.clone().arrayBuffer()) === sum))) response = await fetch(request(url));
  if (!good(response)) throw new Error('Workspace asset unavailable');
  return response;
}
/** The largest file by far, the same in many versions, under a name that does not say so. Any copy will do whose content is the one the page names. */
async function encryption(url, sha256, from) {
  if (!sha256) return file(url);
  const sum = btoa(sha256.replace(/../g, two => String.fromCharCode(parseInt(two, 16))));
  const older = await unchanged(url, sum, from);
  if (older) return older;
  for (const cache of ['force-cache', 'reload']) {
    try {
      const response = await fetch(request(url, cache));
      if (!response?.ok) continue;
      const bytes = await response.arrayBuffer();
      if (await sumOf(bytes) === sum) return new Response(bytes, { headers: { 'content-type': 'application/wasm' } });
    } catch { /* The next one. */ }
  }
  throw new Error('Workspace encryption file unavailable');
}
async function cacheShell() {
  if (!build || !/^[a-zA-Z0-9._-]{1,100}$/.test(build)) throw new Error('Invalid workspace build');
  const cache = await caches.open(cacheName);
  // The browser also brings a newer version of this file to a page of an older build. That page is saved already, and is gone from the host.
  if (await cache.match(shell)) return '';
  const response = await fetch(request(shell));
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) throw new Error('Workspace shell unavailable');
  const html = await response.clone().text();
  if (!html.includes('<meta name="ftown-workspace-build" content="' + build + '"')) throw new Error('Workspace build changed');
  const resources = new Set([wasm, ...workspaceAssets].map(path => new URL(path, origin).href));
  for (const match of html.matchAll(/(?<![\w-])(?:src|href)=["']([^"']+)["']/g)) {
    const url = asset(match[1], origin);
    if (url) resources.add(url);
  }
  if (!Array.from(resources).some(url => new URL(url).pathname.endsWith('.js')) || resources.size > 200) throw new Error('Missing workspace assets');
  try {
    // A marker (the shell document) becomes visible only after every required asset has arrived.
    const sha256 = /<meta name="ftown-workspace-encryption" content="([0-9a-f]{64})"/.exec(html)?.[1];
    const { files, ending } = listOf(html), from = await olderStores();
    // All have ended before a failure deletes the store: none may be put into it afterwards.
    const saved = await Promise.allSettled(Array.from(resources, async url => cache.put(url, await (new URL(url).pathname === wasm ? encryption(url, sha256, from) : file(url, files.get(new URL(url).pathname), from)))));
    for (const { status, reason } of saved) if (status === 'rejected') throw reason;
    const fonts = new Set();
    // The styles are in the page itself, or in files of their own.
    const styles = [[html, origin]];
    for (const url of resources) if (new URL(url).pathname.endsWith('.css')) styles.push([await (await cache.match(url)).text(), url]);
    for (const [css, stylesheet] of styles) {
      for (const match of css.matchAll(/url\(\s*["']?([^\s)'"]+)/g)) {
        const url = asset(match[1], stylesheet);
        if (url && /\.woff2?$/.test(new URL(url).pathname)) fonts.add(url);
      }
    }
    if (fonts.size > 100) throw new Error('Unexpected workspace font count');
    await cache.addAll(Array.from(fonts, url => request(url)));
    await cache.put(shell, response);
    // What the page loads later, the map for example, goes over to the new version too. The older saved page is deleted soon. An extra, as in saveMore.
    try {
      for (const [path, sum] of files) {
        const url = origin + path + ending, later = resources.has(url) ? undefined : await unchanged(url, sum, from);
        if (later) await cache.put(url, later);
      }
    } catch { /* The page loads and saves them again when it needs them. */ }
    return html;
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
}
/**
 * The map is the first page, but the HTML does not name its files. So that it also opens at a first start without internet, they are saved
 * after the page: an extra whose failure does not spoil the saved page, and which holds up the new version by at most 5 s. If the browser ends
 * the worker meanwhile, the map is missing here until the page has loaded it itself once.
 */
async function saveMap(html) {
  try {
    const { files, ending } = listOf(html), cache = await caches.open(cacheName), signal = AbortSignal.timeout(5000);
    for (const name of (/<meta name="ftown-workspace-map" content="([^"]*)"/.exec(html)?.[1] ?? '').split(' ').slice(0, 20)) {
      const path = statics + name, sum = files.get(path), url = origin + path + ending;
      if (!sum || await cache.match(url)) continue;
      const response = await fetch(request(url, 'default'), { signal, priority: 'low' }), bytes = await response.arrayBuffer();
      if (response.ok && await sumOf(bytes) === sum) await cache.put(url, new Response(bytes, { headers: { 'content-type': response.headers.get('content-type') ?? '' } }));
    }
  } catch { /* The page saves them when it has loaded them itself. */ }
}

/** The page is the same one with the gateway selected or, from a notification, with a session to open. */
function known(url) {
  const names = [...url.searchParams.keys()];
  return new Set(names).size === names.length && names.every(name => name === 'gateway' ? url.searchParams.get(name) === '1'
    : (name === 'session' || name === 'attention') && /^[A-Za-z0-9_-]{1,200}$/.test(url.searchParams.get(name)));
}
function sorry() {
  return new Response('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>ftown</title>' +
    '<style>:root{color-scheme:light dark;--paper:#dfe4ea;--ink:#1c1b2b;--green:#0f6b3d;--on:#fff}@media(prefers-color-scheme:dark){:root{--paper:#14151f;--ink:#f0f1f8;--green:#7fe3a6;--on:#242638}}</style></head>' +
    '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,-apple-system,sans-serif">' +
    '<main style="padding:24px;max-width:400px"><h1 style="margin:0 0 8px;font-size:20px">ftown could not be opened</h1><p style="margin:0 0 20px">Check the connection, then load the page again.</p>' +
    '<button onclick="location.reload()" style="min-height:44px;padding:0 20px;border:0;border-radius:8px;background:var(--green);color:var(--on);font:inherit;font-weight:600">Reload</button></main></body></html>',
    { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'" } });
}
/** The whole page within the limit. The limit also cuts a body that is still on its way, and half a page stays dark. */
async function whole(req, limit) {
  const live = await fetch(req, { signal: AbortSignal.timeout(limit) });
  if (!live.ok) throw new Error('Workspace page unavailable');
  const body = await live.arrayBuffer();
  const headers = new Headers(live.headers);
  // The body is already unpacked.
  headers.delete('content-encoding'); headers.delete('content-length');
  return new Response(body, { status: live.status, headers });
}
async function openShell(req) {
  let kept;
  try { kept = await (await caches.open(cacheName)).match(shell); } catch { /* Without a saved page there is only the network. */ }
  try {
    if (!kept) return await fetch(req);
    const live = await whole(req, 2500);
    // It may be a newer version, and most of its scripts are in the saved page. Its addresses have an ending of their own: an open page of another version does not get them.
    const { files, ending } = listOf(await live.clone().text());
    lists.delete(ending); lists.set(ending, files);
    if (lists.size > 5) lists.delete(lists.keys().next().value);
    return live;
  } catch { /* The UI host can be offline while the private bridge is reachable. */ }
  return kept ?? sorry();
}
/** The saved file of this very address, or an unchanged one for a newer page. */
async function openFile(req, url) {
  return await (await caches.open(cacheName)).match(req.url) ?? await unchanged(req.url, lists.get(url.search)?.get(url.pathname), [cacheName]) ?? fetch(req);
}

self.addEventListener('install', event => event.waitUntil(cacheShell().then(saveMap).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith(stores) && name !== cacheName) await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== origin) return;
  if (req.mode === 'navigate' && url.pathname === shell && known(url)) {
    event.respondWith(openShell(req));
  } else if (asset(req.url, origin)) {
    event.respondWith(openFile(req, url));
  }
});

/** Files the page loaded later, the map for example, which its HTML does not name. An extra: whatever fails here, the saved page stays. */
async function saveMore(files) {
  const cache = await caches.open(cacheName);
  if (!await cache.match(shell)) return;
  const resources = new Set(files.slice(0, 60).map(file => typeof file === 'string' ? asset(file, origin) : null).filter(url => url && assetPath.test(new URL(url).pathname)));
  for (const url of resources) {
    try {
      if (await cache.match(url)) continue;
      // The page has just loaded it, and its name changes with its content: the browser's own copy will do.
      const response = await fetch(request(url, 'default'));
      if (response.ok) await cache.put(url, response);
    } catch { /* Offline, or gone with a newer version. The page asks again at its next start. */ }
  }
}
self.addEventListener('message', event => {
  if (event.data?.type !== 'ftown-save-files' || !Array.isArray(event.data.files) || !event.source?.url || new URL(event.source.url).origin !== origin) return;
  event.waitUntil(saveMore(event.data.files).catch(() => {}));
});

self.addEventListener('notificationclick', event => {
  const data = event.notification.data;
  if (data?.type !== 'ftown-workspace-attention' || !/^[A-Za-z0-9_-]{1,200}$/.test(data.sessionId) ||
      (data.attentionId !== null && !/^[A-Za-z0-9_-]{1,200}$/.test(data.attentionId))) return;
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window' });
    const page = pages.find(client => new URL(client.url).pathname === shell);
    if (page) {
      page.postMessage({ type: 'ftown-open-session', sessionId: data.sessionId, attentionId: data.attentionId });
      await page.focus();
      return;
    }
    const url = new URL(shell, origin);
    url.searchParams.set('session', data.sessionId);
    if (data.attentionId) url.searchParams.set('attention', data.attentionId);
    await self.clients.openWindow(url.href);
  })());
});
