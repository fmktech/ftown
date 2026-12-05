import { z } from 'zod';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { activeWriter, exportWorkspaceState, readWorkspace, transaction } from './authority.js';
import type { BrowserSessionAuthority } from './browser-session.js';
import { beginWorkspaceJoin, browserInviteGrants, submitWorkspaceProof, workspaceJoinReceipt } from './enrollment.js';
import { workspaceMember, accountCredential } from './pq/ledger-core.js';

const invitation = { inviteId: z.uuid(), secret: z.string().regex(/^[\w-]{43}$/) };
const receipt = z.strictObject({ ...invitation, requestId: z.uuid() });
const begin = z.strictObject({ ...invitation, nonce: invitation.secret, credential: accountCredential.optional(),
  member: workspaceMember.refine(m => m.role === 'pq-browser') });
const encoded = (max: number) => z.string().min(1).max(max).regex(/^[\w-]+$/);
const proof = receipt.extend({ proof: z.strictObject({ device: encoded(6170), credentialId: encoded(2048),
  account: z.strictObject({ authenticatorData: encoded(8192), clientDataJSON: encoded(16384), signature: encoded(1024) }) }) });

export function createBrowserSessionAuthority(dataDir: string, bridgeMemberId: string,
  onMembershipChanged: BrowserSessionAuthority['onMembershipChanged']): BrowserSessionAuthority {
  const identity = loadPeerPqIdentity(dataDir);
  const initial = readWorkspace(dataDir);
  if (!identity || !initial) throw new Error('Workspace identity unavailable');
  const { workspaceId } = initial;
  const snapshot = () => {
    const state = readWorkspace(dataDir);
    if (state?.workspaceId !== workspaceId) throw new Error('Workspace unavailable');
    return state;
  };
  const inviteActive = (id: string) => browserInviteGrants(dataDir).some(row => row.inviteId === id && row.active);
  return {
    workspaceId, bridgeMemberId, identity, snapshot, onMembershipChanged,
    exportBundle: () => exportWorkspaceState(dataDir),
    isWriter: () => snapshot().writerId === bridgeMemberId && transaction(dataDir, db => !!activeWriter(db)),
    pairing: {
      inviteActive,
      async request(op, body, inviteId) {
        try {
          if (!body || typeof body !== 'object' || !('inviteId' in body) || body.inviteId !== inviteId || !inviteActive(inviteId))
            throw new Error();
          if (op === 'begin') return beginWorkspaceJoin(dataDir, begin.parse(body));
          if (op === 'proof') return await submitWorkspaceProof(dataDir, proof.parse(body));
          return workspaceJoinReceipt(dataDir, receipt.parse(body));
        } catch { throw new Error('Pairing request refused'); }
      },
    },
  };
}
