"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { jumpKey, jumpKeyLabel } from "@/lib/jump-keys";
import { isApplePlatform } from "@/lib/terminal-clipboard";
import type { OfflineBridge } from "@/lib/session-reachability";
import type { Session } from "@/types";
import { HarnessIcon } from "./HarnessIcon";
import { sessionRowStatus } from "./SessionRowStatus";

// Few enough before anything is typed that the actions below them stay on the screen.
const FIRST_SESSIONS = 5;
const MAX_SESSIONS = 8;
const NOTICE_MS = 2500;

export interface SessionJumpProps {
  sessions: readonly Session[];
  activity: ReadonlyMap<string, SessionActivity>;
  offlineBridges: ReadonlyMap<string, OfflineBridge>;
  /** The sessions the jump key goes through, in the order of the inbox. */
  waitingIds: readonly string[];
  selectedSessionId: string | null;
  projects: readonly { id: string; name: string }[];
  projectOf: (session: Session) => string;
  computerOf: (session: Session) => string;
  onSelect: (sessionId: string, beside?: boolean) => void;
  /** There is room for a second terminal beside the open one. */
  canBeside?: boolean;
  /** Absent while no computer can start a session. */
  onNewSession?: () => void;
  onOpenInbox: () => void;
  onOpenBoard: (projectId: string) => void;
}

interface Action { key: string; label: string; hint?: string; run: () => void }

const OPEN = "ftown-open-jump";
/** Opens the search without its key, for a button. */
export function openSessionJump(beside = false) { window.dispatchEvent(new CustomEvent(OPEN, { detail: beside })); }

