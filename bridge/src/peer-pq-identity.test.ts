import assert from 'node:assert/strict';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPeerPqIdentity, loadPeerPqIdentity } from './peer-pq-identity.js';

async function home(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ftown-pq-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('independent operators persist one private ML-DSA certificate and receive the same public fingerprint', async t => {
  const root = await home(t);
  assert.equal(loadPeerPqIdentity(root), null);
  assert.deepEqual(await readdir(root), []);
  const [first, second] = await Promise.all([createPeerPqIdentity(root), createPeerPqIdentity(root)]);
  assert.deepEqual(second, first);
  assert.deepEqual(loadPeerPqIdentity(root), first);
  const x509 = new X509Certificate(first.cert);
  assert.ok(x509.checkPrivateKey(createPrivateKey(first.key)));
  assert.ok(x509.verify(x509.publicKey));
  // RFC 9881 id-ml-dsa-87, parameters absent.
  assert.equal(x509.publicKey.export({ type: 'spki', format: 'der' }).subarray(4, 17).toString('hex'), '300b0609608648016503040313');
  assert.equal(first.fingerprint256.replaceAll(':', '').toLowerCase(), createHash('sha256').update(x509.raw).digest('hex'));
  const directory = join(root, 'security');
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  if (process.platform !== 'win32') assert.equal((await stat(join(directory, files[0]))).mode & 0o777, 0o600);
});

test('damaged or exposed identity requires explicit operator recovery and cannot rotate during startup or init', async t => {
  const root = await home(t);
  await createPeerPqIdentity(root);
  const directory = join(root, 'security');
  const [file] = await readdir(directory);
  const path = join(directory, file);
  if (process.platform !== 'win32') {
    await chmod(path, 0o644);
    assert.throws(() => loadPeerPqIdentity(root), /restore/i);
    await chmod(path, 0o600);
  }
  await writeFile(path, '{"unparseable":"private-marker"');
  await assert.rejects(createPeerPqIdentity(root), /restore/i);
  assert.throws(() => loadPeerPqIdentity(root), /restore/i);
  assert.equal(await readFile(path, 'utf8'), '{"unparseable":"private-marker"');
});
