import { expect, it, vi } from 'vitest';
import { generateEndpoint } from '@security/crypto';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import type { StoredDevice } from './device-store';
import type { DeviceConnection } from './workspace-connection';
import { WorkspaceDashboard } from './workspace-dashboard';

it('retires an enrollment when a signed roster replaces a computer while its unlock prompt is open', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const browser = await generateEndpoint(workspaceId, 'browser');
  const device = { workspaceId, endpoint: browser } as StoredDevice;
  async function member(label: string): Promise<WorkspaceMember> {
    const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { label, bridgeId: 'laptop', id: endpoint.id, role: 'bridge', endpoint,
      publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id };
  }
  const original = await member('Laptop');
  const replacement = await member('New laptop');
  const roster: WorkspaceSnapshot = { workspaceId, head: 'first', generation: 1, revision: 1, policy: 'strict',
    writerId: original.id, leaseUntil: Date.now() + 30_000, accounts: [], members: [original], revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster);
  const close = vi.fn();
  const stale = { snapshot: roster, session: { unlockState: { unlocked: true } }, close } as unknown as DeviceConnection;
  try {
    dashboard.updateRoster({ ...roster, revision: 2, head: 'replacement', members: [replacement], revoked: [original.id] });
    await expect(dashboard.attach(original, stale, new AbortController())).rejects.toThrow(/roster changed/);
    expect(close).toHaveBeenCalledOnce();
    expect(dashboard.snapshot()).toMatchObject([{ bridgeId: 'laptop', label: 'New laptop', online: false }]);
    expect(dashboard.client.securityRuntime.bridge('laptop')?.endpoint.id).toBe(replacement.endpoint.id);
  } finally { dashboard.dispose(); }
});
