// The tmux server that a test started in a temporary folder of its own.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

/** Where a tmux with TMUX_TMPDIR set to `folder` has its socket. */
export const tmuxSocket = folder => join(folder, `tmux-${process.getuid?.() ?? 0}`, 'ftown');

/**
 * Ends that server, and never another one. With `-L ftown` and TMUX_TMPDIR tmux takes its default place without a word when the folder
 * has gone. There is the server with all agents of the person. A socket given by its path has no such second choice.
 */
export function endTmuxServer(folder) {
  if (!folder || !existsSync(tmuxSocket(folder)) || realpathSync(folder) === realpathSync('/tmp')) return;
  spawnSync('tmux', ['-S', tmuxSocket(folder), 'kill-server'], { stdio: 'ignore', timeout: 5_000 });
}
