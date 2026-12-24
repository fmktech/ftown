import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Command } from 'commander';
import { configureUpdateOptions, updateLaunch } from './update-options.js';

test('updates default enabled and the last explicit option wins', () => {
  for (const [args, expected] of [
    [[], true], [['--allow-updates'], true], [['--no-allow-updates'], false],
    [['--allow-updates', '--no-allow-updates'], false], [['--no-allow-updates', '--allow-updates'], true],
  ] as const) {
    const program = configureUpdateOptions(new Command());
    program.parse([...args], { from: 'user' });
    assert.equal(program.opts().allowUpdates, expected, args.join(' '));
  }
});

test('a background workspace bridge updates by default; an attached one only when asked', () => {
  const enabled = (args: string[], workspace: boolean, background: boolean) => {
    const program = configureUpdateOptions(new Command());
    program.parse(args, { from: 'user' });
    const launch = updateLaunch(program, workspace, background ? { FTOWN_BACKGROUND_BRIDGE: '1' } : {});
    assert.equal(launch.background, background);
    assert.equal(launch.support({ declined: true, supported: () => true }), 'not_enabled');
    const reason = launch.support({ declined: false, supported: () => true });
    assert.equal(launch.support({ declined: false, supported: () => false }), reason ?? 'unsupported_launch');
    return reason === null;
  };
  assert.equal(enabled([], true, true), true);
  assert.equal(enabled([], true, false), false);
  assert.equal(enabled(['--allow-updates'], true, false), true);
  assert.equal(enabled([], false, false), true);
  for (const workspace of [true, false]) for (const background of [true, false]) {
    assert.equal(enabled(['--no-allow-updates'], workspace, background), false);
  }
});
