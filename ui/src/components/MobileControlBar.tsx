"use client";

import { useRef, useState, useCallback, useEffect, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { isTerminalKey } from "@/lib/terminal-key";

export interface MobileControlBarHandle {
  focusInput: () => void;
}

interface MobileControlBarProps {
  /** Typed input and key-button bytes. */
  onSendInput: (data: string) => void;
  /** A key of a real keyboard that types no character. True: the terminal took it. */
  onKey?: (event: KeyboardEvent) => boolean;
  /** Client clipboard text to paste into the terminal (caller uses TerminalHandle.paste). */
  onPaste: (text: string) => void;
  /** Open the copy sheet (caller snapshots the terminal text). */
  onSelectText: () => void;
  /** Present only for Claude Code sessions: send Ctrl+V so the agent pastes the host's clipboard (image or text). */
  onHostPaste?: () => void;
  /** A button before all others in the second row, where a thumb reaches it: the way back. `icon` is hidden from screen readers. */
  first?: { label: string; icon: ReactNode; onPress: () => void };
}

// PgUp/PgDn reach the bridge tmux server, which scrolls history via copy-mode
// for inline TUIs (Claude Code) and passes through to alternate-screen apps.
const BUTTON_ROWS: { label: string; data: string }[][] = [
  [
    { label: "ESC", data: "\x1b" },
    { label: "^C", data: "\x03" },
    { label: "⇧Tab", data: "\x1b[Z" },
    { label: "\u2191", data: "\x1b[A" },
    { label: "\u2193", data: "\x1b[B" },
    { label: "\u21B5", data: "\r" },
  ],
  [
    { label: "PgUp", data: "\x1b[5~" },
    { label: "PgDn", data: "\x1b[6~" },
    { label: "\u2190", data: "\x1b[D" },
    { label: "\u2192", data: "\x1b[C" },
  ],
];

const KEY_LABELS: Record<string, string> = {
  "↑": "Up arrow",
  "↓": "Down arrow",
  "←": "Left arrow",
  "→": "Right arrow",
  "↵": "Enter",
  "⇧Tab": "Shift Tab",
  "^C": "Control C",
};

/** Seven keys share the width of the bar, however narrow it is. The gaps between them belong to the keys for a finger: 44 px each on a phone of 320 px. */
const keyButtonStyle: React.CSSProperties = {
  minWidth: 0,
  minHeight: 40,
  flex: "1 1 0px",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "var(--bg-elevated)",
  border: "1px solid var(--border-muted)",
  borderRadius: 6,
  color: "var(--text-secondary)",
  fontFamily: "var(--font-mono)",
  fontWeight: 600,
  cursor: "pointer",
  touchAction: "manipulation",
  userSelect: "none",
  WebkitUserSelect: "none",
};
/** With a word on it: its letters get smaller when they do not fit (globals.css). */
const wordKeyStyle = (word: string) => ({ ...keyButtonStyle, "--letters": word.length }) as React.CSSProperties;

export const MobileControlBar = forwardRef<MobileControlBarHandle, MobileControlBarProps>(
  function MobileControlBar({ onSendInput, onKey, onPaste, onSelectText, onHostPaste, first }, ref) {
    const inputRef = useRef<HTMLInputElement>(null);
    const pasteAreaRef = useRef<HTMLTextAreaElement>(null);
    const [pasteError, setPasteError] = useState("");
    const [fallbackOpen, setFallbackOpen] = useState(false);
    const [fallbackValue, setFallbackValue] = useState("");

    useEffect(() => {
      if (fallbackOpen) pasteAreaRef.current?.focus();
    }, [fallbackOpen]);

    useImperativeHandle(ref, () => ({
      focusInput() {
        if (document.activeElement !== inputRef.current) {
          inputRef.current?.focus();
        }
      },
    }), []);

    // On the field itself: React listens on the document here, as the menus do, and could not keep Esc from closing one as well.
    useEffect(() => {
      const field = inputRef.current;
      if (!field || !onKey) return;
      const press = (event: KeyboardEvent) => {
        if (!isTerminalKey(event)) return;
        // What was typed goes first, and by itself: a key that stops something must not be a part of a text.
        if (field.value) { onSendInput(field.value); field.value = ""; }
        if (onKey(event)) { event.preventDefault(); event.stopPropagation(); }
      };
      field.addEventListener("keydown", press);
      return () => field.removeEventListener("keydown", press);
    }, [onKey, onSendInput]);

    const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
      const input = e.currentTarget;

      if (e.key === "Enter") {
        e.preventDefault();
        if (input.value) {
          onSendInput(input.value);
          input.value = "";
        }
        onSendInput("\r");
        return;
      }

      if (e.key === "Backspace") {
        if (!input.value) {
          e.preventDefault();
          onSendInput("\x7f");
        }
        return;
      }
    }, [onSendInput]);

    const handleInput = useCallback((e: React.FormEvent<HTMLInputElement>) => {
      const input = e.currentTarget;
      const value = input.value;
      if (!value) return;
      onSendInput(value);
      input.value = "";
    }, [onSendInput]);

    const focusInput = useCallback(() => {
      inputRef.current?.focus();
    }, []);

    const handlePaste = useCallback(() => {
      setPasteError("");
      const readText = navigator.clipboard?.readText;
      if (!readText) {
        setFallbackOpen(true);
        return;
      }
      // Called synchronously inside the tap handler: iOS requires the gesture.
      let pending: Promise<string>;
      try {
        pending = navigator.clipboard.readText();
      } catch {
        setFallbackOpen(true);
        return;
      }
      pending.then(
        (text) => {
          if (text) onPaste(text);
          else setPasteError("Clipboard is empty.");
        },
        () => setFallbackOpen(true),
      );
    }, [onPaste]);

    const handleNativePaste = useCallback((e: React.ClipboardEvent<HTMLInputElement>) => {
      const text = e.clipboardData?.getData("text/plain");
      if (!text) return;
      e.preventDefault();
      onPaste(text);
    }, [onPaste]);

    const closeFallback = useCallback(() => {
      setFallbackOpen(false);
      setFallbackValue("");
    }, []);

    const sendFallback = useCallback(() => {
      if (fallbackValue) onPaste(fallbackValue);
      closeFallback();
    }, [fallbackValue, onPaste, closeFallback]);

    return (
      <div
        className="touch-control-bar shrink-0 flex-col"
        style={{
          paddingBottom: "max(4px, env(safe-area-inset-bottom))",
          background: "var(--bg-surface)",
          borderTop: "1px solid var(--border-muted)",
        }}
      >
        {/* Hidden input — clipped to zero size but still focusable for keyboard */}
        <div style={{ position: "absolute", overflow: "hidden", width: 0, height: 0, top: 0, left: 0 }}>
          <input
            ref={inputRef}
            type="text"
            aria-label="Terminal input"
            autoCorrect="off"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="send"
            onKeyDown={handleKeyDown}
            onInput={handleInput}
            onPaste={handleNativePaste}
            style={{
              fontSize: 16,
              opacity: 0,
              caretColor: "transparent",
              border: "none",
              outline: "none",
              padding: 0,
              margin: 0,
            }}
          />
        </div>

        {fallbackOpen && (
          <div className="px-2 pt-2 flex flex-col gap-1">
            <textarea
              ref={pasteAreaRef}
              aria-label="Text to paste"
              placeholder="Long-press here and choose Paste"
              rows={3}
              value={fallbackValue}
              onChange={(e) => setFallbackValue(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              style={{
                width: "100%",
                fontSize: 16,
                fontFamily: "var(--font-mono)",
                background: "var(--bg-elevated)",
                border: "1px solid var(--border-muted)",
                borderRadius: 6,
                color: "var(--text-secondary)",
                padding: 8,
                resize: "none",
              }}
            />
            <div className="flex items-center gap-1">
              <button
                className="mobile-ctrl-btn"
                style={keyButtonStyle}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => { e.preventDefault(); closeFallback(); }}
              >
                Cancel
              </button>
              <button
                className="mobile-ctrl-btn"
                style={{ ...keyButtonStyle, background: "var(--accent)", border: "1px solid var(--accent)", color: "var(--on-accent)" }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => { e.preventDefault(); sendFallback(); }}
              >
                Send
              </button>
            </div>
          </div>
        )}

        {pasteError && (
          <div
            role="status"
            aria-live="polite"
            className="px-3 py-1 text-center"
            style={{ fontSize: 10, color: "var(--status-pending)" }}
          >
            {pasteError}
          </div>
        )}

        {/* Control button rows. While text is pasted by hand the keyboard is open, and the box needs their room. */}
        {!fallbackOpen && BUTTON_ROWS.map((row, rowIndex) => (
          <div
            key={rowIndex}
            className="mobile-key-row flex items-center justify-around px-2 gap-1"
            style={{ paddingTop: rowIndex === 0 ? 4 : 2, paddingBottom: 2, "--keys": row.length + (rowIndex === 0 ? 1 : (onHostPaste ? 3 : 2) + (first ? 1 : 0)) } as React.CSSProperties}
          >
            {rowIndex === 0 && (
              // Keyboard toggle button
              <button
                className="mobile-ctrl-btn"
                aria-label="Show keyboard"
                style={{ ...keyButtonStyle, background: "var(--accent)", border: "1px solid var(--accent)", color: "var(--on-accent)", fontSize: 16, fontWeight: 700 }}
                onTouchEnd={(e) => { e.preventDefault(); focusInput(); }}
                onClick={(e) => { e.preventDefault(); focusInput(); }}
              >
                {"\u2328"}
              </button>
            )}
            {rowIndex === 1 && first && (
              // Leaves the terminal, so the keyboard may close: no preventDefault on mouse down.
              <button type="button" className="mobile-ctrl-btn" aria-label={first.label} title={first.label} style={keyButtonStyle} onClick={first.onPress}>
                <span aria-hidden="true">{first.icon}</span>
              </button>
            )}
            {rowIndex === 1 && (
              <button
                className="mobile-ctrl-btn"
                aria-label="Paste clipboard into terminal"
                title={pasteError || "Paste this phone's clipboard into the terminal"}
                style={wordKeyStyle("Paste")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.preventDefault();
                  handlePaste();
                }}
              >
                Paste
              </button>
            )}
            {rowIndex === 1 && onHostPaste && (
              <button
                type="button"
                className="mobile-ctrl-btn"
                aria-label="Paste from host clipboard"
                title="Paste the host computer's clipboard (Claude Code reads it on Ctrl+V)"
                style={wordKeyStyle("Host")}
                onMouseDown={(e) => e.preventDefault()}
                onTouchEnd={(e) => {
                  e.preventDefault();
                  onHostPaste();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  onHostPaste();
                }}
              >
                Host
              </button>
            )}
            {rowIndex === 1 && (
              <button
                className="mobile-ctrl-btn"
                aria-label="Select terminal text to copy"
                style={wordKeyStyle("Select")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.preventDefault();
                  onSelectText();
                }}
              >
                Select
              </button>
            )}
            {row.map((btn) => (
              <button
                key={btn.label}
                className="mobile-ctrl-btn"
                aria-label={KEY_LABELS[btn.label] ?? btn.label}
                style={wordKeyStyle(btn.label)}
                // Don't steal focus from the hidden input: the soft keyboard
                // stays open if it was open, and stays closed if it wasn't.
                onMouseDown={(e) => e.preventDefault()}
                onTouchEnd={(e) => {
                  e.preventDefault();
                  onSendInput(btn.data);
                }}
                onClick={(e) => {
                  e.preventDefault();
                  onSendInput(btn.data);
                }}
              >
                {btn.label}
              </button>
            ))}
          </div>
        ))}
      </div>
    );
  }
);
