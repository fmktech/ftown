import type {
  HeldInputTerminal, TerminalDataHandlers, TerminalInputEvent, TerminalInputNotice, TerminalSize, TerminalTransportApi, TerminalTransportMode, LostInput,
} from '../direct-transport/contract';
import { readScreen } from '@ftown/protocol/terminal-screen';
import { isTypedInput } from '../direct-transport/input-confirmation';
import { InputWriter, type NotWritten } from '../direct-transport/input-writer';
import { HeldInput, isStopKey } from './held-input';
import { InputNotices } from './input-notices';
import { EarlierNotes, OwnNotes, type OpenAt, type OpenInput } from './typed-notes';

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
  held: Array<{ id: string; data: string; typed?: boolean; place?: number }>;
  /** Per session what the person saw, and when, at the first held key. */
  first: Map<string, { screen: string | null; at: number }>;
  /** The connection that takes the held input, once it is in place. No other one ever gets it. */
  target?: TerminalTransportApi;
  /** Sessions attached to the target: they take input directly again. */
  open: Set<string>;
  /** Terminals that took input when the change began: only there may a key go past text that waits. */
  ready: Set<string>;
  deadline?: ReturnType<typeof setTimeout>;
}

/** Keys typed with no longer pause than this belong together: a word or a command cut in two can run as another one. */
export const RUN_MS = 1_000;

/** Input is held at most this long until the old connection has confirmed what is on it, and as long again until the new one takes input. */
export const HANDOVER_MS = 2_000;
/** Only an old connection that confirms its input faster than this is worth holding input for. */
export const QUICK_MS = 1_000;
/** An old connection that confirms nothing for this long is taken for dead. */
export const SETTLE_MS = 15_000;
/** Pause after a change that was given up. It doubles each time, up to the longest. */
export const AGAIN_MS = 3_000;
const AGAIN_MAX_MS = 60_000;

/** Nobody has typed for this long. */
const QUIET_MS = 2_000;
const QUIET_LOOK_MS = 250;
/** A page without a terminal may still be about to open one. */
const NO_TERMINAL_MS = 3_000;
const QUIET_AT_LATEST_MS = 30_000;
/** `busy`: it was not quiet within the time above. `ended`: stopped or thrown away; asking again would get the same at once. */
export type QuietEnd = 'quiet' | 'busy' | 'ended';

/** While a connection is new: so long the page asks nothing else before the terminal. Less than LIST_ASKED_MS of the browser client. */
export const TERMINAL_FIRST_MS = 3_000;
/** What nobody sees waits so long for somebody to pick a terminal: the page has just appeared. */
export const TERMINAL_WANTED_MS = 1_000;
const TERMINAL_LOOK_MS = 50;
/** A question at the beginning of a connection. `list`: the terminal must only be asked for. `seen`: shown on the overview. `unseen`: nobody waits for it. */
export type EarlyQuestion = 'list' | 'seen' | 'unseen';

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
async function within(answer: Promise<boolean>, ms: number): Promise<boolean | 'late'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([answer, new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), ms); })]); }
  finally { clearTimeout(timer); }
}

/** A session's terminal on the page. It stays at a change of connection. When the page builds it anew, what is held stays. */
interface Shown {
  bridgeId: string;
  terminal: HeldInputTerminal;
  held: HeldInput;
  /** The last screen of the terminal before this one: what the person has seen until the new one draws. */
  before: string | null;
  /** The connection whose screen is drawn. Only then input goes straight on and waiting input can be sent. */
  ready?: TerminalTransportApi;
  /** Its connection has ended, and the screen of the next one is not drawn yet. */
  old?: boolean;
  /** The connection that took over in a planned change: nothing was missed, so input goes on over it before its screen is drawn. */
  planned?: TerminalTransportApi;
  /** The screen as last read, and whether something was drawn since: reading it for every key would be too slow. */
  seen: string | null;
  drawnSince: boolean;
  /** `more`: something came after the output that is being drawn. */
  drawing: false | 'last' | 'more';
  /** When the person typed last, wherever it went. 0: what is typed next stands alone. */
  typedAt: number;
  /** The page took the terminal away. A new one for the same session follows at once, or the person has left it. */
  leaving?: ReturnType<typeof setTimeout>;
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
 * Replace the owner's transport on reconnect: that asks for a fresh screen, once, with the size of the terminal. Give Terminal
 * the number of the connection, so that it does not ask as well.
 */
export class WorkspaceTerminalTransport implements TerminalTransportApi {
  private bridges = new Map<string, Bridge>();
  /** The size last said for each session, and over which connection. */
  private sizes = new Map<string, TerminalSize & { over: TerminalTransportApi }>();
  /** What each earlier connection of a session was told last: it can arrive there after everything the present one says. */
  private earlierSizes = new Map<string, TerminalSize[]>();
  private selections = new Map<string, Selection>();
  private modes = new Set<ModeListener>();
  private reachability = new Set<ReachabilityListener>();
  private commands = new Set<CommandsListener>();
  private inputNotices = new InputNotices(id => { this.arrived(id); this.selections.get(id)?.handlers.onInputEvent?.('confirmed'); });
  /** Input whose text is gone, for as long as the page tells the person: `unsent` never left it. */
  private missed = new Map<string, { unsent: number; maybe: number; at: number }>();
  /** Sessions with input that was not sent and that nobody counted. */
  private more = new Set<string>();
  /** A key while the connection takes it: if it says at once that it was not sent, this was it. */
  private handing?: { id: string; data: string };
  /** While a terminal hears of a loss that is counted, and notes it here again. */
  private telling = false;
  /** Input of terminals that are no longer on the page, by writer. `lost`: the connection has not confirmed what was sent. `answered`: as in LostInput. */
  private left = new Map<string, OpenAt & { lost: boolean; answered: boolean }>();
  private lostListeners = new Set<(sessionId: string) => void>();
  /** What was last told, by session. */
  private lostTold = new Map<string, string>();
  /** What pages before this one have typed, by session. */
  private earlier = new Map<string, EarlierNotes>();
  /** Null: a test, or a browser that keeps no notes. */
  private readonly notes: OwnNotes | null;
  private handovers = new Map<string, Handover>();
  private shown = new Map<string, Shown>();
  /** By session, for as long as its terminal is on the page. */
  private writers = new Map<string, InputWriter>();
  /**
   * Bridges whose connection stands but is silent: it may come back or be replaced. `alive`: nothing speaks against it, the page was only
   * away. The terminals in it took input until then.
   */
  private silent = new Map<string, { alive?: Set<string> }>();
  private disposed = false;
  /** Somebody opened a terminal of this computer or typed into it while it is not connected. */
  wanted?: (bridgeId: string) => void;
  /** Typed input of a terminal of this computer gets no answer, or something arrives again. */
  unanswered?: (bridgeId: string, waits: boolean) => void;
  /** The same, sooner: reason enough to ask the computer. */
  unheard?: (bridgeId: string) => void;

