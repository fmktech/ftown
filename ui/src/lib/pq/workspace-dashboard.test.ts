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

it('lists a fourth private-only bridge, then enables its browser route after a signed grant update', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000002';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const members = await Promise.all(['Laptop', 'Build', 'Server', 'Mac Studio'].map(async (label, index) => {
    const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { role: 'bridge' as const, bridgeId: label, label, id: endpoint.id, endpoint, publicKey: endpoint.publicKey,
      rendezvousGrantDigest: index < 3 ? endpoint.id : undefined };
  }));
  const roster: WorkspaceSnapshot = { workspaceId, head: 'initial', generation: 1, revision: 1, policy: 'strict',
    writerId: members[0].id, leaseUntil: Date.now() + 30_000, accounts: [], members: members.slice(0, 3), revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster);
  try {
    dashboard.updateRoster({ ...roster, members, head: 'added', revision: 2 });
    expect(dashboard.snapshot()).toHaveLength(4);
    expect(dashboard.snapshot()[3]).toMatchObject({ label: 'Mac Studio', online: false, privateOnly: true });
    dashboard.updateRoster({ ...roster, members: [...members.slice(0, 3), { ...members[3], rendezvousGrantDigest: members[3].id }],
      head: 'granted', revision: 3 });
    expect(dashboard.snapshot()[3]).toMatchObject({ label: 'Mac Studio', online: false, privateOnly: false });
  } finally { dashboard.dispose(); }
});
