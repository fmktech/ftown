import { relayUrl } from '../../../../bridge/src/workspace/pq/relay-client';
import { dropUnusedSockets, prepareSocket, type RelaySocketClass } from '../../../../bridge/src/workspace/pq/patient-socket';

let used = false;

/** Sockets that are still opening for the next try: none stays when the page goes away or nobody looks at it. */
function watchPage(): void {
  const drop = () => dropUnusedSockets(WebSocket as unknown as RelaySocketClass, undefined, true);
  window.addEventListener('pagehide', drop);
  document.addEventListener('visibilitychange', () => { if (document.hidden) drop(); });
}
if (typeof window !== 'undefined') watchPage();

/**
 * At the opening of the page the socket to the relay is dialled while the permission for it is still on its way: on a slow line that spares
 * half a second. Without the permission the relay lets nobody in. Once per page, for the first computer that is asked.
 * The relay client takes it if the permission names the same address. `drop`: it is not needed any more.
 */
export function earlySocket(address: string | undefined = process.env.NEXT_PUBLIC_CENTRIFUGO_URL): { drop(): void } | undefined {
  const url = relayUrl(address);
  if (used || !url || typeof WebSocket === 'undefined') return undefined;
  used = true;
  const dialer = WebSocket as unknown as RelaySocketClass;
  try { prepareSocket(dialer, url); } catch { return undefined; }
  return { drop: () => dropUnusedSockets(dialer, url) };
}
