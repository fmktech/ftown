// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { MessageClient } from '@/lib/message-client';
import type { Command, CommandResponse } from '@/types';
import type { SessionPreviewFile } from '@ftown/protocol/session-preview';
import { useSessionPreview } from './useSessionPreview';
import { usePreviewScroll } from './usePreviewScroll';
import { previewScrollOwnerKey } from '@/lib/preview-scroll-protocol';
const id = '12345678-1234-4234-8234-123456789abc';
const fileId = '22345678-2234-4234-8234-123456789abc';
const otherFileId = '32345678-3234-4234-8234-123456789abc';
const fileA: SessionPreviewFile = { id: fileId, fileName: 'demo.html', kind: 'html' };
const fileB: SessionPreviewFile = { id: otherFileId, fileName: 'notes.md', kind: 'markdown' };
const preview = { id, files: [fileA, fileB] };
const target = { bridgeId: 'bridge', sessionId: 'one', preview, file: fileA };
const client = {} as MessageClient;
let subtleDescriptor: PropertyDescriptor | undefined;
beforeEach(() => { subtleDescriptor = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle'); vi.useFakeTimers(); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); if (subtleDescriptor) Object.defineProperty(globalThis.crypto, 'subtle', subtleDescriptor); else Reflect.deleteProperty(globalThis.crypto, 'subtle'); vi.useRealTimers(); });
it('discards a late response after switching sessions and stops after disposal', async () => {
  const resolvers: Array<(value: CommandResponse) => void> = [];
  const sendCommand = vi.fn(() => new Promise<CommandResponse>(r => { resolvers.push(r); }));
  const hook = renderHook(({ selected }) => useSessionPreview({ client, userId: 'user', target: selected, visible: true, readable: true, securityGeneration: 0, sendCommand }), { initialProps: { selected: target } });
  expect(sendCommand).toHaveBeenCalledTimes(1);
  hook.rerender({ selected: { ...target, sessionId: 'two' } });
  expect(sendCommand).toHaveBeenCalledTimes(2);
  await act(async () => { resolvers[0]({ requestId: 'x', success: true, data: { state: 'unregistered' } }); });
  expect(hook.result.current.state.kind).toBe('loading');
  await act(async () => { resolvers[1]({ requestId: 'x', success: true, data: { state: 'unregistered' } }); });
  expect(hook.result.current.state.kind).toBe('unregistered');
  hook.unmount(); await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(sendCommand).toHaveBeenCalledTimes(2);
});
it('retries errors on the next poll and hides old state immediately on security loss', async () => {
  const sendCommand = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ requestId: 'x', success: true, data: { state: 'unregistered' } });
  const hook = renderHook(({ readable }) => useSessionPreview({ client, userId: 'user', target, visible: true, readable, securityGeneration: 0, sendCommand }), { initialProps: { readable: true } });
  await act(async () => {}); expect(hook.result.current.state.kind).toBe('error');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(hook.result.current.state.kind).toBe('unregistered');
  hook.rerender({ readable: false }); expect(hook.result.current.state.kind).toBe('offline');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); expect(sendCommand).toHaveBeenCalledTimes(2);
});
it('keeps the document key on unchanged polls, remounts on manual refresh, and pauses while hidden', async () => {
  const { createHash } = await import('node:crypto');
  const html = '<p>hello</p>'; const digest = createHash('sha256').update(html).digest(); const revision = digest.toString('hex');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from(digest).buffer } });
  const sendCommand = vi.fn(async (command: Command) => ({ requestId: 'x', success: true, data: command.type === 'session_preview_chunk'
    ? { state: 'chunk', previewId: id, fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true }
    : { state: 'knownRevision' in command.payload ? 'unchanged' : 'ready', previewId: id, fileId, revision, totalBytes: html.length } }));
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand }));
  await act(async () => {});
  expect(hook.result.current.state.kind).toBe('ready');
  if (hook.result.current.state.kind !== 'ready') throw new Error('expected ready');
  const key = hook.result.current.state.key;
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', key });
  await act(async () => { hook.result.current.refresh(); });
  expect(hook.result.current.state.kind).toBe('ready');
  if (hook.result.current.state.kind !== 'ready') throw new Error('expected ready');
  expect(hook.result.current.state.key).not.toBe(key);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  const count = sendCommand.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(sendCommand).toHaveBeenCalledTimes(count);
});
it.each([true, false])('loads a gzip-capable bridge preview with browser decompression support %s', async supportsGzip => {
  vi.useRealTimers();
  vi.stubGlobal('crypto', webcrypto);
  if (!supportsGzip) vi.stubGlobal('DecompressionStream', undefined);
  const html = '<p>☕</p>'.repeat(600);
  const source = Buffer.from(html);
  const gzip = gzipSync(source);
  const revision = createHash('sha256').update(source).digest('hex');
  const base = { previewId: id, fileId, revision };
  const sendCommand = vi.fn(async (cmd: Command) => {
    if (cmd.type === 'session_preview_status') {
      return { requestId: 's', success: true, data: { ...base, state: 'ready', totalBytes: source.length, gzipBytes: gzip.length } };
    }
    const encoding = (cmd.payload as Record<string, unknown>).encoding;
    const bytes = encoding === 'gzip' ? gzip : source;
    return { requestId: 'c', success: true, data: { ...base, state: 'chunk', encoding, totalBytes: bytes.length, offset: 0, dataBase64: bytes.toString('base64'), done: true } };
  });
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand }));
  await waitFor(() => expect(hook.result.current.state).toMatchObject({ kind: 'ready', html, revision }));
  const chunk = sendCommand.mock.calls.find(([cmd]) => cmd.type === 'session_preview_chunk')![0];
  expect((chunk.payload as Record<string, unknown>).encoding).toBe(supportsGzip ? 'gzip' : undefined);
});

it('keeps automatic status checks quiet but shows actual updates and manual refresh', async () => {
  const { createHash } = await import('node:crypto');
  const first = '<p>one</p>'; const second = '<p>two</p>';
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const firstRevision = hash(first); const secondRevision = hash(second);
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async (_algorithm: string, bytes: Uint8Array) => Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer } });
  const pendingStatuses: Array<(response: CommandResponse) => void> = [];
  let resolveChunk: ((response: CommandResponse) => void) | undefined;
  const reply = (data: unknown): CommandResponse => ({ requestId: 'x', success: true, data });
  const status = (state: 'ready' | 'unchanged', revision: string, text: string) => reply({ state, previewId: id, fileId, revision, totalBytes: text.length });
  const chunk = (revision: string, text: string) => reply({ state: 'chunk', previewId: id, fileId, revision, totalBytes: text.length, offset: 0, dataBase64: btoa(text), done: true });
  let statuses = 0;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_status') {
      if (++statuses === 1) return Promise.resolve(status('ready', firstRevision, first));
      return new Promise(resolve => { pendingStatuses.push(resolve); });
    }
    if ('revision' in command.payload && command.payload.revision === firstRevision) return Promise.resolve(chunk(firstRevision, first));
    return new Promise(resolve => { resolveChunk = resolve; });
  });
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand }));
  await act(async () => {});
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: first, updating: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: first, updating: false });
  await act(async () => { pendingStatuses.shift()!(status('unchanged', firstRevision, first)); });
  act(() => hook.result.current.refresh());
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: first, updating: true });
  await act(async () => { pendingStatuses.shift()!(status('unchanged', firstRevision, first)); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: first, updating: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { pendingStatuses.shift()!(status('ready', secondRevision, second)); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: first, updating: true });
  await act(async () => { resolveChunk!(chunk(secondRevision, second)); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: second, updating: false });
});

