import type { TileState } from "./types";

/** Drawn on 24 by 24, as lines. */
const PATHS = {
  archive: "M3 5h18v4H3zM5 9v10h14V9M10 13h4",
  at: "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7ZM15.5 8.5v5a2.300 2.300 0 0 0 4.5 0V12a8 8 0 1 0-3 6.200",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15L6 16ZM10 21h4",
  board: "M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v6h-4z",
  bug: "M12 4v16",
  chat: "M4 5h16v11h-8l-4 4v-4H4z",
  check: "M4 12.5 9.5 18 20 6",
  clock: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM12 8v4.5l3 2",
  close: "M6 6l12 12M18 6 6 18",
  computer: "M3 5h18v11H3zM9 20h6M12 16v4",
  copy: "M8 8h12v12H8zM16 8V4H4v12h4",
  direct: "M3 8h6v8H3zM15 8h6v8h-6zM9 12h6",
  doc: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  down: "M5 9l7 7 7-7",
  edit: "M4 20l1-4.5L16.5 4 20 7.5 8.5 19 4 20ZM14 6.5l3.5 3.5",
  find: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM15.5 15.5 20 20",
  fit: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  fold: "M8 5h8v5H8zM12 20v-6M9 17l3-3 3 3",
  folder: "M3 6h6l2 2h10v11H3z",
  gear: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM9 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
  globe: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM3.5 12h17M12 3.5c-5 5-5 12 0 17M12 3.5c5 5 5 12 0 17",
  hand: "M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4",
  home: "M4 11l8-7 8 7v9H4zM10 20v-6h4v6",
  image: "M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 5M15.5 9h.01",
  inbox: "M4 13 6.5 5h11L20 13v6H4v-6Zm0 0h4.5l1 2.5h5l1-2.5H20",
  key: "M8 11a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM11 12.5 20 4M16.5 7.5l3 3",
  keyboard: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M8 14h8",
  left: "M15 5l-7 7 7 7",
  link: "M10 14l4-4M8 11l-2.5 2.5a3.5 3.5 0 0 0 5 5L13 16M16 13l2.5-2.5a3.5 3.5 0 0 0-5-5L11 8",
  map: "M9 4 3 6.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5L9 4Zm0 0v13.5M15 6.5V20",
  menu: "M4 7h16M4 12h16M4 17h16",
  minus: "M5 12h14",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  move: "M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3",
  next: "M5 5l8 7-8 7M18 5v14",
  noglobe: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM3.5 12h17M4 4l16 16",
  off: "M2.5 8h5v8h-5zM16.5 8h5v8h-5zM10 10l4 4M14 10l-4 4",
  phone: "M7 3h10v18H7zM11 18h2",
  play: "M8 5l11 7-11 7z",
  plus: "M12 5v14M5 12h14",
  pr: "M6 8.5v7M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM6 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM18 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM18 15.5V10a4 4 0 0 0-4-4h-2.5M14 3.5 11.5 6 14 8.5",
  preview: "M3 5h18v14H3zM3 9.5h18M6 7.2h.01M8.6 7.2h.01",
  qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2M20 14v6h-6v-2M18 18h.01",
  relay: "M7 18a4 4 0 0 1-.5-8 6 6 0 0 1 11.3 1.200A3.5 3.5 0 0 1 17.5 18z",
  revive: "M4 12a8 8 0 1 0 2.5-5.800M4 4v5h5",
  right: "M9 5l7 7-7 7",
  route: "M5 4v6a4 4 0 0 0 4 4h10M15 10l4 4-4 4M5 14v6",
  send: "M20 6v6a2 2 0 0 1-2 2H5M9 10l-4 4 4 4",
  shield: "M12 3l7 3v5.5c0 4.5-3 7.5-7 9.5-4-2-7-5-7-9.5V6l7-3Z",
  skills: "M12 4l2.200 5.300L20 10l-4.300 3.800L17 20l-5-3.200L7 20l1.300-6.200L4 10l5.800-.7L12 4Z",
  split: "M3 5h18v14H3zM12 5v14",
  stop: "M6 6h12v12H6z",
  team: "M12 4v5M5.5 15v-3.5h13V15M9 4h6v4H9zM3 15h5v5H3zM16 15h5v5h-5z",
  terminal: "M4 6l6 6-6 6M12 18h8",
  test: "M3 12h4l3-7 4 14 3-7h4",
  ticket: "M4 6h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4zM14 6v12",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  up: "M5 15l7-7 7 7",
  update: "M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14",
  user: "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM4.5 20c1-4 4-5.5 7.5-5.5s6.5 1.5 7.5 5.5",
  vars: "M8 4C5.5 4 6.5 11 4 12c2.5 1 1.5 8 4 8M16 4c2.5 0 1.5 7 4 8-2.5 1-1.5 8-4 8",
} as const;
export type IconName = keyof typeof PATHS;

