import type {
  TerminalDataHandlers, TerminalTransportApi, TerminalTransportMode,
} from '../direct-transport/contract';

type ModeListener = Parameters<TerminalTransportApi['onModeChange']>[0];
type ReachabilityListener = Parameters<TerminalTransportApi['onBridgeReachabilityChange']>[0];
type CommandsListener = Parameters<TerminalTransportApi['onDirectCommandBridgesChange']>[0];

interface Bridge {
  transport: TerminalTransportApi;
  cleanup: (() => void)[];
  reachable: boolean;
  commands: boolean;
}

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
        selection.detach?.();
      },
    };
    this.selections.set(sessionId, selection);
    const transport = this.bridges.get(bridgeId)?.transport;
    if (transport) this.attach(selection, transport);
    return selection.cancel;
  }

  private attach(selection: Selection, transport: TerminalTransportApi): void {
    const { sessionId, bridgeId, handlers } = selection;
    const current = () => this.selections.get(sessionId) === selection && this.owner(sessionId) === transport;
    selection.detach = transport.subscribeTerminal(sessionId, bridgeId, {
      onOutput: data => { if (current()) handlers.onOutput(data); },
      onScreen: data => { if (current()) handlers.onScreen(data); },
    });
  }

  private owner(id: string) {
    const selection = this.selections.get(id);
    return selection && this.bridges.get(selection.bridgeId)?.transport;
  }

  sendInput(id: string, data: string) { this.owner(id)?.sendInput(id, data); }
  sendResize(id: string, cols: number, rows: number) { this.owner(id)?.sendResize(id, cols, rows); }
  getMode(id: string) { return this.owner(id)?.getMode(id) ?? 'unavailable'; }
  getFallbackReason(id: string) { return this.owner(id)?.getFallbackReason(id) ?? null; }

  private notifyMode(id: string, mode: TerminalTransportMode) {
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
    this.modes.clear();
    this.commands.clear();
    this.reachability.clear();
    for (const id of this.bridges.keys()) this.remove(id);
    this.selections.clear();
  }
}
