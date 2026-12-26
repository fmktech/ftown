import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApplicationJson, SecureEnvelope, VerifiedApplication } from '../protocol.js';
import type { BridgeSecurityService } from './security.js';
import { executeSecurePacket } from './execute.js';
import { BridgeSecurityError, BridgeStartingError } from './errors.js';
import { UpdateAdmission, UpdateResponseTicket } from '../../update-admission.js';
import { UpdateEffects } from '../../update-effects.js';

const packet = { type: 'ftown_encrypted', purpose: 'application', messageId: 'id', senderId: 'sender' } as SecureEnvelope;
const verified = { envelope: packet, principal: {}, application: { route: { kind: 'command', requestId: 'id', command: 'update_bridge', sessionId: null }, data: {
  type: 'update_bridge', requestId: 'id', payload: { bridgeId: 'bridge', operationId: 'op', targetVersion: '1.2.3' },
} } } as unknown as VerifiedApplication;
const route = { transport: 'cloud', channel: 'commands:rpc#owner', bridgeId: 'bridge', pairId: null } as const;
const response = (success: boolean): ApplicationJson => ({ type: 'command_response', response: { requestId: 'id', success, data: { bridgeId: 'bridge', operation: { id: 'op', targetVersion: '1.2.3' } } } });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('awaited sealing precedes the delivery signal and start', async () => {
  const events: string[] = []; const effects = new UpdateEffects(new UpdateAdmission());
  const security = { acceptApplication: async () => verified, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
    sealTo: async () => { await tick(); events.push('seal'); return packet; } } as unknown as BridgeSecurityService;
  await executeSecurePacket(security, packet, route, async message => { effects.attachTicket(message, new UpdateResponseTicket(() => events.push('start'), () => events.push('cancel'))); return response(true); }, undefined, effects);
  assert.deepEqual(events, ['seal']); effects.delivered('id'); await tick(); assert.deepEqual(events, ['seal', 'start']);
});

test('failed business response and asynchronous seal rejection cancel tickets', async () => {
  for (const sealReject of [false, true]) {
    let seals = 0, starts = 0, cancels = 0; const effects = new UpdateEffects(new UpdateAdmission());
    const security = { acceptApplication: async () => verified, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
      sealTo: async () => { if (sealReject && ++seals === 1) { await tick(); throw new Error('seal failed'); } return packet; } } as unknown as BridgeSecurityService;
    await executeSecurePacket(security, packet, route, async message => { effects.attachTicket(message, new UpdateResponseTicket(() => { starts++; }, () => { cancels++; })); return response(sealReject); }, undefined, effects);
    effects.delivered('id'); await tick(); assert.equal(starts, 0); assert.equal(cancels, 1);
  }
});

test('without an observer an asynchronous seal rejection retains original propagation', async () => {
  let seals = 0;
  const security = { acceptApplication: async () => verified, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
    sealTo: async () => { seals++; await tick(); throw new Error('original seal failure'); } } as unknown as BridgeSecurityService;
  await assert.rejects(executeSecurePacket(security, packet, route, async () => response(true)), /original seal failure/);
  assert.equal(seals, 1);
});

test('a Bridge is starting dispatch refusal returns a typed retryable command response', async () => {
  let sealedApplication: unknown;
  const security = { acceptApplication: async () => verified, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
    sealTo: async (_sender: string, application: unknown) => { sealedApplication = application; return packet; } } as unknown as BridgeSecurityService;
  await executeSecurePacket(security, packet, route, async () => { throw new BridgeStartingError(); });
  assert.deepEqual(sealedApplication, { type: 'application', route: { kind: 'response', requestId: 'id' },
    data: { type: 'command_response', response: { requestId: 'id', success: false, error: 'Bridge is starting', data: { code: 'bridge_starting', retryable: true } } }, mcp: null });
});

test('same-message errors outside the startup gate are not typed as bridge_starting', async () => {
  let sealedApplication: unknown;
  const security = { acceptApplication: async () => verified, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
    sealTo: async (_sender: string, application: unknown) => { sealedApplication = application; return packet; } } as unknown as BridgeSecurityService;
  await executeSecurePacket(security, packet, route, async () => { throw new Error('Bridge is starting'); });
  assert.deepEqual(sealedApplication, { type: 'application', route: { kind: 'response', requestId: 'id' },
    data: { status: 500, body: { error: 'outcome_unknown', code: 'outcome_unknown', outcomeUnknown: true } }, mcp: null });
});

test('an account security refusal retains its rejection code before dispatch', async () => {
  let sealedApplication: unknown;
  let dispatched = false;
  const security = { acceptApplication: async () => { throw new BridgeSecurityError('account_device_revoked'); },
    sealTo: async (_sender: string, application: unknown) => { sealedApplication = application; return packet; } } as unknown as BridgeSecurityService;
  await executeSecurePacket(security, packet, route, async () => { dispatched = true; return response(true); });
  assert.equal(dispatched, false);
  assert.deepEqual(sealedApplication, { type: 'application', route: { kind: 'response', requestId: 'id' },
    data: { status: 403, body: { error: 'account_device_revoked', code: 'account_device_revoked', outcomeUnknown: false } }, mcp: null });
});

test('other post-dispatch exceptions remain outcome_unknown', async () => {
  let sealedApplication: unknown;
  const security = { acceptApplication: async () => verified, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
    sealTo: async (_sender: string, application: unknown) => { sealedApplication = application; return packet; } } as unknown as BridgeSecurityService;
  await executeSecurePacket(security, packet, route, async () => { throw new Error('transport interrupted'); });
  assert.deepEqual(sealedApplication, { type: 'application', route: { kind: 'response', requestId: 'id' },
    data: { status: 500, body: { error: 'outcome_unknown', code: 'outcome_unknown', outcomeUnknown: true } }, mcp: null });
});

test('a refusal before a restart says that nothing ran: as a starting computer to pages of any version, as a 503 to HTTP callers', async () => {
  for (const [frozen, reason] of [[true, 'bridge_updating'], [false, 'bridge_starting']] as const) for (const kind of ['command', 'http'] as const) {
    let sealed: any, dispatched = false;
    const admission = new UpdateAdmission(); if (frozen) admission.freeze();
    const route_ = kind === 'command' ? { kind, command: 'send_message', requestId: 'id', sessionId: 's' } : { kind, method: 'POST', path: '/api/sessions/s/inbox', requestId: 'id' };
    const message = { ...verified, application: { type: 'application', route: route_, data: { payload: {} }, mcp: null } };
    const security = { acceptApplication: async () => message, revalidate: async () => {}, revokeSelfWithReceipt: async () => null,
      sealTo: async (_sender: string, application: unknown) => { sealed = application; return packet; } } as unknown as BridgeSecurityService;
    await executeSecurePacket(security, packet, route, async () => { dispatched = true; throw new BridgeStartingError(); }, undefined, new UpdateEffects(admission));
    assert.equal(dispatched, !frozen);
    if (kind === 'http') {
      const { error, ...body } = sealed.data.body;
      assert.equal(sealed.data.status, 503); assert.match(error, frozen ? /being updated.*try again in a minute/ : /^Bridge is starting$/);
      assert.deepEqual(body, { code: reason, retryable: true, outcomeUnknown: false });
    } else {
      const { success, error, data } = sealed.data.response;
      assert.deepEqual([success, error, data.code, data.retryable, data.reason], [false, 'Bridge is starting', 'bridge_starting', true, frozen ? 'updating' : undefined]);
    }
  }
});
