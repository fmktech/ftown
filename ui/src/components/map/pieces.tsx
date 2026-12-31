import { parsePullRequestUrl } from "@/lib/pull-request-url";
import type { Session } from "@/types";
import { HarnessGlyph, harnessLabel } from "../HarnessIcon";
import { usePullRequestStatus } from "../PullRequestStatusProvider";
import { Icon, Mark, type IconName } from "./icons";
import type { MapActions, MapComputer, MapTile, TileState } from "./types";

/* What a tile of the map and a row of the phone list have in common. */

/** Deep, and quick where nothing changed: the model is built anew with every news, the page's own objects mostly stay. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const one = a as Record<string, unknown>, two = b as Record<string, unknown>;
  // Both change all the time while an agent works, and neither is shown.
  const keys = (of: object) => Object.keys(of).filter(key => key !== "usage" && key !== "updatedAt");
  const left = keys(one);
  return left.length === keys(two).length && left.every(key => key in two && same(one[key], two[key]));
}

const WORDS: Record<TileState, [one: string, many: string]> = {
  asks: ["asks you", "ask you"], stuck: ["stuck", "stuck"], failed: ["failed", "failed"], review: ["to review", "to review"], blocked: ["blocked", "blocked"], working: ["working", "working"], handed: ["with its manager", "with their manager"],
  starting: ["starting", "starting"], idle: ["idle", "idle"], done: ["done", "done"], offline: ["offline", "offline"],
};
export const stateWord = (state: TileState, count: number) => WORDS[state][count === 1 ? 0 : 1];
export const isBad = (state: TileState) => state === "stuck" || state === "failed";
export const workersOf = (count: number) => `${count} ${count === 1 ? "worker" : "workers"}`;

export const programOf = ({ shellType, model }: Session) => `${harnessLabel(shellType)}${model && shellType !== "shell" ? `, ${model}` : ""}`;
/** The symbol of the agent program. */
export function AgentSign({ session }: { session: Session }) {
  const name = programOf(session);
  return <span className="m2-sign" role="img" aria-label={name} title={name}><HarnessGlyph harness={session.shellType} /></span>;
}

export function StateLine({ tile }: { tile: MapTile }) {
  // "working" and ", 3 of 5" apart: from far away one of the two is enough, or only the mark.
  const text = tile.stateText, [word, extra, rest = ""] = tile.state === "handed" ? ["with ", "its ", "manager"] : [text.split(/, | until /)[0], /(, | until ).*/.exec(text)?.[0] ?? ""];
  return <span className={`m2-state${isBad(tile.state) ? " m2-bad" : ""}${tile.state === "stuck" && extra ? " m2-timed" : ""}`} title={text}><Mark state={tile.state} still={!!tile.computer.line} /><b><i>{word}</i><em>{extra}</em>{rest}</b></span>;
}

/** For its menu: when it was made, and the first text it was given. */
export function aboutAgent({ createdAt, prompt }: Session): string[] {
  const made = Date.parse(createdAt), text = prompt?.replace(/\s+/g, " ").trim() ?? "";
  return [...(Number.isNaN(made) ? [] : [`Made ${new Date(made).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`]), ...(text ? [`First text: ${text.length > 160 ? `${text.slice(0, 160).trimEnd()}…` : text}`] : [])];
}

/** The account it runs with, when that is not the usual one. */
export const accountOf = ({ account }: Session) => account && account !== "default" ? account : undefined;
export function AccountSign({ session }: { session: Session }) {
  const account = accountOf(session);
  return account ? <span className="m2-account" role="img" aria-label={`Account: ${account}`} title={`Account: ${account}`}><Icon name="key" small /><span>{account}</span></span> : null;
}

