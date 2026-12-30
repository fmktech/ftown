import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PING_INTERVAL_MS } from './contract';
import { INPUT_PING_GAP_MS, INPUT_STALL_MS, INPUT_UNHEARD_MS, InputConfirmation, OUTPUT_MOST_MS, isTypedInput } from './input-confirmation';
import { PeerHeartbeat } from './peer-heartbeat';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** The real heartbeat with a computer that answers only when told to, in order. */
function connection() {
  const events: string[] = [], pings = vi.fn(), dead = vi.fn();
  const heartbeat = new PeerHeartbeat(pings, dead);
  const inputs = new InputConfirmation(onReply => heartbeat.ping(onReply), (event, sessionId) => { events.push(sessionId ? `${sessionId} ${event}` : String(event)); });
  heartbeat.start();
  return { events, pings, dead, heartbeat, inputs, pong: () => { inputs.received(); heartbeat.onPong(); } };
}

describe('InputConfirmation', () => {
  it('confirms input with the answer to a ping sent after it, one ping at a time', () => {
    const c = connection();
    c.inputs.sent('a'); c.inputs.sent('a'); c.inputs.sent('b');
    expect(c.pings).toHaveBeenCalledTimes(1);
    c.pong(); // sent before "s" and "x", so it says nothing about them
    expect(c.events).toEqual([]);
    vi.advanceTimersByTime(INPUT_PING_GAP_MS);
    expect(c.pings).toHaveBeenCalledTimes(2);
    c.pong();
    expect(c.events).toEqual(['a confirmed', 'b confirmed']);
    expect(c.pings).toHaveBeenCalledTimes(2);
    c.inputs.end();
    expect(c.events).toHaveLength(2);
  });

  it('does not take the answer to an earlier heartbeat for its own', () => {
    const c = connection();
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    c.inputs.sent('a');
    expect(c.pings).toHaveBeenCalledTimes(2);
    c.pong();
    expect(c.events).toEqual([]);
    c.pong();
    expect(c.events).toEqual(['a confirmed']);
  });

  it('lets a wake-up check succeed while the person keeps typing', async () => {
    const c = connection();
    c.inputs.sent('a');
    const alive = c.heartbeat.probe();
    c.inputs.sent('a');
    c.pong(); c.pong(); // the first input and the check; the ping for "y" is still on its way
    await expect(alive).resolves.toBe(true);
    expect(c.events).toEqual([]);
  });

  it('reports a connection as stalled only when nothing at all arrives', () => {
    const c = connection();
    c.inputs.sent('a');
    for (let i = 0; i < 4; i++) { vi.advanceTimersByTime(INPUT_UNHEARD_MS - 1); c.inputs.received(); } // slow: output still arrives
    expect(c.events).toEqual([]);
    vi.advanceTimersByTime(INPUT_UNHEARD_MS); expect(c.events.splice(0)).toEqual(['unheard']);
    vi.advanceTimersByTime(INPUT_STALL_MS - INPUT_UNHEARD_MS - 1); c.inputs.received(); expect(c.events).toEqual([]);
    vi.advanceTimersByTime(INPUT_STALL_MS);
    expect(c.events).toEqual(['unheard', 'stalled']); c.events.shift();
    c.inputs.sent('a');
    c.inputs.received();
    expect(c.events).toEqual(['stalled', 'responding']);
    while (!c.events.includes('a confirmed')) { c.pong(); vi.advanceTimersByTime(INPUT_PING_GAP_MS); } // heartbeats came between
    vi.advanceTimersByTime(INPUT_STALL_MS);
    expect(c.events).toEqual(['stalled', 'responding', 'a confirmed']);
  });

  it('says when no input waits any more, so that a working connection can be left', async () => {
    const c = connection(), settled = vi.fn();
    await c.inputs.settled(); // nothing typed: at once
    c.inputs.sent('a'); void c.inputs.settled().then(settled);
    c.inputs.sent('a');
    c.pong(); await Promise.resolve(); expect(settled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(INPUT_PING_GAP_MS);
    c.pong(); await Promise.resolve(); expect(settled.mock.calls).toEqual([[true]]);
    c.inputs.sent('a'); void c.inputs.settled().then(settled);
    c.inputs.end(); await Promise.resolve(); expect(settled.mock.calls).toEqual([[true], [false]]);
  });

  it('waits for scrolling too before a working connection is left, but never reports it', async () => {
    const c = connection(), settled = vi.fn();
    c.inputs.sent('a', false);
    expect(c.pings).not.toHaveBeenCalled();
    void c.inputs.settled().then(settled);
    expect(c.pings).toHaveBeenCalledTimes(1);
    await Promise.resolve(); expect(settled).not.toHaveBeenCalled();
    c.pong(); await Promise.resolve(); expect(settled.mock.calls).toEqual([[true]]);
    vi.advanceTimersByTime(INPUT_PING_GAP_MS);
    c.inputs.sent('a'); c.inputs.sent('a', false); void c.inputs.settled().then(settled);
    c.pong(); await Promise.resolve(); expect(settled).toHaveBeenCalledTimes(1); // the scrolling came after that ping
    vi.advanceTimersByTime(INPUT_PING_GAP_MS); c.pong(); await Promise.resolve(); expect(settled).toHaveBeenCalledTimes(2);
    c.inputs.sent('a', false); vi.advanceTimersByTime(INPUT_STALL_MS); c.inputs.end();
    expect(c.events).toEqual(['a confirmed']);
  });

  it('stays far from the replay limit of 10,000 messages in 2 minutes while a key is held', () => {
    const c = connection();
    let keys = 0;
    c.pings.mockImplementation(() => { setTimeout(c.pong, 5); }); // a fast local connection
    for (let at = 0; at < 120_000; at += 15) { c.inputs.sent('a'); keys++; vi.advanceTimersByTime(15); }
    expect(keys).toBe(8_000); // 66 per second, twice the usual repeat rate
    expect(c.pings.mock.calls.length).toBeLessThanOrEqual(120_000 / INPUT_PING_GAP_MS + 10); // and the heartbeat's own
    expect(keys + c.pings.mock.calls.length).toBeLessThan(9_000);
    expect(c.dead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(INPUT_STALL_MS);
    c.inputs.end();
    expect(c.events.every(event => event === 'a confirmed')).toBe(true);
    c.pings.mockClear(); c.inputs.sent('a'); expect(c.pings).toHaveBeenCalledTimes(1);
  });

  it('never reports a quiet connection without waiting input', () => {
    const c = connection();
    c.inputs.received();
    vi.advanceTimersByTime(INPUT_STALL_MS * 2);
    c.inputs.end();
    expect(c.events).toEqual([]);
  });

  it('reports unconfirmed input once when the connection ends, and only for its session', () => {
    const c = connection();
    c.inputs.sent('b'); c.pong();
    c.inputs.sent('a');
    vi.advanceTimersByTime(INPUT_STALL_MS);
    c.inputs.end(); c.inputs.end();
    vi.advanceTimersByTime(INPUT_STALL_MS);
    expect(c.events).toEqual(['b confirmed', 'unheard', 'stalled', 'responding', 'a lost']);
  });
});

/** A line with an answer time, and a computer that writes at once. `echo`: its output says so. */
function line(way: { ms: number; dead?: boolean }, options: { echo: boolean; outputConfirms: boolean }) {
  const events: Array<[number, string]> = []; let pings = 0, sent = 0; const started = performance.now();
  const later = (run: () => void) => { setTimeout(() => { if (!way.dead) { inputs.received(); run(); } }, way.ms); };
  const inputs: InputConfirmation = new InputConfirmation(onReply => { pings++; later(onReply); }, event => { events.push([performance.now() - started, String(event)]); });
  return { inputs, events, pings: () => pings, said: (event: string) => events.filter(([, name]) => name === event).map(([at]) => at),
    type() { const mark = ++sent; inputs.sent('a', true, options.outputConfirms); if (options.echo) later(() => { if (options.outputConfirms) inputs.confirm(mark); }); } };
}

describe('output that says what is written', () => {
  it('makes the ping needless, for one letter and for quick typing', () => {
    const c = line({ ms: 60 }, { echo: true, outputConfirms: true });
    c.type(); vi.advanceTimersByTime(1000); expect(c.pings()).toBe(1); // how fast this connection is, nobody knows yet
    for (let i = 0; i < 20; i++) { c.type(); vi.advanceTimersByTime(1000); }
    for (let i = 0; i < 50; i++) { c.type(); vi.advanceTimersByTime(30); }
    vi.advanceTimersByTime(1000); expect(c.pings()).toBe(1); expect(c.inputs.last('a')).toBe(0);
  });

  it('without an echo one ping asks after a pause, counted from the oldest letter', () => {
    const c = line({ ms: 60 }, { echo: false, outputConfirms: true });
    c.type(); vi.advanceTimersByTime(1000);
    c.type(); vi.advanceTimersByTime(199); expect(c.pings()).toBe(1); vi.advanceTimersByTime(1); expect(c.pings()).toBe(2); vi.advanceTimersByTime(1000);
    for (let i = 0; i < 100; i++) { c.type(); vi.advanceTimersByTime(100); } // never quiet
    expect(c.said('stalled')).toEqual([]); expect(c.inputs.has(95)).toBe(true); expect(c.pings()).toBeGreaterThan(10); expect(c.pings()).toBeLessThan(30);
    vi.advanceTimersByTime(OUTPUT_MOST_MS + 60); expect(c.inputs.last('a')).toBe(0);
  });

  it('asks at once when no output will tell any more, and when somebody waits for all input', async () => {
    for (const end of ['hurry', 'settled'] as const) {
      const c = line({ ms: 60 }, { echo: false, outputConfirms: true });
      c.type(); vi.advanceTimersByTime(1000); c.type(); expect(c.pings()).toBe(1);
      if (end === 'hurry') { c.inputs.hurry('b'); expect(c.pings()).toBe(1); c.inputs.hurry('a'); } else void c.inputs.settled();
      expect(c.pings()).toBe(2); vi.advanceTimersByTime(60); expect(c.inputs.last('a')).toBe(0);
    }
  });

  it('a ping that was on its way does not take a confirmation back', () => {
    const replies: Array<() => void> = [], events: string[] = [], c = new InputConfirmation(reply => { replies.push(reply); }, event => { events.push(String(event)); });
    c.sent('a'); c.sent('a'); c.confirm(2); expect(events).toEqual(['confirmed']); replies[0](); expect(c.has(2)).toBe(true); expect(c.has(3)).toBe(false); expect(events).toEqual(['confirmed']);
  });

  it('a dead line is noticed as soon as with a ping behind each letter', () => {
    for (const ms of [5, 60, 400, 1500, 3000]) for (const echo of [true, false]) for (const wait of [0, 100, 250, 700]) {
      const [now, before] = [true, false].map(outputConfirms => {
        const way = { ms, dead: false }, c = line(way, { echo, outputConfirms });
        for (let i = 0; i < 3; i++) { c.type(); vi.advanceTimersByTime(8000); }
        c.type(); vi.advanceTimersByTime(wait); way.dead = true; c.type(); vi.advanceTimersByTime(10_000);
        return c.said('stalled');
      });
      const what = `${ms} ms, echo ${echo}, dead after ${wait}`; expect([now.length, before.length], what).toEqual([1, 1]);
      // Without an echo the letter before can still be unanswered: then it is noticed by that one, a little sooner.
      if (echo) expect(now, what).toEqual(before); else { expect(now[0], what).toBeLessThanOrEqual(before[0]); expect(now[0], what).toBeGreaterThanOrEqual(3 * 8000 + INPUT_STALL_MS); }
    }
  });

  it('a slow line is not called dead where it was not before, also when it gets slow at once', () => {
    for (const first of [5, 60, 400, 1500, 2100, 4400]) for (const then of [5, 400, 2000, 4000, 4490]) for (const echo of [true, false]) {
      const way = { ms: first }, c = line(way, { echo, outputConfirms: true });
      for (let i = 0; i < 3; i++) { c.type(); vi.advanceTimersByTime(8000); }
      way.ms = then; for (let i = 0; i < 3; i++) { c.type(); vi.advanceTimersByTime(8000); }
      expect(c.said('stalled'), `${first} to ${then} ms, echo ${echo}`).toEqual([]); expect(c.inputs.last('a')).toBe(0);
    }
  });

  it('on a line that always needs almost the whole limit, the ping goes at once', () => {
    const c = line({ ms: 4700 }, { echo: false, outputConfirms: true });
    for (let i = 0; i < 4; i++) { c.type(); vi.advanceTimersByTime(8000); expect(c.pings()).toBe(i + 1); }
    expect(c.said('stalled')).toEqual([]);
  });

  it('while somebody waits for all input, letters typed meanwhile do not wait for output', () => {
    const c = line({ ms: 300 }, { echo: false, outputConfirms: true }), settled = vi.fn();
    c.type(); vi.advanceTimersByTime(1000); c.type(); void c.inputs.settled().then(settled); vi.advanceTimersByTime(290); c.type();
    vi.advanceTimersByTime(10); expect(c.pings()).toBe(3); vi.advanceTimersByTime(300); expect(c.inputs.last('a')).toBe(0);
  });

  it('counts as a sign of life for the heartbeat', () => {
    const c = connection(); for (let i = 0; i < 6; i++) { vi.advanceTimersByTime(PING_INTERVAL_MS); c.heartbeat.alive(); }
    expect(c.dead).not.toHaveBeenCalled(); vi.advanceTimersByTime(3 * PING_INTERVAL_MS); expect(c.dead).toHaveBeenCalled(); c.heartbeat.stop();
  });

  it('known: without any output, a jump to an answer time just under the limit is shown for a moment', () => {
    const way = { ms: 400 }, c = line(way, { echo: false, outputConfirms: true });
    for (let i = 0; i < 2; i++) { c.type(); vi.advanceTimersByTime(8000); }
    way.ms = 4800; c.type(); vi.advanceTimersByTime(8000);
    const [stalled] = c.said('stalled'), [responding] = c.said('responding'); expect(responding - stalled).toBeLessThanOrEqual(OUTPUT_MOST_MS); expect(c.inputs.last('a')).toBe(0);
  });
});

it('recognises reports in linear time, also in long pasted text', () => {
  const report = '\x1b]0;a\x07\x1bP1$r0m\x1b\\\x1b[I\x1b[?1;2c\x1b[24;80R\x1b[<0;1;1m\x1b[M !!';
  const started = performance.now();
  expect(isTypedInput(report.repeat(2_000))).toBe(false);
  for (const text of [report.repeat(2_000) + 'x', '\x1b]0;a\x07'.repeat(10_000) + 'x', '\x1b]'.repeat(10_000), '\x1b[' + '1;'.repeat(50_000), '\x1b[M'.repeat(10_000) + 'x']) expect(isTypedInput(text)).toBe(true);
  // A few milliseconds; before, about 30 repeats already took longer than this limit.
  expect(performance.now() - started).toBeLessThan(5_000);
});

it('tells what a person types from what the terminal reports by itself', () => {
  for (const typed of ['a', '\r', '\x1b', '\x03', '\x1b[A', '\x1bOP', '\x1b[15~', '\x1b[1;5C', '\x1bb', '\x1b[200~text\x1b[201~', 'ü', '\x1b[Ix']) expect(isTypedInput(typed), JSON.stringify(typed)).toBe(true);
  for (const report of ['', '\x1b[I', '\x1b[O', '\x1b[<64;10;5M', '\x1b[<0;1;1m', '\x1b[M !!', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[24;80R', '\x1b[0n', '\x1b[?2026;2$y',
    '\x1b]11;rgb:0000/0000/0000\x07', '\x1bP1$r0m\x1b\\', '\x1b[I\x1b[?1;2c']) expect(isTypedInput(report), JSON.stringify(report)).toBe(false);
});
