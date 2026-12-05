/* Offline access is explicitly enabled after browser enrollment. Each build installs its public shell as one unit. */
const origin = self.location.origin;
const shell = '/workspace/connect';
const wasm = '/workspace/ftown-tls.wasm';
const build = new URL(self.location.href).searchParams.get('build');
const cacheName = 'ftown-workspace-shell-' + build;
const assetPath = /^\/_next\/static\/[a-zA-Z0-9_./%()~-]+\.(?:js|css|woff2?)$/;
function asset(value, base) {
  const url = new URL(value, base);
  const deployment = !url.search || /^\?dpl=[a-zA-Z0-9_-]{1,100}$/.test(url.search);
  return url.origin === origin && deployment && (assetPath.test(url.pathname) || url.pathname === wasm) ? url.href : null;
}
function request(url) {
  return new Request(url, { credentials: 'omit', redirect: 'error', cache: 'reload', referrerPolicy: 'no-referrer' });
}
async function cacheShell() {
  if (!build || !/^[a-zA-Z0-9._-]{1,100}$/.test(build)) throw new Error('Invalid workspace build');
  const response = await fetch(request(shell));
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) throw new Error('Workspace shell unavailable');
  const html = await response.clone().text();
  if (!html.includes('<meta name="ftown-workspace-build" content="' + build + '"')) throw new Error('Workspace build changed');
  const resources = new Set([new URL(wasm, origin).href]);
  for (const match of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
    const url = asset(match[1], origin);
    if (url) resources.add(url);
  }
  if (!Array.from(resources).some(url => new URL(url).pathname.endsWith('.js')) || resources.size > 200) throw new Error('Missing workspace assets');
  const cache = await caches.open(cacheName);
  if (await cache.match(shell)) return;
  try {
    // A marker (the shell document) becomes visible only after every required asset has arrived.
    await cache.addAll(Array.from(resources, request));
    const fonts = new Set();
    for (const stylesheet of resources) {
      if (!new URL(stylesheet).pathname.endsWith('.css')) continue;
      const css = await (await cache.match(stylesheet)).text();
      for (const match of css.matchAll(/url\(\s*["']?([^\s)'"]+)/g)) {
        const url = asset(match[1], stylesheet);
        if (url && /\.woff2?$/.test(new URL(url).pathname)) fonts.add(url);
      }
    }
    if (fonts.size > 100) throw new Error('Unexpected workspace font count');
    await cache.addAll(Array.from(fonts, request));
    await cache.put(shell, response);
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
}

self.addEventListener('install', event => event.waitUntil(cacheShell().then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith('ftown-workspace-shell-') && name !== cacheName) await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== origin) return;
  if (req.mode === 'navigate' && url.pathname === shell && (!url.search || url.search === '?gateway=1')) {
    event.respondWith((async () => {
      try {
        const live = await fetch(req, { signal: AbortSignal.timeout(2500) });
        if (live.ok) return live;
      } catch { /* The UI host can be offline while the private bridge is reachable. */ }
      return (await (await caches.open(cacheName)).match(shell)) ?? Response.error();
    })());
  } else if (asset(req.url, origin)) {
    event.respondWith((async () => (await (await caches.open(cacheName)).match(req.url)) ?? fetch(req))());
  }
});
