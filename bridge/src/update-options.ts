import type { Command } from 'commander';

export function configureUpdateOptions(program: Command): Command {
  return program
    .option('--allow-updates', 'Automatic and dashboard updates (default; a workspace bridge run with --foreground needs this flag)', true)
    .option('--no-allow-updates', 'Disable automatic and dashboard updates');
}

/**
 * Updates are on unless declined. An attached workspace bridge may belong to a service manager, which would start a second
 * copy when the updater replaces the process, so it has to ask for them.
 */
export function updateLaunch(program: Command, workspace: boolean, env: NodeJS.ProcessEnv) {
  const background = env.FTOWN_BACKGROUND_BRIDGE === '1';
  const enabled = program.opts().allowUpdates === true &&
    (!workspace || background || program.getOptionValueSource('allowUpdates') === 'cli');
  return {
    background,
    support: (now: { declined: boolean; supported: () => boolean }) =>
      !enabled || now.declined ? 'not_enabled' as const : now.supported() ? null : 'unsupported_launch' as const,
  };
}

/** The environment for sessions and user commands. A bridge started from one of them is not a background bridge itself. */
export function shellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { FTOWN_BACKGROUND_BRIDGE: _, ...rest } = env;
  return rest;
}
