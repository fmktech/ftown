/** Runs each task on every tick unless its previous run still goes on, so a slow one holds up no other. Tasks are named for the log. */
export function maintenanceTasks(tasks: Record<string, () => Promise<unknown>>) {
  const runs = new Map<string, Promise<void>>();
  return {
    tick(): void {
      for (const [name, task] of Object.entries(tasks)) {
        if (runs.has(name)) continue;
        runs.set(name, task().then(() => {}, () => console.error(`[Bridge] Could not ${name}`)).finally(() => { runs.delete(name); }));
      }
    },
    running: () => [...runs.values()],
  };
}
