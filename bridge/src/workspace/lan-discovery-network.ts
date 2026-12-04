import { createSocket, type Socket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { privateHost } from '../peer-lan-address.js';
import type { LanDiscoverySource } from './lan-discovery-wire.js';

const GROUP = '239.255.70.85';
const PORT = 47643;
const MAX_INTERFACES = 8;
const INTERFACE_REFRESH_MS = 5_000;

function lanIPv4(address: string): boolean {
  return isIPv4(address) && !address.startsWith('127.') && privateHost(address);
}

function ipv4Number(address: string): number {
  return address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0);
}

function localInterfaces(): Map<string, number> {
  const interfaces = new Map<string, number>();
  for (const entry of Object.values(networkInterfaces())) {
    for (const info of entry ?? []) {
      if (info.family !== 'IPv4' || info.internal || !lanIPv4(info.address) || !isIPv4(info.netmask)) continue;
      const mask = ipv4Number(info.netmask) >>> 0;
      if (mask !== 0) interfaces.set(info.address, mask);
      if (interfaces.size === MAX_INTERFACES) return interfaces;
    }
  }
  return interfaces;
}

function closeSocket(socket: Socket): void {
  try { socket.close(); } catch { /* An unsuccessful bind may leave no socket. */ }
}

export interface LanDiscoveryLink {
  source: LanDiscoverySource;
  contains(address: string): boolean;
  query(frame: Buffer): void;
  reply(frame: Buffer, target: LanDiscoverySource): void;
}

function openLink(address: string, mask: number, onAnswer: (frame: Buffer, from: LanDiscoverySource, link: LanDiscoveryLink) => void) {
  const socket = createSocket('udp4');
  const link: LanDiscoveryLink = {
    source: { address, port: 0 },
    contains: remote => lanIPv4(remote) && (ipv4Number(remote) & mask) === (ipv4Number(address) & mask),
    query: frame => send(frame, { address: GROUP, port: PORT }),
    reply: (frame, target) => send(frame, target),
  };
  let closed = false;
  function send(frame: Buffer, target: LanDiscoverySource): void {
    if (!closed && link.source.port !== 0) socket.send(frame, target.port, target.address, () => {});
  }
  const ready = new Promise<LanDiscoveryLink | undefined>(resolve => {
    socket.on('close', () => { closed = true; resolve(undefined); });
    socket.on('error', () => { closed = true; closeSocket(socket); resolve(undefined); });
    socket.on('message', (frame, source) => {
      if (!closed && link.contains(source.address)) onAnswer(frame, source, link);
    });
    socket.bind(0, address, () => {
      if (closed) return;
      try {
        socket.setMulticastInterface(address);
        socket.setMulticastTTL(1);
        socket.setTTL(1);
        link.source.port = socket.address().port;
        resolve(link);
      } catch {
        closed = true;
        closeSocket(socket);
        resolve(undefined);
      }
    });
    socket.unref();
  });
  return { mask, link, ready, get closed() { return closed; }, close() { closed = true; closeSocket(socket); } };
}

export function startLanDiscoveryNetwork(
  onQuery: (frame: Buffer, from: LanDiscoverySource, link: LanDiscoveryLink) => void,
  onAnswer: (frame: Buffer, from: LanDiscoverySource, link: LanDiscoveryLink) => void,
) {
  const links = new Map<string, ReturnType<typeof openLink>>();
  let listener: { socket: Socket; bound: boolean; joined: Set<string> } | undefined;
  let closed = false;

  function joinInterfaces(receiver: NonNullable<typeof listener>): void {
    for (const address of links.keys()) {
      if (receiver.joined.has(address)) continue;
      try {
        receiver.socket.addMembership(GROUP, address);
        receiver.joined.add(address);
      } catch { /* The next interface refresh can retry this join. */ }
    }
  }

  function refresh(): void {
    if (closed) return;
    let interfaces: Map<string, number>;
    try { interfaces = localInterfaces(); } catch { return; }
    let topologyChanged = links.size !== interfaces.size;
    for (const [address, entry] of links) {
      if (interfaces.get(address) === entry.mask && !entry.closed) continue;
      topologyChanged ||= interfaces.get(address) !== entry.mask;
      entry.close();
      links.delete(address);
    }
    for (const [address, mask] of interfaces) {
      if (links.has(address)) continue;
      links.set(address, openLink(address, mask, onAnswer));
    }
    if (listener && topologyChanged) {
      closeSocket(listener.socket);
      listener = undefined;
    }
    if (listener) {
      if (listener.bound) joinInterfaces(listener);
      return;
    }
    if (interfaces.size === 0) return;
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const receiver = { socket, bound: false, joined: new Set<string>() };
    listener = receiver;
    const stop = () => {
      if (listener === receiver) listener = undefined;
      closeSocket(socket);
    };
    socket.on('error', stop);
    socket.on('message', (frame, source) => {
      if (listener !== receiver) return;
      let best: ReturnType<typeof openLink> | undefined;
      for (const entry of links.values()) {
        if (!entry.closed && entry.link.source.port !== 0 && entry.link.contains(source.address) && (!best || entry.mask > best.mask)) best = entry;
      }
      if (best) onQuery(frame, source, best.link);
    });
    socket.bind(PORT, '0.0.0.0', () => {
      if (listener !== receiver) return;
      receiver.bound = true;
      joinInterfaces(receiver);
    });
    socket.unref();
  }

  refresh();
  const refreshTimer = setInterval(refresh, INTERFACE_REFRESH_MS);
  refreshTimer.unref();
  return {
    async links(): Promise<LanDiscoveryLink[]> {
      refresh();
      return (await Promise.all(Array.from(links.values(), entry => entry.ready))).filter(link => link !== undefined);
    },
    close(): void {
      if (closed) return;
      closed = true;
      clearInterval(refreshTimer);
      if (listener) closeSocket(listener.socket);
      listener = undefined;
      for (const entry of links.values()) entry.close();
      links.clear();
    },
  };
}
