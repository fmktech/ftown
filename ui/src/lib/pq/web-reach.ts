/**
 * Whether the web address of ftown answers. Asked only when something points to an outage, and from then on every 15 s while somebody looks
 * at the page, until it answers again. Any answer counts: this is about the way there.
 */
const FILE = '/workspace/manifest.json';
export const WEB_TIMEOUT_MS = 10_000;
export const WEB_AGAIN_MS = 15_000;

let silent = false, asking = false, timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

export const webSilent = (): boolean => silent;
export function onWebReach(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }

function set(next: boolean) {
  if (silent !== next) { silent = next; for (const listener of listeners) listener(); }
  clearTimeout(timer);
  timer = silent ? setTimeout(() => void askWeb(), WEB_AGAIN_MS) : undefined;
}

export async function askWeb(): Promise<void> {
  if (asking) return;
  if (document.hidden) { if (silent) set(true); return; }
  asking = true;
  try {
    // HEAD: the saved page answers only GET.
    await fetch(FILE, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(WEB_TIMEOUT_MS) });
    set(false);
  } catch { set(true); } finally { asking = false; }
}
