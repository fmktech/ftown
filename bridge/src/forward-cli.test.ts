import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { currentPeerTarget, setPeerTarget } from './cli-client.js';
import { runForward, type ForwardCliDeps } from './forward-cli.js';
import type { PortForwardCommand, PortForwardInfo } from './port-forward-protocol.js';

const usageStart = 'Usage: ftown forward';

function forward(overrides: Partial<PortForwardInfo> = {}): PortForwardInfo {
  return {
    id: '1a2b3c4d', localPort: 3000, bridge: { id: 'b1', name: 'mac-studio.local' }, remotePort: 3000, state: 'listening',
    connections: 0, bytesSent: 0, bytesReceived: 0, ...overrides,
  };
}

function harness(options: { env?: Record<string, string | undefined>; reply?: { status: number; body: unknown };
  send?: ForwardCliDeps['send'] } = {}) {
  const sent: PortForwardCommand[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const reply = options.reply ?? { status: 200, body: { forward: forward(), network: 'lan', remote: 'listening' } };
  const deps: Partial<ForwardCliDeps> = {
    env: options.env ?? {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    send: options.send ?? (async (command) => { sent.push(command); return reply; }),
  };
  return { deps, sent, out, err };
}

test('no arguments, --help and -h print the usage on out and succeed without a request', async () => {
  for (const raw of [[], ['--help'], ['-h'], ['3000', '--help']]) {
    const { deps, sent, out, err } = harness();
    assert.equal(await runForward(raw, deps), 0);
    assert.equal(sent.length, 0);
    assert.equal(err.length, 0);
    assert.ok(out[0].startsWith(usageStart), out[0]);
    assert.ok(out.join(' ').includes('on this computer only'));
    assert.ok(out.join('\n').includes('after a restart'));
  }
});

test('add sends the exact command and prints the URL, bridge, network and stop line', async () => {
  const { deps, sent, out, err } = harness({ env: { FTOWN_BRIDGE: 'other' } });
  assert.equal(await runForward(['3000', '--bridge', 'mac-studio.local'], deps), 0);
  assert.deepEqual(sent, [{ action: 'add', bridge: 'mac-studio.local', port: 3000 }]);
  assert.ok(!('localPort' in sent[0]), 'localPort is left out when not given');
  assert.deepEqual(out, [
    'http://localhost:3000 -> mac-studio.local port 3000 (LAN)',
    'Stop it with: ftown forward stop 1a2b3c4d',
  ]);
  assert.deepEqual(err, []);
});

test('--bridge=x is accepted and --bridge wins over FTOWN_BRIDGE', async () => {
  const first = harness({ env: { FTOWN_BRIDGE: 'env-box' } });
  assert.equal(await runForward(['3000', '--bridge=studio'], first.deps), 0);
  assert.deepEqual(first.sent, [{ action: 'add', bridge: 'studio', port: 3000 }]);
  const second = harness({ env: { FTOWN_BRIDGE: 'env-box' } });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], second.deps), 0);
  assert.deepEqual(second.sent, [{ action: 'add', bridge: 'studio', port: 3000 }]);
});

test('FTOWN_BRIDGE is used trimmed when --bridge is not given', async () => {
  const { deps, sent } = harness({ env: { FTOWN_BRIDGE: '  lab-box \n' } });
  assert.equal(await runForward(['8080'], deps), 0);
  assert.deepEqual(sent, [{ action: 'add', bridge: 'lab-box', port: 8080 }]);
});

test('a missing bridge names the fix, returns 2 and sends nothing', async () => {
  for (const env of [{}, { FTOWN_BRIDGE: '   ' }]) {
    const { deps, sent, err } = harness({ env });
    assert.equal(await runForward(['3000'], deps), 2);
    assert.equal(sent.length, 0);
    assert.deepEqual(err, ['Choose the other computer with --bridge <name|id> (see ftown bridges).']);
  }
});

test('--local-port is sent and the URL uses it', async () => {
  const { deps, sent, out } = harness({
    reply: { status: 200, body: { forward: forward({ localPort: 3001 }), network: 'webrtc', remote: 'listening' } },
  });
  assert.equal(await runForward(['3000', '--bridge', 'studio', '--local-port', '3001'], deps), 0);
  assert.deepEqual(sent, [{ action: 'add', bridge: 'studio', port: 3000, localPort: 3001 }]);
  assert.equal(out[0], 'http://localhost:3001 -> mac-studio.local port 3000 (direct)');
});

