import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IPty } from 'node-pty';
import { spawn } from 'node-pty';
import { NOT_SHOWN, StartFailed } from './program-state.js';
import { ProcessRunner as RealRunner } from './claude-runner.js';

/** No test here asks a real tmux for the name of a run. */
class ProcessRunner extends RealRunner {
  constructor(dependencies: ConstructorParameters<typeof RealRunner>[0] = {}) { super({ tmuxRunName: async () => 'one', ...dependencies }); }
}

function fakePty() {
  let dataInstalled = false;
  let exitInstalled = false;
  const process = {
    pid: 123,
    onData: () => { dataInstalled = true; return { dispose() {} }; },
    onExit: () => { exitInstalled = true; return { dispose() {} }; },
    write() {},
  } as unknown as IPty;
  return { process, handlersReady: () => dataInstalled && exitInstalled };
}

describe('ProcessRunner session environment', () => {
  it('does not tell a session that it is the background bridge', async t => {
    const before = process.env.FTOWN_BACKGROUND_BRIDGE;
    process.env.FTOWN_BACKGROUND_BRIDGE = '1';
    t.after(() => { if (before === undefined) delete process.env.FTOWN_BACKGROUND_BRIDGE; else process.env.FTOWN_BACKGROUND_BRIDGE = before; });
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const runner = new ProcessRunner({
      createTmuxSession: async ({ env }) => { seen.push(env); },
      spawn: (_file, _args, { env }) => { seen.push(env as NodeJS.ProcessEnv); return fakePty().process; },
    });
    runner.getPreferredRuntime = () => 'direct';
    runner.run('direct', 'harmless fake command');
    runner.getPreferredRuntime = () => 'tmux';
    runner.run('tmux', 'harmless fake command');
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(seen.length, 3, 'one direct session, one tmux session and its client');
    for (const env of seen) {
      assert.equal(env!.PATH, process.env.PATH);
      assert.equal('FTOWN_BACKGROUND_BRIDGE' in env!, false);
    }
    assert.equal(process.env.FTOWN_BACKGROUND_BRIDGE, '1', 'the bridge itself still needs it');
  });
});

describe('ProcessRunner attachment readiness', () => {
  it('signals direct readiness after registration and both handlers, never for spawn failure', () => {
    const fake = fakePty();
    let fail = false;
    const runner = new ProcessRunner({ spawn: () => {
      if (fail) throw new Error('expected fake failure');
      return fake.process;
    } });
    runner.getPreferredRuntime = () => 'direct';
    const ready: string[] = [];
    const errors: string[] = [];
    runner.on('ready', id => {
      assert.equal(runner.isRunning(id), true);
      assert.equal(fake.handlersReady(), true);
      ready.push(id);
    });
    runner.on('error', id => errors.push(id));
    runner.run('direct', 'harmless fake command');
    fail = true;
    runner.run('failed', 'harmless fake command');
    assert.deepEqual(ready, ['direct']);
    assert.deepEqual(errors, ['failed']);
  });

  it('waits for asynchronous tmux creation and also signals actual reattachment', async () => {
    let finishCreation!: () => void;
    let spawns = 0;
    const fakes: ReturnType<typeof fakePty>[] = [];
    const runner = new ProcessRunner({
      createTmuxSession: () => new Promise<void>(resolve => { finishCreation = resolve; }),
      spawn: () => {
        spawns++;
        const fake = fakePty(); fakes.push(fake); return fake.process;
      },
    });
    runner.getPreferredRuntime = () => 'tmux';
    runner.hasTmuxSession = () => true;
    const ready: string[] = [];
    runner.on('ready', id => {
      assert.equal(runner.isRunning(id), true);
      assert.equal(fakes.at(-1)?.handlersReady(), true);
      ready.push(id);
    });
    runner.run('created', 'harmless fake command');
    assert.deepEqual(ready, []);
    assert.equal(spawns, 0);
    finishCreation();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(ready, ['created']);
    assert.equal(runner.reattach('restored'), true);
    assert.deepEqual(ready, ['created', 'restored']);
    runner.reattach('restored');
    assert.equal(spawns, 2, 'an already-attached receiver is not a new attachment');
  });

  it('does not signal readiness when tmux creation or attachment fails', async () => {
    const runner = new ProcessRunner({
      createTmuxSession: async () => { throw new Error('expected fake creation failure'); },
      endRefusedStart: async () => true,
      spawn: () => { throw new Error('expected fake attachment failure'); },
    });
    runner.getPreferredRuntime = () => 'tmux';
    runner.hasTmuxSession = () => true;
    const ready: string[] = [];
    const errors: [string, boolean][] = [];
    runner.on('ready', id => ready.push(id));
    runner.on('error', (id, error) => errors.push([id, error instanceof StartFailed]));
    runner.run('failed-create', 'harmless fake command');
    await new Promise<void>(resolve => setImmediate(resolve));
    runner.reattach('failed-attach');
    assert.deepEqual(ready, []);
    assert.deepEqual(errors, [['failed-create', true], ['failed-attach', false]], 'where only the attaching failed, a program runs');
  });
});

