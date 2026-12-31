import type { InputWriter } from './input-writer';
import type { DirectMessage, TerminalDataHandlers as TerminalDataEvents } from '@ftown/protocol/direct-transport';

export * from '@ftown/protocol/direct-transport';

/**
 * What became of typed input. `unheard`: input waits and for a moment nothing has arrived; `stalled`: that lasts; `responding`: something
 * arrives again after `stalled`.
 * `confirmed`: all input so far arrived. `lost`: the connection ended before the computer confirmed the last input, which may or may
 * not have arrived. `unsent`: there was no connection, so the input went nowhere. `dropped`: so many characters
 * waited too long and were dropped. Never carries the input: it can be a password.
 */
export type TerminalInputNotice = 'lost' | 'unsent' | { dropped: number };

export type TerminalInputEvent = 'unheard' | 'stalled' | 'responding' | 'confirmed' | TerminalInputNotice;

export interface TerminalDataHandlers extends TerminalDataEvents {
  onInputEvent?: (event: TerminalInputEvent) => void;
  /** Numbers what the terminal sends, across connections. */
  writer?: InputWriter;
  /**
   * Whether typed input waits for a screen or for its confirmation. Asked when the attach goes out: then the screen has to come as the
   * computer has it now, so that it can be compared with the one the person typed for, and a new size is said only after it.
   */
  inputPending?: () => boolean;
  /** What pages before this one have typed here and nobody confirmed. */
  earlier?: EarlierWriters;
}

/** Asks the computer what it has written of input that earlier pages sent. */
export interface EarlierWriters {
  /** What to attach for, always right before the terminal's own attach: the computer's output tells about the writer that attached last. */
  asks(): Array<{ writer: string; a: number; sent: number }>;
  written(answer: Extract<DirectMessage, { kind: 'written' }>): void;
  /** No answer will come any more. */
  unanswered(): void;
  /** Set by the connection: asks again, with the terminal's own attach behind it. */
  again?: () => void;
}

/**
 * Typed input whose text the page has given up, in characters. `unsent`: it surely did not arrive. `maybe`: nobody knows. `answered`: some of
 * `unsent` was sent, and the computer has said since that it did not get it. `at`: when the first of it was typed. `more`: something else was not sent, and nobody counted it.
 */
export interface LostInput { unsent: number; maybe: number; answered: boolean; at: number; more?: true }

/** Input typed before the page was loaded. `missing`: it did not arrive. `unsure`: some of it may have. `asking`: that is not known yet. */
export interface MissedInputView { state: 'asking' | 'missing' | 'unsure'; characters: number; at: number }

export interface TerminalSize { cols: number; rows: number }

/** Never carries the input itself, so that it can be kept in page state. `waiting`: it is sent only when the person says so. */
export interface HeldInputView {
  /** `unconfirmed`: some of it was sent, and it is being found out whether it arrived. */
  state: 'holding' | 'waiting' | 'unconfirmed';
  characters: number;
  /** Only when there are several. */
  lines?: number;
  /** A key among them that stops something, such as Ctrl-C. */
  key?: string;
  /** Characters typed later, after a gap. They are offered on their own. */
  later?: number;
  /** No more is held until the person sends or discards. */
  full?: boolean;
  /** The new screen is there, so the person can send it. */
  canSend?: boolean;
}

export interface HeldInputTerminal {
  /** The whole visible screen as one comparable value, or null while nothing is drawn. */
  screen(): string | null;
  /** A new connection is about to be asked for the screen, by the transport itself. Returns the size of the terminal, if it has one. */
  opening?(): TerminalSize | undefined;
  /** Calls back once everything handed to the terminal so far is on the screen. */
  drawn(done: () => void): void;
  heldInput(view: HeldInputView | null): void;
  missedInput?(view: MissedInputView | null): void;
  /** True: it is connected again and still shows the screen from before. */
  loading?(loading: boolean): void;
  /** Whether what is typed now goes out at once: signed on to the program whose screen is drawn, and nothing waits before it. */
  takesInput?(takes: boolean): void;
  /** Typed input was dropped while the terminal was not attached, so no other handler hears of it. */
  unsent(notice?: TerminalInputNotice): void;
}

/** How long a connection to a remembered address may take. The address either answers at once or is not reachable from here. */
export const ADDRESSED_TIMEOUT_MS = 2_500;
/** Loopback WS rung: TCP connect + hello round-trip budget on 127.0.0.1. */
export const LOOPBACK_TIMEOUT_MS = 1_500;

/**
 * Local-rung reachability info a bridge advertises inside its bridges:presence
 * connInfo. Presence visibility is scoped to the owning user's JWT, so nonce
 * possession + loopback reachability proves same user, same machine (L2).
 */
export interface BridgeLocalAdvert {
  localPort: number;
  /** Legacy fixture compatibility; never authorization or transmitted. */
  localNonce?: string;
}

