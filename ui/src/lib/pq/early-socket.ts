import { relayUrl } from '../../../../bridge/src/workspace/pq/relay-client';

let used = false;

/**
 * At the opening of the page the socket to the relay is dialled while the permission for it is still on its way: on a slow line that spares
 * half a second. Without the permission the relay lets nobody in. Once per page, for the first computer that is asked.
 * `websocket` is for the relay client: its first dial gets this socket if it goes to the same address and the socket still lives.
 * Every other dial is a new one, as always.
 */
export function earlySocket(address: string | undefined = process.env.NEXT_PUBLIC_CENTRIFUGO_URL): { websocket: unknown; drop(): void } | undefined {
  const url = relayUrl(address);
  if (used || !url || typeof WebSocket === 'undefined') return undefined;
  used = true;
  let early: WebSocket | undefined;
  try { early = new WebSocket(url); } catch { return undefined; }
  const drop = () => { early?.close(); early = undefined; };
  return {
    drop,
    websocket: function (this: unknown, endpoint: string, ...rest: string[]) {
      const socket = early;
      if (!socket || rest.length || relayUrl(endpoint) !== url || socket.readyState > WebSocket.OPEN) { drop(); return new WebSocket(endpoint, ...rest); }
      early = undefined;
      // Its `open` is over. The relay client sets its handlers right after this and hears it then.
      if (socket.readyState === WebSocket.OPEN) queueMicrotask(() => { if (socket.readyState === WebSocket.OPEN) socket.onopen?.(new Event('open')); });
      return socket;
    },
  };
}