  constructor(private readonly workspaceId?: string) {
    this.notes = workspaceId === undefined || typeof window === 'undefined' ? null : new OwnNotes(workspaceId, {
      open: () => this.openInput(),
      has: name => [...this.writers.values()].some(writer => writer.name === name),
      taken: name => this.taken(name),
    });
  }

  /** All typed input that is not known to have arrived. */
  private openInput(): OpenAt[] {
    const here = [...new Set([...this.shown.keys(), ...this.writers.keys()])].flatMap(id => { const open = this.openAt(id); return open ? [open] : []; });
    return [...here, ...this.left.values()];
  }

  /** `inChange`: with what waits for a planned change. */
  private openAt(sessionId: string, inChange = true): OpenAt | null {
    const shown = this.shown.get(sessionId), bridgeId = shown?.bridgeId ?? this.selections.get(sessionId)?.bridgeId;
    if (bridgeId === undefined) return null;
    const { writer, n, sent, unsent, at } = this.writer(sessionId).counts, held = shown?.held.counts, missed = this.missed.get(sessionId), handover = this.handovers.get(bridgeId);
    const changing = inChange && handover?.held.filter(input => input.id === sessionId && (input.typed ?? isTypedInput(input.data))).reduce((sum, input) => sum + [...input.data].length, 0) || 0;
    const open: OpenInput = { writer, n, sent, unsent: unsent + changing + (held?.characters ?? 0) + (missed?.unsent ?? 0), maybe: missed?.maybe ?? 0,
      at: Math.min(at, held?.at ?? Infinity, missed?.at ?? Infinity, (changing && handover?.first.get(sessionId)?.at) || Infinity) };
    return open.sent.length || open.unsent || open.maybe ? { bridgeId, sessionId, open } : null;
  }

  /** Not only where a terminal shows itself: it may subscribe before that, and the question goes out with the first attach. */
  private earlierOf(id: string, bridgeId: string): EarlierNotes | undefined {
    let earlier = this.earlier.get(id);
    if (!earlier && this.notes && !this.disposed) this.earlier.set(id, earlier = new EarlierNotes(this.workspaceId!, bridgeId, id, view => this.shown.get(id)?.terminal.missedInput?.(view)));
    return earlier;
  }

  private miss(id: string, change: { unsent?: number; maybe?: number; at: number }): void {
    const before = this.missed.get(id);
    this.missed.set(id, { unsent: (before?.unsent ?? 0) + (change.unsent ?? 0), maybe: (before?.maybe ?? 0) + (change.maybe ?? 0), at: Math.min(before?.at ?? Infinity, change.at) });
    this.lostChanged(id);
  }

  lostInput(id: string): LostInput | null {
    const left = [...this.left.values()].filter(({ sessionId }) => sessionId === id).map(({ open, lost, answered }) => {
      const sent = lost ? open.sent.reduce((sum, [, characters]) => sum + characters, 0) : 0;
      return { unsent: open.unsent, maybe: open.maybe + sent, answered, at: open.at };
    });
    const missed = this.missed.get(id), givenUp = this.writers.get(id)?.givenUp;
    const all = [...left, ...(missed ? [{ ...missed, answered: false }] : []), ...(givenUp ? [givenUp] : [])].filter(({ unsent, maybe }) => unsent || maybe);
    if (!all.length) return null;
    return { unsent: all.reduce((sum, { unsent }) => sum + unsent, 0), maybe: all.reduce((sum, { maybe }) => sum + maybe, 0), answered: all.some(({ answered }) => answered), at: Math.min(...all.map(({ at }) => at)), ...(this.more.has(id) && { more: true as const }) };
  }

  onLostInputChange(cb: (sessionId: string) => void): () => void { this.lostListeners.add(cb); return () => this.lostListeners.delete(cb); }

  private lostChanged(id: string): void {
    const now = JSON.stringify(this.lostInput(id));
    if (now === (this.lostTold.get(id) ?? 'null') || this.disposed) return;
    this.lostTold.set(id, now);
    const notice = this.inputNotices.get(id);
    // It has arrived after all. Input that could not even be counted is still to be told.
    if (now === 'null' && this.more.has(id)) { this.inputNotices.set(id, 'unsent'); this.selections.get(id)?.handlers.onInputEvent?.('unsent'); }
    else if (now === 'null' && notice) { this.inputNotices.dismiss(id); this.selections.get(id)?.handlers.onInputEvent?.('confirmed'); }
    for (const cb of this.lostListeners) cb(id);
  }

  /** All input that was sent and not lost has arrived. What was lost before stays to be told until the person closes the line. */
  private arrived(id: string): void {
    if (!this.lostInput(id)) { this.told(id); return; }
    for (const [writer, left] of this.left) if (left.sessionId === id && !left.lost) {
      if (left.open.unsent || left.open.maybe) left.open = { ...left.open, sent: [] }; else this.left.delete(writer);
    }
    this.lostChanged(id);
    this.notes?.look();
  }

