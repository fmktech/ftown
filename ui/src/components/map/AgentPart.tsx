import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { usePullRequestStatus } from "../PullRequestStatusProvider";
import type { AgentPart as Part } from "@/hooks/dashboard/useMapView";
import { Icon, Mark } from "./icons";
import { AgentSign, isBad, pullRequestWords } from "./pieces";
import type { MapTile } from "./types";
import "./agent-part.css";

/** What the map knows of an agent, for the lines of the Overview: the same mark, words and signs as on its tile. They stand in a button, so none is a button itself. */
export function AgentPart({ tile, part }: { tile: MapTile; part: Part }) {
  if (part === "sign") return <span className="m2-agent-sign"><AgentSign session={tile.session} /></span>;
  if (part === "pr") return <PullRequest tile={tile} />;
  if (part === "mark") return <span className={`m2-agent-mark${isBad(tile.state) ? " m2-agent-bad" : ""}`}><Mark state={tile.state} still={!!tile.computer.line} /></span>;
  // Why it is stuck stands on its note; here there is none.
  const why = tile.state === "stuck" && tile.notes.find(note => note.kind === "stuck" && note.sessionId === tile.session.id)?.text;
  return <b className={`m2-agent-words${isBad(tile.state) ? " m2-agent-bad" : ""}`} data-asks={tile.state === "asks" || undefined}>{why ? `stuck: ${why}` : tile.stateText}</b>;
}
function PullRequest({ tile: { session } }: { tile: MapTile }) {
  const pr = parsePullRequestUrl(session.pullRequestUrl), status = usePullRequestStatus(pr?.url ?? "");
  // One that has to come: the agent may not end without it.
  if (!pr) return session.requireGreenPr ? <span className="m2-agent-pr" role="img" aria-label="No pull request yet" title="No pull request yet"><Icon name="pr" small /><Icon name="clock" small /></span> : null;
  const { state, icon, name } = pullRequestWords(pr.number, status);
  return <span className={`m2-agent-pr m2-agent-pr-${state}`} role="img" aria-label={name} title={name}><Icon name="pr" small />{pr.number}{icon && <Icon name={icon} small />}</span>;
}