test('--local-port=n is accepted too', async () => {
  const { deps, sent } = harness();
  assert.equal(await runForward(['3000', '--bridge', 'studio', '--local-port=4000'], deps), 0);
  assert.deepEqual(sent, [{ action: 'add', bridge: 'studio', port: 3000, localPort: 4000 }]);
});

test('ports must be decimal digits from 1 to 65535, with the plain sentence', async () => {
  for (const value of ['0', '65536', '99999', '099', '3000.5', 'abc', '1e3']) {
    const { deps, sent, err } = harness();
    assert.equal(await runForward([value, '--bridge', 'studio'], deps), 2, value);
    assert.equal(sent.length, 0);
    assert.deepEqual(err, [`${value} is not a port number (1 to 65535).`]);
  }
  for (const value of ['1', '65535']) {
    const { deps, sent } = harness();
    assert.equal(await runForward([value, '--bridge', 'studio'], deps), 0, value);
    assert.equal(sent[0] && (sent[0] as { port: number }).port, Number(value));
  }
});

test('a negative or odd value never slips through as an option', async () => {
  const cases: string[][] = [
    ['-5', '--bridge', 'studio'],
    ['3000', '--bridge', 'studio', '--local-port', '-5'],
    ['3000', '--bridge', 'studio', '--local-port', '--json'],
    ['3000', '--bridge', '-studio'],
    ['3000', '--bridge', '--json'],
    ['3000', '--bridge'],
    ['3000', '--bridge='],
  ];
  for (const raw of cases) {
    const { deps, sent, err, out } = harness();
    assert.equal(await runForward(raw, deps), 2, raw.join(' '));
    assert.equal(sent.length, 0, raw.join(' '));
    assert.equal(out.length, 0);
    assert.ok(err[0].startsWith(usageStart), raw.join(' '));
  }
  const negativeLocal = harness();
  assert.equal(await runForward(['3000', '--bridge', 'studio', '--local-port=-5'], negativeLocal.deps), 2);
  assert.deepEqual(negativeLocal.err, ['--local-port must be a port number (1 to 65535).']);
  assert.equal(negativeLocal.sent.length, 0);
});

test('a local port that is not a number is refused the same way', async () => {
  const { deps, sent, err } = harness();
  assert.equal(await runForward(['3000', '--bridge', 'studio', '--local-port', '0'], deps), 2);
  assert.equal(sent.length, 0);
  assert.deepEqual(err, ['--local-port must be a port number (1 to 65535).']);
  const empty = harness();
  assert.equal(await runForward(['3000', '--bridge', 'studio', '--local-port', ''], empty.deps), 2);
  assert.deepEqual(empty.err, ['--local-port must be a port number (1 to 65535).']);
  assert.equal(empty.sent.length, 0);
});

test('bad usage prints the usage on err, returns 2 and never sends', async () => {
  const cases: string[][] = [
    ['--bogus'],
    ['3000', '--bridge', 'studio', '--bogus'],
    ['3000', '--bridge', 'studio', 'extra'],
    ['3000', 'extra', '--bridge', 'studio'],
    ['list', 'extra'],
    ['list', '--bridge', 'studio'],
    ['list', '--local-port', '3001'],
    ['stop'],
    ['stop', 'a', 'b'],
    ['stop', '1a2b3c4d', '--local-port', '3001'],
    ['stop', '1a2b3c4d', '--json'],
    ['stop', '1a2b3c4d', '--bridge', 'studio'],
    ['--json'],
  ];
  for (const raw of cases) {
    const { deps, sent, err, out } = harness({ env: { FTOWN_BRIDGE: 'studio' } });
    assert.equal(await runForward(raw, deps), 2, raw.join(' '));
    assert.equal(sent.length, 0, raw.join(' '));
    assert.equal(out.length, 0, raw.join(' '));
    assert.ok(err[0].startsWith(usageStart), raw.join(' '));
  }
});

