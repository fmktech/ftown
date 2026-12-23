import { afterEach, expect, it, vi } from 'vitest';
import type { BrowserSession } from '../../../../bridge/src/workspace/pq/session-client';
import { openDirectCarrier } from './direct-carrier';

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('configures public ICE according to hostOnly=%s', async hostOnly => {
  const configs: RTCConfiguration[] = [];
  class Connection {
    constructor(config: RTCConfiguration) { configs.push(config); }
    createDataChannel() { return { close() {} }; }
    async createOffer() { throw new Error('stop after configuration'); }
    close() {}
  }
  vi.stubGlobal('RTCPeerConnection', Connection);
  await expect(openDirectCarrier({} as BrowserSession, new AbortController().signal, hostOnly)).rejects.toThrow('stop after configuration');
  expect(configs[0].iceServers).toEqual(hostOnly ? [] : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }]);
});
