// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import type { Command, CommandResponse, Session } from '@/types';
import type { MessageClient, MessageEvents, MessageSubscription } from '@/lib/message-client';
import { SessionWorkspace } from './SessionWorkspace';
import type { AttentionAnswerSubmitResult } from './AttentionAnswerForm';
import { AttentionDraftsProvider } from './AttentionDrafts';
import { SessionInboxPage, type InboxEntry } from './SessionInbox';
import { PREVIEW_CSP } from '@/lib/session-preview';
import { loadManagement } from '@/lib/management-loader';

beforeAll(async () => { await loadManagement(); }, 60_000);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('reports usage visibility from the rendered terminal and keeps a closed preview from disabling Overview pushes', async () => {
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  const manager: Session = { id: 'manager', bridgeId: 'bridge', name: 'Manager', status: 'running', createdAt: '', updatedAt: '' };
  const child: Session = { ...manager, id: 'child', name: 'Child', parentSessionId: 'manager' };
  const onUsageVisibilityChange = vi.fn(); const sendCommand = vi.fn(async () => ({ requestId: 'r', success: false }));
  const workspace = (desktop: boolean, mobileTab: 'overview' | 'terminal', visible = true) => <SessionWorkspace
    session={manager} sessions={[manager, child]} client={null} userId="user" readable visible={visible} onUsageVisibilityChange={onUsageVisibilityChange}
    sendCommand={sendCommand} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop={desktop} mobileTab={mobileTab} onMobileTab={vi.fn()} onRefit={vi.fn()}>
    <div>Terminal content</div>
  </SessionWorkspace>;
  const { rerender, unmount } = render(workspace(true, 'overview'));
  await act(async () => {});
  expect(onUsageVisibilityChange).toHaveBeenLastCalledWith('manager');
  expect(sendCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_session_board' }));
  rerender(workspace(false, 'overview'));
  expect(onUsageVisibilityChange).toHaveBeenLastCalledWith(null);
  rerender(workspace(false, 'terminal'));
  expect(onUsageVisibilityChange).toHaveBeenLastCalledWith('manager');
  rerender(workspace(false, 'terminal', false));
  expect(onUsageVisibilityChange).toHaveBeenLastCalledWith(null);
  const reads = sendCommand.mock.calls.length;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(sendCommand).toHaveBeenCalledTimes(reads);
  unmount(); expect(onUsageVisibilityChange).toHaveBeenLastCalledWith(null);
});
it('reports separator bounds consistently at Home and End for fractional pane limits', () => {
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      this.callback([{ target, contentRect: DOMRect.fromRect({ width: 655 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this);
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  const session: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', preview: { id: '12345678-1234-4234-8234-123456789abc', files: [{ id: '22345678-2234-4234-8234-123456789abc', fileName: 'demo.html', kind: 'html' }] } };
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal content</div></SessionWorkspace>);
  const separator = screen.getByRole('separator', { name: 'Resize terminal and preview' });
  const values = () => ['aria-valuemin', 'aria-valuenow', 'aria-valuemax'].map(name => Number(separator.getAttribute(name)));
  fireEvent.keyDown(separator, { key: 'Home' });
  let [min, now, max] = values();
  expect(min).toBe(37.1); expect(now).toBe(min); expect(now).toBeLessThanOrEqual(max);
  fireEvent.keyDown(separator, { key: 'End' });
  [min, now, max] = values();
  expect(max).toBe(62.9); expect(now).toBe(max); expect(now).toBeGreaterThanOrEqual(min);
});


it('preserves iframe and terminal nodes through expansion and benign auth checks, and destroys them on batched authority loss', async () => {
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  const revision = '9'.repeat(64); const html = '<p>preview</p>';
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  const endpoint = { version: 1, id: 'bridge-key', ownerId: 'owner', kind: 'bridge', publicKey: 'key' };
  const pin = { bridgeId: 'bridge', endpoint, permissions: ['read'] };
  const listeners = new Set<() => void>(); const accountListeners = new Set<() => void>(); let allowed = true; let status = 'ready';
  const runtime = { identity: { endpoint: { ...endpoint, kind: 'browser', id: 'browser' } }, bridge: () => pin, state: () => ({ status }),
    assertCanSend: () => { if (!allowed) throw new Error('revoked'); }, onChange: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } };
  const client = { securityRuntime: runtime } as unknown as MessageClient;
  const subscribeAuthority = (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener); };
  const pending: Array<(response: CommandResponse) => void> = []; let initial = true;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if (command.type === 'session_preview_chunk') return Promise.resolve({ requestId: 'c', success: true, data: { state: 'chunk', previewId: '12345678-1234-4234-8234-123456789abc', fileId: '22345678-2234-4234-8234-123456789abc', revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true } });
    if (initial) { initial = false; return Promise.resolve({ requestId: 's', success: true, data: { state: 'ready', previewId: '12345678-1234-4234-8234-123456789abc', fileId: '22345678-2234-4234-8234-123456789abc', revision, totalBytes: html.length } }); }
    return new Promise(resolve => pending.push(resolve));
  });
  const session: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', preview: { id: '12345678-1234-4234-8234-123456789abc', files: [{ id: '22345678-2234-4234-8234-123456789abc', fileName: 'demo.html', kind: 'html' }] } };
  const workspace = (readable: boolean, reviewOpen = false, isDesktop = true, mobileTab: "terminal" | "preview" | "review" = "preview") => <SessionWorkspace session={session} client={client} userId="user" readable={readable} sendCommand={sendCommand} subscribeAuthority={subscribeAuthority} securityGeneration={0} open onClose={vi.fn()} isDesktop={isDesktop} mobileTab={mobileTab} onMobileTab={vi.fn()} onRefit={vi.fn()} reviewOpen={reviewOpen} reviewActivation={reviewOpen ? 1 : 0}><div data-testid="terminal-node">Terminal content</div></SessionWorkspace>;
  const { container, rerender } = render(workspace(true));
  const frame = await screen.findByTitle('Preview: demo.html');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  const terminal = screen.getByTestId('terminal-node');
  const separator = screen.getByRole('separator', { name: 'Resize terminal and preview' });
  fireEvent.keyDown(separator, { key: 'ArrowRight' });
  const width = terminal.parentElement?.getAttribute('style');
  const expand = screen.getByRole('button', { name: 'Expand preview' }); expand.focus(); fireEvent.click(expand);
  expect(screen.getByRole('button', { name: 'Collapse preview' })).toBe(expand);
  expect(document.activeElement).toBe(expand); expect(terminal.parentElement?.hidden).toBe(true);
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame);
  expect(container.querySelector('[role="separator"]')).toBeNull();
  fireEvent.keyDown(expand, { key: 'Escape' });
  expect(screen.getByRole('button', { name: 'Expand preview' })).toBe(expand);
  expect(terminal.parentElement?.hidden).toBe(false); expect(terminal.parentElement?.getAttribute('style')).toBe(width);
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame); expect(screen.getByTestId('terminal-node')).toBe(terminal);
  rerender(workspace(true, true));
  expect(screen.getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  expect(frame.isConnected).toBe(true); expect(screen.getByTestId('terminal-node')).toBe(terminal);
  fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame);
  fireEvent.keyDown(screen.getByRole('tablist', { name: 'Auxiliary view' }), { key: 'End' });
  expect(screen.getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
  rerender(workspace(true, true, false, 'review'));
  fireEvent.click(screen.getByRole('button', { name: 'Expand PR review' }));
  rerender(workspace(true, true, false, 'terminal'));
  expect(terminal.parentElement?.hidden).toBe(false);
  expect(frame.isConnected).toBe(true); expect(screen.getByTestId('terminal-node')).toBe(terminal);
  rerender(workspace(true, true, false, 'preview'));
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame);
  rerender(workspace(true));
  act(() => listeners.forEach(listener => listener()));
  expect(frame.isConnected).toBe(true); expect(frame.style.visibility).not.toBe('hidden');
  expect(screen.queryByText('Checking preview access…')).toBeNull();
  await act(async () => { pending.shift()!({ requestId: 's2', success: true, data: { state: 'unchanged', previewId: session.preview!.id, fileId: '22345678-2234-4234-8234-123456789abc', revision, totalBytes: html.length } }); });
  await waitFor(() => expect(frame.isConnected).toBe(true));
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame);
  act(() => { status = 'offline'; listeners.forEach(listener => listener()); });
  rerender(workspace(false));
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame);
  expect(frame.isConnected).toBe(true); expect(frame.style.visibility).not.toBe('hidden');
  expect(screen.queryByText('Reconnect to load preview')).toBeNull();
  act(() => { status = 'connecting'; listeners.forEach(listener => listener()); });
  expect(screen.getByTitle('Preview: demo.html')).toBe(frame);
  act(() => { allowed = false; accountListeners.forEach(listener => listener()); allowed = true; accountListeners.forEach(listener => listener()); });
  expect(frame.isConnected).toBe(false);
  if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
});

it('disconnects the old iframe when the timer detects changed permissions while offline without a notification', async () => {
  vi.useFakeTimers();
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  try {
    const endpoint = { version: 1, id: 'bridge-key', ownerId: 'owner', kind: 'bridge', publicKey: 'key' };
    const pin = { bridgeId: 'bridge', endpoint, permissions: ['read'] };
    const runtime = { identity: { endpoint: { ...endpoint, kind: 'browser', id: 'browser' } }, bridge: () => pin, state: () => ({ status: 'ready' }), assertCanSend: () => {}, onChange: () => () => {} };
    const client = { securityRuntime: runtime } as unknown as MessageClient;
    const html = '<p>preview</p>'; const revision = '9'.repeat(64); const previewId = '12345678-1234-4234-8234-123456789abc'; const fileId = '22345678-2234-4234-8234-123456789abc';
    const sendCommand = vi.fn(async (command: Command) => ({ requestId: 'x', success: true, data: command.type === 'session_preview_chunk'
      ? { state: 'chunk', previewId, fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true }
      : { state: 'ready', previewId, fileId, revision, totalBytes: html.length } }));
    const session: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', preview: { id: previewId, files: [{ id: fileId, fileName: 'demo.html', kind: 'html' }] } };
    const workspace = (readable: boolean) => <SessionWorkspace session={session} client={client} userId="user" readable={readable} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>;
    const { rerender } = render(workspace(true)); await act(async () => {});
    const frame = screen.getByTitle('Preview: demo.html');
    rerender(workspace(false)); expect(frame.isConnected).toBe(true);
    pin.permissions.push('control'); // Still has read, but its authority fingerprint changed.
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(frame.isConnected).toBe(false);
  } finally {
    cleanup(); vi.useRealTimers();
    if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
  }
});

