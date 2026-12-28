/** Claude's names for work without an agent. */
const COMMANDS = new Set<unknown>(['shell', 'monitor']);
/** Read in Claude Code 2.1.358: "A sandboxed command needs network access". The text is not documented. */
const ABOUT_THE_NETWORK = /network access/i;

export interface TurnEnd {
  /** The tasks in the background that can ask for any permission: agents, and every kind that is not known. */
  agents: unknown[];
  /** Commands go on. One gets its permission before it starts, but a sandboxed one can still ask for the network while it runs. */
  commandsGoOn: boolean;
}

/** Undefined if this is no end of a Claude turn, or if a version that does not list its background tasks sent it. */
export function turnEnd(eventName: string, data: Record<string, unknown>): TurnEnd | undefined {
  if (eventName !== 'Stop' || !Array.isArray(data.background_tasks)) return undefined;
  const tasks: unknown[] = data.background_tasks;
  const agents = tasks.filter(task => !COMMANDS.has((task as { type?: unknown } | null)?.type));
  return { agents, commandsGoOn: agents.length < tasks.length };
}

/** Whether a command that goes on may be the one that asks this. */
export function commandMayAsk(question: string): boolean {
  return ABOUT_THE_NETWORK.test(question);
}

/**
 * Whether a Claude Stop hook proves that this permission question is over: the turn is, and nothing goes on in the background that can
 * ask it. Claude reports no refusal and no lapsed question, so this is the first sign after one. Without the list of tasks nothing is
 * proven.
 */
export function questionOver(eventName: string, data: Record<string, unknown>, question: string): boolean {
  const end = turnEnd(eventName, data);
  return !!end && !end.agents.length && !(end.commandsGoOn && commandMayAsk(question));
}