  /** The terminal goes from the page, and its writer with it. */
  private leave(id: string): void {
    const open = this.openAt(id, false); // a change still sends or drops what waits for it
    if (open) this.left.set(open.open.writer, { ...open, lost: !this.isFree(id), answered: !!this.writers.get(id)?.givenUp.answered });
    this.missed.delete(id);
    this.earlier.get(id)?.end(); this.earlier.delete(id);
  }

  /** The page has nothing more to say about this session's input. */
  private told(id: string): void {
    this.missed.delete(id); this.more.delete(id); this.writers.get(id)?.told();
    for (const [writer, { sessionId }] of this.left) if (sessionId === id) this.left.delete(writer);
    this.lostChanged(id);
    this.notes?.look();
  }

  /** Another tab has told the person about this input while this page was away. */
  private taken(name: string): void {
    this.left.delete(name);
    for (const [id, writer] of this.writers) if (writer.name === name) {
      writer.renew(); this.missed.delete(id); this.shown.get(id)?.held.clear();
      const selection = this.selections.get(id), owner = this.owner(id);
      if (selection && owner) { selection.detach?.(); this.attach(selection, owner); }
    }
  }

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
    for (const shown of this.shown.values()) if (shown.bridgeId === bridgeId && shown.old) shown.terminal.loading?.(true);
    for (const selection of this.selections.values()) {
      if (selection.bridgeId !== bridgeId) continue;
      const shown = this.shown.get(selection.sessionId);
      this.attach(selection, transport, shown?.bridgeId === bridgeId ? shown.terminal.opening?.() : undefined);
      this.notifyMode(selection.sessionId, this.getMode(selection.sessionId));
    }
  }

  /** Resolves when the terminals on the page stand and nobody types, or none is there. What can wait goes after them. */
  async quiet(signal: AbortSignal): Promise<QuietEnd> {
    const ended = () => signal.aborted || this.disposed;
    for (let waited = 0; waited < QUIET_AT_LATEST_MS && !ended(); waited += QUIET_LOOK_MS) {
      const shown = [...this.shown.values()];
      const stand = shown.length ? shown.every(entry => entry.ready) : waited >= NO_TERMINAL_MS;
      if (stand && shown.every(entry => Date.now() - entry.typedAt >= QUIET_MS)) return 'quiet';
      await pause(QUIET_LOOK_MS);
    }
    return ended() ? 'ended' : 'busy';
  }

  /** A terminal on the page has no screen yet, and its computer is connected. One whose computer is not may never get one. */
  opening(): boolean { return [...this.shown.values()].some(entry => !entry.ready && this.bridges.has(entry.bridgeId)); }

  /**
   * Everything goes over one line in turn, so at the beginning of a connection (`since`) a terminal that somebody wants goes before
   * other questions. With no terminal wanted, whatever the page shows is asked at once.
   */
  async terminalFirst(question: EarlyQuestion, since: number, signal?: AbortSignal): Promise<void> {
    for (let age = Date.now() - since; age >= 0 && age < TERMINAL_FIRST_MS && !signal?.aborted && !this.disposed; age = Date.now() - since) {
      // One whose computer is not connected may never come.
      const wanted = [...this.shown].filter(([, entry]) => this.bridges.has(entry.bridgeId));
      const asked = (id: string) => !['connecting', 'unavailable'].includes(this.getMode(id));
      if (wanted.length ? wanted.every(([id, entry]) => entry.ready || question === 'list' && asked(id))
        : question !== 'unseen' || age >= TERMINAL_WANTED_MS) return;
      await pause(TERMINAL_LOOK_MS);
    }
  }