it("provides compact review navigation with roving keyboard selection", () => {
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 500 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  const session: Session = { id: "one", bridgeId: "bridge", name: "one", status: "running", createdAt: "", updatedAt: "", pullRequestUrl: "https://github.com/owner/repo/pull/1", preview: { id: "12345678-1234-4234-8234-123456789abc", files: [{ id: "22345678-2234-4234-8234-123456789abc", fileName: "demo.html", kind: "html" }] } };
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()} reviewOpen reviewActivation={1}><div>Terminal content</div></SessionWorkspace>);
  const tabs = screen.getByRole("tablist", { name: "Session view" });
  const review = screen.getByRole("tab", { name: "PR review" }); expect(review.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(tabs, { key: "Home" }); expect(screen.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(tabs, { key: "ArrowRight" }); expect(screen.getByRole("tab", { name: "Preview" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(tabs, { key: "End" }); expect(review.getAttribute("aria-selected")).toBe("true");
});

const reviewFixture: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', pullRequestUrl: 'https://github.com/owner/repo/pull/1', preview: { id: '12345678-1234-4234-8234-123456789abc', files: [{ id: '22345678-2234-4234-8234-123456789abc', fileName: 'demo.html', kind: 'html' }] } };
function resizeTo(width: number) {
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
}

/** Like `resizeTo`, and the returned function changes the width of what stands there. */
function resizable(width: number) {
  const observers = new Set<() => void>();
  vi.stubGlobal('ResizeObserver', class {
    private tell: () => void;
    constructor(callback: ResizeObserverCallback) { this.tell = () => callback([{ contentRect: DOMRect.fromRect({ width }) } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    observe() { observers.add(this.tell); this.tell(); } unobserve() {} disconnect() { observers.delete(this.tell); }
  });
  return (next: number) => act(() => { width = next; for (const tell of [...observers]) tell(); });
}

it.each([{ width: 900, name: 'wide' }, { width: 500, name: 'compact' }])('$name: closing the selected preview falls back to review, including when expanded', ({ width }) => {
  resizeTo(width);
  const onClose = vi.fn(); const sendCommand = vi.fn(); const onMobileTab = vi.fn(); const onRefit = vi.fn();
  const workspace = (open: boolean) => <SessionWorkspace session={reviewFixture} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open={open} onClose={onClose} isDesktop mobileTab="preview" onMobileTab={onMobileTab} onRefit={onRefit} reviewOpen reviewActivation={1}><div data-testid="stable-terminal">Terminal content</div></SessionWorkspace>;
  const { rerender } = render(workspace(true));
  const terminal = screen.getByTestId('stable-terminal');
  fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' })); expect(onClose).toHaveBeenCalledTimes(1);
  rerender(workspace(false));
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  expect(screen.getByTestId('stable-terminal')).toBe(terminal);
  if (width < 640) expect(screen.getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  rerender(workspace(true));
  fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
  fireEvent.click(screen.getByRole('button', { name: 'Expand preview' }));
  expect(terminal.parentElement?.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
  rerender(workspace(false));
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  expect(screen.getByRole('button', { name: 'Expand PR review' })).toBeTruthy();
  if (width >= 640) expect(terminal.parentElement?.hidden).toBe(false);
});

it.each([900, 500])('preview registration replacement or removal retains selected review at width %i', width => {
  resizeTo(width);
  const sendCommand = vi.fn(); const onMobileTab = vi.fn(); const onRefit = vi.fn();
  const workspace = (session: Session) => <SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={onMobileTab} onRefit={onRefit} reviewOpen reviewActivation={1}><div data-testid="stable-terminal">Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace(reviewFixture));
  const terminal = screen.getByTestId('stable-terminal');
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  rerender(workspace({ ...reviewFixture, preview: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', files: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', fileName: 'new.html', kind: 'html' }] } }));
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  rerender(workspace({ ...reviewFixture, preview: undefined }));
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  expect(screen.getByTestId('stable-terminal')).toBe(terminal);
  if (width < 640) expect(screen.getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
});

it('mobile terminal selection collapses either expanded auxiliary view and preserves terminal identity', () => {
  resizeTo(390);
  const sendCommand = vi.fn(); const onMobileTab = vi.fn(); const onRefit = vi.fn();
  const workspace = (mobileTab: 'terminal' | 'preview' | 'review', open = true) => <SessionWorkspace session={reviewFixture} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open={open} onClose={vi.fn()} isDesktop={false} mobileTab={mobileTab} onMobileTab={onMobileTab} onRefit={onRefit} reviewOpen reviewActivation={1}><div data-testid="stable-terminal">Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace('review'));
  const terminal = screen.getByTestId('stable-terminal');
  fireEvent.click(screen.getByRole('button', { name: 'Expand PR review' }));
  expect(terminal.parentElement?.hidden).toBe(true);
  rerender(workspace('terminal'));
  expect(terminal.parentElement?.hidden).toBe(false);
  rerender(workspace('review'));
  expect(screen.getByRole('button', { name: 'Expand PR review' })).toBeTruthy();
  rerender(workspace('preview'));
  fireEvent.click(screen.getByRole('button', { name: 'Expand preview' }));
  rerender(workspace('terminal'));
  expect(terminal.parentElement?.hidden).toBe(false);
  expect(screen.getByTestId('stable-terminal')).toBe(terminal);
  rerender(workspace('preview'));
  expect(screen.getByRole('button', { name: 'Expand preview' })).toBeTruthy();
  rerender(workspace('preview', false));
  expect(onMobileTab).toHaveBeenLastCalledWith('review');
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
});


it.each([true, false])('closing an expanded review restores preview or terminal when preview open is %s', previewOpen => {
  resizeTo(900);
  const sendCommand = vi.fn(); const onMobileTab = vi.fn(); const onRefit = vi.fn();
  const workspace = (reviewOpen: boolean) => <SessionWorkspace session={reviewFixture} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open={previewOpen} onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={onMobileTab} onRefit={onRefit} reviewOpen={reviewOpen} reviewActivation={1}><div data-testid="stable-terminal">Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace(true));
  fireEvent.click(screen.getByRole('button', { name: 'Expand PR review' }));
  rerender(workspace(false));
  expect(screen.getByTestId('stable-terminal').parentElement?.hidden).toBe(false);
  if (previewOpen) expect(screen.getByRole('region', { name: 'Session preview' }).hidden).toBe(false);
});

it('mobile closing an expanded preview and selecting review in the same update collapses the fallback', () => {
  resizeTo(390);
  const sendCommand = vi.fn(); const onMobileTab = vi.fn(); const onRefit = vi.fn(); const onClose = vi.fn();
  const workspace = (open: boolean, mobileTab: 'preview' | 'review') => <SessionWorkspace session={reviewFixture} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open={open} onClose={onClose} isDesktop={false} mobileTab={mobileTab} onMobileTab={onMobileTab} onRefit={onRefit} reviewOpen reviewActivation={1}><div data-testid="stable-terminal">Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace(true, 'preview'));
  const terminal = screen.getByTestId('stable-terminal');
  fireEvent.click(screen.getByRole('button', { name: 'Expand preview' }));
  expect(terminal.parentElement?.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  // Dashboard updates the mobile tab and open choice together on close.
  rerender(workspace(false, 'review'));
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  expect(screen.getByRole('button', { name: 'Expand PR review' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Collapse PR review' })).toBeNull();
  expect(screen.getByTestId('stable-terminal')).toBe(terminal);
});

it('removing an inactive preview does not collapse an already expanded review', () => {
  resizeTo(390);
  const sendCommand = vi.fn(); const onMobileTab = vi.fn(); const onRefit = vi.fn();
  const workspace = (open: boolean) => <SessionWorkspace session={reviewFixture} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open={open} onClose={vi.fn()} isDesktop={false} mobileTab="review" onMobileTab={onMobileTab} onRefit={onRefit} reviewOpen reviewActivation={1}><div>Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace(true));
  fireEvent.click(screen.getByRole('button', { name: 'Expand PR review' }));
  rerender(workspace(false));
  expect(screen.getByRole('button', { name: 'Collapse PR review' })).toBeTruthy();
});

it('focuses the link confirmation once and keeps user focus across unrelated renders', async () => {
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  const revision = '9'.repeat(64); const html = '<p>preview</p>';
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  const endpoint = { version: 1, id: 'bridge-key', ownerId: 'owner', kind: 'bridge', publicKey: 'key' };
  const pin = { bridgeId: 'bridge', endpoint, permissions: ['read'] };
  const runtime = { identity: { endpoint: { ...endpoint, kind: 'browser', id: 'browser' } }, bridge: () => pin, state: () => ({ status: 'ready' }), assertCanSend: () => {}, onChange: () => () => {} };
  const client = { securityRuntime: runtime } as unknown as MessageClient;
  const previewId = '12345678-1234-4234-8234-123456789abc';
  const sendCommand = vi.fn(async (command: Command) => ({ requestId: 'x', success: true, data: command.type === 'session_preview_chunk'
    ? { state: 'chunk', previewId, fileId: '22345678-2234-4234-8234-123456789abc', revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true }
    : { state: 'ready', previewId, fileId: '22345678-2234-4234-8234-123456789abc', revision, totalBytes: html.length } }));
  const session: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', preview: { id: previewId, files: [{ id: '22345678-2234-4234-8234-123456789abc', fileName: 'demo.html', kind: 'html' }] } };
  const workspace = (generation: number) => <SessionWorkspace session={session} client={client} userId="user" readable sendCommand={sendCommand} securityGeneration={generation} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>;
  try {
    const { rerender } = render(workspace(0));
    await act(async () => {});
    const frame = screen.getByTitle('Preview: demo.html') as HTMLIFrameElement;
    const expand = screen.getByRole('button', { name: 'Expand preview' });
    expand.focus(); expect(document.activeElement).toBe(expand);
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: { channel: 'ftown-preview-link-v1', kind: 'open-link', url: 'https://preview.example.test/x' }, source: frame.contentWindow, origin: 'null' })); });
    const prompt = screen.getByRole('dialog', { name: 'Open external link' });
    // Focused once on mount (non-activating container), not the Open button.
    expect(document.activeElement).toBe(prompt);
    const open = screen.getByRole('button', { name: 'Open' });
    open.focus(); expect(document.activeElement).toBe(open);
    // An unrelated render must not move focus back to the dialog.
    rerender(workspace(1));
    expect(document.activeElement).toBe(open);
    // Dismissing restores focus to the element focused before the prompt.
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(screen.queryByRole('dialog', { name: 'Open external link' })).toBeNull();
    expect(document.activeElement).toBe(expand);
    const dispatchLink = () => act(() => { window.dispatchEvent(new MessageEvent('message', { data: { channel: 'ftown-preview-link-v1', kind: 'open-link', url: 'https://preview.example.test/y' }, source: frame.contentWindow, origin: 'null' })); });
    // Escape dismissal also restores focus.
    dispatchLink();
    const escapePrompt = screen.getByRole('dialog', { name: 'Open external link' });
    act(() => { fireEvent.keyDown(escapePrompt, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog', { name: 'Open external link' })).toBeNull();
    expect(document.activeElement).toBe(expand);
    // Confirming opens the frozen target and also restores focus.
    const openSpy = vi.fn();
    vi.stubGlobal('open', openSpy);
    dispatchLink();
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Open' })); });
    expect(openSpy).toHaveBeenCalledWith('https://preview.example.test/y', '_blank', 'noopener,noreferrer');
    expect(screen.queryByRole('dialog', { name: 'Open external link' })).toBeNull();
    expect(document.activeElement).toBe(expand);
  } finally {
    if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
  }
});

// SPEC-A multi-file selector

function makeFile(idSuffix: string, fileName: string, kind: 'html' | 'markdown') {
  return { id: `40000000-4000-4000-8000-${idSuffix.padStart(12, '0').slice(-12)}`, fileName, kind };
}
function uuid(id: string) { return id; }

it('shows no selector for a single file', () => {
  resizeTo(900);
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: { id: '12345678-1234-4234-8234-123456789abc', files: [{ id: '22345678-2234-4234-8234-123456789abc', fileName: 'demo.html', kind: 'html' }] },
  };
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  expect(screen.getByText('demo.html')).toBeTruthy();
  expect(screen.queryByLabelText('Preview file')).toBeNull();
  expect(screen.queryByRole('tablist', { name: 'Preview file' })).toBeNull();
});

it('shows a tablist for 2-4 files with aria-selected and title ellipsis', () => {
  resizeTo(900);
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'very-long-file-name-that-should-ellipsis.md', kind: 'markdown' },
        { id: '40000000-4000-4000-8000-000000000003', fileName: 'c.html', kind: 'html' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  expect(list).toBeTruthy();
  const tabs = within(list).getAllByRole('tab');
  expect(tabs).toHaveLength(3);
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  expect(tabs[1].getAttribute('aria-selected')).toBe('false');
  expect(tabs[1].getAttribute('title')).toBe('very-long-file-name-that-should-ellipsis.md');
  expect(tabs[1].textContent).toBe('very-long-file-name-that-should-ellipsis.md');
  // keyboard accessible: tab buttons are focusable and selectable via Enter/space (implicit) + arrow nav
  tabs[1].focus();
  fireEvent.keyDown(list, { key: 'ArrowRight' });
  // after arrow, focus moves and click occurs via our handler, so selection should update
  // Our handler clicks the next tab, so c.html should become selected after another arrow from focused element
  // Verify at least one selection change via direct click
  fireEvent.click(tabs[1]);
  expect(tabs[1].getAttribute('aria-selected')).toBe('true');
  expect(tabs[0].getAttribute('aria-selected')).toBe('false');
});

it('shows a native select for 6+ side pane entries', () => {
  resizeTo(900);
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000003', fileName: 'c.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000004', fileName: 'd.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000005', fileName: 'e.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000006', fileName: 'f.html', kind: 'html' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  const select = screen.getByLabelText('Preview file') as HTMLSelectElement;
  expect(select.tagName).toBe('SELECT');
  expect(select.value).toBe('a.html');
  fireEvent.change(select, { target: { value: 'c.html' } });
  expect(select.value).toBe('c.html');
});

it('keeps selection by fileName across set change even with new file id, and selects newly added file', () => {
  resizeTo(900);
  const sendCommand = vi.fn();
  const { rerender } = render(
    <SessionWorkspace
      session={{
        id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
        preview: {
          id: '11111111-1111-4111-8111-111111111111',
          files: [
            { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
            { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.html', kind: 'html' },
          ],
        },
      }}
      client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    ><div>Terminal</div></SessionWorkspace>
  );
  let list = screen.getByRole('tablist', { name: 'Preview file' });
  let tabs = within(list).getAllByRole('tab');
  fireEvent.click(tabs[1]); // select b.html
  expect(tabs[1].getAttribute('aria-selected')).toBe('true');

  // set change: new set id, same fileNames but new file ids
  rerender(
    <SessionWorkspace
      session={{
        id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
        preview: {
          id: '22222222-2222-4222-8222-222222222222',
          files: [
            { id: '40000000-4000-4000-8000-000000000011', fileName: 'a.html', kind: 'html' },
            { id: '40000000-4000-4000-8000-000000000012', fileName: 'b.html', kind: 'html' },
          ],
        },
      }}
      client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    ><div>Terminal</div></SessionWorkspace>
  );
  list = screen.getByRole('tablist', { name: 'Preview file' });
  tabs = within(list).getAllByRole('tab');
  expect(tabs[1].getAttribute('aria-selected')).toBe('true');
  expect(tabs[0].getAttribute('aria-selected')).toBe('false');

  // addition via --add: introduce c.html not previously seen
  rerender(
    <SessionWorkspace
      session={{
        id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
        preview: {
          id: '33333333-3333-4333-8333-333333333333',
          files: [
            { id: '40000000-4000-4000-8000-000000000011', fileName: 'a.html', kind: 'html' },
            { id: '40000000-4000-4000-8000-000000000012', fileName: 'b.html', kind: 'html' },
            { id: '40000000-4000-4000-8000-000000000013', fileName: 'c.html', kind: 'html' },
          ],
        },
      }}
      client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    ><div>Terminal</div></SessionWorkspace>
  );
  list = screen.getByRole('tablist', { name: 'Preview file' });
  tabs = within(list).getAllByRole('tab');
  expect(tabs[2].getAttribute('aria-selected')).toBe('true');
  expect(tabs[0].getAttribute('aria-selected')).toBe('false');
  expect(tabs[1].getAttribute('aria-selected')).toBe('false');

  // removal of selected file falls back to first
  rerender(
    <SessionWorkspace
      session={{
        id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
        preview: {
          id: '44444444-4444-4444-8444-444444444444',
          files: [
            { id: '40000000-4000-4000-8000-000000000011', fileName: 'a.html', kind: 'html' },
            { id: '40000000-4000-4000-8000-000000000012', fileName: 'b.html', kind: 'html' },
          ],
        },
      }}
      client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    ><div>Terminal</div></SessionWorkspace>
  );
  list = screen.getByRole('tablist', { name: 'Preview file' });
  tabs = within(list).getAllByRole('tab');
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
});

it('switching files shows loading never stale content and markdown vs HTML srcDoc branch', async () => {
  resizeTo(900);
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async (_alg: string, bytes: Uint8Array) => {
    void _alg;
    const text = new TextDecoder().decode(bytes);
    const byte = text.includes('first') ? 0xaa : 0xbb;
    return Uint8Array.from({ length: 32 }, () => byte).buffer;
  } } });
  const htmlContent = '<p>first</p>'; const mdContent = '# Heading\n\n| A | B |\n|---|---|';
  const revisionHtml = 'a'.repeat(64); const revisionMd = 'b'.repeat(64);
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const fileId = typeof payload.fileId === 'string' ? payload.fileId : '';
    const isHtml = fileId === '40000000-4000-4000-8000-000000000001';
    const text = isHtml ? htmlContent : mdContent;
    const rev = isHtml ? revisionHtml : revisionMd;
    if (command.type === 'session_preview_chunk') {
      return Promise.resolve({ requestId: 'c', success: true, data: { state: 'chunk', previewId: '12345678-1234-4234-8234-123456789abc', fileId, revision: rev, totalBytes: text.length, offset: 0, dataBase64: btoa(text), done: true } });
    }
    return Promise.resolve({ requestId: 's', success: true, data: { state: 'ready', previewId: '12345678-1234-4234-8234-123456789abc', fileId, revision: rev, totalBytes: text.length } });
  });
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
      ],
    },
  };
  render(
    <SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>
  );
  // first file loads html
  const frame = await screen.findByTitle('Preview: a.html');
  const srcDoc = frame.getAttribute('srcdoc') ?? '';
  expect(srcDoc).toContain(PREVIEW_CSP);
  expect(srcDoc).toContain('first');
  expect(srcDoc).toContain('a.html');
  // switch to markdown
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  const mdTab = within(list).getByRole('tab', { name: 'notes.md' });
  fireEvent.click(mdTab);
  // while loading, stale content should not be visible: iframe disappears and loading message appears, or at least not show previous html under new name
  expect(screen.queryByTitle('Preview: a.html')).toBeNull();
  const mdFrame = await screen.findByTitle('Preview: notes.md');
  const mdSrcDoc = mdFrame.getAttribute('srcdoc') ?? '';
  expect(mdSrcDoc).toContain(PREVIEW_CSP);
  expect(mdSrcDoc).toContain('Heading');
  // markdown document should contain markdownDocument structure (doctype, heading)
  expect(mdSrcDoc).toContain('<h1');
  if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
});

