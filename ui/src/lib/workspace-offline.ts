const enabledKey = 'ftown.workspace.shell.enabled';
export function offlineShellEnabled(): boolean {
  try { return localStorage.getItem(enabledKey) === '1'; } catch { return false; }
}
/** `build`: another one than that of this page when the host already has a newer page to save. */
export async function enableWorkspaceShell(build = process.env.FTOWN_UI_BUILD_ID): Promise<void> {
  if (!navigator.serviceWorker || !window.isSecureContext) throw new Error('This browser cannot save the workspace for offline use.');
  if (!build) throw new Error('This workspace build cannot be saved.');
  const url = '/workspace/sw.js?build=' + encodeURIComponent(build);
  const reg = await navigator.serviceWorker.register(url, { scope: '/workspace/', updateViaCache: 'none' });
  const worker = [reg.installing, reg.waiting, reg.active].find(item => item && new URL(item.scriptURL).search === '?build=' + encodeURIComponent(build));
  if (!worker) throw new Error('Offline setup could not start.');
  if (worker.state !== 'activated') await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (worker.state !== 'activated' && worker.state !== 'redundant') return;
      worker.removeEventListener('statechange', check);
      if (worker.state === 'activated') resolve();
      else reject(new Error('The workspace could not be saved. Reconnect to its web address and try again.'));
    };
    worker.addEventListener('statechange', check);
    check();
  });
  localStorage.setItem(enabledKey, '1');
  // After an update the worker of the old version was still there when the page asked.
  if (loadedMore && build === process.env.FTOWN_UI_BUILD_ID) await saveLoadedFiles(build).catch(() => {});
}

const loaded = new Set<string>();
const remember = (entries: { name: string }[]) => { for (const { name } of entries) if (/\/_next\/static\/[^?#]+\.(?:js|css)(?:\?|$)/.test(name)) loaded.add(name); };
/** The browser's own list ends after 250 entries, and every question to a server is one. What comes later is only told to a listener. */
const watch = listen();
function listen(): PerformanceObserver | undefined {
  if (typeof window === 'undefined') return undefined;
  // This runs while the page starts: a browser that does not know it must only miss the listener, not the page.
  try {
    const observer = new PerformanceObserver(list => remember(list.getEntries()));
    observer.observe({ type: 'resource', buffered: true });
    return observer;
  } catch { return undefined; }
}

let loadedMore = false;
/** What the page loaded after its start and its HTML does not name is saved too, once the page itself is saved. */
export async function saveLoadedFiles(build = process.env.FTOWN_UI_BUILD_ID): Promise<void> {
  loadedMore = true;
  if (!build || !offlineShellEnabled() || !navigator.serviceWorker) return;
  const { active } = await navigator.serviceWorker.ready;
  // The worker of another version would keep them with its own page, and throw them away with it.
  if (!active || new URL(active.scriptURL).search !== '?build=' + encodeURIComponent(build)) return;
  remember(performance.getEntriesByType('resource'));
  remember(watch?.takeRecords() ?? []);
  active.postMessage({ type: 'ftown-save-files', files: [...loaded].slice(-60) });
}

export async function removeWorkspaceShell(): Promise<void> {
  localStorage.removeItem(enabledKey);
  const registration = await navigator.serviceWorker?.getRegistration('/workspace/connect');
  if (registration?.scope === new URL('/workspace/', location.origin).href) await registration.unregister();
  for (const name of await caches.keys()) {
    if (name.startsWith('ftown-workspace-shell-')) await caches.delete(name);
  }
}
