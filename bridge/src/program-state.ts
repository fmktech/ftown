import { sanitizeAttentionText } from './attention-events.js';
import { FolderFault } from './project-folder.js';
import type { ProgramState } from './tmux.js';
import type { Session, SessionBlock, StartFault } from './types.js';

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
export class StartFailed extends Error {
  constructor(message: string, readonly why?: StartFault) { super(message); }
}

/** Only what is certain. tmux's "no space for new pane" means its window, for example, and is none of these. */
export function startFaultOf(error: unknown): StartFault | undefined {
  if (error instanceof FolderFault) return error.why;
  const { code, cmd, stderr } = (error ?? {}) as { code?: unknown; cmd?: unknown; stderr?: unknown };
  if (code === 'ENOSPC' || /\bno space left on device\b/i.test(String(stderr ?? ''))) return 'disk_full';
  // Only the call of tmux has a command. Without one a file of ftown is meant.
  if (code === 'ENOENT') return cmd === undefined ? undefined : 'no_tmux';
  return code === 'EACCES' || code === 'EPERM' ? 'no_permission' : undefined;
}

const FAULT_WORDS: Record<StartFault, string> = { disk_full: 'the disk is full', no_tmux: 'tmux is missing', no_permission: 'no permission', folder_missing: 'the project folder is missing' };

/** For the mail, the board and Hand off. Undefined if a program ran. */
export function startWords(start: SessionBlock['start']): string | undefined {
  return start && `could not start${start.why ? ` (${FAULT_WORDS[start.why]})` : ''}`;
}

export const couldNotStart = (reason: string): string => `The program could not be started: ${sanitizeAttentionText(reason, 300) || 'unknown fault'}`;

/** The same for a folder. That one can come back, with a drive that is connected later, for example. */
export const folderRefusal = (fault: FolderFault): string => `${couldNotStart(fault.message)}${fault.why === 'folder_missing' ? '. As soon as it is back, Rerun works again.' : ''}`;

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
