import { test } from 'node:test';
import assert from 'node:assert/strict';
import xtermHeadless, { type Terminal as TerminalType } from '@xterm/headless';

import { TerminalManager } from './terminal-manager.js';

/**
 * Random programs, sizes and moments: a page draws the stored screen, then both get the same output. Every line must be the same,
 * also when the page got higher or lower while the screen was on its way. (Not wider or narrower: the stored screen of a line that
 * goes over several rows fits one width only.) No transports and no waiting here, so many seeds cost little;
 * terminal-stream-consistency.test.ts has the whole path with a few.
 */
function numbers(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function output(random: () => number, n: number): string {
  const upTo = (limit: number) => Math.floor(random() * limit);
  return [
    () => `line ${n} ${'x'.repeat(upTo(30))}\r\n`,
    () => `$ echo typed-${n}`,
    () => `\r\x1b[K$ redrawn-${n}`,
    () => '\r\n',
    () => `\x1b[A\r\x1b[Kup-${n}\r\n`,
    // Erases a row within a long line.
    () => `${'e'.repeat(130 + upTo(120))}\x1b[A\x1b[2K\x1b[B\r\n`,
    () => `\x1b[7mrev-${n}\x1b[27m`,
    () => `${'w'.repeat(60 + upTo(180))}-${n}\r\n`,
    () => Array.from({ length: upTo(30) }, (_, i) => `burst ${n}.${i}\r\n`).join(''),
  ][upTo(9)]!();
}

function lines(terminal: TerminalType): string[] {
  const { active } = terminal.buffer;
  const all = Array.from({ length: active.length }, (_, y) => active.getLine(y)!.translateToString(true));
  while (all.at(-1) === '') all.pop();
  return all;
}

async function run(seed: number): Promise<void> {
  const random = numbers(seed), manager = new TerminalManager(1000);
  const size = (): [number, number] => [40 + Math.floor(random() * 80), 10 + Math.floor(random() * 30)];
  const parsed = () => new Promise<void>(resolve => manager.whenParsed('s', resolve));
  const emulator = () => (manager as unknown as { terminals: Map<string, { terminal: TerminalType }> }).terminals.get('s')!.terminal;
  let viewer: TerminalType | undefined;
  try {
    manager.resize('s', ...size());
    for (let i = Math.floor(random() * 14); i >= 0; i--) {
      manager.write('s', output(random, i));
      await parsed();
      if (random() < 0.1) manager.resize('s', ...size());
    }
    const stored = manager.serialize('s', 1000), next = output(random, 99);
    if (random() < 0.5) manager.resize('s', manager.getSize('s')!.cols, size()[1]);
    viewer = new xtermHeadless.Terminal({ ...manager.getSize('s')!, scrollback: 1000, allowProposedApi: true });
    manager.write('s', next);
    await parsed();
    await new Promise<void>(resolve => viewer!.write(`\x1bc${stored}${next}`, resolve));
    assert.deepEqual(lines(viewer), lines(emulator()));
  } finally { manager.destroy('s'); viewer?.dispose(); }
}

const SEEDS = process.env.STORED_SCREEN_SEEDS?.split(',').map(Number) ?? Array.from({ length: 400 }, (_, i) => i + 1);

test(`the stored screen goes on like the terminal it was taken from (${SEEDS.length} random programs)`, { timeout: 120_000 }, async () => {
  const failed: string[] = [];
  for (const seed of SEEDS) await run(seed).catch((error: Error) => { failed.push(`seed ${seed}: ${error.message}`); });
  assert.ok(failed.length === 0, `${failed.length} of ${SEEDS.length} differ; the first: ${failed[0]}`);
});
