import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCommandHandler, type CommandRpcDeps } from './command-rpc.js';
import { SESSION_IMAGE_CHUNK_BYTES, type UploadSessionImageResult } from './protocol/session-images.js';
import { peerRouteChannel } from './protocol/peer-routing.js';
import { encodeApplicationBytes } from './security/application-compression.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import type { BridgeSecurityService } from './security/bridge/security.js';
import { generateEndpoint, seal } from './security/crypto.js';
import type { VerifiedApplication } from './security/protocol.js';
import type { SessionController } from './session-controller.js';
import { SessionImages } from './session-images.js';
import { SessionStore } from './session-store.js';
import type { Command, CommandResponse, Session } from './types.js';

const image = (bytes: number) => Buffer.concat([Buffer.from('GIF89a'), randomBytes(bytes - 6)]);

async function setup(t: TestContext, options: { permission?: string } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'session-images-rpc-'));
  const store = new SessionStore(dataDir);
  const session = (id: string, status: string, bridgeId = 'bridge') => store.saveSession({ id, bridgeId, name: id, command: 'claude', status, createdAt: '', updatedAt: '' } as Session);
  await session('running', 'running'); await session('stopped', 'completed'); await session('foreign', 'running', 'other');
  const images = new SessionImages(store);
  t.after(async () => { images.close(); await rm(dataDir, { recursive: true, force: true }); });
  const written: Array<[string, string]> = []; const checks: unknown[] = [];
  const security = { revalidate: async () => {}, policy: { revalidate: async (_principal: unknown, permission: string) => {
    checks.push(permission);
    if (permission !== (options.permission ?? 'control')) throw new BridgeSecurityError('permission_denied');
  } } } as unknown as BridgeSecurityService;
  const deps: Partial<CommandRpcDeps> = { bridgeId: 'bridge', security, sessionImages: images, hostClipboard: () => false,
    writeTerminal: (id, data) => { if (id !== 'running') return false; written.push([id, data]); return true; },
    sessionController: { get: (id: string) => store.loadSession(id), list: () => store.listSessions() } as unknown as SessionController };
  const send = async (type: string, payload: Record<string, unknown>, extra: Partial<CommandRpcDeps> = {}) => {
    let response: CommandResponse | undefined;
    await createCommandHandler({ ...deps, ...extra, publishCommandResponse: async value => { response = value; } } as CommandRpcDeps)(
      { type, requestId: 'r', payload: { bridgeId: 'bridge', ...payload } } as Command, { principal: {} } as VerifiedApplication);
    return response!;
  };
  const upload = async (sessionId: string, bytes: Buffer) => {
    const uploadId = randomUUID(); let response!: CommandResponse;
    for (let offset = 0; offset < bytes.length; offset += SESSION_IMAGE_CHUNK_BYTES) {
      response = await send('upload_session_image', { sessionId, uploadId, sha256: createHash('sha256').update(bytes).digest('hex'), totalBytes: bytes.length,
        offset, dataBase64: bytes.subarray(offset, offset + SESSION_IMAGE_CHUNK_BYTES).toString('base64') });
      if (!response.success) break;
    }
    return { uploadId, response };
  };
  return { send, upload, written, checks };
}
const code = (response: CommandResponse) => (response.data as { code?: string } | undefined)?.code;

test('an upload answers with the stored path; pasting it writes the path to that session only', async t => {
  const { upload, send, written, checks } = await setup(t);
  const bytes = image(SESSION_IMAGE_CHUNK_BYTES + 10);
  const { uploadId, response } = await upload('running', bytes);
  const result = response.data as UploadSessionImageResult;
  assert.ok(result.state === 'complete');
  assert.deepEqual(await readFile(result.path), bytes);
  assert.deepEqual(new Set(checks), new Set(['control']));
  assert.deepEqual(written, []);
  assert.equal((await send('paste_session_images', { sessionId: 'running', uploadIds: [uploadId], bracketed: true })).success, true);
  assert.equal((await send('paste_session_images', { sessionId: 'running', uploadIds: [uploadId], bracketed: false })).success, true);
  assert.deepEqual(written, [['running', `\x1b[200~${result.path}\x1b[201~`], ['running', result.path]]);
});

test('sessions that are missing, stopped or of another bridge receive nothing', async t => {
  const { upload, send, written } = await setup(t);
  for (const id of ['missing', 'stopped', 'foreign']) {
    assert.equal(code((await upload(id, image(50))).response), 'session_unavailable', id);
    assert.equal(code(await send('paste_session_images', { sessionId: id, uploadIds: [randomUUID()], bracketed: true })), 'session_unavailable', id);
  }
  for (const fields of [{ uploadIds: [randomUUID()] }, { uploadIds: [] }, { uploadIds: 'x' }, { uploadIds: Array(11).fill(randomUUID()) }, { uploadIds: [randomUUID()], extra: 1 }]) {
    assert.equal(code(await send('paste_session_images', { sessionId: 'running', bracketed: true, ...fields })), 'invalid');
  }
  assert.deepEqual(written, []);
});

