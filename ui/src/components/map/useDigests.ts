import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import { createDigests, readKept, type Home, type Kept } from "./digests";
import type { MapDigest, MapGlance } from "./types";

export const TURN_MS = 60_000;
/** So long a project has to be in view before anything is asked about it. */
const LOOKED_MS = 1_000;
const NONE: ReadonlySet<string> = new Set();
const typing = () => !!document.activeElement?.matches("input, textarea, select, [contenteditable=true]");

type Known = Pick<DashboardController, "boards" | "updateIds" | "connections" | "rpc" | "transport" | "postsRead">;
/** Boards and discussions for the map: what was known last at once, and news every minute while somebody looks at it. */
export function useDigests({ boards, updateIds, connections, rpc, transport, postsRead }: Known, store: string, /** Nothing covers the map. */ seen: boolean, page: RefObject<HTMLElement | null>) {
  const [on, setOn] = usePersistentState(`${store}:glance`, { boards: true, talks: true });
  const [read, setRead] = usePersistentState<Set<string>>(`${store}:answers-read`, NONE as Set<string>, stringSetCodec);
  const [kept, setKept] = useState<ReadonlyMap<string, Kept>>(() => readKept(localStorage.getItem(`${store}:digests`))), [now, setNow] = useState(() => Date.now());
  const projects = boards?.projects ?? [], names = JSON.stringify(projects.map(project => project.name));
  /** Since when each project is in view. */
  const inView = useRef(new Map<string, number>());

  useEffect(() => {
    if (!seen || !page.current || typeof IntersectionObserver === "undefined") return;
    const since = inView.current, root = page.current, met = new Set<Element>();
    const observer = new IntersectionObserver(entries => { for (const { target, isIntersecting } of entries) {
      const name = (target as HTMLElement).dataset.area!;
      if (!isIntersecting) since.delete(name); else if (!since.has(name)) since.set(name, Date.now());
    } });
    const look = () => { for (const area of root.querySelectorAll("[data-area]")) if (!met.has(area)) { met.add(area); observer.observe(area); } };
    look();
    // Projects come later than the page, and go.
    const news = new MutationObserver(look);
    news.observe(root, { childList: true, subtree: true });
    return () => { observer.disconnect(); news.disconnect(); since.clear(); };
  }, [seen, page]);

  const latest = useRef({ projects, updateIds, connections, rpc, transport, may: false });
  latest.current = { projects, updateIds, connections, rpc, transport, may: seen && (on.boards || on.talks) };
  const digests = useMemo(() => createDigests({
    ask: (bridgeId, asked) => latest.current.rpc.sendCommand({ type: "get_project_digests", requestId: crypto.randomUUID(), payload: { bridgeId, projects: asked } }),
    quiet: async signal => typing() ? "busy" : await latest.current.transport?.quiet?.(signal) ?? (latest.current.transport?.isOpening?.() ? "busy" : "quiet"),
    homes: () => {
      const { projects, updateIds, connections, may } = latest.current, homes = new Map<string, Home & { projects: string[] }>();
      if (!may || document.hidden || typing()) return [];
      for (const { id, name, bridgeId } of projects) {
        if (!updateIds.includes(bridgeId) || !(Date.now() - (inView.current.get(name) ?? Infinity) >= LOOKED_MS)) continue;
        if (!homes.has(bridgeId)) homes.set(bridgeId, { bridgeId, connection: connections.get(bridgeId) ?? 0, projects: [] });
        homes.get(bridgeId)!.projects.push(id);
      }
      return [...homes.values()];
    },
    changed: next => { setKept(next); setNow(Date.now()); },
  }, readKept(localStorage.getItem(`${store}:digests`))), [store]);

  const wanted = seen && (on.boards || on.talks);
  useEffect(() => {
    if (!wanted) return;
    const left = new AbortController();
    const turn = () => { setNow(Date.now()); void digests.turn(left.signal); };
    // Soon after the map has come, also from a board on which the person may have changed something.
    const soon = window.setTimeout(turn, LOOKED_MS + 500), timer = window.setInterval(turn, TURN_MS), shown = () => { if (!document.hidden) turn(); };
    document.addEventListener("visibilitychange", shown);
    return () => { left.abort(); window.clearTimeout(soon); window.clearInterval(timer); document.removeEventListener("visibilitychange", shown); };
  }, [wanted, digests]);

  // Kept for the next start, without projects that are gone.
  useEffect(() => {
    const ids = new Set(projects.map(project => project.id));
    if (!ids.size) return;
    try { localStorage.setItem(`${store}:digests`, JSON.stringify(Object.fromEntries([...kept].filter(([id]) => ids.has(id))))); } catch { /* Then they are asked for anew. */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kept, names, store]);
  // An answer was read when a board has shown it. Those nobody tells of any more are forgotten.
  useEffect(() => {
    const answers = [...kept.values()].flatMap(({ digest }) => digest.answered ?? []);
    if (!answers.length) return;
    setRead(before => {
      const next = new Set(answers.filter(({ threadId, postId, createdAt }) => before.has(postId) || (postsRead.get(threadId) ?? "") >= createdAt).map(({ postId }) => postId));
      return next.size === before.size && [...next].every(id => before.has(id)) ? before : next;
    });
  }, [kept, postsRead, setRead]);

  const glance = useMemo<MapGlance>(() => {
    const digests: MapGlance["digests"] = new Map(), shown = digests as Map<string, MapDigest>;
    // Two computers can have a project of one name: the one with an unread answer, else the one with the latest news.
    const rank = (digest?: MapDigest) => !digest ? "" : `${digest.answered && !read.has(digest.answered.postId) ? 2 : 1}${[digest.board?.changedAt ?? "", digest.thread?.posts.at(-1)?.createdAt ?? ""].sort()[1]}`;
    for (const { id, name } of projects) { const item = kept.get(id); if (item && rank(item.digest) > rank(shown.get(name))) shown.set(name, { ...item.digest, projectId: id }); }
    return { digests, ...on, now, read };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kept, names, on, now, read]);
  return { glance, on, setOn };
}