function stablePreviewHarness() {
  const html = '<p>unchanged</p>'; const revision = '9'.repeat(64);
  const digest = Uint8Array.from({ length: 32 }, () => 0x99).buffer;
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => digest } });
  const pending: Array<(reply: CommandResponse) => void> = [];
  let firstStatus = true;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_chunk') return Promise.resolve({ requestId: 'chunk', success: true, data: { state: 'chunk', previewId: id, fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true } });
    if (firstStatus) { firstStatus = false; return Promise.resolve({ requestId: 'status', success: true, data: { state: 'ready', previewId: id, fileId, revision, totalBytes: html.length } }); }
    return new Promise(resolve => pending.push(resolve));
  });
  return { html, revision, sendCommand, pending };
}
function authorityFixture() {
  const endpoint = { version: 1, id: 'bridge-key', ownerId: 'owner', kind: 'bridge', publicKey: 'key' };
  const pin = { bridgeId: 'bridge', endpoint, permissions: ['read', 'control'] };
  const listeners = new Set<() => void>();
  const accountListeners = new Set<() => void>();
  let allowed = true; let status = 'ready';
  const runtime = { identity: { endpoint: { ...endpoint, id: 'browser-key', kind: 'browser' } },
    bridge: () => pin, state: () => ({ status, endpoint: pin.endpoint }),
    assertCanSend: () => { if (!allowed) throw new Error('revoked'); },
    onChange: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } };
  const subscribeAuthority = (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener); };
  const notify = () => listeners.forEach(listener => listener());
  const account = (next: boolean) => { allowed = next; accountListeners.forEach(listener => listener()); };
  return { client: { securityRuntime: runtime } as unknown as MessageClient, pin, notify, account, subscribeAuthority, setStatus: (value: string) => { status = value; notify(); }, expire: () => { allowed = false; } };
}
it('keeps a verified frame visible across a benign selected or unrelated security notification', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(({ generation }) => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: generation, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }), { initialProps: { generation: 1 } });
  await act(async () => {});
  const state = hook.result.current.state; if (state.kind !== 'ready') throw new Error('expected ready');
  act(() => auth.notify()); hook.rerender({ generation: 2 });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: state.key });
});
it('keeps authorized content while request transport is offline and resumes with knownRevision', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(({ readable }) => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }), { initialProps: { readable: true } });
  await act(async () => {}); const old = hook.result.current.state; if (old.kind !== 'ready') throw new Error('expected ready');
  act(() => auth.setStatus('offline')); hook.rerender({ readable: false });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: old.key });
  const calls = h.sendCommand.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(h.sendCommand).toHaveBeenCalledTimes(calls);
  act(() => auth.setStatus('connecting'));
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: old.key });
  act(() => auth.setStatus('ready')); hook.rerender({ readable: true });
  expect(h.sendCommand.mock.calls.at(-1)?.[0].payload).toMatchObject({ knownRevision: h.revision });
});
it('expires authorized content on the existing authority check timer while offline and hidden', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(({ readable, visible }) => useSessionPreview({ client: auth.client, userId: 'user', target, visible, readable, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }), { initialProps: { readable: true, visible: true } });
  await act(async () => {}); act(() => auth.setStatus('offline')); hook.rerender({ readable: false, visible: false });
  expect(hook.result.current.state.kind).toBe('ready'); auth.expire();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(hook.result.current.state.kind).not.toBe('ready');
});
it('latches account authority loss and recovery in one batch and ignores an old reply', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {});
  const state = hook.result.current.state; if (state.kind !== 'ready') throw new Error('expected ready');
  act(() => auth.notify());
  const stale = h.pending.shift()!;
  act(() => { auth.account(false); auth.account(true); });
  expect(hook.result.current.state.kind).toBe('loading');
  await act(async () => { stale({ requestId: 'old', success: true, data: { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state.kind).toBe('loading');
  expect(h.sendCommand.mock.calls.at(-1)?.[0].payload).not.toHaveProperty('knownRevision');
  await act(async () => { h.pending.shift()!({ requestId: 'new', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state.kind).toBe('ready');
  if (hook.result.current.state.kind !== 'ready') throw new Error('expected ready');
  expect(hook.result.current.state.key).not.toBe(state.key);
});
it('clears cached content when selected bridge permissions change', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }));
  await act(async () => {}); expect(hook.result.current.state.kind).toBe('ready');
  act(() => { auth.pin.permissions.splice(0, 1); auth.notify(); });
  expect(hook.result.current.state.kind).toBe('offline');
});
it('preserves the verified frame when the page is hidden and visible again', async () => {
  const h = stablePreviewHarness();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }));
  await act(async () => {});
  const state = hook.result.current.state; if (state.kind !== 'ready') throw new Error('expected ready');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: state.key });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: state.key });
  expect(h.sendCommand.mock.calls.at(-1)?.[0].payload).toMatchObject({ knownRevision: h.revision });
});
it('preserves the verified frame when the preview panel is temporarily hidden', async () => {
  const h = stablePreviewHarness();
  const hook = renderHook(({ visible }) => useSessionPreview({ client, userId: 'user', target, visible, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }), { initialProps: { visible: true } });
  await act(async () => {});
  const state = hook.result.current.state; if (state.kind !== 'ready') throw new Error('expected ready');
  hook.rerender({ visible: false });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: state.key });
  hook.rerender({ visible: true });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: state.key });
  expect(h.sendCommand.mock.calls.at(-1)?.[0].payload).toMatchObject({ knownRevision: h.revision });
});
it('identical pinned bridges still notify the runtime while the bridge stays ready', async () => {
  const { webcrypto } = await import('node:crypto');
  vi.stubGlobal('crypto', webcrypto);
  const { generateEndpoint, open, seal } = await import('@security/crypto');
  const { SecureEndpointRuntime } = await import('@/lib/secure-endpoint-runtime');
  const ownerId = '00000000-0000-4000-8000-000000000001';
  const browser = await generateEndpoint(ownerId, 'browser');
  const bridge = await generateEndpoint(ownerId, 'bridge');
  const pin = { bridgeId: 'bridge', endpoint: bridge.endpoint, permissions: ['read', 'control', 'admin'] as const };
  const pins = [{ ...pin, permissions: [...pin.permissions] }];
  const runtime = new SecureEndpointRuntime(browser, pins);
  const channel = 'commands:rpc#user';
  await runtime.handshake('bridge', channel, async envelope => {
    if (envelope.type !== 'ftown_encrypted') throw new Error('expected envelope');
    const hello = JSON.parse(new TextDecoder().decode(await open(bridge, browser.endpoint, envelope, { ownerId, bridgeId: 'bridge', channel, recipientId: bridge.endpoint.id, purpose: 'hello' })));
    const now = Date.now();
    const welcome = await seal(bridge, browser.endpoint, { type: 'ftown_encrypted', version: 1, senderId: bridge.endpoint.id, recipientId: browser.endpoint.id, ownerId, bridgeId: 'bridge', channel, purpose: 'welcome', messageId: crypto.randomUUID(), createdAt: now, expiresAt: now + 120000, receiverEpoch: null }, new TextEncoder().encode(JSON.stringify({ type: 'welcome', challenge: hello.challenge, receiverEpoch: 'epoch' })));
    await runtime.receive(welcome, channel);
  });
  expect(runtime.state('bridge').status).toBe('ready');
  const listener = vi.fn(); runtime.onChange(listener);
  runtime.replacePins(pins.map(value => ({ ...value, permissions: [...value.permissions] })));
  expect(runtime.state('bridge').status).toBe('ready');
  expect(listener).toHaveBeenCalledTimes(1);
  runtime.dispose(); vi.unstubAllGlobals();
});
it('rejects a digest completion started before account authority was revoked', async () => {
  const auth = authorityFixture(); const html = '<p>secret</p>'; const revision = '9'.repeat(64);
  let finishDigest!: (value: ArrayBuffer) => void;
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: () => new Promise<ArrayBuffer>(resolve => { finishDigest = resolve; }) } });
  const pending: Array<(value: CommandResponse) => void> = []; let first = true;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_chunk') return Promise.resolve({ requestId: 'c', success: true, data: { state: 'chunk', previewId: id, fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true } });
    if (first) { first = false; return Promise.resolve({ requestId: 's', success: true, data: { state: 'ready', previewId: id, fileId, revision, totalBytes: html.length } }); }
    return new Promise(resolve => pending.push(resolve));
  });
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); expect(finishDigest).toBeTypeOf('function');
  act(() => { auth.account(false); auth.account(true); });
  await act(async () => { finishDigest(Uint8Array.from({ length: 32 }, () => 0x99).buffer); });
  expect(hook.result.current.state.kind).toBe('loading');
  expect(pending).toHaveLength(1);
});
it('ignores a rejected request from a prior security generation', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  let rejectOld!: (error: Error) => void; let call = 0;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_status' && ++call === 2) return new Promise((_, reject) => { rejectOld = reject; });
    return h.sendCommand(command);
  });
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); act(() => auth.notify());
  act(() => auth.notify());
  await act(async () => { rejectOld(new Error('late')); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html });
});
it('latches a selected bridge key change and restoration in one batch', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }));
  await act(async () => {});
  const old = hook.result.current.state; if (old.kind !== 'ready') throw new Error('expected ready');
  act(() => { auth.pin.endpoint.publicKey = 'replacement'; auth.notify(); auth.pin.endpoint.publicKey = 'key'; auth.notify(); });
  expect(hook.result.current.state.kind).toBe('loading');
  expect(h.sendCommand.mock.calls.at(-1)?.[0].payload).not.toHaveProperty('knownRevision');
  await act(async () => { h.pending.shift()!({ requestId: 'new', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  const next = hook.result.current.state; if (next.kind !== 'ready') throw new Error('expected ready');
  expect(next.key).not.toBe(old.key);
});
it.each(['bridge_offline', 'epoch_changed', 'no_data_connection', 'permission_denied', 'unknown'])('only retains cached content for the typed response code %s', async code => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); const old = hook.result.current.state; if (old.kind !== 'ready') throw new Error('expected ready');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { h.pending.shift()!({ requestId: 'failure', success: false, data: { code } }); });
  if (!['permission_denied', 'unknown'].includes(code)) expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: old.key });
  else expect(hook.result.current.state.kind).toBe('error');
});
it.each(['bridge_offline', 'epoch_changed', 'unsent', 'outcome_unknown', 'permission_denied', 'unknown'])('only retains cached content for the typed thrown error %s', async code => {
  const h = stablePreviewHarness(); const auth = authorityFixture(); let statusCalls = 0;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_status' && ++statusCalls === 2) return Promise.reject(Object.assign(new Error('failure'), { code }));
    return h.sendCommand(command);
  });
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); const old = hook.result.current.state; if (old.kind !== 'ready') throw new Error('expected ready');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  if (!['permission_denied', 'unknown'].includes(code)) expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: old.key });
  else expect(hook.result.current.state.kind).toBe('error');
});
it('keeps authorized cached content when the browser goes offline during a preview poll', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture(); let statusCalls = 0;
  const sendCommand = vi.fn((command: Command) => {
    if (command.type === 'session_preview_status' && ++statusCalls === 2) return Promise.reject(new Error('network disconnected'));
    return h.sendCommand(command);
  });
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); const old = hook.result.current.state; if (old.kind !== 'ready') throw new Error('expected ready');
  const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
  Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => false });
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: old.key });
  } finally {
    if (descriptor) Object.defineProperty(Navigator.prototype, 'onLine', descriptor);
    else delete (Navigator.prototype as { onLine?: boolean }).onLine;
    hook.unmount();
  }
});
it('latches authority loss and recovery while the preview is offline and hidden', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(({ readable, visible }) => useSessionPreview({ client: auth.client, userId: 'user', target, visible, readable, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }), { initialProps: { readable: true, visible: true } });
  await act(async () => {}); const old = hook.result.current.state; if (old.kind !== 'ready') throw new Error('expected ready');
  act(() => auth.setStatus('offline')); hook.rerender({ readable: false, visible: false });
  expect(hook.result.current.state.kind).toBe('ready');
  act(() => { auth.account(false); auth.account(true); });
  expect(hook.result.current.state.kind).toBe('offline');
  act(() => auth.setStatus('ready')); hook.rerender({ readable: true, visible: true });
  expect(h.sendCommand.mock.calls.at(-1)?.[0].payload).not.toHaveProperty('knownRevision');
  await act(async () => { h.pending.shift()!({ requestId: 'new', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  const next = hook.result.current.state; if (next.kind !== 'ready') throw new Error('expected ready');
  expect(next.key).not.toBe(old.key);
});
it('rechecks current account authority before accepting a result even before the next timer', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); expect(hook.result.current.state.kind).toBe('ready');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  auth.expire();
  await act(async () => { h.pending.shift()!({ requestId: 'late', success: true, data: { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state.kind).toBe('offline');
});
it('preserves a manual refresh across a benign authority notification and applies it once after validation', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {});
  const initial = hook.result.current.state; if (initial.kind !== 'ready') throw new Error('expected ready');
  act(() => hook.result.current.refresh());
  expect(h.pending).toHaveLength(1);
  act(() => auth.notify());
  expect(h.pending).toHaveLength(2);
  const unchanged = { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length };
  await act(async () => { h.pending.shift()!({ requestId: 'stale', success: true, data: unchanged }); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: initial.key });
  await act(async () => { h.pending.shift()!({ requestId: 'current', success: true, data: unchanged }); });
  const refreshed = hook.result.current.state; if (refreshed.kind !== 'ready') throw new Error('expected ready');
  expect(refreshed.key).not.toBe(initial.key);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { h.pending.shift()!({ requestId: 'ordinary', success: true, data: unchanged }); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: refreshed.key });
});
it('keeps a newer manual refresh requested while the previous one is pending', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); const initial = hook.result.current.state; if (initial.kind !== 'ready') throw new Error('expected ready');
  act(() => hook.result.current.refresh()); act(() => hook.result.current.refresh());
  const unchanged = { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length };
  await act(async () => { h.pending.shift()!({ requestId: 'first', success: true, data: unchanged }); });
  const first = hook.result.current.state; if (first.kind !== 'ready') throw new Error('expected ready');
  expect(first.key).not.toBe(initial.key); expect(h.pending).toHaveLength(1);
  await act(async () => { h.pending.shift()!({ requestId: 'second', success: true, data: unchanged }); });
  const second = hook.result.current.state; if (second.kind !== 'ready') throw new Error('expected ready');
  expect(second.key).not.toBe(first.key);
});
it('cancels a pending manual refresh on batched authority loss and recovery', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {});
  act(() => hook.result.current.refresh());
  const stale = h.pending.shift()!;
  act(() => { auth.account(false); auth.account(true); });
  await act(async () => { stale({ requestId: 'old', success: true, data: { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state.kind).toBe('loading');
  await act(async () => { h.pending.shift()!({ requestId: 'new', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state.kind).toBe('ready');
  expect(h.pending).toHaveLength(0);
});
it('does not consume a newer refresh when the previous request fails', async () => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {}); act(() => hook.result.current.refresh()); act(() => hook.result.current.refresh());
  await act(async () => { h.pending.shift()!({ requestId: 'failed', success: false, data: { code: 'unknown' } }); });
  expect(hook.result.current.state.kind).toBe('loading');
  expect(h.pending).toHaveLength(1);
  await act(async () => { h.pending.shift()!({ requestId: 'retry', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state.kind).toBe('ready'); expect(h.pending).toHaveLength(0);
});

it.each([false, true])('manual refresh survives an unchanged authority notification: %s', async (notify) => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(() => useSessionPreview({ client: auth.client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }));
  await act(async () => {});
  const initial = hook.result.current.state;
  if (initial.kind !== 'ready') throw new Error('expected ready');
  const unchanged = { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length };
  act(() => hook.result.current.refresh());
  expect(h.pending).toHaveLength(1);
  const old = h.pending.shift()!;
  if (notify) {
    act(() => auth.notify());
    expect(h.pending).toHaveLength(1);
    await act(async () => { old({ requestId: 'old', success: true, data: unchanged }); });
    expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: initial.key });
    const current = h.pending.shift()!;
    await act(async () => { current({ requestId: 'current', success: true, data: unchanged }); });
  } else {
    await act(async () => { old({ requestId: 'manual', success: true, data: unchanged }); });
  }
  const result = hook.result.current.state;
  expect(result).toMatchObject({ kind: 'ready', html: h.html });
  if (result.kind !== 'ready') throw new Error('expected ready after refresh');
  expect(result.key).not.toBe(initial.key);
});

it('coalesces refresh clicks during an active request into one follow-up', async () => {
  const h = stablePreviewHarness();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }));
  await act(async () => {});
  const initial = hook.result.current.state; if (initial.kind !== 'ready') throw new Error('expected ready');
  const unchanged = { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length };
  act(() => { hook.result.current.refresh(); hook.result.current.refresh(); hook.result.current.refresh(); });
  expect(h.pending).toHaveLength(1);
  await act(async () => { h.pending.shift()!({ requestId: 'first', success: true, data: unchanged }); });
  expect(h.pending).toHaveLength(1);
  const middle = hook.result.current.state; if (middle.kind !== 'ready') throw new Error('expected ready');
  expect(middle.key).not.toBe(initial.key);
  await act(async () => { h.pending.shift()!({ requestId: 'follow-up', success: true, data: unchanged }); });
  const final = hook.result.current.state; if (final.kind !== 'ready') throw new Error('expected ready');
  expect(final.key).not.toBe(middle.key); expect(h.pending).toHaveLength(0);
  expect(h.sendCommand).toHaveBeenCalledTimes(4);
});

