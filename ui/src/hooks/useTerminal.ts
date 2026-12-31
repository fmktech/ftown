"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import { FallbackReason, LostInput, TerminalInputEvent, TerminalInputNotice, TerminalSize, TerminalTransportApi, TerminalTransportMode } from "@/lib/direct-transport/contract";

interface UseTerminalResult {
  /** `size` of the terminal on the page, if it has one yet. */
  subscribe: (size?: TerminalSize) => void;
  /** Instead of `subscribe`, when the subscription still stands and the transport has asked the new connection itself. */
  resume: () => void;
  /** The transport is about to ask a new connection. What the one before did not answer no longer counts. */
  opening: () => void;
  /** `typed` false: made by the terminal out of scrolling, not missed when it is lost. */
  sendInput: (data: string, typed?: boolean) => void;
  sendResize: (cols: number, rows: number) => void;
  /** Current data-path for this session; null until subscribed. Exposed for
   *  future UI badges — no visual consumer yet. */
  mode: TerminalTransportMode | null;
  /** Why `mode` is 'centrifugo' (pairing failed vs peer lost); null otherwise. */
  fallbackReason: FallbackReason;
  /** Typed input waits and the computer sends nothing at all. */
  stalled: boolean;
  /** The last typed input may be lost, or was certainly not sent; null once later input is confirmed. */
  inputNotice: TerminalInputNotice | null;
  /** Goes before `inputNotice`, and stays until the person closes the line. */
  lostInput: LostInput | null;
  noteUnsentInput: (notice?: TerminalInputNotice) => void;
  dismissInputNotice: () => void;
}

/**
 * Consumes ONLY TerminalTransportApi (see ui/src/lib/direct-transport/contract.ts).
 * The transport (HybridTerminalTransport) owns the direct/Centrifugo path
 * choice and resync-on-switch behavior; this hook just wires it to xterm
 * callbacks. `onScreen` must fully replace terminal contents (clear/reset
 * then write), matching the previous screen_dump handling.
 */
export function useTerminal(
  transport: TerminalTransportApi | null,
  sessionId: string | null,
  bridgeId: string | null,
  onOutput: (data: string) => void,
  onScreen: (data: string) => void,
  /** Remembers input notices, also while `transport` is withheld because the computer is offline. */
  notices: TerminalTransportApi | null = transport
): UseTerminalResult {
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const onOutputRef = useRef(onOutput);
  onOutputRef.current = onOutput;
  const onScreenRef = useRef(onScreen);
  onScreenRef.current = onScreen;
  const [mode, setMode] = useState<TerminalTransportMode | null>(null);
  const [fallbackReason, setFallbackReason] = useState<FallbackReason>(null);
  // Kept per session: input to one session must never be reported on another.
  const [inputStates, setInputStates] = useState<Record<string, { stalled?: boolean; notice?: TerminalInputNotice | null }>>({});

  const cleanup = useCallback(() => {
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
  }, []);

  const setInputState = useCallback((id: string, change: { stalled?: boolean; notice?: TerminalInputNotice | null }) => {
    setInputStates(states => ({ ...states, [id]: { ...states[id], ...change } }));
  }, []);
  const onInputEvent = useCallback((id: string, event: TerminalInputEvent) => {
    if (event === "unheard") return; // too soon to say anything
    if (event === "stalled" || event === "responding") setInputState(id, { stalled: event === "stalled" });
    else setInputState(id, { notice: event === "confirmed" ? null : event });
  }, [setInputState]);

  // A terminal mounted anew, or back from another session, learns what happened meanwhile.
  useEffect(() => {
    if (sessionId && notices?.getInputNotice) setInputState(sessionId, { notice: notices.getInputNotice(sessionId) });
  }, [notices, sessionId, setInputState]);

  const subscribe = useCallback((size?: TerminalSize) => {
    cleanup();
    if (!transport || !sessionId || !bridgeId) {
      setMode(null);
      setFallbackReason(null);
      return;
    }

    // It may have recovered while another session was shown. A connection that still stands says so again right away.
    setInputState(sessionId, { stalled: false });
    unsubscribeRef.current = transport.subscribeTerminal(sessionId, bridgeId, {
      onOutput: (data) => onOutputRef.current(data),
      onScreen: (data) => onScreenRef.current(data),
      onInputEvent: (event) => onInputEvent(sessionId, event),
    }, size);
    setMode(transport.getMode(sessionId));
    setFallbackReason(transport.getFallbackReason(sessionId));
  }, [transport, sessionId, bridgeId, cleanup, onInputEvent, setInputState]);

  const resume = useCallback(() => {
    if (!transport || !sessionId) return;
    setMode(transport.getMode(sessionId));
    setFallbackReason(transport.getFallbackReason(sessionId));
  }, [transport, sessionId]);

  const opening = useCallback(() => { if (sessionId) setInputState(sessionId, { stalled: false }); }, [sessionId, setInputState]);

  // Track mode transitions (e.g. direct <-> centrifugo fallback) for this session.
  useEffect(() => {
    if (!transport || !sessionId) return undefined;
    return transport.onModeChange((changedSessionId, newMode) => {
      if (changedSessionId === sessionId) {
        setMode(newMode);
        setFallbackReason(transport.getFallbackReason(changedSessionId));
      }
    });
  }, [transport, sessionId]);

  // Also while `transport` is withheld: a connection that comes back would bring the screen of the session before.
  useEffect(() => cleanup, [sessionId, bridgeId, cleanup]);

  const sendInput = useCallback(
    (data: string, typed?: boolean) => {
      if (!transport || !sessionId) return;
      if (typed === undefined) transport.sendInput(sessionId, data);
      else transport.sendInput(sessionId, data, typed);
    },
    [transport, sessionId]
  );

  const sendResize = useCallback(
    (cols: number, rows: number) => {
      if (!transport || !sessionId) return;
      transport.sendResize(sessionId, cols, rows);
    },
    [transport, sessionId]
  );

  const noteUnsentInput = useCallback((notice: TerminalInputNotice = "unsent") => {
    if (!sessionId) return;
    setInputState(sessionId, { notice });
    notices?.noteUnsentInput?.(sessionId, notice);
  }, [notices, sessionId, setInputState]);
  const [, lostChanged] = useState(0);
  useEffect(() => {
    if (!sessionId || !notices?.onLostInputChange) return;
    const again = () => lostChanged(count => count + 1);
    const stop = notices.onLostInputChange(id => { if (id === sessionId) again(); });
    again(); // it may have changed since this was drawn
    return stop;
  }, [notices, sessionId]);
  const lostInput = sessionId ? notices?.lostInput?.(sessionId) ?? null : null;
  const dismissInputNotice = useCallback(() => {
    if (!sessionId) return;
    setInputState(sessionId, { notice: null });
    notices?.dismissInputNotice?.(sessionId);
  }, [notices, sessionId, setInputState]);
  const inputState = sessionId ? inputStates[sessionId] : undefined;
  const stalled = !!inputState?.stalled && mode !== "unavailable", inputNotice = inputState?.notice ?? null;

  return { subscribe, resume, opening, sendInput, sendResize, mode, fallbackReason, stalled, inputNotice, lostInput, noteUnsentInput, dismissInputNotice };
}
