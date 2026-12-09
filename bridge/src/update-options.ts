import type { Command } from 'commander';

export function configureUpdateOptions(program: Command): Command {
  return program
    .option('--allow-updates', 'Opt a workspace bridge into automatic and dashboard updates', true)
    .option('--no-allow-updates', 'Disable assisted updates');
}
