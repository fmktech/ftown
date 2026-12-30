// @vitest-environment jsdom
/** The window can show two agents beside each other. A begun message belongs to its agent, whichever half shows it. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BegunReplies } from '@/lib/begun-replies';
import type { MessageClient } from '@/lib/message-client';
import type { Command, CommandResponse, Session } from '@/types';
import { usePreviewConversation } from './usePreviewConversation';
const pin = { permissions: ['read', 'control'], status: 'ready' }, listeners = new Set<() => void>();
const endpoint = (id: string, kind: string) => ({ version: 1, id, ownerId: 'owner', kind, publicKey: id });
const client = { securityRuntime: { identity: { endpoint: endpoint('browser', 'browser') }, bridge: (id: string) => ({ endpoint: endpoint(id, 'bridge'), permissions: pin.permissions }), state: () => ({ status: pin.status }), assertCanSend: () => {}, onChange: (f: () => void) => { listeners.add(f); return () => listeners.delete(f); } } } as unknown as MessageClient;
const one = { id: 'one', bridgeId: 'birch', status: 'running', shellType: 'codex' } as Session, two = { ...one, id: 'two' };
const sent: { sessionId: string; text: string; id: string }[] = [];
let answer: ((sent: { id: string; text: string }) => Promise<void>) | null = null;
const sendCommand = async (command: Command): Promise<CommandResponse> => {
  const p = command.payload as unknown as { sessionId: string; text: string; id: string };
  if (command.type === 'preview_chat_list') return { requestId: 'x', success: true, data: { sessionId: p.sessionId, cursor: 'c', turns: [], hasMore: false } };
  sent.push(p); await answer?.(p); return { requestId: 'x', success: true, data: { sessionId: p.sessionId, turn: { id: p.id, sequence: 1, text: p.text, role: 'user', delivery: 'queued', createdAt: new Date().toISOString() } } };
};
const half = (session: Session, kept: BegunReplies) => renderHook(p => usePreviewConversation({ client, kept, userId: 'u', sessions: [one, two], readable: true, enabled: true, sendCommand, ...p }), { initialProps: { session } });
const soon = () => act(() => vi.advanceTimersByTimeAsync(1100));
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); sent.length = 0; answer = null; pin.status = 'ready'; });
afterEach(() => { cleanup(); vi.useRealTimers(); });
it('moved to the other half, sent there, moved back: the text is not there to send again', async () => {
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept);
  act(() => left.result.current.setDraft('Go on')); await soon();
  left.rerender({ session: two }); const right = half(one, kept);
  expect(right.result.current.draft).toBe('Go on'); await act(async () => { await right.result.current.send(); }); expect(sent).toHaveLength(1);
  right.rerender({ session: two }); left.rerender({ session: one });
  expect(left.result.current.draft).toBe('');
});
it('moved to the other half, typed on there, moved back: the newer text is there', async () => {
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept);
  act(() => left.result.current.setDraft('Go on')); await soon();
  left.rerender({ session: two }); const right = half(one, kept);
  act(() => right.result.current.setDraft('Go on with the footer')); await soon();
  right.rerender({ session: two }); left.rerender({ session: one });
  expect(left.result.current.draft).toBe('Go on with the footer');
});
it('moved at once after typing: the last letters come along', async () => {
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept);
  act(() => left.result.current.setDraft('Go on')); left.rerender({ session: two }); const right = half(one, kept);
  expect(right.result.current.draft).toBe('Go on');
});
it('the computer is unknown for a moment: the kept text is there again and not replaced', async () => {
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept);
  act(() => left.result.current.setDraft('Go on')); await soon();
  pin.status = 'checking'; act(() => listeners.forEach(f => f())); pin.status = 'ready'; act(() => listeners.forEach(f => f())); await soon();
  expect(left.result.current.draft).toBe('Go on');
});
it('the computer is unknown for a moment: both halves have their text again', async () => {
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept), right = half(two, kept);
  act(() => { left.result.current.setDraft('for one'); right.result.current.setDraft('for two'); });
  pin.status = 'checking'; act(() => listeners.forEach(f => f())); expect([left, right].map(side => side.result.current.draft)).toEqual(['', '']);
  pin.status = 'ready'; await soon(); expect([left, right].map(side => side.result.current.draft)).toEqual(['for one', 'for two']);
});
it('a message on its way stays so in the other half, and cannot go out there a second time', async () => {
  let arrive = () => {}; answer = () => new Promise(done => { arrive = done; });
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept);
  act(() => left.result.current.setDraft('Go on')); act(() => { void left.result.current.send(); });
  left.rerender({ session: two }); const right = half(one, kept); expect(right.result.current).toMatchObject({ draft: 'Go on', sending: true });
  await act(async () => { await right.result.current.send(); }); expect(sent).toHaveLength(1);
  await act(async () => arrive()); expect(right.result.current).toMatchObject({ draft: '', sending: false }); expect(right.result.current.turns).toHaveLength(1); expect(localStorage).toHaveLength(0);
});
it('one half is closed: the other still keeps what is typed', async () => {
  const kept = new BegunReplies(client, 'owner', new Map()), left = half(one, kept), right = half(two, kept);
  right.unmount(); act(() => left.result.current.setDraft('Go on')); await soon(); expect(kept.readMessage({ bridgeId: 'birch', sessionId: 'one' })?.text).toBe('Go on');
});