it('does not immediately retry a failed manual request', async () => {
  const h = stablePreviewHarness();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }));
  await act(async () => {}); act(() => hook.result.current.refresh());
  await act(async () => { h.pending.shift()!({ requestId: 'failed', success: false }); });
  expect(hook.result.current.state.kind).toBe('error'); expect(h.sendCommand).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(999); });
  expect(h.sendCommand).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(h.sendCommand).toHaveBeenCalledTimes(4);
});

it('retains manual intent after a stale revision but waits for the normal cadence', async () => {
  const h = stablePreviewHarness(); let chunkCount = 0;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_chunk' && ++chunkCount === 2) return Promise.resolve({ requestId: 'stale', success: true, data: { state: 'stale_revision' } });
    return h.sendCommand(command);
  });
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand }));
  await act(async () => {}); const initial = hook.result.current.state; if (initial.kind !== 'ready') throw new Error('expected ready');
  act(() => hook.result.current.refresh());
  await act(async () => { h.pending.shift()!({ requestId: 'changed', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: initial.key });
  expect(sendCommand).toHaveBeenCalledTimes(4);
  await act(async () => { await vi.advanceTimersByTimeAsync(999); }); expect(sendCommand).toHaveBeenCalledTimes(4);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(sendCommand).toHaveBeenCalledTimes(5);
  await act(async () => { h.pending.shift()!({ requestId: 'current', success: true, data: { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  const final = hook.result.current.state; if (final.kind !== 'ready') throw new Error('expected ready');
  expect(final.key).not.toBe(initial.key);
});

it.each(['authority', 'target'] as const)('clears pending manual intent on real %s change', async (change) => {
  const h = stablePreviewHarness(); const auth = authorityFixture();
  const hook = renderHook(({ selected }) => useSessionPreview({ client: auth.client, userId: 'user', target: selected, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand, subscribeAuthority: auth.subscribeAuthority }), { initialProps: { selected: target } });
  await act(async () => {}); act(() => hook.result.current.refresh());
  const old = h.pending.shift()!;
  if (change === 'authority') act(() => { auth.account(false); auth.account(true); });
  else hook.rerender({ selected: { ...target, sessionId: 'two' } });
  await act(async () => { old({ requestId: 'old', success: true, data: { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  await act(async () => { h.pending.shift()!({ requestId: 'new', success: true, data: { state: 'ready', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  const current = hook.result.current.state; if (current.kind !== 'ready') throw new Error('expected ready');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { h.pending.shift()!({ requestId: 'poll', success: true, data: { state: 'unchanged', previewId: id, fileId, revision: h.revision, totalBytes: h.html.length } }); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: h.html, key: current.key });
});

it('threads fileId into status and chunk requests and returns file metadata', async () => {
  const h = stablePreviewHarness();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 1, sendCommand: h.sendCommand }));
  await act(async () => {});
  const state = hook.result.current.state; if (state.kind !== 'ready') throw new Error('expected ready');
  expect(state.file).toEqual(fileA);
  const statusCall = h.sendCommand.mock.calls.find(call => call[0].type === 'session_preview_status')!;
  const chunkCall = h.sendCommand.mock.calls.find(call => call[0].type === 'session_preview_chunk')!;
  expect(statusCall[0].payload).toMatchObject({ bridgeId: 'bridge', sessionId: 'one', previewId: id, fileId });
  expect(chunkCall[0].payload).toMatchObject({ previewId: id, fileId, revision: h.revision, offset: 0 });
});

it('shows loading when switching files and never the previous file content', async () => {
  const first = '<p>first</p>'; const second = '# Notes';
  const revisionA = 'a'.repeat(64); const revisionB = 'b'.repeat(64);
  const digest = async (_algorithm: string, bytes: Uint8Array) => {
    const text = new TextDecoder().decode(bytes);
    const byte = text === first ? 0xaa : 0xbb;
    return Uint8Array.from({ length: 32 }, () => byte).buffer;
  };
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest } });
  const pending: Array<{ fileId: string; resolve: (reply: CommandResponse) => void }> = [];
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const requested = typeof payload.fileId === 'string' ? payload.fileId : '';
    if (command.type === 'session_preview_chunk') {
      const text = requested === fileId ? first : second;
      const revision = requested === fileId ? revisionA : revisionB;
      return Promise.resolve({ requestId: 'chunk', success: true, data: { state: 'chunk', previewId: id, fileId: requested, revision, totalBytes: text.length, offset: 0, dataBase64: btoa(text), done: true } });
    }
    return new Promise(resolve => pending.push({ fileId: requested, resolve }));
  });
  const reply = (entry: { fileId: string; resolve: (reply: CommandResponse) => void }) => act(async () => {
    const text = entry.fileId === fileId ? first : second;
    const revision = entry.fileId === fileId ? revisionA : revisionB;
    entry.resolve({ requestId: 'status', success: true, data: { state: 'ready', previewId: id, fileId: entry.fileId, revision, totalBytes: text.length } });
  });
  const hook = renderHook(({ selected }) => useSessionPreview({ client, userId: 'user', target: selected, visible: true, readable: true, securityGeneration: 1, sendCommand }), { initialProps: { selected: target } });
  await reply(pending.shift()!);
  const loaded = hook.result.current.state; if (loaded.kind !== 'ready') throw new Error('expected ready');
  expect(loaded).toMatchObject({ html: first, file: fileA });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  const staleA = pending.shift()!;
  hook.rerender({ selected: { ...target, file: fileB } });
  expect(hook.result.current.state.kind).toBe('loading');
  expect(hook.result.current.state).not.toMatchObject({ html: first });
  const entryB = pending.shift()!;
  expect(entryB.fileId).toBe(otherFileId);
  expect(sendCommand.mock.calls.at(-1)?.[0].payload).toMatchObject({ previewId: id, fileId: otherFileId });
  await reply(staleA);
  expect(hook.result.current.state.kind).toBe('loading');
  await reply(entryB);
  const switched = hook.result.current.state; if (switched.kind !== 'ready') throw new Error('expected ready');
  expect(switched).toMatchObject({ html: second, file: fileB });
  expect(switched.key).not.toBe(loaded.key);
});

it('mounts the switched file exactly once for unchanged bytes across the real poll sequence (P3)', async () => {
  const first = '<p>first</p>'; const second = '# Notes';
  const revisionA = 'a'.repeat(64); const revisionB = 'b'.repeat(64);
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async (_algorithm: string, bytes: Uint8Array) => {
    const text = new TextDecoder().decode(bytes);
    const byte = text === first ? 0xaa : 0xbb;
    return Uint8Array.from({ length: 32 }, () => byte).buffer;
  } } });
  // Bridge-faithful mock: 'ready' without a matching knownRevision, 'unchanged' when it matches.
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const requested = typeof payload.fileId === 'string' ? payload.fileId : '';
    const text = requested === fileId ? first : second;
    const revision = requested === fileId ? revisionA : revisionB;
    if (command.type === 'session_preview_chunk') {
      return Promise.resolve({ requestId: 'chunk', success: true, data: { state: 'chunk', previewId: id, fileId: requested, revision, totalBytes: text.length, offset: 0, dataBase64: btoa(text), done: true } });
    }
    if ('knownRevision' in payload && payload.knownRevision === revision) {
      return Promise.resolve({ requestId: 'status', success: true, data: { state: 'unchanged', previewId: id, fileId: requested, revision, totalBytes: text.length } });
    }
    return Promise.resolve({ requestId: 'status', success: true, data: { state: 'ready', previewId: id, fileId: requested, revision, totalBytes: text.length } });
  });
  const targetB = { ...target, file: fileB };
  const stateLog: Array<{ kind: string; key: string | null; hardEpoch: number }> = [];
  const displayLog: Array<string | null> = [];
  const hook = renderHook(({ selected }) => {
    const preview = useSessionPreview({ client, userId: 'user', target: selected, visible: true, readable: true, securityGeneration: 1, sendCommand });
    const owner = previewScrollOwnerKey({ userId: 'user', bridgeId: 'bridge', sessionId: 'one', previewId: id, fileId: selected.file.id });
    const scroll = usePreviewScroll(preview.state.kind === 'ready' ? preview.state : null, owner, preview.getHardEpoch, () => {});
    stateLog.push({ kind: preview.state.kind, key: preview.state.kind === 'ready' ? preview.state.key : null, hardEpoch: preview.getHardEpoch() });
    displayLog.push(scroll.display?.key ?? null);
    return { preview, scroll };
  }, { initialProps: { selected: target } });
  // Initial file A loads through ready + chunk.
  await act(async () => {});
  expect(hook.result.current.preview.state.kind).toBe('ready');
  // Steady-state polls return 'unchanged' and must not change the key (only manual refresh bumps nonce).
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  const keyA = hook.result.current.preview.state.kind === 'ready' ? hook.result.current.preview.state.key : '';
  expect(keyA).toBeTruthy();
  expect(new Set(stateLog.filter(entry => entry.key).map(entry => entry.key)).size).toBe(1);
  // Switch to file B: identity change, loading gap, then ready + chunk.
  const beforeSwitch = stateLog.length;
  hook.rerender({ selected: targetB });
  expect(hook.result.current.preview.state.kind).toBe('loading');
  await act(async () => {});
  expect(hook.result.current.preview.state.kind).toBe('ready');
  const keyB = hook.result.current.preview.state.kind === 'ready' ? hook.result.current.preview.state.key : '';
  expect(keyB).toBeTruthy(); expect(keyB).not.toBe(keyA);
  // Several later 'unchanged' polls until stable.
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  const final = hook.result.current.preview.state; if (final.kind !== 'ready') throw new Error('expected ready');
  expect(final.key).toBe(keyB);
  const switchIndex = beforeSwitch;
  expect(stateLog.slice(switchIndex).some(entry => entry.kind === 'loading')).toBe(true);
  const stateKeysB = stateLog.slice(switchIndex).map(entry => entry.key).filter((key): key is string => key !== null);
  const displayKeysB = displayLog.slice(switchIndex).filter((key): key is string => key !== null);
  expect(new Set(stateKeysB).size).toBe(1);
  expect(new Set(displayKeysB).size).toBe(1);
  expect(new Set(displayKeysB)).toEqual(new Set([keyB]));
  // No hardEpoch bump after the switch load (bumps at useSessionPreview.ts:99/130/159/175/198 would surface here).
  const hardAfter = stateLog.slice(switchIndex).map(entry => entry.hardEpoch);
  expect(new Set(hardAfter).size).toBe(1);
});

it('treats the old bridge preview shape as no preview and never fetches', async () => {
  const sendCommand = vi.fn(async () => ({ requestId: 'x', success: true, data: { state: 'unregistered' } }));
  const oldTarget = { bridgeId: 'bridge', sessionId: 'one', preview: { id, fileName: 'demo.html' }, file: fileA } as unknown as typeof target;
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target: oldTarget, visible: true, readable: true, securityGeneration: 1, sendCommand }));
  await act(async () => {});
  expect(hook.result.current.state.kind).toBe('unregistered');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(sendCommand).not.toHaveBeenCalled();
});

