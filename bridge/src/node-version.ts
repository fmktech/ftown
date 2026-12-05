const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function stableVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION.test(value) && value.split('.').every(n => Number.isSafeInteger(Number(n)));
}
export function compareStableVersions(a: string, b: string): number {
  if (!stableVersion(a) || !stableVersion(b)) throw new Error('Invalid stable version');
  const x = a.split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
/** Conservative subset of npm engine ranges; unsupported ranges fail closed. */
export function supportsNode(engine: string, node: string): boolean {
  const current = node.replace(/^v/, '');
  if (!stableVersion(current) || typeof engine !== 'string' || engine.length > 256) return false;
  const alternatives = engine.split('||').map(part => part.trim().split(/\s+/).filter(Boolean));
  if (alternatives.some(clauses => !clauses.length || clauses.some(clause => {
    const m = /^(?:\^|>=|>|<=|<|=)?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(clause);
    return !m || !stableVersion(m[1]);
  }))) return false;
  return alternatives.some(clauses => {
    return clauses.every(clause => {
      const m = /^(\^|>=|>|<=|<|=)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(clause);
      if (!m) return false;
      const base = `${m[2]}.${m[3]}.${m[4]}`; if (!stableVersion(base)) return false;
      const c = compareStableVersions(current, base);
      switch (m[1]) {
        case '^': {
          const [major, minor, patch] = base.split('.').map(Number);
          const upper = major ? `${major + 1}.0.0` : minor ? `0.${minor + 1}.0` : `0.0.${patch + 1}`;
          return c >= 0 && compareStableVersions(current, upper) < 0;
        }
        case '>=': return c >= 0; case '>': return c > 0; case '<=': return c <= 0; case '<': return c < 0;
        default: return c === 0;
      }
    });
  });
}