  remove(bridgeId: string): void {
    const bridge = this.bridges.get(bridgeId);
    if (!bridge) return;
    const handover = this.handovers.get(bridgeId);
    if (handover?.target) this.dropHeld(bridgeId, handover); // the new connection is gone as well
    this.bridges.delete(bridgeId);
    this.silent.delete(bridgeId);
    this.unready(bridgeId);
    this.distrust(bridgeId);
    for (const shown of this.shown.values()) if (shown.bridgeId === bridgeId) shown.old ||= (shown.terminal.screen() ?? shown.before) !== null;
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

  subscribeTerminal(sessionId: string, bridgeId: string, handlers: TerminalDataHandlers, size?: TerminalSize): () => void {
    if (this.disposed) return () => {};
    const previous = this.selections.get(sessionId);
    if (previous?.bridgeId === bridgeId && previous.handlers === handlers) return previous.cancel;
    previous?.cancel();
    const selection: Selection = {
      sessionId, bridgeId, handlers,
      cancel: () => {
        if (this.selections.get(sessionId) !== selection) return;
        if (!this.shown.has(sessionId)) this.leave(sessionId);
        this.selections.delete(sessionId);
        this.inputNotices.hide(sessionId);
        selection.detach?.();
        if (!this.shown.has(sessionId)) this.endWriter(sessionId);
      },
    };
    this.selections.set(sessionId, selection);
    this.inputNotices.show(sessionId);
    const transport = this.bridges.get(bridgeId)?.transport;
    if (transport) this.attach(selection, transport, size);
    return selection.cancel;
  }

  /** Typed input that goes nowhere. */
  private dropped(id: string, data: string[], at = Date.now(), more = 0): void {
    if (this.disposed) return;
    this.miss(id, { unsent: data.reduce((sum, part) => sum + [...part].length, more), at });
    this.inputEvent(id, 'unsent');
  }

  /** What the connection says about its input. */
  private fromConnection(id: string, event: Exclude<TerminalInputEvent, 'unheard'>): void {
    const { handing } = this;
    if (event !== 'unsent') { this.inputEvent(id, event); return; }
    if (handing?.id === id) { this.handing = undefined; this.dropped(id, [handing.data]); return; }
    this.more.add(id); this.inputEvent(id, event);
  }

  /** Belongs to the session, whatever the person looks at meanwhile. */
  private inputEvent(sessionId: string, event: Exclude<TerminalInputEvent, 'unheard'>): void {
    if (event === 'confirmed') { this.inputNotices.confirm(sessionId); if (!this.inputNotices.get(sessionId)) this.arrived(sessionId); return; }
    if (event !== 'stalled' && event !== 'responding') {
      // The rest of a line must not be held and sent without its beginning.
      this.shown.get(sessionId)?.held.refuse();
      this.inputNotices.set(sessionId, event);
      if (event === 'lost') for (const left of this.left.values()) if (left.sessionId === sessionId) left.lost = true;
      this.lostChanged(sessionId);
    }
    const selection = this.selections.get(sessionId);
    if (selection) selection.handlers.onInputEvent?.(event);
    else if (event === 'unsent' || typeof event === 'object') {
      this.telling = true;
      try { this.shown.get(sessionId)?.terminal.unsent(event); } finally { this.telling = false; }
    }
  }

  shows(bridgeId: string): boolean { return [...this.shown.values()].some(shown => shown.bridgeId === bridgeId); }

  /** A terminal of another computer is on the page, and none of this one. */
  showsOther(bridgeId: string): boolean { return this.shown.size > 0 && !this.shows(bridgeId); }

  getInputNotice(id: string) { return this.inputNotices.get(id); }

  showTerminal(sessionId: string, bridgeId: string, terminal: HeldInputTerminal): () => void {
    const before = this.shown.get(sessionId);
    if (before && before.bridgeId !== bridgeId) this.forget(sessionId);
    let shown = this.shown.get(sessionId);
    if (shown) { this.notAlive(sessionId); clearTimeout(shown.leaving); shown.terminal = terminal; shown.drawnSince = true; shown.drawing = false; }
    else {
      const created: Shown = { bridgeId, terminal, before: null, seen: null, drawnSince: true, drawing: false, typedAt: 0, held: new HeldInput({
        screen: () => created.terminal.screen() ?? created.before,
        own: (seen, now) => this.writers.get(sessionId)?.typedLine.change(seen, now) ?? 'other',
        open: () => this.isReady(sessionId, created),
        send: data => this.sendInput(sessionId, data, true),
        changed: () => this.tell(sessionId, created),
        forgotten: (characters, at) => { this.miss(sessionId, { unsent: characters, at }); this.inputEvent(sessionId, { dropped: characters }); },
      }) };
      this.shown.set(sessionId, shown = created);
      if (!this.bridges.has(bridgeId)) this.wanted?.(bridgeId);
    }
    const entry = shown;
    this.tell(sessionId, entry);
    terminal.loading?.(!!entry.old && this.bridges.has(bridgeId));
    this.earlierOf(sessionId, bridgeId)?.tell();
    return () => {
      if (this.shown.get(sessionId) !== entry || entry.terminal !== terminal) return;
      entry.before = terminal.screen() ?? entry.before;
      entry.ready = undefined;
      entry.terminal = { screen: () => null, drawn() {}, heldInput() {}, unsent() {} };
      entry.leaving = setTimeout(() => this.forget(sessionId), 0);
    };
  }

  private forget(sessionId: string): void {
    const shown = this.shown.get(sessionId);
    if (!shown) return;
    clearTimeout(shown.leaving);
    this.leave(sessionId);
    this.shown.delete(sessionId);
    this.endWriter(sessionId);
    const kept = shown.held.view;
    shown.held.clear();
    if (kept && !this.disposed) this.inputEvent(sessionId, 'unsent');
  }

  private tell(id: string, shown: Shown): void {
    const { view } = shown.held, writer = this.writers.get(id), unconfirmed = writer?.unconfirmed ?? 0, span = writer?.span;
    if (span && shown.held.isFirst(span)) {
      // No number of lines: that of the sent part is not known.
      if (!view || shown.held.isBeforeFirst(span)) shown.terminal.heldInput({ ...view, lines: undefined, state: 'unconfirmed', characters: unconfirmed + (view?.characters ?? 0) });
      else shown.terminal.heldInput({ state: 'unconfirmed', characters: unconfirmed, later: view.characters + (view.later ?? 0), ...(view.full && { full: true }) });
    }
    else shown.terminal.heldInput(shown.held.quiet ? null : view && { ...view, ...(unconfirmed && { later: unconfirmed + (view.later ?? 0) }), canSend: this.isReady(id, shown) });
    this.mark(id, shown);
  }

  private mark(id: string, shown: Shown): void { shown.terminal.takesInput?.(this.isReady(id, shown) && !shown.held.view); }

  private isFree(id: string): boolean { return this.writers.get(id)?.free ?? true; }

  private isReady(id: string, shown: Shown): boolean { return this.isAttached(id) && shown.ready !== undefined && shown.ready === this.owner(id); }

  /** After a planned change it takes input before its screen is drawn. */
  private isPlanned(id: string, shown: Shown): boolean { return this.isAttached(id) && shown.planned !== undefined && shown.planned === this.owner(id); }

  /** Input of this computer's terminals that went out on a dead connection can be found out and sent again. */
  numbersInput(bridgeId: string): boolean { return [...this.shown].every(([id, shown]) => shown.bridgeId !== bridgeId || !!this.writers.get(id)?.numbers); }

  private unready(bridgeId: string): void {
    for (const [id, shown] of this.shown) if (shown.bridgeId === bridgeId) { shown.ready = shown.planned = undefined; if (shown.held.view) this.tell(id, shown); else this.mark(id, shown); }
  }

  private distrust(bridgeId: string): void { for (const shown of this.shown.values()) if (shown.bridgeId === bridgeId) shown.held.distrust(); }

  /** This terminal did not stay as it was: its connection ended, or the page shows another one. */
  private notAlive(id: string): void {
    const shown = this.shown.get(id);
    if (shown && this.silent.get(shown.bridgeId)?.alive?.delete(id)) shown.held.distrust();
  }

  heldText(id: string) { return this.shown.get(id)?.held.text() ?? ''; }
  inputWaits(id: string): boolean {
    const shown = this.shown.get(id);
    // With the line standing, what was just typed is on its way and arrives also without the terminal.
    return this.inputPending(id) && !(shown && !shown.held.view && this.isReady(id, shown));
  }
  isOpening(): boolean { return this.opening(); }
  sendHeld(id: string) {
    const shown = this.shown.get(id);
    if (shown && this.isReady(id, shown)) { shown.held.sendNow(); shown.held.gap(); }
  }
  discardHeld(id: string) {
    const shown = this.shown.get(id);
    if (!shown) return;
    shown.typedAt = 0;
    const writer = this.writers.get(id), span = writer?.span, first = span && shown.held.isFirst(span), joined = span && shown.held.isBeforeFirst(span);
    if (first) writer!.drop();
    else if (!shown.held.view) return;
    if (!first || joined) shown.held.discard();
    this.tell(id, shown);
    if (!shown.held.view && !this.isReady(id, shown)) shown.held.close();
  }

  /** Locked, unlock over, or another enrollment: nothing typed before may reach this computer. */
  forgetHeld(bridgeId: string): void {
    const handover = this.handovers.get(bridgeId);
    if (handover) this.dropHeld(bridgeId, handover);
    for (const [id, shown] of this.shown) if (shown.bridgeId === bridgeId) {
      const typed = shown.held.view;
      const open = this.openAt(id)?.open;
      if (this.writers.get(id)?.drop()) this.inputEvent(id, 'lost');
      this.writers.get(id)?.told();
      shown.held.clear(); shown.held.close();
      if (open) this.missed.set(id, { unsent: open.unsent, maybe: open.maybe + open.sent.reduce((sum, [, characters]) => sum + characters, 0), at: open.at });
      this.lostChanged(id);
      if (typed) this.inputEvent(id, 'unsent');
    }
  }

  /**
   * True: the connection is silent, so input is held from now on. False: the same connection answered again. `returned`: it is probably
   * alive, but nothing has proved that since the page was away. Then a key that stops something must not wait, and where input is numbered it
   * goes out: on a dead connection it is not lost. Only for a computer that does not number it, text is held until this connection answers,
   * then it goes whatever the screen shows: it would have arrived anyway. A key that stops something goes at once if nothing waits before it.
   */
  setSilent(bridgeId: string, silent: boolean, returned = false): void {
    const transport = this.bridges.get(bridgeId)?.transport;
    if (!transport) return;
    if (silent && returned && this.numbersInput(bridgeId)) return;
    if (silent) {
      // Away once more before the answer: `ready` is gone, but it is still the same connection.
      const alive = returned ? new Set([...this.shown].filter(([id, shown]) => shown.bridgeId === bridgeId && (this.isReady(id, shown) || this.isPlanned(id, shown))).map(([id]) => id)) : undefined;
      for (const id of (returned && this.silent.get(bridgeId)?.alive) || []) alive!.add(id);
      this.silent.set(bridgeId, { alive }); this.unready(bridgeId);
      if (!alive) this.distrust(bridgeId);
      return;
    }
    const silence = this.silent.get(bridgeId);
    if (!silence) return;
    const trusted = silence.alive?.size ? silence.alive : undefined;
    if (trusted) {
      this.silent.delete(bridgeId);
      for (const id of trusted) {
        const shown = this.shown.get(id);
        if (!shown || shown.bridgeId !== bridgeId || this.owner(id) !== transport || !this.isFree(id)) { shown?.held.distrust(); continue; }
        shown.planned = transport; // until `compare`
        shown.held.answered();
      }
    }
    // Output that waited may have changed the screen. It arrives before this answer.
    void (transport.outputSettled?.(bridgeId) ?? Promise.resolve(true)).then(settled => {
      // Silent again, or replaced, meanwhile: that decides now.
      if (this.silent.get(bridgeId) !== (trusted ? undefined : silence) || this.bridges.get(bridgeId)?.transport !== transport) return;
      this.silent.delete(bridgeId);
      for (const [id, shown] of this.shown) {
        if (shown.bridgeId !== bridgeId) continue;
        if (!settled) shown.held.refuse(); // no answer from the terminal: the person decides
        this.compare(id, transport);
      }
    });
  }

  /** The new screen has come: once it is drawn, it is no longer the old one. */
  private screenCame(id: string, transport: TerminalTransportApi): void {
    const shown = this.shown.get(id), terminal = shown?.terminal;
    if (shown?.old) terminal!.drawn(() => {
      if (this.shown.get(id) !== shown || shown.terminal !== terminal || this.owner(id) !== transport) return;
      shown.old = false; terminal.loading?.(false);
    });
  }

  /** Once all is drawn: sends what is held if the screen is still the one it was typed for. */
  private compare(id: string, transport: TerminalTransportApi): void {
    const shown = this.shown.get(id), terminal = shown?.terminal;
    if (!shown || !terminal) return;
    terminal.drawn(() => {
      if (this.shown.get(id) === shown && shown.terminal === terminal && this.owner(id) === transport && this.isAttached(id) && this.isFree(id)) {
        shown.ready = transport; shown.before = null;
        shown.held.connected();
        if (shown.held.view) this.tell(id, shown); else this.mark(id, shown);
      }
    });
  }

  private writer(sessionId: string): InputWriter {
    let writer = this.writers.get(sessionId);
    if (!writer) this.writers.set(sessionId, writer = new InputWriter({
      screen: () => this.screenNow(sessionId),
      place: () => this.shown.get(sessionId)?.held.place ?? 0,
      notWritten: rest => this.takeBack(sessionId, rest),
      lost: gone => { if (gone) this.miss(sessionId, { maybe: gone.characters, at: gone.at }); this.inputEvent(sessionId, 'lost'); },
      changed: () => this.writerChanged(sessionId),
    }));
    return writer;
  }

  /** The terminal is no longer on the page: nothing can be offered there. */
  private endWriter(sessionId: string): void {
    const writer = this.writers.get(sessionId);
    if (!writer) return;
    this.writers.delete(sessionId);
    const unconfirmed = writer.unconfirmed;
    writer.dispose();
    if (unconfirmed && !this.disposed) this.inputEvent(sessionId, 'lost');
  }

  private screenNow(id: string): string | null {
    const shown = this.shown.get(id);
    if (!shown) return null;
    if (shown.drawnSince) { shown.drawnSince = false; shown.seen = shown.terminal.screen() ?? shown.before; }
    return shown.seen;
  }

  /** Output is drawn some time after it came: the screen may differ until then, and after. */
  private noteOutput(id: string): void {
    const shown = this.shown.get(id), terminal = shown?.terminal;
    if (!shown || !terminal) return;
    shown.drawnSince = true;
    if (shown.drawing) { shown.drawing = 'more'; return; }
    shown.drawing = 'last';
    terminal.drawn(() => {
      if (shown.terminal !== terminal) return;
      const more = shown.drawing === 'more';
      shown.drawing = false; shown.drawnSince = true;
      if (more) this.noteOutput(id);
    });
  }

  private writerChanged(id: string): void {
    const shown = this.shown.get(id);
    this.lostChanged(id);
    if (!shown) return;
    if (this.isFree(id)) this.releaseHeld(id);
    else shown.ready = shown.planned = undefined;
    this.tell(id, shown);
  }

  /** The computer has not written this input: it goes on like input typed while nothing was connected. */
  private takeBack(id: string, { parts, screen, at, refused, cut, span }: NotWritten): void {
    const shown = this.shown.get(id), handover = this.handoverOf(id);
    // What was typed during a planned change follows on it.
    const mine: Handover['held'] = [];
    if (shown && handover && !handover.open.has(id)) {
      handover.open.add(id);
      mine.push(...handover.held.filter(input => input.id === id && (input.typed ?? isTypedInput(input.data))));
      handover.held = handover.held.filter(input => input.id !== id);
    }
    const follows = cut ? [] : mine.splice(0), all = [...parts, ...follows.map(input => input.data)];
    if (!shown || !shown.held.takeBack(all, screen, at, refused, cut > 0, { from: follows.reduce((least, input) => Math.min(least, input.place ?? least), span.from), to: span.to })) this.dropped(id, all, at, cut);
    else {
      if (cut) this.dropped(id, [], at, cut);
      shown.ready = shown.planned = undefined;
    }
    for (const { data } of mine) if (!shown!.held.add(data)) this.dropped(id, [data]);
  }

  private isAttached(id: string): boolean {
    const selection = this.selections.get(id);
    return !!selection && this.bridges.has(selection.bridgeId) && !this.silent.has(selection.bridgeId);
  }

  /**
   * Changes a working connection for another one, already opened, without reordering input: what was typed before arrives over the old
   * connection first; what is typed meanwhile, keys and pastes alike, is held in its order and goes over the new one. Held input is
   * sent once or not at all. Input is held only at a moment when all of it has arrived, or when the old connection has just answered
   * quickly: a key held for long could answer another question. `usable`: whether the new connection still stands. Ends without a change if not.
   */
  /** `silent`: whether the old connection has not answered for seconds, also when that begins during the wait. Input that is numbered goes out again over the new one and is taken once. */
  async handover(bridgeId: string, change: () => void, usable: () => boolean = () => true, silent: () => boolean = () => false): Promise<void> {
    const safe = () => silent() && this.numbersInput(bridgeId);
    for (let again = AGAIN_MS; usable();) {
      const from = this.bridges.get(bridgeId)?.transport;
      if (!from || this.handovers.has(bridgeId)) { change(); return; }
      const asked = performance.now();
      const arrived = from.inputSettled?.(bridgeId) ?? Promise.resolve(true);
      // While somebody types there may never be a moment without input on its way, so one question is asked as well.
      const answered = (from.answers ?? from.outputSettled)?.call(from, bridgeId);
      let done = false;
      const silence = (async () => {
        while (!done && !safe()) await pause(200);
        if (!done) await pause(QUICK_MS);
        return false;
      })();
      const answer = await within(Promise.race([arrived, silence, ...(answered ? [answered] : [])]), SETTLE_MS);
      done = true;
      if (!usable()) return;
      // Ended, or as good as ended: the new one stands ready.
      if (answer !== true) { change(); return; }
      // Too slow to hold anything for. The next look finds a pause in typing at once.
      if (performance.now() - asked >= QUICK_MS) continue;
      if (await this.holdAndChange(bridgeId, from, change, usable)) return;
      // Not longer than the old connection stands: without it the new one is needed at once.
      for (const until = Date.now() + again; Date.now() < until && usable() && this.bridges.get(bridgeId)?.transport === from;) await pause(200);
      again = Math.min(2 * again, AGAIN_MAX_MS);
    }
  }

  /** False: nothing was changed, and what was held went over the old connection after all. */
  private async holdAndChange(bridgeId: string, from: TerminalTransportApi, change: () => void, usable: () => boolean): Promise<boolean> {
    const handover: Handover = { held: [], first: new Map(), open: new Set(), ready: new Set([...this.shown].filter(([id, shown]) => this.isReady(id, shown)).map(([id]) => id)) };
    this.handovers.set(bridgeId, handover);
    const settled = await within(from.inputSettled?.(bridgeId) ?? Promise.resolve(true), HANDOVER_MS);
    const stands = this.bridges.get(bridgeId)?.transport === from;
    if (this.handovers.get(bridgeId) === handover && stands && settled !== false && (settled === 'late' || !usable())) {
      this.handovers.delete(bridgeId);
      const rest = handover.held.splice(0);
      for (const id of new Set(rest.map(input => input.id))) {
        const mine = rest.filter(input => input.id === id);
        if (!this.putInFront(handover, id, mine)) for (const input of mine) this.sendAgain(input);
      }
      return false;
    }
    if (settled !== true) this.offerHeld(bridgeId, handover);
    else handover.deadline = setTimeout(() => this.dropHeld(bridgeId, handover), HANDOVER_MS);
    try { change(); }
    finally {
      const target = this.bridges.get(bridgeId)?.transport;
      if (!target || target === from) this.dropHeld(bridgeId, handover);
      else {
        handover.target = target;
        for (const { sessionId } of [...this.selections.values()]) this.releaseHeld(sessionId);
      }
    }
    return true;
  }

  /** The old connection ended while input was held: from here on it is like any input typed while nothing is connected. */
  private offerHeld(bridgeId: string, handover: Handover): void {
    if (this.handovers.get(bridgeId) === handover) for (const id of handover.first.keys()) this.offer(handover, id);
    this.dropHeld(bridgeId, handover);
  }

  private offer(handover: Handover, id: string): void {
    const { screen, at } = handover.first.get(id)!;
    const mine = handover.held.filter(input => input.id === id && (input.typed ?? isTypedInput(input.data)));
    // `takeOver` is for a terminal that holds nothing yet.
    if ((this.shown.get(id)?.held.view?.state === 'holding' && this.putInFront(handover, id, mine)) || (mine.length && this.shown.get(id)?.held.takeOver(mine.map(input => input.data), screen, at, mine.reduce<number | undefined>((least, { place }) => place === undefined ? least : Math.min(least ?? place, place), undefined)))) handover.held = handover.held.filter(input => input.id !== id);
  }

  private dropHeld(bridgeId: string, handover: Handover): void {
    clearTimeout(handover.deadline);
    if (this.handovers.get(bridgeId) === handover) this.handovers.delete(bridgeId);
    // As long as the input before it is not accounted for, it waits behind that. Not behind keys typed after it.
    if (!this.disposed) for (const id of handover.first.keys()) if (!this.isFree(id) && !this.shown.get(id)?.held.view) this.offer(handover, id);
    for (const { id, data, typed } of handover.held.splice(0)) if (typed ?? isTypedInput(data)) this.dropped(id, [data], handover.first.get(id)?.at);
  }

  private handoverOf(id: string) {
    const selection = this.selections.get(id);
    return selection && this.handovers.get(selection.bridgeId);
  }

  /** The session's terminal is attached to the new connection: its held input goes first, then whatever is typed next. */
  private releaseHeld(id: string): void {
    const handover = this.handoverOf(id), owner = this.owner(id);
    // Not while it is silent: keys typed since then are held and would be overtaken.
    if (!handover?.target || owner !== handover.target || !this.isAttached(id) || !this.isFree(id) || handover.open.has(id) || ['connecting', 'unavailable'].includes(owner.getMode(id))) return;
    handover.open.add(id);
    const shown = this.shown.get(id);
    if (shown && (!shown.held.view || handover.ready.has(id))) shown.planned = owner;
    const mine = handover.held.filter(input => input.id === id);
    handover.held = handover.held.filter(input => input.id !== id);
    if (this.putInFront(handover, id, mine)) { if (shown) shown.planned = undefined; return; }
    for (const input of mine) this.sendAgain(input);
  }

  /** Typed before what is held since the line fell silent: it goes in front of that, and both wait for the screen. */
  private putInFront(handover: Handover, id: string, mine: Handover['held']): boolean {
    const shown = this.shown.get(id), first = handover.first.get(id), typed = mine.filter(input => input.typed ?? isTypedInput(input.data));
    if (!shown?.held.view || !first || !typed.length) return false;
    // Where input goes straight on, it goes past what waits.
    if (shown.held.view.state === 'waiting' && (this.isReady(id, shown) || this.isPlanned(id, shown))) return false;
    const from = typed.reduce((least, { place }) => Math.min(least, place ?? least), Infinity);
    if (from === Infinity) return false; // typed while its terminal was not on the page
    // Keys typed for two screens: the first one coming back is not enough.
    const changed = first.screen !== (shown.terminal.screen() ?? shown.before);
    return shown.held.takeBack(typed.map(input => input.data), first.screen, first.at, changed, false, { from, to: from });
  }

  private sendAgain({ id, data, typed, place }: Handover['held'][number]): void {
    const held = this.shown.get(id)?.held, send = () => this.sendInput(id, data, typed);
    if (held && place !== undefined) held.sendFrom(place, send); else send();
  }

  noteUnsentInput(id: string, notice: TerminalInputNotice = 'unsent') {
    this.inputNotices.set(id, notice);
    if (notice === 'unsent' && !this.telling) { this.more.add(id); this.lostChanged(id); }
  }
  dismissInputNotice(id: string) { this.inputNotices.dismiss(id); this.told(id); }
  dismissMissedInput(id: string) { this.earlier.get(id)?.dismiss(); }

  private inputPending(id: string): boolean {
    return !!this.shown.get(id)?.held.view || !!this.writers.get(id)?.unconfirmed || !!this.handoverOf(id)?.held.some(input => input.id === id);
  }

  /** `size`: from the terminal on the page, so that one question for the screen is enough. */
  private attach(selection: Selection, transport: TerminalTransportApi, size?: TerminalSize): void {
    const { sessionId, bridgeId, handlers } = selection;
    const current = () => this.selections.get(sessionId) === selection && this.owner(sessionId) === transport;
    if (size) this.noteSize(sessionId, size, transport);
    selection.detach = transport.subscribeTerminal(sessionId, bridgeId, {
      onOutput: data => {
        if (!current()) return;
        handlers.onOutput(data);
        this.noteOutput(sessionId);
        const shown = this.shown.get(sessionId);
        if (shown?.held.view?.state === 'holding' && (this.silent.has(bridgeId) || shown.held.isSettling)) shown.terminal.drawn(() => shown.held.screenChanged());
      },
      onScreen: data => { if (current()) { if (readScreen(data).ended) this.shown.get(sessionId)?.held.refuse(); handlers.onScreen(data); this.noteOutput(sessionId); this.screenCame(sessionId, transport); this.compare(sessionId, transport); } },
      onInputEvent: event => {
        if (event === 'unheard') { this.unheard?.(bridgeId); return; }
        this.fromConnection(sessionId, event);
        if (event === 'stalled' || event === 'responding') this.unanswered?.(bridgeId, event === 'stalled');
      },
      writer: this.writer(sessionId),
      inputPending: () => this.inputPending(sessionId),
      earlier: this.earlierOf(sessionId, bridgeId),
    }, size);
  }

  private owner(id: string) {
    const selection = this.selections.get(id);
    return selection && this.bridges.get(selection.bridgeId)?.transport;
  }

  sendInput(id: string, data: string, typed?: boolean) {
    const shown = this.shown.get(id);
    const byHand = typed ?? isTypedInput(data);
    if (byHand && this.notes && !this.disposed && (shown || this.selections.has(id))) this.notes.typed(this.writer(id).name);
    if (shown && byHand && !this.bridges.has(shown.bridgeId)) this.wanted?.(shown.bridgeId);
    // Typed on without a pause: it belongs to the text that waits. A stop key does not wait where the terminal works.
    const joins = shown && byHand && shown.held.goesOn && Date.now() - shown.typedAt <= RUN_MS && !isStopKey(data);
    if (shown && byHand && !shown.held.isSending) shown.typedAt = Date.now();
    // A terminal that never showed a screen hands its input to the connection, which reports what it cannot send. Not past text that waits.
    const opening = shown && !shown.held.view && this.isAttached(id) && !shown.ready && shown.before === null && shown.terminal.screen() === null;
    // Input of a planned change keeps its order there. What is held already goes first.
    const change = this.handoverOf(id);
    const planned = shown && shown.held.view?.state !== 'holding' && (this.isPlanned(id, shown) || (this.isAttached(id) && change && !change.open.has(id) && (!shown.held.view || change.ready.has(id))));
    const alive = !!shown && !!this.silent.get(shown.bridgeId)?.alive?.has(id), stops = alive && isStopKey(data) && !shown.held.view;
    // Letters wait a moment longer for the screen: what is typed goes behind them. A key that stops something does not wait.
    if (byHand && isStopKey(data)) shown?.held.giveWay();
    const behind = !!shown && byHand && shown.held.isSettling;
    if (shown && !this.disposed && (joins || behind || (!opening && !planned && !stops && !this.isReady(id, shown)))) {
      if (byHand && !shown.held.add(data, alive, !this.isAttached(id) && !this.silent.has(shown.bridgeId))) this.dropped(id, [data]);
      return;
    }
    // What is sent again was typed before what waits: it does not go past it.
    if (byHand && !shown?.held.isSending) shown?.held.gap();
    const handover = this.handoverOf(id);
    if (handover && !handover.open.has(id)) {
      if (!handover.first.has(id)) handover.first.set(id, { screen: shown ? shown.terminal.screen() ?? shown.before : null, at: Date.now() });
      handover.held.push({ id, data, typed, place: shown?.held.place });
      this.releaseHeld(id);
      return;
    }
    const owner = this.owner(id);
    if (owner) {
      this.handing = { id, data };
      try { owner.sendInput(id, data, ...(typed === undefined ? [] : [typed])); } finally { this.handing = undefined; }
    }
    else if (byHand) this.dropped(id, [data]);
  }
  sendResize(id: string, cols: number, rows: number) {
    const owner = this.owner(id);
    owner?.sendResize(id, cols, rows);
    if (owner) this.noteSize(id, { cols, rows }, owner);
  }

  private noteSize(id: string, size: TerminalSize, over: TerminalTransportApi): void {
    const last = this.sizes.get(id);
    if (last && last.over !== over) this.earlierSizes.set(id, [...this.earlierSizes.get(id) ?? [], last]);
    this.sizes.set(id, { ...size, over });
  }

  /** Nothing more can arrive of what an earlier connection was given: the size it brought late, if any, gives way to the present one. */
  sizesAgain(bridgeId: string): void {
    for (const [id, earlier] of this.earlierSizes) if (this.selections.get(id)?.bridgeId === bridgeId) {
      this.earlierSizes.delete(id);
      const { cols, rows } = this.sizes.get(id)!;
      if (earlier.some(size => size.cols !== cols || size.rows !== rows)) this.owner(id)?.sendResize(id, cols, rows);
    }
  }
  getMode(id: string) { return this.owner(id)?.getMode(id) ?? 'unavailable'; }
  getFallbackReason(id: string) { return this.owner(id)?.getFallbackReason(id) ?? null; }

  private notifyMode(id: string, mode: TerminalTransportMode) {
    if (mode === 'connecting' || mode === 'unavailable') this.notAlive(id);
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
    this.notes?.dispose();
    this.disposed = true;
    for (const [bridgeId, handover] of this.handovers) this.dropHeld(bridgeId, handover);
    for (const id of [...this.shown.keys()]) this.forget(id);
    this.modes.clear();
    this.commands.clear();
    this.reachability.clear();
    for (const id of this.bridges.keys()) this.remove(id);
    this.selections.clear();
    for (const id of [...this.writers.keys()]) this.endWriter(id);
    this.inputNotices.dispose();
  }
}
