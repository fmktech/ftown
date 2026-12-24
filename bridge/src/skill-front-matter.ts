export interface SkillFrontMatter { name?: string; description?: string }

const KEY = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*)|)$/;

function quoted(value: string): string | null {
  const quote = value[0];
  let result = '';
  for (let index = 1; index < value.length; index++) {
    const char = value[index];
    if (char === quote) {
      if (quote === "'" && value[index + 1] === "'") { result += "'"; index++; continue; }
      return /^[ \t]*(?:#.*)?$/.test(value.slice(index + 1)) ? result : null;
    }
    if (quote === '"' && char === '\\') {
      const next = value[++index];
      const code = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
      if (code) {
        const hex = value.slice(index + 1, index + 1 + code);
        const point = /^[0-9a-fA-F]+$/.test(hex) && hex.length === code ? parseInt(hex, 16) : Infinity;
        if (point > 0x10ffff) return null;
        result += String.fromCodePoint(point); index += code; continue;
      }
      const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', ' ': ' ', '0': '\0' };
      if (next === undefined || !(next in simple)) return null;
      result += simple[next]; continue;
    }
    result += char;
  }
  return null;
}

/** Joins folded lines: a blank line is a line break, any other line end is a space. */
function fold(lines: string[]): string {
  let result = '';
  let blank = false;
  for (const line of lines) {
    if (!line.trim()) { result += '\n'; blank = true; continue; }
    result += (result && !blank ? ' ' : '') + line.trim();
    blank = false;
  }
  return result;
}

/**
 * The name and description at the top of a SKILL.md: the YAML scalars skills use (plain, quoted, `|` and `>` blocks, continued
 * lines). Null when there is no closed front matter, or either value cannot be read as text.
 */
export function readFrontMatter(source: string): SkillFrontMatter | null {
  const lines = source.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines[0].trimEnd() !== '---') return null;
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
  if (end < 0) return null;
  const result: SkillFrontMatter = {};
  for (let index = 1; index < end; index++) {
    const match = KEY.exec(lines[index]);
    if (!match) {
      if (!lines[index].trim() || /^[ \t]*#/.test(lines[index]) || /^(?:[ \t]|-[ \t]|-$)/.test(lines[index])) continue;
      return null;
    }
    const more: string[] = [];
    while (index + 1 < end && (/^[ \t]/.test(lines[index + 1]) || !lines[index + 1].trim())) more.push(lines[++index]);
    const [, key, raw = ''] = match;
    if (key !== 'name' && key !== 'description') continue;
    const value = raw.trim();
    let parsed: string | null;
    if (/^[|>][+-]?\d?[+-]?(?:[ \t]+#.*)?$/.test(value)) {
      const indent = Math.min(...more.filter(line => line.trim()).map(line => /^[ \t]*/.exec(line)![0].length));
      parsed = value[0] === '>' ? fold(more) : more.map(line => line.slice(indent)).join('\n');
    } else if (value[0] === '"' || value[0] === "'") parsed = quoted(fold([value, ...more]));
    else if (/^[[{&*!%@`]/.test(value)) parsed = null;
    else parsed = fold([value, ...more]).replace(/(?:^|[ \t])#.*$/s, '');
    if (parsed === null || result[key] !== undefined) return null;
    result[key] = parsed.trim();
  }
  return result;
}