test('an upload can be cancelled, in exactly one form', async t => {
  const { send } = await setup(t); const bytes = image(20_000); const uploadId = randomUUID();
  const piece = { sessionId: 'running', uploadId, sha256: createHash('sha256').update(bytes).digest('hex'), totalBytes: bytes.length, offset: 0, dataBase64: bytes.subarray(0, 8192).toString('base64') };
  assert.deepEqual((await send('upload_session_image', piece)).data, { state: 'partial', received: 8192 });
  for (const wrong of [{ sessionId: 'running', uploadId, cancel: false }, { ...piece, cancel: true }, { sessionId: 'running', cancel: true }, { sessionId: 'running', uploadId: 7, cancel: true }, { sessionId: 'running', uploadId: 'x'.repeat(36), cancel: true }]) assert.equal(code(await send('upload_session_image', wrong)), 'invalid', JSON.stringify(wrong).slice(0, 80));
  assert.deepEqual((await send('upload_session_image', { sessionId: 'running', uploadId, cancel: true })).data, { state: 'cancelled' });
  assert.equal(code(await send('upload_session_image', { ...piece, offset: 8192, dataBase64: bytes.subarray(8192, 16_384).toString('base64') })), 'invalid');
});

test('a browser that may only read can neither upload nor paste', async t => {
  const { upload, send, written } = await setup(t, { permission: 'read' });
  assert.equal(code((await upload('running', image(50))).response), 'permission_denied');
  assert.equal(code(await send('upload_session_image', { sessionId: 'running', uploadId: randomUUID(), cancel: true })), 'permission_denied');
  assert.equal(code(await send('paste_session_images', { sessionId: 'running', uploadIds: [randomUUID()], bracketed: true })), 'permission_denied');
  assert.deepEqual(written, []);
});

test('the session list says that images are accepted and whether the computer has a clipboard', async t => {
  const { send } = await setup(t);
  assert.deepEqual((((await send('list_sessions', {})).data) as { clipboard?: unknown }).clipboard, { images: true, unitBytes: 8192, host: false });
  assert.deepEqual((((await send('list_sessions', {}, { hostClipboard: () => undefined })).data) as { clipboard?: unknown }).clipboard, { images: true, unitBytes: 8192 });
  assert.equal('clipboard' in ((await send('list_sessions', {}, { hostClipboard: undefined })).data as object), false);
});

test('a full chunk sent through a gateway stays below the smallest message limit on the way', async () => {
  const ownerId = '7bac2a7f-c58e-4845-856f-8283fb07ad96';
  const [browser, owner, gateway] = await Promise.all([generateEndpoint(ownerId, 'browser'), generateEndpoint(ownerId, 'bridge'), generateEndpoint(ownerId, 'bridge')]);
  const now = Date.now();
  const packet = async (recipient: typeof owner, bridgeId: string, channel: string, command: string, payload: unknown) => {
    const application = { type: 'application', route: { kind: 'command', requestId: randomUUID(), command, sessionId: 's'.repeat(200) }, data: { type: command, requestId: randomUUID(), payload }, mcp: null };
    // An older gateway takes no compressed content.
    const plaintext = await encodeApplicationBytes(new TextEncoder().encode(JSON.stringify(application)), false);
    return seal(browser, recipient.endpoint, { type: 'ftown_encrypted', version: 1, senderId: browser.endpoint.id, recipientId: recipient.endpoint.id, ownerId, bridgeId, channel,
      purpose: 'application', messageId: randomUUID(), createdAt: now, expiresAt: now + 120_000, receiverEpoch: 'e'.repeat(40) }, plaintext);
  };
  const [target, hop] = [randomUUID(), randomUUID()];
  const inner = await packet(owner, target, peerRouteChannel(hop, target), 'upload_session_image', { bridgeId: target, sessionId: 's'.repeat(200), uploadId: randomUUID(), sha256: 'a'.repeat(64),
    totalBytes: 10 * 1024 * 1024, offset: 98_304 * 100, dataBase64: randomBytes(SESSION_IMAGE_CHUNK_BYTES).toString('base64') });
  const outer = await packet(gateway, hop, 'direct:webrtc:' + randomUUID(), 'forward_peer_packet', { bridgeId: hop, targetBridgeId: target, packet: inner });
  assert.ok(Buffer.byteLength(JSON.stringify(outer)) < 262_144 - 2_048, String(Buffer.byteLength(JSON.stringify(outer))));
});
