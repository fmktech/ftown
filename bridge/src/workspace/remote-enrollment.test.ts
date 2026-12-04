import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readWorkspace } from './authority.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { parseRemoteInviteSignal, REMOTE_INVITE_PATH, type RemoteInviteSignal } from './remote-enrollment-signal.js';
import { rendezvousCapabilityDigest, rendezvousNamespace, type SignalFrame } from './rendezvous-wire.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../ftown-cli.ts', import.meta.url));
const testTimeout = 40_000;

test('native CLI enrolls through a one-off signaling broker, with admission and receipt on the direct link', {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: testTimeout,
}, async t => {
  const base = mkdtempSync(join(tmpdir(), 'ftown-remote-enrollment-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const owner = join(base, 'owner');
  const applicant = join(base, 'applicant');
  const params = { cwd: base, timeout: testTimeout };
  writeFileSync(join(base, 'pass'), 'disposable remote enrollment passphrase', { mode: 0o600 });
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'tls.key', '-out', 'tls.crt'], params);
  const seen: RemoteInviteSignal[] = [];
  const brokerErrors: unknown[] = [];
  const slots = new Map<string, { digest: string; offer?: SignalFrame; answer?: SignalFrame }>();
  const server = createServer({ key: readFileSync(join(base, 'tls.key')), cert: readFileSync(join(base, 'tls.crt')) }, async (req, res) => {
    try {
      assert.equal(req.url, REMOTE_INVITE_PATH);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(Buffer.from(chunk));
      const message = parseRemoteInviteSignal(JSON.parse(Buffer.concat(parts).toString()));
      assert.ok(message);
      seen.push(message);
      let result: { accepted: true } | { frame: SignalFrame | null } = { accepted: true };
      if (message.type === 'open') {
        const slot = rendezvousNamespace(message.key);
        assert.ok(!slots.has(slot));
        slots.set(slot, { digest: message.digest });
      } else {
        const slot = slots.get(message.slot);
        assert.ok(slot);
        if (message.type === 'offer' || message.type === 'read-answer')
          assert.equal(rendezvousCapabilityDigest(message.key), slot.digest);
        else assert.equal(rendezvousNamespace(message.key), message.slot);
        if (message.type === 'offer') slot.offer = message.frame;
        if (message.type === 'answer') slot.answer = message.frame;
        if (message.type === 'read-offer') result = { frame: slot.offer ?? null };
        if (message.type === 'read-answer') result = { frame: slot.answer ?? null };
        if (message.type === 'cancel') slots.delete(message.slot);
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      brokerErrors.push(error);
      res.writeHead(409).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'https://127.0.0.1:' + (server.address() as { port: number }).port;
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(base, 'tls.crt') };
  const call = (dir: string, ...args: string[]) => execute(process.execPath, ['--import', 'tsx', cli, ...args, '--data-dir', dir], {
    env, timeout: testTimeout,
  });
  const start = (dir: string, ...args: string[]) => {
    const child = spawn(process.execPath, ['--import', 'tsx', cli, ...args, '--data-dir', dir], { env, timeout: testTimeout });
    const done = once(child, 'close');
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    let log = '';
    child.stdout.on('data', data => { log += data.toString(); });
    child.stderr.on('data', data => { log += data.toString(); });
    return {
      async expect(pattern: RegExp) {
        return await new Promise<RegExpExecArray>((resolve, reject) => {
          const check = () => {
            const match = pattern.exec(log);
            if (match) {
              child.stdout.off('data', check);
              child.stderr.off('data', check);
              resolve(match);
            }
          };
          child.stdout.on('data', check);
          child.stderr.on('data', check);
          check();
          void done.then(() => reject(new Error(log)));
        });
      },
      async succeeded() { assert.deepEqual(await done, [0, null], log); },
      async refused() { assert.deepEqual(await done, [1, null], log); },
    };
  };
  await call(owner, 'init', '--name', 'Private writer name', '--passphrase-file', join(base, 'pass'), '--recovery-kit', join(base, 'kit'));
  const request = join(base, 'request');
  await call(applicant, 'workspace', 'remote-request', request);
  assert.deepEqual(seen, []);

  const inviteFile = join(base, 'invite');
  const issuing = start(owner, 'invite', '--remote-request', request, '--broker', origin, '--out', inviteFile, '--role', 'client');
  await issuing.expect(/Keep this command running/);
  const invite = JSON.parse(readFileSync(inviteFile, 'utf8')) as { inviteId: string; secret: string; workspaceId: string };
  const joining = start(applicant, 'join', inviteFile, '--remote', '--name', 'Private applicant name');
  const comparison = (await joining.expect(/Compare ([A-F0-9]{10}) on both devices/))[1];
  assert.equal(readWorkspace(applicant), null);
  await call(owner, 'approve', invite.inviteId, comparison);
  await Promise.all([issuing.succeeded(), joining.succeeded()]);
  assert.equal(readWorkspace(applicant)?.workspaceId, invite.workspaceId);
  assert.equal(readWorkspace(applicant)?.members.find(member => member.role === 'client')?.label, 'Private applicant name');
  assert.equal(seen.filter(message => message.type === 'offer').length, 1);
  assert.equal(seen.filter(message => message.type === 'answer').length, 1);
  assert.equal(slots.size, 0);
  const traffic = JSON.stringify(seen);
  for (const text of [invite.secret, invite.inviteId, invite.workspaceId, comparison, 'Private writer name', 'Private applicant name'])
    assert.ok(!traffic.includes(text), 'The broker must receive only opaque signaling inputs');

  const resumedFile = join(base, 'resumed-invite');
  const resumed = start(owner, 'invite', '--remote-request', request, '--broker', origin, '--out', resumedFile, '--resume', inviteFile);
  await resumed.expect(/Keep this command running/);
  const afterApproval = readWorkspace(owner)!;
  await call(applicant, 'join', resumedFile, '--remote');
  await resumed.succeeded();
  assert.equal(readWorkspace(applicant)?.head, afterApproval.head);
  assert.equal(readWorkspace(owner)?.head, afterApproval.head);

  const bridge = join(base, 'bridge');
  const bridgeRequest = join(base, 'bridge-request');
  const bridgeInvite = join(base, 'bridge-invite');
  await call(bridge, 'workspace', 'remote-request', bridgeRequest);
  const issuingBridge = start(owner, 'invite', '--remote-request', bridgeRequest, '--broker', origin, '--out', bridgeInvite);
  await issuingBridge.expect(/Keep this command running/);
  const joiningBridge = start(bridge, 'join', bridgeInvite, '--remote', '--name', 'Joining bridge');
  const [, bridgeCode, bridgeInviteId] = await joiningBridge.expect(/Compare ([A-F0-9]{10}).*ftown approve ([\da-f-]{36})/);
  await call(owner, 'approve', bridgeInviteId, bridgeCode);
  await Promise.all([issuingBridge.succeeded(), joiningBridge.succeeded()]);
  assert.equal(readWorkspace(bridge)?.members.find(member => member.label === 'Joining bridge')?.role, 'bridge');

  const next = join(base, 'cancelled-invite');
  const active = start(owner, 'invite', '--remote-request', request, '--broker', origin, '--out', next, '--role', 'bridge');
  await active.expect(/Keep this command running/);
  const cancelled = JSON.parse(readFileSync(next, 'utf8'));
  const snapshot = readWorkspace(owner)!;
  const member = snapshot.members.find(entry => entry.role === 'client')!;
  await call(owner, 'workspace', 'revoke', member.id, '--head', snapshot.head);
  await active.refused();
  assert.equal(slots.size, 0);
  const brokerOperations = seen.length;
  await assert.rejects(call(owner, 'approve', cancelled.inviteId, comparison), /Invitation unavailable/);
  assert.equal(seen.length, brokerOperations);
  assert.deepEqual(brokerErrors, []);
});
