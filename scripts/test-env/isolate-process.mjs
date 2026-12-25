// Import for its side effect in a test file that runs bridge code in-process:
// this process gets a scratch HOME and none of the caller's configuration.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropRealConfigEnv } from './real-config-env.mjs';

const home = mkdtempSync(join(tmpdir(), 'ftown-test-home-'));
// Keep a login zsh from asking first-run or insecure-directory questions.
writeFileSync(join(home, '.zshenv'), 'skip_global_compinit=1\n');
writeFileSync(join(home, '.zshrc'), '');
// What is meant for the tests stays, such as the path of the centrifugo that CI gives them: without it they would be skipped.
dropRealConfigEnv(process.env, Object.keys(process.env).filter(name => name.startsWith('FTOWN_TEST_')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
