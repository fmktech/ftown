import type { DirectMessage } from '../../direct-transport/contract.js';
import type { ApplicationJson, InboundTransportContext, SecureEnvelope, VerifiedApplication } from '../protocol.js';
import { frameMessage } from '../../direct-transport/framing.js';
import { executeVerified } from './execute.js';
import type { SecureExecutionObserver } from './execution-observer.js';
import { scopedUpdateObserver } from '../../update-effects.js';
import { parseSecureEnvelope } from '../crypto.js';
import { BridgeSecurityService, applicationJson } from './security.js';
import { StopGate } from '../../own-stop.js';

/** How a direct channel serves dashboard commands: the bridge's secure dispatch and update observer, exactly as the relay path uses them. */
export interface DirectCommands {
  dispatch: (message: VerifiedApplication) => Promise<ApplicationJson>;
  observer?: SecureExecutionObserver;
}
/** Answers above this size are framed (direct-transport/framing.ts); smaller ones are sent as plain JSON. */
const FRAME_THRESHOLD_CHARS = 60_000;
const MAX_COMMANDS_IN_FLIGHT = 32;

/** Serial crypto per direction at the peer boundary; application frames never escape as plaintext. */
export class EncryptedPeerChannel {
  private commandsInFlight = 0;
  private inbound: Promise<void> = Promise.resolve();
  private outbound: Promise<void> = Promise.resolve();
  private endpointId: string | null = null;
  private closed = false;
  private readonly stopRevocation: () => void;
  /**
   * After a stop of this computer, opened messages wait here. A pong carries no ID, but the channel keeps order: the answer to the
   * n-th ping sent is the n-th pong. A pong from before the stop, still waiting in the socket, therefore proves nothing.
   */
  private readonly gate: StopGate<{ packet: SecureEnvelope; verified: VerifiedApplication }>;
  private pingsSent = 0;
  private pongsReceived = 0;
  /** The gate's own pings that are not answered yet: number of the ping, number of the question. */
  private readonly questions = new Map<number, number>();
  private asked = 0;
  /** Whom the answer to a ping is told, by the number of the ping. */
  private readonly answered = new Map<number, () => void>();
  constructor(private readonly security: BridgeSecurityService, private readonly route: InboundTransportContext,
    private readonly wireSend: (json: string) => void, private readonly deliver: (frame: DirectMessage, device: string) => void,
    private readonly authorized: () => void, private readonly teardown: () => void,
    private readonly commands?: DirectCommands, stops?: () => number, private readonly numberedInput = false, private readonly settles = false) {
    this.gate = new StopGate({ ask: () => {
      const question = ++this.asked;
      this.send({ kind: 'ping' }, ping => { this.questions.set(ping, question); });
    }, giveUp: () => this.teardown(), stops });
    this.stopRevocation = security.onRevoked(id => { if (id === this.endpointId) this.teardown(); });
  }
  receive(json: string): Promise<void> {
    this.inbound = this.inbound.then(async () => {
      if (this.closed) return;
      const packet = parseSecureEnvelope(JSON.parse(json));
      if (packet.purpose === 'hello') {
        if (this.endpointId && this.endpointId !== packet.senderId) throw new Error('Wrong peer');
        const response = await this.security.handleHandshake(packet, this.route);
        await this.security.policy.principal(packet.senderId, this.route);
        this.endpointId = packet.senderId;
        this.wireSend(JSON.stringify(response)); this.authorized();
        // Tell the client it may send dashboard commands here; a client that never hears this keeps them on the relay.
        if (this.commands || this.numberedInput || this.settles) this.send({ kind: 'capabilities', commands: !!this.commands, ...(this.numberedInput && { numberedInput: true, outputConfirms: true }), ...(this.settles && { settles: true }) });
        return;
      }
      if (!this.endpointId || packet.senderId !== this.endpointId) throw new Error('Unpaired peer');
      const verified = await this.security.acceptApplication(packet, this.route);
      const { route, data } = verified.application;
      if (route.kind !== 'command' && route.kind !== 'terminal') throw new Error('Invalid direct application route');
      if (route.kind === 'terminal' && (data as unknown as DirectMessage).kind === 'pong') {
        const pong = ++this.pongsReceived;
        const question = this.questions.get(pong);
        this.questions.delete(pong);
        // While messages are held it would overtake what the page sent before it, and would be taken for older than it is.
        if (!this.gate.holds) this.answered.get(pong)?.();
        this.answered.delete(pong);
        // An answer to somebody else's ping moves nothing in a terminal and goes on at once.
        if (question === undefined) await this.take(packet, verified);
        else if (question === this.asked) for (const held of this.gate.answered()) await this.take(held.packet, held.verified);
        return;
      }
      if (this.gate.passes({ packet, verified }, json.length)) await this.take(packet, verified);
    }).catch(() => { this.teardown(); });
    return this.inbound;
  }
  private async take(packet: SecureEnvelope, verified: VerifiedApplication): Promise<void> {
    if (this.closed) return;
    // Commands are answered on this channel, off the inbound chain so a slow one never holds up terminal frames.
    if (verified.application.route.kind === 'command') { this.serve(packet, verified); return; }
    await this.security.revalidate(verified.principal);
    // Nothing may be awaited between here and the write into the terminal: the check for a newer connection stands beside it.
    if (!this.closed) this.deliver(verified.application.data as unknown as DirectMessage, packet.senderId);
  }
  /** `sent` is told the number of a ping that went out, `answered` that the page has read it and everything before it. */
  send(frame: DirectMessage, sent?: (ping: number) => void, answered?: () => void): void {
    this.outbound = this.outbound.then(async () => {
      if (this.closed || !this.endpointId) return;
      const envelope = await this.security.sealTo(this.endpointId, { type: 'application', route: { kind: 'terminal',
        sessionId: 'sessionId' in frame ? frame.sessionId : '', frameType: frame.kind, pairId: this.route.pairId },
        data: applicationJson(frame), mcp: null }, this.route);
      if (!this.closed) {
        try {
          this.wireSend(JSON.stringify(envelope));
          // Output that asks is answered by one pong, like a ping.
          if (frame.kind === 'ping' || ('ask' in frame && frame.ask)) {
            this.pingsSent++; sent?.(this.pingsSent);
            if (answered) this.answered.set(this.pingsSent, answered);
          }
        } catch { /* Native send failure drops only this frame; keepalive detects dead peers. */ }
      }
    }).catch(() => { this.teardown(); });
  }
  private serve(packet: SecureEnvelope, verified: VerifiedApplication): void {
    // Without a dispatcher, or over capacity, the command goes unanswered and the client reports it as undelivered.
    if (!this.commands || this.commandsInFlight >= MAX_COMMANDS_IN_FLIGHT) return;
    const { dispatch, observer: shared } = this.commands;
    const observer = scopedUpdateObserver(shared);
    const messageId = packet.messageId;
    this.commandsInFlight += 1;
    void (async () => {
      const envelope = await executeVerified(this.security, packet, verified, this.route, dispatch, observer);
      if (this.closed) { observer?.failed(messageId); return; }
      const json = JSON.stringify(envelope);
      for (const frame of json.length > FRAME_THRESHOLD_CHARS ? frameMessage(json) : [json]) this.wireSend(frame);
      observer?.delivered(messageId);
    })().catch(() => { observer?.failed(messageId); }).finally(() => { this.commandsInFlight -= 1; });
  }
  async drain(): Promise<void> { await this.inbound; await this.outbound; }
  close(): void { this.closed = true; this.gate.clear(); this.stopRevocation(); }
}
