/**
 * Sidebar project grouping. Sessions carrying a stable `projectId` group under that
 * project's current board name, so a renamed board (or a stale/variant name stored on
 * a session) never splits the group. Legacy sessions without an ID group by name.
 */
interface ProjectSessionLike { projectName?: string; projectId?: string; updatedAt?: string }

export function projectLabeler(sessions: readonly ProjectSessionLike[], projects?: readonly { id: string; name: string }[]) {
  const boards = new Map((projects ?? []).map(project => [project.id, project.name]));
  // Without a known board, the most recently updated session names an ID's group.
  const latest = new Map<string, { name: string; updatedAt: string }>();
  for (const session of sessions) {
    if (!session.projectId || !session.projectName || boards.has(session.projectId)) continue;
    const seen = latest.get(session.projectId);
    const updatedAt = session.updatedAt ?? "";
    if (!seen || updatedAt > seen.updatedAt) latest.set(session.projectId, { name: session.projectName, updatedAt });
  }
  return (session: ProjectSessionLike): string => {
    if (session.projectId) {
      const name = boards.get(session.projectId) ?? latest.get(session.projectId)?.name;
      if (name) return name;
    }
    return session.projectName || "";
  };
}
