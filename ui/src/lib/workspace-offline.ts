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
}

export async function removeWorkspaceShell(): Promise<void> {
  localStorage.removeItem(enabledKey);
  const registration = await navigator.serviceWorker?.getRegistration('/workspace/connect');
  if (registration?.scope === new URL('/workspace/', location.origin).href) await registration.unregister();
  for (const name of await caches.keys()) {
    if (name.startsWith('ftown-workspace-shell-')) await caches.delete(name);
  }
}
