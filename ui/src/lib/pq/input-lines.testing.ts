/** For tests of input: the page's connection logic on one side, the computer's real module on the other, and a line between them that the test cuts, delays and lets arrive late. */
import { InputWriters } from '../../../../bridge/src/direct-transport/input-writers';
import type { DirectMessage, TerminalDataHandlers, TerminalTransportApi } from '../direct-transport/contract';
import { PeerInputs } from '../direct-transport/peer-inputs';

export const S = 's1', B = 'b1';

export class Computer {
  typed: string[] = [];
  accepts = true;
  start = 1;
  numbers = true;
  /** Very old ones do not even say what they can do. */
  silent = false;
  /** Its output says what is written. */
  confirms = false;
  /** What the terminal shows; null: the screen shows everything typed. */
  screen: string | null = '$ ';
  writers = this.fresh();
  fresh() { return new InputWriters({ write: (_id, data) => { if (this.accepts) this.typed.push(data); return this.accepts; }, startOf: () => this.start }); }
  /** What the program in the terminal writes when it gets this. */
  echo(data: string) { return data; }
  get shows() { return this.screen ?? `$ ${this.typed.join('')}`; }
}

/** One connection. Nothing moves until `up` or `down` is called. */
export class Line {
  toComputer: DirectMessage[] = [{ kind: 'hello' } as DirectMessage];
  toPage: DirectMessage[] = [];
  closed = false;
  handlers?: TerminalDataHandlers;
  replies: Array<() => void> = [];
  readonly inputs = new PeerInputs(reply => { this.replies.push(reply); this.put({ kind: 'ping' }); }, message => this.put(message));
  readonly api: TerminalTransportApi;
  setMode!: (mode: 'connecting' | 'local') => void;
  /** The connection under it can be replaced by a faster one, while the old one goes on for some time. */
  next: Line = this;
  constructor(readonly computer: Computer) {
    this.api = { subscribeTerminal: (_s: string, _b: string, handlers: TerminalDataHandlers) => { this.next.wake(handlers); return () => this.next.inputs.detach(S); },
      sendInput: (id: string, data: string, typed?: boolean) => { if (!this.next.closed) this.next.inputs.input(id, data, typed); }, sendResize() {}, dispose: () => { this.close(); this.next.close(); }, getMode: () => 'local', getFallbackReason: () => null,
      inputSettled: () => this.next.inputs.settled(), outputSettled: () => new Promise<boolean>(done => { this.next.replies.push(() => done(true)); this.next.put({ kind: 'ping' }); }), onModeChange: (cb: (id: string, mode: 'connecting' | 'local') => void) => { this.setMode = mode => cb(S, mode); return () => {}; }, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => [B], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  }
  /** Attaches again, as after the page was in the background. */
  wake(handlers = this.handlers!) { this.handlers = handlers; this.inputs.attach(S, handlers); }
  /** Another connection under the same transport. */
  replace() { const line = new Line(this.computer), top = this.top ?? this; line.top = top; top.next = line; line.wake(this.handlers); return line; }
  top?: Line;
  put(message: DirectMessage) { if (!this.closed) this.toComputer.push(message); }
  close() { if (this.closed) return; this.closed = true; this.inputs.end(); }
  /** The computer takes in some of what is on its way. */
  up(count = Infinity) {
    const { computer } = this;
    for (const message of this.toComputer.splice(0, count)) {
      const answer = (reply?: DirectMessage) => { if (reply) this.toPage.push(reply); };
      if (message.kind === 'hello') { if (!computer.silent) answer({ kind: 'capabilities', commands: true, ...(computer.numbers && { numberedInput: true, outputConfirms: computer.confirms }) }); }
      else if (message.kind === 'ping') answer({ kind: 'pong' });
      else if (message.kind === 'detach') { if (computer.numbers) computer.writers.detach(this, S); }
      else if (message.kind === 'attach') { if (computer.numbers) answer(computer.writers.attach(this, 'device', message)); answer({ kind: 'screen', sessionId: S, data: computer.shows, seq: 0 }); if (computer.confirms) answer(this.output('')); }
      else if (message.kind === 'input') {
        const before = computer.typed.length;
        if (computer.numbers) answer(computer.writers.input(this, 'device', message)); else computer.typed.push(message.data);
        if (computer.typed.length > before && computer.screen === null) answer(this.output(computer.echo(message.data)));
      }
    }
  }
  output(data: string): DirectMessage { return { kind: 'output', sessionId: S, data, seq: 1, ...(this.computer.confirms && this.computer.writers.writtenOn(this, S)) }; }
  /** The page takes in some of the answers. */
  down(count = Infinity) {
    for (const message of this.toPage.splice(0, count)) {
      if (this.closed) return;
      this.inputs.received(); this.inputs.message(message);
      if (message.kind === 'pong') this.replies.shift()?.();
      else if (message.kind === 'screen') this.handlers?.onScreen(message.data);
      else if (message.kind === 'output') this.handlers?.onOutput(message.data);
    }
  }
  both() { for (let i = 0; i < 6; i++) { this.up(); this.down(); } }
}