test('list ignores FTOWN_BRIDGE and sends the exact command', async () => {
  const { deps, sent, out, err } = harness({ env: { FTOWN_BRIDGE: 'studio' }, reply: { status: 200, body: { forwards: [] } } });
  assert.equal(await runForward(['list'], deps), 0);
  assert.deepEqual(sent, [{ action: 'list' }]);
  assert.deepEqual(out, ['No forwards.']);
  assert.deepEqual(err, []);
});

test('list prints an aligned table with details indented under their row', async () => {
  const body = {
    forwards: [
      forward({ connections: 2, bytesSent: 999, bytesReceived: 12_897_485 }),
      forward({
        id: 'ffee0011', localPort: 3001, bridge: { id: 'b2', name: 'lab' }, remotePort: 8080, state: 'error',
        bytesReceived: 1536, detail: 'Port 3001 is in use on this computer. Choose another with --local-port.',
      }),
    ],
  };
  const { deps, out } = harness({ reply: { status: 200, body } });
  assert.equal(await runForward(['list'], deps), 0);
  assert.deepEqual(out, [
    'ID        LOCAL PORT  BRIDGE            REMOTE PORT  STATE      OPEN  SENT   RECEIVED',
    '1a2b3c4d' + ' '.repeat(2) + '3000' + ' '.repeat(8) + 'mac-studio.local' + ' '.repeat(2) + '3000' + ' '.repeat(9)
      + 'listening' + ' '.repeat(2) + '2' + ' '.repeat(5) + '999 B' + ' '.repeat(2) + '12.3 MiB',
    'ffee0011' + ' '.repeat(2) + '3001' + ' '.repeat(8) + 'lab' + ' '.repeat(15) + '8080' + ' '.repeat(9)
      + 'error' + ' '.repeat(6) + '0' + ' '.repeat(5) + '0 B' + ' '.repeat(4) + '1.5 KiB',
    '  Port 3001 is in use on this computer. Choose another with --local-port.',
  ]);
});

test('byte sizes print in B, KiB, MiB and GiB', async () => {
  const sizes: Array<[number, string]> = [[0, '0 B'], [999, '999 B'], [1024, '1.0 KiB'], [1_048_575, '1.0 MiB'], [12_897_485, '12.3 MiB'],
    [3 * 1024 ** 3, '3.0 GiB']];
  for (const [bytes, text] of sizes) {
    const { deps, out } = harness({ reply: { status: 200, body: { forwards: [forward({ bytesSent: bytes })] } } });
    assert.equal(await runForward(['list'], deps), 0);
    assert.match(out[1], new RegExp(`${text.replace(/\./g, '\\.')}\\s+0 B$`), out[1]);
  }
});

test('list --json prints the reply exactly as JSON', async () => {
  const body = { forwards: [forward()] };
  const { deps, out } = harness({ reply: { status: 200, body } });
  assert.equal(await runForward(['list', '--json'], deps), 0);
  assert.deepEqual(out, [JSON.stringify(body, null, 2)]);
});

test('add --json prints the reply exactly as JSON', async () => {
  const body = { forward: forward(), network: 'lan', remote: 'nothing' };
  const { deps, sent, out } = harness({ reply: { status: 200, body } });
  assert.equal(await runForward(['3000', '--bridge', 'studio', '--json'], deps), 0);
  assert.deepEqual(sent, [{ action: 'add', bridge: 'studio', port: 3000 }]);
  assert.deepEqual(out, [JSON.stringify(body, null, 2)]);
});

test('stop sends the exact command and prints the confirmation', async () => {
  const { deps, sent, out, err } = harness({ env: { FTOWN_BRIDGE: 'studio' }, reply: { status: 200, body: { stopped: '1a2b3c4d' } } });
  assert.equal(await runForward(['stop', '1a2b3c4d'], deps), 0);
  assert.deepEqual(sent, [{ action: 'stop', id: '1a2b3c4d' }]);
  assert.deepEqual(out, ['Stopped forward 1a2b3c4d.']);
  assert.deepEqual(err, []);
});

