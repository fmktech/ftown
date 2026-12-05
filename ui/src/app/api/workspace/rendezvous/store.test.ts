import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseBrokerRequest, rendezvousCapabilityDigest, rendezvousNamespace, type BrokerRequest,
} from '../../../../../../bridge/src/workspace/rendezvous-wire';

// FTOWN_TEST_PG_SOCKET names a PostgreSQL socket directory: the tests then run in a scratch database there, dropped afterwards.
// Without it they run on PGlite.
interface Sql { query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }> }
const db = vi.hoisted(() => ({ pg: null as Sql | null }));
vi.mock('@/lib/db', () => ({
  getDb: () => ({ query: async (text: string, params: unknown[]) => (await db.pg!.query(text, params)).rows }),
}));
const socket = process.env.FTOWN_TEST_PG_SOCKET;
const scratch = `ftown_m4a_${randomBytes(6).toString('hex')}`;
let admin: pg.Client | undefined;
let client: pg.Client | undefined;
const { authorizeRelay, enqueueSignal, getGrant, readSignals, updateGrant } = await import('./store');

const id = () => randomBytes(32).toString('base64url');
const migrations = join(__dirname, '../../../../../migrations');

beforeAll(async () => {
  const files = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort();
  if (socket) {
    admin = new pg.Client({ host: socket, database: process.env.PGDATABASE ?? 'postgres' });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${scratch}`);
    client = new pg.Client({ host: socket, database: scratch });
    await client.connect();
    console.info(`store tests on ${(await client.query('SELECT version()')).rows[0].version}; migrations: ${files.join(', ')}`);
    for (const name of files) await client.query(readFileSync(join(migrations, name), 'utf8'));
    db.pg = client;
  } else {
    const lite = new PGlite();
    for (const name of files) await lite.exec(readFileSync(join(migrations, name), 'utf8'));
    db.pg = lite;
  }
}, 60_000);

afterAll(async () => {
  await client?.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await admin.end();
  }
});

interface Tenant { authority: string; namespace: string }
let tenant: Tenant;
beforeEach(() => {
  const authority = id();
  tenant = { authority, namespace: rendezvousNamespace(authority) };
});

const later = () => Date.now() + 60 * 60_000;
function grantRequest(peer: string, revision: number, grant: { digest: string; expiresAt: number; only?: string } | null, owner = tenant) {
  const request = parseBrokerRequest({ type: 'grant', authority: owner.authority, peer, revision, grant });
  if (request?.type !== 'grant') throw new Error('invalid grant fixture');
  return request;
}
async function admit(peer: string, options: { only?: string; owner?: Tenant; revision?: number } = {}): Promise<string> {
  const secret = id();
  const grant = { digest: rendezvousCapabilityDigest(secret), expiresAt: later(), ...(options.only ? { only: options.only } : {}) };
  expect(await updateGrant(grantRequest(peer, options.revision ?? 1, grant, options.owner))).toBe(true);
  return secret;
}
const relay = (peer: string, secret: string, peers: string[], owner = tenant) =>
  ({ type: 'relay', namespace: owner.namespace, peer, secret, peers }) satisfies Extract<BrokerRequest, { type: 'relay' }>;

describe('relay authorization against the migrated schema', () => {
  it('admits an active caller with active peers and caps the lifetime at the earliest grant expiry', async () => {
    const [caller, a, b] = [id(), id(), id()];
    const secret = await admit(caller);
    await admit(a);
    const soon = Date.now() + 90_000;
    expect(await updateGrant(grantRequest(b, 1, { digest: rendezvousCapabilityDigest(id()), expiresAt: soon }))).toBe(true);
    expect(await authorizeRelay(relay(caller, secret, [a, b]))).toEqual({ expiresAt: soon });
  });

  it('refuses a caller without a grant, with the wrong secret, or after revocation', async () => {
    const [caller, peer] = [id(), id()];
    await admit(peer);
    expect(await authorizeRelay(relay(caller, id(), [peer]))).toBeNull();
    const secret = await admit(caller);
    expect(await authorizeRelay(relay(caller, id(), [peer]))).toBeNull();
    expect(await authorizeRelay(relay(caller, secret, [peer]))).not.toBeNull();
    expect(await updateGrant(grantRequest(caller, 2, null))).toBe(true);
    expect(await authorizeRelay(relay(caller, secret, [peer]))).toBeNull();
  });

  it('refuses when any requested peer lacks a grant in this namespace, even with the same address elsewhere', async () => {
    const [caller, peer, missing] = [id(), id(), id()];
    const secret = await admit(caller);
    await admit(peer);
    expect(await authorizeRelay(relay(caller, secret, [peer, missing]))).toBeNull();
    const other = { authority: id(), namespace: '' };
    other.namespace = rendezvousNamespace(other.authority);
    await admit(missing, { owner: other });
    expect(await authorizeRelay(relay(caller, secret, [peer, missing]))).toBeNull();
    expect(await authorizeRelay(relay(caller, secret, [peer]))).not.toBeNull();
  });

  it('pairs a scoped grant only with its one address, in both directions', async () => {
    const [writer, invitee, member] = [id(), id(), id()];
    const writerSecret = await admit(writer);
    const memberSecret = await admit(member);
    const inviteSecret = await admit(invitee, { only: writer });
    expect(await authorizeRelay(relay(invitee, inviteSecret, [writer]))).not.toBeNull();
    expect(await authorizeRelay(relay(invitee, inviteSecret, [member]))).toBeNull();
    expect(await authorizeRelay(relay(invitee, inviteSecret, [writer, member]))).toBeNull();
    expect(await authorizeRelay(relay(writer, writerSecret, [invitee]))).not.toBeNull();
    expect(await authorizeRelay(relay(member, memberSecret, [invitee]))).toBeNull();
    expect(await authorizeRelay(relay(member, memberSecret, [writer]))).not.toBeNull();
  });

  it('refuses expired grants on either side', async () => {
    const [caller, peer] = [id(), id()];
    const secret = await admit(caller);
    await admit(peer);
    await db.pg!.query('UPDATE workspace_rendezvous_grants SET expires_at = 1 WHERE namespace = $1 AND peer = $2', [tenant.namespace, peer]);
    expect(await authorizeRelay(relay(caller, secret, [peer]))).toBeNull();
    await admit(peer, { revision: 2 });
    await db.pg!.query('UPDATE workspace_rendezvous_grants SET recorded_at = 1 WHERE namespace = $1 AND peer = $2', [tenant.namespace, caller]);
    expect(await authorizeRelay(relay(caller, secret, [peer]))).toBeNull();
  });

  it('refuses a request whose peer count differs from its distinct peers', async () => {
    const [caller, peer] = [id(), id()];
    const secret = await admit(caller);
    await admit(peer);
    expect(await authorizeRelay(relay(caller, secret, [peer, peer]))).toBeNull();
  });
});

describe('grant identity includes the scope', () => {
  it('accepts an identical retry with or without a scope and refuses a scope change at the same revision', async () => {
    const [plain, scoped, target] = [id(), id(), id()];
    const plainGrant = { digest: id(), expiresAt: later() };
    expect(await updateGrant(grantRequest(plain, 3, plainGrant))).toBe(true);
    expect(await updateGrant(grantRequest(plain, 3, plainGrant))).toBe(true);
    expect(await updateGrant(grantRequest(plain, 3, { ...plainGrant, only: target }))).toBe(false);

    const scopedGrant = { digest: id(), expiresAt: later(), only: target };
    expect(await updateGrant(grantRequest(scoped, 3, scopedGrant))).toBe(true);
    expect(await updateGrant(grantRequest(scoped, 3, scopedGrant))).toBe(true);
    expect(await updateGrant(grantRequest(scoped, 3, { ...scopedGrant, only: id() }))).toBe(false);
    expect(await updateGrant(grantRequest(scoped, 3, { digest: scopedGrant.digest, expiresAt: scopedGrant.expiresAt }))).toBe(false);
    expect(await updateGrant(grantRequest(scoped, 4, { digest: scopedGrant.digest, expiresAt: scopedGrant.expiresAt }))).toBe(true);
  });

  it('clears the scope on revocation', async () => {
    const [peer, target] = [id(), id()];
    await admit(peer, { only: target });
    expect(await updateGrant(grantRequest(peer, 2, null))).toBe(true);
    const rows = await db.pg!.query<{ scope: string | null }>(
      'SELECT scope FROM workspace_rendezvous_grants WHERE namespace = $1 AND peer = $2', [tenant.namespace, peer]);
    expect(rows.rows).toEqual([{ scope: null }]);
  });
});

describe('scoped grants never reach the signaling queue', () => {
  const frame = (type: 'offer' | 'answer', from: string, to: string, signalId = id()) =>
    ({ type, from, to, id: signalId, expiresAt: Date.now() + 20_000, sealed: 'x'.repeat(64) });
  const identity = (peer: string) => ({ namespace: tenant.namespace, peer, revision: 1 });
  const credential = (peer: string, secret: string) => getGrant({ type: 'credential', namespace: tenant.namespace, peer, secret });
  const scopeInPlace = (peer: string, only: string) => db.pg!.query(
    'UPDATE workspace_rendezvous_grants SET scope = $3 WHERE namespace = $1 AND peer = $2', [tenant.namespace, peer, only]);

  it('a scoped grant with its correct secret gets no broker credential', async () => {
    const [invitee, writer] = [id(), id()];
    const secret = await admit(invitee, { only: writer });
    expect(await credential(invitee, secret)).toBeNull();
    const plain = id();
    expect(await credential(plain, await admit(plain))).toMatchObject({ revision: 1 });
  });

  it('a token issued before its grant became scoped can neither signal nor poll', async () => {
    const [caller, writer] = [id(), id()];
    expect(await credential(caller, await admit(caller))).not.toBeNull();
    await admit(writer);
    await scopeInPlace(caller, writer);
    expect(await enqueueSignal(identity(caller), frame('offer', caller, writer))).toBe('unauthorized');
    expect(await readSignals(identity(caller), { type: 'poll', kind: 'offer', received: [] })).toBeNull();
    // Replacing the row at a newer revision also retires the old token.
    expect(await updateGrant(grantRequest(caller, 2, { digest: id(), expiresAt: later(), only: writer }))).toBe(true);
    expect(await enqueueSignal(identity(caller), frame('offer', caller, writer))).toBe('unauthorized');
  });

  it('an unscoped member cannot queue a signal for a scoped address', async () => {
    const [member, invitee, writer] = [id(), id(), id()];
    await admit(member);
    await admit(writer);
    await admit(invitee, { only: member });
    expect(await enqueueSignal(identity(member), frame('offer', member, invitee))).toBe('unavailable');
    expect(await enqueueSignal(identity(member), frame('offer', member, writer))).toBe('accepted');
  });

  it('a signal queued by an address that later became scoped is never delivered', async () => {
    const [sender, recipient] = [id(), id()];
    await admit(sender);
    await admit(recipient);
    expect(await enqueueSignal(identity(sender), frame('offer', sender, recipient))).toBe('accepted');
    await scopeInPlace(sender, recipient);
    expect(await readSignals(identity(recipient), { type: 'poll', kind: 'offer', received: [] })).toEqual([]);
  });

  it('unscoped bridges still exchange offers and answers', async () => {
    const [a, b] = [id(), id()];
    await admit(a);
    await admit(b);
    const offer = frame('offer', a, b);
    expect(await enqueueSignal(identity(a), offer)).toBe('accepted');
    const inbox = await readSignals(identity(b), { type: 'poll', kind: 'offer', received: [] });
    expect(inbox).toEqual([{ ...offer, expiresAt: offer.expiresAt }]);
    const answer = { ...frame('answer', b, a, offer.id), expiresAt: offer.expiresAt };
    expect(await enqueueSignal(identity(b), answer)).toBe('accepted');
    expect(await readSignals(identity(a), { type: 'poll', kind: 'answer', received: [] })).toEqual([answer]);
  });
});
