import type { ProgramState } from './tmux.js';

/** Whether a session that is stored as running has a program. 'gone' only if that is certain. */
export function programStateOf(deps: {
  runner: { mayHaveProgram(sessionId: string): boolean };
  /** ftown has finished bringing its sessions back. Before that, one without a program is only waiting for its turn, and is to go on with its conversation. */
  broughtBack: () => boolean;
  tmux: (sessionId: string) => Promise<ProgramState>;
}): (sessionId: string) => Promise<ProgramState> {
  return async sessionId => {
    if (!deps.broughtBack() || deps.runner.mayHaveProgram(sessionId)) return 'there';
    const state = await deps.tmux(sessionId);
    // Asking takes time, and a program may have come meanwhile.
    return deps.runner.mayHaveProgram(sessionId) ? 'there' : state;
  };
}
