// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BridgesDialog } from './BridgesDialog';

afterEach(cleanup);
it('shows the private computer in the total and reserves Connect for browser-reachable computers', () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const computers = ['Laptop', 'Build', 'Server', 'Mac Studio'].map((label, i) => ({
    id: label, label, online: i === 0, ready: i === 0,
    workspaceComputer: { bridgeId: label, label, online: i === 0, privateOnly: i === 3,
      path: i === 0 ? 'Encrypted relay' as const : undefined, terminalGeneration: 0 },
  }));
  const action = vi.fn();
  render(<BridgesDialog computers={computers} resources={new Map()} connect={action} create={action}
    updates={action} security={action} routing={action} instructions={action} close={action} />);
  expect(screen.getByText('1 online · 4 total')).toBeTruthy();
  expect(screen.getByText('Encrypted relay')).toBeTruthy();
  const privateComputer = within(screen.getByRole('region', { name: 'Mac Studio' }));
  expect(privateComputer.getByText('Private network only')).toBeTruthy();
  expect(privateComputer.queryByRole('button', { name: 'Connect' })).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Server' })).getByRole('button', { name: 'Connect' })).toBeTruthy();
});
