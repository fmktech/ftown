type Env = Record<string, string | undefined>;
export const REAL_CONFIG_ENV: string[];
export function namesRealConfig(name: string): boolean;
export function dropRealConfigEnv(env?: Env, keep?: readonly string[]): void;
export function isolatedEnv(home: string, overrides?: Env, inherited?: Env): Env;
