import type { Command } from 'commander';

export function configureUpdateOptions(program: Command): Command {
  return program
    .option('--allow-updates', 'Automatic and dashboard updates (default; a workspace bridge run with --foreground needs this flag, and one that a service manager runs only tells of a new version)', true)
    .option('--no-allow-updates', 'Disable automatic and dashboard updates');
}

/**
 * Updates are on unless declined. An attached workspace bridge has to ask for them. One that a service manager runs never updates
 * itself, see service-manager.ts; it only tells that there is a new version.
 */
export function updateLaunch(program: Command, workspace: boolean, env: NodeJS.ProcessEnv) {
  const background = env.FTOWN_BACKGROUND_BRIDGE === '1';
  const enabled = program.opts().allowUpdates === true &&
    (!workspace || background || program.getOptionValueSource('allowUpdates') === 'cli');
  return {
    background,
    support: (now: { declined: boolean; managed?: boolean; supported: () => boolean }) =>
      !enabled || now.declined ? 'not_enabled' as const : !now.managed && now.supported() ? null : 'unsupported_launch' as const,
  };
}

/** The environment for sessions and user commands. A bridge started from one of them is not a background bridge itself, nor one that an update started. */
export function shellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { FTOWN_BACKGROUND_BRIDGE: _, FTOWN_STARTED_BY_UPDATE: _update, ...rest } = env;
  return rest;
}
