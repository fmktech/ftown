import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { generateEndpoint } from './security/crypto.js';
import { accountIdOf, ledgerChallenge, ledgerLastIssuedAt, ledgerRevocations, nextTransition, verifyLedger } from './security/ledger/ledger.js';
import { generateAuthKey } from './security/ledger/proof.js';
import type { Ledger, LedgerBridge, LedgerGenesis, LedgerOperation, LedgerTransition, Signed } from './security/ledger/protocol.js';
import { createSoftPasskey, type SoftPasskey } from './security/ledger/testing.js';
import type { EndpointIdentity } from './security/protocol.js';
import { BridgeLedgerStore } from './security/bridge/ledger-store.js';
import { BridgeSecurityService } from './security/bridge/security.js';

/** Bridges of one signed account, each with its own data dir and the real ledger, policy and envelope checks. */

const rpId = 'ftown.example';
const origin = 'https://ftown.example';
export const T0 = 1_750_000_000_000;
export const NOW = T0 + 3_600_000;

export interface Chain { ledger: Ledger; accountId: string }
export interface Computer { id: string; identity: EndpointIdentity; auth: string; entry: LedgerBridge }

async function signed<T extends LedgerGenesis | LedgerTransition>(passkey: SoftPasskey, payload: T): Promise<Signed<T>> {
  return { payload, signature: await passkey.sign(await ledgerChallenge(payload)) };
}
async function genesis(passkey: SoftPasskey): Promise<Chain> {
  const record = await signed(passkey, {
    type: 'ftown_account_genesis', version: 2, rpId, origins: [origin], handle: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    createdAt: T0, authority: { credentialId: passkey.credentialId, publicKey: passkey.publicKey, label: 'Passkey', addedAt: T0 },
  });
  return { ledger: { genesis: record, transitions: [] }, accountId: await accountIdOf(record.payload) };
}
export async function append(chain: Chain, passkey: SoftPasskey, operation: LedgerOperation): Promise<Chain> {
  const last = ledgerLastIssuedAt(chain.ledger);
  const payload = nextTransition(await verifyLedger(chain.ledger, NOW), passkey.credentialId, operation, last + 1000, last);
  return { ledger: { genesis: chain.ledger.genesis, transitions: [...chain.ledger.transitions, await signed(passkey, payload)] }, accountId: chain.accountId };
}
export async function computer(accountId: string, id: string, label: string): Promise<Computer> {
  const identity = await generateEndpoint(accountId, 'bridge');
  const auth = (await generateAuthKey(false)).publicKey;
  return { id, identity, auth, entry: { bridgeId: id, endpoint: identity.endpoint, authPublicKey: auth, label, approvedAt: T0 } };
}

export interface World { passkey: SoftPasskey; root: Chain; studio: Computer; desk: Computer; both: Chain; deskRevokedStudio: Chain }
let built: Promise<World> | null = null;
export function world(): Promise<World> {
  built ??= (async () => {
    const passkey = await createSoftPasskey({ rpId, origin });
    const root = await genesis(passkey);
    const studio = await computer(root.accountId, 'studio', 'Studio');
    const desk = await computer(root.accountId, 'desk-0001', 'Desk');
    const both = await append(await append(root, passkey, { type: 'add_bridge', bridge: studio.entry }), passkey, { type: 'add_bridge', bridge: desk.entry });
    const deskRevokedStudio = await append(both, passkey, { type: 'revoke_bridge', bridgeId: studio.id });
    return { passkey, root, studio, desk, both, deskRevokedStudio };
  })();
  return built;
}

/** One account-mode bridge with its own data dir, seeded with `chain` as its trusted ledger. */
export async function bridge(t: TestContext, w: World, who: Computer, chain: Chain): Promise<BridgeSecurityService> {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-control-'));
  await mkdir(join(dir, 'security'), { recursive: true });
  await writeFile(join(dir, 'security', 'ledger.json'), JSON.stringify({ version: 1, ledger: chain.ledger,
    checkpoint: await verifyLedger(chain.ledger, NOW), sticky: ledgerRevocations(chain.ledger), lastServerReadAt: NOW }));
  const store = new BridgeLedgerStore(dir, { accountId: w.root.accountId, now: () => NOW, log: () => undefined, bridgeId: who.id });
  const service = new BridgeSecurityService(who.identity, who.id, dir, { relayUserId: w.root.accountId, now: () => NOW,
    ledger: { store, bridgeId: who.id, authPublicKey: who.auth, now: () => NOW, monotonic: () => 1_000, fetchLedger: async () => chain.ledger } });
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  await service.startLedger();
  return service;
}
