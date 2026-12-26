import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_AFTER_BYTES, BEHIND_BYTES, BEHIND_MS, ReadingPace } from './reading-pace.js';

/** A line with a delay and a speed, and a program that prints. Returns the most the page was behind and whether that was too much. */
function run({ delay, bytesPerSecond, print, seconds }: { delay: number; bytesPerSecond: number; print: (ms: number) => number; seconds: number }) {
  let now = 0, free = 0, behindAt: number | undefined;
  const pace = new ReadingPace(() => now), answers: number[] = [];
  const ask = () => { pace.ask(); answers.push(Math.max(free, now) + delay); };
  ask();
  for (; now < seconds * 1000; now++) {
    while (answers.length && answers[0]! <= now) { answers.shift(); pace.answered(); }
    for (let left = print(now); left > 0; left -= 32_000) {
      const bytes = Math.min(left, 32_000);
      free = Math.max(free, now) + bytes / bytesPerSecond * 1000;
      if (pace.wrote(bytes)) ask();
    }
    if (pace.behind) behindAt ??= now;
  }
  return behindAt;
}
const MB = 1024 * 1024;

it('a line that keeps up is never behind, however far it is and however much is printed', () => {
  for (const delay of [1, 50, 400, 1200, 3000]) {
    assert.equal(run({ delay, bytesPerSecond: 2 * MB, print: () => MB / 1000, seconds: 30 }), undefined, `steady, ${delay} ms`);
    // 1.5 MB at once, every 5 seconds: the line needs 0.75 s for it
    assert.equal(run({ delay, bytesPerSecond: 2 * MB, print: ms => ms % 5000 === 1000 ? 1.5 * MB : 0, seconds: 30 }), undefined, `bursts, ${delay} ms`);
  }
});

it('a line that is too slow is behind soon after one second', () => {
  for (const delay of [20, 400, 1200]) {
    const at = run({ delay, bytesPerSecond: 30 * 1024, print: () => 200, seconds: 30 });
    assert.ok(at !== undefined && at > BEHIND_MS && at < delay + 2 * BEHIND_MS + 1000, `${delay} ms: ${at}`);
  }
});

it('little output is never too much, also when the line stands still', () => {
  let now = 0;
  const pace = new ReadingPace(() => now);
  pace.ask(); now = 50; pace.answered();
  pace.wrote(BEHIND_BYTES - 1); pace.ask(); now += 60_000;
  assert.equal(pace.behind, false);
  pace.wrote(1);
  assert.equal(pace.behind, true);
});

it('asks once for each portion and knows when everything has been read', () => {
  const pace = new ReadingPace(() => 0);
  assert.equal(pace.wrote(ASK_AFTER_BYTES - 1), false);
  assert.equal(pace.wrote(1), true); pace.ask();
  assert.equal(pace.wrote(10), false); pace.ask();
  assert.equal(pace.caughtUp, false);
  pace.answered(); assert.equal(pace.caughtUp, false);
  pace.answered(); assert.equal(pace.caughtUp, true);
  pace.answered(); assert.equal(pace.caughtUp, true); // an answer nobody asked for
});
