// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionBarMenu, SessionHeaderActions } from './SessionHeaderActions';

afterEach(cleanup);

const handlers = () => ({ onPreview: vi.fn(), onStop: vi.fn(), onRelaunch: vi.fn() });
const base = { running: false, relaunchLabel: null };

it('offers a reopen control only while a preview exists and is closed', () => {
  const closed = handlers();
  const { unmount } = render(<SessionHeaderActions {...base} hasPreview previewOpen={false} {...closed} />);
  const reopen = screen.getByRole('button', { name: 'Open preview' });
  fireEvent.click(reopen);
  expect(closed.onPreview).toHaveBeenCalledTimes(1);
  unmount();

  render(<SessionHeaderActions {...base} hasPreview previewOpen {...handlers()} />);
  expect(screen.queryByRole('button', { name: 'Open preview' })).toBeNull();
  cleanup();

  render(<SessionHeaderActions {...base} hasPreview={false} previewOpen={false} {...handlers()} />);
  expect(screen.queryByRole('button', { name: 'Open preview' })).toBeNull();
});

const menuProps = () => ({ ...handlers(), onReview: vi.fn(), onWaiting: vi.fn() });
const trigger = () => screen.getByRole('button', { name: 'Session details and actions' });
const itemNames = () => screen.getAllByRole('menuitem').map(item => item.textContent);

it('puts the details and every action of the phone bar behind one button', () => {
  const props = menuProps();
  render(<SessionBarMenu running relaunchLabel={null} hasPreview previewOpen={false} hasReview hasWaiting details={['linux-builder · Encrypted relay', '184.0K in · 21.4K out']} {...props} />);
  expect(screen.queryByText('linux-builder · Encrypted relay')).toBeNull();
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(trigger());
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  const menu = screen.getByRole('menu', { name: 'Session actions' });
  expect(document.getElementById(menu.getAttribute('aria-describedby')!)!.textContent).toContain('linux-builder · Encrypted relay');
  expect(screen.getByText('184.0K in · 21.4K out')).toBeTruthy();
  expect(itemNames()).toEqual(['Waiting for you', 'Open preview', 'Review pull request', 'Stop session…']);
  for (const [name, called] of [['Waiting for you', props.onWaiting], ['Open preview', props.onPreview], ['Review pull request', props.onReview], ['Stop session…', props.onStop]] as const) {
    if (!screen.queryByRole('menu')) fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name }));
    expect(called).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  }
});

it('works with the keyboard: arrows move, Escape and Tab close', () => {
  render(<SessionBarMenu running relaunchLabel={null} hasPreview previewOpen={false} details={[]} {...menuProps()} />);
  fireEvent.click(trigger());
  const focused = () => document.activeElement?.textContent;
  expect(focused()).toBe('Open preview');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); expect(focused()).toBe('Stop session…');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); expect(focused()).toBe('Open preview');
  fireEvent.keyDown(document.activeElement!, { key: 'End' }); expect(focused()).toBe('Stop session…');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull(); expect(document.activeElement).toBe(trigger());
  fireEvent.click(trigger()); fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(screen.queryByRole('menu')).toBeNull();
});

it('closes on a tap outside, but not when the terminal scrolls behind it', () => {
  render(<SessionBarMenu running relaunchLabel={null} hasPreview={false} previewOpen={false} details={[]} {...menuProps()} />);
  fireEvent.click(trigger());
  fireEvent.scroll(window); expect(screen.getByRole('menu')).toBeTruthy();
  fireEvent.pointerDown(document.body); expect(screen.queryByRole('menu')).toBeNull();
});

