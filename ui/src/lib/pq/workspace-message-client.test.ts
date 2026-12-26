import { expect, it, vi } from 'vitest';
import { generateEndpoint } from '@security/crypto';
import type { CommandResponse } from '@/types';
import { LocalBrowserClient } from '../local-browser-client';
import { SecureEndpointRuntime } from '../secure-endpoint-runtime';
import { WorkspaceMessageClient } from './workspace-message-client';

async function fixture(ownerId = '00000000-0000-4000-8000-000000000001') {
  const runtime = new SecureEndpointRuntime(await generateEndpoint(ownerId, 'browser'), []);
  const workspace = new WorkspaceMessageClient(runtime);
  async function bridge(bridgeId: string) {
    const { endpoint } = await generateEndpoint(ownerId, 'bridge');
    const child = new LocalBrowserClient({ bridgeId, port: 1234 }, { bridgeId, ownerId, endpoint, userId: ownerId,
      relayUserId: ownerId, localPort: 1234, hostname: bridgeId, protocolVersion: 1, version: 1 }, () => {}, () => {}, undefined, runtime);
    vi.spyOn(child, 'presence').mockReturnValue({ clients: { [bridgeId]: { connInfo: { bridgeId, hostname: bridgeId, localPort: 1234, connectedAt: '' } } } });
    const command = vi.spyOn(child, 'command').mockImplementation(async request => ({
      requestId: request.requestId, success: true, data: { sessions: [] },
    }));
    return { child, command };
  }
  const rpc = workspace.newSubscription(`commands:rpc#${ownerId}`);
  const replies: CommandResponse[] = [];
  rpc.on('publication', ctx => replies.push((ctx.data as { response: CommandResponse }).response));
  rpc.subscribe();
  return { workspace, rpc, bridge, replies };
}

it('attributes simultaneous empty snapshots to each ready owner and tears down removed subscriptions', async () => {
  const { workspace, rpc, bridge, replies } = await fixture();
  const [a, b] = await Promise.all([bridge('a'), bridge('b')]);
  const ready = vi.fn();
  rpc.on('subscribed', ready);
  workspace.add(a.child);
  workspace.add(b.child);
  await Promise.resolve();
  expect(ready.mock.calls.map(([ctx]) => ctx.readyBridgeIds)).toEqual([['a'], ['b']]);
  expect(Object.keys((await rpc.presence()).clients)).toEqual(['a', 'b']);
  await rpc.publish({ requestId: 'both', type: 'list_sessions', payload: {} });
  expect(replies).toEqual(['a', 'b'].map(bridgeId => ({ requestId: 'both', success: true, data: { sessions: [], bridgeId } })));
  expect(a.command.mock.calls[0][0].requestId).not.toBe(b.command.mock.calls[0][0].requestId);
  const channel = `sessions:updates#${workspace.securityRuntime.ownerId}`;
  const sessions = workspace.newSubscription(channel);
  const update = vi.fn();
  sessions.on('publication', update);
  sessions.subscribe();
  workspace.remove('a');
  a.child.deliver(channel, { type: 'session_update', session: { bridgeId: 'a' } });
  b.child.deliver(channel, { type: 'session_update', session: { bridgeId: 'a' } });
  expect(update).not.toHaveBeenCalled();
  b.child.deliver(channel, { type: 'session_update', session: { bridgeId: 'b' } });
  expect(update).toHaveBeenCalledTimes(1);
  expect(Object.keys((await rpc.presence()).clients)).toEqual(['b']);
  workspace.dispose();
  expect(b.child.getSubscription(channel)).toBeNull();
});

it('never retargets an in-flight mutation across reconnection or accepts a foreign workspace', async () => {
  const { workspace, rpc, bridge, replies } = await fixture();
  const [a, replacement, b] = await Promise.all([bridge('a'), bridge('a'), bridge('b')]);
  workspace.add(a.child);
  workspace.add(b.child);
  const command = { type: 'stop_session', requestId: 'stop', payload: { sessionId: 'one', bridgeId: 'a' } };
  const pending = rpc.publish(command);
  workspace.remove('a');
  workspace.add(replacement.child);
  await expect(pending).rejects.toThrow(/connection to the computer was interrupted/);
  expect(replies).toEqual([]);
  expect(a.command).toHaveBeenCalledTimes(1);
  expect(replacement.command).not.toHaveBeenCalled();
  expect(b.command).not.toHaveBeenCalled();
  for (const payload of [{ sessionId: 'one' }, { bridgeId: 'offline' }]) {
    await expect(rpc.publish({ ...command, payload })).rejects.toThrow(/this computer is not connected/);
  }
  const other = await fixture('00000000-0000-4000-8000-000000000002');
  expect(() => other.workspace.add(a.child)).toThrow(/workspace computer context/);
  expect(() => workspace.newSubscription('events:one#foreign')).toThrow();
});

it('routes security operations to their connected owner and rejects a snapshot containing foreign rows', async () => {
  const { workspace, bridge, rpc, replies } = await fixture();
  const [a, b] = await Promise.all([bridge('a'), bridge('b')]);
  workspace.add(a.child);
  workspace.add(b.child);
  b.command.mockImplementationOnce(async cmd => ({ requestId: cmd.requestId, success: true, data: { devices: [] } }));
  await expect(workspace.executeSecurity({ type: 'security_devices', bridgeId: 'b' })).resolves.toEqual({ devices: [] });
  expect(b.command.mock.calls[0][0]).toMatchObject({ type: 'security_devices', payload: { bridgeId: 'b' } });
  workspace.remove('b');
  await expect(workspace.executeSecurity({ type: 'security_revoke', bridgeId: 'b', endpointId: 'device' })).rejects.toThrow(/unavailable/);
  expect(a.command).not.toHaveBeenCalled();
  a.command.mockImplementationOnce(async cmd => ({ requestId: cmd.requestId, success: true, data: { sessions: [{ bridgeId: 'b' }] } }));
  await rpc.publish({ type: 'list_sessions', payload: {}, requestId: 'list' });
  expect(replies).toEqual([{ requestId: 'list', success: false, error: "The computer's answer could not be read.", data: { code: 'outcome_unknown' } }]);
});

it('lets a change be repeated when the computer refused it for its update, and not when it is starting', async () => {
  const { workspace, rpc, bridge, replies } = await fixture();
  const a = await bridge('a');
  workspace.add(a.child);
  for (const reason of ['updating', undefined]) {
    a.command.mockImplementationOnce(async request => ({ requestId: request.requestId, success: false, error: 'Bridge is starting', data: { code: 'bridge_starting', retryable: true, reason } }));
    await rpc.publish({ requestId: String(reason), type: 'send_message', payload: { bridgeId: 'a' } });
    expect(replies.at(-1)!.data).toMatchObject({ code: 'bridge_starting', retryable: reason === 'updating' });
  }
  workspace.dispose();
});

it('says in plain words that the connection was interrupted', async () => {
  const { workspace, rpc, bridge, replies } = await fixture();
  const a = await bridge('a'); workspace.add(a.child);
  a.command.mockRejectedValueOnce(new Error('Carrier closed'));
  await rpc.publish({ requestId: 'r', type: 'get_project_board', payload: { bridgeId: 'a' } });
  expect(replies).toEqual([{ requestId: 'r', success: false, error: 'The connection to the computer was interrupted.', data: { code: 'outcome_unknown' } }]);
  workspace.dispose();
});
