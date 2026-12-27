// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HostResources } from '@/lib/host-resources';
import { BridgesDialog } from './BridgesDialog';

afterEach(cleanup);
it('shows what a computer says about itself, only on its own card and while it is online', () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const sample = { sampledAt: 1, cpuPercent: 1, freeRamBytes: 1, totalRamBytes: 2, freeDiskBytes: 1 }, notice = 'To correct the record, run: npx ftown@0.30.117 setup';
  const resources = new Map<string, HostResources>([['a', { ...sample, notice }], ['b', sample], ['c', { ...sample, notice }]]), action = vi.fn();
  render(<BridgesDialog computers={[{ id: 'a', label: 'Laptop', online: true, ready: true }, { id: 'b', label: 'Build', online: true, ready: true }, { id: 'c', label: 'Away', online: false, ready: false }]}
    resources={resources} create={action} updates={action} security={action} routing={action} instructions={action} close={action} />);
  expect(screen.getAllByRole('note').map(note => note.textContent)).toEqual([notice]);
  expect(within(screen.getByRole('region', { name: 'Laptop' })).getByRole('note')).toBeTruthy();
});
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
it('names the version a computer needs to be reached without internet, when its own is older', () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const computers = ['0.30.142', '0.30.143'].map(version => ({ id: version, label: version, online: false, ready: false, update: { status: null, lastKnownVersion: version },
    workspaceComputer: { bridgeId: version, label: version, online: false, privateOnly: false, terminalGeneration: 0, localTry: { at: 1, step: 'no-address' as const } } }));
  const action = vi.fn();
  render(<BridgesDialog computers={computers} resources={new Map()} connect={action} create={action}
    updates={action} security={action} routing={action} instructions={action} close={action} />);
  expect(within(screen.getByRole('region', { name: '0.30.142' })).getByText('Without internet: this computer needs ftown 0.30.143 for that')).toBeTruthy();
  expect(within(screen.getByRole('region', { name: '0.30.143' })).getByText(/no address known yet \(/)).toBeTruthy();
});