test('network words: LAN, direct, via a named bridge, and via another bridge when none is named', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ network: 'lan' }, 'http://localhost:3000 -> mac-studio.local port 3000 (LAN)'],
    [{ network: 'webrtc' }, 'http://localhost:3000 -> mac-studio.local port 3000 (direct)'],
    [{ network: 'forwarded', via: 'studio-b' }, 'http://localhost:3000 -> mac-studio.local port 3000 (via studio-b)'],
    [{ network: 'forwarded' }, 'http://localhost:3000 -> mac-studio.local port 3000 (via another bridge)'],
  ];
  for (const [fields, line] of cases) {
    const { deps, out } = harness({ reply: { status: 200, body: { forward: forward(), remote: 'listening', ...fields } } });
    assert.equal(await runForward(['3000', '--bridge', 'studio'], deps), 0);
    assert.equal(out[0], line);
    assert.equal(out.length, 2, 'no probe line when the port listens');
  }
});

test('remote probe: nothing listening and unconfirmed each add one exact line', async () => {
  const nothing = harness({ reply: { status: 200, body: { forward: forward(), network: 'lan', remote: 'nothing' } } });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], nothing.deps), 0);
  assert.deepEqual(nothing.out, [
    'http://localhost:3000 -> mac-studio.local port 3000 (LAN)',
    'Nothing listens on port 3000 there yet. Connections will work once it does.',
    'Stop it with: ftown forward stop 1a2b3c4d',
  ]);
  const unconfirmed = harness({ reply: { status: 200, body: { forward: forward(), network: 'lan', remote: 'unconfirmed' } } });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], unconfirmed.deps), 0);
  assert.deepEqual(unconfirmed.out, [
    'http://localhost:3000 -> mac-studio.local port 3000 (LAN)',
    'Could not confirm that port 3000 answers on mac-studio.local.',
    'Stop it with: ftown forward stop 1a2b3c4d',
  ]);
});

test('a status other than 200 prints the server error and returns 1', async () => {
  const withError = harness({ reply: { status: 502, body: { error: 'The connection to studio was lost. Try again.' } } });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], withError.deps), 1);
  assert.deepEqual(withError.err, ['The connection to studio was lost. Try again.']);
  assert.deepEqual(withError.out, []);
  for (const body of [{}, { error: '' }, { error: 7 }, null]) {
    const generic = harness({ reply: { status: 404, body } });
    assert.equal(await runForward(['stop', '1a2b3c4d'], generic.deps), 1);
    assert.deepEqual(generic.err, ['The forward request failed.']);
  }
});

test('a send that throws prints its message and returns 1', async () => {
  const thrown = harness({ send: async () => { throw new Error('Bridge is not running.'); } });
  assert.equal(await runForward(['list'], thrown.deps), 1);
  assert.deepEqual(thrown.err, ['Bridge is not running.']);
});

test('control characters in names, details, errors and ids print as spaces', async () => {
  const named = harness({
    reply: { status: 200, body: { forward: forward({ bridge: { id: 'b1', name: 'lab\u0007\u009bbox\u001b[31m' } }), network: 'forwarded', via: 'a\u0000b', remote: 'listening' } },
  });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], named.deps), 0);
  assert.equal(named.out[0], 'http://localhost:3000 -> lab  box [31m port 3000 (via a b)');

  const listed = harness({
    reply: { status: 200, body: { forwards: [forward({ detail: 'bad\u001f\u007fthing' })] } },
  });
  assert.equal(await runForward(['list'], listed.deps), 0);
  assert.equal(listed.out.at(-1), '  bad  thing');

  const failed = harness({ reply: { status: 502, body: { error: 'no\u0001way\u0085' } } });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], failed.deps), 1);
  assert.deepEqual(failed.err, ['no way ']);
});

test('help with nothing after it prints the usage and returns 0', async () => {
  const { deps, sent, out, err } = harness();
  assert.equal(await runForward(['help'], deps), 0);
  assert.ok(out[0].startsWith(usageStart));
  assert.deepEqual(sent, []);
  assert.deepEqual(err, []);
  const extra = harness();
  assert.equal(await runForward(['help', '3000'], extra.deps), 2);
  assert.equal(extra.sent.length, 0);
  assert.ok(extra.err[0].startsWith(usageStart));
});

