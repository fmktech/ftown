/**
 * Messages are written where only the computer's id is known: they say "the computer that runs this session" or "the selected
 * computer". Where a message is shown the name is known, and it replaces those words.
 */
export function nameComputer(text: string, name: string | undefined): string {
  return name ? text.replace(/\bthe (?:computer that runs this session|selected computer)\b/gi, () => name) : text;
}

/** What a computer is called, also while it is away: the name its card had, else its hostname, else its id. */
export function computerName(bridgeId: string, known: ReadonlyMap<string, { name: string }>, present: readonly { bridgeId: string; hostname: string }[]): string {
  const name = known.get(bridgeId)?.name, hostname = present.find(bridge => bridge.bridgeId === bridgeId)?.hostname;
  return name && name !== bridgeId ? name : hostname && hostname !== "unknown" ? hostname : bridgeId;
}
