import { NOT_KNOWN, NOT_SENT } from "@/lib/command-failure";

export type WriteKind = "ticket" | "comment" | "stage" | "other";
/** Where the text of a change stands: in the form of the board or in the open ticket. */
type About = "board" | "ticket" | undefined;
export type WriteNoticeState =
  | { kind: "saved" | "unknown" | "earlier" }
  | { kind: "saving" | "checking" | "unsent"; about?: About }
  | { kind: "missing" | "unchecked"; about?: About; check: boolean }
  | { kind: "changed"; to: string }
  | { kind: "title"; now: string; wanted: string; known: boolean };
/** The field a new text stands in. */
export type WriteField = { text: () => string; clear: () => void };

/** What can be checked: a new ticket and a comment by their ID, a stage by its value. Everything else only says that it is not known. */
export function writeKind(payload: Record<string, unknown>): WriteKind {
  if (payload.action === "create_ticket") return "ticket";
  if (payload.action === "add_ticket_comment") return "comment";
  return payload.action === "update_ticket" && Object.keys(payload).sort().join() === "action,stage,ticketId" ? "stage" : "other";
}
export function newIdOf(payload: Record<string, unknown>): string | undefined {
  const kind = writeKind(payload);
  return kind === "ticket" ? String(payload.ticketId) : kind === "comment" ? String(payload.commentId) : undefined;
}
export function sentText(payload: Record<string, unknown>): string { return String((writeKind(payload) === "comment" ? payload.text : payload.title) ?? ""); }
export function textOf(payload: Record<string, unknown>, kind: WriteKind): About {
  return kind === "comment" || (kind === "ticket" && payload.parentTicketId) ? "ticket" : kind === "ticket" ? "board" : undefined;
}

type Props = { notice: WriteNoticeState; computer: string; ready: boolean; again: () => void; dismiss: () => void; leaving: { stay: () => void; leave: () => void } | null };
export function WriteNotice({ notice, computer, ready, again, dismiss, leaving }: Props) {
  if (leaving) return <p role="alert" className="ticket-board-notice">{notice.kind === "saving" || notice.kind === "checking" ? "Not known yet whether it is saved." : "Not saved so far."} Leave anyway?
    {" "}<button type="button" className="btn-ghost" onClick={leaving.stay}>Stay</button> <button type="button" className="btn-ghost" onClick={leaving.leave}>Leave</button></p>;
  const keeps = "about" in notice && notice.about ? " Your text is still here." : "";
  const text = {
    saving: `Saving on ${computer}…`,
    checking: `No answer from ${computer}. Checking whether it was saved…`,
    saved: "Saved.",
    unsent: NOT_SENT + keeps,
    missing: "Not saved so far." + keeps,
    unchecked: "Could not check whether it was saved." + keeps,
    unknown: NOT_KNOWN,
    earlier: "Your earlier text was saved. This one is not sent yet.",
    changed: notice.kind === "changed" ? `Somebody else has moved this ticket to ${notice.to}.` : "",
    title: notice.kind !== "title" ? "" : notice.known ? `The ticket is there with the title “${notice.now}”, not “${notice.wanted}”. Open it to change the title.`
      : `The ticket is there. Not known whether its title is “${notice.wanted}” or still “${notice.now}”. Open it to look.`,
  }[notice.kind];
  if (notice.kind === "saving" || notice.kind === "checking") return <p role="status" className="ticket-board-notice">{text}</p>;
  const retry = notice.kind === "unsent" || notice.kind === "missing" || notice.kind === "unchecked";
  return <p role={notice.kind === "saved" ? "status" : "alert"} className="ticket-board-notice">{text}
    {retry && <> <button type="button" className="btn-ghost" disabled={!ready} title={ready ? undefined : `Waiting for ${computer}`} onClick={again}>
      {"check" in notice && notice.check ? "Check again" : "Try again"}</button></>}
    {" "}<button type="button" className="btn-ghost" onClick={dismiss}>OK</button></p>;
}
