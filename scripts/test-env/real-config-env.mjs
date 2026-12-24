// JavaScript side of the test environment isolation. The variable list is
// real-config-env.txt, shared with real-config-env.sh.
import { readFileSync } from 'node:fs';

export const REAL_CONFIG_ENV = readFileSync(new URL('./real-config-env.txt', import.meta.url), 'utf8')
  .split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
if (!REAL_CONFIG_ENV.length) throw new Error('real-config-env.txt lists no variables');
const patterns = REAL_CONFIG_ENV.map(glob => new RegExp(`^${glob.replaceAll('*', '\\w*')}$`));

/** True when the variable can name a real configuration, data or cache folder. */
export function namesRealConfig(name) {
  return patterns.some(pattern => pattern.test(name));
}

/** Remove those variables from `env` in place, except the names in `keep`. */
export function dropRealConfigEnv(env = process.env, keep = []) {
  for (const name of Object.keys(env)) if (namesRealConfig(name) && !keep.includes(name)) delete env[name];
}

/**
 * Environment for a test bridge, `ftown setup`, CLI call or agent: the caller's
 * environment without those variables, a scratch HOME, then the values the test
 * sets on purpose.
 */
export function isolatedEnv(home, overrides = {}, inherited = process.env) {
  const env = { ...inherited };
  dropRealConfigEnv(env);
  return { ...env, HOME: home, USERPROFILE: home, ...overrides };
}
