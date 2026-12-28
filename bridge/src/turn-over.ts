/** Claude's names for work without an agent. It needs its permission before it starts, so it cannot ask later. */
const NEVER_ASKS = new Set<unknown>(['shell', 'monitor']);

/**
 * The background tasks at the end of a Claude turn that can still ask for a permission: agents, and every kind that is not known.
 * Undefined if this is no such end, or if a version without the list of tasks sent it.
 */
export function tasksThatCanAsk(eventName: string, data: Record<string, unknown>): unknown[] | undefined {
  if (eventName !== 'Stop' || !Array.isArray(data.background_tasks)) return undefined;
  return data.background_tasks.filter((task: unknown) => !NEVER_ASKS.has((task as { type?: unknown } | null)?.type));
}

/**
 * Whether a Claude Stop hook proves that no permission question of the session is open: the turn is over and nothing goes on in the
 * background that can ask. Claude reports no refusal and no lapsed question, so this is the first sign after one. Without the list of
 * tasks nothing is proven.
 */
export function noQuestionLeft(eventName: string, data: Record<string, unknown>): boolean {
  return tasksThatCanAsk(eventName, data)?.length === 0;
}
