import { toBase64Url, utf8 } from './bytes.js';
import type { LedgerHooks } from './ledger-core.js';

type Hash = Pick<LedgerHooks, 'sha256'>;
export const relayAddress = (hooks: Hash, workspace: string, id: string) =>
  toBase64Url(hooks.sha256(utf8(JSON.stringify(['ftown/rendezvous/address/v1', workspace, id]))));
export const relayCapabilityDigest = (hooks: Hash, secret: string) =>
  toBase64Url(hooks.sha256(utf8('ftown/rendezvous/capability/v1\0' + secret)));
export const inviteRelayId = (id: string) => 'invite:' + id;
export const inviteRelaySecret = (hooks: Hash, secret: string) =>
  toBase64Url(hooks.sha256(utf8('ftown/workspace/invite-relay/v1\0' + secret)));
