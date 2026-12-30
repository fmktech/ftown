// Import for its side effect in a test file that runs bridge code in-process:
// this process gets a scratch HOME and none of the caller's configuration.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardTmux } from './guard-tmux.mjs';
import { dropRealConfigEnv } from './real-config-env.mjs';
import { endTmuxServer } from './tmux-server.mjs';

const home = mkdtempSync(join(tmpdir(), 'ftown-test-home-'));
// Keep a login zsh from asking first-run or insecure-directory questions.
writeFileSync(join(home, '.zshenv'), 'skip_global_compinit=1\n');
writeFileSync(join(home, '.zshrc'), '');
// What is meant for the tests stays, such as the path of the centrifugo that CI gives them: without it they would be skipped.
dropRealConfigEnv(process.env, Object.keys(process.env).filter(name => name.startsWith('FTOWN_TEST_')));
process.env.HOME = home;
process.env.USERPROFILE = home;
// A tmux of its own too. The home itself: the path of a socket may have only 104 characters on macOS.
process.env.TMUX_TMPDIR = home;
guardTmux();
// The server first: without its socket nobody could reach it any more.
process.on('exit', () => { endTmuxServer(home); rmSync(home, { recursive: true, force: true }); });
