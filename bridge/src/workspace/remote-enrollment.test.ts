import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readWorkspace } from './authority.js';
import { initializeWorkspace } from './device.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { CONNECTION_BROKE } from './remote-enrollment-peer.js';
import { parseRemoteInviteSignal, REMOTE_INVITE_PATH, type RemoteInviteSignal } from './remote-enrollment-signal.js';
import { rendezvousCapabilityDigest, rendezvousNamespace, type SignalFrame } from './rendezvous-wire.js';
import { isolatedEnv } from '../../../scripts/test-env/real-config-env.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../ftown-cli.ts', import.meta.url));
const testTimeout = 40_000;

/** Closes the first connection of a process as soon as its path is found. Its channel never opens. */
const breakConnection = `
import library from ${JSON.stringify(new URL('./node-datachannel.mjs', import.meta.resolve('node-datachannel')).href)};
const Real = library.PeerConnection;
const bound = (object, own) => new Proxy(object, { get: (_, name) => own[name] ?? (typeof object[name] === 'function' ? object[name].bind(object) : object[name]) });
library.PeerConnection = function (...options) {
  const connection = new Real(...options);
  return bound(connection, {
    createDataChannel: (...args) => bound(connection.createDataChannel(...args), { isOpen: () => false, onOpen() {} }),
    onIceStateChange: listener => connection.onIceStateChange(state => { listener(state); if (state === 'connected') connection.close(); }),
  });
};
`;
/** The WebRTC library breaks a few connections in 10,000. Only these words get a new invitation; every other failure is one of the test. */
const ATTEMPTS = 3;