export type TerminalTransportMode = 'direct' | 'local' | 'centrifugo' | 'connecting' | 'unavailable';

/**
 * Why a terminal lost or could not establish its direct connection. `null` when direct
 * (or not yet resolved). UI-only diagnostic — additive extension to the
 * frozen wire contract above (no wire-format change), following the same
 * precedent as `onNewWatcher`.
 */
export type FallbackReason = 'pairing_failed' | 'peer_lost' | null;

/**
 * The ONLY surface useTerminal may consume. Implemented by HybridTerminalTransport.
 * Enforces R1 (single active path per session, resync on every switch) and R3
 * (direct-attached sessions neither subscribe to terminal:* nor send watch heartbeats).
 */
export interface TerminalTransportApi {
  /** Returns an unsubscribe function. Idempotent per (sessionId, handlers) pair. */
  subscribeTerminal(
    sessionId: string,
    bridgeId: string,
    handlers: TerminalDataHandlers,
    /** The size of the terminal on the page, said before the screen is asked for. Leave it out while the terminal is hidden. */
    size?: TerminalSize,
  ): () => void;
  /** `typed` false: the terminal made this input itself, for example out of scrolling, so nobody misses it. Default: judged by its content. */
  sendInput(sessionId: string, data: string, typed?: boolean): void;
  sendResize(sessionId: string, cols: number, rows: number): void;
  /** What the person still has to be told about input to this session, also after the terminal was mounted anew. */
  getInputNotice?(sessionId: string): TerminalInputNotice | null;
  /** True as soon as all input to this bridge has arrived; false when the connection ended before. */
  inputSettled?(bridgeId: string): Promise<boolean>;
  /** True once everything the computer had sent to its terminals before this call has been handed on; false when the connection ends before. */
  outputSettled?(bridgeId: string): Promise<boolean>;
  /** True once the computer has answered, also when output still waits there; false when the connection ends before. */
  answers?(bridgeId: string): Promise<boolean>;
  /** A terminal for this session is on the page. Input it types while the computer is away is then held, see HeldInput. */
  showTerminal?(sessionId: string, bridgeId: string, terminal: HeldInputTerminal): () => void;
  /** Input that waits for the person: its text to look at or copy, sending it, forgetting it. */
  heldText?(sessionId: string): string;
  /** Something typed for this session has not reached it, and would be given up if its terminal closed. */
  inputWaits?(sessionId: string): boolean;
  /** A terminal on the page has no screen yet, though its computer is connected. */
  isOpening?(): boolean;
  /** `quiet`: every terminal on the page stands and nobody types there. Anything else: it was not so within its time, or the call was ended. */
  quiet?(signal: AbortSignal): Promise<string>;
  sendHeld?(sessionId: string): void;
  discardHeld?(sessionId: string): void;
  /** Input was typed while the computer was offline and not attached: `getInputNotice` returns it from now on. */
  noteUnsentInput?(sessionId: string, notice?: TerminalInputNotice): void;
  /** The person closed the line about lost input. */
  dismissInputNotice?(sessionId: string): void;
  /** What the person has not yet read about lost input, null: nothing. The line after a reload counts the same. */
  lostInput?(sessionId: string): LostInput | null;
  /** Calls back when that has changed. */
  onLostInputChange?(cb: (sessionId: string) => void): () => void;
  /** The same for the line about input from before the page was loaded. */
  dismissMissedInput?(sessionId: string): void;
  getMode(sessionId: string): TerminalTransportMode;
  onModeChange(cb: (sessionId: string, mode: TerminalTransportMode) => void): () => void;
  /** Bridge ids with a currently attached Local or P2P transport. */
  getDirectlyReachableBridgeIds(): string[];
  /** Fires when a bridge gains or loses its direct Local/P2P path. */
  onBridgeReachabilityChange(cb: (bridgeId: string, reachable: boolean) => void): () => void;
  /** Reports the current bridges offering dashboard commands over an attached Local/P2P channel, then every change. */
  onDirectCommandBridgesChange(cb: (bridgeIds: readonly string[]) => void): () => void;
  /** Why the direct connection is unavailable; `null` for direct/connecting. */
  getFallbackReason(sessionId: string): FallbackReason;
  dispose(): void;
}

/** How long after a direct channel connects the client waits to hear whether the bridge serves commands on it. */
export const COMMANDS_ANNOUNCE_MS = 1_500;

/** A command that never left this client on the direct channel; sending it another way cannot duplicate it. */
export class DirectUnsentError extends Error {
  constructor() { super('Direct command was not sent'); this.name = 'DirectUnsentError'; }
}

/** One command in flight on a direct channel: `sent` settles when it has left (or could not), `answer` with the bridge's reply. */
export interface DirectCommandHandle<T> { sent: Promise<void>; answer: Promise<T> }