/** A bridge that can hold status requests: the first answer is immediate, later ones stay pending until the test settles them. */
async function waitingBridge(waitable = true) {
  const { createHash } = await import('node:crypto');
  const page = (html: string) => { const digest = createHash('sha256').update(html).digest(); return { html, digest, revision: digest.toString('hex') }; };
  let current = page('<p>one</p>');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from(current.digest).buffer } });
  const statuses: Array<{ payload: Record<string, unknown>; answer: (state: 'ready' | 'unchanged') => void }> = [];
  const answerFor = (state: 'ready' | 'unchanged'): CommandResponse => ({ requestId: 'x', success: true,
    data: { state, previewId: id, fileId, revision: current.revision, totalBytes: current.html.length, ...(waitable ? { wait: true } : {}) } });
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_chunk') return Promise.resolve({ requestId: 'x', success: true,
      data: { state: 'chunk', previewId: id, fileId, revision: current.revision, totalBytes: current.html.length, offset: 0, dataBase64: btoa(current.html), done: true } });
    const payload = command.payload as Record<string, unknown>;
    if (!('waitMs' in payload)) { statuses.push({ payload, answer: () => {} }); return Promise.resolve(answerFor('knownRevision' in payload ? 'unchanged' : 'ready')); }
    return new Promise(resolve => { statuses.push({ payload, answer: state => resolve(answerFor(state)) }); });
  });
  return { sendCommand, statuses, publish: (html: string) => { current = page(html); } };
}

