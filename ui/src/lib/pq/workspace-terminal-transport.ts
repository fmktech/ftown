import type {
  TerminalDataHandlers, TerminalInputEvent, TerminalTransportApi, TerminalTransportMode,
} from '../direct-transport/contract';
import { isTypedInput } from '../direct-transport/input-confirmation';
import { InputNotices } from './input-notices';

type ModeListener = Parameters<TerminalTransportApi['onModeChange']>[0];
type ReachabilityListener = Parameters<TerminalTransportApi['onBridgeReachabilityChange']>[0];
type CommandsListener = Parameters<TerminalTransportApi['onDirectCommandBridgesChange']>[0];

interface Bridge {
  transport: TerminalTransportApi;
  cleanup: (() => void)[];
  reachable: boolean;
  commands: boolean;
}

/** Input typed during a planned change of connection. */
interface Handover {
  held: Array<{ id: string; data: string; typed?: boolean }>;
  /** The connection that takes the held input, once it is in place. No other one ever gets it. */
  target?: TerminalTransportApi;
  /** Sessions attached to the target: they take input directly again. */
  open: Set<string>;
  deadline: ReturnType<typeof setTimeout>;
}

/** Input is held for a planned change at most this long, from its start until the terminal is attached to the new connection. */
export const HANDOVER_MS = 2_000;

interface Selection {
  sessionId: string;
  bridgeId: string;
  handlers: TerminalDataHandlers;
  detach?: () => void;
  cancel: () => void;
}

/**
 * Owns one transport per authenticated bridge. React can keep this router stable
 * across connections and supply the selected owner's path as Terminal.workspacePath.
 * Replace the owner's transport on reconnect to request a fresh screen. If the
 * socket recovers in place, include that owner's recovery generation in Terminal's
 * key so its subscription and initial resize run again, even for the same path.
 */
export class WorkspaceTerminalTransport implements TerminalTransportApi {
  private bridges = new Map<string, Bridge>();
  private selections = new Map<string, Selection>();
  private modes = new Set<ModeListener>();
  private reachability = new Set<ReachabilityListener>();
  private commands = new Set<CommandsListener>();
  private inputNotices = new InputNotices(id => this.selections.get(id)?.handlers.onInputEvent?.('confirmed'));
  private handovers = new Map<string, Handover>();
  private disposed = false;

  add(bridgeId: string, transport: TerminalTransportApi): void {
    if (this.disposed) { transport.dispose(); return; }
    if (this.bridges.get(bridgeId)?.transport === transport) return;
    this.remove(bridgeId);
    const bridge: Bridge = {
      transport, cleanup: [], commands: false,
      reachable: transport.getDirectlyReachableBridgeIds().includes(bridgeId),
    };
    this.bridges.set(bridgeId, bridge);
    bridge.cleanup.push(
      transport.onModeChange((id, mode) => {
        if (this.owner(id) === transport) this.notifyMode(id, mode);
      }),
      transport.onBridgeReachabilityChange((id, reachable) => {
        if (id !== bridgeId || bridge.reachable === reachable) return;
        bridge.reachable = reachable;
        for (const cb of this.reachability) cb(id, reachable);
      }),
      transport.onDirectCommandBridgesChange(ids => {
        const available = ids.includes(bridgeId);
        if (bridge.commands === available) return;
        bridge.commands = available;
        this.notifyCommands();
      }),
    );
    if (bridge.reachable) for (const cb of this.reachability) cb(bridgeId, true);
    for (const selection of this.selections.values()) {
      if (selection.bridgeId !== bridgeId) continue;
      this.attach(selection, transport);
      this.notifyMode(selection.sessionId, this.getMode(selection.sessionId));
    }
  }

  remove(bridgeId: string): void {
    const bridge = this.bridges.get(bridgeId);
    if (!bridge) return;
    const handover = this.handovers.get(bridgeId);
    if (handover?.target) this.dropHeld(bridgeId, handover); // the new connection is gone as well
    this.bridges.delete(bridgeId);
    for (const cleanup of bridge.cleanup) cleanup();
    for (const selection of this.selections.values()) {
      if (selection.bridgeId !== bridgeId) continue;
      selection.detach?.();
      selection.detach = undefined;
      this.notifyMode(selection.sessionId, 'unavailable');
    }
    bridge.transport.dispose();
    if (bridge.reachable) for (const cb of this.reachability) cb(bridgeId, false);
    if (bridge.commands) this.notifyCommands();
  }

  subscribeTerminal(sessionId: string, bridgeId: string, handlers: TerminalDataHandlers): () => void {
    if (this.disposed) return () => {};
    const previous = this.selections.get(sessionId);
    if (previous?.bridgeId === bridgeId && previous.handlers === handlers) return previous.cancel;
    previous?.cancel();
    const selection: Selection = {
      sessionId, bridgeId, handlers,
      cancel: () => {
        if (this.selections.get(sessionId) !== selection) return;
        this.selections.delete(sessionId);
        this.inputNotices.hide(sessionId);
        selection.detach?.();
      },
    };
    this.selections.set(sessionId, selection);
    this.inputNotices.show(sessionId);
    const transport = this.bridges.get(bridgeId)?.transport;
    if (transport) this.attach(selection, transport);
    return selection.cancel;
  }

  /** Belongs to the session, whatever the person looks at meanwhile. */
  private inputEvent(sessionId: string, event: TerminalInputEvent): void {
    if (event === 'lost' || event === 'unsent') this.inputNotices.set(sessionId, event);
    else if (event === 'confirmed') { this.inputNotices.confirm(sessionId); return; }
    this.selections.get(sessionId)?.handlers.onInputEvent?.(event);
  }