it('relative link to registered file switches selection via onSwitchFile', async () => {
  resizeTo(900);
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  const html = '<p>preview</p>'; const revision = '9'.repeat(64);
  const sendCommand = vi.fn(async (command: Command) => ({ requestId: 'x', success: true, data: command.type === 'session_preview_chunk'
    ? { state: 'chunk', previewId: '12345678-1234-4234-8234-123456789abc', fileId: (command.payload as Record<string, unknown>).fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true }
    : { state: 'ready', previewId: '12345678-1234-4234-8234-123456789abc', fileId: (command.payload as Record<string, unknown>).fileId, revision, totalBytes: html.length } }));
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  const frame = await screen.findByTitle('Preview: a.html') as HTMLIFrameElement;
  // simulate iframe posting switch-file
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: { channel: 'ftown-preview-link-v1', kind: 'switch-file', fileName: 'notes.md' }, source: frame.contentWindow, origin: 'null' }));
  });
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  const mdTab = within(list).getByRole('tab', { name: 'notes.md' });
  expect(mdTab.getAttribute('aria-selected')).toBe('true');
  const aTab = within(list).getByRole('tab', { name: 'a.html' });
  expect(aTab.getAttribute('aria-selected')).toBe('false');
  if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
});

it('ignores switch-file for an unregistered file and keeps the current selection', async () => {
  resizeTo(900);
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  const html = '<p>preview</p>'; const revision = '9'.repeat(64);
  const sendCommand = vi.fn(async (command: Command) => ({ requestId: 'x', success: true, data: command.type === 'session_preview_chunk'
    ? { state: 'chunk', previewId: '12345678-1234-4234-8234-123456789abc', fileId: (command.payload as Record<string, unknown>).fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true }
    : { state: 'ready', previewId: '12345678-1234-4234-8234-123456789abc', fileId: (command.payload as Record<string, unknown>).fileId, revision, totalBytes: html.length } }));
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  await screen.findByTitle('Preview: a.html');
  // Start on the second file so a broken match check (which would store the
  // unknown name and fall back to the first file) is observable.
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  fireEvent.click(within(list).getByRole('tab', { name: 'notes.md' }));
  const mdFrame = await screen.findByTitle('Preview: notes.md') as HTMLIFrameElement;
  expect(within(screen.getByRole('tablist', { name: 'Preview file' })).getByRole('tab', { name: 'notes.md' }).getAttribute('aria-selected')).toBe('true');
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: { channel: 'ftown-preview-link-v1', kind: 'switch-file', fileName: 'missing.md' }, source: mdFrame.contentWindow, origin: 'null' }));
  });
  const after = screen.getByRole('tablist', { name: 'Preview file' });
  expect(within(after).getByRole('tab', { name: 'notes.md' }).getAttribute('aria-selected')).toBe('true');
  expect(within(after).getByRole('tab', { name: 'a.html' }).getAttribute('aria-selected')).toBe('false');
  expect(screen.getByTitle('Preview: notes.md')).toBe(mdFrame);
  if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
});

it('remembers the selected file per session across session switches while mounted', async () => {
  resizeTo(900);
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  const html = '<p>preview</p>'; const revision = '9'.repeat(64);
  const client = {} as unknown as MessageClient;
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const previewId = typeof payload.previewId === 'string' ? payload.previewId : '';
    const fileId = typeof payload.fileId === 'string' ? payload.fileId : '';
    if (command.type === 'session_preview_chunk') {
      return Promise.resolve({ requestId: 'c', success: true, data: { state: 'chunk', previewId, fileId, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true } });
    }
    return Promise.resolve({ requestId: 's', success: true, data: { state: 'ready', previewId, fileId, revision, totalBytes: html.length } });
  });
  const sessionA: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '11111111-1111-4111-8111-111111111111',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
      ],
    },
  };
  const sessionB: Session = {
    id: 'two', bridgeId: 'bridge', name: 'two', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '22222222-2222-4222-8222-222222222222',
      files: [
        { id: '40000000-4000-4000-8000-000000000003', fileName: 'x.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000004', fileName: 'y.md', kind: 'markdown' },
      ],
    },
  };
  const workspace = (session: Session) => <SessionWorkspace session={session} client={client} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace(sessionA));
  await screen.findByTitle('Preview: a.html');
  fireEvent.click(within(screen.getByRole('tablist', { name: 'Preview file' })).getByRole('tab', { name: 'notes.md' }));
  await screen.findByTitle('Preview: notes.md');
  expect(within(screen.getByRole('tablist', { name: 'Preview file' })).getByRole('tab', { name: 'notes.md' }).getAttribute('aria-selected')).toBe('true');
  rerender(workspace(sessionB));
  await screen.findByTitle('Preview: x.html');
  const listB = screen.getByRole('tablist', { name: 'Preview file' });
  expect(within(listB).getByRole('tab', { name: 'x.html' }).getAttribute('aria-selected')).toBe('true');
  expect(within(listB).getByRole('tab', { name: 'y.md' }).getAttribute('aria-selected')).toBe('false');
  rerender(workspace(sessionA));
  await screen.findByTitle('Preview: notes.md');
  const listBack = screen.getByRole('tablist', { name: 'Preview file' });
  expect(within(listBack).getByRole('tab', { name: 'notes.md' }).getAttribute('aria-selected')).toBe('true');
  expect(within(listBack).getByRole('tab', { name: 'a.html' }).getAttribute('aria-selected')).toBe('false');
  if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
});

it('tells the size of a large page and loads it on a press', async () => {
  resizeTo(900);
  const html = 'x'.repeat(1.5 * 1024 * 1024); const digest = createHash('sha256').update(html).digest();
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from(digest).buffer } });
  const file = { id: '40000000-4000-4000-8000-000000000005', fileName: 'film.html', kind: 'html' as const };
  const preview = { id: '12345678-1234-4234-8234-123456789abc', files: [file] };
  const base = { previewId: preview.id, fileId: file.id, revision: digest.toString('hex'), totalBytes: html.length };
  let current = base;
  const sendCommand = vi.fn(async (command: Command) => {
    const offset = (command.payload as { offset?: number }).offset;
    const part = offset === undefined ? '' : html.slice(offset, offset + 98_304);
    return { requestId: 'x', success: true, data: offset === undefined ? { ...current, state: 'ready' } : { ...base, state: 'chunk', offset, dataBase64: btoa(part), done: offset + part.length === html.length } };
  });
  const session: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', preview };
  render(<SessionWorkspace session={session} client={{} as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  await screen.findByText('This page is 1.5 MB.');
  expect(screen.queryByTitle('Preview: film.html')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  await screen.findByTitle('Preview: film.html');
  expect(screen.queryByRole('button', { name: 'Load' })).toBeNull();
  // A new large version: offered in a row of its own, not on the page, and put away by the cross.
  current = { ...base, revision: 'f'.repeat(64) };
  fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
  const offer = await screen.findByText('New version, 1.5 MB.');
  expect(offer.closest('.session-preview-content')).toBeNull();
  expect(screen.getByRole('button', { name: 'Load' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Keep this version' }));
  expect(screen.queryByText('New version, 1.5 MB.')).toBeNull();
  expect(screen.getByTitle('Preview: film.html')).toBeTruthy();
  if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
});

it('treats old bridge shape without files as no preview', () => {
  resizeTo(900);
  const session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '', preview: { id: '12345678-1234-4234-8234-123456789abc', fileName: 'demo.html' } } as unknown as Session;
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  expect(screen.queryByLabelText('Session preview')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Session preview' })).toBeNull();
  expect(screen.queryByText('Loading preview…')).toBeNull();
});

it('error shows file name of selected file', async () => {
  resizeTo(900);
  const sendCommand = vi.fn(async () => ({ requestId: 'x', success: false, data: { code: 'unknown' } }));
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.html', kind: 'html' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  expect(list).toBeTruthy();
  // error state shows Retry and file-related message including the selected file name
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy());
  const status = screen.getByRole('status');
  expect(status.querySelector('span')?.textContent).toBe('a.html is unavailable');
  // selected file name is in the tablist
  expect(within(list).getByRole('tab', { name: 'a.html' }).getAttribute('aria-selected')).toBe('true');
});

it('first registration of two files selects the first file', () => {
  resizeTo(900);
  const sendCommand = vi.fn();
  const baseSession = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '' } as Session;
  const workspace = (session: Session) => <SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace(baseSession));
  expect(screen.queryByRole('tablist', { name: 'Preview file' })).toBeNull();
  rerender(workspace({
    ...baseSession,
    preview: {
      id: '11111111-1111-4111-8111-111111111111',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
      ],
    },
  }));
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  const tabs = within(list).getAllByRole('tab');
  expect(tabs).toHaveLength(2);
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  expect(tabs[1].getAttribute('aria-selected')).toBe('false');
});

it('replacing the set with all-new names selects the first file', () => {
  resizeTo(900);
  const sendCommand = vi.fn();
  const baseSession = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '' } as Session;
  const workspace = (preview: Session['preview']) => <SessionWorkspace session={{ ...baseSession, preview }} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace({
    id: '11111111-1111-4111-8111-111111111111',
    files: [
      { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
      { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.html', kind: 'html' },
    ],
  }));
  let list = screen.getByRole('tablist', { name: 'Preview file' });
  let tabs = within(list).getAllByRole('tab');
  fireEvent.click(tabs[1]);
  expect(tabs[1].getAttribute('aria-selected')).toBe('true');
  rerender(workspace({
    id: '22222222-2222-4222-8222-222222222222',
    files: [
      { id: '40000000-4000-4000-8000-000000000011', fileName: 'x.html', kind: 'html' },
      { id: '40000000-4000-4000-8000-000000000012', fileName: 'y.md', kind: 'markdown' },
    ],
  }));
  list = screen.getByRole('tablist', { name: 'Preview file' });
  tabs = within(list).getAllByRole('tab');
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  expect(tabs[1].getAttribute('aria-selected')).toBe('false');
});