test('a 200 reply with an unexpected body prints one failure line and returns 1, with nothing printed first', async () => {
  const good = forward() as unknown as Record<string, unknown>;
  const { bridge: _bridge, ...noBridge } = good;
  const cases: Array<[string[], unknown]> = [
    [['3000', '--bridge', 'studio'], null],
    [['3000', '--bridge', 'studio'], {}],
    [['3000', '--bridge', 'studio'], 'text'],
    [['3000', '--bridge', 'studio'], { forward: noBridge, network: 'lan', remote: 'listening' }],
    [['3000', '--bridge', 'studio', '--json'], { forward: good, network: 'lan' }],
    [['list'], { forwards: [noBridge] }],
    [['list'], { forwards: [{ ...good, bytesSent: 'x' }] }],
    [['list'], { forwards: 'none' }],
    [['list', '--json'], null],
    [['stop', '1a2b3c4d'], {}],
    [['stop', '1a2b3c4d'], { stopped: 5 }],
  ];
  for (const [raw, body] of cases) {
    const { deps, out, err } = harness({ reply: { status: 200, body } });
    const code = await runForward(raw, deps);
    assert.equal(code, 1, JSON.stringify(body));
    assert.deepEqual(out, [], JSON.stringify(body));
    assert.deepEqual(err, ['The forward request failed.'], JSON.stringify(body));
  }
});

test('control characters are removed from list names, ids, states and the stop line', async () => {
  const body = { forwards: [forward({ id: 'ab\u0007cd', bridge: { id: 'b2', name: 'lab\u0007x' }, state: 'listening\u0001' as PortForwardInfo['state'] })] };
  const { deps, out } = harness({ reply: { status: 200, body } });
  assert.equal(await runForward(['list'], deps), 0);
  assert.ok(out.some((line) => line.startsWith('ab cd')), out.join('\n'));
  assert.ok(out.some((line) => line.includes('lab x')), out.join('\n'));
  assert.ok(out.some((line) => line.includes('listening ')), out.join('\n'));
  assert.ok(out.every((line) => !/[\u0000-\u001f\u007f-\u009f]/.test(line)), out.join('\n'));
  const added = harness({ reply: { status: 200, body: { forward: forward({ id: 'ab\u0007cd' }), network: 'lan', remote: 'listening' } } });
  assert.equal(await runForward(['3000', '--bridge', 'studio'], added.deps), 0);
  assert.equal(added.out.at(-1), 'Stop it with: ftown forward stop ab cd');
});

test('control characters are removed from a bad port value, a thrown message and a stop id', async () => {
  const badPort = harness();
  assert.equal(await runForward(['a\u0007b', '--bridge', 'studio'], badPort.deps), 2);
  assert.deepEqual(badPort.err, ['a b is not a port number (1 to 65535).']);
  const thrown = harness({ send: async () => { throw new Error('bad\u0007thing'); } });
  assert.equal(await runForward(['list'], thrown.deps), 1);
  assert.deepEqual(thrown.err, ['bad thing']);
  const stopped = harness({ reply: { status: 200, body: { stopped: 'x\u0007y' } } });
  assert.equal(await runForward(['stop', 'x\u0007y'], stopped.deps), 0);
  assert.deepEqual(stopped.out, ['Stopped forward x y.']);
});

test('the default send targets this bridge even when a peer target was set before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'forward-cli-'));
  const savedDir = process.env.FTOWN_DATA_DIR;
  const savedFetch = globalThis.fetch;
  let fetches = 0;
  process.env.FTOWN_DATA_DIR = dir;
  globalThis.fetch = (async () => { fetches++; throw new Error('the test must not reach the network'); }) as typeof fetch;
  try {
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({ port: 9, token: 'test-token' }));
    setPeerTarget('far-bridge');
    const out: string[] = [];
    const err: string[] = [];
    const code = await runForward(['list'], { env: {}, out: (line) => out.push(line), err: (line) => err.push(line) });
    assert.equal(code, 1);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.ok(err[0].length > 0);
    assert.equal(currentPeerTarget(), null);
    assert.equal(fetches, 0);
  } finally {
    setPeerTarget(null);
    globalThis.fetch = savedFetch;
    if (savedDir === undefined) delete process.env.FTOWN_DATA_DIR;
    else process.env.FTOWN_DATA_DIR = savedDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
