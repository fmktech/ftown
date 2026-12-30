import { sanitizeAttentionText } from './attention-events.js';
import type { ProgramState } from './tmux.js';
import type { Session } from './types.js';

/** Whether a session that is stored as running has a program. 'gone' only if that is certain. */
export function programStateOf(deps: {
  runner: { mayHaveProgram(sessionId: string): boolean };
  /** ftown has finished bringing its sessions back. Before that, one without a program is only waiting for its turn, and is to go on with its conversation. */
  broughtBack: () => boolean;
  tmux: (sessionId: string) => Promise<ProgramState>;
}): (sessionId: string) => Promise<ProgramState | 'waiting'> {
  return async sessionId => {
    if (deps.runner.mayHaveProgram(sessionId)) return 'there';
    if (!deps.broughtBack()) return 'waiting';
    const state = await deps.tmux(sessionId);
    // Asking takes time, and a program may have come meanwhile.
    return deps.runner.mayHaveProgram(sessionId) ? 'there' : state;
  };
}

/** No program came to be. The message is for the person. */
export class StartFailed extends Error {}

export const couldNotStart = (reason: string): string => `The program could not be started: ${sanitizeAttentionText(reason, 300) || 'unknown fault'}`;

/** For Remove and Hand off, as long as ftown has not brought the session back. */
export const STARTING = 'ftown is still starting. Try again in a moment.';

/** What a person is told in the terminal, at Rerun and at Stop. */
export const UNREACHABLE = 'This agent may still be running, but ftown cannot reach it. To go on, restart the computer, or end the agent yourself and then restart ftown.';

/** Its tmux client ends each time at once. The program is in tmux, so Stop still reaches it. */
export const NOT_SHOWN = 'This agent is still running, but ftown cannot show its terminal. You can stop it, or restart ftown to try again.';

/** After a refused start of which nobody knows whether it left a program. */
export const mayHaveStarted = (reason: string): string => `${UNREACHABLE} The start was refused: ${sanitizeAttentionText(reason, 300)}`;

/**
 * How many sessions would end with this bridge. One that it cannot reach is none of them: its program, if there is one, lives in a tmux of its own.
 */
export function endWithBridge(live: readonly Pick<Session, 'id' | 'runtime'>[], tmuxIds: ReadonlySet<string>, unreachable: ReadonlySet<string>, runner: { mayHaveProgram(sessionId: string): boolean }): number {
  return live.filter(({ id, runtime }) => (!tmuxIds.has(id) || runtime === 'direct') && !(unreachable.has(id) && !runner.mayHaveProgram(id))).length;
}
