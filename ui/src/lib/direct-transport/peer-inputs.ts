import type { DirectMessage, TerminalDataHandlers, TerminalInputEvent } from './contract';
import { InputConfirmation, isTypedInput } from './input-confirmation';
import type { InputWriter } from './input-writer';

/** Everything one connection does about input: it attaches terminals, sends what they type, and finds out what arrived. */
export class PeerInputs {
  /** Both outlive detach: input typed before the person looked at another session can still be confirmed or lost. */
  private readonly listeners = new Map<string, (event: TerminalInputEvent) => void>();
  private readonly writers = new Map<string, InputWriter>();
  /** Per session the last input that is not the present writer's: the person left the terminal and came back. Its writer is gone, so only this reports it. */
  private readonly earlier = new Map<string, number>();
  /** Whether the computer numbers input. It says so before anything else, so its first other message settles it. A ping comes in any case. */
  private numbered?: boolean;
  /** Whether its output says what it has written. */
  private outputConfirms = false;
  private readonly confirmation: InputConfirmation;

  /** `alive`: the computer has answered input, which proves as much as the answer to a ping. */
  constructor(ping: (onReply: () => void) => void, private readonly send: (message: DirectMessage) => void, private readonly alive: () => void = () => {}) {
    this.confirmation = new InputConfirmation(ping, (event, sessionId) => {
      if (event === 'lost' && sessionId !== undefined && this.numbered !== false && this.writers.get(sessionId)?.follows && this.confirmation.has(this.earlier.get(sessionId) ?? 0)) return;
      for (const [id, listener] of this.listeners) if (sessionId === undefined || id === sessionId) listener(event);
    }, mark => { for (const writer of this.writers.values()) writer.arrived(this, mark); });
  }

  attach(sessionId: string, handlers: TerminalDataHandlers): void {
    if (handlers.onInputEvent) this.listeners.set(sessionId, handlers.onInputEvent);
    if (this.writers.get(sessionId) !== handlers.writer && this.confirmation.last(sessionId)) this.earlier.set(sessionId, this.confirmation.last(sessionId));
    if (handlers.writer) this.writers.set(sessionId, handlers.writer); else this.writers.delete(sessionId);
    if (this.confirmation.isStalled) handlers.onInputEvent?.('stalled');
    this.ask(sessionId);
  }

  /** The person left the terminal, so no more output will tell what arrived. */
  detach(sessionId: string): void {
    this.confirmation.hurry(sessionId);
    this.send({ kind: 'detach', sessionId });
  }

  private ask(sessionId: string): void {
    this.confirmation.hurry(sessionId);
    const writer = this.writers.get(sessionId);
    this.send({ kind: 'attach', sessionId, ...writer?.attach(this) });
    if (this.numbered === false) writer?.old(this);
  }

  input(sessionId: string, data: string, typed = isTypedInput(data)): void {
    const writer = this.writers.get(sessionId);
    const numbers = writer ? writer.send(this, data, typed, this.confirmation.next) : {};
    if (!numbers) return;
    this.send({ kind: 'input', sessionId, data, ...numbers });
    this.confirmation.sent(sessionId, typed, this.outputConfirms && numbers.n !== undefined);
  }

  /** Call for every message, before it is handled. */
  message(message: DirectMessage): void {
    if (message.kind === 'capabilities') {
      if (message.numberedInput === true) this.numbered = true; else this.isOld();
      this.outputConfirms = message.outputConfirms === true;
    }
    else if (this.numbered === undefined) this.isOld();
    if (message.kind === 'written') this.writers.get(message.sessionId)?.written(this, message, () => this.ask(message.sessionId));
    if (message.kind === 'output' && message.n !== undefined) {
      const mark = this.writers.get(message.sessionId)?.wrote(this, message.n) ?? 0;
      if (mark) { this.alive(); this.confirmation.confirm(mark); }
    }
  }

  private isOld(): void {
    if (this.numbered !== undefined) return;
    this.numbered = false;
    for (const writer of this.writers.values()) writer.old(this);
  }

  received(): void { this.confirmation.received(); }
  settled(): Promise<boolean> { return this.confirmation.settled(); }

  end(): void {
    for (const writer of this.writers.values()) writer.ended(this);
    this.confirmation.end();
    this.listeners.clear(); this.writers.clear(); this.earlier.clear();
  }
}
