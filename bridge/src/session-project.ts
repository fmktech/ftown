/** Resolving a requested session project against the workspace project directory. */
export interface ProjectChoice { id?: string; name: string }

export function normalizeProjectKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Merge board projects (with IDs) and plain session project names into one directory, IDs first. */
export function projectDirectory(boards: readonly { id: string; name: string }[], sessionNames: readonly (string | undefined)[]): ProjectChoice[] {
  const byKey = new Map<string, ProjectChoice>();
  for (const board of boards) if (board.name && !byKey.has('#' + board.id)) byKey.set('#' + board.id, { id: board.id, name: board.name });
  const named = new Set([...byKey.values()].map(project => normalizeProjectKey(project.name)));
  for (const name of sessionNames) {
    const key = name ? normalizeProjectKey(name) : '';
    if (!key || key === 'unassigned' || named.has(key)) continue;
    named.add(key);
    byKey.set(key, { name: name!.trim() });
  }
  return [...byKey.values()];
}

/** Match by project ID, then by case-insensitive exact name. Ambiguous names prefer an entry with an ID. */
export function findProject(directory: readonly ProjectChoice[], selector: string): ProjectChoice | undefined {
  const wanted = selector.trim();
  if (!wanted) return undefined;
  const byId = directory.find(project => project.id === wanted);
  if (byId) return byId;
  const key = normalizeProjectKey(wanted);
  const matches = directory.filter(project => normalizeProjectKey(project.name) === key);
  return matches.find(project => project.name === wanted && project.id) ?? matches.find(project => project.id) ?? matches[0];
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** Closest project names: substring matches first, then by edit distance. */
export function suggestProjects(directory: readonly ProjectChoice[], selector: string, limit = 3): string[] {
  const key = normalizeProjectKey(selector);
  const squash = (value: string) => value.replace(/[^a-z0-9]/g, '');
  return [...new Set(directory.map(project => project.name))]
    .map(name => {
      const candidate = normalizeProjectKey(name);
      const contained = candidate.includes(key) || key.includes(candidate) || (squash(candidate) && squash(candidate) === squash(key));
      const score = contained ? 0 : distance(key, candidate) / Math.max(key.length, candidate.length, 1);
      return { name, score };
    })
    .filter(entry => entry.score <= 0.5)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(entry => entry.name);
}

export function unknownProjectMessage(directory: readonly ProjectChoice[], selector: string): string {
  const suggestions = suggestProjects(directory, selector);
  const names = [...new Set(directory.map(project => project.id ? `${project.name} (${project.id})` : project.name))].sort((a, b) => a.localeCompare(b));
  return [
    `Unknown project: ${selector}`,
    ...(suggestions.length ? [`Did you mean: ${suggestions.join(', ')}?`] : []),
    names.length ? `Existing projects: ${names.join(', ')}` : 'No projects exist yet.',
    'Pass --new-project to create a new project with this name, or omit --project inside a session to inherit its project.',
  ].join('\n');
}
