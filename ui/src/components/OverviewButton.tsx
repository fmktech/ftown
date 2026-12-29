import { overviewWords, type OverviewOffer } from "@/lib/overview-away";

/** Opens the closed Overview, from the terminal's header. First of its buttons, so that none moves when a number or a word comes and goes. */
export function OverviewButton({ offer }: { offer: OverviewOffer }) {
  const { said, count, blocked, onOpen } = offer;
  return <div className="flex min-w-0 items-center gap-2">
    <span role="status" className="overview-said" data-warn={said?.warn || undefined} title={said?.message}>{said?.message}</span>
    <button type="button" className="btn-ghost overview-open" aria-label={overviewWords(offer)} title="Open Overview" onClick={onOpen}>Overview
      {count > 0 && <b aria-hidden="true">{count > 99 ? "99+" : count}</b>}{blocked && <i aria-hidden="true">!</i>}</button>
  </div>;
}
