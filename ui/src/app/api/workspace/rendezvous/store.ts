import { getDb } from '@/lib/db';
import {
  BROKER_GRANT_HORIZON_MS, BROKER_MAX_GRANT_TTL_MS, rendezvousCapabilityDigest, rendezvousNamespace, SIGNAL_BATCH_SIZE,
  type BrokerRequest, type SignalFrame,
} from '../../../../../../bridge/src/workspace/rendezvous-wire';

export interface GrantIdentity { namespace: string; peer: string; revision: number }
const dbNow = 'FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint';

// The writer's expiry identifies a retry. The broker also caps access from the first acceptance of that revision.
const activeAs = (row = '') => `${row}expires_at > ${dbNow} AND ${row}recorded_at > ${dbNow} - ${BROKER_MAX_GRANT_TTL_MS}`;
const activeGrant = activeAs();
const grantUntil = (row = '') => `LEAST(${row}expires_at, ${row}recorded_at + ${BROKER_MAX_GRANT_TTL_MS})`;

// Keep the ordering record (including a revocation) until every previously admissible grant has expired.
// Sweep other rows only, after locking the record being updated.
export async function updateGrant(request: Extract<BrokerRequest, { type: 'grant' }>): Promise<boolean> {
  const rows = await getDb().query(
    `WITH written AS (
       INSERT INTO workspace_rendezvous_grants AS stored (namespace, peer, revision, digest, expires_at, scope)
       SELECT $1, $2, $3, $4, $5::bigint, $6::text
       WHERE $5::bigint IS NULL OR ($5::bigint > ${dbNow} AND $5::bigint <= ${dbNow} + ${BROKER_GRANT_HORIZON_MS})
       ON CONFLICT (namespace, peer) DO UPDATE SET
         revision = GREATEST(stored.revision, EXCLUDED.revision), digest = EXCLUDED.digest, expires_at = EXCLUDED.expires_at,
         scope = EXCLUDED.scope
       WHERE EXCLUDED.digest IS NULL OR (stored.digest IS NOT NULL AND
         (stored.revision < EXCLUDED.revision OR (stored.revision = EXCLUDED.revision AND
           stored.digest = EXCLUDED.digest AND stored.expires_at = EXCLUDED.expires_at AND
           stored.scope IS NOT DISTINCT FROM EXCLUDED.scope)))
       RETURNING 1
     ), retired_grants AS (
       DELETE FROM workspace_rendezvous_grants WHERE ctid IN (
         SELECT ctid FROM workspace_rendezvous_grants
         WHERE recorded_at <= ${dbNow} - ${BROKER_GRANT_HORIZON_MS}
           AND (namespace, peer) <> ($1, $2) AND EXISTS (SELECT 1 FROM written)
         ORDER BY recorded_at LIMIT 128 FOR UPDATE SKIP LOCKED
       )
     ), retired_limits AS (
       DELETE FROM rate_limit_attempts WHERE ctid IN (
         SELECT ctid FROM rate_limit_attempts WHERE scope LIKE 'workspace-rendezvous-%'
           AND locked_until <= statement_timestamp() AND EXISTS (SELECT 1 FROM written)
         ORDER BY locked_until LIMIT 128 FOR UPDATE SKIP LOCKED
       )
     ) SELECT * FROM written`,
    [rendezvousNamespace(request.authority), request.peer, request.revision, request.grant?.digest ?? null, request.grant?.expiresAt ?? null,
      request.grant?.only ?? null],
  );
  return rows.length === 1;
}

// Scoped grants reach only the relay, never the signaling queue.
export async function getGrant(request: Extract<BrokerRequest, { type: 'credential' }>): Promise<{ revision: number; expiresAt: number } | null> {
  const rows = await getDb().query(
    `SELECT revision, ${grantUntil()} AS expires_at FROM workspace_rendezvous_grants
       WHERE namespace = $1 AND peer = $2 AND digest = $3 AND scope IS NULL AND ${activeGrant}`,
    [request.namespace, request.peer, rendezvousCapabilityDigest(request.secret)],
  ) as { revision: string; expires_at: string }[];
  if (!rows.length) return null;
  return { revision: Number(rows[0].revision), expiresAt: Number(rows[0].expires_at) };
}

// A scoped grant pairs only with its one address, in both directions. Every requested peer must pass, or none is returned.
export async function authorizeRelay(request: Extract<BrokerRequest, { type: 'relay' }>): Promise<{ expiresAt: number } | null> {
  const rows = await getDb().query(
    `WITH caller AS (
       SELECT scope, ${grantUntil()} AS until FROM workspace_rendezvous_grants
       WHERE namespace = $1 AND peer = $2 AND digest = $3 AND ${activeGrant}
     ), wanted AS (
       SELECT DISTINCT value AS peer FROM jsonb_array_elements_text($4::jsonb)
     ), admitted AS (
       SELECT target.peer, ${grantUntil('target.')} AS until
       FROM caller, workspace_rendezvous_grants target
       WHERE target.namespace = $1 AND target.peer IN (SELECT peer FROM wanted) AND target.peer <> $2
         AND ${activeAs('target.')}
         AND (caller.scope IS NULL OR caller.scope = target.peer) AND (target.scope IS NULL OR target.scope = $2)
     ) SELECT LEAST((SELECT until FROM caller), (SELECT MIN(until) FROM admitted)) AS expires_at,
       (SELECT COUNT(*) FROM admitted) = (SELECT COUNT(*) FROM wanted) AND (SELECT COUNT(*) FROM wanted) = $5 AS authorized`,
    [request.namespace, request.peer, rendezvousCapabilityDigest(request.secret), JSON.stringify(request.peers), request.peers.length],
  ) as { expires_at: string | null; authorized: boolean }[];
  const row = rows[0];
  return row?.authorized && row.expires_at !== null ? { expiresAt: Number(row.expires_at) } : null;
}

