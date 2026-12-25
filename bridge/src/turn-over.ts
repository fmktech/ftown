/**
 * Whether a Claude Stop hook proves that no permission question of the session is open: the turn is over and nothing goes on in the
 * background. A background agent can ask at any time, and for other tasks it is not known. Claude reports no refusal and no lapsed
 * question, so this is the first sign after one. Without the list of tasks nothing is proven.
 */
export function noQuestionLeft(eventName: string, data: Record<string, unknown>): boolean {
  return eventName === 'Stop' && Array.isArray(data.background_tasks) && data.background_tasks.length === 0;
}