it('holds one status request open instead of asking every second, and shows a change as soon as the bridge answers', async () => {
  const bridge = await waitingBridge();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand: bridge.sendCommand }));
  await act(async () => {});
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: '<p>one</p>' });
  // The first request cannot wait: there is nothing to compare against yet.
  expect(bridge.statuses).toHaveLength(1);
  expect(bridge.statuses[0].payload).not.toHaveProperty('waitMs');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(bridge.statuses).toHaveLength(2);
  expect(bridge.statuses[1].payload).toMatchObject({ waitMs: 20_000 });
  expect(bridge.statuses[1].payload).toHaveProperty('knownRevision');
  // Thirty seconds of an idle preview: still that one request.
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(bridge.statuses).toHaveLength(2);
  bridge.publish('<p>two</p>');
  await act(async () => { bridge.statuses[1].answer('ready'); });
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', html: '<p>two</p>' });
  // The next request follows after the usual pause and waits again.
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(bridge.statuses).toHaveLength(3);
  expect(bridge.statuses[2].payload).toMatchObject({ waitMs: 20_000 });
  // A wait that ends unchanged is followed by another, never by a burst.
  await act(async () => { bridge.statuses[2].answer('unchanged'); });
  expect(bridge.statuses).toHaveLength(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(bridge.statuses).toHaveLength(4);
});

