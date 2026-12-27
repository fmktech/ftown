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