/** What the workers do who are folded away. */
export function Summary({ below }: { below: MapTile["below"] }) {
  return <span className={`m2-sum${below.length > 3 ? " m2-sum-many" : ""}`}>{below.map(({ state, count, still }) => <span key={state} className={isBad(state) ? "m2-bad" : undefined} title={`${count} ${stateWord(state, count)}`}><Mark state={state} still={still} /><b>{count}</b> <em>{state === "handed" ? "with manager" : stateWord(state, count)}</em></span>)}</span>;
}

const PATHS: Record<MapComputer["path"], [icon: IconName, text: string]> = { local: ["computer", "connected"], direct: ["direct", "connected directly"], relay: ["relay", "connected through the relay"], offline: ["off", "offline"] };
const LINES = { checking: "checking connection", reconnecting: "reconnecting" } as const;
const signOf = ({ line, path }: MapComputer): IconName => line ? "test" : PATHS[path][0];
/** Its name, how it is reached and, when it is away, since when. */
export function computerText({ name, path, line, lastSeen: at }: MapComputer): string {
  return `${name}: ${line ? LINES[line] : PATHS[path][1]}${path === "offline" && at !== undefined ? `, last seen ${lastSeen(at)}` : ""}`;
}
/** On a row of the phone: the whole name, and no button of its own. */
export function ComputerName({ computer }: { computer: MapComputer }) {
  return <span className={`m2-row-computer${computer.path === "offline" ? " m2-bad" : ""}`}><Icon name={signOf(computer)} small /><span>{computer.name}{computer.line && `, ${LINES[computer.line]}`}</span></span>;
}
export function ComputerSign({ computer, actions }: { computer: MapComputer; actions: MapActions }) {
  const text = computerText(computer);
  return <button type="button" className={`m2-computer${computer.path === "offline" ? " m2-bad" : ""}`} aria-label={`Computer ${text}`} title={text} onClick={actions.openComputers}><Icon name={signOf(computer)} /><span>{computer.name}</span></button>;
}
function lastSeen(at: number): string {
  const day = new Date(at), today = new Date().toDateString() === day.toDateString();
  return day.toLocaleString(undefined, today ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

const CHECKS = { in_progress: ["clock", "checks are running"], passed: ["check", "checks passed"], failed: ["close", "a check failed"], merged: ["check", "merged"], closed: ["close", "closed"], cancelled: ["clock", "a check was cancelled"] } as const;
export function pullRequestWords(number: number, status: ReturnType<typeof usePullRequestStatus>) {
  const state = status?.checks ?? status?.state, [icon, text] = state && state !== "unknown" ? CHECKS[state] : [];
  return { state: state ?? "unknown", icon, name: `Pull request ${number}${text ? `, ${status!.stale ? "last known: " : ""}${text}` : ""}` };
}
export function PullRequestSign({ session, actions }: { session: Session; actions: MapActions }) {
  const pr = parsePullRequestUrl(session.pullRequestUrl), status = usePullRequestStatus(pr?.url ?? "");
  if (!pr) return null;
  const { state, icon, name } = pullRequestWords(pr.number, status);
  return <button type="button" className={`m2-pr m2-pr-${state}`} aria-label={name} title={name} onClick={() => actions.openReview(session.id)}><Icon name="pr" small />{pr.number}{icon && <Icon name={icon} small />}</button>;
}

/** Shows or folds the workers of a manager. */
export function FoldButton({ tile, actions }: { tile: MapTile; actions: MapActions }) {
  const count = tile.children.length;
  if (!count) return null;
  const name = `${tile.unfolded ? "Fold" : "Show"} the ${workersOf(count)} of ${tile.name}`;
  return <button type="button" className="m2-fold" aria-expanded={tile.unfolded} aria-label={name} title={`${tile.unfolded ? "Fold" : "Show"} ${workersOf(count)} (W)`} onClick={() => actions.toggleWorkers(tile.session.id)}><Icon name={tile.unfolded ? "fold" : "team"} /><b>{count}</b></button>;
}

export function ProjectPicture({ name }: { name: string }) {
  return <span className="m2-picture" aria-hidden="true">{name ? [...name][0].toUpperCase() : "·"}</span>;
}