it('never asks an older bridge to wait', async () => {
  const bridge = await waitingBridge(false);
  renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand: bridge.sendCommand }));
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(bridge.statuses.length).toBeGreaterThanOrEqual(4);
  for (const status of bridge.statuses) expect(status.payload).not.toHaveProperty('waitMs');
});

it('runs a manual refresh at once while a status request is held open', async () => {
  const bridge = await waitingBridge();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand: bridge.sendCommand }));
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(bridge.statuses).toHaveLength(2);
  if (hook.result.current.state.kind !== 'ready') throw new Error('expected ready');
  const key = hook.result.current.state.key;
  await act(async () => { hook.result.current.refresh(); });
  // The refresh did not wait for the held request, and asked for an immediate answer.
  expect(bridge.statuses).toHaveLength(3);
  expect(bridge.statuses[2].payload).not.toHaveProperty('waitMs');
  if (hook.result.current.state.kind !== 'ready') throw new Error('expected ready');
  expect(hook.result.current.state.key).not.toBe(key);
  // The abandoned request answering later changes nothing and starts nothing.
  const shown = hook.result.current.state.key;
  await act(async () => { bridge.statuses[1].answer('unchanged'); });
  expect(bridge.statuses).toHaveLength(3);
  expect(hook.result.current.state).toMatchObject({ kind: 'ready', key: shown });
});

it('stops asking a bridge to wait after a failed request, until the bridge offers it again', async () => {
  const bridge = await waitingBridge();
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand: bridge.sendCommand }));
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(bridge.statuses[1].payload).toHaveProperty('waitMs');
  bridge.sendCommand.mockImplementationOnce(async () => ({ requestId: 'x', success: false, error: 'Invalid preview request', data: { code: 'invalid' } }));
  await act(async () => { bridge.statuses[1].answer('unchanged'); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  // The refused request is followed by a plain one.
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  const plain = bridge.statuses.at(-1)!;
  expect(plain.payload).not.toHaveProperty('waitMs');
  expect(hook.result.current.state.kind).toBe('ready');
  // That answer carried the marker again, so the following request waits.
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(bridge.statuses.at(-1)!.payload).toHaveProperty('waitMs');
});