  getInputNotice(id: string) { return this.inputNotices.get(id); }

  /**
   * Changes a working connection for another one without reordering input: what was typed before arrives over the old connection
   * first; what is typed meanwhile, keys and pastes alike, is held in its order and goes over the new one. Held input is sent once
   * or not at all. It is dropped and reported when the old connection ends unconfirmed, the change fails, or time runs out.
   */
  async handover(bridgeId: string, change: () => void): Promise<void> {
    const from = this.bridges.get(bridgeId)?.transport;
    if (!from || this.handovers.has(bridgeId)) { change(); return; }
    let expire!: () => void;
    const expired = new Promise<boolean>(resolve => { expire = () => resolve(false); });
    const handover: Handover = { held: [], open: new Set(), deadline: setTimeout(() => { expire(); this.dropHeld(bridgeId, handover); }, HANDOVER_MS) };
    this.handovers.set(bridgeId, handover);
    if (!await Promise.race([from.inputSettled?.(bridgeId) ?? true, expired])) this.dropHeld(bridgeId, handover);
    try { change(); }
    finally {
      const target = this.bridges.get(bridgeId)?.transport;
      if (!target || target === from) this.dropHeld(bridgeId, handover);
      else {
        handover.target = target;
        for (const { sessionId } of [...this.selections.values()]) this.releaseHeld(sessionId);
      }
    }
  }

  private dropHeld(bridgeId: string, handover: Handover): void {
    clearTimeout(handover.deadline);
    if (this.handovers.get(bridgeId) === handover) this.handovers.delete(bridgeId);
    for (const { id, data, typed } of handover.held.splice(0)) if (!this.disposed && (typed ?? isTypedInput(data))) this.inputEvent(id, 'unsent');
  }

  private handoverOf(id: string) {
    const selection = this.selections.get(id);
    return selection && this.handovers.get(selection.bridgeId);
  }

  /** The session's terminal is attached to the new connection: its held input goes first, then whatever is typed next. */
  private releaseHeld(id: string): void {
    const handover = this.handoverOf(id), owner = this.owner(id);
    if (!handover?.target || owner !== handover.target || handover.open.has(id) || ['connecting', 'unavailable'].includes(owner.getMode(id))) return;
    handover.open.add(id);
    const mine = handover.held.filter(input => input.id === id);
    handover.held = handover.held.filter(input => input.id !== id);
    for (const { data, typed } of mine) this.sendInput(id, data, typed);
  }

  noteUnsentInput(id: string) { this.inputNotices.set(id, 'unsent'); }
  dismissInputNotice(id: string) { this.inputNotices.dismiss(id); }

  private attach(selection: Selection, transport: TerminalTransportApi): void {
    const { sessionId, bridgeId, handlers } = selection;
    const current = () => this.selections.get(sessionId) === selection && this.owner(sessionId) === transport;
    selection.detach = transport.subscribeTerminal(sessionId, bridgeId, {
      onOutput: data => { if (current()) handlers.onOutput(data); },
      onScreen: data => { if (current()) handlers.onScreen(data); },
      onInputEvent: event => this.inputEvent(sessionId, event),
    });
  }

  private owner(id: string) {
    const selection = this.selections.get(id);
    return selection && this.bridges.get(selection.bridgeId)?.transport;
  }

  sendInput(id: string, data: string, typed?: boolean) {
    const handover = this.handoverOf(id);
    if (handover && !handover.open.has(id)) {
      handover.held.push({ id, data, typed });
      this.releaseHeld(id);
      return;
    }
    const owner = this.owner(id);
    if (owner) owner.sendInput(id, data, ...(typed === undefined ? [] : [typed]));
    else if (!this.disposed && (typed ?? isTypedInput(data))) this.inputEvent(id, 'unsent');
  }
  sendResize(id: string, cols: number, rows: number) { this.owner(id)?.sendResize(id, cols, rows); }
  getMode(id: string) { return this.owner(id)?.getMode(id) ?? 'unavailable'; }
  getFallbackReason(id: string) { return this.owner(id)?.getFallbackReason(id) ?? null; }

  private notifyMode(id: string, mode: TerminalTransportMode) {
    this.releaseHeld(id);
    for (const cb of this.modes) cb(id, mode);
  }

  onModeChange(cb: ModeListener) {
    this.modes.add(cb);
    return () => this.modes.delete(cb);
  }

  getDirectlyReachableBridgeIds() {
    return [...this.bridges].filter(([, bridge]) => bridge.reachable).map(([id]) => id);
  }

  onBridgeReachabilityChange(cb: ReachabilityListener) {
    this.reachability.add(cb);
    return () => this.reachability.delete(cb);
  }

  private commandBridgeIds() {
    return [...this.bridges].filter(([, bridge]) => bridge.commands).map(([id]) => id);
  }

  private notifyCommands() {
    const ids = this.commandBridgeIds();
    for (const cb of this.commands) cb(ids);
  }

  onDirectCommandBridgesChange(cb: CommandsListener) {
    this.commands.add(cb);
    cb(this.commandBridgeIds());
    return () => this.commands.delete(cb);
  }

  dispose(): void {
    this.disposed = true;
    for (const [bridgeId, handover] of this.handovers) this.dropHeld(bridgeId, handover);
    this.modes.clear();
    this.commands.clear();
    this.reachability.clear();
    for (const id of this.bridges.keys()) this.remove(id);
    this.selections.clear();
    this.inputNotices.dispose();
  }
}
