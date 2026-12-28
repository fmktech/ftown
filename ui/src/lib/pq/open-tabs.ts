/**
 * A computer lets only a few pages of one browser in, and its answer to one more does not say so. The connected tabs of a workspace all hold
 * one shared browser lock, so a tab that was refused can count them. Browsers without locks: nothing is counted.
 */
const lockName = (workspaceId: string) => 'ftown.connected-tab.' + workspaceId;
const locks = () => typeof navigator === 'undefined' ? undefined : navigator.locks as LockManager | undefined;

/** Counts this tab as a connected one until the result is called. */
export function holdTab(workspaceId: string): () => void {
  let free: (() => void) | undefined;
  const leave = () => { free?.(); free = undefined; };
  const enter = () => {
    if (free) return;
    const held = new Promise<void>(resolve => { free = resolve; });
    locks()?.request(lockName(workspaceId), { mode: 'shared' }, () => held).catch(() => undefined);
  };
  enter();
  // A page that holds a lock is not kept for the way back in the browser's history.
  window.addEventListener('pagehide', leave);
  window.addEventListener('pageshow', enter);
  return () => { leave(); window.removeEventListener('pagehide', leave); window.removeEventListener('pageshow', enter); };
}

/** How many tabs of this browser are connected to the workspace. */
export async function connectedTabs(workspaceId: string): Promise<number> {
  try { return (await locks()?.query())?.held?.filter(lock => lock.name === lockName(workspaceId)).length ?? 0; } catch { return 0; }
}

/** Computers of older versions let two tabs in, others more. With so many other connected ones a refusal has this reason. */
export const MANY_TABS = 2;

/** While this tab waits for another one to be closed. The question stays inside the browser. */
export const TABS_LOOK_MS = 1_000;

/** A computer that knows this device and lets no more of its tabs in. It gives no other reason, so only the number of tabs tells more. */
export const turnedAway = (error: unknown) => error instanceof Error && error.message === 'Session refused: unknown';

/** Calls `closed` each time there are fewer connected tabs than at the look before, until the result is called. `before`: a number known already. */
export function onTabClosed(workspaceId: string, closed: () => void, before?: number, count = connectedTabs): () => void {
  let ended = false;
  const look = async () => {
    if (document.hidden) return;
    const now = await count(workspaceId), fewer = before !== undefined && now < before;
    before = now;
    if (fewer && !ended) closed();
  };
  if (before === undefined) void look();
  const timer = setInterval(look, TABS_LOOK_MS);
  return () => { ended = true; clearInterval(timer); };
}
