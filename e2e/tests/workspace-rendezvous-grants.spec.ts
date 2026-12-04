import { expect, test } from '@playwright/test';
import { newSignalId, rendezvousCapabilityDigest, rendezvousNamespace } from '../../bridge/src/workspace/rendezvous-wire';
import { withDb } from '../helpers/db';

test('the broker caps credential lifetime, preserves revocations, and retires past grant history', async ({ request }) => {
  const day = 86_400_000;
  const path = '/api/workspace/rendezvous';
  const authority = newSignalId();
  const namespace = rendezvousNamespace(authority);
  const peer = newSignalId();
  const secret = newSignalId();
  const active = { type: 'grant', authority, peer, revision: 2,
    grant: { digest: rendezvousCapabilityDigest(secret), expiresAt: Date.now() + day + 120_000 } };
  const credential = { type: 'credential', namespace, peer, secret };
  const post = (data: object) => request.post(path, { data });
  expect((await post(active)).status()).toBe(200);

  // Move admission near the end of the broker's 24-hour window while the writer's expiry is still ahead.
  const cap = await withDb(async db => {
    const { rows } = await db.query(`UPDATE workspace_rendezvous_grants
      SET recorded_at = FLOOR(EXTRACT(EPOCH FROM NOW()) * 1000)::bigint - $3::bigint + 120000
      WHERE namespace = $1 AND peer = $2 RETURNING recorded_at + $3::bigint AS cap`, [namespace, peer, day]);
    return Number(rows[0].cap);
  });
  expect((await post(active)).status()).toBe(200);
  const issued = await post(credential);
  expect(issued.status()).toBe(200);
  const { token, expiresAt } = await issued.json();
  expect(expiresAt).toBe(cap);

  const oldGrant = newSignalId();
  const oldRevocation = newSignalId();
  await withDb(async db => {
    await db.query(`INSERT INTO workspace_rendezvous_grants (namespace, peer, revision, digest, expires_at, recorded_at)
      VALUES ($1, $2, 1, $4, 2, 1), ($1, $3, 2, NULL, NULL, 1)`, [namespace, oldGrant, oldRevocation, active.grant.digest]);
    await db.query(`INSERT INTO rate_limit_attempts (scope, key, locked_until)
      VALUES ('workspace-rendezvous-admin', $1, to_timestamp(1))`, [oldGrant]);
  });
  expect((await post({ ...active, revision: 3, grant: null })).status()).toBe(200);
  expect((await post(active)).status()).toBe(409);
  expect((await post(credential)).status()).toBe(401);
  const poll = await request.post(path, { data: { type: 'poll', kind: 'offer', received: [] },
    headers: { Authorization: 'Bearer ' + token } });
  expect(poll.status()).toBe(401);
  // Another writer may hold a sweep lock until its database transaction commits.
  await expect.poll(() => withDb(async db => (await db.query(`SELECT peer AS key FROM workspace_rendezvous_grants WHERE namespace = $1
    UNION ALL SELECT key FROM rate_limit_attempts WHERE scope = 'workspace-rendezvous-admin' AND key = $2`,
    [namespace, oldGrant])).rows)).toEqual([{ key: peer }]);
});
