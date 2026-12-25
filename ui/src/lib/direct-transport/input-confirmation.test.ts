import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PING_INTERVAL_MS } from './contract';
import { INPUT_PING_GAP_MS, INPUT_STALL_MS, InputConfirmation, isTypedInput } from './input-confirmation';
import { PeerHeartbeat } from './peer-heartbeat';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** The real heartbeat with a computer that answers only when told to, in order. */
function connection() {
  const events: string[] = [], pings = vi.fn(), dead = vi.fn();
  const heartbeat = new PeerHeartbeat(pings, dead);
  const inputs = new InputConfirmation(onReply => heartbeat.ping(onReply), (event, sessionId) => { events.push(sessionId ? `${sessionId} ${event}` : event); });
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
    for (let i = 0; i < 4; i++) { vi.advanceTimersByTime(INPUT_STALL_MS - 1); c.inputs.received(); } // slow: output still arrives
    expect(c.events).toEqual([]);
    vi.advanceTimersByTime(INPUT_STALL_MS);
    expect(c.events).toEqual(['stalled']);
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
    expect(c.events).toEqual(['b confirmed', 'stalled', 'responding', 'a lost']);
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