/** A preview whose file can go away and come back. `kinds` holds what was shown, one entry for each change. */
function missingFileHarness(failure: 'missing' | 'error' = 'missing') {
  const html = '<p>back</p>'; const digest = createHash('sha256').update(html).digest(); const revision = digest.toString('hex');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from(digest).buffer } });
  const file = { present: false }; const kinds: string[] = []; let renders = 0;
  const sendCommand = vi.fn(async (command: Command): Promise<CommandResponse> => {
    // An answer takes a moment, as in a browser: whatever is shown meanwhile is seen.
    await new Promise(resolve => setTimeout(resolve, 20));
    if (!file.present) return failure === 'error' ? { requestId: 'x', success: false } : { requestId: 'x', success: true, data: { state: 'unavailable', previewId: id, fileId, reason: 'missing' } };
    return { requestId: 'x', success: true, data: command.type === 'session_preview_chunk'
      ? { state: 'chunk', previewId: id, fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true }
      : { state: 'knownRevision' in command.payload ? 'unchanged' : 'ready', previewId: id, fileId, revision, totalBytes: html.length } };
  });
  const hook = renderHook(() => {
    const result = useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand });
    renders++; if (kinds.at(-1) !== result.state.kind) kinds.push(result.state.kind);
    return result;
  });
  return { hook, file, kinds, sendCommand, renders: () => renders, 
    // In small steps: one long act() would show only the last of all the changes in it.
    pass: async (ms: number) => { for (let passed = 0; passed < ms; passed += 10) await act(async () => { await vi.advanceTimersByTimeAsync(10); }); } };
}

it.each([['missing', 'unavailable'], ['error', 'error']] as const)('stands still while the file stays away, asks less often, and shows the page when it is back: %s', async (failure, kind) => {
  const h = missingFileHarness(failure);
  await h.pass(20);
  expect(h.kinds).toEqual(['loading', kind]);
  const renders = h.renders();
  await h.pass(60_000);
  expect(h.kinds).toEqual(['loading', kind]);
  expect(h.renders()).toBe(renders);
  // After 1, 2, 4 and 8 seconds, then every ten.
  expect(h.sendCommand.mock.calls.length).toBeGreaterThanOrEqual(7);
  expect(h.sendCommand.mock.calls.length).toBeLessThanOrEqual(10);
  h.file.present = true;
  await h.pass(10_100);
  expect(h.kinds).toEqual(['loading', kind, 'ready']);
  // The usual pace again, and a file that goes away again is asked for quickly at first.
  h.file.present = false; await h.pass(1_100);
  expect(h.kinds.at(-1)).toBe(kind);
  h.file.present = true; await h.pass(1_100);
  expect(h.kinds.at(-1)).toBe('ready');
});

it('shows loading once after Retry, and then stands still again', async () => {
  const h = missingFileHarness();
  await h.pass(30_000);
  act(() => h.hook.result.current.refresh());
  expect(h.hook.result.current.state.kind).toBe('loading');
  await h.pass(60_000);
  expect(h.kinds).toEqual(['loading', 'unavailable', 'loading', 'unavailable']);
});

it('answers Retry at once while a quiet check is still open', async () => {
  const answers: Array<(value: CommandResponse) => void> = [];
  const missing = { requestId: 'x', success: true, data: { state: 'unavailable', previewId: id, fileId, reason: 'missing' } };
  const sendCommand = vi.fn(() => new Promise<CommandResponse>(resolve => { answers.push(resolve); }));
  const hook = renderHook(() => useSessionPreview({ client, userId: 'user', target, visible: true, readable: true, securityGeneration: 0, sendCommand }));
  await act(async () => { answers.shift()!(missing); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(sendCommand).toHaveBeenCalledTimes(2);
  expect(hook.result.current.state.kind).toBe('unavailable');
  act(() => hook.result.current.refresh());
  expect(hook.result.current.state.kind).toBe('loading');
  await act(async () => { answers.shift()!(missing); });
  expect(sendCommand).toHaveBeenCalledTimes(3);
  await act(async () => { answers.shift()!(missing); });
  expect(hook.result.current.state.kind).toBe('unavailable');
});

/** A computer with one file. `current` can be replaced at any time; `wait` as a newer ftown announces it, held requests are answered by `release`. */
function computerWith(text: string, { wait = false, gzipBytes, auth }: { wait?: boolean; gzipBytes?: number; auth?: ReturnType<typeof authorityFixture> } = {}) {
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async (_algorithm: string, bytes: Uint8Array) => Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer } });
  const revisionOf = (value: string) => createHash('sha256').update(value).digest('hex');
  const held: Array<() => void> = [];
  const computer = { current: text, statuses: [] as Record<string, unknown>[], chunks: 0, fail: null as unknown, beforeChunk: null as null | (() => Promise<void> | void), release: () => { for (const go of held.splice(0)) go(); } };
  const sendCommand = vi.fn(async (command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const reply = (data: unknown): CommandResponse => ({ requestId: 'x', success: true, data });
    if (command.type === 'session_preview_status') {
      computer.statuses.push(payload);
      if (payload.waitMs) await new Promise<void>(resolve => { held.push(resolve); });
      if (computer.fail) throw computer.fail;
      const revision = revisionOf(computer.current); const same = payload.knownRevision === revision;
      return reply({ state: same ? 'unchanged' : 'ready', previewId: id, fileId: payload.fileId, revision, totalBytes: computer.current.length, ...(wait && { wait: true }), ...(gzipBytes && !same && { gzipBytes }) });
    }
    computer.chunks++;
    await computer.beforeChunk?.();
    if (computer.fail) throw computer.fail;
    if (payload.revision !== revisionOf(computer.current)) return reply({ state: 'stale_revision' });
    const offset = payload.offset as number; const part = computer.current.slice(offset, offset + 98_304);
    return reply({ state: 'chunk', previewId: id, fileId: payload.fileId, revision: payload.revision, totalBytes: computer.current.length, offset, dataBase64: btoa(part), done: offset + part.length === computer.current.length });
  });
  const hook = renderHook((props: { file: SessionPreviewFile; visible: boolean }) => useSessionPreview({ client: auth?.client ?? client, subscribeAuthority: auth?.subscribeAuthority, userId: 'user', target: { ...target, file: props.file }, visible: props.visible, readable: true, securityGeneration: 0, sendCommand }), { initialProps: { file: fileA, visible: true } });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const load = () => act(async () => { hook.result.current.load(); await vi.advanceTimersByTimeAsync(0); });
  return { computer, hook, pass, load, state: () => hook.result.current.state };
}
const MB = 1024 * 1024;
const large = (letter: string, bytes = 1.2 * MB) => letter.repeat(Math.ceil(bytes));