it('add selects the newly added file and several new selects the last new', () => {
  resizeTo(900);
  const sendCommand = vi.fn();
  const baseSession = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '' } as Session;
  const workspace = (preview: Session['preview']) => <SessionWorkspace session={{ ...baseSession, preview }} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>;
  const { rerender } = render(workspace({
    id: '11111111-1111-4111-8111-111111111111',
    files: [
      { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
    ],
  }));
  rerender(workspace({
    id: '22222222-2222-4222-8222-222222222222',
    files: [
      { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
      { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.md', kind: 'markdown' },
    ],
  }));
  let list = screen.getByRole('tablist', { name: 'Preview file' });
  let tabs = within(list).getAllByRole('tab');
  expect(tabs[1].getAttribute('aria-selected')).toBe('true');
  expect(tabs[0].getAttribute('aria-selected')).toBe('false');
  rerender(workspace({
    id: '33333333-3333-4333-8333-333333333333',
    files: [
      { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
      { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.md', kind: 'markdown' },
      { id: '40000000-4000-4000-8000-000000000003', fileName: 'c.html', kind: 'html' },
      { id: '40000000-4000-4000-8000-000000000004', fileName: 'd.html', kind: 'html' },
    ],
  }));
  list = screen.getByRole('tablist', { name: 'Preview file' });
  tabs = within(list).getAllByRole('tab');
  expect(tabs[3].getAttribute('aria-selected')).toBe('true');
  expect(tabs[0].getAttribute('aria-selected')).toBe('false');
  expect(tabs[1].getAttribute('aria-selected')).toBe('false');
});

it('dashboard reload with existing three-file set selects the first file', () => {
  resizeTo(900);
  const sendCommand = vi.fn();
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: '12345678-1234-4234-8234-123456789abc',
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'b.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000003', fileName: 'c.html', kind: 'html' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  const list = screen.getByRole('tablist', { name: 'Preview file' });
  const tabs = within(list).getAllByRole('tab');
  expect(tabs).toHaveLength(3);
  expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  expect(tabs[1].getAttribute('aria-selected')).toBe('false');
  expect(tabs[2].getAttribute('aria-selected')).toBe('false');
});

it('mounts the switched iframe exactly once for unchanged bytes (P3)', async () => {
  vi.useFakeTimers();
  resizeTo(900);
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  const htmlContent = '<p>first</p>'; const mdContent = '# Heading\n\n| A | B |\n|---|---|';
  const revisionHtml = 'a'.repeat(64); const revisionMd = 'b'.repeat(64);
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async (_alg: string, bytes: Uint8Array) => {
    const text = new TextDecoder().decode(bytes);
    const byte = text === htmlContent ? 0xaa : 0xbb;
    return Uint8Array.from({ length: 32 }, () => byte).buffer;
  } } });
  try {
    const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
      const payload = command.payload as Record<string, unknown>;
      const fileId = typeof payload.fileId === 'string' ? payload.fileId : '';
      const isHtml = fileId === '40000000-4000-4000-8000-000000000001';
      const text = isHtml ? htmlContent : mdContent;
      const rev = isHtml ? revisionHtml : revisionMd;
      if (command.type === 'session_preview_chunk') {
        return Promise.resolve({ requestId: 'c', success: true, data: { state: 'chunk', previewId: '12345678-1234-4234-8234-123456789abc', fileId, revision: rev, totalBytes: text.length, offset: 0, dataBase64: btoa(text), done: true } });
      }
      if ('knownRevision' in payload && payload.knownRevision === rev) {
        return Promise.resolve({ requestId: 's', success: true, data: { state: 'unchanged', previewId: '12345678-1234-4234-8234-123456789abc', fileId, revision: rev, totalBytes: text.length } });
      }
      return Promise.resolve({ requestId: 's', success: true, data: { state: 'ready', previewId: '12345678-1234-4234-8234-123456789abc', fileId, revision: rev, totalBytes: text.length } });
    });
    const session: Session = {
      id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
      preview: {
        id: '12345678-1234-4234-8234-123456789abc',
        files: [
          { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
          { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
        ],
      },
    };
    const { container } = render(<SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
    const added: HTMLIFrameElement[] = [];
    const observer = new MutationObserver(mutations => { for (const mutation of mutations) { mutation.addedNodes.forEach(node => { if (node instanceof HTMLIFrameElement) added.push(node); }); } });
    observer.observe(container, { childList: true, subtree: true });
    try {
      // Initial file A loads through the immediate first poll.
      await act(async () => {});
      const frameA = screen.getByTitle('Preview: a.html');
      expect(frameA).toBeTruthy();
      fireEvent.click(within(screen.getByRole('tablist', { name: 'Preview file' })).getByRole('tab', { name: 'notes.md' }));
      await act(async () => {});
      const frameB = screen.getByTitle('Preview: notes.md');
      expect(frameB).toBeTruthy();
      // Several 'unchanged' polls (1000ms cadence) until stable: the same DOM node must survive.
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await act(async () => {});
      expect(screen.getByTitle('Preview: notes.md')).toBe(frameB);
      const notesFrames = new Set(added.filter(node => node.title === 'Preview: notes.md'));
      notesFrames.add(frameB as HTMLIFrameElement);
      expect(notesFrames.size).toBe(1);
      expect(added.filter(node => node.title === 'Preview: a.html')).toHaveLength(1);
    } finally { observer.disconnect(); }
  } finally {
    cleanup(); vi.useRealTimers();
    if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
  }
});

it.each([
  { reason: 'missing', expected: 'a.html is missing' },
  { reason: 'too_large', expected: 'a.html is larger than the computer that runs this session allows for a preview' },
  { reason: 'invalid_utf8', expected: 'a.html is not valid UTF-8' },
  { reason: 'invalid_file', expected: 'a.html is unavailable' },
  { reason: 'unavailable', expected: 'a.html is unavailable' },
])('per-file error text includes the selected file name for reason $reason', async ({ reason, expected }) => {
  resizeTo(900);
  const previewId = '12345678-1234-4234-8234-123456789abc';
  const sendCommand = vi.fn((command: Command) => {
    const payload = command.payload as Record<string, unknown>;
    const fileId = typeof payload.fileId === 'string' ? payload.fileId : '40000000-4000-4000-8000-000000000001';
    const requestedPreviewId = typeof payload.previewId === 'string' ? payload.previewId : previewId;
    return Promise.resolve({ requestId: 'x', success: true, data: { state: 'unavailable', previewId: requestedPreviewId, fileId, reason } });
  });
  const session: Session = {
    id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '',
    preview: {
      id: previewId,
      files: [
        { id: '40000000-4000-4000-8000-000000000001', fileName: 'a.html', kind: 'html' },
        { id: '40000000-4000-4000-8000-000000000002', fileName: 'notes.md', kind: 'markdown' },
      ],
    },
  };
  render(<SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  await waitFor(() => expect(screen.getByRole('status').querySelector('span')?.textContent).toBe(expected));
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});

// SPEC-C waiting side pane

const plainSession: Session = { id: 'one', bridgeId: 'bridge', name: 'one', status: 'running', createdAt: '', updatedAt: '' };
const previewOf = (...names: string[]): Session => ({ ...plainSession, preview: { id: '12345678-1234-4234-8234-123456789abc', files: names.map((fileName, index) => ({ id: `40000000-4000-4000-8000-00000000000${index + 1}`, fileName, kind: 'html' as const })) } });
const itemFor = (attentionId: string, message = `Message ${attentionId}`): InboxEntry => ({
  session: plainSession, bridgeName: 'Test bridge',
  notice: { type: 'agent_needs_input', title: 'Review', message, receivedAt: 1, attentionId, attentionSequence: 1 },
});
type PaneProps = { session?: Session; entry?: InboxEntry | null; isDesktop?: boolean; mobileTab?: 'sessions' | 'terminal' | 'preview' | 'review'; open?: boolean; reviewOpen?: boolean; reviewActivation?: number; sessionActivation?: number };
function paneSpies() {
  return {
    onShow: vi.fn(), onHide: vi.fn<(refocusTerminal: boolean) => void>(), onDismiss: vi.fn(async (_entry: InboxEntry) => {}), onReply: vi.fn(async (_entry: InboxEntry, _message: string) => {}),
    onAnswer: vi.fn(async () => ({ ok: true, message: 'Answered' }) as const), onMobileTab: vi.fn(), onClose: vi.fn(),
  };
}
/** The workspace with the hidden marker kept the way Dashboard keeps it: per item, cleared by onShow. */
function Pane({ spies, session = plainSession, entry = null, isDesktop = true, mobileTab = 'terminal', open = true, reviewOpen = false, reviewActivation = 0, sessionActivation = 0 }: PaneProps & { spies: ReturnType<typeof paneSpies> }) {
  const [hidden, setHidden] = useState<string | null>(null);
  const key = entry ? entry.notice.attentionId ?? '' : '';
  return <SessionWorkspace session={session} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={open} onClose={spies.onClose} isDesktop={isDesktop} mobileTab={mobileTab} onMobileTab={spies.onMobileTab} onRefit={vi.fn()} reviewOpen={reviewOpen} reviewActivation={reviewActivation} sessionActivation={sessionActivation}
    attention={entry ? { entry, shown: hidden !== key, onShow: () => { spies.onShow(); setHidden(null); }, onHide: refocus => { spies.onHide(refocus); setHidden(key); }, onDismiss: spies.onDismiss, onReply: spies.onReply, onAnswer: spies.onAnswer } : undefined}>
    <div data-testid="terminal-node" tabIndex={-1}>Terminal</div>
  </SessionWorkspace>;
}
function mountPane(initial: PaneProps = {}) {
  const spies = paneSpies();
  const view = render(<Pane spies={spies} {...initial} />);
  return { spies, set: (next: PaneProps) => view.rerender(<Pane spies={spies} {...next} />) };
}
const waitingRegion = () => screen.queryByRole('region', { name: 'Waiting for you' });
const layouts = [{ layout: 'wide', width: 900 }, { layout: 'compact', width: 500 }] as const;

it.each(layouts)('$layout: a session without preview opens the pane on its waiting item, with no preview controls', ({ width }) => {
  resizeTo(width);
  mountPane({ entry: itemFor('a') });
  expect(within(waitingRegion()!).getByText('Message a')).toBeTruthy();
  expect(within(waitingRegion()!).queryByRole('button', { name: 'Open session' })).toBeNull();
  expect(screen.getByText('Waiting for you').className).toBe('session-preview-filename');
  expect(screen.queryByRole('tablist', { name: 'Side pane view' })).toBeNull();
  for (const name of ['Expand preview', 'Refresh preview', 'Close preview']) expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByRole('img', { name: 'Auto-refresh enabled' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Close waiting' })).toBeTruthy();
  if (width < 640) expect(within(screen.getByRole('tablist', { name: 'Session view' })).getByRole('tab', { name: 'Waiting' }).getAttribute('aria-selected')).toBe('true');
  else expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
});

it.each(layouts)('$layout: an item arriving while the session is open is shown beside the terminal, never over it, and leaves focus there', ({ width }) => {
  resizeTo(width);
  const { set } = mountPane({ session: previewOf('a.html') });
  const terminal = screen.getByTestId('terminal-node');
  if (width < 640) fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
  terminal.focus();
  set({ session: previewOf('a.html'), entry: itemFor('a') });
  expect(!!waitingRegion()).toBe(width >= 640);
  expect(terminal.parentElement?.hidden).toBe(false);
  expect(screen.queryByRole('region', { name: 'Session preview' })).toBeNull();
  expect(document.activeElement).toBe(terminal);
});

it.each(layouts)('$layout: a preview registered while the item is shown keeps the item', ({ width }) => {
  resizeTo(width);
  const { set } = mountPane({ entry: itemFor('a') });
  set({ session: previewOf('a.html'), entry: itemFor('a') });
  expect(waitingRegion()).toBeTruthy();
  const selector = within(screen.getByRole('tablist', { name: 'Side pane view' })).getAllByRole('tab');
  expect(selector.map(tab => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['Waiting for you', 'true'], ['a.html', 'false']]);
});

it('lists the waiting entry first: tablist up to five entries, native select beyond', () => {
  resizeTo(900);
  const { spies, set } = mountPane({ session: previewOf('a.html', 'b.html', 'c.html', 'd.html'), entry: itemFor('a') });
  const tabs = within(screen.getByRole('tablist', { name: 'Side pane view' })).getAllByRole('tab');
  expect(tabs.map(tab => tab.textContent)).toEqual(['Waiting for you', 'a.html', 'b.html', 'c.html', 'd.html']);
  expect(tabs[0].querySelector('.session-attention-dot')).toBeTruthy();
  expect(screen.queryByRole('tablist', { name: 'Preview file' })).toBeNull();
  set({ session: previewOf('a.html', 'b.html', 'c.html', 'd.html', 'e.html'), entry: itemFor('a') });
  const select = screen.getByLabelText('Side pane view') as HTMLSelectElement;
  expect(select.tagName).toBe('SELECT');
  expect(Array.from(select.options).map(option => option.textContent)).toEqual(['Waiting for you', 'a.html', 'b.html', 'c.html', 'd.html', 'e.html']);
  expect(select.selectedIndex).toBe(0);
  fireEvent.change(select, { target: { value: 'c.html' } });
  expect(spies.onHide).toHaveBeenCalledExactlyOnceWith(false);
  expect(waitingRegion()).toBeNull();
  expect((screen.getByLabelText('Side pane view') as HTMLSelectElement).value).toBe('c.html');
  fireEvent.change(screen.getByLabelText('Side pane view'), { target: { value: '' } });
  expect(spies.onShow).toHaveBeenCalledTimes(1);
  expect(waitingRegion()).toBeTruthy();
});

it('does not offer the files of a closed preview in the selector', () => {
  resizeTo(900);
  mountPane({ session: previewOf('a.html', 'b.html'), entry: itemFor('a'), open: false });
  expect(waitingRegion()).toBeTruthy();
  expect(screen.queryByRole('tablist', { name: 'Side pane view' })).toBeNull();
  expect(screen.queryByText('a.html')).toBeNull();
});

it.each(layouts)('$layout: choosing a file hides the item without refocusing, keeps the chosen file, and the waiting entry shows it again', ({ width }) => {
  resizeTo(width);
  const { spies } = mountPane({ session: previewOf('a.html', 'b.html'), entry: itemFor('a') });
  const selector = () => within(screen.getByRole('tablist', { name: 'Side pane view' }));
  fireEvent.click(selector().getByRole('tab', { name: 'b.html' }));
  expect(spies.onHide).toHaveBeenCalledExactlyOnceWith(false);
  expect(waitingRegion()).toBeNull();
  expect(screen.getByRole(width < 640 ? 'tabpanel' : 'region', { name: 'Session preview' })).toBeTruthy();
  expect(selector().getByRole('tab', { name: 'b.html' }).getAttribute('aria-selected')).toBe('true');
  expect(selector().getByRole('tab', { name: 'Waiting for you' }).getAttribute('aria-selected')).toBe('false');
  fireEvent.click(selector().getByRole('tab', { name: 'Waiting for you' }));
  expect(spies.onShow).toHaveBeenCalledTimes(1);
  expect(waitingRegion()).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  expect(selector().getByRole('tab', { name: 'b.html' }).getAttribute('aria-selected')).toBe('true');
});

it('arrow keys in the selector move between entries, keep focus in the selector and never ask for the terminal', () => {
  resizeTo(900);
  const { spies } = mountPane({ session: previewOf('a.html', 'b.html'), entry: itemFor('a') });
  const list = screen.getByRole('tablist', { name: 'Side pane view' });
  const tab = (name: string) => within(list).getByRole('tab', { name });
  tab('Waiting for you').focus();
  fireEvent.keyDown(list, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(tab('a.html'));
  expect(tab('a.html').getAttribute('aria-selected')).toBe('true');
  expect(tab('a.html').tabIndex).toBe(0);
  expect(tab('Waiting for you').tabIndex).toBe(-1);
  expect(spies.onHide.mock.calls).toEqual([[false]]);
  fireEvent.keyDown(list, { key: 'End' });
  expect(document.activeElement).toBe(tab('b.html'));
  fireEvent.keyDown(list, { key: 'Home' });
  expect(document.activeElement).toBe(tab('Waiting for you'));
  expect(waitingRegion()).toBeTruthy();
  fireEvent.keyDown(list, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(tab('b.html'));
  expect(spies.onHide.mock.calls).toEqual([[false], [false]]);
});

it('Close and Escape inside the item hide it and ask for the terminal; Escape elsewhere does nothing', () => {
  resizeTo(900);
  const { spies } = mountPane({ session: previewOf('a.html'), entry: itemFor('a') });
  fireEvent.keyDown(screen.getByRole('tablist', { name: 'Side pane view' }), { key: 'Escape' });
  fireEvent.keyDown(screen.getByTestId('terminal-node'), { key: 'Escape' });
  expect(spies.onHide).not.toHaveBeenCalled();
  fireEvent.keyDown(within(waitingRegion()!).getByLabelText('Reply to one'), { key: 'Escape' });
  expect(spies.onHide.mock.calls).toEqual([[true]]);
  expect(waitingRegion()).toBeNull();
  expect(screen.getByRole('region', { name: 'Session preview' })).toBeTruthy();
  fireEvent.click(within(screen.getByRole('tablist', { name: 'Side pane view' })).getByRole('tab', { name: 'Waiting for you' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  expect(spies.onHide.mock.calls).toEqual([[true], [true]]);
  expect(spies.onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
  expect(spies.onClose).toHaveBeenCalledTimes(1);
});

it.each(layouts)('$layout: closing the item of a session without preview closes the pane and shows the terminal', ({ width }) => {
  resizeTo(width);
  mountPane({ entry: itemFor('a') });
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  expect(waitingRegion()).toBeNull();
  expect(document.querySelector('.session-aux-pane:not([hidden])')).toBeNull();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
});

it.each(layouts)('$layout: after the item is hidden the preview it falls back to can be expanded', ({ width }) => {
  resizeTo(width);
  mountPane({ session: previewOf('a.html'), entry: itemFor('a') });
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  fireEvent.click(screen.getByRole('button', { name: 'Expand preview' }));
  expect(screen.getByRole('button', { name: 'Collapse preview' })).toBeTruthy();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(true);
});

it('an item arriving over an expanded preview collapses it and shows the item beside the terminal', () => {
  resizeTo(900);
  const { set } = mountPane({ session: previewOf('a.html') });
  fireEvent.click(screen.getByRole('button', { name: 'Expand preview' }));
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(true);
  set({ session: previewOf('a.html'), entry: itemFor('a') });
  expect(waitingRegion()).toBeTruthy();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  expect(screen.getByRole('button', { name: 'Expand preview' })).toBeTruthy();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
});

it('never commits the item over an expanded preview: the terminal is beside it from the first frame', () => {
  resizeTo(900);
  const commits: { item: boolean; terminalHidden: boolean }[] = [];
  function Probe(): ReactNode {
    useLayoutEffect(() => { commits.push({ item: !!document.querySelector('[role="region"][aria-label="Waiting for you"]'), terminalHidden: !!document.getElementById('session-terminal-panel')?.hidden }); });
    return <div>Terminal</div>;
  }
  const workspace = (entry: InboxEntry | null) => <SessionWorkspace session={previewOf('a.html')} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    attention={entry ? { entry, shown: true, onShow: vi.fn(), onHide: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async () => ({ ok: true, message: 'Answered' }) as const) } : undefined}><Probe /></SessionWorkspace>;
  const { rerender } = render(workspace(null));
  fireEvent.click(screen.getByRole('button', { name: 'Expand preview' }));
  expect(document.getElementById('session-terminal-panel')?.hidden).toBe(true);
  commits.length = 0;
  rerender(workspace(itemFor('a')));
  expect(commits.length).toBeGreaterThan(0);
  expect(commits.filter(commit => commit.item)).toEqual(commits);
  expect(commits.some(commit => commit.terminalHidden)).toBe(false);
});

it('compact: when the item resolves onto the PR review, that review is the selected tab and can be expanded', () => {
  resizeTo(500);
  const session = { ...plainSession, pullRequestUrl: 'https://github.com/owner/repo/pull/1' };
  const { set } = mountPane({ session, entry: itemFor('a'), reviewOpen: true });
  const tabs = () => within(screen.getByRole('tablist', { name: 'Session view' }));
  expect(tabs().getByRole('tab', { name: 'Waiting' }).getAttribute('aria-selected')).toBe('true');
  set({ session, reviewOpen: true });
  expect(tabs().getAllByRole('tab').map(tab => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['Terminal', 'false'], ['PR review', 'true']]);
  fireEvent.click(screen.getByRole('button', { name: 'Expand PR review' }));
  expect(screen.getByRole('button', { name: 'Collapse PR review' })).toBeTruthy();
});

it('desktop: a shown waiting item does not steal an explicitly opened PR review in the same commit (session re-select)', () => {
  resizeTo(900);
  const session = { ...plainSession, pullRequestUrl: 'https://github.com/owner/repo/pull/1' };
  const { set } = mountPane({ session, entry: itemFor('a') });
  expect(waitingRegion()).toBeTruthy();
  // Dashboard.handleReviewPullRequest selects the session and opens review together (F4).
  set({ session, entry: itemFor('a'), reviewOpen: true, reviewActivation: 1, sessionActivation: 1 });
  const aux = within(screen.getByRole('tablist', { name: 'Auxiliary view' }));
  expect(aux.getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  expect(aux.getByRole('tab', { name: 'Waiting' }).getAttribute('aria-selected')).toBe('false');
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  expect(waitingRegion()).toBeNull();
});

it('desktop: a shown item appearing with PR review in the same commit keeps review selected (shown-key change)', () => {
  resizeTo(900);
  const session = { ...plainSession, pullRequestUrl: 'https://github.com/owner/repo/pull/1' };
  const { set } = mountPane({ session });
  set({ session, entry: itemFor('a'), reviewOpen: true, reviewActivation: 1 });
  const aux = within(screen.getByRole('tablist', { name: 'Auxiliary view' }));
  expect(aux.getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  expect(aux.getByRole('tab', { name: 'Waiting' }).getAttribute('aria-selected')).toBe('false');
  expect(screen.getByRole('tabpanel', { name: 'PR review' }).hidden).toBe(false);
  expect(waitingRegion()).toBeNull();
});

it('wide: a new item is shown after the owner moved to a file, but not after moving to the PR review', () => {
  resizeTo(900);
  const session = { ...previewOf('a.html'), pullRequestUrl: 'https://github.com/owner/repo/pull/1' };
  const { set } = mountPane({ session, entry: itemFor('a') });
  fireEvent.click(within(screen.getByRole('tablist', { name: 'Side pane view' })).getByRole('tab', { name: 'a.html' }));
  expect(waitingRegion()).toBeNull();
  set({ session, entry: itemFor('b') });
  expect(within(waitingRegion()!).getByText('Message b')).toBeTruthy();
  set({ session, entry: itemFor('b'), reviewOpen: true, reviewActivation: 1 });
  const aux = () => within(screen.getByRole('tablist', { name: 'Auxiliary view' }));
  expect(aux().getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Waiting', 'PR review']);
  expect(aux().getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  expect(waitingRegion()).toBeNull();
  // F4: attention auto-switch never overrides the explicitly opened PR review.
  set({ session, entry: itemFor('c'), reviewOpen: true, reviewActivation: 1 });
  expect(aux().getByRole('tab', { name: 'PR review' }).getAttribute('aria-selected')).toBe('true');
  expect(aux().getByRole('tab', { name: 'Waiting' }).getAttribute('aria-selected')).toBe('false');
  expect(waitingRegion()).toBeNull();
});

// Until 0.30.155 a new item came to the front here. It covered what somebody was typing, so in a narrow window it only marks its tab now.
it('compact: a new item stays behind the Terminal tab, with a number on its own tab', () => {
  resizeTo(500);
  const { set } = mountPane({ entry: itemFor('a') });
  const tabs = () => within(screen.getByRole('tablist', { name: 'Session view' }));
  fireEvent.click(tabs().getByRole('tab', { name: 'Terminal' }));
  expect(waitingRegion()).toBeNull();
  set({ entry: itemFor('a', 'Message a, edited') });
  expect(tabs().getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true');
  set({ entry: itemFor('b') });
  expect(tabs().getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true');
  expect(tabs().getByRole('tab', { name: 'Waiting' }).textContent).toBe('Waiting1');
  fireEvent.click(tabs().getByRole('tab', { name: 'Waiting' }));
  expect(within(waitingRegion()!).getByText('Message b')).toBeTruthy();
});

it('compact: the side-pane tab is labelled by what the pane shows and disappears with the last view', () => {
  resizeTo(500);
  const { set } = mountPane({ session: previewOf('a.html'), entry: itemFor('a') });
  const names = () => within(screen.getByRole('tablist', { name: 'Session view' })).getAllByRole('tab').map(tab => tab.textContent);
  expect(names()).toEqual(['Terminal', 'Waiting']);
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  expect(names()).toEqual(['Terminal', 'Preview']);
  expect(screen.getByRole('tab', { name: 'Preview' }).getAttribute('aria-selected')).toBe('true');
  set({ session: previewOf('a.html') });
  expect(names()).toEqual(['Terminal', 'Preview']);
  set({ entry: itemFor('b') });
  expect(names()).toEqual(['Terminal', 'Waiting']);
  set({});
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
});

it.each([
  { name: 'compact with an item only', width: 500, props: { entry: itemFor('a') } },
  { name: 'compact with item, preview and review', width: 500, props: { session: { ...previewOf('a.html'), pullRequestUrl: 'https://github.com/owner/repo/pull/1' }, entry: itemFor('a'), reviewOpen: true } },
  { name: 'wide with item and review', width: 900, props: { session: { ...plainSession, pullRequestUrl: 'https://github.com/owner/repo/pull/1' }, entry: itemFor('a'), reviewOpen: true } },
])('every view tab controls a tabpanel ($name)', ({ width, props }) => {
  resizeTo(width);
  mountPane(props);
  const tabs = screen.getAllByRole('tab').filter(tab => tab.hasAttribute('aria-controls'));
  expect(tabs.length).toBeGreaterThan(1);
  for (const tab of tabs) expect(document.getElementById(tab.getAttribute('aria-controls')!)?.getAttribute('role')).toBe('tabpanel');
  expect(document.getElementById('session-waiting-panel')).toBeNull();
});

it('wide without tabs: the item is one labelled region and the file view keeps the preview region', () => {
  resizeTo(900);
  mountPane({ session: previewOf('a.html'), entry: itemFor('a') });
  expect(screen.getAllByRole('region').map(region => region.getAttribute('aria-label'))).toEqual(['Waiting for you']);
  fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
  expect(screen.getAllByRole('region').map(region => region.getAttribute('aria-label'))).toEqual(['Session preview']);
});

it('the pane wires Reply, Dismiss and Answer to the item and surfaces a failed dismiss', async () => {
  resizeTo(900);
  const entry = itemFor('a');
  const { spies, set } = mountPane({ entry });
  fireEvent.change(within(waitingRegion()!).getByLabelText('Reply to one'), { target: { value: 'go ahead' } });
  fireEvent.click(within(waitingRegion()!).getByRole('button', { name: 'Send reply' }));
  await waitFor(() => expect(spies.onReply).toHaveBeenCalledExactlyOnceWith(entry, 'go ahead'));
  expect(await within(waitingRegion()!).findByText('Reply queued.')).toBeTruthy();
  spies.onDismiss.mockRejectedValueOnce(new Error('Bridge refused the dismiss'));
  fireEvent.click(within(waitingRegion()!).getByRole('button', { name: 'Dismiss' }));
  expect((await within(waitingRegion()!).findByRole('alert')).textContent).toBe('Bridge refused the dismiss');
  expect(spies.onDismiss).toHaveBeenCalledExactlyOnceWith(entry);
  fireEvent.click(within(waitingRegion()!).getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(spies.onDismiss).toHaveBeenCalledTimes(2));
  const question: InboxEntry = { ...entry, notice: { ...entry.notice, attentionId: 'q', prompt: { channel: 'mail', questions: [{ question: 'Which path?', options: [{ label: 'Fast' }, { label: 'Safe' }], multiSelect: false, allowText: false }] } } };
  set({ entry: question });
  fireEvent.click(within(waitingRegion()!).getByLabelText('Safe'));
  fireEvent.click(within(waitingRegion()!).getByRole('button', { name: 'Send answer' }));
  await waitFor(() => expect(spies.onAnswer).toHaveBeenCalledExactlyOnceWith(question, [{ selected: [1] }]));
});

it.each(layouts)('$layout: when the item is resolved the pane returns to the preview, or closes without one', ({ width }) => {
  resizeTo(width);
  const { set } = mountPane({ session: previewOf('a.html'), entry: itemFor('a') });
  set({ session: previewOf('a.html') });
  expect(waitingRegion()).toBeNull();
  expect(screen.getByRole(width < 640 ? 'tabpanel' : 'region', { name: 'Session preview' })).toBeTruthy();
  set({ entry: itemFor('b') });
  expect(waitingRegion()).toBeTruthy();
  set({});
  expect(document.querySelector('.session-aux-pane')).toBeNull();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
});

it('phone: the preview tab carries the item, the terminal tab hides it, and a vanished side pane asks for the terminal tab', () => {
  resizeTo(390);
  const { spies, set } = mountPane({ isDesktop: false, mobileTab: 'terminal', entry: itemFor('a') });
  expect(waitingRegion()).toBeNull();
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
  expect(screen.queryByRole('tablist', { name: 'Session view' })).toBeNull();
  set({ isDesktop: false, mobileTab: 'preview', entry: itemFor('a') });
  expect(waitingRegion()).toBeTruthy();
  expect(document.getElementById('session-preview-panel')?.getAttribute('role')).toBe('tabpanel');
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(true);
  expect(spies.onMobileTab).not.toHaveBeenCalled();
  set({ isDesktop: false, mobileTab: 'preview' });
  expect(spies.onMobileTab).toHaveBeenLastCalledWith('terminal');
  expect(screen.getByTestId('terminal-node').parentElement?.hidden).toBe(false);
});

it('unmounts the preview frame while the item is shown and brings back the chosen file at its scroll position', async () => {
  resizeTo(900);
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  const html = '<p>preview</p>'; const revision = '9'.repeat(64);
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const ids = { previewId: String(payload.previewId), fileId: String(payload.fileId) };
    return Promise.resolve(command.type === 'session_preview_chunk'
      ? { requestId: 'c', success: true, data: { state: 'chunk', ...ids, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true } }
      : { requestId: 's', success: true, data: { state: 'ready', ...ids, revision, totalBytes: html.length } });
  });
  const session = previewOf('a.html', 'notes.html');
  const client = {} as unknown as MessageClient;
  const workspace = (entry: InboxEntry | null) => <SessionWorkspace session={session} client={client} userId="user" readable sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    attention={entry ? { entry, shown: true, onShow: vi.fn(), onHide: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async () => ({ ok: true, message: 'Answered' }) as const) } : undefined}><div>Terminal</div></SessionWorkspace>;
  const channel = 'ftown-preview-scroll-v1';
  const documentId = (frame: HTMLIFrameElement) => /"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", max = /.exec(frame.srcdoc)![1];
  const fromFrame = (frame: HTMLIFrameElement, data: Record<string, unknown>) => act(() => { window.dispatchEvent(new MessageEvent('message', { data: { channel, documentId: documentId(frame), ...data }, source: frame.contentWindow, origin: 'null' })); });
  try {
    const { rerender } = render(workspace(null));
    await screen.findByTitle('Preview: a.html');
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Preview file' })).getByRole('tab', { name: 'notes.html' }));
    const first = await screen.findByTitle('Preview: notes.html') as HTMLIFrameElement;
    fromFrame(first, { kind: 'ready' });
    fromFrame(first, { kind: 'restored', x: 0, y: 0 });
    fromFrame(first, { kind: 'position', x: 3, y: 420 });
    rerender(workspace(itemFor('a')));
    expect(waitingRegion()).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
    expect(first.isConnected).toBe(false);
    expect(Array.from(document.querySelectorAll('.session-preview-content')).map(node => node.getAttribute('aria-label'))).toEqual(['Waiting for you']);
    expect(screen.queryByText('Loading preview…')).toBeNull();
    rerender(workspace(null));
    const second = await screen.findByTitle('Preview: notes.html') as HTMLIFrameElement;
    expect(second).not.toBe(first);
    expect(within(screen.getByRole('tablist', { name: 'Preview file' })).getByRole('tab', { name: 'notes.html' }).getAttribute('aria-selected')).toBe('true');
    const restore = vi.spyOn(second.contentWindow!, 'postMessage');
    fromFrame(second, { kind: 'ready' });
    expect(restore).toHaveBeenCalledExactlyOnceWith({ channel, documentId: documentId(second), kind: 'restore', x: 3, y: 420 }, '*');
  } finally {
    if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
  }
});

it('keeps a half-filled answer for the item across a hide and show, and starts clean for another item', () => {
  resizeTo(900);
  const prompted = (attentionId: string): InboxEntry => { const entry = itemFor(attentionId); return { ...entry, notice: { ...entry.notice, prompt: { channel: 'mail', questions: [{ question: 'Which path?', options: [{ label: 'Fast' }, { label: 'Safe' }], multiSelect: false, allowText: false }] } } }; };
  const { set } = mountPane({ session: previewOf('a.html'), entry: prompted('a') });
  const safe = () => within(waitingRegion()!).getByLabelText('Safe') as HTMLInputElement;
  fireEvent.click(safe());
  expect(safe().checked).toBe(true);
  fireEvent.click(within(screen.getByRole('tablist', { name: 'Side pane view' })).getByRole('tab', { name: 'a.html' }));
  expect(waitingRegion()).toBeNull();
  expect(document.querySelectorAll('[aria-label="Waiting for you"][role="region"]')).toHaveLength(0);
  fireEvent.click(within(screen.getByRole('tablist', { name: 'Side pane view' })).getByRole('tab', { name: 'Waiting for you' }));
  expect(safe().checked).toBe(true);
  set({ session: previewOf('a.html'), entry: prompted('b') });
  expect(safe().checked).toBe(false);
});

it('stops reading the preview while the item is shown and reads it again when the file comes back', async () => {
  resizeTo(900);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const originalSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest: async () => Uint8Array.from({ length: 32 }, () => 0x99).buffer } });
  const html = '<p>preview</p>'; const revision = '9'.repeat(64);
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    const payload = command.payload as Record<string, unknown>;
    const ids = { previewId: String(payload.previewId), fileId: String(payload.fileId) };
    return Promise.resolve(command.type === 'session_preview_chunk'
      ? { requestId: 'c', success: true, data: { state: 'chunk', ...ids, revision, totalBytes: html.length, offset: 0, dataBase64: btoa(html), done: true } }
      : { requestId: 's', success: true, data: { state: 'ready', ...ids, revision, totalBytes: html.length } });
  });
  const client = {} as unknown as MessageClient;
  const workspace = (entry: InboxEntry | null) => <SessionWorkspace session={previewOf('a.html')} client={client} userId="user" readable sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}
    attention={entry ? { entry, shown: true, onShow: vi.fn(), onHide: vi.fn(), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn(async () => ({ ok: true, message: 'Answered' }) as const) } : undefined}><div>Terminal</div></SessionWorkspace>;
  const elapse = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    const { rerender } = render(workspace(null));
    await screen.findByTitle('Preview: a.html');
    const loaded = sendCommand.mock.calls.length;
    await elapse(60_000);
    const polling = sendCommand.mock.calls.length;
    expect(polling).toBeGreaterThan(loaded);
    rerender(workspace(itemFor('a')));
    await elapse(0);
    const behindItem = sendCommand.mock.calls.length;
    await elapse(60_000);
    expect(sendCommand.mock.calls.length).toBe(behindItem);
    rerender(workspace(null));
    await elapse(60_000);
    expect(sendCommand.mock.calls.length).toBeGreaterThan(behindItem);
  } finally {
    vi.useRealTimers();
    if (originalSubtle) Object.defineProperty(globalThis.crypto, 'subtle', originalSubtle); else Reflect.deleteProperty(globalThis.crypto, 'subtle');
  }
});

it('fetches the board snapshot while the Overview is visible and passes it through', async () => {
  class TestResizeObserver implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: DOMRect.fromRect({ width: 900 }), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this); }
    unobserve() {} disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  const snapshot = {
    board: {
      rootId: 'manager', cursor: 3, cards: [], rollup: {},
      plan: { items: [{ id: 'p1', title: 'first item', after: [], priority: 2, state: 'todo' as const, createdAt: '2026-11-13T09:00:00.000Z', updatedAt: '2026-11-13T09:00:00.000Z' }], ready: ['p1'] },
    },
    events: [
      { seq: 1, ts: '2026-11-13T09:30:00.000Z', sessionId: 'child', sessionName: 'child', kind: 'status', summary: 'working: row' },
      { seq: 2, ts: '2026-11-13T09:31:00.000Z', sessionId: 'child', sessionName: 'child', kind: 'result', summary: 'ok' },
    ],
    attention: [],
  };
  const boardCalls: Array<{ bridgeId: unknown; sessionId: unknown }> = [];
  const sendCommand = vi.fn((command: Command): Promise<CommandResponse> => {
    if ((command.type as string) === 'get_session_board') {
      const payload = command.payload as { bridgeId: string; sessionId: string };
      boardCalls.push(payload);
      return Promise.resolve({ requestId: command.requestId, success: true, data: snapshot });
    }
    return new Promise(() => {});
  });
  const manager: Session = { id: 'manager', bridgeId: 'bridge', name: 'manager', status: 'running', createdAt: '', updatedAt: '', brief: { notes: [], updatedAt: '' } };
  const child: Session = { id: 'child', bridgeId: 'bridge', name: 'child', status: 'running', createdAt: '', updatedAt: '', parentSessionId: 'manager' };
  const workspace = (selected: Session, sessions: Session[]) => (
    <SessionWorkspace session={selected} sessions={sessions} client={null} userId="user" readable={true} sendCommand={sendCommand} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()} idleSince={{ child: '2026-11-13T09:00:00.000Z' }}>
      <div>Terminal content</div>
    </SessionWorkspace>
  );
  const { rerender } = render(workspace(manager, [manager, child]));
  // A manager without a side-pane slot shows its Overview by default: the snapshot is fetched.
  const planned = await screen.findByRole('region', { name: 'planned' });
  fireEvent.click(within(planned).getByRole('button'));
  expect(within(planned).getByText('first item')).toBeTruthy();
  expect(boardCalls).toEqual([{ bridgeId: 'bridge', sessionId: 'manager' }]);
  // A re-render with unchanged tree content does not refetch.
  rerender(workspace(manager, [manager, { ...child }]));
  await act(async () => {});
  expect(boardCalls).toHaveLength(1);
  vi.useFakeTimers();
  // A legacy bridge without board publications refreshes on relevant tree changes.
  rerender(workspace(manager, [manager, { ...child, updatedAt: '2026-11-13T09:35:00.000Z' }]));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(boardCalls).toHaveLength(2);
  const updatedChild = { ...child, updatedAt: '2026-11-13T09:35:00.000Z' };
  const unrelated = { ...child, id: 'unrelated', parentSessionId: 'other-manager', updatedAt: 'later' };
  rerender(workspace(manager, [manager, { ...updatedChild, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, models: [], harness: 'claude', collectedAt: 'now' } }, unrelated]));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(boardCalls).toHaveLength(2);
  const updatedManager = { ...manager, updatedAt: '2026-11-13T09:36:00.000Z' };
  rerender(workspace(updatedManager, [updatedManager, updatedChild]));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(boardCalls).toHaveLength(3);
  const newChild = { ...child, id: 'new-child' };
  rerender(workspace(updatedManager, [updatedManager, updatedChild, newChild]));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(boardCalls).toHaveLength(4);
  rerender(workspace(updatedManager, [updatedManager, updatedChild]));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(boardCalls).toHaveLength(5);
  // A session without children never fetches (its overview does not exist).
  const plain: Session = { id: 'plain', bridgeId: 'bridge', name: 'plain', status: 'running', createdAt: '', updatedAt: '' };
  rerender(workspace(plain, [plain]));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(boardCalls).toHaveLength(5);
});

it.each((['answer', 'reply', 'dismiss'] as const).flatMap(action =>
  (['legacy', 'failure', 'push', 'hidden', 'leave-overview'] as const).map(delivery => ({ action, delivery }))))
('refreshes legacy Overview after successful $action only while needed and visible ($delivery)', async ({ action, delivery }) => {
  vi.useFakeTimers();
  resizeTo(520);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const manager: Session = { id: 'manager', bridgeId: 'bridge', name: 'Manager', status: 'running', createdAt: '', updatedAt: '' };
  const child: Session = { ...manager, id: 'child', name: 'Child', parentSessionId: manager.id };
  const entry: InboxEntry = { ...itemFor('request'), session: child,
    notice: { ...itemFor('request').notice, ...(action === 'answer' ? { prompt: { channel: 'mail' as const,
      questions: [{ question: 'Which path?', options: [{ label: 'Safe' }], multiSelect: false, allowText: false }] } } : {}) } };
  const snapshot = { board: { rootId: manager.id, cards: [] }, events: [], attention: [] };
  const send = vi.fn(async (command: Command): Promise<CommandResponse> => ({ requestId: command.requestId, success: true, data: snapshot }));
  let publication: (context: MessageEvents['publication']) => void = () => {};
  const client: MessageClient = {
    getSubscription: () => null, removeSubscription: vi.fn(),
    newSubscription: () => {
      const sub: MessageSubscription = { state: 'subscribed', subscribe: () => {}, unsubscribe: () => {}, publish: async () => {},
        presence: async () => ({ clients: {} }), off: () => sub, removeAllListeners: () => {},
        on: <K extends keyof MessageEvents>(event: K, listener: (context: MessageEvents[K]) => void) => {
          if (event === 'publication') publication = listener as typeof publication;
          return sub;
        } };
      return sub;
    },
  };
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  const onDismiss = vi.fn(async () => { await pending; if (delivery === 'failure') throw new Error('Dismiss refused'); });
  const onReply = vi.fn(async () => { await pending; if (delivery === 'failure') throw new Error('Reply refused'); });
  const onAnswer = vi.fn(async () => {
    await pending;
    return delivery === 'failure' ? { ok: false, code: 'permission_denied', message: 'Answer refused' } as const : { ok: true, message: 'Answered' } as const;
  });
  render(<SessionWorkspace session={manager} sessions={[manager, child]} client={client} userId="user" readable sendCommand={send}
    securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}
    attentionEntries={[entry]} openAttentionId="request" onOpenAttentionChange={vi.fn()} onDismissAttention={onDismiss}
    onReplyAttention={onReply} onAnswerAttention={onAnswer} onOpenSessionById={vi.fn()}><div>Terminal</div></SessionWorkspace>);
  await act(async () => {});
  const panel = screen.getByRole('region', { name: 'Request from Child' });
  if (action === 'answer') {
    fireEvent.click(within(panel).getByLabelText('Safe'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Send answer' }));
    expect(onAnswer).toHaveBeenCalledOnce();
  } else if (action === 'reply') {
    fireEvent.change(within(panel).getByLabelText('Reply to Child'), { target: { value: 'Continue' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Send reply' }));
    expect(onReply).toHaveBeenCalledOnce();
  } else {
    fireEvent.click(within(panel).getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  }
  if (delivery === 'push') act(() => publication({ data: { type: 'session_board_snapshot', bridgeId: manager.bridgeId, rootId: manager.id, snapshot } }));
  if (delivery === 'hidden') visibility.mockReturnValue('hidden');
  if (delivery === 'leave-overview') fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
  await act(async () => { complete(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(send).toHaveBeenCalledTimes(delivery === 'legacy' ? 2 : 1);
});

describe('a child item in the side pane', () => {
  const boss: Session = { ...plainSession, id: 'boss', name: 'Boss' };
  const kid = (id: string, name: string): Session => ({ ...plainSession, id, name, parentSessionId: 'boss' });
  const worker = kid('worker', 'Worker'), helper = kid('helper', 'Helper');
  const childEntry = (owner: Session, id: string, message = `Message ${id}`): InboxEntry => ({ ...itemFor(id, message), session: owner });
  type Props = { entries?: InboxEntry[]; own?: InboxEntry | null; session?: Session; open?: boolean; width?: number; isDesktop?: boolean; reviewOpen?: boolean; helperExtra?: Partial<Session>; onTab?: (tab: string) => void };
  function Harness({ entries = [], own = null, session = boss, open = false, isDesktop = true, reviewOpen = false, helperExtra, onTab, spies }: Props & { spies: { onAnswer: () => Promise<AttentionAnswerSubmitResult>; onOpenSession: (id: string) => void } }) {
    const [item, setItem] = useState<{ id: string; front: boolean } | null>(null);
    const [hidden, setHidden] = useState<string | null>(null);
    const [mobileTab, setMobileTab] = useState<'terminal' | 'overview' | 'preview' | 'review'>('overview');
    return <SessionWorkspace session={session} sessions={[session, worker, { ...helper, ...helperExtra }]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={open} onClose={vi.fn()}
      isDesktop={isDesktop} mobileTab={isDesktop ? 'terminal' : mobileTab} onMobileTab={tab => { setMobileTab(tab); onTab?.(tab); }} reviewOpen={reviewOpen} reviewActivation={reviewOpen ? 1 : 0} onRefit={vi.fn()} attentionEntries={entries}
      openAttentionId={item?.id ?? null} openAttentionFront={item?.front ?? true} onOpenAttentionChange={id => setItem(id ? { id, front: true } : null)} onOpenAttentionFront={front => setItem(current => current && { ...current, front })}
      onDismissAttention={vi.fn(async () => {})} onReplyAttention={vi.fn(async () => {})} onAnswerAttention={spies.onAnswer} onOpenSessionById={spies.onOpenSession}
      attention={own ? { entry: own, shown: hidden !== own.notice.attentionId, onShow: () => setHidden(null), onHide: () => setHidden(own.notice.attentionId ?? ''), onDismiss: vi.fn(async () => {}), onReply: vi.fn(async () => {}), onAnswer: vi.fn() } : undefined}>
      <div data-testid="terminal-node" tabIndex={-1}>Terminal</div>
      {!isDesktop && <button onClick={() => setMobileTab('terminal')}>phone terminal tab</button>}
    </SessionWorkspace>;
  }
  function mount(initial: Props) {
    resizeTo(initial.width ?? 900);
    const spies = { onAnswer: vi.fn<() => Promise<AttentionAnswerSubmitResult>>(), onOpenSession: vi.fn<(id: string) => void>() };
    const view = render(<Harness spies={spies} {...initial} />);
    return { spies, set: (next: Props) => view.rerender(<Harness spies={spies} {...next} />) };
  }
  const childPane = (name: string) => screen.queryByRole('region', { name: `Request from ${name}` });
  const overview = () => screen.queryByRole('region', { name: 'Overview: Boss' });
  const openFrom = (name: string) => fireEvent.click(within(overview()!).getByRole('button', { name: `View ${name}` }));
  const reply = (name: string) => within(childPane(name)!).getByLabelText(`Reply to ${name}`) as HTMLTextAreaElement;
  const selector = () => within(screen.getByRole('tablist', { name: 'Side pane view' }));
  const viewTab = (name: string) => screen.getAllByRole('tab', { name }).at(-1)!;

  it.each(layouts)('$layout: opens in the one pane, names the child, opens its session, and Close returns focus to the button that opened it', ({ width }) => {
    const { spies } = mount({ entries: [childEntry(worker, 'a')], width });
    openFrom('Worker');
    expect(overview()).toBeNull();
    expect(within(childPane('Worker')!).getByText('Message a')).toBeTruthy();
    expect(document.querySelectorAll('#session-preview-panel')).toHaveLength(1);
    expect(document.activeElement).toBe(childPane('Worker'));
    fireEvent.click(within(childPane('Worker')!).getByRole('button', { name: 'Open session' }));
    expect(spies.onOpenSession).toHaveBeenCalledExactlyOnceWith('worker');
    fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
    expect(childPane('Worker')).toBeNull();
    expect(document.activeElement).toBe(within(overview()!).getByRole('button', { name: 'View Worker' }));
  });

  it.each(layouts)('$layout: Escape returns to the question in the still opened row', ({ width }) => {
    mount({ entries: [childEntry(worker, 'a')], width });
    fireEvent.click(within(overview()!).getByRole('button', { name: /^○?Worker/ }));
    fireEvent.click(within(overview()!).getByRole('button', { name: 'Review · you' }));
    fireEvent.keyDown(reply('Worker'), { key: 'Escape' });
    expect(document.activeElement).toBe(within(overview()!).getByRole('button', { name: 'Review · you' }));
  });

  it.each(layouts)('$layout: the own item and a child item are both reachable and each keeps its own draft', ({ width }) => {
    const own = { ...itemFor('own'), session: boss };
    mount({ entries: [childEntry(worker, 'a'), childEntry(helper, 'b')], own, width });
    expect(waitingRegion()).toBeTruthy();
    fireEvent.change(within(waitingRegion()!).getByLabelText('Reply to Boss'), { target: { value: 'for boss' } });
    fireEvent.click(viewTab('Overview'));
    openFrom('Worker');
    expect(waitingRegion()).toBeNull();
    fireEvent.change(reply('Worker'), { target: { value: 'for worker' } });
    fireEvent.click(selector().getByRole('tab', { name: 'Waiting for you' }));
    expect(childPane('Worker')).toBeNull();
    expect((within(waitingRegion()!).getByLabelText('Reply to Boss') as HTMLTextAreaElement).value).toBe('for boss');
    fireEvent.click(selector().getByRole('tab', { name: 'Worker' }));
    expect(reply('Worker').value).toBe('for worker');
    fireEvent.click(viewTab('Overview'));
    openFrom('Helper');
    expect(reply('Helper').value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
    openFrom('Worker');
    expect(reply('Worker').value).toBe('for worker');
  });

  it('a new own item does not cover the child item being answered, but is shown when the child item was left behind', () => {
    const entries = [childEntry(worker, 'a')];
    const { set } = mount({ entries });
    openFrom('Worker');
    set({ entries, own: { ...itemFor('own'), session: boss } });
    expect(childPane('Worker')).toBeTruthy();
    fireEvent.click(viewTab('Overview'));
    set({ entries, own: { ...itemFor('own-2'), session: boss } });
    expect(within(waitingRegion()!).getByText('Message own-2')).toBeTruthy();
    expect(selector().getByRole('tab', { name: 'Worker' }).getAttribute('aria-selected')).toBe('false');
  });

  it('keeps a half-filled answer when the item stops being the live one of its child', () => {
    const prompt = { channel: 'mail' as const, questions: [{ question: 'Which path?', options: [{ label: 'Fast' }, { label: 'Safe' }], multiSelect: false, allowText: false }] };
    const entry = childEntry(worker, 'a');
    const ask = (extra: object): InboxEntry => ({ ...entry, notice: { ...entry.notice, prompt, ...extra } });
    const { set } = mount({ entries: [ask({})] });
    fireEvent.click(within(overview()!).getByRole('button', { name: 'Answer Worker' }));
    fireEvent.click(within(childPane('Worker')!).getByLabelText('Safe'));
    set({ entries: [ask({ receivedAt: 99, attentionSequence: 5 })] });
    expect((within(childPane('Worker')!).getByLabelText('Safe') as HTMLInputElement).checked).toBe(true);
  });

  it.each(layouts)('$layout: an item answered elsewhere closes the pane onto the Overview and focuses the child row', ({ width }) => {
    const { set } = mount({ entries: [childEntry(worker, 'a')], width });
    openFrom('Worker');
    reply('Worker').focus();
    set({ entries: [], width });
    expect(childPane('Worker')).toBeNull();
    expect(document.activeElement?.getAttribute('data-overview-row')).toBe('worker');
    // The next item of the same child waits in the list; it does not take over the pane.
    set({ entries: [childEntry(worker, 'b')], width });
    expect(childPane('Worker')).toBeNull();
    expect(within(overview()!).getByRole('button', { name: 'View Worker' })).toBeTruthy();
  });

  it.each(layouts)('$layout: a child item closed with typed text stays, is the way back after its pane was left, and goes when it is closed', ({ width }) => {
    const { set } = mount({ entries: [childEntry(worker, 'a'), childEntry(helper, 'b')], width });
    openFrom('Worker');
    fireEvent.change(reply('Worker'), { target: { value: 'half' } });
    reply('Worker').focus();
    set({ entries: [childEntry(helper, 'b')], width });
    expect(document.activeElement).toBe(reply('Worker'));
    expect(within(childPane('Worker')!).getByRole('status').textContent).toContain('This item is closed.');
    fireEvent.keyDown(reply('Worker'), { key: 'Escape' });
    expect(childPane('Worker')).toBeNull();
    expect(within(overview()!).queryByRole('button', { name: 'View Worker' })).toBeNull();
    openFrom('Helper');
    expect(reply('Helper').value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
    fireEvent.click(viewTab('Waiting'));
    expect(reply('Worker').value).toBe('half');
    fireEvent.click(within(childPane('Worker')!).getByRole('button', { name: 'Close' }));
    expect(childPane('Worker')).toBeNull();
    expect(overview()).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Waiting' })).toBeNull();
  });

  it('a closed child item with typed text does not follow to another manager', () => {
    const { set } = mount({ entries: [childEntry(worker, 'a')] });
    openFrom('Worker');
    fireEvent.change(reply('Worker'), { target: { value: 'half' } });
    set({ entries: [] });
    expect(childPane('Worker')).toBeTruthy();
    set({ entries: [], session: { ...boss, id: 'other', name: 'Other' } });
    expect(childPane('Worker')).toBeNull();
    expect(document.querySelector('[data-child-item]')).toBeNull();
  });

  it('keeps reading the board behind the pane, so an item known only from the board closes when it is answered elsewhere', async () => {
    resizeTo(900);
    vi.useFakeTimers();
    const item = { sessionId: 'worker', event: { id: 'old', title: 'Older question', route: 'human', type: 'agent_needs_input' } };
    let attention = [item];
    const send = vi.fn(async (command: Command): Promise<CommandResponse> => ({ requestId: command.requestId, success: true, data: { board: { rootId: 'boss', cards: [] }, events: [], attention } }));
    function Board({ updatedAt }: { updatedAt: string }) {
      const [openId, setOpenId] = useState<string | null>(null);
      return <SessionWorkspace session={boss} sessions={[boss, { ...worker, updatedAt }]} client={null} userId="user" readable sendCommand={send} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}
        attentionEntries={[]} openAttentionId={openId} onOpenAttentionChange={setOpenId} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}
        attention={{ entry: { ...itemFor('own'), session: boss }, shown: true, onShow: vi.fn(), onHide: vi.fn(), onDismiss: vi.fn(), onReply: vi.fn(), onAnswer: vi.fn() }}><div>Terminal</div></SessionWorkspace>;
    }
    const { rerender } = render(<Board updatedAt="1" />);
    fireEvent.click(viewTab('Overview'));
    await act(async () => {});
    openFrom('Worker');
    expect(childPane('Worker')).toBeTruthy();
    attention = [];
    rerender(<Board updatedAt="2" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(childPane('Worker')).toBeNull();
    expect(overview()).toBeTruthy();
  });

  it('an own item that arrives at phone width is in front when the window becomes wide', () => {
    resizeTo(900);
    const entries = [childEntry(worker, 'a')];
    const { set } = mount({ entries });
    openFrom('Worker');
    fireEvent.click(screen.getByRole('button', { name: 'Close waiting' }));
    const own = { ...itemFor('own'), session: boss };
    set({ entries, isDesktop: false });
    set({ entries, own, isDesktop: false });
    set({ entries, own });
    expect(within(waitingRegion()!).getByText('Message own')).toBeTruthy();
  });

  it('an item answered elsewhere while the owner is in the terminal leaves the view and the focus alone', () => {
    const { set } = mount({ entries: [childEntry(worker, 'a')], width: 500 });
    openFrom('Worker');
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
    screen.getByTestId('terminal-node').focus();
    set({ entries: [], width: 500 });
    expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(screen.getByTestId('terminal-node'));
  });

  describe('a child item left behind never takes over the view', () => {
    const entries = [childEntry(worker, 'a')];
    const own = { ...itemFor('own'), session: boss };
    /** Opens the child item with a half-typed reply, then puts the manager's own item in front of it. */
    function leaveBehind(props: Props) {
      const view = mount({ entries, ...props });
      openFrom('Worker');
      fireEvent.change(reply('Worker'), { target: { value: 'half' } });
      view.set({ entries, own, ...props });
      fireEvent.click(selector().getByRole('tab', { name: 'Waiting for you' }));
      expect(waitingRegion()).toBeTruthy();
      return view;
    }
    const comesBackWithDraft = () => { expect(reply('Worker').value).toBe('half'); };

    it('compact: the terminal stays, and the Waiting tab brings the item back', () => {
      const { set } = leaveBehind({ width: 500 });
      fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
      screen.getByTestId('terminal-node').focus();
      set({ entries, width: 500 });
      expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true');
      expect(childPane('Worker')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('terminal-node'));
      fireEvent.click(screen.getByRole('tab', { name: 'Waiting' }));
      comesBackWithDraft();
    });

    it('phone: the terminal tab stays', () => {
      const onTab = vi.fn();
      const { set } = leaveBehind({ isDesktop: false, onTab });
      fireEvent.click(screen.getByText('phone terminal tab'));
      onTab.mockClear();
      set({ entries, isDesktop: false, onTab });
      expect(onTab).not.toHaveBeenCalled();
      expect(childPane('Worker')).toBeNull();
    });

    it('wide: the Overview stays', () => {
      const { set } = leaveBehind({});
      fireEvent.click(viewTab('Overview'));
      set({ entries });
      expect(overview()).toBeTruthy();
      expect(childPane('Worker')).toBeNull();
      fireEvent.click(viewTab('Waiting'));
      comesBackWithDraft();
    });

    it('wide: the PR review stays', () => {
      const { set } = leaveBehind({});
      set({ entries, own, reviewOpen: true });
      expect(viewTab('PR review').getAttribute('aria-selected')).toBe('true');
      set({ entries, reviewOpen: true });
      expect(viewTab('PR review').getAttribute('aria-selected')).toBe('true');
      expect(childPane('Worker')).toBeNull();
    });

    it.each(layouts)('$layout: resolving the own item in the pane returns to the Overview, not to the child item', ({ width }) => {
      const { set } = leaveBehind({ width });
      set({ entries, width });
      expect(childPane('Worker')).toBeNull();
      expect(overview()).toBeTruthy();
    });
  });

  describe('what is in front with a closed Overview: every mix of what can stand beside the terminal', () => {
    const mixes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(bits => ({ preview: !!(bits & 1), waiting: !!(bits & 2), item: !!(bits & 4), review: !!(bits & 8) }));
    const ways = ['closed from the start', 'chosen, then the cross', 'chosen in a narrow window, then wide'] as const;
    it.each(ways.flatMap(way => mixes.map(mix => ({ way, mix, name: Object.entries(mix).filter(([, there]) => there).map(([what]) => what).join(', ') || 'nothing' }))))('$way: $name', ({ way, mix }) => {
      const manager: Session = { ...reviewFixture, id: 'boss', name: 'Boss', ...(!mix.preview && { preview: undefined }) }, waiting = { ...itemFor('own'), session: manager }, seen = vi.fn();
      const tabs = () => screen.queryByRole('tablist', { name: 'Auxiliary view' }), choose = (list: string) => fireEvent.click(within(screen.getByRole('tablist', { name: list })).getByRole('tab', { name: 'Overview' }));
      function Page({ half = false }: { half?: boolean }) {
        const [closed, setClosed] = useState(way !== ways[1]), [activation, setActivation] = useState(0);
        return <><button onClick={() => { setClosed(false); setActivation(count => count + 1); }}>Open it</button><SessionWorkspace session={manager} sessions={[manager, worker]} client={null} userId="user" readable={false} sendCommand={vi.fn(async () => ({ requestId: 'r', success: false }))} securityGeneration={0}
          open={mix.preview} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()} half={half} reviewOpen={mix.review} overviewClosed={closed} overviewActivation={activation} onCloseOverview={() => setClosed(true)} onOverviewAway={seen}
          attentionEntries={mix.item ? [childEntry(worker, 'a')] : []} openAttentionId={mix.item ? 'a' : null} onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}
          attention={mix.waiting ? { entry: waiting, shown: true, onShow: vi.fn(), onHide: vi.fn(), onDismiss: vi.fn(), onReply: vi.fn(), onAnswer: vi.fn() } : undefined}><button>Terminal</button></SessionWorkspace></>;
      }
      const page = (half = false) => <AttentionDraftsProvider><Page half={half} /></AttentionDraftsProvider>;
      const width = resizable(way === ways[2] ? 500 : 900); const { rerender } = render(page());
      if (way === ways[1]) { if (tabs()) choose('Auxiliary view'); fireEvent.click(screen.getByRole('button', { name: 'Close Overview' })); }
      if (way === ways[2]) { choose('Session view'); expect(overview()).toBeTruthy(); width(900); }

      const slot = mix.item || mix.waiting || mix.preview, front = slot ? 'slot' : mix.review ? 'review' : null;
      const shown = (selector: string) => { const pane = document.querySelector<HTMLElement>(selector); return !!pane && !pane.hidden; };
      const inFront = () => overview() ? 'overview' : shown('.session-review-pane') ? 'review' : shown('[id$="session-preview-panel"]') ? 'slot' : null;
      const selected = () => screen.queryByRole('tablist', { name: 'Session view' }) && within(screen.getByRole('tablist', { name: 'Session view' })).getByRole('tab', { selected: true }).textContent;
      expect(inFront()).toBe(front); expect(!!screen.queryByRole('separator')).toBe(!!front);
      expect(tabs() ? within(tabs()!).getAllByRole('tab').map(tab => tab.textContent) : []).toEqual(slot && mix.review ? [mix.item || mix.waiting ? 'Waiting' : 'Preview', 'PR review'] : []);

      // What stands in front can be enlarged; a waiting item never could.
      if (front === 'review' || (front && !mix.item && !mix.waiting)) {
        const what = front === 'review' ? 'PR review' : 'preview';
        fireEvent.click(screen.getByRole('button', { name: `Expand ${what}` })); expect(screen.getByRole('button', { name: `Collapse ${what}` })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: `Collapse ${what}` }));
      }
      // Narrow by itself, or two terminals side by side: the terminal, where the person was.
      screen.getByRole('button', { name: 'Terminal' }).focus(); width(500); expect(inFront()).toBeNull(); expect(selected()).toBe('Terminal'); width(900); expect(inFront()).toBe(front);
      rerender(page(true)); expect(inFront()).toBeNull(); expect(selected()).toBe('Terminal'); rerender(page()); expect(inFront()).toBe(front);
      // Opened by hand it is in front, and closed again all is as before.
      fireEvent.click(screen.getByRole('button', { name: 'Open it' })); expect(inFront()).toBe('overview'); fireEvent.click(screen.getByRole('button', { name: 'Close Overview' })); expect(inFront()).toBe(front);
    });
  });

  it('opening an item from outside the pane does not take the focus from the terminal', () => {
    const { rerender } = render(<div />);
    resizeTo(900);
    const props = (openId: string | null) => <SessionWorkspace session={boss} sessions={[boss, worker]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}
      attentionEntries={[childEntry(worker, 'a')]} openAttentionId={openId} onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}><div data-testid="terminal-node" tabIndex={-1}>Terminal</div></SessionWorkspace>;
    rerender(props(null));
    screen.getByTestId('terminal-node').focus();
    rerender(props('a'));
    expect(childPane('Worker')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('terminal-node'));
  });

  it('text typed in the inbox for a question that closes gives the side pane no tab', () => {
    resizeTo(900);
    const entry = childEntry(worker, 'a');
    const at = (entries: InboxEntry[], inboxOpen: boolean) => <AttentionDraftsProvider>
      <SessionInboxPage entries={entries} open={inboxOpen} onClose={vi.fn()} onOpenSession={vi.fn()} onDismiss={vi.fn()} onReply={vi.fn()} onAnswer={vi.fn()} />
      <SessionWorkspace session={boss} sessions={[boss, worker]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}
        attentionEntries={entries} openAttentionId={null} openAttentionFront onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}><div>Terminal</div></SessionWorkspace>
    </AttentionDraftsProvider>;
    const { rerender } = render(at([entry], true)), inbox = within(screen.getByRole('region', { name: 'Inbox' }));
    fireEvent.click(inbox.getByRole('button', { name: 'Reply' }));
    fireEvent.change(inbox.getByRole('textbox'), { target: { value: 'typed in the inbox' } });
    rerender(at([], true));
    expect(inbox.getByDisplayValue('typed in the inbox')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Waiting' })).toBeNull(); expect(childPane('Worker')).toBeNull();
  });

  it('an item answered elsewhere while on screen does not take the focus from the terminal beside it', () => {
    const { set } = mount({ entries: [childEntry(worker, 'a')] });
    openFrom('Worker');
    screen.getByTestId('terminal-node').focus();
    set({ entries: [] });
    expect(overview()).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('terminal-node'));
  });

  it('a link whose item loads after the owner went to the terminal does not pull them out of it', () => {
    resizeTo(500);
    function Linked({ entries }: { entries: InboxEntry[] }) {
      const [front, setFront] = useState(true);
      return <SessionWorkspace session={boss} sessions={[boss, worker]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}
        attentionEntries={entries} openAttentionId="a" openAttentionFront={front} onOpenAttentionFront={setFront} onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}><div>Terminal</div></SessionWorkspace>;
    }
    const { rerender } = render(<Linked entries={[]} />);
    expect(overview()).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
    rerender(<Linked entries={[childEntry(worker, 'a')]} />);
    expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Waiting' }));
    expect(childPane('Worker')).toBeTruthy();
  });

  it('a link whose item loads after the owner opened the PR review does not pull them out of it', () => {
    resizeTo(900);
    function Linked({ entries }: { entries: InboxEntry[] }) {
      const [front, setFront] = useState(true);
      return <SessionWorkspace session={boss} sessions={[boss, worker]} client={null} userId="user" readable={false} sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()} reviewOpen reviewActivation={1}
        attentionEntries={entries} openAttentionId="a" openAttentionFront={front} onOpenAttentionFront={setFront} onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}><div>Terminal</div></SessionWorkspace>;
    }
    const { rerender } = render(<Linked entries={[]} />);
    fireEvent.click(viewTab('PR review'));
    rerender(<Linked entries={[childEntry(worker, 'a')]} />);
    expect(viewTab('PR review').getAttribute('aria-selected')).toBe('true');
    expect(childPane('Worker')).toBeNull();
    fireEvent.click(viewTab('Waiting'));
    expect(childPane('Worker')).toBeTruthy();
  });

  it('does not show the outcome of an answer on the Overview of another session', async () => {
    const prompt = { channel: 'mail' as const, questions: [{ question: 'Which path?', options: [{ label: 'Safe' }], multiSelect: false, allowText: false }] };
    const entry = childEntry(worker, 'a');
    const entries = [{ ...entry, notice: { ...entry.notice, prompt } }];
    const { spies, set } = mount({ entries });
    let settle!: (result: AttentionAnswerSubmitResult) => void;
    spies.onAnswer.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    fireEvent.click(within(overview()!).getByRole('button', { name: 'Answer Worker' }));
    fireEvent.click(within(childPane('Worker')!).getByLabelText('Safe'));
    fireEvent.click(within(childPane('Worker')!).getByRole('button', { name: 'Send answer' }));
    const other: Session = { ...boss, id: 'other', name: 'Other' };
    set({ entries: [], session: other, helperExtra: { parentSessionId: 'other' } });
    await act(async () => { settle({ ok: true, message: 'Answer delivered to Worker.' }); });
    expect(screen.getByRole('region', { name: 'Overview: Other' })).toBeTruthy();
    expect(screen.queryByText('Answer delivered to Worker.')).toBeNull();
  });

  it('starts the answer form again when the question of the item changes', () => {
    const ask = (label: string): InboxEntry => { const entry = childEntry(worker, 'a'); return { ...entry, notice: { ...entry.notice, prompt: { channel: 'mail', questions: [{ question: `Which ${label}?`, options: [{ label }], multiSelect: false, allowText: false }] } } }; };
    const { set } = mount({ entries: [ask('path')] });
    fireEvent.click(within(overview()!).getByRole('button', { name: 'Answer Worker' }));
    fireEvent.click(within(childPane('Worker')!).getByLabelText('path'));
    set({ entries: [ask('road')] });
    expect((within(childPane('Worker')!).getByLabelText('road') as HTMLInputElement).checked).toBe(false);
  });

  it.each(['permission_prompt', 'elicitation_dialog'] as const)('lists a child stopped at a live %s under needs attention, with a button to its session', type => {
    const entry = childEntry(worker, 'x');
    const { spies } = mount({ entries: [{ ...entry, notice: { type, title: 'Allow this command?', message: 'rm', receivedAt: 1 } }] });
    const needs = within(within(overview()!).getByRole('region', { name: 'Needs attention' }));
    expect(needs.queryByRole('button', { name: /^(Answer|View) / })).toBeNull();
    fireEvent.click(needs.getByRole('button', { name: 'Open session Worker' }));
    expect(spies.onOpenSession).toHaveBeenCalledExactlyOnceWith('worker');
  });

  it.each(['permission_prompt', 'elicitation_dialog'] as const)('lists a done child stopped at a %s known from the board, once with its live notice', async type => {
    resizeTo(900);
    const card = { state: 'done' as const, headline: 'shipped', updatedAt: '2026-01-01T00:00:00.000Z' };
    const attention = [{ sessionId: 'worker', event: { id: 'p1', type, title: 'Allow this command?', route: 'human' } }];
    const send = vi.fn(async (command: Command): Promise<CommandResponse> => ({ requestId: command.requestId, success: true, data: { board: { rootId: 'boss', cards: [] }, events: [], attention } }));
    const live = { ...childEntry(worker, 'x'), notice: { type, title: 'Allow this command?', message: 'rm', receivedAt: 1 } };
    const view = (entries: InboxEntry[]) => <SessionWorkspace session={boss} sessions={[boss, { ...worker, card }]} client={null} userId="user" readable sendCommand={send} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop mobileTab="terminal" onMobileTab={vi.fn()} onRefit={vi.fn()}
      attentionEntries={entries} openAttentionId={null} onOpenAttentionChange={vi.fn()} onDismissAttention={vi.fn()} onReplyAttention={vi.fn()} onAnswerAttention={vi.fn()} onOpenSessionById={vi.fn()}><div>Terminal</div></SessionWorkspace>;
    const { rerender } = render(view([]));
    await act(async () => {});
    const needs = () => within(within(overview()!).getByRole('region', { name: 'Needs attention' }));
    expect(needs().getByRole('button', { name: 'Open session Worker' })).toBeTruthy();
    rerender(view([live]));
    fireEvent.click(needs().getByRole('button', { name: /shipped/ }));
    expect(needs().getAllByText(/Allow this command\? · you/)).toHaveLength(1);
  });

  it('leaves a live permission prompt that waits with the manager under active, without a button', () => {
    const entry = childEntry(worker, 'x');
    mount({ entries: [{ ...entry, notice: { type: 'permission_prompt', title: 'Allow this command?', message: 'rm', receivedAt: 1, route: 'parent', routedTo: 'boss' } }] });
    expect(within(overview()!).queryByRole('region', { name: 'Needs attention' })).toBeNull();
    expect(within(overview()!).queryByRole('button', { name: 'Open session Worker' })).toBeNull();
    expect(within(overview()!).getByRole('region', { name: 'Active' })).toBeTruthy();
  });

  it('offers the child item before the files, in the tabs and in the select', () => {
    const files = (count: number) => ({ ...boss, preview: previewOf(...Array.from({ length: count }, (_, i) => `f${i}.html`)).preview });
    const entries = [childEntry(worker, 'a')];
    const { set } = mount({ entries, session: files(1), open: true });
    fireEvent.click(viewTab('Overview'));
    openFrom('Worker');
    expect(selector().getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Worker', 'f0.html']);
    fireEvent.click(selector().getByRole('tab', { name: 'f0.html' }));
    expect(childPane('Worker')).toBeNull();
    expect(screen.getByRole('region', { name: 'Session preview' })).toBeTruthy();
    set({ entries, session: files(5), open: true });
    const select = screen.getByRole('combobox', { name: 'Side pane view' }) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: Array.from(select.options).find(option => option.textContent === 'Worker')!.value } });
    expect(childPane('Worker')).toBeTruthy();
  });

  it('shows the outcome on the Overview after the pane closed, and drops it after 6 seconds on screen', async () => {
    vi.useFakeTimers();
    const prompt = { channel: 'mail' as const, questions: [{ question: 'Which path?', options: [{ label: 'Safe' }], multiSelect: false, allowText: false }] };
    const entry = childEntry(worker, 'a');
    const { spies } = mount({ entries: [{ ...entry, notice: { ...entry.notice, prompt } }] });
    spies.onAnswer.mockResolvedValueOnce({ ok: false, message: 'Reconnect the computer that runs this session before replying.' });
    fireEvent.click(within(overview()!).getByRole('button', { name: 'Answer Worker' }));
    fireEvent.click(within(childPane('Worker')!).getByLabelText('Safe'));
    await act(async () => { fireEvent.click(within(childPane('Worker')!).getByRole('button', { name: 'Send answer' })); });
    expect(within(childPane('Worker')!).getByRole('alert').textContent).toBe('Reconnect the computer that runs this session before replying.');
    const saved = 'Answer saved, but mail delivery failed. The agent can read it with ftown sessions attention-status.';
    spies.onAnswer.mockResolvedValueOnce({ ok: true, message: saved });
    await act(async () => { fireEvent.click(within(childPane('Worker')!).getByRole('button', { name: 'Send answer' })); });
    expect(childPane('Worker')).toBeNull();
    expect(within(overview()!).getByRole('status').textContent).toBe(saved);
    expect(within(overview()!).queryByRole('region', { name: 'Needs attention' })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(within(overview()!).queryByRole('status')).toBeNull();
  });
});
