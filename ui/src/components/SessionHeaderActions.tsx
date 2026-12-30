"use client";

import { safeArea } from "@/lib/safe-area";
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { contextMenuPanelStyle, menuButtonStyle } from "./ContextMenu";
import { HeaderTooltip } from "./HeaderTooltip";
import { WAITS_FOR_STOP } from "@/lib/session-relaunch";

export interface SessionHeaderActionsProps {
  hasPreview: boolean; previewOpen: boolean; running: boolean; relaunchLabel: string | null;
  /** It was pressed and goes as soon as the computer has answered Stop. */
  relaunchWaits?: boolean;
  onPreview: () => void; onStop: () => void; onRelaunch: () => void; hasReview?: boolean; onReview?: () => void; hasWaiting?: boolean; onWaiting?: () => void;
  /** The computer is offline: stop and relaunch need it, so they are disabled. */
  offline?: boolean;
}

interface SessionAction {
  /** Accessible name of the icon button. */
  name: string;
  tooltip: string;
  /** For a button whose name changes: it stays the same button and keeps the focus. */
  key?: string;
  /** Wording in the menu. */
  text: string;
  kind: "ghost" | "danger" | "warn";
  icon: ReactNode;
  run?: () => void;
  disabled?: boolean;
  title?: string;
}

