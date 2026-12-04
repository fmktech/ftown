import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { EndpointIdentity, EndpointPublic } from '../security/protocol.js';
import { endpointSchema } from '../security/bridge/metadata.js';
import { verifyPasskeyAssertion } from '../security/ledger/webauthn.js';
import { readWorkspace, workspaceMember } from './authority.js';
import { beginWorkspaceJoin, submitWorkspaceProof, workspaceJoinReceipt } from './enrollment.js';
import { openWorkspaceMessage, sealWorkspaceMessage } from './browser-exchange.js';
import { validBrowserOrigin } from './browser-invitation.js';

const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const invite = { inviteId: z.string().uuid(), secret };
const request = { ...invite, requestId: z.string().min(1).max(128) };
const proof = z.strictObject({ authenticatorData: z.string().max(5462), clientDataJSON: z.string().max(5462), signature: z.string().max(96) });
const commands = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('policy') }),
  z.strictObject({ op: z.literal('begin'), ...invite, member: workspaceMember, nonce: secret }),
  z.strictObject({ op: z.literal('proof'), ...request, proof }),
  z.strictObject({ op: z.literal('receipt'), ...request }),
  z.strictObject({ op: z.literal('unlock-challenge') }),
  z.strictObject({ op: z.literal('unlock'), challenge: secret, proof }),
]);
type BrowserCommand = z.infer<typeof commands>;
const packet = z.strictObject({ endpoint: endpointSchema, envelope: z.unknown() });
const UNLOCK_LIFETIME_MS = 15 * 60_000;

export class WorkspaceBrowserAccess {
  private readonly challenges = new Map<string, { endpointId: string; deadline: number }>();
  private readonly sessions = new Map<string, { until: number; deadline: number }>();

  constructor(private readonly dataDir: string, readonly origin: string, private readonly identity: EndpointIdentity,
    private readonly bridgeId: string) {
    if (!validBrowserOrigin(origin)) throw new Error('A stable secure browser origin is required');
  }

  /** The bridge policy independently checks the current roster on every operation. */
  unlocked(endpointId: string): boolean {
    const active = this.sessions.get(endpointId);
    if (!active) return false;
    if (active.until > Date.now() && active.deadline > performance.now()) return true;
    this.sessions.delete(endpointId);
    return false;
  }

  async handle(origin: string, input: unknown): Promise<unknown> {
    if (origin !== this.origin) throw new Error('Origin denied');
    const { endpoint, envelope } = packet.parse(input);
    if (endpoint.kind !== 'browser' || endpoint.ownerId !== this.identity.endpoint.ownerId) throw new Error('Browser identity required');
    const { requestId, body } = await openWorkspaceMessage(this.identity, endpoint, this.bridgeId, 'enroll', envelope);
    let reply: unknown;
    try {
      const command = commands.parse(body);
      reply = await this.run(endpoint, command);
    } catch { reply = { error: 'denied' }; }
    return sealWorkspaceMessage(this.identity, endpoint, this.bridgeId, 'enrolled', reply, requestId);
  }

  private async run(endpoint: EndpointPublic, command: BrowserCommand): Promise<unknown> {
    const state = readWorkspace(this.dataDir);
    if (!state || state.workspaceId !== endpoint.ownerId || state.leaseUntil <= Date.now()
      || !state.members.some(m => m.role === 'bridge' && m.bridgeId === this.bridgeId && m.id === this.identity.endpoint.id)) throw new Error('Unavailable workspace');
    if (state.policy !== 'standard') return { error: 'strict' };
    if (command.op === 'policy') return { result: { policy: state.policy } };

    if (command.op === 'begin') {
      if (command.member.id !== endpoint.id || command.member.role !== 'browser' || command.member.endpoint.publicKey !== endpoint.publicKey
        || command.member.origin !== this.origin || command.member.rpId !== new URL(this.origin).hostname) throw new Error('Invalid browser request');
      const { op: _op, ...body } = command;
      return { result: await beginWorkspaceJoin(this.dataDir, body) };
    }
    if (command.op === 'proof') {
      const { op: _op, ...body } = command;
      return { result: await submitWorkspaceProof(this.dataDir, body) };
    }
    if (command.op === 'receipt') {
      const { op: _op, ...body } = command;
      const receipt = await workspaceJoinReceipt(this.dataDir, body);
      if (receipt.status === 'pending') return { result: { status: 'pending' } };
      if (receipt.memberId !== endpoint.id) throw new Error('Invalid receipt');
      return { result: { status: 'approved', endpointId: endpoint.id } };
    }

    const member = state.members.find(m => m.id === endpoint.id && m.role === 'browser' && m.endpoint.publicKey === endpoint.publicKey);
    if (!member?.rpId || member.origin !== this.origin || member.rpId !== new URL(this.origin).hostname) throw new Error('Unknown browser');
    const now = performance.now();
    for (const [id, entry] of this.challenges) if (entry.deadline <= now) this.challenges.delete(id);
    if (command.op === 'unlock-challenge') {
      if (this.challenges.size >= 512) throw new Error('Busy');
      const challenge = randomBytes(32).toString('base64url');
      this.challenges.set(challenge, { endpointId: endpoint.id, deadline: now + 120_000 });
      return { result: { challenge } };
    }
    const issued = this.challenges.get(command.challenge);
    if (issued?.endpointId !== endpoint.id) throw new Error('Invalid challenge');
    this.challenges.delete(command.challenge);
    if (!await verifyPasskeyAssertion({ publicKey: member.publicKey, rpId: member.rpId, origins: [this.origin],
      challenge: Buffer.from(command.challenge, 'base64url'), signature: command.proof })) throw new Error('Invalid assertion');
    const until = Math.min(state.leaseUntil, Date.now() + UNLOCK_LIFETIME_MS);
    this.sessions.set(endpoint.id, { until, deadline: now + UNLOCK_LIFETIME_MS });
    return { result: { until } };
  }
}