it('offers a relaunch for an ended session, and neither stop nor relaunch while its computer is offline', () => {
  const props = menuProps();
  const { rerender } = render(<SessionBarMenu running={false} relaunchLabel="Rerun" hasPreview={false} previewOpen={false} details={[]} {...props} />);
  fireEvent.click(trigger());
  expect(itemNames()).toEqual(['Rerun session']);
  rerender(<SessionBarMenu running={false} relaunchLabel="Rerun" hasPreview={false} previewOpen={false} offline details={[]} {...props} />);
  expect((screen.getByRole('menuitem', { name: 'Rerun session' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the keyboard in the menu when the focused entry goes away', () => {
  const props = { hasPreview: true, previewOpen: false, details: [], ...menuProps() };
  const { rerender } = render(<SessionBarMenu running relaunchLabel={null} {...props} />);
  fireEvent.click(trigger());
  fireEvent.keyDown(document.activeElement!, { key: 'End' });
  expect(document.activeElement?.textContent).toBe('Stop session…');
  rerender(<SessionBarMenu running={false} relaunchLabel="Rerun" {...props} />);
  expect(document.activeElement?.textContent).toBe('Open preview');
  // Offline disables the entry instead: a disabled button gets no key events in a browser.
  fireEvent.keyDown(document.activeElement!, { key: 'End' });
  rerender(<SessionBarMenu running={false} relaunchLabel="Rerun" offline {...props} />);
  expect(document.activeElement?.textContent).toBe('Open preview');
  rerender(<SessionBarMenu running={false} relaunchLabel="Rerun" offline {...props} hasPreview={false} />);
  expect(document.activeElement).toBe(screen.getByRole('menu'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger());
});

it('ends at the bottom of the screen, also when the phone is turned', () => {
  const height = window.innerHeight;
  const at = (innerHeight: number) => { Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight }); };
  try {
    at(375);
    render(<SessionBarMenu running relaunchLabel={null} hasPreview previewOpen={false} details={[]} {...menuProps()} />);
    vi.spyOn(trigger(), 'getBoundingClientRect').mockReturnValue({ bottom: 133, right: 667 } as DOMRect);
    fireEvent.click(trigger());
    const panel = screen.getByRole('menu').parentElement!;
    expect(panel.style.position).toBe('fixed');
    expect(panel.style.top).toBe('137px'); expect(panel.style.maxHeight).toBe('230px');
    at(667); fireEvent(window, new Event('resize'));
    expect(panel.style.maxHeight).toBe('522px');
  } finally { at(height); }
});

it('moves up when the on-screen keyboard leaves no room under the button', () => {
  const view = Object.assign(new EventTarget(), { offsetTop: 0, height: 375 });
  vi.stubGlobal('visualViewport', view);
  try {
    render(<SessionBarMenu running relaunchLabel={null} hasPreview previewOpen={false} details={[]} {...menuProps()} />);
    vi.spyOn(trigger(), 'getBoundingClientRect').mockReturnValue({ bottom: 133, right: 667 } as DOMRect);
    fireEvent.click(trigger());
    const panel = screen.getByRole('menu').parentElement!;
    expect([panel.style.top, panel.style.maxHeight]).toEqual(['137px', '230px']);
    view.height = 190; fireEvent(view as unknown as Window, new Event('resize'));
    expect([panel.style.top, panel.style.maxHeight]).toEqual(['22px', '160px']);
  } finally { vi.unstubAllGlobals(); }
});

it('Rerun says that it waits for the answer to Stop, and stays the same button with the focus', () => {
  const show = (relaunchWaits: boolean) => <><SessionHeaderActions {...base} relaunchLabel="Rerun" relaunchWaits={relaunchWaits} hasPreview={false} previewOpen={false} {...handlers()} />
    <SessionBarMenu {...base} relaunchLabel="Rerun" relaunchWaits={relaunchWaits} hasPreview={false} previewOpen={false} details={[]} {...handlers()} /></>;
  const { rerender } = render(show(false)), button = screen.getByRole('button', { name: 'Rerun' }); button.focus();
  rerender(show(true)); expect(screen.getByRole('button', { name: 'Rerun. Waiting for the answer to Stop' })).toBe(button); expect(document.activeElement).toBe(button);
  fireEvent.click(trigger()); expect(itemNames()).toEqual(['Waiting for the answer to Stop']);
});
