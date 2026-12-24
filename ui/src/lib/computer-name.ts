/**
 * Messages are written where only the computer's id is known: they say "the computer that runs this session" or "the selected
 * computer". Where a message is shown the name is known, and it replaces those words.
 */
export function nameComputer(text: string, name: string | undefined): string {
  return name ? text.replace(/\bthe (?:computer that runs this session|selected computer)\b/gi, () => name) : text;
}
