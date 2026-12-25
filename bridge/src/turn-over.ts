/** Background tasks that never ask for a permission. A background agent can, also after the turn that started it. */
const NEVER_ASK = new Set(['shell', 'monitor']);

/**
 * Whether a Claude Stop hook proves that no permission question of the session is open: the turn is over and nothing that can ask goes on.
 * Claude reports no refusal and no lapsed question, so this is the first sign after one. Without the list of tasks nothing is proven.
 */
export function noQuestionLeft(eventName: string, data: Record<string, unknown>): boolean {
  return eventName === 'Stop' && Array.isArray(data.background_tasks)
    && data.background_tasks.every((task: unknown) => NEVER_ASK.has(String((task as { type?: unknown } | null)?.type)));
}
