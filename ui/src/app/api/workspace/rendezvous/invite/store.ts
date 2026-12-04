import { getDb } from '@/lib/db';
import { rendezvousCapabilityDigest, rendezvousNamespace, type SignalFrame } from '../../../../../../../bridge/src/workspace/rendezvous-wire';
import type { RemoteInviteSignal } from '../../../../../../../bridge/src/workspace/remote-enrollment-signal';

type Message = Exclude<RemoteInviteSignal, { type: 'open' }>;
const now = 'FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint';

export async function openSlot(request: Extract<RemoteInviteSignal, { type: 'open' }>): Promise<boolean> {
  const rows = await getDb().query(
    `WITH expired AS (DELETE FROM workspace_invite_signals WHERE slot IN (
       SELECT slot FROM workspace_invite_signals WHERE expires_at <= ${now} LIMIT 128 FOR UPDATE SKIP LOCKED
     ))
     INSERT INTO workspace_invite_signals (slot, writer, applicant, digest, expires_at)
     SELECT $1, $2, $3, $4, $5 WHERE $5::bigint > ${now}
     ON CONFLICT (slot) DO NOTHING RETURNING 1`,
    [rendezvousNamespace(request.key), request.writer, request.applicant, request.digest, request.expiresAt],
  );
  return rows.length === 1;
}

export async function useSlot(request: Message): Promise<{ frame: SignalFrame | null } | { accepted: true } | null> {
  const owner = request.type === 'read-offer' || request.type === 'answer' || request.type === 'cancel';
  if (owner && rendezvousNamespace(request.key) !== request.slot) return null;
  const parameters = [request.slot, owner ? null : rendezvousCapabilityDigest(request.key)];
  const active = `slot = $1 AND ($2::text IS NULL OR digest = $2) AND expires_at > ${now} AND NOT cancelled`;
  const db = getDb();
  if (request.type === 'cancel') {
    const rows = await db.query(
      `UPDATE workspace_invite_signals SET cancelled = TRUE, offer = NULL, answer = NULL WHERE ${active} RETURNING 1`,
      parameters,
    );
    return rows.length ? { accepted: true } : null;
  }
  if (request.type === 'read-offer' || request.type === 'read-answer') {
    const column = request.type === 'read-offer' ? 'offer' : 'answer';
    const rows = await db.query(
      `SELECT CASE WHEN (${column}->>'expiresAt')::bigint > ${now} THEN ${column} ELSE NULL END AS frame
       FROM workspace_invite_signals WHERE ${active}`,
      parameters,
    ) as { frame: SignalFrame | null }[];
    return rows[0] ?? null;
  }
  if (request.type === 'offer' || request.type === 'answer') {
    const { frame } = request;
    const column = request.type;
    const sender = column === 'offer' ? 'applicant' : 'writer';
    const recipient = column === 'offer' ? 'writer' : 'applicant';
    const gate = column === 'offer' ? '' : "AND (offer->>'expiresAt')::bigint = $6";
    const rows = await db.query(
      `UPDATE workspace_invite_signals SET ${column} = $3::jsonb
       WHERE ${active} AND ${sender} = $4 AND ${recipient} = $5
         AND $6::bigint <= expires_at AND $6::bigint > ${now} ${gate}
         AND (${column} IS NULL OR ${column} = $3::jsonb)
       RETURNING 1`,
      [...parameters, JSON.stringify(frame), frame.from, frame.to, frame.expiresAt],
    );
    return rows.length ? { accepted: true } : null;
  }
  return null;
}
