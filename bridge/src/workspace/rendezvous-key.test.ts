import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadWorkspaceRendezvousKey, localWorkspaceMember } from './device.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { newSignalId } from './rendezvous-wire.js';

test('a rendezvous key file that changes after a successful load is checked again', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-rendezvous-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [dir, other] = [join(root, 'a'), join(root, 'b')];
  const workspaceId = newSignalId();
  const member = await localWorkspaceMember(dir, workspaceId);
  await localWorkspaceMember(other, workspaceId);
  const file = join(dir, 'security', 'workspace-rendezvous-key.json');
  const original = await readFile(file, 'utf8');
  assert.equal(loadWorkspaceRendezvousKey(dir)?.publicKey, member.rendezvousEncryptionKey);
  assert.equal(loadWorkspaceRendezvousKey(dir)?.publicKey, member.rendezvousEncryptionKey);

  const mismatched = { ...JSON.parse(original), publicKey: loadWorkspaceRendezvousKey(other)!.publicKey };
  await writeFile(file, JSON.stringify(mismatched));
  assert.throws(() => loadWorkspaceRendezvousKey(dir), /Invalid stored rendezvous key/);
  assert.throws(() => loadWorkspaceRendezvousKey(dir), /Invalid stored rendezvous key/, 'a rejected file is not remembered as valid');

  await writeFile(file, original);
  assert.equal(loadWorkspaceRendezvousKey(dir)?.publicKey, member.rendezvousEncryptionKey);
});
