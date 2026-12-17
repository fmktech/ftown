import { describe, expect, it } from 'vitest';
import {
  deriveOfflineBridges, deriveSessionReachability, formatLastSeen, offlineLabel, offlineNotice, reachableBridgeIds,
} from './session-reachability';

describe('deriveSessionReachability', () => {
  it('treats every session as live until the first presence result has arrived', () => {
    expect(deriveSessionReachability('a', { presenceLoaded: false, reachableBridgeIds: new Set() })).toBe('live');
  });

  it('marks a session offline once presence has loaded without its bridge', () => {
    expect(deriveSessionReachability('a', { presenceLoaded: true, reachableBridgeIds: new Set(['b']) })).toBe('offline');
    expect(deriveSessionReachability('b', { presenceLoaded: true, reachableBridgeIds: new Set(['b']) })).toBe('live');
  });

  it('counts relay presence, direct attachments and gateway routes as reachable', () => {
    const peerRoutes = new Map([['via-gateway', { gateway: 'g', label: 'Peer' }]]);
    const reachable = reachableBridgeIds(new Set(['relay']), new Set(['direct']), peerRoutes.keys());
    for (const id of ['relay', 'direct', 'via-gateway']) {
      expect(deriveSessionReachability(id, { presenceLoaded: true, reachableBridgeIds: reachable })).toBe('live');
    }
    expect(deriveSessionReachability('gone', { presenceLoaded: true, reachableBridgeIds: reachable })).toBe('offline');
  });
});

describe('deriveOfflineBridges', () => {
  it('returns each unreachable bridge once with its last-seen time', () => {
    const offline = deriveOfflineBridges(['a', 'b', 'a', 'c'], { presenceLoaded: true, reachableBridgeIds: new Set(['b']) },
      new Map([['a', 1000]]));
    expect([...offline]).toEqual([['a', { lastSeen: 1000 }], ['c', { lastSeen: undefined }]]);
  });

  it('is empty before presence has loaded', () => {
    expect(deriveOfflineBridges(['a'], { presenceLoaded: false, reachableBridgeIds: new Set() }, new Map()).size).toBe(0);
  });
});

describe('offline wording', () => {
  const now = 10_000_000;
  it('formats how long ago a bridge was seen', () => {
    expect(formatLastSeen(now - 10_000, now)).toBe('just now');
    expect(formatLastSeen(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatLastSeen(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatLastSeen(now - 2 * 86_400_000, now)).toBe('2d ago');
  });

  it('builds the badge and the notice', () => {
    expect(offlineLabel({ lastSeen: now - 5 * 60_000 }, now)).toBe('Offline · last seen 5m ago');
    expect(offlineLabel({})).toBe('Offline');
    expect(offlineNotice('laptop', { lastSeen: now - 5 * 60_000 }, now)).toBe('laptop is offline (last seen 5m ago). Reconnects automatically.');
    expect(offlineNotice('laptop', {})).toBe('laptop is offline. Reconnects automatically.');
  });
});
