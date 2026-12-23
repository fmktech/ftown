/**
 * Runs one delivery per project at a time. Requests made meanwhile share it, except that a request never settles for a periodic run,
 * which skips a bridge whose last retry failed: it gets a run of its own afterwards. `deliver` must not reject.
 */
export function projectDeliveries(deliver: (projectId: string, periodic: boolean) => Promise<void>) {
  const runs = new Map<string, { done: Promise<void>; periodic: boolean }>();
  const deliverProject = (projectId: string, periodic: boolean): Promise<void> => {
    const current = runs.get(projectId);
    if (current && (periodic || !current.periodic)) return current.done;
    const start = () => deliver(projectId, periodic);
    const run = { periodic, done: (current ? current.done.then(start) : start()).finally(() => {
      if (runs.get(projectId) === run) runs.delete(projectId);
    }) };
    runs.set(projectId, run);
    return run.done;
  };
  return { deliver: deliverProject, running: () => [...runs.values()].map(run => run.done) };
}