for (const [role, broken] of [['client', 0], ['bridge', 0], ['bridge', 1]] as const) test(`native ${role} CLI enrolls through a one-off signaling broker${broken ? ', with a new invitation after a connection that broke' : ''}`, {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: testTimeout,
}, async t => {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let phase = 'prepare fixtures';
  const checkpoint = (next: string) => {
    t.diagnostic(`${elapsed()} ms: finished ${phase}`);
    phase = next;
  };
  const seen: RemoteInviteSignal[] = [];
  t.after(() => {
    const operations = [...new Set(seen.map(message => message.type))];
    t.diagnostic(`${elapsed()} ms: ${phase}. Broker operations observed: ${operations.join(', ') || 'none'}`);
  });
  const base = mkdtempSync(join(tmpdir(), 'ftown-remote-enrollment-'));
  const owner = join(base, 'owner');
  const applicant = join(base, 'applicant');
  const params = { cwd: base, timeout: testTimeout };
  const children = new Set<ReturnType<typeof spawn>>();
  let server: ReturnType<typeof createServer> | undefined;
  t.after(async () => {
    const closed = Array.from(children, child => {
      const done = once(child, 'close');
      child.kill('SIGKILL');
      return done;
    });
    server?.closeAllConnections();
    server?.close();
    await Promise.allSettled(closed);
    rmSync(base, { recursive: true, force: true });
  });
  await initializeWorkspace(owner, join(base, 'kit'), 'disposable remote enrollment passphrase', 'strict', { label: 'Private writer name' });
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'tls.key', '-out', 'tls.crt'], params);
  const brokerErrors: string[] = [];
  const slots = new Map<string, { digest: string; offer?: SignalFrame; answer?: SignalFrame }>();
  server = createServer({ key: readFileSync(join(base, 'tls.key')), cert: readFileSync(join(base, 'tls.crt')) }, async (req, res) => {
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
      brokerErrors.push(error instanceof Error ? error.name : 'invalid broker request');
      res.writeHead(409).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'https://127.0.0.1:' + (server.address() as { port: number }).port;
  const env = isolatedEnv(base, { NODE_EXTRA_CA_CERTS: join(base, 'tls.crt') });
  const start = (dir: string, args: string[], preload?: string) => {
    const imports = preload ? ['--import', 'tsx', '--import', preload] : ['--import', 'tsx'];
    const child = spawn(process.execPath, [...imports, cli, ...args], { env: { ...env, FTOWN_DATA_DIR: dir }, timeout: testTimeout });
    children.add(child);
    const done = once(child, 'close').catch(() => [null, 'spawn failed']);
    child.once('close', () => children.delete(child));
    let printedEnrollment = false;
    let stdout = '';
    child.stdout.on('data', data => {
      stdout += data.toString();
      printedEnrollment ||= /"workspaceId"\s*:/.test(stdout);
    });
    if (args[0] === 'join') {
      t.after(() => t.diagnostic(`Applicant completion output: ${printedEnrollment ? 'published' : 'absent'}. Exit status: ${child.exitCode ?? child.signalCode ?? 'running'}`));
    } else if (args[0] === 'invite') {
      t.after(() => t.diagnostic(`Writer${preload ? ' stalled fixture' : ''} exit status: ${child.exitCode ?? child.signalCode ?? 'running'}`));
    }
    let stderr = '';
    child.stderr.on('data', data => { stderr += data.toString(); });
    const outcome = (code: unknown, signal: unknown) => {
      const checks: [RegExp, string][] = [
        [/No direct path/i, 'direct path unavailable'],
        [/TLS|certificate pin/i, 'TLS verification or transport'],
        [/signal broker|signal slot/i, 'signal broker unavailable'],
        [/SQLITE_BUSY|database is locked/i, 'SQLite contention'],
        [/invitation unavailable/i, 'invitation unavailable'],
      ];
      const reason = checks.find(([pattern]) => pattern.test(stderr))?.[1];
      return `${dir === owner ? 'writer' : 'applicant'} ${args[0]} exited with ${code ?? signal} during ${phase}${reason ? ` (${reason})` : ''}`;
    };
    return {
      async expect(pattern: RegExp) {
        let check!: () => void;
        const ready = new Promise<RegExpExecArray>(resolve => {
          check = () => {
            const match = pattern.exec(stderr);
            if (match) resolve(match);
          };
          child.stderr.on('data', check);
          check();
        });
        try {
          return await Promise.race([ready, done.then(([code, signal]) => { throw new Error(outcome(code, signal)); })]);
        } finally { child.stderr.off('data', check); }
      },
      async exitsWith(expected: number, deadline?: number) {
        const controller = new AbortController();
        const wait = deadline === undefined ? done : Promise.race([
          done,
          delay(deadline, undefined, { signal: controller.signal }).then(() => {
            throw new Error(`Applicant remained active after durable receipt; completion output ${printedEnrollment ? 'published' : 'absent'}`);
          }),
        ]);
        try {
          const [code, signal] = await wait;
          assert.deepEqual([code, signal], [expected, null], outcome(code, signal));
          if (args[0] === 'join' && expected === 0) assert.ok(printedEnrollment, 'Applicant did not report completed enrollment');
        } finally { controller.abort(); }
      },
      /** It may have seen the break itself and be on its way out, where nothing listens to the signal any more. Its slot is closed by then. */
      async endsAfterInterrupt() {
        child.kill('SIGINT');
        const [code, signal] = await done;
        assert.ok(code === 1 || signal === 'SIGINT', outcome(code, signal));
      },
      release() { assert.ok(child.kill('SIGUSR2'), 'Stalled writer exited before it was released'); },
    };
  };
  checkpoint('prepare applicant request');
  const request = join(base, 'request');
  await start(applicant, ['workspace', 'remote-request', request]).exitsWith(0);
  assert.deepEqual(seen, []);

  const breaking = join(base, 'break-connection.mjs');
  writeFileSync(breaking, breakConnection);
  const connect = async (attempt: number) => {
    const inviteFile = join(base, `invite-${attempt}`);
    checkpoint(`open signal slot ${attempt}`);
    const issuing = start(owner, ['invite', '--remote-request', request, '--broker', origin, '--out', inviteFile,
      ...(role === 'client' ? ['--role', 'client'] : [])]);
    await issuing.expect(/Keep this command running/);
    const invite = JSON.parse(readFileSync(inviteFile, 'utf8')) as { inviteId: string; secret: string; workspaceId: string };
    checkpoint('negotiate WebRTC and prove pinned TLS identity');
    const joining = start(applicant, ['join', inviteFile, '--remote', '--name', 'Private applicant name'], attempt <= broken ? breaking : undefined);
    const comparison = (await joining.expect(new RegExp(`Compare ([A-F0-9]{10}) on both devices|${CONNECTION_BROKE.replaceAll('.', '\\.')}`)))[1];
    return { attempt, inviteFile, issuing, invite, joining, comparison };
  };
  let connected = await connect(1);
  while (!connected.comparison) {
    t.diagnostic(`Attempt ${connected.attempt}: ${CONNECTION_BROKE}`);
    assert.ok(connected.attempt < ATTEMPTS, 'the connection broke three times in a row');
    await connected.joining.exitsWith(1);
    await connected.issuing.endsAfterInterrupt();
    assert.equal(slots.size, 0);
    connected = await connect(connected.attempt + 1);
  }
  const { attempt, inviteFile, issuing, invite, joining, comparison } = connected;
  if (broken) assert.ok(attempt > broken);
  checkpoint('approve device');
  await start(owner, ['approve', invite.inviteId, comparison]).exitsWith(0);
  checkpoint('import receipt and stop both CLIs');
  await Promise.all([issuing.exitsWith(0), joining.exitsWith(0)]);
  const enrolled = readWorkspace(applicant)!;
  const member = enrolled.members.find(entry => entry.label === 'Private applicant name')!;
  assert.equal(enrolled.workspaceId, invite.workspaceId);
  assert.equal(member.role, role);
  assert.equal(seen.filter(message => message.type === 'offer').length, attempt);
  assert.equal(seen.filter(message => message.type === 'answer').length, attempt);
  assert.equal(slots.size, 0);
  const traffic = JSON.stringify(seen);
  for (const text of [invite.secret, invite.inviteId, invite.workspaceId, comparison, 'Private writer name', 'Private applicant name'])
    assert.ok(!traffic.includes(text), 'The broker must receive only opaque signaling inputs');

  if (role === 'bridge') {
    assert.deepEqual(brokerErrors, []);
    checkpoint('complete');
    return;
  }
  checkpoint('resume approved receipt in a fresh slot');
  const resumedFile = join(base, 'resumed-invite');
  const stall = join(base, 'stall-writer.mjs');
  writeFileSync(stall, `
import { NativeWire } from ${JSON.stringify(new URL('./native-client-tls.ts', import.meta.url).href)};
const receive = NativeWire.prototype.receive;
NativeWire.prototype.receive = async function (limit) {
  const frame = await receive.call(this, limit);
  if (frame?.type === 'done') {
    await new Promise(resolve => {
      process.once('SIGUSR2', resolve);
      process.stderr.write('Fixture stalled the writer after the receipt acknowledgment\\n');
    });
  }
  return frame;
};
`);
  const resumed = start(owner, ['invite', '--remote-request', request, '--broker', origin, '--out', resumedFile, '--resume', inviteFile], stall);
  await resumed.expect(/Keep this command running/);
  const resuming = start(applicant, ['join', resumedFile, '--remote']);
  await resuming.expect(/Compare ([A-F0-9]{10}) on both devices/);
  await resumed.expect(/Fixture stalled the writer after the receipt acknowledgment/);
  checkpoint('finish applicant CLI while the writer has stalled');
  await resuming.exitsWith(0, 6000);
  resumed.release();
  await resumed.exitsWith(0);
  assert.equal(readWorkspace(applicant)?.head, enrolled.head);
  assert.equal(readWorkspace(owner)?.head, enrolled.head);

  checkpoint('revoke a member during an unused invitation');
  const next = join(base, 'cancelled-invite');
  const active = start(owner, ['invite', '--remote-request', request, '--broker', origin, '--out', next, '--role', 'bridge']);
  await active.expect(/Keep this command running/);
  const cancelled = JSON.parse(readFileSync(next, 'utf8'));
  await start(owner, ['workspace', 'revoke', '--head', enrolled.head, '--', member.id]).exitsWith(0);
  await active.exitsWith(1);
  assert.equal(slots.size, 0);
  const brokerOperations = seen.length;
  const refused = start(owner, ['approve', cancelled.inviteId, comparison]);
  await refused.expect(/Invitation unavailable/);
  await refused.exitsWith(1);
  assert.equal(seen.length, brokerOperations);
  assert.deepEqual(brokerErrors, []);
  checkpoint('complete');
});
