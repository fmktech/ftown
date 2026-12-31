"use client";

import { BridgeBadge, type BridgeIdentity } from "./BridgeBadge";
import { useEffect, useLayoutEffect, useRef, useState, useCallback, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { TokenUsage } from "@/hooks/useSessionEvents";
import { ShellType, SessionUsage } from "@/types";
import { useTerminal } from "@/hooks/useTerminal";
import { type HeldInputView, LostInput, MissedInputView, FallbackReason, TerminalInputNotice, TerminalSize, TerminalTransportApi, TerminalTransportMode } from "@/lib/direct-transport/contract";
import { formatTokens, formatUsage, formatUsageDetail } from "@/lib/format-usage";
import { isTypedInput } from "@/lib/direct-transport/input-confirmation";
import { terminalBufferText } from "@/lib/terminal-text";
import { findTerminalLinks } from "@/lib/terminal-links";
import { copyText } from "@/lib/copy-text";
import { isCtrlV, pressInXterm } from "@/lib/terminal-key";
import { CLAUDE_CODE_SHELLS, isApplePlatform, parseOsc52, pasteEventContent, readLocalClipboard, type PasteChoice } from "@/lib/terminal-clipboard";
import type { SessionClipboard } from "@/hooks/useSessionClipboard";
import { TerminalClipboardNotices, type CopyNotice } from "./TerminalClipboardNotices";
import { CHECKING } from "@/lib/pq/checking";
import { screenState } from "@/lib/pq/screen-state";
import { HeldInputNotice } from "./HeldInputNotice";
import { HarnessIcon } from "./HarnessIcon";
import { PullRequestLink } from "./PullRequestLink";
import { readScreen, SCREEN_REDRAWN, SCREEN_RESET } from "@ftown/protocol/terminal-screen";
import { noteSkippedOutput } from "@/lib/skipped-output-note";
import { managementSoon } from "@/lib/management-loader";
import "@xterm/xterm/css/xterm.css";

export interface TerminalHandle {
  sendInput: (data: string) => void;
  focus: () => void;
  refit: () => void;
  /** Plain text of the terminal buffer (see terminalBufferText). "" before xterm is initialised. */
  getText: (options?: { maxLines?: number }) => string;
  /** Paste client text like xterm's own paste: normalises newlines, adds bracketed-paste markers when
   *  the app enabled them, and reaches the PTY through the normal onData path. Empty string: no-op. */
  paste: (text: string) => void;
  /** A key pressed in another field than xterm's own. True: it went to the terminal. */
  pressKey: (event: KeyboardEvent) => boolean;
}

/** What only the terminal knows about its connection, in words for the bar above it. */
export interface TerminalNow {
  /** "Direct connection", "Encrypted relay", "Offline". Null before the first connection. */
  connection: string | null;
  /** Set when typing does not go through as usual. Not set while the computer is offline: the notice over the terminal says that. */
  problem: string | null;
  /** Tokens used, if known. */
  tokens: string | null;
}

interface TerminalProps {
  workspacePath?: string;
  transport: TerminalTransportApi | null;
  sessionId: string | null;
  bridgeId: string | null;
  isRunning: boolean;
  bridgeIdentity?: BridgeIdentity;
  headerActions?: ReactNode;
  sessionName?: string | null;
  pullRequestUrl?: string;
  usage?: TokenUsage;
  /** Persisted usage totals from the session record; shown when no live activity usage is present. */
  persistedUsage?: SessionUsage;
  onMobileTap?: () => void;
  shellType?: ShellType;
  /** Fired when a lone ESC (interrupt) keystroke is sent, for optimistic idle. */
  onInterrupt?: () => void;
  /** Set while the session's computer is offline: no attach is attempted, input is disabled and this notice is shown. */
  offlineNotice?: string | null;
  /** The computer is dialled again only after some time; `asked`: sooner, because somebody pressed the button or typed. */
  waiting?: "long" | "asked" | false;
  onHurry?: () => void;
  /** Another number: another connection to the computer. The terminal stays; `transport` keeps its subscription and asks the new connection for the screen. */
  connection?: number;
  /** Set on a phone: the session bar is then one line, and `menu` shows the details that do not fit. */
  phoneBar?: { status: ReactNode; menu: (details: string[]) => ReactNode };
  /** Takes the place of the whole session bar, `headerActions` and `phoneBar` included. */
  bar?: (now: TerminalNow) => ReactNode;
  /** A line between the bar and the screen, which gets smaller by it. `lastUse`: when the person last used this terminal. */
  strip?: (lastUse: () => number, copy: (text: string) => void) => ReactNode;
  /** Clipboard of the computer the person sits at. Without it, text pastes work and images and copy requests do nothing. */
  clipboard?: SessionClipboard;
}

/** The session whose terminal had the keyboard when it was mounted anew for a new connection: the next one takes it over. */
let keyboardLeftAt: { sessionId: string | null; at: number } | null = null;

/** A program may copy by itself only this long after the person last used the terminal. */
const RECENT_USE_MS = 5_000;

/** A standalone ESC is an interrupt; arrow/function keys are multi-byte CSI/SS3
 *  sequences that merely start with ESC, so only a lone \x1b counts. */
function isLoneInterrupt(data: string): boolean {
  return data === "\x1b";
}

interface TransportModeBadgeConfig {
  label: string;
  title: string;
  color: string;
  glow?: string;
}

const TRANSPORT_MODE_BADGES: Record<TerminalTransportMode, TransportModeBadgeConfig> = {
  direct: {
    label: "P2P",
    title: "Terminal connected directly over WebRTC — data stays on your network.",
    color: "var(--accent)",
    glow: "var(--accent-glow)",
  },
  local: {
    label: "Local",
    title: "Terminal connected over a local socket — data never leaves this machine.",
    color: "var(--accent)",
    glow: "var(--accent-glow)",
  },
  centrifugo: {
    label: "Solo hub",
    title: "Terminal connected through your self-hosted Solo hub.",
    color: "var(--text-muted)",
  },
  unavailable: {
    label: "No terminal connection",
    title: "Waiting for a direct connection to the session’s computer. Terminal input is paused.",
    color: "var(--status-pending)",
  },
  connecting: {
    label: "…",
    title: "Negotiating the fastest available terminal connection.",
    color: "var(--text-faint)",
  },
};

/** Show how this Solo terminal reached the LAN hub. */
const CENTRIFUGO_REASON_TITLES: Record<Exclude<FallbackReason, null>, string> = {
  pairing_failed:
    "Direct connection unavailable. Terminal connected through your Solo hub.",
  peer_lost: "Direct connection lost. Terminal connected through your Solo hub.",
};

const STALLED_BADGE: TransportModeBadgeConfig = {
  label: "Not responding",
  title: "The session’s computer has not answered your last input yet, and nothing arrives from it.",
  color: "var(--status-pending)",
};

/** A screen that comes sooner after a reconnect is not announced: nothing flickers. */
const LOADING_AFTER_MS = 500;
/** A computer that is there but does not send the screen says nothing. Then the person can ask again. */
const LOADING_LONG_MS = 10_000;

const INPUT_NOTICES = {
  lost: "Your last input may not have arrived",
  unsent: "Not connected: your input was not sent",
};
const inputNoticeText = (notice: TerminalInputNotice) => typeof notice === "string" ? INPUT_NOTICES[notice]
  : `Not sent in time: ${notice.dropped.toLocaleString("en-US")} ${notice.dropped === 1 ? "character was" : "characters were"} dropped.`;

/** One line for all of it: what surely did not arrive, and what nobody knows about. */
export const lostInputText = ({ unsent, maybe, answered, more }: LostInput): string => {
  const count = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "character" : "characters"}`;
  const sure = answered ? `${count(unsent)} did not arrive` : `${count(unsent)} ${unsent === 1 ? "was" : "were"} not sent`;
  const line = !maybe ? `${sure}.` : !unsent ? `${count(maybe)} may not have arrived.` : `${sure}, ${maybe.toLocaleString("en-US")} more may not have arrived.`;
  return more ? `${line} More was typed and not sent.` : line;
};

/** `at` of another day says so: the line stays for a day. */
export const missedInputText = ({ state, characters, at }: MissedInputView, now = new Date()): string => {
  const typed = new Date(at), time = typed.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const what = `${characters.toLocaleString("en-US")} ${characters === 1 ? "character" : "characters"} from ${typed.toDateString() === now.toDateString() ? "" : "yesterday "}${time}`;
  return state === "missing" ? `${what} did not arrive.` : state === "unsure" ? `Up to ${what} may not have arrived.` : `${what} not confirmed yet`;
};

const transportModeBadge = (mode: TerminalTransportMode, workspacePath?: string): TransportModeBadgeConfig => mode === 'local' && workspacePath
  ? { ...TRANSPORT_MODE_BADGES.local, label: workspacePath, title: 'Authenticated workspace terminal' }
  : TRANSPORT_MODE_BADGES[mode];

function TransportModeBadge({
  mode,
  fallbackReason,
  workspacePath,
  stalled,
}: {
  stalled: boolean;
  workspacePath?: string;
  mode: TerminalTransportMode | null;
  fallbackReason?: FallbackReason;
}) {
  if (!mode) return null;
  const config = stalled ? STALLED_BADGE : transportModeBadge(mode, workspacePath);
  const title =
    !stalled && mode === "centrifugo" && fallbackReason
      ? CENTRIFUGO_REASON_TITLES[fallbackReason]
      : config.title;

  return (
    <span
      title={title}
      className="flex items-center gap-1 shrink-0"
      style={{
        fontSize: 10,
        lineHeight: 1,
        letterSpacing: "0.04em",
        color: config.color,
        background: "var(--bg-elevated)",
        border: "1px solid var(--border-muted)",
        borderRadius: "var(--radius-sm)",
        padding: "3px 6px",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 5,
          height: 5,
          borderRadius: "50%",
          background: config.color,
          boxShadow: config.glow ? `0 0 5px ${config.glow}` : undefined,
          flexShrink: 0,
        }}
      />
      {config.label}
    </span>
  );
}

export const Terminal = forwardRef<TerminalHandle, TerminalProps>(function Terminal({ workspacePath, transport: liveTransport, offlineNotice, waiting, onHurry, connection: connectionNumber, sessionId, bridgeId, isRunning, bridgeIdentity, headerActions, bar, strip, sessionName, pullRequestUrl, usage, persistedUsage, onMobileTap, shellType, onInterrupt, clipboard, phoneBar }, ref) {
  // An offline computer is never attached to; clearing the notice restores the transport and the normal attach.
  const transport = offlineNotice ? null : liveTransport;
  const containerRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const onMobileTapRef = useRef(onMobileTap);
  const onInterruptRef = useRef(onInterrupt);
  const shellTypeRef = useRef(shellType);
  const sessionIdRef = useRef(sessionId);
  const didScrollRef = useRef(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  sessionIdRef.current = sessionId;

  const [copyNotice, setCopyNotice] = useState<CopyNotice | null>(null);
  /** When the person last used this terminal for the session it shows. */
  const lastUseRef = useRef(-Infinity);
  /** True while a screen resync is being parsed: it repeats old output, which must not copy again. */
  const replayingRef = useRef(false);

  const handleOutput = useCallback((data: string) => {
    if (keptRef.current) { keptRef.current = false; xtermRef.current?.write(SCREEN_RESET); }
    xtermRef.current?.write(data);
  }, []);

  // Full screen resync (was the `screen_dump` branch): reset then write.
  const handleScreen = useCallback((data: string) => {
    const term = xtermRef.current;
    if (!term) return;
    // The computer has nothing left of a program that ended, an older one never has. What the person sees here is more.
    const { ended, empty } = readScreen(data);
    if (empty && (ended || endedRef.current) && drawnRef.current) { screenDueRef.current = false; keptRef.current = true; return; }
    keptRef.current = false;
    if (screenDueRef.current) {
      screenDueRef.current = false;
      if (!data.startsWith(SCREEN_RESET + SCREEN_REDRAWN)) {
        if (sizeDueRef.current) redrawDueRef.current = true; else redrawBySizeRef.current();
      }
    }
    // Writes are parsed later and in order, so the reset and the marks travel with them: what waits to be drawn stays above the
    // reset, and the old screen stands until the new one is there. An older computer sends no reset of its own.
    if (!data.startsWith(SCREEN_RESET)) term.write(SCREEN_RESET);
    if (!data) return;
    term.write("", () => { replayingRef.current = true; runRef.current = `?${++unnamedRef.current}`; }); // its head names the run
    term.write(data, () => { replayingRef.current = false; drawnRef.current = true; managementSoon(); });
  }, []);

  /** The computer's screen has been drawn: only then a key can be meant for what is shown. */
  const drawnRef = useRef(false);
  const endedRef = useRef(false);
  /** The run of the program that what is drawn belongs to. An older computer names none: then no screen is the same as one before. */
  const runRef = useRef("");
  const unnamedRef = useRef(0);
  /** The last run that was named here. */
  const namedRef = useRef("");
  /** What stands here is from before the computer's last screen, which was empty: it goes with the next output, and nothing is typed for it. */
  const keptRef = useRef(false);
  /** The next screen is the first one after opening the terminal. */
  const screenDueRef = useRef(false);
  /** The terminal was hidden when it was opened: its size is said as soon as it has one, even if xterm sees no change. */
  const sizeDueRef = useRef(false);
  /** And its screen has to be drawn again then. */
  const redrawDueRef = useRef(false);
  const redrawTimerRef = useRef<number | null>(null);
  const cancelRedraw = () => {
    if (redrawTimerRef.current !== null) window.clearTimeout(redrawTimerRef.current);
    redrawTimerRef.current = null;
  };
  /**
   * Only for a screen whose bridge does not have it drawn again: hidden cursor and mouse format are missing until the size
   * changes. The program inside sees that change too, and bash erases a line of output above a prompt that ends at the edge.
   */
  const redrawBySizeRef = useRef(() => {});
  redrawBySizeRef.current = () => {
    const term = xtermRef.current;
    if (!term || term.cols <= 2) return;
    cancelRedraw();
    sendResizeRef.current(term.cols - 1, term.rows);
    redrawTimerRef.current = window.setTimeout(() => {
      redrawTimerRef.current = null;
      if (xtermRef.current === term && sessionIdRef.current) sendResizeRef.current(term.cols, term.rows);
    }, 120);
  };

  const { subscribe, resume, opening, sendInput, sendResize, mode, fallbackReason, stalled, inputNotice, lostInput, noteUnsentInput, dismissInputNotice } = useTerminal(transport, sessionId, bridgeId, handleOutput, handleScreen, liveTransport);
  /** The transport has asked a new connection for the screen, see `opening`. */
  const openedRef = useRef(false);
  const askedBeforeRef = useRef(0);
  const openingRef = useRef<() => TerminalSize | undefined>(() => undefined);
  const [held, setHeld] = useState<HeldInputView | null>(null);
  const [missed, setMissed] = useState<MissedInputView | null>(null);
  /** Connected again, and the screen is still the one from before. */
  const [loading, setLoading] = useState(false);
  /** How often the person asked for the screen again. */
  const [asked, setAsked] = useState(0);
  const noteUnsentRef = useRef(noteUnsentInput);
  noteUnsentRef.current = noteUnsentInput;
  const prevSessionIdRef = useRef<string | null>(null);
  // Another session never shows the screen of the one before, also while its computer is offline. This runs before the terminal
  // is shown to the transport, which reads its screen.
  useEffect(() => {
    const term = xtermRef.current;
    if (!term || !sessionId || prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    drawnRef.current = keptRef.current = false;
    term.clear();
    term.reset();
    // Output of the session before may still wait to be drawn.
    term.write("\x1bc", () => { drawnRef.current = false; namedRef.current = ""; });
  }, [sessionId]);
  // Also while the computer is offline and `transport` is withheld: that is when input has to be held.
  useEffect(() => {
    if (!sessionId || !bridgeId || !liveTransport?.showTerminal) return;
    const hide = liveTransport.showTerminal(sessionId, bridgeId, {
      screen: () => xtermRef.current && drawnRef.current && !keptRef.current ? `${runRef.current}\n${screenState(xtermRef.current)}` : null,
      opening: () => openingRef.current(),
      drawn: done => { xtermRef.current?.write("", done); },
      heldInput: setHeld,
      missedInput: setMissed,
      loading: setLoading,
      // Nothing is drawn for it: the text that waits says so itself.
      takesInput: takes => { containerRef.current?.toggleAttribute("data-takes-input", takes); },
      unsent: notice => noteUnsentRef.current(notice),
    });
    return () => { hide(); openedRef.current = false; setHeld(null); setMissed(null); setLoading(false); };
  }, [liveTransport, sessionId, bridgeId]);
  const ended = !isRunning && !offlineNotice;
  endedRef.current = ended;
  useEffect(() => { if (ended && sessionId) liveTransport?.discardHeld?.(sessionId); }, [ended, liveTransport, sessionId]);
  /** True while a wheel or touch movement is handled: whatever keys it is turned into, nobody typed them. */
  const scrollingRef = useRef(false);
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = (data) => {
    const scrolled = scrollingRef.current;
    if (offlineNotice && !scrolled && isTypedInput(data)) {
      // Holds it, or reports it as not sent.
      if (sessionId && liveTransport?.showTerminal) liveTransport.sendInput(sessionId, data, true);
      else noteUnsentInput();
    }
    if (!transport || !sessionId) return;
    const connected = transport.getMode(sessionId) !== "unavailable";
    // Without a connection the transport sends nothing and says so.
    if (scrolled) sendInput(data, false);
    else sendInput(data);
    if (connected && isLoneInterrupt(data)) onInterruptRef.current?.();
  };
  /** The size the computer was told last. */
  const saidRef = useRef<TerminalSize | undefined>(undefined);
  const sendResizeRef = useRef(sendResize);
  sendResizeRef.current = (cols, rows) => { if (transport) saidRef.current = { cols, rows }; sendResize(cols, rows); };

  const showPasteNotice = clipboard?.showPasteNotice;
  const hidePasteNotice = useCallback(() => showPasteNotice?.(null), [showPasteNotice]);
  const hideCopyNotice = useCallback(() => setCopyNotice(null), []);
  const copyFromTerminal = async (text: string) => {
    setCopyNotice(await copyText(text) ? { kind: "copied" } : { kind: "error", text: "The browser did not allow copying." });
  };

  /** A program in the terminal asks to copy (OSC 52). It gets the clipboard by itself only while the person is working right here. */
  const copyRequestRef = useRef<(data: string) => void>(() => {});
  copyRequestRef.current = (data) => {
    const request = parseOsc52(data);
    if (!clipboard || clipboard.copyMode === "off" || request.kind === "ignored" || replayingRef.current) return;
    const session = sessionName || "This session";
    if (request.kind === "too_large") { setCopyNotice({ kind: "error", text: `${session} tried to copy more text than allowed.` }); return; }
    const { text } = request;
    const offer = () => setCopyNotice({ kind: "offer", session, text });
    const inUse = Date.now() - lastUseRef.current < RECENT_USE_MS && document.visibilityState === "visible" && document.hasFocus()
      && containerRef.current?.checkVisibility?.({ visibilityProperty: true }) !== false;
    if (clipboard.copyMode === "ask" || !inUse || !navigator.clipboard?.writeText) { offer(); return; }
    const requestedFor = sessionId;
    navigator.clipboard.writeText(text).then(() => setCopyNotice({ kind: "copied" }),
      // Safari refuses outside a click. The button is one.
      () => { if (sessionIdRef.current === requestedFor) offer(); });
  };

  const insertInto = (target: string | null) => (text: string) => {
    if (!xtermRef.current || sessionIdRef.current !== target || !canTypeRef.current()) return false;
    xtermRef.current.paste(text);
    return true;
  };
  const canTypeRef = useRef<() => boolean>(() => false);
  canTypeRef.current = () => !!transport && !!sessionId && isRunning && !offlineNotice && transport.getMode(sessionId) !== "unavailable";

  /** Starts a paste for the session on screen now; `choice` may still be on its way from the browser. */
  const pasteRef = useRef<(choice: PasteChoice | Promise<PasteChoice>) => void>(() => {});
  pasteRef.current = (choice) => {
    const term = xtermRef.current;
    if (!term || !sessionId || !bridgeId || !clipboard) return;
    const insert = insertInto(sessionId);
    const paste = { sessionId, bridgeId, insert, bracketed: term.modes.bracketedPasteMode, session: sessionName || "The session", computer: bridgeIdentity?.name || "The session's computer", offline: !!offlineNotice };
    const start = (value: PasteChoice) => {
      if (value.kind === "text") {
        if (!insert(value.text)) clipboard.showPasteNotice({ sessionId, tone: "error", text: sessionIdRef.current === sessionId
          ? `${paste.session} cannot take input now. The text was not pasted.` : `${paste.session} is no longer shown. The text was not pasted.` });
      }
      else if (value.kind === "files") clipboard.pasteImages({ ...paste, files: value.files });
    };
    if (choice instanceof Promise) {
      choice.then(start, () => clipboard.showPasteNotice({ sessionId, tone: "error", text: "The browser did not allow reading the clipboard. Press Cmd+V to paste." }));
    } else start(choice);
  };

  /** Claude reads its host's clipboard on Ctrl+V. On a host without one the key would do nothing, so it pastes from here instead. */
  const ctrlVPastesHereRef = useRef<() => boolean>(() => false);
  ctrlVPastesHereRef.current = () => !!shellType && CLAUDE_CODE_SHELLS.has(shellType) && !!bridgeId && clipboard?.hostClipboard(bridgeId) === false;

  /** Fits the terminal into its box. Undefined while that is hidden or too small: the size xterm has then is not one of this page. */
  const fit = (): TerminalSize | undefined => {
    const box = containerRef.current, addon = fitAddonRef.current, term = xtermRef.current;
    if (!box?.clientWidth || !box.clientHeight || !addon || !term) return undefined;
    const fits = addon.proposeDimensions();
    if (!fits || !(fits.cols > 2 && fits.rows > 1)) return undefined;
    addon.fit();
    return { cols: term.cols, rows: term.rows };
  };

  const saySize = (cols: number, rows: number) => {
    const redraw = redrawDueRef.current;
    sizeDueRef.current = redrawDueRef.current = false;
    if (redraw) redrawBySizeRef.current(); else sendResizeRef.current(cols, rows);
  };

  // Always the real size, see redrawBySize for the one exception.
  const fitAndSyncResize = () => {
    const size = fit();
    if (size && sessionIdRef.current) saySize(size.cols, size.rows);
  };

  openingRef.current = () => {
    opening();
    const size = saidRef.current = fit();
    openedRef.current = screenDueRef.current = true;
    // The screen may come before the computer counts as online here: until then no size can be said.
    sizeDueRef.current = !size || !!offlineNotice;
    redrawDueRef.current = false;
    return size;
  };

  useImperativeHandle(ref, () => ({
    sendInput(data: string) {
      lastUseRef.current = Date.now();
      sendInputRef.current(data);
    },
    focus() {
      const term = xtermRef.current as unknown as { focus?: () => void } | null;
      if (typeof term?.focus === "function") term.focus();
      else containerRef.current?.querySelector("textarea")?.focus();
    },
    refit() {
      fitAndSyncResize();
    },
    getText(options) {
      const term = xtermRef.current;
      return term ? terminalBufferText(term.buffer.active, options) : "";
    },
    paste(text: string) {
      const term = xtermRef.current;
      if (!term || !text) return;
      lastUseRef.current = Date.now();
      term.paste(text);
    },
    pressKey(event) {
      const field = containerRef.current?.querySelector("textarea");
      return !!field && pressInXterm(field, event);
    },
  }), []);

  useEffect(() => { onMobileTapRef.current = onMobileTap; }, [onMobileTap]);
  useEffect(() => { onInterruptRef.current = onInterrupt; }, [onInterrupt]);
  useEffect(() => { shellTypeRef.current = shellType; }, [shellType]);
  // Initialize xterm once
  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerm({
      theme: {
        background: "#07070a",
        foreground: "#e8e8f0",
        cursor: "#00ff88",
        cursorAccent: "#07070a",
        selectionBackground: "rgba(0, 255, 136, 0.15)",
        black: "#0a0a0d",
        red: "#ff4466",
        green: "#00ff88",
        yellow: "#ffaa00",
        blue: "#44aaff",
        magenta: "#cc66ff",
        cyan: "#00ddff",
        white: "#c8c8d8",
        brightBlack: "#44444f",
        brightRed: "#ff6680",
        brightGreen: "#33ffaa",
        brightYellow: "#ffcc44",
        brightBlue: "#66bbff",
        brightMagenta: "#dd88ff",
        brightCyan: "#44eeff",
        brightWhite: "#e8e8f0",
      },
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace",
      fontSize: 13,
      lineHeight: 1.25,
      letterSpacing: 0.3,
      cursorBlink: true,
      cursorStyle: "block",
      scrollback: 10000,
      allowProposedApi: true,
      // Option+drag on a Mac selects here while a program owns the mouse, like Shift+drag does elsewhere.
      macOptionClickForcesSelection: true,
      // @ts-expect-error padding is a proposed API
      padding: 12,
    });

    const fitAddon = new FitAddon();
    const unicode11Addon = new Unicode11Addon();
    term.loadAddon(fitAddon);
    term.loadAddon(unicode11Addon);
    const linkProviderDisposable = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const links = findTerminalLinks(term.buffer.active, bufferLineNumber);
        callback(links.length === 0 ? undefined : links.map((link) => ({
          range: link.range,
          text: link.url,
          activate: () => {
            window.open(link.url, "_blank");
          },
        })));
      },
    });
    term.open(containerRef.current);
    term.unicode.activeVersion = "11";

    xtermRef.current = term;
    fitAddonRef.current = fitAddon;
    fit();

    // Disable mobile keyboard autocorrect/composition to get instant keystrokes
    const xtermTextarea = containerRef.current.querySelector("textarea");
    if (xtermTextarea) {
      xtermTextarea.setAttribute("autocorrect", "off");
      xtermTextarea.setAttribute("autocapitalize", "off");
      xtermTextarea.setAttribute("autocomplete", "off");
      xtermTextarea.setAttribute("spellcheck", "false");

      // On mobile, hide xterm's textarea to prevent IME composition issues.
      // Input is handled by the MobileControlBar's text input instead.
      if ("ontouchstart" in window) {
        xtermTextarea.setAttribute("inputmode", "none");
        xtermTextarea.setAttribute("readonly", "true");
      }
    }

    const resizeObserver = new ResizeObserver(() => {
      const size = fit();
      if (size && sizeDueRef.current && sessionIdRef.current) saySize(size.cols, size.rows);
    });
    resizeObserver.observe(containerRef.current);

    const container = containerRef.current;
    const runDisposable = term.parser.registerOscHandler(7717, (data) => {
      if (!data.startsWith("run=")) return false;
      const again = !!namedRef.current && namedRef.current !== data;
      runRef.current = namedRef.current = data;
      // An older computer starts a program again without the size of this page, and would draw it for another one. Only the page in use
      // says it: several can show the same program.
      if (again && container.clientWidth && container.clientHeight && document.visibilityState === "visible" && document.hasFocus()) sendResizeRef.current(term.cols, term.rows);
      return true;
    });
    const copyDisposable = term.parser.registerOscHandler(52, (data) => { copyRequestRef.current(data); return true; });
    noteSkippedOutput(term); // ends with the terminal
    replayingRef.current = false;

    const onUse = () => { lastUseRef.current = Date.now(); };
    const onPointerDown = () => {
      onUse();
      // Option+click moves a shell's cursor. A program that owns the mouse would take those arrow keys as commands.
      term.options.altClickMovesCursor = term.modes.mouseTrackingMode === "none";
    };
    // Before xterm's own listener: it sends an empty paste when the clipboard has no text, and Claude on a Mac answers that by
    // reading the clipboard of its own computer.
    const onPaste = (event: ClipboardEvent) => {
      onUse();
      const choice = pasteEventContent(event);
      if (choice.kind === "text") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      pasteRef.current(choice);
    };
    // Programs on the full screen (less, vim) get arrow keys for the wheel, from xterm or from the listeners below.
    let scrollEnd: number | undefined;
    const onScrollStart = () => {
      scrollingRef.current = true;
      window.clearTimeout(scrollEnd);
      scrollEnd = window.setTimeout(onScrollEnd);
    };
    const onScrollEnd = () => { scrollingRef.current = false; };
    container.addEventListener("wheel", onScrollStart, { capture: true, passive: true });
    container.addEventListener("touchmove", onScrollStart, { capture: true, passive: true });
    container.addEventListener("keydown", onScrollEnd, { capture: true });
    container.addEventListener("pointerdown", onPointerDown, { capture: true });
    container.addEventListener("pointerup", onUse, { capture: true });
    container.addEventListener("keydown", onUse, { capture: true });
    container.addEventListener("paste", onPaste, { capture: true });
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !isCtrlV(event) || !ctrlVPastesHereRef.current()) return true;
      // Elsewhere Ctrl+V is the browser's paste key, and its paste event follows.
      if (isApplePlatform()) {
        event.preventDefault();
        pasteRef.current(readLocalClipboard());
      }
      return false;
    });

    // Track whether user has scrolled up from the bottom
    const scrollDisposable = term.onScroll(() => {
      const buffer = term.buffer.active;
      const atBottom = buffer.viewportY >= buffer.baseY;
      setScrolledUp(!atBottom);
    });

    // Touch scroll: translate vertical swipes into PTY line-scroll keybinds
    // for opencode. For other shells, use xterm native scroll.
    let touchStartY: number | null = null;
    let accumulatedDelta = 0;
    const LINE_HEIGHT = 20;

    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0].clientY;
      accumulatedDelta = 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      e.preventDefault();
      const currentY = e.touches[0].clientY;
      const delta = touchStartY - currentY;
      touchStartY = currentY;
      accumulatedDelta += delta;

      const lines = Math.trunc(accumulatedDelta / LINE_HEIGHT);
      if (lines === 0) return;
      accumulatedDelta -= lines * LINE_HEIGHT;

      if (shellTypeRef.current === "opencode") {
        const seq = lines < 0 ? "\x1b\x19" : "\x1b\x05";
        sendInputRef.current(seq.repeat(Math.abs(lines)));
      } else {
        term.scrollLines(lines);
      }
    };
    const onTouchEnd = () => {
      touchStartY = null;
      accumulatedDelta = 0;
    };

    // Mouse-wheel: for opencode, translate into PTY line-scroll keybinds.
    // ctrl+alt+y (up) = \x1b\x19, ctrl+alt+e (down) = \x1b\x05
    // Shift+wheel -> half-page (ctrl+alt+u = \x1b\x15 / ctrl+alt+d = \x1b\x04)
    // For other shells, let xterm handle wheel natively.
    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd, { passive: true });

    let onWheel: ((e: WheelEvent) => void) | undefined;
    let wheelAccum = 0;
    const WHEEL_LINE_PX = 16;
    let viewport: HTMLElement | null = null;

    if (shellType === "opencode") {
      onWheel = (e: WheelEvent) => {
        e.preventDefault();
        e.stopPropagation();
        wheelAccum += e.deltaY;
        const lines = Math.trunc(wheelAccum / WHEEL_LINE_PX);
        if (lines === 0) return;
        wheelAccum -= lines * WHEEL_LINE_PX;
        const count = Math.abs(lines);
        const seq = e.shiftKey
          ? (lines < 0 ? "\x1b\x15" : "\x1b\x04")
          : (lines < 0 ? "\x1b\x19" : "\x1b\x05");
        sendInputRef.current(seq.repeat(count));
      };

      container.addEventListener("wheel", onWheel, { passive: false, capture: true });
      viewport = container.querySelector(".xterm-viewport") as HTMLElement | null;
      viewport?.addEventListener("wheel", onWheel, { passive: false, capture: true });
    }

    return () => {
      window.clearTimeout(scrollEnd);
      container.removeEventListener("wheel", onScrollStart, { capture: true });
      container.removeEventListener("touchmove", onScrollStart, { capture: true });
      container.removeEventListener("keydown", onScrollEnd, { capture: true });
      container.removeEventListener("pointerdown", onPointerDown, { capture: true });
      container.removeEventListener("pointerup", onUse, { capture: true });
      container.removeEventListener("keydown", onUse, { capture: true });
      container.removeEventListener("paste", onPaste, { capture: true });
      copyDisposable.dispose(); runDisposable.dispose();
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      if (onWheel) {
        container.removeEventListener("wheel", onWheel, { capture: true } as EventListenerOptions);
        viewport?.removeEventListener("wheel", onWheel, { capture: true } as EventListenerOptions);
      }
      scrollDisposable.dispose();
      linkProviderDisposable.dispose();
      resizeObserver.disconnect();
      term.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;
    };
  }, []);

  // Runs before the old terminal leaves the page, while it still has the focus.
  useLayoutEffect(() => () => {
    if (containerRef.current?.contains(document.activeElement)) keyboardLeftAt = { sessionId: sessionIdRef.current, at: Date.now() };
  }, []);
  useEffect(() => {
    const left = keyboardLeftAt;
    // Two may be made anew at the same moment: the other one leaves it alone.
    if (!left || left.sessionId !== sessionIdRef.current) return;
    keyboardLeftAt = null;
    if (Date.now() - left.at < 1_000 && document.activeElement === document.body) xtermRef.current?.focus();
  }, []);

  // Use of one session, and what it asked to copy, never count for the next one.
  useEffect(() => { lastUseRef.current = -Infinity; setCopyNotice(null); }, [sessionId]);

  // Subscribe via the terminal transport when sessionId changes
  useEffect(() => {
    if (!transport || !sessionId || !bridgeId || !xtermRef.current) return;

    const term = xtermRef.current;

    const size = fit(), opened = openedRef.current && askedBeforeRef.current === asked;
    openedRef.current = false;
    askedBeforeRef.current = asked;
    if (opened) {
      // The transport has asked the new connection for the screen. A second question would bring a second screen, and hold typing until then.
      resume();
      if (size && (redrawDueRef.current || saidRef.current?.cols !== size.cols || saidRef.current.rows !== size.rows)) saySize(size.cols, size.rows);
      else sizeDueRef.current = !size;
    } else {
      // subscribe() tears down any previous subscription itself; the transport
      // attaches and delivers a full `screen` resync before incremental output.
      screenDueRef.current = true;
      sizeDueRef.current = !size;
      redrawDueRef.current = false;
      saidRef.current = size;
      subscribe(size);
    }

    // Wire xterm input to the transport
    const dataDisposable = term.onData((data) => {
      sendInputRef.current(data);
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      saySize(cols, rows);
    });

    return () => {
      dataDisposable.dispose();
      resizeDisposable.dispose();
      cancelRedraw();
    };
  }, [transport, connectionNumber, asked, sessionId, bridgeId, subscribe, resume]);

  // An offline computer is not attached to, but whoever types must learn that it goes nowhere. So xterm keeps taking input
  // (no disableStdin); sendInputRef drops it.
  const offline = !!offlineNotice;
  // Dimmed since the computer went away: that goes on without a gap. Otherwise only when it takes longer than a moment.
  const waits = loading && isRunning && !offline, dimmedRef = useRef(false), [waited, setWaited] = useState<"moment" | "long" | null>(null);
  if (offline) dimmedRef.current = true;
  useEffect(() => {
    setWaited(null);
    if (!waits) return;
    const moment = window.setTimeout(() => setWaited("moment"), LOADING_AFTER_MS), long = window.setTimeout(() => setWaited("long"), LOADING_LONG_MS);
    return () => { window.clearTimeout(moment); window.clearTimeout(long); };
  }, [waits, asked]);
  useEffect(() => { if (!offline && !waits) dimmedRef.current = false; }, [offline, waits]);
  const late = waits && waited === "long";
  const cover = offlineNotice ?? (late ? "The screen has not come yet" : waits && (waited || dimmedRef.current) ? "Loading the screen" : null);
  useEffect(() => {
    if (!offline) return;
    const typed = xtermRef.current?.onData((data) => sendInputRef.current(data));
    return () => typed?.dispose();
  }, [offline]);

  // Nothing is attached while the computer is away: what is known of the last connection no longer counts.
  const path = offline ? null : mode;
  const connection = offline ? "Offline" : path && (path === "connecting" ? "Connecting" : (stalled ? STALLED_BADGE : transportModeBadge(path, workspacePath)).label);
  const problem = path === "unavailable" ? "Not connected" : stalled ? STALLED_BADGE.label : path && workspacePath === CHECKING ? CHECKING : null;
  const tokens = usage && (usage.inputTokens > 0 || usage.outputTokens > 0) ? `${formatTokens(usage.inputTokens)} in · ${formatTokens(usage.outputTokens)} out`
    : persistedUsage ? formatUsage(persistedUsage) : null;

  return (
    <div
      className="small-buttons flex-1 flex flex-col min-h-0"
      style={{ background: "var(--terminal-ground)", position: "relative" }}
    >
      {sessionId && bar?.({ connection: connection || null, problem, tokens })}
      {sessionId && !bar && phoneBar && (
        // Above the scroll button, which reaches the bar on a very low screen; with its menu open also above the top bar.
        <div data-testid="terminal-header" className="classic-type relative z-20 flex h-11 shrink-0 items-center gap-2 pl-3 has-[[aria-expanded=true]]:z-[45]" style={{ borderBottom: "1px solid var(--border-subtle)", background: "var(--bg-surface)" }}>
          <span className="inline-flex shrink-0 items-center justify-center" style={{ minWidth: 14 }}>{phoneBar.status}</span>
          <span className="min-w-0 flex-1 truncate" style={{ fontSize: 13, color: "var(--text-primary)" }}>{sessionName}</span>
          {/* The notice over the terminal is read out, and says since when. */}
          {offline ? <span aria-hidden="true" className="shrink-0" style={{ fontSize: 11, color: "var(--text-muted)" }}>Offline</span>
            : problem && <span className="shrink-0" style={{ fontSize: 11, color: "var(--status-pending)" }}>{problem}</span>}
          <PullRequestLink url={pullRequestUrl} />
          {phoneBar.menu([sessionName, [bridgeIdentity?.name, connection].filter(Boolean).join(" · "), tokens].filter(line => !!line) as string[])}
        </div>
      )}
      {sessionId && !bar && !phoneBar && (
        <>
          {/* Terminal header */}
          <div
            data-testid="terminal-header"
            className="terminal-head classic-type shrink-0 flex items-center gap-x-2 px-3"
            style={{
              minHeight: 44,
              borderBottom: "1px solid var(--border-subtle)",
              background: "var(--bg-surface)",
            }}
          >
            <div data-testid="terminal-header-content" className="flex flex-1 flex-wrap items-center gap-x-2 min-w-0">
              <div className="flex items-center gap-2 min-w-0 grow basis-[200px] overflow-hidden">
                {shellType ? (
                  <HarnessIcon harness={shellType} size={14} className="shrink-0" title={shellType} />
                ) : (
                  <span style={{ fontSize: 11, color: "var(--text-faint)" }}>›_</span>
                )}
                {sessionName && (
                  <span
                    style={{
                      fontSize: 11,
                      color: "var(--text-secondary)",
                      maxWidth: 400,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {sessionName}
                  </span>
                )}
                <BridgeBadge full bridge={bridgeIdentity} />
                <PullRequestLink url={pullRequestUrl} />
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 max-w-full py-1">
                <TransportModeBadge stalled={stalled} workspacePath={workspacePath} mode={path} fallbackReason={fallbackReason} />
                {usage && (usage.inputTokens > 0 || usage.outputTokens > 0) ? (
                  <span
                    title="Input tokens / Output tokens (live)"
                    style={{
                      fontSize: 10,
                      color: "var(--text-muted)",
                      fontVariantNumeric: "tabular-nums",
                      letterSpacing: "0.04em",
                      maxWidth: "100%",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {formatTokens(usage.inputTokens)} in / {formatTokens(usage.outputTokens)} out
                  </span>
                ) : persistedUsage ? (
                  <span
                    title={formatUsageDetail(persistedUsage)}
                    style={{
                      fontSize: 10,
                      color: "var(--text-muted)",
                      fontVariantNumeric: "tabular-nums",
                      letterSpacing: "0.04em",
                      maxWidth: "100%",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {formatUsage(persistedUsage)}
                  </span>
                ) : null}

                <span className="sr-only" aria-live="polite">
                  {isRunning ? "Session running" : ""}
                </span>
                {isRunning && (
                  <div className="flex items-center gap-2">
                    <span className="status-dot status-dot-running animate-running" />
                    <span aria-hidden="true" style={{ fontSize: 10, color: "var(--accent)", letterSpacing: "0.08em" }}>
                      running
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="shrink-0">{headerActions}</div>
          </div>
        </>
      )}

      {sessionId && strip?.(() => lastUseRef.current, text => void copyFromTerminal(text))}

      {/* xterm container - always in DOM, no display:none */}
      <div
        style={{ position: "relative", flex: 1, minHeight: 0 }}
        onTouchStart={() => { didScrollRef.current = false; }}
        onTouchMove={() => { didScrollRef.current = true; }}
        onClick={() => { if (!didScrollRef.current) onMobileTapRef.current?.(); }}
      >
        <div
          ref={containerRef}
          className="scanlines"
          style={{ position: "absolute", inset: 0, touchAction: "none" }}
        />
        {sessionId && <TerminalClipboardNotices input={lostInput ? lostInputText(lostInput) : inputNotice && inputNoticeText(inputNotice)} missed={missed && missedInputText(missed)} onHideMissed={() => liveTransport?.dismissMissedInput?.(sessionId)} paste={clipboard?.pasteNotice ?? null} copy={clipboard ? copyNotice : null}
          onHideInput={dismissInputNotice} onHidePaste={hidePasteNotice} onHideCopy={hideCopyNotice} onCopy={text => void copyFromTerminal(text)} />}
        {sessionId && held && liveTransport && <HeldInputNotice key={sessionId} view={held} text={() => liveTransport.heldText?.(sessionId) ?? ""}
          onSend={() => liveTransport.sendHeld?.(sessionId)} onDiscard={() => liveTransport.discardHeld?.(sessionId)} onCopy={text => void copyFromTerminal(text)} />}
        {scrolledUp && (
          <button
            className="on-terminal touch-area"
            onClick={() => {
              const term = xtermRef.current;
              if (term) {
                term.scrollToBottom();
                setScrolledUp(false);
              }
            }}
            style={{
              position: "absolute",
              bottom: 12,
              right: 12,
              zIndex: 12, // above the scrollbar of xterm (11), which would take its right edge
              width: 36,
              height: 36,
              borderRadius: "50%",
              background: "var(--bg-elevated)",
              border: "1px solid var(--border-muted)",
              color: "var(--text-secondary)",
              fontSize: 18,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              boxShadow: "0 2px 8px rgba(0,0,0,0.4)",
            }}
            aria-label="Scroll to bottom"
            title="Scroll to bottom"
          >
            {"\u2193"}
          </button>
        )}
      </div>

      {sessionId && cover && (
        <div
          role="status"
          data-terminal-offline={offline ? "" : undefined}
          className="flex items-center justify-center px-4 text-center"
          style={{ position: "absolute", inset: 0, background: "color-mix(in srgb, var(--terminal-ground) 70%, transparent)", zIndex: 5, pointerEvents: "none" }}
        >
          <div className="on-terminal rounded-lg px-4 py-3" style={{ fontSize: 13, color: "var(--text-muted)", background: "var(--bg-base)" }}>
            <p>{cover}</p>
            {late && <button type="button" className="btn-ghost mt-2 min-h-11 px-4" style={{ pointerEvents: "auto" }}
              onMouseDown={event => event.preventDefault()} onClick={() => { dimmedRef.current = true; setAsked(count => count + 1); }}>Load again</button>}
            {offline && waiting && <p className="mt-2">{waiting === "asked" ? "Trying again soon." : "The connection broke several times, so ftown waits before it tries again."}</p>}
            {offline && waiting === "long" && onHurry && <button type="button" className="btn-ghost mt-2 min-h-11 px-4" style={{ pointerEvents: "auto" }}
              onMouseDown={event => event.preventDefault()} onClick={onHurry}>Try now</button>}
          </div>
        </div>
      )}

      {!sessionId && (
        <div
          className="on-terminal flex items-center justify-center"
          style={{ position: "absolute", inset: 0 }}
        >
          <div className="text-center" style={{ animation: "fade-in 0.3s ease-out" }}>
            <div
              style={{
                width: 40,
                height: 40,
                margin: "0 auto 16px",
                border: "1px solid var(--border-muted)",
                borderRadius: 8,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--text-faint)",
                fontSize: 18,
              }}
            >
              ›_
            </div>
            <p style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 6 }}>
              No session selected
            </p>
            <p style={{ fontSize: 11, color: "var(--text-faint)" }}>
              Pick a session from the sidebar or create a new one
            </p>
          </div>
        </div>
      )}
    </div>
  );
});