it('loads a page of 1 MB by itself and asks before a larger one', async () => {
  const small = computerWith(large('a', MB)); await small.pass(0);
  expect(small.state()).toMatchObject({ kind: 'ready' });
  small.hook.unmount();
  const big = computerWith(large('a', MB + 1)); await big.pass(5000);
  expect(big.state()).toEqual({ kind: 'large', bytes: MB + 1 });
  expect(big.computer.chunks).toBe(0);
  await big.load();
  expect(big.state()).toMatchObject({ kind: 'ready', html: big.computer.current, updating: false });
});
it('decides by what travels, not by the size of the page', async () => {
  vi.stubGlobal('DecompressionStream', class {});
  const { computer, state, pass } = computerWith(large('a', 3 * MB), { gzipBytes: 1.5 * MB }); await pass(0);
  expect(state()).toEqual({ kind: 'large', bytes: 1.5 * MB });
  cleanup();
  const less = computerWith(computer.current, { gzipBytes: MB }); await less.pass(0);
  expect(less.computer.chunks).toBe(1);
});
it('keeps the page in view when a large version comes, and asks for each such version', async () => {
  const { computer, state, pass, load } = computerWith('<p>first</p>'); await pass(0);
  computer.current = large('b'); await pass(3000);
  expect(state()).toMatchObject({ kind: 'ready', html: '<p>first</p>', updating: false, newer: computer.current.length });
  await load();
  expect(state()).toMatchObject({ kind: 'ready', html: computer.current }); expect(state()).not.toHaveProperty('newer');
  const loaded = computer.chunks; const second = computer.current;
  computer.current = large('c', 1.3 * MB); await pass(3000);
  expect(state()).toMatchObject({ kind: 'ready', html: second, newer: computer.current.length });
  expect(computer.chunks).toBe(loaded);
});
it('takes the question back when the file is again what is shown, and the next large version asks anew', async () => {
  const { computer, state, pass, load } = computerWith('<p>first</p>'); await pass(0);
  computer.current = large('b'); await pass(1000);
  const loaded = computer.chunks;
  computer.current = '<p>first</p>'; await pass(1000);
  expect(state()).not.toHaveProperty('newer'); expect(computer.chunks).toBe(loaded);
  computer.current = large('b'); await pass(1000);
  // Pressed, but the version is gone before the first piece is asked for.
  computer.current = '<p>first</p>'; await load();
  expect(state()).toMatchObject({ html: '<p>first</p>', updating: false });
  computer.current = large('c'); await pass(1000);
  expect(state()).toMatchObject({ html: '<p>first</p>', newer: computer.current.length });
});
it('a press holds while the file changes on the way and through a lost connection', async () => {
  const { computer, state, pass, load } = computerWith(large('a')); await pass(0);
  computer.beforeChunk = () => { if (computer.chunks === 3) computer.current = large('b'); };
  await load();
  expect(state()).toEqual({ kind: 'loading' });
  computer.beforeChunk = () => { if (computer.chunks === 6) computer.fail = { code: 'no_data_connection' }; };
  await pass(1000);
  computer.fail = null; await pass(3000);
  expect(state()).toMatchObject({ kind: 'ready', html: computer.current });
});
it('asks again for the same file after another one, and not after the panel was hidden', async () => {
  const { computer, hook, state, pass, load } = computerWith(large('a')); await pass(0);
  await load();
  hook.rerender({ file: fileA, visible: false }); hook.rerender({ file: fileA, visible: true }); await pass(0);
  expect(state()).toMatchObject({ kind: 'ready', html: computer.current });
  hook.rerender({ file: fileB, visible: true }); await pass(0);
  hook.rerender({ file: fileA, visible: true }); await pass(0);
  expect(state()).toEqual({ kind: 'large', bytes: computer.current.length });
});
it('a press for one file does not count for the next one', async () => {
  const { computer, hook, state, pass, load } = computerWith(large('a')); await pass(0);
  computer.beforeChunk = () => new Promise<void>(() => {});
  await load();
  expect(computer.chunks).toBe(1);
  hook.rerender({ file: fileB, visible: true }); await pass(0);
  expect(state()).toEqual({ kind: 'large', bytes: computer.current.length });
  expect(computer.chunks).toBe(1);
});
it.each(['said at once', 'found when a piece arrives'])('a press does not outlast a change of the access to the computer, %s', async way => {
  const auth = authorityFixture();
  const { computer, state, pass, load } = computerWith(large('a'), { auth }); await pass(0);
  let arrive = () => {};
  computer.beforeChunk = () => new Promise<void>(resolve => { arrive = resolve; });
  await load();
  expect(computer.chunks).toBe(1);
  if (way === 'said at once') act(() => auth.account(false)); else auth.expire();
  arrive(); await pass(0);
  act(() => auth.account(true)); await pass(3000);
  expect(state()).toEqual({ kind: 'large', bytes: computer.current.length });
  expect(computer.chunks).toBe(1);
});
it('a new version can be put away: the next one asks again, and so does a refresh', async () => {
  const { computer, hook, state, pass, load } = computerWith('<p>first</p>'); await pass(0);
  computer.current = large('b'); await pass(1000);
  act(() => hook.result.current.putAway());
  expect(state()).toMatchObject({ html: '<p>first</p>' }); expect(state()).not.toHaveProperty('newer');
  await pass(3000); expect(state()).not.toHaveProperty('newer');
  await act(async () => { hook.result.current.refresh(); }); await pass(0);
  expect(state()).toMatchObject({ html: '<p>first</p>', newer: computer.current.length });
  act(() => hook.result.current.putAway());
  computer.current = large('c', 1.3 * MB); await pass(1000);
  expect(state()).toMatchObject({ html: '<p>first</p>', newer: computer.current.length });
  await load(); expect(state()).toMatchObject({ html: computer.current });
});
it('a refresh does not load a large page', async () => {
  const { computer, hook, state, pass } = computerWith(large('a')); await pass(0);
  await act(async () => { hook.result.current.refresh(); }); await pass(0);
  expect(state()).toMatchObject({ kind: 'large' }); expect(computer.chunks).toBe(0);
});
it('while it asks, a waiting computer is asked once per wait, and a press does not wait for that answer', async () => {
  const { computer, state, pass, load } = computerWith(large('a'), { wait: true }); await pass(1000);
  expect(computer.statuses.at(-1)).toMatchObject({ waitMs: 20_000, knownRevision: createHash('sha256').update(computer.current).digest('hex') });
  const asked = computer.statuses.length; await pass(10_000);
  expect(computer.statuses).toHaveLength(asked);
  expect(state()).toMatchObject({ kind: 'large' });
  await load();
  expect(state()).toMatchObject({ kind: 'ready', html: computer.current });
});
it('a press during a check of an older computer loads right after it', async () => {
  const { computer, hook, state, pass } = computerWith(large('a')); await pass(0);
  const count = computer.statuses.length;
  await act(async () => { vi.advanceTimersByTime(1000); hook.result.current.load(); });
  expect(state()).not.toMatchObject({ kind: 'large' });
  await pass(0);
  expect(computer.statuses.length).toBeGreaterThan(count);
  expect(state()).toMatchObject({ kind: 'ready', html: computer.current });
});
