import assert from 'node:assert/strict';
import test from 'node:test';
import { fromBase64Url, toBase64Url } from './bytes.js';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** The plain way to ask whether a value is the one an encoder writes: decode it and encode it again. */
function written(value: string): boolean {
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  return toBase64Url(bytes) === value;
}
function taken(value: string, min: number, max = min): boolean {
  try { fromBase64Url(value, min, max); return true; } catch { return false; }
}

test('takes exactly the values an encoder writes: every ending there is', () => {
  let right = 0, wrong = 0;
  for (const head of ['', 'AAAA', '_-9z']) {
    const full = head.length / 4 * 3;
    for (const a of alphabet) for (const b of alphabet) {
      const two = head + a + b, expected = written(two);
      assert.equal(taken(two, full + 1), expected, two);
      if (expected) right++; else wrong++;
      if (head === '') for (const c of alphabet) {
        const three = a + b + c;
        if (taken(three, 2) !== written(three)) assert.fail(three);
      }
    }
  }
  assert.equal(right, 3 * 256); assert.equal(wrong, 3 * (4096 - 256));
});

test('gives back the same bytes for every length, and refuses other characters, padding and lengths', () => {
  for (let length = 0; length < 200; length++) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 151 + length * 7) & 255), value = toBase64Url(bytes);
    assert.deepEqual(fromBase64Url(value, length), bytes);
    assert.equal(taken(value, length + 1), false);
    if (length) assert.equal(taken(value, 0, length - 1), false);
    for (const bent of [value + '=', value + '\n', ' ' + value, value + 'A'.repeat(4), value.slice(0, -1) + '+']) assert.equal(taken(bent, length), false, JSON.stringify(bent));
  }
  assert.equal(taken('A', 0, 1), false);
});
