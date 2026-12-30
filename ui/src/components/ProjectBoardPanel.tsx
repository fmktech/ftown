"use client";

import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Command, CommandResponse, Session } from "@/types";

import { ProjectTicketDetail, assignmentLabel, type Ticket } from "./ProjectTicketDetail";
import { checkWrite } from "@/lib/check-write";
import { idInUse, outcomeOfAnswer, outcomeOfError, type Outcome } from "@/lib/command-failure";
import { WriteNotice, newIdOf, sentText, textOf, writeKind, type WriteField, type WriteKind, type WriteNoticeState } from "./WriteNotice";
import { projectDatabaseError, ProjectDatabaseUpdate } from "./ProjectDatabaseUpdate";
import { ProjectIcon } from "./ProjectIcon";
import "./project-workspace.css";
import { ProjectBoardSettingsDialog } from "./ProjectBoardSettingsDialog";
import type { BoardStart } from "@/hooks/useProjectDirectory";
import { ProjectDiscussion, TicketThreads } from "./ProjectDiscussion";
import type { DiscussionThread } from "../../../bridge/src/project-discussion-protocol";
import { defaultBoardColumns, type BoardColumn } from "../../../bridge/src/board-columns";

type Project = { id: string; name: string; bridgeId: string };
type Board = { project: Project; tickets: Ticket[]; columns?: BoardColumn[]; boardEnabled?: boolean };
type BoardPage = Board & { nextCursor?: string };
type Found = { is: "saved"; board?: Board } | { is: "missing" | "earlier" } | { is: "refused"; error: string } | { is: "changed"; to: string };
type CachedBoard = { board: Board; blocked: string[] };
type Props = {
  project: Project;
  start?: BoardStart;
  /** Posts of this thread were shown, up to this time. */
  onRead?: (threadId: string, at: string) => void;
  online: boolean;
  /** Which connection to the home computer this is. With a new one everything shown is read again at once. */
  connection?: number;
  unavailableMessage?: string;
  send: (command: Command) => Promise<CommandResponse>;
  sessions: Session[];
  attentionIds: ReadonlySet<string>;
  cacheKey: string;
  bridgeNames?: ReadonlyMap<string, string>;
  onOpenUpdates?: () => void;
  onLaunch?: (ticketId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  close: () => void;
  /** Asked once when the board is here: not when somebody is busy at another place by then. */
  takesKeyboard?: () => boolean;
};

function parseBoard(value: unknown, project: Project): Board | null {
  if (!value || typeof value !== "object") return null;
  const board = value as Partial<Board>;
  const columns = board.columns ?? defaultBoardColumns;
  if (!Array.isArray(columns) || !columns.every(c => c && typeof c.id === "string" && typeof c.label === "string") ||
      (board.boardEnabled !== undefined && typeof board.boardEnabled !== "boolean") ||
      (board.boardEnabled === false ? columns.length !== 0 : !columns.length)) return null;
  const ids = new Set(columns.map(c => c.id));
  if (board.project?.id !== project.id || board.project.bridgeId !== project.bridgeId ||
      !Array.isArray(board.tickets) || !board.tickets.every(ticket =>
        ticket && typeof ticket.id === "string" && typeof ticket.title === "string" &&
        ids.has(ticket.stage) && Array.isArray(ticket.sessionIds) && ticket.sessionIds.every(id => typeof id === "string"))) return null;
  return board as Board;
}

function readCache(key: string, project: Project): CachedBoard | null {
  try {
    const entry = JSON.parse(localStorage.getItem(key) ?? "null");
    const board = parseBoard(entry?.board, project);
    return board && Array.isArray(entry.blocked) ? { board, blocked: entry.blocked } : null;
  } catch { return null; }
}

export function ProjectBoardPanel(props: Props) {
  const storageKey = JSON.stringify([props.cacheKey, "project-board", props.project.bridgeId, props.project.id]);
  return <ProjectBoard key={storageKey} {...props} storageKey={storageKey} />;
}

function ProjectBoard({ project, start, onRead, online, connection = 0, unavailableMessage = "Home computer offline", send, sessions, attentionIds, bridgeNames, onOpenUpdates, onLaunch, onOpenSession, storageKey, close, takesKeyboard }: Props & { storageKey: string }) {
  const panel = useRef<HTMLElement>(null);
  const [cached, setCached] = useState(() => readCache(storageKey, project));
  const [fresh, setFresh] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<WriteNoticeState | null>(null);
  /** What to do once the person agrees to leave a text that is not saved. */
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);
  /** IDs sent without an answer, with every text sent with them and the field it stands in. Until their fate is known a corrected text goes with the same ID. */
  const unsettled = useRef(new Map<string, { texts: string[]; field?: WriteField }>());
  /** The ID of the change that is running; it finds out itself what became of it. */
  const running = useRef<string | undefined>(undefined);
  /** Whose decision `decide` waits for. */
  const asked = useRef<string | undefined>(undefined);
  const decide = useRef<((next: "again" | "drop" | "arrived") => void) | null>(null);
  /** Goes up when the person leaves a change (nobody waits for its check any more), and when an open ticket closes with its texts. */
  const left = useRef({ change: 0, ticket: 0 });
  const [title, setTitle] = useState("");
  const titleNow = useRef(title);
  titleNow.current = title;
  const titleField = useMemo<WriteField>(() => ({ text: () => titleNow.current.trim(), clear: () => setTitle("") }), []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tab, setTab] = useState<"Tickets" | "Discussion">(start?.thread === undefined ? "Tickets" : "Discussion");
  const [thread, setThread] = useState<DiscussionThread | null>(null);
  const [detailId, setDetailId] = useState<string | null>(start?.ticket ?? null);
  const [dragTicket, setDragTicket] = useState<string | null>(null);
  const [dropStage, setDropStage] = useState<Ticket["stage"] | null>(null);
  const newTicketId = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const mutating = useRef(false);
  const [refresh, setRefresh] = useState(0);
  const projectId = project.id;
  const bridgeId = project.bridgeId;
  /** What has arrived after all is no longer in doubt: the next text is a new ticket or comment and must not replace it. */
  const arrivedNow = useRef<(rows: { id: string; text: string }[]) => void>(() => {});
  arrivedNow.current = rows => {
    for (const { id, text } of rows) {
      const known = unsettled.current.get(id);
      if (!known || id === running.current) continue;
      unsettled.current.delete(id);
      const now = known.field?.text();
      // Still there, the text would be sent as a second one. A newer change with the same text keeps it.
      if (now === text && ![...unsettled.current.values()].some(other => other.field === known.field)) known.field?.clear();
      // A notice about something else stays.
      if (mutating.current || (decide.current && asked.current !== id)) continue;
      decide.current?.("arrived");
      if (now) setNotice({ kind: now === text ? "saved" : "earlier" });
      else setNotice(null);
      setLeaving(null);
    }
  };
  const receive = useCallback(async (initial: CommandResponse, current: () => boolean) => {
    const tickets: Ticket[] = [];
    const seen = new Set<string>();
    let response = initial;
    let restarted = false;
    while (current()) {
      if (!response.success) {
        if (!restarted && seen.size > 0 && (response.data as { code?: string } | undefined)?.code === "project_board_changed") {
          restarted = true;
          seen.clear();
          tickets.length = 0;
          response = await send({ type: "get_project_board", requestId: crypto.randomUUID(), payload: { bridgeId, projectId } });
          continue;
        }
        throw Object.assign(Error(response.error || "Board request failed"), { data: response.data, refused: outcomeOfAnswer(response) === "refused" });
      }
      const page = parseBoard(response.data, { id: projectId, bridgeId, name: "" }) as BoardPage | null;
      if (!page) throw Error("The computer sent a board that could not be read.");
      tickets.push(...page.tickets);
      if (page.nextCursor === undefined) {
        const board = { project: page.project, tickets, columns: page.columns, boardEnabled: page.boardEnabled };
        setCached(previous => ({ board, blocked: previous?.blocked ?? [] }));
        arrivedNow.current(tickets.map(ticket => ({ id: ticket.id, text: ticket.title })));
        setFresh(true);
        setError("");
        return board;
      }
      const cursor = page.nextCursor;
      if (typeof cursor !== "string" || !cursor || !page.tickets.length || seen.has(cursor)) throw Error("The computer sent a board that could not be read.");
      seen.add(cursor);
      response = await send({ type: "get_project_board", requestId: crypto.randomUUID(), payload: { bridgeId, projectId, cursor } });
    }
  }, [projectId, bridgeId, send]);
  const mounted = useRef(false);
  const latest = useRef({ send, receive, online });
  latest.current = { send, receive, online };
  const waiting = useRef(new Set<() => void>());
  useEffect(() => { for (const call of [...waiting.current]) call(); }, [online, connection]);
  useEffect(() => {
    if (takesKeyboard?.() ?? true) panel.current?.focus();
    mounted.current = true;

    const calls = waiting.current;
    return () => { mounted.current = false; for (const call of [...calls]) call(); decide.current?.("drop"); };
  }, []);
  useEffect(() => {
    if (!online) { setFresh(false); return; }
    let active = true;
    let reading = false;
    let failures = 0;
    let again: number | undefined;
    async function load() {
      if (reading || mutating.current || document.hidden) return;
      reading = true;
      window.clearTimeout(again);
      const token = revision.current;
      try {
        const res = await send({ type: "get_project_board", requestId: crypto.randomUUID(), payload: { bridgeId, projectId } });
        await receive(res, () => active && revision.current === token);
        failures = 0;
      } catch (err) {
        if (active && revision.current === token) {
          setFresh(false);
          setError(err instanceof Error ? err.message : "Could not load board");
          // After an interruption the next connection is often there within seconds.
          again = window.setTimeout(load, Math.min(1_000 * 2 ** failures++, 15_000));
        }
      } finally { reading = false; }
    }
    void load();
    if (tab === "Discussion") return () => { active = false; window.clearTimeout(again); };
    const timer = window.setInterval(load, 15_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      clearInterval(timer);
      window.clearTimeout(again);
      document.removeEventListener("visibilitychange", load);
    };
  }, [online, send, projectId, bridgeId, receive, refresh, tab, connection]);
  const board = cached?.board;
  const columns = board?.columns ?? defaultBoardColumns;
  const columnNames = new Map(columns.map(c => [c.id, c.label]));
  useEffect(() => {
    if (board?.boardEnabled === false) { setSettingsOpen(false); setDetailId(null); setTitle(""); newTicketId.current = null; }
  }, [board?.boardEnabled]);
  const editable = online && fresh && !busy;
  const currentBlocked = board?.tickets.filter(ticket => ticket.blocked || ticket.sessionIds.some(id => attentionIds.has(id))).map(ticket => ticket.id) ?? [];
  const blocked = online && fresh ? currentBlocked : cached?.blocked ?? [];
  // A ticket whose session needs attention is in the Blocked column, whatever its own stage is.
  const shownStage = (ticket: { id: string; stage: string }) => columnNames.has("Blocked") && blocked.includes(ticket.id) ? "Blocked" : ticket.stage;
  const blockedKey = JSON.stringify(blocked);
  useEffect(() => {
    if (!board || !online || !fresh) return;
    const blockedIds = JSON.parse(blockedKey) as string[];
    try { localStorage.setItem(storageKey, JSON.stringify({ board, blocked: blockedIds })); } catch { /* Storage may be full. */ }
    setCached(previous => previous && JSON.stringify(previous.blocked) !== blockedKey ? { board, blocked: blockedIds } : previous);
  }, [storageKey, board, online, fresh, blockedKey]);
  /** Resolves when it is decided whether the change is saved; while nobody knows, this checks and then asks. Empties the field of what was saved. */
  async function change(first: Record<string, unknown>, field?: WriteField) {
    if (!editable || mutating.current) return false;
    decide.current?.("drop");
    let payload = first;
    const kind = writeKind(payload);
    const from = kind === "stage" ? cached?.board.tickets.find(ticket => ticket.id === payload.ticketId)?.stage : undefined;
    const { change: run, ticket: opened } = left.current;
    const alive = () => mounted.current && left.current.change === run;
    const about = () => textOf(payload, kind) === "ticket" && left.current.ticket !== opened ? undefined : textOf(payload, kind);
    let checkOnly = false;
    for (;;) {
      const result = await attempt(payload, kind, from, checkOnly, alive, about, field);
      if (result.saved && field?.text() === sentText(payload)) field.clear();
      if (!alive() || !("again" in result)) return result.saved;
      checkOnly = result.again === "check";
      asked.current = newIdOf(payload);
      const next = await new Promise<"again" | "drop" | "arrived">(resolve => { decide.current = resolve; });
      decide.current = null;
      if (!alive() || next === "arrived") return false;
      setNotice(null); setLeaving(null);
      if (next === "drop") return false;
      // What stands in the field now is meant, not what was sent first.
      if (field && about()) {
        const now = field.text();
        if (!now) return false;
        payload = { ...payload, [kind === "comment" ? "text" : "title"]: now };
      }
    }
  }
  async function attempt(payload: Record<string, unknown>, kind: WriteKind, from: string | undefined, checkOnly: boolean,
    alive: () => boolean, about: () => ReturnType<typeof textOf>, field?: WriteField): Promise<{ saved: boolean } | { saved: false; again: "send" | "check" }> {
    mutating.current = true;
    revision.current++;
    setBusy(true);
    setError("");
    setNotice(checkOnly ? { kind: "checking" } : null);
    let unknown = checkOnly;
    const slow = checkOnly ? undefined : window.setTimeout(() => { if (alive()) setNotice({ kind: "saving", about: about() }); }, 1_000);
    const id = newIdOf(payload);
    running.current = id;
    try {
      let outcome: Outcome = "unknown";
      if (!checkOnly) {
        if (id) unsettled.current.set(id, { texts: [...unsettled.current.get(id)?.texts ?? [], sentText(payload)], field });
        let response: CommandResponse | undefined;
        let reason = "";
        try {
          response = await latest.current.send({ type: "mutate_project_board", requestId: crypto.randomUUID(), payload: { bridgeId, projectId, ...payload } });
          outcome = outcomeOfAnswer(response);
          reason = response.error ?? "";
        } catch (err) { outcome = outcomeOfError(err); }
        window.clearTimeout(slow);
        unknown = outcome === "unknown";
        if (!alive()) return { saved: outcome === "saved" };
        setNotice(null);
        if (outcome === "saved") {
          let saved: Board | undefined;
          try { saved = await latest.current.receive(response!, () => mounted.current); }
          catch {
            setFresh(false);
            // Whether the computer has kept an earlier title is only seen on the board.
            unknown = kind === "ticket" && unsettled.current.get(id!)!.texts.some(text => text !== payload.title);
            if (!unknown) setError("Saved on the home computer. Refresh to load the updated board.");
          }
          if (!unknown) return id && saved && kind === "ticket" ? await sameTitle(id, String(payload.title), saved) : (settle(id), { saved: true });
        }
        const earlier = !!id && (unsettled.current.get(id)?.texts.length ?? 0) > 1;
        if (outcome === "refused") {
          if (earlier && idInUse(reason)) {
            settle(id);
            unknown = true;
            setNotice({ kind: "earlier" });
          } else {
            if (!earlier || reason === "Ticket has been deleted") settle(id);
            setError(reason || "The change was refused.");
          }
          return { saved: false };
        }
        if (outcome === "unsent") {
          if (!earlier) settle(id);
          setNotice({ kind: "unsent", about: about() });
          return { saved: false, again: "send" };
        }
      }
      if (kind === "other") {
        setNotice({ kind: "unknown" });
        return { saved: false };
      }
      setNotice({ kind: "checking", about: about() });
      const found = await checkWrite(current => find(payload, kind, from, current), {
        online: () => latest.current.online, wanted: alive,
        changed: call => { waiting.current.add(call); return () => { waiting.current.delete(call); }; },
      });
      if (!alive()) return { saved: false };
      if (found?.is === "saved") {
        setNotice({ kind: "saved" });
        if (id && found.board) return await sameTitle(id, String(payload.title), found.board);
        settle(id);
        return { saved: true };
      }
      if (found?.is === "earlier") { settle(id); setNotice({ kind: "earlier" }); return { saved: false }; }
      if (found?.is === "refused") { setNotice(null); setError(found.error); return { saved: false }; }
      if (found?.is === "changed") {
        setNotice({ kind: "changed", to: found.to });
        return { saved: false };
      }
      setNotice({ kind: found ? "missing" : "unchecked", about: about(), check: !found && kind === "stage" });
      return { saved: false, again: !found && kind === "stage" ? "check" : "send" };
    } finally {
      window.clearTimeout(slow);
      mutating.current = false;
      running.current = undefined;
      if (mounted.current) { setBusy(false); setLeaving(null); if (unknown) setRefresh(n => n + 1); }
    }
  }
  function settle(id: string | undefined) { if (id) unsettled.current.delete(id); }
  /**
   * The ticket is there. The computer keeps the first title it got for an ID and calls that saved, also when the text was changed
   * since, so a corrected title follows. From here on the ID is settled, whatever becomes of the title.
   */
  async function sameTitle(id: string, title: string, saved: Board): Promise<{ saved: true }> {
    const now = saved.tickets.find(ticket => ticket.id === id)?.title;
    const sent = unsettled.current.get(id)?.texts ?? [];
    settle(id);
    if (now === undefined || now === title) return { saved: true };
    // Neither text of this page: somebody else has renamed it, and that stays.
    if (!sent.includes(now)) { setNotice({ kind: "title", now, wanted: title, known: true }); return { saved: true }; }
    let outcome: Outcome = "unknown", response: CommandResponse | undefined;
    try {
      response = await latest.current.send({ type: "mutate_project_board", requestId: crypto.randomUUID(), payload: { bridgeId, projectId, action: "update_ticket", ticketId: id, title } });
      outcome = outcomeOfAnswer(response);
    } catch (err) { outcome = outcomeOfError(err); }
    if (!mounted.current) return { saved: true };
    if (outcome !== "saved") { setNotice({ kind: "title", now, wanted: title, known: outcome !== "unknown" }); setRefresh(n => n + 1); return { saved: true }; }
    try { await latest.current.receive(response!, () => mounted.current); } catch { setFresh(false); setRefresh(n => n + 1); }
    return { saved: true };
  }
  async function find(payload: Record<string, unknown>, kind: WriteKind, from: string | undefined, current: () => boolean): Promise<Found | undefined> {
    const { send: ask, receive: take } = latest.current;
    try {
      const read = (type: "get_project_board" | "get_ticket_comments", fields = {}) =>
        ask({ type, requestId: crypto.randomUUID(), payload: { bridgeId, projectId, ...fields } });
      if (kind === "comment") {
        const response = await read("get_ticket_comments", { ticketId: payload.ticketId });
        const outcome = outcomeOfAnswer(response);
        if (outcome === "refused") return { is: "refused", error: response.error || "The computer did not show the comments." };
        const comments = (response.data as { comments?: { id: string; text: string }[] } | undefined)?.comments;
        if (outcome !== "saved" || !Array.isArray(comments)) return undefined;
        const comment = comments.find(row => row.id === payload.commentId);
        return { is: !comment ? "missing" : comment.text === payload.text ? "saved" : "earlier" };
      }
      const now = await take(await read("get_project_board"), current);
      if (!now) return undefined;
      const ticket = now.tickets.find(row => row.id === payload.ticketId);
      if (kind === "ticket") return ticket ? { is: "saved", board: now } : { is: "missing" };
      if (!ticket) return { is: "refused", error: "This ticket is no longer on the board." };
      if (ticket.stage === payload.stage) return { is: "saved" };
      return ticket.stage === from ? { is: "missing" } : { is: "changed", to: now.columns?.find(column => column.id === ticket.stage)?.label ?? ticket.stage };
    } catch (err) {
      return err && typeof err === "object" && "refused" in err && err.refused ? { is: "refused", error: err instanceof Error ? err.message : "Could not load board" } : undefined;
    }
  }
  /** The field was emptied: what is typed next is new, so nobody is asked about the text before any more. */
  function giveUp(id: string | null) {
    if (id && asked.current === id) decide.current?.("drop");
  }
  /** The ID for a new ticket or comment: the one before as long as nobody knows what became of it. */
  const idFor = useCallback((before: string | null) => before && unsettled.current.has(before) ? before : crypto.randomUUID(), []);
  /** Asks first when a text written in what is being closed is not saved. */
  function leave(from: "board" | "ticket", go: () => void) {
    const close = () => { if (from === "ticket") left.current.ticket++; go(); };
    const about = notice && "about" in notice ? notice.about : undefined;
    if (!about || (from === "ticket" && about !== "ticket")) { close(); return; }
    setLeaving({ go: () => {
      left.current.change++;
      decide.current?.("drop");
      for (const call of [...waiting.current]) call();
      setNotice(null); setLeaving(null); close();
    } });
  }
  const written = notice && <WriteNotice notice={notice} computer={bridgeNames?.get(bridgeId) ?? "the home computer"} ready={online && fresh && !busy}
    again={() => decide.current?.("again")} dismiss={() => { decide.current?.("drop"); setNotice(null); setLeaving(null); }}
    leaving={leaving && { stay: () => setLeaving(null), leave: leaving.go }} />;
  const ticketById = new Map(board?.tickets.map(ticket => [ticket.id, ticket]));
  const detail = detailId ? ticketById.get(detailId) : undefined;
  const sessionById = new Map(sessions.map(session => [session.id, session]));
  const ticketBySession = new Map<string, string>();
  for (const ticket of board?.tickets ?? []) {
    for (const id of ticket.sessionIds) ticketBySession.set(id, ticket.title);
  }
  return <section ref={panel} tabIndex={-1} aria-labelledby="project-board-title"
    className="project-workspace flex min-h-0 min-w-0 flex-1 flex-col outline-none">
    <header className="project-workspace-header">
      <div className="project-workspace-identity">
        <span className="project-workspace-mark"><ProjectIcon name="project" size={22} /></span>
        <div className="min-w-0">
          <h2 id="project-board-title" className="project-workspace-title">{project.name}<span className="sr-only"> board</span></h2>
          <p className="project-workspace-host" title={bridgeNames?.get(bridgeId) ?? bridgeId}>
            <ProjectIcon name="bridge" size={13} /><span>Hosted on {bridgeNames?.get(bridgeId) ?? bridgeId}</span>
          </p>
        </div>
      </div>
      <div className="project-workspace-actions">
        {tab === "Tickets" && board?.boardEnabled === true &&
          <button className="project-header-action" disabled={!editable} onClick={() => setSettingsOpen(true)} aria-label="Board settings" title="Board settings">
            <ProjectIcon name="settings" /><span>Board settings</span>
          </button>}
        <button className="project-header-action" onClick={() => leave("board", close)} aria-label="Back to workspace" title="Back to workspace">
          <ProjectIcon name="back" /><span>Back</span>
        </button>
      </div>
    </header>
    <nav aria-label="Project views" className="project-workspace-tabs">
      {(["Tickets", "Discussion"] as const).map(view => <button key={view} aria-pressed={tab === view} onClick={() => setTab(view)}>
        <ProjectIcon name={view === "Tickets" ? "tickets" : "discussion"} /><span>{view}</span>
      </button>)}
    </nav>
    {tab === "Discussion" ? <ProjectDiscussion project={project} sessions={sessions} bridgeNames={bridgeNames}
      online={online} connection={connection} unavailableMessage={unavailableMessage} onOpenUpdates={onOpenUpdates} send={send} boardEnabled={board?.boardEnabled !== false} tickets={board?.tickets ?? []}
      startThread={start?.thread ?? undefined} initialThread={thread} onRead={onRead} onThread={setThread} openTicket={id => {
        setDetailId(id); setTab("Tickets"); setRefresh(n => n + 1);
      }} onTicketCreated={() => setRefresh(n => n + 1)} /> : <div className="ticket-board">
    {!online && <p role="status" className="ticket-board-notice">{unavailableMessage} · {board ? "last saved board" : "no cached board"}</p>}
    {online && !board && !error && <p role="status" className="ticket-board-notice">Loading board…</p>}
    {error && online && (projectDatabaseError(error)
      ? <ProjectDatabaseUpdate bridgeName={bridgeNames?.get(bridgeId) ?? bridgeId} onOpenUpdates={onOpenUpdates} />
      : <p role="alert" className="ticket-board-notice">{error} <button className="btn-ghost" onClick={() => setRefresh(n => n + 1)}>Refresh</button></p>)}
    {!detail && !settingsOpen && written}
    {board?.boardEnabled === false && <div className="ticket-board-empty"><ProjectIcon name="tickets" size={24} /><p>This project has no board.</p>
      <button className="btn-accent" disabled={!editable} onClick={() => void change({ action: "create_board" })}>Create board</button></div>}
    {board && board.boardEnabled !== false && <>
      <div className="ticket-board-toolbar">
        <p className="ticket-board-total"><span>{board.tickets.length}</span> {board.tickets.length === 1 ? "ticket" : "tickets"}</p>
        <form className="ticket-board-compose" onSubmit={async event => {
          event.preventDefault();
          if (!title.trim()) return;
          newTicketId.current = idFor(newTicketId.current);
          await change({ action: "create_ticket", ticketId: newTicketId.current, title: title.trim() }, titleField);
        }}>
          <input aria-label="Ticket title" placeholder="New ticket title…" maxLength={512}
            disabled={!editable} value={title} onChange={event => {
              // An emptied field starts a new ticket; anything else corrects the one before.
              if (!event.target.value.trim()) { giveUp(newTicketId.current); newTicketId.current = null; }
              setTitle(event.target.value);
            }} />
          <button className="ticket-primary" disabled={!editable || !title.trim()}><ProjectIcon name="plus" size={15} />Add ticket</button>
        </form>
      </div>
      <div className="ticket-board-scroll">
        <div className="ticket-board-lanes" style={{ "--board-columns": columns.length } as CSSProperties}>
          {columns.map(({ id: stage, label }) => {
            const tickets = board.tickets.filter(ticket => shownStage(ticket) === stage);
            return <section aria-label={label} key={stage} className="ticket-lane" data-stage={stage} data-drop={dropStage === stage}
              onDragOver={event => {
                if (!editable || !dragTicket) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDropStage(stage);
              }}
              onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropStage(null);
              }}
              onDrop={event => {
                event.preventDefault();
                if (editable && dragTicket && event.dataTransfer.getData("application/x-ftown-ticket") === dragTicket &&
                    ticketById.get(dragTicket)?.stage !== stage) {
                  void change({ action: "update_ticket", ticketId: dragTicket, stage });
                }
                setDragTicket(null); setDropStage(null);
              }}>
              <h3 className="ticket-lane-heading"><span className="ticket-stage-mark" aria-hidden="true" />
                <span className="min-w-0 break-words">{label}</span><span className="ticket-lane-count">{tickets.length}</span>
              </h3>
              <div className="ticket-lane-cards">
                {!tickets.length && <p className="ticket-lane-empty">{dragTicket ? "Drop ticket here" : "No tickets"}</p>}
                {tickets.map(ticket => <article key={ticket.id} draggable={editable}
                  onDragStart={event => {
                    event.dataTransfer.setData("application/x-ftown-ticket", ticket.id);
                    event.dataTransfer.effectAllowed = "move";
                    setDragTicket(ticket.id);
                  }}
                  onDragEnd={() => { setDragTicket(null); setDropStage(null); }}
                  className="project-ticket-card" data-dragging={dragTicket === ticket.id}>
                  {ticket.parentTicketId && ticketById.has(ticket.parentTicketId) && <button className="ticket-parent" title={ticketById.get(ticket.parentTicketId)?.title}
                    onClick={() => setDetailId(ticket.parentTicketId ?? null)} aria-label={"Open parent ticket " + ticketById.get(ticket.parentTicketId)?.title}>
                    <ProjectIcon name="link" size={12} /><span className="truncate">{ticketById.get(ticket.parentTicketId)?.title}</span></button>}
                  <div className="flex items-start justify-between gap-1">
                    <h4 className="min-w-0">
                      <button className="ticket-card-title" onClick={() => setDetailId(ticket.id)}>{ticket.title}</button>
                    </h4>
                    {editable && <span role="img" aria-label={"Drag " + ticket.title} title={"Drag " + ticket.title} draggable
                      className="ticket-drag"><ProjectIcon name="grip" size={15} /></span>}
                  </div>
                  {ticket.body && <p className="ticket-card-body">{ticket.body}</p>}
                  {blocked.includes(ticket.id) && <p className="ticket-attention">Session needs attention</p>}
                  <div className="ticket-card-meta">
                    <span className="ticket-assignee" title={"Assignee · " + assignmentLabel(ticket.assignee, bridgeNames)}>
                      <ProjectIcon name={ticket.assignee?.kind === "bridge" ? "bridge" : "person"} size={13} />
                      <span className="sr-only">Assignee </span><span className="truncate">{assignmentLabel(ticket.assignee, bridgeNames)}</span>
                    </span>
                    {!!ticket.commentCount && <span className="ticket-comment-count" title={ticket.commentCount + " comments"}>
                      <ProjectIcon name="discussion" size={13} /><span>{ticket.commentCount}</span><span className="sr-only"> comments</span>
                    </span>}
                  </div>
                  <div className="ticket-card-actions">
                    <select aria-label={'Stage for ' + ticket.title} className="ticket-select" disabled={!editable} value={stage}
                      title={ticket.stage === stage ? "Change stage" : `Blocked while a session needs attention, then ${columnNames.get(ticket.stage) ?? ticket.stage}`}
                      onChange={event => void change({ action: "update_ticket", ticketId: ticket.id, stage: event.target.value })}>
                      {columns.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>
                    {onLaunch && <button className="ticket-start" disabled={!editable} aria-label="Start session" title="Start session" onClick={() => onLaunch(ticket.id)}>
                      <ProjectIcon name="session" size={14} />
                    </button>}
                  </div>
                  <details className="ticket-sessions"><summary>Sessions ({ticket.sessionIds.length})</summary>
                    <ul>{ticket.sessionIds.map(id => {
                      const linked = sessionById.get(id);
                      return <li className="my-1 flex items-center justify-between gap-1 text-xs" key={id}>
                        {onOpenSession && linked
                          ? <button className="btn-ghost min-w-0 truncate" title={bridgeNames?.get(linked.bridgeId) ?? linked.bridgeId}
                              onClick={() => leave("board", () => onOpenSession(id))}>{linked.name}</button>
                          : <span className="break-all">{linked?.name ?? id}</span>}
                        <span className="text-[var(--text-muted)]">{ticket.sessionStatuses?.[id] ?? linked?.status ?? "Unknown status"}</span>
                        <button className="btn-ghost" aria-label={'Unlink ' + (linked?.name ?? id)} disabled={!editable}
                          onClick={() => void change({ action: "update_ticket", ticketId: ticket.id, removeSessionId: id })}>×</button>
                      </li>;
                    })}</ul>
                    <select className="ticket-select mt-1 w-full" aria-label={'Link session to ' + ticket.title} disabled={!editable} value="" onChange={event =>
                      void change({ action: "update_ticket", ticketId: ticket.id, addSessionId: event.target.value })}>
                      <option value="" disabled>Link session…</option>
                      {sessions.filter(session => session.projectName === project.name && !ticket.sessionIds.includes(session.id))
                        .map(session => <option key={session.id} value={session.id}>{session.name} · {bridgeNames?.get(session.bridgeId) ?? session.bridgeId}
                          {ticketBySession.has(session.id) ? " (move from " + ticketBySession.get(session.id) + ")" : ""}</option>)}
                    </select>
                  </details>
                </article>)}
              </div>
            </section>;
          })}
        </div>
      </div>
    </>}
    </div>}
    {settingsOpen && board?.boardEnabled === true && <ProjectBoardSettingsDialog
      columns={columns} tickets={board.tickets} projectName={project.name} editable={editable} error={error} notice={written}
      change={change} close={() => setSettingsOpen(false)} />}
    {tab === "Tickets" && detail && <ProjectTicketDetail discussion={<TicketThreads project={project} ticketId={detail.id} bridgeName={bridgeNames?.get(bridgeId)}
      online={online} connection={connection} unavailableMessage={unavailableMessage} onOpenUpdates={onOpenUpdates} send={send} open={row => leave("ticket", () => { setThread(row); setDetailId(null); setTab("Discussion"); })} />} columnNames={columnNames} key={detail.id} ticket={detail} tickets={board?.tickets ?? []} sessionById={sessionById} openTicket={id => leave("ticket", () => setDetailId(id))} openSession={onOpenSession && (id => leave("ticket", () => onOpenSession(id)))} project={project} editable={editable} online={online} connection={connection}
      bridgeNames={bridgeNames} send={send} change={change} idFor={idFor} giveUp={giveUp} seen={rows => arrivedNow.current(rows)} error={error} notice={written} close={() => leave("ticket", () => setDetailId(null))} />}
  </section>;
}
