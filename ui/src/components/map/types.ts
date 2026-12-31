import type { MenuEntry } from "../SessionMenus";
import type { ReactNode } from "react";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session } from "@/types";
import type { ProjectDigest } from "../../../../bridge/src/project-digest-protocol";
import type { InboxEntry } from "../SessionInbox";
import type { HiddenProject, HiddenWaiting } from "./hidden";

/** What an agent does, most urgent first. `review` waits for the person, `blocked` for something else, `handed` lies with its manager. Never shown by colour alone: always a mark and a word. */
export type TileState = "asks" | "stuck" | "failed" | "review" | "blocked" | "working" | "handed" | "starting" | "idle" | "done" | "offline";
/**
 * `question` waits for the person, `parent` is first with the manager and is not counted, `review` and `stuck` are counted,
 * `finished` is news: quiet, not counted, gone once it was seen.
 */
export type NoteKind = "question" | "review" | "stuck" | "parent" | "finished";

export interface MapNote {
  key: string;
  kind: NoteKind;
  /** The agent it comes from. On a folded manager that is one of its workers. */
  sessionId: string;
  name: string;
  session: Session;
  computer: MapComputer;
  /** Untrusted text of an agent, in full. A place that cuts it gives all of it as tooltip and as name. */
  text: string;
  /** Set when it can be answered or dismissed here, with `InboxItemBody`. */
  entry?: InboxEntry;
}

export interface MapComputer { id: string; name: string; path: "local" | "direct" | "relay" | "offline"; /** Milliseconds, for a computer that is away. */ lastSeen?: number; /** Its line is not sure at the moment. Not set for one that is offline. */ line?: "checking" | "reconnecting" }

export interface MapTile {
  session: Session;
  /** The project it stands in, as the list says it. `session.projectName` can be older, or another one than its manager's. */
  project: string;
  name: string;
  state: TileState;
  /** "working, 3 of 4", "stuck until 14:20", "idle, 15 min ago". */
  stateText: string;
  /** One line of what it does now. Untrusted text. */
  sentence: string;
  progress?: { done: number; total: number };
  computer: MapComputer;
  /** Its workers, in the order of the list. */
  children: string[];
  /** All workers below it, at every depth, by state. */
  below: Array<{ state: TileState; count: number; still?: boolean }>;
  unfolded: boolean;
  /** Its own, and those of everybody who is folded away below it, most urgent first. */
  notes: MapNote[];
}

export interface MapProject {
  /** "" for agents without a project. */
  name: string;
  /** 0 to 7. */
  color: number;
  /** Agents without a manager in this project. */
  roots: string[];
  counts: Array<{ state: TileState; count: number; still?: boolean }>;
  /** Home computers that hold a board of this name. */
  boards: number;
  /** Only while something happens there, and switched on in the menu. */
  board?: MapBoard;
  talk?: MapTalk;
}
/** A glance at a project's board. All texts are untrusted. */
export interface MapBoard {
  /** Whose it is, when two computers have a project of this name. */
  projectId?: string;
  count: number;
  /** `agents` are the tiles that stand for those who work on it. */
  columns: Array<{ id: string; label: string; count: number; tickets: Array<{ id: string; title: string; at: string; agents: string[] }> }>;
  /** Columns that are not shown. */
  more?: number;
}
export interface MapTalk {
  projectId?: string;
  threadId: string; channelId: string; title: string;
  /** The last two, the newer one below. */
  posts: Array<{ id: string; name: string; text: string; at: string }>;
  /** Somebody answered where the person wrote, and it was not read on this device. */
  answered?: { threadId: string; postId: string };
}

export interface MapModel {
  projects: MapProject[];
  /** Only agents that have a place on the map now; those folded away are missing. */
  tiles: ReadonlyMap<string, MapTile>;
  /** The tile that stands for an agent: itself, or the manager it is folded into. */
  seenAt: (sessionId: string) => string | undefined;
  /** Any agent as a tile, also one that is folded away or in a hidden project: for the bar over its terminal. */
  tileOf: (sessionId: string) => MapTile | undefined;
  /** Projects without a place on the map, with everybody in them. */
  hidden: HiddenProject[];
  /** There is finished work nobody has seen, also in a hidden project. */
  news: boolean;
  /** What waits for the person, each agent once for each kind, also in hidden projects. The page title shows the sum. */
  waiting: Record<"question" | "review" | "stuck", string[]>;
}

