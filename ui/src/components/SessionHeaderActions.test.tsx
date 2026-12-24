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