/** The jump keys, and the search over all sessions and common actions that one of them opens. */
export function SessionJump(props: SessionJumpProps) {
  const { waitingIds, selectedSessionId, onSelect } = props;
  const [open, setOpen] = useState(false), [beside, setBeside] = useState(false);
  const [notice, setNotice] = useState(false);
  const apple = isApplePlatform();
  const next = () => {
    setOpen(false);
    // A selected session that needs nobody (any more) is not in the list: then this starts at the top.
    const id = waitingIds[(waitingIds.indexOf(selectedSessionId ?? "") + 1) % waitingIds.length];
    if (id) onSelect(id);
    setNotice(!id);
  };
  const press = useRef<(event: KeyboardEvent) => void>(() => {});
  press.current = event => {
    const key = jumpKey(event, apple);
    if (!key) return;
    // Before the terminal, the browser's own shortcut and every other handler.
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || (!open && document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]'))) return;
    if (key === "next") next(); else { setBeside(false); setOpen(value => !value); }
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => press.current(event), show = (event: Event) => { setBeside((event as CustomEvent).detail === true); setOpen(true); };
    window.addEventListener("keydown", listener, true);
    window.addEventListener(OPEN, show);
    return () => { window.removeEventListener("keydown", listener, true); window.removeEventListener(OPEN, show); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(false), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  return createPortal(<>
    <div role="status" className="jump-notice">{notice && <span>No session needs you</span>}</div>
    {open && <JumpDialog {...props} beside={beside && !!props.canBeside} apple={apple} onNext={next} onClose={() => setOpen(false)} />}
  </>, document.body);
}

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);
const sessionName = (session: Session) => session.name || session.prompt?.slice(0, 48) || "Session";

function JumpDialog({ sessions, activity, offlineBridges, waitingIds, projects, projectOf, computerOf, onSelect, onNewSession, onOpenInbox, onOpenBoard,
  canBeside, beside, selectedSessionId, apple, onNext, onClose }: SessionJumpProps & { beside: boolean; apple: boolean; onNext: () => void; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  // The order is fixed while the window is open, so a session that reports in cannot move under the user's hand.
  const [rank] = useState(() => {
    const waiting = new Map(waitingIds.map((sessionId, index) => [sessionId, index]));
    const place = (session: Session) => waiting.get(session.id) ?? waiting.size;
    return new Map([...sessions].sort((a, b) => place(a) - place(b) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).map((session, index) => [session.id, index]));
  });
  // A layout effect: its cleanup runs while the dialog is still in the page, so closing it gives the focus back.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    inputRef.current?.focus();
    return () => dialog?.close();
  }, []);

  const wanted = words(query);
  const matches = (text: string) => { const lower = text.toLowerCase(); return wanted.every(word => lower.includes(word)); };
  const found = sessions.filter(session => !(beside && session.id === selectedSessionId) && matches(`${sessionName(session)} ${projectOf(session)} ${computerOf(session)}`))
    .map(session => ({ session, order: (wanted.length && matches(sessionName(session)) ? 0 : 1) * sessions.length + (rank.get(session.id) ?? rank.size) }))
    .sort((a, b) => a.order - b.order).map(entry => entry.session);
  const shown = found.slice(0, wanted.length ? MAX_SESSIONS : FIRST_SESSIONS);

  const common: Action[] = [
    ...(onNewSession ? [{ key: "new", label: "New session", run: onNewSession }] : []),
    { key: "next", label: "Next session that needs me", hint: jumpKeyLabel("next", apple), run: onNext },
    { key: "inbox", label: "Open inbox", run: onOpenInbox },
  ];
  const board = (project: { id: string; name: string }): Action => ({ key: `board:${project.id}`, label: `Board: ${project.name}`, run: () => onOpenBoard(project.id) });
  const named = wanted.length ? [...common, ...projects.map(board)].filter(action => matches(action.label)) : [];
  const shownProjects = new Set(shown.map(projectOf));
  const actions = beside ? [] : named.length ? named : [...common, ...projects.filter(project => shownProjects.has(project.name)).map(board)];

  const options = [
    ...shown.map(session => ({ key: `session:${session.id}`, run: (aside = beside) => onSelect(session.id, aside) })),
    ...actions,
  ];
  // When nothing matches the actions are still there to pick, but Enter alone does nothing.
  const active = options.find(option => option.key === activeKey) ?? (wanted.length && !shown.length && (beside || !named.length) ? undefined : options[0]);
  const optionId = (key: string) => `${id}-${key}`;
  const activeId = active && optionId(active.key);
  useEffect(() => { if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" }); }, [activeId]);
  const choose = (option?: { run: (beside?: boolean) => void }, event?: { shiftKey: boolean }) => { if (!option) return; onClose(); option.run(canBeside && event?.shiftKey ? true : undefined); };
  const optionProps = (option: { key: string; run: (beside?: boolean) => void }) => ({
    id: optionId(option.key), role: "option", "aria-selected": option.key === active?.key, className: "jump-option",
    onMouseMove: () => setActiveKey(option.key), onClick: (event: { shiftKey: boolean }) => choose(option, event),
  });

  return <dialog ref={dialogRef} aria-label={beside ? "Open an agent beside this one" : "Jump to a session"} className="jump-dialog"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="jump-field">
      <input ref={inputRef} role="combobox" aria-label="Search sessions and actions" aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list"
        aria-activedescendant={activeId} placeholder={beside ? "Which agent beside this one?" : "Search sessions and actions"} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        value={query} onChange={event => { setQuery(event.target.value); setActiveKey(null); }}
        onKeyDown={event => {
          // Safari sends the Enter that ends a composed word after the composition, with key code 229.
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter") { event.preventDefault(); choose(active, event); return; }
          const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
          if (!step) return;
          event.preventDefault();
          const from = active ? options.indexOf(active) : step > 0 ? -1 : 0;
          setActiveKey(options[(from + step + options.length) % options.length].key);
        }} />
      <kbd aria-hidden="true">{jumpKeyLabel("search", apple)}</kbd>
    </div>
    <div id={`${id}-list`} role="listbox" aria-label="Sessions and actions" className="jump-list" onMouseDown={event => event.preventDefault()}>
      {shown.length > 0 && <div role="group" aria-label="Sessions">
        {shown.map((session, index) => {
          const offline = offlineBridges.get(session.bridgeId);
          const status = sessionRowStatus(session, activity.get(session.id), offline);
          return <div key={session.id} {...optionProps(options[index])}>
            <HarnessIcon harness={session.shellType} size={16} />
            <span className="jump-session">
              <span className="truncate">{sessionName(session)}</span>
              <small className="truncate">{[projectOf(session), computerOf(session)].filter(Boolean).join(" · ")}</small>
            </span>
            <small className="jump-status truncate" style={{ color: status.color }}>{offline ? "Offline" : status.text}</small>
          </div>;
        })}
      </div>}
      {!shown.length && wanted.length > 0 && (beside || !named.length) && <p className="jump-note">No session matches</p>}
      {found.length > shown.length && <p className="jump-note">{found.length - shown.length} more. Type to narrow the list.</p>}
      {canBeside && !beside && shown.length > 0 && <p className="jump-note">Shift and Enter, or Shift and a click: open it beside this terminal</p>}
      {!beside && <div role="group" aria-labelledby={`${id}-actions`}>
        <p id={`${id}-actions`} className="jump-note">Actions</p>
        {actions.map(action => <div key={action.key} {...optionProps(action)}>
          <span className="truncate">{action.label}</span>{action.hint && <kbd aria-hidden="true">{action.hint}</kbd>}
        </div>)}
      </div>}
    </div>
  </dialog>;
}