export interface Box { x: number; y: number; w: number; h: number }
export type MapDigest = ProjectDigest & { /** Which project of this name: another computer can have one too. */ projectId?: string };
/** What the computers said about boards and discussions, by the name of the project. */
export interface MapGlance { digests: ReadonlyMap<string, MapDigest>; /** The two switches of the menu. */ boards: boolean; talks: boolean; now: number; /** Answers that were read, by post. */ read: ReadonlySet<string> }
export interface MapLayout { areas: ReadonlyMap<string, Box>; tiles: ReadonlyMap<string, Box>; /** By project. */ boards: ReadonlyMap<string, Box>; talks: ReadonlyMap<string, Box>; width: number; height: number }
/** Position of the surface in the window. A point of the map is at `x * zoom + camera.x`. */
export interface Camera { x: number; y: number; zoom: number }
/** From 72 % all, from 54.5 % larger letters, from 37 % name, state and sentence, below that name and state. */
export type Detail = "all" | "large" | "short" | "name";

/** What the parts can do. They call these and nothing else, so that they work with invented data too. */
export interface MapActions {
  openAgent: (sessionId: string) => void;
  openPreview: (sessionId: string) => void;
  openReview: (sessionId: string) => void;
  /** Today's "..." menu of an agent, at a place in the window. */
  openAgentMenu: (session: Session, x: number, y: number, /** Lines above the entries. */ details?: readonly string[], /** Entries before all others. */ first?: readonly MenuEntry[]) => void;
  toggleWorkers: (sessionId: string) => void;
  newAgent: (project: string, parent?: Session) => void;
  openBoard: (project: string, projectId?: string) => void;
  openTicket: (project: string, ticketId: string, projectId?: string) => void;
  /** The whole discussion, or one thread. */
  openTalk: (project: string, thread?: { channelId?: string; threadId: string }, projectId?: string) => void;
  /** Today's "…" menu of a project: settings, its place, hide. */
  openProjectMenu: (project: string, opener: HTMLButtonElement) => void;
  /** Puts away what an agent says on its card, or that it is stuck: the notes go, the agents stay. */
  dismissNotes: (notes: readonly MapNote[]) => void;
  /** Hidden ones are there again. */
  showProjects: (names: readonly string[]) => void;
  openComputers: () => void;
  openInbox: () => void;
}

/* What each part gets. The parts are pure: no hooks of the page, no commands. */
export interface TileProps { tile: MapTile; detail: Detail; /** The arrow keys stand on it; Enter opens it. */ marked: boolean; actions: MapActions; onOpenNote: (note: MapNote, opener: HTMLElement) => void }
export interface NoteProps { note: MapNote; /** The tile belongs to another agent: say whose note it is. */ foreign: boolean; onOpen: (note: MapNote, opener: HTMLElement) => void; onDismiss?: MapActions["dismissNotes"] }
export interface ProjectHeadProps { project: MapProject; detail: Detail; actions: MapActions }
export interface PhoneListProps { model: MapModel; actions: MapActions; onOpenNote: (note: MapNote, opener: HTMLElement) => void; /** Computers whose agents are not known. */ about?: ReactNode; /** Why the list is empty. */ empty?: ReactNode; /** Shows the hidden projects in which somebody waits. */ onShowHidden: () => void }
export interface BarsProps { waiting: MapModel["waiting"]; /** There is finished work nobody has seen. */ news: boolean; online: number; computers: number; actions: MapActions; onNext: (kind: keyof MapModel["waiting"]) => void; /** Those of `waiting` who are in hidden projects. */ hidden: HiddenWaiting; onShowHidden: () => void; onFit: () => void; onZoom: (factor: number) => void; onSearch: () => void; onMenu: () => void; /** Whether every manager is folded. Missing when nobody has workers. */ workers?: "folded" | "shown"; onWorkers?: () => void }

/** What the model is made of: all of it is on the page today. */
export interface MapInput {
  sessions: readonly Session[];
  activity: ReadonlyMap<string, SessionActivity>;
  /** Everything open, also what is first with a manager. */
  inbox: readonly InboxEntry[];
  /** Visible projects in the order of the list. */
  projects: ReadonlyArray<{ name: string; roots: string[]; boards: number; color: number }>;
  hidden: ReadonlyArray<{ name: string; roots: string[] }>;
  /** "15 min ago", for those who did nothing for some time. */
  lastActive: ReadonlyMap<string, string>;
  computerOf: (session: Session) => MapComputer;
  unfolded: ReadonlySet<string>;
  /** Finished news the person has seen, by `inboxItemKey`, and reviews put away on this device, by `reviewKey`. */
  seen: ReadonlySet<string>;
  glance?: MapGlance;
}
