import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const pendingTransfer = new Set(['connecting', 'copying', 'verifying', 'installing']);
const readBoard = '/api/project-board/get_project_board';
const mutateBoard = '/api/project-board/mutate_project_board';
const fixtureHosts = ['10.197.42.1', '10.197.42.2', '10.197.42.3'];

function stopServer(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function until(label, read, signal, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const value = await read();
    if (value) return value;
    await delay(50, undefined, { signal });
  }
  throw new Error(`${label} timed out`);
}

async function ok(response) {
  const { status, body } = await response;
  assert.equal(status, 200, JSON.stringify(body));
  return body;
}

function capture(process) {
  const capture = { output: '', exited: once(process, 'close'), process };
  const append = chunk => { capture.output = (capture.output + chunk.toString()).slice(-16_384); };
  process.stdout.on('data', append);
  process.stderr.on('data', append);
  return capture;
}

async function stopProcess(started) {
  if (started.process.exitCode === null && started.process.signalCode === null) {
    started.process.kill('SIGTERM');
  }
  const result = await Promise.race([started.exited, delay(5000, null, { ref: false })]);
  if (result === null) {
    started.process.kill('SIGKILL');
    await started.exited;
    throw new Error(`A test bridge did not shut down cleanly\n${started.output}`);
  }
  assert.equal(result[0], 0, started.output);
}