const activeCaller = `SELECT 1 FROM workspace_rendezvous_grants
  WHERE namespace = $1 AND peer = $2 AND revision = $3 AND scope IS NULL AND ${activeGrant}`;
const discardExpired = `DELETE FROM workspace_rendezvous_signals WHERE ctid IN (
  SELECT ctid FROM workspace_rendezvous_signals WHERE expires_at <= ${dbNow} AND EXISTS (SELECT 1 FROM caller)
    ORDER BY expires_at LIMIT 128 FOR UPDATE SKIP LOCKED
)`;

export async function enqueueSignal(grant: GrantIdentity, frame: SignalFrame): Promise<'accepted' | 'unauthorized' | 'unavailable'> {
  const rows = await getDb().query(
    `WITH caller AS (${activeCaller}), expired AS (${discardExpired}), inserted AS (
       INSERT INTO workspace_rendezvous_signals AS existing (namespace, sender, recipient, id, kind, expires_at, sealed)
       SELECT $1, $2, $4, $5, $6, $7, $8 FROM caller
       WHERE $7::bigint > ${dbNow} AND EXISTS (SELECT 1 FROM workspace_rendezvous_grants
         WHERE namespace = $1 AND peer = $4 AND scope IS NULL AND ${activeGrant})
       AND ($6::text = 'offer' OR EXISTS (SELECT 1 FROM workspace_rendezvous_signals
         WHERE namespace = $1 AND sender = $4 AND recipient = $2 AND id = $5 AND kind = 'offer' AND expires_at = $7))
       ON CONFLICT (namespace, sender, recipient, id, kind) DO UPDATE SET sealed = EXCLUDED.sealed
         WHERE existing.sealed = EXCLUDED.sealed AND existing.expires_at = EXCLUDED.expires_at
       RETURNING 1
     ) SELECT EXISTS (SELECT 1 FROM caller) AS authorized, EXISTS (SELECT 1 FROM inserted) AS queued`,
    [grant.namespace, grant.peer, grant.revision, frame.to, frame.id, frame.type, frame.expiresAt, frame.sealed],
  ) as { authorized: boolean; queued: boolean }[];
  return rows[0].queued ? 'accepted' : rows[0].authorized ? 'unavailable' : 'unauthorized';
}

export async function readSignals(grant: GrantIdentity, request: Extract<BrokerRequest, { type: 'poll' }>): Promise<SignalFrame[] | null> {
  const rows = await getDb().query(
    `WITH caller AS (${activeCaller}), expired AS (${discardExpired}), acknowledged AS (
       UPDATE workspace_rendezvous_signals signal SET delivered = TRUE
       FROM caller, jsonb_to_recordset($5::jsonb) AS receipts("from" TEXT, id TEXT)
       WHERE signal.namespace = $1 AND signal.recipient = $2 AND signal.kind = $4 AND NOT signal.delivered AND signal.expires_at > ${dbNow}
         AND signal.sender = receipts."from" AND signal.id = receipts.id
       RETURNING signal.sender, signal.id
     ), inbox AS (
       SELECT signal.* FROM caller, workspace_rendezvous_signals signal
       WHERE signal.namespace = $1 AND signal.recipient = $2 AND signal.kind = $4 AND signal.expires_at > ${dbNow}
         AND NOT signal.delivered AND NOT EXISTS (SELECT 1 FROM acknowledged ack WHERE ack.sender = signal.sender AND ack.id = signal.id)
         AND EXISTS (SELECT 1 FROM workspace_rendezvous_grants sender
           WHERE sender.namespace = $1 AND sender.peer = signal.sender AND sender.scope IS NULL AND ${activeAs('sender.')})
       ORDER BY signal.expires_at, signal.sender, signal.id LIMIT $6
     ) SELECT EXISTS (SELECT 1 FROM caller) AS authorized,
       (SELECT COALESCE(jsonb_agg(jsonb_build_object('type', kind, 'from', sender, 'to', recipient,
         'id', id, 'expiresAt', expires_at, 'sealed', sealed) ORDER BY expires_at, sender, id), '[]'::jsonb) FROM inbox) AS frames`,
    [grant.namespace, grant.peer, grant.revision, request.kind, JSON.stringify(request.received), SIGNAL_BATCH_SIZE],
  ) as { authorized: boolean; frames: SignalFrame[] }[];
  return rows[0].authorized ? rows[0].frames : null;
}
