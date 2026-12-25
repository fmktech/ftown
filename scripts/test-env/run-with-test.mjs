// The parent of a program that is not Node, such as centrifugo, for as long as a test runs (see with-test.mjs). It ends
// only the one child it has started: when the test says so, or when the test process is gone and the channel to it closes.
import { spawn } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
const end = () => {
  child.kill('SIGCONT');
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
};
child.on('error', error => { console.error(error.message); process.exit(127); });
child.on('exit', code => process.exit(code ?? 1));
process.on('disconnect', end);
process.on('SIGTERM', end);
process.on('message', signal => process.send({ sent: child.kill(signal) }));
