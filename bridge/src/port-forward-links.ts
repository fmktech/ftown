import type { LocalApiServer } from './local-api-server.js';
import { PeerTargetError, type PeerControl } from './peer-control.js';
import { PeerLinkError, type PeerLinks } from './peer-link.js';
import { PortForwarder } from './port-forward.js';
import type { PortForwardLinks, PortForwardOpen } from './port-forward-protocol.js';
import type { LedgerBridge } from './security/ledger/protocol.js';

/** The longest connect() waits for a link: the command that asked gives up after 60 s, and a check of the port follows. */
export const PORT_FORWARD_CONNECT_MS = 35_000;
/** Open requests in progress per link. The other bridge drops what exceeds 32, and the link carries other requests too. */
export const PORT_FORWARD_MAX_REQUESTS = 16;

interface Roster { peers(): LedgerBridge[]; current(): boolean }

/** Limits the requests in progress per link; the rest start in the order they came. */
export class RequestTurns {
  private readonly links = new Map<string, { running: number; waiting: Set<() => void> }>();
  /** Links with requests, running or waiting. */
  get size(): number { return this.links.size; }

  async run<T>(channel: string, signal: AbortSignal, request: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const link = this.links.get(channel) ?? { running: 0, waiting: new Set() };
    this.links.set(channel, link);
    if (link.running < PORT_FORWARD_MAX_REQUESTS) link.running++;
    else await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener('abort', leave);
        resolve();
      };
      const leave = () => {
        link.waiting.delete(start);
        reject(signal.reason);
      };
      link.waiting.add(start);
      signal.addEventListener('abort', leave, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await request();
    } finally {
      const [next] = link.waiting;
      if (next) {
        // The turn passes on, so `running` stays.
        link.waiting.delete(next);
        next();
      } else if (--link.running === 0) this.links.delete(channel);
    }
  }
}

/**
 * The port forwarder's links over this bridge's own. Channels are the names this bridge receives on, so a stream bound to a link
 * matches the frames that later arrive on it.
 */
export function portForwardLinks(links: Pick<PeerLinks, 'bridgeId' | 'preferredLink' | 'isLinkOpen' | 'linkRequestChannel' | 'sendOnLink' | 'holdLink'>,
  control: Pick<PeerControl, 'resolve' | 'connectDirect' | 'connectionError' | 'portRequest'>, roster: Roster): PortForwardLinks {
  const turns = new RequestTurns();
  const requestLink = (endpointId: string, channel: string) => {
    const target = links.linkRequestChannel(endpointId, channel);
    if (!target) throw new PeerLinkError('unsent');
    return target;
  };
  return {
    connect: async (bridge, kind) => {
      if (bridge.trim() === links.bridgeId) return { error: 'That is this computer. Choose another bridge with --bridge.' };
      try {
        const { bridgeId } = control.resolve(bridge);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([control.connectDirect(bridgeId, kind).catch(() => false), new Promise<void>(resolve => {
            timer = setTimeout(resolve, PORT_FORWARD_CONNECT_MS);
            timer.unref();
          })]);
        } finally { clearTimeout(timer); }
        const link = links.preferredLink(bridgeId);
        return link ? { bridgeId, ...link } : { error: control.connectionError(bridgeId) };
      } catch (error) {
        // The bridge is unknown, or left while this one dialed.
        if (error instanceof PeerTargetError) return { error: error.message };
        throw error;
      }
    },
    request: async (endpointId, channel, body, signal) => {
      requestLink(endpointId, channel);
      return turns.run(channel, signal, async () => {
        const target = requestLink(endpointId, channel);
        const { status, body: answer } = await control.portRequest(target.bridgeId, target.channel, body as PortForwardOpen, signal);
        const refused = answer !== null && typeof answer === 'object' && !Array.isArray(answer) && answer.error === 'port_forward_refused';
        // Anything else was said before the other forwarder saw the request, so its status is not about the port.
        return { status: status === 200 || refused || status === 503 ? status : 400 };
      });
    },
    send: (endpointId, channel, frame, signal) => links.sendOnLink(endpointId, channel, frame, signal),
    isOpen: (endpointId, channel) => links.isLinkOpen(endpointId, channel),
    hold: channel => links.holdLink(channel),
    bridgeName: id => {
      const peer = roster.peers().find(({ bridgeId, endpoint }) => bridgeId === id || endpoint.id === id);
      if (peer) return peer.label || peer.bridgeId;
      try { return roster.current() ? null : undefined; } catch { return undefined; }
    },
  };
}

/** Forwards of local ports to other bridges, and the ports they may open here unless FTOWN_PORT_FORWARD=0. Restoring is up to the caller. */
export function attachPortForwarding(options: { links: PeerLinks; control: PeerControl; api: Pick<LocalApiServer, 'setPortForwarder'>;
  roster: Roster; file: string; ownPorts(): Iterable<number>; env: { FTOWN_PORT_FORWARD?: string } }): PortForwarder {
  const { links, control, api, roster, file, env } = options;
  const forwarder = new PortForwarder({
    links: portForwardLinks(links, control, roster),
    file,
    enabled: env.FTOWN_PORT_FORWARD !== '0',
    ownPorts: () => options.ownPorts(),
  });
  links.setPortForwarder(forwarder);
  api.setPortForwarder(forwarder);
  return forwarder;
}
