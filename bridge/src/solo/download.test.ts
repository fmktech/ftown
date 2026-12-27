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

it('an aborted download ends with the reason it was given, in a try as well as in a pause', async () => {
  const reason = new RangeError('the program ends');
  for (const during of ['try', 'pause'] as const) {
    const stop = new AbortController();
    let tries = 0, given: AbortSignal | null | undefined;
    await assert.rejects(download(URL_, { what: 'the file', failed: message => new Error(message), log() {}, signal: stop.signal,
      pause: async () => { if (during === 'pause') stop.abort(reason); },
      fetchImpl: async (_url, init) => { tries++; given = init?.signal; if (during === 'try') { stop.abort(reason); throw new TypeError('fetch failed'); } return new Response(null, { status: 503 }); },
    }), error => error === reason);
    assert.equal(tries, 1);
    assert.equal(given, stop.signal);
  }
});

it('starts no new try once two minutes have passed: a server that says nothing takes minutes for each', async () => {
  let now = 0, tries = 0;
  const run = (each: number) => { now = tries = 0; return download(URL_, { what: 'the file', failed: message => new RangeError(message), log() {}, now: () => now, pause: async ms => { now += ms; },
    fetchImpl: async () => { tries++; now += each; throw new TypeError('fetch failed'); } }); };
  await assert.rejects(run(300_000), /after 1 try:/); assert.equal(tries, 1);
  await assert.rejects(run(50_000), /after 3 tries:/); assert.equal(tries, 3); // the third begins after 106 s
  await assert.rejects(run(1_000), /after 5 tries:/); assert.equal(tries, 5);
});
