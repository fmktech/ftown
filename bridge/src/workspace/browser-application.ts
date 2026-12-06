/**
 * Application side of an authenticated browser-device session: the same three entry points the workspace browser gateway
 * proxies (packet envelope, events long-poll, terminal socket), served in-process. The session's member id is passed as
 * the transport-authenticated endpoint, so the workspace policy refuses any packet sealed by another endpoint.
 */
import type { BrowserSessionApplication } from './browser-session.js';
import { createBrowserEnrollmentRpc } from './enrollment.js';
import type { BrowserRtcAnswerer } from './browser-rtc.js';

export interface BrowserApplicationDeps {
  localApi: { secureSessionRpc(kind: 'envelope' | 'events', body: unknown, authenticatedEndpointId: string, signal: AbortSignal): Promise<{ status: number; body?: unknown }> };
  loopback: { acceptSessionSocket(pairId: string, authenticatedEndpointId: string, peer: { send(data: string): void; close(): void }): { receive(data: string): void; close(): void } | null };
  enrollment?: { dataDir: string; writerId: string };
  rtc?: Pick<BrowserRtcAnswerer, 'acceptOffer'>;
}

export function createBrowserSessionApplication({ localApi, loopback, rtc, enrollment }: BrowserApplicationDeps): BrowserSessionApplication {
  const enrollmentRpc = enrollment && createBrowserEnrollmentRpc(enrollment.dataDir, enrollment.writerId);
  const application: BrowserSessionApplication = {
    rpc: async (session, path, packet, signal) => path === 'enrollment'
      ? enrollmentRpc?.(session, packet, signal) ?? { status: 403 }
      : localApi.secureSessionRpc(path, packet, session.memberId, signal),
    openSocket: (session, id, peer) => loopback.acceptSessionSocket(id, session.memberId, peer),
  };
  if (rtc) application.acceptOffer = (session, id, sdp, hostOnly) => rtc.acceptOffer(session, id, sdp, hostOnly);
  return application;
}