const stroke = { "aria-hidden": true, width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** What can be done with the selected session now, for the icon buttons and for the phone's menu. */
function sessionActions({ hasPreview, previewOpen, running, relaunchLabel, relaunchWaits, onPreview, onStop, onRelaunch, hasReview, onReview, hasWaiting, onWaiting, offline }: SessionHeaderActionsProps): SessionAction[] {
  const actions: Array<SessionAction | false | null | undefined | ""> = [
    hasWaiting && { name: "Waiting for you", tooltip: "Waiting for you", text: "Waiting for you", kind: "ghost", run: onWaiting,
      icon: <svg {...stroke}><path d="M4 4h16v16H4zM4 14h5l2 3h2l2-3h5"/></svg> },
    hasPreview && !previewOpen && { name: "Open preview", tooltip: "Open preview", text: "Open preview", kind: "ghost", run: onPreview,
      icon: <svg {...stroke}><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg> },
    hasReview && { name: "Review pull request", tooltip: "Review pull request", text: "Review pull request", kind: "ghost", run: onReview,
      icon: <svg {...stroke}><circle cx="6" cy="4" r="2"/><circle cx="6" cy="20" r="2"/><circle cx="18" cy="4" r="2"/><path d="M6 6v12M18 6v5a4 4 0 0 1-4 4H9m0 0 3-3m-3 3 3 3"/></svg> },
    running && { name: "Stop", tooltip: "Stop session", text: "Stop session…", kind: "danger", run: onStop, disabled: offline,
      icon: <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><rect x="2" y="2" width="12" height="12" rx="2"/></svg> },
    relaunchLabel && { key: relaunchLabel, name: relaunchWaits ? `${relaunchLabel}. ${WAITS_FOR_STOP}` : relaunchLabel, tooltip: relaunchWaits ? WAITS_FOR_STOP : `${relaunchLabel} session`, text: relaunchWaits ? WAITS_FOR_STOP : `${relaunchLabel} session`, kind: "warn", run: onRelaunch, disabled: offline, title: relaunchWaits ? WAITS_FOR_STOP : "Relaunch this session using the same command",
      icon: <svg {...stroke}><path d="M20 7v5h-5"/><path d="M19 12a7 7 0 1 0-1.6 4.5M20 12a8 8 0 0 0-2.3-5.7L15 4"/></svg> },
  ];
  return actions.filter(action => !!action);
}

export function SessionHeaderActions(props: SessionHeaderActionsProps) {
  const size = "flex h-11 min-h-11 w-11 items-center justify-center md:h-8 md:min-h-8 md:w-8";
  return <div role="group" aria-label="Selected session actions" className="flex items-center gap-2">
    {sessionActions(props).map(action => <HeaderTooltip key={action.key ?? action.name} label={action.tooltip}>
      <button type="button" className={`btn-${action.kind} ${size}`} style={{ padding: 0 }} aria-label={action.name} title={action.title} disabled={action.disabled} onClick={action.run}>{action.icon}</button>
    </HeaderTooltip>)}
  </div>;
}

const MENU_COLORS = { ghost: "var(--text-primary)", danger: "var(--status-error)", warn: "var(--status-pending)" } as const;

/** The phone's session bar has one line, so the details and actions that do not fit are behind this button. Only today's page has it: with the map, the bar of the stage takes its place. */
export function SessionBarMenu({ details, ...props }: SessionHeaderActionsProps & { details: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ top: 0, right: 0, maxHeight: 0 });
  const id = useId();
  const items = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  const close = () => { setOpen(false); button.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    (items()[0] ?? menu.current)?.focus();
    // No closing on scroll, unlike other menus: the terminal behind it scrolls whenever its program writes.
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  // Fixed to the screen: the terminal pane cuts off what sticks out, and is low on a phone held sideways.
  const measure = () => {
    const rect = button.current!.getBoundingClientRect();
    const view = window.visualViewport;
    const safe = safeArea(), first = (view?.offsetTop ?? 0) + safe.top + 8;
    const last = (view ? view.offsetTop + view.height : window.innerHeight) - 8;
    // With an on-screen keyboard there may be no room under the button: move up then, to keep a few entries in view.
    const top = Math.max(first, Math.min(rect.bottom + 4, last - 160));
    setPlace({ top, right: Math.max(safe.right + 8, window.innerWidth - rect.right + 8), maxHeight: Math.max(0, last - top) });
  };
  useEffect(() => {
    if (!open) return;
    const view = window.visualViewport;
    window.addEventListener("resize", measure);
    view?.addEventListener("resize", measure);
    view?.addEventListener("scroll", measure);
    return () => {
      window.removeEventListener("resize", measure);
      view?.removeEventListener("resize", measure);
      view?.removeEventListener("scroll", measure);
    };
  }, [open]);

  // The focused entry can go away or be disabled when the session ends or its computer goes offline.
  useEffect(() => {
    if (!open) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body || (root.current?.contains(focused) && (focused as HTMLButtonElement).disabled)) (items()[0] ?? menu.current)?.focus();
  });

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Tab") { close(); return; }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    const all = items();
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    const next = event.key === "Home" ? 0 : event.key === "End" ? all.length - 1
      : step ? (all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length : -1;
    if (next < 0 || !all.length) return;
    event.preventDefault();
    all[next].focus();
  };

  return <div ref={root} className="relative shrink-0">
    <button ref={button} type="button" className="flex h-11 w-11 items-center justify-center rounded text-[var(--text-secondary)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
      aria-label="Session details and actions" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `${id}-menu` : undefined} onClick={() => { measure(); setOpen(value => !value); }}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="currentColor"><circle cx="3" cy="9" r="1.6"/><circle cx="9" cy="9" r="1.6"/><circle cx="15" cy="9" r="1.6"/></svg>
    </button>
    {open && <div className="w-[min(232px,calc(100vw_-_16px))] overflow-y-auto overscroll-contain" style={{ ...contextMenuPanelStyle, position: "fixed", ...place, zIndex: 40 }} onKeyDown={onKeyDown}>
      {details.length > 0 && <div id={`${id}-details`} className="mb-1 flex flex-col gap-1.5 border-b border-[var(--border-muted)] px-3 pb-2 pt-1.5 text-[var(--text-muted)]" style={{ lineHeight: 1.5, overflowWrap: "anywhere" }}>
        {details.map((line, index) => <p key={index}>{line}</p>)}
      </div>}
      <div ref={menu} id={`${id}-menu`} role="menu" tabIndex={-1} aria-label="Session actions" aria-describedby={details.length ? `${id}-details` : undefined} style={{ outline: "none" }}>
        {sessionActions(props).map(action => <button key={action.key ?? action.name} type="button" role="menuitem" tabIndex={-1} disabled={action.disabled}
          className="min-h-11 focus-visible:bg-[var(--bg-hover)] focus-visible:outline-none disabled:opacity-50" style={{ ...menuButtonStyle, background: undefined, fontSize: 13, color: MENU_COLORS[action.kind] }}
          onClick={() => { close(); action.run?.(); }}>{action.text}</button>)}
      </div>
    </div>}
  </div>;
}
