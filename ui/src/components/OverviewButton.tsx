import { overviewWords, type OverviewOffer } from "@/lib/overview-away";

/** Opens the closed Overview, from the terminal's header. First of its buttons, so that none moves when a number or a word comes and goes. */
export function OverviewButton({ offer }: { offer: OverviewOffer }) {
  const { said, count, blocked, onOpen } = offer;
  return <div className="relative flex shrink-0">
    <span role="status" className="overview-said" data-warn={said?.warn || undefined}>{said && <span>{said.message}</span>}</span>
    <button type="button" className="btn-ghost overview-open" aria-label={overviewWords(offer)} title="Open Overview" onClick={onOpen}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 4h18v16H3zM13 4v16M16.5 9h1M16.5 13h1" /></svg>
      <span className="overview-word">Overview</span><span aria-hidden="true" className="overview-marks">{count > 0 && <b>{count > 99 ? "99+" : count}</b>}{blocked && <i>!</i>}</span></button>
  </div>;
}
