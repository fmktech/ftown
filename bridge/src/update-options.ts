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
export function updatesEnabled(program: Command, workspace: boolean, background: boolean): boolean {
  return program.opts().allowUpdates === true &&
    (!workspace || background || program.getOptionValueSource('allowUpdates') === 'cli');
}
