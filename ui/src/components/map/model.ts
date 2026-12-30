import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { isFinishedNotice } from "../../../../bridge/src/finished-notice";
import type { Session } from "@/types";
import { blockReasonLabel, blockResetClock } from "../SessionBlockBadge";
import { inboxItemKey, isWithParent, type InboxEntry } from "../SessionInbox";
import { boardOf, talkOf } from "./digest-lines";
import type { MapComputer, MapInput, MapModel, MapNote, MapProject, MapTile, NoteKind, TileState } from "./types";

export const STATES: readonly TileState[] = ["asks", "stuck", "failed", "review", "blocked", "working", "handed", "starting", "idle", "done", "offline"];
const NOTES: readonly NoteKind[] = ["question", "stuck", "review", "parent", "finished"];
const WORDS: Record<TileState, string> = { asks: "asks you", stuck: "stuck", failed: "failed", review: "to review", blocked: "blocked", working: "working", handed: "with its manager", starting: "starting", idle: "idle", done: "done", offline: "offline" };

export const agentName = (session: Session) => session.name || session.prompt?.slice(0, 36) || "Session";
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** A project keeps its colour for good, also when it is renamed or hidden or others come and go. A new one gets one that is free, or used least. */
export function keepColors(projects: ReadonlyArray<{ name: string; id?: string }>, stored: Readonly<Record<string, unknown>>): { colors: Map<string, number>; store: Record<string, number> } {
  const valid = (color: unknown): color is number => Number.isInteger(color) && (color as number) >= 0 && (color as number) < 8;
  const store = Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, number] => valid(entry[1]))), colors = new Map<string, number>(), uses = Array<number>(8).fill(0);
  const known = ({ name, id }: { name: string; id?: string }) => (id ? store[`id:${id}`] : undefined) ?? store[`name:${name}`];
  for (const project of projects) { const color = known(project); if (color !== undefined) { colors.set(project.name, color); uses[color]++; } }
  for (const { name } of projects) if (!colors.has(name)) {
    let first = 0;
    for (const letter of name) first = (first * 31 + letter.codePointAt(0)!) >>> 0;
    const least = Math.min(...uses), color = uses.map((_, step) => (first + step) % 8).find(option => uses[option] === least)!;
    colors.set(name, color); uses[color]++;
  }
  for (const { name, id } of projects) { store[`name:${name}`] = colors.get(name)!; if (id) store[`id:${id}`] = colors.get(name)!; }
  return { colors, store };
}

/** The review or question an agent waits with, by its card. A computer that gives these no id has only the time of the card, so there each change of the card counts as a new one. */
export const reviewKey = ({ id, card }: Session): string | undefined => {
  const kind = card?.state === "waiting_review" ? "review" : card?.state === "blocked" && card.blockedOn?.kind === "human" ? "card" : undefined;
  return kind && `${kind}:${id}@${card!.reviewId ?? card!.updatedAt}`;
};
/** What an agent is stuck with. The computer forgets it when it is dismissed. */
export const stuckKey = ({ id, block }: Session): string | undefined => block && `block:${id}@${block.transitionKey}@${block.detectedAt}`;

/** The same order of urgency as `sessionRowStatus` in the list. */
function stateOf(session: Session, block: Session["block"], activity: SessionActivity | undefined, asks: boolean, offline: boolean, worker: boolean, putAway: boolean): TileState {
  const { card, status } = session;
  if (offline) return "offline";
  if (asks) return "asks";
  if (block) return "stuck";
  if (status === "error") return "failed";
  if (status === "completed") return "done";
  if (status === "disconnected") return "offline";
  if (status === "pending") return "starting";
  if (card?.state === "failed") return "failed";
  if (activity?.activity === "thinking" || activity?.activity === "tool_use") return "working";
  // A worker hands its work to its manager; only an agent without one waits here for the person.
  if (card?.state === "waiting_review") return worker ? "handed" : putAway ? "idle" : "review";
  if (card?.state === "done") return "done";
  // By another agent or something outside: that a person is asked was looked at above.
  if (card?.state === "blocked") return "blocked";
  return card?.state === "working" && activity?.activity !== "idle" ? "working" : "idle";
}

