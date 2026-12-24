import type { PeerControl } from './peer-control.js';
import type { BridgeSecurityService } from './security/bridge/security.js';
import { SKILLS_SYNC_PATH } from './skill-sync-protocol.js';
import type { SyncPeers } from './skill-sync.js';

/** The paired bridges of this account, reached over their direct links only. */
export function skillSyncPeers(security: Pick<BridgeSecurityService, 'peerBridges' | 'policy'>,
  control: Pick<PeerControl, 'connectDirect' | 'linkChannel' | 'periodicTurn' | 'directHttp'>): SyncPeers {
  return {
    list: () => security.peerBridges().map(({ bridgeId, label }) => ({ bridgeId, label: label || bridgeId })),
    allowed: async ({ bridgeId }) => {
      const check = async () => {
        const paired = security.peerBridges().find(item => item.bridgeId === bridgeId);
        if (!paired) throw new Error('It is not paired any more');
        // A bridge that may not change anything here must not do so by being asked either.
        await security.policy.revalidate(await security.policy.principal(paired.endpoint.id), 'control')
          .catch(() => { throw new Error('It may not make changes on this computer'); });
      };
      await check();
      return check;
    },
    connect: async ({ bridgeId }, byUser) => control.connectDirect(bridgeId, byUser ? 'user' : 'timer').catch(() => false),
    linked: ({ bridgeId }) => { try { return control.linkChannel(bridgeId) !== null; } catch { return false; } },
    // Over a link through another computer: once, and then only when there is something to say, so the link can close.
    turn: ({ bridgeId }, needed) => control.periodicTurn(bridgeId, needed ? 'skills-news' : 'skills', needed),
    ask: ({ bridgeId }, body) => control.directHttp(bridgeId, SKILLS_SYNC_PATH, body),
  };
}
