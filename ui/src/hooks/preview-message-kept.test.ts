// @vitest-environment jsdom
/** A message to the agent that was begun beside a preview, over a reload of the page. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearAccount } from '@/lib/account-storage';
import { BegunReplies } from '@/lib/begun-replies';
import type { MessageClient } from '@/lib/message-client';
import type { Command, CommandResponse, Session } from '@/types';
import { usePreviewConversation } from './usePreviewConversation';

const pin = { key: 'key', permissions: ['read', 'control'], status: 'ready' };
const endpoint = (id: string, kind: string) => ({ version: 1, id, ownerId: 'owner', kind, publicKey: id });
const client = { securityRuntime: { identity: { endpoint: endpoint('browser', 'browser') }, bridge: (id: string) => ({ endpoint: endpoint(`${id}-${pin.key}`, 'bridge'), permissions: pin.permissions }), state: () => ({ status: pin.status }), assertCanSend: () => {}, onChange: () => () => {} } } as unknown as MessageClient;
const one = { id: 'one', bridgeId: 'birch', status: 'running', shellType: 'codex' } as Session, two = { ...one, id: 'two' }, far = { ...one, bridgeId: 'moss' };
type Sent = { id: string; text: string };
const turn = ({ id, text }: Sent, delivery = 'queued') => ({ id, sequence: 1, text, role: 'user', delivery, createdAt: new Date().toISOString() });
const queued = async (sent: Sent): Promise<Partial<CommandResponse>> => ({ success: true, data: { turn: turn(sent) } });
/** A page as it is after a load: it knows nothing but what the browser has kept. */
function load(session = one, answer: (sent: Sent) => Promise<Partial<CommandResponse>> = queued, first = {}) {
  cleanup(); const sent: Sent[] = [], kept = new BegunReplies(client, 'owner', new Map());
  const sendCommand = async (command: Command): Promise<CommandResponse> => {
    const { sessionId } = command.payload as { sessionId: string };
    if (command.type === 'preview_chat_list') return { requestId: 'x', success: true, data: { sessionId, cursor: `${sessionId}:0`, turns: [], hasMore: false } };
    sent.push(command.payload as unknown as Sent); const response = await answer(sent.at(-1)!);
    return { requestId: 'x', success: false, ...response, data: { sessionId, ...(response.data as object) } };
  };
  const { result, rerender, unmount } = renderHook(now => usePreviewConversation({ client, kept, userId: 'user', sessions: [one, two, far], session, readable: true, enabled: true, sendCommand, ...now }), { initialProps: first as { session?: Session; readable?: boolean } });
  return { sent, rerender, unmount, now: () => result.current, type: (text: string) => act(() => result.current.setDraft(text)), send: () => act(async () => { await result.current.send(); }), begin: () => act(() => { void result.current.send(); }) };
}
const soon = () => act(() => vi.advanceTimersByTimeAsync(500)), stored = () => Object.values(localStorage).join('\n');
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); Object.assign(pin, { key: 'key', permissions: ['read', 'control'], status: 'ready' }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('is there again, only at its own session on its own computer, and is not sent', async () => {
  load().type('Look at the foo'); await soon();
  expect(load(two).now().draft).toBe(''); expect(load(far).now().draft).toBe('');
  const page = load(); expect(page.now().draft).toBe('Look at the foo'); expect(page.now().pendingMode).toBeNull(); expect(page.now().error).toBeNull(); await soon(); expect(page.sent).toEqual([]);
  page.rerender({ session: two }); expect(page.now().draft).toBe(''); page.rerender({ session: one }); expect(page.now().draft).toBe('Look at the foo');
});

it('is written after half a second, at once when the page is hidden or left, and goes at once when the field is emptied', async () => {
  const page = load(); page.type('a'); expect(stored()).toBe(''); await soon(); expect(stored()).toContain('"a"');
  page.type('ab'); window.dispatchEvent(new Event('pagehide')); expect(stored()).toContain('"ab"');
  page.type('abc'); vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden'); act(() => { document.dispatchEvent(new Event('visibilitychange')); }); expect(stored()).toContain('"abc"');
  page.type(''); expect(localStorage).toHaveLength(0);
});

it('shows nothing until the computer is ready, and then does not replace what was typed meanwhile', async () => {
  load().type('old'); await soon();
  const page = load(one, queued, { readable: false }); expect(page.now().draft).toBe(''); page.type('new'); page.rerender({ readable: true }); expect(page.now().draft).toBe('new');
});

it('goes when it was sent, and not when the computer refused it', async () => {
  const page = load(); page.type('Go on'); await soon(); await page.send(); expect(localStorage).toHaveLength(0);
  const refused = load(one, async () => ({ data: { code: 'not_running' } })); refused.type('Go on'); await refused.send(); expect(stored()).toContain('"sent":null'); expect(load().now()).toMatchObject({ draft: 'Go on', pendingMode: null, error: null });
});

it('the page goes before the answer: the same text goes out again only when asked, with the same id, and a changed one with another', async () => {
  const gone = load(one, () => new Promise(() => {})); gone.type('Go on'); gone.begin(); const { id } = gone.sent[0]; expect(stored()).toContain(id);
  const changed = load(); expect(changed.now()).toMatchObject({ draft: 'Go on', pendingMode: 'uncertain', error: 'Delivery uncertain. Retry to check this message.' }); expect(changed.sent).toEqual([]);
  changed.type('Go on!'); expect(changed.now().pendingMode).toBeNull(); await soon(); expect(stored()).not.toContain(id); changed.type('Go on'); expect(changed.now().pendingMode).toBe('uncertain'); await soon(); expect(stored()).toContain(id);
  const same = load(); await same.send(); expect(same.sent).toEqual([expect.objectContaining({ id, text: 'Go on' })]); expect(localStorage).toHaveLength(0);
  const other = load(one, () => new Promise(() => {})); other.type('Go on'); other.begin(); const last = load(); last.type('Go on now'); await last.send(); expect(last.sent[0].id).not.toBe(other.sent[0].id);
});

it('a message that may already be with the agent keeps its warning, and needs a new id', async () => {
  const page = load(one, async sent => ({ success: true, data: { turn: turn(sent, 'unconfirmed') } })); page.type('Go on'); await page.send();
  const again = load(); expect(again.now().pendingMode).toBe('unconfirmed'); await again.send(); expect(again.sent[0].id).not.toBe(page.sent[0].id);
});

it.each([['another key', { key: 'other' }], ['no permission to read', { permissions: [] }], ['revoked', { status: 'revoked' }]])('is not shown when the computer has changed: %s', async (_, change) => {
  load().type('half'); await soon(); Object.assign(pin, change); expect(load().now().draft).toBe('');
});

it('is not written under the key of another computer', async () => {
  const page = load(); page.type('half'); pin.key = 'other'; await soon(); expect(localStorage).toHaveLength(0);
});

it('a page that was left writes nothing any more after the saved data was cleared', async () => {
  let fail = (_: Error) => {}; const page = load(one, () => new Promise((_, no) => { fail = no; })); page.type('half'); page.begin(); const { setDraft } = page.now();
  page.unmount(); expect(stored()).toContain('half'); clearAccount('owner'); await act(async () => { fail(new Error('offline')); }); act(() => setDraft('half more')); await soon(); window.dispatchEvent(new Event('pagehide')); expect(localStorage).toHaveLength(0);
});

it('works as before without a storage', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); }); vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  const page = load(); page.type('Go on'); await page.send(); expect(page.sent).toHaveLength(1); expect(page.now().draft).toBe('');
});