/** `still`: they worked when their computers were last heard, and now the connection of every one of these is being checked. */
function count(agents: ReadonlyArray<{ state: TileState; computer: MapComputer }>) {
  return STATES.flatMap(state => { const own = agents.filter(agent => agent.state === state); return own.length ? [{ state, count: own.length, ...(state === "working" && own.every(agent => agent.computer.line) && { still: true }) }] : []; });
}

/** Everything the map shows, from what the page knows already. */
export function buildMapModel({ sessions, activity, inbox, projects, hidden, lastActive, computerOf, unfolded, seen, glance }: MapInput): MapModel {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const parentOf = (session: Session): Session | undefined => {
    const parent = session.parentSessionId && session.parentSessionId !== session.id ? byId.get(session.parentSessionId) : undefined;
    return parent && (!session.parentBridgeId || session.parentBridgeId === parent.bridgeId) ? parent : undefined;
  };
  const roots = new Set([...projects, ...hidden].flatMap(project => project.roots));
  const childrenOf = new Map<string, string[]>();
  for (const session of sessions) {
    const parent = roots.has(session.id) ? undefined : parentOf(session);
    if (parent) childrenOf.set(parent.id, [...childrenOf.get(parent.id) ?? [], session.id]);
  }
  const entries = new Map<string, InboxEntry[]>();
  for (const entry of inbox) entries.set(entry.session.id, [...entries.get(entry.session.id) ?? [], entry]);

  const waiting: MapModel["waiting"] = { question: [], review: [], stuck: [] };
  const states = new Map<string, TileState>(), ownNotes = new Map<string, MapNote[]>(), computers = new Map<string, MapComputer>();
  const agentOf = (id: string) => ({ state: states.get(id)!, computer: computers.get(id)! });
  const tiles = new Map<string, MapTile>(), place = new Map<string, string>(), projectOf = new Map<string, string>();

  const isPutAway = (session: Session): boolean => !!session.card?.reviewDismissed || seen.has(reviewKey(session) ?? "");
  function read(session: Session, counted = true): void {
    const { card } = session, block = seen.has(stuckKey(session) ?? "") ? undefined : session.block, computer = computerOf(session), away = computer.path === "offline", notes: MapNote[] = [];
    const note = (kind: NoteKind, key: string, text: string, entry?: InboxEntry) => notes.push({ key, kind, sessionId: session.id, name: agentName(session), session, computer, text: text.trim(), ...(entry && { entry }) });
    for (const entry of entries.get(session.id) ?? []) {
      if (isFinishedNotice(entry.notice) && !isWithParent(entry.notice) && seen.has(inboxItemKey(entry))) continue;
      const kind = isWithParent(entry.notice) ? "parent" : isFinishedNotice(entry.notice) ? "finished" : "question";
      const questions = entry.notice.prompt?.questions ?? [];
      note(kind, inboxItemKey(entry), questions.length === 1 ? questions[0].question : entry.notice.message || entry.notice.title, entry);
    }
    let asks = notes.some(item => item.kind === "question");
    // An agent can say on its card that it waits for a person, without having sent a question.
    if (!asks && !notes.some(item => item.kind === "parent") && session.status === "running" && card?.state === "blocked" && card.blockedOn?.kind === "human" && !isPutAway(session)) {
      note("question", reviewKey(session)!, card.blockedOn.text || card.headline); asks = true;
    }
    const state = stateOf(session, block, activity.get(session.id), asks, away, !!parentOf(session), isPutAway(session));
    if (block) note("stuck", `block:${session.id}@${block.transitionKey}`, `${capital(blockReasonLabel(block.reason))}${blockResetClock(block) ? ` until ${blockResetClock(block)}` : ""}`);
    else if (state === "review") note("review", reviewKey(session)!, card!.headline);
    states.set(session.id, state); ownNotes.set(session.id, notes); computers.set(session.id, computer);
    for (const kind of ["question", "review", "stuck"] as const) if (counted && notes.some(item => item.kind === kind)) waiting[kind].push(session.id);
  }
  /** Two agents of a hidden project can name each other as manager: each is taken once. */
  function under(id: string, met = new Set([id])): string[] { return (childrenOf.get(id) ?? []).flatMap(child => met.has(child) ? [] : (met.add(child), [child, ...under(child, met)])); }
  function make(id: string): MapTile {
    const session = byId.get(id)!, children = childrenOf.get(id) ?? [], below = under(id), open = children.length > 0 && unfolded.has(id), state = states.get(id)!;
    const notes = [id, ...(open ? [] : below)].flatMap(from => ownNotes.get(from)!);
    const progress = session.card?.progress && session.card.progress.total > 0 ? session.card.progress : undefined;
    const reset = state === "stuck" && session.block ? blockResetClock(session.block) : undefined;
    const doing = activity.get(id), ago = lastActive.get(id);
    return { session, project: projectOf.get(id) ?? session.projectName ?? "", name: agentName(session), state, computer: computers.get(id)!, children, below: count(below.map(agentOf)), unfolded: open, ...(progress && { progress }),
      stateText: reset ? `stuck until ${reset}` : state === "working" && progress && progress.total > 1 ? `working, ${progress.done} of ${progress.total}`
        : state === "idle" && session.card?.state === "waiting_review" ? "to review, dismissed"
        : state === "blocked" && reviewKey(session) && isPutAway(session) ? "asks you, dismissed"
        : state === "idle" && !doing ? "running" : (state === "idle" || state === "done") && ago ? `${WORDS[state]}, ${ago}` : WORDS[state], // Nothing is known of what it does, a plain shell for example.
      sentence: oneLine(session.card?.headline || (state === "blocked" ? session.card?.blockedOn?.text : undefined) || (state === "working" ? doing?.statusText ?? "" : "")),
      // News may not push away what waits: one is enough, the others are in the inbox.
      notes: NOTES.flatMap(kind => notes.filter(item => item.kind === kind).slice(0, kind === "finished" ? 1 : undefined)) };
  }
  function put(id: string): void {
    const tile = make(id);
    tiles.set(id, tile); place.set(id, id);
    if (tile.unfolded) tile.children.forEach(put); else for (const child of under(id)) place.set(child, id);
  }
  /** Everybody in a project, each read once. */
  function readAll({ name, roots }: { name: string; roots: string[] }) {
    const own = roots.filter(id => byId.has(id)), all = own.flatMap(id => [id, ...under(id)]);
    for (const id of all) { projectOf.set(id, name); read(byId.get(id)!); }
    return { own, all };
  }
  const shown: MapProject[] = projects.map(project => {
    const { own, all } = readAll(project);
    own.forEach(put);
    const digest = glance?.digests.get(project.name), here = new Set(all), board = digest && boardOf(digest, glance!, id => here.has(id) ? place.get(id) : undefined), talk = digest && talkOf(digest, glance!);
    return { name: project.name, color: project.color, roots: own, counts: count(all.map(agentOf)), boards: project.boards, ...(board && { board }), ...(talk && { talk }) };
  });
  const away = hidden.map(project => ({ name: project.name, sessions: readAll(project).all })), news = [...ownNotes.values()].some(notes => notes.some(note => note.kind === "finished"));
  function tileOf(id: string): MapTile | undefined {
    if (tiles.has(id) || !byId.has(id)) return tiles.get(id);
    for (const one of [id, ...under(id)]) if (!states.has(one)) read(byId.get(one)!, false);
    return make(id);
  }
  return { projects: shown, hidden: away, news, tiles, seenAt: id => place.get(id), tileOf, waiting };
}
