// Loaded into a Node process that a test starts (see with-test.mjs). A cleanup in the test does not run when the test process
// is killed, so this process looks for itself: when its test is gone, it ends itself. It never touches another process,
// except for the tmux server in the temporary folder that the test gave it, which would stay behind otherwise.
import { spawnSync } from 'node:child_process';

const owner = Number(new URL(import.meta.url).searchParams.get('owner'));
const gone = () => { try { process.kill(owner, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
// Does not keep a process running that is done.
const timer = setInterval(() => {
  if (!gone()) return;
  clearInterval(timer);
  if (process.env.TMUX_TMPDIR) spawnSync('tmux', ['-L', 'ftown', 'kill-server'], { stdio: 'ignore', timeout: 5_000 });
  // An ordinary end first, so that a bridge also stops what it started.
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 5_000).unref();
  process.kill(process.pid, 'SIGTERM');
}, 250);
timer.unref();
