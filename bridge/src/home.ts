import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir as systemHome, userInfo } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The only place that asks for the home folder. A test runs this same code, and with the caller's HOME it would write to the
 * real ~/.ftown and to the settings of real harnesses: that is refused here, before any path exists. Only the sources (.ts)
 * check it; an installed ftown is compiled, also when somebody runs it in tests of their own.
 */
const MARK = 'FTOWN_IN_TEST';
// The standalone client is one CommonJS file, where import.meta.url is undefined.
const source = import.meta.url?.endsWith('.ts') === true;
// A test file that is started without --test has no context that its child processes would inherit.
if (source && /\.test\.[cm]?ts$/.test(process.argv[1] ?? '')) process.env[MARK] = '1';
const inTest = () => source && (process.env.NODE_TEST_CONTEXT !== undefined || process.env[MARK] !== undefined);

const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
const accountHome = () => { try { return real(userInfo().homedir); } catch { return undefined; } };
let patterns: RegExp[] | undefined;
/** Variables that can name a real folder; the list is kept with the helpers of the tests. */
function namesFolder(name: string): boolean {
  const list = fileURLToPath(new URL('../../scripts/test-env/real-config-env.txt', import.meta.url));
  patterns ??= !existsSync(list) ? [] : readFileSync(list, 'utf8').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    .map(glob => new RegExp(`^${glob.replaceAll('*', '\\w*')}$`));
  return patterns.some(pattern => pattern.test(name));
}
const REFUSED = 'Run the tests with npm test, or a single file with: npm run test:file -- src/<file>.test.ts';

/** Throws in a test when `home`, or a configuration folder that `env` names, is one of the person who runs it. */
export function refuseRealHome(home: string, env: object = process.env): void {
  if (!inTest()) return;
  const account = accountHome();
  if (account === undefined) return;
  if (real(home) === account) throw new Error(`A test must not use the real home folder (${home}). ${REFUSED}`);
  // Only what a harness or ftown keeps in a home folder: a test may well use the folder of this repository.
  for (const [name, value] of Object.entries(env) as Array<[string, string | undefined]>) {
    if (!value || !isAbsolute(value) || !namesFolder(name)) continue;
    const [first] = relative(account, real(value)).split(/[\\/]/);
    if (first === '' || first === 'Library' || (first.startsWith('.') && first !== '..')) throw new Error(`A test must not use the real folder in ${name} (${value}). ${REFUSED}`);
  }
}

/** The home folder. HOME is read at every call. */
export function homedir(): string {
  const home = systemHome();
  refuseRealHome(home);
  return home;
}

/** HOME of an environment that was handed over, for example by a hook. */
export function homeOf(env: { HOME?: string }): string | undefined {
  if (env.HOME) refuseRealHome(env.HOME, env);
  return env.HOME;
}