/** Never alone in a button: the button carries the name. */
export function Icon({ name, small }: { name: IconName; small?: boolean }) {
  return <svg className={`m2-icon${small ? " m2-small" : ""}`} viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}

/** One shape for each state, so that nothing is told by colour alone. */
const MARKS: Record<TileState, React.ReactNode> = {
  asks: <path d="M12 2 22 12 12 22 2 12Z" fill="currentColor" />,
  stuck: <path d="M5 5 19 19M19 5 5 19" stroke="currentColor" strokeWidth="5" />,
  failed: <path d="M12 2 23 21H1Z" fill="currentColor" />,
  review: <path d="M12 2 22 12 12 22 2 12Z" fill="none" stroke="currentColor" strokeWidth="4" />,
  blocked: <path d="M7 4V20M17 4V20" stroke="currentColor" strokeWidth="5" />,
  working: <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="4" strokeDasharray="34 17" />,
  handed: <path d="M12 21V5M5 12l7-7 7 7" fill="none" stroke="currentColor" strokeWidth="4" />,
  starting: <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="3" />,
  idle: <circle cx="12" cy="12" r="4" fill="currentColor" />,
  done: <path d="M3 12 10 19 22 5" fill="none" stroke="currentColor" strokeWidth="5" />,
  offline: <path d="M3 12H21" stroke="currentColor" strokeWidth="5" />,
};
/**
 * The rings of the agents that work, all turned by one clock, a turn in eight steps. An animation in CSS, also one in steps, has
 * the browser put the whole map together again for every picture of the screen: 80 % of a core with 60 agents, against 13 % so.
 */
const watched = new Set<Element>(), rings = new Set<SVGSVGElement>(), STEPS = 8, STEP = 225;
let clock = 0;
function turn() {
  if (document.hidden) return;
  const angle = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "" : `rotate(${Math.floor(performance.now() / STEP) % STEPS * 360 / STEPS}deg)`;
  for (const ring of rings) if (ring.style.transform !== angle) ring.style.transform = angle;
}
function seen(ring: SVGSVGElement, yes: boolean) {
  if (yes) rings.add(ring); else rings.delete(ring);
  if (rings.size) clock ||= window.setInterval(turn, STEP); else { window.clearInterval(clock); clock = 0; }
}
/** Only rings in sight turn. Behind a terminal or outside the window none is, and the clock stops. */
let sight: IntersectionObserver | undefined;
function turning(ring: SVGSVGElement | null) {
  if (!ring || typeof IntersectionObserver === "undefined") return;
  sight ??= new IntersectionObserver(news => { for (const { target, isIntersecting } of news) if (watched.has(target)) seen(target as SVGSVGElement, isIntersecting); });
  watched.add(ring); sight.observe(ring);
  // A report that is on its way still comes after this.
  return () => { watched.delete(ring); sight?.unobserve(ring); seen(ring, false); ring.style.transform = ""; };
}
/** The one for "working" turns. `still`: whether it works is not sure at the moment. */
export function Mark({ state, still }: { state: TileState; still?: boolean }) {
  return <svg ref={state === "working" && !still ? turning : undefined} className={`m2-mark m2-mark-${state}`} viewBox="0 0 24 24" aria-hidden="true">{MARKS[state]}</svg>;
}