test('two real workspace bridges cold-reconnect and keep application traffic on the private link', { timeout: 150_000 }, async t => {
  const interfaces = networkInterfaces();
  assert.deepEqual(Object.keys(interfaces), ['lo'], 'Run this fixture through npm run test:workspace-local');
  for (const host of fixtureHosts) {
    assert.ok(interfaces.lo.some(address => address.address === host), 'The isolated fixture address is missing');
  }
  const packageDir = resolve(process.env.FTOWN_WORKSPACE_E2E_BRIDGE);
  const cli = join(packageDir, 'dist', 'ftown-cli.js');
  const { apiResponse } = await import(pathToFileURL(join(packageDir, 'dist', 'cli-client.js')).href);
  const { loadPeerPqIdentity } = await import(pathToFileURL(join(packageDir, 'dist', 'peer-pq-identity.js')).href);
  const { createPeerLanTls } = await import(pathToFileURL(join(packageDir, 'dist', 'peer-tls-channel.js')).href);
  const root = await mkdtemp(join(tmpdir(), 'ftown-local-e2e-'));
  const hostedCalls = [];
  const account = createServer((request, response) => {
    hostedCalls.push('account ' + request.method);
    response.writeHead(503).end();
  }).listen(0, '127.0.0.1');
  const relay = createServer((request, response) => {
    hostedCalls.push('relay ' + request.method);
    response.writeHead(503).end();
  }).listen(0, '127.0.0.1');
  relay.on('upgrade', (_request, socket) => { hostedCalls.push('relay upgrade'); socket.destroy(); });
  const processes = [];
  const peers = [];
  let passed = false;
  t.after(async () => {
    await Promise.allSettled(processes.map(stopProcess));
    if (!passed) for (const started of processes) t.diagnostic(started.output);
    await Promise.all(peers.map(peer => execute('tmux', ['-L', 'ftown', 'kill-server'], {
      env: peer.env, timeout: 3000,
    }).catch(() => {})));
    account.closeAllConnections();
    relay.closeAllConnections();
    await Promise.all([stopServer(account), stopServer(relay)]);
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([once(account, 'listening'), once(relay, 'listening')]);
  const accountUrl = 'http://localhost:' + account.address().port;
  const relayUrl = 'ws://127.0.0.1:' + relay.address().port + '/connection/websocket';

  function command(peer, args) {
    return execute(process.execPath, [cli, ...args], {
      cwd: peer.home, env: peer.env, timeout: 25_000, signal: t.signal,
    });
  }

  async function device(name, index) {
    const home = join(root, name);
    const data = join(home, '.ftown', 'data');
    const tmux = join(home, 'tmux');
    const id = 'fixture-' + name;
    await Promise.all([mkdir(data, { recursive: true }), mkdir(tmux, { recursive: true })]);
    await writeFile(join(data, 'bridge-id'), id + '\n');
    // Each test has its own network namespace. Its ephemeral ports start at 32768.
    const lanPort = 20000 + 3 * index;
    const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, USERPROFILE: home, SHELL: '/bin/bash',
      TMUX_TMPDIR: tmux, FTOWN_DATA_DIR: data, FTOWN_CENTRIFUGO_URL: relayUrl,
      FTOWN_PEER_LAN_PORT: String(lanPort),
      FTOWN_WORKSPACE_ENROLLMENT_PORT: String(lanPort + 1),
      FTOWN_WORKSPACE_NATIVE_PORT: String(lanPort + 2) };
    const peer = { id, home, data, env, host: fixtureHosts[index], port: lanPort };
    peers.push(peer);
    await command(peer, ['setup']);
    return peer;
  }

  async function start(peer) {
    const started = capture(spawn(process.execPath, [cli, 'start', '--foreground', '--local-only', '--api-url', accountUrl], {
      cwd: peer.home, env: peer.env, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    processes.push(started);
    peer.started = started;
    peer.pointer = await Promise.race([
      until(peer.id + ' readiness', async () => {
        if (!started.output.includes('[Bridge] Ready and listening for commands')) return;
        const pointer = JSON.parse(await readFile(join(peer.home, '.ftown', 'bridge.json'), 'utf8'));
        assert.equal(pointer.pid, started.process.pid);
        assert.equal(pointer.bridgeId, peer.id);
        return pointer;
      }, t.signal, 18_000),
      started.exited.then(() => { throw new Error(peer.id + ' exited before readiness\n' + started.output); }),
    ]);
  }

  function local(peer, method, path, body) {
    return apiResponse(peer.pointer, method, path, body, undefined,
      AbortSignal.any([t.signal, AbortSignal.timeout(9000)]));
  }

  function remote(from, to, method, path, body) {
    return local(from, 'POST', '/api/peers/http', { bridge: to.id, method, path, body, timeoutMs: 4500 });
  }

  async function createSession(owner, projectName, input) {
    const response = await local(owner, 'POST', '/api/sessions', {
      projectName, command: 'exec sleep 300', workingDir: owner.home, ...input,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.session.id;
  }

  const [writer, peer, other] = await Promise.all(['writer', 'peer', 'other'].map(device));
  const passphrase = join(root, 'fixture-passphrase');
  await writeFile(passphrase, 'synthetic ' + randomUUID() + '\n', { mode: 0o600 });
  const initialize = async device => JSON.parse((await command(device, ['init',
    '--recovery-kit', join(device.home, 'recovery-kit'), '--passphrase-file', passphrase,
  ])).stdout);
  const [trusted, foreign] = await Promise.all([initialize(writer), initialize(other)]);
  assert.equal(trusted.policy, 'strict');
  assert.notEqual(trusted.workspaceId, foreign.workspaceId);
  await Promise.all([start(writer), start(other)]);

  const invitation = JSON.parse((await command(writer, ['invite', '--role', 'bridge', '--host', writer.host])).stdout);
  assert.ok(!invitation.locator.includes(invitation.secret));
  const inviteFile = join(peer.home, 'fixture-secret');
  await writeFile(inviteFile, invitation.secret + '\n', { mode: 0o600 });
  const joining = command(peer, ['join', invitation.locator, '--secret-file', inviteFile]);
  let joinStatus = '';
  joining.child.stderr.on('data', chunk => { joinStatus += chunk.toString(); });
  const comparison = await Promise.race([
    until('joining bridge displayed its comparison', () => /^Compare ([0-9A-F]{10}) on both devices/m.exec(joinStatus)?.[1], t.signal),
    joining.then(() => { throw new Error('Join finished before explicit approval'); }),
  ]);
  const pending = JSON.parse((await command(writer, ['workspace', 'pending'])).stdout);
  assert.equal(pending.find(row => row.inviteId === invitation.inviteId)?.comparison, comparison);
  const approval = JSON.parse((await command(writer, ['approve', invitation.inviteId, comparison])).stdout);
  assert.equal(approval.bridgeId, peer.id);
  assert.equal(JSON.parse((await joining).stdout).workspaceId, trusted.workspaceId);
  await start(peer);

  const marker = 'workspace-local-' + randomUUID();
  const projectId = randomUUID(), ticketId = randomUUID();
  await ok(local(peer, 'POST', mutateBoard, { projectId, action: 'create_project', name: marker }));
  const parent = await createSession(writer, marker, { name: 'Synthetic parent', shellType: 'claude' });
  await until('synthetic parent running', async () => (await ok(local(writer, 'GET', `/api/sessions/${parent}/running`))).running, t.signal);
  const child = await createSession(peer, marker, {
    name: 'Synthetic child', shellType: 'shell', parentBridgeId: writer.id, parentSessionId: parent,
  });
  const attentionPath = `/api/sessions/${child}/attention`;
  const { event } = await ok(local(peer, 'POST', attentionPath, {
    title: 'Choose an option', message: marker,
    questions: [{ question: 'Select one fixture option', options: ['First', 'Second'], allowText: true }],
  }));
  assert.equal(event.route, 'parent');
  assert.equal((await ok(remote(writer, peer, 'POST', readBoard, { projectId }))).project.name, marker);

  const firstPids = [writer.pointer.pid, peer.pointer.pid];
  await Promise.all([stopProcess(writer.started), stopProcess(peer.started)]);
  await Promise.all([start(writer), start(peer)]);
  assert.notEqual(writer.pointer.pid, firstPids[0]);
  assert.notEqual(peer.pointer.pid, firstPids[1]);
  assert.equal((await ok(remote(writer, peer, 'POST', readBoard, { projectId }))).project.name, marker);
  const list = await ok(local(writer, 'GET', '/api/peers?probe=1'));
  assert.ok(list.peers.some(row => row.bridgeId === peer.id && row.direct && row.online
    && row.network === 'lan' && row.protection === 'pinned-pq-tls'), JSON.stringify(list));

  const answerPath = `${attentionPath}/${event.id}/answer`;
  const answer = { parentSessionId: parent, answers: [{ selected: [1] }] };
  const result = await ok(remote(writer, peer, 'POST', answerPath, answer));
  assert.equal(result.event.answeredBy.sessionId, parent);
  assert.equal((await remote(writer, peer, 'POST', answerPath, answer)).status, 409);
  const { event: saved } = await ok(local(peer, 'GET', `${attentionPath}/${event.id}`));
  assert.deepEqual(saved.answer.answers[0].selected, [1]);

  await ok(remote(writer, peer, 'POST', mutateBoard, { projectId, action: 'create_ticket', ticketId, title: marker }));
  const localBoard = await ok(local(peer, 'POST', readBoard, { projectId }));
  assert.equal(localBoard.tickets.filter(ticket => ticket.id === ticketId && ticket.title === marker).length, 1);
  const denied = await remote(other, peer, 'POST', readBoard, { projectId });
  assert.equal(denied.status, 404);
  assert.ok(!JSON.stringify(denied.body).includes(marker));
  assert.equal((await remote(writer, peer, 'GET', '/api/peers')).status, 400);
  const foreignIdentity = loadPeerPqIdentity(other.data);
  const expectedPeer = loadPeerPqIdentity(peer.data);
  assert.ok(foreignIdentity && expectedPeer);
  const tcp = connect({ host: peer.host, port: peer.port, signal: t.signal });
  await once(tcp, 'connect');
  const channel = createPeerLanTls(foreignIdentity.cert, foreignIdentity.key)(tcp, {
    server: false, accepts: fingerprint => fingerprint === expectedPeer.fingerprint256,
  });
  let closed = false, opened = false;
  channel.onClosed(() => { closed = true; });
  channel.onOpen(() => { opened = true; });
  try {
    await until('foreign transport admission refusal', () => closed, t.signal, 5000);
    assert.equal(opened, false);
  } finally {
    channel.close();
  }
  const loopbackOnLan = await fetch(`http://${peer.host}:${peer.pointer.port}/api/security/identity`, {
    signal: AbortSignal.any([t.signal, AbortSignal.timeout(1500)]),
  }).then(() => true, () => false);
  assert.equal(loopbackOnLan, false);

  const source = join(writer.home, 'source');
  const destination = join(peer.home, 'received');
  const bytes = randomBytes(1024 ** 2);
  await mkdir(source);
  await writeFile(join(source, 'fixture.bin'), bytes);
  const receive = await ok(local(peer, 'POST', '/api/transfer', { action: 'receive', bridge: writer.id, path: destination }));
  const send = await ok(local(writer, 'POST', '/api/transfer', { action: 'send', bridge: peer.id, path: source, id: receive.id }));
  const completed = await until('file transfer installed', async () => {
    const status = await ok(local(writer, 'POST', '/api/transfer', { action: 'status', id: send.id }));
    return pendingTransfer.has(status.state) ? null : status;
  }, t.signal);
  assert.equal(completed.state, 'installed', JSON.stringify(completed));
  const digest = buffer => createHash('sha256').update(buffer).digest('hex');
  assert.equal(digest(await readFile(join(destination, 'fixture.bin'))), digest(bytes));

  // Mail for a parent whose bridge is offline waits on this bridge, across a restart, and arrives once.
  await stopProcess(writer.started);
  const mailParent = async text => JSON.parse((await execute(process.execPath, [cli, 'harness', '--json', 'mail', 'send', '--parent', '--type', 'fyi', text], {
    cwd: peer.home, env: { ...peer.env, FTOWN_SESSION_ID: child }, timeout: 25_000, signal: t.signal,
  })).stdout);
  const waiting = [await mailParent('offline 1'), await mailParent('offline 2')];
  assert.deepEqual(waiting.map(mail => [mail.delivery, mail.reason, mail.to]), Array(2).fill(['queued', 'offline', parent]));
  await stopProcess(peer.started);
  await start(peer);
  await start(writer);
  const offlineMail = async () => (await ok(local(writer, 'GET', `/api/sessions/${parent}/inbox?peek=1&all=1&limit=50`))).messages
    .filter(mail => mail.type === 'fyi').map(mail => [mail.id, mail.from, mail.body]);
  await until('queued mail delivered', async () => (await offlineMail()).length >= 2, t.signal, 40_000);
  const online = await mailParent('online');
  assert.equal(online.delivery, 'delivered');
  assert.deepEqual(await offlineMail(), [[waiting[0].id, child, 'offline 1'], [waiting[1].id, child, 'offline 2'], [online.id, child, 'online']]);

  await Promise.all([stopProcess(writer.started), stopProcess(peer.started), stopProcess(other.started)]);
  assert.deepEqual(hostedCalls, []);
  passed = true;
});
