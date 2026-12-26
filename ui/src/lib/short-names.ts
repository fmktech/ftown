/** Endings that a home network adds to the name of a computer. */
const ENDING = /\.(?:local|lan|home|localdomain|home\.arpa)$/i;

/**
 * Names of computers for narrow places, in the same order. A shortened one fits no other computer in the list: when its
 * beginning and end would, the name stays whole.
 */
export function shortNames(names: readonly string[], limit = 20): string[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const bare = names.map(name => name.replace(ENDING, "") || name);
  const plain = names.map((name, index) => bare.some((other, at) => at !== index && same(other, bare[index])) ? name : bare[index]);
  return plain.map((name, index) => {
    const letters = Array.from(name);
    if (letters.length <= limit) return name;
    for (let head = Math.ceil(limit * 0.6); head >= 1; head--) {
      const first = letters.slice(0, head).join(""), last = letters.slice(head + 1 - limit).join("");
      if (!plain.some((other, at) => at !== index && other.toLowerCase().startsWith(first.toLowerCase()) && other.toLowerCase().endsWith(last.toLowerCase()))) return `${first}…${last}`;
    }
    return name;
  });
}