function controlledPty(pid: number) {
  let exit!: (event: { exitCode: number; signal?: number }) => void;
  let data!: (value: string) => void;
  const writes: string[] = [];
  const kills: (string | undefined)[] = [];
  const process = {
    pid,
    onData: (handler: (value: string) => void) => { data = handler; return { dispose() {} }; },
    onExit: (handler: (event: { exitCode: number; signal?: number }) => void) => { exit = handler; return { dispose() {} }; },
    write: (value: string) => { writes.push(value); },
    resize: () => {},
    kill: (signal?: string) => { kills.push(signal); },
  } as unknown as IPty;
  return { process, writes, kills, exit: (code = 0) => exit({ exitCode: code }), data: (value: string) => data(value) };
}

describe('tmux clients that end at once', () => {
  /** A program in tmux, and clients whose life the test decides, by a clock of its own. */
  const bench = () => {
    let clock = 0, there = true;
    const clients: ReturnType<typeof controlledPty>[] = [], folders: unknown[] = [], waits: { run: () => void; ms: number }[] = [], told: string[] = [];
    const runner = new ProcessRunner({ now: () => clock, later: (run, ms) => { waits.push({ run, ms }); }, takeTmuxEnd: () => undefined, isTmuxProgramOver: async () => false,
      spawn: (_file, _args, options) => { const client = controlledPty(clients.length); clients.push(client); folders.push(options.cwd); return client.process; } });
    runner.hasTmuxSession = () => there;
    (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => { there = false; };
    runner.on('outOfReach', (_id, words) => told.push(words)); runner.on('error', (_id, error) => told.push(`error ${error.message}`)); runner.on('complete', () => told.push('complete'));
    return { runner, clients, folders, waits, told, lasts: (ms: number) => { clock += ms; }, end: () => { clients.at(-1)!.exit(1); }, gone: () => { there = false; } };
  };

  it('are started again with growing pauses, and at last it is told', () => {
    const b = bench(); b.runner.reattach('s', { workingDir: '/a/folder/that/is/gone' });
    const pauses: number[] = [];
    b.end(); assert.equal(b.clients.length, 2, 'the first time at once');
    for (;;) { b.end(); const wait = b.waits.pop(); if (!wait) break; pauses.push(wait.ms); assert.equal(b.runner.mayHaveProgram('s'), true); wait.run(); }
    assert.deepEqual(pauses, [250, 500, 1000, 2000, 4000]);
    assert.deepEqual([b.told, b.clients.length, b.runner.canDetachForUpdate(new Set(['s']))], [[NOT_SHOWN], 7, true]);
    assert.deepEqual([...new Set(b.folders)], ['/'], 'the client needs no folder of the project');
  });

  it('begin anew after one that stayed', () => {
    const b = bench(); b.runner.reattach('s');
    for (let i = 0; i < 20; i++) { b.end(); assert.equal(b.waits.length, 0); b.lasts(1000); b.end(); }
    assert.deepEqual([b.told, b.clients.length], [[], 41]);
  });

  for (const how of ['stop', 'stopAll'] as const) it(`are not started any more after ${how}`, () => {
    const b = bench(); b.runner.reattach('s'); b.end(); b.end();
    assert.equal(b.waits.length, 1);
    if (how === 'stop') assert.equal(b.runner.stop('s'), true); else b.runner.stopAll();
    b.waits[0].run();
    assert.deepEqual([b.clients.length, b.told, b.runner.mayHaveProgram('s')], [2, [], false]);
  });

  it('leave a program alone that was started again meanwhile', () => {
    const b = bench(); b.runner.reattach('s'); b.end(); b.end();
    b.runner.getPreferredRuntime = () => 'direct'; b.runner.run('s', 'new');
    b.waits[0].run();
    assert.deepEqual([b.clients.length, b.runner.isRunning('s')], [3, true]);
  });
});

describe('a program whose folder cannot be used', () => {
  const bench = (runtime: 'tmux' | 'direct', deps: ConstructorParameters<typeof ProcessRunner>[0] = {}) => {
    const begun: string[] = [], told: unknown[] = [];
    const runner = new ProcessRunner({ createTmuxSession: async ({ command }) => { begun.push(command); }, endRefusedStart: async () => { throw new Error('nothing was started'); },
      spawn: () => { if (runtime === 'direct') begun.push('direct'); return controlledPty(1).process; }, ...deps });
    runner.getPreferredRuntime = () => runtime;
    (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => {};
    runner.on('outOfReach', (_id, words) => told.push(words)); runner.on('error', (_id, error) => told.push([error instanceof StartFailed, error.message, (error as StartFailed).why]));
    return { runner, begun, told };
  };
  const turns = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };

  for (const runtime of ['tmux', 'direct'] as const) it(`is not started: ${runtime}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), gone = join(root, 'gone');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const b = bench(runtime);
    /** However it ends. */
    const run = () => new Promise<void>(done => { for (const end of ['error', 'outOfReach', 'ready'] as const) b.runner.once(end, () => done()); b.runner.run('s', 'work', { workingDir: gone }); });
    await run();
    assert.deepEqual(b.told, [[true, `The program could not be started: the project folder is missing: ${gone}. As soon as it is back, Rerun works again.`, 'folder_missing']]);
    assert.deepEqual([b.begun, b.runner.mayHaveProgram('s')], [[], false]);
    mkdirSync(gone);
    await run();
    assert.deepEqual([b.begun.length, b.told.length], [1, 1]);
  });

  it('is not started any more after Stop during the look, and that is no fault', async () => {
    let seen!: () => void;
    const b = bench('tmux', { lookAtFolder: () => new Promise<void>(done => { seen = done; }) });
    b.runner.run('s', 'work', { workingDir: '/slow' });
    assert.equal(b.runner.stop('s'), true); assert.equal(b.runner.mayHaveProgram('s'), false, 'free at once: the folder may never answer');
    seen(); await turns();
    assert.deepEqual([b.begun, b.told, b.runner.mayHaveProgram('s'), b.runner.canDetachForUpdate(new Set())], [[], [], false, true]);
  });

  it('starts once when it is started again during the look, whatever the first look says', async () => {
    const looks: { seen: () => void; fails: (fault: Error) => void }[] = [];
    const b = bench('tmux', { lookAtFolder: () => new Promise<void>((seen, fails) => { looks.push({ seen, fails }); }) });
    for (const command of ['one', 'two', 'three']) b.runner.run('s', command, { workingDir: '/slow' });
    looks[2].seen(); await turns(); looks[0].seen(); looks[1].fails(new Error('late')); await turns();
    assert.deepEqual([b.begun, b.told, b.runner.isRunning('s')], [['three'], [], true]);
  });
});

describe('ProcessRunner starts', () => {
  it('counts a new terminal under the same id, not another attachment to the same one', () => {
    const runner = new ProcessRunner({ spawn: () => controlledPty(1).process });
    runner.hasTmuxSession = () => true; runner.getPreferredRuntime = () => 'direct';
    assert.equal(runner.reattach('s'), true); const first = runner.startOf('s');
    runner.stopAll(); runner.reattach('s'); assert.equal(runner.startOf('s'), first);
    runner.run('s', 'harmless fake command'); assert.notEqual(runner.startOf('s'), first); assert.equal(runner.startOf('other'), 0);
  });
});

describe('ProcessRunner pre-attachment dimensions', () => {
  it('keeps the latest resize for an existing detached tmux session without claiming a PTY was resized', () => {
    const sizes: Array<{ cols?: number; rows?: number }> = [];
    const runner = new ProcessRunner({ spawn: (_file, _args, options) => { sizes.push({ cols: options?.cols, rows: options?.rows }); return controlledPty(1).process; } });
    runner.hasTmuxSession = () => true;
    assert.equal(runner.resize('restored', 100, 31), false);
    assert.equal(runner.resize('restored', 126, 35), false);
    assert.equal(runner.reattach('restored'), true);
    assert.deepEqual(sizes, [{ cols: 126, rows: 35 }]);
  });

  it('applies a resize received during asynchronous tmux creation', async () => {
    let finish!: () => void;
    const sizes: Array<{ cols?: number; rows?: number }> = [];
    const runner = new ProcessRunner({ createTmuxSession: () => new Promise<void>(resolve => { finish = resolve; }),
      spawn: (_file, _args, options) => { sizes.push({ cols: options?.cols, rows: options?.rows }); return controlledPty(1).process; } });
    runner.getPreferredRuntime = () => 'tmux';
    runner.run('pending', 'harmless fake command');
    assert.equal(runner.resize('pending', 126, 35), false);
    finish(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(sizes, [{ cols: 126, rows: 35 }]);
  });

  it('ignores unknown sessions and invalid dimensions without replacing a valid pending resize', () => {
    const sizes: Array<{ cols?: number; rows?: number }> = [];
    const runner = new ProcessRunner({ spawn: (_file, _args, options) => { sizes.push({ cols: options?.cols, rows: options?.rows }); return controlledPty(sizes.length).process; } });
    runner.hasTmuxSession = id => id === 'restored';
    assert.equal(runner.resize('unknown', 90, 25), false);
    runner.resize('restored', 126, 35);
    for (const [cols, rows] of [[0, 35], [126, -1], [NaN, 35], [126, Infinity], [80.5, 35], [126, 2.5], [1001, 35], [126, 1001]]) assert.equal(runner.resize('restored', cols, rows), false);
    assert.equal(runner.resize('../invalid', 80, 24), false);
    runner.reattach('restored');
    runner.hasTmuxSession = () => true;
    runner.reattach('unknown');
    assert.deepEqual(sizes, [{ cols: 126, rows: 35 }, { cols: 120, rows: 40 }]);
  });

  it('clears pending dimensions on shutdown and defaults reused sessions to their new generation', () => {
    const sizes: Array<{ cols?: number; rows?: number }> = [];
    const runner = new ProcessRunner({ spawn: (_file, _args, options) => { sizes.push({ cols: options?.cols, rows: options?.rows }); return controlledPty(sizes.length).process; } });
    runner.hasTmuxSession = () => true;
    runner.resize('restored', 126, 35); runner.stopAll(); runner.reattach('restored');
    runner.getPreferredRuntime = () => 'direct';
    runner.run('restored', 'harmless fake command');
    assert.deepEqual(sizes, [{ cols: 120, rows: 40 }, { cols: 120, rows: 40 }]);
  });

  it('discards retained dimensions if the tmux session disappears before reattachment', () => {
    const sizes: Array<{ cols?: number; rows?: number }> = [];
    const runner = new ProcessRunner({ spawn: (_file, _args, options) => { sizes.push({ cols: options?.cols, rows: options?.rows }); return controlledPty(1).process; } });
    runner.hasTmuxSession = () => true; runner.resize('restored', 126, 35);
    runner.hasTmuxSession = () => false; assert.equal(runner.reattach('restored'), false);
    runner.hasTmuxSession = () => true; runner.reattach('restored');
    assert.deepEqual(sizes, [{ cols: 120, rows: 40 }]);
  });

  it('clears a stopped creation resize before later reattachment with the same ID', async () => {
    let finish!: () => void;
    const sizes: Array<{ cols?: number; rows?: number }> = [];
    const runner = new ProcessRunner({ createTmuxSession: () => new Promise<void>(resolve => { finish = resolve; }),
      spawn: (_file, _args, options) => { sizes.push({ cols: options?.cols, rows: options?.rows }); return controlledPty(1).process; } });
    runner.getPreferredRuntime = () => 'tmux'; runner.hasTmuxSession = () => true;
    (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => {};
    runner.run('restored', 'harmless fake command'); runner.resize('restored', 126, 35); runner.stop('restored');
    finish(); await new Promise<void>(resolve => setImmediate(resolve));
    runner.reattach('restored'); assert.deepEqual(sizes, [{ cols: 120, rows: 40 }]);
  });
});

describe('ProcessRunner session generation ownership', () => {
  for (const runtime of ['direct', 'tmux'] as const) {
    it(`${runtime}: a current stop still force-kills an unresponsive process`, async () => {
      const timers: (() => void)[] = [];
      const original = globalThis.setTimeout;
      globalThis.setTimeout = ((callback: () => void, delay?: number) => {
        if (delay === 5000) { timers.push(callback); return {} as NodeJS.Timeout; }
        return original(callback, delay);
      }) as typeof setTimeout;
      try {
        const current = controlledPty(1);
        const runner = new ProcessRunner({ spawn: () => current.process, createTmuxSession: async () => {} });
        runner.getPreferredRuntime = () => runtime;
        (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => {};
        const events: string[] = [];
        runner.on('complete', id => events.push(`complete:${id}`));
        runner.on('error', id => events.push(`error:${id}`));
        runner.run('current', 'command');
        if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(runner.resize('current', 91, 27), true);
        assert.equal(runner.stop('current'), true);
        assert.equal(timers.length, 1);
        timers[0]();
        assert.deepEqual(current.kills, [undefined, 'SIGKILL']);
        assert.equal(runner.isRunning('current'), false);
        current.exit();
        assert.equal(runner.getRuntime('current'), undefined);
        assert.equal((runner as unknown as { lastSizes: Map<string, unknown> }).lastSizes.has('current'), false);
        assert.equal((runner as unknown as { generations: Map<string, unknown> }).generations.has('current'), false);
        assert.deepEqual(events, []);
      } finally { globalThis.setTimeout = original; }
    });

    it(`${runtime}: ignores an old stop timer after a new process owns the same session`, async () => {
      const timers: (() => void)[] = [];
      const original = globalThis.setTimeout;
      globalThis.setTimeout = ((callback: () => void, delay?: number) => {
        if (delay === 5000) { timers.push(callback); return {} as NodeJS.Timeout; }
        return original(callback, delay);
      }) as typeof setTimeout;
      try {
        const old = controlledPty(1), replacement = controlledPty(2);
        const processes = [old.process, replacement.process];
        const runner = new ProcessRunner({ spawn: () => processes.shift()!, createTmuxSession: async () => {} });
        runner.getPreferredRuntime = () => runtime;
        (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => {};
        runner.run('same', 'first');
        if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(runner.stop('same'), true);
        old.exit();
        runner.run('same', 'replacement');
        if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(runner.write('same', 'before'), true);
        assert.equal(timers.length, 1);
        timers[0]();
        assert.equal(runner.write('same', 'after'), true);
        assert.deepEqual(replacement.writes, ['before', 'after']);
        assert.deepEqual(replacement.kills, []);
        assert.deepEqual(old.kills, [undefined]);
      } finally { globalThis.setTimeout = original; }
    });

    it(`${runtime}: an exit after forced stop cannot clean up a replacement`, async () => {
      const timers: (() => void)[] = [];
      const original = globalThis.setTimeout;
      globalThis.setTimeout = ((callback: () => void, delay?: number) => {
        if (delay === 5000) { timers.push(callback); return {} as NodeJS.Timeout; }
        return original(callback, delay);
      }) as typeof setTimeout;
      try {
        const old = controlledPty(1), replacement = controlledPty(2);
        const processes = [old.process, replacement.process];
        const runner = new ProcessRunner({ spawn: () => processes.shift()!, createTmuxSession: async () => {} });
        runner.getPreferredRuntime = () => runtime;
        (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => {};
        const events: string[] = [];
        runner.on('complete', id => events.push(id));
        runner.on('error', id => events.push(id));
        runner.run('same', 'old');
        if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(runner.stop('same'), true);
        timers[0]();
        assert.equal(runner.isRunning('same'), false);
        runner.run('same', 'new');
        if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(runner.resize('same', 80, 24), true);
        old.exit();
        assert.equal(runner.write('same', 'alive'), true);
        assert.equal(runner.getRuntime('same'), runtime);
        assert.deepEqual((runner as unknown as { lastSizes: Map<string, unknown> }).lastSizes.get('same'), { cols: 80, rows: 24 });
        assert.deepEqual(events, []);
      } finally { globalThis.setTimeout = original; }
    });

    it(`${runtime}: only settled, persisted tmux sessions allow an update`, async () => {
      const current = controlledPty(1);
      const runner = new ProcessRunner({ spawn: () => current.process, createTmuxSession: async () => {} });
      runner.getPreferredRuntime = () => runtime;
      runner.run('session', 'test');
      const saved = new Set(['session']);
      assert.equal(runner.canDetachForUpdate(saved), false);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(runner.canDetachForUpdate(new Set()), false);
      assert.equal(runner.canDetachForUpdate(saved), runtime === 'tmux');
    });

    it(`${runtime}: ignores late exit and data without consuming a new generation stop`, async () => {
      const old = controlledPty(1), replacement = controlledPty(2);
      const processes = [old.process, replacement.process];
      const runner = new ProcessRunner({ spawn: () => processes.shift()!, createTmuxSession: async () => {} });
      runner.getPreferredRuntime = () => runtime;
      (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => {};
      const events: string[] = [];
      runner.on('complete', id => events.push(`complete:${id}`));
      runner.on('error', id => events.push(`error:${id}`));
      runner.on('data', (_id, value) => events.push(`data:${value}`));
      runner.run('same', 'first');
      if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(runner.stop('same'), true);
      runner.run('same', 'replacement');
      if (runtime === 'tmux') await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(runner.resize('same', 91, 27), true);
      assert.equal(runner.stop('same'), true);
      old.data('stale'); old.exit();
      assert.equal(runner.isRunning('same'), true);
      assert.equal(runner.getRuntime('same'), runtime);
      assert.deepEqual((runner as unknown as { lastSizes: Map<string, unknown> }).lastSizes.get('same'), { cols: 91, rows: 27 });
      assert.deepEqual(events, []);
      replacement.exit();
      assert.equal(runner.isRunning('same'), false);
      assert.deepEqual(events, []);
    });
  }

  it('current direct exit removes its own process and emits completion', () => {
    const current = controlledPty(1);
    const runner = new ProcessRunner({ spawn: () => current.process });
    runner.getPreferredRuntime = () => 'direct';
    const completed: string[] = [];
    runner.on('complete', id => completed.push(id));
    runner.run('current', 'command');
    current.exit();
    assert.equal(runner.isRunning('current'), false);
    assert.deepEqual(completed, ['current']);
  });

  it('direct: ending without an exit code is an error', () => {
    const current = controlledPty(1);
    const runner = new ProcessRunner({ spawn: () => current.process });
    runner.getPreferredRuntime = () => 'direct';
    const events: string[] = [];
    runner.on('complete', () => events.push('complete'));
    runner.on('error', (_id, error) => events.push(`error:${error.message}`));
    runner.run('current', 'command', { initialInput: 'do the task', initialInputDelay: 0 });
    current.data('bad flag\n');
    current.exit(null as unknown as number);
    assert.deepEqual(events, ['error:process ended without an exit code']);
    assert.deepEqual(current.writes, []);
  });

  it('tmux detach on shutdown suppresses completion and removes only its own client', () => {
    const current = controlledPty(1);
    const runner = new ProcessRunner({ spawn: () => current.process });
    runner.hasTmuxSession = () => true;
    const events: string[] = [];
    runner.on('complete', id => events.push(id));
    runner.on('error', id => events.push(id));
    assert.equal(runner.reattach('current'), true);
    runner.stopAll();
    current.exit();
    assert.equal(runner.isRunning('current'), false);
    assert.deepEqual(current.kills, [undefined]);
    assert.deepEqual(events, []);
  });

  it('honors stop while tmux creation is pending without attaching or emitting completion', async () => {
    let finish!: () => void;
    let attached = 0, killed = 0;
    const runner = new ProcessRunner({
      createTmuxSession: () => new Promise<void>(resolve => { finish = resolve; }),
      spawn: () => { attached++; return controlledPty(1).process; },
    });
    runner.getPreferredRuntime = () => 'tmux';
    (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => { killed++; };
    const events: string[] = [];
    runner.on('complete', id => events.push(id));
    runner.on('error', id => events.push(id));
    runner.run('pending', 'command');
    assert.equal(runner.stop('pending'), true);
    finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(attached, 0);
    assert.equal(killed, 2);
    assert.equal(runner.getRuntime('pending'), undefined);
    assert.deepEqual(events, []);
  });

  it('does not let a stale pending tmux creation cancel a newer launch', async () => {
    const finishes: (() => void)[] = [];
    const replacement = controlledPty(2);
    let killed = 0;
    const runner = new ProcessRunner({
      createTmuxSession: () => new Promise<void>(resolve => { finishes.push(resolve); }),
      spawn: () => replacement.process,
    });
    runner.getPreferredRuntime = () => 'tmux';
    (runner as unknown as { killTmuxSessionLogged: () => void }).killTmuxSessionLogged = () => { killed++; };
    runner.run('same', 'old');
    assert.equal(runner.stop('same'), true);
    runner.run('same', 'new');
    finishes[1]();
    await new Promise<void>(resolve => setImmediate(resolve));
    finishes[0]();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(runner.write('same', 'still live'), true);
    assert.deepEqual(replacement.writes, ['still live']);
    assert.equal(killed, 1, 'stale creation must not kill the new session');
    assert.equal(runner.getRuntime('same'), 'tmux');
  });
});

describe('ProcessRunner redraw', () => {
  it('signals the tmux client only, never the program of a session without tmux', async () => {
    const pty = controlledPty(1);
    const runner = new ProcessRunner({ spawn: () => pty.process, createTmuxSession: async () => {} });
    runner.redraw('unknown');
    runner.getPreferredRuntime = () => 'direct';
    runner.run('direct', 'harmless fake command');
    runner.redraw('direct');
    assert.equal(runner.redraws('direct'), false);
    assert.deepEqual(pty.kills, []);
    runner.getPreferredRuntime = () => 'tmux';
    runner.run('tmux', 'harmless fake command');
    assert.equal(runner.redraws('tmux'), true, 'the client that is starting draws everything');
    runner.redraw('tmux');
    assert.deepEqual(pty.kills, []);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    runner.redraw('tmux');
    assert.deepEqual(pty.kills, ['SIGWINCH']);
  });
});

describe('ProcessRunner between the end of a program and the notice of it', () => {
  it('a size for a real program is not taken once its terminal is closed, and does not throw', async t => {
    const said = t.mock.method(console, 'error', () => {});
    let program!: IPty;
    const runner = new ProcessRunner({ spawn: (file, args, options) => program = spawn(file, args, options) });
    runner.getPreferredRuntime = () => 'direct';
    assert.equal(runner.hasEnded('s'), true);
    const started: string[] = []; runner.on('starting', id => started.push(id));
    // It does not end by itself, so the order is fixed: first the terminal closes, and only then the program ends.
    const deaf = new Promise<void>(resolve => { runner.on('data', (_id, data) => { if (data.includes('deaf')) resolve(); }); });
    runner.run('s', "trap '' HUP; echo deaf; while :; do sleep 1; done");
    const ended = new Promise<void>(resolve => { runner.on('error', () => resolve()); runner.on('complete', () => resolve()); });
    try {
      await deaf; // closed before that, the program would end at once
      assert.deepEqual(started, ['s']); assert.equal(runner.hasEnded('s'), false); assert.equal(runner.resize('s', 90, 30), true);
      const { _socket: socket } = program as unknown as { _socket: { destroy(): void; once(event: 'close', run: () => void): void } };
      const closed = new Promise<void>(resolve => socket.once('close', resolve)); socket.destroy(); await closed;
      assert.throws(() => program.resize(100, 30), 'the case is there');
      assert.equal(runner.resize('s', 100, 30), false); assert.equal(runner.resize('s', 101, 30), false);
      assert.equal(said.mock.callCount(), 1); assert.equal(runner.hasEnded('s'), false);
    } finally { process.kill(program.pid, 'SIGKILL'); }
    await ended; assert.equal(runner.hasEnded('s'), true);
  });

  it('a letter that the terminal refuses counts as not taken', t => {
    t.mock.method(console, 'error', () => {});
    const { process: program } = fakePty(); program.write = () => { throw new Error('gone'); };
    const runner = new ProcessRunner({ spawn: () => program });
    runner.getPreferredRuntime = () => 'direct'; runner.run('s', 'harmless fake command');
    assert.equal(runner.write('s', 'x'), false);
  });
});
