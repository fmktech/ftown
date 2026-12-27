import { it } from 'node:test';
import assert from 'node:assert/strict';

import { download, DOWNLOAD_PAUSES_MS } from './download.js';

const URL_ = 'https://example.test/file.tar.gz';
type Step = number | Error | 'cut' | string;

/** Answers with one step after the other; the last one stays. */
function server(...steps: Step[]) {
  const pauses: number[] = [], said: string[] = [];
  let tries = 0;
  const run = () => download(URL_, {
    what: 'the file', failed: message => new RangeError(message), log: line => { said.push(line); }, pause: async ms => { pauses.push(ms); },
    fetchImpl: async () => {
      const step = steps[Math.min(tries++, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      if (typeof step === 'number') return new Response(null, { status: step });
      if (step === 'cut') return new Response(new ReadableStream({ start: stream => { stream.enqueue(new Uint8Array(3)); stream.error(new Error('the line was cut')); } }));
      return new Response(step);
    },
  });
  return { run, pauses, said, get tries() { return tries; } };
}

it('takes the file at the first try without a word', async () => {
  const s = server('content');
  assert.equal(String(await s.run()), 'content');
  assert.deepEqual([s.tries, s.pauses, s.said], [1, [], []]);
});

for (const refused of [403, 408, 429, 500, 503, new TypeError('fetch failed', { cause: new Error('ECONNRESET') }), 'cut'] as const) {
  it(`tries again after ${refused instanceof Error ? refused.message : refused}, with growing pauses`, async () => {
    const s = server(refused, refused, 'content');
    assert.equal(String(await s.run()), 'content');
    assert.equal(s.tries, 3);
    assert.deepEqual(s.pauses, DOWNLOAD_PAUSES_MS.slice(0, 2));
    assert.ok(s.pauses[1]! > s.pauses[0]!);
    assert.equal(s.said.length, 2, 'whoever waits is told why');
  });
}

for (const final of [404, 410, 401]) {
  it(`does not ask again after ${final}: the answer would be the same`, async () => {
    const s = server(final);
    await assert.rejects(s.run(), (error: Error) => error instanceof RangeError && error.message.includes(`HTTP ${final}`) && error.message.includes(URL_));
    assert.equal(s.tries, 1);
  });
}

it('ends with a message that says what failed, how often it was tried and why', async () => {
  for (const [step, why] of [[403, 'HTTP 403'], [new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') }), 'ENOTFOUND']] as const) {
    const s = server(step);
    await assert.rejects(s.run(), (error: Error) => {
      assert.ok(error instanceof RangeError);
      for (const part of ['the file', `${DOWNLOAD_PAUSES_MS.length + 1} tries`, why, URL_]) assert.ok(error.message.includes(part), error.message);
      return true;
    });
    assert.deepEqual(s.pauses, DOWNLOAD_PAUSES_MS);
  }
});

it('an aborted download is not tried again', async () => {
  const s = server(new DOMException('stopped', 'AbortError'));
  await assert.rejects(s.run());
  assert.equal(s.tries, 1);
});
